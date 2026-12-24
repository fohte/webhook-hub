import { logger } from '#logger'
import {
  decodeOriginalContent,
  encodeOriginalContent,
  isWithinSlackMetadataSizeLimit,
  replacePrimaryContent,
  SOURCE_RESOLVED_AT_KEY,
  TQ_ORIGINAL_CONTENT_KEY,
  type TqOriginalContent,
  withoutOriginalContentSnapshot,
} from '#plugins/tq/alert-task-snapshot'
import type {
  SlackBlock,
  SlackMessageContent,
  SlackMessageMetadata,
} from '#slack'
import { escapeSlackMrkdwn } from '#slack-mrkdwn'

const RESOLVED_SOURCE_COLOR = '#2eb67d'

// Preserve :emoji: names so their underscores remain part of the shortcode.
const neutralizeHeadingMarkup = (title: string): string =>
  title.replace(/(:[a-z0-9_+-]+:)|[~*_`]/giu, (marker) => {
    if (marker.startsWith(':')) return marker

    switch (marker) {
      case '~':
        return '∼'
      case '*':
        return '∗'
      case '_':
        return '＿'
      case '`':
        return 'ˋ'
      default:
        return marker
    }
  })

const toOriginalContent = (
  content: SlackMessageContent,
): TqOriginalContent => ({
  text: content.text,
  ...(content.color === undefined ? {} : { color: content.color }),
  ...(content.blocks === undefined ? {} : { blocks: content.blocks }),
})

const readTitle = (content: TqOriginalContent): string => {
  const heading = content.blocks?.find((block) => block.type === 'header')
  return heading?.type === 'header'
    ? heading.text.text
    : (content.text.split('\n')[0] ?? '')
}

const readLinkBlocks = (blocks: SlackBlock[]): SlackBlock[] =>
  blocks.filter(
    (block) =>
      block.type === 'context' &&
      block.elements.some(
        (element) =>
          element.type === 'mrkdwn' && /<https?:\/\/[^>]+>/u.test(element.text),
      ),
  )

const makeResolvedAppearance = (
  content: TqOriginalContent,
): TqOriginalContent => {
  const rawTitle = readTitle(content)
  const title = escapeSlackMrkdwn(neutralizeHeadingMarkup(rawTitle))
  const heading = `*~${title}~*`
  const linkBlocks = readLinkBlocks(content.blocks ?? [])
  const linkText = linkBlocks.flatMap((block) =>
    block.type === 'context'
      ? block.elements
          .filter((element) => element.type === 'mrkdwn')
          .map((element) => element.text)
      : [],
  )
  return {
    text: [heading, ...linkText].join('\n'),
    color: RESOLVED_SOURCE_COLOR,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: heading } },
      ...linkBlocks,
    ],
  }
}

const unfoldSource = (content: SlackMessageContent): SlackMessageContent => {
  let metadata = content.metadata
  if (metadata === undefined) return content

  let unresolved = content
  const { [SOURCE_RESOLVED_AT_KEY]: resolvedAt, ...eventPayload } =
    metadata.event_payload
  if (resolvedAt !== undefined) {
    metadata = { ...metadata, event_payload: eventPayload }
    unresolved = { ...content, metadata }
  }

  const storedSnapshot = metadata.event_payload[TQ_ORIGINAL_CONTENT_KEY]
  if (storedSnapshot === undefined) return unresolved
  const original = decodeOriginalContent(storedSnapshot)
  if (original === null) {
    logger.warn(
      { task_id: metadata.event_payload['task_id'] },
      'tq_original_content_decode_failed',
    )
    return unresolved
  }

  return {
    ...replacePrimaryContent(content, original),
    metadata: {
      ...metadata,
      event_payload: withoutOriginalContentSnapshot(metadata.event_payload),
    },
  }
}

/**
 * Resolving folds the message and records `resolvedAt`, even when the message
 * cannot be folded. A time already recorded is kept. Unresolving removes it.
 * A message without metadata is not changed by resolving.
 */
export const setSourceAlertResolved = (
  content: SlackMessageContent,
  resolved: boolean,
  resolvedAt: string = new Date().toISOString(),
): SlackMessageContent => {
  if (!resolved) return unfoldSource(content)
  if (content.metadata === undefined) return content

  const metadata: SlackMessageMetadata = {
    ...content.metadata,
    event_payload: {
      ...content.metadata.event_payload,
      [SOURCE_RESOLVED_AT_KEY]:
        content.metadata.event_payload[SOURCE_RESOLVED_AT_KEY] ?? resolvedAt,
    },
  }
  const recorded = { ...content, metadata }
  const storedSnapshot = metadata.event_payload[TQ_ORIGINAL_CONTENT_KEY]

  const original =
    storedSnapshot === undefined
      ? toOriginalContent(content)
      : decodeOriginalContent(storedSnapshot)
  if (original === null) {
    logger.warn(
      { task_id: metadata.event_payload['task_id'] },
      'tq_original_content_decode_failed',
    )
    return recorded
  }

  const snapshot =
    typeof storedSnapshot === 'string'
      ? storedSnapshot
      : encodeOriginalContent(original)
  const updatedMetadata = {
    ...metadata,
    event_payload: {
      ...metadata.event_payload,
      [TQ_ORIGINAL_CONTENT_KEY]: snapshot,
    },
  }
  if (!isWithinSlackMetadataSizeLimit(updatedMetadata)) {
    logger.warn(
      {
        task_id: metadata.event_payload['task_id'],
        metadata_bytes: Buffer.byteLength(
          JSON.stringify(updatedMetadata),
          'utf8',
        ),
      },
      'tq_original_content_snapshot_too_large',
    )
    return recorded
  }

  return {
    ...replacePrimaryContent(content, makeResolvedAppearance(original)),
    metadata: updatedMetadata,
  }
}
