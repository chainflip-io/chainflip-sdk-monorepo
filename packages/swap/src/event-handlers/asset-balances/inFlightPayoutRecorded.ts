import {
  accountId,
  cfChainsAddressForeignChainAddress,
  cfPrimitivesChainsAssetsAnyAsset,
  cfPrimitivesChainsForeignChain,
  hexString,
  numberOrHex,
} from '@chainflip/processor/230/common';
import { z } from 'zod';
import { assertUnreachable } from '@/shared/functions.js';
import logger from '../../utils/logger.js';
import type { EventHandlerArgs } from '../index.js';

const egressId = z.tuple([cfPrimitivesChainsForeignChain, numberOrHex]);

const assetBalancesInFlightPayoutRecorded = z.object({
  payoutId: z.number(),
  asset: cfPrimitivesChainsAssetsAnyAsset,
  amount: numberOrHex,
  source: z.discriminatedUnion('__kind', [
    z.object({
      __kind: z.literal('Swap'),
      swapRequestId: numberOrHex,
      egressId,
      refundAddress: cfChainsAddressForeignChainAddress,
      isRefund: z.boolean(),
    }),
    z.object({ __kind: z.literal('RejectedDeposit'), depositTransactionHash: hexString }),
    z.object({
      __kind: z.literal('LpWithdrawal'),
      accountId,
      egressId,
      extrinsicIndex: z.number(),
    }),
    z.object({ __kind: z.literal('ValidatorReimbursement'), egressId }),
  ]),
  reference: z.object({
    broadcastId: z.number(),
    transferIndex: z.number(),
    fallbackBroadcastId: z.number().nullish(),
    blockNumber: z.number(),
    eventIndex: z.number(),
  }),
});

export type InFlightPayoutRecordedArgs = z.input<typeof assetBalancesInFlightPayoutRecorded>;

export default async function inFlightPayoutRecorded({ prisma, event, block }: EventHandlerArgs) {
  const { payoutId, source, reference } = assetBalancesInFlightPayoutRecorded.parse(event.args);
  const data = {
    inFlightPayoutId: payoutId,
    inFlightPayoutRecordedAt: new Date(block.timestamp),
    inFlightPayoutRecordedBlockIndex: `${block.height}-${event.indexInBlock}`,
  };
  const originBlockIndex = `${reference.blockNumber}-${reference.eventIndex}`;

  let count: number;
  switch (source.__kind) {
    case 'Swap': {
      const [chain, nativeId] = source.egressId;
      ({ count } = await prisma.egress.updateMany({
        where: { chain, nativeId, scheduledBlockIndex: originBlockIndex },
        data,
      }));
      break;
    }
    case 'RejectedDeposit':
      ({ count } = await prisma.failedSwap.updateMany({
        where: {
          refundBroadcast: {
            nativeId: reference.broadcastId,
            requestedBlockIndex: originBlockIndex,
          },
        },
        data,
      }));
      break;
    case 'LpWithdrawal':
    case 'ValidatorReimbursement':
      return;
    default:
      return assertUnreachable(source, 'unexpected in-flight payout source');
  }

  if (count !== 1) {
    logger.error('inFlightPayoutRecorded: expected exactly one record to link', {
      block: block.height,
      indexInBlock: event.indexInBlock,
      payoutId,
      source: source.__kind,
      originBlockIndex,
      count,
    });
  }
}
