// Cifrado en reposo (docs/specs/cifrado.md, "Cifrado en reposo"): AES-256-GCM con una clave versionada.
// El AAD liga cada dato a su lugar (tabla|columna|fila u objeto) y a la versión de la clave: un dato
// copiado a otra fila u objeto no se descifra. Lo usan server y compiler.
import { utf8 } from './crypto/cipher';
import { aesCmac } from './crypto/cmac';
import { open, seal } from './crypto/gcm';

/** Claves de reposo por versión y la versión con la que se cifra. */
export interface KeyRing {
  current: number;
  keys: ReadonlyMap<number, Uint8Array>;
}

/** Versión 0: texto plano legado, anterior al cifrado. Solo lo lee la migración de datos legados. */
export const LEGACY_KEY_VERSION = 0;

export class KeyVersionError extends Error {
  override name = 'KeyVersionError';
  constructor(version: number) {
    super(`No hay clave de reposo para la versión ${version}`);
  }
}

/** `lw1|<partes>|v<versión>`: p. ej. `lw1|sessions|tx_key_enc|<id>|v2`. */
export function atRestAad(parts: readonly string[], version: number): Uint8Array {
  return utf8(`lw1|${parts.join('|')}|v${version}`);
}

function keyFor(ring: KeyRing, version: number): Uint8Array {
  const key = ring.keys.get(version);
  if (!key) throw new KeyVersionError(version);
  return key;
}

/**
 * Clave derivada de la clave de reposo de una versión: los primeros `length` bytes (≤ 16) de
 * AES-CMAC(clave, etiqueta). Rota junto con la de reposo y no hay que configurarla aparte.
 */
export function deriveKey(ring: KeyRing, version: number, label: string, length: number): Uint8Array {
  if (length < 1 || length > 16) throw new Error('Una clave derivada mide entre 1 y 16 bytes');
  return aesCmac(keyFor(ring, version), utf8(label)).slice(0, length);
}

/** Cifra con la versión actual del anillo. */
export function sealAtRest(ring: KeyRing, parts: readonly string[], plaintext: Uint8Array): { data: Uint8Array; keyVersion: number } {
  const version = ring.current;
  return { data: seal(keyFor(ring, version), plaintext, atRestAad(parts, version)), keyVersion: version };
}

/** Descifra un dato cifrado con `keyVersion`. Lanza si falta la clave o la etiqueta no coincide. */
export function openAtRest(ring: KeyRing, keyVersion: number, parts: readonly string[], data: Uint8Array): Uint8Array {
  return open(keyFor(ring, keyVersion), data, atRestAad(parts, keyVersion));
}

// --- Dato con la versión adentro (objetos de MinIO y jobs de Redis) --------------------------------
// "LWE1" ‖ versión (u16) ‖ sellado. La versión va dentro del AAD, así que cambiarla rompe la etiqueta.

const MAGIC = [0x4c, 0x57, 0x45, 0x31]; // "LWE1"
const HEADER_BYTES = MAGIC.length + 2;

export function sealVersioned(ring: KeyRing, parts: readonly string[], plaintext: Uint8Array): Uint8Array {
  const { data, keyVersion } = sealAtRest(ring, parts, plaintext);
  const out = new Uint8Array(HEADER_BYTES + data.length);
  out.set(MAGIC);
  out[4] = keyVersion >>> 8;
  out[5] = keyVersion & 255;
  out.set(data, HEADER_BYTES);
  return out;
}

/** Versión de la clave de un dato versionado; null si no tiene el encabezado (texto plano legado). */
export function versionOf(blob: Uint8Array): number | null {
  if (blob.length < HEADER_BYTES || MAGIC.some((b, i) => blob[i] !== b)) return null;
  return (blob[4]! << 8) | blob[5]!;
}

export function openVersioned(ring: KeyRing, parts: readonly string[], blob: Uint8Array): Uint8Array {
  const version = versionOf(blob);
  if (version === null) throw new Error('El dato no está cifrado con el formato del sistema');
  return openAtRest(ring, version, parts, blob.subarray(HEADER_BYTES));
}

/** AAD de un objeto de MinIO: su clave de origen (la de una copia es la del original). */
export const objectAad = (originKey: string): string[] => ['s3', originKey];
