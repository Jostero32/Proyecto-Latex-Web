// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ShareDialog } from '../src/features/sharing/ShareDialog';
import { JoinPage } from '../src/features/sharing/JoinPage';
import { ApiRequestError } from '../src/lib/api';
import { project, user, renderAuthenticated, renderApp } from './support';

const mock = vi.hoisted(() => ({ api: vi.fn(), me: null as unknown, hasSession: false }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: mock.api }));
vi.mock('../src/features/auth/api', async (original) => ({ ...await original<object>(), useMe: () => ({ data: mock.hasSession ? mock.me : user, isPending: false }) }));
const link = { id: 'l1', role: 'viewer', createdAt: user.createdAt, expiresAt: '2027-01-01T00:00:00Z', recipientEmail: 'luis@example.com' };
beforeEach(() => {
  vi.clearAllMocks(); mock.hasSession = false; mock.me = null;
  mock.api.mockImplementation(async (path: string) => {
    if (path === '/auth/providers') return { google: true, emailInvitations: true };
    if (path.endsWith('/members')) return { members: [{ userId: user.id, name: user.name, email: user.email, role: 'owner' }, { userId: 'u2', name: null, email: 'luis@example.com', role: 'editor' }] };
    if (path.endsWith('/share-links')) return { links: [link, { ...link, id: 'l2', recipientEmail: null, expiresAt: null }] };
    if (path.startsWith('/share/')) return { preview: { projectId: project.id, projectName: project.name, ownerName: user.name, role: 'viewer', currentRole: null }, projectId: project.id };
    return { link, member: {} };
  });
});

it('invita solo con email y plazo válidos y permite cambiar o quitar miembros', async () => {
  renderAuthenticated(<ShareDialog open projectId="p1" projectName="Tesis" onClose={vi.fn()} />);
  await screen.findByLabelText('Rol de luis@example.com');
  const send = screen.getByRole('button', { name: 'Enviar invitación' }) as HTMLButtonElement; expect(send.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Correo de la cuenta Google invitada'), { target: { value: 'luis@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lector' })); fireEvent.change(screen.getByLabelText('Vence'), { target: { value: 'otro' } });
  fireEvent.change(screen.getByLabelText('Días'), { target: { value: '0' } }); expect(send.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Días'), { target: { value: '15' } }); fireEvent.click(send);
  await screen.findByText('Invitación enviada'); expect(mock.api).toHaveBeenCalledWith('/projects/p1/invitations', { method: 'POST', json: { email: 'luis@example.com', role: 'viewer', expiresInDays: 15 } });
  fireEvent.click(screen.getByRole('button', { name: 'Invitar a otra persona' }));
  fireEvent.change(screen.getByLabelText('Rol de luis@example.com'), { target: { value: 'viewer' } }); await waitFor(() => expect(mock.api).toHaveBeenCalledWith('/projects/p1/members/u2', { method: 'PATCH', json: { role: 'viewer' } }));
  fireEvent.click(screen.getByLabelText('Quitar a luis@example.com del proyecto')); const remove = screen.getByRole('dialog', { name: '¿Quitar a luis@example.com?' }); fireEvent.click(within(remove).getByRole('button', { name: 'Quitar del proyecto' }));
  await waitFor(() => expect(mock.api).toHaveBeenCalledWith('/projects/p1/members/u2', { method: 'DELETE' }));
  fireEvent.click(screen.getAllByRole('button', { name: /Revocar enlace de/ })[0]!); const revoke = screen.getByRole('dialog', { name: '¿Revocar el enlace?' }); fireEvent.click(within(revoke).getByRole('button', { name: 'Revocar enlace' }));
  await waitFor(() => expect(mock.api).toHaveBeenCalledWith('/projects/p1/share-links/l2', { method: 'DELETE' }));
});

it('compartir permite reintentar cargas fallidas y explica un fallo de entrega', async () => {
  mock.api.mockRejectedValue(new ApiRequestError(503, 'unavailable', 'Sin servicio'));
  renderAuthenticated(<ShareDialog open projectId="p1" projectName="Tesis" onClose={vi.fn()} />);
  await screen.findByText('No pudimos cargar los miembros.');
  mock.api.mockImplementation(async (path: string) => path.endsWith('/members') ? { members: [] } : path === '/auth/providers' ? { emailInvitations: false } : { links: [] });
  for (const button of screen.getAllByRole('button', { name: 'Reintentar' })) fireEvent.click(button);
  await screen.findByText('No hay enlaces vigentes.'); expect(screen.getByText('Envío no disponible')).toBeTruthy();
});

it('acepta invitación y abre el proyecto conservando el rol superior si ya era miembro', async () => {
  const view = renderApp(<JoinPage />, '/unirse/token'); await screen.findByRole('button', { name: 'Unirme al proyecto' });
  fireEvent.click(screen.getByRole('button', { name: 'Unirme al proyecto' })); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1')); view.unmount();
  mock.api.mockImplementation(async (path: string) => path === '/auth/providers' ? {} : { preview: { projectId: 'p1', projectName: 'Tesis', ownerName: null, role: 'viewer', currentRole: 'editor' }, projectId: 'p1' });
  renderApp(<JoinPage />, '/unirse/token'); await screen.findByText('Seguís como Editor'); fireEvent.click(screen.getByRole('button', { name: 'Abrir el proyecto' })); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
});

it.each(['invalid_link', 'invitation_email_mismatch', 'google_verification_required', 'unavailable'])('explica el rechazo de una invitación: %s', async (code) => {
  mock.api.mockImplementation(async (path: string) => { if (path === '/auth/providers') return { google: true }; throw new ApiRequestError(403, code, 'Cuenta o enlace incorrectos'); });
  renderApp(<JoinPage />, '/unirse/token');
  await screen.findByText(code === 'invalid_link' ? 'Este enlace ya no funciona' : code === 'unavailable' ? 'No pudimos abrir el enlace' : 'Verifica la cuenta invitada');
  expect(mock.api.mock.calls.some(([path]) => String(path).endsWith('/join'))).toBe(false);
});

it('no acepta invitaciones sin sesión o sin el aviso vigente', async () => {
  mock.hasSession = true; mock.me = null; const view = renderApp(<JoinPage />, '/unirse/token'); expect(screen.getByRole('link', { name: 'Entrar para unirme' }).getAttribute('href')).toContain('volver=%2Funirse%2Ftoken'); view.unmount();
  mock.me = { ...user, privacy: null }; renderApp(<JoinPage />, '/unirse/token'); await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/privacidad/aceptar'));
});

it('mejora el rol al aceptar y conserva la invitación cuando la aceptación falla', async () => {
  mock.api.mockImplementation(async (path: string) => {
    if (path.endsWith('/join')) throw new ApiRequestError(503, 'unavailable', 'Reintenta');
    if (path === '/auth/providers') return { google: true };
    return { preview: { projectId: 'p1', projectName: 'Tesis', ownerName: null, role: 'editor', currentRole: 'viewer' } };
  });
  renderApp(<JoinPage />, '/unirse/token'); await screen.findByText('Pasás a Editor'); fireEvent.click(screen.getByRole('button', { name: 'Unirme al proyecto' }));
  expect(await screen.findByText('No pudimos unirte')).toBeTruthy(); expect(screen.getByTestId('location').textContent).toBe('/unirse/token');
});
