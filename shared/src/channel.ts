// Canal cifrado con la clave de sesión K_tx (docs/specs/cifrado.md, "Canal REST"). Lo usan la web (para
// sellar las peticiones y abrir las respuestas), el server (al revés) y los tests. TS puro.
//
// Petición: cabecera X-Lw-Request-Id (16 bytes aleatorios en hex) y el sellado, en el cuerpo
// (application/vnd.latexweb.sealed) o, si el método no lleva cuerpo, en la cabecera X-Lw-Sealed
// (base64url). AAD = lw1|req|<MÉTODO>|<url>|<id>. El texto plano es un sobre: {id, ts, type} + cuerpo.
// Respuesta: el mismo estado y el sellado del sobre {type, disposition} + cuerpo, con AAD = lw1|res|<id>|<estado>.
import { base64ToBytes, bytesToBase64Url, bytesToHex, fromUtf8, utf8 } from './crypto/cipher';
import { GcmAuthError, open, seal } from './crypto/gcm';
import { OneTimePad } from './crypto/otp';
import { randomBytes } from './crypto/random';

export const SEALED_CONTENT_TYPE = 'application/vnd.latexweb.sealed';
/** Cuerpo interno de una subida: partes con nombre, nombre de archivo opcional y datos. */
export const SEALED_FORM_TYPE = 'application/vnd.latexweb.form';
export const REQUEST_ID_HEADER = 'x-lw-request-id';
export const SEALED_HEADER = 'x-lw-sealed';
/** Ventana de la marca de tiempo de una petición. */
export const REQUEST_MAX_SKEW_MS = 60_000;
/** Métodos que llevan el sellado en la cabecera (no tienen cuerpo). */
export const BODYLESS_METHODS: readonly string[] = ['GET', 'HEAD', 'DELETE'];

export type ChannelErrorCode = 'sealed_required' | 'invalid_seal' | 'stale_request' | 'replayed_request';

export class ChannelError extends Error {
  override name = 'ChannelError';
  constructor(
    readonly code: ChannelErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new ChannelError('invalid_seal', message);

export const isRequestId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

export const requestAad = (method: string, url: string, id: string) => utf8(`lw1|req|${method.toUpperCase()}|${url}|${id}`);
export const responseAad = (id: string, status: number) => utf8(`lw1|res|${id}|${status}`);

// --- Sobre: u32 largo del encabezado JSON · encabezado · cuerpo -----------------------------------

export function encodeEnvelope(header: object, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const json = utf8(JSON.stringify(header));
  const out = new Uint8Array(4 + json.length + body.length);
  out[0] = json.length >>> 24;
  out[1] = (json.length >>> 16) & 255;
  out[2] = (json.length >>> 8) & 255;
  out[3] = json.length & 255;
  out.set(json, 4);
  out.set(body, 4 + json.length);
  return out;
}

export function decodeEnvelope(bytes: Uint8Array): { header: Record<string, unknown>; body: Uint8Array } {
  if (bytes.length < 4) throw invalid('Sobre demasiado corto');
  const length = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  if (4 + length > bytes.length) throw invalid('Sobre con largo inválido');
  let header: unknown;
  try {
    header = JSON.parse(fromUtf8(bytes.subarray(4, 4 + length)));
  } catch {
    throw invalid('Encabezado del sobre ilegible');
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header)) throw invalid('Encabezado del sobre inválido');
  return { header: header as Record<string, unknown>, body: bytes.subarray(4 + length) };
}

function openOrThrow(key: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array {
  try {
    return open(key, sealed, aad);
  } catch (error) {
    if (error instanceof GcmAuthError) throw invalid('El sello no es válido');
    throw error;
  }
}

// --- Petición ------------------------------------------------------------------------------------

export interface SealedRequest {
  id: string;
  sealed: Uint8Array;
}

/** Sella una petición. `now` es la hora del server estimada por el cliente (con su desfase). */
export function sealRequest(
  key: Uint8Array,
  input: { method: string; url: string; now: number; type?: string; body?: Uint8Array },
): SealedRequest {
  const id = bytesToHex(randomBytes(16));
  const header = { id, ts: input.now, ...(input.type ? { type: input.type } : {}) };
  return { id, sealed: seal(key, encodeEnvelope(header, input.body), requestAad(input.method, input.url, id)) };
}

export interface OpenedRequest {
  ts: number;
  type: string | undefined;
  body: Uint8Array;
}

/** Abre y valida una petición: etiqueta, id y marca de tiempo. El anti-replay lo hace quien llama. */
export function openRequest(key: Uint8Array, input: { method: string; url: string; id: string; sealed: Uint8Array; now: number }): OpenedRequest {
  const { header, body } = decodeEnvelope(openOrThrow(key, input.sealed, requestAad(input.method, input.url, input.id)));
  if (header.id !== input.id) throw invalid('El id de la petición no coincide');
  if (typeof header.ts !== 'number' || !Number.isFinite(header.ts)) throw invalid('Falta la marca de tiempo');
  if (Math.abs(input.now - header.ts) > REQUEST_MAX_SKEW_MS) throw new ChannelError('stale_request', 'La petición está fuera de la ventana de tiempo');
  if (header.type !== undefined && typeof header.type !== 'string') throw invalid('Tipo de contenido inválido');
  return { ts: header.ts, type: header.type, body };
}

// --- Respuesta -----------------------------------------------------------------------------------

export interface ResponseMeta {
  type?: string;
  disposition?: string;
}

export function sealResponse(key: Uint8Array, id: string, status: number, meta: ResponseMeta, body: Uint8Array): Uint8Array {
  return seal(key, encodeEnvelope(meta, body), responseAad(id, status));
}

export function openResponse(key: Uint8Array, id: string, status: number, sealed: Uint8Array): { meta: ResponseMeta; body: Uint8Array } {
  const { header, body } = decodeEnvelope(openOrThrow(key, sealed, responseAad(id, status)));
  const meta: ResponseMeta = {};
  if (typeof header.type === 'string') meta.type = header.type;
  if (typeof header.disposition === 'string') meta.disposition = header.disposition;
  return { meta, body };
}

// --- Formulario sellado (subidas) -----------------------------------------------------------------

export interface FormPart {
  name: string;
  /** Solo en los archivos: su ruta en el proyecto. */
  filename?: string;
  data: Uint8Array;
}

export function encodeForm(parts: readonly FormPart[]): Uint8Array {
  const header = { parts: parts.map((p) => ({ name: p.name, ...(p.filename === undefined ? {} : { filename: p.filename }), size: p.data.length })) };
  const body = new Uint8Array(parts.reduce((n, p) => n + p.data.length, 0));
  let off = 0;
  for (const p of parts) {
    body.set(p.data, off);
    off += p.data.length;
  }
  return encodeEnvelope(header, body);
}

/** Lanza ChannelError('invalid_seal') si el formulario no tiene la forma esperada. */
export function decodeForm(bytes: Uint8Array): FormPart[] {
  const { header, body } = decodeEnvelope(bytes);
  if (!Array.isArray(header.parts)) throw invalid('Formulario inválido');
  const parts: FormPart[] = [];
  let off = 0;
  for (const raw of header.parts as unknown[]) {
    const part = raw as { name?: unknown; filename?: unknown; size?: unknown };
    if (typeof part.name !== 'string' || !Number.isSafeInteger(part.size) || (part.size as number) < 0) throw invalid('Parte de formulario inválida');
    if (part.filename !== undefined && typeof part.filename !== 'string') throw invalid('Nombre de archivo inválido');
    const size = part.size as number;
    if (off + size > body.length) throw invalid('Formulario truncado');
    parts.push({ name: part.name, ...(part.filename === undefined ? {} : { filename: part.filename }), data: body.subarray(off, off + size) });
    off += size;
  }
  if (off !== body.length) throw invalid('Formulario con datos de más');
  return parts;
}

// --- Tramas del WebSocket /collab (docs/specs/cifrado.md, "Canal WebSocket") ------------------------
// Al abrir, el server manda un saludo sellado con el id de la conexión (16 bytes aleatorios). Después,
// cada trama es seal(K_tx, seq(u64) ‖ trama de Hocuspocus) con AAD = lw1|ws|<id>|<dirección>: una trama
// copiada a otra conexión o a la otra dirección falla la etiqueta, y un seq repetido o menor se rechaza.

export type FrameDirection = 'c2s' | 's2c';

const HELLO_AAD = utf8('lw1|ws|hello');
const CONNECTION_ID_BYTES = 16;
const SEQ_BYTES = 8;

export const frameAad = (connectionId: string, direction: FrameDirection) => utf8(`lw1|ws|${connectionId}|${direction}`);

/** Id de conexión nuevo (hex). Lo genera el server. */
export const newConnectionId = (): string => bytesToHex(randomBytes(CONNECTION_ID_BYTES));

export function sealHello(key: Uint8Array, connectionId: string): Uint8Array {
  return seal(key, utf8(connectionId), HELLO_AAD);
}

/** Id de conexión del saludo; lanza ChannelError si no es auténtico. */
export function openHello(key: Uint8Array, sealed: Uint8Array): string {
  const id = fromUtf8(openOrThrow(key, sealed, HELLO_AAD));
  if (!/^[0-9a-f]{32}$/.test(id)) throw invalid('Saludo inválido');
  return id;
}

/** Sella las tramas de una dirección: seq 1, 2, 3… */
export class FrameSealer {
  private seq = 0;
  private readonly aad: Uint8Array;

  constructor(
    private readonly key: Uint8Array,
    connectionId: string,
    direction: FrameDirection,
  ) {
    this.aad = frameAad(connectionId, direction);
  }

  seal(frame: Uint8Array): Uint8Array {
    this.seq += 1;
    const plain = new Uint8Array(SEQ_BYTES + frame.length);
    const hi = Math.floor(this.seq / 2 ** 32);
    const lo = this.seq >>> 0;
    for (let i = 0; i < 4; i++) {
      plain[i] = (hi >>> (24 - 8 * i)) & 255;
      plain[4 + i] = (lo >>> (24 - 8 * i)) & 255;
    }
    plain.set(frame, SEQ_BYTES);
    return seal(this.key, plain, this.aad);
  }
}

/** Abre las tramas de una dirección: el seq tiene que ser estrictamente creciente. */
export class FrameOpener {
  private last = 0;
  private readonly aad: Uint8Array;

  constructor(
    private readonly key: Uint8Array,
    connectionId: string,
    direction: FrameDirection,
  ) {
    this.aad = frameAad(connectionId, direction);
  }

  /** La trama de Hocuspocus; lanza ChannelError si no es auténtica o el seq no avanza. */
  open(sealed: Uint8Array): Uint8Array {
    const plain = openOrThrow(this.key, sealed, this.aad);
    if (plain.length < SEQ_BYTES) throw invalid('Trama sin seq');
    let hi = 0;
    let lo = 0;
    for (let i = 0; i < 4; i++) {
      hi = hi * 256 + plain[i]!;
      lo = lo * 256 + plain[4 + i]!;
    }
    const seq = hi * 2 ** 32 + lo;
    if (seq <= this.last) throw invalid('Trama repetida o fuera de orden');
    this.last = seq;
    return plain.subarray(SEQ_BYTES);
  }
}

// --- OTP en la entrega de K_tx (docs/specs/cifrado.md, "DES y OTP en el sistema") -----------------
// Login, registro y la entrega tras Google son las únicas respuestas sin AES: K_tx va cifrada con un
// pad de un solo uso que el cliente genera en cada intento y manda en X-Lw-Otp-Pad. La respuesta lleva
// txKeyOtp = K_tx XOR pad; el cliente la descifra y destruye el pad.

export const OTP_PAD_HEADER = 'x-lw-otp-pad';
export const TX_KEY_BYTES = 32;

/** Cliente: pad nuevo para un intento de login (32 bytes, el largo de K_tx) y su valor de cabecera. */
export function newTxKeyPad(): { pad: Uint8Array; header: string } {
  const pad = new OneTimePad().generateKey(TX_KEY_BYTES);
  return { pad, header: bytesToBase64Url(pad) };
}

/** Server: el pad de la cabecera, o null si falta o no mide 32 bytes. */
export function readTxKeyPad(header: unknown): Uint8Array | null {
  if (typeof header !== 'string') return null;
  try {
    const pad = base64ToBytes(header);
    return pad.length === TX_KEY_BYTES ? pad : null;
  } catch {
    return null;
  }
}

/** Server: K_tx cifrada con el pad (OTP), en base64url. */
export function maskTxKey(txKey: Uint8Array, pad: Uint8Array): string {
  return bytesToBase64Url(new OneTimePad().apply(txKey, pad));
}

/** Cliente: K_tx a partir de la respuesta. Destruye el pad: no puede volver a usarse. */
export function unmaskTxKey(txKeyOtp: string, pad: Uint8Array): Uint8Array {
  return new OneTimePad().decrypt(base64ToBytes(txKeyOtp), pad);
}
