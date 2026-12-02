export const SERVICE_NAMES = ['web', 'server', 'compiler'] as const;

export type ServiceName = (typeof SERVICE_NAMES)[number];

export const COMPILE_QUEUE = 'compile';

export * from './api/auth';
export * from './at-rest';
export * from './channel';
export * from './api/projects';
export * from './compilation';
// Núcleo criptográfico (docs/specs/cifrado.md). DES y OTP no se exportan: solo demo y pruebas.
export { bytesToBase64Url, base64ToBytes, bytesToHex, concat, equalConstTime, fromUtf8, hexToBytes, utf8 } from './crypto/cipher';
export { aesCmac, CMAC_LENGTH } from './crypto/cmac';
export { GcmAuthError, IV_LENGTH, KEY_LENGTH, SEAL_OVERHEAD, TAG_LENGTH, open, seal } from './crypto/gcm';
export { randomBytes } from './crypto/random';
export * from './env';
export * from './email';
export * from './project-paths';

export * from './privacy';

export * from './api/audit';
