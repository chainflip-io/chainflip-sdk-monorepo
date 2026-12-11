import { Prisma } from '@prisma/third-party';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.NODE_ENV = 'test';
});

const prismaMock = vi.hoisted(() => ({
  thirdPartySwapRequest: { findMany: vi.fn(), updateMany: vi.fn() },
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
  expectedSwapInputAmount: new Prisma.Decimal('1500000000000000000'),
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
  expectedSwapInputAmount: new Prisma.Decimal('10000000'),
  depositChannelId: 'near-channel-1',
  depositAddress: 'bc1qdeposit',
  srcTxHash: null,
};

type MockResponse = { status?: number; body: unknown };

const usdPrices: Record<string, number> = { 'eth.eth': 2000, 'btc.btc': 50000 };
const priceRequests: string[][] = [];
let tokensRequestCount = 0;
let tokensStatus = 200;

const mockTrack = (...responses: MockResponse[]) => {
  const trackBodies: unknown[] = [];
  const respond = ({ status = 200, body }: MockResponse) =>
    new Response(JSON.stringify(body), { status });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/tokens') {
        tokensRequestCount += 1;
        return respond({ status: tokensStatus, body: { tokens } });
      }
      if (path === '/price') {
        const { tokens: requested } = JSON.parse(init!.body as string);
        priceRequests.push(requested.map((t: { identifier: string }) => t.identifier));
        return respond({
          body: requested.map(({ identifier }: { identifier: string }) => ({
            identifier,
            price_usd: usdPrices[identifier.toLowerCase()] ?? 0,
          })),
        });
      }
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
    priceRequests.length = 0;
    tokensRequestCount = 0;
    tokensStatus = 200;
    prismaMock.thirdPartySwapRequest.updateMany.mockReset().mockResolvedValue({ count: 1 });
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
      fromAsset: 'ETH.ETH',
      fromAmount: '1.5',
      toAsset: 'BTC.BTC',
      toAmount: '0.0501',
      finalisedAt: 1_796_300_000,
      realizedSlippageBps: 25,
      legs: [{ status: 'completed', hash: SRC_TX_HASH, finalisedAt: 1_796_299_000 }],
      meta: { fees: [{ type: 'affiliate', amount: '0.004', amountBps: 30, asset: 'ETH.ETH' }] },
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
        swapInputAmountUsd: 3000,
        swapOutputAmount: '5010000',
        swapOutputAmountUsd: 2505,
        refundAmount: null,
        refundAmountUsd: null,
        effectiveSlippagePercent: 0.25,
        effectiveAffiliateFeeBps: 30,
        failureReason: null,
        providerStatus: tracked,
        depositFinalisedAt: new Date(1_796_299_000_000),
        completedAt: new Date(1_796_300_000_000),
        fees: {
          deleteMany: {},
          create: [
            {
              type: 'AFFILIATE',
              asset: 'ETH.ETH',
              amountWholeUnits: '0.004',
              amountUsd: 8,
              amountBps: 30,
              protocol: null,
            },
          ],
        },
      },
    });
  });

  describe('usd values', () => {
    const recordedSwap = {
      txRef: DEPOSIT_HASH,
      status: 'SWAPPING',
      createdAt: minutesAgo(4),
      completedAt: null,
      refundAmount: null,
    };
    const ethFee = { type: 'inbound', amount: '0.001', asset: 'ETH.ETH' };

    it('looks no prices up while the swap is in progress', async () => {
      mockTrack({
        body: {
          status: 'pending',
          hash: DEPOSIT_HASH,
          fromAmount: '0.1',
          meta: { fees: [ethFee] },
        },
      });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(priceRequests).toEqual([]);
      expect(tokensRequestCount).toBe(0);
      expect(upsertedSwap().update).not.toHaveProperty('swapInputAmountUsd');
      expect(upsertedSwap().update.fees.create[0].amountUsd).toBeNull();
    });

    it('values the swap and its fees in one lookup when it completes', async () => {
      mockTrack({
        body: {
          status: 'completed',
          hash: DEPOSIT_HASH,
          fromAmount: '0.1',
          toAmount: '2.9',
          meta: { fees: [ethFee] },
        },
      });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(priceRequests).toEqual([['BTC.BTC', 'ETH.ETH']]);
      expect(upsertedSwap().update).toMatchObject({
        swapInputAmountUsd: 5000,
        swapOutputAmountUsd: 5800,
        refundAmountUsd: null,
      });
      expect(upsertedSwap().update.fees.create[0].amountUsd).toBe(2);
    });

    it('leaves unvalued a fee worth more than the swap', async () => {
      // a usdc-sized amount reported in eth, as swapkit has done for flashnet
      const mislabelled = { type: 'service', amount: '16.7', asset: 'ETH.ETH' };
      mockTrack({
        body: {
          status: 'completed',
          hash: DEPOSIT_HASH,
          fromAmount: '0.1',
          toAmount: '2.9',
          meta: { fees: [ethFee, mislabelled] },
        },
      });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(upsertedSwap().update.swapInputAmountUsd).toBe(5000);
      expect(upsertedSwap().update.fees.create).toMatchObject([
        { amountWholeUnits: '0.001', amountUsd: 2 },
        { amountWholeUnits: '16.7', amountUsd: null },
      ]);
    });

    it('records a completed swap without usd values when swapkit assets cannot be loaded', async () => {
      tokensStatus = 502;
      mockTrack({ body: { status: 'completed', hash: DEPOSIT_HASH, toAmount: '2.9' } });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(upsertedSwap().update).toMatchObject({
        status: 'COMPLETED',
        swapOutputAmount: '2900000000000000000',
        swapOutputAmountUsd: null,
      });
    });

    it('reuses prices for 30 seconds', async () => {
      const completed = { body: { status: 'completed', hash: DEPOSIT_HASH, toAmount: '2.9' } };
      mockTrack(completed, completed, completed);
      const { trackSwapkitSwaps } = await import('../tracker.js');
      const trackAt = (id: string, secondsLater: number) => {
        prismaMock.thirdPartySwapRequest.findMany.mockResolvedValue([
          { ...depositRequest, id, swap: recordedSwap },
        ]);
        vi.setSystemTime(NOW.getTime() + secondsLater * 1000);
        return trackSwapkitSwaps(NOW.getTime() + secondsLater * 1000);
      };

      await trackAt('first', 0);
      await trackAt('second', 29);
      await trackAt('third', 30);

      expect(priceRequests).toEqual([
        ['BTC.BTC', 'ETH.ETH'],
        ['BTC.BTC', 'ETH.ETH'],
      ]);
    });

    it('values the deposit at the usd amount swapkit reports', async () => {
      mockTrack({
        body: {
          status: 'completed',
          hash: DEPOSIT_HASH,
          fromAmount: '0.1',
          toAmount: '2.9',
          meta: { amountInUsd: '5012.34' },
        },
      });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(upsertedSwap().update.swapInputAmountUsd).toBe(5012.34);
    });

    it('waits for a refund to be paid before valuing the swap', async () => {
      mockTrack({ body: { status: 'refunded', hash: DEPOSIT_HASH } });

      await runTracker({ ...depositRequest, swap: recordedSwap });

      expect(priceRequests).toEqual([]);
    });

    it('values a refund once it has been paid', async () => {
      mockTrack({
        body: {
          status: 'refunded',
          hash: DEPOSIT_HASH,
          legs: [
            { status: 'completed', hash: DEPOSIT_HASH, toAsset: 'BTC.BTC', toAmount: '0.1' },
            { status: 'completed', hash: 'refund-hash', toAsset: 'BTC.BTC', toAmount: '0.09' },
          ],
        },
      });

      await runTracker({ ...depositRequest, swap: { ...recordedSwap, status: 'REFUNDED' } });

      expect(upsertedSwap().update.refundAmountUsd).toBe(4500);
    });
  });

  describe('settled fees', () => {
    const trackedWithFees = (fees: object[]) => ({
      status: 'completed',
      hash: SRC_TX_HASH,
      meta: { fees },
    });

    it('values fees once the swap completes, and leaves unvalued an asset swapkit does not price', async () => {
      mockTrack({
        body: trackedWithFees([
          { type: 'affiliate', amount: '0.004', amountBps: 30, asset: 'ETH.ETH', protocol: 'NEAR' },
          { type: 'outbound', amount: '0.00002', asset: 'BTC.BTC', protocol: 'NEAR' },
          { type: 'liquidity', amount: '0.14', asset: 'THOR.RUNE', protocol: 'THORCHAIN' },
          { type: 'tax', amount: '0.001', asset: 'ETH.ETH' },
        ]),
      });

      await runTracker(walletRequest);

      expect(upsertedSwap().create.fees).toEqual({
        create: [
          {
            type: 'AFFILIATE',
            asset: 'ETH.ETH',
            amountWholeUnits: '0.004',
            amountUsd: 8,
            amountBps: 30,
            protocol: 'NEAR',
          },
          {
            type: 'EGRESS',
            asset: 'BTC.BTC',
            amountWholeUnits: '0.00002',
            amountUsd: 1,
            amountBps: null,
            protocol: 'NEAR',
          },
          {
            type: 'LIQUIDITY',
            asset: 'THOR.RUNE',
            amountWholeUnits: '0.14',
            amountUsd: null,
            amountBps: null,
            protocol: 'THORCHAIN',
          },
          {
            type: 'OTHER',
            asset: 'ETH.ETH',
            amountWholeUnits: '0.001',
            amountUsd: 2,
            amountBps: null,
            protocol: null,
          },
        ],
      });
    });

    it('keeps the stored fees while swapkit reports none', async () => {
      mockTrack({ body: { status: 'swapping', hash: SRC_TX_HASH } });

      await runTracker(walletRequest);

      expect(upsertedSwap().update.fees).toBeUndefined();
      expect(upsertedSwap().create.fees).toBeUndefined();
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

  it('records a submitted transaction sent from another address, as a contract wallet does', async () => {
    mockTrack({
      body: {
        status: 'completed',
        hash: SRC_TX_HASH,
        fromAddress: '0xbundler',
        fromAsset: 'ETH.ETH',
      },
    });

    await runTracker(walletRequest);

    expect(upsertedSwap()).toBeDefined();
    expect(prismaMock.thirdPartySwapRequest.updateMany).not.toHaveBeenCalled();
  });

  it('clears a submitted transaction of another asset', async () => {
    mockTrack({ body: { status: 'completed', hash: SRC_TX_HASH, fromAsset: 'BTC.BTC' } });

    await runTracker(walletRequest);

    expect(prismaMock.thirdPartySwap.upsert).not.toHaveBeenCalled();
    expect(prismaMock.thirdPartySwapRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'wallet-request', srcTxHash: SRC_TX_HASH, swap: { is: null } },
      data: { srcTxHash: null },
    });
  });

  it('clears a submitted transaction confirmed before the swap request was made', async () => {
    mockTrack({
      body: {
        status: 'completed',
        hash: SRC_TX_HASH,
        legs: [{ status: 'completed', hash: SRC_TX_HASH, finalisedAt: 1_795_000_000 }],
      },
    });

    await runTracker(walletRequest);

    expect(prismaMock.thirdPartySwap.upsert).not.toHaveBeenCalled();
    expect(prismaMock.thirdPartySwapRequest.updateMany).toHaveBeenCalled();
  });

  it('keeps tracking a recorded swap without checking its sender again', async () => {
    mockTrack({ body: { status: 'completed', hash: SRC_TX_HASH } });

    await runTracker({ ...walletRequest, swap: { txRef: SRC_TX_HASH, createdAt: minutesAgo(4) } });

    expect(upsertedSwap().update.status).toBe('COMPLETED');
  });

  it('records nothing for a wallet swap whose provider channel has no deposit yet', async () => {
    mockTrack({
      body: { status: 'pending', hash: PLACEHOLDER_HASH, legs: [{ hash: PLACEHOLDER_HASH }] },
    });

    await runTracker({
      ...walletRequest,
      depositChannelId: 'near-channel-1',
      depositAddress: 'near-deposit',
    });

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

  it('tracks a wallet swap paid into a provider channel by the channel, not the submitted hash', async () => {
    const trackBodies = mockTrack({
      body: { status: 'pending', hash: PLACEHOLDER_HASH, legs: [{ hash: DEPOSIT_HASH }] },
    });

    await runTracker({
      ...walletRequest,
      depositChannelId: 'near-channel-1',
      depositAddress: 'near-deposit',
    });

    expect(trackBodies).toEqual([{ depositChannelId: 'near-channel-1', routeId: 'route-1' }]);
    expect(upsertedSwap().create.txRef).toBe(DEPOSIT_HASH);
  });

  it('tracks a deposit channel without an id by its address', async () => {
    const trackBodies = mockTrack();

    await runTracker({ ...depositRequest, depositChannelId: null });

    expect(trackBodies).toEqual([{ depositAddress: 'bc1qdeposit', routeId: 'route-1' }]);
  });

  it('reads progress from the tracking status of a provider that stays pending', async () => {
    mockTrack({
      body: {
        status: 'pending',
        hash: SRC_TX_HASH,
        trackingStatus: 'outbound',
      },
    });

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

  it('records a refund from a settled leg near marks refunded', async () => {
    mockTrack({
      body: {
        status: 'refunded',
        trackingStatus: 'refunded',
        hash: DEPOSIT_HASH,
        fromAmount: '0.0001',
        toAmount: '0.00006691',
        legs: [
          {
            status: 'completed',
            trackingStatus: 'completed',
            hash: DEPOSIT_HASH,
            toAsset: 'BTC.BTC',
            toAmount: '0.0001',
            finalisedAt: 1_796_307_604,
          },
          {
            status: 'refunded',
            trackingStatus: 'refunded',
            hash: '6dNvJ29orDcTMPFXT622Naoe4tUEqPFQKQmiYUwumdFv',
            toAsset: 'BTC.BTC',
            toAmount: '0.00006691',
            finalisedAt: 1_796_311_210,
          },
        ],
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update).toMatchObject({ status: 'REFUNDED', refundAmount: '6691' });
  });

  it.each([
    ['pending', { status: 'pending', hash: 'refund-hash' }],
    ['not started', { status: 'not_started', hash: PLACEHOLDER_HASH }],
    ['refunded but not settled', { status: 'refunded', hash: 'refund-hash' }],
    [
      'refunded with a placeholder hash',
      { status: 'refunded', hash: PLACEHOLDER_HASH, finalisedAt: 1_796_311_210 },
    ],
  ])('leaves the refund amount unset while the refund leg is %s', async (_, refundLeg) => {
    mockTrack({
      body: {
        status: 'refunded',
        hash: DEPOSIT_HASH,
        legs: [
          { status: 'completed', hash: DEPOSIT_HASH, toAsset: 'BTC.BTC', toAmount: '0.1' },
          { ...refundLeg, toAsset: 'BTC.BTC', toAmount: '0.0999' },
        ],
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update).toMatchObject({ status: 'REFUNDED', refundAmount: null });
  });

  it('reads no slippage when the deposit differs from the quote', async () => {
    mockTrack({
      body: {
        status: 'completed',
        hash: DEPOSIT_HASH,
        fromAmount: '0.03',
        toAmount: '0.6',
        realizedSlippageBps: 6400,
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update).toMatchObject({
      status: 'COMPLETED',
      swapInputAmount: '3000000',
      effectiveSlippagePercent: null,
    });
  });

  it('reads the slippage of a deposit matching the quote', async () => {
    mockTrack({
      body: {
        status: 'completed',
        hash: DEPOSIT_HASH,
        fromAmount: '0.1',
        toAmount: '2',
        realizedSlippageBps: 25,
      },
    });

    await runTracker(depositRequest);

    expect(upsertedSwap().update.effectiveSlippagePercent).toBe(0.25);
  });

  describe('input amount', () => {
    const completedWithInput = (fromAmount: string | undefined, depositLeg: object) => ({
      status: 'completed',
      hash: SRC_TX_HASH,
      fromAsset: 'ETH.ETH',
      fromAmount,
      toAmount: '0.05',
      legs: [{ status: 'completed', hash: SRC_TX_HASH, ...depositLeg }],
    });

    it('reads the input from the deposit leg when swapkit reports it as 0', async () => {
      mockTrack({
        body: completedWithInput('0', { fromAsset: 'ETH.ETH', fromAmount: '0', toAmount: '1.5' }),
      });

      await runTracker(walletRequest);

      expect(upsertedSwap().update.swapInputAmount).toBe('1500000000000000000');
    });

    it.each([
      ['pays another asset in', { fromAsset: 'BTC.BTC', fromAmount: '0.1', toAmount: '0.1' }],
      ['reports 0 too', { fromAsset: 'ETH.ETH', fromAmount: '0', toAmount: '0' }],
    ])('leaves the input unset when the deposit leg %s', async (_, depositLeg) => {
      mockTrack({ body: completedWithInput('0', depositLeg) });

      await runTracker(walletRequest);

      expect(upsertedSwap().update.swapInputAmount).toBeNull();
    });
  });

  describe('affiliate fee', () => {
    const completedWithFees = (fees: object[]) => ({
      status: 'completed',
      hash: DEPOSIT_HASH,
      fromAmount: '0.1',
      meta: { fees },
    });

    it('sums the bps of the affiliate fees', async () => {
      mockTrack({
        body: completedWithFees([
          { type: 'affiliate', amount: '0.0002', amountBps: 20, asset: 'BTC.BTC' },
          { type: 'affiliate', amount: '0.0001', amountBps: 10, asset: 'BTC.BTC' },
          { type: 'inbound', amount: '0.0001', asset: 'BTC.BTC' },
        ]),
      });

      await runTracker(depositRequest);

      expect(upsertedSwap().update.effectiveAffiliateFeeBps).toBe(30);
    });

    it('leaves the affiliate bps unset when a provider charges one without reporting its bps', async () => {
      mockTrack({
        body: completedWithFees([{ type: 'affiliate', amount: '0.0003', asset: 'BTC.BTC' }]),
      });

      await runTracker(depositRequest);

      expect(upsertedSwap().update.effectiveAffiliateFeeBps).toBeNull();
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
          { status: 'completed', hash: 'refund-hash', toAsset: 'BTC.BTC', toAmount: '0.05' },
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

    describe('a dca swap', () => {
      const streamingBody = (count: number, subSwapsMap?: number[]) => ({
        body: {
          status: 'pending',
          trackingStatus: 'swapping',
          hash: DEPOSIT_HASH,
          transient: {
            providerDetails: {
              streamingDetails: { quantity: 100, count, interval: 3, subSwapsMap },
            },
          },
        },
      });
      const longRunningSwap = {
        ...depositRequest,
        createdAt: secondsAgo(10 * HOUR),
        swap: { txRef: DEPOSIT_HASH, completedAt: null, createdAt: secondsAgo(10 * HOUR) },
      };

      const findPolledTicksWhileTracking = async (response: MockResponse) => {
        const trackBodies = mockTrack(...Array.from({ length: 50 }, () => response));
        prismaMock.thirdPartySwapRequest.findMany.mockResolvedValue([longRunningSwap]);
        const { trackSwapkitSwaps } = await import('../tracker.js');

        const polled = [];
        for (const tick of everyTick(60)) {
          const callsBefore = trackBodies.length;
          await trackSwapkitSwaps(NOW.getTime() + tick * 1000);
          if (trackBodies.length > callsBefore) polled.push(tick);
        }
        return polled;
      };

      it('stores its progress', async () => {
        mockTrack({
          body: {
            status: 'pending',
            hash: DEPOSIT_HASH,
            transient: {
              providerDetails: {
                streamingDetails: {
                  quantity: 6,
                  count: 4,
                  interval: 3,
                  subSwapsMap: [1, 2, 1, 2, 0, 0],
                },
              },
            },
          },
        });

        await runTracker(longRunningSwap);

        expect(upsertedSwap().update).toMatchObject({
          dcaTotalChunks: 6,
          dcaExecutedChunksCount: 2,
          dcaRefundedChunksCount: 2,
          dcaIntervalBlocks: 3,
        });
      });

      describe('once swapkit stops reporting its progress', () => {
        const lastSeen = {
          ...longRunningSwap,
          swap: {
            ...longRunningSwap.swap,
            dcaTotalChunks: 100,
            dcaExecutedChunksCount: 97,
            dcaRefundedChunksCount: 2,
            dcaIntervalBlocks: 3,
          },
        };

        it('counts the chunks not seen refunded as executed when it completes', async () => {
          mockTrack({ body: { status: 'completed', hash: DEPOSIT_HASH } });

          await runTracker(lastSeen);

          expect(upsertedSwap().update).toMatchObject({ dcaExecutedChunksCount: 98 });
          expect(upsertedSwap().update).not.toHaveProperty('dcaRefundedChunksCount');
        });

        it('does the same when it completes with a partial refund', async () => {
          mockTrack({
            body: { status: 'completed', trackingStatus: 'partially_refunded', hash: DEPOSIT_HASH },
          });

          await runTracker(lastSeen);

          expect(upsertedSwap().update).toMatchObject({ dcaExecutedChunksCount: 98 });
        });

        it('keeps the stored counts while it is still in progress', async () => {
          mockTrack({ body: { status: 'pending', hash: DEPOSIT_HASH } });

          await runTracker(lastSeen);

          expect(upsertedSwap().update).not.toHaveProperty('dcaExecutedChunksCount');
        });
      });

      it('is polled on every tick while chunks remain', async () => {
        const polled = await findPolledTicksWhileTracking(streamingBody(40));

        expect(polled).toEqual(everyTick(60));
      });

      it('backs off once every chunk has run, refunded ones included', async () => {
        const allRun = streamingBody(100, [...Array(98).fill(1), 2, 2]);

        const polled = await findPolledTicksWhileTracking(allRun);

        expect(polled).toEqual([0, 10, 30]);
      });

      it('backs off once every chunk has run', async () => {
        const polled = await findPolledTicksWhileTracking(streamingBody(100));

        expect(polled).toEqual([0, 10, 30]);
      });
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
    ['rejects', { status: 400, body: { error: 'unsupportedChainId' } }],
    ['fails', { status: 502, body: { error: 'upstreamDependencyFailed' } }],
  ])('moves on from a request that swapkit %s', async (_, response) => {
    const trackBodies = mockTrack(response);

    await runTracker(walletRequest, depositRequest);

    expect(trackBodies).toHaveLength(2);
  });
});
