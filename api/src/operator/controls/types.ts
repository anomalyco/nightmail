// The shape of one runtime control (src/operator/controls/): a switch staff flip without a deploy.
import type { Config } from '../../core/types.js';

export type ControlValue = string | number | string[];
export type ControlGroup = 'screening' | 'content' | 'flow' | 'standing' | 'inbound' | 'audience' | 'platform';
export const CONTROL_GROUPS: { id: ControlGroup; label: string }[] = [
  { id: 'screening', label: 'Spam classifier' },
  { id: 'content', label: 'Content rules' },
  { id: 'flow', label: 'Traffic and delivery' },
  { id: 'standing', label: 'Standing and limits' },
  { id: 'inbound', label: 'Receiving and webhooks' },
  { id: 'audience', label: 'Audience' },
  { id: 'platform', label: 'Platform' },
];

/**
 * What the Rust server hands back to this API while a control is in force (gateway/api/src/divert.rs).
 * routes: '*' (everything), 'sends' (send, batch, campaign launch and test, thread sends), 'writes', 'reads',
 * '/v1/prefix' or 'METHOD /v1/prefix' (the prefix and everything under it).
 * dispatch: queued mail in scope is sent by this API's dispatcher instead of Rust's.
 */
export type Divert = { routes?: string[]; dispatch?: boolean };

export type Choice = { value: string; label: string; effect: string; critical?: boolean };
type Base<K extends string = string> = {
  key: K;
  group: ControlGroup;
  label: string;
  description: string;
  /** 'workspace': may be set for everyone or one workspace. 'global': everyone only. */
  scope: 'workspace' | 'global' | 'partition';
  /** Mail sources the control may be narrowed to. */
  sources?: string[];
  defaultMinutes?: number;
  maxMinutes?: number;
  divert?: Divert;
  /** One of the original keys the Rust server reads itself: stored bare. */
  legacy?: boolean;
  /** Why the control does nothing on this installation, or null. */
  unavailable?: (config: Config) => string | null;
};
export type ChoiceControl<V extends string = string, K extends string = string> = Base<K> & { kind: 'choice'; default: V; choices: (Choice & { value: V })[]; defaultFor?: (config: Config) => V };
export type NumberControl<K extends string = string> = Base<K> & { kind: 'number'; default: number; min: number; max: number; step: number; integer?: boolean; unit?: string; defaultFor?: (config: Config) => number };
export type ListControl<K extends string = string> = Base<K> & { kind: 'list'; default: string[]; pattern: RegExp; placeholder: string; maxItems?: number; suggestions?: string[]; defaultFor?: (config: Config) => string[] };
export type Control = ChoiceControl | NumberControl | ListControl;

export const choice = <const K extends string, const V extends string>(c: Omit<ChoiceControl<V, K>, 'kind'>): ChoiceControl<V, K> => ({ kind: 'choice', ...c });
export const number = <const K extends string>(c: Omit<NumberControl<K>, 'kind'>): NumberControl<K> => ({ kind: 'number', ...c });
export const list = <const K extends string>(c: Omit<ListControl<K>, 'kind' | 'default'>): ListControl<K> => ({ kind: 'list', default: [], ...c });

export const on = (effect: string): Choice & { value: 'on' } => ({ value: 'on', label: 'On', effect });
export const logOnly = (effect: string): Choice & { value: 'log' } => ({ value: 'log', label: 'Log only', effect });
export const off = (effect: string, critical = false): Choice & { value: 'off' } => ({ value: 'off', label: 'Off', effect, ...(critical ? { critical } : {}) });
export const run = (effect: string): Choice & { value: 'run' } => ({ value: 'run', label: 'Running', effect });
export const hold = (effect: string, critical = false): Choice & { value: 'hold' } => ({ value: 'hold', label: 'Hold', effect, ...(critical ? { critical } : {}) });

export const SENDS: Divert = { routes: ['sends'] };