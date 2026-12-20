import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

const apps: AdminTestApp[] = [];

async function buildApp(): Promise<AdminTestApp> {
  const app = await createAdminApp({ prefix: 'okr-audit-export-' });
  apps.push(app);
  return app;
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

describe('audit filtering and export (F-03)', () => {
  it('filters by action prefix/actor and paginates with total metadata', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.audit('session:a', 'provider.create', 'p1', 'one');
    app.repo.audit('session:a', 'provider.update', 'p2', 'two');
    app.repo.audit('session:b', 'key.create', 'k1', 'three');

    const filtered = await app.json<{ items: Array<{ action: string }>; total: number }>(
      'GET',
      '/admin/api/audit?action=provider.&limit=1&offset=1',
      undefined,
      cookie,
    );
    expect(filtered.total).toBe(2);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.action.startsWith('provider.')).toBe(true);

    const actor = await app.json<{ items: Array<{ actor: string }>; total: number }>(
      'GET',
      '/admin/api/audit?actor=session:b',
      undefined,
      cookie,
    );
    expect(actor.total).toBe(1);
    expect(actor.items[0]!.actor).toBe('session:b');

    const repeated = await app.request('GET', '/admin/api/audit?limit=1&limit=2', undefined, cookie);
    expect(repeated.statusCode).toBe(400);
    const badLimit = await app.request('GET', '/admin/api/audit?limit=abc', undefined, cookie);
    expect(badLimit.statusCode).toBe(400);
  });

  it('exports filtered JSON and CSV with formula escaping and an audit record', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.audit('session:a', 'provider.create', 'p1', '=SUM(A1:A2)');
    app.repo.audit('session:b', 'key.create', 'k1', 'other');

    const csv = await app.request('GET', '/admin/api/audit/export?format=csv&action=provider.', undefined, cookie);
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toContain('opencode-router-audit-');
    expect(csv.body).toContain("'=SUM(A1:A2)");
    expect(csv.body).not.toContain('key.create');

    const json = await app.json<{ items: Array<{ action: string }>; total: number; count: number }>(
      'GET',
      '/admin/api/audit/export?format=json&actor=session:b',
      undefined,
      cookie,
    );
    expect(json.total).toBe(1);
    expect(json.count).toBe(1);
    expect(json.items[0]!.action).toBe('key.create');

    const badFormat = await app.request('GET', '/admin/api/audit/export?format=xml', undefined, cookie);
    expect(badFormat.statusCode).toBe(400);
    expect(app.repo.listAudit(20).some((row) => row.action === 'audit.export')).toBe(true);
  });
});
