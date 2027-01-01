import { SENDS, choice, logOnly, off, on } from './types.js';

export const standingControls = [
  choice({ key: 'standing.auto_pause', legacy: true, group: 'standing', label: 'Automatic standing limits', scope: 'workspace',
    description: 'Warnings, restrictions and pauses applied from bounces, complaints and refusals.', default: 'on',
    choices: [
      { value: 'on', label: 'On', effect: 'Standing moves automatically.' },
      { value: 'monitor_only', label: 'No full pauses', effect: 'Stops new full pauses. Warnings and restrictions still apply.' },
      { value: 'freeze', label: 'Freeze', effect: 'No automatic escalation or tighter score cap. Recovery still happens.' },
    ] }),
  choice({ key: 'standing.screen_rejections', group: 'standing', label: 'Classifier refusals count', scope: 'workspace',
    description: 'Whether mail the classifier refused lowers standing.', default: 'on',
    choices: [on('Refusals count toward standing.'), off('Ignores classifier refusals, including recent ones.')] }),
  choice({ key: 'campaigns.auto_pause', group: 'standing', label: 'Campaign auto-pause', scope: 'workspace',
    description: 'Pauses a campaign on high bounces, complaints, a failed list probe or blocklist replies.', default: 'on',
    choices: [on('Pauses unhealthy campaigns.'), logOnly('Logs what it would pause and keeps sending.')] }),
  choice({ key: 'campaigns.feedback_hold', group: 'standing', label: 'Campaign feedback-lag hold', scope: 'workspace',
    description: 'Holds campaigns while delivery reports are behind.', default: 'on',
    choices: [on('Holds campaigns until reports catch up.'), off('Keeps campaigns sending.')] }),
  choice({ key: 'send.dmarc_gate', group: 'standing', label: 'DMARC requirement', scope: 'workspace',
    description: 'Requires a DMARC record for marketing and high-volume sending.', default: 'on', divert: SENDS,
    choices: [on('Refuses bulk sending without DMARC.'), off('Lets sending through without it.')] }),
  choice({ key: 'send.ramp', group: 'standing', label: 'Marketing ramp', scope: 'workspace',
    description: 'Hourly pacing for a new sender’s marketing mail.', default: 'on', divert: SENDS,
    choices: [on('Paces marketing mail.'), off('Skips ramp pacing. Other limits still apply.')] }),
];