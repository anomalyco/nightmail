import { useCompactShell } from '../lib/media'
import { NightmailWordmark } from './NightmailLogo'
import { Skeleton } from './ui'

// The dashboard's frame while the session is still being checked, for a browser that opened the dashboard last time
// (data/context.tsx): the bar, the tabs' row and the panel at the sizes AppShell gives them (styles/app.css, the shell),
// so the dashboard arrives into the place already kept for it instead of replacing a spinner.
const tabs = [56, 32, 80, 72, 64, 40, 60, 56]
export function ShellSkeleton() {
  const compact = useCompactShell()
  return <div className={compact ? 'app-shell shell-skeleton app-shell--compact' : 'app-shell shell-skeleton'} role="status" aria-label="Loading">
    <header className="topbar" aria-hidden="true">
      <span className="wordmark"><NightmailWordmark /></span>
      <span className="topbar__divider" />
      <div className="topbar__context"><Skeleton width={120} /></div>
      <div className="topbar__end"><Skeleton width={56} /></div>
    </header>
    <div className="app-panel" aria-hidden="true">
      <div className="app-tabs"><div className="app-tabs__list">{tabs.map((width, index) => <Skeleton key={index} width={width} />)}</div></div>
      <div className="page-surface" />
    </div>
  </div>
}
