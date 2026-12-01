// Proyectos: permisos (assertProjectAccess), crear, importar, listar, cambiar, borrar y exportar. El
// nombre, el principal y las rutas van cifrados en la base (server/src/at-rest.ts).
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  DEFAULT_MAIN_FILE,
  detectEngineFromSource,
  ENGINES,
  higherRole,
  isUuid,
  isValidMainFile,
  ROLE_RANK,
  type Engine,
  type ProjectRole,
  type ProjectSummary,
  type UpdateProjectRequest,
} from '@latexweb/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { byPath, openFile, openProject, pathIndex, sealDocState, sealPath, sealProjectFields } from '../../at-rest';
import type { Db } from '../../db';
import { ApiError } from '../../http';
import { documents, files, projectMembers, projects, type Project } from '../../schema';
import { fileKey, projectPrefix, type Storage } from '../../storage';
import { initialDocState, type ProjectDocs } from '../collab/documents';
import { prepareFiles, type IncomingFile, type ProjectLimits } from '../files/service';
import { writeZip, type ZipItem } from './zip';

/** Lector: ver, exportar y compilar. Editor: además, escribir. Dueño: además, administrar. */
export type ProjectAction = 'read' | 'write' | 'manage';

const REQUIRED: Record<ProjectAction, ProjectRole> = { read: 'viewer', write: 'editor', manage: 'owner' };

export const roleAllows = (role: ProjectRole, action: ProjectAction) => ROLE_RANK[role] >= ROLE_RANK[REQUIRED[action]];
export { higherRole };

export interface ProjectAccess {
  project: Project;
  role: ProjectRole;
}

/**
 * Puerta de toda acción sobre un proyecto. Quien no es miembro recibe 404, igual que si el proyecto no
 * existiera: no se revela su existencia. Un rol que no alcanza recibe 403.
 */
export async function assertProjectAccess(db: Db, userId: string, projectId: string, action: ProjectAction): Promise<ProjectAccess> {
  const [row] = isUuid(projectId)
    ? await db
        .select({ project: projects, role: projectMembers.role })
        .from(projects)
        .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, userId)))
        .where(eq(projects.id, projectId))
    : [];
  if (!row) throw new ApiError(404, 'not_found', 'El proyecto no existe');
  if (!roleAllows(row.role, action)) throw new ApiError(403, 'forbidden', 'Tu rol en el proyecto no permite esta acción');
  return { project: openProject(db.atRest, row.project), role: row.role };
}

export function toSummary(project: Project, role: ProjectRole): ProjectSummary {
  return {
    id: project.id,
    name: project.name,
    mainFile: project.mainFile,
    engine: project.engine,
    role,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

const MAX_NAME_LENGTH = 120;

export function checkName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.normalize('NFC').trim() : '';
  if (name.length === 0 || name.length > MAX_NAME_LENGTH || /\p{Cc}/u.test(name)) {
    throw new ApiError(400, 'invalid_name', `El nombre tiene que tener entre 1 y ${MAX_NAME_LENGTH} caracteres`);
  }
  return name;
}

const TEMPLATE = `\\documentclass{article}
\\usepackage[utf8]{inputenc}

\\title{Proyecto nuevo}
\\author{}
\\date{\\today}

\\begin{document}
\\maketitle

\\section{Introducción}
Escribe aquí.

\\end{document}
`;

export interface ProjectsService {
  list(userId: string): Promise<ProjectSummary[]>;
  /** Proyecto nuevo con un `main.tex` de plantilla. */
  create(userId: string, name: unknown): Promise<ProjectSummary>;
  /** Proyecto nuevo con los archivos de un zip ya leído. */
  createFromFiles(userId: string, name: unknown, incoming: IncomingFile[]): Promise<ProjectSummary>;
  update(access: ProjectAccess, patch: UpdateProjectRequest): Promise<ProjectSummary>;
  remove(projectId: string): Promise<void>;
  exportZip(projectId: string): Promise<Readable>;
}

export interface ProjectsDeps {
  db: Db;
  storage: Storage;
  docs: ProjectDocs;
  limits: ProjectLimits;
}

export function createProjectsService({ db, storage, docs, limits }: ProjectsDeps): ProjectsService {
  const service: ProjectsService = {
    async list(userId) {
      const rows = await db
        .select({ project: projects, role: projectMembers.role })
        .from(projects)
        .innerJoin(projectMembers, eq(projectMembers.projectId, projects.id))
        .where(eq(projectMembers.userId, userId))
        .orderBy(desc(projects.updatedAt));
      return rows.map((r) => toSummary(openProject(db.atRest, r.project), r.role));
    },

    create(userId, name) {
      return service.createFromFiles(userId, name, [{ path: DEFAULT_MAIN_FILE, data: Buffer.from(TEMPLATE) }]);
    },

    async createFromFiles(userId, rawName, incoming) {
      const name = checkName(rawName);
      const prepared = prepareFiles(incoming, [], limits);
      const projectId = randomUUID();
      const texts = new Map(prepared.flatMap((f) => (f.text === undefined ? [] : [[f.id, f.text] as const])));
      const main = pickMainFile(prepared);
      const engine = (main && detectEngineFromSource(texts.get(main.id) ?? '')) ?? 'pdflatex';

      // Primero los binarios en S3 (un fallo deja objetos huérfanos, nunca filas sin objeto).
      for (const file of prepared) if (file.kind === 'binary') await storage.put(fileKey(projectId, file.id), file.data);
      const project = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(projects)
          .values({ id: projectId, ...sealProjectFields(db.atRest, projectId, { name, mainFile: main?.path ?? DEFAULT_MAIN_FILE }), engine })
          .returning();
        await tx.insert(projectMembers).values({ projectId, userId, role: 'owner' });
        if (prepared.length > 0) {
          await tx.insert(files).values(
            prepared.map((f) => ({
              id: f.id,
              projectId,
              ...sealPath(db.atRest, f.id, f.path),
              pathKey: pathIndex(db.atRest, projectId, f.path),
              kind: f.kind,
              size: f.size,
            })),
          );
        }
        await tx.insert(documents).values({ projectId, ...sealDocState(db.atRest, projectId, initialDocState(texts)) });
        return created;
      });
      if (!project) throw new Error('no se creó el proyecto');
      return toSummary(openProject(db.atRest, project), 'owner');
    },

    async update({ project, role }, patch) {
      if (![patch.name, patch.mainFile, patch.engine].some((value) => value !== undefined)) {
        throw new ApiError(400, 'invalid_request', 'No hay campos modificables en la petición');
      }
      const changes: Partial<Pick<Project, 'name' | 'mainFile' | 'engine'>> = {};
      if (patch.name !== undefined) {
        if (!roleAllows(role, 'manage')) throw new ApiError(403, 'forbidden', 'Solo el dueño puede renombrar el proyecto');
        changes.name = checkName(patch.name);
      }
      if (patch.engine !== undefined) {
        if (!(ENGINES as readonly unknown[]).includes(patch.engine)) {
          throw new ApiError(400, 'invalid_engine', `Motor inválido; opciones: ${ENGINES.join(', ')}`);
        }
        changes.engine = patch.engine as Engine;
      }
      if (patch.mainFile !== undefined) {
        const mainFile = String(patch.mainFile);
        // Por el índice ciego (no distingue mayúsculas); la ruta descifrada tiene que coincidir exacta.
        const [row] = await db
          .select()
          .from(files)
          .where(and(eq(files.projectId, project.id), eq(files.pathKey, pathIndex(db.atRest, project.id, mainFile))));
        const file = row ? openFile(db.atRest, row) : undefined;
        if (!file || file.path !== mainFile || file.kind !== 'text' || !isValidMainFile(mainFile)) {
          throw new ApiError(400, 'invalid_main_file', 'El documento principal tiene que ser un .tex del proyecto, con un nombre sin espacios');
        }
        changes.mainFile = mainFile;
      }
      // Nombre y principal se vuelven a cifrar juntos: una versión de la clave por fila.
      const { name: newName, mainFile: newMain, ...plain } = changes;
      const sealed =
        newName !== undefined || newMain !== undefined
          ? sealProjectFields(db.atRest, project.id, { name: newName ?? project.name, mainFile: newMain ?? project.mainFile })
          : {};
      const [updated] = await db
        .update(projects)
        .set({ ...plain, ...sealed, updatedAt: sql`now()` })
        .where(eq(projects.id, project.id))
        .returning();
      docs.notify(project.id, 'project-changed');
      return toSummary(updated ? openProject(db.atRest, updated) : project, role);
    },

    async remove(projectId) {
      // Primero las filas (en cascada: miembros, archivos, documento y enlaces); después los objetos.
      await db.delete(projects).where(eq(projects.id, projectId));
      docs.disconnect(projectId);
      await storage.deletePrefix(projectPrefix(projectId));
    },

    async exportZip(projectId) {
      const rows = (await db.select().from(files).where(eq(files.projectId, projectId))).map((row) => openFile(db.atRest, row)).sort(byPath);
      const texts = await docs.read(projectId, (map) => new Map(rows.map((r) => [r.id, map.get(r.id)?.toString() ?? ''])));
      const items: ZipItem[] = rows.map((row) => ({
        path: row.path,
        content:
          row.kind === 'text'
            ? Buffer.from(texts.get(row.id) ?? '', 'utf8')
            : async () => {
                const stream = await storage.get(fileKey(projectId, row.id));
                if (!stream) throw new Error(`falta el objeto de ${row.path}`);
                return stream;
              },
      }));
      return writeZip(items);
    },
  };
  return service;
}

/**
 * `main.tex` si existe; si no, un .tex con `\documentclass`: primero los que no son figuras sueltas
 * (clase `standalone`), después los de menos profundidad y, entre esos, el más largo (una tesis suele
 * venir con figuras TikZ compilables por separado al lado del documento).
 */
function pickMainFile(prepared: readonly { id: string; path: string; text?: string }[]) {
  const documents = prepared.filter((f) => f.text !== undefined && isValidMainFile(f.path));
  const main = documents.find((f) => f.path === DEFAULT_MAIN_FILE);
  if (main) return main;
  const depth = (path: string) => path.split('/').length;
  const declaration = (text: string): string | undefined => {
    for (const line of text.split('\n')) {
      const uncommented = line.split('%', 1)[0]!;
      const start = uncommented.indexOf('\\documentclass');
      if (start >= 0) return uncommented.slice(start + '\\documentclass'.length);
    }
    return undefined;
  };
  const standalone = (tail: string) => (/^(?:\[[^\]]*\])?\{standalone\}/.test(tail) ? 1 : 0);
  return documents
    .map((file) => ({ file, tail: declaration(file.text ?? '') }))
    .filter((entry): entry is { file: typeof entry.file; tail: string } => entry.tail !== undefined)
    .sort(
      (a, b) =>
        standalone(a.tail) - standalone(b.tail) ||
        depth(a.file.path) - depth(b.file.path) ||
        (b.file.text?.length ?? 0) - (a.file.text?.length ?? 0) ||
        a.file.path.localeCompare(b.file.path),
    )[0]?.file;
}
