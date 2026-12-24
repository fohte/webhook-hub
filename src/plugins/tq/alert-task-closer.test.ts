import { captureWithFingerprint } from '@fohte/service-kit/observability'
import { errAsync, okAsync, ResultAsync } from 'neverthrow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startAlertTaskCloser } from '#plugins/tq/alert-task-closer'
import { createSlackHistory } from '#plugins/tq/alert-task-test-support'
import {
  TqApiError,
  type TqClient,
  type TqTaskCloser,
} from '#plugins/tq/tq-client'
import type { SlackNotifier } from '#slack'
import { dispatch as dispatchGrafana } from '#sources/grafana/dispatch'
import { dispatch as dispatchSentry } from '#sources/sentry/dispatch'
import { dispatchTqTaskStatusChanged } from '#sources/tq-status/dispatch'

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint: vi.fn(),
}))

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const START = '2026-01-01T00:00:00.000Z'
const TQ_WEB_URL = 'https://tasks.example.test'

const comment = (firedAt: string, resolvedAt: string): string =>
  [
    'alert が回復してから 7 日間再発しなかったため、このタスクを自動で閉じました。原因は確認していません。',
    '',
    `- 最後の発火: ${firedAt}`,
    `- 回復: ${resolvedAt}`,
  ].join('\n')

const setup = () => {
  const notifier: SlackNotifier = {
    ...createSlackHistory(),
    uploadImage: () => okAsync('FIMAGE'),
  }
  let created = 0
  const createTask = vi.fn<TqClient['createTask']>(() => {
    created += 1
    return okAsync({ id: `task-${String(created)}`, number: created })
  })
  const completeTask = vi.fn<TqTaskCloser['completeTask']>(() =>
    okAsync(undefined),
  )
  const addTaskComment = vi.fn<TqTaskCloser['addTaskComment']>(() =>
    okAsync(undefined),
  )
  const tqClient = {
    createTask,
    findTaskByGithubUrl: () => okAsync(null),
    completeTask,
    addTaskComment,
  }
  const closer = startAlertTaskCloser(notifier, tqClient)
  const context = {
    deliveryId: 'delivery',
    eventName: 'alerting',
    notifier,
    tqClient,
    tqWebUrl: TQ_WEB_URL,
  }

  const grafana = async (
    status: 'firing' | 'resolved',
    name = 'Queue depth',
    endsAt = new Date().toISOString(),
  ): Promise<void> => {
    const now = new Date().toISOString()
    const result = await dispatchGrafana(context, {
      alerts: [
        {
          status,
          labels: { alertname: name },
          annotations: {},
          fingerprint: `fp-${name}`,
          startsAt: status === 'firing' ? now : startedAt.get(name),
          ...(status === 'resolved' ? { endsAt } : {}),
        },
      ],
    })
    if (status === 'firing') startedAt.set(name, now)
    result._unsafeUnwrap()
  }
  const startedAt = new Map<string, string>()

  const sentry = async (
    resource: 'event_alert' | 'issue',
    action: string,
  ): Promise<void> => {
    const result = await dispatchSentry(context, {
      resource,
      payload:
        resource === 'issue'
          ? { action, data: { issue: { id: 'issue-example' } } }
          : {
              action,
              data: {
                event: { issue_id: 'issue-example', title: 'Example error' },
              },
            },
    })
    result._unsafeUnwrap()
  }

  const reopen = async (taskId: string): Promise<void> => {
    const result = await dispatchTqTaskStatusChanged(notifier, TQ_WEB_URL, {
      event: 'task.status_changed',
      occurredAt: new Date().toISOString(),
      task: {
        id: taskId,
        number: 1,
        title: 'Example task',
        status: 'todo',
        statusReason: null,
      },
    })
    expect(result._unsafeUnwrap()).toEqual('notified')
  }

  const closed = () => ({
    completed: completeTask.mock.calls,
    comments: addTaskComment.mock.calls,
  })

  return {
    notifier,
    createTask,
    completeTask,
    addTaskComment,
    closer,
    grafana,
    sentry,
    reopen,
    closed,
  }
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

const beforeAndAfter = <T>(before: T, after: T) => ({ before, after })

const withReports = <T>(calls: T) => ({
  calls,
  reported: vi.mocked(captureWithFingerprint).mock.calls,
})

describe('startAlertTaskCloser', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(START) })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('closes the task seven days after its alert recovered', async () => {
    const { grafana, closed } = setup()
    await grafana('firing')
    await advance(HOUR / 2)
    await grafana('resolved', 'Queue depth', '2026-01-01T00:20:00Z')

    await advance(7 * DAY - HOUR)
    const before = structuredClone(closed())
    await advance(2 * HOUR)

    expect(beforeAndAfter(before, closed())).toEqual({
      before: { completed: [], comments: [] },
      after: {
        completed: [['task-1']],
        comments: [
          ['task-1', comment('2026-01-01 09:00 JST', '2026-01-01 09:20 JST')],
        ],
      },
    })
  })

  it('restarts the seven days when the alert fires again', async () => {
    const { grafana, closed } = setup()
    await grafana('firing')
    await grafana('resolved')
    await advance(6 * DAY)
    await grafana('firing')
    await grafana('resolved')

    await advance(6 * DAY)
    const before = structuredClone(closed())
    await advance(DAY + HOUR)

    expect(beforeAndAfter(before, closed())).toEqual({
      before: { completed: [], comments: [] },
      after: {
        completed: [['task-1']],
        comments: [
          ['task-1', comment('2026-01-07 09:00 JST', '2026-01-07 09:00 JST')],
        ],
      },
    })
  })

  it('keeps the task while one of its notifications is firing', async () => {
    const { grafana, closed } = setup()
    await grafana('firing')
    await grafana('resolved')
    await advance(HOUR)
    await grafana('firing')

    await advance(8 * DAY)

    expect(closed()).toEqual({ completed: [], comments: [] })
  })

  it('creates a new task for an alert firing after the close', async () => {
    const { grafana, createTask } = setup()
    await grafana('firing')
    await grafana('resolved')
    await advance(7 * DAY)

    // tq's webhook for the completion has not arrived yet.
    await grafana('firing')

    expect(createTask.mock.calls.length).toEqual(2)
  })

  it('keeps a reopened task until its alert fires again', async () => {
    const { grafana, reopen, completeTask } = setup()
    await grafana('firing')
    await grafana('resolved')
    await advance(7 * DAY)
    await reopen('task-1')

    await advance(8 * DAY)
    const reopenedOnly = structuredClone(completeTask.mock.calls)
    await grafana('firing')
    await grafana('resolved')
    await advance(7 * DAY)

    expect(beforeAndAfter(reopenedOnly, completeTask.mock.calls)).toEqual({
      before: [['task-1']],
      after: [['task-1'], ['task-1']],
    })
  })

  it('does not close a task whose alert fires just before the decision', async () => {
    const { grafana, notifier, closed } = setup()
    await grafana('firing')
    await grafana('resolved')
    await advance(7 * DAY - HOUR)

    const post = notifier.postMessage.bind(notifier)
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    notifier.postMessage = (content) =>
      ResultAsync.fromSafePromise(released).andThen(() => post(content))
    const firing = grafana('firing')
    await advance(HOUR)
    release()
    await firing
    await advance(0)

    expect(closed()).toEqual({ completed: [], comments: [] })
  })

  it('closes a Sentry task and keeps it while the issue is unresolved', async () => {
    const { sentry, completeTask } = setup()
    await sentry('event_alert', 'triggered')
    await sentry('issue', 'resolved')
    await sentry('issue', 'unresolved')
    await advance(8 * DAY)
    const unresolved = structuredClone(completeTask.mock.calls)
    await sentry('issue', 'resolved')
    await advance(7 * DAY)

    expect(beforeAndAfter(unresolved, completeTask.mock.calls)).toEqual({
      before: [],
      after: [['task-1']],
    })
  })

  it('skips a 409 silently and still closes the other tasks', async () => {
    const { grafana, completeTask, addTaskComment } = setup()
    completeTask.mockImplementation((taskId) =>
      taskId === 'task-1'
        ? errAsync(new TqApiError('conflict', undefined, 409))
        : okAsync(undefined),
    )
    await grafana('firing', 'First')
    await grafana('resolved', 'First')
    await grafana('firing', 'Second')
    await grafana('resolved', 'Second')

    await advance(7 * DAY)

    const commented = addTaskComment.mock.calls.map(([taskId]) => taskId)
    expect(withReports(commented)).toEqual({
      calls: ['task-2'],
      reported: [],
    })
  })

  it('reports a failed comment and leaves the task closed', async () => {
    const { grafana, completeTask, addTaskComment } = setup()
    const failure = new TqApiError('unavailable', undefined, 503)
    addTaskComment.mockReturnValue(errAsync(failure))
    await grafana('firing')
    await grafana('resolved')

    await advance(7 * DAY)

    expect(withReports(completeTask.mock.calls)).toEqual({
      calls: [['task-1']],
      reported: [
        [
          failure,
          'webhook-hub.tq-task-auto-close-failed',
          { extras: { task_id: 'task-1' } },
        ],
      ],
    })
  })

  it('waits for the running check when stopped', async () => {
    const { grafana, completeTask, closer } = setup()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    completeTask.mockReturnValue(ResultAsync.fromSafePromise(released))
    await grafana('firing')
    await grafana('resolved')
    await advance(7 * DAY)

    const events: string[] = []
    const stopped = closer.stop().then(() => events.push('stopped'))
    await advance(0)
    events.push('released')
    release()
    await stopped

    expect(events).toEqual(['released', 'stopped'])
  })
})
