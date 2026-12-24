import { dispatchTqTaskStatusChanged } from '#sources/tq-status/dispatch'
import {
  extractTqStatusContext,
  verifyTqStatusSignature,
} from '#sources/tq-status/verify'
import type { WebhookSource } from '#webhook-source'

export const createTqStatusSource = (
  webhookSecret: string,
  tqWebUrl: string,
): WebhookSource => ({
  name: 'tq',
  path: '/tq',
  // tq aborts delivery after 5 seconds, which the Slack history lookup can exceed.
  acknowledgeBeforeDispatch: true,
  extractContext: extractTqStatusContext,
  verify: (rawBody, headers) =>
    verifyTqStatusSignature(rawBody, headers, webhookSecret),
  dispatch: (_context, payload, notifier) =>
    dispatchTqTaskStatusChanged(notifier, tqWebUrl, payload),
})
