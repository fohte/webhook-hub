export class WebhookDispatchError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'WebhookDispatchError'
  }
}
