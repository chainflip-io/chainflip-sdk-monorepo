import { onRequestAsyncHookHandler } from 'fastify';
import logger from '../logger.js';
import prisma from '../prisma.js';
import { getClientIp } from '../utils/clientIp.js';
import { handleExit } from '../utils/exit.js';
import ServiceError from '../utils/ServiceError.js';

const CACHE_TTL_MS = 60_000;

export const createIpBlacklist = (): onRequestAsyncHookHandler => {
  let ips = new Set<string>();
  let timeout: NodeJS.Timeout;

  const refreshIps = () =>
    prisma.$queryRaw<{ ip: string }[]>`SELECT "ip" FROM "private"."BlacklistedIp"`
      .then((rows) => {
        ips = new Set(rows.map((r) => r.ip));
      })
      .catch((error: unknown) => {
        logger.error('failed to refresh IP blacklist cache', { error });
      })
      .finally(() => {
        timeout = setTimeout(refreshIps, CACHE_TTL_MS).unref();
      });

  const initialLoad = refreshIps();

  handleExit(() => {
    clearTimeout(timeout);
  });

  return async (req) => {
    const ip = getClientIp(req);
    if (!ip) return;

    await initialLoad;

    if (ips.has(ip)) {
      logger.info('blocked request from blacklisted IP', { ip });
      throw ServiceError.tooManyRequests();
    }
  };
};
