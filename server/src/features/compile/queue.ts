// Acceso a la cola `compile` desde la API: encolar y consultar el estado. El estado y el resultado
// de una compilación son los del job de BullMQ. Interfaz chica para poder usar una cola falsa en los tests.
// En Redis, el payload y el resultado van sellados con la clave de reposo (docs/specs/cifrado.md): los
// diagnósticos traen fragmentos del documento. Esta interfaz ya los da descifrados.
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  COMPILE_QUEUE,
  isEngine,
  openJobData,
  openJobResult,
  sealJobData,
  type CompileJobData,
  type CompileJobResult,
  type KeyRing,
  type SealedCompileJob,
  type SealedCompileResult,
} from '@latexweb/shared';

export type JobState = 'queued' | 'running' | 'completed' | 'failed';

export interface JobSnapshot {
  state: JobState;
  data: CompileJobData;
  /** Solo con state 'completed'. */
  result?: CompileJobResult;
  createdAt: number;
  finishedAt?: number;
}

export interface CompileQueue {
  add(data: CompileJobData): Promise<void>;
  waitingCount(): Promise<number>;
  /** null si el job no existe (nunca existió o BullMQ ya lo borró). */
  get(id: string): Promise<JobSnapshot | null>;
  close(): Promise<void>;
}

/** `name` solo se cambia en tests, para no compartir la cola con un worker real. */
export function createBullCompileQueue(connection: Redis, ttlSeconds: number, ring: KeyRing, name: string = COMPILE_QUEUE): CompileQueue {
  const queue = new Queue<SealedCompileJob, SealedCompileResult>(name, { connection });

  return {
    async add(data) {
      await queue.add('compile', sealJobData(ring, data), {
        jobId: data.compilationId,
        attempts: 1,
        removeOnComplete: { age: ttlSeconds, count: 1000 },
        removeOnFail: { age: ttlSeconds, count: 1000 },
      });
    },

    async waitingCount() {
      return queue.getWaitingCount();
    },

    async get(id) {
      // Primero el estado y después el job: si el job termina entre las dos lecturas, en este
      // orden solo se informa 'running' un instante de más. Al revés (job y después estado) se
      // podía leer 'completed' con un job leído antes de terminar, sin returnvalue.
      const bullState = await queue.getJobState(id);
      const state = mapState(bullState);
      if (state === null) return null;
      const job = await queue.getJob(id);
      if (!job) return null;
      let data: CompileJobData;
      let result: CompileJobResult | undefined;
      try {
        const fields = openJobData(ring, job.data);
        if (!isEngine(fields.engine) || typeof fields.mainFile !== 'string') return null;
        data = { compilationId: id, engine: fields.engine, mainFile: fields.mainFile };
        if (state === 'completed' && job.returnvalue) result = openJobResult(ring, id, job.returnvalue);
      } catch {
        // Alterado, o cifrado con una versión de la clave que ya se retiró: como si hubiera vencido.
        return null;
      }
      const snapshot: JobSnapshot = { state, data, createdAt: job.timestamp };
      if (job.finishedOn !== undefined) snapshot.finishedAt = job.finishedOn;
      if (result) snapshot.result = result;
      return snapshot;
    },

    async close() {
      await queue.close();
    },
  };
}

/** Correspondencia de estados de la spec ("Estados y resultado"). */
export function mapState(bullState: string): JobState | null {
  switch (bullState) {
    case 'waiting':
    case 'delayed':
    case 'prioritized':
    case 'waiting-children':
      return 'queued';
    case 'active':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return null; // 'unknown'
  }
}
