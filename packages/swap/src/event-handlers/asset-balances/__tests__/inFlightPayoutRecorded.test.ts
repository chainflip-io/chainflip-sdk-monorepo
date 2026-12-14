import { beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../../../client.js';
import logger from '../../../utils/logger.js';
import inFlightPayoutRecorded, { InFlightPayoutRecordedArgs } from '../inFlightPayoutRecorded.js';

const block = {
  height: 3000,
  hash: '0x123',
  timestamp: '2025-11-30T10:53:20.000Z',
  specId: 'test@20400',
};

const claim = {
  asset: { __kind: 'Eth' },
  amount: '1000000000000000000',
} satisfies Pick<InFlightPayoutRecordedArgs, 'asset' | 'amount'>;

const swapReference = {
  broadcastId: 41,
  transferIndex: 0,
  fallbackBroadcastId: 42,
  blockNumber: 1000,
  eventIndex: 12,
};

const swapSource = {
  __kind: 'Swap',
  swapRequestId: '17',
  egressId: [{ __kind: 'Ethereum' }, '71'],
  refundAddress: {
    __kind: 'Sol',
    value: '0x1111111111111111111111111111111111111111111111111111111111111111',
  },
  isRefund: false,
} satisfies InFlightPayoutRecordedArgs['source'];

const rejectedDepositReference = {
  broadcastId: 51,
  transferIndex: 0,
  fallbackBroadcastId: 52,
  blockNumber: 2000,
  eventIndex: 8,
};

const rejectedDepositSource = {
  __kind: 'RejectedDeposit',
  depositTransactionHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
} satisfies InFlightPayoutRecordedArgs['source'];

const run = (args: InFlightPayoutRecordedArgs) =>
  prisma.$transaction((tx) =>
    inFlightPayoutRecorded({
      prisma: tx,
      block,
      event: { name: 'AssetBalances.InFlightPayoutRecorded', indexInBlock: 7, args },
    }),
  );

const createEgress = (nativeId: bigint, scheduledBlockIndex = '1000-12') =>
  prisma.egress.create({
    data: {
      nativeId,
      chain: 'Ethereum',
      amount: '1000000000000000000',
      scheduledAt: new Date(block.timestamp),
      scheduledBlockIndex,
    },
  });

const createFailedSwap = (refundBroadcast: { nativeId: number; requestedBlockIndex: string }) =>
  prisma.failedSwap.create({
    data: {
      reason: 'TransactionRejectedByBroker',
      depositAmount: '500000000000000000',
      srcChain: 'Ethereum',
      srcAsset: 'Eth',
      depositTransactionRef: rejectedDepositSource.depositTransactionHash,
      failedAt: new Date(block.timestamp),
      failedBlockIndex: '1999-3',
      refundBroadcast: {
        create: {
          chain: 'Ethereum',
          requestedAt: new Date(block.timestamp),
          ...refundBroadcast,
        },
      },
    },
  });

const expectLinkError = (errorSpy: ReturnType<typeof vi.spyOn>, source: string) =>
  expect(errorSpy).toHaveBeenCalledWith(
    'inFlightPayoutRecorded: expected exactly one record to link',
    expect.objectContaining({ source, count: 0 }),
  );

describe(inFlightPayoutRecorded, () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.$queryRaw`TRUNCATE TABLE "Egress", "Broadcast", "FailedSwap" CASCADE`;
  });

  it('records the in-flight payout on the swap egress', async () => {
    const egress = await createEgress(71n);
    await createEgress(72n, '1000-16');
    const errorSpy = vi.spyOn(logger, 'error');

    await run({ ...claim, payoutId: 12, source: swapSource, reference: swapReference });

    expect(await prisma.egress.findMany({ orderBy: { nativeId: 'asc' } })).toMatchObject([
      {
        id: egress.id,
        inFlightPayoutId: 12,
        inFlightPayoutRecordedAt: new Date(block.timestamp),
        inFlightPayoutRecordedBlockIndex: '3000-7',
      },
      { inFlightPayoutId: null },
    ]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not link a swap egress scheduled at a different position', async () => {
    await createEgress(71n, '1000-13');
    const errorSpy = vi.spyOn(logger, 'error');

    await run({ ...claim, payoutId: 12, source: swapSource, reference: swapReference });

    expect(await prisma.egress.count({ where: { inFlightPayoutId: { not: null } } })).toBe(0);
    expectLinkError(errorSpy, 'Swap');
  });

  it('records the in-flight payout on the rejected deposit', async () => {
    const failedSwap = await createFailedSwap({
      nativeId: 51,
      requestedBlockIndex: '2000-8',
    });
    const other = await createFailedSwap({ nativeId: 53, requestedBlockIndex: '2010-1' });
    const errorSpy = vi.spyOn(logger, 'error');

    await run({
      ...claim,
      payoutId: 3,
      source: rejectedDepositSource,
      reference: rejectedDepositReference,
    });

    expect(
      await prisma.failedSwap.findUniqueOrThrow({ where: { id: failedSwap.id } }),
    ).toMatchObject({
      inFlightPayoutId: 3,
      inFlightPayoutRecordedAt: new Date(block.timestamp),
      inFlightPayoutRecordedBlockIndex: '3000-7',
    });
    expect(await prisma.failedSwap.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
      inFlightPayoutId: null,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not link a rejected deposit whose refund broadcast was requested elsewhere', async () => {
    await createFailedSwap({ nativeId: 51, requestedBlockIndex: '1500-12' });
    const errorSpy = vi.spyOn(logger, 'error');

    await run({
      ...claim,
      payoutId: 3,
      source: rejectedDepositSource,
      reference: rejectedDepositReference,
    });

    expect(await prisma.failedSwap.count({ where: { inFlightPayoutId: { not: null } } })).toBe(0);
    expectLinkError(errorSpy, 'RejectedDeposit');
  });

  it.each([
    {
      __kind: 'LpWithdrawal',
      accountId: '0x3333333333333333333333333333333333333333333333333333333333333333',
      egressId: [{ __kind: 'Ethereum' }, '71'],
      extrinsicIndex: 2,
    },
    { __kind: 'ValidatorReimbursement', egressId: [{ __kind: 'Ethereum' }, '71'] },
  ] satisfies InFlightPayoutRecordedArgs['source'][])(
    'ignores $__kind sources without logging an error',
    async (source) => {
      await createEgress(71n);
      const errorSpy = vi.spyOn(logger, 'error');

      await run({ ...claim, payoutId: 5, source, reference: swapReference });

      expect(errorSpy).not.toHaveBeenCalled();
      expect(await prisma.egress.count({ where: { inFlightPayoutId: { not: null } } })).toBe(0);
    },
  );

  it('does not throw when the egress is unknown', async () => {
    await expect(
      run({ ...claim, payoutId: 1, source: swapSource, reference: swapReference }),
    ).resolves.toBeUndefined();
  });
});
