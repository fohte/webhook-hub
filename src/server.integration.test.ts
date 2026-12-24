import { createHmac } from 'node:crypto'

import { Webhooks } from '@octokit/webhooks'
import { errAsync, okAsync, ResultAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import type { TqClient, TqTaskRef } from '#plugins/tq/tq-client'
import { createApp } from '#server'
import { requestJson, requestText } from '#server-test-support'
import type { SlackNotifier } from '#slack'
import { SlackApiError } from '#slack'
import { createGithubSource } from '#sources/github/index'
import { createSentrySource } from '#sources/sentry/index'

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint: vi.fn(),
}))

const GITHUB_SECRET = 'github-test-secret'
const SENTRY_SECRET = 'sentry-test-secret'
const ACTIVITY_CHANNEL = '#github_activity'
const TQ_WEB_URL = 'https://tq.fohte.net'
const TQ_TASK_REF = {
  id: '00000000-0000-4000-8000-000000000001',
  number: 42,
}

const createNotifier = () => {
  const postMessage = vi
    .fn<SlackNotifier['postMessage']>()
    .mockReturnValue(okAsync({ channel: 'C1', ts: '1' }))
  const notifier: SlackNotifier = {
    postMessage,
    updateMessage: vi.fn(),
    findMessageByMetadata: vi.fn(),
    findMessagesByMetadata: vi.fn(() => okAsync([])),
    uploadImage: vi.fn(),
  }
  return {
    notifier,
    postMessage,
  }
}

const createGithubClient = () => ({
  findPullRequestForCommit: vi.fn().mockReturnValue(okAsync(null)),
  findFailedStep: vi.fn().mockReturnValue(okAsync(null)),
  findCancelledWorkflowRun: vi
    .fn()
    .mockReturnValue(
      okAsync({ type: 'cancelled', step: null, annotationLookupError: null }),
    ),
})

const createTqClient = (): TqClient => ({
  createTask: vi.fn(() => okAsync(TQ_TASK_REF)),
  findTaskByGithubUrl: vi.fn(() => okAsync(null)),
})

const createTestApp = (
  notifier: SlackNotifier,
  sentryTqClient: TqClient = createTqClient(),
): ReturnType<typeof createApp> =>
  createApp({
    sources: [
      createGithubSource(
        GITHUB_SECRET,
        ACTIVITY_CHANNEL,
        createGithubClient(),
        createTqClient(),
        TQ_WEB_URL,
      ),
      createSentrySource(SENTRY_SECRET, sentryTqClient, TQ_WEB_URL),
    ],
    notifier,
  })

const signGithubBody = (body: string): Promise<string> =>
  new Webhooks({ secret: GITHUB_SECRET }).sign(body)

const signSentryBody = (body: string): string =>
  createHmac('sha256', SENTRY_SECRET).update(body, 'utf8').digest('hex')

const observePostMessage = <TResult, TCalls>(
  result: TResult,
  postMessageCalls: TCalls,
) => ({ result, postMessageCalls })

const normalizeGithubAlertIds = (
  calls: Array<Parameters<SlackNotifier['postMessage']>>,
): Array<Parameters<SlackNotifier['postMessage']>> =>
  calls.map(([content]): Parameters<SlackNotifier['postMessage']> => {
    const metadata = content.metadata
    if (metadata === undefined) return [content]

    const alertId = metadata.event_payload['github_alert_id']
    if (typeof alertId !== 'string') return [content]

    return [
      {
        ...content,
        metadata: {
          ...metadata,
          event_payload: {
            ...metadata.event_payload,
            github_alert_id: 'normalized-alert-id',
          },
        },
      },
    ]
  })

const observeWithEvents = <TResult>(result: TResult, events: string[]) => ({
  result,
  events,
})

const githubWorkflowRunFailureBody = JSON.stringify({
  action: 'completed',
  repository: {
    full_name: 'fohte/example',
    owner: { login: 'fohte' },
    name: 'example',
    default_branch: 'main',
  },
  workflow_run: {
    id: 1,
    workflow_id: 101,
    name: 'CI',
    event: 'push',
    head_branch: 'main',
    head_sha: 'abcdef1234567890abcdef1234567890abcdef12',
    head_commit: { message: 'fix: something' },
    display_title: 'fix: something',
    actor: { login: 'octocat' },
    triggering_actor: { login: 'octocat' },
    html_url: 'https://github.com/fohte/example/actions/runs/1',
    conclusion: 'failure',
    head_repository: {
      full_name: 'fohte/example',
    },
  },
})

const githubWorkflowRunFailureContent = {
  text: '🚨 CI failed',
  color: '#d73a49',
  blocks: [
    { type: 'header', text: { type: 'plain_text', text: '🚨 CI failed' } },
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
  additionalAttachments: [
    {
      text: '<https://tq.fohte.net/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
      color: '#2eb67d',
      blocks: [
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: '<https://tq.fohte.net/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
            },
          ],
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
  username: 'GitHub CI',
  iconUrl: 'https://avatars.githubusercontent.com/in/15368',
}

const sentryIssueAlertTriggeredBody = JSON.stringify({
  action: 'triggered',
  data: {
    event: {
      title: 'WidgetReadFault: catalog request failed',
      level: 'error',
      web_url: 'https://monitoring.example.test/issues/456',
      url: 'https://monitoring.example.test/api/0/projects/demo-team/widget-service/events/abc',
      culprit: 'src/widgets/read.ts in readWidget',
    },
    triggered_rule: 'widget failures',
  },
})

const sentryIssueAlertTriggeredContent = {
  text: 'WidgetReadFault: catalog request failed',
  color: '#d73a49',
  blocks: [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: 'WidgetReadFault: catalog request failed',
      },
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '`widget-service`' },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: '<https://monitoring.example.test/issues/456|View issue>',
        },
      ],
    },
  ],
  additionalAttachments: [
    {
      text: '<https://tq.fohte.net/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
      color: '#2eb67d',
      blocks: [
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: '<https://tq.fohte.net/tasks/00000000-0000-4000-8000-000000000001|tq #42> · todo',
            },
          ],
        },
      ],
    },
  ],
  metadata: {
    event_type: 'alert_task',
    event_payload: {
      task_id: '00000000-0000-4000-8000-000000000001',
      tq_task_status: 'todo',
      tq_task_status_reason: 'none',
    },
  },
  username: 'Sentry',
  iconUrl: 'https://avatars.githubusercontent.com/u/1396951?v=4',
}

describe('createApp with the real GitHub and Sentry sources', () => {
  it('notifies Slack for POST /github with a valid signature and a workflow_run failure on the default branch', async () => {
    const { notifier, postMessage } = createNotifier()
    const app = createTestApp(notifier)
    const body = githubWorkflowRunFailureBody

    const result = await requestJson(app, '/github', {
      method: 'POST',
      headers: {
        'X-GitHub-Delivery': 'delivery-1',
        'X-GitHub-Event': 'workflow_run',
        'X-Hub-Signature-256': await signGithubBody(body),
      },
      body,
    })

    expect(result).toEqual({
      status: 200,
      body: { ok: true, outcome: 'notified' },
    })
    expect(normalizeGithubAlertIds(postMessage.mock.calls)).toEqual([
      [githubWorkflowRunFailureContent],
    ])
  })

  it('notifies Slack for POST /sentry with a valid signature and a triggered event_alert', async () => {
    const { notifier, postMessage } = createNotifier()
    const app = createTestApp(notifier)
    const body = sentryIssueAlertTriggeredBody

    const result = await requestJson(app, '/sentry', {
      method: 'POST',
      headers: {
        'Request-ID': 'req-1',
        'Sentry-Hook-Resource': 'event_alert',
        'Sentry-Hook-Signature': signSentryBody(body),
      },
      body,
    })

    await app.drainBackgroundDispatches()

    expect(observePostMessage(result, postMessage.mock.calls)).toEqual({
      result: {
        status: 200,
        body: { ok: true },
      },
      postMessageCalls: [[sentryIssueAlertTriggeredContent]],
    })
  })

  it('returns a 2xx response before Sentry task creation completes', async () => {
    const taskCreationStarted = Promise.withResolvers<undefined>()
    const taskCreation = Promise.withResolvers<TqTaskRef>()
    const events: string[] = []
    const sentryTqClient: TqClient = {
      createTask: vi.fn(() => {
        events.push('task_creation_started')
        taskCreationStarted.resolve(undefined)
        return ResultAsync.fromSafePromise(taskCreation.promise)
      }),
      findTaskByGithubUrl: vi.fn(() => okAsync(null)),
    }
    const { notifier } = createNotifier()
    const app = createTestApp(notifier, sentryTqClient)

    const resultPromise = requestJson(app, '/sentry', {
      method: 'POST',
      headers: {
        'Request-ID': 'req-1',
        'Sentry-Hook-Resource': 'event_alert',
        'Sentry-Hook-Signature': signSentryBody(sentryIssueAlertTriggeredBody),
      },
      body: sentryIssueAlertTriggeredBody,
    }).then((result) => {
      events.push('response_returned')
      return result
    })
    await taskCreationStarted.promise

    const observation = observeWithEvents(await resultPromise, events)
    taskCreation.resolve(TQ_TASK_REF)
    await app.drainBackgroundDispatches()

    expect(observation).toEqual({
      result: { status: 200, body: { ok: true } },
      events: ['response_returned', 'task_creation_started'],
    })
  })

  it('returns 404 for a path with no registered source', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)

    const result = await requestText(app, '/unknown', {
      method: 'POST',
      body: '{}',
    })

    expect(result).toEqual({ status: 404, body: '404 Not Found' })
  })

  it('returns 401 for POST /github when the signature is invalid', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)

    const result = await requestJson(app, '/github', {
      method: 'POST',
      headers: {
        'X-GitHub-Delivery': 'delivery-1',
        'X-GitHub-Event': 'workflow_run',
        'X-Hub-Signature-256': `sha256=${'0'.repeat(64)}`,
      },
      body: githubWorkflowRunFailureBody,
    })

    expect(result).toEqual({
      status: 401,
      body: { error: 'invalid signature' },
    })
  })

  it('returns 400 for POST /github when required headers are missing', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)

    const result = await requestJson(app, '/github', {
      method: 'POST',
      body: githubWorkflowRunFailureBody,
    })

    expect(result).toEqual({
      status: 400,
      body: { error: 'missing required headers' },
    })
  })

  it('returns 400 for POST /github when the body is not valid JSON', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)
    const body = 'not json'

    const result = await requestJson(app, '/github', {
      method: 'POST',
      headers: {
        'X-GitHub-Delivery': 'delivery-1',
        'X-GitHub-Event': 'workflow_run',
        'X-Hub-Signature-256': await signGithubBody(body),
      },
      body,
    })

    expect(result).toEqual({ status: 400, body: { error: 'invalid json' } })
  })

  it('returns 401 for POST /sentry when the signature is invalid', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)

    const result = await requestJson(app, '/sentry', {
      method: 'POST',
      headers: {
        'Request-ID': 'req-1',
        'Sentry-Hook-Resource': 'event_alert',
        'Sentry-Hook-Signature': '0'.repeat(64),
      },
      body: sentryIssueAlertTriggeredBody,
    })

    expect(result).toEqual({
      status: 401,
      body: { error: 'invalid signature' },
    })
  })

  it('returns 400 for POST /sentry when required headers are missing', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)

    const result = await requestJson(app, '/sentry', {
      method: 'POST',
      body: sentryIssueAlertTriggeredBody,
    })

    expect(result).toEqual({
      status: 400,
      body: { error: 'missing required headers' },
    })
  })

  it('returns 400 for POST /sentry when the body is not valid JSON', async () => {
    const { notifier } = createNotifier()
    const app = createTestApp(notifier)
    const body = 'not json'

    const result = await requestJson(app, '/sentry', {
      method: 'POST',
      headers: {
        'Request-ID': 'req-1',
        'Sentry-Hook-Resource': 'event_alert',
        'Sentry-Hook-Signature': signSentryBody(body),
      },
      body,
    })

    expect(result).toEqual({ status: 400, body: { error: 'invalid json' } })
  })

  it('isolates a dispatch failure in the GitHub source from the Sentry source', async () => {
    const { notifier, postMessage } = createNotifier()
    postMessage.mockReturnValueOnce(errAsync(new SlackApiError('boom')))
    const app = createTestApp(notifier)

    const githubBody = githubWorkflowRunFailureBody
    await requestJson(app, '/github', {
      method: 'POST',
      headers: {
        'X-GitHub-Delivery': 'delivery-1',
        'X-GitHub-Event': 'workflow_run',
        'X-Hub-Signature-256': await signGithubBody(githubBody),
      },
      body: githubBody,
    })

    const sentryBody = sentryIssueAlertTriggeredBody
    await requestJson(app, '/sentry', {
      method: 'POST',
      headers: {
        'Request-ID': 'req-1',
        'Sentry-Hook-Resource': 'event_alert',
        'Sentry-Hook-Signature': signSentryBody(sentryBody),
      },
      body: sentryBody,
    })
    await app.drainBackgroundDispatches()

    expect(normalizeGithubAlertIds(postMessage.mock.calls)).toEqual([
      [githubWorkflowRunFailureContent],
      [sentryIssueAlertTriggeredContent],
    ])
  })
})
