import { okAsync, type ResultAsync } from 'neverthrow'

import type { GitHubWorkflowDispatcher } from '#github-workflow-dispatcher'
import { INFRA_REPOSITORY } from '#sources/mailpit/target'
import type { DispatchOutcome } from '#webhook-source'

export const MASTODON_URGENT_UPDATE_SUBJECT =
  '緊急のMastodonアップデートがあります'
const MASTODON_URGENT_UPDATE_WORKFLOW = 'mastodon-urgent-patch-update.yml'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const dispatchMailpitMessage = (
  dispatcher: GitHubWorkflowDispatcher,
  payload: unknown,
): ResultAsync<DispatchOutcome, Error> => {
  if (
    !isRecord(payload) ||
    payload['Subject'] !== MASTODON_URGENT_UPDATE_SUBJECT
  ) {
    return okAsync('ignored')
  }

  return dispatcher
    .dispatch(
      INFRA_REPOSITORY.owner,
      INFRA_REPOSITORY.name,
      MASTODON_URGENT_UPDATE_WORKFLOW,
      'master',
    )
    .map((): DispatchOutcome => 'notified')
}
