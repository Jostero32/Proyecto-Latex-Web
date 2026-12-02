// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { Menu } from '../src/components/Menu';
import { PanelResizer } from '../src/components/PanelResizer';
import { TopBar } from '../src/features/editor/TopBar';

// Estas pruebas ejercitan controles del editor, sin abrir una sesión ni hacer peticiones de red.
vi.mock('../src/components/AccountMenu', () => ({ AccountMenu: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;

async function mount(content: ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(content));
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  root = undefined;
});

it('el menú admite flechas y Escape devuelve el foco al botón que lo abrió', async () => {
  const selected = vi.fn();
  const container = await mount(<Menu items={[{ label: 'Primero' }, { label: 'Segundo', onSelect: selected }]}
    trigger={(props) => <button {...props}>Abrir</button>} />);
  const trigger = container.querySelector('button')!;
  await act(async () => trigger.click());
  const options = container.querySelectorAll<HTMLButtonElement>('[role=menuitem]');
  expect(document.activeElement).toBe(options[0]);
  expect(container.querySelector<HTMLElement>('[role=menu]')!.tabIndex).toBe(-1);
  await act(async () => options[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  expect(document.activeElement).toBe(options[1]);
  await act(async () => options[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(container.querySelector('[role=menu]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await act(async () => trigger.click());
  await act(async () => container.querySelectorAll<HTMLButtonElement>('[role=menuitem]')[1]!.click());
  expect(selected).toHaveBeenCalledOnce();
});

it('renombrar enfoca el campo solo al abrirlo y conserva el nombre al guardar', async () => {
  const renamed = vi.fn();
  const container = await mount(<MemoryRouter><TopBar name="Tesis" role="owner" connection="guardado" presence={[]}
    onRename={renamed} onShare={vi.fn()} onSettings={vi.fn()} onDelete={vi.fn()} onDownload={vi.fn()} /></MemoryRouter>);
  await act(async () => container.querySelector<HTMLButtonElement>('[title="Renombrar proyecto"]')!.click());
  const input = container.querySelector<HTMLInputElement>('[aria-label="Nombre del proyecto"]')!;
  expect(document.activeElement).toBe(input);
  expect(input.hasAttribute('autofocus')).toBe(false);
  await act(async () => input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(renamed).toHaveBeenCalledWith('Tesis');
  expect(container.querySelector('input[name=name]')).toBeNull();
});

it.each([false, true])('el ancho respeta teclado, límites y arrastre; panel derecho: %s', async (invert) => {
  const changed = vi.fn();
  const container = await mount(<PanelResizer label="Ancho" value={250} min={180} max={420} invert={invert} onChange={changed} />);
  const slider = container.querySelector<HTMLElement>('[role=slider]')!;
  expect(slider.tabIndex).toBe(0);
  const capture = vi.fn();
  Object.defineProperty(slider, 'setPointerCapture', { value: capture });
  for (const [key, expected] of [['ArrowRight', 266], ['ArrowLeft', 234], ['Home', 180], ['End', 420]] as const) {
    await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    expect(changed).toHaveBeenLastCalledWith(expected);
  }
  changed.mockClear();
  await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
  expect(changed).not.toHaveBeenCalled();
  const pointer = async (type: string, clientX: number) => {
    await act(async () => slider.dispatchEvent(new PointerEvent(type, { clientX, pointerId: 1, bubbles: true })));
  };
  await pointer('pointermove', 200);
  expect(changed).not.toHaveBeenCalled();
  await pointer('pointerdown', 100);
  expect(capture).toHaveBeenCalledWith(1);
  await pointer('pointermove', 120);
  expect(changed).toHaveBeenLastCalledWith(invert ? 230 : 270);
  await pointer('pointermove', 1000);
  expect(changed).toHaveBeenLastCalledWith(invert ? 180 : 420);
  await pointer('pointerup', 1000);
  changed.mockClear();
  await pointer('pointermove', 300);
  expect(changed).not.toHaveBeenCalled();
});

it('el menú contextual conserva el foco, recorre hacia atrás y se cierra al desplazar fuera', async () => {
  const container = await mount(<Menu align="left" items={[{ label: 'Primero' }, { label: 'Segundo' }]} trigger={(props) => <button {...props}>Abrir</button>} />);
  const open = container.querySelector('button')!; await act(async () => open.click());
  const list = container.querySelector<HTMLElement>('[role=menu]')!;
  await act(async () => list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  expect(document.activeElement?.textContent).toBe('Segundo');
  await act(async () => list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))); expect(container.querySelector('[role=menu]')).not.toBeNull();
  await act(async () => list.dispatchEvent(new Event('scroll', { bubbles: true }))); expect(container.querySelector('[role=menu]')).not.toBeNull();
  await act(async () => window.dispatchEvent(new Event('resize'))); expect(container.querySelector('[role=menu]')).toBeNull();
  await act(async () => open.click()); await act(async () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))); expect(container.querySelector('[role=menu]')).toBeNull();
});

it('Escape cancela el renombrado sin guardar cambios y un lector nunca recibe ese campo', async () => {
  const renamed = vi.fn(); const props = { name: 'Tesis', role: 'owner' as const, connection: 'guardado' as const, presence: [], onRename: renamed, onShare: vi.fn(), onSettings: vi.fn(), onDelete: vi.fn(), onDownload: vi.fn() };
  const container = await mount(<MemoryRouter><TopBar {...props} /></MemoryRouter>);
  await act(async () => container.querySelector<HTMLButtonElement>('[title="Renombrar proyecto"]')!.click());
  const input = container.querySelector('input')!; await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(container.querySelector('input')).toBeNull(); expect(renamed).not.toHaveBeenCalled();
  await act(async () => root!.render(<MemoryRouter><TopBar {...props} role="viewer" /></MemoryRouter>)); expect(container.querySelector('[title="Renombrar proyecto"]')).toBeNull();
});
