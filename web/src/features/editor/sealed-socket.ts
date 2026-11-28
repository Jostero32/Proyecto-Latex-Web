// WebSocket con las tramas selladas con K_tx (docs/specs/cifrado.md, "Canal WebSocket"). Se le pasa a
// HocuspocusProvider como `WebSocketPolyfill`: el provider hace `new SealedWebSocket(url)` y usa
// addEventListener (open, message, close, error), send, close, readyState y binaryType, igual que con el
// nativo. El protocolo de Hocuspocus y Yjs no cambia: viaja adentro.
//
// El server manda primero un saludo sellado con el id de la conexión. Hasta recibirlo, el socket queda en
// CONNECTING y no se emite `open`; después cada trama sale con seq creciente y el id y la dirección en el
// AAD. Una trama que no es auténtica cierra la conexión (el provider reconecta con id y seq nuevos).
import { ChannelError, FrameOpener, FrameSealer, openHello } from '@latexweb/shared';
import { getSessionKey } from '../../lib/session-key';

/** Código de cierre de una trama inválida (el mismo que usa el server). */
const INVALID_FRAME_CODE = 4400;

export class SealedWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  /** El provider lo fija; las tramas siempre llegan como ArrayBuffer. */
  binaryType: BinaryType = 'arraybuffer';
  /** El provider numera sus sockets. */
  identifier = 0;

  private readonly socket: WebSocket;
  private readonly txKey: Uint8Array | null;
  private sealer: FrameSealer | null = null;
  private opener: FrameOpener | null = null;

  constructor(url: string | URL) {
    super();
    this.txKey = getSessionKey()?.txKey.slice() ?? null;
    this.socket = new WebSocket(url);
    this.socket.binaryType = 'arraybuffer';
    this.socket.addEventListener('message', (event: MessageEvent) => this.receive(event));
    this.socket.addEventListener('error', () => this.dispatchEvent(new Event('error')));
    this.socket.addEventListener('close', (event: CloseEvent) =>
      this.dispatchEvent(new CloseEvent('close', { code: event.code, reason: event.reason, wasClean: event.wasClean })),
    );
  }

  /** CONNECTING hasta el saludo, aunque el socket nativo ya esté abierto. */
  get readyState(): number {
    if (this.socket.readyState >= WebSocket.CLOSING) return this.socket.readyState;
    return this.sealer ? WebSocket.OPEN : WebSocket.CONNECTING;
  }

  send(data: ArrayBufferLike | ArrayBufferView | Blob | string): void {
    if (!this.sealer) throw new Error('El canal cifrado todavía no está abierto');
    if (typeof data === 'string' || data instanceof Blob) throw new Error('El canal cifrado solo manda tramas binarias');
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    this.socket.send(this.sealer.seal(bytes) as Uint8Array<ArrayBuffer>);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  private receive(event: MessageEvent): void {
    const sealed = new Uint8Array(event.data as ArrayBuffer);
    const key = this.txKey;
    if (!key) {
      this.socket.close(INVALID_FRAME_CODE, 'no-session-key');
      return;
    }
    try {
      if (!this.opener) {
        const connectionId = openHello(key, sealed);
        this.sealer = new FrameSealer(key, connectionId, 'c2s');
        this.opener = new FrameOpener(key, connectionId, 's2c');
        this.dispatchEvent(new Event('open'));
        return;
      }
      const frame = this.opener.open(sealed);
      this.dispatchEvent(new MessageEvent('message', { data: frame.slice().buffer }));
    } catch (error) {
      if (!(error instanceof ChannelError)) throw error;
      this.socket.close(INVALID_FRAME_CODE, 'invalid-frame');
    }
  }
}
