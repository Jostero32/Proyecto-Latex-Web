// Protocolo del canal cifrado (sobre, formulario, AAD) y el anillo de claves de reposo. Lo de punta a
// punta contra el server está en server/test/channel.test.ts.
import { describe, expect, it } from 'vitest';
import { atRestAad, openAtRest, sealAtRest } from '../src/at-rest';
import {
  ChannelError,
  decodeEnvelope,
  decodeForm,
  encodeEnvelope,
  encodeForm,
  FrameOpener,
  FrameSealer,
  newConnectionId,
  openHello,
  openRequest,
  openResponse,
  sealHello,
  sealRequest,
  sealResponse,
} from '../src/channel';
import { bytesToBase64Url, utf8 } from '../src/crypto/cipher';
import { randomBytes } from '../src/crypto/random';
import { ConfigError, envKeyRing } from '../src/env';

const key = randomBytes(32);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof ChannelError ? error.code : String(error);
  }
  return 'sin error';
};

describe('canal: petición y respuesta', () => {
  it('ida y vuelta con el cuerpo, el tipo y el id', () => {
    const now = Date.now();
    const { id, sealed } = sealRequest(key, { method: 'post', url: '/api/projects?x=1', now, type: 'application/json', body: utf8('{"a":1}') });
    const opened = openRequest(key, { method: 'POST', url: '/api/projects?x=1', id, sealed, now: now + 1000 });
    expect(opened).toEqual({ ts: now, type: 'application/json', body: utf8('{"a":1}') });
  });

  it('el AAD liga método, ruta e id; la ventana es de ±60 s', () => {
    const now = Date.now();
    const { id, sealed } = sealRequest(key, { method: 'GET', url: '/api/a', now });
    expect(code(() => openRequest(key, { method: 'DELETE', url: '/api/a', id, sealed, now }))).toBe('invalid_seal');
    expect(code(() => openRequest(key, { method: 'GET', url: '/api/b', id, sealed, now }))).toBe('invalid_seal');
    expect(code(() => openRequest(key, { method: 'GET', url: '/api/a', id: 'f'.repeat(32), sealed, now }))).toBe('invalid_seal');
    expect(code(() => openRequest(randomBytes(32), { method: 'GET', url: '/api/a', id, sealed, now }))).toBe('invalid_seal');
    expect(code(() => openRequest(key, { method: 'GET', url: '/api/a', id, sealed, now: now + 60_001 }))).toBe('stale_request');
  });

  it('la respuesta queda ligada al id y al estado', () => {
    const sealed = sealResponse(key, 'a'.repeat(32), 404, { type: 'application/json', disposition: 'attachment' }, utf8('{}'));
    expect(openResponse(key, 'a'.repeat(32), 404, sealed)).toEqual({ meta: { type: 'application/json', disposition: 'attachment' }, body: utf8('{}') });
    expect(code(() => openResponse(key, 'a'.repeat(32), 200, sealed))).toBe('invalid_seal');
  });

  it('sobre y formulario: ida y vuelta, y rechazan lo malformado', () => {
    const { header, body } = decodeEnvelope(encodeEnvelope({ x: 'ñ' }, utf8('cuerpo')));
    expect([header, body]).toEqual([{ x: 'ñ' }, utf8('cuerpo')]);
    expect(code(() => decodeEnvelope(new Uint8Array([0, 0, 0, 9, 1])))).toBe('invalid_seal');
    const parts = [
      { name: 'name', data: utf8('Tesis') },
      { name: 'file', filename: 'figuras/a.png', data: randomBytes(70) },
      { name: 'file', filename: 'vacío.tex', data: new Uint8Array(0) },
    ];
    expect(decodeForm(encodeForm(parts))).toEqual(parts);
    expect(code(() => decodeForm(encodeEnvelope({ parts: [{ name: 'f', size: 10 }] }, new Uint8Array(3))))).toBe('invalid_seal');
    expect(code(() => decodeForm(encodeEnvelope({ parts: [] }, new Uint8Array(3))))).toBe('invalid_seal');
  });
});

describe('canal: tramas del WebSocket', () => {
  it('saludo, seq creciente y AAD con la conexión y la dirección', () => {
    const id = newConnectionId();
    expect(openHello(key, sealHello(key, id))).toBe(id);
    expect(code(() => openHello(randomBytes(32), sealHello(key, id)))).toBe('invalid_seal');

    const sealer = new FrameSealer(key, id, 'c2s');
    const opener = new FrameOpener(key, id, 'c2s');
    const first = sealer.seal(utf8('uno'));
    const second = sealer.seal(utf8('dos'));
    expect(opener.open(first)).toEqual(utf8('uno'));
    expect(opener.open(second)).toEqual(utf8('dos'));
    expect(code(() => opener.open(second))).toBe('invalid_seal'); // repetida
    expect(code(() => opener.open(first))).toBe('invalid_seal'); // vieja

    const third = sealer.seal(utf8('tres'));
    expect(code(() => new FrameOpener(key, newConnectionId(), 'c2s').open(third))).toBe('invalid_seal'); // otra conexión
    expect(code(() => new FrameOpener(key, id, 's2c').open(third))).toBe('invalid_seal'); // otra dirección
    expect(opener.open(third)).toEqual(utf8('tres'));
  });
});

describe('cifrado en reposo', () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const env = (keys: string, version: string) => ({ AT_REST_KEYS: keys, AT_REST_KEY_VERSION: version });

  it('lee el anillo de claves y rechaza lo inválido', () => {
    const ring = envKeyRing(env(`1:${bytesToBase64Url(k1)}, 2:${Buffer.from(k2).toString('base64')}`, '2'));
    expect(ring.current).toBe(2);
    expect([...ring.keys.keys()]).toEqual([1, 2]);
    expect(ring.keys.get(2)).toEqual(k2);
    for (const bad of [env('', '1'), env(`1:${bytesToBase64Url(k1)}`, '2'), env('1:corta', '1'), env(`0:${bytesToBase64Url(k1)}`, '0'), env(`1:${bytesToBase64Url(k1)},1:${bytesToBase64Url(k2)}`, '1'), {}]) {
      expect(() => envKeyRing(bad)).toThrow(ConfigError);
    }
  });

  it('el AAD liga el dato a su fila y a la versión de la clave', () => {
    const ring = { current: 2, keys: new Map([[1, k1], [2, k2]]) };
    const { data, keyVersion } = sealAtRest(ring, ['projects', 'name', 'p1'], utf8('Tesis'));
    expect(keyVersion).toBe(2);
    expect(openAtRest(ring, 2, ['projects', 'name', 'p1'], data)).toEqual(utf8('Tesis'));
    expect(() => openAtRest(ring, 2, ['projects', 'name', 'p2'], data)).toThrow();
    expect(() => openAtRest(ring, 1, ['projects', 'name', 'p1'], data)).toThrow();
    expect(() => openAtRest({ current: 1, keys: new Map([[1, k1]]) }, 2, ['projects', 'name', 'p1'], data)).toThrow(/versión 2/);
    expect(new TextDecoder().decode(atRestAad(['a', 'b'], 3))).toBe('lw1|a|b|v3');
  });
});
