import {
  assetConstants,
  type ChainflipAsset,
  chainflipEvmChains,
} from '@chainflip/utils/chainflip';
import { z } from 'zod';
import env from '../env.js';
import prisma, { type Chain } from '../prisma.js';
import { SwapkitApiError, swapkitFetch, toServiceError } from './api.js';
import {
  type QuoteParams,
  quoteParamsSchema,
  quoteSwapkit,
  toAssetAndChain,
  toQuoteParams,
  usesDepositChannel,
} from './quote.js';
import { fromWholeUnits } from '../utils/amounts.js';
import ServiceError from '../utils/ServiceError.js';

const WALLET_SWAP_REQUEST_TTL_MS = 60 * 60_000;
const DEPOSIT_CHANNEL_FALLBACK_TTL_MS = 24 * 60 * 60_000;

const PRICE_MOVED_ERROR_CODES = ['outputBelowPublishedFloor', 'outputAmountDeviationTooHigh'];

type SwapkitSwapResponse = {
  routeId: string;
  providers: string[];
  sellAmount: string;
  expectedBuyAmount: string;
  expectedBuyAmountMaxSlippage: string;
  txType?: string;
  tx?: unknown;
  approvalTx?: unknown;
  inboundAddress?: string;
  memo?: string;
  meta?: {
    depositAddress?: string;
    providerDepositChannelId?: string;
    depositChannelExpiration?: number;
  };
};

const nonEmptyAddress = z.string().trim().min(1);

const swapRequestSchema = quoteParamsSchema
  .extend({
    swapRequestId: z.uuid().optional(),
    routeId: z.string().min(1),
    providers: z.array(z.string().min(1)).min(1),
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
      isDepositChannel,
      // a deposit channel has no sender, so swapkit is given the refund address in its place
      sourceAddress: isDepositChannel ? refundAddress : args.sourceAddress!,
      destAddress: args.destAddress,
      refundAddress,
    };
  });

type SwapRequest = z.output<typeof swapRequestSchema>;

const postSwapkitSwap = (request: SwapRequest, routeId: string) =>
  swapkitFetch<SwapkitSwapResponse>('/v3/swap', {
    routeId,
    sourceAddress: request.sourceAddress,
    destinationAddress: request.destAddress,
    refundAddress: request.refundAddress,
    disableBuildTx: request.isDepositChannel || undefined,
    // new tron addresses pay an activation fee out of the output, so a strict floor would fail
    slippageSetting: assetConstants[request.destAsset].chain === 'Tron' ? undefined : 'STRICT',
  });

// swapkit keeps a quoted route for 5 minutes, so a swap started later needs a fresh quote. it
// must come from the same providers, since switching provider needs the user's consent
const requoteRouteId = async (params: QuoteParams, providers: string[]) => {
  const { routes } = await quoteSwapkit(params);
  const route = routes.find((r) => r.providers.map((p) => p.id).join() === providers.join());
  if (!route) {
    throw ServiceError.conflict(
      'This route is no longer available, request a new quote',
      'routeUnavailable',
    );
  }
  return route.routeId;
};

const requestSwapWithRequote = async (request: SwapRequest) => {
  try {
    return await postSwapkitSwap(request, request.routeId);
  } catch (error) {
    if (!(error instanceof SwapkitApiError) || error.code !== 'swapRouteNotFound') throw error;
    return postSwapkitSwap(request, await requoteRouteId(request, request.providers));
  }
};

const callSwapkit = async (request: SwapRequest) => {
  try {
    return await requestSwapWithRequote(request);
  } catch (error) {
    if (error instanceof SwapkitApiError && PRICE_MOVED_ERROR_CODES.includes(error.code ?? '')) {
      throw ServiceError.conflict(
        'The price moved below your minimum payout since the quote, request a new quote',
        'priceMoved',
      );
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

const toBaseUnits = (amount: string, asset: ChainflipAsset) =>
  fromWholeUnits(amount, assetConstants[asset].decimals).toString();

const assertRequestCanBeUpdated = async (swapRequestId: string) => {
  const existing = await prisma.thirdPartySwapRequest.findUnique({
    where: { id: swapRequestId },
    select: { provider: true, srcTxHash: true, swap: { select: { id: true } } },
  });
  if (!existing || existing.provider !== 'SWAPKIT') {
    throw ServiceError.notFound('swap request not found');
  }
  if (existing.swap || existing.srcTxHash) {
    throw ServiceError.conflict('Funds for this swap have already been sent', 'swapStarted');
  }
};

export const requestSwapkitSwap = async (body: unknown) => {
  const parsed = swapRequestSchema.safeParse(body);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  const request = parsed.data;

  if (request.swapRequestId) await assertRequestCanBeUpdated(request.swapRequestId);

  const swap = await callSwapkit(request);
  const channel = getProviderChannel(swap, request.isDepositChannel);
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
    expiresAt: channel.expiresAt ?? new Date(Date.now() + fallbackTtlMs),
  } as const;

  const swapRequest = request.swapRequestId
    ? await prisma.thirdPartySwapRequest.update({ where: { id: request.swapRequestId }, data })
    : await prisma.thirdPartySwapRequest.create({ data });

  return {
    swapRequestId: swapRequest.id,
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

const isValidTxHash = (chain: Chain, hash: string) =>
  (chainflipEvmChains as readonly Chain[]).includes(chain)
    ? /^0x[0-9a-f]{64}$/i.test(hash)
    : chain === 'Solana' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(hash);

const txRequestSchema = z.object({ txHash: z.string().trim() });

export const submitSwapkitTx = async (swapRequestId: string, body: unknown) => {
  const parsed = txRequestSchema.safeParse(body);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  const { txHash } = parsed.data;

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
  if (!isValidTxHash(swapRequest.srcChain, txHash)) {
    throw ServiceError.badRequest(`invalid ${swapRequest.srcChain} transaction hash`);
  }

  // matching on the stored hash keeps a concurrent submission of another hash from overwriting it
  const { count } = await prisma.thirdPartySwapRequest.updateMany({
    where: { id: swapRequestId, OR: [{ srcTxHash: null }, { srcTxHash: txHash }] },
    data: { srcTxHash: txHash },
  });
  if (count === 0) {
    throw ServiceError.conflict(
      'A different transaction was already submitted for this swap',
      'txAlreadySubmitted',
    );
  }

  return { swapRequestId, srcTxHash: txHash };
};
