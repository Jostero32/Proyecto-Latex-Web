// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import type { ComponentProps } from 'react';
import type { ProjectFile, ProjectSummary } from '@latexweb/shared';
import { EditorPage } from '../src/features/editor/EditorPage';
import type { UseCollab } from '../src/features/editor/collab';
import type { CompileHooks, useCompile } from '../src/features/editor/compile';
import type { PdfPane } from '../src/features/editor/PdfPane';
import { ApiRequestError } from '../src/lib/api';
import { files, project, renderAuthenticated } from './support';

const state = vi.hoisted(() => ({ api: vi.fn(), download: vi.fn(), fetchApi: vi.fn(), collab: null as UseCollab | null, compiler: null as ReturnType<typeof useCompile> | null, hooks: null as CompileHooks | null, notice: null as ((message: string) => void) | null, forward: vi.fn(), inverse: vi.fn(), format: vi.fn(), preview: 'blob:imagen' as string | null, fail: '', projectError: '', project: null as ProjectSummary | null, files: [] as ProjectFile[] }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: state.api, download: state.download, fetchApi: state.fetchApi, useObjectUrl: () => state.preview }));
vi.mock('../src/features/editor/collab', () => ({ useCollab: (_id: string, _user: unknown, notice: (message: string) => void) => { state.notice = notice; return state.collab; } }));
vi.mock('../src/features/editor/compile', () => ({ useCompile: (_id: string, hooks: CompileHooks) => { state.hooks = hooks; return state.compiler; } }));
vi.mock('../src/features/editor/synctex', () => ({ loadSynctex: async () => 'sync', parseSynctex: () => ({}), forwardSearch: state.forward, inverseSearch: state.inverse }));
vi.mock('../src/features/editor/LatexEditor', async () => {
  const React = await import('react');
  return { LatexEditor: React.forwardRef(function Editor(props: { label: string; text: Y.Text; onCursor: (point: { line: number; column: number }) => void }, ref) {
    React.useImperativeHandle(ref, () => ({ format: state.format, focus: vi.fn() }));
    return <textarea aria-label={props.label} defaultValue={props.text.toString()} onFocus={() => props.onCursor({ line: 1, column: 0 })} />;
  }) };
});
vi.mock('../src/features/editor/PdfPane', () => ({ ENGINE_LABELS: { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }, PdfPane: (props: ComponentProps<typeof PdfPane>) => <section aria-label="PDF">
  <button onClick={props.onCompile}>Compilar</button><button onClick={props.onHide}>Ocultar PDF</button><button onClick={props.onShowProblems}>Abrir problemas</button><button onClick={props.onShowLog}>Abrir log</button><button onClick={props.onDownload}>Descargar PDF</button><button onClick={() => props.onEngine('xelatex')}>Usar XeLaTeX</button><button onClick={() => props.onPoint(1, 10, 20)}>Ir al código</button><output>{props.message}</output>
  </section> }));

beforeEach(() => {
  vi.clearAllMocks(); state.fail = ''; state.projectError = ''; state.preview = 'blob:imagen'; state.project = { ...project }; state.files = files.map((file) => ({ ...file }));
  const doc = new Y.Doc(); for (const file of files.filter((file) => file.kind === 'text')) doc.getMap('files').set(file.id, new Y.Text('Texto de prueba'));
  const awareness = new Awareness(doc);
  state.collab = { doc, awareness, status: 'connected', synced: true, unsynced: 0, readOnly: false, notice: null, denied: false, peers: [], filesVersion: 0, setFile: vi.fn(), whenSaved: vi.fn(async () => {}), dismissNotice: vi.fn() };
  state.compiler = { phase: 'idle', seconds: 0, compilation: null, result: null, pdf: null, compile: vi.fn(async () => {}) };
  state.fetchApi.mockImplementation(async () => new Response('synctex')); state.forward.mockReturnValue([]); state.inverse.mockReturnValue(null);
  state.api.mockImplementation(async (path: string, options?: { method?: string; json?: { name?: string; path?: string }; form?: { filename: string }[] }) => {
    if (path === '/auth/providers') return { google: false };
    if (state.fail && options?.method) throw new ApiRequestError(400, state.fail, 'Cambio rechazado');
    if (path === '/projects/p1') {
      if (state.projectError) throw new ApiRequestError(404, state.projectError, 'No disponible');
      if (options?.method === 'PATCH') state.project = { ...state.project!, ...options.json };
      return { project: state.project };
    }
    if (path === '/projects/p1/files') {
      if (options?.method === 'POST') for (const part of options.form ?? []) {
        const file: ProjectFile = { ...files[0]!, id: 'nuevo' + state.files.length, path: part.filename };
        state.files = [...state.files, file]; doc.getMap('files').set(file.id, new Y.Text(''));
      }
      return { files: state.files };
    }
    if (path.startsWith('/projects/p1/files/')) {
      const id = path.split('/').at(-1)!;
      if (options?.method === 'PATCH') state.files = state.files.map((file) => file.id === id ? { ...file, path: options.json!.path! } : file);
      if (options?.method === 'DELETE') state.files = state.files.filter((file) => file.id !== id);
      return { file: state.files.find((file) => file.id === id) };
    }
    return { members: [], links: [] };
  });
});
afterEach(() => { state.collab?.awareness?.destroy(); state.collab?.doc?.destroy(); });

it('coordina apertura, pestañas, formato, paneles y atajos con el estado colaborativo', async () => {
  renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  fireEvent.focus(screen.getByLabelText('Código de main.tex')); fireEvent.click(screen.getByLabelText(/Negrita/)); expect(state.format).toHaveBeenCalledWith('bold');
  fireEvent.click(screen.getByTitle('capitulo/intro.tex')); await screen.findByLabelText('Código de capitulo/intro.tex'); fireEvent.click(screen.getByRole('tab', { name: 'main.tex' })); fireEvent.click(screen.getByLabelText('Cerrar intro.tex'));
  fireEvent.click(screen.getByLabelText('Ocultar archivos')); fireEvent.click(screen.getByLabelText('Mostrar archivos')); fireEvent.click(screen.getByRole('button', { name: 'Ocultar PDF' })); fireEvent.click(screen.getByLabelText('Compilar (Ctrl+S)')); expect(state.compiler!.compile).toHaveBeenCalled(); fireEvent.click(screen.getByLabelText('Mostrar PDF'));
  fireEvent.keyDown(window, { key: 's', ctrlKey: true }); fireEvent.keyDown(window, { key: 'Enter', metaKey: true }); expect(state.compiler!.compile).toHaveBeenCalledTimes(3);
  fireEvent.keyDown(window, { key: 'p', ctrlKey: true }); expect(screen.getByRole('dialog', { name: 'Buscar archivo' })).toBeTruthy(); fireEvent.click(within(screen.getByRole('dialog', { name: 'Buscar archivo' })).getByLabelText('Cerrar'));
  fireEvent.click(screen.getByLabelText('Ver en el PDF')); expect(screen.getByText('Compilá primero para ver la línea en el PDF.')).toBeTruthy();
  await state.hooks!.beforeCompile(); expect(state.collab!.whenSaved).toHaveBeenCalledWith(3000);
  act(() => { state.notice!('files-changed'); state.notice!('project-changed'); });
});

it('crea, renombra y borra documentos actualizando pestañas y el árbol', async () => {
  renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  fireEvent.click(screen.getByLabelText('Nuevo archivo')); const newDialog = screen.getByRole('dialog', { name: 'Nuevo archivo' }); fireEvent.change(within(newDialog).getByLabelText('Nombre o ruta'), { target: { value: 'nuevo.tex' } }); fireEvent.submit(newDialog.querySelector('form')!);
  await screen.findByLabelText('Código de nuevo.tex'); fireEvent.click(screen.getByLabelText('Acciones de nuevo.tex')); fireEvent.click(screen.getByRole('menuitem', { name: /Renombrar o mover/ }));
  const rename = screen.getByRole('dialog', { name: 'Renombrar o mover' }); fireEvent.change(within(rename).getByLabelText('Ruta'), { target: { value: 'revisado.tex' } }); fireEvent.submit(rename.querySelector('form')!); await screen.findByLabelText('Código de revisado.tex');
  fireEvent.click(screen.getByLabelText('Acciones de revisado.tex')); fireEvent.click(screen.getByRole('menuitem', { name: /Borrar/ })); const remove = screen.getByRole('dialog', { name: '¿Borrar revisado.tex?' }); fireEvent.click(within(remove).getByRole('button', { name: 'Borrar archivo' })); await waitFor(() => expect(screen.queryByRole('tab', { name: 'revisado.tex' })).toBeNull());
});

it('muestra binarios, permite descargas y subidas y guarda ajustes del proyecto', async () => {
  const view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  fireEvent.click(screen.getByTitle('figuras/mapa.png')); expect(screen.getByRole('img', { name: 'mapa.png' })).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: 'Descargar' })); expect(state.download).toHaveBeenCalled();
  fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [new File(['texto'], 'subido.tex')] } }); await screen.findByTitle('subido.tex');
  fireEvent.click(screen.getByLabelText('Menú del proyecto')); fireEvent.click(screen.getByRole('menuitem', { name: 'Ajustes del proyecto' })); const settings = screen.getByRole('dialog', { name: 'Ajustes del proyecto' }); fireEvent.click(within(settings).getByRole('button', { name: 'Guardar' })); await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ajustes del proyecto' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Usar XeLaTeX' })); await waitFor(() => expect(state.api).toHaveBeenCalledWith('/projects/p1', { method: 'PATCH', json: { engine: 'xelatex' } }));
});

it.each(['path_conflict', 'file_too_large', 'project_too_large', 'too_many_files', 'invalid_main_file', 'otro'])('explica el cambio rechazado %s y permite cerrar el aviso', async (code) => {
  state.fail = code; renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex'); fireEvent.click(screen.getByRole('button', { name: 'Usar XeLaTeX' })); await screen.findByText('No se pudo hacer el cambio'); fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Cerrar' })); expect(screen.queryByText('No se pudo hacer el cambio')).toBeNull();
});

it.each(['permisos', 'doc-grande', 'desconectado', 'denegado', 'conectando'] as const)('respeta el estado de colaboración %s', async (mode) => {
  if (mode === 'permisos') { state.collab!.notice = 'permisos'; state.project!.role = 'viewer'; }
  if (mode === 'doc-grande') state.collab!.notice = 'doc-grande';
  if (mode === 'desconectado') state.collab!.status = 'disconnected';
  if (mode === 'denegado') state.collab!.denied = true;
  if (mode === 'conectando') { state.collab!.synced = false; state.collab!.status = 'connecting'; }
  renderAuthenticated(<EditorPage />, '/proyectos/p1');
  await screen.findByText(mode === 'denegado' ? 'Ya no tenés acceso a este proyecto' : mode === 'permisos' ? 'Tus permisos cambiaron' : mode === 'doc-grande' ? 'El documento llegó al tamaño máximo (10 MB)' : mode === 'desconectado' ? 'Sin conexión' : 'Sincronizando…');
  if (mode === 'permisos') { expect(screen.queryByLabelText('Nuevo archivo')).toBeNull(); fireEvent.click(screen.getByRole('button', { name: 'Entendido' })); expect(state.collab!.dismissNotice).toHaveBeenCalled(); }
});

it('sin acceso no muestra documentos y permite reintentar fallos del servicio', async () => {
  state.projectError = 'not_found'; const view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByText('Este proyecto no existe o no tenés acceso'); expect(screen.queryByLabelText('Código de main.tex')).toBeNull(); view.unmount();
  state.projectError = 'unavailable'; renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByText('No disponible'); fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
});

it('usa SyncTeX para ir del PDF al documento y señala líneas sin correspondencia', async () => {
  state.compiler!.pdf = { compilationId: 'c1', url: '/api/pdf', synctexUrl: '/api/synctex', mainFile: 'main.tex' };
  state.inverse.mockReturnValue({ path: 'capitulo/intro.tex', line: 2 });
  renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex'); await waitFor(() => expect(state.fetchApi).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Ir al código' })); await screen.findByLabelText('Código de capitulo/intro.tex');
  fireEvent.click(screen.getByLabelText('Ver en el PDF')); expect(screen.getByText('Esa parte del código no aparece en el PDF.')).toBeTruthy();
  state.forward.mockReturnValue([{ page: 1, x: 10, y: 20, width: 30, height: 5 }]); fireEvent.click(screen.getByLabelText('Ver en el PDF'));
  state.inverse.mockReturnValue(null); fireEvent.click(screen.getByRole('button', { name: 'Ir al código' })); expect(screen.getByText('No encontramos el código de esa parte del PDF.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Descargar PDF' })); expect(state.download).toHaveBeenCalledWith('/api/pdf', 'Tesis.pdf');
});

it('controla archivos vacíos, ausentes del documento compartido y binarios sin vista previa', async () => {
  state.files = []; let view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByText('Abrí un archivo del árbol para verlo acá.'); view.unmount();
  state.files = [{ ...files[0]! }]; state.collab!.doc!.getMap('files').clear(); view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByText('No encontramos el texto de este archivo'); view.unmount();
  state.files = [{ ...files[0]!, kind: 'binary', path: 'main.tex' }]; view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByText(/Vista previa no disponible/); view.unmount();
  state.files = [{ ...files[0]!, kind: 'binary', path: 'main.png' }]; state.project!.mainFile = 'main.png'; state.preview = null;
  renderAuthenticated(<EditorPage />, '/proyectos/p1'); expect(await screen.findByLabelText('Cargando la imagen')).toBeTruthy();
});

it.each(['sin-synctex', 'expired', 'unavailable', 'cargando'])('explica por qué SyncTeX aún no está disponible: %s', async (mode) => {
  state.compiler!.pdf = { compilationId: 'c1', url: '/api/pdf', synctexUrl: mode === 'sin-synctex' ? null : '/api/synctex', mainFile: 'main.tex' };
  if (mode === 'cargando') state.fetchApi.mockReturnValue(new Promise(() => {}));
  else if (mode !== 'sin-synctex') state.fetchApi.mockRejectedValue(new ApiRequestError(410, mode, 'No disponible'));
  const view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  if (mode !== 'sin-synctex' && mode !== 'cargando') {
    await waitFor(() => expect(view.client.getQueryState(['synctex', '/api/synctex'])!.status).toBe('error'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  fireEvent.click(screen.getByLabelText('Ver en el PDF'));
  expect(screen.getByText(mode === 'sin-synctex' ? 'Esta compilación no permite ubicar líneas en el PDF.' : mode === 'expired' ? 'La compilación venció: volvé a compilar.' : mode === 'cargando' ? 'Un momento: todavía estamos leyendo el PDF.' : 'No pudimos leer la ubicación del PDF.')).toBeTruthy();
});

it('coordina presencia, diagnósticos, tamaño de paneles y cierre de pestañas', async () => {
  state.collab!.peers = Array.from({ length: 5 }, (_, index) => ({ userId: 'otro' + index, name: null, email: `otro${index}@example.com`, color: '#123456', fileId: index ? null : 'f2' }));
  state.compiler!.compilation = { id: 'c1', projectId: 'p1', engine: 'pdflatex', mainFile: 'main.tex', status: 'error', createdAt: project.createdAt, diagnostics: [{ level: 'error', file: 'main.tex', line: 1, message: 'Undefined control sequence \\falla' }] };
  renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  for (const label of ['Ancho del árbol de archivos', 'Ancho del PDF']) fireEvent.keyDown(screen.getByRole('slider', { name: label }), { key: 'ArrowRight' });
  act(() => state.hooks!.onFinish(state.compiler!.compilation!)); fireEvent.click(screen.getByRole('button', { name: /Undefined control sequence/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Abrir log' })); const log = screen.getByRole('dialog', { name: 'Log completo' }); fireEvent.click(within(log).getByLabelText('Cerrar'));
  fireEvent.click(screen.getByRole('button', { name: 'Compartir' })); fireEvent.click(within(screen.getByRole('dialog', { name: 'Compartir' })).getByLabelText('Cerrar'));
  fireEvent.click(screen.getByLabelText('Cerrar main.tex')); expect(screen.getByText('Abrí un archivo del árbol para verlo acá.')).toBeTruthy();
});

it('cierra ajustes, sube a la carpeta seleccionada y borra un proyecto solo tras confirmar', async () => {
  const view = renderAuthenticated(<EditorPage />, '/proyectos/p1'); await screen.findByLabelText('Código de main.tex');
  const input = view.container.querySelector<HTMLInputElement>('input[type=file]')!; const pick = vi.spyOn(input, 'click'); fireEvent.click(screen.getByLabelText('Subir archivos')); expect(pick).toHaveBeenCalled();
  const folder = screen.getByRole('button', { name: 'capitulo' }); const incoming = new File(['texto'], 'drop.tex'); fireEvent.dragOver(folder, { dataTransfer: { types: ['Files'], files: [incoming] } }); fireEvent.drop(screen.getByRole('navigation'), { dataTransfer: { files: [incoming] } }); await screen.findByTitle('capitulo/drop.tex');
  fireEvent.click(screen.getByLabelText('Acciones de intro.tex')); fireEvent.click(screen.getByRole('menuitem', { name: 'Usar como principal' })); await waitFor(() => expect(state.api).toHaveBeenCalledWith('/projects/p1', { method: 'PATCH', json: { mainFile: 'capitulo/intro.tex' } }));
  fireEvent.click(screen.getByLabelText('Menú del proyecto')); fireEvent.click(screen.getByRole('menuitem', { name: 'Descargar como zip' })); expect(state.download).toHaveBeenCalledWith('/api/projects/p1/export');
  fireEvent.click(screen.getByLabelText('Menú del proyecto')); fireEvent.click(screen.getByRole('menuitem', { name: 'Ajustes del proyecto' })); fireEvent.click(within(screen.getByRole('dialog', { name: 'Ajustes del proyecto' })).getByRole('button', { name: 'Cancelar' }));
  fireEvent.click(screen.getByLabelText('Menú del proyecto')); fireEvent.click(screen.getByRole('menuitem', { name: 'Borrar proyecto…' })); const confirm = screen.getByRole('dialog', { name: '¿Borrar el proyecto?' }); fireEvent.change(within(confirm).getByLabelText('Escribí el nombre para confirmar'), { target: { value: 'Tesis' } }); fireEvent.click(within(confirm).getByRole('button', { name: 'Borrar proyecto' })); await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/'));
});
