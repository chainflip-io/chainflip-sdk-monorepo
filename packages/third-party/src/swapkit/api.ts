import env from '../env.js';
import logger, { inspectError } from '../logger.js';
import ServiceError from '../utils/ServiceError.js';

const REQUEST_TIMEOUT_MS = 10_000;

export class SwapkitApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'SwapkitApiError';
  }
}

export const swapkitFetch = async <T>(path: string, body?: unknown): Promise<T> => {
  if (!env.THIRD_PARTY_SWAPKIT_API_KEY) throw ServiceError.unavailable('SwapKit is not configured');

  let response: Response;
  try {
    response = await fetch(`${env.THIRD_PARTY_SWAPKIT_API_URL}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.THIRD_PARTY_SWAPKIT_API_KEY,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn('swapkit request failed', { path, error: inspectError(error) });
    throw ServiceError.unavailable('SwapKit is unavailable');
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    // the whole body, so swapkit's full explanation is in the logs whatever its shape
    logger.info('swapkit request failed with an error response', {
      path,
      status: response.status,
      body: text.slice(0, 4000),
    });
    let json: { errorCode?: string; error?: string; message?: string } = {};
    try {
      json = JSON.parse(text) ?? {};
    } catch {
      // not json, the raw body is logged above
    }
    // the live api sends `error`, the v3 docs name it `errorCode`
    throw new SwapkitApiError(
      response.status,
      json.errorCode ?? json.error,
      json.message ?? json.error ?? `SwapKit request to ${path} failed`,
    );
  }

  return response.json() as Promise<T>;
};

export const toServiceError = (error: unknown): unknown => {
  if (!(error instanceof SwapkitApiError)) return error;
  if (error.status >= 400 && error.status < 500 && error.status !== 429) {
    return ServiceError.badRequest(error.message);
  }

  logger.warn('swapkit returned an error', { status: error.status, code: error.code });
  return ServiceError.unavailable('SwapKit is unavailable');
};
