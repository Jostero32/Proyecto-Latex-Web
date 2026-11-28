// Todas las tablas. Para cambiarlas: editar aquí y `pnpm db:generate` (el server migra al arrancar).
// Las columnas `bytea` con datos del usuario van cifradas con la clave de reposo (AES-256-GCM, AAD
// tabla|columna|fila|versión) y cada tabla cifrada lleva su `key_version`; ver server/src/at-rest.ts y
// docs/specs/cifrado.md. La versión 0 es texto plano legado (anterior al cifrado).
import { ASSIGNABLE_ROLES, ENGINES, FILE_KINDS, PROJECT_ROLES } from '@latexweb/shared';
import { sql } from 'drizzle-orm';
import { bigint, customType, index, integer, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  fromDriver: (value) => new Uint8Array(value),
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
/** Versión de la clave de reposo con la que está cifrada la fila (0 = texto plano legado). */
const keyVersion = () => smallint('key_version').notNull().default(0);
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();


export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name'),
  passwordHash: text('password_hash'),
  googleSubject: text('google_subject').unique(),
  googleEmail: text('google_email'),
  createdAt: createdAt(),
});

/** Historial explícito del aviso: no se atribuye aceptación a cuentas existentes. */
export const privacyAcceptances = pgTable('privacy_acceptances', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  version: text('version').notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.userId, table.version] })]);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    /** Vencimiento absoluto (12 h). */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Última actividad: la sesión vence a los 30 min sin actividad. */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** Clave de sesión K_tx sellada con la clave de reposo (docs/specs/cifrado.md). */
    txKeyEnc: bytea('tx_key_enc').notNull(),
    keyVersion: smallint('key_version').notNull(),
  },
  (table) => [index('sessions_user_id_idx').on(table.userId), index('sessions_expires_at_idx').on(table.expiresAt)],
);

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Cifrado. */
  name: bytea('name').notNull(),
  /** Cifrado: es una ruta del proyecto. */
  mainFile: bytea('main_file').notNull(),
  engine: text('engine', { enum: ENGINES }).notNull().default('pdflatex'),
  keyVersion: keyVersion(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const projectMembers = pgTable(
  'project_members',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: PROJECT_ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.userId] }), index('project_members_user_id_idx').on(table.userId)],
);

/** El árbol del proyecto. El texto de los archivos `text` vive en `documents`; los binarios, en S3. */
export const files = pgTable(
  'files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Cifrado. */
    path: bytea('path').notNull(),
    /**
     * Índice ciego: AES-CMAC(AT_REST_INDEX_KEY, proyecto | ruta en NFC y minúsculas). Dos rutas que solo
     * difieren en mayúsculas chocan (NTFS y APFS no las distinguen) sin guardar la ruta en claro.
     */
    pathKey: text('path_key').notNull(),
    kind: text('kind', { enum: FILE_KINDS }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    keyVersion: keyVersion(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex('files_project_path_key_idx').on(table.projectId, table.pathKey)],
);

/** Estado del Y.Doc del proyecto (update de Yjs), con un Y.Text por archivo de texto. */
export const documents = pgTable('documents', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** Cifrado. */
  state: bytea('state').notNull(),
  keyVersion: keyVersion(),
  updatedAt: updatedAt(),
});

export const shareLinks = pgTable(
  'share_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** sha256 del token: el token solo se muestra al crearlo. */
    tokenHash: text('token_hash').notNull().unique(),
    role: text('role', { enum: ASSIGNABLE_ROLES }).notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    recipientEmail: text('recipient_email'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  },
  (table) => [index('share_links_project_id_idx').on(table.projectId).where(sql`${table.revokedAt} is null`)],
);

export type User = typeof users.$inferSelect;
/** Fila de `projects` tal como está en la base (nombre y principal cifrados). */
export type ProjectRecord = typeof projects.$inferSelect;
/** Un proyecto con sus campos descifrados (server/src/at-rest.ts). */
export type Project = Omit<ProjectRecord, 'name' | 'mainFile' | 'keyVersion'> & { name: string; mainFile: string };
/** Fila de `files` tal como está en la base (ruta cifrada). */
export type FileRecord = typeof files.$inferSelect;
/** Un archivo con la ruta descifrada. */
export type FileRow = Omit<FileRecord, 'path' | 'keyVersion'> & { path: string };

/** Compilaciones de un proyecto. El estado y el resultado están en el job de BullMQ; los artefactos, en S3. */
export const compilations = pgTable(
  'compilations',
  {
    id: uuid('id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (table) => [index('compilations_project_id_idx').on(table.projectId)],
);

/** Sin FK a proyectos/usuarios: borrar el recurso no borra su trazabilidad. Solo metadatos. */
export const mutationAudit = pgTable('mutation_audit', {
  id: uuid('id').primaryKey().defaultRandom(),
  actorId: uuid('actor_id').notNull(),
  projectId: uuid('project_id'),
  resourceId: text('resource_id'),
  action: text('action').notNull(),
  source: text('source', { enum: ['http', 'collab'] }).notNull(),
  outcome: text('outcome', { enum: ['pending', 'applied', 'unchanged', 'denied', 'failed'] }).notNull().default('pending'),
  statusCode: integer('status_code'),
  before: bytea('before_snapshot'),
  after: bytea('after_snapshot'),
  keyVersion: keyVersion(),
  createdAt: createdAt(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (table) => [index('mutation_audit_project_created_idx').on(table.projectId, table.createdAt, table.id)]);
