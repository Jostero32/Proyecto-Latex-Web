import { expect, it } from 'vitest';
import { isHashedAsset } from '../src/lib/assets';
import { latexCulprit } from '../src/lib/hints';

it('reserva caché inmutable para assets con hash y no para HTML ni rutas anidadas', () => {
  expect(isHashedAsset('/assets/index-Bqq_z1zo.js')).toBe(true);
  for (const path of ['/index.html', '/assets/app.js', '/assets/index-short.js', '/assets/sub/index-abcdefgh.js', '/assets/index-abcdefgh.js/otro']) {
    expect(isHashedAsset(path)).toBe(false);
  }
  expect(isHashedAsset('/assets/' + 'a-'.repeat(10_000))).toBe(false);
});

it('localiza el paquete ausente o el último comando del error LaTeX', () => {
  expect(latexCulprit("File `faltante.sty' not found.")).toBe('faltante');
  expect(latexCulprit('Undefined control sequence. \\primero \\ultimo')).toBe('\\ultimo');
  expect(latexCulprit('Error sin comando')).toBeUndefined();
  expect(latexCulprit('`'.repeat(100_000))).toBeUndefined();
});
