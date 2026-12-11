import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { EventBus } from '../src/core/events.js';
import type { AppContext } from '../src/core/context.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { METRICS_CONTENT_TYPE, METRICS_WINDOW_MS, renderPrometheusMetrics } from '../src/admin/metrics.js';
import type { RequestLogRow, Surface } from '../src/types.js';
import { testConfig } from './helpers.js';

interface Fixture {
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  cleanup(): void;
}

const fixtures: Fixture[] = [];

function buildFixture(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-metrics-'));
  const config: AppConfig = testConfig(dataDir);
  const handle = openDatabase(config);
  const repo = new Repo(handle.db);
  const ctx: AppContext = {
    config,
    db: handle,
    repo,
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now() - 5_000,
  };
  const fixture: Fixture = {
    ctx,
    repo,
    handle,
    cleanup(): void {
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  while (fixtures.length > 0) fixtures.pop()?.cleanup();
});

let sequence = 0;
function logRow(patch: Partial<RequestLogRow> & { surface?: Surface } = {}): RequestLogRow {
  sequence += 1;
  return {
    id: `log-${sequence}`,
    ts: Date.now(),
    keyId: null,
    keyName: null,
    providerId: null,
    providerName: null,
    model: 'test/model',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 12,
    ttfbMs: 4,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: '127.0.0.1',
    userAgent: 'vitest',
    ...patch,
  };
}

/** Parses the exposition into `name{labels}` → numeric value for assertions. */
function parse(text: string): Map<string, number> {
  const samples = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (line.length === 0 || line.startsWith('#')) continue;
    const space = line.lastIndexOf(' ');
    expect(space).toBeGreaterThan(0);
    samples.set(line.slice(0, space), Number(line.slice(space + 1)));
  }
  return samples;
}

describe('Prometheus metrics exposition', () => {
  it('uses the version 0.0.4 content type and always emits a trailing newline', () => {
    const { ctx } = buildFixture();
    const text = renderPrometheusMetrics(ctx);
    expect(METRICS_CONTENT_TYPE).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('\n\n');
  });

  it('reports process, registry and storage gauges on a fresh router', () => {
    const { ctx } = buildFixture();
    const samples = parse(renderPrometheusMetrics(ctx));
    expect(samples.get('opencode_router_up')).toBe(1);
    expect(samples.get('opencode_router_uptime_seconds')).toBeGreaterThanOrEqual(5);
    expect(samples.get('opencode_router_active_requests')).toBe(0);
    expect(samples.get('opencode_router_providers_total')).toBe(0);
    expect(samples.get('opencode_router_providers_enabled')).toBe(0);
    expect(samples.get('opencode_router_models_enabled')).toBe(0);
    expect(samples.get('opencode_router_keys_total')).toBe(0);
    expect(samples.get('opencode_router_storage_rows{table="request_logs"}')).toBe(0);
    // F02: a fresh router cannot serve traffic yet.
    expect(samples.get('opencode_router_gateway_ready')).toBe(0);
    expect(samples.get('opencode_router_providers_disabled')).toBe(0);
    // An empty window must never serialise NaN/Infinity into the payload.
    expect(renderPrometheusMetrics(ctx)).not.toMatch(/\b(NaN|Infinity)\b/);
  });

  it('F02: reports gateway readiness once a provider, a model and a key exist', () => {
    const { ctx, repo } = buildFixture();
    repo.createProvider({ id: 'p1', name: 'P1', baseUrl: 'https://p.example.com/v1', apiKey: 'k' });
    repo.upsertModel({ id: 'test/model', name: 'Test Model' });
    repo.createApiKey('k1');
    // An explicit clock also bypasses the O01 render cache, so both reads observe the state
    // written above rather than a memoized exposition from the same millisecond.
    const samples = parse(renderPrometheusMetrics(ctx, Date.now()));
    expect(samples.get('opencode_router_gateway_ready')).toBe(1);
    expect(samples.get('opencode_router_providers_disabled')).toBe(0);

    // Disabling the only provider removes readiness again, without touching the catalog.
    repo.updateProvider('p1', { enabled: false });
    const disabled = parse(renderPrometheusMetrics(ctx, Date.now() + 1));
    expect(disabled.get('opencode_router_gateway_ready')).toBe(0);
    expect(disabled.get('opencode_router_providers_disabled')).toBe(1);
  });

  it('aggregates requests, errors, statuses and tokens by surface inside the window', () => {
    const { ctx, repo } = buildFixture();
    repo.insertLog(logRow({ surface: 'chat', status: 200, ok: true }));
    repo.insertLog(logRow({ surface: 'chat', status: 500, ok: false, errorCode: 'upstream_unreachable' }));
    repo.insertLog(logRow({ surface: 'messages', status: 200, ok: true, inputTokens: 3, outputTokens: 2 }));
    // Outside the window: must not be counted.
    repo.insertLog(logRow({ surface: 'chat', ts: Date.now() - METRICS_WINDOW_MS - 60_000 }));

    const samples = parse(renderPrometheusMetrics(ctx));
    expect(samples.get('opencode_router_requests{surface="chat"}')).toBe(2);
    expect(samples.get('opencode_router_requests{surface="messages"}')).toBe(1);
    expect(samples.get('opencode_router_request_errors{surface="chat"}')).toBe(1);
    expect(samples.get('opencode_router_responses{status="200"}')).toBe(2);
    expect(samples.get('opencode_router_responses{status="500"}')).toBe(1);
    expect(samples.get('opencode_router_tokens{kind="input"}')).toBe(23);
    expect(samples.get('opencode_router_tokens{kind="output"}')).toBe(12);
    expect(samples.get('opencode_router_requests_last_60s')).toBe(3);
    expect(samples.get('opencode_router_storage_rows{table="request_logs"}')).toBe(4);
  });

  it('exposes provider health, cooldown and lifetime counters sorted by provider id', () => {
    const { ctx, repo } = buildFixture();
    repo.createProvider({ id: 'zeta', name: 'Zeta', baseUrl: 'https://zeta.example.com/v1', apiKey: 'k' });
    repo.createProvider({ id: 'alpha', name: 'Alpha', baseUrl: 'https://alpha.example.com/v1', apiKey: 'k' });
    repo.recordProviderSuccess('alpha', 40);
    repo.recordProviderFailure('alpha', 429, 'rate limited', 60_000);

    const text = renderPrometheusMetrics(ctx);
    const samples = parse(text);
    expect(samples.get('opencode_router_provider_health{name="Alpha",provider="alpha",status="cooldown"}')).toBe(1);
    expect(samples.get('opencode_router_provider_health{name="Alpha",provider="alpha",status="ok"}')).toBe(0);
    expect(samples.get('opencode_router_provider_health{name="Zeta",provider="zeta",status="unknown"}')).toBe(1);
    expect(samples.get('opencode_router_provider_success_total{name="Alpha",provider="alpha"}')).toBe(1);
    expect(samples.get('opencode_router_provider_failure_total{name="Alpha",provider="alpha"}')).toBe(1);
    expect(samples.get('opencode_router_provider_cooldown_seconds{name="Alpha",provider="alpha"}')).toBeGreaterThan(0);
    // Family series are ordered by provider id, never by insertion order.
    const healthLines = text.split('\n').filter((line) => line.startsWith('opencode_router_provider_health{'));
    expect(healthLines.slice(0, 4).every((line) => line.includes('provider="alpha"'))).toBe(true);
  });

  it('escapes quotes, backslashes and newlines in label values instead of corrupting the payload', () => {
    const { ctx, repo } = buildFixture();
    repo.createProvider({
      id: 'weird"provider\\',
      name: 'line\nbreak',
      baseUrl: 'https://weird.example.com/v1',
      apiKey: 'k',
    });
    const text = renderPrometheusMetrics(ctx);
    expect(text).toContain('provider="weird\\"provider\\\\"');
    expect(text).toContain('name="line\\nbreak"');
    // Every non-comment line still parses as `<metric>{labels} <value>`.
    expect(() => parse(text)).not.toThrow();
  });

  it('is deterministic for the same state and injected clock', () => {
    const { ctx, repo } = buildFixture();
    repo.createProvider({ id: 'p1', name: 'P1', baseUrl: 'https://p1.example.com/v1', apiKey: 'k' });
    repo.insertLog(logRow());
    const now = Date.now();
    expect(renderPrometheusMetrics(ctx, now)).toBe(renderPrometheusMetrics(ctx, now));
  });
});