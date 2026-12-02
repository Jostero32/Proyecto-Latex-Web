import { expect, it, vi } from 'vitest';
import {
  ARTIFACT_KINDS, compilationArtifactKey, compilationInputPrefix, compilationManifestKey,
  concat, equalConstTime, fromUtf8, hasAcceptedPrivacy, higherRole, isEngine,
  KeyVersionError, objectAad, openAtRest, openJobData, openJobResult, openVersioned,
  PRIVACY_NOTICE, randomBytes, sealAtRest, sealJobData, sealJobResult, sealVersioned,
  utf8, versionOf, type KeyRing, type CompileJobResult,
} from '../src/index';
import { AesGcm } from '../src/crypto/gcm';

it('cifra datos versionados y rechaza clave ausente, AAD ajeno, formato legado y manipulación', () => {
  const ring: KeyRing = { current: 2, keys: new Map([[2, randomBytes(32)]]) };
  const aad = objectAad('projects/p1/files/f1'); const plain = utf8('Documento privado');
  const sealed = sealVersioned(ring, aad, plain); expect(versionOf(sealed)).toBe(2); expect(fromUtf8(openVersioned(ring, aad, sealed))).toBe('Documento privado');
  expect(() => openVersioned(ring, objectAad('otro'), sealed)).toThrow(); expect(() => openVersioned(ring, aad, plain)).toThrow(); expect(versionOf(new Uint8Array())).toBeNull();
  expect(() => openVersioned({ current: 1, keys: new Map() }, aad, sealed)).toThrow(KeyVersionError);
  const cell = sealAtRest(ring, ['documents', 'p1'], plain); expect(openAtRest(ring, cell.keyVersion, ['documents', 'p1'], cell.data)).toEqual(plain);
  const cipher = new AesGcm(); const key = randomBytes(32); const iv = randomBytes(12);
  const ciphertext = cipher.encrypt(plain, key, iv, aad.length ? utf8(aad.join('|')) : undefined);
  expect(cipher.decrypt(ciphertext, key, iv, utf8(aad.join('|')))).toEqual(plain);
  expect(() => cipher.encrypt(plain, key)).toThrow('requiere IV'); expect(() => cipher.decrypt(ciphertext, key)).toThrow('requiere IV');
  const automatic = cipher.seal(key, plain); expect(cipher.open(key, automatic)).toEqual(plain);
  expect(() => cipher.decrypt(new Uint8Array(2), key, iv)).toThrow();
});

it('los jobs y resultados no se pueden mover a otro identificador ni aceptar en claro', () => {
  const ring: KeyRing = { current: 1, keys: new Map([[1, randomBytes(32)]]) };
  const job = { compilationId: 'c1', mainFile: 'main.tex', engine: 'pdflatex' as const };
  const sealed = sealJobData(ring, job); expect(openJobData(ring, sealed)).toEqual(job);
  expect(() => openJobData(ring, { ...sealed, compilationId: 'c2' })).toThrow();
  for (const invalid of [null, {}, { compilationId: 'c1' }]) expect(() => openJobData(ring, invalid)).toThrow('sin sellar');
  const result: CompileJobResult = { outcome: 'success', exitCode: 0, durationMs: 10, hasPdf: true, hasLog: true, hasSynctex: false, pdfMissingReason: null, diagnostics: [] };
  const sealedResult = sealJobResult(ring, 'c1', result); expect(openJobResult(ring, 'c1', sealedResult)).toEqual(result);
  expect(() => openJobResult(ring, 'c2', sealedResult)).toThrow(); for (const invalid of [null, {}]) expect(() => openJobResult(ring, 'c1', invalid)).toThrow('sin sellar');
  expect(ARTIFACT_KINDS.map((kind) => compilationArtifactKey('c1', kind))).toContain('compilations/c1/output.pdf');
  expect(compilationInputPrefix('c1')).toBe('compilations/c1/input/'); expect(compilationManifestKey('c1')).toBe('compilations/c1/manifest');
});

it('contratos públicos conservan permisos, versión de privacidad y utilidades de bytes', () => {
  expect(higherRole('owner', 'viewer')).toBe('owner'); expect(higherRole('viewer', 'editor')).toBe('editor');
  expect(isEngine('xelatex')).toBe(true); expect(isEngine({})).toBe(false);
  expect(hasAcceptedPrivacy({ privacy: null })).toBe(false); expect(hasAcceptedPrivacy({ privacy: { version: 'anterior', acceptedAt: '2026-01-01' } })).toBe(false); expect(hasAcceptedPrivacy({ privacy: { version: PRIVACY_NOTICE.version, acceptedAt: '2026-01-01' } })).toBe(true);
  expect(concat(utf8('a'), utf8('b'))).toEqual(utf8('ab')); expect(equalConstTime(utf8('a'), utf8('ab'))).toBe(false);
});

it('la demostración académica detecta alteración de AES y destruye la clave OTP', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try { await import('../src/crypto/demo'); expect(log).toHaveBeenCalledWith(expect.stringContaining('rechazado')); expect(log).toHaveBeenCalledWith(expect.stringContaining('(destruida)')); }
  finally { log.mockRestore(); }
}, 60_000);
