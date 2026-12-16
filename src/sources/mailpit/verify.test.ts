import { describe, expect, it } from 'vitest'

import { verifyMailpitBasicAuth } from '#sources/mailpit/verify'
import type { WebhookHeaders } from '#webhook-source'

const createHeaders = (authorization: string | null): WebhookHeaders => ({
  get: (name) =>
    name.toLowerCase() === 'authorization' ? authorization : null,
})

describe('verifyMailpitBasicAuth', () => {
  it.each([
    {
      authorization: `Basic ${Buffer.from('mailpit-user:test-value').toString('base64')}`,
      expected: true,
    },
    {
      authorization: `Basic ${Buffer.from('mailpit-user:wrong-value').toString('base64')}`,
      expected: false,
    },
    { authorization: 'Bearer token', expected: false },
    { authorization: 'Basic !invalid!', expected: false },
    { authorization: null, expected: false },
  ])('validates the configured credentials', ({ authorization, expected }) => {
    expect(
      verifyMailpitBasicAuth(
        createHeaders(authorization),
        'mailpit-user',
        'test-value',
      ),
    ).toEqual(expected)
  })
})
