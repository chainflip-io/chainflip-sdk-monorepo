import { setTimeout as sleep } from 'timers/promises';
import logger, { inspectError } from '../logger.js';
import prisma from '../prisma.js';
import { DEPOSIT_GRACE_MS, MAX_TRACKING_MS, trackedRequestsWhere } from './tracker.js';

const CLEANUP_INTERVAL_MS = 30 * 60_000; // every 30 minutes

// deletes a request once the tracker has stopped polling it. a submitted tx is tracked by createdAt
// rather than expiresAt, since a wallet request expires long before a slow transaction can land
export const cleanUpSwapRequests = async (now = Date.now()) => {
  const { count: deleted } = await prisma.thirdPartySwapRequest.deleteMany({
    where: {
      provider: 'SWAPKIT',
      swap: { is: null },
      OR: [
        { srcTxHash: null, expiresAt: { lt: new Date(now - DEPOSIT_GRACE_MS) } },
        { srcTxHash: { not: null }, createdAt: { lt: new Date(now - MAX_TRACKING_MS) } },
      ],
    },
  });

  const currentlyTracking = await prisma.thirdPartySwapRequest.count({
    where: trackedRequestsWhere(now),
  });

  logger.info('cleaned up swap requests that never became swaps', { deleted, currentlyTracking });
  return { deleted, currentlyTracking };
};

export const startSwapRequestCleanup = () => {
  const controller = new AbortController();

  const run = (async () => {
    while (!controller.signal.aborted) {
      try {
        await cleanUpSwapRequests();
      } catch (error) {
        logger.error('failed to delete unconverted swap requests', { error: inspectError(error) });
      }
      await sleep(CLEANUP_INTERVAL_MS, undefined, { signal: controller.signal }).catch(
        () => undefined,
      );
    }
  })();

  return async () => {
    controller.abort();
    await run;
  };
};
