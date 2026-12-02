// Contratos de /api/auth. Ver docs/specs/auth.md.

/** El usuario como lo ve la API (sin hash de contraseña). Fechas en ISO 8601. */
export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
  privacy: { version: string; acceptedAt: string } | null;
}

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 256;

export type AuthErrorCode = 'invalid_email' | 'weak_password' | 'invalid_name' | 'email_taken' | 'invalid_credentials'
  | 'google_link_required' | 'google_account_conflict' | 'privacy_acceptance_required' | 'privacy_version_changed';

export interface AuthProvidersResponse { google: boolean; emailInvitations: boolean }

export interface RegisterRequest { email: string; password: string; name?: string }
export interface LoginRequest { email: string; password: string }
export interface AuthResponse { user: PublicUser }

export interface AcceptPrivacyRequest { accepted: boolean; version: string }
/**
 * Respuesta de login, registro y entrega única tras Google: protegida por TLS. `txKeyOtp` es
 * la clave de sesión K_tx cifrada con OTP (K_tx XOR el pad de un solo uso que mandó el cliente en
 * X-Lw-Otp-Pad; 32 bytes en base64url) y `serverTime`, para corregir el reloj del cliente
 * (la ventana del anti-replay es de ±60 s). Ver docs/specs/cifrado.md.
 */
export interface SessionResponse { user: PublicUser; txKeyOtp: string; serverTime: string }

/** Vida de la sesión: sin actividad y absoluta. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
