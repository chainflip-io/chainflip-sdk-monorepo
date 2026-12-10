import {
  assetConstants,
  assetSymbols,
  type ChainflipAsset,
  type ChainflipChain,
  chainflipChains,
  chainflipEvmChains,
  getInternalAsset,
} from '@chainflip/utils/chainflip';
import { z } from 'zod';
import env from '../env.js';
import { SwapkitApiError, swapkitFetch } from './api.js';
import { getSwapkitAssets, getSwapkitProviders, type SwapkitProvider } from './assets.js';
import { toPriceMap, toUsdValue, type UsdPrices } from './prices.js';
import logger from '../logger.js';
import { toBaseUnits, toWholeUnits } from '../utils/amounts.js';
import ServiceError from '../utils/ServiceError.js';

export type SwapkitFee = {
  type: 'inbound' | 'outbound' | 'liquidity' | 'network' | 'affiliate' | 'service';
  amount: string;
  asset: string;
};

type SwapkitQuoteRoute = {
  routeId: string;
  providers: string[];
  sellAmount: string;
  expectedBuyAmount: string;
  expectedBuyAmountMaxSlippage: string;
  fees: SwapkitFee[];
  estimatedTime?: { total?: number };
  meta?: { assets?: { asset: string; price?: number }[] };
};

export const quoteParamsSchema = z.object({
  srcChain: z.enum(chainflipChains),
  srcAsset: z.enum(assetSymbols),
  destChain: z.enum(chainflipChains),
  destAsset: z.enum(assetSymbols),
  amount: z
    .string()
    .regex(/^[0-9]+$/, 'amount must be an integer in base units')
    .transform(BigInt)
    .refine((amount) => amount > 0n, 'amount must be greater than 0'),
  slippageTolerancePercent: z.number().positive().max(100).optional(),
});

export type QuoteParams = {
  srcAsset: ChainflipAsset;
  destAsset: ChainflipAsset;
  amount: bigint;
  slippageTolerancePercent: number | undefined;
};

export const toQuoteParams = (
  args: z.output<typeof quoteParamsSchema>,
  ctx: z.RefinementCtx,
): QuoteParams => {
  const srcAsset = getInternalAsset({ chain: args.srcChain, asset: args.srcAsset }, false);
  const destAsset = getInternalAsset({ chain: args.destChain, asset: args.destAsset }, false);
  if (!srcAsset || !destAsset) {
    ctx.addIssue({ code: 'custom', message: 'invalid asset and chain combination' });
    return z.NEVER;
  }
  return {
    srcAsset,
    destAsset,
    amount: args.amount,
    slippageTolerancePercent: args.slippageTolerancePercent,
  };
};

const quoteRequestSchema = quoteParamsSchema.transform(toQuoteParams);

export type SwapkitQuoteRequest = z.input<typeof quoteRequestSchema>;

// there is no wallet integration for these chains, so the user pays a deposit address
export const usesDepositChannel = (chain: ChainflipChain) =>
  !(chainflipEvmChains as readonly ChainflipChain[]).includes(chain) && chain !== 'Solana';

export const toAssetAndChain = (asset: ChainflipAsset) => ({
  chain: assetConstants[asset].chain,
  asset: assetConstants[asset].symbol,
});

export const toRouteFees = (fees: SwapkitFee[], prices: UsdPrices) =>
  fees.map((fee) => ({
    type: fee.type,
    asset: fee.asset,
    amountWholeUnits: fee.amount,
    amountUsd: toUsdValue(fee.amount, prices.get(fee.asset.toLowerCase())),
  }));

const buildRoute = (
  route: SwapkitQuoteRoute,
  srcAsset: ChainflipAsset,
  destAsset: ChainflipAsset,
  slippageTolerancePercent: number | undefined,
  providers: Map<string, SwapkitProvider>,
) => {
  const expectedSwapInputAmount = toBaseUnits(route.sellAmount, srcAsset);
  const expectedSwapOutputAmount = toBaseUnits(route.expectedBuyAmount, destAsset);
  const expectedMinSwapOutputAmount = toBaseUnits(route.expectedBuyAmountMaxSlippage, destAsset);
  if (!expectedSwapInputAmount || !expectedSwapOutputAmount || !expectedMinSwapOutputAmount) {
    logger.warn('dropping swapkit route with an unreadable amount', {
      routeId: route.routeId,
      providers: route.providers,
      sellAmount: route.sellAmount,
      expectedBuyAmount: route.expectedBuyAmount,
      expectedBuyAmountMaxSlippage: route.expectedBuyAmountMaxSlippage,
    });
    return null;
  }
  const srcChain = assetConstants[srcAsset].chain;

  return {
    routeId: route.routeId,
    providers: route.providers.map(
      (id) => providers.get(id) ?? { id, name: id, logoUrl: undefined },
    ),
    originType: usesDepositChannel(srcChain) ? 'DEPOSIT_CHANNEL' : 'WALLET',
    srcAsset: toAssetAndChain(srcAsset),
    destAsset: toAssetAndChain(destAsset),
    // swapkit can restate the sell amount, e.g. trimming a near-max bitcoin sell
    expectedSwapInputAmount,
    expectedSwapOutputAmount,
    expectedMinSwapOutputAmount,
    slippageTolerancePercent: slippageTolerancePercent ?? null,
    estimatedDurationSeconds: route.estimatedTime?.total ?? null,
    fees: toRouteFees(route.fees, toPriceMap(route.meta?.assets)),
  };
};

const noRouteErrorCodes = ['noRoutesFound', 'blackListAsset'];

export const quoteSwapkit = async ({
  srcAsset,
  destAsset,
  amount,
  slippageTolerancePercent,
}: QuoteParams) => {
  const [{ identifiers }, providers] = await Promise.all([
    getSwapkitAssets(),
    getSwapkitProviders(),
  ]);
  const sellAsset = identifiers.get(srcAsset);
  const buyAsset = identifiers.get(destAsset);
  if (!sellAsset || !buyAsset) return { routes: [] };

  const srcChain = assetConstants[srcAsset].chain;
  let quote: { routes: SwapkitQuoteRoute[] };
  try {
    quote = await swapkitFetch('/v3/quote', {
      sellAsset,
      buyAsset,
      sellAmount: toWholeUnits(amount, assetConstants[srcAsset].decimals),
      slippage: slippageTolerancePercent,
      affiliateFee: env.THIRD_PARTY_SWAPKIT_AFFILIATE_FEE_BPS,
      // there is no bitcoin wallet to sign a psbt, so bitcoin can only be sent to an address
      txHints: srcChain === 'Bitcoin' ? ['simpleTransfer'] : undefined,
      // a deposit address can receive any amount, so the route must settle on what arrives
      quoteType: usesDepositChannel(srcChain) ? 'FLEX_INPUT' : undefined,
    });
  } catch (error) {
    // a blacklisted asset can't be swapped through swapkit, which is the same as having no route
    if (error instanceof SwapkitApiError && noRouteErrorCodes.includes(error.code ?? '')) {
      return { routes: [] };
    }
    throw error;
  }

  const routes = quote.routes.map((route) =>
    buildRoute(route, srcAsset, destAsset, slippageTolerancePercent, providers),
  );
  return { routes: routes.filter((route) => route !== null) };
};

export const getSwapkitQuote = async (body: unknown) => {
  const parsed = quoteRequestSchema.safeParse(body);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  return quoteSwapkit(parsed.data);
};
