// mirrors packages/swap/src/utils/ServiceError.ts
export default class ServiceError extends Error {
  static badRequest(message: string): ServiceError {
    return new ServiceError(message, 400);
  }

  static notFound(message = 'resource not found'): ServiceError {
    return new ServiceError(message, 404);
  }

  static internalError(message = 'internal error'): ServiceError {
    return new ServiceError(message, 500);
  }

  static notImplemented(message = 'not implemented'): ServiceError {
    return new ServiceError(message, 501);
  }

  static unavailable(message = 'service unavailable'): ServiceError {
    return new ServiceError(message, 503);
  }

  static conflict(message: string, error: string, details?: Record<string, unknown>): ServiceError {
    return new ServiceError(message, 409, error, details);
  }

  static tooManyRequests(message = 'Too many requests, please try again later'): ServiceError {
    return new ServiceError(message, 429);
  }

  constructor(
    message: string,
    readonly code: number,
    readonly error?: string,
    // extra fields the client needs to act on the error, e.g. the new amounts of a changed quote
    readonly details?: Record<string, unknown>,
  ) {
    super(message);

    Error.captureStackTrace(this, ServiceError);
  }

  toJSON() {
    if (!this.error) return { message: this.message };
    return { error: this.error, message: this.message, ...this.details };
  }
}
