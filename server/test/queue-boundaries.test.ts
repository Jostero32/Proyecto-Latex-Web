import { beforeEach, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { randomBytes, sealJobData, sealJobResult, openJobData, type Engine, type CompileJobResult } from '@latexweb/shared';
import { createBullCompileQueue, mapState, type JobSnapshot } from '../src/features/compile/queue';
import { artifactError, toCompilation } from '../src/features/compile/service';

const fake = vi.hoisted(() => ({ add: vi.fn(), getWaitingCount: vi.fn(), getJobState: vi.fn(), getJob: vi.fn(), close: vi.fn() }));
vi.mock('bullmq', () => ({ Queue: class { add = fake.add; getWaitingCount = fake.getWaitingCount; getJobState = fake.getJobState; getJob = fake.getJob; close = fake.close; } }));
beforeEach(() => vi.clearAllMocks());

it('no publica datos de trabajos ausentes, malformados o cuya clave ya no está disponible', async () => {
  const ring = { current: 1, keys: new Map([[1, randomBytes(32)]]) }; const queue = createBullCompileQueue({} as Redis, 60, ring);
  const data = { compilationId: 'c1', mainFile: 'main.tex', engine: 'pdflatex' as const };
  await queue.add(data); expect(openJobData(ring, fake.add.mock.calls[0]![1])).toEqual(data); expect(fake.add.mock.calls[0]![2]).toMatchObject({ attempts: 1, removeOnComplete: { age: 60 } });
  fake.getWaitingCount.mockResolvedValue(3); expect(await queue.waitingCount()).toBe(3);
  fake.getJobState.mockResolvedValue('unknown'); expect(await queue.get('c1')).toBeNull();
  fake.getJobState.mockResolvedValue('completed'); fake.getJob.mockResolvedValue(null); expect(await queue.get('c1')).toBeNull();
  for (const invalid of [null, { ...data, sealed: 'inválido' }, sealJobData(ring, { ...data, engine: 'otro' as Engine })]) {
    fake.getJob.mockResolvedValue({ data: invalid, timestamp: 1 }); expect(await queue.get('c1')).toBeNull();
  }
  const result: CompileJobResult = { outcome: 'success', exitCode: 0, durationMs: 1, hasPdf: true, hasLog: false, hasSynctex: false, pdfMissingReason: null, diagnostics: [] };
  fake.getJob.mockResolvedValue({ data: sealJobData(ring, data), timestamp: 1, finishedOn: 2, returnvalue: sealJobResult(ring, 'c1', result) }); expect(await queue.get('c1')).toMatchObject({ result, finishedAt: 2 });
  fake.getJobState.mockResolvedValue('failed'); fake.getJob.mockResolvedValue({ data: sealJobData(ring, data), timestamp: 1 }); expect(await queue.get('c1')).toMatchObject({ state: 'failed' });
  await queue.close(); expect(fake.close).toHaveBeenCalled(); expect(mapState('failed')).toBe('failed'); expect(mapState('desconocido')).toBeNull();
});

it('los artefactos dependen de caducidad, estado y resultado, incluso si faltó la confirmación final', () => {
  const job: JobSnapshot = { state: 'completed', data: { compilationId: 'c1', mainFile: 'main.tex', engine: 'pdflatex' }, createdAt: 0, finishedAt: 1, result: { outcome: 'success', exitCode: 0, durationMs: 1, hasPdf: false, hasLog: false, hasSynctex: false, pdfMissingReason: 'not_produced', diagnostics: [] } };
  expect(artifactError({ ...job, result: undefined }, 'pdf', 60)!.code).toBe('not_ready');
  expect(artifactError({ ...job, state: 'failed' }, 'pdf', 60)!.code).toBe('artifact_not_available');
  expect(artifactError(job, 'pdf', 60, 61_002)!.code).toBe('expired');
  for (const kind of ['pdf', 'log', 'synctex'] as const) expect(artifactError({ ...job, finishedAt: undefined }, kind, 60)!.code).toBe('artifact_not_available');
  expect(artifactError({ ...job, finishedAt: undefined, result: { ...job.result!, pdfMissingReason: 'too_large' } }, 'pdf', 60)!.code).toBe('pdf_too_large');
  expect(toCompilation('c1', 'p1', { ...job, result: undefined }, 60).status).toBe('running');
  expect(toCompilation('c1', 'p1', job, 60).logUrl).toBeUndefined();
});
