import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { ServerConfig } from '../src/config';
import type { FastifyRequest } from 'fastify';

const fake = vi.hoisted(() => ({
  config: {} as ServerConfig, closeHook: null as (() => Promise<void>) | null,
  signals: {} as Record<string, () => Promise<void>>, options: {} as { logger: { serializers: { req: (request: FastifyRequest) => unknown } } },
  listen: vi.fn(async () => {}), log: { info: vi.fn(), error: vi.fn() }, queueClose: vi.fn(), dbClose: vi.fn(), storageClose: vi.fn(), disconnect: vi.fn(), sweep: vi.fn(async () => {}),
  count: vi.fn(), rows: vi.fn(), objects: vi.fn(), load: vi.fn(), exit: vi.fn(),
}));
vi.mock('../src/config', () => ({ loadConfig: () => { fake.load(); return fake.config; } }));
vi.mock('../src/db', () => ({ createDb: () => ({}), migrateDb: async () => {}, closeDb: fake.dbClose }));
vi.mock('../src/storage', () => ({ createStorage: () => ({ ensureBucket: async () => {}, close: fake.storageClose }) }));
vi.mock('../src/at-rest', () => ({ rotateRows: fake.rows, rotateObjects: fake.objects, countByVersion: fake.count }));
vi.mock('../src/channel', () => ({ redisReplayGuard: () => ({}) }));
vi.mock('../src/features/auth/service', () => ({ createAuthService: () => ({ sweepExpiredSessions: fake.sweep }) }));
vi.mock('../src/features/auth/google', () => ({ createGoogleProvider: () => ({}), createRedisGoogleStates: () => ({}) }));
vi.mock('../src/features/sharing/email', () => ({ createInvitationEmail: () => ({}) }));
vi.mock('../src/features/compile/queue', () => ({ createBullCompileQueue: () => ({ close: fake.queueClose }) }));
vi.mock('ioredis', () => ({ Redis: class { on() {} disconnect = fake.disconnect; } }));
vi.mock('../src/app', () => ({ buildApp: async (_deps: unknown, options: typeof fake.options) => {
  fake.options = options;
  return { addHook: (_name: string, hook: () => Promise<void>) => { fake.closeHook = hook; }, listen: fake.listen, log: fake.log, close: async () => { await fake.closeHook?.(); } };
} }));

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers();
  fake.rows.mockResolvedValue({ projects: 0 }); fake.objects.mockResolvedValue({ resealed: 0, deleted: 0 }); fake.count.mockResolvedValue({ projects: { 1: 1 }, files: {} }); fake.load.mockImplementation(() => {});
  const ring = { current: 1, keys: new Map([[1, randomBytes(32)]]) };
  fake.config = {
    databaseUrl: 'postgresql://localhost/test', redisUrl: 'redis://localhost', atRest: { ring, indexKey: randomBytes(32) }, port: 3000, host: '127.0.0.1',
    cookieSecure: false, requestTimeoutMs: 120_000, security: { allowedHosts: ['localhost'], allowedOrigins: ['http://localhost'] }, apiDocs: false,
    projects: { maxBytes: 1000, maxFiles: 10, fileMaxBytes: 100, docMaxBytes: 100 }, compile: { ttlSeconds: 60, maxQueued: 5 },
    storage: { endpoint: 'http://localhost:9000', region: 'local', accessKey: 'test', secretKey: randomBytes(24).toString('hex'), bucket: 'test' },
  };
  vi.spyOn(process, 'exit').mockImplementation(fake.exit as never);
  const on = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: () => Promise<void>) => { if (event === 'SIGINT' || event === 'SIGTERM') { fake.signals[event] = handler; return process; } return on(event, handler); }) as typeof process.on);
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); process.exitCode = 0; });

it.each([false, true])('arranca, redacta URLs y cierra recursos; proveedores configurados: %s', async (providers) => {
  if (providers) {
    fake.config.google = { clientId: 'test', clientSecret: randomBytes(24).toString('hex'), cookieSecret: randomBytes(32).toString('hex'), redirectUri: 'https://example.test/callback' };
    fake.config.mail = { publicUrl: 'https://example.test', smtp: { host: 'smtp.test', port: 587, secure: false, user: 'test', password: randomBytes(24).toString('hex'), from: 'test@example.com' } };
    fake.rows.mockResolvedValue({ projects: 1 });
  }
  await import('../src/index'); await vi.dynamicImportSettled(); expect(fake.listen).toHaveBeenCalledWith({ host: '127.0.0.1', port: 3000 });
  const serialized = fake.options.logger.serializers.req({ method: 'GET', url: '/api/share/token-privado?dato=secreto', hostname: 'example.test', ip: '127.0.0.1' } as FastifyRequest);
  expect(serialized).toMatchObject({ url: '/api/share/[redacted]' });
  fake.sweep.mockRejectedValueOnce(new Error('barrido')); await vi.advanceTimersByTimeAsync(3600_000); expect(fake.log.error).toHaveBeenCalled();
  await fake.signals.SIGTERM!();
  await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(0));
  expect({ queue: fake.queueClose.mock.calls.length, db: fake.dbClose.mock.calls.length, storage: fake.storageClose.mock.calls.length, redis: fake.disconnect.mock.calls.length }).toEqual({ queue: 1, db: 1, storage: 1, redis: 1 });
});

it.each([false, true])('la CLI de rotación informa versiones pendientes: %s', async (pending) => {
  fake.count.mockResolvedValue({ projects: pending ? { 1: 2, 2: 1 } : { 1: 3 }, files: {} });
  await import('../src/rotate-keys'); await vi.dynamicImportSettled();
  expect(fake.rows).toHaveBeenCalled(); expect(fake.objects).toHaveBeenCalled(); expect(fake.dbClose).toHaveBeenCalled(); expect(fake.storageClose).toHaveBeenCalled(); expect(process.exitCode).toBe(pending ? 1 : 0);
});

it('un fallo de configuración se registra y detiene el arranque', async () => {
  fake.load.mockImplementation(() => { throw new Error('configuración inválida'); });
  await import('../src/index'); await vi.dynamicImportSettled(); expect(fake.listen).not.toHaveBeenCalled(); expect(fake.exit).toHaveBeenCalledWith(1);
});

it('la CLI de rotación cierra recursos y registra el error si falla una operación', async () => {
  fake.rows.mockRejectedValueOnce(new Error('base indisponible'));
  await import('../src/rotate-keys'); await vi.dynamicImportSettled();
  expect(fake.dbClose).toHaveBeenCalledOnce(); expect(fake.storageClose).toHaveBeenCalledOnce(); expect(fake.exit).toHaveBeenCalledWith(1); expect(console.error).toHaveBeenCalledWith('[rotate-keys] falló:', 'base indisponible');
});
