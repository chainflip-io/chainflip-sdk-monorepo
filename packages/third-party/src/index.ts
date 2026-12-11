import env from './env.js';
import logger from './logger.js';
import prisma from './prisma.js';
import { app } from './server.js';
import { startSwapRequestCleanup } from './swapkit/cleanup.js';
import { startSwapkitTracker } from './swapkit/tracker.js';
import { handleExit } from './utils/exit.js';

// fastify binds to localhost by default, which isn't reachable from outside the pod
const address = await app.listen({ port: env.THIRD_PARTY_APP_PORT, host: '0.0.0.0' });

logger.info(`third-party server listening on ${env.THIRD_PARTY_APP_PORT}`, { address });

const stopTracker = env.THIRD_PARTY_START_SWAPKIT_TRACKER ? startSwapkitTracker() : undefined;
const stopCleanup = env.THIRD_PARTY_START_SWAPKIT_TRACKER ? startSwapRequestCleanup() : undefined;

handleExit(async () => {
  await Promise.all([stopTracker?.(), stopCleanup?.()]);
  await app.close();
  await prisma.$disconnect();
});
