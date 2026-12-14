import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Wizard } from '../src/ui';
import { LiveIndicator } from '../src/LiveIndicator';

afterEach(cleanup);

const steps = [
  { key: 'a', title: 'First', content: <p>one</p> },
  { key: 'b', title: 'Second', content: <p>two</p> },
];

it('opens as a wizard with the all-at-once switch in the footer', () => {
  const { container } = render(<Wizard steps={steps} onFinish={() => {}} onCancel={() => {}} />);
  expect(screen.getByText('one')).toBeTruthy();
  expect(screen.queryByText('two')).toBeNull();
  const toggle = screen.getByRole('button', { name: 'Configure all at once' });
  expect(container.querySelector('.wizard-foot')!.contains(toggle)).toBe(true);
  fireEvent.click(toggle);
  expect(screen.getByText('two')).toBeTruthy();
  expect(container.querySelector('.wizard-top')).toBeNull();
  expect(container.querySelector('.wizard-foot')!.contains(screen.getByRole('button', { name: 'Wizard' }))).toBe(true);
});

it('keeps the switch on top for pages', () => {
  const { container } = render(<Wizard steps={steps} onFinish={() => {}} togglePlacement="top" />);
  const toggle = screen.getByRole('button', { name: 'Configure all at once' });
  expect(container.querySelector('.wizard-top')!.contains(toggle)).toBe(true);
});

it('shows the live state as a titled dot without a label', () => {
  const { container } = render(<LiveIndicator />);
  const dot = container.querySelector('.live-dot')!;
  expect(dot.getAttribute('title')).toBeTruthy();
  expect(dot.textContent).toBe('');
});
