import { bytesToBase64Url, newTxKeyPad, OTP_PAD_HEADER, unmaskTxKey } from '@latexweb/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { googleHash, type GoogleProvider, type GoogleStateStore, type GoogleTransaction } from '../src/features/auth/google';
import type { AuthService } from '../src/features/auth/service';

const user = { id: '123', email: 'ana@example.com', name: 'Ana', createdAt: new Date(0).toISOString(), privacy: null };
const session = { user, txKey: new Uint8Array(32).fill(7), token: 'new-session', expiresAt: new Date(Date.now() + 86_400_000) };
const identity = { subject: 'google-123', email: user.email, name: 'Ana' };
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function harness() {
  let clock = 0;
  const stored = new Map<string, { transaction: GoogleTransaction; expires: number }>();
  const states: GoogleStateStore = {
    async put(state, transaction) { stored.set(state, { transaction, expires: clock + 600_000 }); },
    async consume(state, hash) {
      const row = stored.get(state);
      if (!row || row.expires <= clock || row.transaction.browserHash !== hash) return null;
      stored.delete(state);
      return row.transaction;
    },
  };
  const exchange = vi.fn<GoogleProvider['exchange']>().mockResolvedValue(identity);
  const provider: GoogleProvider = {
    authorizationUrl: (state, nonce, challenge) => `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ state, nonce, code_challenge: challenge })}`,
    exchange,
  };
  const loginWithGoogle = vi.fn<AuthService['loginWithGoogle']>().mockResolvedValue(session);
  const logout = vi.fn<AuthService['logout']>().mockResolvedValue(undefined);
  const auth: AuthService = {
    acceptPrivacy: vi.fn(), register: vi.fn(), login: vi.fn(), loginWithGoogle, logout,
    getSession: async (token) => token === 'new-session' ? session : null,
    getUserBySessionToken: async (token) => token === 'old-session' ? user : null,
    sweepExpiredSessions: async () => 0,
  };
  const app = await buildApp({ auth: { service: auth, cookieSecure: true, replay: { claim: async () => true },
    google: { provider, states, cookieSecret: 'test-secret-with-at-least-32-bytes' } } });
  apps.push(app);
  const start = async (query = '', cookie?: string) => {
    const response = await app.inject({ url: `/api/auth/google${query}`, headers: cookie ? { cookie } : {} });
    const location = new URL(String(response.headers.location));
    const state = location.searchParams.get('state')!;
    const flowCookie = String(response.headers['set-cookie']).split(';')[0]!;
    return { response, location, state, cookie: flowCookie, flow: stored.get(state)?.transaction };
  };
  const callback = (state: string, cookie: string, query = 'code=google-code') =>
    app.inject({ url: `/api/auth/google/callback?state=${state}&${query}`, headers: { cookie } });
  return { app, auth, states, start, callback, stored, exchange, loginWithGoogle, logout, expire: () => { clock = 600_001; } };
}

describe('flujo HTTP de Google', () => {
  it('usa state, nonce, PKCE y cookie firmada; rota la sesión y vuelve solo a un destino interno', async () => {
    const h = await harness();
    expect((await h.app.inject('/api/auth/providers')).json()).toEqual({ google: true, emailInvitations: false });
    const flow = await h.start('?volver=%2Fproyectos%2Fabc');
    expect(flow.response.statusCode).toBe(302);
    expect(flow.response.cookies[0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
    expect(flow.location.searchParams.get('code_challenge')).toBe(googleHash(flow.flow!.verifier));
    const result = await h.callback(flow.state, flow.cookie + '; sid=old-session');
    expect(h.exchange).toHaveBeenCalledWith('google-code', flow.flow!.verifier, flow.flow!.nonce);
    expect(h.loginWithGoogle).toHaveBeenCalledWith(identity, undefined);
    expect(h.logout).toHaveBeenCalledWith('old-session');
    expect(result.headers.location).toBe('/proyectos/abc');
    expect(result.cookies.find((c) => c.name === 'sid')).toMatchObject({ httpOnly: true, secure: true });
    expect(result.headers['cache-control']).toContain('no-store');
    expect((await h.callback(flow.state, flow.cookie)).headers.location).toContain('google_expired');
    expect(h.exchange).toHaveBeenCalledTimes(1);
  });

  it('rechaza state ajeno, cookie manipulada, navegador diferente y transacciones vencidas', async () => {
    const h = await harness();
    const a = await h.start('?volver=https%3A%2F%2Fevil.example');
    expect(a.flow!.returnPath).toBe('/');
    const b = await h.start();
    for (const [state, cookie] of [[a.state, b.cookie], [a.state, a.cookie + 'x'], ['x'.repeat(43), a.cookie]]) {
      expect((await h.callback(state!, cookie!)).headers.location).toContain('google_expired');
    }
    h.expire();
    expect((await h.callback(a.state, a.cookie)).headers.location).toContain('google_expired');
    expect(h.exchange).not.toHaveBeenCalled();
    expect(h.loginWithGoogle).not.toHaveBeenCalled();
  });

  it('la cancelación consume state; los errores del proveedor no filtran secretos ni crean sesiones', async () => {
    const h = await harness();
    const cancelled = await h.start();
    expect((await h.callback(cancelled.state, cancelled.cookie, 'error=access_denied')).headers.location).toContain('google_cancelled');
    expect((await h.callback(cancelled.state, cancelled.cookie)).headers.location).toContain('google_expired');
    h.exchange.mockRejectedValue(new Error('client_secret=VERY-PRIVATE&code=SECRET-CODE'));
    const flow = await h.start();
    const result = await h.callback(flow.state, flow.cookie);
    expect(result.headers.location).toContain('google_failed');
    expect(JSON.stringify(result.headers) + result.body).not.toMatch(/VERY-PRIVATE|SECRET-CODE/);
    expect(result.cookies.some((c) => c.name === 'sid')).toBe(false);
    expect(h.loginWithGoogle).not.toHaveBeenCalled();
  });

  it('vincular exige una sesión válida al inicio y al retorno', async () => {
    const h = await harness();
    expect((await h.app.inject('/api/auth/google?link=1')).headers.location).toContain('google_link_required');
    const invalid = await h.start('?link=1', 'sid=old-session');
    expect((await h.callback(invalid.state, invalid.cookie)).headers.location).toContain('google_expired');
    expect(h.exchange).not.toHaveBeenCalled();
    const flow = await h.start('?link=1', 'sid=old-session');
    await h.callback(flow.state, flow.cookie + '; sid=old-session');
    expect(h.loginWithGoogle).toHaveBeenCalledWith(identity, user.id);
  });

  it('entrega K_tx tras Google una sola vez, ligada a cookie y sesión, con Origin válido', async () => {
    const h = await harness();
    const flow = await h.start();
    const callback = await h.callback(flow.state, flow.cookie);
    const handoff = callback.cookies.find((c) => c.name === '__Host-pliego-channel')!;
    expect(handoff).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax' });
    const cookie = `${handoff.name}=${handoff.value}; sid=new-session`;
    const { pad, header } = newTxKeyPad();
    const post = (cookie: string, origin?: string) => h.app.inject({ method: 'POST', url: '/api/auth/google/session',
      headers: { cookie, [OTP_PAD_HEADER]: header, ...(origin ? { origin } : {}) } });
    expect(JSON.stringify(callback.headers)).not.toContain(bytesToBase64Url(session.txKey));
    expect((await post(cookie)).statusCode).toBe(403);
    expect((await post(cookie, 'https://evil.example')).statusCode).toBe(403);
    expect((await post(cookie.replace('new-session', 'old-session'), 'http://localhost:55173')).statusCode).toBe(204);
    const response = await post(cookie, 'http://localhost:55173');
    expect(response.statusCode).toBe(200);
    // OTP: la respuesta trae K_tx XOR pad, nunca K_tx en claro.
    expect(response.body).not.toContain(bytesToBase64Url(session.txKey));
    expect(unmaskTxKey(response.json<{ txKeyOtp: string }>().txKeyOtp, pad)).toEqual(session.txKey);
    expect(response.headers['cache-control']).toContain('no-store');
    expect((await post(cookie, 'http://localhost:55173')).statusCode).toBe(204);
    expect((await post('sid=new-session', 'http://localhost:55173')).statusCode).toBe(204);
  });

  it('sin configuración, conserva el login local y no anuncia Google', async () => {
    const app = await buildApp({ auth: { service: {
      acceptPrivacy: vi.fn(), register: vi.fn(), login: vi.fn(), loginWithGoogle: vi.fn(), logout: vi.fn(),
      getSession: async (token) => token === 'new-session' ? session : null,
    getUserBySessionToken: async () => null, sweepExpiredSessions: async () => 0,
    }, cookieSecure: false, replay: { claim: async () => true } } });
    apps.push(app);
    expect((await app.inject('/api/auth/providers')).json()).toEqual({ google: false, emailInvitations: false });
    expect((await app.inject('/api/auth/google')).headers.location).toContain('google_unavailable');
  });
});

it('un fallo del almacén OAuth no inicia el flujo y el handoff exige sesión y firma válidas', async () => {
  const h = await harness(); vi.spyOn(h.states, 'put').mockRejectedValueOnce(new Error('Redis no disponible'));
  expect((await h.app.inject('/api/auth/google')).headers.location).toContain('google_failed');
  for (const cookie of ['sid=new-session; __Host-pliego-channel=corrupto', `sid=new-session; __Host-pliego-channel=${h.app.signCookie('corto')}`, `__Host-pliego-channel=${h.app.signCookie('a'.repeat(43))}`, `sid=revocado; __Host-pliego-channel=${h.app.signCookie('a'.repeat(43))}`, `sid=new-session; __Host-pliego-channel=${h.app.signCookie('a'.repeat(43))}`]) {
    const response = await h.app.inject({ method: 'POST', url: '/api/auth/google/session', headers: { origin: 'http://localhost:55173', cookie, [OTP_PAD_HEADER]: newTxKeyPad().header } }); expect(response.statusCode).toBe(204);
  }
  const linking = await h.start('?link=1', 'sid=old-session'); expect((await h.callback(linking.state, linking.cookie)).headers.location).toContain('google_expired');
  expect(h.loginWithGoogle).not.toHaveBeenCalled();
});
