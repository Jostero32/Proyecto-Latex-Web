import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { checkDocker, compareApiVersions, resolveContainerUser, runDocker } from '../src/docker';

const boundary = vi.hoisted(() => ({ spawn: vi.fn<typeof cp.spawn>() }));
vi.mock('node:child_process', async (original) => ({ ...await original<object>(), spawn: boundary.spawn }));
afterEach(() => { boundary.spawn.mockReset(); vi.restoreAllMocks(); vi.useRealTimers(); });
function daemon(version: string, inspectCode = 0) {
  boundary.spawn.mockImplementation(((...args: unknown[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    const command = args[1] as string[];
    queueMicrotask(() => { child.stdout.emit('data', Buffer.from(command[0] === 'version' ? version : 'imagen')); child.emit('close', command[0] === 'version' ? 0 : inspectCode); });
    return child;
  }) as unknown as typeof cp.spawn);
}

it('detiene el arranque si el daemon no soporta aislamiento por subcarpeta o falta la imagen', async () => {
  daemon('1.44'); expect(await checkDocker('test', { minApiVersion: '1.45' })).toMatchObject({ ok: false, message: expect.stringContaining('anterior') });
  daemon(''); expect(await checkDocker('test', { minApiVersion: '1.45' })).toMatchObject({ ok: false, message: expect.stringContaining('desconocida') });
  daemon('1.54', 1); expect(await checkDocker('test')).toMatchObject({ ok: false, message: expect.stringContaining('Falta la imagen') });
  daemon('1.54'); expect(await checkDocker('test', { minApiVersion: '1.45' })).toEqual({ ok: true }); expect(compareApiVersions('2.0', '1.99')).toBeGreaterThan(0);
  expect(resolveContainerUser(() => 10, () => 0)).toEqual({ uid: 10001, gid: 10001 });
});

it('tolera errores síncronos de spawn sin bloquear las ranuras del compilador', async () => {
  for (const error of [new Error('EINVAL'), 'fallo nativo']) {
    boundary.spawn.mockImplementation(() => { throw error; }); expect((await checkDocker('test')).ok).toBe(false); await expect(runDocker('docker', ['rm', 'temporal'])).resolves.toBeUndefined();
  }
});

it('una CLI auxiliar colgada se termina al vencer su límite', async () => {
  vi.useFakeTimers(); const kill = vi.fn();
  boundary.spawn.mockReturnValue(Object.assign(new EventEmitter(), { kill }) as unknown as ReturnType<typeof cp.spawn>);
  const waiting = runDocker('docker', ['rm', 'temporal'], 50); await vi.advanceTimersByTimeAsync(50); await waiting; expect(kill).toHaveBeenCalled();
});
