import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { axisPadLeft, chartDataMax, StackedChart, textWidth, tooltipRows } from '../src/Chart';
import { bucketUnit, useLiveRefresh } from '../src/liveRange';
import { RangeControls } from '../src/pages/statsShared';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

const series = [
  { name: 'small', color: '#111', values: [1, 0, 2] },
  { name: 'big', color: '#222', values: [5, 0, 1] },
  { name: 'none', color: '#333', values: [0, 0, 0] },
  { name: 'mid', color: '#444', values: [3, 0, 2] },
];

it('tooltip rows are sorted biggest first, zeros dropped, ties in legend order', () => {
  expect(tooltipRows(series, 0).map((s) => s.name)).toEqual(['big', 'mid', 'small']);
  expect(tooltipRows(series, 2).map((s) => s.name)).toEqual(['small', 'mid', 'big']);
  expect(tooltipRows(series, 1)).toEqual([]);
  const lines = [
    { name: 'a', values: [null] }, { name: 'b', values: [0.2] }, { name: 'c', values: [0.9] },
  ];
  expect(tooltipRows(lines, 0, true).map((l) => l.name)).toEqual(['c', 'b', 'a']);
});

it('the y gutter grows with the widest tick label and never drops below the minimum', () => {
  const narrow = axisPadLeft(['$0.00', '$0.50', '$1.00']);
  const wide = axisPadLeft(['$0.00', '$500.00', '$1000.00']);
  expect(wide).toBeGreaterThan(narrow);
  // the label plus the 6px tick gap must fit
  expect(wide).toBeGreaterThanOrEqual(textWidth('$1000.00') + 6);
  expect(axisPadLeft(['0', '1'])).toBe(28);
  expect(axisPadLeft(['12.5M'])).toBeGreaterThan(axisPadLeft(['1.0K']) - 1);
});

it('lines mode scales to the largest single value, stacked modes to the total', () => {
  expect(chartDataMax(series, 3, 'bars')).toBe(9);
  expect(chartDataMax(series, 3, 'area')).toBe(9);
  expect(chartDataMax(series, 3, 'lines')).toBe(5);
});

it('renders unstacked lines with a single-series y-scale and a sorted tooltip', () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 560, height: 200, right: 560, bottom: 200, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
  const { container } = render(
    <StackedChart days={['2026-12-01', '2026-12-02', '2026-12-03']} series={series} mode="lines" fmt={(n) => `$${n}`} />,
  );
  // one stroked path per series, no filled areas
  expect(container.querySelectorAll('g[data-series] path')).toHaveLength(series.length);
  expect(container.querySelectorAll('path[fill-opacity]')).toHaveLength(0);
  // top tick = niceCeil(5) = 5, not niceCeil(9) = 10
  const ticks = [...container.querySelectorAll('svg text')].map((t) => t.textContent);
  expect(ticks).toContain('$5');
  expect(ticks).not.toContain('$10');

  fireEvent.mouseMove(container.querySelector('svg')!, { clientX: 60, clientY: 50 });
  const tip = screen.getByRole('tooltip');
  const names = [...tip.querySelectorAll('span')].map((s) => s.textContent).filter((t) => ['small', 'big', 'mid', 'none'].includes(t ?? ''));
  expect(names).toEqual(['big', 'mid', 'small']);
  expect(tip.textContent).toContain('$9'); // the total line stays
});

it('range controls offer live presets and swap the date navigation for the live marker', () => {
  const onLive = vi.fn();
  const props = { days: 7, onDays: vi.fn(), endDate: '2026-12-14', onEndDate: vi.fn(), mode: 'bars' as const, onMode: vi.fn(), onLive };
  const { rerender } = render(<RangeControls {...props} live={null} />);
  expect(screen.getByText('← prev')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '1h' }));
  expect(onLive).toHaveBeenCalledWith('1h');
  expect(screen.getByRole('button', { name: /Lines/ })).toBeTruthy();

  rerender(<RangeControls {...props} live="6h" />);
  expect(screen.getByText('Live')).toBeTruthy();
  expect(screen.queryByText('← prev')).toBeNull();
  expect(screen.getByRole('button', { name: '7d' }).getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '30d' }));
  expect(onLive).toHaveBeenLastCalledWith(null);
  expect(props.onDays).toHaveBeenCalledWith(30);
});

it('live refresh polls while enabled and visible, pauses when hidden', () => {
  vi.useFakeTimers();
  let state: DocumentVisibilityState = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
  const fn = vi.fn();
  const { rerender, unmount } = renderHook(({ on }) => useLiveRefresh(on, 5000, fn), { initialProps: { on: true } });
  act(() => { vi.advanceTimersByTime(15000); });
  expect(fn).toHaveBeenCalledTimes(3);

  state = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(20000); });
  expect(fn).toHaveBeenCalledTimes(3);

  state = 'visible';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); }); // immediate catch-up
  expect(fn).toHaveBeenCalledTimes(4);

  rerender({ on: false });
  act(() => { vi.advanceTimersByTime(20000); });
  expect(fn).toHaveBeenCalledTimes(4);
  unmount();
});

it('bucket units name the grid', () => {
  expect(bucketUnit(null)).toBe('day');
  expect(bucketUnit(300)).toBe('5 min');
  expect(bucketUnit(1800)).toBe('30 min');
  expect(bucketUnit(3600)).toBe('hour');
});
