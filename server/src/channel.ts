// Canal REST cifrado con la clave de sesión K_tx (docs/specs/cifrado.md, "Canal REST"). El formato está
// en shared/src/channel.ts.
//
// - preParsing: carga la sesión de la cookie (y con ella K_tx), abre el sellado de la petición, valida el
//   id, la marca de tiempo y el anti-replay en Redis, y deja el cuerpo en claro para el parser y los
//   esquemas de siempre. Las rutas JSON no cambian.
// - onSend: sella toda respuesta de una petición que pasó por el canal (también los errores). El tipo y
//   el Content-Disposition (que llevan nombres de proyectos y rutas) van dentro del sobre.
//
// Lo que se responde antes de validar el sello (sin sesión, sello inválido, repetida) va en claro: es un
// `{ error, message }` sin datos del usuario. @fastify/multipart lee `request.raw` y no lo que deja
// preParsing, así que las subidas llegan como formulario sellado y se leen con `readForm`.
import { Readable } from 'node:stream';
import {
  base64ToBytes,
  BODYLESS_METHODS,
  ChannelError,
  decodeForm,
  fromUtf8,
  isRequestId,
  openRequest,
  REQUEST_ID_HEADER,
  REQUEST_MAX_SKEW_MS,
  SEAL_OVERHEAD,
  SEALED_CONTENT_TYPE,
  SEALED_FORM_TYPE,
  SEALED_HEADER,
  sealResponse,
} from '@latexweb/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { SESSION_COOKIE } from './features/auth/guard';
import type { AuthService } from './features/auth/service';
import { ApiError } from './http';

declare module 'fastify' {
  interface FastifyRequest {
    /** Clave e id de una petición que llegó por el canal cifrado; null si no (rutas en claro o rechazada). */
    channel: { key: Uint8Array; id: string } | null;
  }
  interface FastifyContextConfig {
    /** `plain`: la ruta no usa el canal cifrado (login, registro, health). */
    channel?: 'plain';
  }
}

/** `config` de las rutas que no usan el canal cifrado. */
export const PLAIN_CHANNEL = { channel: 'plain' } as const;

/** Margen del sellado sobre el `bodyLimit` de la ruta: IV, etiqueta y el encabezado del sobre. */
const ENVELOPE_SLACK = SEAL_OVERHEAD + 64 * 1024;
const DEFAULT_BODY_LIMIT = 1024 * 1024;

/** Anti-replay: `claim` devuelve false si el id ya se vio dentro de la ventana. */
export interface ReplayGuard {
  claim(id: string): Promise<boolean>;
}

/** Ids vistos en Redis con TTL (el doble de la ventana de ±60 s): sobreviven a un reinicio. */
export function redisReplayGuard(redis: Redis): ReplayGuard {
  return {
    async claim(id) {
      return (await redis.set(`latexweb-replay:${id}`, '1', 'PX', 2 * REQUEST_MAX_SKEW_MS, 'NX')) === 'OK';
    },
  };
}

export interface ChannelDeps {
  auth: AuthService;
  replay: ReplayGuard;
  now?: () => number;
}

const CHANNEL_STATUS: Record<ChannelError['code'], number> = {
  sealed_required: 400,
  invalid_seal: 400,
  stale_request: 400,
  replayed_request: 409,
};

const mediaType = (value: unknown) => (typeof value === 'string' ? value.split(';')[0]!.trim().toLowerCase() : '');

/** Registra el canal en `app` (el contexto de /api). Las rutas con `config: PLAIN_CHANNEL` quedan fuera. */
export function registerChannel(app: FastifyInstance, { auth, replay, now = Date.now }: ChannelDeps): void {
  app.decorateRequest('channel', null);
  // El cuerpo interno de una subida; lo lee `readForm` en la ruta.
  app.addContentTypeParser(SEALED_FORM_TYPE, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  // Los rechazos se lanzan y los responde el manejador de errores: responder desde preParsing no corta
  // el parseo del cuerpo (reply.sent es falso mientras corren los onSend).
  const reject = (error: ChannelError) => new ApiError(CHANNEL_STATUS[error.code], error.code, error.message);

  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.routeOptions.config.channel === 'plain') return payload;

    const token = request.cookies[SESSION_COOKIE];
    const session = token ? await auth.getSession(token) : null;
    if (!session) throw new ApiError(401, 'unauthenticated', 'Hay que iniciar sesión');

    const id = request.headers[REQUEST_ID_HEADER];
    if (!isRequestId(id)) throw reject(new ChannelError('invalid_seal', 'Falta el id de la petición'));

    let sealed: Uint8Array;
    const headerSeal = request.headers[SEALED_HEADER];
    if (mediaType(request.headers['content-type']) === SEALED_CONTENT_TYPE && headerSeal === undefined) {
      const limit = (request.routeOptions.bodyLimit ?? DEFAULT_BODY_LIMIT) + ENVELOPE_SLACK;
      const body = await readLimited(payload, limit);
      if (!body) throw new ApiError(413, 'payload_too_large', 'La petición supera el tamaño máximo');
      sealed = body;
    } else if (typeof headerSeal === 'string' && !hasBody(request)) {
      try {
        sealed = base64ToBytes(headerSeal);
      } catch {
        throw reject(new ChannelError('invalid_seal', 'Sello ilegible'));
      }
    } else {
      throw reject(new ChannelError('sealed_required', 'Esta ruta exige el canal cifrado'));
    }

    let opened;
    try {
      opened = openRequest(session.txKey, { method: request.method, url: request.url, id, sealed, now: now() });
    } catch (error) {
      throw error instanceof ChannelError ? reject(error) : error;
    }

    let fresh: boolean;
    try {
      fresh = await replay.claim(id);
    } catch (error) {
      // El anti-replay nunca falla abierto.
      request.log.error({ err: error }, 'anti-replay sin Redis');
      throw new ApiError(503, 'unavailable', 'No se pudo verificar la petición; reintenta en unos segundos');
    }
    if (!fresh) throw reject(new ChannelError('replayed_request', 'Esta petición ya se recibió'));

    request.channel = { key: session.txKey, id };
    request.user = session.user;
    if (BODYLESS_METHODS.includes(request.method)) return payload;

    // El cuerpo en claro reemplaza al sellado: el parser y los esquemas de la ruta lo ven como siempre.
    const body = Buffer.from(opened.body.buffer, opened.body.byteOffset, opened.body.byteLength);
    request.headers = { 'content-type': opened.type, 'content-length': String(body.length), 'transfer-encoding': undefined };
    return Object.assign(Readable.from(body.length > 0 ? [body] : []), { receivedEncodedLength: body.length });
  });

  app.addHook('onSend', async (request, reply, payload) => {
    await request.finalizeMutationAudit?.(payload);
    const channel = request.channel;
    const status = reply.statusCode;
    if (!channel || status === 204 || status === 304) return payload;
    const body = await collect(payload);
    const type = reply.getHeader('content-type');
    const disposition = reply.getHeader('content-disposition');
    reply.removeHeader('content-type');
    reply.removeHeader('content-disposition');
    reply.removeHeader('content-length');
    const sealed = sealResponse(
      channel.key,
      channel.id,
      status,
      { ...(typeof type === 'string' ? { type } : {}), ...(typeof disposition === 'string' ? { disposition } : {}) },
      body,
    );
    reply.header('content-type', SEALED_CONTENT_TYPE);
    return Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  });
}

function hasBody(request: FastifyRequest): boolean {
  const length = request.headers['content-length'];
  return request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

/** Lee el stream entero; null si supera `limit`. */
async function readLimited(stream: Readable, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > limit) {
      stream.destroy();
      return null;
    }
    chunks.push(buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** El payload de onSend (texto, bytes, stream o nada) como bytes. */
async function collect(payload: unknown): Promise<Uint8Array> {
  if (payload === null || payload === undefined) return new Uint8Array(0);
  if (typeof payload === 'string') return new Uint8Array(Buffer.from(payload, 'utf8'));
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof Readable || typeof (payload as { pipe?: unknown }).pipe === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of payload as AsyncIterable<Buffer | string>) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    return new Uint8Array(Buffer.concat(chunks));
  }
  throw new Error('payload de respuesta no soportado por el canal cifrado');
}

export interface FormLimits {
  maxFiles: number;
  fileMaxBytes: number;
  maxFields: number;
  fieldMaxBytes: number;
}

export interface FormData {
  files: { filename: string; data: Buffer }[];
  fields: Map<string, string>;
}

/** Lee el formulario sellado de una subida con los mismos topes que tenía el multipart. */
export function readForm(request: FastifyRequest, limits: FormLimits): FormData {
  if (mediaType(request.headers['content-type']) !== SEALED_FORM_TYPE || !Buffer.isBuffer(request.body)) {
    throw new ApiError(400, 'invalid_request', 'Se espera un formulario con archivos');
  }
  let parts;
  try {
    parts = decodeForm(new Uint8Array(request.body));
  } catch (error) {
    if (error instanceof ChannelError) throw new ApiError(400, 'invalid_request', error.message);
    throw error;
  }
  const tooLarge = () => new ApiError(413, 'payload_too_large', 'La petición supera el tamaño máximo');
  const form: FormData = { files: [], fields: new Map() };
  for (const part of parts) {
    if (part.filename !== undefined) {
      if (part.data.length > limits.fileMaxBytes || form.files.length >= limits.maxFiles) throw tooLarge();
      form.files.push({ filename: part.filename, data: Buffer.from(part.data) });
    } else {
      if (part.data.length > limits.fieldMaxBytes || form.fields.size >= limits.maxFields) throw tooLarge();
      try {
        form.fields.set(part.name, fromUtf8(part.data));
      } catch {
        throw new ApiError(400, 'invalid_request', `El campo ${part.name} no es texto UTF-8`);
      }
    }
  }
  return form;
}
