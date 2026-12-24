import {
  ChainflipAsset,
  chainflipAssets,
  chainflipNetworks,
  InternalAssetMap,
} from '@chainflip/utils/chainflip';
import { number, z } from 'zod';
import { isNotNullish } from '@/shared/guards.js';

const logWarning = (message: string, meta: Record<string, unknown>) =>
  // eslint-disable-next-line no-console
  console.warn({ message, ...meta });

const chainflipNetwork = z.enum(chainflipNetworks);

const envVar = z.string().trim();

const urlWithProtocol = <T extends string>(protocol: T) =>
  envVar
    .url()
    .refine((url): url is `${T}://${string}` | `${T}s://${string}` =>
      new RegExp(String.raw`^${protocol}s?://`).test(url),
    );

const httpUrl = urlWithProtocol('http');
const wsUrl = urlWithProtocol('ws');
const redisUrl = urlWithProtocol('redis');
const postgresUrl = envVar
  .url()
  .refine((url): url is `postgres://${string}` | `postgresql://${string}` =>
    /^postgres(ql)?:\/\//.test(url),
  );

const optionalBoolean = envVar.optional().transform((value) => value?.toUpperCase() === 'TRUE');

const optionalNumber = (defaultValue: number) =>
  envVar.optional().transform((n) => Number(n) || defaultValue);

const optionalString = (defaultValue: string) => envVar.default(defaultValue);

const nodeEnv = z.enum(['development', 'production', 'test']);

const internalAssetCsv = (name: string) =>
  optionalString('').transform(
    (string) =>
      new Set(
        string.split(',').filter((asset): asset is ChainflipAsset => {
          if (!asset) return false;
          const isValid = chainflipAssets.includes(asset as ChainflipAsset);
          if (!isValid) {
            logWarning('incorrect asset in internal asset csv', {
              asset,
              name,
            });
          }
          return isValid;
        }),
      ),
  );

const internalAssetMap = <Z extends z.ZodTypeAny>(
  name: string,
  defaultValue: Partial<InternalAssetMap<z.output<Z>>>,
  valueSchema: Z,
) =>
  optionalString(JSON.stringify(defaultValue)).transform((string) => {
    const assetsSchema = z.enum(chainflipAssets);
    return Object.fromEntries(
      Object.entries(JSON.parse(string))
        .map(([key, value]) => {
          const parsedKey = assetsSchema.safeParse(key);
          if (!parsedKey.success) {
            logWarning('invalid asset in internal asset map', {
              name,
              key,
              error: parsedKey.error.message,
            });
            return null;
          }
          const parsedValue = valueSchema.safeParse(value);
          if (!parsedValue.success) {
            logWarning('invalid value in internal asset map', {
              name,
              key: parsedKey.data,
              value,
              error: parsedValue.error.message,
            });
            return null;
          }

          return [parsedKey.data, parsedValue.data] as const;
        })
        .filter(isNotNullish),
    );
  });

export default z
  .object({
    RPC_NODE_HTTP_URL: httpUrl,
    START_HTTP_SERVICE: optionalBoolean,
    START_PROCESSOR: optionalBoolean,
    SWAPPING_APP_PORT: optionalNumber(8080),
    RPC_NODE_WSS_URL: wsUrl,
    SOLANA_RPC_HTTP_URL: httpUrl.optional(),
    BITCOIN_RPC_HTTP_URL: httpUrl.optional(),
    CHAINFLIP_NETWORK: chainflipNetwork,
    QUOTE_TIMEOUT: optionalNumber(1000),
    NODE_ENV: nodeEnv.default('production'),
    INDEXER_DATABASE_URL: postgresUrl,
    INDEXER_QUERY_TIMEOUT: optionalNumber(10_000),
    PROCESSOR_BATCH_SIZE: optionalNumber(50),
    PROCESSOR_TRANSACTION_TIMEOUT: optionalNumber(10_000),
    REDIS_URL: redisUrl.optional(),
    REDIS_URL_BACKOFFICE: redisUrl.optional(),
    MESSAGE_QUEUE_DELAY_MS: optionalNumber(0),
    MAINTENANCE_MODE: optionalBoolean,
    LIQUIDITY_WARNING_THRESHOLD: optionalNumber(-5),
    COINGECKO_API_KEY: z.string().optional(),
    DCA_DEFAULT_SELL_CHUNK_SIZE_USD: optionalNumber(10000),
    DCA_SELL_CHUNK_SIZE_USD: internalAssetMap('DCA_SELL_CHUNK_SIZE_USD', {}, z.number()),
    DCA_BUY_CHUNK_SIZE_USD: internalAssetMap('DCA_BUY_CHUNK_SIZE_USD', {}, z.number()),
    DCA_100K_USD_PRICE_IMPACT_PERCENT: internalAssetMap(
      'DCA_100K_USD_PRICE_IMPACT_PERCENT',
      {},
      z.number(),
    ),
    QUOTING_BASE_SLIPPAGE: internalAssetMap('QUOTING_BASE_SLIPPAGE', {}, z.number()),
    QUOTER_DCA_V2_DEPOSIT_ASSETS: internalAssetCsv('QUOTER_DCA_V2_DEPOSIT_ASSETS'),
    QUOTER_DCA_V2_DESTINATION_ASSETS: internalAssetCsv('QUOTER_DCA_V2_DESTINATION_ASSETS'),
    QUOTER_DCA_V2_MAX_USD_VALUE: envVar
      .optional()
      .transform((value) => Number(value) || undefined)
      .describe(
        'The upper limit in USD value for DCA v2 eligibility. If undefined, DCA v2 is disabled.',
      ),
    DCA_CHUNK_INTERVAL_BLOCKS: optionalNumber(2),
    NON_BTC_RECOMMENDED_RETRY_DURATION_MINUTES: optionalNumber(5).describe(
      'The retry duration recommended in quotes for pairs that do not include BTC',
    ),
    FULLY_DISABLED_INTERNAL_ASSETS: internalAssetCsv('FULLY_DISABLED_INTERNAL_ASSETS'),
    DCA_DISABLED_INTERNAL_ASSETS: internalAssetCsv('DCA_DISABLED_INTERNAL_ASSETS'),
    DISABLED_DEPOSIT_INTERNAL_ASSETS: internalAssetCsv('DISABLED_DEPOSIT_INTERNAL_ASSETS'),
    DISABLED_DESTINATION_INTERNAL_ASSETS: internalAssetCsv('DISABLED_DESTINATION_INTERNAL_ASSETS'),
    MAX_CHANNELS_OPEN_PER_ADDRESS: optionalNumber(25),
    DISABLE_DCA_QUOTING: optionalBoolean,
    // in case we want to disable quoting as a part of maintenance mode
    DISABLE_QUOTING: optionalBoolean,
    QUOTING_ALLOWED_ORIGINS: optionalString('').transform(
      (string) =>
        new Set(
          string
            .split(',')
            .map((origin) => origin.trim().toLowerCase())
            .filter(Boolean),
        ),
    ),
    DISABLE_BOOST_QUOTING: optionalBoolean,
    DISABLE_ACCOUNT_CREATION_CHANNELS: optionalBoolean,
    STABLE_COIN_SLIPPAGE_MIN_PRICE: optionalNumber(0.995).describe(
      'The targeted minimum price for stable coin swaps when providing a slippage recommendation',
    ),
    SOLANA_TX_REF_QUEUE_INTERVAL: optionalNumber(1000),
    SOLANA_TX_REF_QUEUE_BATCH_SIZE: optionalNumber(10),
    QUOTER_BALANCE_TRACKER_ACTIVE: optionalBoolean.prefault('true'),
    QUOTER_BALANCE_TOLERANCE_PERCENT: optionalNumber(10),
    QUOTER_USE_MEV_FACTOR: optionalBoolean,
    BROKER_COMMISSION_BPS: optionalNumber(0),
    RPC_BROKER_HTTPS_URL: httpUrl,
    // TODO: remove after brokerAccount is deprecated
    RESERVED_BROKER_ACCOUNTS: optionalString('cFLRQDfEdmnv6d2XfHJNRBQHi4fruPMReLSfvB8WWD2ENbqj7')
      .transform(
        (string) =>
          new Set(
            string
              .split(',')
              .map((account) => account.trim())
              .filter(Boolean),
          ),
      )
      .describe(
        'Broker accounts operated by chainflip that may not be passed as `brokerAccount` when encoding vault swaps',
      ),
    ENABLE_QUOTE_TIMING_LOGS: optionalBoolean.prefault('false'),
    DISABLE_RECOMMENDED_LIVE_PRICE_SLIPPAGE: optionalBoolean,
    ENABLE_POOL_CACHE_WARMING: optionalBoolean.prefault('false'),
    ENABLE_QUOTE_MESSAGE_QUEUE: optionalBoolean.prefault('false'),
    CHECK_ALL_LPS_FOR_LIQUIDITY: optionalBoolean.prefault('false'),
    DEFAULT_TIGHT_LPP_SLIPPAGE_BPS: optionalNumber(50),
    DEFAULT_LPP_SLIPPAGE_BPS: number().optional(),
    GET_ENVIRONMENT_CACHE_TTL: optionalNumber(6_000),
    ENABLE_QUOTE_RATE_LIMIT: optionalBoolean.prefault('false'),
    ENABLE_NOT_FOUND_RATE_LIMIT: optionalBoolean.prefault('true'),
    NOT_FOUND_MAX_REQUESTS_LIMIT: optionalNumber(10),
    NOT_FOUND_RATE_LIMIT_WINDOW_MS: optionalNumber(60_000),
    NOT_FOUND_RATE_LIMIT_BLOCK_DURATION_MS: optionalNumber(600_000),
    QUOTE_RATE_LIMIT_WINDOW_MS: optionalNumber(60_000),
    QUOTE_RATE_LIMIT_MAX_REQUESTS: optionalNumber(100),
    QUOTE_RATE_LIMIT_BLOCK_DURATION_MS: optionalNumber(300_000),
  })
  // eslint-disable-next-line n/no-process-env
  .parse(process.env);
