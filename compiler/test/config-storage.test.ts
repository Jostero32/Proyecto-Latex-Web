import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, expect, it, vi } from 'vitest';
import { fromUtf8, objectAad, openVersioned, randomBytes, sealVersioned, utf8 } from '@latexweb/shared';
import { loadConfig } from '../src/config';
import { createStorage } from '../src/storage';

afterEach(() => vi.restoreAllMocks());
it('configura límites del worker y rechaza entradas inválidas antes de arrancar', () => {
  const keys = { AT_REST_KEYS: '1:' + Buffer.from(randomBytes(32)).toString('base64'), AT_REST_KEY_VERSION: '1' };
  expect(loadConfig(keys)).toMatchObject({ concurrency: 2, cpus: 1, workVolume: undefined });
  const configured = loadConfig({ ...keys, COMPILE_WORK_DIR: '/data/work', COMPILE_WORK_VOLUME: 'trabajo', COMPILE_CONCURRENCY: '3', COMPILE_CPUS: '0.5', COMPILE_MEMORY: '512m', REDIS_URL: 'redis://cache:6379', S3_ENDPOINT: 'http://storage:9000', S3_REGION: 'local', S3_ACCESS_KEY: 'test', S3_SECRET_KEY: Buffer.from(randomBytes(24)).toString('hex'), S3_BUCKET: 'test', COMPILE_IMAGE: 'imagen:prueba' });
  expect(configured).toMatchObject({ workDir: '/data/work', workVolume: 'trabajo', concurrency: 3, cpus: 0.5 });
  expect(loadConfig({ ...keys, COMPILE_WORK_VOLUME: '' }).workVolume).toBeUndefined();
  expect(() => loadConfig({ ...keys, COMPILE_MEMORY: 'sin-limite' })).toThrow(); expect(() => loadConfig({ ...keys, COMPILE_CONCURRENCY: '-1' })).toThrow();
});

it('el adaptador S3 cifra objetos y usa el AAD original para las copias', async () => {
  const ring = { current: 1, keys: new Map([[1, randomBytes(32)]]) }; const key = 'projects/p1/files/f1'; const sealed = sealVersioned(ring, objectAad(key), utf8('privado'));
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => sealed } };
    return {};
  });
  const destroy = vi.spyOn(S3Client.prototype, 'destroy'); const storage = createStorage({ endpoint: 'http://localhost:59000', region: 'local', accessKey: 'test', secretKey: Buffer.from(randomBytes(24)).toString('hex'), bucket: 'test' }, ring);
  await storage.put(key, Buffer.from('contenido')); const put = send.mock.calls.find(([command]) => command instanceof PutObjectCommand)![0] as PutObjectCommand;
  expect(fromUtf8(openVersioned(ring, objectAad(key), put.input.Body as Uint8Array))).toBe('contenido');
  expect((await storage.getBuffer('compilations/c1/input/f1', key)).toString()).toBe('privado'); expect((await storage.getBuffer(key)).toString()).toBe('privado');
  await expect(storage.getBuffer('aad-incorrecto')).rejects.toThrow(); send.mockResolvedValueOnce({} as never); await expect(storage.getBuffer(key)).rejects.toThrow('objeto vacío'); storage.close(); expect(destroy).toHaveBeenCalled();
});
