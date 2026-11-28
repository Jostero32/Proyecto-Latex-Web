/**
 * DES implementado a mano (FIPS 46-3). SOLO PARA DEMOSTRACION.
 *
 * DES usa una clave efectiva de 56 bits: se puede romper por fuerza bruta. En el proyecto
 * se incluye para mostrar la estructura Feistel y para la demo de fuerza bruta sobre un
 * espacio de claves reducido. NUNCA debe proteger datos reales (para eso esta AES-256-GCM).
 *
 * Por claridad se trabaja con arreglos de bits (cada elemento es 0 o 1); no es rapido.
 */
import type { CryptoCipher } from './cipher';

// Las tablas son las del estandar y usan numeracion de bits desde 1.
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

const SBOXES: number[][] = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
   4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
   0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
   13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
   10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
   4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
   9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
   1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
   7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

function bytesToBits(bytes: Uint8Array): number[] {
  const bits: number[] = [];
  for (const b of bytes) for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  return bits;
}

function bitsToBytes(bits: number[]): Uint8Array {
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i++) out[i >> 3]! |= bits[i]! << (7 - (i & 7));
  return out;
}

const permute = (bits: number[], table: number[]): number[] => table.map((p) => bits[p - 1]!);
const rotateLeft = (bits: number[], n: number): number[] => bits.slice(n).concat(bits.slice(0, n));
const xor = (a: number[], b: number[]): number[] => a.map((v, i) => v ^ b[i]!);

/** Genera las 16 subclaves de 48 bits. Los bits de paridad (8, 16, ...) se ignoran en PC1. */
export function desKeySchedule(key: Uint8Array): number[][] {
  if (key.length !== 8) throw new Error('DES requiere una clave de 8 bytes');
  const cd = permute(bytesToBits(key), PC1); // 56 bits
  let c = cd.slice(0, 28);
  let d = cd.slice(28);
  const subkeys: number[][] = [];
  for (const s of SHIFTS) {
    c = rotateLeft(c, s);
    d = rotateLeft(d, s);
    subkeys.push(permute(c.concat(d), PC2));
  }
  return subkeys;
}

/** Funcion de Feistel f(R, K): expansion, XOR con la subclave, 8 S-boxes y permutacion P. */
function feistel(r: number[], subkey: number[]): number[] {
  const x = xor(permute(r, E), subkey);
  const out: number[] = [];
  for (let i = 0; i < 8; i++) {
    const g = x.slice(6 * i, 6 * i + 6);
    const row = (g[0]! << 1) | g[5]!;
    const col = (g[1]! << 3) | (g[2]! << 2) | (g[3]! << 1) | g[4]!;
    const v = SBOXES[i]![row * 16 + col]!;
    out.push((v >> 3) & 1, (v >> 2) & 1, (v >> 1) & 1, v & 1);
  }
  return permute(out, P);
}

/** Procesa un bloque de 8 bytes. Descifrar = mismas rondas con las subclaves en orden inverso. */
export function desBlock(block: Uint8Array, subkeys: number[][], decrypt = false): Uint8Array {
  if (block.length !== 8) throw new Error('El bloque DES debe tener 8 bytes');
  const bits = permute(bytesToBits(block), IP);
  let l = bits.slice(0, 32);
  let r = bits.slice(32);
  for (let round = 0; round < 16; round++) {
    const k = subkeys[decrypt ? 15 - round : round]!;
    const next = xor(l, feistel(r, k));
    l = r;
    r = next;
  }
  // Tras la ultima ronda se intercambian las mitades antes de la permutacion final
  return bitsToBytes(permute(r.concat(l), FP));
}

/** DES en modo CBC con relleno PKCS#7. Formato de salida: solo el texto cifrado (el IV va aparte). */
export class Des implements CryptoCipher {
  encrypt(data: Uint8Array, key: Uint8Array, iv?: Uint8Array): Uint8Array {
    if (!iv || iv.length !== 8) throw new Error('DES-CBC requiere IV de 8 bytes');
    const subkeys = desKeySchedule(key);
    const pad = 8 - (data.length % 8);
    const padded = new Uint8Array(data.length + pad).fill(pad);
    padded.set(data);
    const out = new Uint8Array(padded.length);
    let prev = iv;
    for (let off = 0; off < padded.length; off += 8) {
      const block = padded.slice(off, off + 8);
      for (let i = 0; i < 8; i++) block[i]! ^= prev[i]!;
      prev = desBlock(block, subkeys);
      out.set(prev, off);
    }
    return out;
  }

  decrypt(data: Uint8Array, key: Uint8Array, iv?: Uint8Array): Uint8Array {
    if (!iv || iv.length !== 8) throw new Error('DES-CBC requiere IV de 8 bytes');
    if (data.length === 0 || data.length % 8 !== 0) throw new Error('Texto cifrado DES invalido');
    const subkeys = desKeySchedule(key);
    const out = new Uint8Array(data.length);
    let prev = iv;
    for (let off = 0; off < data.length; off += 8) {
      const block = data.slice(off, off + 8);
      const plain = desBlock(block, subkeys, true);
      for (let i = 0; i < 8; i++) out[off + i] = plain[i]! ^ prev[i]!;
      prev = block;
    }
    const pad = out[out.length - 1]!;
    if (pad < 1 || pad > 8) throw new Error('Relleno DES invalido');
    return out.slice(0, out.length - pad);
  }
}

/**
 * Demo de fuerza bruta con espacio de claves REDUCIDO.
 * Se conoce un par (texto plano, cifrado) de un bloque. Se fijan los 56 - unknownBits bits altos
 * de la clave y se prueban todas las 2^unknownBits combinaciones de los bits bajos.
 * Con unknownBits = 56 seria el ataque real: 2^56 claves (inviable aqui, factible con hardware dedicado).
 */
export function bruteForceDemo(
  knownPlain: Uint8Array,
  knownCipher: Uint8Array,
  key56Prefix: bigint,
  unknownBits: number,
): { key: Uint8Array | null; tried: number; ms: number } {
  if (unknownBits < 1 || unknownBits > 24) throw new Error('Use entre 1 y 24 bits desconocidos en la demo');
  const start = Date.now();
  const total = 1 << unknownBits;
  const base = key56Prefix << BigInt(unknownBits);
  for (let guess = 0; guess < total; guess++) {
    const key56 = base | BigInt(guess);
    const key = key56ToKey(key56);
    const out = desBlock(knownPlain, desKeySchedule(key));
    if (out.every((b, i) => b === knownCipher[i])) {
      return { key, tried: guess + 1, ms: Date.now() - start };
    }
  }
  return { key: null, tried: total, ms: Date.now() - start };
}

/** Convierte 56 bits en una clave DES de 8 bytes: 7 bits utiles por byte + bit de paridad impar. */
export function key56ToKey(key56: bigint): Uint8Array {
  const key = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    const seven = Number((key56 >> BigInt(49 - 7 * i)) & 0x7fn);
    let ones = 0;
    for (let b = 0; b < 7; b++) ones += (seven >> b) & 1;
    key[i] = (seven << 1) | (ones % 2 === 0 ? 1 : 0);
  }
  return key;
}
