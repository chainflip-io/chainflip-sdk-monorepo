// SwapKit takes and returns decimal strings in whole units, we work in base units

import { assetConstants, ChainflipAsset } from '@chainflip/utils/chainflip';

export const toWholeUnits = (amount: bigint, decimals: number): string => {
  const digits = amount.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
};

// digits beyond the asset's precision are truncated
export const fromWholeUnits = (amount: string, decimals: number): bigint => {
  if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error(`invalid amount "${amount}"`);
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.slice(0, decimals).padEnd(decimals, '0'));
};

export const toBaseUnits = (amount: string | undefined, asset: ChainflipAsset) => {
  if (!amount) return null;
  try {
    return fromWholeUnits(amount, assetConstants[asset].decimals).toString();
  } catch {
    return null;
  }
};
