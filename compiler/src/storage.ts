// MinIO (API S3) desde el worker: bajar la instantánea del proyecto y subir los artefactos.
//
// Todo objeto va cifrado con la clave de reposo (docs/specs/cifrado.md), igual que en el server:
// "LWE1" ‖ versión ‖ AES-256-GCM con AAD = la clave de origen del objeto. Un binario de la instantánea es
// una copia del archivo del proyecto y se abre con el AAD de ese objeto (`aadKey`, del manifiesto).
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { objectAad, openVersioned, sealVersioned, type KeyRing } from '@latexweb/shared';

export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
}

export interface Storage {
  /** Contenido descifrado. `aadKey`: la clave de origen, si es una copia. */
  getBuffer(key: string, aadKey?: string): Promise<Buffer>;
  /** Cifra y sube (AAD: la clave del objeto). */
  put(key: string, body: Buffer): Promise<void>;
  close(): void;
}

export function createStorage(config: StorageConfig, ring: KeyRing): Storage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = config.bucket;
  return {
    async getBuffer(key, aadKey = key) {
      const object = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!object.Body) throw new Error(`objeto vacío: ${key}`);
      return Buffer.from(openVersioned(ring, objectAad(aadKey), await object.Body.transformToByteArray()));
    },
    async put(key, body) {
      const sealed = sealVersioned(ring, objectAad(key), body);
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: sealed,
          ContentLength: sealed.length,
          Metadata: { 'lw-key-version': String(ring.current) },
        }),
      );
    },
    close() {
      client.destroy();
    },
  };
}
