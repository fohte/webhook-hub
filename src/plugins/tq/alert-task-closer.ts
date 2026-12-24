import { captureWithFingerprint } from '@fohte/service-kit/observability'
import { okAsync, type ResultAsync } from 'neverthrow'

import { formatJst } from '#format-jst'
import { logger } from '#logger'
import {
  isAlertTaskClosed,
  markAlertTaskClosed,
  readAlertLockKey,
  withAlertLock,
} from '#plugins/tq/alert-task-reuse'
import {
  isSourceResolved,
  SOURCE_RESOLVED_AT_KEY,
  TQ_REOPENED_AT_KEY,
  TQ_TASK_CREATED_KEY,
} from '#plugins/tq/alert-task-snapshot'
import type { TqTaskCloser } from '#plugins/tq/tq-client'
import type { SlackApiError, SlackMessageMatch, SlackNotifier } from '#slack'

const CHECK_INTERVAL_MS = 60 * 60 * 1000
const QUIET_PERIOD_MS = 7 * 24 * 60 * 60 * 1000
const FAILURE_FINGERPRINT = 'webhook-hub.tq-task-auto-close-failed'

interface Closure {
  firedAt: number
  resolvedAt: number
}

const report = (error: Error, extras: Record<string, unknown>): void => {
  captureWithFingerprint(error, FAILURE_FINGERPRINT, { extras })
  logger.warn({ err: error, ...extras }, 'tq_task_auto_close_failed')
}

const findTaskMessages = (
  notifier: SlackNotifier,
  matches: (taskId: string) => boolean,
): ResultAsync<SlackMessageMatch[], SlackApiError> =>
  notifier.findMessagesByMetadata(
    ['alert_task', 'grafana_alert'],
    (payload) => {
      const taskId = payload['task_id']
      return typeof taskId === 'string' && matches(taskId)
    },
  )

const isRecovered = (payload: Record<string, unknown>): boolean =>
  isSourceResolved(payload) || payload['grafana_status'] === 'resolved'

const latestTime = (values: unknown[]): number =>
  Math.max(
    ...values
      .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
      .filter(Number.isFinite),
    -Infinity,
  )

const readFiredAt = ({ eventPayload, ref }: SlackMessageMatch): string => {
  const startsAt = eventPayload['starts_at']
  return typeof startsAt === 'string'
    ? startsAt
    : new Date(Number(ref.ts) * 1000).toISOString()
}

/** Returns null unless the task of these notifications is due to be closed. */
const readClosure = (messages: SlackMessageMatch[]): Closure | null => {
  const payloads = messages.map((message) => message.eventPayload)
  // Only the latest messages are searched, and a firing notification keeps its
  // place among them. The one the task was created for is the oldest, so seeing
  // it means no notification of the task is out of sight.
  if (!payloads.some((payload) => payload[TQ_TASK_CREATED_KEY] === true)) {
    return null
  }
  if (
    payloads.some(
      (payload) =>
        payload['tq_task_status'] === 'completed' || !isRecovered(payload),
    )
  ) {
    return null
  }

  const resolvedAt = latestTime(
    payloads.map((payload) => payload[SOURCE_RESOLVED_AT_KEY]),
  )
  if (resolvedAt === -Infinity || Date.now() - resolvedAt < QUIET_PERIOD_MS) {
    return null
  }

  const firedAt = latestTime(messages.map(readFiredAt))
  // A reopened task stays open until its alert fires again.
  const reopenedAt = latestTime(
    payloads.map((payload) => payload[TQ_REOPENED_AT_KEY]),
  )
  return firedAt > reopenedAt ? { firedAt, resolvedAt } : null
}

const formatComment = ({ firedAt, resolvedAt }: Closure): string =>
  [
    'alert が回復してから 7 日間再発しなかったため、このタスクを自動で閉じました。原因は確認していません。',
    '',
    `- 最後の発火: ${formatJst(new Date(firedAt).toISOString())}`,
    `- 回復: ${formatJst(new Date(resolvedAt).toISOString())}`,
  ].join('\n')

// Holding the locks of every linked alert keeps new firings out while the task
// is checked again and completed.
const completeIfStillDue = (
  notifier: SlackNotifier,
  tqClient: TqTaskCloser,
  taskId: string,
  messages: SlackMessageMatch[],
): ResultAsync<Closure | null, SlackApiError> => {
  const keys = new Map(
    messages.flatMap((message) => {
      const key = readAlertLockKey(message.eventPayload)
      return key === null ? [] : [[JSON.stringify(key), key] as const]
    }),
  )
  const complete = (): ResultAsync<Closure | null, SlackApiError> =>
    findTaskMessages(notifier, (id) => id === taskId).andThen((latest) => {
      const closure = readClosure(latest)
      if (closure === null) return okAsync(null)

      return tqClient
        .completeTask(taskId)
        .map(() => {
          markAlertTaskClosed(notifier, taskId)
          return closure
        })
        .orElse((error) => {
          // 409: already completed, or blocked by another task.
          if (error.status !== 409) report(error, { task_id: taskId })
          return okAsync(null)
        })
    })

  return [...keys.values()].reduce(
    (locked, key) => () =>
      withAlertLock(notifier, key, 'failed to close alert task', locked),
    complete,
  )()
}

const closeTask = (
  notifier: SlackNotifier,
  tqClient: TqTaskCloser,
  taskId: string,
  messages: SlackMessageMatch[],
): ResultAsync<void, SlackApiError> =>
  completeIfStillDue(notifier, tqClient, taskId, messages).andThen(
    (closure) => {
      if (closure === null) return okAsync(undefined)

      logger.info({ task_id: taskId }, 'tq_task_auto_closed')
      return tqClient
        .addTaskComment(taskId, formatComment(closure))
        .orElse((error) => {
          report(error, { task_id: taskId })
          return okAsync(undefined)
        })
    },
  )

const closeRecoveredAlertTasks = async (
  notifier: SlackNotifier,
  tqClient: TqTaskCloser,
): Promise<void> => {
  const found = await findTaskMessages(notifier, () => true)
  if (found.isErr()) {
    report(found.error, {})
    return
  }

  const tasks = Map.groupBy(found.value, (message) =>
    String(message.eventPayload['task_id']),
  )
  for (const [taskId, messages] of tasks) {
    if (isAlertTaskClosed(notifier, taskId) || readClosure(messages) === null) {
      continue
    }
    const closed = await closeTask(notifier, tqClient, taskId, messages)
    if (closed.isErr()) report(closed.error, { task_id: taskId })
  }
}

/**
 * Every hour, first after one hour, completes and comments on the tasks whose
 * alerts all recovered and have not fired again for seven days. `stop` also
 * waits for a running check.
 */
export const startAlertTaskCloser = (
  notifier: SlackNotifier,
  tqClient: TqTaskCloser,
): { stop: () => Promise<void> } => {
  let running: Promise<void> | null = null
  const timer = setInterval(() => {
    running ??= closeRecoveredAlertTasks(notifier, tqClient).finally(() => {
      running = null
    })
  }, CHECK_INTERVAL_MS)

  return {
    stop: async () => {
      clearInterval(timer)
      await running
    },
  }
}
