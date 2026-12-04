import {
  assetConstants,
  type ChainflipAsset,
  chainflipEvmChains,
} from '@chainflip/utils/chainflip';
import { z } from 'zod';
import env from '../env.js';
import logger from '../logger.js';
import prisma, { type Chain, Prisma } from '../prisma.js';
import { SwapkitApiError, swapkitFetch, toServiceError } from './api.js';
import { getSwapkitAssets } from './assets.js';
import { fetchUsdPrices, toPriceMap, toUsdValue } from './prices.js';
import {
  quoteParamsSchema,
  quoteSwapkit,
  type SwapkitFee,
  toAssetAndChain,
  toQuoteParams,
  toRouteFees,
  usesDepositChannel,
} from './quote.js';
import { toBaseUnits as toBaseUnitsOrNull } from '../utils/amounts.js';
import ServiceError from '../utils/ServiceError.js';

const WALLET_SWAP_REQUEST_TTL_MS = 60 * 60_000;
const DEPOSIT_CHANNEL_FALLBACK_TTL_MS = 24 * 60 * 60_000;

const PRICE_MOVED_ERROR_CODES = ['outputBelowPublishedFloor', 'outputAmountDeviationTooHigh'];

// a swap re-prices the route, so its minimum can drift a few base units from the accepted one
// even when nothing changed. this much shortfall is let through, anything more needs the user's
// consent
const PAYOUT_FLOOR_TOLERANCE_BPS = 10n;

type SwapkitSwapResponse = {
  routeId: string;
  providers: string[];
  sellAsset: string;
  buyAsset: string;
  sellAmount: string;
  expectedBuyAmount: string;
  expectedBuyAmountMaxSlippage: string;
  estimatedTime?: { total?: number };
  fees?: SwapkitFee[];
  warnings?: unknown[];
  txType?: string;
  tx?: unknown;
  approvalTx?: unknown;
  inboundAddress?: string;
  memo?: string;
  meta?: {
    depositAddress?: string;
    providerDepositChannelId?: string;
    depositChannelExpiration?: number;
    assets?: { asset: string; price?: number }[];
  };
};

const nonEmptyAddress = z.string().trim().min(1);

const swapRequestSchema = quoteParamsSchema
  .extend({
    swapRequestId: z.uuid().optional(),
    routeId: z.string().min(1),
    providers: z.array(z.string().min(1)).min(1),
    minSwapOutputAmount: z
      .string()
      .regex(/^[0-9]+$/, 'minSwapOutputAmount must be an integer in base units')
      .transform(BigInt),
    sourceAddress: nonEmptyAddress.optional(),
    destAddress: nonEmptyAddress,
    refundAddress: nonEmptyAddress.optional(),
  })
  .transform((args, ctx) => {
    const quoteParams = toQuoteParams(args, ctx);
    const isDepositChannel = usesDepositChannel(args.srcChain);
    const refundAddress = args.refundAddress ?? args.sourceAddress;

    if (!isDepositChannel && !args.sourceAddress) {
      ctx.addIssue({ code: 'custom', message: 'sourceAddress is required for wallet swaps' });
      return z.NEVER;
    }
    if (!refundAddress) {
      ctx.addIssue({ code: 'custom', message: 'refundAddress is required for deposit swaps' });
      return z.NEVER;
    }

    return {
      ...quoteParams,
      swapRequestId: args.swapRequestId,
      routeId: args.routeId,
      providers: args.providers,
      minSwapOutputAmount: args.minSwapOutputAmount,
      isDepositChannel,
      // a deposit channel has no sender, so swapkit is given the refund address in its place
      sourceAddress: isDepositChannel ? refundAddress : args.sourceAddress!,
      destAddress: args.destAddress,
      refundAddress,
    };
  });

type SwapRequest = z.output<typeof swapRequestSchema>;

// swapkit's default slippage setting (WARNING) returns a re-priced route even when it pays less
// than the quote did, so the payout floor below decides. STRICT would only return an error, with
// no new amounts to put to the user
const postSwapkitSwap = (request: SwapRequest, routeId: string) =>
  swapkitFetch<SwapkitSwapResponse>('/v3/swap', {
    routeId,
    sourceAddress: request.sourceAddress,
    destinationAddress: request.destAddress,
    refundAddress: request.refundAddress,
    disableBuildTx: request.isDepositChannel || undefined,
  });

const priceMovedError = () =>
  ServiceError.conflict(
    'The price moved below your minimum payout since the quote, request a new quote',
    'priceMoved',
  );

const isBelowAcceptedMinimum = (minSwapOutputAmount: bigint, request: SwapRequest) =>
  minSwapOutputAmount * 10_000n <
  request.minSwapOutputAmount * (10_000n - PAYOUT_FLOOR_TOLERANCE_BPS);

type ChangedRoute = {
  routeId: string;
  expectedSwapOutputAmount: string;
  expectedMinSwapOutputAmount: string;
  fees: ReturnType<typeof toRouteFees>;
};

// fees can rise between the quote and the swap, e.g. an address that has no token account on
// solana or is not activated on tron. the user gets the new amounts to confirm, and confirms by
// requesting the swap again with this route and minimum
const quoteChangedError = (route: ChangedRoute) =>
  ServiceError.conflict(
    'The minimum payout dropped since the quote, confirm the new amounts to continue',
    'quoteChanged',
    route,
  );

// swapkit keeps a quoted route for 5 minutes, so a swap started later needs a fresh quote. it
// must come from the same providers and pay at least the minimum the user accepted, since
// anything else needs the user's consent
const requoteRouteId = async (request: SwapRequest) => {
  const { routes } = await quoteSwapkit(request);
  const route = routes.find(
    (r) => r.providers.map((p) => p.id).join() === request.providers.join(),
  );
  if (!route) {
    throw ServiceError.conflict(
      'This route is no longer available, request a new quote',
      'routeUnavailable',
    );
  }
  if (isBelowAcceptedMinimum(BigInt(route.expectedMinSwapOutputAmount), request)) {
    logger.info('requoted swapkit route pays less than the accepted minimum', {
      providers: request.providers,
      acceptedMin: request.minSwapOutputAmount.toString(),
      requotedMin: route.expectedMinSwapOutputAmount,
      requotedExpected: route.expectedSwapOutputAmount,
      fees: route.fees,
    });
    throw quoteChangedError({
      routeId: route.routeId,
      expectedSwapOutputAmount: route.expectedSwapOutputAmount,
      expectedMinSwapOutputAmount: route.expectedMinSwapOutputAmount,
      fees: route.fees,
    });
  }
  return route.routeId;
};

const requestSwapWithRequote = async (request: SwapRequest) => {
  try {
    return await postSwapkitSwap(request, request.routeId);
  } catch (error) {
    if (!(error instanceof SwapkitApiError) || error.code !== 'swapRouteNotFound') throw error;
    return postSwapkitSwap(request, await requoteRouteId(request));
  }
};

const callSwapkit = async (request: SwapRequest) => {
  try {
    return await requestSwapWithRequote(request);
  } catch (error) {
    if (error instanceof SwapkitApiError && PRICE_MOVED_ERROR_CODES.includes(error.code ?? '')) {
      logger.info('swapkit rejected the swap below its price floor', {
        providers: request.providers,
        code: error.code,
        message: error.message,
      });
      throw priceMovedError();
    }
    throw toServiceError(error);
  }
};

// wallet swaps can be paid into a provider channel too (NEAR returns one), which status tracking
// needs. without a channel id, a wallet swap's inboundAddress is a shared provider vault
const getProviderChannel = (swap: SwapkitSwapResponse, isDepositChannel: boolean) => {
  const depositChannelId = swap.meta?.providerDepositChannelId ?? null;
  const address = swap.meta?.depositAddress ?? swap.inboundAddress ?? null;

  if (isDepositChannel) {
    if (!address) throw ServiceError.unavailable('SwapKit did not return a deposit address');
    if (swap.memo) throw ServiceError.unavailable('SwapKit route requires an unsupported memo');
  }

  const expiration = swap.meta?.depositChannelExpiration;
  return {
    depositChannelId,
    depositAddress: isDepositChannel || depositChannelId ? address : null,
    expiresAt: expiration ? new Date(expiration * 1000) : null,
  };
};

const toBaseUnits = (amount: string, asset: ChainflipAsset) => {
  const baseUnits = toBaseUnitsOrNull(amount, asset);
  if (baseUnits === null) throw ServiceError.unavailable('SwapKit returned an unreadable amount');
  return baseUnits;
};

const assertSwapMatchesRequest = async (swap: SwapkitSwapResponse, request: SwapRequest) => {
  const { identifiers } = await getSwapkitAssets();
  const isSameAsset = (identifier: string, asset: ChainflipAsset) =>
    identifier.toLowerCase() === identifiers.get(asset)?.toLowerCase();

  if (
    !isSameAsset(swap.sellAsset, request.srcAsset) ||
    !isSameAsset(swap.buyAsset, request.destAsset) ||
    BigInt(toBaseUnits(swap.sellAmount, request.srcAsset)) > request.amount
  ) {
    throw ServiceError.badRequest('routeId does not match the requested assets and amount');
  }
};

// the same floor on every chain: the swap never starts with a minimum below what the user accepted
const assertPayoutFloor = (swap: SwapkitSwapResponse, request: SwapRequest) => {
  const minSwapOutputAmount = BigInt(
    toBaseUnits(swap.expectedBuyAmountMaxSlippage, request.destAsset),
  );
  if (isBelowAcceptedMinimum(minSwapOutputAmount, request)) {
    logger.info('swapkit swap pays less than the accepted minimum', {
      routeId: swap.routeId,
      acceptedMin: request.minSwapOutputAmount.toString(),
      swapMin: minSwapOutputAmount.toString(),
      // what swapkit returned at /v3/swap, to see why its minimum differs from the quote's
      providers: swap.providers,
      sellAmount: swap.sellAmount,
      expectedBuyAmount: swap.expectedBuyAmount,
      expectedBuyAmountMaxSlippage: swap.expectedBuyAmountMaxSlippage,
      fees: swap.fees,
      warnings: swap.warnings,
    });
    throw quoteChangedError({
      routeId: swap.routeId,
      expectedSwapOutputAmount: toBaseUnits(swap.expectedBuyAmount, request.destAsset),
      expectedMinSwapOutputAmount: minSwapOutputAmount.toString(),
      fees: toRouteFees(swap.fees ?? [], toPriceMap(swap.meta?.assets)),
    });
  }
};

const getExpectedUsdValues = async (swap: SwapkitSwapResponse) => {
  const prices = toPriceMap(swap.meta?.assets);
  const unpriced = [swap.sellAsset, swap.buyAsset].filter((id) => !prices.has(id.toLowerCase()));
  for (const [id, price] of await fetchUsdPrices(unpriced)) prices.set(id, price);

  return {
    expectedSwapInputAmountUsd: toUsdValue(
      swap.sellAmount,
      prices.get(swap.sellAsset.toLowerCase()),
    ),
    expectedSwapOutputAmountUsd: toUsdValue(
      swap.expectedBuyAmount,
      prices.get(swap.buyAsset.toLowerCase()),
    ),
  };
};

const assertRequestCanBeUpdated = async (swapRequestId: string) => {
  const existing = await prisma.thirdPartySwapRequest.findUnique({
    where: { id: swapRequestId },
    select: {
      provider: true,
      depositAddress: true,
      depositChannelId: true,
      srcTxHash: true,
      swap: { select: { id: true } },
    },
  });
  if (!existing || existing.provider !== 'SWAPKIT') {
    throw ServiceError.notFound('swap request not found');
  }
  if (existing.swap || existing.srcTxHash) {
    throw ServiceError.conflict('Funds for this swap have already been sent', 'swapStarted');
  }
  // the user may already have paid into the open channel, so it must not be replaced. wallet
  // swaps can have one too
  if (existing.depositAddress || existing.depositChannelId) {
    throw ServiceError.conflict(
      'A deposit address was already opened for this swap',
      'depositChannelOpened',
    );
  }
};

// the swapkit call between the check and this write takes seconds, so a tx hash or channel can
// arrive in between and must not be overwritten
const updateSwapRequest = async (
  swapRequestId: string,
  data: Prisma.ThirdPartySwapRequestUpdateManyMutationInput,
) => {
  const { count } = await prisma.thirdPartySwapRequest.updateMany({
    where: {
      id: swapRequestId,
      provider: 'SWAPKIT',
      srcTxHash: null,
      depositAddress: null,
      depositChannelId: null,
      swap: { is: null },
    },
    data,
  });
  if (count === 0) {
    await assertRequestCanBeUpdated(swapRequestId);
    throw ServiceError.conflict('This swap was changed by another request', 'swapRequestChanged');
  }
  return swapRequestId;
};

export const requestSwapkitSwap = async (body: unknown) => {
  const parsed = swapRequestSchema.safeParse(body);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  const request = parsed.data;

  if (request.swapRequestId) await assertRequestCanBeUpdated(request.swapRequestId);

  const swap = await callSwapkit(request);
  await assertSwapMatchesRequest(swap, request);
  assertPayoutFloor(swap, request);
  const channel = getProviderChannel(swap, request.isDepositChannel);
  const estimatedDurationSeconds = swap.estimatedTime?.total;
  const fallbackTtlMs = request.isDepositChannel
    ? DEPOSIT_CHANNEL_FALLBACK_TTL_MS
    : WALLET_SWAP_REQUEST_TTL_MS;
  const srcAsset = assetConstants[request.srcAsset];
  const destAsset = assetConstants[request.destAsset];

  const data = {
    provider: 'SWAPKIT',
    originType: request.isDepositChannel ? 'DEPOSIT_CHANNEL' : 'WALLET',
    routeId: swap.routeId,
    routeProviders: swap.providers,
    srcChain: srcAsset.chain,
    srcAsset: srcAsset.symbol,
    srcAddress: request.isDepositChannel ? null : request.sourceAddress,
    destChain: destAsset.chain,
    destAsset: destAsset.symbol,
    destAddress: request.destAddress,
    refundAddress: request.refundAddress,
    expectedSwapInputAmount: toBaseUnits(swap.sellAmount, request.srcAsset),
    expectedSwapOutputAmount: toBaseUnits(swap.expectedBuyAmount, request.destAsset),
    expectedMinSwapOutputAmount: toBaseUnits(swap.expectedBuyAmountMaxSlippage, request.destAsset),
    slippageTolerancePercent: request.slippageTolerancePercent ?? null,
    affiliateFeeBps: env.THIRD_PARTY_SWAPKIT_AFFILIATE_FEE_BPS,
    depositChannelId: channel.depositChannelId,
    depositAddress: channel.depositAddress,
    estimatedDurationSeconds:
      estimatedDurationSeconds === undefined ? null : Math.round(estimatedDurationSeconds),
    expiresAt: channel.expiresAt ?? new Date(Date.now() + fallbackTtlMs),
    ...(await getExpectedUsdValues(swap)),
  } as const;

  const swapRequestId = request.swapRequestId
    ? await updateSwapRequest(request.swapRequestId, data)
    : (await prisma.thirdPartySwapRequest.create({ data })).id;

  return {
    swapRequestId,
    routeId: data.routeId,
    providers: data.routeProviders,
    originType: data.originType,
    srcAsset: toAssetAndChain(request.srcAsset),
    destAsset: toAssetAndChain(request.destAsset),
    expectedSwapInputAmount: data.expectedSwapInputAmount,
    expectedSwapOutputAmount: data.expectedSwapOutputAmount,
    expectedMinSwapOutputAmount: data.expectedMinSwapOutputAmount,
    depositAddress: data.depositAddress,
    depositChannelId: data.depositChannelId,
    depositChannelExpiresAt: channel.expiresAt?.toISOString() ?? null,
    txType: swap.txType ?? null,
    tx: swap.tx ?? null,
    approvalTx: swap.approvalTx ?? null,
  };
};

const isValidTxHash = (chain: Chain, hash: string) => {
  if (chain === 'Tron') return /^[0-9a-f]{64}$/i.test(hash);
  if (chain === 'Solana') return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(hash);
  return (chainflipEvmChains as readonly Chain[]).includes(chain) && /^0x[0-9a-f]{64}$/i.test(hash);
};

const txRequestSchema = z.object({ txHash: z.string().trim() });

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

const claimTransaction = async (swapRequestId: string, txHash: string) => {
  try {
    const { count } = await prisma.thirdPartySwapRequest.updateMany({
      where: {
        id: swapRequestId,
        OR: [{ srcTxHash: null, swap: { is: null } }, { srcTxHash: txHash }],
      },
      data: { srcTxHash: txHash },
    });
    return count > 0;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw ServiceError.conflict(
      'This transaction was already submitted for another swap',
      'txUsedElsewhere',
    );
  }
};

export const submitSwapkitTx = async (swapRequestId: string, body: unknown) => {
  const parsed = txRequestSchema.safeParse(body);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  const swapRequest = z.uuid().safeParse(swapRequestId).success
    ? await prisma.thirdPartySwapRequest.findUnique({
        where: { id: swapRequestId },
        select: { provider: true, originType: true, srcChain: true },
      })
    : null;
  if (!swapRequest || swapRequest.provider !== 'SWAPKIT') {
    throw ServiceError.notFound('swap request not found');
  }
  if (swapRequest.originType !== 'WALLET') {
    throw ServiceError.badRequest('only wallet swaps take a transaction hash');
  }
  const txHash =
    swapRequest.srcChain === 'Solana' ? parsed.data.txHash : parsed.data.txHash.toLowerCase();
  if (!isValidTxHash(swapRequest.srcChain, txHash)) {
    throw ServiceError.badRequest(`invalid ${swapRequest.srcChain} transaction hash`);
  }
  if (!(await claimTransaction(swapRequestId, txHash))) {
    throw ServiceError.conflict(
      'A different transaction was already submitted or seen for this swap',
      'txAlreadySubmitted',
    );
  }

  return { swapRequestId, srcTxHash: txHash };
};
