import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.CHAINFLIP_NETWORK = 'mainnet';
  process.env.NODE_ENV = 'test';
});

const prismaMock = vi.hoisted(() => ({
  thirdPartySwapRequest: { deleteMany: vi.fn(), count: vi.fn() },
}));

vi.mock('../../prisma.js', () => ({ default: prismaMock }));

const { cleanUpSwapRequests } = await import('../cleanup.js');
const { trackedRequestsWhere } = await import('../tracker.js');

const NOW = new Date('2026-12-11T12:00:00Z');
const HOUR_AGO = new Date('2026-12-11T11:00:00Z');
const WEEK_AGO = new Date('2026-12-04T12:00:00Z');

describe(cleanUpSwapRequests, () => {
  beforeEach(() => {
    prismaMock.thirdPartySwapRequest.deleteMany.mockReset().mockResolvedValue({ count: 3 });
    prismaMock.thirdPartySwapRequest.count.mockReset().mockResolvedValue(5);
  });

  it('deletes requests without a swap once the tracker has stopped polling them', async () => {
    const result = await cleanUpSwapRequests(NOW.getTime());

    expect(result).toEqual({ deleted: 3, currentlyTracking: 5 });
    expect(prismaMock.thirdPartySwapRequest.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'SWAPKIT',
        swap: { is: null },
        OR: [
          { srcTxHash: null, expiresAt: { lt: HOUR_AGO } },
          { srcTxHash: { not: null }, createdAt: { lt: WEEK_AGO } },
        ],
      },
    });
  });

  it('counts the requests the tracker is still polling', async () => {
    await cleanUpSwapRequests(NOW.getTime());

    expect(prismaMock.thirdPartySwapRequest.count).toHaveBeenCalledWith({
      where: trackedRequestsWhere(NOW.getTime()),
    });
  });
});
