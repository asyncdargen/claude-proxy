import { LiveState, useLiveState } from './live';
import { t } from './i18n';

const TITLES: Record<LiveState, string> = {
  open: 'Live updates on',
  connecting: 'Connecting to live updates…',
  down: 'Live updates down, refreshing on a timer',
  idle: 'No live updates on this page',
};

/**
 * The live-connection state as a dot after the signed-in name: green (pulsing) when pushed over
 * the socket, red when it fell back to polling, grey otherwise. The words live in the tooltip.
 */
export function LiveIndicator() {
  const state = useLiveState();
  const title = t(TITLES[state]);
  return <span className={`live-dot ${state}`} title={title} role="status" aria-label={title} />;
}
