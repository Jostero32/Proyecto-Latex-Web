import { Redis } from 'ioredis';
import type { ServiceName } from '@latexweb/shared';
import { buildApp } from './app';
import { rotateObjects, rotateRows } from './at-rest';
import { redisReplayGuard } from './channel';
import { loadConfig } from './config';
import { closeDb, createDb, migrateDb } from './db';
import { createAuthService } from './features/auth/service';
import { createGoogleProvider, createRedisGoogleStates } from './features/auth/google';
import type { FastifyRequest } from 'fastify';
import { COLLAB_PATH } from './features/collab/websocket';
import { createBullCompileQueue } from './features/compile/queue';
import { createInvitationEmail } from './features/sharing/email';
import { createStorage } from './storage';

const service: ServiceName = 'server';
const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  const config = loadConfig();

  // Sin cola offline: si Redis no responde, los comandos fallan enseguida y la API devuelve 503
  // en lugar de dejar la petición colgada.
  const redis = new Redis(config.redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
  redis.on('error', () => {
    // ioredis reintenta la conexión solo; los errores de cada comando se manejan donde se usan.
  });
  const queue = createBullCompileQueue(redis, config.compile.ttlSeconds, config.atRest.ring);
  const db = createDb(config.databaseUrl, config.atRest, config.databaseTls);
  await migrateDb(db);
  const auth = createAuthService(db, { atRest: config.atRest.ring });
  const storage = createStorage(config.storage, config.atRest.ring);
  await storage.ensureBucket();
  // Datos de antes del cifrado (versión 0): se cifran con la versión actual antes de atender peticiones.
  const legacyRows = await rotateRows(db, { onlyLegacy: true });
  const legacyObjects = await rotateObjects(storage, { onlyLegacy: true });
  const legacy = Object.values(legacyRows).reduce((a, b) => a + b, 0) + legacyObjects.resealed + legacyObjects.deleted;
  if (legacy > 0) console.log(`[${service}] datos legados cifrados:`, legacyRows, legacyObjects);

  const app = await buildApp(
    {
      auth: { service: auth, cookieSecure: config.cookieSecure, redis, replay: redisReplayGuard(redis),
        ...(config.google ? { google: {
          provider: createGoogleProvider(config.google), states: createRedisGoogleStates(redis), cookieSecret: config.google.cookieSecret,
        } } : {}),
      },
      projects: { db, storage, limits: config.projects, queue, compile: config.compile,
        ...(config.mail ? { invitations: createInvitationEmail(config.mail.smtp, config.mail.publicUrl) } : {}),
      },
      security: config.security,
      docs: config.apiDocs,
    },
    // requestTimeout: tiempo máximo para recibir una petición completa (contra subidas lentas).
    {
      logger: {
        serializers: { req: (request: FastifyRequest) => ({
          method: request.method, url: request.url.split('?')[0]?.replace(/(\/share\/)[^/]+/, '$1[redacted]'), hostname: request.hostname, remoteAddress: request.ip,
        }) },
        redact: ['req.headers.cookie', 'req.headers.authorization'],
      },
      requestTimeout: config.requestTimeoutMs,
    },
  );

  // Sesiones vencidas: se rechazan al leerlas; el barrido solo libera espacio.
  const sweep = setInterval(() => {
    auth.sweepExpiredSessions().catch((error: unknown) => app.log.error({ err: error }, 'error en el barrido de sesiones'));
  }, SESSION_SWEEP_INTERVAL_MS);
  sweep.unref();

  app.addHook('onClose', async () => {
    clearInterval(sweep);
    await queue.close();
    await closeDb(db);
    storage.close();
    redis.disconnect();
  });

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    `${service}: API en http://${config.host}:${config.port}/api y colaboración en ws://${config.host}:${config.port}${COLLAB_PATH}`,
  );

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(`[${service}] No se puede arrancar:`, error instanceof Error ? error.message : error);
  process.exit(1);
});
