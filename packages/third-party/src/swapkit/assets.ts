import {
  assetConstants,
  type ChainflipAsset,
  type ChainflipChain,
  getInternalAsset,
  type UncheckedAssetAndChain,
} from '@chainflip/utils/chainflip';
import logger, { inspectError } from '../logger.js';
import { swapkitFetch } from './api.js';

const CACHE_TTL_MS = 30 * 60_000; // 30 minutes

// the chain prefix of a swapkit identifier, e.g. `ARB` in `ARB.USDC-0xaf88...`
const swapkitChainCodes: Partial<Record<ChainflipChain, string>> = {
  Ethereum: 'ETH',
  Arbitrum: 'ARB',
  Tron: 'TRON',
  Bsc: 'BSC',
  Bitcoin: 'BTC',
  Solana: 'SOL',
};

const chainsBySwapkitCode = new Map(
  Object.entries(swapkitChainCodes).map(([chain, code]) => [code, chain as ChainflipChain]),
);

type SwapkitToken = { chain: string; ticker: string; identifier: string; decimals: number };

export type SwapkitProvider = { id: string; name: string; logoUrl: string | undefined };

type SwapkitAssets = {
  identifiers: Map<ChainflipAsset, string>;
  assetsByIdentifier: Map<string, ChainflipAsset>;
};

const toChainflipAsset = (token: SwapkitToken): ChainflipAsset | null => {
  const chain = chainsBySwapkitCode.get(token.chain);
  if (!chain) return null;

  const asset = getInternalAsset({ chain, asset: token.ticker } as UncheckedAssetAndChain, false);
  // every amount is converted with our decimals, so a token that disagrees can't be used
  return asset && assetConstants[asset].decimals === token.decimals ? asset : null;
};

const cached = <T>(load: () => Promise<T>) => {
  let value: { data: Promise<T>; expiresAt: number } | undefined;

  return () => {
    if (!value || value.expiresAt < Date.now()) {
      const data = load();
      value = { data, expiresAt: Date.now() + CACHE_TTL_MS };
      data.catch(() => {
        value = undefined;
      });
    }
    return value.data;
  };
};

export const getSwapkitAssets = cached(async (): Promise<SwapkitAssets> => {
  const { tokens } = await swapkitFetch<{ tokens: SwapkitToken[] }>('/tokens?provider=CHAINFLIP');

  const identifiers = new Map<ChainflipAsset, string>();
  const assetsByIdentifier = new Map<string, ChainflipAsset>();
  for (const token of tokens) {
    const asset = toChainflipAsset(token);
    if (asset) {
      identifiers.set(asset, token.identifier);
      assetsByIdentifier.set(token.identifier.toLowerCase(), asset);
    }
  }

  return { identifiers, assetsByIdentifier };
});

type SwapkitProviderListing = { provider: string; displayName?: string; logoURI?: string };

const PROVIDERS_RETRY_MS = 60_000;

const loadProviders = async () => {
  const providers = await swapkitFetch<SwapkitProviderListing[]>('/providers');
  return new Map<string, SwapkitProvider>(
    providers.map((p) => [
      p.provider,
      { id: p.provider, name: p.displayName ?? p.provider, logoUrl: p.logoURI },
    ]),
  );
};

let providers = new Map<string, SwapkitProvider>();
let providersExpireAt: number | undefined;
let providersRefresh: Promise<void> | undefined;

const refreshProviders = () => {
  providersRefresh ??= loadProviders()
    .then((loaded) => {
      providers = loaded;
      providersExpireAt = Date.now() + CACHE_TTL_MS;
    })
    .catch((error) => {
      logger.warn('failed to load swapkit providers', { error: inspectError(error) });
      providersExpireAt = Date.now() + PROVIDERS_RETRY_MS;
    })
    .finally(() => {
      providersRefresh = undefined;
    });
  return providersRefresh;
};

// names and logos are cosmetic, so only the first lookup waits on swapkit. later ones are served
// the last good map (or raw provider ids) while a refresh runs in the background
export const getSwapkitProviders = async () => {
  if (providersExpireAt === undefined) {
    await refreshProviders();
  } else if (providersExpireAt < Date.now()) {
    refreshProviders();
  }
  return providers;
};

export const getSupportedAssets = async () => {
  const { identifiers } = await getSwapkitAssets();
  return {
    assets: [...identifiers.keys()].map((asset) => ({
      chain: assetConstants[asset].chain,
      asset: assetConstants[asset].symbol,
    })),
  };
};
