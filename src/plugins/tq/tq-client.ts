import { errAsync, okAsync, ResultAsync } from 'neverthrow'
import type { ZodType } from 'zod'

import { BoundaryError } from '#errors'
import {
  type CompleteTaskRequest,
  CompleteTaskResponse,
  type CreateTaskCommentRequest,
  CreateTaskCommentResponse,
  type CreateTaskRequest,
  CreateTaskResponse,
  type CreateTaskResponse as CreateTaskResponseType,
  GithubLinkLookupResponse,
  GithubLinkLookupTaskResponse,
} from '#plugins/tq/generated/tq-contract'

export class TqApiError extends BoundaryError {
  constructor(
    message: string,
    cause: unknown,
    readonly status?: number,
  ) {
    super(message, cause)
  }
}

export type TqTaskRef = Pick<CreateTaskResponseType, 'id' | 'number'>

export interface TqClient {
  createTask(request: CreateTaskRequest): ResultAsync<TqTaskRef, TqApiError>
  findTaskByGithubUrl(url: string): ResultAsync<TqTaskRef | null, TqApiError>
}

export interface TqTaskCloser {
  completeTask(taskId: string): ResultAsync<void, TqApiError>
  addTaskComment(taskId: string, content: string): ResultAsync<void, TqApiError>
}

const TQ_REQUEST_TIMEOUT_MS = 10_000

const GithubLinkLookupTaskRefResponse = GithubLinkLookupResponse.extend({
  task: GithubLinkLookupTaskResponse.pick({
    id: true,
    number: true,
  }).nullable(),
})

const requestJson = <T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  schema: ZodType<T>,
  invalidResponseMessage: string,
): ResultAsync<T, TqApiError> =>
  ResultAsync.fromPromise(
    Promise.resolve().then(() =>
      fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(TQ_REQUEST_TIMEOUT_MS),
      }),
    ),
    (cause) => new TqApiError('TQ API request failed', cause),
  ).andThen((response) => {
    if (!response.ok) {
      return errAsync(
        new TqApiError(
          `TQ API returned HTTP ${String(response.status)}`,
          undefined,
          response.status,
        ),
      )
    }

    return ResultAsync.fromPromise(
      response.json(),
      (cause) => new TqApiError('TQ API returned malformed JSON', cause),
    ).andThen((body) => {
      const parsed = schema.safeParse(body)
      if (!parsed.success) {
        return errAsync(new TqApiError(invalidResponseMessage, parsed.error))
      }
      return okAsync(parsed.data)
    })
  })

export const createTqClient = (
  apiUrl: string,
  fetchImpl: typeof fetch = fetch,
): TqClient & TqTaskCloser => {
  const apiBaseUrl = apiUrl.replace(/\/+$/, '')
  const tasksUrl = `${apiBaseUrl}/api/tasks`
  const post = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-author': 'service:webhook-hub',
    },
    body: JSON.stringify(body),
  })

  return {
    createTask(request) {
      return requestJson(
        fetchImpl,
        tasksUrl,
        post(request),
        CreateTaskResponse.pick({ id: true, number: true }),
        'TQ API returned an invalid task response',
      ).map(({ id, number }) => ({ id, number }))
    },
    completeTask(taskId) {
      return requestJson(
        fetchImpl,
        `${tasksUrl}/${encodeURIComponent(taskId)}/complete`,
        post({ statusReason: 'completed' } satisfies CompleteTaskRequest),
        CompleteTaskResponse.pick({ id: true }),
        'TQ API returned an invalid complete response',
      ).map(() => undefined)
    },
    addTaskComment(taskId, content) {
      return requestJson(
        fetchImpl,
        `${tasksUrl}/${encodeURIComponent(taskId)}/comments`,
        post({ content } satisfies CreateTaskCommentRequest),
        CreateTaskCommentResponse.pick({ id: true }),
        'TQ API returned an invalid comment response',
      ).map(() => undefined)
    },
    findTaskByGithubUrl(url) {
      const lookupUrl = `${apiBaseUrl}/api/github/link?url=${encodeURIComponent(url)}`

      return requestJson(
        fetchImpl,
        lookupUrl,
        { method: 'GET', headers: { 'x-author': 'service:webhook-hub' } },
        GithubLinkLookupTaskRefResponse,
        'TQ API returned an invalid GitHub link response',
      ).map(({ task }) =>
        task === null ? null : { id: task.id, number: task.number },
      )
    },
  }
}
