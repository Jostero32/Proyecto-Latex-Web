// Almacenamiento de objetos (MinIO, API S3): binarios de los proyectos y las compilaciones. Claves:
// projects/<projectId>/files/<fileId> y compilations/<id>/… (ver shared).
//
// Todo objeto va cifrado con la clave de reposo (docs/specs/cifrado.md): "LWE1" ‖ versión ‖ AES-256-GCM,
// con AAD = su clave de origen y la versión. La versión también va en el metadato `lw-key-version`, para
// que la rotación la lea sin bajar el objeto. Una copia (CopyObject) conserva el AAD del original.
import { Readable } from 'node:stream';
import { COMPILATIONS_PREFIX, objectAad, openVersioned, sealVersioned, versionOf, type KeyRing } from '@latexweb/shared';
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  NotFound,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
}

export interface Storage {
  /** Versión de la clave con la que se cifra. */
  readonly keyVersion: number;
  /** Cifra y sube. El AAD es la clave del objeto. */
  put(key: string, body: Buffer): Promise<void>;
  /** Copia dentro del bucket (sin pasar los bytes por el server): la copia conserva el AAD del original. */
  copy(from: string, to: string): Promise<void>;
  /** Contenido descifrado como stream; null si no existe. `aadKey`: la clave de origen, si es una copia. */
  get(key: string, aadKey?: string): Promise<Readable | null>;
  getBuffer(key: string, aadKey?: string): Promise<Buffer | null>;
  delete(keys: readonly string[]): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
  /** Crea el bucket si no existe y le pone la regla que borra las compilaciones al día. */
  ensureBucket(): Promise<void>;
  // Para la rotación de la clave:
  list(prefix: string): Promise<string[]>;
  /** Versión de la clave de un objeto (del metadato); null si es texto plano legado o no existe. */
  versionOf(key: string): Promise<number | null>;
  /** Vuelve a cifrar el objeto con la versión actual (también uno legado, en claro). */
  reseal(key: string): Promise<void>;
  /** Los bytes tal como están en el bucket (tests). */
  getRaw(key: string): Promise<Buffer | null>;
  close(): void;
}

export const fileKey = (projectId: string, fileId: string) => `projects/${projectId}/files/${fileId}`;
export const projectPrefix = (projectId: string) => `projects/${projectId}/`;

/** Máximo de claves por DeleteObjects (límite de S3). */
const DELETE_BATCH = 1000;
const VERSION_METADATA = 'lw-key-version';

export function createStorage(config: StorageConfig, ring: KeyRing): Storage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    // MinIO: bucket en la ruta, no en el subdominio.
    forcePathStyle: true,
    // Las sumas de verificación por defecto del SDK (CRC32 en cada PUT) no hacen falta con MinIO.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = config.bucket;

  async function deleteBatch(keys: readonly string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
    }
  }

  async function getRaw(key: string): Promise<Buffer | null> {
    try {
      const object = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!object.Body) return null;
      return Buffer.from(await object.Body.transformToByteArray());
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      throw error;
    }
  }

  async function putSealed(key: string, body: Uint8Array, aadKey: string): Promise<void> {
    const sealed = sealVersioned(ring, objectAad(aadKey), body);
    await client.send(
      new PutObjectCommand({ Bucket, Key: key, Body: sealed, ContentLength: sealed.length, Metadata: { [VERSION_METADATA]: String(ring.current) } }),
    );
  }

  const storage: Storage = {
    keyVersion: ring.current,
    async put(key, body) {
      await putSealed(key, body, key);
    },
    async copy(from, to) {
      // Conserva el metadato (MetadataDirective COPY, el valor por defecto).
      await client.send(new CopyObjectCommand({ Bucket, Key: to, CopySource: `${Bucket}/${from}` }));
    },
    async get(key, aadKey) {
      const data = await storage.getBuffer(key, aadKey);
      return data ? Readable.from([data]) : null;
    },
    async getBuffer(key, aadKey = key) {
      const raw = await getRaw(key);
      if (!raw) return null;
      return Buffer.from(openVersioned(ring, objectAad(aadKey), new Uint8Array(raw)));
    },
    async delete(keys) {
      if (keys.length > 0) await deleteBatch(keys);
    },
    async deletePrefix(prefix) {
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
        await storage.delete((page.Contents ?? []).flatMap((o) => (o.Key ? [o.Key] : [])));
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },
    async ensureBucket() {
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
      } catch {
        await client.send(new CreateBucketCommand({ Bucket }));
      }
      // Retención de las compilaciones (instantánea y artefactos): la hace MinIO, sin barrido propio.
      await client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket,
          LifecycleConfiguration: {
            Rules: [{ ID: 'compilaciones', Status: 'Enabled', Filter: { Prefix: COMPILATIONS_PREFIX }, Expiration: { Days: 1 } }],
          },
        }),
      );
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
        for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
    async versionOf(key) {
      try {
        const head = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        const version = Number(head.Metadata?.[VERSION_METADATA]);
        return Number.isInteger(version) && version > 0 ? version : null;
      } catch (error) {
        if (error instanceof NotFound || error instanceof NoSuchKey) return null;
        throw error;
      }
    },
    async reseal(key) {
      const raw = await getRaw(key);
      if (!raw) return;
      const bytes = new Uint8Array(raw);
      // Sin el encabezado es un objeto legado (de antes del cifrado): está en claro.
      const plain = versionOf(bytes) === null ? bytes : openVersioned(ring, objectAad(key), bytes);
      await putSealed(key, plain, key);
    },
    getRaw,
    close() {
      client.destroy();
    },
  };
  return storage;
}
