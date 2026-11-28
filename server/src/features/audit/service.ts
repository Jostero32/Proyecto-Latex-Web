import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { openAuditEvent, openPath, sealAuditSnapshots } from '../../at-rest';
import type { Db } from '../../db';
import { files, mutationAudit, projectMembers, shareLinks } from '../../schema';
import { ApiError } from '../../http';
import type { ProjectDocs } from '../collab/documents';
import { assertProjectAccess } from '../projects/service';

type Event = Omit<typeof mutationAudit.$inferInsert, 'before' | 'after'> & { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null };
export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function createMutationAudit(db: Db) {
  return {
    async begin(event: Pick<Event, 'actorId' | 'projectId' | 'resourceId' | 'action' | 'source' | 'before'>): Promise<string> {
      const id = randomUUID();
      const [row] = await db.insert(mutationAudit).values({ ...event, id, ...sealAuditSnapshots(db.atRest, id, event.before ?? null, null), outcome: 'pending' }).returning({ id: mutationAudit.id });
      if (!row) throw new Error('No se pudo registrar la intención de mutación');
      return row.id;
    },
    async finish(id: string, event: Pick<Event, 'after' | 'outcome'> & Partial<Pick<Event, 'projectId' | 'resourceId' | 'statusCode'>>): Promise<void> {
      const [row] = await db.select().from(mutationAudit).where(eq(mutationAudit.id, id));
      if (!row) throw new Error('Falta la intención de mutación');
      const before = openAuditEvent(db.atRest, row).before;
      await db.update(mutationAudit).set({ ...event, ...sealAuditSnapshots(db.atRest, id, before, event.after ?? null), completedAt: new Date() }).where(eq(mutationAudit.id, id));
    },
    async list(actorId: string, projectId: string, limit = 50) {
      await assertProjectAccess(db, actorId, projectId, 'manage');
      const rows = await db.select().from(mutationAudit).where(eq(mutationAudit.projectId, projectId))
        .orderBy(desc(mutationAudit.createdAt), desc(mutationAudit.id)).limit(Math.min(100, Math.max(1, limit)));
      return rows.map((row) => openAuditEvent(db.atRest, row));
    },
  };
}
export type MutationAudit = ReturnType<typeof createMutationAudit>;
export interface AuditTarget { fileId?: string; userId?: string; linkId?: string; fileTree?: boolean }

/** Selección explícita: nunca copiar cuerpos, credenciales, emails ni contenido de archivos. */
export async function metadataSnapshot(db: Db, docs: ProjectDocs, actorId: string, projectId: string | null,
  target: AuditTarget): Promise<Record<string, unknown> | null> {
  if (!projectId) return null;
  let project;
  try { ({ project } = await assertProjectAccess(db, actorId, projectId, 'read')); }
  catch (error) {
    if (error instanceof ApiError && [403, 404].includes(error.statusCode)) return null;
    throw error;
  }
  const snapshot: Record<string, unknown> = { project: { id: project.id, name: project.name, mainFile: project.mainFile, engine: project.engine } };
  if (target.fileTree) {
    const rows = await db.select({ id: files.id, path: files.path, kind: files.kind, size: files.size, keyVersion: files.keyVersion })
      .from(files).where(eq(files.projectId, projectId)).orderBy(files.id).limit(101);
    snapshot.files = rows.slice(0, 100).map(({ keyVersion, ...row }) => ({ ...row, path: openPath(db.atRest, { ...row, keyVersion }) }));
    snapshot.filesTruncated = rows.length > 100;
  }
  if (target.fileId) {
    const [file] = await db.select({ id: files.id, path: files.path, kind: files.kind, size: files.size, keyVersion: files.keyVersion })
      .from(files).where(and(eq(files.projectId, projectId), eq(files.id, target.fileId)));
    snapshot.file = file ? { id: file.id, path: openPath(db.atRest, file), kind: file.kind, size: file.size } : null;
    if (file?.kind === 'text') snapshot.textSha256 = await docs.read(projectId, (map) => sha256(map.get(file.id)?.toString() ?? ''));
  }
  if (target.userId) {
    const [member] = await db.select({ userId: projectMembers.userId, role: projectMembers.role }).from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, target.userId)));
    snapshot.member = member ?? null;
  }
  if (target.linkId) {
    const [link] = await db.select({ id: shareLinks.id, role: shareLinks.role, expiresAt: shareLinks.expiresAt,
      revokedAt: shareLinks.revokedAt, acceptedAt: shareLinks.acceptedAt }).from(shareLinks)
      .where(and(eq(shareLinks.projectId, projectId), eq(shareLinks.id, target.linkId)));
    snapshot.link = link ?? null;
  }
  return snapshot;
}
