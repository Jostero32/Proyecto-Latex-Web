import { TEST_PASSWORD } from './helpers';
// Canal REST cifrado con K_tx de punta a punta (docs/specs/cifrado.md, "Canal REST"), contra Postgres,
// Redis y MinIO reales: lo que viaja está sellado, y se rechazan la etiqueta alterada, la petición
// repetida, la marca de tiempo vencida, el cuerpo en claro y el sello movido a otra ruta.
import {
  bytesToBase64Url,
  newTxKeyPad,
  OTP_PAD_HEADER,
  openResponse,
  REQUEST_ID_HEADER,
  SEALED_CONTENT_TYPE,
  SEALED_HEADER,
  sealRequest,
} from '@latexweb/shared';
import type { InjectOptions } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/db';
import { ORIGIN, projectsApp, resetDb, testDb, testRedis, testStorage, type Client, type ProjectsHarness } from './helpers';

const db = testDb();
const storage = testStorage();
afterAll(async () => {
  await closeDb(db);
  storage.close();
});

let harness: ProjectsHarness;
let ana: Client;
beforeEach(async () => {
  await resetDb(db);
  harness = await projectsApp(db, storage);
  ana = await harness.user('ana@ejemplo.com');
});

interface RawRequest {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  json?: unknown;
  /** Hora que pone el cliente en el sobre. */
  now?: number;
}

/** Petición sellada a mano, para poder alterarla antes de mandarla. */
function sealed({ method, url, json, now = Date.now() }: RawRequest) {
  const body = json === undefined ? undefined : new Uint8Array(Buffer.from(JSON.stringify(json)));
  return { method, url, ...sealRequest(ana.txKey, { method, url, now, ...(body ? { type: 'application/json', body } : {}) }) };
}

function send(request: { method: RawRequest['method']; url: string; id: string; sealed: Uint8Array }) {
  const headers = { cookie: ana.cookie, origin: ORIGIN, [REQUEST_ID_HEADER]: request.id };
  const options: InjectOptions =
    request.method === 'GET'
      ? { method: 'GET', url: request.url, headers: { ...headers, [SEALED_HEADER]: bytesToBase64Url(request.sealed) } }
      : { method: request.method, url: request.url, headers: { ...headers, 'content-type': SEALED_CONTENT_TYPE }, payload: Buffer.from(request.sealed) };
  return harness.app.inject(options);
}

describe('canal REST cifrado', () => {
  it('petición y respuesta viajan selladas; la web lee el contenido con K_tx', async () => {
    const request = sealed({ method: 'POST', url: '/api/projects', json: { name: 'Tesis secreta' } });
    expect(Buffer.from(request.sealed).toString('latin1')).not.toContain('Tesis secreta');
    const res = await send(request);
    expect(res.statusCode).toBe(201);
    // En el cable: solo el sellado, sin el nombre ni el tipo de contenido real.
    expect(res.headers['content-type']).toBe(SEALED_CONTENT_TYPE);
    expect(res.rawPayload.toString('latin1')).not.toContain('Tesis secreta');
    const { meta, body } = openResponse(ana.txKey, request.id, 201, new Uint8Array(res.rawPayload));
    expect(meta.type).toMatch(/^application\/json/);
    expect(JSON.parse(Buffer.from(body).toString())).toMatchObject({ project: { name: 'Tesis secreta' } });

    // La respuesta está ligada a su petición y a su estado.
    expect(() => openResponse(ana.txKey, request.id, 200, new Uint8Array(res.rawPayload))).toThrow();
    expect(() => openResponse(ana.txKey, '0'.repeat(32), 201, new Uint8Array(res.rawPayload))).toThrow();

    // El Content-Disposition (lleva el nombre del proyecto) también va dentro del sobre.
    const project = JSON.parse(Buffer.from(body).toString()).project as { id: string };
    const exported = await send(sealed({ method: 'GET', url: `/api/projects/${project.id}/export` }));
    expect(exported.headers['content-disposition']).toBeUndefined();
    expect((await ana.get(`/api/projects/${project.id}/export`)).headers['content-disposition']).toMatch(/Tesis secreta/);
  });

  it('una etiqueta alterada se rechaza con invalid_seal', async () => {
    for (const offset of [12, -1]) {
      const request = sealed({ method: 'POST', url: '/api/projects', json: { name: 'x' } });
      const bytes = request.sealed.slice();
      bytes[offset < 0 ? bytes.length + offset : offset]! ^= 1;
      const res = await send({ ...request, sealed: bytes });
      expect([res.statusCode, res.json().error]).toEqual([400, 'invalid_seal']);
    }
    expect((await ana.get('/api/projects')).json().projects).toEqual([]);
  });

  it('un sello movido a otra ruta, otro método o con otra clave no vale', async () => {
    const request = sealed({ method: 'GET', url: '/api/projects' });
    expect((await send({ ...request, url: '/api/auth/me' })).json().error).toBe('invalid_seal');
    const other = await harness.user('otra@ejemplo.com');
    const stolen = await harness.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: other.cookie, origin: ORIGIN, [REQUEST_ID_HEADER]: request.id, [SEALED_HEADER]: bytesToBase64Url(request.sealed) },
    });
    expect(stolen.json().error).toBe('invalid_seal');
  });

  it('una petición repetida se rechaza con replayed_request; el id queda en Redis con TTL', async () => {
    const request = sealed({ method: 'POST', url: '/api/projects', json: { name: 'Una sola vez' } });
    expect((await send(request)).statusCode).toBe(201);
    const again = await send(request);
    expect([again.statusCode, again.json().error]).toEqual([409, 'replayed_request']);
    expect((await ana.get('/api/projects')).json().projects).toHaveLength(1);
    const ttl = await testRedis().pttl(`latexweb-replay:${request.id}`);
    expect(ttl).toBeGreaterThan(60_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
  });

  it('una marca de tiempo fuera de ±60 s se rechaza con stale_request', async () => {
    for (const skew of [-61_000, 61_000]) {
      const res = await send(sealed({ method: 'GET', url: '/api/projects', now: Date.now() + skew }));
      expect([res.statusCode, res.json().error]).toEqual([400, 'stale_request']);
    }
    expect((await send(sealed({ method: 'GET', url: '/api/projects', now: Date.now() - 30_000 }))).statusCode).toBe(200);
  });

  it('un cuerpo en claro o sin sello a una ruta protegida se rechaza con sealed_required', async () => {
    const id = '1'.repeat(32);
    const headers = { cookie: ana.cookie, origin: ORIGIN, [REQUEST_ID_HEADER]: id };
    const plain = await harness.app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'en claro' } });
    expect([plain.statusCode, plain.json().error]).toEqual([400, 'sealed_required']);
    expect((await harness.app.inject({ method: 'GET', url: '/api/projects', headers })).json().error).toBe('sealed_required');
    // Sello en la cabecera y además un cuerpo en claro: tampoco.
    const request = sealed({ method: 'POST', url: '/api/projects' });
    const mixed = await harness.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { ...headers, [REQUEST_ID_HEADER]: request.id, [SEALED_HEADER]: bytesToBase64Url(request.sealed) },
      payload: { name: 'colado' },
    });
    expect(mixed.json().error).toBe('sealed_required');
    // Sin el id de la petición.
    const noId = await harness.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: ana.cookie } });
    expect(noId.json().error).toBe('invalid_seal');
    expect((await ana.get('/api/projects')).json().projects).toEqual([]);
  });

  it('sin sesión: 401 en claro; login, registro y health no usan el canal', async () => {
    const res = await harness.app.inject({ method: 'GET', url: '/api/projects' });
    expect([res.statusCode, res.json().error]).toEqual([401, 'unauthenticated']);
    expect((await harness.app.inject({ method: 'GET', url: '/api/health' })).json()).toEqual({ ok: true });
    const login = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN, [OTP_PAD_HEADER]: newTxKeyPad().header },
      payload: { email: 'ana@ejemplo.com', password: TEST_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers['content-type']).toMatch(/^application\/json/);
  });
});
