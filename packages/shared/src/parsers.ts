import { isValidSolanaAddress } from '@chainflip/solana';
import {
  isValidAssetAndChain,
  AssetAndChain,
  UncheckedAssetAndChain,
  chainflipChains,
  assetSymbols,
} from '@chainflip/utils/chainflip';
import * as ss58 from '@chainflip/utils/ss58';
import { isValidTronAddress } from '@chainflip/utils/tron';
import { z } from 'zod';

export const booleanString = z
  .string()
  .regex(/^(true|false)$/i)
  .transform((v) => v.toLowerCase() === 'true');
export const numericString = z.string().regex(/^[0-9]+$/);
export const numericOrEmptyString = z.string().regex(/^[0-9]*$/);
export const hexString = z.string().refine((v): v is `0x${string}` => /^0x[0-9a-f]*$/i.test(v));
// the rpc nodes decode these into bytes and reject an odd number of digits or a `0X` prefix
export const hexBytes = z
  .string()
  .refine((v): v is `0x${string}` => /^0x([0-9a-fA-F]{2})*$/.test(v), {
    message: 'must be a hex string of whole bytes',
  });
export const hexStringWithByteSize = (byteSize: number) =>
  hexBytes.refine((v) => v.length === 2 + byteSize * 2, {
    message: `must be exactly ${byteSize} bytes`,
  });
export const hexStringWithMaxByteSize = (maxByteSize: number) =>
  hexBytes.refine((val) => val.length / 2 <= maxByteSize + 1, {
    message: `String must be less than or equal to ${maxByteSize} bytes`,
  });

export const DOT_PREFIX = 0;

export const chainflipAddress = z.string().refine(
  (address) => {
    if (!address.startsWith('cF')) return false;
    // zod does not catch errors thrown by refinements
    try {
      ss58.decode(address);
      return true;
    } catch {
      return false;
    }
  },
  { error: (issue) => `${issue.input} is not a valid Chainflip address` },
);

export const solanaAddress = z.string().refine(isValidSolanaAddress, {
  error: (issue) => `${issue.input} is not a valid Solana address`,
});

export const tronAddress = z.string().refine(isValidTronAddress, {
  error: (issue) => `${issue.input} is not a valid Tron address`,
});

export const u16 = z.number().int().nonnegative().max(0xffff); // 2^16 - 1 = 65_535
export const basisPoints = z
  .number()
  .int({ message: 'must be in basis points' })
  .nonnegative()
  .max(0xffff); // the state chain stores basis points as a u16
export const u32 = z.number().int().nonnegative().max(0xffffffff); // 2^32 - 1 = 4_294_967_295

export const u128 = z
  .union([
    z.number().int().nonnegative().safe(),
    numericString,
    hexString.refine((v) => v.length > 2, { message: 'hex string must not be empty' }),
  ])
  .transform((arg) => BigInt(arg))
  .refine((n) => n < 2n ** 128n, { message: 'must be less than 2^128' });

// kept as a decimal string, the format in which prices are exchanged with the sdk
export const u256String = numericString.refine(
  // refinements also run if the regex does not match, and `BigInt` throws for non-numeric strings
  (v) => !/^[0-9]+$/.test(v) || BigInt(v) < 2n ** 256n,
  { message: 'must be less than 2^256' },
);

export const unsignedInteger = u128;

export const chain = z.enum(chainflipChains);
export const asset = z.enum(assetSymbols);

export const uncheckedAssetAndChain = z.object({
  asset: z.string(),
  chain: z.string(),
});

export const assetAndChain = uncheckedAssetAndChain.refine(
  (value): value is AssetAndChain =>
    chain.safeParse(value.chain).success &&
    asset.safeParse(value.asset).success &&
    isValidAssetAndChain(value as UncheckedAssetAndChain),
);
