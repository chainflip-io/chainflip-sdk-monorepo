import { ChainflipNetwork } from '@chainflip/utils/chainflip';
import { z } from 'zod';
import { assetAndChain, numericString, u16 } from '../parsers.js';
import { ccmParamsSchema, dcaParams, fillOrKillParams } from '../schemas.js';
import { validateAddress } from '../validation/addressValidation.js';

const assets = z.object({
  srcAsset: assetAndChain,
  destAsset: assetAndChain,
});

// these amounts are stored in DECIMAL(30,0) columns
const amountString = numericString.max(30, { message: 'must have at most 30 digits' });

// these percentages are stored in DECIMAL(65,30) columns
const percentage = z.number().gt(-1e35).lt(1e35);

export const getOpenSwapDepositChannelSchema = (network: ChainflipNetwork) =>
  z
    .intersection(
      assets,
      z.object({
        destAddress: z.string(),
        amount: amountString,
        ccmParams: ccmParamsSchema.optional(),
        maxBoostFeeBps: u16.optional(),
        srcAddress: z.string().optional(),
        fillOrKillParams,
        dcaParams: dcaParams.optional(),
        /** @deprecated DEPRECATED(2.3): only sent by older sdks; will be removed */
        takeCommission: z.boolean().optional(),
        quote: z
          .object({
            intermediateAmount: amountString.optional(),
            egressAmount: amountString,
            estimatedPrice: z
              .string()
              .regex(/^[0-9]+(\.[0-9]+)?(e[+-]?[0-9]+)?$/i, { message: 'must be a decimal number' })
              .refine((v) => Number(v) < 1e35, { message: 'must be less than 10^35' }),
            recommendedSlippageTolerancePercent: percentage.optional(),
            recommendedLivePriceSlippageTolerancePercent: percentage.optional(),
          })
          .optional(),
      }),
    )
    .superRefine(({ ...val }, ctx) => {
      if (!validateAddress(val.destAsset.chain, val.destAddress, network)) {
        ctx.addIssue({
          message: `Address "${val.destAddress}" is not a valid "${val.destAsset.chain}" address for "${network}"`,
          code: z.ZodIssueCode.custom,
        });
      }

      if (!validateAddress(val.srcAsset.chain, val.fillOrKillParams.refundAddress, network)) {
        ctx.addIssue({
          message: `Address "${val.fillOrKillParams.refundAddress}" is not a valid "${val.srcAsset.chain}" address for "${network}"`,
          code: z.ZodIssueCode.custom,
        });
      }
    })
    .transform(({ amount, ...rest }) => ({
      ...rest,
      expectedDepositAmount: amount,
    }));

export const DepositChannelInfo = z.object({
  id: z.string(),
  depositAddress: z.string(),
  brokerCommissionBps: z.number(),
  maxBoostFeeBps: z.number(),
  issuedBlock: z.number(),
  srcChainExpiryBlock: z.string(),
  estimatedExpiryTime: z.number().optional(),
  channelOpeningFee: z.string(),
});
