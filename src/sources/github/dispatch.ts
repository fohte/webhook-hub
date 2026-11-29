import { randomUUID } from 'node:crypto'

import type {
  IssuesOpenedEvent,
  PullRequestClosedEvent,
  PullRequestOpenedEvent,
  StarCreatedEvent,
  WorkflowRunCompletedEvent,
} from '@octokit/webhooks-types'
import { errAsync, okAsync, type Result, ResultAsync } from 'neverthrow'

import type { GitHubClient } from '#github-client'
import { logger } from '#logger'
import { setSourceAlertResolved } from '#plugins/tq/alert-source-appearance'
import { addTqTaskStatus, createAlertTask } from '#plugins/tq/alert-task'
import { TQ_ORIGINAL_CONTENT_KEY } from '#plugins/tq/alert-task-snapshot'
import { type TqClient, type TqTaskRef } from '#plugins/tq/tq-client'
import {
  SlackApiError,
  type SlackBlock,
  type SlackMessageContent,
  type SlackMessageMetadata,
  type SlackNotifier,
} from '#slack'
import type { CiAlertRule } from '#sources/github/ci-alert-rules'
import {
  buildIssueNotification,
  extractIssueInput,
} from '#sources/github/handlers/issue'
import {
  buildPullRequestNotification,
  buildThirdPartyPullRequestNotification,
  extractPullRequestInput,
  extractThirdPartyPullRequestInput,
} from '#sources/github/handlers/pull-request'
import {
  buildStarNotification,
  extractStarInput,
} from '#sources/github/handlers/star'
import {
  buildWorkflowRunNotification,
  extractWorkflowRunInput,
  isEligibleWorkflowRun,
  type WorkflowRunInput,
} from '#sources/github/handlers/workflow-run'
import { isThirdParty } from '#sources/github/third-party'
import type { DispatchOutcome } from '#webhook-source'

export interface DispatchContext {
  deliveryId: string
  event: string
  notifier: SlackNotifier
  activityChannel: string
  githubClient: GitHubClient
  tqClient: TqClient
  tqWebUrl: string
  ciAlertRules: CiAlertRule[]
}

const workflowRunAlertLocks = new WeakMap<
  SlackNotifier,
  Map<string, Promise<void>>
>()

const withWorkflowRunAlertLock = (
  ctx: DispatchContext,
  input: WorkflowRunInput,
  branch: string,
  dispatchAlert: () => ResultAsync<DispatchOutcome, SlackApiError>,
): ResultAsync<DispatchOutcome, SlackApiError> => {
  const locks =
    workflowRunAlertLocks.get(ctx.notifier) ?? new Map<string, Promise<void>>()
  workflowRunAlertLocks.set(ctx.notifier, locks)

  const key = JSON.stringify([input.repo, input.workflowId, branch])
  const previous = locks.get(key) ?? Promise.resolve()
  let release = () => {}
  const lock = new Promise<void>((resolve) => {
    release = resolve
  })
  locks.set(key, lock)

  const finish = (): void => {
    if (locks.get(key) === lock) {
      locks.delete(key)
      if (locks.size === 0) workflowRunAlertLocks.delete(ctx.notifier)
    }
    release()
  }

  const queuedDispatch: Promise<Result<DispatchOutcome, SlackApiError>> =
    previous.then(async () => await dispatchAlert())

  return ResultAsync.fromPromise(
    queuedDispatch,
    (cause) => new SlackApiError('failed to dispatch workflow alert', cause),
  )
    .andThen((result) => result)
    .map((outcome) => {
      finish()
      return outcome
    })
    .mapErr((error) => {
      finish()
      return error
    })
}

interface ParsedEvent {
  name: string
  payload: unknown
}

const createWorkflowRunAlertMetadata = (
  input: Pick<WorkflowRunInput, 'repo' | 'workflowId' | 'runId'> & {
    branch: string
  },
  task: TqTaskRef | null,
): SlackMessageMetadata => ({
  event_type: 'alert_task',
  event_payload: {
    ...(task === null ? {} : { task_id: task.id, task_number: task.number }),
    github_repo: input.repo,
    github_workflow_id: input.workflowId,
    github_branch: input.branch,
    github_workflow_run_id: input.runId,
    github_alert_id: randomUUID(),
  },
})

const readWorkflowRunTaskRef = (message: {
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

const findReusableWorkflowRunTask = (
  ctx: DispatchContext,
  input: WorkflowRunInput,
  branch: string,
): ResultAsync<TqTaskRef | null, SlackApiError> =>
  ctx.notifier
    .findMessagesByMetadata(
      'alert_task',
      (payload) =>
        payload['github_repo'] === input.repo &&
        payload['github_workflow_id'] === input.workflowId &&
        payload['github_branch'] === branch &&
        payload['tq_task_status'] !== 'completed',
      { maxPages: 2 },
    )
    .map((messages) => {
      for (const message of messages) {
        const task = readWorkflowRunTaskRef(message)
        if (task !== null) return task
      }
      return null
    })

const resolveWorkflowRunAlerts = (
  ctx: DispatchContext,
  input: WorkflowRunInput,
): ResultAsync<DispatchOutcome, SlackApiError> => {
  if (!isEligibleWorkflowRun(input, ctx.ciAlertRules, true)) {
    return okAsync('filtered')
  }

  let resolvedAny = false
  const updateFailures: SlackApiError[] = []

  return ctx.notifier
    .findMessagesByMetadata(
      'alert_task',
      (payload) => {
        const alertId = payload['github_alert_id']
        const alertRunId = payload['github_workflow_run_id']
        return (
          payload['github_repo'] === input.repo &&
          payload['github_workflow_id'] === input.workflowId &&
          payload['github_branch'] === input.branch &&
          typeof alertRunId === 'number' &&
          alertRunId <= input.runId &&
          typeof alertId === 'string' &&
          payload[TQ_ORIGINAL_CONTENT_KEY] === undefined
        )
      },
      { maxPages: 2 },
    )
    .andThen((messages) => {
      const updates = messages.reduce<ResultAsync<void, SlackApiError>>(
        (pending, message) => {
          if (message.content === undefined) return pending

          const content = setSourceAlertResolved(message.content, true)
          if (content === message.content) return pending

          return pending.andThen(() =>
            ctx.notifier
              .updateMessage(message.ref, content)
              .map(() => {
                resolvedAny = true
                logger.info(
                  {
                    delivery_id: ctx.deliveryId,
                    event: 'workflow_run',
                    repo: input.repo,
                    workflow: input.workflow,
                    branch: input.branch,
                    run_id: input.runId,
                  },
                  'github_workflow_alert_resolved',
                )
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
          const message = `failed to update ${String(updateFailures.length)} GitHub workflow alerts`
          return errAsync(
            new SlackApiError(
              message,
              new AggregateError(updateFailures, message),
            ),
          )
        }
        return okAsync<DispatchOutcome>(resolvedAny ? 'notified' : 'filtered')
      })
    })
}

const hasAnyAction = (
  payload: unknown,
  actions: readonly string[],
): payload is { action: string } =>
  typeof payload === 'object' &&
  payload !== null &&
  'action' in payload &&
  typeof payload.action === 'string' &&
  actions.includes(payload.action)

export const dispatch = (
  ctx: DispatchContext,
  parsed: ParsedEvent,
): ResultAsync<DispatchOutcome, SlackApiError> => {
  switch (parsed.name) {
    case 'workflow_run': {
      if (!hasAnyAction(parsed.payload, ['completed']))
        return okAsync('ignored')
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- payload union refinement
      const typed = parsed.payload as WorkflowRunCompletedEvent
      const input = extractWorkflowRunInput(typed)
      if (input.conclusion === 'success') {
        return resolveWorkflowRunAlerts(ctx, input)
      }
      return buildWorkflowRunNotification(
        input,
        {
          githubClient: ctx.githubClient,
          tqClient: ctx.tqClient,
        },
        ctx.ciAlertRules,
      ).andThen((note) => {
        if (note === null) return okAsync<DispatchOutcome>('filtered')
        const { branch } = input
        if (branch === null) return okAsync<DispatchOutcome>('filtered')

        const extras = {
          delivery_id: ctx.deliveryId,
          event: 'workflow_run',
          repo: note.repo,
        }
        return withWorkflowRunAlertLock(ctx, input, branch, () =>
          findReusableWorkflowRunTask(ctx, input, branch)
            .orElse((error) => {
              logger.warn(
                { err: error, ...extras },
                'github_workflow_alert_lookup_failed',
              )
              return okAsync<TqTaskRef | null>(null)
            })
            .andThen((existingTask) =>
              existingTask === null
                ? createAlertTask(ctx.tqClient, note.task, extras)
                : okAsync(existingTask),
            )
            .andThen((task) => {
              const content = addTqTaskStatus(
                note.content,
                task,
                ctx.tqWebUrl,
                createWorkflowRunAlertMetadata(
                  {
                    repo: input.repo,
                    workflowId: input.workflowId,
                    branch,
                    runId: input.runId,
                  },
                  task,
                ),
              )
              return ctx.notifier.postMessage(content)
            })
            .map((): DispatchOutcome => {
              logger.info(
                {
                  delivery_id: ctx.deliveryId,
                  event: 'workflow_run',
                  repo: note.repo,
                  workflow: note.workflow,
                  url: note.url,
                },
                'slack_notified',
              )
              return 'notified'
            }),
        )
      })
    }
    case 'pull_request': {
      if (!hasAnyAction(parsed.payload, ['opened', 'closed']))
        return okAsync('ignored')
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- payload union refinement
      const typed = parsed.payload as
        PullRequestOpenedEvent | PullRequestClosedEvent
      const note = buildPullRequestNotification(extractPullRequestInput(typed))
      if (note === null) {
        if (typed.action !== 'opened' || !isThirdParty(typed))
          return okAsync('filtered')

        const activityNote = buildThirdPartyPullRequestNotification(
          extractThirdPartyPullRequestInput(typed),
        )
        return ctx.notifier
          .postMessage({
            text: activityNote.text,
            channel: ctx.activityChannel,
          })
          .map((): DispatchOutcome => {
            logger.info(
              {
                delivery_id: ctx.deliveryId,
                event: 'pull_request',
                repo: activityNote.repo,
                url: activityNote.url,
              },
              'slack_notified',
            )
            return 'notified'
          })
      }

      const content: SlackMessageContent = {
        text: note.text,
        color: note.color,
        metadata: note.metadata,
      }

      const posted: ResultAsync<void, SlackApiError> =
        note.state === 'opened'
          ? ctx.notifier.postMessage(content).map(() => undefined)
          : ctx.notifier
              .findMessageByMetadata(
                'security_pr',
                (p) => p['pr_url'] === note.url,
                { maxPages: 1 },
              )
              .andThen((existing) => {
                if (existing !== null) {
                  return ctx.notifier.updateMessage(existing.ref, content)
                }
                logger.info(
                  {
                    delivery_id: ctx.deliveryId,
                    event: 'pull_request',
                    state: note.state,
                    url: note.url,
                  },
                  'slack_original_not_found',
                )
                return ctx.notifier.postMessage(content).map(() => undefined)
              })

      return posted.map((): DispatchOutcome => {
        logger.info(
          {
            delivery_id: ctx.deliveryId,
            event: 'pull_request',
            state: note.state,
            repo: note.repo,
            url: note.url,
          },
          'slack_notified',
        )
        return 'notified'
      })
    }
    case 'star': {
      if (!hasAnyAction(parsed.payload, ['created'])) return okAsync('ignored')
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- payload union refinement
      const typed = parsed.payload as StarCreatedEvent
      const note = buildStarNotification(extractStarInput(typed))

      const content: SlackMessageContent = {
        text: note.text,
        channel: ctx.activityChannel,
      }

      return ctx.notifier.postMessage(content).map((): DispatchOutcome => {
        logger.info(
          {
            delivery_id: ctx.deliveryId,
            event: 'star',
            repo: note.repo,
            sender: note.sender,
          },
          'slack_notified',
        )
        return 'notified'
      })
    }
    case 'issues': {
      if (!hasAnyAction(parsed.payload, ['opened'])) return okAsync('ignored')
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- payload union refinement
      const typed = parsed.payload as IssuesOpenedEvent
      if (!isThirdParty(typed)) return okAsync('filtered')

      const note = buildIssueNotification(extractIssueInput(typed))
      return ctx.notifier
        .postMessage({ text: note.text, channel: ctx.activityChannel })
        .map((): DispatchOutcome => {
          logger.info(
            {
              delivery_id: ctx.deliveryId,
              event: 'issues',
              repo: note.repo,
              url: note.url,
            },
            'slack_notified',
          )
          return 'notified'
        })
    }
    default:
      return okAsync('ignored')
  }
}
