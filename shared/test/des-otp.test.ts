// DES y OTP aplicados a datos reales del sistema (docs/specs/cifrado.md, "DES y OTP en el sistema"):
// DES-CBC dentro de AES-GCM en el resultado de compilación, y OTP en la entrega de K_tx.
import { describe, expect, it } from 'vitest';
import { deriveKey, openVersioned } from '../src/at-rest';
import { maskTxKey, newTxKeyPad, readTxKeyPad, unmaskTxKey } from '../src/channel';
import { openJobResult, sealJobResult, type CompileJobResult } from '../src/compilation';
import { base64ToBytes, fromUtf8 } from '../src/crypto/cipher';
import { Des } from '../src/crypto/des';
import { randomBytes } from '../src/crypto/random';

const ring = { current: 2, keys: new Map([[1, randomBytes(32)], [2, randomBytes(32)]]) };
const RESULT: CompileJobResult = {
  outcome: 'error',
  exitCode: 12,
  durationMs: 900,
  hasPdf: false,
  hasLog: true,
  hasSynctex: false,
  pdfMissingReason: 'not_produced',
  diagnostics: [{ file: 'main.tex', line: 3, level: 'error', message: 'Undefined control sequence \\FRAGMENTO-SECRETO' }],
};

describe('DES en el resultado de compilación', () => {
  it('va DES-CBC por dentro de AES-GCM y se abre con la clave derivada de la misma versión', () => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const { sealed } = sealJobResult(ring, id, RESULT);
    expect(openJobResult(ring, id, { sealed })).toEqual(RESULT);

    // Quitando solo la capa AES queda el cifrado DES (IV de 8 bytes + bloques de 8), no el JSON.
    const inner = openVersioned(ring, ['job', id, 'result'], base64ToBytes(sealed));
    expect(Buffer.from(inner).toString('latin1')).not.toContain('FRAGMENTO-SECRETO');
    expect((inner.length - 8) % 8).toBe(0);
    const desKey = deriveKey(ring, 2, 'lw1|des|job-result', 8);
    const plain = new Des().decrypt(inner.subarray(8), desKey, inner.subarray(0, 8));
    expect(JSON.parse(fromUtf8(plain))).toEqual(RESULT);

    // Ligado a su compilación (AAD) y a la clave de reposo.
    expect(() => openJobResult(ring, '00000000-0000-4000-8000-000000000000', { sealed })).toThrow();
    expect(() => openJobResult({ current: 2, keys: new Map([[2, randomBytes(32)]]) }, id, { sealed })).toThrow();
  });

  it('la clave DES cambia con la versión de la clave de reposo', () => {
    expect(deriveKey(ring, 1, 'lw1|des|job-result', 8)).not.toEqual(deriveKey(ring, 2, 'lw1|des|job-result', 8));
    expect(deriveKey(ring, 2, 'lw1|des|job-result', 8)).toEqual(deriveKey(ring, 2, 'lw1|des|job-result', 8));
  });
});

describe('OTP en la entrega de K_tx', () => {
  it('K_tx XOR pad de un solo uso, del mismo largo; descifrar destruye el pad', () => {
    const txKey = randomBytes(32);
    const { pad, header } = newTxKeyPad();
    expect(pad.length).toBe(32);
    const serverPad = readTxKeyPad(header)!;
    const masked = maskTxKey(txKey, serverPad);
    expect(base64ToBytes(masked)).not.toEqual(txKey);
    expect(unmaskTxKey(masked, pad)).toEqual(txKey);
    expect(pad.every((b) => b === 0)).toBe(true);
    // Dos intentos usan pads distintos: la misma K_tx da cifrados distintos.
    expect(maskTxKey(txKey, newTxKeyPad().pad)).not.toBe(maskTxKey(txKey, newTxKeyPad().pad));
  });

  it('rechaza un pad ausente, ilegible o de otro largo', () => {
    for (const header of [undefined, '', '%%%', 'YQ', Buffer.from(randomBytes(31)).toString('base64url')]) {
      expect(readTxKeyPad(header)).toBeNull();
    }
  });
});
