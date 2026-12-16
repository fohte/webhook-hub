import { okAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { GitHubWorkflowDispatcher } from '#github-workflow-dispatcher'
import {
  dispatchMailpitMessage,
  MASTODON_URGENT_UPDATE_SUBJECT,
} from '#sources/mailpit/dispatch'

const createDispatcher = () => ({
  dispatch: vi.fn<GitHubWorkflowDispatcher['dispatch']>(() =>
    okAsync(undefined),
  ),
})

const observeDispatch = <Outcome, Calls>(outcome: Outcome, calls: Calls) => ({
  outcome,
  calls,
})

describe('dispatchMailpitMessage', () => {
  it('dispatches the infra workflow only for the urgent Mastodon subject', async () => {
    const dispatcher = createDispatcher()
    const result = await dispatchMailpitMessage(dispatcher, {
      Subject: MASTODON_URGENT_UPDATE_SUBJECT,
      From: { Name: 'Admin' },
    })

    expect(
      observeDispatch(result._unsafeUnwrap(), dispatcher.dispatch.mock.calls),
    ).toEqual({
      outcome: 'notified',
      calls: [['fohte', 'infra', 'mastodon-urgent-patch-update.yml', 'master']],
    })
  })

  it.each([
    {
      description: 'an unrelated subject',
      payload: { Subject: 'Build complete' },
    },
    {
      description: 'a lowercase subject property',
      payload: { subject: MASTODON_URGENT_UPDATE_SUBJECT },
    },
    {
      description: 'a wrapped payload',
      payload: { Data: { Subject: MASTODON_URGENT_UPDATE_SUBJECT } },
    },
    { description: 'a non-object payload', payload: null },
  ])('ignores $description', async ({ payload }) => {
    const dispatcher = createDispatcher()
    const result = await dispatchMailpitMessage(dispatcher, payload)

    expect(
      observeDispatch(result._unsafeUnwrap(), dispatcher.dispatch.mock.calls),
    ).toEqual({
      outcome: 'ignored',
      calls: [],
    })
  })
})
