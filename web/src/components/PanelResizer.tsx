import { useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

/** Separador arrastrable entre paneles; con foco, las flechas cambian el ancho de a 16 px. */
export function PanelResizer({ label, value, min, max, invert = false, onChange }: { label: string; value: number; min: number; max: number; invert?: boolean; onChange: (value: number) => void }) {
  const start = useRef<{ x: number; value: number } | null>(null);
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const onPointerDown = (event: ReactPointerEvent) => {
    start.current = { x: event.clientX, value };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    if (!start.current) return;
    const delta = event.clientX - start.current.x;
    onChange(clamp(start.current.value + (invert ? -delta : delta)));
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      onChange(event.key === 'Home' ? min : max);
      return;
    }
    const step = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0;
    if (!step) return;
    event.preventDefault();
    onChange(clamp(value + step));
  };
  return (
    <div
      role="slider"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => (start.current = null)}
      onKeyDown={onKeyDown}
      className="group relative w-px flex-none cursor-col-resize bg-border before:absolute before:inset-y-0 before:-right-1 before:-left-1 before:content-['']"
    >
      <span className="absolute top-1/2 -left-0.5 -mt-4 h-8 w-[5px] rounded-[3px] bg-border group-hover:bg-border-input group-focus-visible:bg-accent" />
    </div>
  );
}
