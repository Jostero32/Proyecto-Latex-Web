// Cuentas y sesiones. Ver docs/specs/auth.md y docs/specs/cifrado.md (clave de sesión K_tx).
// node:crypto: solo hash SHA-256 del token y bytes aleatorios; ningún cifrado.
import { createHash, randomBytes } from 'node:crypto';
import { openAtRest, sealAtRest, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, type KeyRing } from '@latexweb/shared';
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { isUniqueViolation, type Db } from '../../db';
import { privacyAcceptances, sessions, users } from '../../schema';
import { getDummyHash, hashPassword, isValidPassword, normalizeEmail, verifyPassword } from './passwords';

/** La última actividad se escribe como mucho una vez por minuto. */
const TOUCH_INTERVAL_MS = 60 * 1000;
const NAME_MAX = 100;
const UNSAFE_NAME_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069\u200e\u200f]/u;

// Contratos compartidos con la web (shared/src/api/auth.ts).
import { PRIVACY_NOTICE, type AuthErrorCode, type PublicUser } from '@latexweb/shared';
export type { AuthErrorCode, PublicUser };

export class AuthError extends Error {
  override name = 'AuthError';
  constructor(readonly code: AuthErrorCode, message: string) {
    super(message);
  }
}

export interface SessionResult {
  user: PublicUser;
  /** Token para la cookie. Solo existe aquí: en la base se guarda su sha256. */
  token: string;
  /** Clave de sesión K_tx (32 bytes). En la base va sellada con la clave de reposo. */
  txKey: Uint8Array;
  expiresAt: Date;
}

/** Identidad verificada por el proveedor OIDC del servidor; nunca tomada directamente del cliente. */
export interface GoogleIdentity {
  subject: string;
  email: string;
  name?: string;
}

/** Una sesión válida: su usuario y su clave de sesión. */
export interface ActiveSession {
  user: PublicUser;
  txKey: Uint8Array;
}

export interface AuthService {
  register(input: { email: unknown; password: unknown; name?: unknown }): Promise<SessionResult>;
  login(input: { email: unknown; password: unknown }): Promise<SessionResult>;
  loginWithGoogle(identity: GoogleIdentity, linkUserId?: string): Promise<SessionResult>;
  /** Sesión válida (marca la actividad), o null si el token no existe o venció. */
  getSession(token: string): Promise<ActiveSession | null>;
  /** Usuario de una sesión válida, o null (token desconocido o vencido). */
  getUserBySessionToken(token: string): Promise<PublicUser | null>;
  acceptPrivacy(userId: string, input: { accepted: unknown; version: unknown }): Promise<PublicUser>;
  logout(token: string): Promise<void>;
  sweepExpiredSessions(): Promise<number>;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface AuthOptions {
  /** Clave de reposo: sella K_tx en `sessions.tx_key_enc`. */
  atRest: KeyRing;
  now?: () => Date;
  idleMs?: number;
  absoluteMs?: number;
}

/** AAD de K_tx en reposo: liga la clave a su fila. */
export const txKeyAad = (sessionId: string) => ['sessions', 'tx_key_enc', sessionId];

export function createAuthService(db: Db, options: AuthOptions): AuthService {
  const now = options.now ?? (() => new Date());
  const idleMs = options.idleMs ?? SESSION_IDLE_MS;
  const absoluteMs = options.absoluteMs ?? SESSION_ABSOLUTE_MS;
  const { atRest } = options;

  async function startSession(user: typeof users.$inferSelect): Promise<SessionResult> {
    const token = randomBytes(32).toString('base64url');
    const txKey = new Uint8Array(randomBytes(32));
    const id = hashToken(token);
    const start = now();
    const expiresAt = new Date(start.getTime() + absoluteMs);
    const sealed = sealAtRest(atRest, txKeyAad(id), txKey);
    await db.insert(sessions).values({ id, userId: user.id, expiresAt, lastSeenAt: start, txKeyEnc: sealed.data, keyVersion: sealed.keyVersion });
    const [acceptance] = await db.select().from(privacyAcceptances).where(and(
      eq(privacyAcceptances.userId, user.id), eq(privacyAcceptances.version, PRIVACY_NOTICE.version),
    ));
    return { user: toPublic(user, acceptance), token, txKey, expiresAt };
  }

  async function getSession(token: string): Promise<ActiveSession | null> {
    if (!token) return null;
    const id = hashToken(token);
    const [row] = await db
      .select({ user: users, expiresAt: sessions.expiresAt, lastSeenAt: sessions.lastSeenAt, txKeyEnc: sessions.txKeyEnc, keyVersion: sessions.keyVersion, acceptance: privacyAcceptances })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(privacyAcceptances, and(eq(privacyAcceptances.userId, users.id), eq(privacyAcceptances.version, PRIVACY_NOTICE.version)))
      .where(eq(sessions.id, id));
    if (!row) return null;
    const current = now();
    if (row.expiresAt <= current || row.lastSeenAt.getTime() + idleMs <= current.getTime()) {
      // Vencida: se borra y con ella K_tx.
      await db.delete(sessions).where(eq(sessions.id, id)).catch(() => undefined);
      return null;
    }
    if (current.getTime() - row.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
      await db.update(sessions).set({ lastSeenAt: current }).where(eq(sessions.id, id));
    }
    return { user: toPublic(row.user, row.acceptance ?? undefined), txKey: openAtRest(atRest, row.keyVersion, txKeyAad(id), row.txKeyEnc) };
  }

  return {
    async register({ email, password, name }) {
      const normalized = normalizeEmail(email);
      if (!normalized) throw new AuthError('invalid_email', 'Email inválido');
      if (!isValidPassword(password)) {
        throw new AuthError('weak_password', 'La contraseña debe tener entre 10 y 256 caracteres');
      }
      let cleanName: string | null = null;
      if (name !== undefined && name !== null && name !== '') {
        // Sin caracteres de control (Postgres rechaza NUL → 500) ni de control bidi (suplantación en la UI).
        if (typeof name !== 'string' || name.trim().length === 0 || name.length > NAME_MAX || UNSAFE_NAME_CHARACTERS.test(name)) {
          throw new AuthError('invalid_name', `El nombre debe tener entre 1 y ${NAME_MAX} caracteres`);
        }
        cleanName = name.trim();
      }
      const passwordHash = await hashPassword(password);
      try {
        const [user] = await db.insert(users).values({ email: normalized, name: cleanName, passwordHash }).returning();
        if (!user) throw new Error('el INSERT de users no devolvió la fila');
        return await startSession(user);
      } catch (error) {
        if (isUniqueViolation(error)) throw new AuthError('email_taken', 'Ya existe una cuenta con ese email');
        throw error;
      }
    },

    async login({ email, password }) {
      const normalized = normalizeEmail(email);
      const user = normalized ? await db.query.users.findFirst({ where: eq(users.email, normalized) }) : undefined;
      // Siempre se verifica un hash, exista o no el usuario: el tiempo no revela qué cuentas existen.
      // Una contraseña fuera de rango se reemplaza por '' antes de hashear (nunca se hashea una
      // entrada enorme), y se sigue verificando para mantener el mismo tiempo.
      const candidate = isValidPassword(password) ? password : '';
      const ok = await verifyPassword(user?.passwordHash ?? (await getDummyHash()), candidate);
      if (!user || !user.passwordHash || !ok || candidate === '') {
        throw new AuthError('invalid_credentials', 'Email o contraseña incorrectos');
      }
      return startSession(user);
    },

    async loginWithGoogle(identity, linkUserId) {
      const email = normalizeEmail(identity.email);
      if (!email || !/^[\x21-\x7e]{1,255}$/.test(identity.subject)) throw new AuthError('invalid_credentials', 'Identidad de Google inválida');
      let user;
      try {
        user = await db.transaction(async (tx) => {
          const linked = await tx.query.users.findFirst({ where: eq(users.googleSubject, identity.subject) });
          if (linked) {
            if (linkUserId && linked.id !== linkUserId) throw new AuthError('google_account_conflict', 'La cuenta de Google ya está vinculada');
            const [refreshed] = await tx.update(users).set({ googleEmail: email }).where(eq(users.id, linked.id)).returning();
            return refreshed!;
          }
          if (linkUserId) {
            const target = await tx.query.users.findFirst({ where: eq(users.id, linkUserId) });
            if (!target || target.email !== email || target.googleSubject) {
              throw new AuthError('google_account_conflict', 'El email de Google debe coincidir con el de tu cuenta');
            }
            // La actualización condicional evita sustituir otra vinculación concurrente.
            const [updated] = await tx.update(users).set({ googleSubject: identity.subject, googleEmail: email })
              .where(and(eq(users.id, linkUserId), isNull(users.googleSubject))).returning();
            if (!updated) throw new AuthError('google_account_conflict', 'La cuenta ya se vinculó');
            return updated;
          }
          const existing = await tx.query.users.findFirst({ where: eq(users.email, email) });
          if (existing) throw new AuthError('google_link_required', 'Entrá con tu contraseña y vinculá Google desde tu cuenta');
          const name = typeof identity.name === 'string' && !UNSAFE_NAME_CHARACTERS.test(identity.name)
            ? identity.name.trim().slice(0, NAME_MAX) || null : null;
          const [created] = await tx.insert(users).values({ email, name, googleSubject: identity.subject, googleEmail: email }).returning();
          if (!created) throw new Error('no se creó el usuario de Google');
          return created;
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new AuthError('google_account_conflict', 'La cuenta cambió; volvé a intentar');
        throw error;
      }
      return startSession(user);
    },

    getSession,

    async getUserBySessionToken(token) {
      return (await getSession(token))?.user ?? null;
    },

    async acceptPrivacy(userId, input) {
      if (input.accepted !== true) throw new AuthError('privacy_acceptance_required', 'Marca la casilla para aceptar expresamente el aviso');
      if (input.version !== PRIVACY_NOTICE.version) throw new AuthError('privacy_version_changed', 'El aviso cambió; vuelve a cargarlo antes de aceptar');
      return db.transaction(async (tx) => {
        const [user] = await tx.select().from(users).where(eq(users.id, userId));
        if (!user) throw new AuthError('invalid_credentials', 'Sesión inválida');
        await tx.insert(privacyAcceptances).values({ userId, version: PRIVACY_NOTICE.version, acceptedAt: now() }).onConflictDoNothing();
        const [acceptance] = await tx.select().from(privacyAcceptances).where(and(
          eq(privacyAcceptances.userId, userId), eq(privacyAcceptances.version, PRIVACY_NOTICE.version),
        ));
        return toPublic(user, acceptance);
      });
    },

    async logout(token) {
      if (!token) return;
      await db.delete(sessions).where(eq(sessions.id, hashToken(token)));
    },

    async sweepExpiredSessions() {
      const current = now();
      const deleted = await db
        .delete(sessions)
        .where(or(lte(sessions.expiresAt, current), lte(sessions.lastSeenAt, new Date(current.getTime() - idleMs))))
        .returning({ id: sessions.id });
      return deleted.length;
    },
  };
}

function toPublic(user: { id: string; email: string; name: string | null; createdAt: Date }, acceptance?: typeof privacyAcceptances.$inferSelect): PublicUser {
  return { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt.toISOString(),
    privacy: acceptance ? { version: acceptance.version, acceptedAt: acceptance.acceptedAt.toISOString() } : null };
}

