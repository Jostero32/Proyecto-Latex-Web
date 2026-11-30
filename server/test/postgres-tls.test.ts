// TEST_TLS_* apunta exclusivamente al PostgreSQL TLS desechable; nunca a producción.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { closeDb, createDb } from '../src/db';
import { TEST_KEYS } from './helpers';

const url = process.env.TEST_TLS_DATABASE_URL;
const caFile = process.env.TEST_TLS_CA_FILE;
const wrongCaFile = process.env.TEST_TLS_WRONG_CA_FILE;

describe.runIf(Boolean(url && caFile && wrongCaFile))('TLS obligatorio de PostgreSQL', () => {
  it('el pool real negocia TLS 1.3 con CA y nombre DNS válidos', async () => {
    const db = createDb(url!, TEST_KEYS, { caFile: caFile! });
    try {
      const result = await db.$client.query('SELECT ssl, version, bits FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
      expect(result.rows[0]).toMatchObject({ ssl: true, version: 'TLSv1.3' });
      expect(result.rows[0].bits).toBeGreaterThanOrEqual(128);
    } finally { await closeDb(db); }
  });

  it('rechaza TCP sin TLS aunque las credenciales sean válidas', async () => {
    const client = new pg.Client({ connectionString: url!, ssl: false, connectionTimeoutMillis: 3000 });
    try { await expect(client.connect()).rejects.toMatchObject({ code: '28000' }); }
    finally { await client.end(); }
  });

  it('rechaza un certificado firmado por una CA diferente', async () => {
    const db = createDb(url!, TEST_KEYS, { caFile: wrongCaFile! });
    try { await expect(db.$client.query('SELECT 1')).rejects.toMatchObject({ code: expect.stringMatching(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN/) }); }
    finally { await closeDb(db); }
  });

  it('rechaza el mismo servidor bajo un nombre no incluido en el certificado', async () => {
    const wrongHost = new URL(url!); wrongHost.hostname = 'postgres-wrong';
    const db = createDb(wrongHost.toString(), TEST_KEYS, { caFile: caFile! });
    try { await expect(db.$client.query('SELECT 1')).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }); }
    finally { await closeDb(db); }
  });

  it('rechaza negociar TLS 1.2', async () => {
    const client = new pg.Client({ connectionString: url!, connectionTimeoutMillis: 3000,
      ssl: { ca: readFileSync(caFile!, 'utf8'), rejectUnauthorized: true, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } });
    try { await expect(client.connect()).rejects.toThrow(/protocol version|unsupported protocol/i); }
    finally { await client.end(); }
  });

  it('impide que parámetros de URL desactiven la validación de certificado', () => {
    for (const query of ['sslmode=disable', 'sslmode=no-verify', 'sslrootcert=otro.pem', 'uselibpqcompat=true']) {
      expect(() => createDb(`${url!}?${query}`, TEST_KEYS, { caFile: caFile! })).toThrow('no debe contener parámetros SSL');
    }
  });
});
