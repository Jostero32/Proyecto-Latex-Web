// Rotación de la clave de reposo: `pnpm crypto:rotate` (docs/specs/cifrado.md, "Rotación").
//
// 1. Agregar la clave nueva a AT_REST_KEYS (p. ej. `1:<vieja>,2:<nueva>`) y poner AT_REST_KEY_VERSION=2.
// 2. Reiniciar server y compiler: desde ahí todo lo nuevo se cifra con la 2.
// 3. Correr este script: vuelve a cifrar con la 2, por lotes y con una transacción por lote, las filas
//    de Postgres y los objetos de MinIO con otra versión. Las compilaciones temporales con otra versión
//    se borran (vencen al día igual); los jobs de Redis con la versión vieja se dan por vencidos.
// 4. Cuando el informe muestra 0 filas y 0 objetos con la versión 1, quitarla de AT_REST_KEYS.
import { closeDb, createDb, migrateDb } from './db';
import { countByVersion, rotateObjects, rotateRows, type VersionCounts } from './at-rest';
import { loadConfig } from './config';
import { createStorage } from './storage';

const show = (counts: VersionCounts) =>
  Object.entries(counts)
    .map(([table, versions]) => {
      const list = Object.entries(versions).map(([v, n]) => `v${v}: ${n}`);
      return `  ${table.padEnd(10)} ${list.length > 0 ? list.join(', ') : '(vacío)'}`;
    })
    .join('\n');

async function main(): Promise<void> {
  const config = loadConfig();
  const { current } = config.atRest.ring;
  const db = createDb(config.databaseUrl, config.atRest, config.databaseTls);
  const storage = createStorage(config.storage, config.atRest.ring);
  try {
    await migrateDb(db);
    console.log(`Versión actual de la clave de reposo: ${current}`);
    console.log(`Antes:\n${show(await countByVersion(db, storage))}`);
    const rows = await rotateRows(db);
    const objects = await rotateObjects(storage);
    console.log(`Filas vueltas a cifrar: ${JSON.stringify(rows)}`);
    console.log(`Objetos vueltos a cifrar: ${objects.resealed}; compilaciones temporales borradas: ${objects.deleted}`);
    const after = await countByVersion(db, storage);
    console.log(`Después:\n${show(after)}`);
    const pending = Object.values(after).some((versions) => Object.keys(versions).some((v) => Number(v) !== current));
    console.log(
      pending
        ? 'Quedan datos con otra versión (filas bloqueadas por otra transacción): volver a correr el script.'
        : `Todo está cifrado con la versión ${current}: las demás versiones ya se pueden quitar de AT_REST_KEYS.`,
    );
    if (pending) process.exitCode = 1;
  } finally {
    await closeDb(db);
    storage.close();
  }
}

main().catch((error: unknown) => {
  console.error('[rotate-keys] falló:', error instanceof Error ? error.message : error);
  process.exit(1);
});
