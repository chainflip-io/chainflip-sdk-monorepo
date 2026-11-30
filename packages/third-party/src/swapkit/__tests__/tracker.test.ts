import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.NODE_ENV = 'test';
});

const prismaMock = vi.hoisted(() => ({
  thirdPartySwapRequest: { findMany: vi.fn() },
  thirdPartySwap: { upsert: vi.fn() },
}));

vi.mock('../../prisma.js', () => ({ default: prismaMock }));

const SRC_TX_HASH = `0x${'ab'.repeat(32)}`;
const PLACEHOLDER_HASH = `0x${'0'.repeat(64)}`;
const DEPOSIT_HASH = 'c'.repeat(64);
const NOW = new Date('2026-11-30T12:00:00Z');
const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const minutesAgo = (minutes: number) => secondsAgo(minutes * 60);

const tokens = [
  { chain: 'ETH', ticker: 'ETH', identifier: 'ETH.ETH', decimals: 18 },
  { chain: 'BTC', ticker: 'BTC', identifier: 'BTC.BTC', decimals: 8 },
];

const walletRequest = {
  id: 'wallet-request',
  provider: 'SWAPKIT',
  originType: 'WALLET',
  routeId: 'route-1',
  srcChain: 'Ethereum',
  srcAsset: 'ETH',
  destChain: 'Bitcoin',
  destAsset: 'BTC',
  depositChannelId: null,
  depositAddress: null,
  srcTxHash: SRC_TX_HASH,
  createdAt: minutesAgo(5),
  swap: null,
};

const depositRequest = {
  ...walletRequest,
  id: 'deposit-request',
  originType: 'DEPOSIT_CHANNEL',
  srcChain: 'Bitcoin',
  srcAsset: 'BTC',
  destChain: 'Ethereum',
  destAsset: 'ETH',
  depositChannelId: 'near-channel-1',
  depositAddress: 'bc1qdeposit',
  srcTxHash: null,
};

type MockResponse = { status?: number; body: unknown };

const mockTrack = (...responses: MockResponse[]) => {
  const trackBodies: unknown[] = [];
  const respond = ({ status = 200, body }: MockResponse) =>
    new Response(JSON.stringify(body), { status });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/tokens') return respond({ body: { tokens } });
      trackBodies.push(JSON.parse(init!.body as string));
      return respond(responses.shift() ?? { status: 404, body: {} });
    }),
  );

  return trackBodies;
};

const runTracker = async (...requests: object[]) => {
  prismaMock.thirdPartySwapRequest.findMany.mockResolvedValue(requests);
  const { trackSwapkitSwaps } = await import('../tracker.js');
  await trackSwapkitSwaps(NOW.getTime());
};

const upsertedSwap = () => prismaMock.thirdPartySwap.upsert.mock.calls[0]?.[0];

describe(`trackSwapkitSwaps`, () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', 'test-key');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    prismaMock.thirdPartySwap.upsert.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('tracks a wallet swap by its transaction and records the completed swap', async () => {
    const tracked = {
      status: 'completed',
      hash: SRC_TX_HASH,
      fromAmount: '1.5',
      toAmount: '0.0501',
      finalisedAt: 1_796_300_000,
      realizedSlippageBps: 25,
      legs: [{ status: 'completed', hash: SRC_TX_HASH, finalisedAt: 1_796_299_000 }],
      meta: { fees: [{ type: 'affiliate', amountBps: 30 }] },
    };
    const trackBodies = mockTrack({ body: tracked });

    await runTracker(walletRequest);

    expect(trackBodies).toEqual([{ hash: SRC_TX_HASH, chainId: '1', routeId: 'route-1' }]);
    expect(upsertedSwap()).toEqual({
      where: { swapRequestId: 'wallet-request' },
      create: expect.objectContaining({
        swapRequestId: 'wallet-request',
        srcChain: 'Ethereum',
        txRef: SRC_TX_HASH,
      }),
      update: {
        status: 'COMPLETED',
        swapInputAmount: '1500000000000000000',
        swapOutputAmount: '5010000',
        refundAmount: null,
        effectiveSlippagePercent: 0.25,
        effectiveAffiliateFeeBps: 30,
        failureReason: null,
        providerStatus: tracked,
        depositFinalisedAt: new Date(1_796_299_000_000),
        completedAt: new Date(1_796_300_000_000),
      },
    });
  });

  it.each([
    ['swapkit has not seen the transaction', { status: 404, body: {} }],
    [
      'an open channel has no deposit',
      { body: { status: 'pending', hash: PLACEHOLDER_HASH, legs: [{ hash: PLACEHOLDER_HASH }] } },
    ],
  ])('records nothing while %s', async (_, response) => {
    mockTrack(response);

    await runTracker(depositRequest);

    expect(prismaMock.thirdPartySwap.upsert).not.toHaveBeenCalled();
  });

  it('tracks a deposit channel by its id and records the deposit seen on a leg', async () => {
    const trackBodies = mockTrack({
      body: {
        status: 'pending',
        hash: PLACEHOLDER_HASH,
        fromAmount: '0.1',
        legs: [{ status: 'pending', hash: DEPOSIT_HASH }],
      },
    });

    await runTracker(depositRequest);

    expect(trackBodies).toEqual([{ depositChannelId: 'near-channel-1', routeId: 'route-1' }]);
    expect(upsertedSwap().create).toMatchObject({
      txRef: DEPOSIT_HASH,
      status: 'PENDING',
      swapInputAmount: '10000000',
      completedAt: null,
    });
  });

  it('tracks a deposit channel without an id by its address', async () => {
    const trackBodies = mockTrack();

    await runTracker({ ...depositRequest, depositChannelId: null });

    expect(trackBodies).toEqual([{ depositAddress: 'bc1qdeposit', routeId: 'route-1' }]);
  });

  it('reads progress from the tracking status of a provider that stays pending', async () => {
    mockTrack({ body: { status: 'pending', hash: SRC_TX_HASH, trackingStatus: 'outbound' } });

    await runTracker(walletRequest);

    expect(upsertedSwap().update.status).toBe('SWAPPING');
  });

  it('records a refund from the leg paying the sell asset back', async () => {
    mockTrack({
      body: {
        status: 'refunded',
        hash: DEPOSIT_HASH,
        legs: [
          { status: 'completed', hash: DEPOSIT_HASH, toAsset: 'BTC.BTC', toAmount: '0.1' },
          { status: 'completed', hash: 'refund-hash', toAsset: 'btc.btc', toAmount: '0.0999' },
        ],
        meta: { refundReason: 'slippage exceeded' },
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update).toMatchObject({
      status: 'REFUNDED',
      swapOutputAmount: null,
      refundAmount: '9990000',
      failureReason: 'slippage exceeded',
      completedAt: NOW,
    });
  });

  it('records a partial refund without reading its slippage', async () => {
    mockTrack({
      body: {
        status: 'completed',
        trackingStatus: 'partially_refunded',
        hash: DEPOSIT_HASH,
        toAmount: '1.2',
        realizedSlippageBps: 5000,
        legs: [
          { hash: DEPOSIT_HASH },
          { hash: 'payout-hash', toAsset: 'ETH.ETH', toAmount: '1.2' },
          { hash: 'refund-hash', toAsset: 'BTC.BTC', toAmount: '0.05' },
        ],
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      swapOutputAmount: '1200000000000000000',
      refundAmount: '5000000',
      effectiveSlippagePercent: null,
    });
  });

  it('keeps the completion time of a swap already settled', async () => {
    const completedAt = new Date('2026-11-29T00:00:00Z');
    mockTrack({ body: { status: 'refunded', hash: DEPOSIT_HASH, finalisedAt: -1 } });

    await runTracker({
      ...depositRequest,
      swap: { txRef: DEPOSIT_HASH, completedAt, createdAt: minutesAgo(10) },
    });

    expect(upsertedSwap().update.completedAt).toBe(completedAt);
  });

  describe('scheduling', () => {
    const HOUR = 3600;

    const findPolledTicks = async (request: object, tickSeconds: number[]) => {
      const trackBodies = mockTrack();
      prismaMock.thirdPartySwapRequest.findMany.mockResolvedValue([request]);
      const { trackSwapkitSwaps } = await import('../tracker.js');

      const polled = [];
      for (const tick of tickSeconds) {
        const callsBefore = trackBodies.length;
        await trackSwapkitSwaps(NOW.getTime() + tick * 1000);
        if (trackBodies.length > callsBefore) polled.push(tick);
      }
      return polled;
    };

    const everyTick = (untilSeconds: number) =>
      Array.from({ length: untilSeconds / 5 + 1 }, (_, i) => i * 5);

    it('polls on every tick in the first hour', async () => {
      const polled = await findPolledTicks(
        { ...depositRequest, createdAt: minutesAgo(10) },
        everyTick(20),
      );

      expect(polled).toEqual([0, 5, 10, 15, 20]);
    });

    it('doubles the interval after the first hour, up to an hour', async () => {
      const polled = await findPolledTicks(
        { ...depositRequest, createdAt: secondsAgo(2 * HOUR) },
        everyTick(4 * HOUR),
      );

      const intervals = polled.slice(1).map((tick, i) => tick - polled[i]);
      expect(intervals).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600, 3600]);
    });

    it('polls on every tick for an hour after the funds are seen', async () => {
      const polled = await findPolledTicks(
        {
          ...depositRequest,
          createdAt: secondsAgo(10 * HOUR),
          swap: { txRef: DEPOSIT_HASH, completedAt: null, createdAt: minutesAgo(20) },
        },
        everyTick(20),
      );

      expect(polled).toEqual([0, 5, 10, 15, 20]);
    });

    it('starts the first hour over on the poll that first sees the funds', async () => {
      const trackBodies = mockTrack({ body: { status: 'pending', hash: DEPOSIT_HASH } });
      prismaMock.thirdPartySwapRequest.findMany.mockResolvedValue([
        { ...depositRequest, createdAt: secondsAgo(10 * HOUR) },
      ]);
      const { trackSwapkitSwaps } = await import('../tracker.js');

      await trackSwapkitSwaps(NOW.getTime());
      await trackSwapkitSwaps(NOW.getTime() + 5_000);

      expect(trackBodies).toHaveLength(2);
    });
  });

  it.each([
    ['rate limits', { status: 429, body: { error: 'rateLimitExceeded' } }],
    ['fails', { status: 502, body: { error: 'upstreamDependencyFailed' } }],
  ])('stops the batch when swapkit %s', async (_, response) => {
    const trackBodies = mockTrack(response);

    await runTracker(walletRequest, depositRequest);

    expect(trackBodies).toHaveLength(1);
  });

  it('moves on from a request that swapkit rejects', async () => {
    const trackBodies = mockTrack({ status: 400, body: { error: 'unsupportedChainId' } });

    await runTracker(walletRequest, depositRequest);

    expect(trackBodies).toHaveLength(2);
  });
});
