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
  thirdPartySwapRequest: { findUnique: vi.fn() },
}));

vi.mock('../../prisma.js', () => ({ default: prismaMock }));
vi.mock('../../utils/exit.js', () => ({ handleExit: vi.fn() }));

const SWAP_REQUEST_ID = '0199d0c4-6b1e-7a3c-9f0e-2a4b6c8d0e1f';
const SRC_TX_HASH = `0x${'ab'.repeat(32)}`;

const walletRequest = {
  id: SWAP_REQUEST_ID,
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
  expectedSwapInputAmount: new Prisma.Decimal('1500000000000000000'),
  expectedSwapOutputAmount: new Prisma.Decimal('5000000'),
  expectedMinSwapOutputAmount: new Prisma.Decimal('4950000'),
  slippageTolerancePercent: new Prisma.Decimal('1'),
  estimatedDurationSeconds: 660,
  createdAt: new Date('2026-11-30T09:55:00Z'),
  depositChannelId: null,
  depositAddress: null,
  srcTxHash: null,
  expiresAt: new Date('2099-01-01T00:00:00Z'),
  swap: null,
};

const depositRequest = {
  ...walletRequest,
  originType: 'DEPOSIT_CHANNEL',
  srcChain: 'Bitcoin',
  srcAsset: 'BTC',
  srcAddress: null,
  destChain: 'Ethereum',
  destAsset: 'ETH',
  destAddress: '0xdest',
  refundAddress: 'bc1qrefund',
  depositChannelId: 'near-channel-1',
  depositAddress: 'bc1qdeposit',
};

const completedSwap = {
  id: 1n,
  status: 'COMPLETED',
  srcChain: 'Bitcoin',
  txRef: 'deposit-tx',
  swapInputAmount: new Prisma.Decimal('10000000'),
  swapOutputAmount: new Prisma.Decimal('2900000000000000000'),
  refundAmount: null,
  effectiveSlippagePercent: new Prisma.Decimal('0.25'),
  effectiveAffiliateFeeBps: 30,
  failureReason: null,
  providerStatus: { status: 'completed' },
  depositFinalisedAt: new Date('2026-11-30T10:00:00Z'),
  completedAt: new Date('2026-11-30T10:05:00Z'),
  fees: [
    {
      type: 'AFFILIATE',
      asset: 'BTC.BTC',
      amountWholeUnits: new Prisma.Decimal('0.0003'),
      amountUsd: new Prisma.Decimal('15'),
      amountBps: 30,
      protocol: 'NEAR',
    },
    {
      type: 'LIQUIDITY',
      asset: 'THOR.RUNE',
      amountWholeUnits: new Prisma.Decimal('0.14'),
      amountUsd: null,
      amountBps: null,
      protocol: 'THORCHAIN',
    },
  ],
};

const getStatus = async (swapRequest: object | null, id = SWAP_REQUEST_ID) => {
  prismaMock.thirdPartySwapRequest.findUnique.mockResolvedValue(swapRequest);
  vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
  const { app } = await import('../../server.js');
  await app.ready();
  return request(app.server)
    .get(`/third-party/swapkit/status/${id}`)
    .set('cf-connecting-ip', '9.9.9.9');
};

describe('GET /third-party/swapkit/status/:id', () => {
  beforeEach(() => {
    vi.resetModules();
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.thirdPartySwapRequest.findUnique.mockReset();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ['an unknown id', null, SWAP_REQUEST_ID],
    ['a malformed id', walletRequest, '123'],
  ])('returns 404 for %s', async (_, swapRequest, id) => {
    const res = await getStatus(swapRequest, id);

    expect(res.status).toBe(404);
  });

  it('returns a swap request that has no funds yet', async () => {
    const res = await getStatus(walletRequest);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      swapRequestId: SWAP_REQUEST_ID,
      status: 'WAITING_FOR_DEPOSIT',
      originType: 'WALLET',
      createdAt: '2026-11-30T09:55:00.000Z',
      routeId: 'route-1',
      providers: [{ id: 'NEAR', name: 'NEAR' }],
      srcAsset: { chain: 'Ethereum', asset: 'ETH' },
      destAsset: { chain: 'Bitcoin', asset: 'BTC' },
      srcAddress: '0xsender',
      destAddress: 'bc1qdest',
      refundAddress: '0xsender',
      depositAddress: null,
      depositChannelId: null,
      expiresAt: '2099-01-01T00:00:00.000Z',
      expectedSwapInputAmount: '1500000000000000000',
      expectedSwapOutputAmount: '5000000',
      expectedMinSwapOutputAmount: '4950000',
      expectedSwapInputAmountUsd: null,
      expectedSwapOutputAmountUsd: null,
      slippageTolerancePercent: 1,
      fees: [],
      estimatedDurationSeconds: 660,
      srcTxHash: null,
      swapInputAmount: null,
      swapOutputAmount: null,
      refundAmount: null,
      swapInputAmountUsd: null,
      swapOutputAmountUsd: null,
      refundAmountUsd: null,
      effectiveSlippagePercent: null,
      failureReason: null,
      depositFinalisedAt: null,
      completedAt: null,
      estimatedSecondsRemaining: null,
      dca: null,
      providerStatus: null,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a submitted transaction', async () => {
    const res = await getStatus({
      ...walletRequest,
      srcTxHash: SRC_TX_HASH,
      expiresAt: new Date('2020-01-01'),
    });

    expect(res.body).toMatchObject({ status: 'TX_SUBMITTED', srcTxHash: SRC_TX_HASH });
  });

  it('reports an expired request', async () => {
    const res = await getStatus({ ...depositRequest, expiresAt: new Date('2020-01-01') });

    expect(res.body.status).toBe('EXPIRED');
  });

  it('reports the deposit hash swapkit saw over the one the client submitted', async () => {
    const res = await getStatus({
      ...walletRequest,
      srcTxHash: SRC_TX_HASH,
      swap: completedSwap,
    });

    expect(res.body.srcTxHash).toBe('deposit-tx');
  });

  it('reports the swap once funds have arrived', async () => {
    const res = await getStatus({
      ...depositRequest,
      expiresAt: new Date('2020-01-01'),
      swap: completedSwap,
    });

    expect(res.body).toMatchObject({
      status: 'COMPLETED',
      srcTxHash: 'deposit-tx',
      swapInputAmount: '10000000',
      swapOutputAmount: '2900000000000000000',
      refundAmount: null,
      effectiveSlippagePercent: '0.25',
      depositFinalisedAt: '2026-11-30T10:00:00.000Z',
      completedAt: '2026-11-30T10:05:00.000Z',
      providerStatus: { status: 'completed' },
      fees: [
        {
          type: 'AFFILIATE',
          asset: 'BTC.BTC',
          amountWholeUnits: '0.0003',
          amountUsd: 15,
          amountBps: 30,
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
      ],
    });
  });

  describe('progress', () => {
    const swappingSwap = {
      ...completedSwap,
      status: 'SWAPPING',
      providerStatus: { status: 'pending', transient: { estimatedTimeToComplete: 79455 } },
    };
    const dcaColumns = {
      dcaTotalChunks: 6,
      dcaExecutedChunksCount: 4,
      dcaRefundedChunksCount: 2,
      dcaIntervalBlocks: 3,
    };

    it('reports the time remaining and the progress of a dca swap', async () => {
      const res = await getStatus({ ...depositRequest, swap: { ...swappingSwap, ...dcaColumns } });

      expect(res.body).toMatchObject({
        estimatedSecondsRemaining: 79455,
        dca: {
          totalChunks: 6,
          executedChunksCount: 4,
          refundedChunksCount: 2,
          intervalBlocks: 3,
        },
      });
    });

    it('reports no dca progress for a swap that is not a dca swap', async () => {
      const res = await getStatus({ ...depositRequest, swap: swappingSwap });

      expect(res.body.dca).toBeNull();
    });

    it('keeps the dca progress but no time remaining once the swap has finished', async () => {
      const res = await getStatus({
        ...depositRequest,
        swap: { ...swappingSwap, ...dcaColumns, status: 'COMPLETED' },
      });

      expect(res.body.estimatedSecondsRemaining).toBeNull();
      expect(res.body.dca).toMatchObject({ totalChunks: 6, executedChunksCount: 4 });
    });
  });

  it('reports a refund with its reason', async () => {
    const res = await getStatus({
      ...depositRequest,
      swap: {
        ...completedSwap,
        status: 'REFUNDED',
        swapOutputAmount: null,
        refundAmount: new Prisma.Decimal('9990000'),
        failureReason: 'slippage exceeded',
        completedAt: null,
      },
    });

    expect(res.body).toMatchObject({
      status: 'REFUNDED',
      swapOutputAmount: null,
      refundAmount: '9990000',
      failureReason: 'slippage exceeded',
    });
  });
});
