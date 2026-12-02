import { z } from 'zod';

const envVar = z.string().trim();

const csvSet = envVar.default('').transform(
  (value) =>
    new Set(
      value
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    ),
);

const thirdPartyDatabaseUrl = envVar
  .url()
  .refine((url) => /^postgres(ql)?:\/\//.test(url), 'must be a postgres connection string')
  // keeps our `_prisma_migrations` table out of the swap service's `public` schema
  .refine(
    (url) => new URL(url).searchParams.get('schema') === 'third_party',
    'must end with `?schema=third_party`',
  );

const optionalBoolean = envVar.optional().transform((value) => value?.toUpperCase() === 'TRUE');

const schema = z.object({
  // the routes are only served on mainnet, see server.ts
  CHAINFLIP_NETWORK: z.enum(['backspin', 'sisyphos', 'perseverance', 'mainnet']),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  THIRD_PARTY_APP_PORT: envVar.default('8080').transform(Number),
  THIRD_PARTY_DATABASE_URL: thirdPartyDatabaseUrl,
  // origins allowed by CORS, e.g. `https://swap.chainflip.io`. empty = allow all (local dev only)
  THIRD_PARTY_ALLOWED_ORIGINS: csvSet,
  LOG_LEVEL: envVar.default('info'),
  // rejects new quotes and swaps while keeping status available for swaps already in flight
  THIRD_PARTY_MAINTENANCE_MODE: optionalBoolean,
  THIRD_PARTY_SWAPKIT_API_URL: envVar.default('https://api.swapkit.dev'),
  // empty = the swapkit routes respond 503
  THIRD_PARTY_SWAPKIT_API_KEY: envVar.default(''),
  THIRD_PARTY_SWAPKIT_AFFILIATE_FEE_BPS: envVar
    .default('30')
    .transform(Number)
    .pipe(z.number().int().nonnegative()),
  // polls swapkit for swap progress. run it on one replica, extra ones only duplicate the calls
  THIRD_PARTY_START_SWAPKIT_TRACKER: optionalBoolean,
  // prices fees in usd. the default is mainnet's, the only network that serves the routes
  THIRD_PARTY_CACHE_SERVICE_URL: envVar.url().default('https://cache-service.chainflip.io/graphql'),
  THIRD_PARTY_RATE_LIMIT_PER_MINUTE: envVar.default('120').transform(Number),
});

export type Env = z.output<typeof schema>;

const env: Env = schema.parse(process.env);

export default env;
