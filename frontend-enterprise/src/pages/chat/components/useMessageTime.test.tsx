// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatMessageTime, useMessageTime } from './useMessageTime';

afterEach(() => { cleanup(); vi.useRealTimers(); });

function Bubble({ name }: { name: string }) {
  const hint = useMessageTime(true);
  return <div ref={hint.ref} tabIndex={0} data-testid={name} {...hint.handlers}>
    <span>{name}</span>{hint.visible && <time>{name} time</time>}
  </div>;
}

it('shows only the hovered bubble and stays visible over its children', () => {
  const { getByTestId, queryByText } = render(<><Bubble name="one" /><Bubble name="two" /></>);
  fireEvent.pointerEnter(getByTestId('one'));
  expect(queryByText('one time')).toBeTruthy();
  fireEvent.pointerEnter(getByTestId('one').firstElementChild!);
  expect(queryByText('one time')).toBeTruthy();
  fireEvent.pointerEnter(getByTestId('two'));
  expect(queryByText('one time')).toBeNull();
  expect(queryByText('two time')).toBeTruthy();
  fireEvent.pointerLeave(getByTestId('two'));
  expect(queryByText('two time')).toBeNull();
});

it('dismisses a touch hint after three seconds and on outside interaction', () => {
  vi.useFakeTimers();
  const { getByTestId, queryByText } = render(<Bubble name="touch" />);
  const touch = () => {
    const event = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(event, 'pointerType', { value: 'touch' });
    fireEvent(getByTestId('touch'), event);
  };
  touch();
  expect(queryByText('touch time')).toBeTruthy();
  act(() => vi.advanceTimersByTime(3000));
  expect(queryByText('touch time')).toBeNull();
  touch();
  fireEvent.pointerDown(document.body);
  expect(queryByText('touch time')).toBeNull();
});

it('shows keyboard focus and dismisses on Escape or blur', () => {
  const { getByTestId, queryByText } = render(<Bubble name="keyboard" />);
  const bubble = getByTestId('keyboard');
  act(() => bubble.focus());
  expect(queryByText('keyboard time')).toBeTruthy();
  fireEvent.keyDown(bubble, { key: 'Escape' });
  expect(queryByText('keyboard time')).toBeNull();
  act(() => { bubble.blur(); bubble.focus(); });
  expect(queryByText('keyboard time')).toBeTruthy();
  act(() => bubble.blur());
  expect(queryByText('keyboard time')).toBeNull();
});

it('formats the actual timestamp in local time, including naive UTC and year boundaries', () => {
  for (const iso of ['2025-12-31T23:58:00Z', '2026-11-27T02:03:00Z']) {
    const date = new Date(iso);
    const expected = `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    expect(formatMessageTime(iso)).toBe(expected);
    expect(formatMessageTime(iso.slice(0, -1))).toBe(expected);
  }
  expect(formatMessageTime('invalid')).toBe('');
});
