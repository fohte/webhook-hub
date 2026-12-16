import { okAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { GitHubWorkflowDispatcher } from '#github-workflow-dispatcher'
import { dispatchMailpitMessage } from '#sources/mailpit/dispatch'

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
  it.each([
    {
      description: 'Japanese locale with an instance name',
      subject: '緊急のMastodonアップデートがあります［sample.instance］',
    },
    {
      description: 'English locale with an instance name',
      subject: 'Critical Mastodon updates are available for sample.instance!',
    },
  ])('dispatches for the $description', async ({ subject }) => {
    const dispatcher = createDispatcher()
    const result = await dispatchMailpitMessage(dispatcher, {
      Subject: subject,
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
      payload: {
        subject: '緊急のMastodonアップデートがあります［sample.instance］',
      },
    },
    {
      description: 'a wrapped payload',
      payload: {
        Data: {
          Subject: '緊急のMastodonアップデートがあります［sample.instance］',
        },
      },
    },
    {
      description: 'a Japanese subject without an instance',
      payload: { Subject: '緊急のMastodonアップデートがあります' },
    },
    {
      description: 'an empty Japanese instance name',
      payload: { Subject: '緊急のMastodonアップデートがあります［］' },
    },
    {
      description: 'an empty instance name',
      payload: { Subject: 'Critical Mastodon updates are available for !' },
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
