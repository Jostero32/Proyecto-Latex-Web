// Cliente de la API: mismo origen (Vite reenvía /api), con la cookie de sesión. Un error de la API llega
// como ApiRequestError con el código estable de `{ error }`, para decidir el mensaje en la interfaz.
//
// Canal cifrado (docs/specs/cifrado.md): salvo login y registro, cada petición se sella con la clave de
// sesión K_tx (AES-256-GCM, id aleatorio y marca de tiempo) y cada respuesta se abre antes de usarla.
// Quien llama ve un Response normal, con el cuerpo, el tipo y el Content-Disposition de adentro del sobre.
import { useEffect, useState } from 'react';
import {
  BODYLESS_METHODS,
  bytesToBase64Url,
  encodeForm,
  openResponse,
  REQUEST_ID_HEADER,
  SEALED_CONTENT_TYPE,
  SEALED_FORM_TYPE,
  SEALED_HEADER,
  sealRequest,
  utf8,
  type FormPart,
} from '@latexweb/shared';
import { clearSessionKey, getSessionKey, serverNow } from './session-key';

export class ApiRequestError extends Error {
  override name = 'ApiRequestError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Segundos de `Retry-After` (429 y 503), si vino. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

/** Una parte de una subida: un campo de texto o un archivo (con su ruta en el proyecto). */
export interface UploadPart {
  name: string;
  filename?: string;
  data: Blob | string;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** Cuerpo JSON. */
  json?: unknown;
  /** Subida de archivos (formulario sellado). */
  form?: UploadPart[];
  /** Cabeceras extra de una ruta en claro (p. ej. el pad OTP del login). */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** Bootstrap de sesión y metadatos públicos: TLS, sin canal de aplicación. */
const PLAIN_PATHS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/google/session', '/api/auth/providers', '/api/auth/privacy']);

const networkError = () => new ApiRequestError(0, 'network_error', 'No pudimos conectarnos. Revisá tu conexión.');

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { credentials: 'same-origin', ...init });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw networkError();
  }
}

async function formBody(parts: UploadPart[]): Promise<Uint8Array> {
  const encoded: FormPart[] = await Promise.all(
    parts.map(async (part) => ({
      name: part.name,
      ...(part.filename === undefined ? {} : { filename: part.filename }),
      data: typeof part.data === 'string' ? utf8(part.data) : new Uint8Array(await part.data.arrayBuffer()),
    })),
  );
  return encodeForm(encoded);
}

/** Petición sellada con K_tx; devuelve la respuesta ya abierta. */
async function sealedSend(url: string, { method = 'GET', json, form, signal }: RequestOptions): Promise<Response> {
  const session = getSessionKey();
  if (!session) throw new ApiRequestError(401, 'unauthenticated', 'Hay que iniciar sesión');
  let type: string | undefined;
  let body: Uint8Array | undefined;
  if (json !== undefined) {
    type = 'application/json';
    body = utf8(JSON.stringify(json));
  } else if (form) {
    type = SEALED_FORM_TYPE;
    body = await formBody(form);
  }
  const { id, sealed } = sealRequest(session.txKey, { method, url, now: serverNow(), ...(type ? { type } : {}), ...(body ? { body } : {}) });
  const response = BODYLESS_METHODS.includes(method)
    ? await request(url, { method, signal, headers: { [REQUEST_ID_HEADER]: id, [SEALED_HEADER]: bytesToBase64Url(sealed) } })
    : await request(url, { method, signal, headers: { [REQUEST_ID_HEADER]: id, 'content-type': SEALED_CONTENT_TYPE }, body: sealed as BodyInit });
  // Los errores del canal (sin sesión, sello inválido) llegan en claro: no llevan datos del usuario.
  if (response.headers.get('content-type') !== SEALED_CONTENT_TYPE) return response;
  let opened;
  try {
    opened = openResponse(session.txKey, id, response.status, new Uint8Array(await response.arrayBuffer()));
  } catch {
    throw new ApiRequestError(0, 'invalid_seal', 'La respuesta del servidor no es auténtica. Reintentá.');
  }
  const headers = new Headers();
  if (opened.meta.type) headers.set('content-type', opened.meta.type);
  if (opened.meta.disposition) headers.set('content-disposition', opened.meta.disposition);
  for (const name of ['retry-after', 'location']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(opened.body as BodyInit, { status: response.status, headers });
}

async function send(url: string, options: RequestOptions): Promise<Response> {
  const response = PLAIN_PATHS.has(url)
    ? await request(url, {
        method: options.method ?? 'GET',
        signal: options.signal,
        headers: { ...options.headers, ...(options.json === undefined ? {} : { 'content-type': 'application/json' }) },
        body: options.json === undefined ? undefined : JSON.stringify(options.json),
      })
    : await sealedSend(url, options);
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
  const code = typeof body?.error === 'string' ? body.error : 'http_error';
  // Sin sesión: la clave ya no sirve en ninguna pestaña. Un sello inválido: solo la de esta.
  if (code === 'unauthenticated') clearSessionKey(true);
  else if (code === 'invalid_seal') clearSessionKey(false);
  const retry = Number(response.headers.get('retry-after'));
  throw new ApiRequestError(
    response.status,
    code,
    typeof body?.message === 'string' ? body.message : `Error ${response.status}`,
    Number.isFinite(retry) && retry > 0 ? retry : null,
  );
}

/** Petición con respuesta JSON (o sin cuerpo, en un 204). */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await send(`/api${path}`, options);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** Respuesta (ya descifrada) de una ruta completa de la API (`/api/compilations/…/pdf`): PDF, log o SyncTeX. */
export function fetchApi(url: string, signal?: AbortSignal): Promise<Response> {
  return send(url, signal ? { signal } : {});
}

export const isApiError = (error: unknown, code?: string): error is ApiRequestError =>
  error instanceof ApiRequestError && (code === undefined || error.code === code);

/** Mensaje para mostrar de cualquier error (el de la API ya viene en español). */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message;
  return 'Algo salió mal. Reintentá en un momento.';
}

/** Nombre de archivo de un Content-Disposition (RFC 6266: primero `filename*`). */
function dispositionName(header: string | null): string {
  if (!header) return '';
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (extended?.[1]) {
    try {
      return decodeURIComponent(extended[1]);
    } catch {
      // Cae al nombre ASCII.
    }
  }
  return /filename="([^"]*)"/i.exec(header)?.[1] ?? '';
}

/**
 * Descarga un archivo de la API; `filename` cambia el nombre que propone el server. Un enlace directo no
 * puede descifrar: se pide, se abre y se guarda desde un Blob.
 */
export function download(url: string, filename = ''): void {
  void (async () => {
    try {
      const response = await fetchApi(url);
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = filename || dispositionName(response.headers.get('content-disposition'));
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (error) {
      window.alert(`No se pudo descargar: ${errorMessage(error)}`);
    }
  })();
}

/** URL local (blob:) del contenido descifrado de `url`, para un <img>; null mientras carga o si falla. */
export function useObjectUrl(url: string | null): string | null {
  const [objectUrl, setObjectUrl] = useState<{ source: string; href: string } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let href: string | null = null;
    fetchApi(url, controller.signal)
      .then((response) => response.blob())
      .then((blob) => {
        href = URL.createObjectURL(blob);
        setObjectUrl({ source: url, href });
      })
      .catch(() => {
        // Sin vista previa: el archivo se puede seguir descargando.
      });
    return () => {
      controller.abort();
      if (href) URL.revokeObjectURL(href);
    };
  }, [url]);
  return objectUrl && objectUrl.source === url ? objectUrl.href : null;
}
