import { getInternalAsset, internalAssetToRpcAsset } from '@chainflip/utils/chainflip';
import { z } from 'zod';
import { getOpenSwapDepositChannelSchema } from '@/shared/api/openSwapDepositChannel.js';
import * as broker from '@/shared/broker.js';
import { calculateExpiryTime, getPriceFromPriceX128 } from '@/shared/functions.js';
import prisma, { Prisma } from '../client.js';
import env from '../config/env.js';
import { getAssetPrice } from '../pricing/index.js';
import { assertRouteEnabled } from '../utils/env.js';
import logger from '../utils/logger.js';
import { validateSwapAmount } from '../utils/rpc.js';
import ServiceError from '../utils/ServiceError.js';
import { parseOrigin } from '../utils/string.js';

const getSlippageTolerancePercent = (
  input: z.output<ReturnType<typeof getOpenSwapDepositChannelSchema>>,
) => {
  const srcAsset = getInternalAsset(input.srcAsset);
  const destAsset = getInternalAsset(input.destAsset);
  const estimatedPrice = Number(input.quote?.estimatedPrice);
  const fokMinPrice = Number(
    getPriceFromPriceX128(input.fillOrKillParams.minPriceX128, srcAsset, destAsset),
  );

  const slippageTolerancePercent =
    estimatedPrice && fokMinPrice && (100 * (estimatedPrice - fokMinPrice)) / estimatedPrice;

  // a min price far above the quoted price yields a value that does not fit in the DECIMAL(65,30)
  // column. it is only informational and must not fail the request once the channel is open
  return Math.abs(slippageTolerancePercent) < 1e35 ? slippageTolerancePercent : undefined;
};

const isUniqueConstraintError = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export const openSwapDepositChannel = async (
  input: z.output<ReturnType<typeof getOpenSwapDepositChannelSchema>>,
  { origin }: { origin?: string } = {},
) => {
  const commissionBps = env.BROKER_COMMISSION_BPS;
  const requestOrigin = parseOrigin(origin);

  logger.info('Opening swap deposit channel', input);

  if (input.takeCommission === false) {
    throw ServiceError.badRequest(
      `broker commission is not included in the quote, please upgrade the sdk and request a new quote`,
    );
  }

  const srcAsset = getInternalAsset(input.srcAsset);
  const destAsset = getInternalAsset(input.destAsset);
  assertRouteEnabled({ srcAsset, destAsset });

  const result = await validateSwapAmount(srcAsset, BigInt(input.expectedDepositAmount));

  if (!result.success) throw ServiceError.badRequest(result.reason);

  const openChannelCount = await prisma.swapDepositChannel.count({
    where: {
      destAddress: {
        equals: input.destAddress,
        mode: 'insensitive',
      },
      srcAsset,
      destAsset,
      ccmMessage: input.ccmParams?.message, // aggregators like squid use their router as destination address
      isExpired: false,
    },
  });

  if (openChannelCount >= env.MAX_CHANNELS_OPEN_PER_ADDRESS) {
    throw ServiceError.badRequest('too many channels');
  }

  const [swapDepositAddress, chainInfo, inputPrice, outputPrice] = await Promise.all([
    broker.requestSwapDepositAddress(
      {
        ...input,
        srcAsset: internalAssetToRpcAsset[srcAsset],
        destAsset: internalAssetToRpcAsset[destAsset],
        commissionBps,
      },
      { url: env.RPC_BROKER_HTTPS_URL },
      env.CHAINFLIP_NETWORK,
    ),
    prisma.chainTracking.findFirst({ where: { chain: input.srcAsset.chain } }),
    getAssetPrice(srcAsset),
    getAssetPrice(destAsset),
  ]);

  logger.info('Swap deposit channel opened', swapDepositAddress);

  const {
    address: depositAddress,
    sourceChainExpiryBlock: srcChainExpiryBlock,
    channelOpeningFee,
    ...blockInfo
  } = swapDepositAddress;

  const {
    expectedDepositAmount,
    destAddress,
    maxBoostFeeBps,
    srcAsset: { chain: srcChain },
    ccmParams,
    fillOrKillParams,
    dcaParams,
  } = input;

  const estimatedExpiryTime = calculateExpiryTime({
    chainInfo,
    expiryBlock: srcChainExpiryBlock,
  });
  const quoteParam: Prisma.QuoteCreateNestedOneWithoutSwapDepositChannelInput | undefined =
    input.quote && {
      create: {
        channelOpenedAt: new Date(),
        srcAsset,
        destAsset,
        maxBoostFeeBps,
        numberOfChunks: dcaParams?.numberOfChunks,
        expectedDepositAmount: input.expectedDepositAmount,
        quotedIntermediateAmount: input.quote.intermediateAmount,
        quotedEgressAmount: input.quote.egressAmount,
        quotedPrice: input.quote.estimatedPrice,
        slippageTolerancePercent: getSlippageTolerancePercent(input),
        livePriceSlippageTolerancePercent: input.fillOrKillParams.maxOraclePriceSlippage,
        recommendedSlippageTolerancePercent: input.quote.recommendedSlippageTolerancePercent,
        recommendedLivePriceSlippageTolerancePercent:
          input.quote.recommendedLivePriceSlippageTolerancePercent,
        inputAssetPriceAtChannelOpening: inputPrice,
        outputAssetPriceAtChannelOpening: outputPrice,
        indexPriceAtChannelOpening:
          inputPrice && outputPrice ? inputPrice / outputPrice : undefined,
      },
    };

  const channelArgs = {
    where: {
      issuedBlock_srcChain_channelId: {
        channelId: blockInfo.channelId,
        issuedBlock: blockInfo.issuedBlock,
        srcChain,
      },
    },
    create: {
      expectedDepositAmount,
      destAddress,
      srcChain,
      srcAsset,
      destAsset,
      depositAddress,
      srcChainExpiryBlock,
      estimatedExpiryAt: estimatedExpiryTime,
      ccmGasBudget: ccmParams?.gasBudget && BigInt(ccmParams.gasBudget).toString(),
      ccmMessage: ccmParams?.message,
      totalBrokerCommissionBps: commissionBps,
      maxBoostFeeBps: Number(maxBoostFeeBps) || 0,
      openedThroughBackend: true,
      requestOrigin,
      openingFeePaid: channelOpeningFee.toString(),
      fokMinPriceX128: fillOrKillParams.minPriceX128,
      fokRetryDurationBlocks: fillOrKillParams.retryDurationBlocks,
      fokRefundAddress: fillOrKillParams.refundAddress,
      fokMaxOraclePriceSlippageBps: fillOrKillParams.maxOraclePriceSlippage,
      dcaChunkIntervalBlocks: dcaParams?.chunkIntervalBlocks,
      dcaNumberOfChunks: dcaParams?.numberOfChunks,
      quote: quoteParam,
      ...blockInfo,
    },
    update: {
      openedThroughBackend: true,
      requestOrigin,
      quote: quoteParam,
    },
  } satisfies Prisma.SwapDepositChannelUpsertArgs;

  const channel = await prisma.swapDepositChannel.upsert(channelArgs).catch((error) => {
    // the processor can insert the channel between the select and the insert of the upsert. it
    // exists by now, so the second attempt updates it
    if (isUniqueConstraintError(error)) return prisma.swapDepositChannel.upsert(channelArgs);
    throw error;
  });

  return {
    id: `${channel.issuedBlock}-${channel.srcChain}-${channel.channelId}`,
    depositAddress: channel.depositAddress,
    brokerCommissionBps: channel.totalBrokerCommissionBps,
    maxBoostFeeBps: channel.maxBoostFeeBps,
    issuedBlock: channel.issuedBlock,
    srcChainExpiryBlock,
    estimatedExpiryTime: estimatedExpiryTime?.valueOf(),
    channelOpeningFee,
  };
};
