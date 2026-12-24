import { BoundaryError } from '#errors'

export class TqApiError extends BoundaryError {
  constructor(
    message: string,
    cause: unknown,
    readonly status?: number,
  ) {
    super(message, cause)
  }
}
