import { errAsync, okAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { GitHubClient } from '#github-client'
import { TQ_ORIGINAL_CONTENT_KEY } from '#plugins/tq/alert-task-snapshot'
import { TqApiError } from '#plugins/tq/tq-api-error'
import type { TqClient } from '#plugins/tq/tq-client'
import {
  SlackApiError,
  type SlackHistorySearchOptions,
  type SlackMessageContent,
  type SlackNotifier,
} from '#slack'
import type { DispatchContext } from '#sources/github/dispatch'
import { dispatch } from '#sources/github/dispatch'
import type { DispatchOutcome } from '#webhook-source'

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint: vi.fn(),
}))

const NOW = '2026-02-03T04:05:06.000Z'
vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })

const createNotifier = () => ({
  postMessage: vi
    .fn<SlackNotifier['postMessage']>()
    .mockReturnValue(okAsync({ channel: 'C1', ts: '1' })),
  updateMessage: vi
    .fn<SlackNotifier['updateMessage']>()
    .mockReturnValue(okAsync(undefined)),
  findMessageByMetadata: vi
    .fn<SlackNotifier['findMessageByMetadata']>()
    .mockReturnValue(okAsync(null)),
  findMessagesByMetadata: vi
    .fn<SlackNotifier['findMessagesByMetadata']>()
    .mockReturnValue(okAsync([])),
  uploadImage: vi
    .fn<SlackNotifier['uploadImage']>()
    .mockReturnValue(okAsync('FIMAGE')),
})

const createGithubClient = (
  overrides: {
    pullRequest?: ReturnType<GitHubClient['findPullRequestForCommit']>
    cancelledRun?: ReturnType<GitHubClient['findCancelledWorkflowRun']>
  } = {},
) => ({
  findPullRequestForCommit: vi
    .fn()
    .mockReturnValue(overrides.pullRequest ?? okAsync(null)),
  findFailedStep: vi.fn().mockReturnValue(okAsync(null)),
  findCancelledWorkflowRun: vi
    .fn()
    .mockReturnValue(
      overrides.cancelledRun ??
        okAsync({ type: 'cancelled', step: null, annotationLookupError: null }),
    ),
})

const TQ_TASK_REF = {
  id: '00000000-0000-4000-8000-000000000001',
  number: 42,
}
const TQ_WEB_URL = 'https://tq.fohte.net'

const createTqClient = (
  result: ReturnType<TqClient['createTask']> = okAsync(TQ_TASK_REF),
  originTask: ReturnType<TqClient['findTaskByGithubUrl']> = okAsync(null),
) => ({
  createTask: vi.fn().mockReturnValue(result),
  findTaskByGithubUrl: vi
    .fn<TqClient['findTaskByGithubUrl']>()
    .mockReturnValue(originTask),
})

const workflowAlertContent = (options: {
  alertId: string
  runId: number
  repo?: string
  workflowId?: number
  branch?: string
  taskId?: string
  taskNumber?: number
  resolved?: boolean
}): SlackMessageContent => {
  const taskId = options.taskId ?? '00000000-0000-4000-8000-000000000007'
  const taskNumber = options.taskNumber ?? 7
  const taskLink = `<https://tasks.example.test/tasks/${taskId}|tq #${String(taskNumber)}>`

  return {
    text: 'CI failed',
    color: '#d73a49',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'CI failed' } },
      { type: 'section', text: { type: 'mrkdwn', text: 'Failure details' } },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: '<https://ci.example.test/runs/42|View run>',
          },
        ],
      },
    ],
    metadata: {
      event_type: 'alert_task',
      event_payload: {
        task_id: taskId,
        tq_task_status: 'todo',
        tq_task_status_reason: 'none',
        github_repo: options.repo ?? 'sample-org/ci-app',
        github_workflow_id: options.workflowId ?? 73,
        github_branch: options.branch ?? 'main',
        github_workflow_run_id: options.runId,
        github_alert_id: options.alertId,
        ...(options.resolved === true
          ? { [TQ_ORIGINAL_CONTENT_KEY]: 'stored-snapshot' }
          : {}),
      },
    },
    additionalAttachments: [
      {
        text: `${taskLink} · todo`,
        color: '#2eb67d',
        blocks: [
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: `${taskLink} · todo` }],
          },
        ],
      },
    ],
  }
}

interface WorkflowAlertMessage {
  eventType: string
  ref: { channel: string; ts: string }
  eventPayload: Record<string, unknown>
  content: SlackMessageContent | undefined
}

const workflowAlertMessage = (
  alertId: string,
  content: SlackMessageContent | undefined,
  eventPayload = content?.metadata?.event_payload ?? {},
): WorkflowAlertMessage => ({
  eventType: 'alert_task',
  ref: { channel: 'C1', ts: alertId },
  eventPayload,
  content,
})

const normalizeAlertContent = (
  content: SlackMessageContent,
): SlackMessageContent => {
  const metadata = content.metadata
  if (metadata === undefined) return content

  const eventPayload = { ...metadata.event_payload }
  if (typeof eventPayload['github_alert_id'] === 'string') {
    eventPayload['github_alert_id'] = 'normalized-alert-id'
  }
  if (typeof eventPayload[TQ_ORIGINAL_CONTENT_KEY] === 'string') {
    eventPayload[TQ_ORIGINAL_CONTENT_KEY] = 'normalized-snapshot'
  }

  return { ...content, metadata: { ...metadata, event_payload: eventPayload } }
}

const normalizePostMessageCalls = (
  calls: Array<[SlackMessageContent]>,
): Array<[SlackMessageContent]> =>
  calls.map(([content]) => [normalizeAlertContent(content)])

const expectedWorkflowRunAlertPost = (options: {
  repo: string
  workflow: string
  workflowId: number
  branch: string
  runId: number
  runUrl: string
  conclusion: 'failure' | 'cancelled'
  taskId: string
  taskNumber: number
  reused?: boolean
}): SlackMessageContent => {
  const state = options.conclusion === 'cancelled' ? 'cancelled' : 'failed'
  const header = `🚨 ${options.workflow} ${state}`
  const taskLink = `<${TQ_WEB_URL}/tasks/${options.taskId}|tq #${String(options.taskNumber)}>`
  return {
    text: header,
    color: '#d73a49',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: header } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Repository*\n${options.repo}` },
          { type: 'mrkdwn', text: '*起点の PR*\nfix: something' },
          { type: 'mrkdwn', text: '*失敗箇所*\n不明' },
          { type: 'mrkdwn', text: '*トリガー*\npush' },
        ],
      },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `<${options.runUrl}|View run>` }],
      },
    ],
    metadata: {
      event_type: 'alert_task',
      event_payload: {
        task_id: options.taskId,
        task_number: options.taskNumber,
        tq_task_status: 'todo',
        tq_task_status_reason: 'none',
        ...(options.reused === true ? {} : { tq_task_created: true }),
        github_repo: options.repo,
        github_workflow_id: options.workflowId,
        github_branch: options.branch,
        github_workflow_run_id: options.runId,
        github_alert_id: 'normalized-alert-id',
      },
    },
    additionalAttachments: [
      {
        text: `${taskLink} · todo`,
        color: '#2eb67d',
        blocks: [
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: `${taskLink} · todo` }],
          },
        ],
      },
    ],
    username: 'GitHub CI',
    iconUrl: 'https://avatars.githubusercontent.com/in/15368',
  }
}

const foldedWorkflowAlertContent = (
  content: SlackMessageContent,
): SlackMessageContent => ({
  text: '*~CI failed~*\n<https://ci.example.test/runs/42|View run>',
  color: '#2eb67d',
  blocks: [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*~CI failed~*' },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '<https://ci.example.test/runs/42|View run>',
        },
      ],
    },
  ],
  ...(content.metadata === undefined
    ? {}
    : {
        metadata: {
          ...content.metadata,
          event_payload: {
            ...content.metadata.event_payload,
            source_resolved_at: NOW,
            [TQ_ORIGINAL_CONTENT_KEY]: 'normalized-snapshot',
          },
        },
      }),
  ...(content.additionalAttachments === undefined
    ? {}
    : { additionalAttachments: content.additionalAttachments }),
})

const createContext = (
  event: string,
  notifier: DispatchContext['notifier'],
  tqClient = createTqClient(),
  tqWebUrl = TQ_WEB_URL,
  githubClient = createGithubClient(),
  ciAlertRules: DispatchContext['ciAlertRules'] = [],
): DispatchContext => ({
  deliveryId: 'delivery-1',
  event,
  notifier,
  activityChannel: '#github_activity',
  githubClient,
  tqClient,
  tqWebUrl,
  ciAlertRules,
})

const dispatchOutcome = async (
  ...args: Parameters<typeof dispatch>
): Promise<DispatchOutcome> => (await dispatch(...args))._unsafeUnwrap()

const observeDispatch = <TOutcome, TTaskCalls>(
  outcome: TOutcome,
  taskCalls: TTaskCalls,
  postMessageCalls: Array<[SlackMessageContent]>,
  findMessageCalls: number,
) => ({
  outcome,
  taskCalls,
  postMessageCalls: normalizePostMessageCalls(postMessageCalls),
  findMessageCalls,
})

const observeConfiguredFailureDispatch = (
  outcome: DispatchOutcome,
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
) => ({
  outcome,
  taskCalls: tqClient.createTask.mock.calls,
  slackTexts: notifier.postMessage.mock.calls.map(([content]) => content.text),
})

const observeWorkflowRunDispatch = (
  outcome: DispatchOutcome,
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
) => ({
  outcome,
  taskCalls: tqClient.createTask.mock.calls.length,
  slackPosts: notifier.postMessage.mock.calls.length,
})

const observeWorkflowTaskReuse = (
  outcome: DispatchOutcome,
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
) => ({
  outcome,
  taskCalls: tqClient.createTask.mock.calls,
  postMessageCalls: normalizePostMessageCalls(notifier.postMessage.mock.calls),
})

const observeConcurrentWorkflowRun = (
  outcomes: DispatchOutcome[],
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
) => ({
  outcomes,
  taskCalls: tqClient.createTask.mock.calls,
  postMessageCalls: normalizePostMessageCalls(notifier.postMessage.mock.calls),
})

const observeCancelledWorkflowRunDispatch = (
  outcome: DispatchOutcome,
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
  cancelledRunCalls: unknown,
) => ({
  ...observeWorkflowRunDispatch(outcome, tqClient, notifier),
  cancelledRunCalls,
})

const observeWorkflowRunResolution = (
  outcome: DispatchOutcome,
  notifier: ReturnType<typeof createNotifier>,
  tqClient: ReturnType<typeof createTqClient>,
) => ({
  outcome,
  updateRefs: notifier.updateMessage.mock.calls.map(([ref]) => ref),
  postMessages: notifier.postMessage.mock.calls,
  taskCalls: tqClient.createTask.mock.calls,
})

const observeWorkflowRunLookupFailure = (
  outcome: DispatchOutcome,
  tqClient: ReturnType<typeof createTqClient>,
  notifier: ReturnType<typeof createNotifier>,
) => ({
  outcome,
  taskCount: tqClient.createTask.mock.calls.length,
  slackPostCount: notifier.postMessage.mock.calls.length,
  lookupCalls: tqClient.findTaskByGithubUrl.mock.calls,
})

const observeWorkflowResolution = <TOutcome, TSearchCalls, TTaskCalls>(
  outcome: TOutcome,
  searchCalls: TSearchCalls,
  updateCalls: Array<Parameters<SlackNotifier['updateMessage']>>,
  postMessageCalls: Array<Parameters<SlackNotifier['postMessage']>>,
  taskCalls: TTaskCalls,
) => ({
  outcome,
  searchCalls,
  updateCalls: updateCalls.map(([ref, content]) => [
    ref,
    normalizeAlertContent(content),
  ]),
  postMessageCalls: normalizePostMessageCalls(postMessageCalls),
  taskCalls,
})

const observeWorkflowUpdateFailures = (
  error: SlackApiError,
  updateCalls: Array<Parameters<SlackNotifier['updateMessage']>>,
) => {
  const cause = error.cause
  return {
    error: {
      name: error.name,
      message: error.message,
      cause:
        cause instanceof AggregateError
          ? {
              name: cause.name,
              message: cause.message,
              errors: cause.errors.map((nested) =>
                nested instanceof Error
                  ? { name: nested.name, message: nested.message }
                  : String(nested),
              ),
            }
          : cause,
    },
    updateCalls: updateCalls.map(([ref, content]) => [
      ref,
      normalizeAlertContent(content),
    ]),
  }
}

const observeFilteredWorkflowRun = (
  outcome: DispatchOutcome,
  notifier: ReturnType<typeof createNotifier>,
  tqClient: ReturnType<typeof createTqClient>,
  githubClient: ReturnType<typeof createGithubClient>,
) => ({
  outcome,
  taskCalls: tqClient.createTask.mock.calls,
  originTaskLookupCalls: tqClient.findTaskByGithubUrl.mock.calls,
  failedStepCalls: githubClient.findFailedStep.mock.calls,
  pullRequestCalls: githubClient.findPullRequestForCommit.mock.calls,
  updateCalls: notifier.updateMessage.mock.calls,
  findMessageCalls: notifier.findMessageByMetadata.mock.calls,
  findMessagesCalls: notifier.findMessagesByMetadata.mock.calls,
  postMessageCalls: notifier.postMessage.mock.calls,
})

const workflowRunPayload = (overrides: {
  action?: string
  conclusion?: string
  headRepo?: string
  branch?: string | null
  defaultBranch?: string
  repoOwner?: string
  repoName?: string
  repo?: string
  workflowId?: number
  workflowName?: string
  runId?: number
  runUrl?: string
  actor?: string | null
}): unknown => ({
  action: overrides.action ?? 'completed',
  repository: {
    full_name:
      overrides.repo ??
      `${overrides.repoOwner ?? 'fohte'}/${overrides.repoName ?? 'example'}`,
    owner: { login: overrides.repoOwner ?? 'fohte' },
    name: overrides.repoName ?? 'example',
    default_branch: overrides.defaultBranch ?? 'main',
  },
  workflow_run: {
    id: overrides.runId ?? 1,
    workflow_id: overrides.workflowId ?? 101,
    name: overrides.workflowName ?? 'CI',
    event: 'push',
    head_branch: overrides.branch === undefined ? 'main' : overrides.branch,
    head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
    head_commit: { message: 'fix: something' },
    display_title: 'fix: something',
    actor:
      overrides.actor === null ? null : { login: overrides.actor ?? 'octocat' },
    triggering_actor: { login: 'octocat' },
    html_url:
      overrides.runUrl ?? 'https://github.com/fohte/example/actions/runs/1',
    conclusion: overrides.conclusion ?? 'failure',
    head_repository: {
      full_name:
        overrides.headRepo ??
        overrides.repo ??
        `${overrides.repoOwner ?? 'fohte'}/${overrides.repoName ?? 'example'}`,
    },
  },
})

const securityPullRequestPayload = (overrides: {
  action?: string
  merged?: boolean
}): unknown => ({
  action: overrides.action ?? 'opened',
  repository: { full_name: 'fohte/example' },
  pull_request: {
    title: 'fix(deps): update tauri [security]',
    head: { ref: 'renovate/tauri-vulnerability' },
    html_url: 'https://github.com/fohte/example/pull/1',
    merged: overrides.merged ?? false,
  },
})

const pullRequestPayload = (overrides: {
  action?: string
  senderLogin?: string
  senderType?: string
}): unknown => ({
  action: overrides.action ?? 'opened',
  repository: {
    full_name: 'fohte/example',
    owner: { login: 'fohte' },
  },
  pull_request: {
    title: 'feat: add a thing',
    head: { ref: 'feature/x' },
    html_url: 'https://github.com/fohte/example/pull/2',
    merged: false,
  },
  sender: {
    login: overrides.senderLogin ?? 'octocat',
    type: overrides.senderType ?? 'User',
  },
})

const issuesPayload = (overrides: {
  action?: string
  senderLogin?: string
  senderType?: string
}): unknown => ({
  action: overrides.action ?? 'opened',
  repository: {
    full_name: 'fohte/example',
    owner: { login: 'fohte' },
  },
  issue: {
    title: 'bug: something broke',
    html_url: 'https://github.com/fohte/example/issues/3',
  },
  sender: {
    login: overrides.senderLogin ?? 'octocat',
    type: overrides.senderType ?? 'User',
  },
})

describe('dispatch (workflow_run)', () => {
  it.each(['failure', 'cancelled'] as const)(
    'reuses a matching task for a %s run when it has not been completed',
    async (conclusion) => {
      const notifier = createNotifier()
      const tqClient = createTqClient()
      const completedAlert = workflowAlertContent({
        alertId: 'previous-completed',
        runId: 80,
        repo: 'sample-org/ci-app',
        workflowId: 73,
        branch: 'generated-sync-target',
        taskId: '11111111-1111-4111-8111-111111111111',
        taskNumber: 711,
      })
      const wrongBranchAlert = workflowAlertContent({
        alertId: 'previous-other-branch',
        runId: 81,
        repo: 'sample-org/ci-app',
        workflowId: 73,
        branch: 'release',
        taskId: '22222222-2222-4222-8222-222222222222',
        taskNumber: 712,
      })
      const wrongWorkflowAlert = workflowAlertContent({
        alertId: 'previous-other-workflow',
        runId: 81,
        repo: 'sample-org/ci-app',
        workflowId: 74,
        branch: 'generated-sync-target',
        taskId: '44444444-4444-4444-8444-444444444444',
        taskNumber: 714,
      })
      const wrongRepoAlert = workflowAlertContent({
        alertId: 'previous-other-repo',
        runId: 81,
        repo: 'sample-org/other-app',
        workflowId: 73,
        branch: 'generated-sync-target',
        taskId: '55555555-5555-4555-8555-555555555555',
        taskNumber: 715,
      })
      const openAlert = workflowAlertContent({
        alertId: 'previous-open',
        runId: 82,
        repo: 'sample-org/ci-app',
        workflowId: 73,
        branch: 'generated-sync-target',
        taskId: '33333333-3333-4333-8333-333333333333',
        taskNumber: 713,
      })
      const messages = [
        workflowAlertMessage('completed', completedAlert, {
          ...completedAlert.metadata?.event_payload,
          tq_task_status: 'completed',
        }),
        workflowAlertMessage('wrong-branch', wrongBranchAlert),
        workflowAlertMessage('wrong-workflow', wrongWorkflowAlert),
        workflowAlertMessage('wrong-repo', wrongRepoAlert),
        workflowAlertMessage('open', openAlert),
      ]
      notifier.findMessagesByMetadata.mockImplementation(
        (_eventType, matcher) =>
          okAsync(
            messages
              .filter((message) => matcher(message.eventPayload))
              .map((message) => ({
                ref: message.ref,
                eventPayload: message.eventPayload,
                ...(message.content === undefined
                  ? {}
                  : { content: message.content }),
              })),
          ),
      )

      const outcome = await dispatchOutcome(
        createContext(
          'workflow_run',
          notifier,
          tqClient,
          TQ_WEB_URL,
          undefined,
          [{ repo: 'sample-org/*', branch: 'generated-sync*' }],
        ),
        {
          name: 'workflow_run',
          payload: workflowRunPayload({
            repo: 'sample-org/ci-app',
            repoOwner: 'sample-org',
            repoName: 'ci-app',
            workflowId: 73,
            workflowName: 'CI Pipeline',
            branch: 'generated-sync-target',
            runId: 83,
            runUrl: 'https://github.com/sample-org/ci-app/actions/runs/83',
            conclusion,
          }),
        },
      )

      expect(observeWorkflowTaskReuse(outcome, tqClient, notifier)).toEqual({
        outcome: 'notified',
        taskCalls: [],
        postMessageCalls: [
          [
            expectedWorkflowRunAlertPost({
              repo: 'sample-org/ci-app',
              workflow: 'CI Pipeline',
              workflowId: 73,
              branch: 'generated-sync-target',
              runId: 83,
              runUrl: 'https://github.com/sample-org/ci-app/actions/runs/83',
              conclusion,
              taskId: '33333333-3333-4333-8333-333333333333',
              taskNumber: 713,
              reused: true,
            }),
          ],
        ],
      })
    },
  )

  it('serializes concurrent failures for the same workflow branch', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    let postedContent: SlackMessageContent | undefined
    notifier.findMessagesByMetadata.mockImplementation(
      (_eventType, matcher) => {
        if (postedContent?.metadata === undefined) return okAsync([])
        const eventPayload = postedContent.metadata.event_payload
        return okAsync(
          matcher(eventPayload)
            ? [
                {
                  ref: { channel: 'C1', ts: 'first-alert' },
                  eventPayload,
                  content: postedContent,
                },
              ]
            : [],
        )
      },
    )
    notifier.postMessage.mockImplementation((content) => {
      postedContent = content
      return okAsync({ channel: 'C1', ts: 'first-alert' })
    })
    const context = createContext('workflow_run', notifier, tqClient)
    const firstRun = workflowRunPayload({
      repo: 'sample-org/ci-app',
      repoOwner: 'sample-org',
      repoName: 'ci-app',
      workflowId: 73,
      workflowName: 'CI Pipeline',
      branch: 'main',
      runId: 91,
      runUrl: 'https://github.com/sample-org/ci-app/actions/runs/91',
    })
    const secondRun = workflowRunPayload({
      repo: 'sample-org/ci-app',
      repoOwner: 'sample-org',
      repoName: 'ci-app',
      workflowId: 73,
      workflowName: 'CI Pipeline',
      branch: 'main',
      runId: 92,
      runUrl: 'https://github.com/sample-org/ci-app/actions/runs/92',
    })
    const outcomes = await Promise.all([
      dispatchOutcome(context, { name: 'workflow_run', payload: firstRun }),
      dispatchOutcome(context, { name: 'workflow_run', payload: secondRun }),
    ])

    expect(observeConcurrentWorkflowRun(outcomes, tqClient, notifier)).toEqual({
      outcomes: ['notified', 'notified'],
      taskCalls: [
        [
          {
            title: 'sample-org/ci-app: CI Pipeline が失敗',
            description: `## なぜやるか

sample-org/ci-app の main で CI Pipeline が失敗している。

- 起点の PR: fix: something
- トリガー: push

## やること

失敗箇所を直す。

- 失敗箇所: 不明
- Run: https://github.com/sample-org/ci-app/actions/runs/91

## 完了条件

- [ ] main の CI Pipeline が成功する`,
            context: 'personal',
            labels: ['alert/ci', 'dev/ci-app'],
          },
        ],
      ],
      postMessageCalls: [
        [
          expectedWorkflowRunAlertPost({
            repo: 'sample-org/ci-app',
            workflow: 'CI Pipeline',
            workflowId: 73,
            branch: 'main',
            runId: 91,
            runUrl: 'https://github.com/sample-org/ci-app/actions/runs/91',
            conclusion: 'failure',
            taskId: TQ_TASK_REF.id,
            taskNumber: TQ_TASK_REF.number,
          }),
        ],
        [
          expectedWorkflowRunAlertPost({
            repo: 'sample-org/ci-app',
            workflow: 'CI Pipeline',
            workflowId: 73,
            branch: 'main',
            runId: 92,
            runUrl: 'https://github.com/sample-org/ci-app/actions/runs/92',
            conclusion: 'failure',
            taskId: TQ_TASK_REF.id,
            taskNumber: TQ_TASK_REF.number,
            reused: true,
          }),
        ],
      ],
    })
  })

  it('creates a new task when Slack alert lookup fails', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    notifier.findMessagesByMetadata.mockReturnValue(
      errAsync(new SlackApiError('Slack history unavailable')),
    )

    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier, tqClient),
      { name: 'workflow_run', payload: workflowRunPayload({}) },
    )

    expect(observeWorkflowTaskReuse(outcome, tqClient, notifier)).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'fohte/example: CI が失敗',
            description: `## なぜやるか

fohte/example の main で CI が失敗している。

- 起点の PR: fix: something
- トリガー: push

## やること

失敗箇所を直す。

- 失敗箇所: 不明
- Run: https://github.com/fohte/example/actions/runs/1

## 完了条件

- [ ] main の CI が成功する`,
            context: 'personal',
            labels: ['alert/ci', 'dev/example'],
          },
        ],
      ],
      postMessageCalls: [
        [
          expectedWorkflowRunAlertPost({
            repo: 'fohte/example',
            workflow: 'CI',
            workflowId: 101,
            branch: 'main',
            runId: 1,
            runUrl: 'https://github.com/fohte/example/actions/runs/1',
            conclusion: 'failure',
            taskId: TQ_TASK_REF.id,
            taskNumber: TQ_TASK_REF.number,
          }),
        ],
      ],
    })
  })

  it('posts to Slack and returns notified for a failed run on the default branch', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const resolvedAlert = workflowAlertContent({
      alertId: 'already-folded',
      runId: 99,
      resolved: true,
    })
    notifier.findMessageByMetadata.mockReturnValue(
      okAsync({
        ref: { channel: 'C1', ts: 'resolved-alert' },
        eventPayload: resolvedAlert.metadata?.event_payload ?? {},
        content: resolvedAlert,
      }),
    )

    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        'https://tasks.example.test',
      ),
      { name: 'workflow_run', payload: workflowRunPayload({}) },
    )

    expect(
      observeDispatch(
        outcome,
        tqClient.createTask.mock.calls,
        notifier.postMessage.mock.calls,
        notifier.findMessageByMetadata.mock.calls.length,
      ),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'fohte/example: CI が失敗',
            description: `## なぜやるか

fohte/example の main で CI が失敗している。

- 起点の PR: fix: something
- トリガー: push

## やること

失敗箇所を直す。

- 失敗箇所: 不明
- Run: https://github.com/fohte/example/actions/runs/1

## 完了条件

- [ ] main の CI が成功する`,
            context: 'personal',
            labels: ['alert/ci', 'dev/example'],
          },
        ],
      ],
      postMessageCalls: [
        [
          {
            text: '🚨 CI failed',
            color: '#d73a49',
            blocks: [
              {
                type: 'header',
                text: { type: 'plain_text', text: '🚨 CI failed' },
              },
              {
                type: 'section',
                fields: [
                  { type: 'mrkdwn', text: '*Repository*\nfohte/example' },
                  { type: 'mrkdwn', text: '*起点の PR*\nfix: something' },
                  { type: 'mrkdwn', text: '*失敗箇所*\n不明' },
                  { type: 'mrkdwn', text: '*トリガー*\npush' },
                ],
              },
              {
                type: 'context',
                elements: [
                  {
                    type: 'mrkdwn',
                    text: '<https://github.com/fohte/example/actions/runs/1|View run>',
                  },
                ],
              },
            ],
            metadata: {
              event_type: 'alert_task',
              event_payload: {
                task_id: '00000000-0000-4000-8000-000000000001',
                task_number: 42,
                tq_task_status: 'todo',
                tq_task_status_reason: 'none',
                tq_task_created: true,
                github_repo: 'fohte/example',
                github_workflow_id: 101,
                github_branch: 'main',
                github_workflow_run_id: 1,
                github_alert_id: 'normalized-alert-id',
              },
            },
            additionalAttachments: [
              {
                text: '<https://tasks.example.test/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
                color: '#2eb67d',
                blocks: [
                  {
                    type: 'context',
                    elements: [
                      {
                        type: 'mrkdwn',
                        text: '<https://tasks.example.test/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
                      },
                    ],
                  },
                ],
              },
            ],
            username: 'GitHub CI',
            iconUrl: 'https://avatars.githubusercontent.com/in/15368',
          },
        ],
      ],
      findMessageCalls: 0,
    })
  })

  it('notifies a failed run matched by configured rules', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier, tqClient, TQ_WEB_URL, undefined, [
        {
          repo: 'sample-org/*',
          branch: 'generated-sync*',
          actor: 'automation-bot[bot]',
        },
      ]),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          repo: 'sample-org/sample-app',
          repoOwner: 'sample-org',
          repoName: 'sample-app',
          branch: 'generated-sync/path-target',
          actor: 'automation-bot[bot]',
          runUrl: 'https://github.com/sample-org/sample-app/actions/runs/1',
        }),
      },
    )

    expect(
      observeConfiguredFailureDispatch(outcome, tqClient, notifier),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'sample-org/sample-app: CI が失敗',
            description: `## なぜやるか

sample-org/sample-app の generated-sync/path-target で CI が失敗している。

- 起点の PR: fix: something
- トリガー: push

## やること

失敗箇所を直す。

- 失敗箇所: 不明
- Run: https://github.com/sample-org/sample-app/actions/runs/1

## 完了条件

- [ ] generated-sync/path-target の CI が成功する`,
            context: 'personal',
            labels: ['alert/ci', 'dev/sample-app'],
          },
        ],
      ],
      slackTexts: ['🚨 CI failed'],
    })
  })

  it('posts a task and Slack alert for a cancelled run', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const githubClient = createGithubClient({
      cancelledRun: okAsync({
        type: 'cancelled',
        step: { job: 'deploy', step: 'Apply changes' },
        annotationLookupError: null,
      }),
    })
    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        TQ_WEB_URL,
        githubClient,
      ),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          conclusion: 'cancelled',
          repo: 'example-owner/example-repo',
          repoOwner: 'example-owner',
          repoName: 'example-repo',
          runUrl:
            'https://github.com/example-owner/example-repo/actions/runs/1',
        }),
      },
    )

    expect(
      observeCancelledWorkflowRunDispatch(
        outcome,
        tqClient,
        notifier,
        githubClient.findCancelledWorkflowRun.mock.calls,
      ),
    ).toEqual({
      outcome: 'notified',
      taskCalls: 1,
      slackPosts: 1,
      cancelledRunCalls: [['example-owner', 'example-repo', 1]],
    })
  })

  it('filters cancelled runs superseded by a higher priority run', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const githubClient = createGithubClient({
      cancelledRun: okAsync({
        type: 'superseded',
        annotationLookupError: null,
      }),
    })
    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        TQ_WEB_URL,
        githubClient,
      ),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          conclusion: 'cancelled',
          repo: 'example-owner/example-repo',
          repoOwner: 'example-owner',
          repoName: 'example-repo',
          runUrl:
            'https://github.com/example-owner/example-repo/actions/runs/1',
        }),
      },
    )

    expect(
      observeCancelledWorkflowRunDispatch(
        outcome,
        tqClient,
        notifier,
        githubClient.findCancelledWorkflowRun.mock.calls,
      ),
    ).toEqual({
      outcome: 'filtered',
      taskCalls: 0,
      slackPosts: 0,
      cancelledRunCalls: [['example-owner', 'example-repo', 1]],
    })
  })

  it.each([
    {
      name: 'a rule without an actor condition',
      rule: { repo: 'sample-org/*', branch: 'generated-sync*' },
      expected: { outcome: 'notified', taskCalls: 1, slackPosts: 1 },
    },
    {
      name: 'a rule with an actor condition',
      rule: {
        repo: 'sample-org/*',
        branch: 'generated-sync*',
        actor: 'automation-bot[bot]',
      },
      expected: { outcome: 'filtered', taskCalls: 0, slackPosts: 0 },
    },
  ])(
    'handles a workflow run without an actor for $name',
    async ({ rule, expected }) => {
      const notifier = createNotifier()
      const tqClient = createTqClient()
      const outcome = await dispatchOutcome(
        createContext(
          'workflow_run',
          notifier,
          tqClient,
          TQ_WEB_URL,
          undefined,
          [rule],
        ),
        {
          name: 'workflow_run',
          payload: workflowRunPayload({
            repo: 'sample-org/sample-app',
            repoOwner: 'sample-org',
            repoName: 'sample-app',
            branch: 'generated-sync/topic',
            actor: null,
          }),
        },
      )

      expect(observeWorkflowRunDispatch(outcome, tqClient, notifier)).toEqual(
        expected,
      )
    },
  )

  it.each(['failure', 'success'])(
    'filters a %s run with no branch when configured rules exist',
    async (conclusion) => {
      const notifier = createNotifier()
      const tqClient = createTqClient()
      const githubClient = createGithubClient()
      const outcome = await dispatchOutcome(
        createContext(
          'workflow_run',
          notifier,
          tqClient,
          TQ_WEB_URL,
          githubClient,
          [{ repo: 'sample-org/*', branch: '*' }],
        ),
        {
          name: 'workflow_run',
          payload: workflowRunPayload({
            conclusion,
            repo: 'sample-org/sample-app',
            repoOwner: 'sample-org',
            repoName: 'sample-app',
            branch: null,
          }),
        },
      )

      expect(
        observeFilteredWorkflowRun(outcome, notifier, tqClient, githubClient),
      ).toEqual({
        outcome: 'filtered',
        taskCalls: [],
        originTaskLookupCalls: [],
        failedStepCalls: [],
        pullRequestCalls: [],
        updateCalls: [],
        findMessageCalls: [],
        findMessagesCalls: [],
        postMessageCalls: [],
      })
    },
  )

  it('posts the CI alert without a task link when tq task creation fails', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient(
      errAsync(new TqApiError('TQ API unavailable', undefined)),
    )

    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier, tqClient),
      { name: 'workflow_run', payload: workflowRunPayload({}) },
    )

    expect(
      observeDispatch(
        outcome,
        tqClient.createTask.mock.calls,
        notifier.postMessage.mock.calls,
        notifier.findMessageByMetadata.mock.calls.length,
      ),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'fohte/example: CI が失敗',
            description: `## なぜやるか

fohte/example の main で CI が失敗している。

- 起点の PR: fix: something
- トリガー: push

## やること

失敗箇所を直す。

- 失敗箇所: 不明
- Run: https://github.com/fohte/example/actions/runs/1

## 完了条件

- [ ] main の CI が成功する`,
            context: 'personal',
            labels: ['alert/ci', 'dev/example'],
          },
        ],
      ],
      postMessageCalls: [
        [
          {
            text: '🚨 CI failed',
            color: '#d73a49',
            blocks: [
              {
                type: 'header',
                text: { type: 'plain_text', text: '🚨 CI failed' },
              },
              {
                type: 'section',
                fields: [
                  { type: 'mrkdwn', text: '*Repository*\nfohte/example' },
                  { type: 'mrkdwn', text: '*起点の PR*\nfix: something' },
                  { type: 'mrkdwn', text: '*失敗箇所*\n不明' },
                  { type: 'mrkdwn', text: '*トリガー*\npush' },
                ],
              },
              {
                type: 'context',
                elements: [
                  {
                    type: 'mrkdwn',
                    text: '<https://github.com/fohte/example/actions/runs/1|View run>',
                  },
                ],
              },
            ],
            metadata: {
              event_type: 'alert_task',
              event_payload: {
                github_repo: 'fohte/example',
                github_workflow_id: 101,
                github_branch: 'main',
                github_workflow_run_id: 1,
                github_alert_id: 'normalized-alert-id',
              },
            },
            username: 'GitHub CI',
            iconUrl: 'https://avatars.githubusercontent.com/in/15368',
          },
        ],
      ],
      findMessageCalls: 0,
    })
  })

  it('creates the CI task and posts to Slack when the origin task lookup fails', async () => {
    const notifier = createNotifier()
    const pullRequestUrl = 'https://github.com/sample-owner/sample-repo/pull/73'
    const tqClient = createTqClient(
      okAsync(TQ_TASK_REF),
      errAsync(new TqApiError('TQ API unavailable', undefined)),
    )
    const githubClient = createGithubClient({
      pullRequest: okAsync({
        number: 73,
        title: 'Repair dependency metadata',
        url: pullRequestUrl,
      }),
    })

    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        TQ_WEB_URL,
        githubClient,
      ),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          repo: 'sample-owner/sample-repo',
          repoOwner: 'sample-owner',
          repoName: 'sample-repo',
          runUrl: 'https://github.com/sample-owner/sample-repo/actions/runs/1',
        }),
      },
    )

    expect(
      observeWorkflowRunLookupFailure(outcome, tqClient, notifier),
    ).toEqual({
      outcome: 'notified',
      taskCount: 1,
      slackPostCount: 1,
      lookupCalls: [[pullRequestUrl]],
    })
  })

  it('folds every unresolved alert for the successful repo workflow and branch', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const firstAlert = workflowAlertContent({
      alertId: 'alert-first',
      runId: 401,
      taskId: '00000000-0000-4000-8000-000000000041',
      taskNumber: 41,
      branch: 'generated-sync-target',
    })
    const secondAlert = workflowAlertContent({
      alertId: 'alert-second',
      runId: 402,
      taskId: '00000000-0000-4000-8000-000000000042',
      taskNumber: 42,
      branch: 'generated-sync-target',
    })
    const alreadyFoldedAlert = workflowAlertContent({
      alertId: 'alert-folded',
      runId: 400,
      resolved: true,
    })
    const otherBranchAlert = workflowAlertContent({
      alertId: 'alert-other-branch',
      runId: 403,
      branch: 'release',
    })
    const otherWorkflowAlert = workflowAlertContent({
      alertId: 'alert-other-workflow',
      runId: 404,
      workflowId: 74,
    })
    const otherRepoAlert = workflowAlertContent({
      alertId: 'alert-other-repo',
      runId: 405,
      repo: 'sample-org/other-app',
    })
    const metadataOnlyAlert = workflowAlertContent({
      alertId: 'alert-metadata-only',
      runId: 399,
      branch: 'generated-sync-target',
    })
    const newerAlert = workflowAlertContent({
      alertId: 'alert-after-success',
      runId: 501,
    })
    // Too large to fold, so only the recovery time marks it as resolved.
    const unfoldableResolvedAlert = workflowAlertContent({
      alertId: 'alert-unfoldable',
      runId: 398,
      branch: 'generated-sync-target',
    })
    const messages = [
      workflowAlertMessage(
        'alert-metadata-only',
        undefined,
        metadataOnlyAlert.metadata?.event_payload ?? {},
      ),
      workflowAlertMessage('unfoldable-alert', unfoldableResolvedAlert, {
        ...unfoldableResolvedAlert.metadata?.event_payload,
        source_resolved_at: NOW,
      }),
      workflowAlertMessage('first-alert', firstAlert),
      workflowAlertMessage('second-alert', secondAlert),
      workflowAlertMessage('folded-alert', alreadyFoldedAlert),
      workflowAlertMessage('other-branch-alert', otherBranchAlert),
      workflowAlertMessage('other-workflow-alert', otherWorkflowAlert),
      workflowAlertMessage('other-repo-alert', otherRepoAlert),
      workflowAlertMessage('newer-alert', newerAlert),
    ]
    const searchCalls: Array<{
      eventTypes: string[]
      options: SlackHistorySearchOptions | undefined
      matchingAlertIds: string[]
    }> = []
    notifier.findMessagesByMetadata.mockImplementation(
      (
        eventType: string | readonly string[],
        payloadMatcher: (payload: Record<string, unknown>) => boolean,
        options?: SlackHistorySearchOptions,
      ) => {
        const eventTypes =
          typeof eventType === 'string' ? [eventType] : [...eventType]
        const matches = messages.filter(
          (message) =>
            eventTypes.includes(message.eventType) &&
            payloadMatcher(message.eventPayload),
        )
        searchCalls.push({
          eventTypes,
          options,
          matchingAlertIds: matches.map((message) =>
            String(message.eventPayload['github_alert_id']),
          ),
        })
        return okAsync(
          matches.map((match) => ({
            ref: match.ref,
            eventPayload: match.eventPayload,
            ...(match.content === undefined ? {} : { content: match.content }),
          })),
        )
      },
    )
    notifier.updateMessage.mockImplementation(
      (ref: { channel: string; ts: string }, content: SlackMessageContent) => {
        const message = messages.find(
          (candidate) => candidate.ref.ts === ref.ts,
        )
        if (message !== undefined) {
          message.content = content
          message.eventPayload = content.metadata?.event_payload ?? {}
        }
        return okAsync(undefined)
      },
    )

    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        TQ_WEB_URL,
        createGithubClient(),
        [
          {
            repo: 'sample-org/*',
            branch: 'generated-sync-*',
            actor: 'ci-bot',
          },
        ],
      ),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          conclusion: 'success',
          branch: 'generated-sync-target',
          actor: 'human',
          repoOwner: 'sample-org',
          repoName: 'ci-app',
          workflowId: 73,
          workflowName: 'CI Pipeline',
          runId: 500,
          runUrl: 'https://github.com/sample-org/ci-app/actions/runs/500',
        }),
      },
    )

    expect(
      observeWorkflowResolution(
        outcome,
        searchCalls,
        notifier.updateMessage.mock.calls,
        notifier.postMessage.mock.calls,
        tqClient.createTask.mock.calls,
      ),
    ).toEqual({
      outcome: 'notified',
      searchCalls: [
        {
          eventTypes: ['alert_task'],
          options: { maxPages: 2 },
          matchingAlertIds: [
            'alert-metadata-only',
            'alert-first',
            'alert-second',
          ],
        },
      ],
      updateCalls: [
        [
          { channel: 'C1', ts: 'first-alert' },
          normalizeAlertContent(foldedWorkflowAlertContent(firstAlert)),
        ],
        [
          { channel: 'C1', ts: 'second-alert' },
          normalizeAlertContent(foldedWorkflowAlertContent(secondAlert)),
        ],
      ],
      postMessageCalls: [],
      taskCalls: [],
    })
  })

  it('resolves alerts for a successful run without an actor', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const alert = workflowAlertContent({
      alertId: 'existing-alert',
      runId: 401,
      repo: 'sample-org/ci-app',
      workflowId: 73,
      branch: 'generated-sync-target',
    })
    notifier.findMessagesByMetadata.mockReturnValue(
      okAsync([
        {
          ref: { channel: 'C1', ts: 'active-alert' },
          eventPayload: alert.metadata?.event_payload ?? {},
          content: alert,
        },
      ]),
    )

    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier, tqClient, TQ_WEB_URL, undefined, [
        {
          repo: 'sample-org/*',
          branch: 'generated-sync*',
          actor: 'automation-bot[bot]',
        },
      ]),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          conclusion: 'success',
          repo: 'sample-org/ci-app',
          repoOwner: 'sample-org',
          repoName: 'ci-app',
          workflowId: 73,
          runId: 500,
          branch: 'generated-sync-target',
          actor: null,
        }),
      },
    )

    expect(observeWorkflowRunResolution(outcome, notifier, tqClient)).toEqual({
      outcome: 'notified',
      updateRefs: [{ channel: 'C1', ts: 'active-alert' }],
      postMessages: [],
      taskCalls: [],
    })
  })

  it('returns filtered without posting when a successful run has no unresolved alert', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const searchCalls: Array<{
      eventTypes: string[]
      options: SlackHistorySearchOptions | undefined
      matchingAlertIds: string[]
    }> = []
    notifier.findMessagesByMetadata.mockImplementation(
      (eventType, _payloadMatcher, options) => {
        searchCalls.push({
          eventTypes:
            typeof eventType === 'string' ? [eventType] : [...eventType],
          options,
          matchingAlertIds: [],
        })
        return okAsync([])
      },
    )

    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier, tqClient),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({ conclusion: 'success', runId: 500 }),
      },
    )

    expect(
      observeWorkflowResolution(
        outcome,
        searchCalls,
        notifier.updateMessage.mock.calls,
        notifier.postMessage.mock.calls,
        tqClient.createTask.mock.calls,
      ),
    ).toEqual({
      outcome: 'filtered',
      searchCalls: [
        {
          eventTypes: ['alert_task'],
          options: { maxPages: 2 },
          matchingAlertIds: [],
        },
      ],
      updateCalls: [],
      postMessageCalls: [],
      taskCalls: [],
    })
  })

  it('returns ignored without posting when the action is not completed', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('workflow_run', notifier),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({ action: 'requested' }),
      },
    )

    expect(outcome).toBe('ignored')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('returns filtered without posting for a run outside the notification criteria', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const githubClient = createGithubClient()

    const outcome = await dispatchOutcome(
      createContext(
        'workflow_run',
        notifier,
        tqClient,
        TQ_WEB_URL,
        githubClient,
      ),
      {
        name: 'workflow_run',
        payload: workflowRunPayload({
          conclusion: 'success',
          branch: 'feature/temporary',
        }),
      },
    )

    expect(
      observeFilteredWorkflowRun(outcome, notifier, tqClient, githubClient),
    ).toEqual({
      outcome: 'filtered',
      taskCalls: [],
      originTaskLookupCalls: [],
      failedStepCalls: [],
      pullRequestCalls: [],
      updateCalls: [],
      findMessageCalls: [],
      findMessagesCalls: [],
      postMessageCalls: [],
    })
  })

  it('continues folding alerts and aggregates all update failures', async () => {
    const notifier = createNotifier()
    const firstAlert = workflowAlertContent({
      alertId: 'alert-first',
      runId: 401,
    })
    const secondAlert = workflowAlertContent({
      alertId: 'alert-second',
      runId: 402,
    })
    const thirdAlert = workflowAlertContent({
      alertId: 'alert-third',
      runId: 403,
    })
    notifier.findMessagesByMetadata.mockReturnValue(
      okAsync([
        {
          ref: { channel: 'C1', ts: 'first-alert' },
          eventPayload: firstAlert.metadata?.event_payload ?? {},
          content: firstAlert,
        },
        {
          ref: { channel: 'C1', ts: 'second-alert' },
          eventPayload: secondAlert.metadata?.event_payload ?? {},
          content: secondAlert,
        },
        {
          ref: { channel: 'C1', ts: 'third-alert' },
          eventPayload: thirdAlert.metadata?.event_payload ?? {},
          content: thirdAlert,
        },
      ]),
    )
    notifier.updateMessage.mockImplementation((ref) => {
      if (ref.ts === 'first-alert')
        return errAsync(new SlackApiError('first update failed'))
      if (ref.ts === 'third-alert')
        return errAsync(new SlackApiError('third update failed'))
      return okAsync(undefined)
    })

    const result = await dispatch(createContext('workflow_run', notifier), {
      name: 'workflow_run',
      payload: workflowRunPayload({
        conclusion: 'success',
        repoOwner: 'sample-org',
        repoName: 'ci-app',
        workflowId: 73,
        runId: 500,
      }),
    })
    const error = result._unsafeUnwrapErr()
    expect(
      observeWorkflowUpdateFailures(error, notifier.updateMessage.mock.calls),
    ).toEqual({
      error: {
        name: 'SlackApiError',
        message: 'failed to update 2 GitHub workflow alerts',
        cause: {
          name: 'AggregateError',
          message: 'failed to update 2 GitHub workflow alerts',
          errors: [
            { name: 'SlackApiError', message: 'first update failed' },
            { name: 'SlackApiError', message: 'third update failed' },
          ],
        },
      },
      updateCalls: [
        [
          { channel: 'C1', ts: 'first-alert' },
          normalizeAlertContent(foldedWorkflowAlertContent(firstAlert)),
        ],
        [
          { channel: 'C1', ts: 'second-alert' },
          normalizeAlertContent(foldedWorkflowAlertContent(secondAlert)),
        ],
        [
          { channel: 'C1', ts: 'third-alert' },
          normalizeAlertContent(foldedWorkflowAlertContent(thirdAlert)),
        ],
      ],
    })
  })
})

describe('dispatch (pull_request)', () => {
  it('posts to Slack and returns notified when a security PR is opened', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: securityPullRequestPayload({ action: 'opened' }),
      },
    )

    expect(outcome).toBe('notified')
    expect(notifier.postMessage).toHaveBeenCalledExactlyOnceWith({
      text: [
        ':lock: *Security PR opened on `fohte/example`*',
        '*fix(deps): update tauri [security]*',
        '<https://github.com/fohte/example/pull/1|View pull request>',
      ].join('\n'),
      color: '#36a64f',
      metadata: {
        event_type: 'security_pr',
        event_payload: { pr_url: 'https://github.com/fohte/example/pull/1' },
      },
    })
    expect(notifier.findMessageByMetadata).not.toHaveBeenCalled()
  })

  it('updates the existing Slack message when a security PR is closed and one is found', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(
      okAsync({
        ref: { channel: 'C1', ts: 'existing-ts' },
        eventPayload: {
          pr_url: 'https://code.example.test/team/demo/pull/7',
        },
      }),
    )

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: securityPullRequestPayload({
          action: 'closed',
          merged: true,
        }),
      },
    )

    expect(outcome).toBe('notified')
    expect(notifier.updateMessage).toHaveBeenCalledExactlyOnceWith(
      { channel: 'C1', ts: 'existing-ts' },
      {
        text: [
          ':lock: *Security PR merged on `fohte/example`*',
          '*fix(deps): update tauri [security]*',
          '<https://github.com/fohte/example/pull/1|View pull request>',
        ].join('\n'),
        color: '#6f42c1',
        metadata: {
          event_type: 'security_pr',
          event_payload: {
            pr_url: 'https://github.com/fohte/example/pull/1',
          },
        },
      },
    )
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('falls back to posting a new Slack message when a security PR is closed and no original is found', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(okAsync(null))

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: securityPullRequestPayload({
          action: 'closed',
          merged: false,
        }),
      },
    )

    expect(outcome).toBe('notified')
    expect(notifier.updateMessage).not.toHaveBeenCalled()
    expect(notifier.postMessage).toHaveBeenCalledExactlyOnceWith({
      text: [
        ':lock: *Security PR closed on `fohte/example`*',
        '*fix(deps): update tauri [security]*',
        '<https://github.com/fohte/example/pull/1|View pull request>',
      ].join('\n'),
      color: '#d73a49',
      metadata: {
        event_type: 'security_pr',
        event_payload: { pr_url: 'https://github.com/fohte/example/pull/1' },
      },
    })
  })

  it('returns ignored without posting for an unrelated action', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: securityPullRequestPayload({ action: 'synchronize' }),
      },
    )

    expect(outcome).toBe('ignored')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('posts to the activity channel and returns notified when a third-party pull request is opened', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      { name: 'pull_request', payload: pullRequestPayload({}) },
    )

    expect(outcome).toBe('notified')
    expect(notifier.postMessage).toHaveBeenCalledExactlyOnceWith({
      text: [
        ':speech_balloon: *New pull request opened on `fohte/example` by `octocat`*',
        '*feat: add a thing*',
        '<https://github.com/fohte/example/pull/2|View pull request>',
      ].join('\n'),
      channel: '#github_activity',
    })
  })

  it('returns filtered without posting when a pull request is opened by a bot', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: pullRequestPayload({
          senderLogin: 'renovate[bot]',
          senderType: 'Bot',
        }),
      },
    )

    expect(outcome).toBe('filtered')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('returns filtered without posting when a pull request is opened by the repository owner', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: pullRequestPayload({ senderLogin: 'fohte' }),
      },
    )

    expect(outcome).toBe('filtered')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('returns filtered without posting when a third-party pull request is closed', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(
      createContext('pull_request', notifier),
      {
        name: 'pull_request',
        payload: pullRequestPayload({ action: 'closed' }),
      },
    )

    expect(outcome).toBe('filtered')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('propagates a findMessageByMetadata failure without posting or updating', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(
      errAsync(new SlackApiError('boom')),
    )

    const result = await dispatch(createContext('pull_request', notifier), {
      name: 'pull_request',
      payload: securityPullRequestPayload({
        action: 'closed',
        merged: true,
      }),
    })

    expect(result._unsafeUnwrapErr()).toEqual(new SlackApiError('boom'))
    expect(notifier.updateMessage).not.toHaveBeenCalled()
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })
})

const starPayload = (overrides: { action?: string }): unknown => ({
  action: overrides.action ?? 'created',
  repository: {
    full_name: 'fohte/example',
    html_url: 'https://github.com/fohte/example',
  },
  sender: { login: 'octocat' },
})

describe('dispatch (star)', () => {
  it('posts to the activity channel and returns notified when a repository is starred', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('star', notifier), {
      name: 'star',
      payload: starPayload({}),
    })

    expect(outcome).toBe('notified')
    expect(notifier.postMessage).toHaveBeenCalledExactlyOnceWith({
      text: [
        ':star: *`fohte/example` was starred by `octocat`*',
        '<https://github.com/fohte/example|View repository>',
      ].join('\n'),
      channel: '#github_activity',
    })
  })

  it('returns ignored without posting when the star is removed', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('star', notifier), {
      name: 'star',
      payload: starPayload({ action: 'deleted' }),
    })

    expect(outcome).toBe('ignored')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })
})

describe('dispatch (issues)', () => {
  it('posts to the activity channel and returns notified when a third-party issue is opened', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('issues', notifier), {
      name: 'issues',
      payload: issuesPayload({}),
    })

    expect(outcome).toBe('notified')
    expect(notifier.postMessage).toHaveBeenCalledExactlyOnceWith({
      text: [
        ':speech_balloon: *New issue opened on `fohte/example` by `octocat`*',
        '*bug: something broke*',
        '<https://github.com/fohte/example/issues/3|View issue>',
      ].join('\n'),
      channel: '#github_activity',
    })
  })

  it('returns filtered without posting when an issue is opened by a bot', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('issues', notifier), {
      name: 'issues',
      payload: issuesPayload({
        senderLogin: 'dependabot[bot]',
        senderType: 'Bot',
      }),
    })

    expect(outcome).toBe('filtered')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('returns filtered without posting when an issue is opened by the repository owner', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('issues', notifier), {
      name: 'issues',
      payload: issuesPayload({ senderLogin: 'fohte' }),
    })

    expect(outcome).toBe('filtered')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })

  it('returns ignored without posting for an unrelated action', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('issues', notifier), {
      name: 'issues',
      payload: issuesPayload({ action: 'closed' }),
    })

    expect(outcome).toBe('ignored')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })
})

describe('dispatch (unrecognized event)', () => {
  it('returns ignored without posting', async () => {
    const notifier = createNotifier()

    const outcome = await dispatchOutcome(createContext('ping', notifier), {
      name: 'ping',
      payload: {},
    })

    expect(outcome).toBe('ignored')
    expect(notifier.postMessage).not.toHaveBeenCalled()
  })
})
