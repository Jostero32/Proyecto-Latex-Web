// @vitest-environment jsdom
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { NewFileDialog, RenameFileDialog, FileSearchDialog, SettingsDialog, LogDialog } from '../src/features/editor/EditorDialogs';
import { FileTree } from '../src/features/editor/FileTree';
import { buildTree } from '../src/features/editor/tree';
import { ProblemsPanel } from '../src/features/editor/ProblemsPanel';
import { ApiRequestError } from '../src/lib/api';
import { files, renderApp } from './support';

const mock = vi.hoisted(() => ({ fetchApi: vi.fn(), download: vi.fn(), useObjectUrl: vi.fn(() => 'blob:imagen' as string | null) }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), ...mock }));
beforeEach(() => { vi.clearAllMocks(); mock.fetchApi.mockImplementation(async () => new Response('Log real de prueba')); mock.useObjectUrl.mockReturnValue('blob:imagen'); });

it('crear y mover un archivo valida rutas peligrosas, nombres duplicados y carpetas', () => {
  const create = vi.fn(); const close = vi.fn(); let view = render(<NewFileDialog open existing={['main.tex']} onClose={close} onCreate={create} />);
  const input = screen.getByLabelText('Nombre o ruta');
  for (const value of ['', '../secreto', '/tmp/a.tex', 'main.tex', 'a:b.tex']) {
    fireEvent.change(input, { target: { value } }); fireEvent.submit(view.container.querySelector('form')!); expect(create).not.toHaveBeenCalled();
  }
  fireEvent.change(input, { target: { value: 'capitulo/nuevo.tex' } }); fireEvent.submit(view.container.querySelector('form')!); expect(create).toHaveBeenCalledWith('capitulo/nuevo.tex'); expect(close).toHaveBeenCalled(); view.unmount();
  view = render(<RenameFileDialog path="main.tex" existing={['main.tex', 'otro.tex']} onClose={close} onRename={create} />);
  for (const value of ['', 'otro.tex', '../x']) { fireEvent.change(screen.getByLabelText('Ruta'), { target: { value } }); expect((screen.getByRole('button', { name: 'Guardar' }) as HTMLButtonElement).disabled).toBe(true); }
  fireEvent.change(screen.getByLabelText('Ruta'), { target: { value: 'nuevo.tex' } }); fireEvent.submit(view.container.querySelector('form')!); expect(create).toHaveBeenLastCalledWith('nuevo.tex');
});

it('la búsqueda navega con flechas, filtra y abre el resultado seleccionado', () => {
  const open = vi.fn(); const close = vi.fn(); render(<FileSearchDialog open files={files} onClose={close} onOpen={open} />);
  const input = screen.getByRole('combobox'); fireEvent.keyDown(input, { key: 'ArrowDown' }); fireEvent.keyDown(input, { key: 'ArrowUp' }); fireEvent.keyDown(input, { key: 'Enter' }); expect(open).toHaveBeenCalledWith('main.tex');
  fireEvent.change(input, { target: { value: 'mapa' } }); expect(screen.getByRole('option').querySelector('mark')!.textContent).toBe('mapa'); fireEvent.mouseEnter(screen.getByRole('option')); fireEvent.click(screen.getByRole('option')); expect(open).toHaveBeenLastCalledWith('figuras/mapa.png');
  fireEvent.change(input, { target: { value: 'noexiste' } }); expect(screen.getByText(/Ningún archivo coincide/)).toBeTruthy(); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.keyDown(input, { key: 'ArrowDown' });
});

it('ajustes permite motor y principal pero reserva el nombre al dueño', () => {
  const save = vi.fn(); const view = render(<SettingsDialog open onClose={vi.fn()} name="Tesis" isOwner mainFile="main.tex" engine="pdflatex" texFiles={['main.tex', 'otro.tex']} saving={false} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Nombre'), { target: { value: 'Nueva tesis' } }); fireEvent.change(screen.getByLabelText('Documento principal'), { target: { value: 'otro.tex' } }); fireEvent.click(screen.getByDisplayValue('xelatex')); fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
  expect(save).toHaveBeenCalledWith({ name: 'Nueva tesis', mainFile: 'otro.tex', engine: 'xelatex' }); view.unmount();
  render(<SettingsDialog open onClose={vi.fn()} name="Tesis" isOwner={false} mainFile="main.tex" engine="pdflatex" texFiles={['main.tex']} saving={false} onSave={save} />); expect((screen.getByLabelText('Nombre') as HTMLInputElement).disabled).toBe(true); fireEvent.click(screen.getByRole('button', { name: 'Guardar' })); expect(save).toHaveBeenLastCalledWith({ mainFile: 'main.tex', engine: 'pdflatex' });
});

it('el log distingue no compilado, sin artefacto, vencido y contenido descargable', async () => {
  let view = renderApp(<LogDialog open compiled={false} logUrl={null} onClose={vi.fn()} />); expect(screen.getByText('Todavía no compilaste este proyecto.')).toBeTruthy(); view.unmount();
  view = renderApp(<LogDialog open compiled logUrl={null} onClose={vi.fn()} />); expect(screen.getByText('Esta compilación no dejó log.')).toBeTruthy(); view.unmount();
  view = renderApp(<LogDialog open compiled logUrl="/api/log" onClose={vi.fn()} />); await screen.findByText('Log real de prueba'); fireEvent.click(screen.getByRole('button', { name: 'Descargar log' })); expect(mock.download).toHaveBeenCalledWith('/api/log', 'output.log'); view.unmount();
  for (const code of ['expired', 'unavailable']) { mock.fetchApi.mockRejectedValue(new ApiRequestError(404, code, 'No disponible')); view = renderApp(<LogDialog open compiled logUrl="/api/error" onClose={vi.fn()} />); await screen.findByText(code === 'expired' ? 'El log venció: volvé a compilar para verlo.' : 'No disponible'); view.unmount(); }
});

it('el árbol abre, pliega, descarga y limita acciones del lector; permite subir a una carpeta', () => {
  const callbacks = { onOpen: vi.fn(), onHide: vi.fn(), onSearch: vi.fn(), onNewFile: vi.fn(), onPickFiles: vi.fn(), onDropFiles: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onSetMain: vi.fn() };
  const props = { nodes: buildTree(files), activePath: 'main.tex', mainFile: 'main.tex', canEdit: true, uploading: false, fileUrl: (file: { id: string }) => '/api/' + file.id, ...callbacks };
  const view = render(<FileTree {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'capitulo' })); expect(screen.queryByText('intro.tex')).toBeNull(); fireEvent.click(screen.getByRole('button', { name: 'capitulo' }));
  fireEvent.click(screen.getByTitle('main.tex')); expect(callbacks.onOpen).toHaveBeenCalledWith('main.tex');
  fireEvent.click(screen.getByLabelText('Acciones de intro.tex')); fireEvent.click(screen.getByRole('menuitem', { name: 'Usar como principal' })); expect(callbacks.onSetMain).toHaveBeenCalledWith('capitulo/intro.tex');
  fireEvent.contextMenu(screen.getByText('intro.tex')); fireEvent.click(screen.getByRole('menuitem', { name: /Renombrar o mover/ })); expect(callbacks.onRename).toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Acciones de intro.tex')); fireEvent.click(screen.getByRole('menuitem', { name: /Borrar/ })); expect(callbacks.onDelete).toHaveBeenCalled();
  const nav = screen.getByRole('navigation'); const folder = screen.getByRole('button', { name: 'capitulo' }); const incoming = new File(['hola'], 'nuevo.tex');
  fireEvent.dragOver(folder, { dataTransfer: { types: ['Files'], files: [incoming] } }); fireEvent.drop(nav, { dataTransfer: { files: [incoming] } }); expect(callbacks.onDropFiles).toHaveBeenCalledWith('capitulo', [incoming]);
  for (const name of ['Nuevo archivo', 'Subir archivos', 'Ocultar archivos', /Buscar archivo/]) fireEvent.click(screen.getByRole('button', { name }));
  view.rerender(<FileTree {...props} canEdit={false} />); expect(screen.queryByRole('button', { name: 'Nuevo archivo' })).toBeNull();
  fireEvent.click(screen.getByLabelText('Acciones de main.tex')); expect(screen.queryByRole('menuitem', { name: /Borrar/ })).toBeNull(); fireEvent.click(screen.getByRole('menuitem', { name: 'Descargar' })); expect(mock.download).toHaveBeenCalledWith('/api/f1');
  view.rerender(<FileTree {...props} nodes={[]} uploading />); expect(screen.getByText('El proyecto no tiene archivos.')).toBeTruthy(); expect(screen.getByText('Subiendo…')).toBeTruthy();
});

it('los problemas filtran sin perder el índice original y enlazan a la línea correcta', () => {
  const diagnostics = [{ level: 'error' as const, file: 'capitulo/intro.tex', line: 2, message: 'Undefined control sequence. \\falla' }, { level: 'warning' as const, file: 'main.tex', line: null, message: 'Warning' }, { level: 'info' as const, file: null, line: null, message: 'Información' }];
  const selected = vi.fn(); const toggle = vi.fn(); const log = vi.fn();
  const props = { diagnostics, open: true, onToggle: toggle, selected: 0, onSelect: selected, cursor: { line: 2, column: 0 }, onShowLog: log };
  const view = render(<ProblemsPanel {...props} />); fireEvent.click(screen.getByRole('button', { name: /Undefined control/ })); expect(selected).toHaveBeenCalledWith(0, diagnostics[0]);
  for (const name of ['1 advertencia', '1 info', 'Todos 3']) fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'Ver log completo' })); expect(log).toHaveBeenCalled();
  view.rerender(<ProblemsPanel {...props} diagnostics={null} />); expect(screen.getByText('Todavía no compilaste este proyecto.')).toBeTruthy();
  view.rerender(<ProblemsPanel {...props} open={false} />); fireEvent.click(screen.getByRole('button', { name: /Problemas/ })); expect(toggle).toHaveBeenCalled();
  view.rerender(<ProblemsPanel {...props} diagnostics={[]} open={false} cursor={null} />); expect(screen.getByText('Sin problemas en la última compilación.')).toBeTruthy();
});

it('la vista previa de imágenes, los atajos y el arrastre respetan el permiso de edición', () => {
  const actions = { onOpen: vi.fn(), onHide: vi.fn(), onSearch: vi.fn(), onNewFile: vi.fn(), onPickFiles: vi.fn(), onDropFiles: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onSetMain: vi.fn() };
  const props = { nodes: buildTree(files), activePath: null, mainFile: 'main.tex', canEdit: true, uploading: false, fileUrl: () => '/api/imagen', ...actions };
  const view = render(<FileTree {...props} />); const image = screen.getByTitle('figuras/mapa.png');
  fireEvent.mouseEnter(image); expect(view.container.querySelector('img')!.getAttribute('src')).toBe('blob:imagen'); fireEvent.mouseLeave(image);
  mock.useObjectUrl.mockReturnValue(null); fireEvent.focus(image); expect(view.container.querySelector('img')).toBeNull(); fireEvent.blur(image);
  const text = screen.getByTitle('main.tex'); fireEvent.keyDown(text, { key: 'F2' }); fireEvent.keyDown(text, { key: 'Delete' }); expect(actions.onRename).toHaveBeenCalled(); expect(actions.onDelete).toHaveBeenCalled();
  const nav = screen.getByRole('navigation'); fireEvent.dragOver(nav, { dataTransfer: { types: ['Files'] } }); expect(screen.getByText('Soltá para subir a la raíz.')).toBeTruthy(); const leave = createEvent.dragLeave(nav); Object.defineProperty(leave, 'relatedTarget', { value: text }); fireEvent(nav, leave); expect(screen.getByText('Soltá para subir a la raíz.')).toBeTruthy(); fireEvent.dragLeave(nav, { relatedTarget: null });
  view.rerender(<FileTree {...props} canEdit={false} />); actions.onDelete.mockClear(); actions.onRename.mockClear(); fireEvent.keyDown(text, { key: 'Delete' }); fireEvent.keyDown(text, { key: 'F2' }); fireEvent.dragOver(nav, { dataTransfer: { types: ['text/plain'] } }); fireEvent.drop(nav, { dataTransfer: { files: [new File(['a'], 'a.tex')] } }); expect(actions.onDelete).not.toHaveBeenCalled(); expect(actions.onRename).not.toHaveBeenCalled(); expect(actions.onDropFiles).not.toHaveBeenCalled();
});
