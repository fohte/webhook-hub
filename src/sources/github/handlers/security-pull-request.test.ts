import { describe, expect, it } from 'vitest'

import { isSecurityPullRequest } from '#sources/github/handlers/security-pull-request'

const baseInput = (
  overrides: Partial<{ title: string; branch: string }> = {},
) => ({
  title: 'chore(deps): update dependency foo',
  branch: 'renovate/foo-1.x',
  ...overrides,
})

describe('isSecurityPullRequest', () => {
  it.each([
    {
      name: 'title ending with [security]',
      input: baseInput({ title: 'fix(deps): update tauri [security]' }),
      expected: true,
    },
    {
      name: 'renovate vulnerability branch',
      input: baseInput({ branch: 'renovate/crate-tauri-vulnerability' }),
      expected: true,
    },
    {
      name: 'plain renovate branch',
      input: baseInput({ branch: 'renovate/foo-1.x' }),
      expected: false,
    },
    {
      name: 'unrelated PR',
      input: baseInput({ title: 'feat: add thing', branch: 'feature/x' }),
      expected: false,
    },
    {
      name: 'title containing [security] but not at end',
      input: baseInput({ title: '[security] something else' }),
      expected: false,
    },
  ])('returns $expected when $name', ({ input, expected }) => {
    expect(isSecurityPullRequest(input)).toBe(expected)
  })
})
