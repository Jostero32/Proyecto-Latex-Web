// Demostración para la defensa: `pnpm crypto:demo`. No se exporta: DES y OTP no protegen nada del
// sistema (docs/specs/cifrado.md, "DES y OTP").
import { aesCmac } from './cmac';
import { bytesToHex, fromUtf8, hexToBytes, utf8 } from './cipher';
import { Des, bruteForceDemo, desBlock, desKeySchedule, key56ToKey } from './des';
import { GcmAuthError, open, seal } from './gcm';
import { OneTimePad } from './otp';
import { randomBytes } from './random';

const log = (label: string, value: string) => console.log(`${label.padEnd(20)}: ${value}`);
const failure = (error: unknown) => (error instanceof GcmAuthError ? 'rechazado (etiqueta inválida)' : String(error));

console.log('=== AES-256-GCM (canal y reposo) ===');
const key = randomBytes(32); // en el sistema: K_tx o una clave de reposo
const aad = utf8('lw1|ws|conexion-42|c2s');
const sealed = seal(key, utf8('\\section{Hola} texto de LaTeX'), aad);
log('IV (12 B)', bytesToHex(sealed.subarray(0, 12)));
log('cifrado + etiqueta', bytesToHex(sealed.subarray(12)));
log('descifrado', fromUtf8(open(key, sealed, aad)));
const tampered = sealed.slice();
tampered[20]! ^= 0x01;
try {
  open(key, tampered, aad);
} catch (error) {
  log('un bit alterado', failure(error));
}
try {
  open(key, sealed, utf8('lw1|ws|conexion-99|c2s'));
} catch (error) {
  log('en otra conexión', failure(error));
}
const start = performance.now();
const big = new Uint8Array(8 * 1024 * 1024);
seal(key, big, aad);
log('velocidad', `${(8 / ((performance.now() - start) / 1000)).toFixed(1)} MB/s (8 MB)`);

console.log('\n=== AES-256-CMAC (índice ciego de rutas) ===');
const indexKey = randomBytes(32);
log('main.tex', bytesToHex(aesCmac(indexKey, utf8('proyecto-1|main.tex'))));
log('main.tex otra vez', bytesToHex(aesCmac(indexKey, utf8('proyecto-1|main.tex'))));
log('con otra clave', bytesToHex(aesCmac(randomBytes(32), utf8('proyecto-1|main.tex'))));

console.log('\n=== DES (solo demostración) ===');
const des = new Des();
const desKey = hexToBytes('133457799bbcdff1');
const iv = hexToBytes('0001020304050607');
const c = des.encrypt(utf8('demo DES'), desKey, iv);
log('DES-CBC', `${bytesToHex(c)} -> ${fromUtf8(des.decrypt(c, desKey, iv))}`);
const secret56 = 0x1234567n;
const pt = hexToBytes('0123456789abcdef');
const ct = desBlock(pt, desKeySchedule(key56ToKey(secret56)));
for (const bits of [8, 12, 16, 20]) {
  const r = bruteForceDemo(pt, ct, secret56 >> BigInt(bits), bits);
  log(`fuerza bruta ${bits} bits`, `clave ${r.key ? 'encontrada' : 'no encontrada'} en ${r.tried} intentos, ${r.ms} ms`);
}
console.log('Con 56 bits serían 2^56 = 72.057.594.037.927.936 claves: por eso DES ya no es seguro.');

console.log('\n=== OTP (solo demostración) ===');
const otp = new OneTimePad();
const { ciphertext, key: pad } = otp.encrypt(utf8('codigo-4821'));
log('clave (aleatoria)', bytesToHex(pad));
log('cifrado', bytesToHex(ciphertext));
log('descifrado', fromUtf8(otp.decrypt(ciphertext, pad)));
log('clave tras usarla', `${bytesToHex(pad)} (destruida)`);
