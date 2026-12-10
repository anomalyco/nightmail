import type { ReactNode } from 'react'
import { LayoutTemplate, Send } from 'lucide-react'
import { useLocation } from 'react-router'
import { Icon, PageHeader, SubNav } from '../../components/ui'

const sections = [{ to: '/campaigns', label: 'Campaigns', icon: Send }, { to: '/campaigns/templates', label: 'Templates', icon: LayoutTemplate }]

// Campaigns and the templates they start from share one page; each section keeps its own URL and is chosen in the
// page's side selector, under its header.
export function CampaignsFrame({ actions, children, busy }: { actions?: ReactNode; children: ReactNode; busy?: string }) {
  const { pathname } = useLocation()
  return <SubNav className="campaigns-page" primaryMin={760} label="Campaign sections" busy={busy} header={<PageHeader title="Campaigns" actions={actions} />}
    groups={[{ items: sections.map(section => ({ to: section.to, label: section.label, lead: <Icon icon={section.icon} />, current: pathname === section.to })) }]}>{children}</SubNav>
}
