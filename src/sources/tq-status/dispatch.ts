import { errAsync, okAsync, type ResultAsync } from 'neverthrow'

import { formatTqTaskStatus, updateTqTaskStatus } from '#plugins/tq/alert-task'
import { forgetClosedAlertTask } from '#plugins/tq/alert-task-reuse'
import { TaskStatusChangedWebhookEvent } from '#plugins/tq/generated/tq-contract'
import { SlackApiError, type SlackNotifier } from '#slack'
import type { DispatchOutcome } from '#webhook-source'

const findAlertMessages = (notifier: SlackNotifier, taskId: string) =>
  notifier.findMessagesByMetadata(
    ['alert_task', 'grafana_alert'],
    (payload) => payload['task_id'] === taskId,
  )

export const dispatchTqTaskStatusChanged = (
  notifier: SlackNotifier,
  tqWebUrl: string,
  payload: unknown,
): ResultAsync<DispatchOutcome, SlackApiError> => {
  const parsed = TaskStatusChangedWebhookEvent.safeParse(payload)
  if (!parsed.success) return okAsync<DispatchOutcome>('ignored')

  const { task, occurredAt } = parsed.data
  if (task.status === 'todo') forgetClosedAlertTask(notifier, task.id)
  return findAlertMessages(notifier, task.id).andThen((messages) => {
    const statusInfo = {
      task: { id: task.id, number: task.number },
      status: task.status,
      statusReason: task.statusReason,
      occurredAt,
      ...(task.duplicateOfTask === undefined
        ? {}
        : { duplicateOfTask: task.duplicateOfTask }),
    }
    const status = formatTqTaskStatus(statusInfo, tqWebUrl)
    const updateFailures: SlackApiError[] = []
    let updatedAny = false

    const updates = messages.reduce<ResultAsync<void, SlackApiError>>(
      (pending, message) => {
        const content = message.content
        if (content === undefined) return pending

        return pending.andThen(() =>
          notifier
            .updateMessage(
              message.ref,
              updateTqTaskStatus(content, status, statusInfo),
            )
            .map(() => {
              updatedAny = true
            })
            .orElse((error) => {
              updateFailures.push(error)
              return okAsync(undefined)
            }),
        )
      },
      okAsync(undefined),
    )

    return updates.andThen(() => {
      if (updateFailures.length > 0) {
        const message = `failed to update ${String(updateFailures.length)} tq task alerts`
        return errAsync(
          new SlackApiError(
            message,
            new AggregateError(updateFailures, message),
          ),
        )
      }
      return okAsync<DispatchOutcome>(updatedAny ? 'notified' : 'ignored')
    })
  })
}
