// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as shared from '@latexweb/shared';
import { bytesToBase64Url, maskTxKey, randomBytes } from '@latexweb/shared';
import * as auth from '../src/features/auth/api';
import * as projects from '../src/features/projects/api';
import * as sharing from '../src/features/sharing/api';
import * as editor from '../src/features/editor/api';
import { ApiRequestError } from '../src/lib/api';
import { queryClient, queryWrapper, user, project, files } from './support';

const mock = vi.hoisted(() => ({ api: vi.fn(), recover: vi.fn(), set: vi.fn(), clear: vi.fn() }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: mock.api }));
vi.mock('../src/lib/session-key', () => ({ recoverSessionKey: mock.recover, setSessionKey: mock.set, clearSessionKey: mock.clear }));
const txKey = randomBytes(32);
const pad = randomBytes(32);
const session = { user, txKeyOtp: maskTxKey(txKey, pad), serverTime: user.createdAt };
beforeEach(() => {
  vi.clearAllMocks();
  mock.recover.mockResolvedValue(true);
  vi.spyOn(shared, 'newTxKeyPad').mockImplementation(() => ({ pad: pad.slice(), header: bytesToBase64Url(pad) }));
});
afterEach(() => vi.restoreAllMocks());

it('recupera sesión, bootstrap Google y los errores de sesión sin esconder errores de servicio', async () => {
  mock.api.mockImplementation(async (path: string) => path.endsWith('/session') ? session : { user });
  let client = queryClient();
  let hook = renderHook(() => auth.useMe(), { wrapper: queryWrapper(client) });
  await waitFor(() => expect(hook.result.current.data).toEqual(user)); expect(mock.set).toHaveBeenCalledWith(txKey, session.serverTime); hook.unmount();
  mock.api.mockResolvedValue(undefined); mock.recover.mockResolvedValue(false);
  hook = renderHook(() => auth.useMe(), { wrapper: queryWrapper() });
  await waitFor(() => expect(hook.result.current.data).toBeNull()); hook.unmount();
  mock.recover.mockResolvedValue(true);
  for (const status of [401, 503]) {
    mock.api.mockImplementation(async (path: string) => { if (path.endsWith('/session')) return undefined; throw new ApiRequestError(status, 'error', 'error'); });
    client = queryClient(); hook = renderHook(() => auth.useMe(), { wrapper: queryWrapper(client) });
    await waitFor(() => expect(status === 401 ? hook.result.current.data === null : hook.result.current.isError).toBe(true)); hook.unmount();
  }
});

it('login, registro, privacidad y logout actualizan caché y clave de sesión', async () => {
  mock.api.mockImplementation(async (path: string) => path === '/auth/providers' ? { google: true } : session);
  const client = queryClient(); client.setQueryData(auth.meKey, user);
  const hook = renderHook(() => ({ login: auth.useLogin(), register: auth.useRegister(), accept: auth.useAcceptPrivacy(), logout: auth.useLogout(), providers: auth.useAuthProviders(), current: auth.useCurrentUser() }), { wrapper: queryWrapper(client) });
  await waitFor(() => expect(hook.result.current.providers.isSuccess).toBe(true));
  await act(async () => { await hook.result.current.login.mutateAsync({ email: user.email, password: bytesToBase64Url(randomBytes(24)) }); });
  expect(client.getQueryData(auth.meKey)).toEqual(user);
  await act(async () => { await hook.result.current.register.mutateAsync({ email: user.email, password: bytesToBase64Url(randomBytes(24)) }); });
  await act(async () => { await hook.result.current.accept.mutateAsync({ accepted: true, version: user.privacy!.version }); });
  expect(mock.set).toHaveBeenCalledTimes(2); hook.unmount();
  const logout = renderHook(() => auth.useLogout(), { wrapper: queryWrapper(client) });
  await act(async () => { await logout.result.current.mutateAsync(); });
  expect(mock.clear).toHaveBeenCalledWith(true); expect(client.getQueryData(auth.meKey)).toBeNull();
  expect(auth.googleLoginUrl('/proyectos/p1?x=1', true)).toContain('link=1');
  expect(auth.googleLoginUrl('/')).not.toContain('link=');
});

it('los proyectos se consultan, crean, renombran, importan y borran invalidando listas', async () => {
  mock.api.mockImplementation(async (path: string, options?: { method?: string }) => path === '/projects' && !options ? { projects: [project] } : { project });
  const client = queryClient();
  const hook = renderHook(() => ({ list: projects.useProjects(), one: projects.useProject(project.id), create: projects.useCreateProject(), update: projects.useUpdateProject(project.id), remove: projects.useDeleteProject(), upload: projects.useImportProject() }), { wrapper: queryWrapper(client) });
  await waitFor(() => expect(hook.result.current.list.data).toEqual([project])); await waitFor(() => expect(hook.result.current.one.data).toEqual(project));
  await act(async () => { expect(await hook.result.current.create.mutateAsync('Tesis')).toEqual(project); });
  await act(async () => { await hook.result.current.update.mutateAsync({ name: 'Nueva' }); });
  const file = new File(['zip'], 'tesis.zip');
  await act(async () => { await hook.result.current.upload.mutateAsync({ file, name: 'Tesis' }); await hook.result.current.upload.mutateAsync({ file }); });
  await act(async () => { await hook.result.current.remove.mutateAsync(project.id); });
  expect(mock.api).toHaveBeenCalledWith('/projects/p1', { method: 'DELETE' });
  expect(projects.exportUrl('p/1')).toContain('p%2F1');
});

it('los archivos conservan rutas y binarios y refrescan los datos del proyecto', async () => {
  mock.api.mockImplementation(async (_path: string, options?: { method?: string }) => options?.method === 'PATCH' ? { file: files[0] } : { files });
  const hook = renderHook(() => ({ list: editor.useFiles('p1'), upload: editor.useUploadFiles('p1'), rename: editor.useRenameFile('p1'), remove: editor.useDeleteFile('p1') }), { wrapper: queryWrapper() });
  await waitFor(() => expect(hook.result.current.list.data).toEqual(files));
  await act(async () => { await hook.result.current.upload.mutateAsync([{ path: 'main.tex', data: new Blob(['texto']) }]); await hook.result.current.rename.mutateAsync({ fileId: 'f1', path: 'nuevo.tex' }); await hook.result.current.remove.mutateAsync('f1'); });
  expect(mock.api).toHaveBeenCalledWith('/projects/p1/files/f1', { method: 'PATCH', json: { path: 'nuevo.tex' } });
  expect(editor.fileUrl('p/1', 'f/1')).toBe('/api/projects/p%2F1/files/f%2F1');
});

it('miembros e invitaciones ejecutan la acción correcta y codifican identificadores', async () => {
  const member = { userId: user.id, role: 'viewer', email: user.email, name: user.name };
  mock.api.mockImplementation(async (path: string) => path.endsWith('/members') ? { members: [member] } : path.endsWith('/share-links') ? { links: [], link: { id: 'link1' } } : path === '/share/token' ? { preview: { projectName: 'Tesis' } } : { member, link: { id: 'link1' }, projectId: 'p1' });
  const hook = renderHook(() => ({ members: sharing.useMembers('p1'), links: sharing.useShareLinks('p1'), preview: sharing.useSharePreview('token', true), role: sharing.useSetMemberRole('p1'), remove: sharing.useRemoveMember('p1'), create: sharing.useCreateShareLink('p1'), invite: sharing.useInvite('p1'), revoke: sharing.useRevokeShareLink('p1'), join: sharing.useJoin('token') }), { wrapper: queryWrapper() });
  await waitFor(() => expect(hook.result.current.members.data).toEqual([member])); await waitFor(() => expect(hook.result.current.preview.isSuccess).toBe(true));
  await act(async () => {
    await hook.result.current.role.mutateAsync({ userId: 'u/1', role: 'viewer' }); await hook.result.current.remove.mutateAsync('u/1');
    await hook.result.current.create.mutateAsync({ role: 'viewer' }); await hook.result.current.invite.mutateAsync({ email: user.email, role: 'viewer' });
    await hook.result.current.revoke.mutateAsync('link/1'); await hook.result.current.join.mutateAsync();
  });
  expect(mock.api).toHaveBeenCalledWith('/projects/p1/members/u%2F1', { method: 'DELETE' });
  expect(sharing.joinUrl('a/b')).toContain('/unirse/a%2Fb');
});
