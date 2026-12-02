import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { PRIVACY_NOTICE } from '@latexweb/shared';
import type { Db } from '../src/db';
import type { AuthService } from '../src/features/auth/service';
import type { MutationAudit } from '../src/features/audit/service';
import { createCollab } from '../src/features/collab/websocket';

const fake = vi.hoisted(() => ({ access: vi.fn(), load: vi.fn(), store: vi.fn() }));
vi.mock('../src/features/projects/service', async (original) => ({ ...await original<object>(), assertProjectAccess: fake.access }));
vi.mock('../src/features/collab/documents', async (original) => ({ ...await original<object>(), loadDocument: fake.load, storeDocument: fake.store }));
const instances: ReturnType<typeof createCollab>[] = [];
afterEach(() => { for (const instance of instances.splice(0)) instance.closeConnections(); vi.clearAllMocks(); });
const name = 'project:11111111-1111-4111-8111-111111111111';

function harness(options: { auth?: AuthService; audit?: MutationAudit; limit?: number } = {}) {
  const hocuspocus = createCollab({ db: {} as Db, docMaxBytes: options.limit ?? 100_000, auth: options.auth, audit: options.audit }); instances.push(hocuspocus);
  const document = new Y.Doc(); document.getText('texto').insert(0, 'inicial');
  const connection = { readOnly: false, close: vi.fn() }; const context = { userId: 'u1', sessionToken: 'token' };
  const remote = new Y.Doc(); remote.getText('texto').insert(0, 'remoto'); const update = Y.encodeStateAsUpdate(remote); remote.destroy();
  const payload = { document, documentName: name, connection, context, type: 2, payload: update, update, connectionConfig: { readOnly: false } };
  const callbacks = hocuspocus.configuration as unknown as Record<string, (event: typeof payload) => Promise<void>>;
  return { payload, document, connection, call: (hook: string, changes: Partial<typeof payload> = {}) => callbacks[hook]!({ ...payload, ...changes }) };
}

it('persiste solo documentos válidos y ajusta lectura al rol que devuelve el servidor', async () => {
  fake.access.mockResolvedValue({ role: 'viewer' }); const h = harness();
  await expect(h.call('onLoadDocument', { documentName: 'ajeno' })).rejects.toThrow('inválido'); await h.call('onLoadDocument'); expect(fake.load).toHaveBeenCalled();
  await h.call('onStoreDocument', { documentName: 'ajeno' }); expect(fake.store).not.toHaveBeenCalled(); await h.call('onStoreDocument'); expect(fake.store).toHaveBeenCalled();
  await expect(h.call('onConnect', { context: { userId: '', sessionToken: '' } })).rejects.toThrow('inválidos'); await h.call('onConnect'); expect(h.payload.connectionConfig.readOnly).toBe(true); h.document.destroy();
});

it('cada mensaje revalida la sesión, revocación y el tamaño antes de aceptar texto', async () => {
  const getUserBySessionToken = vi.fn().mockResolvedValue({ id: 'u1', privacy: { version: PRIVACY_NOTICE.version, acceptedAt: '2026-01-01' } });
  fake.access.mockResolvedValue({ role: 'viewer' }); const h = harness({ auth: { getUserBySessionToken } as unknown as AuthService });
  await h.call('beforeHandleMessage'); expect(h.connection.readOnly).toBe(true); await h.call('beforeHandleMessage');
  await expect(h.call('beforeHandleMessage', { context: { userId: 'u1', sessionToken: '' } })).rejects.toMatchObject({ code: 4401 });
  getUserBySessionToken.mockResolvedValueOnce(null); await expect(h.call('beforeHandleMessage')).rejects.toMatchObject({ code: 4401 });
  await expect(h.call('beforeHandleMessage', { documentName: 'inválido' })).rejects.toThrow('inválidos');
  fake.access.mockRejectedValueOnce(new Error('revocado')); await expect(h.call('beforeHandleMessage')).rejects.toMatchObject({ code: 4403 });
  const small = harness({ limit: 1 }); await expect(small.call('beforeHandleMessage')).rejects.toMatchObject({ code: 4413 }); small.document.destroy(); h.document.destroy();
});

it('la bitácora diferencia cambios, denegaciones y retransmisiones, y cierra si no puede finalizar', async () => {
  const audit = { begin: vi.fn(async () => 'evento'), finish: vi.fn(async () => {}), list: vi.fn() } as MutationAudit;
  fake.access.mockResolvedValue({ role: 'owner' }); const h = harness({ audit });
  await h.call('beforeSync', { type: 0 }); await h.call('beforeSync', { payload: Y.encodeStateAsUpdate(h.document) }); expect(audit.begin).not.toHaveBeenCalled();
  await expect(h.call('beforeSync', { documentName: 'inválido' })).rejects.toThrow('inválidos');
  await h.call('beforeSync'); await h.call('onChange'); await h.call('afterHandleMessage'); expect(audit.finish).toHaveBeenLastCalledWith('evento', expect.objectContaining({ outcome: 'applied' }));
  h.connection.readOnly = true; await h.call('beforeSync'); await h.call('afterHandleMessage'); expect(audit.finish).toHaveBeenLastCalledWith('evento', expect.objectContaining({ outcome: 'denied' }));
  h.connection.readOnly = false; await h.call('beforeSync'); await h.call('afterHandleMessage'); expect(audit.finish).toHaveBeenLastCalledWith('evento', expect.objectContaining({ outcome: 'unchanged' }));
  await h.call('afterHandleMessage'); await h.call('onChange', { connection: undefined as never });
  vi.mocked(audit.finish).mockRejectedValueOnce(new Error('sin bitácora')); await h.call('beforeSync'); await expect(h.call('afterHandleMessage')).rejects.toThrow('finalizar'); expect(h.connection.close).toHaveBeenCalledWith({ code: 1011, reason: 'audit-unavailable' }); h.document.destroy();
});
