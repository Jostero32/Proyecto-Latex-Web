import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '../src/config';

it('exige credenciales de PostgreSQL y codifica caracteres reservados de la contraseña', () => {
  const keys = {
    AT_REST_KEYS: '1:' + randomBytes(32).toString('base64'),
    AT_REST_KEY_VERSION: '1', AT_REST_INDEX_KEY: randomBytes(32).toString('base64'),
  };
  expect(() => loadConfig(keys)).toThrow('DATABASE_URL o POSTGRES_PASSWORD');
  const password = randomBytes(24).toString('base64') + '@:/#';
  const url = new URL(loadConfig({ ...keys, POSTGRES_PASSWORD: password }).databaseUrl);
  expect(decodeURIComponent(url.password)).toBe(password);
  const explicit = new URL('postgresql://localhost/test');
  explicit.password = password;
  expect(loadConfig({ ...keys, DATABASE_URL: explicit.toString() }).databaseUrl).toBe(explicit.toString());
});
