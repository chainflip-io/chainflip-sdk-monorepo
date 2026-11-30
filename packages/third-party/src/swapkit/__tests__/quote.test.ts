import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.NODE_ENV = 'test';
});

vi.mock('../../prisma.js', () => ({ default: { $queryRaw: vi.fn().mockResolvedValue([]) } }));
vi.mock('../../utils/exit.js', () => ({ handleExit: vi.fn() }));

const tokens = [
  { chain: 'ETH', ticker: 'ETH', identifier: 'ETH.ETH', decimals: 18 },
  {
    chain: 'ETH',
    ticker: 'USDC',
    identifier: 'ETH.USDC-0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    decimals: 6,
  },
  { chain: 'BTC', ticker: 'BTC', identifier: 'BTC.BTC', decimals: 8 },
  {
    chain: 'TRON',
    ticker: 'USDT',
    identifier: 'TRON.USDT-TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    decimals: 6,
  },
  { chain: 'SOL', ticker: 'SOL', identifier: 'SOL.SOL', decimals: 9 },
  { chain: 'DOT', ticker: 'DOT', identifier: 'DOT.DOT', decimals: 10 },
];

const quoteRoute = {
  routeId: 'route-1',
  providers: ['NEAR'],
  sellAmount: '1.5',
  expectedBuyAmount: '0.05',
  expectedBuyAmountMaxSlippage: '0.0495',
  fees: [
    { type: 'inbound', amount: '0.001', asset: 'ETH.ETH' },
    { type: 'liquidity', amount: '0.00002', asset: 'btc.btc' },
    { type: 'outbound', amount: '3', asset: 'THOR.RUNE' },
  ],
  estimatedTime: { total: 660 },
};

type MockResponse = { status?: number; body: unknown };

const mockSwapkit = (quote: () => MockResponse = () => ({ body: { routes: [quoteRoute] } })) => {
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = [];
  const respond = ({ status = 200, body }: MockResponse) =>
    new Response(JSON.stringify(body), { status });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (path === '/tokens') return respond({ body: { tokens } });
      if (path === '/providers') {
        return respond({ body: [{ provider: 'NEAR', displayName: 'NEAR Intents' }] });
      }
      if (path === '/v3/quote') return respond(quote());
      return respond({ status: 404, body: {} });
    }),
  );

  return calls;
};

const quoteBody = (
  source: object,
  destination: object = { destChain: 'Bitcoin', destAsset: 'BTC' },
) => ({ ...source, ...destination });

const ethToBtc = quoteBody({
  srcChain: 'Ethereum',
  srcAsset: 'ETH',
  amount: '1500000000000000000',
});

const postQuote = async (body: object) => {
  vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
  const { app } = await import('../../server.js');
  await app.ready();
  return request(app.server)
    .post('/third-party/swapkit/quote')
    .set('cf-connecting-ip', '9.9.9.9')
    .send(body);
};

describe('POST /third-party/swapkit/quote', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('quotes with swapkit identifiers, whole-unit amounts and our affiliate fee', async () => {
    const calls = mockSwapkit();

    const res = await postQuote({ ...ethToBtc, slippageTolerancePercent: 2 });

    expect(res.status).toBe(200);
    expect(calls.find((c) => c.path === '/v3/quote')?.body).toEqual({
      sellAsset: 'ETH.ETH',
      buyAsset: 'BTC.BTC',
      sellAmount: '1.5',
      slippage: 2,
      affiliateFee: 30,
    });
  });

  it('returns routes in base units with chainflip assets and provider names', async () => {
    mockSwapkit();

    const res = await postQuote(ethToBtc);

    expect(res.body).toEqual({
      routes: [
        {
          routeId: 'route-1',
          providers: [{ id: 'NEAR', name: 'NEAR Intents' }],
          originType: 'WALLET',
          srcAsset: { chain: 'Ethereum', asset: 'ETH' },
          destAsset: { chain: 'Bitcoin', asset: 'BTC' },
          expectedSwapInputAmount: '1500000000000000000',
          expectedSwapOutputAmount: '5000000',
          expectedMinSwapOutputAmount: '4950000',
          slippageTolerancePercent: null,
          estimatedDurationSeconds: 660,
          fees: [
            { type: 'inbound', chain: 'Ethereum', asset: 'ETH', amount: '1000000000000000' },
            { type: 'liquidity', chain: 'Bitcoin', asset: 'BTC', amount: '2000' },
          ],
        },
      ],
    });
  });

  it('quotes bitcoin sells as a flexible plain transfer to a deposit channel', async () => {
    const calls = mockSwapkit();

    const res = await postQuote(
      quoteBody(
        { srcChain: 'Bitcoin', srcAsset: 'BTC', amount: '10000000' },
        { destChain: 'Ethereum', destAsset: 'ETH' },
      ),
    );

    expect(calls.find((c) => c.path === '/v3/quote')?.body).toMatchObject({
      sellAmount: '0.1',
      txHints: ['simpleTransfer'],
      quoteType: 'FLEX_INPUT',
    });
    expect(res.body.routes[0].originType).toBe('DEPOSIT_CHANNEL');
  });

  it.each([
    ['Tron', 'USDT', '1000000'],
    ['Solana', 'SOL', '1000000000'],
  ])('quotes %s sells for a wallet with an exact input', async (srcChain, srcAsset, amount) => {
    const calls = mockSwapkit();

    const res = await postQuote(quoteBody({ srcChain, srcAsset, amount }));

    const body = calls.find((c) => c.path === '/v3/quote')?.body;
    expect(body).not.toHaveProperty('quoteType');
    expect(body).not.toHaveProperty('txHints');
    expect(res.body.routes[0].originType).toBe('WALLET');
  });

  it('returns no routes when swapkit finds none', async () => {
    mockSwapkit(() => ({ status: 400, body: { error: 'noRoutesFound', message: 'none' } }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ routes: [] });
  });

  it('returns no routes for assets swapkit does not list for chainflip', async () => {
    const calls = mockSwapkit();

    const res = await postQuote(quoteBody({ srcChain: 'Assethub', srcAsset: 'DOT', amount: '1' }));

    expect(res.body).toEqual({ routes: [] });
    expect(calls.some((c) => c.path === '/v3/quote')).toBe(false);
  });

  it.each([
    ['an unknown asset', { srcAsset: 'DOGE' }],
    ['an asset on the wrong chain', { srcAsset: 'SOL' }],
    ['a zero amount', { amount: '0' }],
    ['a decimal amount', { amount: '1.5' }],
  ])('rejects %s', async (_case, override) => {
    mockSwapkit();

    const res = await postQuote({ ...ethToBtc, ...override });

    expect(res.status).toBe(400);
  });

  it('passes swapkit client errors through as bad requests', async () => {
    mockSwapkit(() => ({
      status: 400,
      body: { error: 'sellAssetAmountTooSmall', message: 'amount too small' },
    }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'amount too small' });
  });

  it('reports swapkit outages as unavailable', async () => {
    mockSwapkit(() => ({ status: 502, body: {} }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'SwapKit is unavailable' });
  });

  it('is unavailable without an api key', async () => {
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', '');
    const calls = mockSwapkit();

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(calls).toHaveLength(0);
  });
});
