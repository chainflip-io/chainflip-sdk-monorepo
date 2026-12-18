import { Server } from 'http';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { environment, mockRpcResponse } from '@/shared/tests/fixtures.js';
import prisma from '../../../../client.js';
import app from '../../../../server.js';

const timestamp = new Date('2026-11-21T10:00:00Z');

const createCompletedEvmSwap = async ({ refund = false } = {}) => {
  const broadcast = await prisma.broadcast.create({
    data: {
      nativeId: 299635n,
      chain: 'Ethereum',
      requestedAt: timestamp,
      requestedBlockIndex: '15788278-353',
      succeededAt: timestamp,
      succeededBlockIndex: '15788292-425',
      transactionRef: '0x1234',
    },
  });

  const egress = {
    create: {
      nativeId: 267481n,
      chain: 'Ethereum' as const,
      amount: '892937405851014323',
      scheduledAt: timestamp,
      scheduledBlockIndex: '15788275-526',
      broadcastId: broadcast.id,
    },
  };

  return prisma.swapRequest.create({
    data: {
      nativeId: 2131636n,
      originType: 'VAULT',
      requestType: 'REGULAR',
      srcAsset: refund ? 'Eth' : 'Btc',
      destAsset: refund ? 'Btc' : 'Eth',
      swapInputAmount: '1000000',
      depositAmount: '1000000',
      destAddress: refund ? 'bc1qxyz' : `0xd8de${'0'.repeat(32)}20cb`,
      swapRequestedAt: timestamp,
      swapRequestedBlockIndex: '15788270-1',
      completedAt: timestamp,
      completedBlockIndex: '15788292-430',
      totalBrokerCommissionBps: 0,
      ...(refund ? { refundEgress: egress } : { egress }),
    },
    include: { egress: true, refundEgress: true },
  });
};

const addFallbackBroadcast = async (egressId: bigint) => {
  const fallback = await prisma.broadcast.create({
    data: {
      nativeId: 299636n,
      chain: 'Ethereum',
      requestedAt: timestamp,
      requestedBlockIndex: '15788292-423',
    },
  });
  await prisma.egress.update({
    where: { id: egressId },
    data: { fallbackBroadcastId: fallback.id },
  });
};

describe('evm transfer fallback', () => {
  let server: Server;

  beforeAll(async () => {
    mockRpcResponse({ data: environment() });
    server = app.listen(0);

    return () => {
      server.close();
    };
  });

  beforeEach(async () => {
    await prisma.$queryRaw`TRUNCATE TABLE "SwapRequest", "Egress", "Broadcast" CASCADE`;
  });

  it('reports COMPLETED when the batch broadcast succeeded and no fallback was requested', async () => {
    await createCompletedEvmSwap();

    const { body, status } = await request(server).get('/v2/swaps/2131636');

    expect(status).toBe(200);
    expect(body.state).toBe('COMPLETED');
  });

  it('reports FAILED when a fallback was requested for the swap egress', async () => {
    const swapRequest = await createCompletedEvmSwap();
    await addFallbackBroadcast(swapRequest.egress!.id);

    const { body, status } = await request(server).get('/v2/swaps/2131636');

    expect(status).toBe(200);
    expect(body.state).toBe('FAILED');
  });

  it('reports FAILED when a fallback was requested for the refund egress', async () => {
    const swapRequest = await createCompletedEvmSwap({ refund: true });
    await addFallbackBroadcast(swapRequest.refundEgress!.id);

    const { body, status } = await request(server).get('/v2/swaps/2131636');

    expect(status).toBe(200);
    expect(body.state).toBe('FAILED');
  });
});
