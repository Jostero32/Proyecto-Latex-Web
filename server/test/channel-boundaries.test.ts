import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { bytesToBase64Url, encodeEnvelope, encodeForm, openResponse, randomBytes, requestAad, seal, sealRequest, SEALED_CONTENT_TYPE, SEALED_FORM_TYPE, SEALED_HEADER, REQUEST_ID_HEADER, utf8, type FormPart } from '@latexweb/shared';
import { registerChannel, readForm } from '../src/channel';
import { registerAuthHooks, currentUserId, createRequireUser } from '../src/features/auth/guard';
import type { AuthService } from '../src/features/auth/service';
import { registerApiErrorHandler } from '../src/http';

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });
async function application() {
  const app = Fastify(); apps.push(app); await app.register(cookie); registerAuthHooks(app); registerApiErrorHandler(app);
  const key = randomBytes(32); const auth = { getSession: async () => ({ txKey: key, user: { id: 'u1' } }) } as unknown as AuthService;
  const replay = { claim: vi.fn(async () => true) }; registerChannel(app, { auth, replay });
  app.post('/echo', { bodyLimit: 32 }, async (request) => request.body ?? null);
  app.get('/stream', async (_request, reply) => reply.type('text/plain').header('Content-Disposition', 'attachment').send(Readable.from(['a', Buffer.from('b')])));
  app.get('/empty', async (_request, reply) => reply.code(304).send());
  return { app, key, replay };
}

it('rechaza sellos de cabecera ilegibles, cuerpos contradictorios y tamaños excesivos antes de la ruta', async () => {
  const { app } = await application(); const headers = { cookie: 'sid=test', origin: 'http://localhost', [REQUEST_ID_HEADER]: 'a'.repeat(32) };
  expect((await app.inject({ url: '/stream', headers: { ...headers, [SEALED_HEADER]: '!' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: '/echo', headers: { ...headers, [SEALED_HEADER]: 'AA', 'content-type': SEALED_CONTENT_TYPE }, payload: Buffer.from('contradictorio') })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: '/echo', headers: { ...headers, 'content-type': SEALED_CONTENT_TYPE }, payload: Buffer.alloc(66_000) })).statusCode).toBe(413);
});

it('si el anti-replay no responde se rechaza la escritura; también valida tipos internos del sobre', async () => {
  const { app, key, replay } = await application(); const request = sealRequest(key, { method: 'POST', url: '/echo', now: Date.now(), type: 'application/json', body: utf8('{}') });
  replay.claim.mockRejectedValueOnce(new Error('Redis caído'));
  const headers = { cookie: 'sid=test', origin: 'http://localhost', [REQUEST_ID_HEADER]: request.id, 'content-type': SEALED_CONTENT_TYPE };
  expect((await app.inject({ method: 'POST', url: '/echo', headers, payload: Buffer.from(request.sealed) })).statusCode).toBe(503);
  const bad = seal(key, encodeEnvelope({ id: request.id, ts: Date.now(), type: 5 }), requestAad('POST', '/echo', request.id));
  expect((await app.inject({ method: 'POST', url: '/echo', headers, payload: Buffer.from(bad) })).statusCode).toBe(400);
});

it('sella streams y conserva su tipo, y no intenta añadir cuerpo a un 304', async () => {
  const { app, key } = await application();
  for (const url of ['/stream', '/empty']) {
    const request = sealRequest(key, { method: 'GET', url, now: Date.now() });
    const response = await app.inject({ url, headers: { cookie: 'sid=test', origin: 'http://localhost', [REQUEST_ID_HEADER]: request.id, [SEALED_HEADER]: bytesToBase64Url(request.sealed) } });
    if (url === '/stream') { const opened = openResponse(key, request.id, 200, response.rawPayload); expect(new TextDecoder().decode(opened.body)).toBe('ab'); expect(opened.meta.disposition).toBe('attachment'); }
    else expect(response.statusCode).toBe(304);
  }
});

it('los límites del formulario cuentan campos, archivos, tamaños y UTF-8 válido', () => {
  const limits = { maxFiles: 1, maxFields: 1, fileMaxBytes: 4, fieldMaxBytes: 4 };
  const request = (parts: FormPart[]) => ({ headers: { 'content-type': SEALED_FORM_TYPE }, body: Buffer.from(encodeForm(parts)) }) as FastifyRequest;
  const field = { name: 'name', data: utf8('a') }; const file = { name: 'file', filename: 'a.tex', data: utf8('a') };
  for (const parts of [[field, { ...field, name: 'otro' }], [file, file], [{ ...file, data: utf8('cinco') }], [{ ...field, data: utf8('cinco') }]]) expect(() => readForm(request(parts), limits)).toThrow('tamaño máximo');
  expect(() => readForm(request([{ ...field, data: new Uint8Array([255]) }]), limits)).toThrow('UTF-8');
  expect(() => readForm({ headers: {}, body: null } as FastifyRequest, limits)).toThrow('formulario');
  expect(() => readForm({ headers: { 'content-type': SEALED_FORM_TYPE }, body: Buffer.from([0]) } as FastifyRequest, limits)).toThrow();
  expect(readForm(request([file, field]), limits).fields.get('name')).toBe('a');
  expect(() => currentUserId({ user: null } as FastifyRequest)).toThrow('sesión');
  expect(typeof createRequireUser({} as AuthService)).toBe('function');
});
