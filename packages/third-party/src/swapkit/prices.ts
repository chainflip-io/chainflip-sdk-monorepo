import { assetConstants, type ChainflipAsset } from '@chainflip/utils/chainflip';
import { swapkitFetch } from './api.js';
import logger, { inspectError } from '../logger.js';
import { toWholeUnits } from '../utils/amounts.js';

// keyed by lowercased identifier, as swapkit's casing of an identifier varies between endpoints
export type UsdPrices = Map<string, number>;

type PriceEntry = { price_usd?: number; error?: string };

export const toPriceMap = (assets: { asset: string; price?: number }[] | undefined): UsdPrices =>
  new Map(
    (assets ?? []).flatMap(({ asset, price }) =>
      price && price > 0 ? [[asset.toLowerCase(), price] as const] : [],
    ),
  );

const CACHE_TTL_MS = 30_000;

// an asset swapkit can't price is cached as null, so it isn't asked for again within the ttl
const cache = new Map<string, { price: number | null; expiresAt: number }>();

const requestUsdPrices = async (identifiers: string[]) => {
  const entries = await swapkitFetch<PriceEntry[]>('/price', {
    tokens: identifiers.map((identifier) => ({ identifier })),
    metadata: false,
  });
  const expiresAt = Date.now() + CACHE_TTL_MS;
  // matched by position, since swapkit echoes identifiers back in its own casing
  identifiers.forEach((identifier, i) => {
    const price = entries[i]?.price_usd;
    const isPriced = !entries[i]?.error && price !== undefined && price > 0;
    cache.set(identifier.toLowerCase(), { price: isPriced ? price : null, expiresAt });
  });
};

// usd values are cosmetic, so a failure leaves the assets unpriced rather than failing the caller
export const fetchUsdPrices = async (identifiers: string[]): Promise<UsdPrices> => {
  const unique = [...new Map(identifiers.map((id) => [id.toLowerCase(), id])).values()];
  const uncached = unique.filter(
    (id) => (cache.get(id.toLowerCase())?.expiresAt ?? 0) <= Date.now(),
  );

  if (uncached.length > 0) {
    try {
      await requestUsdPrices(uncached);
    } catch (error) {
      logger.warn('failed to fetch swapkit usd prices', {
        identifiers: uncached,
        error: inspectError(error),
      });
    }
  }

  const prices: UsdPrices = new Map();
  for (const id of unique) {
    const price = cache.get(id.toLowerCase())?.price;
    if (price) prices.set(id.toLowerCase(), price);
  }
  return prices;
};

export const toUsdValue = (wholeUnits: string | null | undefined, price: number | undefined) =>
  wholeUnits && price ? Number(wholeUnits) * price : null;

export const toUsdValueOfBaseUnits = (
  baseUnits: string | null | undefined,
  asset: ChainflipAsset,
  price: number | undefined,
) =>
  baseUnits
    ? toUsdValue(toWholeUnits(BigInt(baseUnits), assetConstants[asset].decimals), price)
    : null;
