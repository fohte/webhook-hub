const SECURITY_TITLE_SUFFIX = /\[security\]\s*$/
const RENOVATE_VULN_BRANCH = /^renovate\/.*-vulnerability$/

export const isSecurityPullRequest = (input: {
  title: string
  branch: string
}): boolean =>
  SECURITY_TITLE_SUFFIX.test(input.title) ||
  RENOVATE_VULN_BRANCH.test(input.branch)
