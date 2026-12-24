import { ChainflipNetwork } from '@chainflip/utils/chainflip';
import { z } from 'zod';
import { assetAndChain, hexStringWithByteSize, u16, u32 } from '../parsers.js';
import { validateAddress } from '../validation/addressValidation.js';

export type AccountCreationDepositChannelParams = z.input<
  ReturnType<typeof getAccountCreationDepositChannelSchema>
>;

export const getAccountCreationDepositChannelSchema = (network: ChainflipNetwork) =>
  z
    .object({
      signatureData: z.object({
        Ethereum: z
          .object({
            signature: hexStringWithByteSize(65),
            signer: hexStringWithByteSize(20),
            sigType: z.literal('Eip712'),
          })
          .transform(({ sigType, ...rest }) => ({
            sig_type: sigType,
            ...rest,
          })),
      }),
      transactionMetadata: z
        .object({
          nonce: u32,
          expiryBlock: u32.positive(),
        })
        .transform(({ nonce, expiryBlock }) => ({
          nonce,
          expiry_block: expiryBlock,
        })),
      asset: assetAndChain,
      refundAddress: z.string(),
      boostFeeBps: u16.optional().default(0),
    })
    .superRefine(({ asset, refundAddress }, ctx) => {
      if (!validateAddress(asset.chain, refundAddress, network)) {
        ctx.addIssue({
          message: `Address "${refundAddress}" is not a valid "${asset.chain}" address for "${network}"`,
          code: z.ZodIssueCode.custom,
        });
      }
    });
