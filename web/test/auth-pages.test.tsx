// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as shared from '@latexweb/shared';
import { bytesToBase64Url, maskTxKey, randomBytes } from '@latexweb/shared';
import { LoginPage } from '../src/features/auth/LoginPage';
import { PrivacyAcceptancePage, PrivacyPage } from '../src/features/auth/PrivacyPage';
import { RequireAuth, safeReturnPath } from '../src/app/RequireAuth';
import { ApiRequestError } from '../src/lib/api';
import { renderApp, user } from './support';

const state = vi.hoisted(() => ({ me: { data: null as unknown, isPending: false, isError: false, error: null as unknown, refetch: vi.fn() }, api: vi.fn() }));
vi.mock('../src/features/auth/api', async (original) => ({ ...await original<object>(), useMe: () => state.me }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: state.api }));
vi.mock('../src/lib/session-key', () => ({ setSessionKey: vi.fn(), clearSessionKey: vi.fn() }));
const password = bytesToBase64Url(randomBytes(24));
const pad = randomBytes(32);
beforeEach(() => {
  vi.clearAllMocks(); Object.assign(state.me, { data: null, isPending: false, isError: false, error: null });
  vi.spyOn(shared, 'newTxKeyPad').mockImplementation(() => ({ pad: pad.slice(), header: bytesToBase64Url(pad) }));
  state.api.mockImplementation(async (path: string) => path === '/auth/providers' ? { google: true } : { user, txKeyOtp: maskTxKey(randomBytes(32), pad), serverTime: user.createdAt });
});
function fill(value = password) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: user.email } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value } });
}

it('registra, permite mostrar la contraseña y vuelve solo a una ruta interna', async () => {
  const view = renderApp(<LoginPage />, '/entrar?volver=/proyectos/p1');
  fill(); fireEvent.change(screen.getByLabelText(/Nombre/), { target: { value: ' Ana ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Mostrar contraseña' })); expect(screen.getByLabelText('Contraseña').getAttribute('type')).toBe('text');
  fireEvent.click(screen.getByRole('button', { name: 'Ocultar contraseña' }));
  fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
  expect(state.api).toHaveBeenCalledWith('/auth/register', expect.objectContaining({ json: { name: 'Ana', email: user.email, password } }));
  for (const value of [null, 'https://otro.test', '//otro.test', '/\\otro.test']) expect(safeReturnPath(value)).toBe('/');
});

it('aplica el mínimo y máximo de contraseña antes de registrar y cambia de modo', async () => {
  const view = renderApp(<LoginPage />);
  for (const value of ['corta', 'a'.repeat(257)]) {
    fill(value); fireEvent.submit(view.container.querySelector('form')!); expect(screen.getByRole('alert').textContent).toContain('La contraseña no sirve');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Entrá' })); expect(screen.getByLabelText('Contraseña').getAttribute('autocomplete')).toBe('current-password');
  fireEvent.click(screen.getByRole('button', { name: 'Creá una' })); expect(screen.getByLabelText(/Nombre/)).toBeTruthy();
  fill(); fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(state.api).toHaveBeenCalledWith('/auth/register', expect.objectContaining({ json: { email: user.email, password } })));
});

it.each(['email_taken', 'invalid_credentials', 'invalid_email', 'weak_password', 'invalid_name', 'desconocido'])('presenta el rechazo de autenticación %s en el formulario', async (code) => {
  state.api.mockImplementation(async (path: string) => { if (path === '/auth/providers') return { google: false }; throw new ApiRequestError(400, code, 'Solicitud rechazada'); });
  const view = renderApp(<LoginPage />, '/entrar?modo=entrar'); fill(); fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBeTruthy());
  expect(screen.getByRole('alert').textContent).not.toContain('undefined');
});

it('limita reintentos después de 429 y muestra los errores de OAuth sin cerrar una sesión válida', async () => {
  state.api.mockImplementation(async (path: string) => { if (path === '/auth/providers') return { google: true }; throw new ApiRequestError(429, 'rate_limited', 'Pausa', 0.01); });
  const view = renderApp(<LoginPage />, '/entrar?modo=entrar'); fill(); fireEvent.submit(view.container.querySelector('form')!);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Demasiados intentos'));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Esperá para reintentar' })).toBeNull());
  view.unmount(); state.me.data = user;
  renderApp(<LoginPage />, '/entrar?oauth_error=google_cancelled&volver=/proyectos/p1');
  expect(screen.getByRole('alert').textContent).toContain('No se completó'); fireEvent.click(screen.getByRole('button', { name: 'Volver a mis proyectos' }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
});

it('la privacidad exige aceptación explícita y envía la versión vigente', async () => {
  state.me.data = { ...user, privacy: null };
  const view = renderApp(<PrivacyAcceptancePage />, '/privacidad/aceptar?volver=/proyectos/p1');
  const button = screen.getByRole('button', { name: 'Aceptar y continuar' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true); fireEvent.submit(view.container.querySelector('form')!);
  expect(state.api).not.toHaveBeenCalledWith('/auth/privacy/accept', expect.anything());
  fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(button);
  await waitFor(() => expect(state.api).toHaveBeenCalledWith('/auth/privacy/accept', expect.objectContaining({ json: { accepted: true, version: user.privacy!.version } })));
  view.unmount(); renderApp(<PrivacyPage />); expect(screen.getByRole('article', { name: 'Contenido del aviso' }).textContent).toContain('ARCM');
});

it('las rutas privadas distinguen carga, error, falta de sesión y aceptación pendiente', async () => {
  state.me.isPending = true; let view = renderApp(<RequireAuth>Documento</RequireAuth>, '/proyectos/p1'); expect(screen.getByLabelText('Cargando')).toBeTruthy(); view.unmount();
  state.me.isPending = false; state.me.isError = true; state.me.error = new ApiRequestError(503, 'unavailable', 'Sin conexión');
  view = renderApp(<RequireAuth>Documento</RequireAuth>); fireEvent.click(screen.getByRole('button', { name: 'Reintentar' })); expect(state.me.refetch).toHaveBeenCalled(); view.unmount();
  state.me.isError = false; view = renderApp(<RequireAuth>Documento</RequireAuth>, '/proyectos/p1');
  await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/entrar?volver=')); view.unmount();
  state.me.data = { ...user, privacy: null }; view = renderApp(<RequireAuth>Documento</RequireAuth>, '/proyectos/p1');
  await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/privacidad/aceptar')); view.unmount();
  state.me.data = user; renderApp(<RequireAuth>Documento</RequireAuth>); expect(screen.getByText('Documento')).toBeTruthy();
});

it('la página de aceptación redirige sin sesión y evita bucles cuando el aviso ya está aceptado', async () => {
  let view = renderApp(<PrivacyAcceptancePage />); await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/entrar')); view.unmount();
  state.me.data = user; view = renderApp(<PrivacyAcceptancePage />, '/privacidad/aceptar?volver=/privacidad/aceptar'); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/')); view.unmount();
  renderApp(<LoginPage />, '/entrar?volver=/proyectos/p1'); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
});

it('privacidad distingue carga, error de red y aceptación rechazada sin dar acceso', async () => {
  state.me.isPending = true; let view = renderApp(<PrivacyAcceptancePage />); expect(screen.getByLabelText('Cargando')).toBeTruthy(); view.unmount();
  state.me.isPending = false; state.me.isError = true; state.me.error = new ApiRequestError(503, 'unavailable', 'Sin conexión'); view = renderApp(<PrivacyAcceptancePage />); fireEvent.click(screen.getByRole('button', { name: 'Reintentar' })); expect(state.me.refetch).toHaveBeenCalled(); view.unmount();
  state.me.isError = false; state.me.data = { ...user, privacy: null }; state.api.mockRejectedValue(new ApiRequestError(503, 'unavailable', 'Reintenta'));
  renderApp(<PrivacyAcceptancePage />); fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button', { name: 'Aceptar y continuar' })); await screen.findByText('No se pudo guardar la aceptación');
  fireEvent.click(screen.getByRole('button', { name: 'No aceptar y cerrar sesión' })); await screen.findByText('No se pudo cerrar la sesión');
  expect(screen.getByTestId('location').textContent).toBe('/');
});

it('un 429 sin Retry-After aplica la pausa por defecto y no vuelve a enviar mientras está bloqueado', async () => {
  state.api.mockImplementation(async (path: string) => { if (path === '/auth/providers') return { google: true }; throw new ApiRequestError(429, 'rate_limited', 'Pausa'); });
  const view = renderApp(<LoginPage />, '/entrar?modo=entrar'); fill(); fireEvent.submit(view.container.querySelector('form')!); await screen.findByRole('button', { name: 'Esperá para reintentar' });
  const count = state.api.mock.calls.length; fireEvent.submit(view.container.querySelector('form')!); expect(state.api).toHaveBeenCalledTimes(count); expect(screen.getByRole('alert').textContent).toContain('15 minutos'); view.unmount();
});


afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('el botón de Google conserva el destino interno y las pestañas de modo permiten volver al formulario', async () => {
  const assign = vi.fn(); const actual = window;
  vi.stubGlobal('window', new Proxy(actual, { get: (target, key) => key === 'location' ? { assign } : Reflect.get(target, key, target) }));
  renderApp(<LoginPage />, '/entrar?volver=/proyectos/p1');
  fireEvent.click(await screen.findByRole('button', { name: 'Continuar con Google' })); expect(assign).toHaveBeenCalledWith(expect.stringContaining('volver=%2Fproyectos%2Fp1'));
  fireEvent.click(screen.getByRole('button', { name: 'Entrar' })); expect(screen.queryByLabelText(/Nombre/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' })); expect(screen.getByLabelText(/Nombre/)).toBeTruthy();
});
