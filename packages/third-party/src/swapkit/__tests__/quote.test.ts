import { deferredPromise } from '@chainflip/utils/async';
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
  meta: {
    assets: [
      { asset: 'ETH.ETH', price: 2000 },
      { asset: 'BTC.BTC', price: 50000 },
    ],
  },
};

type MockResponse = { status?: number; body?: unknown; raw?: string; headers?: HeadersInit };

const mockSwapkit = (quote: () => MockResponse = () => ({ body: { routes: [quoteRoute] } })) => {
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = [];
  const respond = ({ status = 200, body, raw, headers }: MockResponse) =>
    new Response(raw ?? JSON.stringify(body), { status, headers });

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
    vi.useRealTimers();
  });

  const overrideProviders = (respond: () => Promise<Response>) => {
    const fetchMock = vi.mocked(fetch);
    const respondToOthers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      new URL(url as string).pathname === '/providers' ? respond() : respondToOthers(url, init),
    );
    return () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/providers')).length;
  };

  it('falls back to provider ids without asking swapkit again after a failed lookup', async () => {
    mockSwapkit();
    const providerLookups = overrideProviders(async () => new Response('{}', { status: 503 }));

    const first = await postQuote(ethToBtc);
    const second = await postQuote(ethToBtc);

    expect(first.body.routes[0].providers).toEqual([{ id: 'NEAR', name: 'NEAR' }]);
    expect(second.body.routes[0].providers).toEqual([{ id: 'NEAR', name: 'NEAR' }]);
    expect(providerLookups()).toBe(1);
  });

  it('serves expired provider names while a refresh hangs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mockSwapkit();
    await postQuote(ethToBtc);
    const providerLookups = overrideProviders(() => deferredPromise<Response>().promise);
    vi.setSystemTime(Date.now() + 31 * 60_000);

    const res = await postQuote(ethToBtc);

    expect(res.body.routes[0].providers).toEqual([{ id: 'NEAR', name: 'NEAR Intents' }]);
    expect(providerLookups()).toBe(2);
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
            { type: 'inbound', asset: 'ETH.ETH', amountWholeUnits: '0.001', amountUsd: 2 },
            { type: 'liquidity', asset: 'btc.btc', amountWholeUnits: '0.00002', amountUsd: 1 },
            { type: 'outbound', asset: 'THOR.RUNE', amountWholeUnits: '3', amountUsd: null },
          ],
        },
      ],
    });
  });

  it('drops a route with an unreadable amount and returns the rest', async () => {
    mockSwapkit(() => ({
      body: {
        routes: [
          { ...quoteRoute, routeId: 'route-bad', expectedBuyAmountMaxSlippage: '1e-7' },
          quoteRoute,
        ],
      },
    }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(200);
    expect(res.body.routes.map((route: { routeId: string }) => route.routeId)).toEqual(['route-1']);
  });

  it('leaves fees unvalued when the route carries no prices, without looking them up', async () => {
    const calls = mockSwapkit(() => ({ body: { routes: [{ ...quoteRoute, meta: undefined }] } }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(200);
    expect(res.body.routes[0].fees.map((fee: { amountUsd: number }) => fee.amountUsd)).toEqual([
      null,
      null,
      null,
    ]);
    expect(calls.filter((c) => c.path === '/price')).toHaveLength(0);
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

  it.each(['noRoutesFound', 'blackListAsset'])(
    'returns no routes for swapkit %s',
    async (error) => {
      mockSwapkit(() => ({ status: 400, body: { error, message: 'none' } }));

      const res = await postQuote(ethToBtc);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ routes: [] });
    },
  );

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

  it.each([
    {
      swapkit: { status: 400, error: 'sellAssetAmountTooSmall', message: 'amount too small' },
      status: 400,
      body: {
        error: 'amountTooSmall',
        message: 'This amount is below the minimum for this route. Try a larger amount.',
      },
    },
    {
      swapkit: { status: 403, error: 'swapSizeExceeded', message: 'trade too large' },
      status: 400,
      body: {
        error: 'swapSizeExceeded',
        message: 'This amount is above the maximum for this route. Try a smaller amount.',
      },
    },
    {
      swapkit: { status: 400, error: 'unableToBuildTransaction', message: 'build failed' },
      status: 400,
      body: {
        error: 'transactionBuildFailed',
        message:
          "The swap transaction couldn't be built. Check that your wallet can pay the network fees and try again.",
      },
    },
    {
      swapkit: {
        status: 451,
        error: 'isSanctionedAddress',
        message: 'address 0xbad is sanctioned',
        data: { address: '0xbad' },
      },
      status: 403,
      body: { error: 'addressRejected', message: "This address can't be used for swaps." },
    },
  ])('answers swapkit $swapkit.error in our own words', async ({ swapkit, status, body }) => {
    mockSwapkit(() => ({ status: swapkit.status, body: swapkit }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(status);
    expect(res.body).toEqual(body);
  });

  it('does not pass on swapkit rejecting the api key', async () => {
    mockSwapkit(() => ({
      status: 401,
      body: {
        error: 'apiKeyInvalid',
        message: 'Invalid API key 00000000...',
        data: { key: '00000000...' },
      },
    }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'SwapKit is unavailable' });
  });

  it.each(['somethingNew', 'constructor', '__proto__'])(
    'does not pass on the text of swapkit error %s, which it does not know',
    async (error) => {
      mockSwapkit(() => ({ status: 400, body: { error, message: 'raw text' } }));

      const res = await postQuote(ethToBtc);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'SwapKit could not process this swap. Please try again.',
      });
    },
  );

  it('reports swapkit rate limiting as unavailable', async () => {
    mockSwapkit(() => ({ status: 429, body: { message: 'too many requests' } }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'SwapKit is unavailable' });
  });

  it('reports swapkit outages as unavailable', async () => {
    mockSwapkit(() => ({ status: 502, body: {} }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'SwapKit is unavailable' });
  });

  it('logs a swapkit error with its path, keeping the log message exact for alerts', async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { default: logger } = await import('../../logger.js');
    const warn = vi.spyOn(logger, 'warn');
    mockSwapkit(() => ({ status: 429, body: { message: 'too many requests' } }));

    await postQuote(ethToBtc);

    expect(warn).toHaveBeenCalledWith('swapkit returned an error', {
      path: '/v3/quote',
      status: 429,
      code: undefined,
      swapkitMessage: 'too many requests',
    });
  });

  it('logs the raw response of an error without swapkit error fields, without passing it on', async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { default: logger } = await import('../../logger.js');
    const warn = vi.spyOn(logger, 'warn');
    mockSwapkit(() => ({
      status: 403,
      raw: '<html>\n  <title>Attention Required!</title>\n  Sorry, you have been blocked\n</html>',
      headers: { server: 'cloudflare', 'cf-ray': '8f00aa11bb22cc33-FRA' },
    }));

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'SwapKit could not process this swap. Please try again.' });
    expect(warn).toHaveBeenCalledWith('swapkit returned an error', {
      path: '/v3/quote',
      status: 403,
      code: undefined,
      swapkitMessage: 'SwapKit request to /v3/quote failed',
      raw: {
        body: '<html> <title>Attention Required!</title> Sorry, you have been blocked </html>',
        server: 'cloudflare',
        cfRay: '8f00aa11bb22cc33-FRA',
      },
    });
  });

  it('truncates a long raw error response in the logs', async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { default: logger } = await import('../../logger.js');
    const warn = vi.spyOn(logger, 'warn');
    mockSwapkit(() => ({ status: 403, raw: 'x'.repeat(1000) }));

    await postQuote(ethToBtc);

    expect(warn).toHaveBeenCalledWith(
      'swapkit returned an error',
      expect.objectContaining({
        raw: { body: 'x'.repeat(300), server: undefined, cfRay: undefined },
      }),
    );
  });

  it('does not log a raw response when swapkit sends its error fields', async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { default: logger } = await import('../../logger.js');
    const warn = vi.spyOn(logger, 'warn');
    mockSwapkit(() => ({ status: 400, body: { error: 'somethingNew', message: 'raw text' } }));

    await postQuote(ethToBtc);

    expect(warn).toHaveBeenCalledWith(
      'swapkit returned an error',
      expect.not.objectContaining({ raw: expect.anything() }),
    );
  });

  it('is unavailable without an api key', async () => {
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', '');
    const calls = mockSwapkit();

    const res = await postQuote(ethToBtc);

    expect(res.status).toBe(503);
    expect(calls).toHaveLength(0);
  });
});

describe('GET /third-party/swapkit/assets', () => {
  const getAssets = async () => {
    vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
    const { app } = await import('../../server.js');
    await app.ready();
    return request(app.server)
      .get('/third-party/swapkit/assets')
      .set('cf-connecting-ip', '9.9.9.9');
  };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('lists the chainflip assets swapkit supports', async () => {
    mockSwapkit();

    const res = await getAssets();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      assets: [
        { chain: 'Ethereum', asset: 'ETH' },
        { chain: 'Ethereum', asset: 'USDC' },
        { chain: 'Bitcoin', asset: 'BTC' },
        { chain: 'Tron', asset: 'USDT' },
        { chain: 'Solana', asset: 'SOL' },
      ],
    });
  });

  it('returns 503 without an api key', async () => {
    vi.stubEnv('THIRD_PARTY_SWAPKIT_API_KEY', '');
    mockSwapkit();

    const res = await getAssets();

    expect(res.status).toBe(503);
  });
});
