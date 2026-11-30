import { FastifyPluginAsync } from 'fastify';
import { toServiceError } from './api.js';
import { getSwapkitQuote } from './quote.js';
import { requestSwapkitSwap } from './swap.js';
import { maintenanceMode } from '../middlewares/maintenanceMode.js';

const router: FastifyPluginAsync = async (app) => {
  app.post('/quote', { preHandler: maintenanceMode }, async (req) => {
    try {
      return await getSwapkitQuote(req.body);
    } catch (error) {
      throw toServiceError(error);
    }
  });

  app.post('/swap', { preHandler: maintenanceMode }, async (req) => requestSwapkitSwap(req.body));

  // placeholder until the status integration lands
  app.get('/status/:id', async () => 'ok');
};

export default router;
