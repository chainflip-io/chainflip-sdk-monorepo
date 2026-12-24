import { HttpClient } from '@chainflip/rpc';
import type { ChainflipNetwork } from '@chainflip/utils/chainflip';
import request from 'supertest';
import { vi, describe, it, beforeAll, beforeEach, afterEach, expect, onTestFinished } from 'vitest';
import type { z } from 'zod';
import { getAccountCreationDepositChannelSchema } from '@/shared/api/openAccountCreationDepositChannel.js';
import { getOpenSwapDepositChannelSchema } from '@/shared/api/openSwapDepositChannel.js';
import * as broker from '@/shared/broker.js';
import { environment, mockRpcResponse } from '@/shared/tests/fixtures.js';
import prisma, { Prisma } from '../../client.js';
import env from '../../config/env.js';
import server from '../../server.js';

vi.mock('@/shared/broker.js', async (importOriginal) => ({
  ...(await importOriginal()),
  requestSwapDepositAddress: vi.fn(),
  requestSwapParameterEncoding: vi.fn(),
}));

const post =
  <T extends (network: ChainflipNetwork) => z.ZodType>(path: string, _schema: T) =>
  async ({
    body,
    headers = {},
  }: {
    body: z.input<ReturnType<T>>;
    headers?: Record<string, string>;
  }) => {
    const result = await request(server)
      .post(path)
      .set(headers)
      .send(body as object);

    return {
      status: result.statusCode,
      body: result.body,
      headers: new Headers(result.headers),
    };
  };

const client = {
  openSwapDepositChannel: post('/api/openSwapDepositChannel', getOpenSwapDepositChannelSchema),
  encodeVaultSwapData: post(
    '/api/encodeVaultSwapData',
    broker.getVaultSwapParameterEncodingRequestSchema,
  ),
  encodeCfParameters: post('/api/encodeCfParameters', broker.getParameterEncodingRequestSchema),
  openAccountCreationDepositChannel: post(
    '/api/openAccountCreationDepositChannel',
    getAccountCreationDepositChannelSchema,
  ),
};

describe('openSwapDepositChannel', () => {
  let oldEnv: typeof env;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['performance', 'Date'] }).setSystemTime(new Date('2022-01-01'));
    await prisma.$queryRaw`TRUNCATE TABLE "ChainTracking", "SwapDepositChannel", private."DepositChannel" CASCADE`;
    await prisma.chainTracking.create({
      data: {
        chain: 'Ethereum',
        height: 125n,
        blockTrackedAt: new Date('2023-11-09T10:00:00.000Z'),
        eventWitnessedBlock: 1,
      },
    });
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    oldEnv = structuredClone(env);
    await prisma.$queryRaw`TRUNCATE TABLE "SwapDepositChannel", private."DepositChannel" CASCADE`;
  });

  afterEach(() => {
    Object.assign(env, oldEnv);
  });

  it('creates channel and stores it in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 888,
      issuedBlock: 123,
      channelOpeningFee: 100n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '777',
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "100",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-888",
        "issuedBlock": 123,
        "maxBoostFeeBps": 0,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst({ include: { quote: true } })).toMatchSnapshot(
      {
        id: expect.any(BigInt),
        createdAt: expect.any(Date),
      },
    );
  });

  it.each([
    { origin: 'https://swap.chainflip.io', expected: 'https://swap.chainflip.io' },
    { origin: 'HTTPS://Swap.Chainflip.io:443', expected: 'https://swap.chainflip.io' },
    { origin: 'null', expected: null },
    { origin: 'not a url', expected: null },
    { origin: `https://${'a.'.repeat(130)}io`, expected: null },
  ])('stores $origin as the request origin $expected', async ({ origin, expected }) => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 888,
      issuedBlock: 123,
      channelOpeningFee: 100n,
    });

    const result = await client.openSwapDepositChannel({
      headers: { origin },
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '777',
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result.status).toBe(201);
    expect(await prisma.swapDepositChannel.findFirstOrThrow()).toMatchObject({
      requestOrigin: expected,
    });
  });

  it('creates channel and stores channel and quote in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 888,
      issuedBlock: 123,
      channelOpeningFee: 100n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '1000',
        quote: {
          intermediateAmount: '500',
          egressAmount: '250',
          estimatedPrice: '0.375',
          recommendedSlippageTolerancePercent: 0.25,
          recommendedLivePriceSlippageTolerancePercent: 0.5,
        },
        fillOrKillParams: {
          maxOraclePriceSlippage: 50,
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "100",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-888",
        "issuedBlock": 123,
        "maxBoostFeeBps": 0,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst({ include: { quote: true } })).toMatchSnapshot(
      {
        id: expect.any(BigInt),
        createdAt: expect.any(Date),
        quote: {
          id: expect.any(Number),
          swapDepositChannelId: expect.any(BigInt),
        },
      },
    );
  });

  const swapBodyWithQuote = {
    srcAsset: { asset: 'ETH', chain: 'Ethereum' },
    destAsset: { asset: 'USDC', chain: 'Ethereum' },
    destAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
    amount: '1000000000000000000',
    fillOrKillParams: {
      refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
      refundCcmMetadata: null,
      retryDurationBlocks: 2,
      minPriceX128: '1',
      maxOraclePriceSlippage: 50,
    },
    quote: { egressAmount: '1516888820', estimatedPrice: '1516.91' },
  } as const;

  const openedChannel = {
    sourceChainExpiryBlock: 1000n,
    address: 'address',
    channelId: 888,
    issuedBlock: 123,
    channelOpeningFee: 100n,
  };

  it('returns the channel if the slippage tolerance does not fit in the column', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce(openedChannel);

    const result = await client.openSwapDepositChannel({
      body: {
        ...swapBodyWithQuote,
        fillOrKillParams: {
          ...swapBodyWithQuote.fillOrKillParams,
          minPriceX128: (2n ** 256n - 1n).toString(),
        },
      },
    });

    expect(result.status).toBe(201);
    const channel = await prisma.swapDepositChannel.findFirstOrThrow({ include: { quote: true } });
    expect(channel.fokMinPriceX128?.toFixed()).toBe((2n ** 256n - 1n).toString());
    expect(channel.quote).toMatchObject({ slippageTolerancePercent: null });
  });

  it('updates the channel if the processor inserts it during the upsert', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce(openedChannel);
    // the methods of the prisma client are proxied, so the spy cannot fall back to the original
    const upsert = prisma.swapDepositChannel.upsert.bind(prisma.swapDepositChannel);
    const spy = vi
      .spyOn(prisma.swapDepositChannel, 'upsert')
      .mockImplementation(upsert as never)
      .mockImplementationOnce((async ({ create }: Prisma.SwapDepositChannelUpsertArgs) => {
        const { quote: _quote, ...data } = create as Prisma.SwapDepositChannelCreateInput;
        await prisma.swapDepositChannel.create({ data: { ...data, openedThroughBackend: false } });
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        });
      }) as never);
    onTestFinished(() => {
      prisma.swapDepositChannel.upsert = upsert as never;
    });

    const result = await client.openSwapDepositChannel({ body: swapBodyWithQuote });

    expect(result.status).toBe(201);
    expect(spy).toHaveBeenCalledTimes(2);
    const channels = await prisma.swapDepositChannel.findMany({ include: { quote: true } });
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ openedThroughBackend: true, quote: expect.anything() });
  });

  it('creates channel with boost and dca and stores quote in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 888,
      issuedBlock: 123,
      channelOpeningFee: 100n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '1000',
        maxBoostFeeBps: 100,
        fillOrKillParams: {
          maxOraclePriceSlippage: null,
          retryDurationBlocks: 500,
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          minPriceX128: '1094494073153147181099038525207',
        },
        dcaParams: {
          chunkIntervalBlocks: 2,
          numberOfChunks: 3,
        },
        quote: {
          intermediateAmount: '500',
          egressAmount: '250',
          estimatedPrice: '0.32820704083381790449',
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "100",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-888",
        "issuedBlock": 123,
        "maxBoostFeeBps": 100,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst({ include: { quote: true } })).toMatchSnapshot(
      {
        id: expect.any(BigInt),
        createdAt: expect.any(Date),
        quote: {
          id: expect.any(Number),
          swapDepositChannelId: expect.any(BigInt),
        },
      },
    );
  });

  it('creates channel with ccmParams and stores it in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 909,
      issuedBlock: 123,
      channelOpeningFee: 10n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'USDC', chain: 'Ethereum' },
        destAddress: '0xFcd3C82b154CB4717Ac98718D0Fd13EEBA3D2754',
        amount: '10101010',
        ccmParams: {
          message: '0xdeadc0de',
          gasBudget: `0x${(125000).toString(16)}`,
          ccmAdditionalData: '0x',
        },
        fillOrKillParams: {
          maxOraclePriceSlippage: null,
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "10",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-909",
        "issuedBlock": 123,
        "maxBoostFeeBps": 0,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst()).toMatchSnapshot({
      id: expect.any(BigInt),
      createdAt: expect.any(Date),
    });
  });

  it('creates channel with fill or kill params and stores it in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 909,
      issuedBlock: 123,
      channelOpeningFee: 10n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'USDC', chain: 'Ethereum' },
        destAddress: '0xFcd3C82b154CB4717Ac98718D0Fd13EEBA3D2754',
        amount: '10101010',
        fillOrKillParams: {
          maxOraclePriceSlippage: 100,
          retryDurationBlocks: 500,
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          minPriceX128: '10000000000000',
        },
        dcaParams: {
          chunkIntervalBlocks: 2,
          numberOfChunks: 3,
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "10",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-909",
        "issuedBlock": 123,
        "maxBoostFeeBps": 0,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst()).toMatchSnapshot({
      id: expect.any(BigInt),
      createdAt: expect.any(Date),
    });
  });

  it('creates channel with boost fee and stores it in the database', async () => {
    mockRpcResponse({ data: environment() });
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 909,
      issuedBlock: 123,
      channelOpeningFee: 0n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'USDC', chain: 'Ethereum' },
        destAddress: '0xFcd3C82b154CB4717Ac98718D0Fd13EEBA3D2754',
        amount: '10101010',
        maxBoostFeeBps: 100,
        fillOrKillParams: {
          maxOraclePriceSlippage: 100,
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "0",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-909",
        "issuedBlock": 123,
        "maxBoostFeeBps": 100,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst()).toMatchSnapshot({
      id: expect.any(BigInt),
      createdAt: expect.any(Date),
      maxBoostFeeBps: 100,
    });
  });

  it('creates channel with a commission', async () => {
    mockRpcResponse({ data: environment() });
    env.BROKER_COMMISSION_BPS = 100;
    env.RPC_BROKER_HTTPS_URL = 'https://broker-2.test';
    vi.mocked(broker.requestSwapDepositAddress).mockResolvedValueOnce({
      sourceChainExpiryBlock: BigInt('1000'),
      address: 'address',
      channelId: 888,
      issuedBlock: 123,
      channelOpeningFee: 100n,
    });

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '777',
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 100,
        "channelOpeningFee": "100",
        "depositAddress": "address",
        "estimatedExpiryTime": 1699534500000,
        "id": "123-Ethereum-888",
        "issuedBlock": 123,
        "maxBoostFeeBps": 0,
        "srcChainExpiryBlock": "1000",
      }
    `);
    expect(vi.mocked(broker.requestSwapDepositAddress).mock.calls).toMatchSnapshot();
    expect(await prisma.swapDepositChannel.findFirst({ include: { quote: true } })).toMatchSnapshot(
      {
        id: expect.any(BigInt),
        createdAt: expect.any(Date),
      },
    );
  });

  it('rejects channels from sdks that quote without the broker commission', async () => {
    env.BROKER_COMMISSION_BPS = 30;

    const result = await client.openSwapDepositChannel({
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
        amount: '777',
        takeCommission: false,
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result).toMatchObject({
      status: 400,
      body: {
        message:
          'broker commission is not included in the quote, please upgrade the sdk and request a new quote',
      },
    });
    expect(broker.requestSwapDepositAddress).not.toHaveBeenCalled();
  });

  it('rejects if source asset is disabled', async () => {
    env.FULLY_DISABLED_INTERNAL_ASSETS = new Set(['Flip', 'Btc']);

    await expect(
      client.openSwapDepositChannel({
        body: {
          srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
          destAsset: { asset: 'BTC', chain: 'Bitcoin' },
          destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          amount: '777',
          fillOrKillParams: {
            maxOraclePriceSlippage: 100,
            refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
            refundCcmMetadata: null,
            retryDurationBlocks: 2,
            minPriceX128: '1',
          },
        },
      }),
    ).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "Asset Flip is disabled",
        },
        "headers": Headers {},
        "status": 503,
      }
    `);
  });

  it('rejects if destination asset is disabled', async () => {
    env.FULLY_DISABLED_INTERNAL_ASSETS = new Set(['Btc']);

    await expect(
      client.openSwapDepositChannel({
        body: {
          srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
          destAsset: { asset: 'BTC', chain: 'Bitcoin' },
          destAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          amount: '777',
          fillOrKillParams: {
            maxOraclePriceSlippage: 100,
            refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
            refundCcmMetadata: null,
            retryDurationBlocks: 2,
            minPriceX128: '1',
          },
        },
      }),
    ).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "Asset Btc is disabled",
        },
        "headers": Headers {},
        "status": 503,
      }
    `);
  });

  it('rejects if too many channels are open', async () => {
    env.MAX_CHANNELS_OPEN_PER_ADDRESS = 5;

    const opts = {
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0x72a5843cc08275C8171E582972Aa4fDa8C397B2A',
        amount: '777',
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: null,
        },
      },
    } as const;

    mockRpcResponse({ data: environment() });

    let channelId = 0;
    vi.mocked(broker.requestSwapDepositAddress).mockImplementation(async () =>
      Promise.resolve({
        sourceChainExpiryBlock: BigInt('1000'),
        address: `address${++channelId}`, // eslint-disable-line no-plusplus
        channelId: 888,
        issuedBlock: 123 + channelId,
        channelOpeningFee: 100n,
      }),
    );

    for (let i = 0; i < 5; i += 1) {
      await expect(client.openSwapDepositChannel(opts)).resolves.not.toThrow();
    }

    await expect(client.openSwapDepositChannel({ ...opts })).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "too many channels",
        },
        "headers": Headers {},
        "status": 400,
      }
    `);

    await expect(
      client.openSwapDepositChannel({
        body: { ...opts.body, destAddress: opts.body.destAddress.toLowerCase() },
      }),
    ).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "too many channels",
        },
        "headers": Headers {},
        "status": 400,
      }
    `);
  });

  it('rejects if too many channels with same ccm message are open', async () => {
    env.MAX_CHANNELS_OPEN_PER_ADDRESS = 5;

    const opts = {
      body: {
        srcAsset: { asset: 'FLIP', chain: 'Ethereum' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0x72a5843cc08275C8171E582972Aa4fDa8C397B2A',
        amount: '777',
        fillOrKillParams: {
          refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
          refundCcmMetadata: null,
          retryDurationBlocks: 2,
          minPriceX128: '1',
          maxOraclePriceSlippage: null,
        },
        ccmParams: {
          message: '0xdeadbeef',
          gasBudget: '0x1000',
          ccmAdditionalData: '0x',
        },
      },
    } as const;

    mockRpcResponse({ data: environment() });

    let channelId = 0;
    vi.mocked(broker.requestSwapDepositAddress).mockImplementation(async () =>
      Promise.resolve({
        sourceChainExpiryBlock: BigInt('1000'),
        address: `address${++channelId}`, // eslint-disable-line no-plusplus
        channelId: 888,
        issuedBlock: 123 + channelId,
        channelOpeningFee: 100n,
      }),
    );

    for (let i = 0; i < 5; i += 1) {
      await expect(client.openSwapDepositChannel(opts)).resolves.not.toThrow();
    }

    await expect(client.openSwapDepositChannel({ ...opts })).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "too many channels",
        },
        "headers": Headers {},
        "status": 400,
      }
    `);

    // accepts channel with different message
    await expect(
      client.openSwapDepositChannel({
        body: {
          ...opts.body,
          ccmParams: { ...opts.body.ccmParams, message: `0xc0ffee` },
        },
      }),
    ).resolves.not.toThrow();
  });
});

describe('encodeVaultSwapData', () => {
  let oldEnv: typeof env;

  beforeEach(async () => {
    vi.resetAllMocks();
    oldEnv = structuredClone(env);
  });

  afterEach(() => {
    Object.assign(env, oldEnv);
  });

  it('calls the broker api with the broker commission', async () => {
    env.BROKER_COMMISSION_BPS = 30;
    const postSpy = mockRpcResponse((url, data: any) => {
      if (data.method === 'cf_environment') {
        return Promise.resolve({ data: environment({ maxSwapAmount: '0x10000000000' }) });
      }

      if (data.method === 'broker_request_swap_parameter_encoding') {
        return Promise.resolve({
          data: {
            id: '1',
            jsonrpc: '2.0',
            result: {
              chain: 'Bitcoin',
              nulldata_payload:
                '0x0003656623d865425c0a4955ef7e7a39d09f58554d0800000000000000000000000000000000000001000200000100',
              deposit_address: 'bcrt1pmrhjpvq2w7cgesrcrvuhqw6n6j487l6uc7tmwtx9jen7ezesunhqllvzxx',
            },
          },
        });
      }

      throw new Error(`unexpected axios call to ${url}: ${JSON.stringify(data)}`);
    });

    const result = await client.encodeVaultSwapData({
      body: {
        srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
        amount: '12500000',
        commissionBps: 30,
        fillOrKillParams: {
          retryDurationBlocks: 500,
          refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          refundCcmMetadata: null,
          minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
          maxOraclePriceSlippage: null,
        },
        ccmParams: {
          gasBudget: '0x75bcd15',
          message: '0xdeadc0de',
          ccmAdditionalData: '0x',
        },
        maxBoostFeeBps: 35,
        dcaParams: {
          numberOfChunks: 100,
          chunkIntervalBlocks: 5,
        },
      },
    });

    expect(result.status).toBe(200);

    expect(postSpy).toHaveBeenNthCalledWith(2, 'https://rpc-broker.test', [
      {
        id: expect.any(String),
        jsonrpc: '2.0',
        method: 'broker_request_swap_parameter_encoding',
        params: [
          {
            asset: 'BTC',
            chain: 'Bitcoin',
          },
          {
            asset: 'ETH',
            chain: 'Ethereum',
          },
          '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
          30,
          {
            chain: 'Bitcoin',
            max_oracle_price_slippage: null,
            min_output_amount: '0xfc6f7c40458122964d0000000',
            retry_duration: 500,
          },
          {
            gas_budget: '0x75bcd15',
            message: '0xdeadc0de',
            ccm_additional_data: '0x',
          },
          35,
          null,
          {
            chunk_interval: 5,
            number_of_chunks: 100,
          },
        ],
      },
    ]);
    expect(result.body).toEqual({
      chain: 'Bitcoin',
      nulldataPayload:
        '0x0003656623d865425c0a4955ef7e7a39d09f58554d0800000000000000000000000000000000000001000200000100',
      depositAddress: 'bcrt1pmrhjpvq2w7cgesrcrvuhqw6n6j487l6uc7tmwtx9jen7ezesunhqllvzxx',
    });
  });

  it('calls the node rpc with the correct params if broker account is given', async () => {
    const postSpy = mockRpcResponse((url, data: any) => {
      if (data.method === 'cf_environment') {
        return Promise.resolve({ data: environment({ maxSwapAmount: '0x10000000000' }) });
      }

      if (data.method === 'cf_request_swap_parameter_encoding') {
        return Promise.resolve({
          data: {
            id: '1',
            jsonrpc: '2.0',
            result: {
              chain: 'Bitcoin',
              nulldata_payload:
                '0x0003656623d865425c0a4955ef7e7a39d09f58554d0800000000000000000000000000000000000001000200000100',
              deposit_address: 'bcrt1pmrhjpvq2w7cgesrcrvuhqw6n6j487l6uc7tmwtx9jen7ezesunhqllvzxx',
            },
          },
        });
      }

      throw new Error(`unexpected axios call to ${url}: ${JSON.stringify(data)}`);
    });

    const result = await client.encodeVaultSwapData({
      body: {
        srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
        amount: '12500000',
        brokerAccount: 'cFLdocJo3bjT7JbT7R46cA89QfvoitrKr9P3TsMcdkVWeeVLa',
        commissionBps: 15,
        fillOrKillParams: {
          retryDurationBlocks: 500,
          refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          refundCcmMetadata: null,
          minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
          maxOraclePriceSlippage: 50,
        },
        ccmParams: {
          gasBudget: '0x75bcd15',
          message: '0xdeadc0de',
          ccmAdditionalData: '0x',
        },
        maxBoostFeeBps: 35,
        affiliates: [
          {
            account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n',
            commissionBps: 10,
          },
        ],
        dcaParams: {
          numberOfChunks: 100,
          chunkIntervalBlocks: 5,
        },
      },
    });

    expect(result.status).toBe(200);

    expect(postSpy).toHaveBeenNthCalledWith(2, 'http://rpc-node.test', [
      {
        id: expect.any(String),
        jsonrpc: '2.0',
        method: 'cf_request_swap_parameter_encoding',
        params: [
          'cFLdocJo3bjT7JbT7R46cA89QfvoitrKr9P3TsMcdkVWeeVLa',
          {
            asset: 'BTC',
            chain: 'Bitcoin',
          },
          {
            asset: 'ETH',
            chain: 'Ethereum',
          },
          '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
          15,
          {
            chain: 'Bitcoin',
            max_oracle_price_slippage: 50,
            min_output_amount: '0xfc6f7c40458122964d0000000',
            retry_duration: 500,
          },
          {
            gas_budget: '0x75bcd15',
            message: '0xdeadc0de',
            ccm_additional_data: '0x',
          },
          35,
          [
            {
              account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n',
              bps: 10,
            },
          ],
          {
            chunk_interval: 5,
            number_of_chunks: 100,
          },
        ],
      },
    ]);
    expect(result.body).toEqual({
      chain: 'Bitcoin',
      nulldataPayload:
        '0x0003656623d865425c0a4955ef7e7a39d09f58554d0800000000000000000000000000000000000001000200000100',
      depositAddress: 'bcrt1pmrhjpvq2w7cgesrcrvuhqw6n6j487l6uc7tmwtx9jen7ezesunhqllvzxx',
    });
  });

  it('rejects our own broker accounts', async () => {
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeVaultSwapData({
      body: {
        srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
        amount: '12500000',
        brokerAccount: 'cFJySAo3RbrtKWWb9J86jqnfTjpDCXAQ4bcJR9kt6S37i7eey',
        fillOrKillParams: {
          retryDurationBlocks: 500,
          refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          refundCcmMetadata: null,
          minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result).toMatchObject({
      status: 400,
      body: {
        message: 'broker account cFJySAo3RbrtKWWb9J86jqnfTjpDCXAQ4bcJR9kt6S37i7eey is not allowed',
      },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects affiliates without a broker account', async () => {
    env.BROKER_COMMISSION_BPS = 30;
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeVaultSwapData({
      body: {
        srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
        amount: '12500000',
        commissionBps: 30,
        affiliates: [
          { account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n', commissionBps: 10 },
        ],
        fillOrKillParams: {
          retryDurationBlocks: 500,
          refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          refundCcmMetadata: null,
          minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result).toMatchObject({
      status: 400,
      body: { message: 'setting affiliates requires a brokerAccount' },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects a commission that does not match the broker commission', async () => {
    env.BROKER_COMMISSION_BPS = 30;
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeVaultSwapData({
      body: {
        srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
        destAsset: { asset: 'ETH', chain: 'Ethereum' },
        destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
        amount: '12500000',
        fillOrKillParams: {
          retryDurationBlocks: 500,
          refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
          refundCcmMetadata: null,
          minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
          maxOraclePriceSlippage: 50,
        },
      },
    });

    expect(result).toMatchObject({
      status: 400,
      body: {
        message: 'broker commission must be 30 bps, please upgrade the sdk and request a new quote',
      },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects if source asset is disabled', async () => {
    env.FULLY_DISABLED_INTERNAL_ASSETS = new Set(['Flip', 'Btc']);

    await expect(
      client.encodeVaultSwapData({
        body: {
          srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
          destAsset: { asset: 'ETH', chain: 'Ethereum' },
          destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
          amount: '175000000',
          commissionBps: 15,
          fillOrKillParams: {
            retryDurationBlocks: 500,
            refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
            refundCcmMetadata: null,
            minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
            maxOraclePriceSlippage: 50,
          },
        },
      }),
    ).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "Asset Btc is disabled",
        },
        "headers": Headers {},
        "status": 503,
      }
    `);
  });

  it('rejects if destination asset is disabled', async () => {
    env.FULLY_DISABLED_INTERNAL_ASSETS = new Set(['Btc', 'HubDot']);

    await expect(
      client.encodeVaultSwapData({
        body: {
          srcAsset: { asset: 'ETH', chain: 'Ethereum' },
          destAsset: { asset: 'DOT', chain: 'Assethub' },
          destAddress: '1yMmfLti1k3huRQM2c47WugwonQMqTvQ2GUFxnU7Pcs7xPo',
          amount: '175000000',
          commissionBps: 15,
          fillOrKillParams: {
            retryDurationBlocks: 500,
            refundAddress: '0xa56A6be23b6Cf39D9448FF6e897C29c41c8fbDFF',
            refundCcmMetadata: null,
            minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
            maxOraclePriceSlippage: 50,
          },
        },
      }),
    ).resolves.toMatchInlineSnapshot(`
      {
        "body": {
          "message": "Asset HubDot is disabled",
        },
        "headers": Headers {},
        "status": 503,
      }
    `);
  });
});

describe('encodeCfParameters', () => {
  let oldEnv: typeof env;

  const body = {
    srcAsset: { asset: 'BTC', chain: 'Bitcoin' },
    destAsset: { asset: 'ETH', chain: 'Ethereum' },
    destAddress: '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
    amount: '12500000',
    commissionBps: 30,
    fillOrKillParams: {
      retryDurationBlocks: 500,
      refundAddress: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
      refundCcmMetadata: null,
      minPriceX128: 0x152d02c7e14af680000000000000000000000000000000000000n.toString(),
      maxOraclePriceSlippage: null,
    },
  } as const;

  beforeEach(async () => {
    vi.resetAllMocks();
    oldEnv = structuredClone(env);
    env.BROKER_COMMISSION_BPS = 30;
  });

  afterEach(() => {
    Object.assign(env, oldEnv);
  });

  it('calls the broker api with the broker commission', async () => {
    const postSpy = mockRpcResponse((url, data: any) => {
      if (data.method === 'cf_environment') {
        return Promise.resolve({ data: environment({ maxSwapAmount: '0x10000000000' }) });
      }

      if (data.method === 'broker_encode_cf_parameters') {
        return Promise.resolve({ data: { id: '1', jsonrpc: '2.0', result: '0x1234' } });
      }

      throw new Error(`unexpected axios call to ${url}: ${JSON.stringify(data)}`);
    });

    const result = await client.encodeCfParameters({ body });

    expect(result).toMatchObject({ status: 200, body: '0x1234' });
    expect(postSpy).toHaveBeenNthCalledWith(2, 'https://rpc-broker.test', [
      {
        id: expect.any(String),
        jsonrpc: '2.0',
        method: 'broker_encode_cf_parameters',
        params: [
          { asset: 'BTC', chain: 'Bitcoin' },
          { asset: 'ETH', chain: 'Ethereum' },
          '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
          30,
          {
            max_oracle_price_slippage: null,
            min_price: '0x152d02c7e14af680000000000000000000000000000000000000',
            refund_address: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
            refund_ccm_metadata: null,
            retry_duration: 500,
          },
          null,
          null,
          null,
          null,
        ],
      },
    ]);
  });

  it('calls the node rpc with the correct params if broker account is given', async () => {
    const postSpy = mockRpcResponse((url, data: any) => {
      if (data.method === 'cf_environment') {
        return Promise.resolve({ data: environment({ maxSwapAmount: '0x10000000000' }) });
      }

      if (data.method === 'cf_encode_cf_parameters') {
        return Promise.resolve({ data: { id: '1', jsonrpc: '2.0', result: '0x1234' } });
      }

      throw new Error(`unexpected axios call to ${url}: ${JSON.stringify(data)}`);
    });

    const result = await client.encodeCfParameters({
      body: {
        ...body,
        brokerAccount: 'cFLdocJo3bjT7JbT7R46cA89QfvoitrKr9P3TsMcdkVWeeVLa',
        commissionBps: 15,
        affiliates: [
          { account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n', commissionBps: 10 },
        ],
      },
    });

    expect(result).toMatchObject({ status: 200, body: '0x1234' });
    expect(postSpy).toHaveBeenNthCalledWith(2, 'http://rpc-node.test', [
      {
        id: expect.any(String),
        jsonrpc: '2.0',
        method: 'cf_encode_cf_parameters',
        params: [
          'cFLdocJo3bjT7JbT7R46cA89QfvoitrKr9P3TsMcdkVWeeVLa',
          { asset: 'BTC', chain: 'Bitcoin' },
          { asset: 'ETH', chain: 'Ethereum' },
          '0xe983fD1798689eee00c0Fb77e79B8f372DF41060',
          15,
          {
            max_oracle_price_slippage: null,
            min_price: '0x152d02c7e14af680000000000000000000000000000000000000',
            refund_address: 'tb1pdz3akc5wa2gr69v3x87tfg0ka597dxqvfl6zhqx4y202y63cgw0q3rgpm6',
            refund_ccm_metadata: null,
            retry_duration: 500,
          },
          null,
          null,
          [{ account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n', bps: 10 }],
          null,
        ],
      },
    ]);
  });

  it('rejects our own broker accounts', async () => {
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeCfParameters({
      body: { ...body, brokerAccount: 'cFJySAo3RbrtKWWb9J86jqnfTjpDCXAQ4bcJR9kt6S37i7eey' },
    });

    expect(result).toMatchObject({
      status: 400,
      body: {
        message: 'broker account cFJySAo3RbrtKWWb9J86jqnfTjpDCXAQ4bcJR9kt6S37i7eey is not allowed',
      },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects affiliates without a broker account', async () => {
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeCfParameters({
      body: {
        ...body,
        affiliates: [
          { account: 'cFHyJEHEQ1YkT9xuFnxnPWVkihpYEGjBg4WbF6vCPtSPQoE8n', commissionBps: 10 },
        ],
      },
    });

    expect(result).toMatchObject({
      status: 400,
      body: { message: 'setting affiliates requires a brokerAccount' },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects a commission that does not match the broker commission', async () => {
    const postSpy = mockRpcResponse({ data: environment() });

    const result = await client.encodeCfParameters({ body: { ...body, commissionBps: 0 } });

    expect(result).toMatchObject({
      status: 400,
      body: {
        message: 'broker commission must be 30 bps, please upgrade the sdk and request a new quote',
      },
    });
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('rejects an amount above the maximum swap amount', async () => {
    mockRpcResponse({ data: environment({ maxSwapAmount: '0x0' }) });

    const result = await client.encodeCfParameters({ body: { ...body, amount: '1' } });

    expect(result.status).toBe(400);
    expect(result.body).toMatchInlineSnapshot(`
      {
        "message": "expected amount is above maximum swap amount (0)",
      }
    `);
  });

  it('rejects if source asset is disabled', async () => {
    env.FULLY_DISABLED_INTERNAL_ASSETS = new Set(['Btc']);

    const result = await client.encodeCfParameters({ body });

    expect(result).toMatchObject({ status: 503, body: { message: 'Asset Btc is disabled' } });
  });
});

describe('openAccountCreationDepositChannel', () => {
  type ChannelInfo = Awaited<
    ReturnType<
      typeof HttpClient.prototype.sendRequest<'broker_request_account_creation_deposit_address'>
    >
  >;

  beforeEach(async () => {
    await prisma.$queryRaw`TRUNCATE TABLE "ChainTracking", "AccountCreationDepositChannel" CASCADE`;
    await prisma.chainTracking.create({
      data: {
        chain: 'Ethereum',
        height: 27000n,
        blockTrackedAt: new Date('2023-11-09T10:00:00.000Z'),
        eventWitnessedBlock: 1,
      },
    });
  });

  it('opens account creation deposit channel', async () => {
    const response: ChannelInfo = {
      issued_block: 53948,
      channel_id: 3,
      address: '0xc2774b2f1972f50ac6113e81721cc7214388434d',
      requested_for: 'cFHsUq1uK5opJudRDczt7w4baiRDHR6Kdezw77u2JnRnCGKcs',
      deposit_chain_expiry_block: 27208n,
      channel_opening_fee: 0n,
      refund_address: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
    };

    const spy = vi.spyOn(HttpClient.prototype, 'sendRequest').mockResolvedValueOnce(response);

    const result = await client.openAccountCreationDepositChannel({
      body: {
        asset: { asset: 'ETH', chain: 'Ethereum' },
        refundAddress: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
        signatureData: {
          Ethereum: {
            signature: `0x${'12'.repeat(65)}`,
            signer: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
            sigType: 'Eip712',
          },
        },
        transactionMetadata: {
          nonce: 0,
          expiryBlock: 55000,
        },
        boostFeeBps: 30,
      },
    });

    expect(result.status).toBe(201);
    expect(result.body).toMatchInlineSnapshot(`
      {
        "brokerCommissionBps": 0,
        "channelOpeningFee": "0",
        "depositAddress": "0xc2774b2f1972f50ac6113e81721cc7214388434d",
        "estimatedExpiryTime": 1699526496000,
        "id": "53948-Ethereum-3",
        "issuedBlock": 53948,
        "maxBoostFeeBps": 30,
        "srcChainExpiryBlock": "27208",
      }
    `);
    expect(spy.mock.calls).toMatchInlineSnapshot(`
      [
        [
          "broker_request_account_creation_deposit_address",
          {
            "Ethereum": {
              "sig_type": "Eip712",
              "signature": "0x1212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212121212",
              "signer": "0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26",
            },
          },
          {
            "expiry_block": 55000,
            "nonce": 0,
          },
          {
            "asset": "ETH",
            "chain": "Ethereum",
          },
          30,
          "0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26",
        ],
      ]
    `);
    expect(await prisma.accountCreationDepositChannel.findFirst()).toMatchInlineSnapshot(
      {
        id: expect.any(BigInt),
      },
      `
      {
        "asset": "Eth",
        "chain": "Ethereum",
        "channelId": 3n,
        "createdAt": 2022-01-01T00:00:00.000Z,
        "depositAddress": "0xc2774b2f1972f50ac6113e81721cc7214388434d",
        "depositChainExpiryBlock": 27208n,
        "estimatedExpiryAt": 2023-11-09T10:41:36.000Z,
        "id": Any<BigInt>,
        "isExpired": false,
        "issuedBlock": 53948,
        "lpAccountId": "cFHsUq1uK5opJudRDczt7w4baiRDHR6Kdezw77u2JnRnCGKcs",
        "maxBoostFeeBps": 30,
        "openedThroughBackend": true,
        "openingFeePaid": "0",
        "refundAddress": "0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26",
        "requestOrigin": null,
      }
    `,
    );
  });

  it.each([
    { origin: 'https://lp.chainflip.io', expected: 'https://lp.chainflip.io' },
    { origin: 'null', expected: null },
    { origin: undefined, expected: null },
  ])('stores $origin as the request origin $expected', async ({ origin, expected }) => {
    vi.spyOn(HttpClient.prototype, 'sendRequest').mockResolvedValueOnce({
      issued_block: 53948,
      channel_id: 3,
      address: '0xc2774b2f1972f50ac6113e81721cc7214388434d',
      requested_for: 'cFHsUq1uK5opJudRDczt7w4baiRDHR6Kdezw77u2JnRnCGKcs',
      deposit_chain_expiry_block: 27208n,
      channel_opening_fee: 0n,
      refund_address: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
    } satisfies ChannelInfo);

    const result = await client.openAccountCreationDepositChannel({
      headers: origin ? { origin } : {},
      body: {
        asset: { asset: 'ETH', chain: 'Ethereum' },
        refundAddress: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
        signatureData: {
          Ethereum: {
            signature: `0x${'12'.repeat(65)}`,
            signer: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
            sigType: 'Eip712',
          },
        },
        transactionMetadata: { nonce: 0, expiryBlock: 55000 },
        boostFeeBps: 30,
      },
    });

    expect(result.status).toBe(201);
    expect(await prisma.accountCreationDepositChannel.findFirstOrThrow()).toMatchObject({
      requestOrigin: expected,
    });
  });

  it('ss58 encodes the hex encoded address returned for Assethub', async () => {
    await prisma.chainTracking.create({
      data: {
        chain: 'Assethub',
        height: 27000n,
        blockTrackedAt: new Date('2023-11-09T10:00:00.000Z'),
        eventWitnessedBlock: 1,
      },
    });

    const response: ChannelInfo = {
      issued_block: 53948,
      channel_id: 3,
      address: '0xb72845b75b44e7e2ee29a390e9cf2e71291f2a1823299eedf5d016662fdb96cf',
      requested_for: 'cFHsUq1uK5opJudRDczt7w4baiRDHR6Kdezw77u2JnRnCGKcs',
      deposit_chain_expiry_block: 27208n,
      channel_opening_fee: 0n,
      refund_address: '15DQWnuLk3QbeYnUE7R5d35u3JXgPt6VxoJtZxa2xYHcQZue',
    };

    vi.spyOn(HttpClient.prototype, 'sendRequest').mockResolvedValueOnce(response);

    const result = await client.openAccountCreationDepositChannel({
      body: {
        asset: { asset: 'DOT', chain: 'Assethub' },
        refundAddress: '15DQWnuLk3QbeYnUE7R5d35u3JXgPt6VxoJtZxa2xYHcQZue',
        signatureData: {
          Ethereum: {
            signature: `0x${'12'.repeat(65)}`,
            signer: '0x10C6E9530F1C1AF873a391030a1D9E8ed0630D26',
            sigType: 'Eip712',
          },
        },
        transactionMetadata: {
          nonce: 0,
          expiryBlock: 55000,
        },
        boostFeeBps: 30,
      },
    });

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      depositAddress: '1599j8DFFZutdkvmxe81QNCpjNWAmmLD5pHSYph6gPVbp6av',
    });
    expect(await prisma.accountCreationDepositChannel.findFirst()).toMatchObject({
      depositAddress: '1599j8DFFZutdkvmxe81QNCpjNWAmmLD5pHSYph6gPVbp6av',
    });
  });
});
