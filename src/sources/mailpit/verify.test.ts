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
      description: 'accepts matching credentials',
    },
    {
      authorization: `Basic ${Buffer.from('mailpit-user:test-valuf').toString('base64')}`,
      expected: false,
      description: 'rejects an incorrect password with the same byte length',
    },
    {
      authorization: 'Bearer token',
      expected: false,
      description: 'rejects a non-Basic scheme',
    },
    {
      authorization: 'Basic !invalid!',
      expected: false,
      description: 'rejects invalid base64',
    },
    {
      authorization: null,
      expected: false,
      description: 'rejects a missing header',
    },
  ])('$description', ({ authorization, expected }) => {
    expect(
      verifyMailpitBasicAuth(
        createHeaders(authorization),
        'mailpit-user',
        'test-value',
      ),
    ).toEqual(expected)
  })
})
