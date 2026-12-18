import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.THIRD_PARTY_DATABASE_URL =
    'postgresql://postgres:postgres@localhost:5432/swap?schema=third_party';
  process.env.NODE_ENV = 'test';
  process.env.THIRD_PARTY_RATE_LIMIT_PER_MINUTE = '5';
});

const prismaMock = vi.hoisted(() => ({ $queryRaw: vi.fn() }));

vi.mock('../prisma.js', () => ({ default: prismaMock }));
vi.mock('../utils/exit.js', () => ({ handleExit: vi.fn() }));

const CLIENT_IP = '9.9.9.9';

const loadApp = async (network = 'mainnet') => {
  vi.stubEnv('CHAINFLIP_NETWORK', network);
  const { app } = await import('../server.js');
  await app.ready();
  return app.server;
};

describe('third-party server', () => {
  beforeEach(() => {
    vi.resetModules();
    prismaMock.$queryRaw.mockReset();
    prismaMock.$queryRaw.mockResolvedValue([{ ip: '1.2.3.4' }]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('responds to healthchecks', async () => {
    const res = await request(await loadApp()).get('/healthcheck');

    expect(res.status).toBe(200);
    expect(res.text).toBe('OK');
  });

  it('logs the client details with each completed request', async () => {
    const server = await loadApp();
    const { default: logger } = await import('../logger.js');
    const info = vi.spyOn(logger, 'info');

    const res = await request(server)
      .post('/third-party/unknown')
      .set('cf-connecting-ip', CLIENT_IP)
      .set('cf-ipcountry', 'T1')
      .set('user-agent', 'curl/7.88.1')
      .send({ a: 1 });

    expect(res.status).toBe(404);
    expect(info).toHaveBeenCalledWith('request completed', {
      reqId: res.headers['x-request-id'],
      method: 'POST',
      url: '/third-party/unknown',
      statusCode: 404,
      durationMs: expect.any(Number),
      ip: CLIENT_IP,
      country: 'T1',
      userAgent: 'curl/7.88.1',
      contentLength: '7',
    });
  });

  it('does not log a spoofable forwarded IP on mainnet', async () => {
    const server = await loadApp();
    const { default: logger } = await import('../logger.js');
    const info = vi.spyOn(logger, 'info');

    await request(server).get('/healthcheck').set('x-forwarded-for', CLIENT_IP);

    expect(info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ url: '/healthcheck', ip: undefined }),
    );
  });

  describe('on mainnet', () => {
    it('returns 404 for unknown routes', async () => {
      const res = await request(await loadApp())
        .get('/third-party/unknown')
        .set('cf-connecting-ip', CLIENT_IP);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'resource not found' });
    });

    it('blocks blacklisted IPs', async () => {
      const res = await request(await loadApp())
        .post('/third-party/swapkit/swap')
        .set('cf-connecting-ip', '1.2.3.4');

      expect(res.status).toBe(429);
    });

    it('keeps blocking blacklisted IPs when a refresh fails', async () => {
      vi.useFakeTimers();
      const app = await loadApp();
      prismaMock.$queryRaw.mockRejectedValue(new Error('connection lost'));

      await vi.advanceTimersByTimeAsync(60_000);
      const res = await request(app)
        .post('/third-party/swapkit/swap')
        .set('cf-connecting-ip', '1.2.3.4');

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      expect(res.status).toBe(429);
    });

    it('rate limits per IP', async () => {
      const app = await loadApp();

      const responses = [];
      for (let i = 0; i < 6; i += 1) {
        responses.push(
          await request(app)
            .get('/third-party/swapkit/status/123')
            .set('cf-connecting-ip', '5.6.7.8'),
        );
      }

      expect(responses.map((res) => res.status)).toEqual([404, 404, 404, 404, 404, 429]);
      expect(responses.at(-1)!.headers['retry-after']).toBe('60');
    });

    it('rate limits by socket address in development, where no proxy sets the client IP', async () => {
      vi.stubEnv('NODE_ENV', 'development');

      const res = await request(await loadApp()).get('/third-party/swapkit/status/123');

      expect(res.status).toBe(404);
    });

    it('rejects requests without a client IP', async () => {
      const res = await request(await loadApp()).post('/third-party/swapkit/swap');

      expect(res.status).toBe(400);
    });

    it('ignores x-forwarded-for, which clients could spoof', async () => {
      const res = await request(await loadApp())
        .post('/third-party/swapkit/swap')
        .set('x-forwarded-for', CLIENT_IP);

      expect(res.status).toBe(400);
    });

    it('rejects malformed JSON', async () => {
      const res = await request(await loadApp())
        .post('/third-party/swapkit/swap')
        .set('cf-connecting-ip', CLIENT_IP)
        .set('content-type', 'application/json')
        .send('{bad');

      expect(res.status).toBe(400);
    });

    describe('in maintenance mode', () => {
      beforeEach(() => {
        vi.stubEnv('THIRD_PARTY_MAINTENANCE_MODE', 'true');
      });

      it.each([
        ['post', '/third-party/swapkit/quote'],
        ['post', '/third-party/swapkit/swap'],
      ] as const)('%s %s is unavailable', async (method, path) => {
        const res = await request(await loadApp())
          [method](path)
          .set('cf-connecting-ip', CLIENT_IP);

        expect(res.status).toBe(503);
        expect(res.body).toEqual({
          message: 'Third-party swaps are currently unavailable due to maintenance',
        });
      });

      it('keeps serving swap status', async () => {
        const res = await request(await loadApp())
          .get('/third-party/swapkit/status/123')
          .set('cf-connecting-ip', CLIENT_IP);

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ message: 'swap request not found' });
      });
    });
  });

  describe('on backspin', () => {
    it('serves the routes', async () => {
      const res = await request(await loadApp('backspin'))
        .get('/third-party/swapkit/status/123')
        .set('cf-connecting-ip', CLIENT_IP);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'swap request not found' });
    });

    it('uses the client IP forwarded by traefik, as there is no cloudflare', async () => {
      const res = await request(await loadApp('backspin'))
        .get('/third-party/swapkit/status/123')
        .set('x-forwarded-for', `${CLIENT_IP}, 10.0.0.1`);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'swap request not found' });
    });

    it('blocks blacklisted forwarded IPs', async () => {
      const res = await request(await loadApp('backspin'))
        .post('/third-party/swapkit/swap')
        .set('x-forwarded-for', '1.2.3.4');

      expect(res.status).toBe(429);
    });
  });

  describe.each(['sisyphos', 'perseverance'])('on %s', (network) => {
    it.each([
      ['post', '/third-party/swapkit/quote'],
      ['post', '/third-party/swapkit/swap'],
      ['get', '/third-party/swapkit/status/123'],
    ] as const)('%s %s is disabled', async (method, path) => {
      const res = await request(await loadApp(network))
        [method](path)
        .set('cf-connecting-ip', CLIENT_IP);

      expect(res.status).toBe(404);
    });

    it('still responds to healthchecks', async () => {
      const res = await request(await loadApp(network)).get('/healthcheck');

      expect(res.status).toBe(200);
    });
  });
});
