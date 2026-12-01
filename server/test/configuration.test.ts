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

it('el esquema mantiene referencias con borrado en cascada e índices únicos de rutas y sesiones', async () => {
  const { getTableConfig } = await import('drizzle-orm/pg-core'); const schema = await import('../src/schema');
  const tables = [schema.privacyAcceptances, schema.sessions, schema.projectMembers, schema.files, schema.documents, schema.shareLinks, schema.compilations];
  const configs = tables.map((table) => getTableConfig(table));
  expect(configs.flatMap((config) => config.foreignKeys).every((key) => ['cascade', 'set null'].includes(key.onDelete!) && key.reference().foreignColumns.length > 0)).toBe(true);
  expect(configs.flatMap((config) => config.indexes).map((index) => index.config.name)).toContain('files_project_path_key_idx');
  expect(getTableConfig(schema.mutationAudit).foreignKeys).toHaveLength(0); expect(getTableConfig(schema.mutationAudit).indexes).toHaveLength(1);
});
