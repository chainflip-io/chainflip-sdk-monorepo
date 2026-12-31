import { describe, it, expect, beforeEach } from 'vitest';
import prisma from '../../../client.js';
import { check } from '../../__tests__/utils.js';
import transferFallbackRequested, {
  TransferFallbackRequestedArgsMap,
} from '../transferFallbackRequested.js';

const DEST_ADDRESS = `0xd8de${'0'.repeat(32)}20cb`;
const REFUND_ADDRESS = '0x1111111111111111111111111111111111111111';
const AMOUNT = '892937405851014323';
const ORIGINAL_BROADCAST_ID = 299635n;
const FALLBACK_BROADCAST_ID = 299636;

const block = { height: 15788292, hash: '0x123', timestamp: 1763700000000, specId: 'test@230' };

const buildEvent = (args: Partial<TransferFallbackRequestedArgsMap['Ethereum']> = {}) => ({
  name: 'EthereumIngressEgress.TransferFallbackRequested',
  indexInBlock: 423,
  args: check<TransferFallbackRequestedArgsMap['Ethereum']>({
    asset: { __kind: 'Eth' },
    amount: AMOUNT,
    destinationAddress: DEST_ADDRESS,
    broadcastId: FALLBACK_BROADCAST_ID,
    ...args,
  }),
});

const createSwapRequestWithEgress = async ({
  nativeId,
  egressNativeId,
  amount = AMOUNT,
  destAddress = DEST_ADDRESS,
  refund = false,
}: {
  nativeId: bigint;
  egressNativeId: bigint;
  amount?: string;
  destAddress?: string;
  refund?: boolean;
}) => {
  const broadcast = await prisma.broadcast.upsert({
    where: { nativeId_chain: { nativeId: ORIGINAL_BROADCAST_ID, chain: 'Ethereum' } },
    create: {
      nativeId: ORIGINAL_BROADCAST_ID,
      chain: 'Ethereum',
      requestedAt: new Date(block.timestamp - 60_000),
      requestedBlockIndex: '15788278-353',
    },
    update: {},
  });

  const egress = {
    create: {
      nativeId: egressNativeId,
      chain: 'Ethereum' as const,
      amount,
      scheduledAt: new Date(block.timestamp - 120_000),
      scheduledBlockIndex: '15788275-526',
      broadcastId: broadcast.id,
    },
  };

  return prisma.swapRequest.create({
    data: {
      nativeId,
      originType: 'VAULT',
      requestType: 'REGULAR',
      srcAsset: refund ? 'Eth' : 'Btc',
      destAsset: refund ? 'Btc' : 'Eth',
      swapInputAmount: '1',
      destAddress: refund ? 'bc1qxyz' : destAddress,
      fokRefundAddress: refund ? destAddress : 'bc1qxyz',
      swapRequestedAt: new Date(block.timestamp - 180_000),
      swapRequestedBlockIndex: '15788270-1',
      totalBrokerCommissionBps: 0,
      ...(refund ? { refundEgress: egress } : { egress }),
    },
  });
};

const runHandler = (event = buildEvent()) =>
  prisma.$transaction((tx) =>
    transferFallbackRequested('Ethereum')({ prisma: tx, event, block: block as any }),
  );

const getEgress = (nativeId: bigint) =>
  prisma.egress.findUniqueOrThrow({
    where: { nativeId_chain: { nativeId, chain: 'Ethereum' } },
    include: { fallbackBroadcast: true },
  });

describe(transferFallbackRequested, () => {
  beforeEach(async () => {
    await prisma.$queryRaw`TRUNCATE TABLE "SwapRequest", "Egress", "Broadcast" CASCADE`;
  });

  describe('without egressDetails (EVM)', () => {
    it('links the fallback broadcast to the failed swap egress', async () => {
      await createSwapRequestWithEgress({ nativeId: 2131636n, egressNativeId: 267481n });

      await runHandler();

      const egress = await getEgress(267481n);
      expect(egress.fallbackBroadcast).toMatchObject({
        nativeId: BigInt(FALLBACK_BROADCAST_ID),
        chain: 'Ethereum',
        requestedAt: new Date(block.timestamp),
        requestedBlockIndex: '15788292-423',
        succeededAt: null,
        abortedAt: null,
      });
      // the original broadcast is untouched
      expect(egress.broadcastId).not.toEqual(egress.fallbackBroadcastId);
      // no new egress is created
      expect(await prisma.egress.count()).toBe(1);
    });

    it('links the fallback broadcast to the failed refund egress', async () => {
      await createSwapRequestWithEgress({
        nativeId: 1n,
        egressNativeId: 10n,
        refund: true,
      });

      await runHandler();

      const egress = await getEgress(10n);
      expect(egress.fallbackBroadcast?.nativeId).toBe(BigInt(FALLBACK_BROADCAST_ID));
    });

    it('matches the destination address case-insensitively', async () => {
      await createSwapRequestWithEgress({
        nativeId: 1n,
        egressNativeId: 10n,
        destAddress: DEST_ADDRESS.toUpperCase().replace('0X', '0x'),
      });

      await runHandler();

      expect((await getEgress(10n)).fallbackBroadcastId).not.toBeNull();
    });

    it('picks the latest egress without a fallback when several match', async () => {
      await createSwapRequestWithEgress({ nativeId: 1n, egressNativeId: 10n });
      await createSwapRequestWithEgress({ nativeId: 2n, egressNativeId: 11n });

      await runHandler();

      expect((await getEgress(10n)).fallbackBroadcastId).toBeNull();
      expect((await getEgress(11n)).fallbackBroadcastId).not.toBeNull();

      // a second fallback for the same amount and address goes to the remaining egress
      await runHandler(buildEvent({ broadcastId: FALLBACK_BROADCAST_ID + 1 }));

      expect((await getEgress(10n)).fallbackBroadcast?.nativeId).toBe(
        BigInt(FALLBACK_BROADCAST_ID + 1),
      );
    });

    it.each([
      ['amount', { amount: '1' }],
      ['destination address', { destinationAddress: REFUND_ADDRESS }],
      ['asset', { asset: { __kind: 'Usdc' } }],
    ] as const)('does nothing if the %s does not match', async (_, args) => {
      await createSwapRequestWithEgress({ nativeId: 1n, egressNativeId: 10n });

      await runHandler(buildEvent(args));

      expect((await getEgress(10n)).fallbackBroadcastId).toBeNull();
      expect(
        await prisma.broadcast.count({ where: { nativeId: BigInt(FALLBACK_BROADCAST_ID) } }),
      ).toBe(0);
    });

    it('ignores egresses that were never broadcast', async () => {
      await createSwapRequestWithEgress({ nativeId: 1n, egressNativeId: 10n });
      await prisma.egress.update({
        where: { nativeId_chain: { nativeId: 10n, chain: 'Ethereum' } },
        data: { broadcastId: null },
      });

      await runHandler();

      expect((await getEgress(10n)).fallbackBroadcastId).toBeNull();
    });
  });
});
