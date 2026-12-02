// Lectura validada de variables de entorno para los config.ts de las apps. TS puro: recibe el
// entorno como objeto (no usa process.env), así que web también puede importar el paquete.

import type { KeyRing } from './at-rest';
import { base64ToBytes } from './crypto/cipher';

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Entero positivo; una variable ausente o vacía usa `fallback`. */
export function envPositiveInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} debe ser un entero positivo: "${raw}"`);
  return value;
}

/** Número positivo (admite decimales). */
export function envPositiveNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new ConfigError(`${name} debe ser un número positivo: "${raw}"`);
  return value;
}

/** Clave de 32 bytes en base64 (o base64url). Obligatoria: no hay valor por defecto para una clave. */
export function envKey(env: Env, name: string): Uint8Array {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') throw new ConfigError(`Falta ${name} (ver .env.example)`);
  return parseKey(raw.trim(), name);
}

function parseKey(raw: string, name: string): Uint8Array {
  let key: Uint8Array;
  try {
    key = base64ToBytes(raw);
  } catch {
    throw new ConfigError(`${name}: la clave no es base64 válido`);
  }
  if (key.length !== 32) throw new ConfigError(`${name}: la clave debe tener 32 bytes (tiene ${key.length})`);
  return key;
}

/**
 * Anillo de claves de reposo: `AT_REST_KEYS=1:<base64>,2:<base64>` y `AT_REST_KEY_VERSION=2` (la de
 * cifrar). Las dos son obligatorias. La versión 0 está reservada para el texto plano legado.
 */
export function envKeyRing(env: Env): KeyRing {
  const raw = env.AT_REST_KEYS;
  if (raw === undefined || raw.trim() === '') throw new ConfigError('Falta AT_REST_KEYS (ver .env.example)');
  const keys = new Map<number, Uint8Array>();
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const match = /^([1-9][0-9]{0,4}):(.+)$/.exec(entry);
    const version = match ? Number(match[1]) : Number.NaN;
    if (!match || version > 32767) throw new ConfigError('AT_REST_KEYS debe tener la forma 1:<base64>,2:<base64> (versiones 1 a 32767)');
    if (keys.has(version)) throw new ConfigError(`AT_REST_KEYS repite la versión ${version}`);
    keys.set(version, parseKey(match[2]!, `AT_REST_KEYS (versión ${version})`));
  }
  const current = Number(env.AT_REST_KEY_VERSION ?? '');
  if (!Number.isInteger(current) || !keys.has(current)) {
    throw new ConfigError('AT_REST_KEY_VERSION debe ser una de las versiones de AT_REST_KEYS');
  }
  return { current, keys };
}

/** Tamaño con el formato de Docker: `256m`, `1g`, `512k`. */
export function envSize(env: Env, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[1-9][0-9]*[kmg]$/.test(raw)) throw new ConfigError(`${name} debe tener la forma 256m o 1g: "${raw}"`);
  return raw;
}
