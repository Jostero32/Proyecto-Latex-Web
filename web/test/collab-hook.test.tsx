// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Awareness } from 'y-protocols/awareness';
import { useCollab } from '../src/features/editor/collab';
import { user } from './support';

interface ProviderOptions {
  document: Y.Doc;
  onStatus: (event: { status: string }) => void;
  onSynced: (event: { state: boolean }) => void;
  onUnsyncedChanges: (event: { number: number }) => void;
  onAuthenticated: (event: { scope: string }) => void;
  onAuthenticationFailed: () => void;
  onStateless: (event: { payload: string }) => void;
  onClose: (event: { event: { reason: string } }) => void;
}
const fake = vi.hoisted(() => ({ providers: [] as { options: ProviderOptions; awareness: Awareness; destroy: () => void }[], destroyed: vi.fn() }));
vi.mock('@hocuspocus/provider', async () => {
  const { Awareness } = await import('y-protocols/awareness');
  return {
    HocuspocusProviderWebsocket: class { destroy = fake.destroyed; },
    HocuspocusProvider: class {
      awareness: Awareness; document: Y.Doc;
      constructor(public options: ProviderOptions) { this.document = options.document; this.awareness = new Awareness(this.document); fake.providers.push(this); }
      attach() {}
      destroy() { this.awareness.destroy(); }
    },
  };
});
afterEach(() => { fake.providers = []; vi.useRealTimers(); });

it('publica presencia, recibe cambios y espera la confirmación de guardado', async () => {
  const notice = vi.fn(); const hook = renderHook(() => useCollab('p1', user, notice)); const provider = fake.providers[0]!;
  expect(hook.result.current.doc).toBeInstanceOf(Y.Doc);
  act(() => { provider.options.onStatus({ status: 'connected' }); provider.options.onSynced({ state: true }); provider.options.onAuthenticated({ scope: 'readonly' }); hook.result.current.setFile('f1'); });
  expect(hook.result.current).toMatchObject({ status: 'connected', synced: true, readOnly: true });
  expect(provider.awareness.getLocalState()!.user).toMatchObject({ id: user.id, fileId: 'f1', name: 'Ana' });
  act(() => { provider.options.onStateless({ payload: 'no json' }); provider.options.onStateless({ payload: '{}' }); provider.options.onStateless({ payload: '{"type":"files-changed"}' }); }); expect(notice).toHaveBeenCalledWith('files-changed');
  act(() => { provider.options.onUnsyncedChanges({ number: 2 }); hook.result.current.doc!.getMap('files').set('f1', new Y.Text('texto')); });
  let saved = false; const saving = hook.result.current.whenSaved(1000).then(() => { saved = true; }); expect(saved).toBe(false);
  act(() => provider.options.onUnsyncedChanges({ number: 0 })); await saving; expect(saved).toBe(true); expect(hook.result.current.filesVersion).toBeGreaterThan(0);
  const states = provider.awareness.getStates();
  states.set(100, { user: { id: 'u2', realName: 'Luis', email: 'l@example.com', fileId: 'f1', color: '#123' } });
  states.set(101, { user: { id: 'u2' } }); states.set(102, {}); states.set(103, { user: { id: 'u3' } });
  act(() => provider.awareness.emit('change', [{ added: [100, 101, 102, 103], updated: [], removed: [] }, 'test']));
  expect(hook.result.current.peers).toHaveLength(2); expect(hook.result.current.peers[1]).toMatchObject({ name: null, email: '', fileId: null });
  act(() => provider.options.onAuthenticationFailed()); expect(hook.result.current.denied).toBe(true);
  act(() => provider.options.onAuthenticated({ scope: 'read-write' })); expect(hook.result.current.readOnly).toBe(false);
  hook.unmount(); expect(fake.destroyed).toHaveBeenCalled();
});

it.each(['permissions-changed', 'document-too-large'])('reinicia y explica el cierre %s sin conservar permisos anteriores', async (reason) => {
  vi.useFakeTimers(); const hook = renderHook(() => useCollab('p1', { ...user, name: null }, vi.fn()));
  act(() => fake.providers[0]!.options.onClose({ event: { reason: 'normal' } })); expect(fake.providers).toHaveLength(1);
  act(() => fake.providers[0]!.options.onClose({ event: { reason } })); await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(fake.providers).toHaveLength(2); expect(hook.result.current.notice).toBe(reason === 'permissions-changed' ? 'permisos' : 'doc-grande');
  act(() => hook.result.current.dismissNotice()); expect(hook.result.current.notice).toBeNull();
  act(() => fake.providers[1]!.options.onUnsyncedChanges({ number: 1 })); const waiting = hook.result.current.whenSaved(50);
  await act(async () => vi.advanceTimersByTimeAsync(50)); await waiting;
  act(() => fake.providers[1]!.options.onUnsyncedChanges({ number: 0 })); await hook.result.current.whenSaved(50);
  hook.unmount();
});
