// Tipos y constantes de la compilación compartidos entre server, compiler y web.
// TS puro: no usar APIs de Node aquí (web también importa este paquete).
import { openVersioned, sealVersioned, type KeyRing } from './at-rest';
import { base64ToBytes, bytesToBase64Url, fromUtf8, utf8 } from './crypto/cipher';

export const ENGINES = ['pdflatex', 'xelatex', 'lualatex'] as const;
export type Engine = (typeof ENGINES)[number];

export const DEFAULT_ENGINE: Engine = 'pdflatex';
export const DEFAULT_MAIN_FILE = 'main.tex';

/** Artefactos que se pueden descargar (latexmk corre con -jobname=output). */
export const ARTIFACT_FILES = { pdf: 'output.pdf', log: 'output.log', synctex: 'output.synctex.gz' } as const;
export type ArtifactKind = keyof typeof ARTIFACT_FILES;
export const ARTIFACT_KINDS = Object.keys(ARTIFACT_FILES) as ArtifactKind[];

/**
 * Claves en el bucket. El server escribe la instantánea del proyecto en `input/`; el compiler la
 * baja, compila y sube los artefactos. Una regla de ciclo de vida borra `compilations/` al día.
 */
export const COMPILATIONS_PREFIX = 'compilations/';
export const compilationInputPrefix = (id: string) => `${COMPILATIONS_PREFIX}${id}/input/`;
export const compilationArtifactKey = (id: string, kind: ArtifactKind) => `${COMPILATIONS_PREFIX}${id}/${ARTIFACT_FILES[kind]}`;

/** Payload del job en la cola `compile`. Los archivos nunca viajan por Redis. */
export interface CompileJobData {
  compilationId: string;
  mainFile: string;
  engine: Engine;
}

export type CompileOutcome = 'success' | 'error' | 'timeout';

/** Por qué no hay PDF: la compilación no lo generó, o lo generó pero superaba el tamaño máximo. */
export type PdfMissingReason = 'not_produced' | 'too_large';

export type DiagnosticLevel = 'error' | 'warning' | 'info';

/** Un error o aviso del log de LaTeX o de biber/bibtex. `file` es una ruta del proyecto, si se sabe. */
export interface Diagnostic {
  file: string | null;
  line: number | null;
  level: DiagnosticLevel;
  message: string;
}

/** Lo que devuelve el processor. Un error de LaTeX es un resultado, no una excepción. */
export interface CompileJobResult {
  outcome: CompileOutcome;
  exitCode: number | null;
  durationMs: number;
  hasPdf: boolean;
  hasLog: boolean;
  hasSynctex: boolean;
  /** null si se publicó un PDF. */
  pdfMissingReason: PdfMissingReason | null;
  diagnostics: Diagnostic[];
}

/** `failed` = fallo de infraestructura (no de LaTeX). */
export type CompilationStatus = 'queued' | 'running' | CompileOutcome | 'failed';

export interface Compilation {
  id: string;
  projectId: string;
  status: CompilationStatus;
  engine: Engine;
  mainFile: string;
  createdAt: string;
  finishedAt?: string;
  /** Desde aquí los artefactos ya no se pueden descargar. */
  expiresAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  pdfMissingReason?: PdfMissingReason | null;
  diagnostics?: Diagnostic[];
  pdfUrl?: string;
  logUrl?: string;
  synctexUrl?: string;
}

export interface CompilationResponse {
  compilation: Compilation;
}

export type CompilationErrorCode =
  | 'not_found'
  | 'invalid_main_file'
  | 'queue_full'
  | 'not_ready'
  | 'artifact_not_available'
  | 'pdf_too_large'
  | 'expired';

export function isEngine(value: unknown): value is Engine {
  return typeof value === 'string' && (ENGINES as readonly string[]).includes(value);
}

// --- Instantánea y jobs cifrados (docs/specs/cifrado.md, "Cifrado en reposo") ----------------------
// Los archivos de la instantánea van por id (la ruta no aparece en las claves del bucket) y un manifiesto
// sellado dice la ruta de cada uno. Un binario se copia del proyecto sin pasar por el server, así que
// conserva el AAD de su objeto de origen (`aadKey`). El payload y el resultado del job van sellados en
// Redis: los diagnósticos traen fragmentos del documento.

export const compilationManifestKey = (id: string) => `${COMPILATIONS_PREFIX}${id}/manifest`;
export const compilationInputKey = (id: string, fileId: string) => `${compilationInputPrefix(id)}${fileId}`;

export interface SnapshotEntry {
  /** Ruta en el proyecto. */
  path: string;
  /** Clave del objeto de la instantánea. */
  key: string;
  /** Clave de origen del objeto: su AAD (la del archivo del proyecto, si es una copia). */
  aadKey: string;
}

/** Lo que va en Redis: el id en claro (BullMQ lo usa) y lo demás sellado. */
export interface SealedCompileJob {
  compilationId: string;
  sealed: string;
}
export interface SealedCompileResult {
  sealed: string;
}

const jobAad = (id: string, part: 'data' | 'result') => ['job', id, part];

export function sealJobData(ring: KeyRing, data: CompileJobData): SealedCompileJob {
  const { compilationId, ...rest } = data;
  return { compilationId, sealed: bytesToBase64Url(sealVersioned(ring, jobAad(compilationId, 'data'), utf8(JSON.stringify(rest)))) };
}

/** El payload descifrado, sin validar (lo valida quien lo usa). Lanza si no es auténtico. */
export function openJobData(ring: KeyRing, raw: unknown): Record<string, unknown> {
  const job = raw as Partial<SealedCompileJob> | null;
  if (typeof job?.compilationId !== 'string' || typeof job.sealed !== 'string') throw new Error('job sin sellar');
  const fields = JSON.parse(fromUtf8(openVersioned(ring, jobAad(job.compilationId, 'data'), base64ToBytes(job.sealed)))) as Record<string, unknown>;
  return { ...fields, compilationId: job.compilationId };
}

export function sealJobResult(ring: KeyRing, id: string, result: CompileJobResult): SealedCompileResult {
  return { sealed: bytesToBase64Url(sealVersioned(ring, jobAad(id, 'result'), utf8(JSON.stringify(result)))) };
}

export function openJobResult(ring: KeyRing, id: string, raw: unknown): CompileJobResult {
  const result = raw as Partial<SealedCompileResult> | null;
  if (typeof result?.sealed !== 'string') throw new Error('resultado sin sellar');
  return JSON.parse(fromUtf8(openVersioned(ring, jobAad(id, 'result'), base64ToBytes(result.sealed)))) as CompileJobResult;
}
