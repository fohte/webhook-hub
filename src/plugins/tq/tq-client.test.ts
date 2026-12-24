import { describe, expect, it, vi } from 'vitest'

import type { CreateTaskRequest } from '#plugins/tq/generated/tq-contract'
import { createTqClient } from '#plugins/tq/tq-client'

const taskRequest: CreateTaskRequest = {
  title: 'CI failure: build (sample/project)',
  description: 'Repository: sample/project\nRun: https://example.test/run/1',
  context: 'personal',
}

const taskResponse = {
  id: '00000000-0000-4000-8000-000000000001',
  number: 42,
  title: 'CI failure: build (sample/project)',
  description: 'Repository: sample/project\nRun: https://example.test/run/1',
  status: 'todo',
  statusReason: null,
  context: 'personal',
  commitment: 'inbox',
  labels: [],
  startDate: null,
  dueDate: null,
  remindAt: null,
  parentId: null,
  projectId: null,
  recurrenceRuleId: null,
  recurrenceRule: null,
  templateId: null,
  occurrenceDate: null,
  githubLinks: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  linkSync: { outgoing: [], unresolvedRefs: [] },
}

const observeRequests = (
  calls: [input: string | URL | Request, init?: RequestInit | undefined][],
) =>
  calls.map(([input, init]) => ({
    url:
      typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : null,
    method: init?.method ?? null,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: init?.body ?? null,
    signal: init?.signal === undefined ? null : 'timeout',
  }))

const observeResult = (
  result: unknown,
  calls: Parameters<typeof observeRequests>[0],
) => ({
  result,
  requests: observeRequests(calls),
})

describe('createTqClient', () => {
  it('creates a task using the tq API contract and returns its reference', async () => {
    const responseWithChangedLinkSync = {
      ...taskResponse,
      linkSync: { added: [], unresolvedRefs: [] },
    }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(responseWithChangedLinkSync), {
        status: 201,
      }),
    )
    const client = createTqClient('http://tq.example.test:3001/', fetchImpl)

    const result = await client.createTask(taskRequest)

    expect(observeResult(result._unsafeUnwrap(), fetchImpl.mock.calls)).toEqual(
      {
        result: { id: '00000000-0000-4000-8000-000000000001', number: 42 },
        requests: [
          {
            url: 'http://tq.example.test:3001/api/tasks',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-author': 'service:webhook-hub',
            },
            body: JSON.stringify(taskRequest),
            signal: 'timeout',
          },
        ],
      },
    )
  })

  it('finds a task linked to a GitHub URL', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          task: { id: taskResponse.id, number: taskResponse.number },
        }),
        { status: 200 },
      ),
    )
    const client = createTqClient('http://tq.example.test:3001/', fetchImpl)

    const result = await client.findTaskByGithubUrl(
      'https://github.com/sample-owner/sample-repo/pull/73',
    )

    expect(observeResult(result._unsafeUnwrap(), fetchImpl.mock.calls)).toEqual(
      {
        result: { id: '00000000-0000-4000-8000-000000000001', number: 42 },
        requests: [
          {
            url: 'http://tq.example.test:3001/api/github/link?url=https%3A%2F%2Fgithub.com%2Fsample-owner%2Fsample-repo%2Fpull%2F73',
            method: 'GET',
            headers: { 'x-author': 'service:webhook-hub' },
            body: null,
            signal: 'timeout',
          },
        ],
      },
    )
  })

  it('returns null when a GitHub URL has no linked task', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ task: null }), { status: 200 }),
      )
    const client = createTqClient('http://tq.example.test:3001', fetchImpl)

    const result = await client.findTaskByGithubUrl(
      'https://github.com/sample-owner/sample-repo/pull/73',
    )

    expect(observeResult(result._unsafeUnwrap(), fetchImpl.mock.calls)).toEqual(
      {
        result: null,
        requests: [
          {
            url: 'http://tq.example.test:3001/api/github/link?url=https%3A%2F%2Fgithub.com%2Fsample-owner%2Fsample-repo%2Fpull%2F73',
            method: 'GET',
            headers: { 'x-author': 'service:webhook-hub' },
            body: null,
            signal: 'timeout',
          },
        ],
      },
    )
  })

  it('returns an API error when GitHub URL lookup fails', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }))
    const client = createTqClient('http://tq.example.test:3001', fetchImpl)

    const result = await client
      .findTaskByGithubUrl(
        'https://github.com/sample-owner/sample-repo/pull/73',
      )
      .match(
        (value) => ({ ok: true as const, value }),
        (error) => ({
          ok: false as const,
          name: error.name,
          message: error.message,
        }),
      )

    expect(observeResult(result, fetchImpl.mock.calls)).toEqual({
      result: {
        ok: false,
        name: 'TqApiError',
        message: 'TQ API returned HTTP 503',
      },
      requests: [
        {
          url: 'http://tq.example.test:3001/api/github/link?url=https%3A%2F%2Fgithub.com%2Fsample-owner%2Fsample-repo%2Fpull%2F73',
          method: 'GET',
          headers: { 'x-author': 'service:webhook-hub' },
          body: null,
          signal: 'timeout',
        },
      ],
    })
  })

  it('completes a task and comments on it', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ id: taskResponse.id }), {
          status: 201,
        }),
      ),
    )
    const client = createTqClient('http://tq.example.test:3001', fetchImpl)

    const results = [
      (await client.completeTask(taskResponse.id)).isOk(),
      (await client.addTaskComment(taskResponse.id, 'Example note')).isOk(),
    ]

    const request = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-author': 'service:webhook-hub',
      },
      signal: 'timeout',
    }
    const observed = observeResult(results, fetchImpl.mock.calls)
    expect(observed).toEqual({
      result: [true, true],
      requests: [
        {
          ...request,
          url: `http://tq.example.test:3001/api/tasks/${taskResponse.id}/complete`,
          body: '{"statusReason":"completed"}',
        },
        {
          ...request,
          url: `http://tq.example.test:3001/api/tasks/${taskResponse.id}/comments`,
          body: '{"content":"Example note"}',
        },
      ],
    })
  })

  it('returns the HTTP status of a rejected completion', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 409 }))
    const client = createTqClient('http://tq.example.test:3001', fetchImpl)

    const result = await client.completeTask(taskResponse.id).match(
      () => ({ ok: true as const }),
      (error) => ({
        ok: false as const,
        name: error.name,
        message: error.message,
        status: error.status,
      }),
    )

    expect(result).toEqual({
      ok: false,
      name: 'TqApiError',
      message: 'TQ API returned HTTP 409',
      status: 409,
    })
  })

  it('returns an API error when task creation fails', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }))
    const client = createTqClient('http://tq.example.test:3001', fetchImpl)

    const result = await client.createTask(taskRequest).match(
      (value) => ({ ok: true as const, value }),
      (error) => ({
        ok: false as const,
        name: error.name,
        message: error.message,
      }),
    )

    expect(result).toEqual({
      ok: false,
      name: 'TqApiError',
      message: 'TQ API returned HTTP 503',
    })
  })

  it.each([
    {
      description: 'id is missing',
      response: { ...taskResponse, id: undefined },
    },
    {
      description: 'id is invalid',
      response: { ...taskResponse, id: 'invalid' },
    },
    {
      description: 'number is missing',
      response: { ...taskResponse, number: undefined },
    },
    {
      description: 'number is invalid',
      response: { ...taskResponse, number: '42' },
    },
  ])(
    'returns an API error when the task response $description',
    async ({ response }) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify(response), { status: 201 }),
        )
      const client = createTqClient('http://tq.example.test:3001', fetchImpl)

      const result = await client.createTask(taskRequest).match(
        (value) => ({ ok: true as const, value }),
        (error) => ({
          ok: false as const,
          name: error.name,
          message: error.message,
        }),
      )

      expect(result).toEqual({
        ok: false,
        name: 'TqApiError',
        message: 'TQ API returned an invalid task response',
      })
    },
  )
})
