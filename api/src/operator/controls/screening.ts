import { SENDS, choice, number, off, on, logOnly } from './types.js';

const SOURCES = ['api', 'smtp', 'campaign', 'forward', 'relay'];

export const screeningControls = [
  choice({ key: 'screen.classifier', legacy: true, group: 'screening', label: 'Spam classifier', scope: 'workspace', sources: [...SOURCES, 'inbound'],
    description: 'The model that refuses deceptive or harmful outgoing mail.', default: 'enforce', defaultMinutes: 240, maxMinutes: 10080,
    choices: [
      { value: 'enforce', label: 'On', effect: 'Refuses mail the classifier flags.' },
      { value: 'flag', label: 'Log only', effect: 'Records verdicts and delivers everything.' },
      { value: 'bypass_hosted', label: 'Off unless requested', effect: 'Skips the classifier except where the sender asked for it.' },
      { value: 'bypass_all', label: 'Off', effect: 'Skips the classifier and releases held mail.', critical: true },
    ] }),
  choice({ key: 'screen.on_outage', group: 'screening', label: 'When the classifier is down', scope: 'workspace', sources: ['api', 'smtp', 'forward', 'relay'],
    description: 'What happens to mail the classifier cannot answer for. Campaigns always wait.', default: 'hold', divert: SENDS,
    choices: [
      { value: 'hold', label: 'Hold', effect: 'Mail waits until the classifier answers again.' },
      { value: 'pass', label: 'Send anyway', effect: 'Mail goes out unscreened, marked with this control.', critical: true },
    ], defaultMinutes: 240, maxMinutes: 10080 }),
  number({ key: 'screen.threshold', group: 'screening', label: 'Classifier cutoff', scope: 'workspace',
    description: 'Score at or above which outgoing mail is refused. Higher refuses less.', default: 0.5, min: 0.05, max: 1, step: 0.05,
    defaultFor: config => config.screen?.jevf.threshold ?? 0.5, divert: SENDS }),
  choice({ key: 'screen.classifier_target', legacy: true, group: 'screening', label: 'Classifier endpoint', scope: 'workspace', sources: ['campaign', 'inbound'],
    description: 'Which classifier answers.', default: 'auto',
    unavailable: config => config.screen?.secondary ? null : 'No backup classifier is configured.',
    choices: [
      { value: 'auto', label: 'Automatic', effect: 'Primary, failing over to the backup.' },
      { value: 'primary', label: 'Primary', effect: 'Always the primary classifier.' },
      { value: 'secondary', label: 'Backup', effect: 'Always the backup classifier.' },
    ] }),
  choice({ key: 'screen.content_rules', legacy: true, group: 'content', label: 'All content rules', scope: 'workspace', sources: SOURCES,
    description: 'Every local content rule at once.', default: 'enforce',
    choices: [
      { value: 'enforce', label: 'On', effect: 'Each sender gets the rules for its standing.' },
      { value: 'standard_only', label: 'No probation', effect: 'Every sender gets the graduated rules.' },
      { value: 'off', label: 'Off', effect: 'No local content or attachment rules.', critical: true },
    ] }),
  choice({ key: 'content.image_ratio', group: 'content', label: 'Image-to-text rule', scope: 'workspace', sources: SOURCES,
    description: 'Refuses new senders’ mail whose images outweigh its words.', default: 'on', divert: SENDS,
    choices: [on('Refuses image-heavy mail from senders on probation.'), logOnly('Logs what it would refuse and delivers.'), off('Skips the check.')] }),
  choice({ key: 'content.html_rewrite', group: 'content', label: 'Probation HTML rewrite', scope: 'workspace', sources: SOURCES,
    description: 'Rewrites new senders’ HTML down to what the classifier read.', default: 'on', divert: SENDS,
    choices: [on('Delivers the rewritten copy.'), off('Delivers HTML as written. The image-to-text rule still applies.')] }),
  choice({ key: 'content.attachments', group: 'content', label: 'Attachment checks', scope: 'workspace', sources: ['api', 'smtp', 'campaign', 'relay'],
    description: 'The file-type allowlist for new senders and the SVG and inline-image checks.', default: 'on', divert: SENDS,
    choices: [on('Refuses files that fail.'), logOnly('Logs what it would refuse and delivers.'), off('Skips these checks. Banned file types stay banned.')] }),
  choice({ key: 'content.screen_budget', group: 'content', label: 'Oversized content', scope: 'workspace', sources: SOURCES,
    description: 'Mail with more text or links than the classifier reads. Unreadable HTML is still refused.', default: 'refuse', divert: SENDS,
    choices: [
      { value: 'refuse', label: 'Refuse', effect: 'Refuses mail too large to screen.' },
      { value: 'truncate', label: 'Screen the start', effect: 'Screens the first part and delivers.' },
    ] }),
];