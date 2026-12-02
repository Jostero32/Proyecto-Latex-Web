// Fallos de proveedor/infraestructura: nunca exponer detalles ni emitir una sesión parcial.
import { newTxKeyPad, OTP_PAD_HEADER } from '@latexweb/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import type { AuthService } from '../src/features/auth/service';
import { ORIGIN } from './helpers';
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

it('los fallos internos se responden sin filtrar credenciales y los rechazos recuperables conservan su estado', async () => {
  const login = vi.fn(); const service = { login } as unknown as AuthService;
  const app = await buildApp({ auth: { service, cookieSecure: false, replay: { claim: async () => true } } }); apps.push(app);
  login.mockRejectedValueOnce(new Error('detalle privado del proveedor'));
  const padHeader = () => ({ origin: ORIGIN, [OTP_PAD_HEADER]: newTxKeyPad().header });
  const first = await app.inject({ method: 'POST', url: '/api/auth/login', headers: padHeader(), payload: { email: 'a@example.com', password: 'no-es-real' } });
  expect(first.statusCode).toBe(500); expect(first.body).not.toContain('detalle privado'); expect(first.cookies).toHaveLength(0);
  login.mockRejectedValueOnce(Object.assign(new Error('Demasiadas solicitudes'), { statusCode: 429 }));
  expect((await app.inject({ method: 'POST', url: '/api/auth/login', headers: padHeader(), payload: { email: 'a@example.com' } })).json().error).toBe('rate_limited');
  expect((await app.inject('/api/auth/google/callback')).headers.location).toContain('google_unavailable');
});
