import { UserStatsView } from './UserStatsView';

export function MyStats({ canReset }: { canReset: boolean }) {
  return (
    <div className="main-inner">
      <div className="page-head">
        <div><h1>My statistics</h1><p className="sub">Your own usage only — all sources, per token. Refreshes every 8s.</p></div>
      </div>
      <UserStatsView userId={null} canReset={canReset} />
    </div>
  );
}
