import { randomUUID, timingSafeEqual } from 'node:crypto'

import type { SourceContext, WebhookHeaders } from '#webhook-source'

export const extractMailpitContext = (): SourceContext => ({
  deliveryId: randomUUID(),
  eventName: 'message.received',
})

export const verifyMailpitBasicAuth = (
  headers: WebhookHeaders,
  username: string,
  password: string,
): boolean => {
  const authorization = headers.get('authorization')
  if (authorization === null || !authorization.startsWith('Basic ')) {
    return false
  }

  const encodedCredentials = authorization.slice('Basic '.length)
  if (!/^[A-Za-z0-9+/]+=*$/.test(encodedCredentials)) return false

  const credentials = Buffer.from(encodedCredentials, 'base64')
  const expected = Buffer.from(`${username}:${password}`, 'utf8')
  return (
    credentials.length === expected.length &&
    timingSafeEqual(credentials, expected)
  )
}
