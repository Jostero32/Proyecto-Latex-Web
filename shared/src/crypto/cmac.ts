// AES-256-CMAC implementado a mano (NIST SP 800-38B, RFC 4493). Un MAC determinista: el mismo
// mensaje con la misma clave da siempre la misma etiqueta, y sin la clave no se puede calcular.
// En el sistema es el índice ciego de las rutas (`files.path_key`, docs/specs/cifrado.md): permite el
// índice único y la búsqueda por ruta sin guardar la ruta ni un hash adivinable de ella.
//
//   L  = E_K(0^128)
//   K1 = L << 1, XOR 0x87 en el último byte si el bit alto de L era 1   (doblar en GF(2^128))
//   K2 = K1 << 1, ídem
//   El mensaje se parte en bloques de 16 bytes. El último: si está completo, XOR K1; si no (o el
//   mensaje es vacío), se rellena con 0x80 00… y XOR K2. Luego CBC-MAC con IV cero.
import { encryptWords, keySchedule } from './aes256';

export const CMAC_LENGTH = 16;

/** Multiplica por x en GF(2^128) con la convención de CMAC (big-endian; R = 0x87). */
function double(block: Uint8Array): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 15; i++) out[i] = ((block[i]! << 1) | (block[i + 1]! >> 7)) & 0xff;
  out[15] = (block[15]! << 1) & 0xff;
  if (block[0]! & 0x80) out[15]! ^= 0x87;
  return out;
}

function toWords(block: Uint8Array, out: Uint32Array): void {
  for (let i = 0; i < 4; i++) out[i] = ((block[4 * i]! << 24) | (block[4 * i + 1]! << 16) | (block[4 * i + 2]! << 8) | block[4 * i + 3]!) >>> 0;
}

function toBytes(words: Uint32Array): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = (words[i >> 2]! >>> (24 - 8 * (i & 3))) & 255;
  return out;
}

export function aesCmac(key: Uint8Array, message: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('AES-256-CMAC requiere una clave de 32 bytes');
  const w = keySchedule(key);
  const state = new Uint32Array(4);
  const next = new Uint32Array(4);
  encryptWords(w, state, next);
  const k1 = double(toBytes(next));
  const k2 = double(k1);

  const blocks = Math.max(1, Math.ceil(message.length / 16));
  const lastComplete = message.length > 0 && message.length % 16 === 0;
  const block = new Uint8Array(16);
  const blockWords = new Uint32Array(4);
  state.fill(0);
  for (let b = 0; b < blocks; b++) {
    block.fill(0);
    const chunk = message.subarray(16 * b, 16 * b + 16);
    block.set(chunk);
    if (b === blocks - 1) {
      if (lastComplete) {
        for (let i = 0; i < 16; i++) block[i]! ^= k1[i]!;
      } else {
        block[chunk.length] = 0x80;
        for (let i = 0; i < 16; i++) block[i]! ^= k2[i]!;
      }
    }
    toWords(block, blockWords);
    for (let i = 0; i < 4; i++) blockWords[i] = (blockWords[i]! ^ state[i]!) >>> 0;
    encryptWords(w, blockWords, state);
  }
  return toBytes(state);
}
