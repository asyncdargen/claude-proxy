import { UserStatsView } from './UserStatsView';
import { t } from '../i18n';

export function MyStats({ canReset }: { canReset: boolean }) {
  return (
    <div className="main-inner">
      <div className="page-head">
        <div><h1>{t('My statistics')}</h1><p className="sub">{t('Your usage across all sources and tokens.')}</p></div>
      </div>
      <UserStatsView userId={null} canReset={canReset} />
    </div>
  );
}
