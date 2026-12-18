import { ChainflipAsset, readAssetValue } from '@chainflip/utils/chainflip';
import { FULL_TICK_RANGE } from '@/shared/consts.js';
import { AsyncCacheMap } from '@/shared/dataStructures.js';
import { assert } from '@/shared/guards.js';
import baseLogger, { inspectError } from './logger.js';
import { getLpAccounts } from './lp.js';
import { getPoolDepth, refreshEnvironmentCache } from './rpc.js';
import prisma, { Pool } from '../client.js';

const logger = baseLogger.child({ module: 'pools' });

const poolCache = new AsyncCacheMap({
  fetch: async (baseAsset: ChainflipAsset) =>
    prisma.pool.findUniqueOrThrow({
      where: { baseAsset_quoteAsset: { baseAsset, quoteAsset: 'Usdc' } },
    }),
  ttl: 60_000,
});

export const getPools = async (
  srcAsset: ChainflipAsset,
  destAsset: ChainflipAsset,
): Promise<Pool[]> => {
  if (srcAsset === 'Usdc' || destAsset === 'Usdc') {
    return [await poolCache.get(srcAsset === 'Usdc' ? destAsset : srcAsset)];
  }

  return Promise.all([poolCache.get(srcAsset), poolCache.get(destAsset)]);
};

const undeployedLiquidityCache = new AsyncCacheMap({
  fetch: async (asset: ChainflipAsset) => {
    const jitLpAccounts = await getLpAccounts();
    return jitLpAccounts.reduce(
      (sum, account) => sum + readAssetValue(account.assetBalances, asset),
      0n,
    );
  },
  resetExpiryOnLookup: false,
  ttl: 60_000,
});

const deployedLiquidityCache = new AsyncCacheMap({
  fetch: (asset: ChainflipAsset) => getPoolDepth(asset, 'Usdc', FULL_TICK_RANGE),
  resetExpiryOnLookup: false,
  ttl: 60_000,
});

export const getUndeployedLiquidity = async (asset: ChainflipAsset) =>
  undeployedLiquidityCache.get(asset);

export const getDeployedLiquidity = async (fromAsset: ChainflipAsset, toAsset: ChainflipAsset) => {
  assert(
    (fromAsset === 'Usdc' && toAsset !== 'Usdc') || (fromAsset !== 'Usdc' && toAsset === 'Usdc'),
    'One and only one asset must be USDC',
  );
  return fromAsset === 'Usdc'
    ? (await deployedLiquidityCache.get(toAsset)).baseLiquidityAmount
    : (await deployedLiquidityCache.get(fromAsset)).quoteLiquidityAmount;
};

export const getTotalLiquidity = async (
  fromAsset: ChainflipAsset,
  toAsset: ChainflipAsset,
  undeployedMultiplier: [numerator: bigint, denominator: bigint] = [1n, 1n],
) => {
  const [numerator, denominator] = undeployedMultiplier;
  const [deployedLiquidity, undeployedLiquidity] = await Promise.all([
    getDeployedLiquidity(fromAsset, toAsset),
    getUndeployedLiquidity(toAsset),
  ]);
  return deployedLiquidity + (undeployedLiquidity * numerator) / denominator;
};

const getActiveBaseAssets = async (): Promise<ChainflipAsset[]> => {
  const pools = await prisma.pool.findMany({ select: { baseAsset: true } });
  return pools.map((p) => p.baseAsset as ChainflipAsset);
};

export const warmCaches = async () => {
  try {
    const baseAssets = await getActiveBaseAssets();
    await Promise.all([
      refreshEnvironmentCache(),
      ...baseAssets.flatMap((asset) => [
        deployedLiquidityCache.refresh(asset),
        undeployedLiquidityCache.refresh(asset),
      ]),
    ]);
    logger.info('pool caches warmed', { assets: baseAssets });
  } catch (err) {
    logger.error('failed to warm pool caches', { err: inspectError(err) });
  }
};

export const startPoolCacheWarming = async () => {
  await warmCaches();
  const interval = setInterval(() => {
    warmCaches();
  }, 30_000);
  return () => clearInterval(interval);
};
