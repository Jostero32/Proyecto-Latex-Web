// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Compilation } from '@latexweb/shared';
import { ApiRequestError } from '../src/lib/api';
import { useCompile } from '../src/features/editor/compile';

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: mock.api }));
const done = { id: 'c1', projectId: 'p1', status: 'success', mainFile: 'main.tex', pdfUrl: '/api/c1/pdf', synctexUrl: '/api/c1/synctex', durationMs: 1200, diagnostics: [] } as unknown as Compilation;
beforeEach(() => { vi.useFakeTimers(); mock.api.mockReset(); });
afterEach(() => vi.useRealTimers());

it('espera el guardado, consulta la cola y conserva el último PDF ante errores posteriores', async () => {
  const beforeCompile = vi.fn(async () => {}); const onFinish = vi.fn();
  mock.api.mockResolvedValueOnce({ compilation: { ...done, status: 'queued' } }).mockResolvedValueOnce({ compilation: { ...done, status: 'running' } }).mockResolvedValueOnce({ compilation: done });
  const hook = renderHook(() => useCompile('p1', { beforeCompile, onFinish }));
  let task!: Promise<void>;
  await act(async () => { task = hook.result.current.compile(); });
  expect(beforeCompile).toHaveBeenCalledOnce(); expect(hook.result.current.phase).toBe('queued');
  await act(async () => { await hook.result.current.compile(); }); expect(mock.api).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1000)); expect(hook.result.current.phase).toBe('running');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); await task; });
  expect(hook.result.current.result).toMatchObject({ status: 'success', hasPdf: true }); expect(onFinish).toHaveBeenCalledWith(done);
  const previous = hook.result.current.pdf;
  mock.api.mockResolvedValue({ compilation: { ...done, status: 'error', pdfUrl: null, pdfMissingReason: 'too_large', diagnostics: [{ level: 'error' }] } });
  await act(async () => hook.result.current.compile());
  expect(hook.result.current.pdf).toBe(previous); expect(hook.result.current.result).toMatchObject({ errorCount: 1, pdfTooLarge: true });
});

it('la cola llena bloquea temporalmente y permite reintentar después de Retry-After', async () => {
  mock.api.mockRejectedValue(new ApiRequestError(429, 'queue_full', 'llena', 2));
  const hook = renderHook(() => useCompile('p1', { beforeCompile: async () => {}, onFinish: vi.fn() }));
  await act(async () => hook.result.current.compile()); expect(hook.result.current.phase).toBe('busy'); expect(hook.result.current.seconds).toBe(2);
  await act(async () => vi.advanceTimersByTimeAsync(1000)); expect(hook.result.current.seconds).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(1000)); expect(hook.result.current.phase).toBe('idle');
});

it('explica documento principal inválido y errores del servicio', async () => {
  const hook = renderHook(() => useCompile('p1', { beforeCompile: async () => {}, onFinish: vi.fn() }));
  mock.api.mockRejectedValue(new ApiRequestError(400, 'invalid_main_file', 'inválido'));
  await act(async () => hook.result.current.compile()); expect(hook.result.current.result!.message).toContain('Ajustes');
  mock.api.mockRejectedValue(new Error('servicio'));
  await act(async () => hook.result.current.compile()); expect(hook.result.current.result!.status).toBe('failed');
});

it('tolera un corte transitorio de red y termina con el PDF recuperado', async () => {
  mock.api.mockResolvedValueOnce({ compilation: { ...done, status: 'running' } }).mockRejectedValueOnce(new ApiRequestError(0, 'network_error', 'red')).mockResolvedValueOnce({ compilation: { ...done, synctexUrl: null, durationMs: null } });
  const hook = renderHook(() => useCompile('p1', { beforeCompile: async () => {}, onFinish: vi.fn() }));
  let task!: Promise<void>; await act(async () => { task = hook.result.current.compile(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); await task; });
  expect(hook.result.current.pdf!.synctexUrl).toBeNull(); expect(hook.result.current.result!.durationMs).toBe(0);
});

it('no consulta indefinidamente si la red falla o el trabajo no termina', async () => {
  const hook = renderHook(() => useCompile('p1', { beforeCompile: async () => {}, onFinish: vi.fn() }));
  mock.api.mockResolvedValueOnce({ compilation: { ...done, status: 'running' } }).mockRejectedValue(new ApiRequestError(0, 'network_error', 'sin red'));
  let task!: Promise<void>; await act(async () => { task = hook.result.current.compile(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); await task; }); expect(hook.result.current.result!.message).toBe('sin red');
  mock.api.mockResolvedValue({ compilation: { ...done, status: 'queued' } });
  await act(async () => { task = hook.result.current.compile(); }); vi.setSystemTime(Date.now() + 601_000);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); await task; }); expect(hook.result.current.result!.message).toContain('no terminó');
});

it('desmontar aborta el polling sin presentar un fallo al usuario', async () => {
  mock.api.mockResolvedValue({ compilation: { ...done, status: 'running' } });
  const onFinish = vi.fn(); const hook = renderHook(() => useCompile('p1', { beforeCompile: async () => {}, onFinish }));
  let task!: Promise<void>; await act(async () => { task = hook.result.current.compile(); }); hook.unmount(); await task;
  expect(onFinish).not.toHaveBeenCalled();
});
