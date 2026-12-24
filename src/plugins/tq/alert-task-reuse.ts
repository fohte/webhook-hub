import { okAsync, type Result, ResultAsync } from 'neverthrow'

import { logger } from '#logger'
import { createAlertTask } from '#plugins/tq/alert-task'
import type { CreateTaskRequest } from '#plugins/tq/generated/tq-contract'
import type { TqClient, TqTaskRef } from '#plugins/tq/tq-client'
import {
  SlackApiError,
  type SlackBlock,
  type SlackHistorySearchOptions,
  type SlackMessageContent,
  type SlackNotifier,
} from '#slack'

const alertLocks = new WeakMap<SlackNotifier, Map<string, Promise<void>>>()

/** Serializes dispatches of the same alert within one process. */
export const withAlertLock = <T>(
  notifier: SlackNotifier,
  keyParts: readonly (string | number)[],
  failureMessage: string,
  dispatchAlert: () => ResultAsync<T, SlackApiError>,
): ResultAsync<T, SlackApiError> => {
  const locks = alertLocks.get(notifier) ?? new Map<string, Promise<void>>()
  alertLocks.set(notifier, locks)

  const key = JSON.stringify(keyParts)
  const previous = locks.get(key) ?? Promise.resolve()
  let release = () => {}
  const lock = new Promise<void>((resolve) => {
    release = resolve
  })
  locks.set(key, lock)

  const finish = (): void => {
    if (locks.get(key) === lock) {
      locks.delete(key)
      if (locks.size === 0) alertLocks.delete(notifier)
    }
    release()
  }

  const queuedDispatch: Promise<Result<T, SlackApiError>> = previous.then(
    async () => await dispatchAlert(),
  )

  return ResultAsync.fromPromise(
    queuedDispatch,
    (cause) => new SlackApiError(failureMessage, cause),
  )
    .andThen((result) => result)
    .map((value) => {
      finish()
      return value
    })
    .mapErr((error) => {
      finish()
      return error
    })
}

export const readAlertTaskRef = (message: {
  eventPayload: Record<string, unknown>
  content?: SlackMessageContent
}): TqTaskRef | null => {
  const id = message.eventPayload['task_id']
  if (typeof id !== 'string') return null

  const taskNumber = message.eventPayload['task_number']
  if (
    typeof taskNumber === 'number' &&
    Number.isSafeInteger(taskNumber) &&
    taskNumber > 0
  ) {
    return { id, number: taskNumber }
  }

  const content = message.content
  if (content === undefined) return null

  const blockTexts = (block: SlackBlock): string[] => {
    switch (block.type) {
      case 'header':
        return [block.text.text]
      case 'section':
        return [
          ...(block.text === undefined ? [] : [block.text.text]),
          ...(block.fields?.map(({ text }) => text) ?? []),
        ]
      case 'context':
        return block.elements.flatMap((element) =>
          element.type === 'mrkdwn' || element.type === 'plain_text'
            ? [element.text]
            : [],
        )
      case 'image':
        return []
    }
  }
  const text = [
    content.text,
    ...(content.blocks?.flatMap(blockTexts) ?? []),
    ...(content.additionalAttachments ?? []).flatMap((attachment) => [
      attachment.text,
      ...(attachment.blocks?.flatMap(blockTexts) ?? []),
    ]),
  ]
  const match = text
    .map((value) => /\/tasks\/([^|]+)\|tq #(\d+)>/u.exec(value))
    .find((candidate) => candidate?.[1] === id)
  if (match === undefined || match === null) return null

  const number = Number(match[2])
  return Number.isSafeInteger(number) && number > 0 ? { id, number } : null
}

interface AlertTaskQuery {
  eventType: string
  isSameAlert: (payload: Record<string, unknown>) => boolean
  history?: SlackHistorySearchOptions
  lookupFailureLog: string
  request: CreateTaskRequest
  extras: Record<string, unknown>
}

/**
 * Returns the uncompleted task of an earlier notification for the same alert,
 * or creates one. A failed lookup also creates one, so the alert still posts.
 */
export const findOrCreateAlertTask = (
  notifier: SlackNotifier,
  tqClient: TqClient,
  query: AlertTaskQuery,
): ResultAsync<TqTaskRef | null, never> =>
  notifier
    .findMessagesByMetadata(
      query.eventType,
      (payload) =>
        query.isSameAlert(payload) && payload['tq_task_status'] !== 'completed',
      query.history,
    )
    .map((messages) => {
      for (const message of messages) {
        const task = readAlertTaskRef(message)
        if (task !== null) return task
      }
      return null
    })
    .orElse((error) => {
      logger.warn({ err: error, ...query.extras }, query.lookupFailureLog)
      return okAsync<TqTaskRef | null>(null)
    })
    .andThen((existingTask) =>
      existingTask === null
        ? createAlertTask(tqClient, query.request, query.extras)
        : okAsync(existingTask),
    )
