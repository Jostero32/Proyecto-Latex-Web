// Colaboración en tiempo real: Hocuspocus (Yjs) montado sobre el servidor HTTP de Fastify,
// en el mismo proceso y puerto que la API REST. WebSocket en COLLAB_PATH.
//
// Replica la unión que hace la clase `Server` de @hocuspocus/server 4.8 (adaptador de Node de
// crossws → hocuspocus.handleConnection) pero sin crear un segundo servidor HTTP.
//
// Seguridad, en orden: Host y Origin (como la API), la cookie de sesión antes de aceptar el upgrade,
// y en `onConnect` el permiso sobre el proyecto del documento (`project:<id>`): un lector queda en
// solo lectura. Un documento no puede crecer más de `docMaxBytes`.
import { hasAcceptedPrivacy } from '@latexweb/shared';
//
// Cifrado (docs/specs/cifrado.md, "Canal WebSocket"): encima del protocolo de Hocuspocus, sin tocarlo.
// Al abrir, el server manda un saludo sellado con K_tx y un id de conexión nuevo; después cada trama,
// en los dos sentidos, va sellada con ese id y la dirección en el AAD y un seq creciente. Una trama
// inválida, copiada de otra conexión o repetida cierra la conexión sin llegar a Hocuspocus.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type Document, type WebSocketLike } from '@hocuspocus/server';
import { FrameOpener, FrameSealer, newConnectionId, sealHello } from '@latexweb/shared';
import crossws from 'crossws/adapters/node';
import type { FastifyInstance } from 'fastify';
import * as Y from 'yjs';
import type { Db } from '../../db';
import { sha256, type MutationAudit } from '../audit/service';
import { isAllowedHost, isAllowedOrigin, type RequestGuardOptions } from '../../http';
import { SESSION_COOKIE } from '../auth/guard';
import type { AuthService } from '../auth/service';
import { assertProjectAccess, roleAllows } from '../projects/service';
import { loadDocument, projectIdOf, storeDocument, type CollabContext } from './documents';

export const COLLAB_PATH = '/collab';

/**
 * Tamaño máximo de un mensaje WebSocket. El valor por defecto de `ws` es 100 MiB, y se aplica
 * antes de autenticar: muchas conexiones con mensajes así agotarían la memoria del proceso, que
 * también sirve la API.
 */
export const COLLAB_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

/** Código de cierre de la conexión a un documento que supera el tope. */
export const DOC_TOO_LARGE_CODE = 4413;
/** Código de cierre de una trama que no es auténtica, de otra conexión o repetida. */
export const INVALID_FRAME_CODE = 4400;

type ClientConnection = ReturnType<Hocuspocus['handleConnection']>;

/** Una conexión abierta: la de Hocuspocus y el abridor de las tramas que manda el cliente. */
interface PeerState {
  connection: ClientConnection;
  opener: FrameOpener;
}

export interface CollabOptions {
  /** Sin base: documentos en memoria y sin permisos (solo para los tests del upgrade). */
  db?: Db;
  auth?: AuthService;
  audit?: MutationAudit;
  docMaxBytes: number;
}

/** Hocuspocus con persistencia en `documents`, permisos por proyecto y tope de tamaño. */
export function createCollab({ db, auth, audit, docMaxBytes }: CollabOptions): Hocuspocus {
  // Tamaño estimado de cada documento abierto: el exacto (codificar el documento) se calcula solo
  // cuando la suma de lo recibido se acerca al tope.
  const estimates = new WeakMap<Document, number>();
  const pending = new WeakMap<object, { id: string; changed: boolean; after: Record<string, unknown> | null }>();
  const snapshotHash = (doc: Document) => sha256(Y.encodeSnapshot(Y.snapshot(doc)));
  const sizeOf = (document: Document) => Y.encodeStateAsUpdate(document).length;

  return new Hocuspocus<CollabContext>({
    name: 'collab',
    quiet: true,
    debounce: 2_000,
    maxDebounce: 10_000,
    ...(db
      ? {
          async onLoadDocument({ document, documentName }) {
            const projectId = projectIdOf(documentName);
            if (!projectId) throw new Error(`documento inválido: ${documentName}`);
            await loadDocument(db, projectId, document);
          },
          async onStoreDocument({ document, documentName }) {
            const projectId = projectIdOf(documentName);
            if (projectId) await storeDocument(db, projectId, document);
          },
          // Antes de cargar el documento: un no miembro (o un nombre que no es de proyecto) no llega a
          // abrirlo. Hocuspocus responde permission-denied a ese documento.
          async onConnect({ documentName, context, connectionConfig }) {
            const projectId = projectIdOf(documentName);
            if (!projectId || !context.userId) throw new Error('documento o sesión inválidos');
            const { role } = await assertProjectAccess(db, context.userId, projectId, 'read');
            connectionConfig.readOnly = !roleAllows(role, 'write');
          },
        }
      : {}),
    async beforeSync({ document, documentName, connection, context, type, payload }) {
      if (!audit || (type !== 1 && type !== 2)) return;
      // Sync inicial y retransmisiones sin cambios no generan filas de mutación.
      if (Y.snapshotContainsUpdate(Y.snapshot(document), payload)) return;
      const projectId = projectIdOf(documentName);
      if (!projectId || !context.userId) throw new Error('documento o sesión inválidos');
      const id = await audit.begin({ actorId: context.userId, projectId, resourceId: projectId,
        source: 'collab', action: 'document.update', before: { snapshotSha256: snapshotHash(document) } });
      pending.set(connection, { id, changed: false, after: null });
    },
    async onChange({ document, connection, update }) {
      // El origen real del update identifica al actor; no atribuir los cambios REST ni de otros peers.
      const event = connection ? pending.get(connection) : undefined;
      if (event) {
        event.changed = true;
        event.after = { snapshotSha256: snapshotHash(document), updateSha256: sha256(update) };
      }
    },
    async afterHandleMessage({ connection }) {
      const event = pending.get(connection);
      if (!event || !audit) return;
      pending.delete(connection);
      try {
        await audit.finish(event.id, { after: event.after,
          outcome: event.changed ? 'applied' : connection.readOnly ? 'denied' : 'unchanged' });
      } catch {
        // El update puede haberse aplicado: queda intención pendiente; no fingir rollback.
        connection.close({ code: 1011, reason: 'audit-unavailable' });
        throw new Error('No se pudo finalizar la bitácora de colaboración');
      }
    },
    async beforeHandleMessage({ document, documentName, update, context, connection }) {
      if (auth) {
        const user = context.sessionToken ? await auth.getUserBySessionToken(context.sessionToken) : null;
        if (!user || user.id !== context.userId || !hasAcceptedPrivacy(user)) {
          throw Object.assign(new Error('sesión inválida'), { code: 4401, reason: 'session-expired' });
        }
      }
      if (db) {
        const projectId = projectIdOf(documentName);
        if (!projectId || !context.userId) throw new Error('documento o sesión inválidos');
        try {
          const { role } = await assertProjectAccess(db, context.userId, projectId, 'read');
          // También detecta cambios desde otra instancia o directamente en BD, sin reconexión.
          connection.readOnly = !roleAllows(role, 'write');
        } catch {
          throw Object.assign(new Error('permisos revocados'), { code: 4403, reason: 'permissions-changed' });
        }
      }
      let estimate = (estimates.get(document) ?? sizeOf(document)) + update.length;
      if (estimate > docMaxBytes) estimate = sizeOf(document) + update.length;
      estimates.set(document, estimate);
      if (estimate > docMaxBytes) {
        throw Object.assign(new Error('documento demasiado grande'), { code: DOC_TOO_LARGE_CODE, reason: 'document-too-large' });
      }
    },
  });
}

export interface AttachCollabOptions {
  guard: RequestGuardOptions;
  /** Sin auth se rechaza toda conexión (401). */
  auth?: AuthService;
}

/** Monta Hocuspocus en `app`. Requiere @fastify/cookie registrado. */
export function attachCollab(app: FastifyInstance, hocuspocus: Hocuspocus, { guard, auth }: AttachCollabOptions): void {
  const connections = new WeakMap<object, PeerState>();

  const websocket = crossws({
    serverOptions: { maxPayload: COLLAB_MAX_MESSAGE_BYTES },
    hooks: {
      // La sesión se valida antes de aceptar el upgrade; el usuario queda en el contexto del peer.
      async upgrade(request) {
        const token = app.parseCookie(request.headers.get('cookie') ?? '')[SESSION_COOKIE];
        const session = auth && token ? await auth.getSession(token) : null;
        if (!session) return new Response(null, { status: 401, statusText: 'Unauthorized' });
        if (!hasAcceptedPrivacy(session.user)) return new Response(null, { status: 403, statusText: 'Privacy acceptance required' });
        return { context: { userId: session.user.id, sessionToken: token, txKey: session.txKey } };
      },
      open(peer) {
        const context: CollabContext = { userId: String(peer.context.userId), sessionToken: String(peer.context.sessionToken) };
        const txKey = peer.context.txKey as Uint8Array;
        const socket = asWebSocketLike(peer.websocket);
        // El saludo va antes que cualquier trama de Hocuspocus: el cliente no manda nada hasta recibirlo.
        const connectionId = newConnectionId();
        socket.send(sealHello(txKey, connectionId));
        const connection = hocuspocus.handleConnection(sealedSocket(socket, new FrameSealer(txKey, connectionId, 's2c')), peer.request, context);
        connections.set(peer, { connection, opener: new FrameOpener(txKey, connectionId, 'c2s') });
        // Hocuspocus cierra las conexiones inactivas; un pong cuenta como actividad.
        (peer.websocket as { on?: (event: string, listener: () => void) => void }).on?.('pong', () =>
          connection.touch(),
        );
      },
      message(peer, message) {
        const state = connections.get(peer);
        if (!state) return;
        let frame: Uint8Array;
        try {
          frame = state.opener.open(message.uint8Array());
        } catch {
          peer.close(INVALID_FRAME_CODE, 'invalid-frame');
          return;
        }
        state.connection.handleMessage(frame);
      },
      close(peer, event) {
        connections.get(peer)?.connection.handleClose({ code: event.code ?? 1000, reason: event.reason ?? '' });
        connections.delete(peer);
      },
      error(peer, error) {
        app.log.error({ err: error, peer: peer.id }, 'error de WebSocket en collab');
      },
    },
  });

  app.server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Nunca dejar una promesa rechazada sin manejar: en Node 22 eso termina el proceso, y con él
    // la API y la colaboración.
    handleUpgrade(request, socket, head).catch((error: unknown) => {
      app.log.error({ err: error }, 'error inesperado en el upgrade de WebSocket');
      rejectUpgrade(socket, 500, 'Internal Server Error');
    });
  });

  async function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const path = parsePath(request.url);
    if (path === null) {
      // p. ej. `GET //% HTTP/1.1`: el parser de URL lanza y antes tumbaba el proceso.
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (path !== COLLAB_PATH) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    // El navegador deja que cualquier página abra un WebSocket a 127.0.0.1 (no hay CORS): sin
    // esto, otro sitio que el usuario visite podría usar su cookie para leer y escribir documentos.
    // Host contra DNS rebinding; Origin contra sitios ajenos (sin Origin = no es un navegador).
    if (!isAllowedHost(request.headers.host, guard)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const origin = Array.isArray(request.headers.origin) ? request.headers.origin[0] : request.headers.origin;
    // Como en la API: también se acepta el mismo origen que el Host (la web servida por el mismo host).
    if (!isAllowedOrigin(origin, guard, request.headers.host)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    await websocket.handleUpgrade(request, socket, head);
  }

  // preClose y no onClose: onClose corre después de que el servidor HTTP terminó de cerrarse, y
  // eso no ocurre mientras haya WebSockets abiertos (app.close() quedaría colgado). Antes de cerrar,
  // se guardan los documentos con cambios pendientes (el debounce).
  app.addHook('preClose', async () => {
    hocuspocus.closeConnections();
    websocket.closeAll(1001, 'servidor cerrándose');
    hocuspocus.flushPendingStores();
    await waitForUnload(hocuspocus);
  });
}

/** Espera a que los documentos abiertos se guarden y se descarguen (hasta 5 s). */
async function waitForUnload(hocuspocus: Hocuspocus): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (hocuspocus.documents.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
}

/** El socket que ve Hocuspocus: cada trama que manda sale sellada. */
function sealedSocket(socket: WebSocketLike, sealer: FrameSealer): WebSocketLike {
  return {
    send(data) {
      socket.send(sealer.seal(toBytes(data)));
    },
    close(code, reason) {
      socket.close(code, reason);
    },
    get readyState() {
      return socket.readyState;
    },
  };
}

function toBytes(data: Parameters<WebSocketLike['send']>[0]): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new Uint8Array(Buffer.from(data, 'utf8'));
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error('Hocuspocus mandó una trama de un tipo no soportado');
}

/** crossws tipa el socket como Partial<WebSocket> (su propio tipo); Hocuspocus necesita send, close y readyState. */
function asWebSocketLike(socket: object): WebSocketLike {
  if (!isWebSocketLike(socket)) throw new Error('el WebSocket de crossws no tiene la forma que espera Hocuspocus');
  return socket;
}

function isWebSocketLike(socket: object): socket is WebSocketLike {
  const candidate = socket as Partial<Record<'send' | 'close' | 'readyState', unknown>>;
  return (
    typeof candidate.send === 'function' &&
    typeof candidate.close === 'function' &&
    typeof candidate.readyState === 'number'
  );
}

/** Ruta de la petición, o null si la URL no se puede interpretar. */
function parsePath(url: string | undefined): string | null {
  try {
    return new URL(url ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.writable) socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
