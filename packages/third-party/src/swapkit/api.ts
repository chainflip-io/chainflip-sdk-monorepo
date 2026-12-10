import env from '../env.js';
import logger, { inspectError } from '../logger.js';
import ServiceError from '../utils/ServiceError.js';

const SWAPKIT_API_URL = 'https://api.swapkit.dev';
const REQUEST_TIMEOUT_MS = 10_000;

const RAW_BODY_LOG_LENGTH = 300;

// what we know about an error response without swapkit's error fields, e.g. a firewall's html
// page. only ever logged, never sent to clients
type RawErrorResponse = { body: string; server?: string; cfRay?: string };

export class SwapkitApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly path: string,
    readonly raw?: RawErrorResponse,
  ) {
    super(message);
    this.name = 'SwapkitApiError';
  }
}

export const swapkitFetch = async <T>(path: string, body?: unknown): Promise<T> => {
  if (!env.THIRD_PARTY_SWAPKIT_API_KEY) throw ServiceError.unavailable('SwapKit is not configured');

  let response: Response;
  try {
    response = await fetch(`${SWAPKIT_API_URL}${path}`, {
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const json = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
      errorCode?: string;
      error?: string;
      message?: string;
    };
    // the live api sends `error`, the v3 docs name it `errorCode`
    const message = json.message ?? json.error;
    throw new SwapkitApiError(
      response.status,
      json.errorCode ?? json.error,
      message ?? `SwapKit request to ${path} failed`,
      path,
      message === undefined
        ? {
            body: text.replace(/\s+/g, ' ').trim().slice(0, RAW_BODY_LOG_LENGTH),
            server: response.headers.get('server') ?? undefined,
            cfRay: response.headers.get('cf-ray') ?? undefined,
          }
        : undefined,
    );
  }

  return response.json() as Promise<T>;
};

// codes the user can act on get our own wording, so swapkit's text never reaches the client
const userErrors: Partial<Record<string, { status: number; error: string; message: string }>> = {
  invalidDestinationAddress: {
    status: 400,
    error: 'invalidDestinationAddress',
    message:
      "This address can't receive this swap. Multisig vaults, smart contract wallets and token accounts aren't supported. Use a regular wallet address.",
  },
  invalidSourceAddress: {
    status: 400,
    error: 'invalidSourceAddress',
    message:
      "This wallet can't be used for this swap. Smart contract and multisig wallets aren't supported.",
  },
  insufficientBalance: {
    status: 400,
    error: 'insufficientBalance',
    message: "Your wallet doesn't hold enough funds for this swap.",
  },
  insufficientGas: {
    status: 400,
    error: 'insufficientGas',
    message: "Your wallet doesn't have enough funds to pay the network fees.",
  },
  unableToBuildTransaction: {
    status: 400,
    error: 'transactionBuildFailed',
    message:
      "The swap transaction couldn't be built. Check that your wallet can pay the network fees and try again.",
  },
  sellAssetAmountTooSmall: {
    status: 400,
    error: 'amountTooSmall',
    message: 'This amount is below the minimum for this route. Try a larger amount.',
  },
  swapSizeExceeded: {
    status: 400,
    error: 'swapSizeExceeded',
    message: 'This amount is above the maximum for this route. Try a smaller amount.',
  },
  // the flagged address is left out on purpose
  isSanctionedAddress: {
    status: 403,
    error: 'addressRejected',
    message: "This address can't be used for swaps.",
  },
  geoRestrictedToken: {
    status: 403,
    error: 'geoRestricted',
    message: "This asset isn't available in your region.",
  },
};

// rejecting our key or our request is our problem, and swapkit's message for a rejected key quotes
// the start of the key
const ourErrorCodes = [
  'apiKeyInvalid',
  'unauthorized',
  'invalidRequest',
  'invalidSourceAddressList',
];

export const toServiceError = (error: unknown): unknown => {
  if (!(error instanceof SwapkitApiError)) return error;

  const userError =
    error.code && Object.hasOwn(userErrors, error.code) ? userErrors[error.code] : undefined;
  if (userError) return new ServiceError(userError.message, userError.status, userError.error);

  if (error.status === 401 || ourErrorCodes.includes(error.code ?? '')) {
    logger.error('swapkit rejected our request', {
      path: error.path,
      status: error.status,
      code: error.code,
    });
    return ServiceError.unavailable('SwapKit is unavailable');
  }

  // winston appends a `message` field to the log message, which the alerts match exactly
  logger.warn('swapkit returned an error', {
    path: error.path,
    status: error.status,
    code: error.code,
    swapkitMessage: error.message,
    ...(error.raw && { raw: error.raw }),
  });
  if (error.status >= 400 && error.status < 500 && error.status !== 429) {
    return ServiceError.badRequest('SwapKit could not process this swap. Please try again.');
  }
  return ServiceError.unavailable('SwapKit is unavailable');
};
