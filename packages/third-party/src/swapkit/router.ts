import { FastifyPluginAsync } from 'fastify';
import { toServiceError } from './api.js';
import { getSwapkitQuote } from './quote.js';
import { getSwapkitStatus } from './status.js';
import { requestSwapkitSwap, submitSwapkitTx } from './swap.js';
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

  app.post<{ Params: { id: string } }>(
    '/swap/:id/tx',
    { preHandler: maintenanceMode },
    async (req) => submitSwapkitTx(req.params.id, req.body),
  );

  app.get<{ Params: { id: string } }>('/status/:id', async (req) =>
    getSwapkitStatus(req.params.id),
  );
};

export default router;
