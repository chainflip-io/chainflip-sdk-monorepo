import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.CHAINFLIP_NETWORK = 'mainnet';
  process.env.NODE_ENV = 'test';
});

const prismaMock = vi.hoisted(() => ({
  thirdPartySwapRequest: { deleteMany: vi.fn(), count: vi.fn(), findMany: vi.fn() },
}));

vi.mock('../../prisma.js', () => ({ default: prismaMock }));

const { purgeSwapRequests, startSwapkitTracker, trackedRequestsWhere } = await import(
  '../tracker.js'
);

const NOW = new Date('2026-12-11T12:00:00Z');
const HOUR_AGO = new Date('2026-12-11T11:00:00Z');
const DAY_AGO = new Date('2026-12-10T12:00:00Z');
const WEEK_AGO = new Date('2026-12-04T12:00:00Z');

describe(purgeSwapRequests, () => {
  beforeEach(() => {
    prismaMock.thirdPartySwapRequest.deleteMany.mockReset().mockResolvedValue({ count: 3 });
    prismaMock.thirdPartySwapRequest.count.mockReset().mockResolvedValue(5);
  });

  it('keeps hashless wallet requests a day so a late transaction hash can still be submitted', async () => {
    const result = await purgeSwapRequests(NOW.getTime());

    expect(result).toEqual({ deleted: 3, currentlyTracking: 5 });
    expect(prismaMock.thirdPartySwapRequest.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'SWAPKIT',
        swap: { is: null },
        OR: [
          { originType: 'DEPOSIT_CHANNEL', srcTxHash: null, expiresAt: { lt: HOUR_AGO } },
          {
            originType: 'WALLET',
            srcTxHash: null,
            expiresAt: { lt: HOUR_AGO },
            createdAt: { lt: DAY_AGO },
          },
          { srcTxHash: { not: null }, createdAt: { lt: WEEK_AGO } },
        ],
      },
    });
  });

  it('counts the requests the tracker is still polling', async () => {
    await purgeSwapRequests(NOW.getTime());

    expect(prismaMock.thirdPartySwapRequest.count).toHaveBeenCalledWith({
      where: trackedRequestsWhere(NOW.getTime()),
    });
  });
});

describe(startSwapkitTracker, () => {
  beforeEach(() => {
    prismaMock.thirdPartySwapRequest.deleteMany.mockReset().mockResolvedValue({ count: 0 });
    prismaMock.thirdPartySwapRequest.count.mockReset().mockResolvedValue(0);
    prismaMock.thirdPartySwapRequest.findMany.mockReset().mockResolvedValue([]);
  });

  it('does not purge while a tracker pass is still running', async () => {
    const { promise: requests, resolve: finishTracking } = Promise.withResolvers<[]>();
    prismaMock.thirdPartySwapRequest.findMany.mockReturnValue(requests);

    const stop = startSwapkitTracker();
    await vi.waitFor(() =>
      expect(prismaMock.thirdPartySwapRequest.findMany).toHaveBeenCalledOnce(),
    );
    expect(prismaMock.thirdPartySwapRequest.deleteMany).not.toHaveBeenCalled();

    finishTracking([]);
    await vi.waitFor(() =>
      expect(prismaMock.thirdPartySwapRequest.deleteMany).toHaveBeenCalledOnce(),
    );
    await stop();
  });

  it('skips the purge when the tracker pass fails', async () => {
    prismaMock.thirdPartySwapRequest.findMany.mockRejectedValue(new Error('db down'));

    const stop = startSwapkitTracker();
    await vi.waitFor(() =>
      expect(prismaMock.thirdPartySwapRequest.findMany).toHaveBeenCalledOnce(),
    );
    await stop();

    expect(prismaMock.thirdPartySwapRequest.deleteMany).not.toHaveBeenCalled();
  });
});
