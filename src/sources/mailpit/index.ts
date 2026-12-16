import type { GitHubWorkflowDispatcher } from '#github-workflow-dispatcher'
import { dispatchMailpitMessage } from '#sources/mailpit/dispatch'
import {
  extractMailpitContext,
  verifyMailpitBasicAuth,
} from '#sources/mailpit/verify'
import type { WebhookSource } from '#webhook-source'

export const createMailpitSource = (
  dispatcher: GitHubWorkflowDispatcher,
  username: string,
  password: string,
): WebhookSource => ({
  name: 'mailpit',
  path: '/mailpit',
  extractContext: extractMailpitContext,
  verify: (_rawBody, headers) =>
    verifyMailpitBasicAuth(headers, username, password),
  dispatch: (_context, payload) => dispatchMailpitMessage(dispatcher, payload),
})
