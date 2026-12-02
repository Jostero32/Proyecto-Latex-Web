// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProjectsPage } from '../src/features/projects/ProjectsPage';
import { ImportZipDialog, NewProjectDialog, RenameProjectDialog } from '../src/features/projects/ProjectDialogs';
import { ApiRequestError } from '../src/lib/api';
import { project, renderApp, renderAuthenticated } from './support';

const mock = vi.hoisted(() => ({ api: vi.fn(), download: vi.fn() }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), ...mock }));
beforeEach(() => {
  vi.clearAllMocks(); mock.api.mockImplementation(async (path: string) => path === '/auth/providers' ? { google: false } : path === '/projects' ? { projects: [project, { ...project, id: 'p2', name: 'Compartido', role: 'viewer' }], project } : { project });
});

it('busca proyectos y confirma el nombre antes de borrar; un lector no recibe acciones de dueño', async () => {
  renderAuthenticated(<ProjectsPage />);
  await screen.findByRole('link', { name: 'Tesis' });
  expect(screen.queryByLabelText('Más acciones para Compartido')).toBeNull();
  const search = screen.getByLabelText('Buscar proyectos por nombre'); fireEvent.change(search, { target: { value: 'inexistente' } });
  expect(screen.getByText(/Ningún proyecto coincide/)).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: 'Limpiar la búsqueda' }));
  fireEvent.click(screen.getByRole('button', { name: 'Descargar Tesis como zip' })); expect(mock.download).toHaveBeenCalledWith('/api/projects/p1/export');
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Renombrar' }));
  const rename = screen.getByRole('dialog', { name: 'Renombrar proyecto' }); fireEvent.change(within(rename).getByLabelText('Nombre del proyecto'), { target: { value: 'Nueva tesis' } });
  fireEvent.click(within(rename).getByRole('button', { name: 'Guardar' })); await waitFor(() => expect(mock.api).toHaveBeenCalledWith('/projects/p1', { method: 'PATCH', json: { name: 'Nueva tesis' } }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Renombrar proyecto' })).toBeNull());
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Borrar proyecto…' }));
  const deletion = screen.getByRole('dialog', { name: '¿Borrar el proyecto?' }); const button = within(deletion).getByRole('button', { name: 'Borrar proyecto' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true); fireEvent.change(within(deletion).getByLabelText('Escribí el nombre para confirmar'), { target: { value: 'Tesis' } }); fireEvent.click(button);
  await waitFor(() => expect(mock.api).toHaveBeenCalledWith('/projects/p1', { method: 'DELETE' }));
});

it('muestra carga, fallo recuperable y primer proyecto', async () => {
  mock.api.mockImplementation(async (path: string) => { if (path === '/projects') throw new ApiRequestError(503, 'unavailable', 'Sin conexión'); return {}; });
  renderAuthenticated(<ProjectsPage />); expect(screen.getByLabelText('Cargando proyectos')).toBeTruthy();
  await screen.findByText('No pudimos cargar tus proyectos');
  mock.api.mockResolvedValue({ projects: [] }); fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
  await screen.findByRole('heading', { name: /Tu primer documento/ });
  fireEvent.click(screen.getAllByRole('button', { name: /Nuevo proyecto/ })[0]!);
  const dialog = screen.getByRole('dialog', { name: 'Nuevo proyecto' }); fireEvent.change(within(dialog).getByLabelText('Nombre del proyecto'), { target: { value: 'Mi tesis' } });
  mock.api.mockResolvedValue({ project }); fireEvent.click(within(dialog).getByRole('button', { name: 'Crear proyecto' }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
});

it('crear y renombrar validan vacíos y presentan rechazos del servidor', async () => {
  mock.api.mockRejectedValue(new ApiRequestError(400, 'invalid_name', 'Nombre inválido'));
  const close = vi.fn(); let view = renderApp(<NewProjectDialog open onClose={close} />);
  const dialog = screen.getByRole('dialog', { name: 'Nuevo proyecto' }); expect((within(dialog).getByRole('button', { name: 'Crear proyecto' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.submit(dialog.querySelector('form')!); fireEvent.change(within(dialog).getByLabelText('Nombre del proyecto'), { target: { value: 'Tesis' } }); fireEvent.submit(dialog.querySelector('form')!);
  await screen.findByText('No pudimos crear el proyecto'); fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' })); expect(close).toHaveBeenCalled(); view.unmount();
  view = renderApp(<RenameProjectDialog id="p1" name="Tesis" open onClose={close} />);
  fireEvent.change(screen.getByLabelText('Nombre del proyecto'), { target: { value: '' } }); fireEvent.submit(view.container.querySelector('form')!);
  fireEvent.change(screen.getByLabelText('Nombre del proyecto'), { target: { value: 'Nuevo' } }); fireEvent.submit(view.container.querySelector('form')!); await screen.findByText('No pudimos renombrarlo');
});

it.each(['invalid_zip', 'too_many_files', 'project_too_large', 'invalid_path', 'otro'])('la importación explica %s y permite elegir otro archivo', async (code) => {
  mock.api.mockRejectedValue(new ApiRequestError(400, code, 'Rechazado'));
  const close = vi.fn(); const view = renderApp(<ImportZipDialog open onClose={close} />);
  const file = new File(['zip'], 'tesis.zip', { type: 'application/zip' });
  const input = view.container.querySelector<HTMLInputElement>('input[type=file]')!;
  fireEvent.change(input, { target: { files: [file] } }); fireEvent.change(screen.getByLabelText(/Nombre/), { target: { value: 'Importado' } });
  fireEvent.click(screen.getByRole('button', { name: 'Importar' })); await screen.findByText(/El zip trae|El zip es|No pudimos/);
  fireEvent.click(screen.getByRole('button', { name: 'Cancelar' })); expect(close).toHaveBeenCalled();
});

it('importa por arrastre y no acepta un drop sin archivos', async () => {
  mock.api.mockResolvedValue({ project }); const view = renderApp(<ImportZipDialog open onClose={vi.fn()} />);
  const drop = screen.getByRole('button', { name: /Arrastrá el .zip/ });
  fireEvent.dragOver(drop, { dataTransfer: { files: [] } }); expect(screen.getByText('Soltalo para importarlo')).toBeTruthy(); fireEvent.dragLeave(drop);
  fireEvent.drop(drop, { dataTransfer: { files: [] } });
  fireEvent.drop(drop, { dataTransfer: { files: [new File(['zip'], 'tesis.zip')] } });
  fireEvent.click(screen.getByRole('button', { name: 'Importar' })); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/proyectos/p1'));
  expect(view.container.querySelector('input[type=file]')).toBeNull();
});

it('abre y cancela importar y renombrar, y presenta un borrado fallido sin quitar el proyecto', async () => {
  mock.api.mockImplementation(async (path: string, options?: { method?: string }) => {
    if (path === '/auth/providers') return { google: false };
    if (options?.method === 'DELETE') throw new ApiRequestError(503, 'unavailable', 'Borrado rechazado');
    return { projects: [project], project };
  });
  renderAuthenticated(<ProjectsPage />); await screen.findByRole('link', { name: 'Tesis' }); expect(screen.getByText(/1 proyecto,/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Importar zip' })); fireEvent.click(within(screen.getByRole('dialog', { name: 'Importar un zip' })).getByRole('button', { name: 'Cancelar' }));
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Descargar como zip' })); expect(mock.download).toHaveBeenCalledWith('/api/projects/p1/export');
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Renombrar' })); fireEvent.click(within(screen.getByRole('dialog', { name: 'Renombrar proyecto' })).getByRole('button', { name: 'Cancelar' }));
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Borrar proyecto…' })); fireEvent.click(within(screen.getByRole('dialog', { name: '¿Borrar el proyecto?' })).getByRole('button', { name: 'Cancelar' }));
  fireEvent.click(screen.getByLabelText('Más acciones para Tesis')); fireEvent.click(screen.getByRole('menuitem', { name: 'Borrar proyecto…' })); const dialog = screen.getByRole('dialog', { name: '¿Borrar el proyecto?' }); fireEvent.change(within(dialog).getByLabelText('Escribí el nombre para confirmar'), { target: { value: 'Tesis' } }); fireEvent.click(within(dialog).getByRole('button', { name: 'Borrar proyecto' }));
  await screen.findByText('No pudimos borrar el proyecto'); expect(screen.getByRole('link', { name: 'Tesis' })).toBeTruthy();
});

it('la importación abre el selector y permite cancelarlo sin crear archivos', () => {
  const view = renderApp(<ImportZipDialog open onClose={vi.fn()} />); const input = view.container.querySelector<HTMLInputElement>('input[type=file]')!; const click = vi.spyOn(input, 'click');
  fireEvent.click(screen.getByRole('button', { name: /Arrastrá el .zip/ })); expect(click).toHaveBeenCalledOnce(); fireEvent.change(input, { target: { files: [] } }); expect((screen.getByRole('button', { name: 'Importar' }) as HTMLButtonElement).disabled).toBe(true);
});
