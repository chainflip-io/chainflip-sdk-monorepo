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

  static conflict(message: string, error: string): ServiceError {
    return new ServiceError(message, 409, error);
  }

  static tooManyRequests(message = 'Too many requests, please try again later'): ServiceError {
    return new ServiceError(message, 429);
  }

  constructor(
    message: string,
    readonly code: number,
    readonly error?: string,
  ) {
    super(message);

    Error.captureStackTrace(this, ServiceError);
  }

  toJSON() {
    return this.error ? { error: this.error, message: this.message } : { message: this.message };
  }
}
