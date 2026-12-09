import { Button, LoadingRegion, PageHeader, Skeleton, SkeletonText, Tabs } from '../../components/ui'
import { useWorkspaceAccess } from '../../data/context'
import { useMediaQuery } from '../../lib/media'
import { concepts } from './concepts'

// The width the list docks an address's flow beside it at (receiving.tsx, DOCKED); under it the list is one column.
const DOCKED = '(min-width: 1180px)'

// Mail routing's loading block, shared between the route skeleton (before the inbound chunk and its CSS arrive) and the
// page while its first overview read is in flight: the tabs, the filters, the table and the flow panel it draws.
export function ReceivingBodySkeleton() {
  const { canAdminister } = useWorkspaceAccess()
  const docked = useMediaQuery(DOCKED)
  return <LoadingRegion label="Loading receiving">
    <div className="rcv-page">
      <Tabs label="Mail routing" value="addresses" onValueChange={() => {}} disabled items={[{ value: 'addresses', label: concepts.addresses.title, count: null }, ...(canAdminister ? [{ value: 'rules', label: concepts.rules.title, count: null }, { value: 'destinations', label: concepts.destinations.title, count: null }] : [])]} />
      <div className="stack">
        <div className="rcv-toolbar" aria-hidden="true">
          <div className="rcv-kinds">{[52, 44, 64, 80, 56].map(width => <Skeleton key={width} width={width} height={20} />)}</div>
          <div className="rcv-toolbar__end"><Skeleton width={280} height={28} /></div>
        </div>
        <div className="rcv-browse" data-docked={docked || undefined}>
          <div className="rcv-browse__list" aria-hidden="true"><Skeleton height={440} /><Skeleton width={125} height={20} /></div>
          {docked && <div className="flow-skeleton" aria-hidden="true"><span /><span /><span /></div>}
        </div>
      </div>
    </div>
  </LoadingRegion>
}

// Mail routing's header as the page draws it before its overview arrives, over the page's own loading block.
export function ReceivingRouteSkeleton() {
  const { canAdminister } = useWorkspaceAccess()
  return <div className="stack inbound-stack">
    <PageHeader title="Mail routing" actions={canAdminister && <Button variant="primary" disabled>New address</Button>} />
    <ReceivingBodySkeleton />
  </div>
}

/** A page under Mail routing as it draws before its data: its header and back link. A numeric title is the width of a
 *  name still loading. */
export function ReceivingPageSkeleton({ title, backTo }: { title: string | number; backTo: string }) {
  return <div className="stack inbound-stack">
    <PageHeader title={typeof title === 'number' ? <SkeletonText width={title} lineHeight={28} /> : title} backTo={backTo} />
  </div>
}
