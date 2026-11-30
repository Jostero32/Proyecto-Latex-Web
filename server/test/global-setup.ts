// globalSetup de `pnpm test`: recrea la base `latexweb_test` y le aplica las migraciones, y vacía el
// bucket de test de MinIO. Los tests del server usan la base con TEST_DATABASE_URL.
import pg from 'pg';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { closeDb, createDb, migrateDb } from '../src/db';
import { TEST_KEYS, testStorage } from './helpers';

const localAdmin = new URL('postgresql://latexweb:latexweb@127.0.0.1:55432/latexweb');
const localCa = fileURLToPath(new URL('../../secrets/postgres-tls/ca.crt', import.meta.url));
if (existsSync(localCa)) {
  localAdmin.searchParams.set('sslmode', 'verify-full');
  localAdmin.searchParams.set('sslrootcert', localCa);
}
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? localAdmin.toString();
const TEST_DB = 'latexweb_test';
const HINT = 'Levantar la infraestructura: docker compose up -d postgres redis minio';

export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(`Postgres de tests no responde. ${HINT}`, { cause: error });
  }
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  const db = createDb(url.toString(), TEST_KEYS);
  try {
    await migrateDb(db);
  } finally {
    await closeDb(db);
  }
  process.env.TEST_DATABASE_URL = url.toString();

  const storage = testStorage();
  try {
    await storage.ensureBucket();
    await storage.deletePrefix('');
  } catch (error) {
    throw new Error(`MinIO no responde. ${HINT}`, { cause: error });
  } finally {
    storage.close();
  }
}
