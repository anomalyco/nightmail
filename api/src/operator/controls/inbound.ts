import { SENDS, choice, hold, logOnly, off, on, run } from './types.js';

export const inboundControls = [
  choice({ key: 'inbound.spam', group: 'inbound', label: 'Inbound spam verdicts', scope: 'workspace',
    description: 'Whether the spam scanner’s verdict sends received mail to junk.', default: 'on',
    choices: [
      on('Flagged and unscanned mail goes to junk.'),
      { value: 'fail_only', label: 'Confirmed only', effect: 'Only a definite spam verdict junks mail.' },
      logOnly('Logs verdicts and delivers to the inbox.'),
    ] }),
  choice({ key: 'forward.delivery', group: 'inbound', label: 'Forwarding', scope: 'workspace',
    description: 'Delivery of forwarded mail. Held forwards wait.', default: 'run', defaultMinutes: 240, maxMinutes: 10080,
    choices: [run('Forwards go out.'), hold('Forwards wait until resumed.')] }),
  choice({ key: 'forward.attachments', group: 'inbound', label: 'Forwarded attachment checks', scope: 'workspace',
    description: 'Which files a forward carries.', default: 'strict',
    choices: [
      { value: 'strict', label: 'Strict', effect: 'Carries only standard, correctly labeled files.' },
      { value: 'standard', label: 'Standard', effect: 'Carries any file except banned types and SVG.' },
    ] }),
  choice({ key: 'rules.engine', group: 'inbound', label: 'Mail rules', scope: 'workspace',
    description: 'Customer rules that run on received mail.', default: 'on',
    choices: [
      on('Rules run. An error sends the mail to junk.'),
      { value: 'skip_errors', label: 'Ignore errors', effect: 'A failing rule is skipped and mail follows its route.' },
      { value: 'bypass', label: 'Bypass', effect: 'No rules run. Mail follows its route.' },
    ] }),
  choice({ key: 'webhooks.delivery', group: 'inbound', label: 'Webhook delivery', scope: 'workspace',
    description: 'Delivery of webhook events. Held events wait.', default: 'run', defaultMinutes: 240, maxMinutes: 10080,
    choices: [run('Events are delivered.'), hold('Events wait until resumed.')] }),
  choice({ key: 'inbox.hidden_content', group: 'inbound', label: 'Inbox hidden-text filter', scope: 'workspace',
    description: 'Strips text that looks hidden from mail read through the inbox API and rules.', default: 'on', divert: { routes: ['/v1/inboxes'] },
    choices: [on('Strips hidden-looking text.'), off('Returns the full text.')] }),
  choice({ key: 'mailbox.loop_guard', group: 'inbound', label: 'Reply loop guard', scope: 'workspace',
    description: 'Caps mailbox sends per recipient and per thread.', default: 'on', divert: SENDS,
    choices: [on('Refuses sends over the cap.'), off('Skips the cap.')] }),
  choice({ key: 'mailbox.automated_replies', group: 'inbound', label: 'Automated-reply guard', scope: 'workspace',
    description: 'Refuses replies to automated mail unless the caller allows it.', default: 'on', divert: SENDS,
    choices: [on('Refuses those replies.'), off('Allows them.')] }),
];