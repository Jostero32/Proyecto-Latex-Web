// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bytesToBase64Url, randomBytes } from '@latexweb/shared';

class Relay extends EventTarget {
  static instances: Relay[] = [];
  sent: unknown[] = [];
  constructor() { super(); Relay.instances.push(this); }
  postMessage(data: unknown) { this.sent.push(data); }
  receive(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
beforeEach(() => { sessionStorage.clear(); vi.resetModules(); Relay.instances = []; vi.stubGlobal('BroadcastChannel', Relay); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('guarda una clave, corrige el reloj y la borra de memoria y de las otras pestañas', async () => {
  const session = await import('../src/lib/session-key');
  const key = randomBytes(32); const now = Date.now();
  session.setSessionKey(bytesToBase64Url(key), new Date(now + 5000).toISOString());
  expect(session.getSessionKey()!.txKey).toEqual(key); expect(session.serverNow()).toBeGreaterThanOrEqual(now + 5000);
  expect(await session.recoverSessionKey()).toBe(true);
  Relay.instances[0]!.receive({ type: 'need' }); expect(Relay.instances[0]!.sent.at(-1)).toMatchObject({ type: 'key' });
  const held = session.getSessionKey()!.txKey; session.clearSessionKey(true);
  expect([...held]).toEqual(Array(32).fill(0)); expect(sessionStorage.getItem('latexweb.session')).toBeNull();
  expect(Relay.instances[0]!.sent.at(-1)).toEqual({ type: 'logout' });
  session.setSessionKey(bytesToBase64Url(key), 'fecha-inválida'); expect(session.getSessionKey()!.offsetMs).toBe(0);
});

it('una pestaña nueva recupera la clave por relay y deja de esperar si nadie responde', async () => {
  vi.useFakeTimers(); const session = await import('../src/lib/session-key'); const relay = Relay.instances[0]!;
  const waiting = session.recoverSessionKey(); expect(relay.sent).toContainEqual({ type: 'need' });
  relay.receive({ type: 'key', txKey: bytesToBase64Url(randomBytes(32)), offsetMs: 10 }); expect(await waiting).toBe(true);
  relay.receive({ type: 'logout' }); expect(session.getSessionKey()).toBeNull();
  const timeout = session.recoverSessionKey(); relay.receive({ type: 'key', txKey: '!', offsetMs: 0 });
  await vi.advanceTimersByTimeAsync(300); expect(await timeout).toBe(false);
});

it('tolera almacenamiento corrupto, bloqueado y navegadores sin BroadcastChannel', async () => {
  for (const raw of ['{', '{}', JSON.stringify({ txKey: 'AA', offsetMs: 0 })]) {
    vi.resetModules(); sessionStorage.setItem('latexweb.session', raw);
    expect((await import('../src/lib/session-key')).getSessionKey()).toBeNull();
  }
  vi.resetModules(); sessionStorage.setItem('latexweb.session', JSON.stringify({ txKey: bytesToBase64Url(randomBytes(32)), offsetMs: 2 }));
  expect((await import('../src/lib/session-key')).getSessionKey()!.offsetMs).toBe(2);
  vi.resetModules(); vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('privado'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('privado'); });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('privado'); });
  vi.stubGlobal('BroadcastChannel', undefined);
  const session = await import('../src/lib/session-key'); expect(await session.recoverSessionKey()).toBe(false);
  session.setSessionKey(bytesToBase64Url(randomBytes(32)), new Date().toISOString()); expect(session.getSessionKey()).not.toBeNull();
  session.clearSessionKey(false); expect(session.getSessionKey()).toBeNull();
});
