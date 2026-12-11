import { Prisma } from '@prisma/third-party';
import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.NODE_ENV = 'test';
});

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  thirdPartySwapRequest: {
    create: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
  },
}));

vi.mock('../../prisma.js', async () => ({
  default: prismaMock,
  Prisma: (await import('@prisma/third-party')).Prisma,
}));
vi.mock('../../utils/exit.js', () => ({ handleExit: vi.fn() }));

const SWAP_REQUEST_ID = '0199d0c4-6b1e-7a3c-9f0e-2a4b6c8d0e1f';
const TX_HASH = `0x${'ab'.repeat(32)}`;

const tokens = [
  { chain: 'ETH', ticker: 'ETH', identifier: 'ETH.ETH', decimals: 18 },
  { chain: 'BTC', ticker: 'BTC', identifier: 'BTC.BTC', decimals: 8 },
  {
    chain: 'TRON',
    ticker: 'USDT',
    identifier: 'TRON.USDT-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    decimals: 6,
  },
];

const evmTx = { to: '0xrouter', from: '0xsender', value: '0', data: '0xdata' };

const swapResponse = {
  routeId: 'route-1',
  providers: ['NEAR'],
  sellAsset: 'ETH.ETH',
  buyAsset: 'BTC.BTC',
  sellAmount: '1.5',
  expectedBuyAmount: '0.05',
  expectedBuyAmountMaxSlippage: '0.0495',
  txType: 'EVM',
  tx: evmTx,
};

const nearChannel = {
  inboundAddress: 'bc1qdeposit',
  meta: { providerDepositChannelId: 'near-channel-1', depositChannelExpiration: 1_800_000_000 },
};

const depositSwapResponse = {
  routeId: 'route-1',
  providers: ['NEAR'],
  sellAsset: 'BTC.BTC',
  buyAsset: 'ETH.ETH',
  sellAmount: '0.1',
  expectedBuyAmount: '2.9',
  expectedBuyAmountMaxSlippage: '2.85',
  txHint: 'simpleTransfer',
  ...nearChannel,
};

type MockResponse = { status?: number; body: unknown };

const mockSwapkit = ({
  swap = () => ({ body: swapResponse }),
  quoteRoutes = [{ ...swapResponse, routeId: 'route-2', fees: [] }],
  price = () => ({ status: 503, body: {} }),
}: { swap?: () => MockResponse; quoteRoutes?: object[]; price?: () => MockResponse } = {}) => {
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = [];
  const respond = ({ status = 200, body }: MockResponse) =>
    new Response(JSON.stringify(body), { status });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (path === '/tokens') return respond({ body: { tokens } });
      if (path === '/providers') return respond({ body: [] });
      if (path === '/v3/quote') return respond({ body: { routes: quoteRoutes } });
      if (path === '/v3/swap') return respond(swap());
      if (path === '/price') return respond(price());
      return respond({ status: 404, body: {} });
    }),
  );

  return calls;
};

const swapBodies = (calls: ReturnType<typeof mockSwapkit>) =>
  calls.filter((c) => c.path === '/v3/swap').map((c) => c.body);

const walletSwap = {
  srcChain: 'Ethereum',
  srcAsset: 'ETH',
  destChain: 'Bitcoin',
  destAsset: 'BTC',
  amount: '1500000000000000000',
  slippageTolerancePercent: 1,
  routeId: 'route-1',
  providers: ['NEAR'],
  minSwapOutputAmount: '4950000',
  sourceAddress: '0xsender',
  destAddress: 'bc1qdest',
};

const depositSwap = {
  srcChain: 'Bitcoin',
  srcAsset: 'BTC',
  destChain: 'Ethereum',
  destAsset: 'ETH',
  amount: '10000000',
  routeId: 'route-1',
  providers: ['NEAR'],
  minSwapOutputAmount: '2850000000000000000',
  destAddress: '0xdest',
  refundAddress: 'bc1qrefund',
};

const postSwap = async (body: object) => {
  vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
  const { app } = await import('../../server.js');
  await app.ready();
  return request(app.server)
    .post('/third-party/swapkit/swap')
    .set('cf-connecting-ip', '9.9.9.9')
    .send(body);
};

const spyOnErrorLog = async () => {
  vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
  const { default: logger } = await import('../../logger.js');
  return vi.spyOn(logger, 'error');
};

describe('POST /third-party/swapkit/swap', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', 'test-key');
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.thirdPartySwapRequest.create.mockReset().mockResolvedValue({ id: SWAP_REQUEST_ID });
    prismaMock.thirdPartySwapRequest.updateMany.mockReset().mockResolvedValue({ count: 1 });
    prismaMock.thirdPartySwapRequest.findUnique.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['another sell asset', { sellAsset: 'ETH.USDC-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }],
    ['another buy asset', { buyAsset: 'ETH.ETH' }],
    ['a larger amount', { sellAmount: '1.6' }],
  ])('rejects a route quoted for %s', async (_, override) => {
    mockSwapkit({ swap: () => ({ body: { ...swapResponse, ...override } }) });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(400);
    expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
  });

  it('logs what a mismatched route was quoted for', async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { default: logger } = await import('../../logger.js');
    const warn = vi.spyOn(logger, 'warn');
    mockSwapkit({ swap: () => ({ body: { ...swapResponse, buyAsset: 'ETH.ETH' } }) });

    await postSwap(walletSwap);

    expect(warn).toHaveBeenCalledWith('swapkit swap does not match the request', {
      routeId: 'route-1',
      providers: ['NEAR'],
      expected: { sellAsset: 'ETH.ETH', buyAsset: 'BTC.BTC', maxSellAmount: '1500000000000000000' },
      received: { sellAsset: 'ETH.ETH', buyAsset: 'ETH.ETH', sellAmount: '1.5' },
    });
  });

  it('accepts a sell amount swapkit trimmed while the payout floor holds', async () => {
    mockSwapkit({ swap: () => ({ body: { ...swapResponse, sellAmount: '1.4999' } }) });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(200);
    expect(res.body.expectedSwapInputAmount).toBe('1499900000000000000');
  });

  it('asks the user to confirm a swap whose payout floor dropped below the accepted minimum', async () => {
    mockSwapkit({
      swap: () => ({
        body: {
          ...swapResponse,
          sellAmount: '1.4999',
          expectedBuyAmount: '0.0498',
          expectedBuyAmountMaxSlippage: '0.0493',
          fees: [{ type: 'outbound', asset: 'BTC.BTC', amount: '0.0002' }],
          meta: { assets: [{ asset: 'BTC.BTC', price: 100_000 }] },
        },
      }),
    });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'quoteChanged',
      message: 'The minimum payout dropped since the quote, confirm the new amounts to continue',
      routeId: 'route-1',
      expectedSwapInputAmount: '1499900000000000000',
      expectedSwapOutputAmount: '4980000',
      expectedMinSwapOutputAmount: '4930000',
      fees: [{ type: 'outbound', asset: 'BTC.BTC', amountWholeUnits: '0.0002', amountUsd: 20 }],
    });
    expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
  });

  it('accepts a payout floor within 0.1% of the accepted minimum', async () => {
    mockSwapkit({
      swap: () => ({ body: { ...swapResponse, expectedBuyAmountMaxSlippage: '0.04946' } }),
    });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(200);
  });

  it('starts the swap once the user accepts the new minimum', async () => {
    mockSwapkit({
      swap: () => ({ body: { ...swapResponse, expectedBuyAmountMaxSlippage: '0.0493' } }),
    });

    const res = await postSwap({ ...walletSwap, minSwapOutputAmount: '4930000' });

    expect(res.status).toBe(200);
    expect(res.body.expectedMinSwapOutputAmount).toBe('4930000');
  });

  it('is unavailable when swapkit returns an unreadable amount', async () => {
    mockSwapkit({ swap: () => ({ body: { ...swapResponse, expectedBuyAmount: '5e-2' } }) });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(503);
    expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
  });

  it('accepts swapkit identifiers in another letter case', async () => {
    mockSwapkit({ swap: () => ({ body: { ...swapResponse, sellAsset: 'eth.eth' } }) });

    const res = await postSwap(walletSwap);

    expect(res.status).toBe(200);
  });

  describe('from a wallet', () => {
    it('requests a swap with the refund address defaulting to the sender', async () => {
      const calls = mockSwapkit();

      await postSwap(walletSwap);

      expect(swapBodies(calls)).toEqual([
        {
          routeId: 'route-1',
          sourceAddress: '0xsender',
          destinationAddress: 'bc1qdest',
          refundAddress: '0xsender',
        },
      ]);
    });

    it('stores the swap request with amounts in base units', async () => {
      mockSwapkit();

      await postSwap(walletSwap);

      expect(prismaMock.thirdPartySwapRequest.create).toHaveBeenCalledWith({
        data: {
          provider: 'SWAPKIT',
          originType: 'WALLET',
          routeId: 'route-1',
          routeProviders: ['NEAR'],
          srcChain: 'Ethereum',
          srcAsset: 'ETH',
          srcAddress: '0xsender',
          destChain: 'Bitcoin',
          destAsset: 'BTC',
          destAddress: 'bc1qdest',
          refundAddress: '0xsender',
          expectedSwapInputAmount: '1500000000000000000',
          expectedSwapOutputAmount: '5000000',
          expectedMinSwapOutputAmount: '4950000',
          slippageTolerancePercent: 1,
          affiliateFeeBps: 30,
          depositChannelId: null,
          depositAddress: null,
          estimatedDurationSeconds: null,
          expiresAt: expect.any(Date),
          expectedSwapInputAmountUsd: null,
          expectedSwapOutputAmountUsd: null,
        },
      });
    });

    describe('usd values', () => {
      const storedUsd = () => {
        const { data } = prismaMock.thirdPartySwapRequest.create.mock.calls[0][0];
        return [data.expectedSwapInputAmountUsd, data.expectedSwapOutputAmountUsd];
      };

      it('values the expected amounts at the prices swapkit returns with the swap', async () => {
        const calls = mockSwapkit({
          swap: () => ({
            body: {
              ...swapResponse,
              meta: {
                assets: [
                  { asset: 'ETH.ETH', price: 2000 },
                  { asset: 'BTC.BTC', price: 50000 },
                ],
              },
            },
          }),
        });

        await postSwap(walletSwap);

        expect(storedUsd()).toEqual([3000, 2500]);
        expect(calls.filter((c) => c.path === '/price')).toHaveLength(0);
      });

      it('looks up the prices the swap does not carry in one request', async () => {
        const calls = mockSwapkit({
          swap: () => ({
            body: { ...swapResponse, meta: { assets: [{ asset: 'ETH.ETH', price: 2000 }] } },
          }),
          price: () => ({ body: [{ identifier: 'BTC.BTC', price_usd: 50000 }] }),
        });

        await postSwap(walletSwap);

        expect(storedUsd()).toEqual([3000, 2500]);
        expect(calls.filter((c) => c.path === '/price').map((c) => c.body)).toEqual([
          { tokens: [{ identifier: 'BTC.BTC' }], metadata: false },
        ]);
      });

      it('stores the swap without usd values when prices are unavailable', async () => {
        mockSwapkit();

        const res = await postSwap(walletSwap);

        expect(res.status).toBe(200);
        expect(storedUsd()).toEqual([null, null]);
      });
    });

    it('stores the rounded duration', async () => {
      mockSwapkit({
        swap: () => ({ body: { ...swapResponse, estimatedTime: { total: 642.5 } } }),
      });

      await postSwap(walletSwap);

      expect(prismaMock.thirdPartySwapRequest.create.mock.calls[0][0].data).toMatchObject({
        estimatedDurationSeconds: 643,
      });
    });

    it('returns the transaction to sign', async () => {
      mockSwapkit({ swap: () => ({ body: { ...swapResponse, approvalTx: evmTx } }) });

      const res = await postSwap(walletSwap);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        swapRequestId: SWAP_REQUEST_ID,
        routeId: 'route-1',
        providers: ['NEAR'],
        originType: 'WALLET',
        srcAsset: { chain: 'Ethereum', asset: 'ETH' },
        destAsset: { chain: 'Bitcoin', asset: 'BTC' },
        expectedSwapInputAmount: '1500000000000000000',
        expectedSwapOutputAmount: '5000000',
        expectedMinSwapOutputAmount: '4950000',
        depositAddress: null,
        depositChannelId: null,
        depositChannelExpiresAt: null,
        txType: 'EVM',
        tx: evmTx,
        approvalTx: evmTx,
        txSignature: null,
      });
    });

    it("passes on swapkit's signature of the transaction", async () => {
      const txSignature = {
        signedTx: 'ZGlnZXN0',
        signedTxString: '{"data":"0x"}',
        signature: 'c2lnbmF0dXJl',
      };
      mockSwapkit({
        swap: () => ({ body: { ...swapResponse, meta: txSignature } }),
      });

      const res = await postSwap(walletSwap);

      expect(res.body.txSignature).toEqual(txSignature);
    });

    it('passes on no signature when swapkit sent only part of it', async () => {
      mockSwapkit({
        swap: () => ({
          body: { ...swapResponse, meta: { signedTx: 'ZGlnZXN0' } },
        }),
      });

      const res = await postSwap(walletSwap);

      expect(res.body.txSignature).toBeNull();
    });

    it('logs an error when swapkit sends a transaction without a signature', async () => {
      mockSwapkit();
      const error = await spyOnErrorLog();

      await postSwap(walletSwap);

      expect(error).toHaveBeenCalledWith('swapkit returned an unsigned transaction', {
        routeId: 'route-1',
        providers: ['NEAR'],
      });
    });

    it('stores the provider channel the transaction pays into', async () => {
      mockSwapkit({
        swap: () => ({
          body: {
            ...swapResponse,
            inboundAddress: '0xneardeposit',
            meta: {
              providerDepositChannelId: 'near-channel-1',
              depositChannelExpiration: 1_800_000_000,
            },
          },
        }),
      });

      const res = await postSwap(walletSwap);

      expect(res.body).toMatchObject({
        depositAddress: '0xneardeposit',
        depositChannelId: 'near-channel-1',
        depositChannelExpiresAt: '2027-01-15T08:00:00.000Z',
      });
      expect(prismaMock.thirdPartySwapRequest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          originType: 'WALLET',
          depositAddress: '0xneardeposit',
          depositChannelId: 'near-channel-1',
        }),
      });
    });

    it('does not store a shared provider vault as a deposit address', async () => {
      mockSwapkit({ swap: () => ({ body: { ...swapResponse, inboundAddress: '0xvault' } }) });

      const res = await postSwap(walletSwap);

      expect(res.body.depositAddress).toBeNull();
    });

    it('rejects a request without a source address', async () => {
      const calls = mockSwapkit();

      const res = await postSwap({ ...walletSwap, sourceAddress: undefined });

      expect(res.status).toBe(400);
      expect(swapBodies(calls)).toHaveLength(0);
    });
  });

  describe('to a deposit channel', () => {
    it('requests the channel without a built transaction or balance check, sent from the refund address', async () => {
      const calls = mockSwapkit({ swap: () => ({ body: depositSwapResponse }) });

      await postSwap(depositSwap);

      expect(swapBodies(calls)).toEqual([
        {
          routeId: 'route-1',
          sourceAddress: 'bc1qrefund',
          destinationAddress: '0xdest',
          refundAddress: 'bc1qrefund',
          disableBuildTx: true,
          disableBalanceCheck: true,
        },
      ]);
    });

    it('does not expect a signature without a built transaction', async () => {
      mockSwapkit({ swap: () => ({ body: depositSwapResponse }) });
      const error = await spyOnErrorLog();

      await postSwap(depositSwap);

      expect(error).not.toHaveBeenCalled();
    });

    it('returns and stores the deposit channel', async () => {
      mockSwapkit({ swap: () => ({ body: depositSwapResponse }) });

      const res = await postSwap(depositSwap);

      expect(res.body).toMatchObject({
        originType: 'DEPOSIT_CHANNEL',
        depositAddress: 'bc1qdeposit',
        depositChannelId: 'near-channel-1',
        depositChannelExpiresAt: '2027-01-15T08:00:00.000Z',
        expectedSwapInputAmount: '10000000',
        tx: null,
      });
      expect(prismaMock.thirdPartySwapRequest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          originType: 'DEPOSIT_CHANNEL',
          srcAddress: null,
          depositAddress: 'bc1qdeposit',
          depositChannelId: 'near-channel-1',
          expiresAt: new Date('2027-01-15T08:00:00.000Z'),
        }),
      });
    });

    it('rejects a request without a refund address', async () => {
      mockSwapkit();

      const res = await postSwap({ ...depositSwap, refundAddress: undefined });

      expect(res.status).toBe(400);
    });

    it('rejects a route that needs a memo', async () => {
      mockSwapkit({ swap: () => ({ body: { ...depositSwapResponse, memo: '=:ETH.ETH:0xdest' } }) });

      const res = await postSwap(depositSwap);

      expect(res.status).toBe(503);
      expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
    });
  });

  it('asks the user to confirm a tron payout whose floor dropped by the address activation', async () => {
    mockSwapkit({
      swap: () => ({
        body: {
          ...swapResponse,
          buyAsset: 'TRON.USDT-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
          expectedBuyAmount: '16.639006',
          expectedBuyAmountMaxSlippage: '16.139836',
        },
      }),
    });

    const res = await postSwap({
      ...walletSwap,
      destChain: 'Tron',
      destAsset: 'USDT',
      destAddress: 'TDest',
      minSwapOutputAmount: '16822497',
    });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'quoteChanged',
      expectedSwapInputAmount: '1500000000000000000',
      expectedSwapOutputAmount: '16639006',
      expectedMinSwapOutputAmount: '16139836',
      fees: null,
    });
    expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
  });

  it('treats tron swaps like any other', async () => {
    const calls = mockSwapkit();

    await postSwap({ ...walletSwap, srcChain: 'Tron', srcAsset: 'USDT', sourceAddress: 'TSource' });

    expect(swapBodies(calls)[0]).not.toHaveProperty('slippageSetting');
  });

  describe('when the quoted route has expired', () => {
    const expiredThenOk = () => {
      let attempts = 0;
      return () => {
        attempts += 1;
        return attempts === 1
          ? { status: 404, body: { error: 'swapRouteNotFound', message: 'not found' } }
          : { body: { ...swapResponse, routeId: 'route-2' } };
      };
    };

    it('requotes and retries with a route from the same providers', async () => {
      const calls = mockSwapkit({ swap: expiredThenOk() });

      const res = await postSwap(walletSwap);

      expect(res.status).toBe(200);
      expect(swapBodies(calls).map((body) => body?.routeId)).toEqual(['route-1', 'route-2']);
      expect(res.body.routeId).toBe('route-2');
    });

    it('fails when no route from the same providers is available', async () => {
      const calls = mockSwapkit({
        swap: expiredThenOk(),
        quoteRoutes: [{ ...swapResponse, routeId: 'route-2', providers: ['THORCHAIN'], fees: [] }],
      });

      const res = await postSwap(walletSwap);

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('routeUnavailable');
      expect(swapBodies(calls)).toHaveLength(1);
    });

    it('asks the user to confirm when the new route pays less than the accepted minimum', async () => {
      let attempts = 0;
      const calls = mockSwapkit({
        swap: () => {
          attempts += 1;
          return attempts === 1
            ? { status: 404, body: { error: 'swapRouteNotFound', message: 'not found' } }
            : {
                body: {
                  ...swapResponse,
                  routeId: 'route-2',
                  expectedBuyAmount: '0.0495',
                  expectedBuyAmountMaxSlippage: '0.0490',
                },
              };
        },
      });

      const res = await postSwap(walletSwap);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'quoteChanged',
        routeId: 'route-2',
        expectedSwapInputAmount: '1500000000000000000',
        expectedSwapOutputAmount: '4950000',
        expectedMinSwapOutputAmount: '4900000',
      });
      expect(swapBodies(calls).map((body) => body?.routeId)).toEqual(['route-1', 'route-2']);
      expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
    });
  });

  it('rejects a request without the accepted minimum payout', async () => {
    const calls = mockSwapkit();
    const { minSwapOutputAmount: _, ...withoutMinimum } = walletSwap;

    const res = await postSwap(withoutMinimum);

    expect(res.status).toBe(400);
    expect(swapBodies(calls)).toHaveLength(0);
  });

  it.each(['outputBelowPublishedFloor', 'outputAmountDeviationTooHigh'])(
    'reports %s as a price move',
    async (error) => {
      mockSwapkit({ swap: () => ({ status: 409, body: { error, message: 'moved' } }) });

      const res = await postSwap(walletSwap);

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('priceMoved');
    },
  );

  describe('re-requesting a swap', () => {
    it('updates the existing swap request', async () => {
      mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
        provider: 'SWAPKIT',
        swap: null,
      });

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(200);
      expect(res.body.swapRequestId).toBe(SWAP_REQUEST_ID);
      expect(prismaMock.thirdPartySwapRequest.updateMany).toHaveBeenCalledWith({
        where: {
          id: SWAP_REQUEST_ID,
          provider: 'SWAPKIT',
          srcTxHash: null,
          depositAddress: null,
          depositChannelId: null,
          swap: { is: null },
        },
        data: expect.objectContaining({ routeId: 'route-1' }),
      });
      expect(prismaMock.thirdPartySwapRequest.create).not.toHaveBeenCalled();
    });

    it('rejects an unknown swap request', async () => {
      const calls = mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue(null);

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(404);
      expect(swapBodies(calls)).toHaveLength(0);
    });

    it('rejects a swap request whose funds have arrived', async () => {
      mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
        provider: 'SWAPKIT',
        swap: { id: 1n },
      });

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('swapStarted');
    });

    it('rejects a swap request whose transaction was submitted', async () => {
      const calls = mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
        provider: 'SWAPKIT',
        srcTxHash: TX_HASH,
        swap: null,
      });

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('swapStarted');
      expect(swapBodies(calls)).toHaveLength(0);
    });

    it('rejects a swap request whose deposit channel is open', async () => {
      const calls = mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
        provider: 'SWAPKIT',
        originType: 'DEPOSIT_CHANNEL',
        depositAddress: 'bc1qdeposit',
        srcTxHash: null,
        swap: null,
      });

      const res = await postSwap({ ...depositSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('depositChannelOpened');
      expect(swapBodies(calls)).toHaveLength(0);
    });

    it('rejects a wallet swap request that was given a provider channel', async () => {
      const calls = mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
        provider: 'SWAPKIT',
        depositAddress: null,
        depositChannelId: 'near-channel-1',
        srcTxHash: null,
        swap: null,
      });

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('depositChannelOpened');
      expect(swapBodies(calls)).toHaveLength(0);
    });

    it('rejects the update when a transaction was submitted during the swapkit call', async () => {
      mockSwapkit();
      prismaMock.thirdPartySwapRequest.findUnique
        .mockResolvedValueOnce({ provider: 'SWAPKIT', swap: null })
        .mockResolvedValueOnce({ provider: 'SWAPKIT', srcTxHash: TX_HASH, swap: null });
      prismaMock.thirdPartySwapRequest.updateMany.mockResolvedValue({ count: 0 });

      const res = await postSwap({ ...walletSwap, swapRequestId: SWAP_REQUEST_ID });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('swapStarted');
    });
  });
});

describe('POST /third-party/swapkit/swap/:id/tx', () => {
  const walletRequest = { provider: 'SWAPKIT', originType: 'WALLET', srcChain: 'Ethereum' };

  const postTx = async (txHash: string, id = SWAP_REQUEST_ID) => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { app } = await import('../../server.js');
    await app.ready();
    return request(app.server)
      .post(`/third-party/swapkit/swap/${id}/tx`)
      .set('cf-connecting-ip', '9.9.9.9')
      .send({ txHash });
  };

  beforeEach(() => {
    vi.resetModules();
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.thirdPartySwapRequest.findUnique.mockReset().mockResolvedValue(walletRequest);
    prismaMock.thirdPartySwapRequest.updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects a transaction submitted for another swap request', async () => {
    prismaMock.thirdPartySwapRequest.updateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on srcTxHash', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    const res = await postTx(TX_HASH);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('txUsedElsewhere');
  });

  it('stores the transaction hash unless another one is stored', async () => {
    const res = await postTx(TX_HASH);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ swapRequestId: SWAP_REQUEST_ID, srcTxHash: TX_HASH });
    expect(prismaMock.thirdPartySwapRequest.updateMany).toHaveBeenCalledWith({
      where: {
        id: SWAP_REQUEST_ID,
        OR: [{ srcTxHash: null, swap: { is: null } }, { srcTxHash: TX_HASH }],
      },
      data: { srcTxHash: TX_HASH },
    });
  });

  it('stores a hex hash in lowercase', async () => {
    const res = await postTx(TX_HASH.toUpperCase().replace('0X', '0x'));

    expect(res.status).toBe(200);
    expect(res.body.srcTxHash).toBe(TX_HASH);
  });

  it('accepts a solana signature', async () => {
    prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
      ...walletRequest,
      srcChain: 'Solana',
    });
    const signature =
      '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';

    const res = await postTx(signature);

    expect(res.status).toBe(200);
    expect(res.body.srcTxHash).toBe(signature);
  });

  it('accepts a tron txid without a 0x prefix', async () => {
    prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
      ...walletRequest,
      srcChain: 'Tron',
    });

    const res = await postTx('ab'.repeat(32));

    expect(res.status).toBe(200);
  });

  it('rejects a different hash than the one stored', async () => {
    prismaMock.thirdPartySwapRequest.updateMany.mockResolvedValue({ count: 0 });

    const res = await postTx(TX_HASH);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('txAlreadySubmitted');
  });

  it.each([
    ['a malformed hash', '0x1234'],
    ['a hash for another chain', 'a'.repeat(64)],
  ])('rejects %s', async (_, txHash) => {
    const res = await postTx(txHash);

    expect(res.status).toBe(400);
    expect(prismaMock.thirdPartySwapRequest.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a deposit channel swap', async () => {
    prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue({
      ...walletRequest,
      originType: 'DEPOSIT_CHANNEL',
    });

    const res = await postTx(TX_HASH);

    expect(res.status).toBe(400);
  });

  it.each([
    ['an unknown id', SWAP_REQUEST_ID, null],
    ['a malformed id', '123', walletRequest],
  ])('returns 404 for %s', async (_, id, swapRequest) => {
    prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue(swapRequest);

    const res = await postTx(TX_HASH, id);

    expect(res.status).toBe(404);
  });

  it('accepts a transaction hash in maintenance mode', async () => {
    vi.stubEnv('THIRD_PARTY_MAINTENANCE_MODE', 'true');

    const res = await postTx(TX_HASH);

    expect(res.status).toBe(200);
  });
});
