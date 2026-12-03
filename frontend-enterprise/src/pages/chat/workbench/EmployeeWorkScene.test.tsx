// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import EmployeeWorkScene from './EmployeeWorkScene';
import { INK_COLORS } from './employeeArt';
import { APPEARANCE_STORAGE_KEY, EmployeeAppearanceProvider } from './useEmployeeAppearance';

afterEach(() => { cleanup(); localStorage.removeItem(APPEARANCE_STORAGE_KEY); });

it.each(Object.values(INK_COLORS))('uses the body color %s for both working hands', (color) => {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, 'ink');
  const { container } = render(<EmployeeAppearanceProvider><EmployeeWorkScene artId="pm" name="员工" color={color} /></EmployeeAppearanceProvider>);
  const hands = container.querySelectorAll('.cw-work-hands-layer path');
  expect(hands.length).toBe(2);
  hands.forEach((hand) => expect(hand.getAttribute('fill')).toBe(color));
  expect(container.querySelector(`.cw-work-actor path[fill="${color}"]`)).toBeTruthy();
});
