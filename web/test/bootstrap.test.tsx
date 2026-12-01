// @vitest-environment jsdom
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Root } from 'react-dom/client';
import type { QueryClient } from '@tanstack/react-query';
import { ApiRequestError } from '../src/lib/api';

const state = vi.hoisted(() => ({ root: null as Root | null, client: null as QueryClient | null }));
vi.mock('react-dom/client', async (original) => {
  const real = await original<typeof import('react-dom/client')>();
  return { ...real, createRoot: (...args: Parameters<typeof real.createRoot>) => { state.root = real.createRoot(...args); return state.root; } };
});
vi.mock('@tanstack/react-query', async (original) => {
  const real = await original<typeof import('@tanstack/react-query')>();
  return { ...real, QueryClient: class extends real.QueryClient { constructor(...args: ConstructorParameters<typeof real.QueryClient>) { super(...args); state.client = this; } } };
});
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: async (path: string) => path === '/auth/providers' ? { google: false } : undefined }));
vi.mock('../src/lib/session-key', () => ({ recoverSessionKey: async () => false, setSessionKey: vi.fn(), clearSessionKey: vi.fn() }));
afterEach(async () => {
  await act(async () => state.root?.unmount()); state.client?.clear(); document.body.replaceChildren();
  const { router } = await import('../src/app/router'); router.dispose(); state.root = null; state.client = null;
});

it('arranca el router real, muestra 404 y redirige al login sin sesión; los 4xx no se reintentan', async () => {
  const container = document.createElement('div'); container.id = 'root'; document.body.append(container); window.history.replaceState(null, '', '/no-existe');
  await act(async () => { await import('../src/main'); }); await screen.findByRole('heading', { name: 'Esta página no existe' });
  fireEvent.click(screen.getByRole('link', { name: 'Ir a mis proyectos' })); await screen.findByRole('heading', { name: 'Creá tu cuenta' });
  const retry = state.client!.getDefaultOptions().queries!.retry;
  if (typeof retry !== 'function') throw new Error('Falta política de reintentos');
  expect(retry(0, new ApiRequestError(403, 'forbidden', 'Sin permiso'))).toBe(false);
  expect(retry(0, new Error('red'))).toBe(true); expect(retry(2, new Error('red'))).toBe(false);
});
