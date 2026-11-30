// A flow's definition read as a graph (FlowGraph.tsx draws it). A draft is stored as it was sent, valid or not, while an
// agent builds it, so this reads any JSON without throwing: a missing or odd field is a gap in the graph, not an error.
// This release's flows are one path from start, each step naming the next; an email may be skipped by a tag (a bypass
// edge around it). The walk is bounded, so a loop or a huge draft can't hang the page.

export type GraphStep =
  | { node: string; kind: 'send'; templateId?: string; skipTag?: string; topicId?: string }
  | { node: string; kind: 'wait'; duration?: string }
  | { node: string; kind: 'exit' }
  | { node: string; kind: 'unknown' }
/** How the path ends: at an exit step (done), at a next that names no step (open), back at a step it passed (loop), or
 *  with no step at all (empty). */
export type GraphEnd = { kind: 'done' } | { kind: 'open'; missing?: string } | { kind: 'loop'; to: string } | { kind: 'empty' }
export type FlowGraph = { trigger?: string; path: GraphStep[]; end: GraphEnd; detached: GraphStep[] }

const MAX_PATH = 200, MAX_STEPS = 500
/** The trigger node's key: no step name starts with a colon. */
export const TRIGGER = ':trigger'
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' && value.length > 0 ? value : undefined

function stepOf(node: string, value: unknown): GraphStep {
  if (!record(value)) return { node, kind: 'unknown' }
  if (value.type === 'send') {
    const template = record(value.template) ? text(value.template.id) : undefined, skip = record(value.skipIf) ? text(value.skipIf.tag) : undefined
    return { node, kind: 'send', ...template ? { templateId: template } : {}, ...skip ? { skipTag: skip } : {}, ...text(value.topicId) ? { topicId: text(value.topicId) } : {} }
  }
  if (value.type === 'wait') return { node, kind: 'wait', ...text(value.duration) ? { duration: text(value.duration) } : {} }
  if (value.type === 'exit') return { node, kind: 'exit' }
  return { node, kind: 'unknown' }
}

/** The graph of any definition: its trigger's event, the path from start in order, how it ends, and the steps the path
 *  never reaches (drawn apart). */
export function readGraph(definition: unknown): FlowGraph {
  const def = record(definition) ? definition : {}
  const trigger = record(def.trigger) ? text(def.trigger.name) : undefined
  const steps = record(def.steps) ? def.steps : {}, names = Object.keys(steps).slice(0, MAX_STEPS)
  const path: GraphStep[] = [], seen = new Set<string>()
  let end: GraphEnd = names.length ? { kind: 'open' } : { kind: 'empty' }
  let node = text(def.start)
  if (node !== undefined && !Object.hasOwn(steps, node)) end = { kind: 'open', missing: node }
  while (node !== undefined && Object.hasOwn(steps, node) && path.length < MAX_PATH) {
    if (seen.has(node)) { end = { kind: 'loop', to: node }; break }
    seen.add(node)
    const raw = steps[node], step = stepOf(node, raw)
    path.push(step)
    if (step.kind === 'exit') { end = { kind: 'done' }; break }
    const next = record(raw) ? text(raw.next) : undefined
    if (next === undefined) { end = { kind: 'open' }; break }
    if (!Object.hasOwn(steps, next)) { end = { kind: 'open', missing: next }; break }
    node = next
  }
  const detached = names.filter(name => !seen.has(name)).map(name => stepOf(name, steps[name]))
  return { ...trigger ? { trigger } : {}, path, end, detached }
}

/** A validation issue's step: its node, else the step its pointer names (/steps/<node>/…), else the trigger
 *  (/trigger…, as TRIGGER); undefined for one about the whole flow (/from, /start, the root). */
export function issueTarget(issue: { pointer?: unknown; node?: unknown }): string | undefined {
  if (typeof issue.node === 'string') return issue.node
  const pointer = typeof issue.pointer === 'string' ? issue.pointer : ''
  const step = /^\/steps\/([^/]+)/.exec(pointer)
  if (step) return step[1]!.replaceAll('~1', '/').replaceAll('~0', '~')
  if (pointer.startsWith('/trigger')) return TRIGGER
  return undefined
}

// ---------------------------------------------------------------- layout
export type Size = { width: number; height: number }
export type Placed = { x: number; y: number; width: number; height: number }
export type Layout = { width: number; axis: number; lane: number; height: number; at: Record<string, Placed> }
/** What is placed: a step or the trigger (inPath: on the path, else one nothing reaches), a condition, or a title. */
export type LayoutItem = { key: string; kind: 'node' | 'condition' | 'title'; inPath?: boolean }
const GAP = 32, TITLE_GAP = 40, LOOSE_GAP = 12, END_SPACE = 44
/** Where each item sits, from its measured size: one after another down one axis (the middle of the width, or on a phone
 *  of the column left of the lane), each centred on it; an open end keeps room below the path; steps the path never
 *  reaches follow under their title. An item without a size yet is left out. Whole pixels, so text stays sharp. */
export function layoutGraph(items: LayoutItem[], sizes: ReadonlyMap<string, Size>, width: number, opts: { narrow: boolean; lane: number; node: number; openEnd: boolean }): Layout {
  const axis = Math.round(opts.narrow ? (width - opts.lane) / 2 : width / 2), lane = Math.round(opts.narrow ? width - opts.lane / 2 : axis + opts.node / 2 + opts.lane / 2)
  // No prototype: a step may be named anything, __proto__ too.
  const at: Record<string, Placed> = Object.create(null)
  let y = 0, path = true, first = true
  for (const item of items) {
    const size = sizes.get(item.key)
    if (!size) continue
    const loose = item.kind === 'title' || (item.kind === 'node' && item.inPath === false)
    if (loose && path) { y += opts.openEnd ? END_SPACE : 0; path = false }
    if (!first) y += item.kind === 'title' ? TITLE_GAP : loose ? LOOSE_GAP : GAP
    at[item.key] = { x: Math.max(0, Math.round(axis - (item.kind === 'title' ? Math.min(opts.node, width) : size.width) / 2)), y, ...size }
    y += size.height
    first = false
  }
  if (path && opts.openEnd) y += END_SPACE
  return { width, axis, lane, height: y, at }
}
