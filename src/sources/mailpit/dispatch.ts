import { okAsync, type ResultAsync } from 'neverthrow'

import type { GitHubWorkflowDispatcher } from '#github-workflow-dispatcher'
import { INFRA_REPOSITORY } from '#sources/mailpit/target'
import type { DispatchOutcome } from '#webhook-source'

const MASTODON_URGENT_UPDATE_WORKFLOW = 'mastodon-urgent-patch-update.yml'

const isUrgentMastodonUpdateSubject = (value: unknown): boolean =>
  typeof value === 'string' &&
  (/^緊急のMastodonアップデートがあります［.+］$/.test(value) ||
    /^Critical Mastodon updates are available for .+!$/.test(value))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const dispatchMailpitMessage = (
  dispatcher: GitHubWorkflowDispatcher,
  payload: unknown,
): ResultAsync<DispatchOutcome, Error> => {
  if (
    !isRecord(payload) ||
    !isUrgentMastodonUpdateSubject(payload['Subject'])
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
