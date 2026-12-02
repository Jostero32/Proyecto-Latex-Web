import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ readFile: vi.fn(), mkdir: vi.fn(async () => {}), writeFile: vi.fn(async () => {}) }));
vi.mock('node:fs/promises', async (original) => ({ ...await original<object>(), ...io }));
const root = fileURLToPath(new URL('../../', import.meta.url));
beforeEach(() => { vi.clearAllMocks(); vi.resetModules(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

it('combina los informes sin alterar sus contadores y desambigua rutas de cada paquete', async () => {
  io.readFile.mockImplementation(async (path: string) => {
    if (path.includes('/web/')) return `TN:\nSF:src/main.tsx\nDA:1,2\nend_of_record\nSF:${resolve(root, 'web/preview-config.ts')}\nDA:1,3\nend_of_record\nSF:../ops/merge-coverage.mjs\nDA:1,4\nend_of_record\n`;
    return 'TN:\nSF:src/index.ts\nDA:1,7\nend_of_record\n';
  });
  await vi.importActual('../../ops/merge-coverage.mjs');
  const output = io.writeFile.mock.calls[0] as unknown as [string, string];
  for (const app of ['server', 'compiler', 'shared']) expect(output[1]).toContain(`SF:${app}/src/index.ts\nDA:1,7`);
  expect(output[1]).toContain('SF:web/preview-config.ts'); expect(output[1]).toContain('SF:ops/merge-coverage.mjs'); expect(output[0]).toBe(resolve(root, 'coverage/lcov.info')); expect(io.mkdir).toHaveBeenCalled();
});

it('no incorpora cobertura de una dependencia ni de un archivo ajeno al paquete', async () => {
  io.readFile.mockResolvedValue('SF:../node_modules/libreria/index.js\nDA:1,1\nend_of_record\n');
  await expect(vi.importActual('../../ops/merge-coverage.mjs')).rejects.toThrow('Fuente ajena'); expect(io.writeFile).not.toHaveBeenCalled();
});
