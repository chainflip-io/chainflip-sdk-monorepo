import { type ChainflipAsset } from '@chainflip/utils/chainflip';
import env from './env.js';
import logger, { inspectError } from './logger.js';

const CACHE_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

// the cache service prices tokens by the frontend's chain id and token address, so these are the
// mainnet tokens from the frontend's asset list. routes are only served on mainnet
const cacheServiceTokens: Record<ChainflipAsset, { chainId: string; address: string }> = {
  Btc: { chainId: 'btc', address: NATIVE_TOKEN_ADDRESS },
  Eth: { chainId: 'evm-1', address: NATIVE_TOKEN_ADDRESS },
  Flip: { chainId: 'evm-1', address: '0x826180541412D574cf1336d22c0C0a287822678A' },
  Usdc: { chainId: 'evm-1', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  Usdt: { chainId: 'evm-1', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' },
  Wbtc: { chainId: 'evm-1', address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599' },
  Cbbtc: { chainId: 'evm-1', address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf' },
  ArbEth: { chainId: 'evm-42161', address: NATIVE_TOKEN_ADDRESS },
  ArbUsdc: { chainId: 'evm-42161', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  ArbUsdt: { chainId: 'evm-42161', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9' },
  Sol: { chainId: 'sol', address: NATIVE_TOKEN_ADDRESS },
  SolUsdc: { chainId: 'sol', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  SolUsdt: { chainId: 'sol', address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' },
  HubDot: { chainId: 'hub', address: NATIVE_TOKEN_ADDRESS },
  HubUsdc: { chainId: 'hub', address: '1337' },
  HubUsdt: { chainId: 'hub', address: '1984' },
  Trx: { chainId: 'evm-728126428', address: NATIVE_TOKEN_ADDRESS },
  TrxUsdt: { chainId: 'evm-728126428', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
  Bnb: { chainId: 'evm-56', address: NATIVE_TOKEN_ADDRESS },
  BscUsdt: { chainId: 'evm-56', address: '0x55d398326f99059fF775485246999027B3197955' },
};

const tokenPricesQuery = `
query GetTokenPrices($tokens: [PriceQueryInput!]!) {
  tokenPrices: getTokenPrices(input: $tokens) {
    chainId
    address
    usdPrice
  }
}`;

type TokenPrice = { chainId: string; address: string; usdPrice: number | null };

const tokenKey = ({ chainId, address }: { chainId: string; address: string }) =>
  `${chainId}:${address.toLowerCase()}`;

const fetchPrices = async () => {
  const response = await fetch(env.THIRD_PARTY_CACHE_SERVICE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      query: tokenPricesQuery,
      variables: { tokens: Object.values(cacheServiceTokens) },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`cache service responded with ${response.status}`);

  const body = (await response.json()) as { data?: { tokenPrices: TokenPrice[] } };
  if (!body.data) throw new Error('cache service returned no token prices');

  // prices come back in a different order from the request
  const pricesByToken = new Map(body.data.tokenPrices.map((p) => [tokenKey(p), p.usdPrice]));
  const prices: Partial<Record<ChainflipAsset, number>> = {};
  for (const [asset, token] of Object.entries(cacheServiceTokens)) {
    const price = pricesByToken.get(tokenKey(token));
    if (price) prices[asset as ChainflipAsset] = price;
  }
  return prices;
};

// usd prices are cosmetic, so a failed fetch leaves assets unpriced until the next attempt rather
// than holding up every caller with a retry
class PriceCache {
  prices: Partial<Record<ChainflipAsset, number>> = {};

  expiresAt = 0;

  fetchPromise: Promise<void> | undefined;

  async getAssetPrice(asset: ChainflipAsset): Promise<number | undefined> {
    if (Date.now() >= this.expiresAt) {
      this.fetchPromise ??= this.refresh();
      await this.fetchPromise;
    }
    return this.prices[asset];
  }

  private async refresh() {
    try {
      this.prices = await fetchPrices();
    } catch (error) {
      logger.warn('failed to fetch asset prices', { error: inspectError(error) });
      this.prices = {};
    } finally {
      this.expiresAt = Date.now() + CACHE_TTL_MS;
      this.fetchPromise = undefined;
    }
  }
}

const priceCache = new PriceCache();

export const getAssetPrice = priceCache.getAssetPrice.bind(priceCache);
