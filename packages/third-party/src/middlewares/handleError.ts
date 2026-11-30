import { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import logger, { inspectError } from '../logger.js';
import ServiceError from '../utils/ServiceError.js';

const isClientError = (error: FastifyError) =>
  error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500;

export const handleError = (
  error: FastifyError | ServiceError,
  _req: FastifyRequest,
  reply: FastifyReply,
) => {
  if (error instanceof ServiceError) {
    logger.info('received error', { error: inspectError(error) });
    return reply.status(error.code).send(error.toJSON());
  }

  if (isClientError(error)) {
    return reply
      .status(error.statusCode!)
      .send({ error: 'invalidRequest', message: 'invalid request body' });
  }

  logger.error('unknown error occurred', { error: inspectError(error) });
  return reply.status(500).send({ message: 'unknown error' });
};
