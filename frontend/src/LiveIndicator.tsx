import { LiveState, useLiveState } from './live';

const TITLES: Record<LiveState, string> = {
  open: 'Live: updates are pushed as they happen',
  connecting: 'Connecting to live updates…',
  down: 'Live connection unavailable: refreshing on a timer instead',
  idle: 'Nothing on this page updates by itself',
};

/**
 * The live-connection state as a dot after the signed-in name: green (pulsing) when pushed over
 * the socket, red when it fell back to polling, grey otherwise. The words live in the tooltip.
 */
export function LiveIndicator() {
  const state = useLiveState();
  return <span className={`live-dot ${state}`} title={TITLES[state]} role="status" aria-label={TITLES[state]} />;
}
