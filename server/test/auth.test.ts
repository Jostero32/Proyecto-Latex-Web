import { TEST_PASSWORD } from './helpers';
// Auth de punta a punta (Fastify inject) contra Postgres real: registro, login, sesiones con su clave
// K_tx, vencimientos, CSRF y rate limit (en memoria). Ver docs/specs/auth.md y docs/specs/cifrado.md.
import { base64ToBytes, bytesToBase64Url, bytesToHex, newTxKeyPad, openAtRest, OTP_PAD_HEADER, unmaskTxKey } from '@latexweb/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb } from '../src/db';
import { hashToken, txKeyAad } from '../src/features/auth/service';
import { hashPassword, verifyPassword } from '../src/features/auth/passwords';
import { sessions, users } from '../src/schema';
import { ORIGIN, resetDb, sealedInject, TEST_AT_REST, testAuthService, testDb, testReplay } from './helpers';

const db = testDb();
afterAll(() => closeDb(db));

describe('API /api/auth', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await resetDb(db);
    // App nueva por test: el rate limit en memoria arranca de cero.
    app = await buildApp({ auth: { service: testAuthService(db), cookieSecure: false, replay: testReplay() } });
  });
  afterEach(async () => {
    await app.close();
  });

  const sid = (res: LightMyRequestResponse) => res.cookies.find((c) => c.name === 'sid');
  /** Pad de un solo uso de cada respuesta (OTP de la entrega de K_tx). */
  const pads = new WeakMap<LightMyRequestResponse, Uint8Array>();
  const post = async (path: string, payload: unknown, headers: Record<string, string> = { origin: ORIGIN }, cookie?: string) => {
    const { pad, header } = newTxKeyPad();
    const res = await app.inject({
      method: 'POST',
      url: path,
      payload: payload as object,
      headers: { [OTP_PAD_HEADER]: header, ...headers, ...(cookie ? { cookie: `sid=${cookie}` } : {}) },
    });
    pads.set(res, pad);
    return res;
  };
  /** La sesión de una respuesta de login o registro: cookie y K_tx (descifrada con el pad). */
  const session = (res: LightMyRequestResponse) => ({
    cookie: `sid=${sid(res)?.value}`,
    txKey: unmaskTxKey(res.json<{ txKeyOtp: string }>().txKeyOtp, pads.get(res)!.slice()),
  });
  type Session = ReturnType<typeof session>;
  const me = (s?: Session) => (s ? sealedInject(app, s, { method: 'GET', url: '/api/auth/me' }) : app.inject({ method: 'GET', url: '/api/auth/me' }));
  const logout = (s: Session) => sealedInject(app, s, { method: 'POST', url: '/api/auth/logout' });

  it('registro → me → logout → me 401 → login → me', async () => {
    const reg = await post('/api/auth/register', { email: 'Ana@Ejemplo.com', password: TEST_PASSWORD, name: 'Ana' });
    expect(reg.statusCode).toBe(201);
    expect(reg.json()).toMatchObject({ user: { email: 'ana@ejemplo.com', name: 'Ana' }, txKeyOtp: expect.any(String), serverTime: expect.any(String) });
    expect(reg.json()).not.toHaveProperty('txKey');
    const cookie = sid(reg);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    expect(cookie?.secure).toBeFalsy();
    const ana = session(reg);
    expect(ana.txKey.length).toBe(32);

    expect((await me(ana)).json()).toMatchObject({ user: { email: 'ana@ejemplo.com' } });

    const out = await logout(ana);
    expect(out.statusCode).toBe(204);
    expect(await db.$count(sessions)).toBe(0);
    expect((await me(ana)).statusCode).toBe(401);
    expect((await me()).json()).toEqual({ error: 'unauthenticated', message: 'Hay que iniciar sesión' });

    const login = await post('/api/auth/login', { email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    expect(login.statusCode).toBe(200);
    expect(session(login).txKey).not.toEqual(ana.txKey);
    expect((await me(session(login))).statusCode).toBe(200);
  });

  it('OTP: K_tx llega cifrada con el pad de un solo uso, nunca en claro; sin pad, 400 y no se crea nada', async () => {
    const reg = await post('/api/auth/register', { email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    const pad = pads.get(reg)!.slice();
    const masked = base64ToBytes(reg.json<{ txKeyOtp: string }>().txKeyOtp);
    const txKey = unmaskTxKey(reg.json<{ txKeyOtp: string }>().txKeyOtp, pad);
    // La clave real es la de la sesión guardada, y el cuerpo de la respuesta no la contiene.
    const [row] = await db.select().from(sessions);
    expect(openAtRest(TEST_AT_REST, row!.keyVersion, txKeyAad(row!.id), row!.txKeyEnc)).toEqual(txKey);
    expect(masked).not.toEqual(txKey);
    expect(reg.body).not.toContain(bytesToBase64Url(txKey));
    expect(pad.every((b) => b === 0)).toBe(true); // descifrar destruye el pad

    for (const header of [undefined, 'corto', bytesToBase64Url(new Uint8Array(16))]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: { origin: ORIGIN, ...(header === undefined ? {} : { [OTP_PAD_HEADER]: header }) },
        payload: { email: 'sin-pad@ejemplo.com', password: TEST_PASSWORD },
      });
      expect([res.statusCode, res.json().error]).toEqual([400, 'otp_required']);
    }
    expect(await db.$count(users)).toBe(1);
  });

  it('errores con forma { error, message }: duplicado 409, contraseña débil 400, credenciales 401', async () => {
    await post('/api/auth/register', { email: 'a@b.cd', password: TEST_PASSWORD });
    expect((await post('/api/auth/register', { email: 'A@B.CD', password: TEST_PASSWORD })).json()).toMatchObject({ error: 'email_taken' });
    const weak = await post('/api/auth/register', { email: 'x@y.zz', password: 'corta' });
    expect(weak.statusCode).toBe(400);
    expect(weak.json()).toMatchObject({ error: 'weak_password' });
    const bad = await post('/api/auth/login', { email: 'a@b.cd', password: 'otra-clave-99' });
    const ghost = await post('/api/auth/login', { email: 'nadie@b.cd', password: 'otra-clave-99' });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toEqual(ghost.json());
  });

  it('el login rota la sesión: el token anterior deja de valer', async () => {
    const first = session(await post('/api/auth/register', { email: 'a@b.cd', password: TEST_PASSWORD }));
    const second = session(await post('/api/auth/login', { email: 'a@b.cd', password: TEST_PASSWORD }, { origin: ORIGIN }, first.cookie.slice(4)));
    expect(second.cookie).not.toBe(first.cookie);
    expect((await me(first)).statusCode).toBe(401);
    expect((await me(second)).statusCode).toBe(200);
  });

  it('CSRF: un POST con la cookie de sesión y sin Origin, o con Origin ajeno, da 403', async () => {
    const reg = await post('/api/auth/register', { email: 'a@b.cd', password: TEST_PASSWORD });
    const cookie = sid(reg)?.value;
    const noOrigin = await post('/api/auth/logout', {}, {}, cookie);
    expect(noOrigin.statusCode).toBe(403);
    expect(noOrigin.json()).toMatchObject({ error: 'forbidden_origin' });
    expect((await post('/api/auth/logout', {}, { origin: 'http://evil.com' }, cookie)).statusCode).toBe(403);
    expect((await me(session(reg))).statusCode).toBe(200); // la sesión sigue viva
    // Sin cookie (cliente que no es navegador) no aplica.
    expect((await post('/api/auth/login', { email: 'a@b.cd', password: TEST_PASSWORD }, {})).statusCode).toBe(200);
  });

  // Regresión: con app.rateLimit() solo corría el límite por IP.
  it('rate limit por email: desde IPs distintas contra la misma cuenta, el intento 11 da 429', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: `10.0.0.${i + 1}`,
        headers: { origin: ORIGIN, [OTP_PAD_HEADER]: newTxKeyPad().header },
        payload: { email: 'victima@b.cd', password: TEST_PASSWORD },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('las respuestas de auth no se cachean y un cuerpo enorme se rechaza', async () => {
    const res = await post('/api/auth/login', { email: 'a@b.cd', password: 'x'.repeat(10_000) });
    expect(res.statusCode).toBe(413);
    const reg = await post('/api/auth/register', { email: 'c@d.ef', password: TEST_PASSWORD });
    expect(reg.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    const bidi = await post('/api/auth/register', { email: 'e@f.gh', password: TEST_PASSWORD, name: 'Ana\u202eabc' });
    expect(bidi.json()).toMatchObject({ error: 'invalid_name' });
  });

  it('rate limit: el intento número 11 en 15 minutos da 429', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await post('/api/auth/login', { email: 'x@y.zz', password: TEST_PASSWORD })).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    const last = await post('/api/auth/login', { email: 'x@y.zz', password: TEST_PASSWORD });
    expect(last.statusCode).toBe(429);
    expect(last.json()).toMatchObject({ error: 'rate_limited' });
  });
});

describe('servicio de auth', () => {
  let clock = new Date('2026-01-01T00:00:00Z');
  const auth = testAuthService(db, { now: () => clock });
  const minutes = (n: number) => {
    clock = new Date(clock.getTime() + n * 60 * 1000);
  };

  beforeEach(async () => {
    clock = new Date('2026-01-01T00:00:00Z');
    await resetDb(db);
  });

  it('guarda el hash argon2id y el sha256 del token de sesión, nunca los valores', async () => {
    const result = await auth.register({ email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    const [user] = await db.select().from(users);
    expect(user?.passwordHash?.startsWith('$argon2id$')).toBe(true);
    const stored = await db.select().from(sessions);
    expect(stored.map((s) => s.id)).toEqual([hashToken(result.token)]);
    // K_tx sellada con la clave de reposo y ligada a su fila.
    const [row] = stored;
    expect(bytesToHex(row!.txKeyEnc)).not.toContain(bytesToHex(result.txKey));
    expect(openAtRest(TEST_AT_REST, row!.keyVersion, txKeyAad(row!.id), row!.txKeyEnc)).toEqual(result.txKey);
    expect(() => openAtRest(TEST_AT_REST, row!.keyVersion, txKeyAad('otra-fila'), row!.txKeyEnc)).toThrow();
    expect(await verifyPassword('no-es-un-hash', TEST_PASSWORD)).toBe(false);
    expect(await verifyPassword(await hashPassword(TEST_PASSWORD), TEST_PASSWORD)).toBe(true);
  });

  it('vence a los 30 min sin actividad; la actividad la mantiene viva hasta las 12 h', async () => {
    const { token } = await auth.register({ email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    // Con actividad cada 20 min sigue viva...
    for (let i = 0; i < 35; i++) {
      minutes(20);
      expect(await auth.getSession(token)).not.toBeNull();
    }
    // ...hasta el vencimiento absoluto (12 h = 36 × 20 min), que la borra.
    minutes(20);
    expect(await auth.getSession(token)).toBeNull();
    expect(await db.$count(sessions)).toBe(0);

    const idle = await auth.login({ email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    minutes(29);
    expect(await auth.getUserBySessionToken(idle.token)).not.toBeNull();
    minutes(31); // 31 min desde la última actividad
    expect(await auth.getUserBySessionToken(idle.token)).toBeNull();
  });

  it('el barrido borra las sesiones inactivas o vencidas, y nada más', async () => {
    const old = await auth.register({ email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    minutes(20);
    const fresh = await auth.login({ email: 'ana@ejemplo.com', password: TEST_PASSWORD });
    minutes(15); // la primera lleva 35 min inactiva; la segunda, 15
    expect(await auth.sweepExpiredSessions()).toBe(1);
    expect(await auth.getSession(old.token)).toBeNull();
    expect(await auth.getSession(fresh.token)).not.toBeNull();
    minutes(31);
    await auth.sweepExpiredSessions();
    expect(await db.$count(sessions)).toBe(0);
  });
});
