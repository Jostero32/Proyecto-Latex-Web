// Cifrado en reposo de las columnas de Postgres (docs/specs/cifrado.md, "Cifrado en reposo"): sellar y
// abrir cada campo con AES-256-GCM y la clave de reposo, con AAD = tabla|columna|fila|versión. Un dato
// copiado a otra fila no se descifra. También el índice ciego de las rutas y la rotación de la clave.
//
// Las filas guardan la versión de la clave en `key_version`. La versión 0 es texto plano legado: solo la
// lee `rotateRows` (al arrancar, para cifrarla, y en la rotación); el resto del server la rechaza.
import {
  aesCmac,
  bytesToHex,
  fromUtf8,
  LEGACY_KEY_VERSION,
  openAtRest,
  pathKey,
  sealAtRest,
  utf8,
  type KeyRing,
} from '@latexweb/shared';
import { eq, ne, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db } from './db';
import { txKeyAad } from './features/auth/service';
import { documents, files, mutationAudit, projects, sessions, type FileRecord, type FileRow, type Project, type ProjectRecord } from './schema';
import type { Storage } from './storage';

/** Claves de reposo del server: el anillo versionado y la del índice ciego (no rota). */
export interface AtRestKeys {
  ring: KeyRing;
  indexKey: Uint8Array;
}

function openField(ring: KeyRing, version: number, parts: string[], data: Uint8Array): Uint8Array {
  if (version === LEGACY_KEY_VERSION) throw new Error(`dato sin cifrar (versión 0) en ${parts.join('|')}: falta cifrar los datos legados`);
  return openAtRest(ring, version, parts, data);
}

const text = (ring: KeyRing, version: number, parts: string[], data: Uint8Array) => fromUtf8(openField(ring, version, parts, data));

// --- projects: name y main_file --------------------------------------------------------------------

export function sealProjectFields(keys: AtRestKeys, id: string, fields: { name: string; mainFile: string }) {
  const name = sealAtRest(keys.ring, ['projects', 'name', id], utf8(fields.name));
  const mainFile = sealAtRest(keys.ring, ['projects', 'main_file', id], utf8(fields.mainFile));
  return { name: name.data, mainFile: mainFile.data, keyVersion: name.keyVersion };
}

export function openProject(keys: AtRestKeys, row: ProjectRecord): Project {
  const { keyVersion, ...rest } = row;
  return {
    ...rest,
    name: text(keys.ring, keyVersion, ['projects', 'name', row.id], row.name),
    mainFile: text(keys.ring, keyVersion, ['projects', 'main_file', row.id], row.mainFile),
  };
}

/** Solo el nombre (p. ej. la vista previa de un enlace). */
export const openProjectName = (keys: AtRestKeys, row: { id: string; name: Uint8Array; keyVersion: number }) =>
  text(keys.ring, row.keyVersion, ['projects', 'name', row.id], row.name);

// --- files: path y el índice ciego -------------------------------------------------------------------

export function sealPath(keys: AtRestKeys, fileId: string, path: string) {
  const sealed = sealAtRest(keys.ring, ['files', 'path', fileId], utf8(path));
  return { path: sealed.data, keyVersion: sealed.keyVersion };
}

export const openPath = (keys: AtRestKeys, row: { id: string; path: Uint8Array; keyVersion: number }) =>
  text(keys.ring, row.keyVersion, ['files', 'path', row.id], row.path);

export function openFile(keys: AtRestKeys, row: FileRecord): FileRow {
  return {
    id: row.id,
    projectId: row.projectId,
    path: openPath(keys, row),
    pathKey: row.pathKey,
    kind: row.kind,
    size: row.size,
    updatedAt: row.updatedAt,
  };
}

/**
 * `files.path_key`: AES-CMAC(clave de índice, proyecto | ruta en NFC y minúsculas), en hex. Mantiene el
 * índice único y la búsqueda por ruta. Sin la clave no se puede probar si existe `main.tex`.
 */
export const pathIndex = (keys: AtRestKeys, projectId: string, path: string) =>
  bytesToHex(aesCmac(keys.indexKey, utf8(`${projectId}|${pathKey(path)}`)));

/** Ordena por ruta (antes lo hacía Postgres con la ruta en claro). */
export const byPath = <T extends { path: string }>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// --- documents: el estado Yjs del proyecto -----------------------------------------------------------

export function sealDocState(keys: AtRestKeys, projectId: string, state: Uint8Array) {
  const sealed = sealAtRest(keys.ring, ['documents', 'state', projectId], state);
  return { state: sealed.data, keyVersion: sealed.keyVersion };
}

export const openDocState = (keys: AtRestKeys, projectId: string, keyVersion: number, data: Uint8Array) =>
  openField(keys.ring, keyVersion, ['documents', 'state', projectId], data);

// --- Bitácora: snapshots cifrados, incluso tras borrar proyecto/usuario -----------------------------
export function sealAuditSnapshots(keys: AtRestKeys, id: string, before: Record<string, unknown> | null,
  after: Record<string, unknown> | null) {
  const seal = (field: string, value: Record<string, unknown> | null) => value === null ? null
    : sealAtRest(keys.ring, ['mutation_audit', field, id], utf8(JSON.stringify(value))).data;
  return { before: seal('before_snapshot', before), after: seal('after_snapshot', after), keyVersion: keys.ring.current };
}

export function openAuditEvent(keys: AtRestKeys, row: typeof mutationAudit.$inferSelect) {
  const open = (field: string, value: Uint8Array | null): Record<string, unknown> | null => value === null ? null
    : JSON.parse(fromUtf8(openField(keys.ring, row.keyVersion, ['mutation_audit', field, row.id], value))) as Record<string, unknown>;
  return { ...row, before: open('before_snapshot', row.before), after: open('after_snapshot', row.after) };
}

// --- Rotación (y cifrado de los datos legados) --------------------------------------------------------

export interface RotationOptions {
  /** Solo la versión 0 (texto plano legado): lo que hace el server al arrancar. */
  onlyLegacy?: boolean;
  /** Filas por transacción. */
  batchSize?: number;
}

export type VersionCounts = Record<string, Record<number, number>>;

/** Abre un campo con su versión; la 0 es texto plano legado (solo aquí se acepta). */
function openForRotation(ring: KeyRing, version: number, parts: string[], data: Uint8Array): Uint8Array {
  return version === LEGACY_KEY_VERSION ? data : openAtRest(ring, version, parts, data);
}

/**
 * Vuelve a cifrar con la versión actual las filas con otra versión (o solo las legadas), por lotes de
 * `batchSize` en una transacción cada uno. Devuelve cuántas filas cambió por tabla.
 */
export async function rotateRows(db: Db, options: RotationOptions = {}): Promise<Record<string, number>> {
  const { ring } = db.atRest;
  const keys = db.atRest;
  const size = options.batchSize ?? 100;
  const stale = (column: AnyPgColumn): SQL =>
    options.onlyLegacy ? eq(column, LEGACY_KEY_VERSION) : ne(column, ring.current);
  const done: Record<string, number> = { projects: 0, files: 0, documents: 0, sessions: 0, mutation_audit: 0 };

  /** Repite lotes hasta que no queden filas por cambiar (las bloqueadas por otro se saltean). */
  async function inBatches(table: string, batch: (tx: Db) => Promise<number>): Promise<void> {
    for (;;) {
      const changed = await db.transaction((tx) => batch(tx as unknown as Db));
      done[table] = (done[table] ?? 0) + changed;
      if (changed === 0) return;
    }
  }

  await inBatches('projects', async (tx) => {
    const rows = await tx.select().from(projects).where(stale(projects.keyVersion)).limit(size).for('update', { skipLocked: true });
    for (const row of rows) {
      const name = fromUtf8(openForRotation(ring, row.keyVersion, ['projects', 'name', row.id], row.name));
      const mainFile = fromUtf8(openForRotation(ring, row.keyVersion, ['projects', 'main_file', row.id], row.mainFile));
      await tx.update(projects).set(sealProjectFields(keys, row.id, { name, mainFile })).where(eq(projects.id, row.id));
    }
    return rows.length;
  });

  await inBatches('files', async (tx) => {
    const rows = await tx.select().from(files).where(stale(files.keyVersion)).limit(size).for('update', { skipLocked: true });
    for (const row of rows) {
      const legacy = row.keyVersion === LEGACY_KEY_VERSION;
      const path = fromUtf8(openForRotation(ring, row.keyVersion, ['files', 'path', row.id], row.path));
      // Una fila legada tiene la ruta en minúsculas como clave del índice: se cambia por el índice ciego.
      const index = legacy ? { pathKey: pathIndex(keys, row.projectId, path) } : {};
      await tx.update(files).set({ ...sealPath(keys, row.id, path), ...index }).where(eq(files.id, row.id));
    }
    return rows.length;
  });

  // El estado de un documento puede pesar megas: lotes más chicos.
  await inBatches('documents', async (tx) => {
    const rows = await tx.select().from(documents).where(stale(documents.keyVersion)).limit(Math.max(1, Math.floor(size / 10))).for('update', { skipLocked: true });
    for (const row of rows) {
      const state = openForRotation(ring, row.keyVersion, ['documents', 'state', row.projectId], row.state);
      await tx.update(documents).set(sealDocState(keys, row.projectId, state)).where(eq(documents.projectId, row.projectId));
    }
    return rows.length;
  });

  await inBatches('mutation_audit', async (tx) => {
    const rows = await tx.select().from(mutationAudit).where(stale(mutationAudit.keyVersion)).limit(size).for('update', { skipLocked: true });
    for (const row of rows) {
      const open = (field: string, value: Uint8Array | null): Record<string, unknown> | null => value === null ? null
        : JSON.parse(fromUtf8(openForRotation(ring, row.keyVersion, ['mutation_audit', field, row.id], value))) as Record<string, unknown>;
      await tx.update(mutationAudit).set(sealAuditSnapshots(keys, row.id, open('before_snapshot', row.before), open('after_snapshot', row.after)))
        .where(eq(mutationAudit.id, row.id));
    }
    return rows.length;
  });

  // Las sesiones nacieron cifradas (la migración borró las anteriores): no hay versión 0.
  if (!options.onlyLegacy) {
    await inBatches('sessions', async (tx) => {
      const rows = await tx.select().from(sessions).where(ne(sessions.keyVersion, ring.current)).limit(size).for('update', { skipLocked: true });
      for (const row of rows) {
        const txKey = openAtRest(ring, row.keyVersion, txKeyAad(row.id), row.txKeyEnc);
        const sealed = sealAtRest(ring, txKeyAad(row.id), txKey);
        await tx.update(sessions).set({ txKeyEnc: sealed.data, keyVersion: sealed.keyVersion }).where(eq(sessions.id, row.id));
      }
      return rows.length;
    });
  }
  return done;
}

/**
 * Objetos de MinIO con otra versión (o legados): los de `projects/` se vuelven a cifrar; los de
 * `compilations/` (temporales, vencen al día) se borran. Devuelve cuántos cambió y cuántos borró.
 */
export async function rotateObjects(storage: Storage, options: RotationOptions = {}): Promise<{ resealed: number; deleted: number }> {
  const current = storage.keyVersion;
  const isStale = (version: number | null) => (options.onlyLegacy ? version === null : version !== current);
  let resealed = 0;
  let deleted = 0;
  for (const key of await storage.list('projects/')) {
    if (!isStale(await storage.versionOf(key))) continue;
    await storage.reseal(key);
    resealed++;
  }
  const temporary: string[] = [];
  for (const key of await storage.list('compilations/')) if (isStale(await storage.versionOf(key))) temporary.push(key);
  await storage.delete(temporary);
  deleted += temporary.length;
  return { resealed, deleted };
}

/** Cuántas filas y objetos hay por versión de la clave: la versión vieja se retira cuando queda en 0. */
export async function countByVersion(db: Db, storage: Storage): Promise<VersionCounts> {
  const counts: VersionCounts = {};
  const tables = [
    ['projects', projects.keyVersion],
    ['files', files.keyVersion],
    ['documents', documents.keyVersion],
    ['sessions', sessions.keyVersion],
    ['mutation_audit', mutationAudit.keyVersion],
  ] as const;
  for (const [name, column] of tables) {
    const table = { projects, files, documents, sessions, mutation_audit: mutationAudit }[name];
    const rows = await db
      .select({ version: column, count: sql<number>`count(*)::int` })
      .from(table)
      .groupBy(column);
    counts[name] = Object.fromEntries(rows.map((r) => [r.version, r.count]));
  }
  const objects: Record<number, number> = {};
  for (const key of [...(await storage.list('projects/')), ...(await storage.list('compilations/'))]) {
    const version = (await storage.versionOf(key)) ?? LEGACY_KEY_VERSION;
    objects[version] = (objects[version] ?? 0) + 1;
  }
  counts.objetos = objects;
  return counts;
}
