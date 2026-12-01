// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PdfPane } from '../src/features/editor/PdfPane';
import { usePdfDocument } from '../src/features/editor/PdfView';
import type { CompileResult } from '../src/features/editor/compile';
import { ApiRequestError } from '../src/lib/api';

const mock = vi.hoisted(() => ({ fetch: vi.fn(), getDocument: vi.fn(), destroy: vi.fn(), cancel: vi.fn() }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), fetchApi: mock.fetch }));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: mock.getDocument }));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));
class Resize {
  constructor(private callback: () => void) {}
  observe() { this.callback(); } disconnect() {}
}
class Intersect {
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() { this.callback([{ isIntersecting: true }]); } disconnect() {}
}
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('ResizeObserver', Resize); vi.stubGlobal('IntersectionObserver', Intersect);
  mock.fetch.mockImplementation(async () => new Response('%PDF-prueba'));
  mock.getDocument.mockImplementation(() => ({ destroy: mock.destroy, promise: Promise.resolve({ numPages: 2, getPage: async () => ({ getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render: () => ({ promise: Promise.resolve(), cancel: mock.cancel }) }) }) }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(832);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(632);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('aria-label')?.startsWith('Página 2') ? 816 : 0; });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollTo = function (options) { if (typeof options === 'object') this.scrollTop = options.top ?? 0; };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('abre el PDF sin XFA, conserva el anterior hasta reemplazarlo y libera los workers', async () => {
  const hook = renderHook(({ url }) => usePdfDocument(url), { initialProps: { url: '/api/pdf1' as string | null } });
  await waitFor(() => expect(hook.result.current.loaded?.sizes).toHaveLength(2)); expect(mock.getDocument).toHaveBeenCalledWith(expect.objectContaining({ enableXfa: false }));
  hook.rerender({ url: '/api/pdf2' }); await waitFor(() => expect(hook.result.current.loaded?.url).toBe('/api/pdf2'));
  await waitFor(() => expect(mock.destroy).toHaveBeenCalled()); hook.rerender({ url: null }); hook.unmount(); expect(mock.destroy).toHaveBeenCalledTimes(2);
});

it.each(['expired', 'network_error', 'no-api'])('explica un fallo de PDF: %s', async (code) => {
  mock.fetch.mockRejectedValue(code === 'no-api' ? new Error('parser') : new ApiRequestError(404, code, 'No disponible'));
  const hook = renderHook(() => usePdfDocument('/api/pdf'));
  await waitFor(() => expect(hook.result.current.error).toBeTruthy());
  expect(hook.result.current.error).toBe(code === 'expired' ? 'El PDF venció: volvé a compilar para verlo.' : code === 'no-api' ? 'No pudimos abrir el PDF.' : 'No disponible');
});

it('una carga cancelada destruye su tarea sin reemplazar el PDF vigente', async () => {
  let resolve!: (doc: unknown) => void;
  mock.getDocument.mockReturnValue({ destroy: mock.destroy, promise: new Promise((done) => { resolve = done; }) });
  const hook = renderHook(() => usePdfDocument('/api/pdf')); await waitFor(() => expect(mock.getDocument).toHaveBeenCalled()); hook.unmount();
  await act(async () => resolve({ numPages: 0 })); expect(mock.destroy).toHaveBeenCalled();
});

const base = () => ({ phase: 'idle' as const, seconds: 0, result: null, pdfUrl: null as string | null, engine: 'pdflatex' as const, canChangeEngine: true, highlight: null, canSync: true, message: null as string | null, onCompile: vi.fn(), onEngine: vi.fn(), onHide: vi.fn(), onShowProblems: vi.fn(), onShowLog: vi.fn(), onDownload: vi.fn(), onPoint: vi.fn() });

it('el visor navega páginas, cambia zoom y motor y vincula el clic con el código', async () => {
  const props = { ...base(), pdfUrl: '/api/pdf', message: 'Línea localizada' }; const view = render(<PdfPane {...props} />);
  await screen.findByRole('img', { name: 'Página 1 de 2' }); await waitFor(() => expect(view.container.querySelectorAll('canvas')).toHaveLength(2));
  fireEvent.click(screen.getByLabelText('Página siguiente')); expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Alejar')); fireEvent.click(screen.getByLabelText('Acercar')); fireEvent.click(screen.getByRole('button', { name: 'Página' })); fireEvent.click(screen.getByRole('button', { name: 'Ancho' }));
  fireEvent.click(screen.getByRole('button', { name: /Cambiar motor/ })); fireEvent.click(screen.getByRole('menuitemradio', { name: 'XeLaTeX' })); expect(props.onEngine).toHaveBeenCalledWith('xelatex');
  for (const label of ['Descargar PDF', 'Ver log completo', 'Ocultar PDF']) fireEvent.click(screen.getByLabelText(label));
  fireEvent.click(screen.getByRole('button', { name: /Compilar/ })); expect(props.onCompile).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('img', { name: 'Página 1 de 2' }), { clientX: 20, clientY: 30 }); expect(props.onPoint).toHaveBeenCalledWith(1, expect.any(Number), expect.any(Number));
  const viewport = view.container.querySelector('.overflow-auto')!; fireEvent.scroll(viewport, { target: { scrollTop: 900 } }); expect(screen.getByText('2 / 2')).toBeTruthy(); fireEvent.click(screen.getByLabelText('Página anterior'));
});

it.each(['queued', 'running', 'busy'] as const)('el panel deshabilita compilar durante %s', (phase) => {
  render(<PdfPane {...base()} phase={phase} seconds={5} canChangeEngine={false} />);
  expect((screen.getByRole('button', { name: phase === 'queued' ? 'En cola…' : phase === 'running' ? 'Compilando…' : 'Reintentá en 5 s' }) as HTMLButtonElement).disabled).toBe(true);
});

it.each([
  { status: 'success', hasPdf: true, errorCount: 0 }, { status: 'error', hasPdf: false, errorCount: 2 },
  { status: 'error', hasPdf: false, errorCount: 0 }, { status: 'timeout', hasPdf: false, errorCount: 1 },
  { status: 'failed', hasPdf: false, errorCount: 0 }, { status: 'error', hasPdf: false, errorCount: 0, pdfTooLarge: true },
] as const)('explica el resultado $status sin perder las acciones apropiadas', async (result) => {
  const props = base(); render(<PdfPane {...props} result={{ durationMs: 3000, pdfTooLarge: false, ...result } as CompileResult} />);
  if (result.status === 'success') expect(screen.getByText(/Listo/)).toBeTruthy();
  else expect(screen.getAllByText(/PDF|compilar|compilación/i).length).toBeGreaterThan(0);
  for (const button of screen.queryAllByRole('button', { name: /Ver problemas|Ver log$/ })) fireEvent.click(button);
});

it('marca SyncTeX, conserva el PDF atenuado tras un fallo y deshabilita la navegación al código', async () => {
  const props = { ...base(), pdfUrl: '/api/pdf', highlight: { key: 1, rects: [{ page: 1, x: 10, y: 20, width: 30, height: 8 }] } };
  const view = render(<PdfPane {...props} />); await screen.findByRole('img', { name: 'Página 1 de 2' });
  await waitFor(() => expect(view.container.querySelector('.outline-2')).not.toBeNull());
  view.rerender(<PdfPane {...props} canSync={false} result={{ status: 'failed', hasPdf: false, errorCount: 0, durationMs: 0, pdfTooLarge: false }} />);
  fireEvent.click(screen.getByRole('img', { name: 'Página 1 de 2' })); expect(props.onPoint).not.toHaveBeenCalled(); expect(view.container.querySelector('.opacity-\\[0\\.42\\]')).not.toBeNull();
  for (let index = 0; index < 12; index++) fireEvent.click(screen.getByLabelText('Alejar')); expect((screen.getByLabelText('Alejar') as HTMLButtonElement).disabled).toBe(true);
  for (let index = 0; index < 20; index++) fireEvent.click(screen.getByLabelText('Acercar')); expect((screen.getByLabelText('Acercar') as HTMLButtonElement).disabled).toBe(true);
});

it('el panel explica una descarga fallida y no confunde un PDF pendiente con uno inexistente', async () => {
  mock.fetch.mockRejectedValue(new Error('red')); const view = render(<PdfPane {...base()} pdfUrl="/api/pdf" />);
  expect(await screen.findByText('No se pudo mostrar el PDF')).toBeTruthy(); view.unmount();
  mock.fetch.mockReturnValue(new Promise(() => {})); render(<PdfPane {...base()} pdfUrl="/api/pendiente" />); expect(screen.getByText('Abriendo el PDF…')).toBeTruthy();
});
