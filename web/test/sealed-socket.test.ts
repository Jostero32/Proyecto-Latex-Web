// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { FrameOpener, FrameSealer, newConnectionId, randomBytes, sealHello, utf8 } from '@latexweb/shared';
import { SealedWebSocket } from '../src/features/editor/sealed-socket';

const state = vi.hoisted(() => ({ key: null as Uint8Array | null }));
vi.mock('../src/lib/session-key', () => ({ getSessionKey: () => state.key ? { txKey: state.key } : null }));
class Socket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  static last: Socket;
  readyState = 1; binaryType = ''; send = vi.fn(); close = vi.fn();
  constructor() { super(); Socket.last = this; }
  receive(data: Uint8Array) { this.dispatchEvent(new MessageEvent('message', { data: data.slice().buffer })); }
}
afterEach(() => vi.unstubAllGlobals());

it('solo abre tras un saludo auténtico y cifra cada dirección con secuencia', () => {
  vi.stubGlobal('WebSocket', Socket); state.key = randomBytes(32); const key = state.key.slice();
  const socket = new SealedWebSocket('wss://example.test/collab'); const raw = Socket.last;
  const id = newConnectionId(); expect(socket.readyState).toBe(0); expect(() => socket.send(utf8('antes'))).toThrow('no está abierto');
  const opened = vi.fn(); const message = vi.fn(); const error = vi.fn(); const close = vi.fn();
  socket.addEventListener('open', opened); socket.addEventListener('message', message); socket.addEventListener('error', error); socket.addEventListener('close', close);
  raw.receive(sealHello(key, id)); expect(opened).toHaveBeenCalledOnce(); expect(socket.readyState).toBe(1);
  socket.send(utf8('privado')); expect(Array.from(new FrameOpener(key, id, 'c2s').open(raw.send.mock.calls[0]![0]))).toEqual(Array.from(utf8('privado')));
  socket.send(utf8('buffer').buffer); expect(raw.send).toHaveBeenCalledTimes(2);
  expect(() => socket.send('texto')).toThrow('binarias'); expect(() => socket.send(new Blob())).toThrow('binarias');
  const server = new FrameSealer(key, id, 's2c'); const frame = server.seal(utf8('remoto')); raw.receive(frame);
  expect(Array.from(new Uint8Array(message.mock.calls[0]![0].data))).toEqual(Array.from(utf8('remoto')));
  raw.receive(frame); expect(raw.close).toHaveBeenCalledWith(4400, 'invalid-frame');
  raw.dispatchEvent(new Event('error')); raw.dispatchEvent(new CloseEvent('close', { code: 1000, reason: 'fin' })); expect(error).toHaveBeenCalled(); expect(close.mock.calls[0]![0].reason).toBe('fin');
  raw.readyState = 3; expect(socket.readyState).toBe(3); socket.close(1000, 'fin'); expect(raw.close).toHaveBeenLastCalledWith(1000, 'fin');
});

it('rechaza saludos alterados y conexiones sin clave de sesión', () => {
  vi.stubGlobal('WebSocket', Socket); state.key = null; new SealedWebSocket('wss://example.test'); Socket.last.receive(new Uint8Array(60)); expect(Socket.last.close).toHaveBeenCalledWith(4400, 'no-session-key');
  state.key = randomBytes(32); new SealedWebSocket(new URL('wss://example.test')); Socket.last.receive(new Uint8Array(60)); expect(Socket.last.close).toHaveBeenCalledWith(4400, 'invalid-frame');
});
