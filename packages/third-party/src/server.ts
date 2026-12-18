import cors from '@fastify/cors';
import { randomUUID } from 'crypto';
import fastify from 'fastify';
import env from './env.js';
import logger from './logger.js';
import { handleError } from './middlewares/handleError.js';
import { createIpBlacklist } from './middlewares/ipBlacklist.js';
import { createRateLimit } from './middlewares/rateLimit.js';
import router from './router.js';
import { getClientIp } from './utils/clientIp.js';
import ServiceError from './utils/ServiceError.js';

const app = fastify({
  logger: false,
  genReqId: () => randomUUID(),
  requestIdHeader: false,
  bodyLimit: 100 * 1024,
  routerOptions: { ignoreTrailingSlash: true },
});

app.register(cors, {
  origin:
    env.THIRD_PARTY_ALLOWED_ORIGINS.size === 0
      ? true
      : (origin, cb) =>
          cb(null, !origin || env.THIRD_PARTY_ALLOWED_ORIGINS.has(origin.toLowerCase())),
  exposedHeaders: ['x-request-id'],
});

app.addHook('onRequest', async (req, reply) => {
  reply.header('x-request-id', req.id);
});

const headerValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value.join(', ') : value;

app.addHook('onResponse', async (req, reply) => {
  logger.info('request completed', {
    reqId: req.id,
    method: req.method,
    url: req.url,
    statusCode: reply.statusCode,
    durationMs: Math.round(reply.elapsedTime),
    // client details to tie abusive requests to their origin (cloudflare reports tor as "T1")
    ip: getClientIp(req),
    country: headerValue(req.headers['cf-ipcountry']),
    userAgent: headerValue(req.headers['user-agent']),
    contentLength: headerValue(req.headers['content-length']),
  });
});

app.setErrorHandler(handleError);

app.setNotFoundHandler(() => {
  throw ServiceError.notFound();
});

app.get('/healthcheck', async () => 'OK');

// third-party providers only route real mainnet funds, so public test networks don't serve these
// routes. backspin is internal and serves them for frontend QA (still with real mainnet funds)
const ROUTED_NETWORKS = new Set<typeof env.CHAINFLIP_NETWORK>(['mainnet', 'backspin']);

if (ROUTED_NETWORKS.has(env.CHAINFLIP_NETWORK)) {
  app.register(
    async (thirdParty) => {
      thirdParty.addHook('onRequest', createIpBlacklist());
      thirdParty.addHook('onRequest', createRateLimit(env.THIRD_PARTY_RATE_LIMIT_PER_MINUTE));
      await thirdParty.register(router);
    },
    { prefix: '/third-party' },
  );
}

export { app };
