// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme } from '../src/app/theme';
import { AccountMenu } from '../src/components/AccountMenu';
import { user, renderAuthenticated } from './support';

const mock = vi.hoisted(() => ({ mutate: vi.fn(), current: null as unknown, google: false }));
vi.mock('../src/features/auth/api', () => ({ useCurrentUser: () => mock.current, useLogout: () => ({ mutate: mock.mutate }), useAuthProviders: () => ({ data: { google: mock.google } }), googleLoginUrl: () => '/api/auth/google' }));
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); mock.google = false; vi.unstubAllGlobals(); });
function Preferences() {
  const theme = useTheme();
  return <>{(['claro', 'oscuro', 'sistema'] as const).map((value) => <button key={value} onClick={() => theme.setPreference(value)}>{value}</button>)}<output>{theme.preference}</output></>;
}

it('respeta el tema persistido y permite volver a seguir el sistema', () => {
  localStorage.setItem('pliego.tema', 'oscuro'); const view = render(<ThemeProvider><Preferences /></ThemeProvider>); expect(document.documentElement.dataset.theme).toBe('dark');
  fireEvent.click(screen.getByRole('button', { name: 'claro' })); expect(document.documentElement.dataset.theme).toBe('light'); expect(localStorage.getItem('pliego.tema')).toBe('claro');
  fireEvent.click(screen.getByRole('button', { name: 'oscuro' })); expect(document.documentElement.dataset.theme).toBe('dark');
  fireEvent.click(screen.getByRole('button', { name: 'sistema' })); expect(localStorage.getItem('pliego.tema')).toBeNull(); view.unmount();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('privado'); }); vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('privado'); });
  render(<ThemeProvider><Preferences /></ThemeProvider>); fireEvent.click(screen.getByRole('button', { name: 'claro' })); expect(document.documentElement.dataset.theme).toBe('light');
});

it('el menú cambia preferencia y cierra sesión también si falla la petición', () => {
  mock.current = user; mock.mutate.mockImplementation((_value, options) => options.onSettled()); renderAuthenticated(<AccountMenu />);
  fireEvent.click(screen.getByLabelText('Cuenta de Ana')); fireEvent.click(screen.getByRole('menuitemradio', { name: 'Tema oscuro' })); expect(document.documentElement.dataset.theme).toBe('dark');
  fireEvent.click(screen.getByLabelText('Cuenta de Ana')); fireEvent.click(screen.getByRole('menuitem', { name: 'Cerrar sesión' })); expect(mock.mutate).toHaveBeenCalled(); expect(screen.getByTestId('location').textContent).toBe('/entrar?modo=entrar');
});

it('permite elegir todos los temas desde la cuenta y usa correo si no hay nombre', () => {
  mock.current = { ...user, name: null }; renderAuthenticated(<AccountMenu compact />);
  fireEvent.click(screen.getByLabelText(`Cuenta de ${user.email}`)); fireEvent.click(screen.getByRole('menuitemradio', { name: 'Tema claro' })); expect(document.documentElement.dataset.theme).toBe('light');
  fireEvent.click(screen.getByLabelText(`Cuenta de ${user.email}`)); fireEvent.click(screen.getByRole('menuitemradio', { name: 'Como el sistema' })); expect(localStorage.getItem('pliego.tema')).toBeNull();
});


it('vincula Google desde la cuenta y solicita la navegación al proveedor', () => {
  const assign = vi.fn(); const actual = window; vi.stubGlobal('window', new Proxy(actual, { get: (target, key) => key === 'location' ? { assign } : Reflect.get(target, key, target) }));
  mock.current = user; mock.google = true; renderAuthenticated(<AccountMenu />);
  fireEvent.click(screen.getByLabelText('Cuenta de Ana')); fireEvent.click(screen.getByRole('menuitem', { name: 'Vincular Google' })); expect(assign).toHaveBeenCalledWith('/api/auth/google');
});
