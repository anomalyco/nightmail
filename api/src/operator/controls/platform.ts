import { choice, hold, list, logOnly, off, on, run } from './types.js';

const ALERT_KIND_SUGGESTIONS = ['*', 'mail-behind', 'queue-behind', 'jobs-behind', 'jobs-failed', 'runtime-override', 'campaign-slow', 'campaign-waiting', 'campaign-bounces', 'request-storm', 'slow-requests', 'errors'];

export const platformControls = [
  choice({ key: 'hygiene.mode', group: 'audience', label: 'List hygiene', scope: 'workspace',
    description: 'Skips risky contacts in campaigns and marketing sends.', default: 'on',
    divert: { routes: ['sends', '/v1/campaigns', 'POST /v1/segments', 'POST /v1/emails/check'] },
    choices: [on('Skips risky contacts.'), off('Keeps the flags but stops skipping.')] }),
  choice({ key: 'suppressions.lift', group: 'audience', label: 'Suppression lifting', scope: 'workspace',
    description: 'Limits on customers clearing bounce suppressions.', default: 'on',
    choices: [
      on('Normal limits apply.'),
      { value: 'relaxed', label: 'Relaxed', effect: 'Waives the daily cap, cooldown and standing requirement for bounces.' },
      off('Customers cannot lift suppressions.'),
    ] }),
  list({ key: 'alerts.mute', group: 'platform', label: 'Muted health alerts', scope: 'global',
    description: 'Alerts that stay on the Health page but stop posting.',
    pattern: /^(?:\*|[a-z0-9][a-z0-9-]*(?::[A-Za-z0-9_.:{}*/-]{1,140})?)$/, placeholder: 'mail-behind', suggestions: ALERT_KIND_SUGGESTIONS }),
  choice({ key: 'retention.cleanup', group: 'platform', label: 'History cleanup', scope: 'global',
    description: 'Scheduled deletion of old history.', default: 'run',
    choices: [run('Old history is deleted on schedule.'), hold('Keeps everything for now.')] }),
  choice({ key: 'billing.auto_recharge', group: 'platform', label: 'Auto-recharge', scope: 'workspace',
    description: 'Automatic card top-ups. Customers’ settings are kept.', default: 'run',
    choices: [run('Charges cards when balances run low.'), hold('Waits without turning anyone’s auto-recharge off.')] }),
  choice({ key: 'builtin.breaker', group: 'platform', label: 'Built-in domain breaker', scope: 'global',
    description: 'Stops all built-in sending when combined bounces or complaints cross the threshold.', default: 'on',
    choices: [on('Trips automatically.'), logOnly('Logs instead of tripping.')] }),
];