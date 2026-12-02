// Persistencia real con un documento en memoria: recuperación de contenido y límites antes de mutar.
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { eq } from 'drizzle-orm';
import { closeDb } from '../src/db';
import { openProject } from '../src/at-rest';
import { files, projects } from '../src/schema';
import { createFilesService, binaryContentType, decodeText, prepareFiles } from '../src/features/files/service';
import { createProjectsService } from '../src/features/projects/service';
import { filesMap, loadDocument, replaceText, storeDocument, type ProjectDocs } from '../src/features/collab/documents';
import { LIMITS, resetDb, testDb, testStorage, testAuthService, TEST_PASSWORD } from './helpers';
const db = testDb(); const storage = testStorage(); let document: Y.Doc;
const docs: ProjectDocs = { read: async (_id, fn) => fn(filesMap(document)), change: async (_id, fn) => { document.transact(() => fn(filesMap(document))); }, notify: vi.fn(), disconnect: vi.fn() };
const deps = () => ({ db, storage, docs, limits: LIMITS });
beforeEach(async () => { await resetDb(db); document = new Y.Doc(); });
afterEach(() => { document.destroy(); vi.restoreAllMocks(); });
afterAll(async () => { await closeDb(db); storage.close(); });
async function project() {
  const session = await testAuthService(db).register({ email: 'recovery@example.com', password: TEST_PASSWORD });
  const summary = await createProjectsService(deps()).create(session.user.id, 'Recuperación');
  const [row] = await db.select().from(projects).where(eq(projects.id, summary.id));
  return openProject(db.atRest, row!);
}

it('recupera un Y.Text ausente y respeta los tres límites de tamaño antes de escribir', async () => {
  const p = await project(); const service = createFilesService(deps()); const [main] = await service.list(p.id);
  expect(await service.read(p.id, main!.id)).toMatchObject({ text: '' });
  await service.writeText(p.id, main!.id, 'restaurado'); expect(filesMap(document).get(main!.id)?.toString()).toBe('restaurado');
  await service.writeText(p.id, main!.id, ''); expect(filesMap(document).get(main!.id)?.length).toBe(0);
  for (const limits of [{ ...LIMITS, fileMaxBytes: 1 }, { ...LIMITS, maxBytes: 1 }, { ...LIMITS, docMaxBytes: 1 }]) {
    await expect(createFilesService({ ...deps(), limits }).writeText(p.id, main!.id, 'rechazado')).rejects.toMatchObject({ statusCode: 413 });
    expect(filesMap(document).get(main!.id)?.length).toBe(0);
  }
  await expect(service.read(p.id, 'no-uuid')).rejects.toMatchObject({ statusCode: 404 });
  filesMap(document).clear(); await storeDocument(db, p.id, document); await storeDocument(db, p.id, document);
  const loaded = new Y.Doc(); await loadDocument(db, '11111111-1111-4111-8111-111111111111', loaded); expect(filesMap(loaded).size).toBe(0); loaded.destroy();
  const [row] = await db.select().from(files).where(eq(files.id, main!.id)); expect(row!.size).toBe(0);
});

it('convierte contenido binario ilegible en texto sin perder id y elimina objetos obsoletos', async () => {
  const p = await project(); const service = createFilesService(deps());
  const [bad] = await service.upload(p.id, [{ path: 'notas.tex', data: Buffer.from([255]) }]); expect(bad!.kind).toBe('binary');
  await expect(service.writeText(p.id, bad!.id, 'texto')).rejects.toMatchObject({ code: 'not_text' });
  const [text] = await service.upload(p.id, [{ path: 'NOTAS.tex', data: Buffer.from('UTF-8 válido') }]); expect(text).toMatchObject({ id: bad!.id, kind: 'text', path: 'notas.tex' });
  expect(await storage.get(`projects/${p.id}/files/${bad!.id}`)).toBeNull();
  const [image] = await service.upload(p.id, [{ path: 'foto.png', data: Buffer.from('imagen') }]);
  await storage.delete([`projects/${p.id}/files/${image!.id}`]); await expect(service.read(p.id, image!.id)).rejects.toMatchObject({ statusCode: 404 });
  const stream = await createProjectsService(deps()).exportZip(p.id); await expect(async () => { for await (const chunk of stream) void chunk; }).rejects.toThrow('falta el objeto');
});

it('las colisiones concurrentes se convierten en 409 y los fallos de infraestructura se propagan', async () => {
  const p = await project(); const service = createFilesService(deps()); const [main] = await service.list(p.id);
  const transaction = vi.spyOn(db, 'transaction');
  transaction.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: '23505' })); await expect(service.upload(p.id, [{ path: 'race.tex', data: Buffer.from('x') }])).rejects.toMatchObject({ code: 'path_conflict' });
  transaction.mockRejectedValueOnce(new Error('disco')); await expect(service.upload(p.id, [{ path: 'race.tex', data: Buffer.from('x') }])).rejects.toThrow('disco');
  transaction.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: '23505' })); await expect(service.rename(p, main!.id, 'otro.tex')).rejects.toMatchObject({ code: 'path_conflict' });
  transaction.mockRejectedValueOnce(new Error('disco')); await expect(service.rename(p, main!.id, 'otro.tex')).rejects.toThrow('disco');
  expect((await service.list(p.id))[0]!.path).toBe('main.tex');
});

it('los archivos sin extensión y de descarga conservan un tipo seguro, y el texto cuenta en conjunto', () => {
  expect(binaryContentType('sin-extension')).toEqual({ type: 'application/octet-stream', inline: false }); expect(binaryContentType('a.pdf').type).toBe('application/pdf');
  expect(decodeText('a.tex', Buffer.from([255]))).toBeNull();
  expect(() => prepareFiles([{ path: 'a.tex', data: Buffer.from('texto') }], [], { ...LIMITS, docMaxBytes: 1 })).toThrow('texto');
  expect(() => prepareFiles([{ path: 'a.tex', data: Buffer.from('texto') }], [], { ...LIMITS, maxBytes: 1 })).toThrow('ocupa');
  const text = new Y.Text(); document.getMap('files').set('x', text); replaceText(text, ''); expect(text.length).toBe(0);
});
