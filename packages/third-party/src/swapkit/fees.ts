import { getSwapkitAssets } from './assets.js';
import logger, { inspectError } from '../logger.js';
import { getAssetPrice } from '../pricing.js';

// a fee in an asset chainflip doesn't list (e.g. THOR.RUNE) or can't price has no usd value
export const getFeeUsdValue = async (fee: { asset: string; amount: string }) => {
  try {
    const { assetsByIdentifier } = await getSwapkitAssets();
    const asset = assetsByIdentifier.get(fee.asset.toLowerCase());
    const price = asset && (await getAssetPrice(asset));
    return price ? Number(fee.amount) * price : null;
  } catch (error) {
    logger.warn('failed to price swapkit fee', { asset: fee.asset, error: inspectError(error) });
    return null;
  }
};
