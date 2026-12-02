// @vitest-environment jsdom
import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditorState, EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, expect, it, vi } from 'vitest';
import { applyFormat, LatexEditor, type FormatAction, type LatexEditorHandle } from '../src/features/editor/LatexEditor';
import { COLLABORATOR_COLORS } from '../src/lib/collaborator-colors';

afterEach(() => vi.restoreAllMocks());

it('las herramientas generan LaTeX válido y no modifican un documento de solo lectura', () => {
  for (const [action, expected] of [['bold', '\\textbf{hola}'], ['italic', '\\textit{hola}'], ['section', '\\section{hola}'], ['formula', '$hola$'], ['cite', '\\cite{hola}'], ['list', '\\begin{itemize}'], ['figure', '\\includegraphics']] as const) {
    let state = EditorState.create({ doc: 'hola', selection: EditorSelection.range(0, 4) });
    const view = { get state() { return state; }, dispatch: (spec: Parameters<EditorState['update']>[0]) => { state = state.update(spec).state; }, focus: vi.fn() } as unknown as EditorView;
    expect(applyFormat(view, action)).toBe(true); expect(state.doc.toString()).toContain(expected);
  }
  let state = EditorState.create({ doc: '', extensions: [EditorState.readOnly.of(true)] });
  const view = { get state() { return state; }, dispatch: (spec: Parameters<EditorState['update']>[0]) => { state = state.update(spec).state; }, focus: vi.fn() } as unknown as EditorView;
  expect(applyFormat(view, 'bold')).toBe(false);
  state = EditorState.create({ doc: '   ' }); applyFormat(view, 'list'); expect(state.doc.toString()).toContain('\\item');
});

it('el editor real guarda en Yjs, aplica permisos, marca errores y muestra presencia remota sin HTML', async () => {
  Range.prototype.getBoundingClientRect = () => new DOMRect(); Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const doc = new Y.Doc(); const text = new Y.Text('hola\n\\falla\nfinal'); doc.getMap('files').set('f1', text);
  const awareness = new Awareness(doc); awareness.setLocalState({ user: { id: 'local' } });
  const cursor = vi.fn(); const ref = createRef<LatexEditorHandle>();
  const props = { ref, text, awareness, readOnly: false, errors: new Map([[2, '\\falla'], [3, undefined], [100, 'fuera']]), jump: null, onCursor: cursor, label: 'Código de main.tex' };
  const rendered = render(<LatexEditor {...props} />);
  const view = EditorView.findFromDOM(rendered.container.querySelector('.cm-editor')!)!;
  expect(screen.getByLabelText('Código de main.tex')).toBeTruthy();
  act(() => view.dispatch({ changes: { from: 0, insert: 'nuevo ' }, selection: { anchor: 6 } })); expect(text.toString()).toContain('nuevo hola'); expect(cursor).toHaveBeenCalled();
  act(() => ref.current!.focus()); fireEvent.keyDown(view.contentDOM, { key: 'b', ctrlKey: true }); fireEvent.keyDown(view.contentDOM, { key: 'i', ctrlKey: true });
  act(() => ref.current!.format('bold')); expect(text.toString()).toContain('\\textbf{}');
  rendered.rerender(<LatexEditor {...props} jump={{ line: 2, key: 1 }} />); expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from);
  expect(rendered.container.querySelector('.cm-error-token')?.textContent).toBe('\\falla');
  const remoteCursor = { anchor: Y.createRelativePositionFromTypeIndex(text, 0), head: Y.createRelativePositionFromTypeIndex(text, 4) };
  await act(async () => { awareness.getStates().set(999, { user: { name: '<Luis>', color: COLLABORATOR_COLORS[1] }, cursor: remoteCursor }); awareness.emit('change', [{ added: [999], updated: [], removed: [] }, 'test']); });
  await waitFor(() => expect(rendered.container.querySelector('.cm-ySelectionInfo')?.textContent).toBe('<Luis>')); expect(rendered.container.querySelector('luis')).toBeNull();
  act(() => { view.focus(); view.dispatch({ selection: { anchor: 1 } }); });
  rendered.rerender(<LatexEditor {...props} readOnly jump={{ line: 999, key: 2 }} />); expect(view.state.readOnly).toBe(true); const before = text.toString(); act(() => ref.current!.format('italic' as FormatAction)); expect(text.toString()).toBe(before);
  rendered.unmount(); awareness.destroy(); doc.destroy();
});

it('el editor descarta presencia inválida y actualiza cursores invertidos sin insertar HTML', async () => {
  Range.prototype.getBoundingClientRect = () => new DOMRect(); Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  const meta = document.createElement('meta'); meta.name = 'csp-nonce'; meta.content = 'nonce-de-prueba'; document.head.append(meta);
  const doc = new Y.Doc(); const text = doc.getText('texto'); text.insert(0, 'hola'); const awareness = new Awareness(doc); awareness.setLocalState(null);
  const view = render(<LatexEditor text={text} awareness={awareness} readOnly={false} errors={new Map()} jump={null} onCursor={vi.fn()} label="Texto compartido" />);
  const cursor = (anchor: number, head: number) => ({ anchor: Y.createRelativePositionFromTypeIndex(text, anchor), head: Y.createRelativePositionFromTypeIndex(text, head) });
  await act(async () => {
    awareness.getStates().set(20, { cursor: cursor(3, 1) }); awareness.getStates().set(21, { cursor: null });
    awareness.emit('change', [{ added: [20, 21], updated: [], removed: [] }, 'test']);
    awareness.emit('change', [{ added: [], updated: [20], removed: [] }, 'test']);
  });
  expect(view.container.querySelector('.cm-ySelectionInfo')?.textContent).toBe('Colaborador');
  await act(async () => { awareness.getStates().set(20, { cursor: cursor(2, 2), user: { name: 'Otro', color: 'CSS inválido' } }); awareness.emit('change', [{ added: [], updated: [20], removed: [] }, 'test']); });
  expect(view.container.querySelector('.cm-ySelectionInfo')?.textContent).toBe('Otro');
  await act(async () => { awareness.emit('change', [{ added: [], updated: [20], removed: [] }, 'test']); view.unmount(); });
  awareness.destroy(); doc.destroy(); meta.remove();
});
