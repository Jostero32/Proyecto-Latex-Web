// AES-256 implementado a mano (FIPS-197). Sin librerías.
//
// Bloque de 128 bits, clave de 256 bits (Nk = 8 palabras), 14 rondas (Nr = 14) y 15 claves de ronda
// (60 palabras de 4 bytes = 240 bytes). Solo se implementa el cifrado de bloque: GCM y CMAC usan AES
// únicamente hacia adelante.
//
// Hay dos versiones del cifrado de bloque, con el mismo resultado:
//  - `encryptBlockReference`: paso a paso como el estándar (SubBytes, ShiftRows, MixColumns,
//    AddRoundKey) sobre un estado de 16 bytes. Es la que se explica y la referencia de las pruebas.
//  - `encryptWords`: la que usa el sistema. Junta SubBytes, ShiftRows y MixColumns de una ronda en
//    cuatro tablas de 256 palabras de 32 bits ("tablas T"), generadas aquí desde la S-box. Es unas
//    2 veces más rápida y no reserva memoria por bloque.
//
// Estado: s[r + 4*c] es la fila r, columna c (orden de columnas, igual que los bytes de entrada).

/** Multiplica por x (es decir, por 2) en GF(2^8) con el polinomio x^8+x^4+x^3+x+1. */
export function xtime(a: number): number {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

/** Multiplicación general en GF(2^8). */
function gmul(a: number, b: number): number {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return p;
}

const rotl8 = (x: number, n: number) => ((x << n) | (x >> (8 - n))) & 0xff;

/**
 * S-box generada desde su definición matemática en vez de pegar una tabla:
 *   1) inverso multiplicativo en GF(2^8) (el 0 se queda en 0)
 *   2) transformación afín: b ^ rotl(b,1) ^ rotl(b,2) ^ rotl(b,3) ^ rotl(b,4) ^ 0x63
 * Comprobaciones conocidas: SBOX[0x00] = 0x63, SBOX[0x01] = 0x7c, SBOX[0x53] = 0xed.
 */
export const SBOX: Uint8Array = (() => {
  const inv = new Uint8Array(256);
  for (let a = 1; a < 256; a++) {
    for (let b = 1; b < 256; b++) {
      if (gmul(a, b) === 1) {
        inv[a] = b;
        break;
      }
    }
  }
  const sbox = new Uint8Array(256);
  for (let x = 0; x < 256; x++) {
    const b = inv[x]!;
    sbox[x] = b ^ rotl8(b, 1) ^ rotl8(b, 2) ^ rotl8(b, 3) ^ rotl8(b, 4) ^ 0x63;
  }
  return sbox;
})();

/**
 * Tablas T: para un byte x de la fila r, la columna de salida de una ronda es la columna
 * (2·S[x], S[x], S[x], 3·S[x]) rotada r posiciones. T0 es la fila 0; T1, T2 y T3, sus rotaciones.
 */
const [T0, T1, T2, T3] = (() => {
  const t = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)] as const;
  for (let x = 0; x < 256; x++) {
    const s = SBOX[x]!;
    const s2 = xtime(s);
    const w = ((s2 << 24) | (s << 16) | (s << 8) | (s2 ^ s)) >>> 0;
    t[0][x] = w;
    t[1][x] = ((w >>> 8) | (w << 24)) >>> 0;
    t[2][x] = ((w >>> 16) | (w << 16)) >>> 0;
    t[3][x] = ((w >>> 24) | (w << 8)) >>> 0;
  }
  return t;
})();

/**
 * Expansión de clave de AES-256 (Nk = 8, Nr = 14): 60 palabras de 4 bytes.
 *  - cada 8 palabras: RotWord + SubWord + Rcon
 *  - en la posición 4 de cada bloque de 8: solo SubWord (exclusivo de Nk > 6)
 */
export function expandKey(key: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('AES-256 requiere una clave de 32 bytes');
  const w = new Uint8Array(240);
  w.set(key);
  let rcon = 0x01;
  for (let i = 8; i < 60; i++) {
    let t0 = w[4 * (i - 1)]!;
    let t1 = w[4 * (i - 1) + 1]!;
    let t2 = w[4 * (i - 1) + 2]!;
    let t3 = w[4 * (i - 1) + 3]!;
    if (i % 8 === 0) {
      // RotWord y SubWord, luego XOR con Rcon
      const r0 = SBOX[t1]! ^ rcon;
      const r1 = SBOX[t2]!;
      const r2 = SBOX[t3]!;
      const r3 = SBOX[t0]!;
      t0 = r0;
      t1 = r1;
      t2 = r2;
      t3 = r3;
      rcon = xtime(rcon);
    } else if (i % 8 === 4) {
      t0 = SBOX[t0]!;
      t1 = SBOX[t1]!;
      t2 = SBOX[t2]!;
      t3 = SBOX[t3]!;
    }
    w[4 * i] = w[4 * (i - 8)]! ^ t0;
    w[4 * i + 1] = w[4 * (i - 8) + 1]! ^ t1;
    w[4 * i + 2] = w[4 * (i - 8) + 2]! ^ t2;
    w[4 * i + 3] = w[4 * (i - 8) + 3]! ^ t3;
  }
  return w;
}

/** Las 60 palabras de la expansión como enteros de 32 bits (big-endian), para `encryptWords`. */
export function roundKeyWords(roundKeys: Uint8Array): Uint32Array {
  if (roundKeys.length !== 240) throw new Error('Se esperan las 240 bytes de la expansión de AES-256');
  const w = new Uint32Array(60);
  for (let i = 0; i < 60; i++) {
    w[i] = ((roundKeys[4 * i]! << 24) | (roundKeys[4 * i + 1]! << 16) | (roundKeys[4 * i + 2]! << 8) | roundKeys[4 * i + 3]!) >>> 0;
  }
  return w;
}

/** Atajo: la clave de 32 bytes expandida directamente en palabras. */
export const keySchedule = (key: Uint8Array): Uint32Array => roundKeyWords(expandKey(key));

// --- Versión de referencia, paso a paso ----------------------------------------------------------

function addRoundKey(s: Uint8Array, rk: Uint8Array, round: number): void {
  const off = 16 * round;
  for (let i = 0; i < 16; i++) s[i]! ^= rk[off + i]!;
}

function subBytes(s: Uint8Array): void {
  for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]!]!;
}

/** La fila r se desplaza r posiciones a la izquierda. */
function shiftRows(s: Uint8Array): void {
  const t = s.slice();
  for (let r = 1; r < 4; r++) {
    for (let c = 0; c < 4; c++) s[r + 4 * c] = t[r + 4 * ((c + r) & 3)]!;
  }
}

/** Cada columna se multiplica por la matriz [2 3 1 1; 1 2 3 1; 1 1 2 3; 3 1 1 2]. */
function mixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c++) {
    const a0 = s[4 * c]!;
    const a1 = s[4 * c + 1]!;
    const a2 = s[4 * c + 2]!;
    const a3 = s[4 * c + 3]!;
    s[4 * c] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
    s[4 * c + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
    s[4 * c + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
    s[4 * c + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
  }
}

/** Cifra un bloque de 16 bytes con las claves de ronda ya expandidas, paso a paso como el estándar. */
export function encryptBlockReference(roundKeys: Uint8Array, block: Uint8Array): Uint8Array {
  if (block.length !== 16) throw new Error('El bloque AES debe tener 16 bytes');
  const s = block.slice();
  addRoundKey(s, roundKeys, 0);
  for (let round = 1; round < 14; round++) {
    subBytes(s);
    shiftRows(s);
    mixColumns(s);
    addRoundKey(s, roundKeys, round);
  }
  subBytes(s);
  shiftRows(s);
  addRoundKey(s, roundKeys, 14); // la última ronda no tiene MixColumns
  return s;
}

// --- Versión con tablas T ------------------------------------------------------------------------

/**
 * Cifra el bloque `input` (4 palabras big-endian) y deja el resultado en `out`. Cada palabra es una
 * columna del estado. En las rondas 1 a 13, cada columna de salida es la XOR de cuatro búsquedas en
 * las tablas T (SubBytes + ShiftRows + MixColumns) y su palabra de clave. La ronda 14 usa la S-box sola.
 */
export function encryptWords(w: Uint32Array, input: Uint32Array, out: Uint32Array): void {
  let s0 = (input[0]! ^ w[0]!) >>> 0;
  let s1 = (input[1]! ^ w[1]!) >>> 0;
  let s2 = (input[2]! ^ w[2]!) >>> 0;
  let s3 = (input[3]! ^ w[3]!) >>> 0;
  let k = 4;
  for (let round = 1; round < 14; round++) {
    const t0 = T0[s0 >>> 24]! ^ T1[(s1 >>> 16) & 255]! ^ T2[(s2 >>> 8) & 255]! ^ T3[s3 & 255]! ^ w[k]!;
    const t1 = T0[s1 >>> 24]! ^ T1[(s2 >>> 16) & 255]! ^ T2[(s3 >>> 8) & 255]! ^ T3[s0 & 255]! ^ w[k + 1]!;
    const t2 = T0[s2 >>> 24]! ^ T1[(s3 >>> 16) & 255]! ^ T2[(s0 >>> 8) & 255]! ^ T3[s1 & 255]! ^ w[k + 2]!;
    const t3 = T0[s3 >>> 24]! ^ T1[(s0 >>> 16) & 255]! ^ T2[(s1 >>> 8) & 255]! ^ T3[s2 & 255]! ^ w[k + 3]!;
    s0 = t0 >>> 0;
    s1 = t1 >>> 0;
    s2 = t2 >>> 0;
    s3 = t3 >>> 0;
    k += 4;
  }
  out[0] = lastRound(s0, s1, s2, s3, w[56]!);
  out[1] = lastRound(s1, s2, s3, s0, w[57]!);
  out[2] = lastRound(s2, s3, s0, s1, w[58]!);
  out[3] = lastRound(s3, s0, s1, s2, w[59]!);
}

/** Ronda final de una columna: SubBytes + ShiftRows (sin MixColumns) + AddRoundKey. */
function lastRound(a: number, b: number, c: number, d: number, key: number): number {
  return (((SBOX[a >>> 24]! << 24) | (SBOX[(b >>> 16) & 255]! << 16) | (SBOX[(c >>> 8) & 255]! << 8) | SBOX[d & 255]!) ^ key) >>> 0;
}

/** Cifra un bloque de 16 bytes (versión con tablas). */
export function encryptBlock(roundKeys: Uint8Array, block: Uint8Array): Uint8Array {
  if (block.length !== 16) throw new Error('El bloque AES debe tener 16 bytes');
  const words = new Uint32Array(4);
  const out = new Uint32Array(4);
  readWords(block, 0, words);
  encryptWords(roundKeyWords(roundKeys), words, out);
  const result = new Uint8Array(16);
  writeWords(out, result, 0);
  return result;
}

/** 16 bytes desde `off` → 4 palabras big-endian. */
export function readWords(bytes: Uint8Array, off: number, out: Uint32Array): void {
  for (let i = 0; i < 4; i++) {
    const p = off + 4 * i;
    out[i] = ((bytes[p]! << 24) | (bytes[p + 1]! << 16) | (bytes[p + 2]! << 8) | bytes[p + 3]!) >>> 0;
  }
}

/** 4 palabras → 16 bytes big-endian desde `off`. */
export function writeWords(words: Uint32Array, out: Uint8Array, off: number): void {
  for (let i = 0; i < 4; i++) {
    const v = words[i]!;
    const p = off + 4 * i;
    out[p] = v >>> 24;
    out[p + 1] = (v >>> 16) & 255;
    out[p + 2] = (v >>> 8) & 255;
    out[p + 3] = v & 255;
  }
}
