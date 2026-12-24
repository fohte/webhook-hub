import { createHmac } from 'node:crypto'

import { okAsync, ResultAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { createApp } from '#server'
import type { SlackMessageMatch, SlackNotifier } from '#slack'
import { createTqStatusSource } from '#sources/tq-status/index'

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint: vi.fn(),
}))

const SECRET = 'tq-route-test-secret'
const BODY = JSON.stringify({
  event: 'task.status_changed',
  occurredAt: '2026-01-02T03:04:05Z',
  task: {
    id: 'task-example-id',
    number: 101,
    status: 'completed',
    statusReason: 'completed',
  },
})

const signatureFor = (body: string): string =>
  `sha256=${createHmac('sha256', SECRET).update(body, 'utf8').digest('hex')}`

const createNotifier = () => {
  const findMessageByMetadata = vi
    .fn<SlackNotifier['findMessageByMetadata']>()
    .mockReturnValue(okAsync(null))
  const updateMessage = vi
    .fn<SlackNotifier['updateMessage']>()
    .mockReturnValue(okAsync(undefined))
  const findMessagesByMetadata = vi
    .fn<SlackNotifier['findMessagesByMetadata']>()
    .mockReturnValue(okAsync([]))
  const notifier: SlackNotifier = {
    postMessage: vi.fn(),
    updateMessage,
    findMessageByMetadata,
    findMessagesByMetadata,
    uploadImage: vi.fn(),
  }
  return { notifier, findMessagesByMetadata, updateMessage }
}

const postEvent = (app: ReturnType<typeof createApp>, signature: string) =>
  app.request('/tq', {
    method: 'POST',
    headers: { 'X-Tq-Signature-256': signature },
    body: BODY,
  })

const observeRoute = (
  responses: { status: number; body: unknown }[],
  lookups: unknown[],
  updates: unknown,
) => ({ responses, lookups, updates })

const observeAcknowledgement = (
  response: { status: number; body: unknown },
  updatesAtResponse: number,
  updatedRefs: unknown[],
) => ({ response, updatesAtResponse, updatedRefs })

describe('tq status webhook source', () => {
  it('mounts POST /tq, verifies signatures, and ignores unmatched tasks', async () => {
    const { notifier, findMessagesByMetadata, updateMessage } = createNotifier()
    const app = createApp({
      sources: [createTqStatusSource(SECRET, 'https://tasks.example.test')],
      notifier,
    })

    const validResponse = await postEvent(app, signatureFor(BODY))
    const invalidResponse = await postEvent(app, 'sha256=invalid')
    await app.drainBackgroundDispatches()

    expect(
      observeRoute(
        [
          { status: validResponse.status, body: await validResponse.json() },
          {
            status: invalidResponse.status,
            body: await invalidResponse.json(),
          },
        ],
        findMessagesByMetadata.mock.calls.map(([eventType]) => eventType),
        updateMessage.mock.calls,
      ),
    ).toEqual({
      responses: [
        { status: 200, body: { ok: true } },
        { status: 401, body: { error: 'invalid signature' } },
      ],
      lookups: [['alert_task', 'grafana_alert']],
      updates: [],
    })
  })

  it('responds before the Slack lookup finishes and updates the alert afterwards', async () => {
    const { notifier, findMessagesByMetadata, updateMessage } = createNotifier()
    const lookup = Promise.withResolvers<SlackMessageMatch[]>()
    findMessagesByMetadata.mockReturnValue(
      ResultAsync.fromSafePromise(lookup.promise),
    )
    const app = createApp({
      sources: [createTqStatusSource(SECRET, 'https://tasks.example.test')],
      notifier,
    })
    const ref = { channel: 'CEXAMPLE', ts: '123.456' }

    const response = await postEvent(app, signatureFor(BODY))
    const updatesAtResponse = updateMessage.mock.calls.length
    lookup.resolve([
      {
        ref,
        eventPayload: { task_id: 'task-example-id' },
        content: { text: 'Alert details' },
      },
    ])
    await app.drainBackgroundDispatches()

    expect(
      observeAcknowledgement(
        { status: response.status, body: await response.json() },
        updatesAtResponse,
        updateMessage.mock.calls.map(([updated]) => updated),
      ),
    ).toEqual({
      response: { status: 200, body: { ok: true } },
      updatesAtResponse: 0,
      updatedRefs: [ref],
    })
  })
})
