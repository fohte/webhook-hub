import { errAsync, okAsync } from 'neverthrow'
import { describe, expect, it, vi } from 'vitest'

import { addTqTaskStatus, type TqTaskStatusInfo } from '#plugins/tq/alert-task'
import { TQ_ORIGINAL_CONTENT_KEY } from '#plugins/tq/alert-task-snapshot'
import {
  createSlackHistory,
  type DecodedSlackMessageContent,
  expectedTqOriginalContentSnapshot,
  normalizeTqOriginalContentSnapshot,
} from '#plugins/tq/alert-task-test-support'
import { TqApiError } from '#plugins/tq/tq-api-error'
import type { TqClient } from '#plugins/tq/tq-client'
import {
  SlackApiError,
  type SlackMessageContent,
  type SlackNotifier,
} from '#slack'
import { buildGrafanaAlertKey } from '#sources/grafana/alert-key'
import type { DispatchContext } from '#sources/grafana/dispatch'
import { dispatch } from '#sources/grafana/dispatch'
import { GrafanaPanelImageError } from '#sources/grafana/panel-image'
import type { DispatchOutcome } from '#webhook-source'

vi.mock('@fohte/service-kit/observability', () => ({
  captureWithFingerprint: vi.fn(),
}))

type SlackMessageRef = Parameters<SlackNotifier['updateMessage']>[0]

const NOW = '2026-02-03T04:05:06.000Z'
vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })

const TQ_TASK_REF = {
  id: '00000000-0000-4000-8000-000000000009',
  number: 9,
}
const TQ_WEB_URL = 'https://tasks.example.test'
const INCIDENT_START = '2026-01-01T00:00:00Z'
const TASK_COMPLETED_AT = '2026-01-02T03:04:05Z'
const TASK_COMPLETED_DATE =
  '<!date^1767323045^{date_short} {time}|2026-01-02 03:04 UTC>'
const ALERT = {
  status: 'firing',
  labels: { alertname: 'Queue depth' },
  annotations: { summary: 'Queue is growing' },
  fingerprint: 'fp-queue',
  startsAt: INCIDENT_START,
}

const createNotifier = () => {
  const postMessage = vi
    .fn<SlackNotifier['postMessage']>()
    .mockReturnValue(okAsync({ channel: 'C1', ts: '1' }))
  const updateMessage = vi
    .fn<SlackNotifier['updateMessage']>()
    .mockReturnValue(okAsync(undefined))
  const findMessageByMetadata = vi
    .fn<SlackNotifier['findMessageByMetadata']>()
    .mockReturnValue(okAsync(null))
  const findMessagesByMetadata = vi
    .fn<SlackNotifier['findMessagesByMetadata']>()
    .mockReturnValue(okAsync([]))
  const uploadImage = vi
    .fn<SlackNotifier['uploadImage']>()
    .mockReturnValue(okAsync('FIMAGE'))
  return {
    postMessage,
    updateMessage,
    findMessageByMetadata,
    findMessagesByMetadata,
    uploadImage,
  }
}

const createTqClient = (
  result: ReturnType<TqClient['createTask']> = okAsync(TQ_TASK_REF),
) => ({
  createTask: vi.fn<TqClient['createTask']>().mockReturnValue(result),
  findTaskByGithubUrl: vi
    .fn<TqClient['findTaskByGithubUrl']>()
    .mockReturnValue(okAsync(null)),
})

const createContext = (
  notifier: DispatchContext['notifier'],
  tqClient = createTqClient(),
  panelImageRenderer?: DispatchContext['panelImageRenderer'],
): DispatchContext => ({
  deliveryId: 'grafana',
  eventName: 'alerting',
  notifier,
  ...(panelImageRenderer === undefined ? {} : { panelImageRenderer }),
  tqClient,
  tqWebUrl: TQ_WEB_URL,
})

const dispatchOutcome = async (
  ...args: Parameters<typeof dispatch>
): Promise<DispatchOutcome> => (await dispatch(...args))._unsafeUnwrap()

const matcherCalls = (
  calls: Parameters<SlackNotifier['findMessageByMetadata']>[],
  startsAt = '',
): unknown[][] =>
  calls.map(([eventType, matcher, options]) => [
    eventType,
    matcher({ fingerprint: 'fp-queue', starts_at: startsAt }),
    matcher({ fingerprint: 'fp-queue', starts_at: 'different-incident' }),
    matcher({ fingerprint: 'another-fingerprint', starts_at: startsAt }),
    options,
  ])

type DispatchObservations = {
  postCalls?: [SlackMessageContent][]
  updateCalls?: [SlackMessageRef, SlackMessageContent][]
}

const normalizeCalls = (
  calls: [SlackMessageContent][],
): [DecodedSlackMessageContent][] =>
  calls.map(([content]) => [normalizeTqOriginalContentSnapshot(content)])

const normalizeUpdateCalls = (
  calls: [SlackMessageRef, SlackMessageContent][],
): [SlackMessageRef, DecodedSlackMessageContent][] =>
  calls.map(([ref, content]) => [
    ref,
    normalizeTqOriginalContentSnapshot(content),
  ])

const observeDispatch = <TOutcome, TObservations extends DispatchObservations>(
  outcome: TOutcome,
  observations: TObservations,
) => ({
  outcome,
  ...observations,
  ...(observations.postCalls === undefined
    ? {}
    : { postCalls: normalizeCalls(observations.postCalls) }),
  ...(observations.updateCalls === undefined
    ? {}
    : { updateCalls: normalizeUpdateCalls(observations.updateCalls) }),
})

const expectedTodoGrafanaContent = (options: {
  alertName: string
  labels?: Record<string, string>
  fingerprint: string
  startsAt: string
  summary?: string
  task?: typeof TQ_TASK_REF | null
  imageFileId?: string
  panelId?: string
  panelURL?: string
  reused?: boolean
}) => {
  const task = options.task === undefined ? TQ_TASK_REF : options.task

  return {
    text: [
      options.alertName,
      ...(options.summary === undefined ? [] : [options.summary]),
    ].join('\n'),
    color: '#d73a49',
    blocks: [
      {
        type: 'header' as const,
        text: { type: 'plain_text' as const, text: options.alertName },
      },
      ...(options.summary === undefined
        ? []
        : [
            {
              type: 'section' as const,
              text: {
                type: 'mrkdwn' as const,
                text: options.summary,
              },
            },
          ]),
      ...(options.imageFileId === undefined
        ? []
        : [
            {
              type: 'image' as const,
              slack_file: { id: options.imageFileId },
              alt_text: `Grafana panel ${options.panelId ?? '13'}`,
            },
          ]),
      ...(options.panelURL === undefined
        ? []
        : [
            {
              type: 'context' as const,
              elements: [
                {
                  type: 'mrkdwn' as const,
                  text: `<${options.panelURL}|Panel>`,
                },
              ],
            },
          ]),
    ],
    username: 'Grafana',
    iconUrl: 'https://grafana.com/static/assets/img/fav32.png',
    metadata: {
      event_type: 'grafana_alert',
      event_payload: {
        fingerprint: options.fingerprint,
        starts_at: options.startsAt,
        grafana_alert_key: buildGrafanaAlertKey(
          options.labels ?? { alertname: options.alertName },
        ),
        grafana_status: 'firing',
        ...(task === null
          ? {}
          : {
              task_id: task.id,
              task_number: task.number,
              ...(options.reused === true ? {} : { tq_task_created: true }),
              tq_task_status: 'todo',
              tq_task_status_reason: 'none',
            }),
        ...(options.imageFileId === undefined
          ? {}
          : { panel_image_file_id: options.imageFileId }),
      },
    },
    ...(task === null
      ? {}
      : {
          additionalAttachments: [
            {
              text: `<${TQ_WEB_URL}/tasks/${task.id}|tq #${String(task.number)}> · todo`,
              color: '#2eb67d',
              blocks: [
                {
                  type: 'context' as const,
                  elements: [
                    {
                      type: 'mrkdwn' as const,
                      text: `<${TQ_WEB_URL}/tasks/${task.id}|tq #${String(task.number)}> · todo`,
                    },
                  ],
                },
              ],
            },
          ],
        }),
  }
}

const expectedFoldedGrafanaContent = (options: {
  alertName: string
  fingerprint: string
  startsAt: string
  summary?: string
  task?: typeof TQ_TASK_REF | null
  panelURL?: string
  reused?: boolean
}) => {
  const original = expectedTodoGrafanaContent(options)
  const title = `*~${options.alertName}~*`
  const linkBlocks = original.blocks.filter(
    (block) =>
      block.type === 'context' &&
      block.elements.some((element) =>
        /<https?:\/\/[^>]+>/u.test(element.text),
      ),
  )
  const linkText = linkBlocks.flatMap((block) =>
    block.type === 'context'
      ? block.elements.map((element) => element.text)
      : [],
  )

  return {
    ...original,
    text: [title, ...linkText].join('\n'),
    color: '#2eb67d',
    blocks: [
      {
        type: 'section' as const,
        text: { type: 'mrkdwn' as const, text: title },
      },
      ...linkBlocks,
    ],
    metadata: {
      ...original.metadata,
      event_payload: {
        ...original.metadata.event_payload,
        grafana_status: 'resolved',
        source_resolved_at: NOW,
        [TQ_ORIGINAL_CONTENT_KEY]: expectedTqOriginalContentSnapshot(original),
      },
    },
  }
}

const expectedAlertContent = (
  imageFileId?: string,
  options: { panelId?: string; panelURL?: string; reused?: boolean } = {},
) =>
  expectedTodoGrafanaContent({
    alertName: 'Queue depth',
    fingerprint: 'fp-queue',
    startsAt: INCIDENT_START,
    summary: 'Queue is growing',
    ...options,
    ...(imageFileId === undefined ? {} : { imageFileId }),
  })

const SECOND_TASK_REF = {
  id: '00000000-0000-4000-8000-000000000010',
  number: 10,
}

const createTwoTaskTqClient = () => {
  const tqClient = createTqClient(okAsync(SECOND_TASK_REF))
  tqClient.createTask.mockReturnValueOnce(okAsync(TQ_TASK_REF))
  return tqClient
}

const createNotifierWithHistory = () => {
  const notifier = createNotifier()
  const history = createSlackHistory()
  notifier.postMessage.mockImplementation(history.postMessage)
  notifier.findMessageByMetadata.mockImplementation(
    history.findMessageByMetadata,
  )
  notifier.findMessagesByMetadata.mockImplementation(
    history.findMessagesByMetadata,
  )
  return notifier
}

const seedEarlierIncident = (
  notifier: ReturnType<typeof createNotifier>,
  extraPayloads: Record<string, unknown>[] = [{}],
) => {
  const messages = extraPayloads.map((extraPayload) => ({
    ref: { channel: 'C9', ts: 'existing-ts' },
    eventPayload: {
      fingerprint: 'fp-queue',
      starts_at: INCIDENT_START,
      task_id: TQ_TASK_REF.id,
      task_number: TQ_TASK_REF.number,
      ...extraPayload,
    },
  }))
  notifier.findMessagesByMetadata.mockImplementation((_eventType, matcher) =>
    okAsync(messages.filter((message) => matcher(message.eventPayload))),
  )
}

const expectedPodAlertContent = (
  labels: Record<string, string>,
  fingerprint: string,
  task: typeof TQ_TASK_REF,
  reused = false,
) =>
  expectedTodoGrafanaContent({
    alertName: 'Grafana alert',
    summary: 'Queue is growing',
    labels,
    fingerprint,
    startsAt: INCIDENT_START,
    task,
    reused,
  })

describe('dispatch', () => {
  it('creates one tq task and posts one notification for a new fingerprint', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [ALERT],
    })

    expect(
      observeDispatch(outcome, {
        matcherCalls: matcherCalls(
          notifier.findMessageByMetadata.mock.calls,
          INCIDENT_START,
        ),
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      matcherCalls: [
        [
          'grafana_alert',
          true,
          false,
          false,
          {
            oldest: '1767139200',
            latest: '1767312000',
            maxPages: 5,
          },
        ],
      ],
      taskCalls: [
        [
          {
            title: 'Queue is growing',
            description: [
              '## なぜやるか',
              '',
              'Queue is growing',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      postCalls: [[expectedAlertContent()]],
      updateCalls: [],
    })
  })

  it('posts resolved alerts folded without rendering an undisplayed panel image', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const alertName = 'Worker retry surge'
    const summary = 'Retries exceeded the rolling budget'
    const startsAt = '2026-07-08T14:15:16Z'
    const panelURL =
      'https://observability.example.test/d/worker-retries?viewPanel=4'
    const alert = {
      status: 'resolved',
      labels: { alertname: alertName },
      annotations: { summary },
      fingerprint: 'fp-worker-retry',
      startsAt,
      panelURL,
    }
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(
          okAsync({ buffer: Buffer.from('png-data'), panelId: '7' }),
        ),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, tqClient, panelImageRenderer),
      { alerts: [alert] },
    )

    expect(
      observeDispatch(outcome, {
        taskCalls: tqClient.createTask.mock.calls,
        renderCalls: panelImageRenderer.render.mock.calls,
        uploadCalls: notifier.uploadImage.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: summary,
            description: [
              '## なぜやるか',
              '',
              summary,
              '',
              '- 開始: 2026-07-08 23:15 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              `- Panel: ${panelURL}`,
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      renderCalls: [],
      uploadCalls: [],
      postCalls: [
        [
          expectedFoldedGrafanaContent({
            alertName,
            fingerprint: 'fp-worker-retry',
            startsAt,
            summary,
            panelURL,
          }),
        ],
      ],
      updateCalls: [],
    })
  })

  it('places an uploaded panel image before the Panel link', async () => {
    const notifier = createNotifier()
    const imageBuffer = Buffer.from('png-data')
    const panelURL =
      'https://observability.example.test/d/queue-depth?viewPanel=13'
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(okAsync({ buffer: imageBuffer, panelId: '13' })),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, createTqClient(), panelImageRenderer),
      { alerts: [{ ...ALERT, panelURL }] },
    )

    expect(
      observeDispatch(outcome, {
        renderCalls: panelImageRenderer.render.mock.calls,
        uploadCalls: notifier.uploadImage.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      renderCalls: [[{ ...ALERT, panelURL }]],
      uploadCalls: [
        [
          {
            data: imageBuffer,
            filename: 'grafana-panel-13.png',
            altText: 'Grafana panel 13',
          },
        ],
      ],
      postCalls: [[expectedAlertContent('FIMAGE', { panelURL })]],
    })
  })

  it('retries a new notification without the panel image when posting it fails', async () => {
    const notifier = createNotifier()
    notifier.postMessage
      .mockReturnValueOnce(errAsync(new SlackApiError('invalid image block')))
      .mockReturnValueOnce(okAsync({ channel: 'C1', ts: '1' }))
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(
          okAsync({ buffer: Buffer.from('png-data'), panelId: '13' }),
        ),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, createTqClient(), panelImageRenderer),
      { alerts: [ALERT] },
    )

    expect(
      observeDispatch(outcome, {
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      postCalls: [[expectedAlertContent('FIMAGE')], [expectedAlertContent()]],
    })
  })

  it('posts the notification body when panel image rendering fails', async () => {
    const notifier = createNotifier()
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(errAsync(new GrafanaPanelImageError('render failed'))),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, createTqClient(), panelImageRenderer),
      { alerts: [ALERT] },
    )

    expect(
      observeDispatch(outcome, {
        renderCalls: panelImageRenderer.render.mock.calls,
        uploadCalls: notifier.uploadImage.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      renderCalls: [[ALERT]],
      uploadCalls: [],
      postCalls: [[expectedAlertContent()]],
    })
  })

  it('posts the notification body when Slack image upload fails', async () => {
    const notifier = createNotifier()
    notifier.uploadImage.mockReturnValue(
      errAsync(new SlackApiError('upload failed')),
    )
    const imageBuffer = Buffer.from('png-data')
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(okAsync({ buffer: imageBuffer, panelId: '13' })),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, createTqClient(), panelImageRenderer),
      { alerts: [ALERT] },
    )

    expect(
      observeDispatch(outcome, {
        uploadCalls: notifier.uploadImage.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      uploadCalls: [
        [
          {
            data: imageBuffer,
            filename: 'grafana-panel-13.png',
            altText: 'Grafana panel 13',
          },
        ],
      ],
      postCalls: [[expectedAlertContent()]],
    })
  })

  it('folds a resolved source alert while preserving the closed task status', async () => {
    const notifier = createNotifier()
    const panelURL = 'https://grafana.example.test/d/worker-queue?viewPanel=7'
    const firingContent = expectedAlertContent(undefined, { panelURL })
    const completedInfo: TqTaskStatusInfo = {
      task: TQ_TASK_REF,
      status: 'completed',
      statusReason: 'completed',
      occurredAt: TASK_COMPLETED_AT,
    }
    const closedFiringContent = addTqTaskStatus(
      firingContent,
      TQ_TASK_REF,
      TQ_WEB_URL,
      firingContent.metadata,
      completedInfo,
    )
    const closedFiringMetadata = closedFiringContent.metadata
    if (closedFiringMetadata === undefined) {
      throw new Error('Grafana alert metadata is missing')
    }
    notifier.findMessageByMetadata.mockReturnValue(
      okAsync({
        ref: { channel: 'C9', ts: 'existing-ts' },
        content: closedFiringContent,
        eventPayload: closedFiringMetadata.event_payload,
      }),
    )
    const tqClient = createTqClient()
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [{ ...ALERT, status: 'resolved', panelURL }],
    })
    const expectedResolved = expectedFoldedGrafanaContent({
      alertName: 'Queue depth',
      fingerprint: 'fp-queue',
      startsAt: INCIDENT_START,
      summary: 'Queue is growing',
      panelURL,
    })

    expect(
      observeDispatch(outcome, {
        matcherCalls: matcherCalls(
          notifier.findMessageByMetadata.mock.calls,
          INCIDENT_START,
        ),
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      matcherCalls: [
        [
          'grafana_alert',
          true,
          false,
          false,
          {
            oldest: '1767139200',
            latest: '1767312000',
            maxPages: 5,
          },
        ],
      ],
      taskCalls: [],
      postCalls: [],
      updateCalls: [
        [
          { channel: 'C9', ts: 'existing-ts' },
          {
            ...expectedResolved,
            additionalAttachments: [
              {
                text: `~<${TQ_WEB_URL}/tasks/${TQ_TASK_REF.id}|tq #9>~ · completed ${TASK_COMPLETED_DATE}`,
                color: '#8250df',
                blocks: [
                  {
                    type: 'context',
                    elements: [
                      {
                        type: 'mrkdwn',
                        text: `~<${TQ_WEB_URL}/tasks/${TQ_TASK_REF.id}|tq #9>~ · completed ${TASK_COMPLETED_DATE}`,
                      },
                    ],
                  },
                ],
              },
            ],
            metadata: {
              ...expectedResolved.metadata,
              event_payload: {
                ...expectedResolved.metadata.event_payload,
                tq_task_status: 'completed',
                tq_task_status_reason: 'completed',
                tq_task_occurred_at: TASK_COMPLETED_AT,
              },
            },
          },
        ],
      ],
    })
  })

  it('unfolds the existing alert when the same fingerprint fires again', async () => {
    const notifier = createNotifier()
    const alertName = 'Stream parser reconnects'
    const summary = 'Reconnect attempts exceeded the target'
    const startsAt = '2026-07-09T15:16:17Z'
    const panelURL =
      'https://observability.example.test/d/stream-parser?viewPanel=6'
    const alert = {
      status: 'firing',
      labels: { alertname: alertName },
      annotations: { summary },
      fingerprint: 'fp-stream-reconnect',
      startsAt,
      panelURL,
    }
    const tqClient = createTqClient()
    const firingContent = expectedTodoGrafanaContent({
      alertName,
      fingerprint: 'fp-stream-reconnect',
      startsAt,
      summary,
      panelURL,
    })
    const firingMetadata = firingContent.metadata
    const ref = { channel: 'C9', ts: 'existing-ts' }
    notifier.findMessageByMetadata.mockReturnValueOnce(
      okAsync({
        ref,
        content: firingContent,
        eventPayload: firingMetadata.event_payload,
      }),
    )

    const resolvedOutcome = await dispatchOutcome(
      createContext(notifier, tqClient),
      { alerts: [{ ...alert, status: 'resolved' }] },
    )
    const resolvedContent = notifier.updateMessage.mock.calls[0]?.[1]
    notifier.findMessageByMetadata.mockReturnValueOnce(
      okAsync({
        ref,
        eventPayload:
          resolvedContent?.metadata?.event_payload ??
          firingMetadata.event_payload,
      }),
    )

    const firingOutcome = await dispatchOutcome(
      createContext(notifier, tqClient),
      {
        alerts: [alert],
      },
    )

    expect(
      observeDispatch([resolvedOutcome, firingOutcome], {
        taskCalls: tqClient.createTask.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: ['notified', 'notified'],
      taskCalls: [],
      updateCalls: [
        [
          ref,
          expectedFoldedGrafanaContent({
            alertName,
            fingerprint: 'fp-stream-reconnect',
            startsAt,
            summary,
            panelURL,
          }),
        ],
        [
          ref,
          expectedTodoGrafanaContent({
            alertName,
            fingerprint: 'fp-stream-reconnect',
            startsAt,
            summary,
            panelURL,
          }),
        ],
      ],
    })
  })

  it('reuses an existing panel image when updating an alert', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(
      okAsync({
        ref: { channel: 'C9', ts: 'existing-ts' },
        eventPayload: {
          fingerprint: 'fp-queue',
          starts_at: INCIDENT_START,
          task_id: TQ_TASK_REF.id,
          task_number: TQ_TASK_REF.number,
          panel_image_file_id: 'FEXISTING',
          tq_task_created: true,
        },
      }),
    )
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(
          okAsync({ buffer: Buffer.from('png-data'), panelId: '13' }),
        ),
    }
    const outcome = await dispatchOutcome(
      createContext(notifier, createTqClient(), panelImageRenderer),
      {
        alerts: [
          {
            ...ALERT,
            panelURL: 'https://grafana.example.test/d/url-board?viewPanel=23',
          },
        ],
      },
    )

    expect(
      observeDispatch(outcome, {
        renderCalls: panelImageRenderer.render.mock.calls,
        uploadCalls: notifier.uploadImage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      renderCalls: [],
      uploadCalls: [],
      updateCalls: [
        [
          { channel: 'C9', ts: 'existing-ts' },
          expectedAlertContent('FEXISTING', {
            panelId: '23',
            panelURL: 'https://grafana.example.test/d/url-board?viewPanel=23',
          }),
        ],
      ],
    })
  })

  it('retries an alert update without the panel image when updating it fails', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(
      okAsync({
        ref: { channel: 'C9', ts: 'existing-ts' },
        eventPayload: {
          fingerprint: 'fp-queue',
          starts_at: INCIDENT_START,
          task_id: TQ_TASK_REF.id,
          task_number: TQ_TASK_REF.number,
          panel_image_file_id: 'FEXISTING',
          tq_task_created: true,
        },
      }),
    )
    notifier.updateMessage
      .mockReturnValueOnce(errAsync(new SlackApiError('invalid image block')))
      .mockReturnValueOnce(okAsync(undefined))
    const outcome = await dispatchOutcome(createContext(notifier), {
      alerts: [
        {
          ...ALERT,
          annotations: { ...ALERT.annotations, __panelId__: '13' },
        },
      ],
    })

    expect(
      observeDispatch(outcome, {
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      updateCalls: [
        [
          { channel: 'C9', ts: 'existing-ts' },
          expectedAlertContent('FEXISTING'),
        ],
        [{ channel: 'C9', ts: 'existing-ts' }, expectedAlertContent()],
      ],
    })
  })

  it('returns the body-only retry error when both notification attempts fail', async () => {
    const notifier = createNotifier()
    notifier.postMessage
      .mockReturnValueOnce(errAsync(new SlackApiError('invalid image block')))
      .mockReturnValueOnce(errAsync(new SlackApiError('Slack unavailable')))
    const panelImageRenderer = {
      render: vi
        .fn()
        .mockReturnValue(
          okAsync({ buffer: Buffer.from('png-data'), panelId: '13' }),
        ),
    }
    const result = await dispatch(
      createContext(notifier, createTqClient(), panelImageRenderer),
      { alerts: [ALERT] },
    )

    expect(
      observeDispatch(
        result.match(
          (outcome) => ({ outcome }),
          (error) => ({ error: error.name, message: error.message }),
        ),
        { postCalls: notifier.postMessage.mock.calls },
      ),
    ).toEqual({
      outcome: { error: 'SlackApiError', message: 'Slack unavailable' },
      postCalls: [[expectedAlertContent('FIMAGE')], [expectedAlertContent()]],
    })
  })

  it('reuses the open task for a later incident of the same alert', async () => {
    const notifier = createNotifier()
    seedEarlierIncident(notifier)
    const tqClient = createTqClient()
    const startsAt = '2026-01-02T00:00:00Z'
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [{ ...ALERT, startsAt }],
    })

    expect(
      observeDispatch(outcome, {
        searchCalls: notifier.findMessagesByMetadata.mock.calls.map(
          ([eventType, , options]) => [eventType, options],
        ),
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      searchCalls: [['grafana_alert', undefined]],
      taskCalls: [],
      postCalls: [
        [
          expectedTodoGrafanaContent({
            alertName: 'Queue depth',
            fingerprint: 'fp-queue',
            startsAt,
            summary: 'Queue is growing',
            reused: true,
          }),
        ],
      ],
      updateCalls: [],
    })
  })

  it.each([
    {
      earlier: 'is completed',
      payloads: [{ tq_task_status: 'completed' }],
    },
    {
      earlier: 'is completed despite a newer todo notification',
      payloads: [{ tq_task_status: 'todo' }, { tq_task_status: 'completed' }],
    },
  ])(
    'creates a new task when the task of the earlier incident $earlier',
    async ({ payloads }) => {
      const notifier = createNotifier()
      seedEarlierIncident(notifier, payloads)
      const tqClient = createTqClient(okAsync(SECOND_TASK_REF))
      const startsAt = '2026-01-02T00:00:00Z'
      const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
        alerts: [{ ...ALERT, startsAt }],
      })

      expect(
        observeDispatch(outcome, {
          postCalls: notifier.postMessage.mock.calls,
        }),
      ).toEqual({
        outcome: 'notified',
        postCalls: [
          [
            expectedTodoGrafanaContent({
              alertName: 'Queue depth',
              fingerprint: 'fp-queue',
              startsAt,
              summary: 'Queue is growing',
              task: SECOND_TASK_REF,
            }),
          ],
        ],
      })
    },
  )

  it('reuses the open task for a resolved alert without a matching notification', async () => {
    const notifier = createNotifier()
    seedEarlierIncident(notifier)
    const tqClient = createTqClient()
    const startsAt = '2026-01-02T00:00:00Z'
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [{ ...ALERT, status: 'resolved', startsAt }],
    })

    expect(
      observeDispatch(outcome, {
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [],
      postCalls: [
        [
          expectedFoldedGrafanaContent({
            alertName: 'Queue depth',
            fingerprint: 'fp-queue',
            startsAt,
            summary: 'Queue is growing',
            reused: true,
          }),
        ],
      ],
    })
  })

  it('creates a task and posts when the reusable task lookup fails', async () => {
    const notifier = createNotifier()
    notifier.findMessagesByMetadata.mockReturnValue(
      errAsync(new SlackApiError('history unavailable')),
    )
    const outcome = await dispatchOutcome(createContext(notifier), {
      alerts: [ALERT],
    })

    expect(
      observeDispatch(outcome, { postCalls: notifier.postMessage.mock.calls }),
    ).toEqual({ outcome: 'notified', postCalls: [[expectedAlertContent()]] })
  })

  it.each([
    {
      change: 'a replaced Deployment pod',
      first: { pod: 'web-7d9f8b6c5d-x2x4z' },
      second: { pod: 'web-5c6b7f8d9-qwk7m' },
      secondTask: TQ_TASK_REF,
    },
    {
      change: 'another DaemonSet pod',
      first: { pod: 'agent-b7k2m' },
      second: { pod: 'agent-x9z4q' },
      secondTask: TQ_TASK_REF,
    },
    {
      change: 'a later CronJob pod',
      first: { pod: 'report-29012345-hj6tp' },
      second: { pod: 'report-29013785-n8w2c' },
      secondTask: TQ_TASK_REF,
    },
    {
      change: 'another StatefulSet ordinal',
      first: { pod: 'db-0' },
      second: { pod: 'db-1' },
      secondTask: SECOND_TASK_REF,
    },
    {
      change: 'another workload',
      first: { pod: 'web-7d9f8b6c5d-x2x4z' },
      second: { pod: 'worker-7d9f8b6c5d-x2x4z' },
      secondTask: SECOND_TASK_REF,
    },
    {
      change: 'another namespace',
      first: { namespace: 'alpha', pod: 'web-7d9f8b6c5d-x2x4z' },
      second: { namespace: 'beta', pod: 'web-7d9f8b6c5d-x2x4z' },
      secondTask: SECOND_TASK_REF,
    },
    {
      change: 'another container',
      first: { container: 'app', pod: 'web-7d9f8b6c5d-x2x4z' },
      second: { container: 'proxy', pod: 'web-7d9f8b6c5d-x2x4z' },
      secondTask: SECOND_TASK_REF,
    },
  ])(
    'assigns task $secondTask.number to an alert from $change',
    async ({ first, second, secondTask }) => {
      const notifier = createNotifierWithHistory()
      const ctx = createContext(notifier, createTwoTaskTqClient())
      const firstOutcome = await dispatchOutcome(ctx, {
        alerts: [{ ...ALERT, labels: first, fingerprint: 'fp-first' }],
      })
      const secondOutcome = await dispatchOutcome(ctx, {
        alerts: [{ ...ALERT, labels: second, fingerprint: 'fp-second' }],
      })

      expect(
        observeDispatch([firstOutcome, secondOutcome], {
          postCalls: notifier.postMessage.mock.calls,
        }),
      ).toEqual({
        outcome: ['notified', 'notified'],
        postCalls: [
          [expectedPodAlertContent(first, 'fp-first', TQ_TASK_REF)],
          [
            expectedPodAlertContent(
              second,
              'fp-second',
              secondTask,
              secondTask === TQ_TASK_REF,
            ),
          ],
        ],
      })
    },
  )

  it('creates one task for simultaneous alerts from two pods', async () => {
    const notifier = createNotifierWithHistory()
    const ctx = createContext(notifier, createTwoTaskTqClient())
    const pods = ['web-7d9f8b6c5d-x2x4z', 'web-7d9f8b6c5d-qwk7m']
    const outcomes = await Promise.all(
      pods.map((pod) =>
        dispatchOutcome(ctx, {
          alerts: [{ ...ALERT, labels: { pod }, fingerprint: pod }],
        }),
      ),
    )

    expect(
      observeDispatch(outcomes, { postCalls: notifier.postMessage.mock.calls }),
    ).toEqual({
      outcome: ['notified', 'notified'],
      postCalls: pods.map((pod, index) => [
        expectedPodAlertContent({ pod }, pod, TQ_TASK_REF, index > 0),
      ]),
    })
  })

  it('serializes simultaneous deliveries for the same incident', async () => {
    const notifier = createNotifier()
    const messageRef = { channel: 'C1', ts: 'message-ts' }
    let existingPayload: Record<string, unknown> | null = null
    notifier.findMessageByMetadata.mockImplementation((_eventType, matcher) =>
      okAsync(
        existingPayload !== null && matcher(existingPayload)
          ? { ref: messageRef, eventPayload: existingPayload }
          : null,
      ),
    )
    notifier.postMessage.mockImplementation((content) => {
      existingPayload = content.metadata?.event_payload ?? null
      return okAsync(messageRef)
    })
    const tqClient = createTqClient()
    const ctx = createContext(notifier, tqClient)
    const [firstOutcome, secondOutcome] = await Promise.all([
      dispatchOutcome(ctx, { alerts: [ALERT] }),
      dispatchOutcome(ctx, { alerts: [ALERT] }),
    ])
    const expectedContent = expectedAlertContent()

    expect(
      observeDispatch([firstOutcome, secondOutcome], {
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
        updateCalls: notifier.updateMessage.mock.calls,
      }),
    ).toEqual({
      outcome: ['notified', 'notified'],
      taskCalls: [
        [
          {
            title: 'Queue is growing',
            description: [
              '## なぜやるか',
              '',
              'Queue is growing',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      postCalls: [[expectedContent]],
      updateCalls: [[messageRef, expectedContent]],
    })
  })

  it('creates one task and message for each alert in a grouped payload', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [
        {
          status: 'firing',
          labels: { alertname: 'Queue depth' },
          annotations: {},
          fingerprint: 'fp-queue',
          startsAt: INCIDENT_START,
        },
        {
          status: 'firing',
          labels: { alertname: 'Disk usage' },
          annotations: {},
          fingerprint: 'fp-disk',
          startsAt: INCIDENT_START,
        },
      ],
    })

    expect(
      observeDispatch(outcome, {
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'Queue depth',
            description: [
              '## なぜやるか',
              '',
              'Queue depth',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
        [
          {
            title: 'Disk usage',
            description: [
              '## なぜやるか',
              '',
              'Disk usage',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      postCalls: [
        [
          expectedTodoGrafanaContent({
            alertName: 'Queue depth',
            fingerprint: 'fp-queue',
            startsAt: INCIDENT_START,
            task: TQ_TASK_REF,
          }),
        ],
        [
          expectedTodoGrafanaContent({
            alertName: 'Disk usage',
            fingerprint: 'fp-disk',
            startsAt: INCIDENT_START,
            task: TQ_TASK_REF,
          }),
        ],
      ],
    })
  })

  it('posts the alert without a task link when tq task creation fails', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient(
      errAsync(new TqApiError('tq unavailable', undefined)),
    )
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [ALERT],
    })

    expect(
      observeDispatch(outcome, {
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'notified',
      taskCalls: [
        [
          {
            title: 'Queue is growing',
            description: [
              '## なぜやるか',
              '',
              'Queue is growing',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      postCalls: [
        [
          expectedTodoGrafanaContent({
            alertName: 'Queue depth',
            fingerprint: 'fp-queue',
            startsAt: INCIDENT_START,
            summary: 'Queue is growing',
            task: null,
          }),
        ],
      ],
    })
  })

  it('ignores a payload without valid Grafana alerts', async () => {
    const notifier = createNotifier()
    const tqClient = createTqClient()
    const outcome = await dispatchOutcome(createContext(notifier, tqClient), {
      alerts: [
        {
          status: 'firing',
          labels: { alertname: 'Queue depth' },
          annotations: {},
          fingerprint: 'fp-no-start',
        },
      ],
    })

    expect(
      observeDispatch(outcome, {
        lookupCalls: notifier.findMessageByMetadata.mock.calls,
        taskCalls: tqClient.createTask.mock.calls,
        postCalls: notifier.postMessage.mock.calls,
      }),
    ).toEqual({
      outcome: 'ignored',
      lookupCalls: [],
      taskCalls: [],
      postCalls: [],
    })
  })

  it('continues notifying later alerts after a Slack post fails', async () => {
    const notifier = createNotifier()
    notifier.postMessage
      .mockReturnValueOnce(errAsync(new SlackApiError('Slack unavailable')))
      .mockReturnValueOnce(okAsync({ channel: 'C1', ts: '2' }))
    const tqClient = createTqClient()
    const result = await dispatch(createContext(notifier, tqClient), {
      alerts: [
        {
          status: 'firing',
          labels: {},
          annotations: {},
          fingerprint: 'fp-first',
          startsAt: INCIDENT_START,
        },
        {
          status: 'firing',
          labels: {},
          annotations: {},
          fingerprint: 'fp-second',
          startsAt: INCIDENT_START,
        },
      ],
    })

    expect(
      observeDispatch(
        result.match(
          (outcome) => ({ outcome }),
          (error) => ({ error: error.name, message: error.message }),
        ),
        {
          taskCalls: tqClient.createTask.mock.calls,
          postCalls: notifier.postMessage.mock.calls,
          updateCalls: notifier.updateMessage.mock.calls,
        },
      ),
    ).toEqual({
      outcome: { error: 'SlackApiError', message: 'Slack unavailable' },
      taskCalls: [
        [
          {
            title: 'Grafana alert',
            description: [
              '## なぜやるか',
              '',
              'Grafana alert',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
        [
          {
            title: 'Grafana alert',
            description: [
              '## なぜやるか',
              '',
              'Grafana alert',
              '',
              '- 開始: 2026-01-01 09:00 JST',
              '',
              '## やること',
              '',
              'グラフで状況を確かめ、原因を取り除く。',
              '',
              '## 完了条件',
              '',
              '- [ ] アラートが resolved になる',
            ].join('\n'),
            context: 'personal',
            labels: ['alert/grafana'],
          },
        ],
      ],
      postCalls: [
        [
          expectedTodoGrafanaContent({
            alertName: 'Grafana alert',
            fingerprint: 'fp-first',
            startsAt: INCIDENT_START,
            labels: {},
          }),
        ],
        [
          expectedTodoGrafanaContent({
            alertName: 'Grafana alert',
            fingerprint: 'fp-second',
            startsAt: INCIDENT_START,
            labels: {},
          }),
        ],
      ],
      updateCalls: [],
    })
  })

  it('returns a Slack history lookup failure without creating tasks or messages', async () => {
    const notifier = createNotifier()
    notifier.findMessageByMetadata.mockReturnValue(
      errAsync(new SlackApiError('history unavailable')),
    )
    const tqClient = createTqClient()
    const result = await dispatch(createContext(notifier, tqClient), {
      alerts: [ALERT],
    })

    expect(
      observeDispatch(
        result.match(
          (outcome) => ({ outcome }),
          (error) => ({ error: error.name, message: error.message }),
        ),
        {
          taskCalls: tqClient.createTask.mock.calls,
          postCalls: notifier.postMessage.mock.calls,
          updateCalls: notifier.updateMessage.mock.calls,
        },
      ),
    ).toEqual({
      outcome: { error: 'SlackApiError', message: 'history unavailable' },
      taskCalls: [],
      postCalls: [],
      updateCalls: [],
    })
  })
})
