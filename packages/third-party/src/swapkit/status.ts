import { z } from 'zod';
import prisma, { type ThirdPartySwap, type ThirdPartySwapRequest } from '../prisma.js';
import { getSwapkitProviders } from './assets.js';
import { getEstimatedSecondsRemaining } from './track.js';
import ServiceError from '../utils/ServiceError.js';

const isInProgress = (swap: ThirdPartySwap | null) =>
  swap?.status === 'PENDING' || swap?.status === 'SWAPPING' || swap?.status === 'UNKNOWN';

const getStatus = (request: ThirdPartySwapRequest, swap: ThirdPartySwap | null) => {
  if (swap) return swap.status;
  if (request.srcTxHash) return 'TX_SUBMITTED';
  return request.expiresAt < new Date() ? 'EXPIRED' : 'WAITING_FOR_DEPOSIT';
};

export const getSwapkitStatus = async (swapRequestId: string) => {
  const request = z.uuid().safeParse(swapRequestId).success
    ? await prisma.thirdPartySwapRequest.findUnique({
        where: { id: swapRequestId },
        include: { swap: { include: { fees: { orderBy: { id: 'asc' } } } } },
      })
    : null;
  if (!request || request.provider !== 'SWAPKIT') {
    throw ServiceError.notFound('swap request not found');
  }
  const { swap } = request;
  const providers = await getSwapkitProviders();

  return {
    swapRequestId: request.id,
    status: getStatus(request, swap),
    originType: request.originType,
    createdAt: request.createdAt.toISOString(),
    routeId: request.routeId,
    providers: request.routeProviders.map(
      (id) => providers.get(id) ?? { id, name: id, logoUrl: undefined },
    ),
    srcAsset: { chain: request.srcChain, asset: request.srcAsset },
    destAsset: { chain: request.destChain, asset: request.destAsset },
    srcAddress: request.srcAddress,
    destAddress: request.destAddress,
    refundAddress: request.refundAddress,
    depositAddress: request.depositAddress,
    depositChannelId: request.depositChannelId,
    expiresAt: request.expiresAt.toISOString(),
    expectedSwapInputAmount: request.expectedSwapInputAmount.toFixed(),
    expectedSwapOutputAmount: request.expectedSwapOutputAmount.toFixed(),
    expectedMinSwapOutputAmount: request.expectedMinSwapOutputAmount.toFixed(),
    expectedSwapInputAmountUsd: request.expectedSwapInputAmountUsd?.toNumber() ?? null,
    expectedSwapOutputAmountUsd: request.expectedSwapOutputAmountUsd?.toNumber() ?? null,
    slippageTolerancePercent: request.slippageTolerancePercent?.toNumber() ?? null,
    fees:
      swap?.fees.map((fee) => ({
        type: fee.type,
        asset: fee.asset,
        amountWholeUnits: fee.amountWholeUnits.toFixed(),
        amountUsd: fee.amountUsd?.toNumber() ?? null,
        amountBps: fee.amountBps,
        protocol: fee.protocol,
      })) ?? [],
    estimatedDurationSeconds: request.estimatedDurationSeconds,
    srcTxHash: swap?.txRef ?? request.srcTxHash ?? null,
    swapInputAmount: swap?.swapInputAmount?.toFixed() ?? null,
    swapOutputAmount: swap?.swapOutputAmount?.toFixed() ?? null,
    refundAmount: swap?.refundAmount?.toFixed() ?? null,
    swapInputAmountUsd: swap?.swapInputAmountUsd?.toNumber() ?? null,
    swapOutputAmountUsd: swap?.swapOutputAmountUsd?.toNumber() ?? null,
    refundAmountUsd: swap?.refundAmountUsd?.toNumber() ?? null,
    effectiveSlippagePercent: swap?.effectiveSlippagePercent?.toFixed() ?? null,
    failureReason: swap?.failureReason ?? null,
    depositFinalisedAt: swap?.depositFinalisedAt?.toISOString() ?? null,
    completedAt: swap?.completedAt?.toISOString() ?? null,
    estimatedSecondsRemaining: isInProgress(swap)
      ? getEstimatedSecondsRemaining(swap?.providerStatus)
      : null,
    dca:
      swap?.dcaTotalChunks == null
        ? null
        : {
            totalChunks: swap.dcaTotalChunks,
            executedChunksCount: swap.dcaExecutedChunksCount,
            refundedChunksCount: swap.dcaRefundedChunksCount,
            intervalBlocks: swap.dcaIntervalBlocks,
          },
    providerStatus: swap?.providerStatus ?? null,
  };
};
