// Fuente de aleatoriedad. Un generador criptográfico (CSPRNG) no se escribe a mano: depende de la
// entropía del sistema operativo. `crypto.getRandomValues` existe en los navegadores y en Node 20+.
// Es la única pieza externa del núcleo y NO cifra nada: solo entrega bytes aleatorios.

interface RandomSource {
  getRandomValues(array: Uint8Array): Uint8Array;
}

/** `shared` compila sin tipos de DOM ni de Node: se declara solo lo que se usa. */
const source = (globalThis as unknown as { crypto: RandomSource }).crypto;

/** getRandomValues acepta como máximo 65536 bytes por llamada. */
const MAX_PER_CALL = 65536;

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let off = 0; off < length; off += MAX_PER_CALL) {
    source.getRandomValues(out.subarray(off, Math.min(off + MAX_PER_CALL, length)));
  }
  return out;
}
