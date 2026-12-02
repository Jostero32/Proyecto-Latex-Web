// Cifrado en reposo de punta a punta (docs/specs/cifrado.md, "Cifrado en reposo") contra Postgres, MinIO y
// Redis reales: lo guardado no contiene el texto plano (consulta directa), un sellado movido a otra fila
// u objeto no se descifra, una rotación completa deja todo legible con la clave nueva y los datos legados
// (de antes del cifrado) se cifran.
import { randomUUID } from 'node:crypto';
import { LEGACY_KEY_VERSION, randomBytes, type KeyRing, type ProjectFile, type ProjectSummary } from '@latexweb/shared';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countByVersion, pathIndex, rotateObjects, rotateRows, type AtRestKeys } from '../src/at-rest';
import { closeDb, createDb, type Db } from '../src/db';
import { createBullCompileQueue } from '../src/features/compile/queue';
import { documents, files, projects } from '../src/schema';
import { fileKey, type Storage } from '../src/storage';
import { projectsApp, resetDb, sealedClient, TEST_KEYS, testDb, testRedis, testStorage, type Client, type ProjectsHarness } from './helpers';

const db = testDb();
const storage = testStorage();
const extra: { dbs: Db[]; storages: Storage[] } = { dbs: [], storages: [] };
afterAll(async () => {
  await closeDb(db);
  storage.close();
});
afterEach(async () => {
  for (const other of extra.dbs.splice(0)) await closeDb(other);
  for (const other of extra.storages.splice(0)) other.close();
});

/** Otra conexión a la misma base y al mismo bucket con otras claves de reposo (la misma clave de índice). */
function withRing(ring: KeyRing): { db: Db; storage: Storage; keys: AtRestKeys } {
  const keys = { ring, indexKey: TEST_KEYS.indexKey };
  const other = { db: createDb(process.env.TEST_DATABASE_URL!, keys), storage: testStorage(ring), keys };
  extra.dbs.push(other.db);
  extra.storages.push(other.storage);
  return other;
}

const SECRET_NAME = 'Tesis ultra secreta';
const SECRET_TEXT = 'TEXTO-PRIVADO-DEL-CAPITULO';
const SECRET_PATH = 'capitulos/confidencial.tex';
const SECRET_IMAGE = Buffer.from('IMAGEN-PRIVADA-PNG');
const latin = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

let harness: ProjectsHarness;
let ana: Client;
let project: ProjectSummary;

beforeEach(async () => {
  await resetDb(db);
  // El bucket de test lo comparten todos los archivos, cada uno con sus claves aleatorias: la rotación
  // y los conteos recorren el bucket entero.
  await storage.deletePrefix('');
  harness = await projectsApp(db, storage);
  ana = await harness.user('ana@ejemplo.com');
  project = (await ana.post('/api/projects', { name: SECRET_NAME })).json<{ project: ProjectSummary }>().project;
  await ana.upload(`/api/projects/${project.id}/files`, { [SECRET_PATH]: SECRET_TEXT, 'figuras/foto.png': SECRET_IMAGE });
});
afterEach(() => harness.app.close());

const listFiles = (client: Client = ana) => client.get(`/api/projects/${project.id}/files`).then((r) => r.json<{ files: ProjectFile[] }>().files);

describe('cifrado en reposo', () => {
  it('Postgres, MinIO y Redis no guardan el texto plano', async () => {
    const [row] = await db.select().from(projects).where(eq(projects.id, project.id));
    expect(latin(row!.name)).not.toContain(SECRET_NAME);
    expect(latin(row!.mainFile)).not.toContain('main.tex');
    expect(row!.keyVersion).toBe(1);

    const rows = await db.select().from(files).where(eq(files.projectId, project.id));
    for (const file of rows) {
      expect(latin(file.path)).not.toMatch(/confidencial|foto|main/);
      // El índice ciego: hex de 16 bytes, ni la ruta ni un hash adivinable sin la clave.
      expect(file.pathKey).toMatch(/^[0-9a-f]{32}$/);
      expect(file.keyVersion).toBe(1);
    }
    expect(rows.map((f) => f.pathKey)).toContain(pathIndex(TEST_KEYS, project.id, SECRET_PATH));

    const [doc] = await db.select().from(documents).where(eq(documents.projectId, project.id));
    expect(latin(doc!.state)).not.toContain(SECRET_TEXT);
    expect(latin(doc!.state)).not.toContain('documentclass');

    const image = (await listFiles()).find((f) => f.path === 'figuras/foto.png')!;
    const raw = await storage.getRaw(fileKey(project.id, image.id));
    expect(raw!.subarray(0, 4).toString()).toBe('LWE1');
    expect(raw!.includes(SECRET_IMAGE)).toBe(false);
    // Pero por la API se lee todo como siempre.
    expect((await ana.get(`/api/projects/${project.id}/files/${image.id}`)).rawPayload).toEqual(SECRET_IMAGE);
    expect((await ana.get('/api/projects')).json().projects[0].name).toBe(SECRET_NAME);

    // Redis: el payload del job va sellado (la ruta del documento principal no aparece).
    const name = `at-rest-${randomUUID()}`;
    const redis = testRedis();
    const bull = createBullCompileQueue(redis, 60, TEST_KEYS.ring, name);
    const id = randomUUID();
    await bull.add({ compilationId: id, mainFile: 'tesis-secreta.tex', engine: 'pdflatex' });
    const stored = JSON.stringify(await redis.hgetall(`bull:${name}:${id}`));
    expect(stored).not.toContain('tesis-secreta');
    expect((await bull.get(id))?.data).toEqual({ compilationId: id, mainFile: 'tesis-secreta.tex', engine: 'pdflatex' });
    const raw2 = new Queue(name, { connection: redis });
    await raw2.obliterate({ force: true });
    await raw2.close();
    await bull.close();
  });

  it('un sellado movido a otra fila u otro objeto no se descifra', async () => {
    const other = (await ana.post('/api/projects', { name: 'Otro' })).json<{ project: ProjectSummary }>().project;
    // El nombre (cifrado) del proyecto secreto, copiado a la fila del otro: la etiqueta no coincide.
    await db.execute(sql`update projects set name = (select name from projects where id = ${project.id}) where id = ${other.id}`);
    const res = await ana.get(`/api/projects/${other.id}`);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain(SECRET_NAME);
    expect((await ana.get(`/api/projects/${project.id}`)).json().project.name).toBe(SECRET_NAME);

    // Un objeto copiado a la clave de otro archivo tampoco: su AAD es la clave de origen.
    const imageId = (await listFiles()).find((f) => f.path === 'figuras/foto.png')!.id;
    const stolenKey = fileKey(other.id, imageId);
    await storage.copy(fileKey(project.id, imageId), stolenKey);
    await expect(storage.getBuffer(stolenKey)).rejects.toThrow();
    expect(await storage.getBuffer(fileKey(project.id, imageId))).toEqual(SECRET_IMAGE);
  });

  it('una rotación 1 → 2 deja todo legible solo con la clave 2', async () => {
    const before = await countByVersion(db, storage);
    expect(before.projects).toEqual({ 1: 1 });
    expect(before.objetos?.[1]).toBeGreaterThan(0);

    // Paso 1: la clave 2 se agrega y pasa a ser la actual; la 1 sigue para leer.
    const ring2: KeyRing = { current: 2, keys: new Map([[1, TEST_KEYS.ring.keys.get(1)!], [2, randomBytes(32)]]) };
    const both = withRing(ring2);
    const rows = await rotateRows(both.db, { batchSize: 1 });
    expect(rows).toMatchObject({ projects: 1, files: 3, documents: 1, sessions: 1 });
    expect((await rotateObjects(both.storage)).resealed).toBeGreaterThan(0);
    const after = await countByVersion(both.db, both.storage);
    for (const versions of Object.values(after)) expect(Object.keys(versions).every((v) => v === '2')).toBe(true);

    // Paso 2: la clave 1 se retira. La sesión, el proyecto, el texto y los binarios se siguen leyendo.
    const only2 = withRing({ current: 2, keys: new Map([[2, ring2.keys.get(2)!]]) });
    const rotated = await projectsApp(only2.db, only2.storage);
    try {
      const again = sealedClient(rotated.app, ana);
      expect((await again.get('/api/projects')).json().projects[0].name).toBe(SECRET_NAME);
      const list = (await again.get(`/api/projects/${project.id}/files`)).json<{ files: ProjectFile[] }>().files;
      expect(list.map((f) => f.path)).toEqual([SECRET_PATH, 'figuras/foto.png', 'main.tex']);
      const text = list.find((f) => f.path === SECRET_PATH)!;
      expect((await again.get(`/api/projects/${project.id}/files/${text.id}`)).body).toBe(SECRET_TEXT);
      const image = list.find((f) => f.path === 'figuras/foto.png')!;
      expect((await again.get(`/api/projects/${project.id}/files/${image.id}`)).rawPayload).toEqual(SECRET_IMAGE);
      // Y la clave 1 sola ya no sirve para nada de lo guardado.
      const only1 = withRing({ current: 1, keys: new Map([[1, TEST_KEYS.ring.keys.get(1)!]]) });
      await expect(only1.storage.getBuffer(fileKey(project.id, image.id))).rejects.toThrow(/versión 2/);
    } finally {
      await rotated.app.close();
    }
  });

  it('los datos legados (versión 0, en claro) se cifran al arrancar', async () => {
    // Una fila como la deja la migración: texto en bytes, key_version 0 e índice en claro.
    const id = randomUUID();
    const fileId = randomUUID();
    await db.execute(sql`insert into projects (id, name, main_file, key_version) values (${id}, convert_to('Legado', 'UTF8'), convert_to('main.tex', 'UTF8'), 0)`);
    await db.execute(sql`insert into files (id, project_id, path, path_key, kind, size, key_version) values (${fileId}, ${id}, convert_to('Main.tex', 'UTF8'), 'main.tex', 'text', 1, 0)`);
    await db.execute(sql`insert into documents (project_id, state, key_version) values (${id}, ${Buffer.from([0, 0])}, 0)`);

    const done = await rotateRows(db, { onlyLegacy: true });
    expect(done).toMatchObject({ projects: 1, files: 1, documents: 1 });
    const [row] = await db.select().from(files).where(eq(files.id, fileId));
    expect(row?.keyVersion).toBe(1);
    expect(row?.pathKey).toBe(pathIndex(TEST_KEYS, id, 'Main.tex'));
    expect(latin(row!.path)).not.toContain('Main.tex');
    expect((await countByVersion(db, storage)).projects?.[LEGACY_KEY_VERSION]).toBeUndefined();
  });
});

it('la rotación por legado conserva objetos actuales y elimina solo compilaciones anteriores', async () => {
  const { rotateObjects } = await import('../src/at-rest');
  const resealed: string[] = []; const deleted: string[] = [];
  const storage = { keyVersion: 2, list: async (prefix: string) => prefix === 'projects/' ? ['projects/legacy', 'projects/old', 'projects/current'] : ['compilations/legacy', 'compilations/current'], versionOf: async (key: string) => key.endsWith('legacy') ? null : key.endsWith('old') ? 1 : 2, reseal: async (key: string) => { resealed.push(key); }, delete: async (keys: string[]) => { deleted.push(...keys); } } as unknown as import('../src/storage').Storage;
  expect(await rotateObjects(storage, { onlyLegacy: true })).toEqual({ resealed: 1, deleted: 1 }); expect(resealed).toEqual(['projects/legacy']); expect(deleted).toEqual(['compilations/legacy']);
  expect(await rotateObjects(storage)).toEqual({ resealed: 2, deleted: 1 });
});
