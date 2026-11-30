import { FastifyPluginAsync } from 'fastify';
import swapkitRouter from './swapkit/router.js';

const router: FastifyPluginAsync = async (app) => {
  await app.register(swapkitRouter, { prefix: '/swapkit' });
};

export default router;
