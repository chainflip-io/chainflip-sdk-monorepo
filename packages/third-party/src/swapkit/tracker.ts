import {
  type ChainflipAsset,
  getInternalAsset,
  type UncheckedAssetAndChain,
} from '@chainflip/utils/chainflip';
import { setTimeout as sleep } from 'timers/promises';
import { SwapkitApiError, swapkitFetch } from './api.js';
import { getSwapkitAssets } from './assets.js';
import { getFeeUsdValue } from './fees.js';
import logger, { inspectError } from '../logger.js';
import prisma, {
  type Chain,
  Prisma,
  type ThirdPartySwap,
  type ThirdPartySwapFeeType,
  type ThirdPartySwapRequest,
  type ThirdPartySwapStatus,
} from '../prisma.js';
import { toBaseUnits } from '../utils/amounts.js';

const POLL_INTERVAL_MS = 5_000;
const ONE_HOUR_MS = 60 * 60_000;
const MAX_POLL_INTERVAL_MS = ONE_HOUR_MS;
const DEPOSIT_GRACE_MS = ONE_HOUR_MS;
const MAX_TRACKING_MS = 7 * 24 * ONE_HOUR_MS;

type SwapkitTrackStatus =
  | 'not_started'
  | 'pending'
  | 'swapping'
  | 'completed'
  | 'refunded'
  | 'unknown'
  | 'failed';

type SwapkitTrackLeg = {
  status?: SwapkitTrackStatus;
  trackingStatus?: string;
  hash?: string;
  toAsset?: string;
  toAmount?: string;
  finalisedAt?: number;
  meta?: { refundReason?: string; failReason?: string };
};

type SwapkitTrackedFee = {
  type: string;
  asset: string;
  amount: string;
  amountBps?: number;
  protocol?: string;
};

type SwapkitTrackResponse = {
  status: SwapkitTrackStatus;
  trackingStatus?: string;
  hash?: string;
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

type TrackedRequest = ThirdPartySwapRequest & { swap: ThirdPartySwap | null };

const swapkitChainIds: Partial<Record<Chain, string>> = {
  Bitcoin: 'bitcoin',
  Solana: 'solana',
  Ethereum: '1',
  Arbitrum: '42161',
  Bsc: '56',
  Tron: '728126428',
};

const IN_PROGRESS_STATUSES: ThirdPartySwapStatus[] = ['PENDING', 'SWAPPING', 'UNKNOWN'];

const findRequestsToTrack = () => {
  const now = Date.now();
  const trackingCutoff = new Date(now - MAX_TRACKING_MS);
  const graceCutoff = new Date(now - DEPOSIT_GRACE_MS);

  return prisma.thirdPartySwapRequest.findMany({
    where: {
      provider: 'SWAPKIT',
      // repeats the time bound of every branch below so the createdAt and expiresAt indexes can
      // narrow the scan, which the branches' swap conditions prevent on their own
      AND: { OR: [{ createdAt: { gt: trackingCutoff } }, { expiresAt: { gt: graceCutoff } }] },
      OR: [
        { swap: { is: null }, srcTxHash: { not: null }, createdAt: { gt: trackingCutoff } },
        {
          swap: { is: null },
          srcTxHash: null,
          OR: [{ depositChannelId: { not: null } }, { depositAddress: { not: null } }],
          expiresAt: { gt: graceCutoff },
        },
        {
          swap: { is: { status: { in: IN_PROGRESS_STATUSES } } },
          createdAt: { gt: trackingCutoff },
        },
        // the overall status settles before the refund leg is updated
        {
          swap: {
            is: { status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] }, refundAmount: null },
          },
          createdAt: { gt: trackingCutoff },
        },
      ],
    },
    include: { swap: true },
    orderBy: { createdAt: 'asc' },
  });
};

// the channel id comes from swapkit, while the hash is whatever the client submitted
const getTrackBody = (request: ThirdPartySwapRequest) => {
  const { routeId } = request;
  if (request.depositChannelId) return { depositChannelId: request.depositChannelId, routeId };
  if (request.srcTxHash) {
    return { hash: request.srcTxHash, chainId: swapkitChainIds[request.srcChain], routeId };
  }
  return { depositAddress: request.depositAddress, routeId };
};

const track = async (request: ThirdPartySwapRequest) => {
  try {
    return await swapkitFetch<SwapkitTrackResponse>('/track', getTrackBody(request));
  } catch (error) {
    // swapkit answers 404 until it has indexed the transaction or a deposit into the channel
    if (error instanceof SwapkitApiError && error.status === 404) return null;
    throw error;
  }
};

// legs that have not happened yet carry an all-zero placeholder hash
const realHash = (hash: string | undefined) => (hash && !/^(0x)?0*$/i.test(hash) ? hash : null);

const findDepositHash = (tracked: SwapkitTrackResponse) =>
  realHash(tracked.hash) ?? tracked.legs?.map((leg) => realHash(leg.hash)).find(Boolean) ?? null;

const isPartialRefund = (tracked: SwapkitTrackResponse) =>
  tracked.trackingStatus === 'partially_refunded' ||
  Boolean(tracked.legs?.some((leg) => leg.trackingStatus === 'partially_refunded'));

const toSwapStatus = (tracked: SwapkitTrackResponse): ThirdPartySwapStatus => {
  switch (tracked.status) {
    case 'completed':
      return isPartialRefund(tracked) ? 'PARTIALLY_REFUNDED' : 'COMPLETED';
    case 'refunded':
      return isPartialRefund(tracked) ? 'PARTIALLY_REFUNDED' : 'REFUNDED';
    case 'failed':
      return 'FAILED';
    case 'swapping':
      return 'SWAPPING';
    case 'unknown':
      return 'UNKNOWN';
    default:
      // several providers stay pending until they complete and only show progress here
      return tracked.trackingStatus === 'swapping' || tracked.trackingStatus === 'outbound'
        ? 'SWAPPING'
        : 'PENDING';
  }
};

const toChainflipAsset = (chain: Chain, asset: string) =>
  getInternalAsset({ chain, asset } as UncheckedAssetAndChain) as ChainflipAsset;

const toDate = (unixSeconds: number | undefined) =>
  unixSeconds && unixSeconds > 0 ? new Date(unixSeconds * 1000) : null;

const getAffiliateFeeBps = (tracked: SwapkitTrackResponse) => {
  const fees = tracked.meta?.fees?.filter((fee) => fee.type === 'affiliate');
  if (!fees?.length) return null;
  return fees.reduce((sum, fee) => sum + (fee.amountBps ?? 0), 0);
};

const feeTypes = new Map<string, ThirdPartySwapFeeType>([
  ['inbound', 'INGRESS'],
  ['outbound', 'EGRESS'],
  ['service', 'SERVICE'],
  ['affiliate', 'AFFILIATE'],
  ['liquidity', 'LIQUIDITY'],
  ['network', 'NETWORK'],
]);

const toFeeRows = (fees: SwapkitTrackedFee[]) =>
  Promise.all(
    fees.map(async (fee) => ({
      type: feeTypes.get(fee.type) ?? 'OTHER',
      asset: fee.asset,
      amountWholeUnits: fee.amount,
      amountUsd: await getFeeUsdValue(fee),
      amountBps: fee.amountBps ?? null,
      protocol: fee.protocol ?? null,
    })),
  );

const buildSwapData = async (request: TrackedRequest, tracked: SwapkitTrackResponse) => {
  const srcAsset = toChainflipAsset(request.srcChain, request.srcAsset);
  const destAsset = toChainflipAsset(request.destChain, request.destAsset);
  const status = toSwapStatus(tracked);
  const isRefund = status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED';
  const isCompleted = status === 'COMPLETED' || status === 'FAILED' || isRefund;

  let refundLeg: SwapkitTrackLeg | undefined;
  if (isRefund) {
    const { identifiers } = await getSwapkitAssets();
    const sellAsset = identifiers.get(srcAsset)?.toLowerCase();
    // swapkit has no refund field, a refund is the leg that pays the sell asset back out
    const leg = tracked.legs?.slice(1).findLast((l) => l.toAsset?.toLowerCase() === sellAsset);
    // a leg carries an estimated amount until it has been paid, and storing a refund amount ends
    // tracking, so only a paid leg counts
    if (leg?.status === 'completed' && realHash(leg.hash)) refundLeg = leg;
  }

  return {
    status,
    swapInputAmount: toBaseUnits(tracked.fromAmount, srcAsset),
    swapOutputAmount:
      status === 'COMPLETED' || status === 'PARTIALLY_REFUNDED'
        ? toBaseUnits(tracked.toAmount, destAsset)
        : null,
    refundAmount: toBaseUnits(refundLeg?.toAmount, srcAsset),
    // a partial refund reads as a large slippage, so it is only meaningful on a full fill
    effectiveSlippagePercent:
      status === 'COMPLETED' && tracked.realizedSlippageBps !== undefined
        ? tracked.realizedSlippageBps / 100
        : null,
    effectiveAffiliateFeeBps: getAffiliateFeeBps(tracked),
    failureReason:
      tracked.meta?.refundReason ??
      tracked.meta?.failReason ??
      tracked.legs?.map((leg) => leg.meta?.refundReason ?? leg.meta?.failReason).find(Boolean) ??
      null,
    providerStatus: tracked as Prisma.InputJsonValue,
    depositFinalisedAt:
      toDate(tracked.legs?.[0]?.finalisedAt) ?? request.swap?.depositFinalisedAt ?? null,
    completedAt: isCompleted
      ? (request.swap?.completedAt ?? toDate(tracked.finalisedAt) ?? new Date())
      : null,
  };
};

const schedules = new Map<string, { nextPollAt: number; interval: number }>();

const isDue = (request: TrackedRequest, now: number) =>
  (schedules.get(request.id)?.nextPollAt ?? 0) <= now;

// every request is polled on each tick for an hour after it is created or its funds are first
// seen, then the interval doubles on each poll
const scheduleNextPoll = (request: TrackedRequest, now: number, fundsSeen: boolean) => {
  const activeSince = fundsSeen
    ? now
    : Math.max(request.createdAt.getTime(), request.swap?.createdAt.getTime() ?? 0);
  const previousInterval = schedules.get(request.id)?.interval ?? POLL_INTERVAL_MS;
  const interval =
    now - activeSince < ONE_HOUR_MS
      ? POLL_INTERVAL_MS
      : Math.min(previousInterval * 2, MAX_POLL_INTERVAL_MS);

  schedules.set(request.id, { nextPollAt: now + interval, interval });
};

const forgetFinishedRequests = (requests: TrackedRequest[]) => {
  const ids = new Set(requests.map((request) => request.id));
  for (const id of schedules.keys()) {
    if (!ids.has(id)) schedules.delete(id);
  }
};

const trackRequest = async (request: TrackedRequest) => {
  const tracked = await track(request);
  const trackedHash = request.depositChannelId ? null : request.srcTxHash;
  const txRef = request.swap?.txRef ?? (tracked && findDepositHash(tracked)) ?? trackedHash;

  if (!tracked || !txRef) return false;

  const data = await buildSwapData(request, tracked);
  // swapkit leaves fees out until some have settled, so an absent list keeps the stored ones
  const fees = tracked.meta?.fees && (await toFeeRows(tracked.meta.fees));
  await prisma.thirdPartySwap.upsert({
    where: { swapRequestId: request.id },
    create: {
      ...data,
      swapRequestId: request.id,
      srcChain: request.srcChain,
      txRef,
      fees: fees && { create: fees },
    },
    update: { ...data, fees: fees && { deleteMany: {}, create: fees } },
  });
  return !request.swap;
};

export const trackSwapkitSwaps = async (now = Date.now()) => {
  const requests = await findRequestsToTrack();
  forgetFinishedRequests(requests);

  for (const request of requests.filter((r) => isDue(r, now))) {
    try {
      const fundsSeen = await trackRequest(request);
      scheduleNextPoll(request, now, fundsSeen);
    } catch (error) {
      // a failure can be specific to one request, so stopping here would starve every later one
      logger.error('failed to track swapkit swap', {
        swapRequestId: request.id,
        error: inspectError(error),
      });
      scheduleNextPoll(request, now, false);
    }
  }
};

export const startSwapkitTracker = () => {
  const controller = new AbortController();

  const run = (async () => {
    while (!controller.signal.aborted) {
      try {
        await trackSwapkitSwaps();
      } catch (error) {
        logger.error('swapkit tracker failed', { error: inspectError(error) });
      }
      await sleep(POLL_INTERVAL_MS, undefined, { signal: controller.signal }).catch(
        () => undefined,
      );
    }
  })();

  return async () => {
    controller.abort();
    await run;
  };
};
