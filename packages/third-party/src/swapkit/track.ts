import {
  type ChainflipAsset,
  getInternalAsset,
  type UncheckedAssetAndChain,
} from '@chainflip/utils/chainflip';
import { isValidTronAddress, tronAddressToHex } from '@chainflip/utils/tron';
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

// a tron address can be written in base58 or as hex with a 41 prefix
const toTronHex = (address: string) =>
  isValidTronAddress(address)
    ? tronAddressToHex(address).toLowerCase()
    : address
        .toLowerCase()
        .replace(/^0x/, '')
        .replace(/^41(?=[0-9a-f]{40}$)/, '');

const isSameAddress = (chain: Chain, a: string, b: string) => {
  if (chain === 'Solana') return a === b;
  if (chain === 'Tron') return toTronHex(a) === toTronHex(b);
  return a.toLowerCase() === b.toLowerCase();
};

// allows for block timestamps running ahead of our clock
const BLOCK_TIME_SKEW_MS = 60_000;

export const toDate = (unixSeconds: number | undefined) =>
  unixSeconds && unixSeconds > 0 ? new Date(unixSeconds * 1000) : null;

// the client's source address is unverified, so a transaction confirmed before the request
// existed is the only proof that a hash was copied from someone else's swap
const isFinalisedBefore = (tracked: SwapkitTrackResponse, createdAt: Date) => {
  const finalisedAt = toDate(tracked.legs?.[0]?.finalisedAt) ?? toDate(tracked.finalisedAt);
  return Boolean(finalisedAt && finalisedAt.getTime() < createdAt.getTime() - BLOCK_TIME_SKEW_MS);
};

export const compareSender = async (
  request: Pick<ThirdPartySwapRequest, 'srcChain' | 'srcAsset' | 'srcAddress' | 'createdAt'>,
  tracked: SwapkitTrackResponse,
): Promise<'matches' | 'differs' | 'unknown'> => {
  if (isFinalisedBefore(tracked, request.createdAt)) return 'differs';

  const { identifiers } = await getSwapkitAssets();
  const sellAsset = identifiers.get(toChainflipAsset(request.srcChain, request.srcAsset));
  const { fromAsset, fromAddress } = tracked;

  if (fromAsset && sellAsset && fromAsset.toLowerCase() !== sellAsset.toLowerCase()) {
    return 'differs';
  }
  if (fromAddress && request.srcAddress) {
    if (!isSameAddress(request.srcChain, fromAddress, request.srcAddress)) return 'differs';
    if (fromAsset && sellAsset) return 'matches';
  }
  return 'unknown';
};
