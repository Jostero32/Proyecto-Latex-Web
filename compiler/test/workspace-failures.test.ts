// Carreras y fallos de disco: el resultado de LaTeX se trata como contenido no confiable.
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { createLocalWorkspace, prepareWorkRoot } from '../src/workspace';
const io = vi.hoisted(() => ({ lstat: vi.fn(), mkdir: vi.fn(), readdir: vi.fn(), rm: vi.fn(), open: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({ ...await original<object>(), ...io }));
afterEach(() => { for (const mock of Object.values(io)) mock.mockReset(); });
const id = '123e4567-e89b-42d3-a456-426614174000';
const errno = (code: string) => Object.assign(new Error(code), { code });
const stats = (directory = false) => ({ uid: 1000, mode: 0o700, mtimeMs: 0, size: 2, isSymbolicLink: () => false, isDirectory: () => directory, isFile: () => !directory });
const make = (getuid: (() => number) | undefined = undefined) => createLocalWorkspace({ root: '/tmp/pliego-test-only', maxPdfBytes: 10, maxLogBytes: 10, containerUser: { uid: 1000, gid: 1000 }, getuid });

it('rechaza una raíz inválida o escribible por otro usuario antes de compilar', async () => {
  expect(() => createLocalWorkspace({ root: 'relative', maxPdfBytes: 10, maxLogBytes: 10, containerUser: { uid: 1, gid: 1 } })).toThrow('raíz');
  expect(() => createLocalWorkspace({ root: '/tmp/test', maxPdfBytes: 0, maxLogBytes: 10, containerUser: { uid: 1, gid: 1 } })).toThrow('maxPdfBytes');
  io.lstat.mockResolvedValue({ ...stats(true), uid: 2000 }); await expect(prepareWorkRoot('/tmp/pliego-test-only', () => 1000)).rejects.toThrow('otro usuario');
  io.lstat.mockResolvedValue({ ...stats(true), mode: 0o777 }); await expect(prepareWorkRoot('/tmp/pliego-test-only', () => 0)).rejects.toThrow('escribible');
  io.lstat.mockResolvedValue(stats(true)); await expect(prepareWorkRoot('/tmp/pliego-test-only', () => 1000)).resolves.toBeUndefined();
});

it('cierra el descriptor al cambiar de dueño y propaga un fallo de permisos', async () => {
  const close = vi.fn(); const chown = vi.fn().mockRejectedValue(errno('EPERM')); io.open.mockResolvedValue({ close, chown });
  await expect(make(() => 0).prepare(id)).rejects.toThrow('EPERM'); expect(close).toHaveBeenCalledOnce();
  await make().prepare(id); expect(chown).toHaveBeenCalledOnce();
});

it('si el artefacto desaparece o cambia por un symlink/directorio entre lstat y open, no lo publica', async () => {
  const ws = make(); io.lstat.mockResolvedValue(stats());
  io.open.mockRejectedValue(errno('ELOOP')); expect((await ws.collectArtifacts(id)).pdf).toBeNull();
  io.open.mockRejectedValue(errno('ENOENT')); expect((await ws.collectArtifacts(id)).pdf).toBeNull();
  const close = vi.fn(); io.open.mockResolvedValue({ close, stat: async () => stats(true) }); expect((await ws.collectArtifacts(id)).pdf).toBeNull(); expect(close).toHaveBeenCalledTimes(4);
  io.open.mockRejectedValue(errno('EACCES')); await expect(ws.collectArtifacts(id)).rejects.toThrow('EACCES');
  io.lstat.mockRejectedValue(errno('ENOTDIR')); expect((await ws.collectArtifacts(id)).log).toBeNull();
  io.lstat.mockRejectedValue(errno('EACCES')); await expect(ws.collectArtifacts(id)).rejects.toThrow('EACCES');
});

it('el barrido tolera raíz ausente, carreras y borrados bloqueados sin tocar carpetas ajenas', async () => {
  const ws = make(); await expect(ws.sweepExpired(-1)).rejects.toThrow('maxAgeMs');
  io.readdir.mockRejectedValueOnce(errno('ENOENT')); expect(await ws.sweepExpired(1)).toEqual({ removed: [], failed: [] });
  io.readdir.mockRejectedValueOnce(errno('EACCES')); await expect(ws.sweepExpired(1)).rejects.toThrow('EACCES');
  io.readdir.mockResolvedValue([id]); io.lstat.mockRejectedValueOnce(errno('ENOENT')); expect((await ws.sweepExpired(1, 100)).removed).toEqual([]);
  io.lstat.mockResolvedValue(stats(true)); io.rm.mockRejectedValueOnce(errno('EBUSY')); expect(await ws.sweepExpired(1, 100)).toEqual({ removed: [], failed: [id] });
  io.lstat.mockResolvedValue(stats()); expect((await ws.sweepExpired(1, 100)).removed).toEqual([]); expect(fs.open).toBe(io.open);
});
