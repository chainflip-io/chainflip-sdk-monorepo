import { type FastifyRequest } from 'fastify';
import env from '../env.js';

export const getClientIp = (req: FastifyRequest) => {
  const ip = req.headers['cf-connecting-ip'];
  if (typeof ip === 'string') return ip;
  return env.NODE_ENV === 'development' ? req.ip : undefined;
};
