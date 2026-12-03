import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { parseBackendDateTime } from '@/lib/timezone';

// One active hint across mouse, keyboard and touch, including multiple message lists.
let activeId: string | null = null;
const listeners = new Set<() => void>();
function activate(id: string | null) {
  activeId = id;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function formatMessageTime(value?: string): string {
  const date = parseBackendDateTime(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  const day = date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function useMessageTime(enabled: boolean) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const visible = useSyncExternalStore(subscribe, () => activeId === id, () => false);
  const hide = () => { if (activeId === id) activate(null); };
  const show = () => {
    clearTimeout(timer.current);
    if (enabled) activate(id);
  };
  useEffect(() => {
    if (!visible) return;
    const dismiss = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) hide();
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [visible]);
  useEffect(() => () => { clearTimeout(timer.current); hide(); }, [id]);
  return {
    ref,
    visible: enabled && visible,
    handlers: {
      onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType !== 'touch') show(); },
      onPointerLeave: (event: React.PointerEvent) => { if (event.pointerType !== 'touch') hide(); },
      onPointerDown: (event: React.PointerEvent) => {
        if (event.pointerType !== 'touch') return;
        show();
        timer.current = setTimeout(hide, 3000);
      },
      onFocus: (event: React.FocusEvent) => {
        if (event.currentTarget.matches(':focus-visible')) show();
      },
      onBlur: (event: React.FocusEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hide();
      },
      onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Escape') hide(); },
    },
  };
}
