import type { OctoStsTokenCache } from '@fohte/service-kit/octo-sts'
import { OctoStsError } from '@fohte/service-kit/octo-sts'
import { errAsync, okAsync } from 'neverthrow'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { GitHubWorkflowDispatchError } from '#github-workflow-dispatch-error'
import { createGitHubWorkflowDispatcher } from '#github-workflow-dispatcher'

const createTokenCache = (token = 'ghs_example-token') => ({
  getToken: vi.fn<OctoStsTokenCache['getToken']>(() => okAsync(token)),
})

const jsonResponse = (status: number) => ({
  ok: status >= 200 && status < 300,
  status,
})

const observeDispatch = <TokenCalls, FetchCalls>(
  succeeded: boolean,
  tokenCalls: TokenCalls,
  fetchCalls: FetchCalls,
) => ({ succeeded, tokenCalls, fetchCalls })

describe('createGitHubWorkflowDispatcher', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('dispatches the requested workflow ref with the Octo STS token', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    )
    vi.stubGlobal('fetch', fetchMock)
    const tokenCache = createTokenCache()

    const result = await createGitHubWorkflowDispatcher(tokenCache).dispatch(
      'sample-owner',
      'sample-repo',
      '.github/workflows/sample.yml',
      'master',
    )

    expect(
      observeDispatch(
        result.isOk(),
        tokenCache.getToken.mock.calls,
        fetchMock.mock.calls,
      ),
    ).toEqual({
      succeeded: true,
      tokenCalls: [[]],
      fetchCalls: [
        [
          'https://api.github.com/repos/sample-owner/sample-repo/actions/workflows/.github/workflows/sample.yml/dispatches',
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer ghs_example-token',
              accept: 'application/vnd.github+json',
              'x-github-api-version': '2022-11-28',
            },
            body: '{"ref":"master"}',
          },
        ],
      ],
    })
  })

  it('returns a boundary error when GitHub rejects the request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(403)))

    const result = await createGitHubWorkflowDispatcher(
      createTokenCache(),
    ).dispatch('sample-owner', 'sample-repo', 'sample.yml', 'master')

    expect(result._unsafeUnwrapErr()).toEqual(
      new GitHubWorkflowDispatchError(
        'GitHub workflow dispatch returned HTTP 403',
        undefined,
      ),
    )
  })

  it('returns a boundary error when token acquisition fails', async () => {
    const tokenCache = {
      getToken: vi.fn<OctoStsTokenCache['getToken']>(() =>
        errAsync(new OctoStsError('token unavailable', undefined)),
      ),
    }

    const result = await createGitHubWorkflowDispatcher(tokenCache).dispatch(
      'sample-owner',
      'sample-repo',
      'sample.yml',
      'master',
    )

    expect(result._unsafeUnwrapErr()).toEqual(
      new GitHubWorkflowDispatchError(
        'failed to obtain a GitHub workflow dispatch token',
        new OctoStsError('token unavailable', undefined),
      ),
    )
  })
})
