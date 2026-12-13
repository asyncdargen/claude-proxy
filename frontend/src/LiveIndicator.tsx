import { LiveState, useLiveState } from './live';

const LABELS: Record<LiveState, { label: string; title: string }> = {
  open: { label: 'Live', title: 'Connected: updates are pushed as they happen' },
  connecting: { label: 'Connecting', title: 'Opening the live connection…' },
  down: { label: 'Polling', title: 'Live connection unavailable: refreshing on a timer instead' },
  idle: { label: 'Idle', title: 'Nothing on this page updates by itself' },
};

/** Sidebar dot telling whether the panel's data is pushed over the socket or polled. */
export function LiveIndicator() {
  const state = useLiveState();
  const { label, title } = LABELS[state];
  return (
    <div className={`live-indicator ${state}`} title={title} role="status" aria-label={`Updates: ${label}`}>
      <span className="live-ind-dot" aria-hidden="true" />
      <span className="live-ind-label">{label}</span>
    </div>
  );
}
