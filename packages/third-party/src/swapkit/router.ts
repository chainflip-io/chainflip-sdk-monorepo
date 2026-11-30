import { FastifyPluginAsync } from 'fastify';
import { toServiceError } from './api.js';
import { getSwapkitQuote } from './quote.js';
import { maintenanceMode } from '../middlewares/maintenanceMode.js';

const router: FastifyPluginAsync = async (app) => {
  app.post('/quote', { preHandler: maintenanceMode }, async (req) => {
    try {
      return await getSwapkitQuote(req.body);
    } catch (error) {
      throw toServiceError(error);
    }
  });

  // placeholders until the swap and status integrations land
  app.post('/swap', { preHandler: maintenanceMode }, async () => 'ok');

  app.get('/status/:id', async () => 'ok');
};

export default router;
