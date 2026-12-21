import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EFFORT_LEVELS as SERVER_EFFORT_LEVELS } from '../../src/util/models.js';
import { EFFORT_LEVELS as WEB_EFFORT_LEVELS } from '../../web/src/lib/types.js';
import { finishAction, startAction } from '../../web/src/lib/action-busy.js';
import { keyEditPatch, keyStatus } from '../../web/src/lib/key-edit.js';
import { dateTimeLocalValue } from '../../web/src/lib/key-form.js';
import { optionsIncludingStored } from '../../web/src/lib/model-form.js';
import { isDesktopWidth, shouldTrapMobileDialog } from '../../web/src/lib/responsive.js';
import { parseSavedViews, renameSavedView, serializeSavedViews } from '../../web/src/lib/saved-views.js';
import {
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  MAX_SNAPSHOT_BYTES,
  parseSnapshot,
} from '../../web/src/lib/settings-transfer.js';
import type { ApiKey } from '../../web/src/lib/types.js';

function key(patch: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'k1',
    name: 'laptop',
    prefix: 'okr-1234',
    suffix: 'abcd',
    enabled: true,
    requestCount: 0,
    lastUsedAt: null,
    createdAt: 1,
    revokedAt: null,
    rateLimitRpm: 30,
    allowedModels: ['a/model'],
    expiresAt: Date.now() - 60_000,
    dailyRequestLimit: 0,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 0,
    ...patch,
  };
}

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: Date.now(),
    app: { name: 'OpenCode Router', version: '1.0.0' },
    settings: {},
    providers: [],
    models: [],
    apiKeys: [],
    ...overrides,
  };
}

describe('BUG-05 expired key edit policy', () => {
  it('omits an unchanged past expiry so a rename cannot reactivate the key', () => {
    const stored = key();
    const result = keyEditPatch(stored, {
      name: 'renamed',
      rateLimit: String(stored.rateLimitRpm),
      models: stored.allowedModels.join('\n'),
      expiresAt: dateTimeLocalValue(stored.expiresAt),
    });
    expect('patch' in result).toBe(true);
    if ('patch' in result) {
      expect(result.patch.name).toBe('renamed');
      expect('expiresAt' in result.patch).toBe(false);
      expect('rateLimitRpm' in result.patch).toBe(false);
      expect('allowedModels' in result.patch).toBe(false);
    }
  });

  it('allows explicitly clearing expiry, but rejects a new past expiry', () => {
    const stored = key({ expiresAt: Date.now() + 60_000 });
    const clear = keyEditPatch(stored, {
      name: stored.name,
      rateLimit: '',
      models: '',
      expiresAt: '',
    });
    expect('patch' in clear && clear.patch.expiresAt).toBe(null);
    const past = keyEditPatch(stored, {
      name: stored.name,
      rateLimit: '',
      models: '',
      expiresAt: '2020-01-01T00:00',
    });
    expect('errors' in past && past.errors.expiresAt).toBeTruthy();
  });

  it('reports expired before active in the status policy', () => {
    expect(keyStatus(key(), Date.now())).toBe('expired');
    expect(keyStatus(key({ expiresAt: null }), Date.now())).toBe('active');
    expect(keyStatus(key({ revokedAt: 1 }), Date.now())).toBe('revoked');
  });
});

describe('BUG-15 snapshot envelope validation', () => {
  it('rejects null arrays and an invalid exportedAt before render', () => {
    expect(parseSnapshot(snapshot({ providers: null })).ok).toBe(false);
    expect(parseSnapshot(snapshot({ models: null })).ok).toBe(false);
    expect(parseSnapshot(snapshot({ apiKeys: null })).ok).toBe(false);
    expect(parseSnapshot(snapshot({ exportedAt: 'garbage' })).ok).toBe(false);
    expect(parseSnapshot(snapshot({ settings: [] })).ok).toBe(false);
    expect(parseSnapshot(snapshot()).ok).toBe(true);
  });

  it('aligns the client file ceiling with the 16 MiB server import limit', () => {
    expect(MAX_SNAPSHOT_BYTES).toBe(16 * 1024 * 1024);
  });
});

describe('BUG-18 per-action busy ownership', () => {
  it('keeps independent rows/actions active until their own completion', () => {
    let active = new Set<string>();
    const a = startAction(active, 'test:a');
    expect(a).not.toBeNull();
    active = a!;
    const b = startAction(active, 'test:b');
    expect(b).not.toBeNull();
    active = b!;
    expect(startAction(active, 'test:b')).toBeNull();
    active = finishAction(active, 'test:a');
    expect(active.has('test:b')).toBe(true);
    expect(active.has('test:a')).toBe(false);
  });
});

describe('BUG-17 responsive dialog state', () => {
  it('does not trap a hidden mobile drawer at desktop widths', () => {
    expect(isDesktopWidth(1024)).toBe(true);
    expect(isDesktopWidth(1023)).toBe(false);
    expect(shouldTrapMobileDialog(true, true)).toBe(false);
    expect(shouldTrapMobileDialog(true, false)).toBe(true);
  });
});

describe('BUG-20 effort/modality parity', () => {
  it('mirrors the server effort ladder including none', () => {
    expect([...WEB_EFFORT_LEVELS]).toEqual([...SERVER_EFFORT_LEVELS]);
  });

  it('keeps stored unknown modalities visible in the editor options', () => {
    expect(optionsIncludingStored(['text', 'image'], ['text', 'file'])).toEqual([
      'text',
      'image',
      'file',
    ]);
  });
});

describe('BUG-04 dev proxy keeps the browser Host for CSRF', () => {
  it('does not set changeOrigin on either /admin proxy', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../web/vite.config.ts', import.meta.url)),
      'utf8',
    );
    const adminProxyLines = source.split('\n').filter((line) => line.includes("'/admin'"));
    expect(adminProxyLines.length).toBeGreaterThan(0);
    for (const line of adminProxyLines) expect(line).not.toContain('changeOrigin');
  });
});

describe('FEAT-14 saved-view import/export/rename', () => {
  it('round-trips sort metadata and renames without duplicating a name', () => {
    const views = [{ name: 'errors', query: 'ok=error', sort: { key: 'latencyMs' as const, dir: 'asc' as const } }];
    const parsed = parseSavedViews(serializeSavedViews(views));
    expect(parsed).toEqual(views);
    expect(renameSavedView(views, 'errors', 'slow errors')[0]?.name).toBe('slow errors');
    expect(renameSavedView(views, 'errors', '')).toEqual(views);
  });
});
