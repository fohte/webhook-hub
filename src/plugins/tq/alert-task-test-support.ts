import { gunzipSync } from 'node:zlib'

import { okAsync, Result } from 'neverthrow'

import { TQ_ORIGINAL_CONTENT_KEY } from '#plugins/tq/alert-task-snapshot'
import type { SlackMessageContent, SlackNotifier } from '#slack'

type SlackMessageRef = Parameters<SlackNotifier['updateMessage']>[0]

export type DecodedSlackMessageContent = Omit<
  SlackMessageContent,
  'metadata'
> & {
  metadata?: {
    event_type: string
    event_payload: Record<string, unknown>
  }
}

export const expectedTqOriginalContentSnapshot = (
  content: SlackMessageContent,
) => ({
  text: content.text,
  color: content.color ?? null,
  blocks: content.blocks ?? null,
})

export const normalizeTqOriginalContentSnapshot = (
  content: SlackMessageContent,
): DecodedSlackMessageContent => {
  const metadata = content.metadata
  if (metadata === undefined) return content
  const snapshot = metadata.event_payload[TQ_ORIGINAL_CONTENT_KEY]
  if (typeof snapshot !== 'string') return content

  const decoded = Result.fromThrowable(
    (): unknown =>
      JSON.parse(gunzipSync(Buffer.from(snapshot, 'base64')).toString('utf8')),
    () => snapshot,
  )().match(
    (value) => value,
    (value) => value,
  )
  return {
    ...content,
    metadata: {
      ...metadata,
      event_payload: {
        ...metadata.event_payload,
        [TQ_ORIGINAL_CONTENT_KEY]: decoded,
      },
    },
  }
}

/**
 * Slack history fake: posted messages become searchable, newest first. Only the
 * latest `searchLimit` messages are searched.
 */
export const createSlackHistory = (
  searchLimit = Infinity,
): Pick<
  SlackNotifier,
  | 'postMessage'
  | 'updateMessage'
  | 'findMessageByMetadata'
  | 'findMessagesByMetadata'
> => {
  const messages: {
    ref: SlackMessageRef
    content: SlackMessageContent
    eventType: string
    eventPayload: Record<string, unknown>
  }[] = []
  const find = (
    eventType: string | readonly string[],
    matcher: (payload: Record<string, unknown>) => boolean,
  ) =>
    messages
      .slice(0, searchLimit)
      .filter(
        (message) =>
          (typeof eventType === 'string'
            ? eventType === message.eventType
            : eventType.includes(message.eventType)) &&
          matcher(message.eventPayload),
      )

  return {
    postMessage: (content) => {
      const ref = {
        channel: 'C1',
        ts: `${String(Math.floor(Date.now() / 1000))}.${String(messages.length + 1)}`,
      }
      messages.unshift({
        ref,
        content,
        eventType: content.metadata?.event_type ?? '',
        eventPayload: content.metadata?.event_payload ?? {},
      })
      return okAsync(ref)
    },
    updateMessage: (ref, content) => {
      const message = messages.find((candidate) => candidate.ref.ts === ref.ts)
      if (message !== undefined) {
        message.content = content
        message.eventPayload = content.metadata?.event_payload ?? {}
      }
      return okAsync(undefined)
    },
    findMessageByMetadata: (eventType, matcher) =>
      okAsync(find(eventType, matcher)[0] ?? null),
    findMessagesByMetadata: (eventType, matcher) =>
      okAsync(find(eventType, matcher)),
  }
}
