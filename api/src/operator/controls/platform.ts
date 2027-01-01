import { choice, hold, off, on, list, run } from './types.js';

export const platformControls = [
  choice({ key: 'hygiene.mode', group: 'audience', label: 'List hygiene', scope: 'workspace',
    description: 'Skips risky contacts in marketing mail.', default: 'on',
    divert: { routes: ['sends', '/v1/contacts', '/v1/lists', '/v1/segments', '/v1/campaigns', '/v1/audience-query', '/v1/newsletters'] },
    choices: [on('Skips risky contacts.'), off('Keeps the flags but stops skipping.')] }),
  choice({ key: 'suppressions.lift', group: 'audience', label: 'Suppression lifting', scope: 'workspace',
    description: 'Limits on customers clearing bounce suppressions.', default: 'on', divert: { routes: ['/v1/suppressions'] },
    choices: [
      on('Normal limits apply.'),
      { value: 'relaxed', label: 'Relaxed', effect: 'Waives the daily cap, cooldown and standing requirement for bounces.' },
      off('Customers cannot lift bounce suppressions.'),
    ] }),
  list({ key: 'alerts.mute', group: 'platform', label: 'Muted health alerts', scope: 'global',
    description: 'Alert keys that stay on the Health page but stop posting.', pattern: /^(?:\*|[a-z0-9][a-z0-9_.:-]{0,80})$/, placeholder: 'mail-behind' }),
  choice({ key: 'retention.cleanup', group: 'platform', label: 'History cleanup', scope: 'global',
    description: 'Deletion of mail history past its retention.', default: 'run',
    choices: [run('Old history is deleted on schedule.'), hold('Keeps everything for now.')] }),
  choice({ key: 'billing.auto_recharge', group: 'platform', label: 'Auto-recharge', scope: 'workspace',
    description: 'Automatic card top-ups. Customers’ settings are kept.', default: 'run',
    choices: [run('Charges cards when balances run low.'), hold('Waits without turning anyone’s auto-recharge off.')] }),
  choice({ key: 'builtin.breaker', group: 'platform', label: 'Built-in domain breaker', scope: 'global',
    description: 'Stops all built-in sending after repeated complaints.', default: 'on',
    choices: [on('Trips automatically.'), { value: 'log', label: 'Log only', effect: 'Logs instead of tripping.' }] }),
];