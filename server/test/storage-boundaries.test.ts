import { GetObjectCommand, HeadObjectCommand, HeadBucketCommand, CreateBucketCommand, ListObjectsV2Command, DeleteObjectsCommand, PutObjectCommand, S3Client, NoSuchKey, NotFound } from '@aws-sdk/client-s3';
import { afterEach, expect, it, vi } from 'vitest';
import { randomBytes, objectAad, sealVersioned, openVersioned, fromUtf8, utf8 } from '@latexweb/shared';
import { createStorage } from '../src/storage';

afterEach(() => vi.restoreAllMocks());
const ring = () => ({ current: 1, keys: new Map([[1, randomBytes(32)]]) });
const config = () => ({ endpoint: 'http://localhost:59000', region: 'test', accessKey: 'test', secretKey: Buffer.from(randomBytes(24)).toString('hex'), bucket: 'test' });

it('distingue ausencia de objeto, error de infraestructura y datos cifrados válidos', async () => {
  const keys = ring(); const key = 'projects/p1/files/f1'; const sealed = sealVersioned(keys, objectAad(key), utf8('privado'));
  const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({ Body: { transformToByteArray: async () => sealed } } as never);
  const storage = createStorage(config(), keys); expect((await storage.getBuffer(key))!.toString()).toBe('privado');
  const stream = await storage.get(key); const chunks = []; for await (const chunk of stream!) chunks.push(chunk); expect(Buffer.concat(chunks).toString()).toBe('privado');
  send.mockResolvedValueOnce({} as never); expect(await storage.get(key)).toBeNull();
  send.mockRejectedValueOnce(new NoSuchKey({ $metadata: {}, message: 'ausente' })); expect(await storage.getRaw(key)).toBeNull();
  send.mockRejectedValueOnce(new Error('disco')); await expect(storage.getRaw(key)).rejects.toThrow('disco');
  send.mockResolvedValueOnce({} as never); await storage.reseal(key);
  send.mockResolvedValueOnce({ Body: { transformToByteArray: async () => utf8('legado') } } as never); await storage.reseal(key);
  const put = send.mock.calls.find(([command]) => command instanceof PutObjectCommand)![0] as PutObjectCommand; expect(fromUtf8(openVersioned(keys, objectAad(key), put.input.Body as Uint8Array))).toBe('legado');
  storage.close();
});

it('la paginación y el borrado por lotes conservan prefijos y no borran entradas sin clave', async () => {
  const pages = [{ Contents: [{ Key: 'a' }, {}], IsTruncated: true, NextContinuationToken: 'pagina2' }, { Contents: [{ Key: 'b' }] }];
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => command instanceof ListObjectsV2Command ? pages.shift()! : {});
  const storage = createStorage(config(), ring()); expect(await storage.list('proyecto/')).toEqual(['a', 'b']);
  pages.push({ Contents: [{ Key: 'a' }, {}], IsTruncated: true, NextContinuationToken: 'pagina2' }, { Contents: [{ Key: 'b' }] }); await storage.deletePrefix('proyecto/');
  const deletes = send.mock.calls.filter(([command]) => command instanceof DeleteObjectsCommand); expect(deletes).toHaveLength(2);
  await storage.delete(Array.from({ length: 1001 }, (_, index) => 'temporal/' + index)); expect(send.mock.calls.filter(([command]) => command instanceof DeleteObjectsCommand)).toHaveLength(4);
  send.mockResolvedValue({} as never); expect(await storage.list('vacío/')).toEqual([]); await storage.deletePrefix('vacío/'); storage.close();
});

it('crea el bucket solo si falta y no confunde metadatos ausentes con claves válidas', async () => {
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => { if (command instanceof HeadBucketCommand) throw new Error('ausente'); return {}; });
  const storage = createStorage(config(), ring()); await storage.ensureBucket(); expect(send.mock.calls.some(([command]) => command instanceof CreateBucketCommand)).toBe(true);
  for (const metadata of [undefined, {}, { 'lw-key-version': '0' }, { 'lw-key-version': 'inválido' }]) { send.mockResolvedValueOnce({ Metadata: metadata } as never); expect(await storage.versionOf('a')).toBeNull(); }
  send.mockResolvedValueOnce({ Metadata: { 'lw-key-version': '1' } } as never); expect(await storage.versionOf('a')).toBe(1);
  for (const ErrorType of [NotFound, NoSuchKey]) { send.mockRejectedValueOnce(new ErrorType({ $metadata: {}, message: 'ausente' })); expect(await storage.versionOf('a')).toBeNull(); }
  send.mockRejectedValueOnce(new Error('disco')); await expect(storage.versionOf('a')).rejects.toThrow('disco');
  expect(send.mock.calls.some(([command]) => command instanceof HeadObjectCommand)).toBe(true); expect(send.mock.calls.some(([command]) => command instanceof GetObjectCommand)).toBe(false); storage.close();
});
