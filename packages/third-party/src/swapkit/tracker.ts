import { type ChainflipAsset } from '@chainflip/utils/chainflip';
import { setTimeout as sleep } from 'timers/promises';
import { getSwapkitAssets } from './assets.js';
import { fetchUsdPrices, toUsdValue, toUsdValueOfBaseUnits, type UsdPrices } from './prices.js';
import {
  fetchTrack,
  getTxTrackBody,
  isForeignTransaction,
  getDcaProgress,
  isDcaInProgress,
  type SwapkitTrackedFee,
  type SwapkitTrackLeg,
  type SwapkitTrackResponse,
  toChainflipAsset,
  toDate,
} from './track.js';
import logger, { inspectError } from '../logger.js';
import prisma, {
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

type TrackedRequest = ThirdPartySwapRequest & { swap: ThirdPartySwap | null };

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
  if (request.srcTxHash) return getTxTrackBody(request.srcChain, request.srcTxHash, routeId);
  return { depositAddress: request.depositAddress, routeId };
};

const track = (request: ThirdPartySwapRequest) => fetchTrack(getTrackBody(request));

// legs that have not happened yet carry an all-zero placeholder hash
const realHash = (hash: string | undefined) => (hash && !/^(0x)?0*$/i.test(hash) ? hash : null);

// a leg carries an estimated amount until it has been paid. near marks a paid refund leg refunded
// rather than completed, and only a refund leg that has settled carries a finalisation time
const isPaidLeg = (leg: SwapkitTrackLeg) =>
  Boolean(
    realHash(leg.hash) &&
      (leg.status === 'completed' || (leg.status === 'refunded' && toDate(leg.finalisedAt))),
  );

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

const getAffiliateFeeBps = (tracked: SwapkitTrackResponse) => {
  const fees = tracked.meta?.fees?.filter((fee) => fee.type === 'affiliate');
  if (!fees?.length || fees.some((fee) => fee.amountBps === undefined)) return null;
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

// swapkit has reported fees in the wrong asset, a fee is never worth more than what was swapped
const toFeeUsdValue = (fee: SwapkitTrackedFee, prices: UsdPrices, inputUsd: number | null) => {
  const value = toUsdValue(fee.amount, prices.get(fee.asset.toLowerCase()));
  if (value === null || inputUsd === null || value <= inputUsd) return value;
  logger.warn('left unvalued a swapkit fee worth more than its swap', { fee, inputUsd });
  return null;
};

const toFeeRows = (fees: SwapkitTrackedFee[], prices: UsdPrices, inputUsd: number | null) =>
  fees.map((fee) => ({
    type: feeTypes.get(fee.type) ?? 'OTHER',
    asset: fee.asset,
    amountWholeUnits: fee.amount,
    amountUsd: toFeeUsdValue(fee, prices, inputUsd),
    amountBps: fee.amountBps ?? null,
    protocol: fee.protocol ?? null,
  }));

// swapkit stops reporting dca progress once the swap ends, so the last report can be some chunks
// short. every chunk has run by then, so any not seen refunded is counted as executed
const completeDcaProgress = (swap: ThirdPartySwap | null, status: ThirdPartySwapStatus) => {
  if (status !== 'COMPLETED' && status !== 'PARTIALLY_REFUNDED') return undefined;
  if (swap?.dcaTotalChunks == null) return undefined;
  return { dcaExecutedChunksCount: swap.dcaTotalChunks - (swap.dcaRefundedChunksCount ?? 0) };
};

// for values that are not critical, so continue if it fails
const loadIdentifiersLeniently = async () => {
  try {
    return (await getSwapkitAssets()).identifiers;
  } catch (error) {
    logger.warn('failed to load swapkit assets', { error: inspectError(error) });
    return new Map<ChainflipAsset, string>();
  }
};

const isPositive = (amount: string | undefined) => Boolean(amount && Number(amount) > 0);

// some routes (maya) report an input of 0, while the deposit leg holds the amount paid in
const findDepositLegAmount = (tracked: SwapkitTrackResponse, sellAsset: string | undefined) => {
  const deposit = tracked.legs?.[0];
  if (!sellAsset || deposit?.fromAsset?.toLowerCase() !== sellAsset) return undefined;
  return [deposit.fromAmount, deposit.toAmount].find(isPositive);
};

const buildSwapData = async (request: TrackedRequest, tracked: SwapkitTrackResponse) => {
  const srcAsset = toChainflipAsset(request.srcChain, request.srcAsset);
  const destAsset = toChainflipAsset(request.destChain, request.destAsset);
  const status = toSwapStatus(tracked);
  const isRefund = status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED';
  const isCompleted = status === 'COMPLETED' || status === 'FAILED' || isRefund;

  // the asset list is only loaded when a leg has to be matched against the sell asset
  const swapInputAmount = toBaseUnits(
    isPositive(tracked.fromAmount)
      ? tracked.fromAmount
      : findDepositLegAmount(
          tracked,
          (await loadIdentifiersLeniently()).get(srcAsset)?.toLowerCase(),
        ),
    srcAsset,
  );

  let refundLeg: SwapkitTrackLeg | undefined;
  if (isRefund) {
    const { identifiers } = await getSwapkitAssets();
    const sellAsset = identifiers.get(srcAsset)?.toLowerCase();
    // swapkit has no refund field, a refund is the leg that pays the sell asset back out
    const leg = tracked.legs?.slice(1).findLast((l) => l.toAsset?.toLowerCase() === sellAsset);
    // storing a refund amount ends tracking, so only a paid leg counts
    if (leg && isPaidLeg(leg)) refundLeg = leg;
  }

  return {
    status,
    swapInputAmount,
    swapOutputAmount:
      status === 'COMPLETED' || status === 'PARTIALLY_REFUNDED'
        ? toBaseUnits(tracked.toAmount, destAsset)
        : null,
    refundAmount: toBaseUnits(refundLeg?.toAmount, srcAsset),
    // swapkit measures slippage against the quote, so a partial refund or a deposit of another
    // amount than quoted reads as slippage. it is only meaningful on a full fill of the quote
    effectiveSlippagePercent:
      status === 'COMPLETED' &&
      tracked.realizedSlippageBps !== undefined &&
      swapInputAmount === request.expectedSwapInputAmount.toFixed()
        ? tracked.realizedSlippageBps / 100
        : null,
    effectiveAffiliateFeeBps: getAffiliateFeeBps(tracked),
    failureReason:
      tracked.meta?.refundReason ??
      tracked.meta?.failReason ??
      tracked.legs?.map((leg) => leg.meta?.refundReason ?? leg.meta?.failReason).find(Boolean) ??
      null,
    providerStatus: tracked as Prisma.InputJsonValue,
    ...(getDcaProgress(tracked) ?? completeDcaProgress(request.swap, status)),
    depositFinalisedAt:
      toDate(tracked.legs?.[0]?.finalisedAt) ?? request.swap?.depositFinalisedAt ?? null,
    completedAt: isCompleted
      ? (request.swap?.completedAt ?? toDate(tracked.finalisedAt) ?? new Date())
      : null,
  };
};

type SwapData = Awaited<ReturnType<typeof buildSwapData>>;

// findRequestsToTrack stops polling a swap once this holds, so it is true on exactly one poll
const isComplete = ({ status, refundAmount }: SwapData) =>
  !IN_PROGRESS_STATUSES.includes(status) &&
  !((status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED') && refundAmount === null);

const getCompletedSwapPrices = async (
  request: TrackedRequest,
  tracked: SwapkitTrackResponse,
  data: SwapData,
) => {
  const srcAsset = toChainflipAsset(request.srcChain, request.srcAsset);
  const destAsset = toChainflipAsset(request.destChain, request.destAsset);
  const identifiers = await loadIdentifiersLeniently();
  const srcId = identifiers.get(srcAsset) ?? '';
  const destId = identifiers.get(destAsset) ?? '';
  const feeAssets = tracked.meta?.fees?.map((fee) => fee.asset) ?? [];

  const prices = await fetchUsdPrices([srcId, destId, ...feeAssets].filter(Boolean));
  const srcPrice = prices.get(srcId.toLowerCase());
  const destPrice = prices.get(destId.toLowerCase());

  return {
    prices,
    usd: {
      swapInputAmountUsd:
        Number(tracked.meta?.amountInUsd) ||
        toUsdValueOfBaseUnits(data.swapInputAmount, srcAsset, srcPrice),
      swapOutputAmountUsd: toUsdValueOfBaseUnits(data.swapOutputAmount, destAsset, destPrice),
      refundAmountUsd: toUsdValueOfBaseUnits(data.refundAmount, srcAsset, srcPrice),
    },
  };
};

const schedules = new Map<string, { nextPollAt: number; interval: number }>();

const isDue = (request: TrackedRequest, now: number) =>
  (schedules.get(request.id)?.nextPollAt ?? 0) <= now;

const scheduleNextPoll = (request: TrackedRequest, now: number, isActive: boolean) => {
  const activeSince = isActive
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

const rejectSubmittedTx = async (
  swapRequestId: string,
  srcTxHash: string,
  tracked: SwapkitTrackResponse,
) => {
  logger.warn('cleared a submitted transaction that does not belong to its swap request', {
    swapRequestId,
    srcTxHash,
    fromAddress: tracked.fromAddress,
    fromAsset: tracked.fromAsset,
  });
  await prisma.thirdPartySwapRequest.updateMany({
    where: { id: swapRequestId, srcTxHash, swap: { is: null } },
    data: { srcTxHash: null },
  });
};

const trackRequest = async (request: TrackedRequest) => {
  const tracked = await track(request);
  const trackedHash = request.depositChannelId ? null : request.srcTxHash;
  const txRef = request.swap?.txRef ?? (tracked && findDepositHash(tracked)) ?? trackedHash;

  if (!tracked || !txRef) return false;

  if (trackedHash && !request.swap && (await isForeignTransaction(request, tracked))) {
    await rejectSubmittedTx(request.id, trackedHash, tracked);
    return false;
  }

  const data = await buildSwapData(request, tracked);
  const { prices, usd } = isComplete(data)
    ? await getCompletedSwapPrices(request, tracked, data)
    : { prices: new Map<string, number>(), usd: undefined };
  // swapkit leaves fees out until some have settled, so an absent list keeps the stored ones
  const fees =
    tracked.meta?.fees && toFeeRows(tracked.meta.fees, prices, usd?.swapInputAmountUsd ?? null);
  await prisma.thirdPartySwap.upsert({
    where: { swapRequestId: request.id },
    create: {
      ...data,
      ...usd,
      swapRequestId: request.id,
      srcChain: request.srcChain,
      txRef,
      fees: fees && { create: fees },
    },
    update: { ...data, ...usd, fees: fees && { deleteMany: {}, create: fees } },
  });
  return !request.swap || isDcaInProgress(tracked);
};

export const trackSwapkitSwaps = async (now = Date.now()) => {
  const requests = await findRequestsToTrack();
  forgetFinishedRequests(requests);

  for (const request of requests.filter((r) => isDue(r, now))) {
    try {
      const isActive = await trackRequest(request);
      scheduleNextPoll(request, now, isActive);
    } catch (error) {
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
