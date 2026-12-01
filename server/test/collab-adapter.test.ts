// Adaptador WebSocket con el transporte externo simulado; claves y tramas reales.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Hocuspocus, WebSocketLike } from '@hocuspocus/server';
import { FrameOpener, FrameSealer, openHello, PRIVACY_NOTICE, randomBytes } from '@latexweb/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { attachCollab } from '../src/features/collab/websocket';
import type { AuthService } from '../src/features/auth/service';
interface Hooks {
  upgrade: (request: Request) => Promise<Response | { context: { userId: string } }>;
  open: (peer: ReturnType<typeof setup>['peer']) => void;
  message: (peer: object, message: object) => void;
  close: (peer: object, event: { code?: number; reason?: string }) => void;
  error: (peer: object, error: Error) => void;
}
const fake = vi.hoisted(() => ({ hooks: {} as Hooks, upgrade: vi.fn(), closeAll: vi.fn() }));
vi.mock('crossws/adapters/node', () => ({ default: (options: { hooks: typeof fake.hooks }) => { fake.hooks = options.hooks; return { handleUpgrade: fake.upgrade, closeAll: fake.closeAll }; } }));
afterEach(() => { vi.resetAllMocks(); });
function setup() {
  const txKey = randomBytes(32); const token = 'session'; const session = { user: { id: 'u1', privacy: { version: PRIVACY_NOTICE.version, acceptedAt: '2026-01-01' } }, txKey };
  const getSession = vi.fn().mockResolvedValue(session); const server = new EventEmitter(); const error = vi.fn(); const addHook = vi.fn();
  const app = { server, log: { error }, parseCookie: (value: string) => value ? { sid: token } : {}, addHook } as unknown as FastifyInstance;
  const client = { touch: vi.fn(), handleMessage: vi.fn(), handleClose: vi.fn() }; let wrapped!: WebSocketLike;
  const hocuspocus = { handleConnection: vi.fn((socket) => { wrapped = socket; return client; }), closeConnections: vi.fn(), flushPendingStores: vi.fn(), documents: new Map() } as unknown as Hocuspocus;
  attachCollab(app, hocuspocus, { guard: { allowedHosts: ['localhost'], allowedOrigins: ['http://localhost'] }, auth: { getSession } as unknown as AuthService });
  const socket = { send: vi.fn(), close: vi.fn(), readyState: 1, on: vi.fn() };
  const peer = { id: 'peer', context: { userId: 'u1', sessionToken: token, txKey }, websocket: socket, request: {}, close: vi.fn() };
  return { txKey, getSession, client, app, server, error, peer, socket, wrapped: () => wrapped, addHook };
}

it('la negociación exige cookie y aceptación vigente antes de crear el canal', async () => {
  const h = setup(); const request = (cookie?: string) => new Request('http://localhost/collab', { headers: cookie ? { cookie } : {} });
  expect(await fake.hooks.upgrade(request())).toMatchObject({ status: 401 });
  h.getSession.mockResolvedValueOnce(null); expect(await fake.hooks.upgrade(request('sid=x'))).toMatchObject({ status: 401 });
  h.getSession.mockResolvedValueOnce({ user: { id: 'u1', privacy: null }, txKey: h.txKey }); expect(await fake.hooks.upgrade(request('sid=x'))).toMatchObject({ status: 403 });
  expect(await fake.hooks.upgrade(request('sid=x'))).toMatchObject({ context: { userId: 'u1' } });
});

it('el adaptador cifra todos los tipos binarios de Hocuspocus y rechaza repetición y tipos inesperados', () => {
  const h = setup(); fake.hooks.open!(h.peer); const hello = openHello(h.txKey, h.socket.send.mock.calls[0]![0]);
  const opener = new FrameOpener(h.txKey, hello, 's2c'); const socket = h.wrapped();
  for (const data of [new Uint8Array([1]), 'a', new DataView(new Uint8Array([2]).buffer), new Uint8Array([3]).buffer]) {
    socket.send(data); expect(opener.open(h.socket.send.mock.calls.at(-1)![0]).length).toBe(1);
  }
  expect(socket.readyState).toBe(1); socket.close(1000, 'fin'); expect(h.socket.close).toHaveBeenCalledWith(1000, 'fin'); expect(() => socket.send({} as never)).toThrow('tipo no soportado');
  h.socket.on.mock.calls[0]![1](); expect(h.client.touch).toHaveBeenCalledOnce();
  fake.hooks.message!({}, {}); const bytes = new FrameSealer(h.txKey, hello, 'c2s').seal(new Uint8Array([9]));
  fake.hooks.message!(h.peer, { uint8Array: () => bytes }); expect(h.client.handleMessage).toHaveBeenCalledWith(new Uint8Array([9]));
  fake.hooks.message!(h.peer, { uint8Array: () => bytes }); expect(h.peer.close).toHaveBeenCalledWith(4400, 'invalid-frame');
  fake.hooks.error!(h.peer, new Error('red')); expect(h.error).toHaveBeenCalledOnce();
  fake.hooks.close!(h.peer, {}); expect(h.client.handleClose).toHaveBeenCalledWith({ code: 1000, reason: '' });
  fake.hooks.close!(h.peer, { code: 1001, reason: 'fin' });
});

it('un upgrade inesperado falla cerrado y las conexiones se cierran antes del servidor HTTP', async () => {
  const h = setup(); const socket = new PassThrough(); let response = ''; socket.on('data', (chunk) => { response += String(chunk); });
  fake.upgrade.mockRejectedValueOnce(new Error('fallo de adaptador'));
  h.server.emit('upgrade', { url: '/collab', headers: { host: 'localhost', origin: ['http://localhost'] } }, socket, Buffer.alloc(0));
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled()); expect(response).toContain('500 Internal Server Error');
  const closed = new PassThrough(); closed.destroy(); h.server.emit('upgrade', { url: undefined, headers: {} }, closed, Buffer.alloc(0));
  await h.addHook.mock.calls[0]![1](); expect(fake.closeAll).toHaveBeenCalledWith(1001, 'servidor cerrándose');
  const bad = setup(); bad.peer.websocket = {} as typeof bad.socket; expect(() => fake.hooks.open!(bad.peer)).toThrow('forma');
});
