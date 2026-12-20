/**
 * B-16: the root error handler is registered before `/health` and `/metrics`, and
 * unexpected 5xx failures on those root routes are masked with the generic
 * `internal_error` envelope instead of Fastify's default raw driver message.
 */
import { describe, expect, it } from 'vitest';
import { createShellServer } from '../support/admin-app.js';

describe('B-16 root error masking', () => {
  it('masks throwing repositories on /health and /metrics without leaking SQLite detail', async () => {
    const fixture = await createShellServer({
      prefix: 'okr-b16-root-',
      shell: '<!doctype html><html><body>shell</body></html>',
    });
    try {
      const originalListProviders = fixture.ctx.repo.listProviders;
      fixture.ctx.repo.listProviders = () => {
        throw new Error('sqlite: disk I/O error at /data/secret.db');
      };
      const health = await fixture.server.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(500);
      expect(JSON.parse(health.body)).toEqual({
        error: { message: 'Internal server error', code: 'internal_error' },
      });
      expect(health.body).not.toContain('sqlite');
      expect(health.body).not.toContain('secret.db');
      fixture.ctx.repo.listProviders = originalListProviders;

      fixture.ctx.config.metricsToken = 'metrics-secret-token';
      const originalStatsOverview = fixture.ctx.repo.statsOverview;
      fixture.ctx.repo.statsOverview = () => {
        throw new Error('SQLITE_BUSY: database is locked at /data/secret.db');
      };
      const metrics = await fixture.server.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: 'Bearer metrics-secret-token' },
      });
      expect(metrics.statusCode).toBe(500);
      expect(JSON.parse(metrics.body)).toEqual({
        error: { message: 'Internal server error', code: 'internal_error' },
      });
      expect(metrics.body).not.toContain('SQLITE');
      expect(metrics.body).not.toContain('secret.db');
      fixture.ctx.repo.statsOverview = originalStatsOverview;

      // The handler still works normally once the repository recovers.
      const recovered = await fixture.server.inject({ method: 'GET', url: '/health' });
      expect(recovered.statusCode).toBe(200);
      expect(JSON.parse(recovered.body).status).toBe('ok');
    } finally {
      await fixture.close();
    }
  });
});
