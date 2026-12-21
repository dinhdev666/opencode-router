import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/db/index.js';
import { Repo } from '../../src/db/repos.js';
import { createTestDb, testConfig } from '../helpers.js';
import { makeAttempt, makeLog } from '../support/fixtures.js';

describe('BUG-08 retention preserves in-flight attempts', () => {
  it('does not delete recent attempts whose parent log has not been written yet', () => {
    const db = createTestDb('okr-retention-');
    try {
      const now = Date.now();
      db.repo.insertAttempt(makeAttempt({ id: 'inflight-a1', requestId: 'inflight', ts: now }));
      db.repo.insertAttempt(makeAttempt({ id: 'old-orphan', requestId: 'gone', ts: now - 10 * 86_400_000 }));

      db.repo.deleteLogsBefore(now - 3 * 86_400_000);

      expect(db.repo.listAttempts('inflight')).toHaveLength(1);
      expect(db.repo.listAttempts('gone')).toHaveLength(0);
    } finally {
      db.cleanup();
    }
  });

  it('clearLogs removes attempts of cleared logs but keeps attempts for in-flight requests', () => {
    const db = createTestDb('okr-clearlogs-');
    try {
      db.repo.insertLog(makeLog({ id: 'done' }));
      db.repo.insertAttempt(makeAttempt({ id: 'done-a1', requestId: 'done' }));
      db.repo.insertAttempt(makeAttempt({ id: 'inflight-a1', requestId: 'inflight' }));

      expect(db.repo.clearLogs()).toBe(1);

      expect(db.repo.listAttempts('done')).toHaveLength(0);
      expect(db.repo.listAttempts('inflight')).toHaveLength(1);
    } finally {
      db.cleanup();
    }
  });
});

describe('BUG-25 signing secret file creation', () => {
  it('tightens permissions of an existing empty secret file before using a new secret', () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-secret-'));
    try {
      const file = join(dir, '.secret');
      writeFileSync(file, '', { mode: 0o644 });
      chmodSync(file, 0o644);
      const handle = openDatabase(testConfig(dir));
      try {
        expect(handle.secret).toMatch(/^[0-9a-f]{64}$/);
        expect(readFileSync(file, 'utf8').trim()).toBe(handle.secret);
        if (process.platform !== 'win32') {
          expect(statSync(file).mode & 0o777).toBe(0o600);
        }
      } finally {
        handle.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('BUG-26 recordProviderSuccess reports only real health transitions', () => {
  it('returns true on the first recovery and false on a subsequent already-healthy success', () => {
    const db = createTestDb('okr-transition-');
    try {
      db.repo.createProvider({ id: 'p', name: 'p', baseUrl: 'https://p.example.com/v1', apiKey: 'k' });
      db.repo.recordProviderFailure('p', null, 'down', 0);
      expect(db.repo.recordProviderSuccess('p', 10)).toBe(true);
      expect(db.repo.recordProviderSuccess('p', 10)).toBe(false);
    } finally {
      db.cleanup();
    }
  });
});

describe('BUG-34 model JSON column shape validation', () => {
  it('salvages corrupt capabilities/reasoning JSON instead of returning null shapes', () => {
    const db = createTestDb('okr-model-shape-');
    try {
      db.repo.upsertModel({
        id: 'm',
        name: 'M',
        capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
        reasoning: { supported: true, efforts: ['low', 'high'], defaultEffort: 'high' },
      });
      db.handle.db
        .prepare('UPDATE models SET capabilities = ?, reasoning = ? WHERE id = ?')
        .run('null', '{"supported":true,"efforts":null}', 'm');
      const row = db.repo.getModel('m');
      expect(row).not.toBeNull();
      expect(row!.capabilities).toEqual({
        tools: true,
        input: ['text'],
        output: ['text'],
        temperature: true,
      });
      expect(row!.reasoning).toEqual({ supported: false, efforts: [], defaultEffort: null });
    } finally {
      db.cleanup();
    }
  });
});

describe('FEAT-01 archived log rollups keep long-window stats', () => {
  it('serves stats from archived rows after raw retention deletes them', () => {
    const db = createTestDb('okr-archive-');
    try {
      const oldTs = Date.now() - 10 * 86_400_000;
      db.repo.insertLog(makeLog({ id: 'archived-1', ts: oldTs, totalTokens: 17 }));
      db.repo.archiveLogsBefore(Date.now() - 3 * 86_400_000);
      db.repo.deleteLogsBefore(Date.now() - 3 * 86_400_000);
      expect(db.repo.getLog('archived-1')).toBeNull();
      const stats = db.repo.statsOverview(30 * 86_400_000, 21_600_000, 0);
      expect(stats.totals.requests).toBe(1);
      expect(stats.totals.tokensTotal).toBe(17);
    } finally {
      db.cleanup();
    }
  });
});

describe('FEAT-13 log search without the optional FTS5 module', () => {
  it('falls back to LIKE when the FTS table is absent (Linux builds may lack fts5)', () => {
    const db = createTestDb('okr-no-fts-');
    try {
      db.repo.insertLog(makeLog({ id: 'no-fts-1', model: 'fallback-model' }));
      db.handle.db.exec(`
        DROP TRIGGER IF EXISTS request_logs_fts_insert;
        DROP TRIGGER IF EXISTS request_logs_fts_delete;
        DROP TRIGGER IF EXISTS request_logs_fts_update;
        DROP TABLE IF EXISTS request_logs_fts;
      `);
      const fallback = new Repo(db.handle.db);
      expect(fallback.listLogs({ search: 'fallback' }).total).toBe(1);
    } finally {
      db.cleanup();
    }
  });
});
