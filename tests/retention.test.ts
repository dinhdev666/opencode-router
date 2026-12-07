import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { DEFAULT_LOG_RETENTION_DAYS, seedDefaults } from '../src/core/seed.js';
import {
  msUntilNextLocalMidnight,
  startRetentionSweeper,
  sweepRetention,
} from '../src/core/retention.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { EventBus } from '../src/core/events.js';
import { MAX_LOG_USER_AGENT_CHARS, recordRequestLog } from '../src/gateway/logging.js';
import type { RequestLogRow } from '../src/types.js';
import { testConfig } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;

let dataDir: string;
let handle: DbHandle;
let repo: Repo;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'okr-retention-'));
  handle = openDatabase(testConfig(dataDir));
  repo = new Repo(handle.db);
});

afterEach(() => {
  vi.useRealTimers();
  handle.db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function logRow(id: string, ts: number): RequestLogRow {
  return {
    id,
    ts,
    keyId: null,
    keyName: null,
    providerId: null,
    providerName: null,
    model: 'a/model',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 1,
    ttfbMs: 1,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: null,
    userAgent: null,
  };
}

function ctx(): AppContext {
  return { repo } as unknown as AppContext;
}

describe('minimal logging defaults', () => {
  function seedCtx(): AppContext {
    return { repo, config: { defaultDashboardPassword: '123456' } } as unknown as AppContext;
  }

  it('seeds the three-day default on a fresh database', () => {
    seedDefaults(seedCtx());
    expect(DEFAULT_LOG_RETENTION_DAYS).toBe('3');
    expect(repo.getSetting('log_retention_days')).toBe('3');
  });

  it('lowers the legacy shipped default to three days exactly once', () => {
    repo.setSetting('log_retention_days', '30');

    seedDefaults(seedCtx());

    expect(repo.getSetting('log_retention_days')).toBe('3');
    expect(repo.listAudit(5).filter((row) => row.action === 'settings.log_retention.default')).toHaveLength(1);
    // A later boot must not re-audit or touch the value again.
    seedDefaults(seedCtx());
    expect(repo.listAudit(5).filter((row) => row.action === 'settings.log_retention.default')).toHaveLength(1);
  });

  it('leaves an explicit retention choice alone', () => {
    repo.setSetting('log_retention_days', '14');
    seedDefaults(seedCtx());
    expect(repo.getSetting('log_retention_days')).toBe('14');
  });

  it('keeps three days of request logs out of the box', () => {
    repo.insertLog(logRow('four-days-old', Date.now() - 4 * DAY));
    repo.insertLog(logRow('today', Date.now()));

    expect(sweepRetention(ctx())).toBe(1);

    expect(repo.getLog('four-days-old')).toBeNull();
    expect(repo.getLog('today')).not.toBeNull();
  });

  it('truncates a client User-Agent to the stored maximum', () => {
    const events = new EventBus();
    const logCtx = { repo, events, logger: { warn: () => {} } } as unknown as AppContext;

    recordRequestLog(logCtx, {
      requestId: 'ua-row',
      startedAt: Date.now(),
      key: null,
      model: 'a/model',
      surface: 'chat',
      stream: false,
      status: 200,
      ok: true,
      errorCode: null,
      errorMessage: null,
      ttfbMs: 1,
      attempts: 1,
      clientIp: '127.0.0.1',
      userAgent: 'Mozilla/5.0 '.repeat(500),
    });

    expect(MAX_LOG_USER_AGENT_CHARS).toBe(120);
    expect(repo.getLog('ua-row')?.userAgent).toHaveLength(MAX_LOG_USER_AGENT_CHARS);
  });
});

describe('msUntilNextLocalMidnight', () => {
  it('measures the local gap to 00:00', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 1, 12, 0, 0).getTime())).toBe(12 * 60 * 60 * 1000);
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 1, 23, 59, 59, 500).getTime())).toBe(500);
    // Exactly at midnight the next occurrence is a full day away, never 0.
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 2, 0, 0, 0).getTime())).toBe(DAY);
  });
});

describe('retention sweeper', () => {
  it('does not sweep before the first local midnight and then repeats daily', () => {
    vi.useFakeTimers();
    const start = new Date(2026, 2, 1, 12, 0, 0).getTime();
    vi.setSystemTime(start);
    // Default `log_retention_days` (3): a five-day-old row is stale, a fresh one is not.
    repo.insertLog(logRow('stale', start - 5 * DAY));
    repo.insertLog(logRow('fresh', start));
    const sweeps: number[] = [];

    const stop = startRetentionSweeper(ctx(), { onSweep: (removed) => sweeps.push(removed) });

    vi.advanceTimersByTime(11 * 60 * 60 * 1000);
    expect(sweeps).toEqual([]);
    expect(repo.getLog('stale')).not.toBeNull();

    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(sweeps).toEqual([1]);
    expect(repo.getLog('stale')).toBeNull();
    expect(repo.getLog('fresh')).not.toBeNull();

    // The schedule re-arms itself for the following midnight.
    repo.insertLog(logRow('stale-2', start + 25 * 60 * 60 * 1000 - 5 * DAY));
    vi.advanceTimersByTime(DAY);
    expect(sweeps).toEqual([1, 1]);
    expect(repo.getLog('stale-2')).toBeNull();

    stop();
  });

  it('stops sweeping once the returned stop function ran', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 1, 12, 0, 0).getTime());
    repo.insertLog(logRow('stale', Date.now() - 5 * DAY));
    const sweeps: number[] = [];

    const stop = startRetentionSweeper(ctx(), { onSweep: (removed) => sweeps.push(removed) });
    stop();
    vi.advanceTimersByTime(2 * DAY);

    expect(sweeps).toEqual([]);
    expect(repo.getLog('stale')).not.toBeNull();
  });

  it('honours a raised retention setting', () => {
    vi.useFakeTimers();
    const start = new Date(2026, 2, 1, 12, 0, 0).getTime();
    vi.setSystemTime(start);
    repo.setSetting('log_retention_days', '30');
    repo.insertLog(logRow('week-old', start - 7 * DAY));

    startRetentionSweeper(ctx());
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);

    expect(repo.getLog('week-old')).not.toBeNull();
  });
});

describe('sweepRetention', () => {
  it('never throws when the repository fails, and reports the failure', () => {
    const warn = vi.fn();
    const broken = {
      repo: {
        getInt: () => 3,
        deleteAuditBefore: () => 0,
        deleteLogsBefore: () => {
          throw new Error('disk full');
        },
      },
      logger: { warn },
    } as unknown as AppContext;

    expect(sweepRetention(broken)).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
