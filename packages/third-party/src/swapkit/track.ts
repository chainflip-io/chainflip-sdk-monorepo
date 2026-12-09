import {
  type ChainflipAsset,
  getInternalAsset,
  type UncheckedAssetAndChain,
} from '@chainflip/utils/chainflip';
import { z } from 'zod';
import { SwapkitApiError, swapkitFetch } from './api.js';
import { getSwapkitAssets } from './assets.js';
import type { Chain, ThirdPartySwapRequest } from '../prisma.js';

type SwapkitTrackStatus =
  | 'not_started'
  | 'pending'
  | 'swapping'
  | 'completed'
  | 'refunded'
  | 'unknown'
  | 'failed';

export type SwapkitTrackLeg = {
  status?: SwapkitTrackStatus;
  trackingStatus?: string;
  hash?: string;
  fromAsset?: string;
  fromAmount?: string;
  toAsset?: string;
  toAmount?: string;
  finalisedAt?: number;
  meta?: { refundReason?: string; failReason?: string };
};

export type SwapkitTrackedFee = {
  type: string;
  asset: string;
  amount: string;
  amountBps?: number;
  protocol?: string;
};

export type SwapkitTrackResponse = {
  status: SwapkitTrackStatus;
  trackingStatus?: string;
  hash?: string;
  fromAsset?: string;
  fromAddress?: string;
  fromAmount?: string;
  toAmount?: string;
  finalisedAt?: number;
  realizedSlippageBps?: number;
  legs?: SwapkitTrackLeg[];
  meta?: {
    refundReason?: string;
    failReason?: string;
    fees?: SwapkitTrackedFee[];
    amountInUsd?: string;
  };
};

const swapkitChainIds: Partial<Record<Chain, string>> = {
  Bitcoin: 'bitcoin',
  Solana: 'solana',
  Ethereum: '1',
  Arbitrum: '42161',
  Bsc: '56',
  Tron: '728126428',
};

export const getTxTrackBody = (chain: Chain, hash: string, routeId: string) => ({
  hash,
  chainId: swapkitChainIds[chain],
  routeId,
});

export const fetchTrack = async (body: object) => {
  try {
    return await swapkitFetch<SwapkitTrackResponse>('/track', body);
  } catch (error) {
    // swapkit answers 404 until it has indexed the transaction or a deposit into the channel
    if (error instanceof SwapkitApiError && error.status === 404) return null;
    throw error;
  }
};

export const toChainflipAsset = (chain: Chain, asset: string) =>
  getInternalAsset({ chain, asset } as UncheckedAssetAndChain) as ChainflipAsset;

export const toDate = (unixSeconds: number | undefined) =>
  unixSeconds && unixSeconds > 0 ? new Date(unixSeconds * 1000) : null;

const isFinalisedBefore = (tracked: SwapkitTrackResponse, createdAt: Date) => {
  const finalisedAt = toDate(tracked.legs?.[0]?.finalisedAt) ?? toDate(tracked.finalisedAt);
  return Boolean(finalisedAt && finalisedAt.getTime() < createdAt.getTime() - 60_000); // 1 minute buffer
};

export const isForeignTransaction = async (
  request: Pick<ThirdPartySwapRequest, 'srcChain' | 'srcAsset' | 'createdAt'>,
  tracked: SwapkitTrackResponse,
) => {
  if (isFinalisedBefore(tracked, request.createdAt)) return true;

  const { identifiers } = await getSwapkitAssets();
  const sellAsset = identifiers.get(toChainflipAsset(request.srcChain, request.srcAsset));
  return Boolean(
    tracked.fromAsset && sellAsset && tracked.fromAsset.toLowerCase() !== sellAsset.toLowerCase(),
  );
};

const transientSchema = z.object({
  transient: z.object({
    estimatedTimeToComplete: z.number().nonnegative().optional(),
    providerDetails: z
      .object({
        streamingDetails: z
          .object({
            quantity: z.number().int().positive(),
            count: z.number().int().nonnegative(),
            interval: z.number().int().nonnegative(),
            subSwapsMap: z.array(z.number()).default([]),
          })
          .optional(),
      })
      .optional(),
  }),
});

const REFUNDED_CHUNK = 2;

// swapkit only sends `transient` while a swap is in progress
const parseTransient = (providerStatus: unknown) => {
  const parsed = transientSchema.safeParse(providerStatus);
  return parsed.success ? parsed.data.transient : null;
};

export const getEstimatedSecondsRemaining = (providerStatus: unknown) =>
  parseTransient(providerStatus)?.estimatedTimeToComplete ?? null;

const getStreamingDetails = (providerStatus: unknown) =>
  parseTransient(providerStatus)?.providerDetails?.streamingDetails;

export const getDcaProgress = (providerStatus: unknown) => {
  const details = getStreamingDetails(providerStatus);
  if (!details) return null;
  const refundedChunks = details.subSwapsMap.filter((s) => s === REFUNDED_CHUNK).length;
  return {
    dcaTotalChunks: details.quantity,
    dcaExecutedChunksCount: details.count - refundedChunks,
    dcaRefundedChunksCount: refundedChunks,
    dcaIntervalBlocks: details.interval,
  };
};

export const isDcaInProgress = (providerStatus: unknown) => {
  const details = getStreamingDetails(providerStatus);
  return Boolean(details && details.count < details.quantity);
};
