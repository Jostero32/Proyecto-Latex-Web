import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes, sealJobData, openJobResult, type CompileJobResult, type KeyRing } from '@latexweb/shared';
import type { CompilerConfig } from '../src/config';

const fake = vi.hoisted(() => ({ config: {} as CompilerConfig, process: null as ((job: { id: string; data: unknown }) => Promise<unknown>) | null, events: {} as Record<string, (...args: unknown[]) => void>, signals: {} as Record<string, () => Promise<void>>, freeBytes: null as (() => Promise<number>) | null, sweep: vi.fn(), close: vi.fn(), disconnect: vi.fn(), storageClose: vi.fn(), load: vi.fn(), exit: vi.fn() }));
vi.mock('../src/config', () => ({ loadConfig: () => { fake.load(); return fake.config; } }));
vi.mock('../src/docker', () => ({ checkDocker: async () => ({ ok: true }), MIN_API_FOR_VOLUME_SUBPATH: '1.45', resolveContainerUser: () => ({ uid: 10001, gid: 10001 }) }));
vi.mock('../src/workspace', () => ({ prepareWorkRoot: async () => {}, createLocalWorkspace: () => ({ sweepExpired: fake.sweep }) }));
vi.mock('../src/storage', () => ({ createStorage: () => ({ close: fake.storageClose }) }));
vi.mock('../src/processor', () => ({ createCompileProcessor: (options: { freeBytes: () => Promise<number> }) => { fake.freeBytes = options.freeBytes; return async () => ({ outcome: 'success', hasPdf: true, diagnostics: [] }); } }));
vi.mock('node:fs/promises', () => ({ statfs: async () => ({ bavail: 4, bsize: 1024 }) }));
vi.mock('ioredis', () => ({ Redis: class { disconnect = fake.disconnect; } }));
vi.mock('bullmq', () => ({ Worker: class {
  constructor(_name: string, processor: NonNullable<typeof fake.process>) { fake.process = processor; }
  on(name: string, handler: (...args: unknown[]) => void) { fake.events[name] = handler; return this; }
  close = fake.close;
} }));
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers(); fake.load.mockImplementation(() => {});
  const ring: KeyRing = { current: 1, keys: new Map([[1, randomBytes(32)]]) };
  fake.config = { image: 'latexweb:test', workDir: '/tmp/test', atRest: ring, maxPdfBytes: 1000, maxLogBytes: 100, sweepIntervalMs: 1000, concurrency: 1 } as CompilerConfig;
  fake.sweep.mockResolvedValue({ removed: [], failed: [] }); vi.spyOn(process, 'exit').mockImplementation(fake.exit as never);
  const on = process.on.bind(process); vi.spyOn(process, 'on').mockImplementation(((event: string, handler: () => Promise<void>) => { if (event === 'SIGINT' || event === 'SIGTERM') { fake.signals[event] = handler; return process; } return on(event, handler); }) as typeof process.on);
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([false, true])('el worker inicia, procesa un job sellado y cierra; volumen: %s', async (volume) => {
  if (volume) fake.config.workVolume = 'trabajo';
  await import('../src/index'); await vi.dynamicImportSettled(); expect(fake.process).not.toBeNull();
  expect(await fake.freeBytes!()).toBe(4096);
  const data = sealJobData(fake.config.atRest, { compilationId: 'c1', engine: 'pdflatex', mainFile: 'main.tex' });
  const result = await fake.process!({ id: 'c1', data }); expect(openJobResult(fake.config.atRest, 'c1', result)).toMatchObject({ outcome: 'success' } as Partial<CompileJobResult>);
  fake.events.ready!(); fake.events.completed!({ id: 'c1' }); fake.events.failed!({ id: 'c1' }, new Error('fallo')); fake.events.failed!(undefined, new Error('fallo'));
  fake.sweep.mockResolvedValueOnce({ removed: ['antiguo'], failed: ['ocupado'] }); await vi.advanceTimersByTimeAsync(1000);
  fake.sweep.mockRejectedValueOnce(new Error('disco')); await vi.advanceTimersByTimeAsync(1000); expect(console.error).toHaveBeenCalled();
  await fake.signals.SIGINT!(); expect(fake.close).toHaveBeenCalled(); expect(fake.disconnect).toHaveBeenCalled(); expect(fake.storageClose).toHaveBeenCalled(); expect(fake.exit).toHaveBeenCalledWith(0);
});

it('no inicia si la configuración es inválida', async () => {
  fake.load.mockImplementation(() => { throw new Error('clave ausente'); }); await import('../src/index'); await vi.dynamicImportSettled(); expect(fake.exit).toHaveBeenCalledWith(1);
});
