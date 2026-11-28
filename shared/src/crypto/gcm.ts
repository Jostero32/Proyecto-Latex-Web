// AES-256-GCM implementado a mano (NIST SP 800-38D).
//
// GCM = cifrado CTR (confidencialidad) + GHASH (autenticación):
//   H  = E_K(0^128)                     subclave de GHASH
//   J0 = IV || 0x00000001               (IV de 96 bits)
//   C  = P XOR E_K(inc32(J0)), E_K(inc32(inc32(J0))), ...
//   T  = E_K(J0) XOR GHASH_H(A, C)      etiqueta de 128 bits
//
// Decisiones del proyecto (docs/specs/cifrado.md):
//  - IV aleatorio de 96 bits con CSPRNG en cada cifrado (nunca contador).
//  - Siempre con AAD: dice a qué pertenece el mensaje (petición, trama, fila u objeto).
//  - Si la etiqueta no coincide se lanza error y NO se descifra nada.
//  - GHASH con tabla de 4 bits (método de Shoup): 16 múltiplos de H precalculados por mensaje.
//    `gfMul` (bit a bit, el algoritmo 1 del estándar) queda como referencia de las pruebas.
import { encryptWords, keySchedule } from './aes256';
import { type CryptoCipher, concat, equalConstTime } from './cipher';
import { randomBytes } from './random';

export const IV_LENGTH = 12;
export const TAG_LENGTH = 16;
export const KEY_LENGTH = 32;
/** El contador de 32 bits da para 2^32 - 2 bloques; muy por encima de cualquier mensaje del sistema. */
const MAX_PLAINTEXT_BYTES = 2 ** 36 - 32;

/**
 * Multiplicación en GF(2^128) con el polinomio x^128 + x^7 + x^2 + x + 1 (referencia, bit a bit).
 * En GCM los bits se leen "al revés": el bit 0 es el más significativo del byte 0.
 * Algoritmo 1 de SP 800-38D: Z = 0, V = Y; por cada bit de X (de izquierda a derecha): si es 1,
 * Z ^= V; luego V se desplaza un bit a la derecha y, si el bit que sale es 1, V ^= R con R = 0xE1 || 0^120.
 */
export function gfMul(x: Uint8Array, y: Uint8Array): Uint8Array {
  const z = new Uint8Array(16);
  const v = y.slice();
  for (let i = 0; i < 128; i++) {
    if ((x[i >> 3]! >> (7 - (i & 7))) & 1) {
      for (let j = 0; j < 16; j++) z[j]! ^= v[j]!;
    }
    const lsb = v[15]! & 1;
    for (let j = 15; j > 0; j--) v[j] = (v[j]! >> 1) | ((v[j - 1]! & 1) << 7);
    v[0]! >>= 1;
    if (lsb) v[0]! ^= 0xe1;
  }
  return z;
}

/** GHASH de referencia (con `gfMul`): A y C con relleno de ceros y al final las longitudes en bits. */
export function ghashReference(h: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  let y: Uint8Array = new Uint8Array(16);
  const absorb = (data: Uint8Array): void => {
    for (let off = 0; off < data.length; off += 16) {
      const block = new Uint8Array(16);
      block.set(data.subarray(off, Math.min(off + 16, data.length)));
      for (let i = 0; i < 16; i++) block[i]! ^= y[i]!;
      y = gfMul(block, h);
    }
  };
  absorb(aad);
  absorb(ct);
  absorb(lengthBlock(aad.length, ct.length));
  return y;
}

/** Bloque final de GHASH: largo de A y de C en bits, 64 bits cada uno, big-endian. */
function lengthBlock(aadBytes: number, ctBytes: number): Uint8Array {
  const block = new Uint8Array(16);
  const put = (bytes: number, off: number) => {
    const bits = bytes * 8;
    const hi = Math.floor(bits / 2 ** 32);
    const lo = bits >>> 0;
    for (let i = 0; i < 4; i++) {
      block[off + i] = (hi >>> (24 - 8 * i)) & 255;
      block[off + 4 + i] = (lo >>> (24 - 8 * i)) & 255;
    }
  };
  put(aadBytes, 0);
  put(ctBytes, 8);
  return block;
}

// --- GHASH con tabla de 4 bits ------------------------------------------------------------------
// Un valor de 128 bits son 4 palabras (a, b, c, d), a la más significativa (bytes 0 a 3).

/** Desplaza (a,b,c,d) un bit a la derecha con la reducción de GCM: si sale un 1, a ^= 0xE1000000. */
function shift1(v: Uint32Array): void {
  const out = v[3]! & 1;
  v[3] = ((v[2]! << 31) | (v[3]! >>> 1)) >>> 0;
  v[2] = ((v[1]! << 31) | (v[2]! >>> 1)) >>> 0;
  v[1] = ((v[0]! << 31) | (v[1]! >>> 1)) >>> 0;
  v[0] = ((v[0]! >>> 1) ^ (out ? 0xe1000000 : 0)) >>> 0;
}

/**
 * REDUCE4[r]: lo que hay que sumar a la palabra alta al desplazar 4 bits a la derecha, si los 4 bits
 * que salen son r. Se calcula simulando cuatro desplazamientos de 1 bit sobre el valor r.
 */
const REDUCE4 = (() => {
  const table = new Uint32Array(16);
  const v = new Uint32Array(4);
  for (let r = 0; r < 16; r++) {
    v.fill(0);
    v[3] = r;
    for (let i = 0; i < 4; i++) shift1(v);
    table[r] = v[0]!; // los bits de r ya salieron; solo queda la reducción, en la palabra alta
  }
  return table;
})();

/**
 * M[i] = i·H para los 16 valores de 4 bits (cada entrada, 4 palabras). En el orden de bits de GCM,
 * el nibble 8 (1000) es H, el 4 es H·x, el 2 es H·x² y el 1 es H·x³; el resto, sumas (XOR) de esos.
 */
function multiplesOfH(h: Uint8Array): Uint32Array {
  const m = new Uint32Array(64);
  const v = new Uint32Array(4);
  for (let i = 0; i < 4; i++) v[i] = ((h[4 * i]! << 24) | (h[4 * i + 1]! << 16) | (h[4 * i + 2]! << 8) | h[4 * i + 3]!) >>> 0;
  for (let i = 8; i > 0; i >>= 1) {
    m.set(v, 4 * i);
    shift1(v);
  }
  for (let i = 2; i <= 8; i *= 2) {
    for (let j = 1; j < i; j++) {
      for (let k = 0; k < 4; k++) m[4 * (i + j) + k] = m[4 * i + k]! ^ m[4 * j + k]!;
    }
  }
  return m;
}

/** Acumulador de GHASH: Y = (Y XOR bloque)·H por cada bloque de 16 bytes. */
class GHash {
  private readonly m: Uint32Array;
  private readonly y = new Uint32Array(4);

  constructor(h: Uint8Array) {
    this.m = multiplesOfH(h);
  }

  /** Absorbe `data` en bloques de 16 bytes; el último, si es parcial, se completa con ceros. */
  update(data: Uint8Array): void {
    const y = this.y;
    for (let off = 0; off < data.length; off += 16) {
      for (let i = 0; i < 4; i++) {
        const p = off + 4 * i;
        // Fuera de rango vale 0: es el relleno con ceros del último bloque.
        y[i] = (y[i]! ^ (((data[p] ?? 0) << 24) | ((data[p + 1] ?? 0) << 16) | ((data[p + 2] ?? 0) << 8) | (data[p + 3] ?? 0))) >>> 0;
      }
      this.multiplyByH();
    }
  }

  digest(aadBytes: number, ctBytes: number): Uint8Array {
    this.update(lengthBlock(aadBytes, ctBytes));
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      const v = this.y[i]!;
      out[4 * i] = v >>> 24;
      out[4 * i + 1] = (v >>> 16) & 255;
      out[4 * i + 2] = (v >>> 8) & 255;
      out[4 * i + 3] = v & 255;
    }
    return out;
  }

  /**
   * Y = Y·H con la tabla: se recorre Y de a 4 bits, del último nibble al primero (Horner). Por cada
   * nibble, Z se desplaza 4 bits (con la reducción de REDUCE4) y se le suma M[nibble].
   */
  private multiplyByH(): void {
    const { m, y } = this;
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    // Nibbles de Y del último (bajo del byte 15) al primero (alto del byte 0). Z empieza en 0, así
    // que el primer nibble no necesita desplazamiento.
    for (let n = 31; n >= 0; n--) {
      const i = n >> 1;
      const byte = (y[i >> 2]! >>> (24 - 8 * (i & 3))) & 255;
      const nibble = n & 1 ? byte & 15 : byte >> 4;
      if (n !== 31) {
        const rem = d & 15;
        d = ((c << 28) | (d >>> 4)) >>> 0;
        c = ((b << 28) | (c >>> 4)) >>> 0;
        b = ((a << 28) | (b >>> 4)) >>> 0;
        a = ((a >>> 4) ^ REDUCE4[rem]!) >>> 0;
      }
      a ^= m[4 * nibble]!;
      b ^= m[4 * nibble + 1]!;
      c ^= m[4 * nibble + 2]!;
      d ^= m[4 * nibble + 3]!;
    }
    y[0] = a >>> 0;
    y[1] = b >>> 0;
    y[2] = c >>> 0;
    y[3] = d >>> 0;
  }
}

/** GHASH_H(A, C) con la tabla de 4 bits. Mismo resultado que `ghashReference`. */
export function ghash(h: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  const g = new GHash(h);
  g.update(aad);
  g.update(ct);
  return g.digest(aad.length, ct.length);
}

// --- CTR y etiqueta ------------------------------------------------------------------------------

interface Setup {
  w: Uint32Array;
  h: Uint8Array;
  /** J0 en palabras: IV (3 palabras) y el contador 1. */
  j0: Uint32Array;
}

function setup(key: Uint8Array, iv: Uint8Array): Setup {
  if (key.length !== KEY_LENGTH) throw new Error('AES-256-GCM requiere clave de 32 bytes');
  if (iv.length !== IV_LENGTH) throw new Error('El IV de GCM debe ser de 12 bytes (96 bits)');
  const w = keySchedule(key);
  const zero = new Uint32Array(4);
  const hWords = new Uint32Array(4);
  encryptWords(w, zero, hWords);
  const h = new Uint8Array(16);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) h[4 * i + j] = (hWords[i]! >>> (24 - 8 * j)) & 255;
  const j0 = new Uint32Array(4);
  for (let i = 0; i < 3; i++) j0[i] = ((iv[4 * i]! << 24) | (iv[4 * i + 1]! << 16) | (iv[4 * i + 2]! << 8) | iv[4 * i + 3]!) >>> 0;
  j0[3] = 1;
  return { w, h, j0 };
}

/** CTR: XOR con E_K(contador), desde inc32(J0). Cifrar y descifrar son la misma operación. */
function ctr({ w, j0 }: Setup, data: Uint8Array): Uint8Array {
  if (data.length > MAX_PLAINTEXT_BYTES) throw new Error('Mensaje demasiado largo para GCM');
  const out = new Uint8Array(data.length);
  const counter = j0.slice();
  const ks = new Uint32Array(4);
  for (let off = 0; off < data.length; off += 16) {
    counter[3] = (counter[3]! + 1) >>> 0; // inc32: módulo 2^32
    encryptWords(w, counter, ks);
    const n = Math.min(16, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i]! ^ ((ks[i >> 2]! >>> (24 - 8 * (i & 3))) & 255);
  }
  return out;
}

function computeTag(s: Setup, aad: Uint8Array, ct: Uint8Array): Uint8Array {
  const tag = ghash(s.h, aad, ct);
  const ek = new Uint32Array(4);
  encryptWords(s.w, s.j0, ek);
  for (let i = 0; i < 16; i++) tag[i]! ^= (ek[i >> 2]! >>> (24 - 8 * (i & 3))) & 255;
  return tag;
}

export function gcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = new Uint8Array(0)) {
  const s = setup(key, iv);
  const ciphertext = ctr(s, plaintext);
  return { ciphertext, tag: computeTag(s, aad, ciphertext) };
}

export function gcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Uint8Array {
  const s = setup(key, iv);
  const expected = computeTag(s, aad, ciphertext);
  if (!equalConstTime(expected, tag)) {
    throw new GcmAuthError();
  }
  return ctr(s, ciphertext);
}

/** La etiqueta no coincide: mensaje alterado, o clave o AAD incorrectos. */
export class GcmAuthError extends Error {
  override name = 'GcmAuthError';
  constructor() {
    super('Autenticación GCM inválida: mensaje alterado, clave o AAD incorrectos');
  }
}

/** Implementación del contrato CryptoCipher. Formato de encrypt: ciphertext || tag(16). */
export class AesGcm implements CryptoCipher {
  encrypt(data: Uint8Array, key: Uint8Array, iv?: Uint8Array, aad?: Uint8Array): Uint8Array {
    if (!iv) throw new Error('AesGcm.encrypt requiere IV (use seal() para generarlo)');
    const { ciphertext, tag } = gcmEncrypt(key, iv, data, aad);
    return concat(ciphertext, tag);
  }

  decrypt(data: Uint8Array, key: Uint8Array, iv?: Uint8Array, aad?: Uint8Array): Uint8Array {
    if (!iv) throw new Error('AesGcm.decrypt requiere IV (use open() para leerlo)');
    if (data.length < TAG_LENGTH) throw new GcmAuthError();
    return gcmDecrypt(key, iv, data.subarray(0, data.length - TAG_LENGTH), data.subarray(data.length - TAG_LENGTH), aad);
  }

  /** Cifra con un IV aleatorio nuevo. Formato: iv(12) || ciphertext || tag(16). */
  seal(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Uint8Array {
    return seal(key, plaintext, aad);
  }

  /** Inverso de seal(). Lanza GcmAuthError si la etiqueta no coincide. */
  open(key: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Uint8Array {
    return open(key, sealed, aad);
  }
}

/** Bytes que `seal` agrega al mensaje (IV y etiqueta). */
export const SEAL_OVERHEAD = IV_LENGTH + TAG_LENGTH;

/** Cifra con un IV aleatorio nuevo. Formato: iv(12) || ciphertext || tag(16). */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Uint8Array {
  const iv = randomBytes(IV_LENGTH);
  const { ciphertext, tag } = gcmEncrypt(key, iv, plaintext, aad);
  const out = new Uint8Array(IV_LENGTH + ciphertext.length + TAG_LENGTH);
  out.set(iv);
  out.set(ciphertext, IV_LENGTH);
  out.set(tag, IV_LENGTH + ciphertext.length);
  return out;
}

/** Inverso de seal(). Lanza GcmAuthError si la etiqueta no coincide (también si es demasiado corto). */
export function open(key: Uint8Array, sealed: Uint8Array, aad: Uint8Array = new Uint8Array(0)): Uint8Array {
  if (sealed.length < SEAL_OVERHEAD) throw new GcmAuthError();
  const iv = sealed.subarray(0, IV_LENGTH);
  const ct = sealed.subarray(IV_LENGTH, sealed.length - TAG_LENGTH);
  return gcmDecrypt(key, iv, ct, sealed.subarray(sealed.length - TAG_LENGTH), aad);
}
