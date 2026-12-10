import { type FastifyRequest } from 'fastify';
import env from '../env.js';

const firstForwardedIp = (req: FastifyRequest) => {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(',')[0]?.trim() || undefined;
};

export const getClientIp = (req: FastifyRequest) => {
  const ip = req.headers['cf-connecting-ip'];
  if (typeof ip === 'string') return ip;
  if (env.NODE_ENV === 'development') return req.ip;

  // backspin is only reachable over the VPN, through traefik without cloudflare, so the forwarded
  // header is trusted there. never on public networks, where clients could spoof it
  if (env.CHAINFLIP_NETWORK === 'backspin') return firstForwardedIp(req) ?? req.ip;
  return undefined;
};
