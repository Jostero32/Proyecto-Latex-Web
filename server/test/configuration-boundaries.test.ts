import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import { createDb, closeDb, isUniqueViolation } from '../src/db';
import { googleIdentity, googleReturnPath, createRedisGoogleStates } from '../src/features/auth/google';
import type { Redis } from 'ioredis';
import type { TokenPayload } from 'google-auth-library';

const base = () => ({ POSTGRES_PASSWORD: randomBytes(24).toString('hex'), AT_REST_KEYS: '1:' + randomBytes(32).toString('base64'), AT_REST_KEY_VERSION: '1', AT_REST_INDEX_KEY: randomBytes(32).toString('base64') });
const oauth = () => ({ ...base(), GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: randomBytes(24).toString('hex'), SESSION_SECRET: randomBytes(32).toString('hex'), PUBLIC_URL: 'https://example.test', COOKIE_SECURE: 'true' });
const folders: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });

it('configura explícitamente host, origen, almacenamiento y TLS sin aceptar OAuth incompleto', () => {
  const config = loadConfig({ ...base(), SERVER_HOST: '', ALLOWED_HOSTS: '  ', ALLOWED_ORIGINS: 'https://example.test, https://otra.test', DATABASE_TLS_CA_FILE: ' /certs/ca.crt ', POSTGRES_USER: 'test', POSTGRES_DB: 'proyectos', API_DOCS: 'false', REDIS_URL: 'redis://cache:6379', S3_ENDPOINT: 'http://storage:9000', S3_REGION: 'test', S3_ACCESS_KEY: 'test', S3_SECRET_KEY: randomBytes(24).toString('hex'), S3_BUCKET: 'test' });
  expect(config).toMatchObject({ host: '127.0.0.1', apiDocs: false, databaseTls: { caFile: '/certs/ca.crt' } }); expect(config.security.allowedOrigins).toHaveLength(2); expect(new URL(config.databaseUrl).pathname).toBe('/proyectos');
  for (const fields of [{ GOOGLE_CLIENT_SECRET: 'test' }, { ...oauth(), SESSION_SECRET: '' }, { ...oauth(), PUBLIC_URL: '' }]) expect(() => loadConfig({ ...base(), ...fields })).toThrow('Google');
  for (const url of ['incorrecto', 'https://u:p@example.test', 'https://example.test/?q=1', 'https://example.test/#hash']) expect(() => loadConfig({ ...oauth(), PUBLIC_URL: url })).toThrow();
  expect(loadConfig({ ...oauth(), PUBLIC_URL: 'http://localhost:55173', COOKIE_SECURE: 'false' }).google!.redirectUri).toContain('localhost');
});

it('rechaza SMTP parcial, cabeceras inyectadas y puertos inválidos y admite TLS directo', () => {
  const env = { ...oauth(), SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test', SMTP_PASSWORD: randomBytes(24).toString('hex'), SMTP_FROM: 'test@example.com' };
  for (const field of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM']) expect(() => loadConfig({ ...env, [field]: '' })).toThrow('SMTP');
  for (const values of [{ SMTP_HOST: 'smtp\r\nBcc:x' }, { SMTP_FROM: 'invalido' }, { SMTP_SSL: 'yes' }, { SMTP_PORT: '70000' }]) expect(() => loadConfig({ ...env, ...values })).toThrow('SMTP');
  expect(loadConfig({ ...env, SMTP_SSL: 'true' }).mail!.smtp).toMatchObject({ secure: true, port: 465 }); expect(loadConfig(env).mail!.smtp.port).toBe(587);
});

it('la configuración del pool no permite que parámetros de URL rebajen TLS', async () => {
  const config = loadConfig(base()); const folder = fs.mkdtempSync(join(tmpdir(), 'pliego-config-')); folders.push(folder); const caFile = join(folder, 'ca.txt'); fs.writeFileSync(caFile, 'certificado de prueba para inspeccionar opciones, sin conectar');
  for (const parameter of ['sslmode=disable', 'uselibpqcompat=true']) expect(() => createDb('postgresql://localhost/test?' + parameter, config.atRest, { caFile })).toThrow('parámetros SSL');
  const db = createDb('postgresql://localhost/test', config.atRest, { caFile });
  expect(db.$client.options.ssl).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.3' }); await closeDb(db);
  expect(isUniqueViolation({ cause: { code: '23505' } })).toBe(true); expect(isUniqueViolation(null)).toBe(false);
});

it('identidad de Google y destino de retorno no aceptan audiencias ni rutas ajenas', () => {
  const payload = { iss: 'https://accounts.google.com', aud: 'client', sub: 'subject', iat: 0, exp: 100, nonce: 'nonce', email: 'test@example.com', email_verified: true } as TokenPayload;
  for (const patch of [{ sub: undefined }, { azp: 'otro' }, { email: undefined }, { email_verified: false }, { nonce: 'otro' }]) expect(() => googleIdentity({ ...payload, ...patch } as TokenPayload, 'nonce', 'client')).toThrow();
  expect(googleIdentity({ ...payload, azp: 'client', name: 'Ana' }, 'nonce', 'client').name).toBe('Ana');
  for (const value of [5, '/'.repeat(2050), '//example.test', '/%2fexample.test', '/\u0000']) expect(googleReturnPath(value)).toBe('/'); expect(googleReturnPath('/a?q=1#b')).toBe('/a?q=1#b');
});

it('un conflicto al guardar estado OAuth no continúa con la autenticación', async () => {
  const redis = { set: vi.fn(async () => null) } as unknown as Redis; const states = createRedisGoogleStates(redis);
  await expect(states.put('state', { browserHash: 'browser', nonce: 'nonce', verifier: 'verifier', returnPath: '/' })).rejects.toThrow('iniciar OAuth');
});
