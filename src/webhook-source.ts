import type { ResultAsync } from 'neverthrow'

import type { SlackNotifier } from '#slack'

export type DispatchOutcome = 'notified' | 'filtered' | 'ignored'

export interface WebhookHeaders {
  get(name: string): string | null
}

export interface SourceContext {
  deliveryId: string
  eventName: string
}

export interface WebhookSource {
  readonly name: string
  readonly path: string
  /** Start dispatch after acknowledging the request to meet a short upstream deadline. */
  readonly acknowledgeBeforeDispatch?: boolean
  /** A null result short-circuits `verify`/`dispatch` for this request. */
  extractContext(headers: WebhookHeaders): SourceContext | null
  verify(
    rawBody: string,
    headers: WebhookHeaders,
    context: SourceContext,
  ): Promise<boolean> | boolean
  dispatch(
    context: SourceContext,
    payload: unknown,
    notifier: SlackNotifier,
  ): ResultAsync<DispatchOutcome, Error>
}

/** Paths across sources must be unique; this is a precondition, not validated here. */
export type WebhookSourceRegistry = readonly WebhookSource[]
