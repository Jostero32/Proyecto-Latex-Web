import { expect, it } from 'vitest';
import { decodeEnvelope, decodeForm, encodeEnvelope, frameAad, FrameOpener, isRequestId, openHello, openRequest, openResponse, requestAad, sealResponse } from '../src/channel';
import { seal } from '../src/crypto/gcm';
import { utf8 } from '../src/crypto/cipher';
import { randomBytes } from '../src/crypto/random';
import { envKey, envKeyRing } from '../src/env';
import { detectEngineFromSource, normalizeProjectPath, pathKey, isUuid } from '../src/project-paths';

it('rechaza sobres truncados, JSON inválido y cabeceras que no sean objetos', () => {
  expect(() => decodeEnvelope(new Uint8Array(2))).toThrow('corto');
  expect(() => decodeEnvelope(new Uint8Array([0, 0, 0, 1, 255]))).toThrow('ilegible');
  for (const header of [null, [], 'texto', 123]) expect(() => decodeEnvelope(encodeEnvelope(header as object))).toThrow('inválido');
});

it('valida los campos del sobre incluso cuando su etiqueta GCM es correcta', () => {
  const key = randomBytes(32); const id = 'a'.repeat(32); const input = { method: 'POST', url: '/api/projects', id, now: Date.now() };
  for (const header of [{ id: 'otro', ts: input.now }, { id }, { id, ts: 'ayer' }, { id, ts: input.now, type: 7 }]) {
    const sealed = seal(key, encodeEnvelope(header), requestAad(input.method, input.url, id)); expect(() => openRequest(key, { ...input, sealed })).toThrow();
  }
  const valid = seal(key, encodeEnvelope({ id, ts: input.now, type: 'text/plain' }), requestAad(input.method, input.url, id));
  expect(() => openRequest(new Uint8Array(1), { ...input, sealed: valid })).toThrow('32 bytes');
  expect(isRequestId(5)).toBe(false); expect(isRequestId('incorrecto')).toBe(false);
  const response = sealResponse(key, id, 200, {}, utf8('texto')); expect(openResponse(key, id, 200, response).meta).toEqual({});
});

it('rechaza un formulario con tamaños, nombres o archivos incoherentes', () => {
  for (const header of [{}, { parts: 'archivo' }, { parts: [{}] }, { parts: [{ name: 'a', size: -1 }] }, { parts: [{ name: 'a', size: 0, filename: 4 }] }]) {
    expect(() => decodeForm(encodeEnvelope(header))).toThrow();
  }
  expect(decodeForm(encodeEnvelope({ parts: [{ name: 'a', size: 0 }] }))).toEqual([{ name: 'a', data: new Uint8Array() }]);
});

it('no acepta un saludo autenticado con id inválido ni una trama sin secuencia', () => {
  const key = randomBytes(32);
  expect(() => openHello(key, seal(key, utf8('otro-id'), utf8('lw1|ws|hello')))).toThrow('Saludo inválido');
  expect(() => new FrameOpener(key, 'c1', 'c2s').open(seal(key, new Uint8Array(3), frameAad('c1', 'c2s')))).toThrow('sin seq');
});

it('rechaza claves y versiones ilegibles y conserva rutas Unicode válidas', () => {
  for (const value of [undefined, '', '!', 'AA']) expect(() => envKey({ TEST_KEY: value }, 'TEST_KEY')).toThrow();
  expect(() => envKeyRing({ AT_REST_KEYS: '99999:AA', AT_REST_KEY_VERSION: '1' })).toThrow();
  expect(() => envKeyRing({ AT_REST_KEYS: '1:' + Buffer.from(randomBytes(32)).toString('base64') })).toThrow();
  expect(normalizeProjectPath('á/文件/😀.tex').ok).toBe(true); expect(pathKey('A/É.tex')).toBe('a/é.tex'); expect(isUuid('incorrecto')).toBe(false);
  expect(detectEngineFromSource('\uFEFF\n% comentario\n% !TeX program = XELATEX\n')).toBe('xelatex');
  expect(detectEngineFromSource('% !TeX program = desconocido\ntexto')).toBeNull();
});
