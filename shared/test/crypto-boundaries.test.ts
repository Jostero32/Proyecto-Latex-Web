import { expect, it } from 'vitest';
import { expandKey, encryptBlock, encryptBlockReference, roundKeyWords } from '../src/crypto/aes256';
import { aesCmac } from '../src/crypto/cmac';
import { base64ToBytes, hexToBytes } from '../src/crypto/cipher';
import { Des, desBlock, desKeySchedule, bruteForceDemo } from '../src/crypto/des';
import { gcmEncrypt } from '../src/crypto/gcm';
import { OneTimePad } from '../src/crypto/otp';

it('rechaza claves, bloques e IV que no cumplen el tamaño del algoritmo', () => {
  const key = new Uint8Array(32); const expanded = expandKey(key);
  expect(() => expandKey(new Uint8Array(16))).toThrow(); expect(() => roundKeyWords(key)).toThrow();
  for (const encrypt of [encryptBlock, encryptBlockReference]) expect(() => encrypt(expanded, new Uint8Array(8))).toThrow();
  expect(() => aesCmac(new Uint8Array(16), new Uint8Array())).toThrow();
  expect(() => gcmEncrypt(new Uint8Array(16), new Uint8Array(12), new Uint8Array())).toThrow(); expect(() => gcmEncrypt(key, new Uint8Array(8), new Uint8Array())).toThrow();
  expect(() => desKeySchedule(key)).toThrow(); expect(() => desBlock(key, desKeySchedule(new Uint8Array(8)))).toThrow();
});

it('la demostración DES valida IV, longitud cifrada y el byte de relleno', () => {
  const des = new Des(); const key = new Uint8Array(8); const iv = new Uint8Array(8);
  for (const missing of [undefined, new Uint8Array(2)]) {
    expect(() => des.encrypt(new Uint8Array(1), key, missing)).toThrow('IV'); expect(() => des.decrypt(new Uint8Array(8), key, missing)).toThrow('IV');
  }
  for (const bad of [new Uint8Array(), new Uint8Array(3)]) expect(() => des.decrypt(bad, key, iv)).toThrow('cifrado');
  for (const pad of [0, 9]) { const plain = new Uint8Array(8); plain[7] = pad; const encrypted = desBlock(plain, desKeySchedule(key)); expect(() => des.decrypt(encrypted, key, iv)).toThrow('Relleno'); }
  for (const bits of [0, 25]) expect(() => bruteForceDemo(iv, iv, 0n, bits)).toThrow();
});

it('rechaza codificaciones inválidas y longitudes OTP no positivas o fraccionarias', () => {
  expect(() => hexToBytes('gg')).toThrow(); expect(() => base64ToBytes('éé')).toThrow();
  const otp = new OneTimePad(); for (const length of [-1, 0, 1.5]) expect(() => otp.generateKey(length)).toThrow();
});
