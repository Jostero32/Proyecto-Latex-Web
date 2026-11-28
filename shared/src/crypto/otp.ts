/**
 * OTP (cifrado de clave aleatoria de un solo uso, tipo Vernam) implementado a mano.
 *
 * Reglas que lo hacen seguro, y que el codigo hace cumplir:
 *   1) la clave es aleatoria (CSPRNG),
 *   2) la clave mide exactamente lo mismo que el mensaje,
 *   3) la clave se usa UNA sola vez y luego se destruye.
 * Si una clave se reutiliza, c1 XOR c2 = p1 XOR p2 y se filtra informacion del texto.
 *
 * En el proyecto se usa solo para datos cortos (por ejemplo, un secreto de un solo uso),
 * porque exige transportar una clave tan larga como el mensaje.
 */
import { randomBytes } from './random';

export class OneTimePad {
  generateKey(length: number): Uint8Array {
    if (!Number.isInteger(length) || length <= 0) throw new Error('Longitud de clave invalida');
    return randomBytes(length);
  }

  /** XOR byte a byte. Cifrar y descifrar son la misma operacion. */
  apply(data: Uint8Array, key: Uint8Array): Uint8Array {
    if (data.length !== key.length) {
      throw new Error('OTP: la clave debe medir exactamente lo mismo que el mensaje');
    }
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ key[i]!;
    return out;
  }

  /** Cifra generando una clave nueva. Quien llama debe guardar la clave por un canal seguro. */
  encrypt(plaintext: Uint8Array): { ciphertext: Uint8Array; key: Uint8Array } {
    const key = this.generateKey(plaintext.length);
    return { ciphertext: this.apply(plaintext, key), key };
  }

  /** Descifra y destruye la clave: no puede volver a usarse. */
  decrypt(ciphertext: Uint8Array, key: Uint8Array): Uint8Array {
    const plaintext = this.apply(ciphertext, key);
    this.destroyKey(key);
    return plaintext;
  }

  /** Borra la clave de memoria (sobrescribe con ceros). */
  destroyKey(key: Uint8Array): void {
    key.fill(0);
  }
}
