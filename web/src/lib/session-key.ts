// La clave de sesión K_tx en el navegador (docs/specs/cifrado.md, "Clave de sesión").
//
// Vive en sessionStorage: sobrevive a la recarga y se borra al cerrar la pestaña. La cookie de sesión es
// una sola por navegador, así que todas las pestañas comparten la misma sesión y la misma K_tx: una
// pestaña nueva (sin clave) la pide a las abiertas por BroadcastChannel. Un login avisa la clave nueva a
// las demás y un logout las deja sin clave. Junto con la clave va el desfase del reloj con el server,
// porque la ventana del anti-replay es de ±60 s.
import { base64ToBytes, bytesToBase64Url } from '@latexweb/shared';

const STORAGE_KEY = 'latexweb.session';
const CHANNEL_NAME = 'latexweb-session';
/** Cuánto espera una pestaña nueva la respuesta de las demás. */
const RELAY_TIMEOUT_MS = 300;

export interface SessionKey {
  txKey: Uint8Array;
  /** Hora del server menos la del navegador, en ms. */
  offsetMs: number;
}

interface Stored {
  txKey: string;
  offsetMs: number;
}

type RelayMessage = { type: 'need' } | ({ type: 'key' } & Stored) | { type: 'logout' };

function read(): SessionKey | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<Stored>;
    if (typeof stored.txKey !== 'string' || typeof stored.offsetMs !== 'number') return null;
    const txKey = base64ToBytes(stored.txKey);
    return txKey.length === 32 ? { txKey, offsetMs: stored.offsetMs } : null;
  } catch {
    return null;
  }
}

const toStored = (key: SessionKey): Stored => ({ txKey: bytesToBase64Url(key.txKey), offsetMs: key.offsetMs });

function write(key: SessionKey | null): void {
  current = key;
  try {
    if (key) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(toStored(key)));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Sin sessionStorage (modo privado estricto): la clave queda solo en memoria.
  }
}

let current: SessionKey | null = read();
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME);
const waiting = new Set<() => void>();

channel?.addEventListener('message', (event: MessageEvent<RelayMessage>) => {
  const message = event.data;
  if (message.type === 'need' && current) channel.postMessage({ type: 'key', ...toStored(current) } satisfies RelayMessage);
  else if (message.type === 'key') {
    try {
      write({ txKey: base64ToBytes(message.txKey), offsetMs: message.offsetMs });
    } catch {
      return;
    }
    for (const resolve of waiting) resolve();
  } else if (message.type === 'logout') write(null);
});

export const getSessionKey = (): SessionKey | null => current;

/** Hora del server estimada (para la marca de tiempo de cada petición). */
export const serverNow = (): number => Date.now() + (current?.offsetMs ?? 0);

/** Guarda la clave de un login o registro y se la pasa a las otras pestañas (comparten la cookie). */
export function setSessionKey(txKey: string, serverTime: string): void {
  const parsed = Date.parse(serverTime);
  const key = { txKey: base64ToBytes(txKey), offsetMs: Number.isFinite(parsed) ? parsed - Date.now() : 0 };
  write(key);
  channel?.postMessage({ type: 'key', ...toStored(key) } satisfies RelayMessage);
}

/** Borra la clave. `everywhere`: también en las otras pestañas (logout o sesión vencida). */
export function clearSessionKey(everywhere: boolean): void {
  if (current) current.txKey.fill(0);
  write(null);
  if (everywhere) channel?.postMessage({ type: 'logout' } satisfies RelayMessage);
}

/** Sin clave, la pide a las pestañas abiertas. true si al final hay clave. */
export function recoverSessionKey(): Promise<boolean> {
  if (current) return Promise.resolve(true);
  if (!channel) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiting.delete(done);
      resolve(current !== null);
    };
    const timer = setTimeout(done, RELAY_TIMEOUT_MS);
    waiting.add(done);
    channel.postMessage({ type: 'need' } satisfies RelayMessage);
  });
}
