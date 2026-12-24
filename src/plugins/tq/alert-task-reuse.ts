import { okAsync, type Result, ResultAsync } from 'neverthrow'

import { logger } from '#logger'
import { createAlertTask } from '#plugins/tq/alert-task'
import { TQ_TASK_CREATED_KEY } from '#plugins/tq/alert-task-snapshot'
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

export const grafanaAlertLockKey = (alertKey: string) =>
  ['grafana', alertKey] as const

export const sentryAlertLockKey = (issueId: string) =>
  ['sentry', issueId] as const

export const githubAlertLockKey = (
  repo: string,
  workflowId: number,
  branch: string,
) => ['github', repo, workflowId, branch] as const

/** The lock key of the alert a notification's metadata belongs to. */
export const readAlertLockKey = (
  payload: Record<string, unknown>,
): readonly (string | number)[] | null => {
  const {
    grafana_alert_key: grafanaKey,
    sentry_issue_id: issueId,
    github_repo: repo,
    github_workflow_id: workflowId,
    github_branch: branch,
  } = payload
  if (typeof grafanaKey === 'string') return grafanaAlertLockKey(grafanaKey)
  if (typeof issueId === 'string') return sentryAlertLockKey(issueId)
  return typeof repo === 'string' &&
    typeof workflowId === 'number' &&
    typeof branch === 'string'
    ? githubAlertLockKey(repo, workflowId, branch)
    : null
}

// Slack shows a task as open until tq's webhook for its completion is applied.
const closedTaskIds = new WeakMap<SlackNotifier, Set<string>>()

export const markAlertTaskClosed = (
  notifier: SlackNotifier,
  taskId: string,
): void => {
  const ids = closedTaskIds.get(notifier) ?? new Set<string>()
  closedTaskIds.set(notifier, ids.add(taskId))
}

export const isAlertTaskClosed = (
  notifier: SlackNotifier,
  taskId: string,
): boolean => closedTaskIds.get(notifier)?.has(taskId) ?? false

export const forgetClosedAlertTask = (
  notifier: SlackNotifier,
  taskId: string,
): void => {
  closedTaskIds.get(notifier)?.delete(taskId)
}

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

/** `created` is set on a task that no earlier notification has. */
export type AlertTaskRef = TqTaskRef & { created?: true }

/** The metadata fields that link a notification to its task. */
export const alertTaskRefPayload = (
  task: AlertTaskRef | null,
): Record<string, unknown> =>
  task === null
    ? {}
    : {
        task_id: task.id,
        task_number: task.number,
        ...(task.created === true ? { [TQ_TASK_CREATED_KEY]: true } : {}),
      }

interface AlertTaskQuery {
  eventType: string
  isSameAlert: (payload: Record<string, unknown>) => boolean
  // A notification posted while its task was being completed keeps a stale
  // `todo`, and reusing it would post another one.
  skipTasksSeenCompleted?: boolean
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
): ResultAsync<AlertTaskRef | null, never> =>
  notifier
    .findMessagesByMetadata(query.eventType, query.isSameAlert, query.history)
    .map((messages) => {
      const isCompleted = (message: (typeof messages)[number]) =>
        message.eventPayload['tq_task_status'] === 'completed'
      const completedIds = new Set(
        query.skipTasksSeenCompleted === true
          ? messages.filter(isCompleted).map((m) => m.eventPayload['task_id'])
          : [],
      )
      for (const message of messages) {
        if (
          isCompleted(message) ||
          completedIds.has(message.eventPayload['task_id'])
        )
          continue
        const task = readAlertTaskRef(message)
        if (task !== null && !isAlertTaskClosed(notifier, task.id)) {
          return task
        }
      }
      return null
    })
    .orElse((error) => {
      logger.warn({ err: error, ...query.extras }, query.lookupFailureLog)
      return okAsync<TqTaskRef | null>(null)
    })
    .andThen((existingTask) =>
      existingTask === null
        ? createAlertTask(tqClient, query.request, query.extras).map(
            (task): AlertTaskRef | null =>
              task === null ? null : { ...task, created: true },
          )
        : okAsync<AlertTaskRef>(existingTask),
    )
