// Rutas LCOV inequívocas: src/index.ts existe en varios paquetes del monorepo.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const reports = [];
for (const app of ['server', 'compiler', 'shared', 'web']) {
  const report = await readFile(resolve(root, app, 'coverage/lcov.info'), 'utf8');
  reports.push(report.split('\n').map((line) => {
    if (!line.startsWith('SF:')) return line;
    const source = line.slice(3);
    const path = relative(root, isAbsolute(source) ? source : resolve(root, app, source)).replaceAll('\\', '/');
    const ownTool = app === 'web' && ['web/vite.config.ts', 'web/preview-config.ts', 'ops/merge-coverage.mjs'].includes(path);
    if (!path.startsWith(`${app}/src/`) && !ownTool) throw new Error(`Fuente ajena al paquete ${app}: ${path}`);
    return `SF:${path}`;
  }).join('\n'));
}
const destination = resolve(root, 'coverage/lcov.info');
await mkdir(dirname(destination), { recursive: true });
await writeFile(destination, reports.join('\n'));
console.log('LCOV combinado: coverage/lcov.info (solo fuentes propias de los cuatro paquetes)');
