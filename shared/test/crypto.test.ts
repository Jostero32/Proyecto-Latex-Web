/// <reference types="node" />
// Núcleo criptográfico: vectores oficiales (FIPS-197, NIST GCM 13-16, SP 800-38B, DES clásicos), las
// versiones optimizadas contra las de referencia, y GCM contra node:crypto (solo como oráculo).
import { createCipheriv, randomBytes as nodeRandom } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptBlock, encryptBlockReference, expandKey, SBOX } from '../src/crypto/aes256';
import { base64ToBytes, bytesToBase64Url, bytesToHex, fromUtf8, hexToBytes, utf8 } from '../src/crypto/cipher';
import { aesCmac } from '../src/crypto/cmac';
import { bruteForceDemo, Des, desBlock, desKeySchedule, key56ToKey } from '../src/crypto/des';
import { AesGcm, gcmDecrypt, gcmEncrypt, GcmAuthError, ghash, ghashReference, open, seal } from '../src/crypto/gcm';
import { OneTimePad } from '../src/crypto/otp';

const hex = hexToBytes;
const random = (n: number) => new Uint8Array(nodeRandom(n));

describe('AES-256', () => {
  it('S-box: valores conocidos de FIPS-197', () => {
    expect([SBOX[0x00], SBOX[0x01], SBOX[0x53], SBOX[0xff]]).toEqual([0x63, 0x7c, 0xed, 0x16]);
  });

  it('bloque: FIPS-197 apéndice C.3, por pasos y con tablas', () => {
    const rk = expandKey(hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'));
    const pt = hex('00112233445566778899aabbccddeeff');
    expect(bytesToHex(encryptBlockReference(rk, pt))).toBe('8ea2b7ca516745bfeafc49904b496089');
    expect(bytesToHex(encryptBlock(rk, pt))).toBe('8ea2b7ca516745bfeafc49904b496089');
  });

  it('las tablas T dan lo mismo que la versión por pasos', () => {
    for (let i = 0; i < 200; i++) {
      const rk = expandKey(random(32));
      const block = random(16);
      expect(bytesToHex(encryptBlock(rk, block))).toBe(bytesToHex(encryptBlockReference(rk, block)));
    }
  });
});

describe('AES-256-GCM', () => {
  const K0 = new Uint8Array(32);
  const IV0 = new Uint8Array(12);
  const K15 = hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308');
  const IV15 = hex('cafebabefacedbaddecaf888');
  const P15 = hex(
    'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255',
  );
  const A16 = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2');

  it('NIST test case 13: texto vacío', () => {
    const { ciphertext, tag } = gcmEncrypt(K0, IV0, new Uint8Array(0));
    expect(ciphertext.length).toBe(0);
    expect(bytesToHex(tag)).toBe('530f8afbc74536b9a963b4f1c4cb738b');
  });

  it('NIST test case 14: un bloque de ceros', () => {
    const { ciphertext, tag } = gcmEncrypt(K0, IV0, new Uint8Array(16));
    expect(bytesToHex(ciphertext)).toBe('cea7403d4d606b6e074ec5d3baf39d18');
    expect(bytesToHex(tag)).toBe('d0d1c8a799996bf0265b98b5d48ab919');
  });

  it('NIST test case 15: 64 bytes sin AAD', () => {
    const { ciphertext, tag } = gcmEncrypt(K15, IV15, P15);
    expect(bytesToHex(ciphertext)).toBe(
      '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad',
    );
    expect(bytesToHex(tag)).toBe('b094dac5d93471bdec1a502270e3cc6c');
  });

  it('NIST test case 16: 60 bytes con AAD', () => {
    const { ciphertext, tag } = gcmEncrypt(K15, IV15, P15.subarray(0, 60), A16);
    expect(bytesToHex(ciphertext)).toBe(
      '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662',
    );
    expect(bytesToHex(tag)).toBe('76fc6ece0f4e1768cddf8853bb2d551b');
  });

  it('descifra y rechaza mensajes alterados', () => {
    const { ciphertext, tag } = gcmEncrypt(K15, IV15, P15.subarray(0, 60), A16);
    expect(gcmDecrypt(K15, IV15, ciphertext, tag, A16)).toEqual(P15.subarray(0, 60));
    const bad = ciphertext.slice();
    bad[0]! ^= 1;
    expect(() => gcmDecrypt(K15, IV15, bad, tag, A16)).toThrow(GcmAuthError);
    const badTag = tag.slice();
    badTag[15]! ^= 1;
    expect(() => gcmDecrypt(K15, IV15, ciphertext, badTag, A16)).toThrow(GcmAuthError);
    expect(() => gcmDecrypt(K15, IV15, ciphertext, tag, new Uint8Array(0))).toThrow(GcmAuthError);
  });

  it('GHASH con tabla de 4 bits da lo mismo que el bit a bit', () => {
    for (let i = 0; i < 100; i++) {
      const h = random(16);
      const aad = random(Math.floor(Math.random() * 40));
      const ct = random(Math.floor(Math.random() * 100));
      expect(bytesToHex(ghash(h, aad, ct))).toBe(bytesToHex(ghashReference(h, aad, ct)));
    }
  });

  it('comparación aleatoria contra node:crypto (solo como oráculo de prueba)', () => {
    for (let i = 0; i < 300; i++) {
      const key = nodeRandom(32);
      const iv = nodeRandom(12);
      const pt = nodeRandom(Math.floor(Math.random() * 200));
      const aad = nodeRandom(Math.floor(Math.random() * 60));
      const ref = createCipheriv('aes-256-gcm', key, iv);
      ref.setAAD(aad);
      const refCt = Buffer.concat([ref.update(pt), ref.final()]);
      const mine = gcmEncrypt(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(pt), new Uint8Array(aad));
      expect(bytesToHex(mine.ciphertext)).toBe(refCt.toString('hex'));
      expect(bytesToHex(mine.tag)).toBe(ref.getAuthTag().toString('hex'));
    }
  });

  it('seal/open: IV aleatorio distinto en cada cifrado y AAD ligado', () => {
    const key = random(32);
    const msg = utf8('\\documentclass{article} hola');
    const aad = utf8('conn-1|c2s');
    const a = seal(key, msg, aad);
    const b = new AesGcm().seal(key, msg, aad);
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
    expect(open(key, a, aad)).toEqual(msg);
    expect(new AesGcm().open(key, b, aad)).toEqual(msg);
    expect(() => open(key, a, utf8('conn-2|c2s'))).toThrow(GcmAuthError);
    expect(() => open(key, a.subarray(0, 20), aad)).toThrow(GcmAuthError);
  });
});

describe('AES-256-CMAC (SP 800-38B, ejemplos 9 a 12)', () => {
  const key = hex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4');
  const m = hex(
    '6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710',
  );
  it.each([
    [0, '028962f61b7bf89efc6b551f4667d983'],
    [16, '28a7023f452e8f82bd4bf28d8c37c35c'],
    [40, 'aaf3d8f1de5640c232f5b169b9c911e6'],
    [64, 'e1992190549f6ed5696a2c056c315410'],
  ])('mensaje de %i bytes', (length, tag) => {
    expect(bytesToHex(aesCmac(key, m.subarray(0, length)))).toBe(tag);
  });
});

describe('DES (solo demostración)', () => {
  it('vectores clásicos', () => {
    const ks = desKeySchedule(hex('133457799bbcdff1'));
    const ct = desBlock(hex('0123456789abcdef'), ks);
    expect(bytesToHex(ct)).toBe('85e813540f0ab405');
    expect(bytesToHex(desBlock(ct, ks, true))).toBe('0123456789abcdef');
    expect(bytesToHex(desBlock(hex('8787878787878787'), desKeySchedule(hex('0e329232ea6d0d73'))))).toBe('0000000000000000');
  });

  it('DES-CBC: ida y vuelta con relleno', () => {
    const des = new Des();
    const key = hex('133457799bbcdff1');
    const iv = hex('0001020304050607');
    const msg = utf8('mensaje de demostracion con DES');
    expect(des.decrypt(des.encrypt(msg, key, iv), key, iv)).toEqual(msg);
  });

  it('la fuerza bruta recupera la clave en un espacio reducido', () => {
    const secret56 = 0x1234567n;
    const unknown = 16;
    const pt = hex('0123456789abcdef');
    const ct = desBlock(pt, desKeySchedule(key56ToKey(secret56)));
    const found = bruteForceDemo(pt, ct, secret56 >> BigInt(unknown), unknown);
    expect(found.key).not.toBeNull();
    expect(desBlock(pt, desKeySchedule(found.key!))).toEqual(ct);
  });
});

describe('OTP (solo demostración)', () => {
  it('ida y vuelta, longitud exacta y destrucción de la clave', () => {
    const otp = new OneTimePad();
    const msg = utf8('codigo-123');
    const { ciphertext, key } = otp.encrypt(msg);
    expect(key.length).toBe(msg.length);
    expect(() => otp.apply(msg, key.subarray(1))).toThrow(/exactamente lo mismo/);
    expect(otp.apply(ciphertext, key.slice())).toEqual(msg);
    expect(otp.decrypt(ciphertext, key)).toEqual(msg);
    expect(key.every((b) => b === 0)).toBe(true);
  });
});

describe('codificación', () => {
  it('base64url y UTF-8 de ida y vuelta', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = random(n);
      const text = bytesToBase64Url(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64url'));
      expect(base64ToBytes(text)).toEqual(bytes);
      expect(base64ToBytes(Buffer.from(bytes).toString('base64'))).toEqual(bytes);
    }
    expect(fromUtf8(utf8('ñandú ∑'))).toBe('ñandú ∑');
    expect(() => base64ToBytes('a$b=')).toThrow();
  });
});
