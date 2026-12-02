// Utilidades de los tests del server: la base latexweb_test (la crea global-setup.ts), el bucket de
// test en MinIO, Redis (anti-replay), las claves de reposo de prueba y una app con auth y proyectos.
// El cliente de los tests habla el canal cifrado (docs/specs/cifrado.md) igual que la web.
import { sql } from 'drizzle-orm';
import yazl from 'yazl';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { Redis } from 'ioredis';
import {
  BODYLESS_METHODS,
  bytesToBase64Url,
  encodeForm,
  openResponse,
  randomBytes,
  REQUEST_ID_HEADER,
  SEALED_CONTENT_TYPE,
  SEALED_FORM_TYPE,
  SEALED_HEADER,
  sealRequest,
  type CompileJobData,
  type FormPart,
  type KeyRing,
} from '@latexweb/shared';
import { buildApp } from '../src/app';
import type { MutationAudit } from '../src/features/audit/service';
import { redisReplayGuard, type ReplayGuard } from '../src/channel';
import type { AtRestKeys } from '../src/at-rest';
import { createDb, type Db } from '../src/db';
import { createAuthService, type AuthOptions, type AuthService } from '../src/features/auth/service';
import type { CompileQueue, JobSnapshot } from '../src/features/compile/queue';
import type { ProjectLimits } from '../src/features/files/service';
import { PRIVACY_NOTICE } from '@latexweb/shared';
import { createStorage, type Storage } from '../src/storage';

export const ORIGIN = 'http://localhost:55173';
export const TEST_BUCKET = 'latexweb-test';
/** Contraseña efímera compartida por registro y login dentro de cada archivo de pruebas. */
export const TEST_PASSWORD = bytesToBase64Url(randomBytes(24));

export function testDb(): Db {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('Falta TEST_DATABASE_URL: los tests del server se corren con `pnpm test` (global-setup.ts)');
  return createDb(url, TEST_KEYS);
}

export function testStorage(ring: KeyRing = TEST_AT_REST): Storage {
  return createStorage({
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:59000',
    region: 'us-east-1',
    accessKey: process.env.S3_ACCESS_KEY ?? 'latexweb',
    secretKey: process.env.S3_SECRET_KEY ?? 'latexweb-dev-secret',
    bucket: TEST_BUCKET,
  }, ring);
}

/** Claves de reposo de esta corrida de tests (aleatorias: nunca una clave fija en el repositorio). */
export const TEST_AT_REST: KeyRing = { current: 1, keys: new Map([[1, randomBytes(32)]]) };
export const TEST_KEYS: AtRestKeys = { ring: TEST_AT_REST, indexKey: randomBytes(32) };

export const testAuthService = (db: Db, options: Partial<AuthOptions> = {}): AuthService =>
  createAuthService(db, { atRest: TEST_AT_REST, ...options });

let redis: Redis | undefined;
/** Redis real de la infraestructura de tests (una conexión por archivo de test). */
export function testRedis(): Redis {
  redis ??= new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:56379', { maxRetriesPerRequest: 1 });
  return redis;
}
export const testReplay = (): ReplayGuard => redisReplayGuard(testRedis());

/** Vacía todas las tablas de la app. */
export async function resetDb(db: Db): Promise<void> {
  await db.execute(sql`TRUNCATE mutation_audit, users, sessions, projects, compilations CASCADE`);
}

export const LIMITS: ProjectLimits = { maxBytes: 1024 * 1024, maxFiles: 20, fileMaxBytes: 512 * 1024, docMaxBytes: 256 * 1024 };

export interface Client {
  cookie: string;
  userId: string;
  /** Clave de sesión K_tx. */
  txKey: Uint8Array;
  request(options: InjectOptions): Promise<LightMyRequestResponse>;
  get(url: string): Promise<LightMyRequestResponse>;
  post(url: string, payload?: object): Promise<LightMyRequestResponse>;
  patch(url: string, payload: object): Promise<LightMyRequestResponse>;
  put(url: string, text: string): Promise<LightMyRequestResponse>;
  delete(url: string): Promise<LightMyRequestResponse>;
  /** Formulario sellado: cada archivo con su ruta como filename, más campos de texto. */
  upload(url: string, files: Record<string, string | Buffer>, fields?: Record<string, string>): Promise<LightMyRequestResponse>;
}

/**
 * Petición por el canal cifrado, como la hace la web: sella el cuerpo (o la cabecera, sin cuerpo) y
 * abre la respuesta. Devuelve la respuesta con el cuerpo y las cabeceras de adentro del sobre.
 * `payload`: objeto (JSON), texto o bytes (con su content-type en `headers`).
 */
export async function sealedInject(
  app: FastifyInstance,
  session: { cookie: string; txKey: Uint8Array },
  options: InjectOptions,
): Promise<LightMyRequestResponse> {
  const method = (options.method ?? 'GET').toUpperCase();
  const url = String(options.url);
  const extra = (options.headers ?? {}) as Record<string, string>;
  const payload = options.payload;
  const declared = extra['content-type'];
  let type: string | undefined;
  let body: Uint8Array | undefined;
  if (Buffer.isBuffer(payload)) {
    type = declared ?? 'application/octet-stream';
    body = new Uint8Array(payload);
  } else if (typeof payload === 'string') {
    type = declared ?? 'text/plain; charset=utf-8';
    body = new Uint8Array(Buffer.from(payload));
  } else if (payload !== undefined) {
    type = 'application/json';
    body = new Uint8Array(Buffer.from(JSON.stringify(payload)));
  }
  const { id, sealed } = sealRequest(session.txKey, { method, url, now: Date.now(), ...(type ? { type } : {}), ...(body ? { body } : {}) });
  const headers: Record<string, string> = { cookie: session.cookie, origin: ORIGIN, ...extra, [REQUEST_ID_HEADER]: id };
  delete headers['content-type'];
  const res = BODYLESS_METHODS.includes(method)
    ? await app.inject({ method: method as 'GET', url, headers: { ...headers, [SEALED_HEADER]: bytesToBase64Url(sealed) } })
    : await app.inject({ method: method as 'POST', url, headers: { ...headers, 'content-type': SEALED_CONTENT_TYPE }, payload: Buffer.from(sealed) });
  return openSealed(res, session.txKey, id);
}

/** La respuesta con el contenido del sobre; una respuesta en claro (errores del canal, 204) queda igual. */
export function openSealed(res: LightMyRequestResponse, txKey: Uint8Array, id: string): LightMyRequestResponse {
  if (res.headers['content-type'] !== SEALED_CONTENT_TYPE) return res;
  const { meta, body } = openResponse(txKey, id, res.statusCode, new Uint8Array(res.rawPayload));
  const data = Buffer.from(body);
  const headers = { ...res.headers };
  delete headers['content-length'];
  delete headers['content-type'];
  if (meta.type) headers['content-type'] = meta.type;
  if (meta.disposition) headers['content-disposition'] = meta.disposition;
  const text = data.toString('utf8');
  return Object.assign(Object.create(res) as LightMyRequestResponse, {
    headers,
    rawPayload: data,
    payload: text,
    body: text,
    json: () => JSON.parse(text),
  });
}

/** Cliente con la sesión `session` sobre `app` (p. ej. otra vez después de reiniciar la app). */
export function sealedClient(app: FastifyInstance, session: { cookie: string; txKey: Uint8Array; userId: string }): Client {
  const request = (options: InjectOptions) => sealedInject(app, session, options);
  return {
    ...session,
    request,
    get: (url) => request({ method: 'GET', url }),
    post: (url, payload) => request({ method: 'POST', url, ...(payload ? { payload } : {}) }),
    patch: (url, payload) => request({ method: 'PATCH', url, payload }),
    put: (url, text) => request({ method: 'PUT', url, payload: text, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    delete: (url) => request({ method: 'DELETE', url }),
    upload(url, files, fields = {}) {
      const parts: FormPart[] = [
        ...Object.entries(fields).map(([name, value]) => ({ name, data: new Uint8Array(Buffer.from(value)) })),
        ...Object.entries(files).map(([path, content]) => ({ name: 'file', filename: path, data: new Uint8Array(Buffer.from(content)) })),
      ];
      return request({ method: 'POST', url, payload: Buffer.from(encodeForm(parts)), headers: { 'content-type': SEALED_FORM_TYPE } });
    },
  };
}

export interface FakeQueue extends CompileQueue {
  added: CompileJobData[];
  waiting: number;
  jobs: Map<string, JobSnapshot>;
}

/** Cola de compilación en memoria: lo encolado queda en `added`; el estado de cada job se fija a mano. */
export function fakeQueue(): FakeQueue {
  const queue: FakeQueue = {
    added: [],
    waiting: 0,
    jobs: new Map(),
    async add(data) {
      queue.added.push(data);
      queue.jobs.set(data.compilationId, { state: 'queued', data, createdAt: Date.now() });
    },
    async waitingCount() {
      return queue.waiting;
    },
    async get(id) {
      return queue.jobs.get(id) ?? null;
    },
    async close() {},
  };
  return queue;
}

export interface ProjectsHarness {
  app: FastifyInstance;
  auth: AuthService;
  queue: FakeQueue;
  user(email: string): Promise<Client>;
}

export async function projectsApp(db: Db, storage: Storage, limits: ProjectLimits = LIMITS, audit?: MutationAudit): Promise<ProjectsHarness> {
  const auth = testAuthService(db, { atRest: db.atRest.ring });
  const queue = fakeQueue();
  const app = await buildApp({
    auth: { service: auth, cookieSecure: false, replay: testReplay() },
    projects: { db, storage, limits, queue, ...(audit ? { audit } : {}), compile: { maxQueued: 5, ttlSeconds: 3600 } },
  });
  return {
    app,
    auth,
    queue,
    async user(email) {
      const session = await auth.register({ email, password: TEST_PASSWORD, name: email.split('@')[0] });
      await auth.acceptPrivacy(session.user.id, { accepted: true, version: PRIVACY_NOTICE.version });
      return sealedClient(app, { cookie: `sid=${session.token}`, txKey: session.txKey, userId: session.user.id });
    },
  };
}

export interface ZipEntry {
  name: string;
  data?: string | Buffer;
  /** Modo Unix (p. ej. 0o120777 para un symlink). */
  mode?: number;
}

export function makeZip(entries: readonly ZipEntry[]): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data) : (entry.data ?? Buffer.from('x'));
    zip.addBuffer(data, entry.name, entry.mode === undefined ? {} : { mode: entry.mode });
  }
  zip.end();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

/** Reemplaza un texto por otro del mismo largo en todo el zip (nombres en los encabezados). */
export function patchZip(zip: Buffer, from: string, to: string): Buffer {
  if (from.length !== to.length) throw new Error('mismo largo');
  const result = Buffer.from(zip);
  for (let i = result.indexOf(from); i !== -1; i = result.indexOf(from, i + 1)) result.write(to, i);
  return result;
}
