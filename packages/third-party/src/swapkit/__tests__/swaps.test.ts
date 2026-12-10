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
  thirdPartySwap: { findMany: vi.fn() },
}));

const getSwapkitProviders = vi.hoisted(() => vi.fn());

vi.mock('../../prisma.js', () => ({ default: prismaMock }));
vi.mock('../../utils/exit.js', () => ({ handleExit: vi.fn() }));
vi.mock('../assets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../assets.js')>()),
  getSwapkitProviders,
}));

const swapRow = (id: bigint, createdAt: string, overrides: object = {}) => ({
  id,
  status: 'COMPLETED',
  txRef: 'deposit-tx',
  swapInputAmount: new Prisma.Decimal('10000000'),
  swapOutputAmount: new Prisma.Decimal('2900000000000000000'),
  refundAmount: null,
  swapInputAmountUsd: new Prisma.Decimal('9000.5'),
  swapOutputAmountUsd: new Prisma.Decimal('8950.25'),
  refundAmountUsd: null,
  dcaTotalChunks: null,
  depositFinalisedAt: new Date('2026-12-10T11:50:00Z'),
  completedAt: new Date('2026-12-10T11:55:00Z'),
  createdAt: new Date(createdAt),
  updatedAt: new Date('2026-12-10T11:55:01.234Z'),
  swapRequest: {
    id: '0199d0c4-6b1e-7a3c-9f0e-2a4b6c8d0e1f',
    provider: 'SWAPKIT',
    routeProviders: ['NEAR'],
    srcChain: 'Bitcoin',
    srcAsset: 'BTC',
    srcAddress: null,
    destChain: 'Ethereum',
    destAsset: 'ETH',
    destAddress: '0xdest',
    refundAddress: 'bc1qrefund',
    depositAddress: 'bc1qdeposit',
    expectedSwapInputAmount: new Prisma.Decimal('10000000'),
    expectedSwapOutputAmount: new Prisma.Decimal('2950000000000000000'),
    expectedSwapInputAmountUsd: new Prisma.Decimal('9001'),
    expectedSwapOutputAmountUsd: null,
    createdAt: new Date('2026-12-10T11:45:00Z'),
  },
  ...overrides,
});

const listSwaps = async (query = '') => {
  vi.stubEnv('CHAINFLIP_NETWORK', 'mainnet');
  const { app } = await import('../../server.js');
  await app.ready();
  return request(app.server)
    .get(`/third-party/swapkit/swaps${query}`)
    .set('cf-connecting-ip', '9.9.9.9');
};

const lastWhere = () => prismaMock.thirdPartySwap.findMany.mock.lastCall?.[0].where.AND;

const FINISHED = {
  OR: [
    { status: { in: ['COMPLETED', 'FAILED'] } },
    { status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] }, refundAmount: { not: null } },
  ],
};

describe('GET /third-party/swapkit/swaps', () => {
  beforeEach(() => {
    vi.resetModules();
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.thirdPartySwap.findMany.mockReset().mockResolvedValue([]);
    getSwapkitProviders
      .mockReset()
      .mockResolvedValue(new Map([['NEAR', { name: 'Near Intents' }]]));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('lists the most recently started swaps first', async () => {
    prismaMock.thirdPartySwap.findMany.mockResolvedValue([swapRow(7n, '2026-12-10T11:50:30.123Z')]);

    const res = await listSwaps();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      swaps: [
        {
          swapRequestId: '0199d0c4-6b1e-7a3c-9f0e-2a4b6c8d0e1f',
          provider: 'SWAPKIT',
          status: 'COMPLETED',
          isFinished: true,
          routeProviders: [{ id: 'NEAR', name: 'Near Intents' }],
          srcAsset: { chain: 'Bitcoin', asset: 'BTC' },
          destAsset: { chain: 'Ethereum', asset: 'ETH' },
          srcAddress: null,
          destAddress: '0xdest',
          refundAddress: 'bc1qrefund',
          depositAddress: 'bc1qdeposit',
          srcTxHash: 'deposit-tx',
          expectedSwapInputAmount: '10000000',
          expectedSwapOutputAmount: '2950000000000000000',
          expectedSwapInputAmountUsd: 9001,
          expectedSwapOutputAmountUsd: null,
          swapInputAmount: '10000000',
          swapOutputAmount: '2900000000000000000',
          refundAmount: null,
          swapInputAmountUsd: 9000.5,
          swapOutputAmountUsd: 8950.25,
          refundAmountUsd: null,
          dcaTotalChunks: null,
          createdAt: '2026-12-10T11:45:00.000Z',
          startedAt: '2026-12-10T11:50:30.123Z',
          updatedAt: '2026-12-10T11:55:01.234Z',
          depositFinalisedAt: '2026-12-10T11:50:00.000Z',
          completedAt: '2026-12-10T11:55:00.000Z',
        },
      ],
      nextCursor: null,
    });
    expect(prismaMock.thirdPartySwap.findMany).toHaveBeenCalledWith({
      where: { AND: [{ swapRequest: { provider: 'SWAPKIT' } }] },
      include: { swapRequest: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51,
    });
  });

  it('pages back in time from the cursor', async () => {
    prismaMock.thirdPartySwap.findMany.mockResolvedValue([
      swapRow(9n, '2026-12-10T11:50:00.000Z'),
      swapRow(8n, '2026-12-10T11:40:00.000Z'),
      swapRow(5n, '2026-12-10T11:30:00.000Z'),
    ]);

    const res = await listSwaps('?cursor=1796903800000-12&limit=2');

    expect(res.body.swaps).toHaveLength(2);
    expect(res.body.nextCursor).toBe(`${Date.parse('2026-12-10T11:40:00.000Z')}-8`);
    expect(lastWhere()).toContainEqual({
      OR: [
        { createdAt: { lt: new Date(1796903800000) } },
        { createdAt: new Date(1796903800000), id: { lt: 12n } },
      ],
    });
    expect(prismaMock.thirdPartySwap.findMany.mock.lastCall?.[0].take).toBe(3);
  });

  it('finds the swaps that finished in a window, as the info bot does', async () => {
    await listSwaps(
      '?finished=true&updatedFrom=2026-12-10T11:00:00Z&updatedTo=2026-12-10T11:00:30Z',
    );

    expect(lastWhere()).toEqual([
      { swapRequest: { provider: 'SWAPKIT' } },
      {
        updatedAt: {
          gte: new Date('2026-12-10T11:00:00Z'),
          lt: new Date('2026-12-10T11:00:30Z'),
        },
      },
      FINISHED,
    ]);
  });

  it('applies the explorer filters', async () => {
    await listSwaps(
      '?from=2026-12-01T00:00:00Z&to=2026-12-10T00:00:00Z&finished=false&status=PENDING,SWAPPING' +
        '&srcAsset=Btc,ArbUsdc&destAsset=Eth&address=0xdest&minInputUsd=100&maxInputUsd=5000',
    );

    expect(lastWhere()).toEqual([
      { swapRequest: { provider: 'SWAPKIT' } },
      {
        createdAt: {
          gte: new Date('2026-12-01T00:00:00Z'),
          lt: new Date('2026-12-10T00:00:00Z'),
        },
      },
      { NOT: FINISHED },
      { status: { in: ['PENDING', 'SWAPPING'] } },
      {
        OR: [
          { swapRequest: { srcChain: 'Bitcoin', srcAsset: 'BTC' } },
          { swapRequest: { srcChain: 'Arbitrum', srcAsset: 'USDC' } },
        ],
      },
      { OR: [{ swapRequest: { destChain: 'Ethereum', destAsset: 'ETH' } }] },
      {
        swapRequest: {
          OR: [
            { srcAddress: { in: ['0xdest'] } },
            { destAddress: { in: ['0xdest'] } },
            { refundAddress: { in: ['0xdest'] } },
            { depositAddress: { in: ['0xdest'] } },
          ],
        },
      },
      {
        OR: [
          { swapInputAmountUsd: { gte: 100 } },
          { swapInputAmountUsd: null, swapRequest: { expectedSwapInputAmountUsd: { gte: 100 } } },
        ],
      },
      {
        OR: [
          { swapInputAmountUsd: { lte: 5000 } },
          { swapInputAmountUsd: null, swapRequest: { expectedSwapInputAmountUsd: { lte: 5000 } } },
        ],
      },
    ]);
  });

  it.each([
    ['a malformed cursor', '?cursor=yesterday'],
    ['a cursor past the last valid date', '?cursor=8640000000000001-1'],
    ['a cursor id past the bigint range', '?cursor=1796903800000-9223372036854775808'],
    ['an unknown status', '?status=DONE'],
    ['an unknown asset', '?srcAsset=Pepe'],
    ['a malformed time', '?from=yesterday'],
    ['a limit over 100', '?limit=101'],
  ])('rejects %s', async (_, query) => {
    const res = await listSwaps(query);

    expect(res.status).toBe(400);
    expect(prismaMock.thirdPartySwap.findMany).not.toHaveBeenCalled();
  });

  it('matches an evm address however it was capitalised', async () => {
    await listSwaps('?address=0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED');

    const spellings = [
      '0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED',
      '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
      '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    ];
    expect(lastWhere()).toContainEqual({
      swapRequest: {
        OR: [
          { srcAddress: { in: spellings } },
          { destAddress: { in: spellings } },
          { refundAddress: { in: spellings } },
          { depositAddress: { in: spellings } },
        ],
      },
    });
  });

  it('matches other addresses only as given', async () => {
    await listSwaps('?address=bc1qRefund');

    expect(lastWhere()).toContainEqual(
      expect.objectContaining({
        swapRequest: { OR: expect.arrayContaining([{ srcAddress: { in: ['bc1qRefund'] } }]) },
      }),
    );
  });

  it('queries a repeated filter value once', async () => {
    await listSwaps(`?srcAsset=${Array(1000).fill('Btc').join(',')}&status=PENDING,PENDING`);

    expect(lastWhere()).toEqual([
      { swapRequest: { provider: 'SWAPKIT' } },
      { status: { in: ['PENDING'] } },
      { OR: [{ swapRequest: { srcChain: 'Bitcoin', srcAsset: 'BTC' } }] },
    ]);
  });

  it('marks a refund as finished only once the refund is paid', async () => {
    prismaMock.thirdPartySwap.findMany.mockResolvedValue([
      swapRow(2n, '2026-12-10T11:50:00Z', { status: 'REFUNDED' }),
      swapRow(1n, '2026-12-10T11:40:00Z', {
        status: 'REFUNDED',
        refundAmount: new Prisma.Decimal('9000000'),
      }),
    ]);

    const res = await listSwaps();

    expect(res.body.swaps.map((swap: { isFinished: boolean }) => swap.isFinished)).toEqual([
      false,
      true,
    ]);
  });

  it('falls back to provider ids when the names cannot be loaded', async () => {
    prismaMock.thirdPartySwap.findMany.mockResolvedValue([swapRow(7n, '2026-12-10T11:50:00Z')]);
    getSwapkitProviders.mockRejectedValue(new Error('swapkit down'));

    const res = await listSwaps();

    expect(res.body.swaps[0].routeProviders).toEqual([{ id: 'NEAR', name: 'NEAR' }]);
  });
});
