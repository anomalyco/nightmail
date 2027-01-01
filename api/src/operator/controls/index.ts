/**
 * Runtime controls: every switch staff can flip without a deploy. Values live in runtime_overrides and are read
 * through the cached loader in src/operator/overrides.ts (`control`, `controlValue`). With no row in force each
 * control answers its default, which is the behavior without controls.
 *
 * To add one: declare it in its area's file here and read it where it applies. When the Rust server also serves
 * that path, declare `divert` so Rust hands the affected traffic back here while the control is in force.
 */
import type { Config } from '../../core/types.js';
import { flowControls } from './flow.js';
import { inboundControls } from './inbound.js';
import { platformControls } from './platform.js';
import { screeningControls } from './screening.js';
import { standingControls } from './standing.js';
import type { ChoiceControl, Control, ControlValue, Divert, ListControl, NumberControl } from './types.js';

export * from './types.js';

type Declared = (typeof screeningControls)[number] | (typeof flowControls)[number] | (typeof standingControls)[number]
  | (typeof inboundControls)[number] | (typeof platformControls)[number];
export type ControlKey = Declared['key'];
export type ValueOf<K extends ControlKey> = Extract<Declared, { key: K }> extends infer D
  ? D extends { kind: 'choice'; default: infer V } ? V : D extends NumberControl ? number : D extends ListControl ? string[] : never
  : never;

export const CONTROLS: readonly Control[] = [...screeningControls, ...flowControls, ...standingControls, ...inboundControls, ...platformControls];
const byKey = new Map(CONTROLS.map(c => [c.key, c]));
export const controlOf = (key: string): Control | undefined => byKey.get(key);

export const DEFAULT_MINUTES = 1440;
export const MAX_MINUTES = 43200;
export const maxMinutesOf = (c: Control) => Math.min(c.maxMinutes ?? MAX_MINUTES, MAX_MINUTES);
export const defaultMinutesOf = (c: Control) => Math.min(c.defaultMinutes ?? DEFAULT_MINUTES, maxMinutesOf(c));
export const defaultOf = (c: Control, config?: Config): ControlValue => (config && c.defaultFor ? (c.defaultFor as (config: Config) => ControlValue)(config) : c.default);

/** The value as this control takes it, or why not. */
export function parseControlValue(c: Control, raw: unknown): { ok: true; value: ControlValue } | { ok: false; error: string } {
  if (c.kind === 'choice') {
    return typeof raw === 'string' && c.choices.some(o => o.value === raw) ? { ok: true, value: raw }
      : { ok: false, error: `${c.key} takes one of: ${c.choices.map(o => o.value).join(', ')}.` };
  }
  if (c.kind === 'number') {
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= c.min && raw <= c.max && (!c.integer || Number.isInteger(raw)) ? { ok: true, value: raw }
      : { ok: false, error: `${c.key} takes ${c.integer ? 'a whole number' : 'a number'} from ${c.min} to ${c.max}.` };
  }
  const most = c.maxItems ?? 20;
  if (!Array.isArray(raw) || !raw.length || raw.length > most) return { ok: false, error: `${c.key} takes a list of 1 to ${most} entries.` };
  const items = raw.map(item => typeof item === 'string' ? item.trim().replace(/\s+/g, ' ') : '');
  const bad = items.findIndex(item => !c.pattern.test(item));
  if (bad >= 0) return { ok: false, error: `"${String(raw[bad]).slice(0, 80)}" is not valid for ${c.key}. Example: ${c.placeholder}.` };
  return { ok: true, value: [...new Set(items)] };
}

export const isCritical = (key: string, value: unknown) => {
  const c = controlOf(key);
  return c?.kind === 'choice' && c.choices.some(o => o.value === value && o.critical);
};

/** What Rust hands back while this control holds `value`. A global row at the default changes nothing. */
export function divertFor(c: Control, value: ControlValue, scoped: boolean): Divert | undefined {
  if (c.key === 'origin.divert') return { routes: value as string[] };
  if (!c.divert || (!scoped && c.kind === 'choice' && value === c.default)) return undefined;
  return c.divert;
}

// A row that diverts carries its diversion beside its value, so the Rust server needs no list of controls and no
// schema change: {"value": ..., "divert": {"routes": [...], "dispatch": true}}.
type Envelope = { value: unknown; divert: Divert };
const enveloped = (raw: unknown): raw is Envelope => !!raw && typeof raw === 'object' && !Array.isArray(raw) && 'divert' in raw && 'value' in raw;
export const storedValue = (c: Control | undefined, value: unknown, scoped: boolean): unknown => {
  const divert = c && !c.legacy ? divertFor(c, value as ControlValue, scoped) : undefined;
  return divert ? { value, divert } : value;
};
export const unwrapValue = (raw: unknown): unknown => enveloped(raw) ? raw.value : raw;
export const divertOf = (raw: unknown): Divert | undefined => enveloped(raw) && raw.divert && typeof raw.divert === 'object' ? raw.divert : undefined;