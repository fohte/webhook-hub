import type { OctoStsTokenCache } from '@fohte/service-kit/octo-sts'
import { errAsync, okAsync, ResultAsync } from 'neverthrow'

import { BoundaryError } from '#errors'

export class GitHubWorkflowDispatchError extends BoundaryError {}

const GITHUB_API_BASE = 'https://api.github.com'
const GITHUB_API_VERSION = '2022-11-28'

export interface GitHubWorkflowDispatcher {
  dispatch(
    owner: string,
    repository: string,
    workflow: string,
    ref: string,
  ): ResultAsync<void, GitHubWorkflowDispatchError>
}

export const createGitHubWorkflowDispatcher = (
  tokenCache: OctoStsTokenCache,
): GitHubWorkflowDispatcher => ({
  dispatch: (owner, repository, workflow, ref) =>
    tokenCache
      .getToken()
      .mapErr(
        (cause) =>
          new GitHubWorkflowDispatchError(
            'failed to obtain a GitHub workflow dispatch token',
            cause,
          ),
      )
      .andThen((token) =>
        ResultAsync.fromPromise(
          fetch(
            `${GITHUB_API_BASE}/repos/${owner}/${repository}/actions/workflows/${workflow}/dispatches`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/vnd.github+json',
                'x-github-api-version': GITHUB_API_VERSION,
              },
              body: JSON.stringify({ ref }),
            },
          ),
          (cause) =>
            new GitHubWorkflowDispatchError(
              'GitHub workflow dispatch request failed',
              cause,
            ),
        ),
      )
      .andThen((response) =>
        response.ok
          ? okAsync(undefined)
          : errAsync(
              new GitHubWorkflowDispatchError(
                `GitHub workflow dispatch returned HTTP ${String(response.status)}`,
                undefined,
              ),
            ),
      ),
})
