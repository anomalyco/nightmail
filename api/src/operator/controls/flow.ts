import { choice, hold, list, number, run } from './types.js';

export const ROUTE_SELECTOR = /^(?:\*|sends|writes|reads|(?:(?:GET|POST|PUT|PATCH|DELETE) )?\/v1(?:\/[A-Za-z0-9_.~-]+)+)$/;

export const flowControls = [
  choice({ key: 'dispatch.flow', group: 'flow', label: 'Outgoing delivery', scope: 'workspace',
    description: 'Whether queued mail is handed to the provider. Held mail stays queued.', default: 'run', defaultMinutes: 60, maxMinutes: 10080,
    divert: { dispatch: true },
    choices: [
      run('Mail goes out normally.'),
      { value: 'transactional_only', label: 'Transactional only', effect: 'Holds marketing, campaign and bulk mail.' },
      hold('Holds all queued mail.', true),
    ] }),
  choice({ key: 'dispatch.owner', legacy: true, group: 'flow', label: 'Dispatcher', scope: 'partition',
    description: 'Which dispatcher sends queued mail.', default: 'worker',
    defaultFor: config => config.dispatch?.rustPartitions?.length ? 'rust' : 'worker',
    choices: [
      { value: 'rust', label: 'Rust', effect: 'The Rust dispatcher sends.' },
      { value: 'worker', label: 'Worker', effect: 'The Worker dispatcher sends.' },
    ] }),
  number({ key: 'origin.read_sample_rate', legacy: true, group: 'flow', label: 'Rust API share', scope: 'global',
    description: 'Share of API-key traffic the Rust server answers. 0 sends it all to the Worker.', default: 1, min: 0, max: 1, step: 0.05 }),
  list({ key: 'origin.divert', group: 'flow', label: 'Routes moved to the Worker', scope: 'workspace',
    description: 'API routes the Worker answers instead of the Rust server.', pattern: ROUTE_SELECTOR, placeholder: 'POST /v1/emails/send',
    suggestions: ['*', 'sends', 'writes', 'reads', '/v1/emails', '/v1/contacts', '/v1/campaigns', '/v1/domains', '/v1/inboxes', '/v1/inbound', '/v1/routing', '/v1/webhooks'] }),
  list({ key: 'jobs.hold', group: 'flow', label: 'Held background jobs', scope: 'workspace',
    description: "Job types that wait in the queue without using up retries. A workspace's list adds to everyone's.",
    pattern: /^[a-z0-9][a-zA-Z0-9_.:-]{0,63}$/, placeholder: 'mailbox.webhook',
    suggestions: ['mailbox.webhook', 'operation.webhook', 'mailbox.ingest', 'campaign.run', 'sending.release', 'operation.ses', 'domain.verify', 'domain.setupCheck', 'hygiene.resolveDomains', 'audience.listRisk', 'maintenance.domainDns', 'mail.deleteObjects'],
    defaultMinutes: 240, maxMinutes: 10080 }),
];