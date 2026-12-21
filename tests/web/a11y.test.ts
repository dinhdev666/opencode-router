import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fieldAriaIds, mergeDescribedBy } from '../../web/src/lib/field-aria.js';

const webRoot = new URL('../../web/src/', import.meta.url);

/**
 * Windows checkouts can materialize CRLF even though the blobs are LF; every source
 * pattern below is anchored on `\n`, so normalize before matching. Without this the
 * suite is green on Linux CI and red on the developer's machine.
 */
function normalizeEol(source: string): string {
  return source.replace(/\r\n/g, '\n');
}

function readSource(relativePath: string): string {
  return normalizeEol(readFileSync(fileURLToPath(new URL(relativePath, webRoot)), 'utf8'));
}

const stylesCss = readSource('styles.css');
const inputSource = readSource('components/ui/Input.tsx');
const miscSource = readSource('components/ui/misc.tsx');
const modalSource = readSource('components/ui/Modal.tsx');
const drawerSource = readSource('components/ui/Drawer.tsx');
const errorBoundarySource = readSource('components/ErrorBoundary.tsx');
const kpiCardSource = readSource('components/KpiCard.tsx');
const feedbackSource = readSource('components/ui/Feedback.tsx');
const appShellSource = readSource('components/layout/AppShell.tsx');
const areaChartSource = readSource('components/charts/AreaChart.tsx');
const dialogFocusSource = readSource('lib/useDialogFocus.ts');
const scrollLockSource = readSource('lib/scroll-lock.ts');
const mainSource = readSource('main.tsx');
const keysSource = readSource('pages/Keys.tsx');
const modelsSource = readSource('pages/Models.tsx');
const providersSource = readSource('pages/Providers.tsx');
const overviewSource = readSource('pages/Overview.tsx');
const logsSource = readSource('pages/Logs.tsx');
const loginSource = readSource('pages/Login.tsx');
const settingsSource = readSource('pages/Settings.tsx');
const sidebarSource = readSource('components/layout/Sidebar.tsx');
const setupBannerSource = readSource('components/SetupBanner.tsx');
const hooksSource = readSource('lib/hooks.ts');
const themeSource = readSource('lib/theme.ts');
const toastSource = readSource('components/ui/Toast.tsx');
const barsSource = readSource('components/charts/Bars.tsx');
const donutSource = readSource('components/charts/Donut.tsx');

/* ------------------------------------------------------------- CSS helpers */

function block(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
  if (!match?.[1]) throw new Error(`missing CSS block ${selector}`);
  return match[1];
}

function token(cssBlock: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(cssBlock);
  if (!match?.[1]) throw new Error(`missing token --${name}`);
  return match[1].trim();
}

function channel(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2.x contrast ratio between two opaque `#rrggbb` colours. */
function contrastRatio(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const [hi, lo] = a >= b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

const light = block(stylesCss, ':root');
const dark = block(stylesCss, '.dark');

/* ------------------------------------------------------------------- tests */

describe('C-07 focus ring contrast', () => {
  it('C-07: the ring clears the 3:1 non-text minimum on both surfaces', () => {
    for (const [theme, tokens] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const ring = token(tokens, 'ring');
      expect(ring.startsWith('#'), `${theme} --ring must be an opaque hex colour`).toBe(true);
      expect(contrastRatio(ring, token(tokens, 'bg')), `${theme} ring on --bg`).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(ring, token(tokens, 'bg-2')), `${theme} ring on --bg-2`).toBeGreaterThanOrEqual(3);
    }
  });

  it('C-07: fields keep a keyboard focus indicator (no suppressed outline)', () => {
    expect(block(stylesCss, '.input,\n.select,\n.textarea')).not.toContain('outline: none');
    const focusVisible = /\.input:focus-visible,\s*\n\.select:focus-visible,\s*\n\.textarea:focus-visible\s*\{([\s\S]*?)\n\}/.exec(
      stylesCss,
    );
    expect(focusVisible?.[1]).toContain('outline: 2px solid var(--ring)');
    expect(focusVisible?.[1]).toContain('outline-offset: 1px');
  });
});

describe('C-16 subtle text contrast', () => {
  it('C-16: --fg-subtle meets AA (4.5:1) on both surfaces in both themes', () => {
    for (const [theme, tokens] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const subtle = token(tokens, 'fg-subtle');
      expect(contrastRatio(subtle, token(tokens, 'bg')), `${theme} subtle on --bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(subtle, token(tokens, 'bg-2')), `${theme} subtle on --bg-2`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('C-16: the hierarchy is preserved (muted stays stronger than subtle)', () => {
    expect(contrastRatio(token(light, 'fg-muted'), token(light, 'bg'))).toBeGreaterThan(
      contrastRatio(token(light, 'fg-subtle'), token(light, 'bg')),
    );
    expect(contrastRatio(token(dark, 'fg-muted'), token(dark, 'bg'))).toBeGreaterThan(
      contrastRatio(token(dark, 'fg-subtle'), token(dark, 'bg')),
    );
  });

  it('BUG-45: semantic ok/warn/err tokens meet AA in both themes', () => {
    for (const [theme, tokens] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      for (const name of ['ok', 'warn', 'err']) {
        const value = token(tokens, name);
        expect(contrastRatio(value, token(tokens, 'bg')), `${theme} ${name} on --bg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(value, token(tokens, 'bg-2')), `${theme} ${name} on --bg-2`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('C-08 field aria wiring', () => {
  it('C-08: an invalid field references its error node', () => {
    const aria = fieldAriaIds('log-search', { hasError: true, hasHint: true });
    expect(aria.errorId).toBe('log-search-error');
    expect(aria.hintId).toBe('log-search-hint');
    expect(aria.describedBy).toBe('log-search-error');
    expect(aria.invalid).toBe(true);
  });

  it('C-08: a valid field with a hint describes the hint instead', () => {
    const aria = fieldAriaIds('log-search', { hasHint: true });
    expect(aria.describedBy).toBe('log-search-hint');
    expect(aria.invalid).toBe(false);
  });

  it('C-08: a field with neither message describes nothing', () => {
    expect(fieldAriaIds('x').describedBy).toBeUndefined();
  });

  it('C-08: merging keeps caller ids and never duplicates', () => {
    expect(mergeDescribedBy('external', 'field-hint')).toBe('external field-hint');
    expect(mergeDescribedBy(undefined, 'field-error')).toBe('field-error');
    expect(mergeDescribedBy('a  a', 'a')).toBe('a');
    expect(mergeDescribedBy(undefined, undefined)).toBeUndefined();
  });

  it('C-08: Field/controls consume the shared aria mapping', () => {
    expect(inputSource).toContain('role="alert"');
    expect(inputSource).toContain('id={aria.errorId}');
    expect(inputSource).toContain('id={aria.hintId}');
    for (const component of ['TextInput', 'TextArea', 'Select']) {
      expect(inputSource).toContain(`function ${component}(`);
    }
    expect(inputSource.match(/useControlAria\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('C-08: each Keys limit field owns its error slot instead of sharing the name error', () => {
    // One shared slot marked all three controls invalid and pointed them at the same
    // message node; every input now binds its own Field error/description.
    expect(keysSource).toContain('const [rateLimitError, setRateLimitError] = useState<string | null>(null);');
    expect(keysSource).toContain('const [modelsError, setModelsError] = useState<string | null>(null);');
    expect(keysSource).toContain('const [editRateLimitError, setEditRateLimitError] = useState<string | null>(null);');
    expect(keysSource).toContain('const [editModelsError, setEditModelsError] = useState<string | null>(null);');
    expect(keysSource).toContain('error={rateLimitError}');
    expect(keysSource).toContain('error={modelsError}');
    expect(keysSource).toContain('error={editRateLimitError}');
    expect(keysSource).toContain('error={editModelsError}');
    expect(keysSource).toContain('invalid={Boolean(rateLimitError)}');
    expect(keysSource).toContain('invalid={Boolean(modelsError)}');
    expect(keysSource).toContain('invalid={Boolean(editRateLimitError)}');
    expect(keysSource).toContain('invalid={Boolean(editModelsError)}');
    expect(keysSource).toContain('setRateLimitError(parsed.errors.rateLimit ?? null);');
    expect(keysSource).toContain('setModelsError(parsed.errors.allowedModels ?? null);');
    // The rate-limit/allowlist controls must never be described by the key-name error again.
    const snippet = (from: string): string => {
      const start = keysSource.indexOf(from);
      return start < 0 ? '' : keysSource.slice(start, start + 600);
    };
    expect(snippet('label="Request limit"')).not.toContain('nameError');
    expect(snippet('label="Model allowlist"')).not.toContain('nameError');
    expect(keysSource).not.toContain('setNameError(parsed.error)');
  });
});

describe('C-09 switch semantics', () => {
  const switchSource = /\nexport function Switch\(\{([\s\S]*?)\n\}\n/.exec(inputSource)?.[0] ?? '';

  it('C-09: the switch is a role="switch" button wired to label and description', () => {
    expect(switchSource).toContain('role="switch"');
    expect(switchSource).toContain('aria-checked={checked}');
    expect(switchSource).toContain('aria-labelledby={label ? labelId : undefined}');
    expect(switchSource).toContain('aria-describedby={description ? descriptionId : undefined}');
  });

  it('C-09: no <label htmlFor> points at the button, and the row is the click target', () => {
    expect(switchSource).not.toContain('<label');
    expect(switchSource).toContain('onClick={() => onChange(!checked)}');
    expect(switchSource).toContain('w-full');
    expect(switchSource).toContain('aria-hidden');
  });
});

describe('C-19 copy affordance visibility', () => {
  it('C-19: hidden by default, revealed on hover and on focus', () => {
    expect(block(stylesCss, '.copy-id .copy-btn')).toContain('opacity: 0');
    const revealed = /\.copy-id:hover \.copy-btn,\s*\n\.copy-id:focus-within \.copy-btn,\s*\n\.copy-btn:focus-visible\s*\{([\s\S]*?)\n\}/.exec(
      stylesCss,
    );
    expect(revealed?.[1]).toContain('opacity: 1');
  });

  it('C-19: coarse pointers (no hover) always see the copy button', () => {
    const mediaBlocks = [...stylesCss.matchAll(/@media \(hover: none\)\s*\{([\s\S]*?)\n\}/g)].map((match) => match[1] ?? '');
    const copyRule = mediaBlocks.find((body) => body.includes('.copy-id .copy-btn'));
    expect(copyRule).toBeDefined();
    expect(copyRule).toContain('opacity: 1');
  });

  it('C-19: the component uses the class contract the stylesheet targets', () => {
    expect(miscSource).toContain('copy-id');
    expect(miscSource).toContain('copy-btn');
  });
});

/* ------------------------------------------------- dashboard proposals (W1-W15) */

describe('W1 modal backdrop dismissal', () => {
  it('W1: the covering layer owns the guarded dismiss handler', () => {
    expect(modalSource).toContain('className="modal"');
    expect(modalSource).toContain('event.target === event.currentTarget && !busy');
    // The handler must no longer sit on `.backdrop`, which `.modal` covers completely.
    expect(modalSource).not.toMatch(/<div className="backdrop" onClick=/);
  });
});

describe('W2 one-time key plaintext', () => {
  it('W2: the fresh-key modal is busy so only the explicit acknowledgement closes it', () => {
    expect(keysSource).toContain('busy={freshKey !== null}');
    expect(keysSource).toContain('I copied it');
  });
});

describe('W3 stale resource payload', () => {
  it('W3: Overview treats a payload from another window as absent and guards the chart', () => {
    expect(overviewSource).toContain('statsResource.stale');
    expect(overviewSource).toContain('const stats = statsStale ? null : statsResource.data;');
    expect(overviewSource).toMatch(/const loading = statsStale \|\| \(statsResource\.loading && !stats\);/);
    // The chart is only drawn in the non-loading branch, with the current window's bucket.
    expect(overviewSource).toContain('bucketMs={WINDOW_BUCKET_MS[windowKey]}');
  });

  it('W3: Logs drops rows that were loaded for a different query', () => {
    expect(logsSource).toContain('const logs = resource.stale ? [] : resource.data?.logs ?? [];');
    expect(logsSource).toMatch(/\{resource\.loading \|\| resource\.stale \? \(/);
  });
});

describe('W4 error boundary', () => {
  it('W4: the app is wrapped in a boundary that renders an alert panel', () => {
    expect(mainSource).toContain('<ErrorBoundary>');
    expect(errorBoundarySource).toContain('getDerivedStateFromError');
    expect(errorBoundarySource).toContain('componentDidCatch');
    expect(errorBoundarySource).toContain('role="alert"');
  });
});

describe('W5 dialogs keep live regions live', () => {
  it('W5: the inert walk skips the toast stack and any aria-live container', () => {
    expect(dialogFocusSource).toContain("classList.contains('toast-stack')");
    expect(dialogFocusSource).toContain("hasAttribute('aria-live')");
    expect(dialogFocusSource).toMatch(/if \(isLiveRegion\(child\)\) continue;/);
  });
});

describe('W6 Logs row activation', () => {
  it('W6: the focused row opens the details and keeps a single nested Tab stop', () => {
    const row = /<tr\s+role="row"[\s\S]*?className="cursor-pointer"[\s\S]*?>/.exec(logsSource)?.[0] ?? '';
    // W6: the row is keyboard-activatable (Enter/Space) with an accessible name, so a
    // keyboard user no longer has to reach the hover-revealed details button.
    expect(row).toContain('role="row"');
    expect(row).toContain('tabIndex={0}');
    expect(row).toContain('aria-label={openLabel}');
    expect(row).toContain('onKeyDown={(event) => {');
    expect(row).toContain("event.key !== 'Enter' && event.key !== ' '");
    expect(row).toContain('onClick={onOpen}');
    expect(row).toContain('className="cursor-pointer"');
    // A `role="button"` row containing a real button is invalid ARIA; the row keeps its
    // grid semantics and the nested controls keep their own activation.
    expect(row).not.toContain('role="button"');
    expect(row).toContain("if (event.target !== event.currentTarget) return;");
    // Exactly one nested control carries the row's accessible name.
    expect(logsSource.match(/const openLabel = `Open details for request \$\{log\.id\}`;/g)?.length ?? 0).toBe(1);
  });

  it('W6: row actions are revealed by hover and by keyboard focus, not permanently', () => {
    const actions = block(stylesCss, '.row-actions');
    expect(actions).toContain('opacity: 0');
    const revealed = /tr:hover \.row-actions,\s*\ntr:focus-within \.row-actions,\s*\n\.row-actions:focus-within,\s*\n\.row-actions:focus-visible\s*\{([\s\S]*?)\n\}/.exec(
      stylesCss,
    );
    expect(revealed?.[1]).toContain('opacity: 1');
  });
});

describe('W7 drawer scroll lock', () => {
  it('W7: Drawer and Modal share the ref-counted body lock', () => {
    expect(scrollLockSource).toContain('export function acquireBodyScrollLock');
    expect(modalSource).toContain('acquireBodyScrollLock');
    expect(drawerSource).toContain('acquireBodyScrollLock');
  });
});

describe('W8 ConfirmDialog initial focus', () => {
  it('W8: a destructive confirmation opens on Cancel, never on the header Close button', () => {
    expect(modalSource).toContain('initialFocus="cancel"');
    expect(modalSource).toContain('data-dialog-initial-focus="cancel"');
    expect(dialogFocusSource).toContain("initialFocus === 'cancel'");
    expect(dialogFocusSource).toContain("element.dataset.dialogInitialFocus === 'cancel'");
    // The content rule (first field, then first focusable) stays as the fallback.
    expect(dialogFocusSource).toContain("if (initialFocus === 'cancel') {");
    expect(dialogFocusSource).toContain('/^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName)');
  });
});

describe('W9 Log search length', () => {
  it('W9: the search input mirrors the server-side 200 character limit', () => {
    expect(logsSource).toContain('const MAX_LOG_SEARCH_LENGTH = 200;');
    expect(logsSource).toContain('maxLength={MAX_LOG_SEARCH_LENGTH}');
  });
});

describe('W10 accessibility wiring', () => {
  it('W10: the modal description is referenced by the dialog', () => {
    expect(modalSource).toContain('aria-describedby={description ? descriptionId : undefined}');
    expect(modalSource).toContain('id={descriptionId}');
  });

  it('W10: the live dot has a role instead of a bare aria-label', () => {
    expect(kpiCardSource).toContain('role="img"');
    expect(kpiCardSource).toContain('aria-label="Live"');
  });

  it('W10: the skeleton announces itself as a status with visually hidden text', () => {
    expect(feedbackSource).toContain('role="status"');
    expect(feedbackSource).toContain('sr-only');
  });

  it('W10: the shell exposes a skip link to a focusable main landmark', () => {
    expect(appShellSource).toContain('className="skip-link"');
    expect(appShellSource).toContain('href="#main"');
    expect(appShellSource).toContain('id="main"');
    expect(appShellSource).toContain('tabIndex={-1}');
    expect(block(stylesCss, '.skip-link')).toContain('transform: translateY(-250%)');
  });
});

describe('W11 Keys confirm dialog', () => {
  it('W11: the dialog owns its own in-flight flag and the rows are disabled instead', () => {
    expect(keysSource).toContain('loading={confirmBusy}');
    expect(keysSource).not.toContain('loading={busyId !== null}');
    expect(keysSource).toContain('setConfirmBusy(true)');
    expect(keysSource).toContain('disabled={confirmBusy}');
  });
});

describe('W13 login boot gate', () => {
  it('W13: the form waits for the session probe and stops advertising a default password', () => {
    expect(loginSource).toContain("if (status === 'loading') return <BootScreen />;");
    expect(loginSource).not.toContain('123456');
  });
});

describe('W14 upstream response cap field', () => {
  it('W14: the settings form exposes the server-side cap', () => {
    expect(settingsSource).toContain('upstream_response_max_bytes');
    expect(settingsSource).toContain('id="set-upstream-max-bytes"');
  });
});

describe('W16 settings backup & restore', () => {
  const settingsFileInput = /<input[\s\S]*?id="transfer-file"[\s\S]*?\/>/.exec(settingsSource)?.[0] ?? '';
  const exportStart = settingsSource.indexOf("transferAction === 'import' ? (");
  const exportBlock = exportStart < 0 ? '' : settingsSource.slice(exportStart, exportStart + 1_800);

  it('W16: the card names its warning and every secret the file carries', () => {
    expect(settingsSource).toContain('title="Backup & restore"');
    expect(settingsSource).toContain('Export');
    expect(settingsSource).toContain('Import');
    expect(settingsSource).toContain('provider API keys, gateway key hashes and the dashboard password hash');
    expect(settingsSource).toContain('Request logs are not included.');
  });

  it('W16: an unreadable or invalid file blocks the submit instead of sending a 400', () => {
    expect(settingsSource).toContain(
      'transferFile === null || transferParseError !== null || !transferConfirmValid',
    );
    expect(settingsSource).toContain('setTransferParseError(parsed.error)');
    expect(settingsSource).toContain('The file is larger than the 16 MiB backup limit.');
  });

  it('W16: the file picker takes JSON and is labelled with a described-by hint', () => {
    expect(settingsFileInput).toContain('type="file"');
    expect(settingsFileInput).toContain('accept="application/json,.json"');
    expect(settingsFileInput).toContain('disabled={transferBusy}');
    expect(settingsSource).toContain('htmlFor="transfer-file"');
    expect(settingsSource).toContain('A JSON file produced by');
    expect(settingsSource).toContain('aria-invalid={');
    expect(settingsSource).toContain('aria-describedby={');
  });

  it('W16: both directions are password-gated in a modal and disabled while in flight', () => {
    // The two header buttons open the gate; the footer submits it.
    expect(settingsSource.match(/onClick=\{\(\) => openTransfer\('export'\)\}/g)?.length ?? 0).toBe(1);
    expect(settingsSource.match(/onClick=\{\(\) => openTransfer\('import'\)\}/g)?.length ?? 0).toBe(1);
    expect(settingsSource).toContain('disabled={transferBusy}');
    expect(settingsSource).toContain('htmlFor="transfer-password"');
    expect(settingsSource).toContain('autoComplete="current-password"');
    expect(settingsSource).toContain('invalid={Boolean(transferError)}');
    // The API message is what the operator sees for a wrong password; B-22 maps it to the
    // password field, while other failures (network, rate limit) use a form-level alert.
    expect(settingsSource).toContain('const message = extractErrorMessage(cause);');
    expect(settingsSource).toContain("if (transferErrorField(cause) === 'password') setTransferError(message);");
    expect(settingsSource).toContain('setTransferFormError(message);');
    expect(exportBlock).toContain('loading={transferBusy}');
  });

  it('W16: the snapshot is downloaded under the server filename and refreshed after import', () => {
    expect(settingsSource).toContain('snapshotDownloadFilename(result.filename, result.snapshot, Date.now())');
    expect(settingsSource).toContain('api.settings.exportSnapshot(transferPassword, transferEncrypt)');
    expect(settingsSource).toContain('api.settings.importSnapshot(');
    expect(settingsSource).toContain('transferFile.encrypted ? transferFile.envelope : transferFile.snapshot');
    // The restored values must reach the form and the readiness counters, not just the toast.
    expect(settingsSource).toContain('resource.refresh();');
    expect(settingsSource).toContain('refreshReadiness();');
    expect(settingsSource).toContain('transferResult.imported.');
    expect(settingsSource).toContain('transferResult.sessionsRevoked');
  });

  it('W16: neither the password nor the snapshot text can reach the console', () => {
    expect(settingsSource).not.toContain('console.');
    // The secret may only ever reach the admin API call and the masked password field —
    // never a `title=`, a toast body or a DOM text node.
        const uses = settingsSource.match(/transferPassword/g)?.length ?? 0;
    expect(uses).toBe(4);
    expect(settingsSource).not.toMatch(/title=\{[^}]*transfer(Password|File)/);
    expect(settingsSource).not.toMatch(/toast\.\w+\([^)]*transferPassword/);
  });
});

describe('W15 AreaChart geometry', () => {
  it('W15: geometry and paths are memoized without the hover index', () => {
    expect(areaChartSource).toContain('const geometry = useMemo(');
    expect(areaChartSource).toContain('const maxValue = useMemo(');
    expect(areaChartSource).toContain('const primaryPath = smoothPath(primary);');
    const deps = /\}, \[series, width, height, maxValue, pad\]\);/.exec(areaChartSource)?.[0] ?? '';
    expect(deps).toContain('[series, width, height, maxValue, pad]');
    // The hover index stays out of the memo so the crosshair remains live.
    expect(deps).not.toContain('hover');
  });
});

describe('setup banner spacing', () => {
  it('gives the checklist body the same top padding as its sides', () => {
    // The banner header carries its own gradient background, so a body without top
    // padding glued the checklist cards to the header (0px gap, measured in Chrome).
    const body = /<div className="p-4">\s*\n\s*<ReadinessChecklist/.exec(setupBannerSource)?.[0] ?? '';
    expect(body).not.toBe('');
    expect(setupBannerSource).not.toContain('className="px-4 pb-4"');
  });
});

describe('brand assets', () => {
  const indexHtml = normalizeEol(readFileSync(fileURLToPath(new URL('../../web/index.html', import.meta.url)), 'utf8'));
  const publicFile = (name: string): string => fileURLToPath(new URL(`../../web/public/${name}`, import.meta.url));

  it('links the local shortcut icon and apple-touch-icon', () => {
    expect(indexHtml).toContain('<link rel="icon" href="/favicon-v3.ico" sizes="any" />');
    expect(indexHtml).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon-v3.png" />');
    // The icon must be a real served file, not an inline data URI.
    expect(indexHtml).not.toContain('data:image/svg+xml');
  });

  it('ships every asset the markup points at', () => {
    for (const name of ['favicon-v3.ico', 'favicon.ico', 'apple-touch-icon-v3.png']) {
      expect(existsSync(publicFile(name)), name).toBe(true);
    }
  });

  it('ships valid ICO/PNG bytes instead of an error page', () => {
    expect([...readFileSync(publicFile('favicon-v3.ico')).subarray(0, 4)]).toEqual([0, 0, 1, 0]);
    expect(readFileSync(publicFile('apple-touch-icon-v3.png')).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('renders the brand mark from the shipped PNG', () => {
    expect(sidebarSource).toContain('src="/apple-touch-icon-v3.png"');
    expect(loginSource).toContain('src="/apple-touch-icon-v3.png"');
  });
});

/* --------------------------------- dashboard pages workstream (WEB-1 … WEB-22) */

describe('WEB-1 Models optimistic toggle', () => {
  it('WEB-1: the optimistic enable state is an override map, not a resource mutation', () => {
    expect(modelsSource).toContain('const [enabledOverrides, setEnabledOverrides] = useState<Record<string, boolean>>({});');
    expect(modelsSource).toContain('enabledOverrides[model.id] ?? model.enabled');
    // A poll/refresh may replace `resource.data` at any time; mutating it used to let the
    // pre-PATCH row flip the switch back.
    expect(modelsSource).not.toContain('resource.setData((current) =>');
  });
});

describe('WEB-4 mutation re-entry guards', () => {
  it('WEB-4: every save/create mutator short-circuits on an in-flight ref', () => {
    expect(modelsSource).toContain('if (savingRef.current) return;');
    expect(providersSource).toContain('if (savingRef.current) return;');
    expect(providersSource).toContain('const savingRef = useRef(false);');
    expect(keysSource).toContain('if (creatingRef.current) return;');
    expect(keysSource).toContain('const creatingRef = useRef(false);');
    expect(settingsSource).toContain('if (changingPasswordRef.current) return;');
    expect(settingsSource).toContain('const changingPasswordRef = useRef(false);');
  });
});

describe('WEB-6 Settings save gate', () => {
  it('WEB-6: only invalid *dirty* keys block Save; untouched ones are informational', () => {
    expect(settingsSource).toContain(
      'const invalidDirtyKeys = useMemo(() => dirtyKeys.filter((key) => fieldErrors[key]), [dirtyKeys, fieldErrors]);',
    );
    // A14 adds the payload gate; WEB-6 intent (only invalid *dirty* keys block Save) stays.
    expect(settingsSource).toContain('disabled={draft === null || dirtyKeys.length === 0 || invalidDirtyKeys.length > 0}');
    expect(settingsSource).not.toContain('disabled={dirtyKeys.length === 0 || invalidKeys.length > 0}');
    expect(settingsSource).toContain('stored value');
    expect(settingsSource).toContain('changed setting(s) are outside the accepted range.');
  });
});

describe('WEB-7 served port', () => {
  it('WEB-7: Settings/System and the sidebar derive the port instead of printing 20125', () => {
    expect(settingsSource).toContain('port {currentPortLabel()}');
    expect(settingsSource).not.toContain('port 20125');
    expect(sidebarSource).not.toContain('Port 20125');
    expect(sidebarSource).toContain(
      "window.location.port || (window.location.protocol === 'https:' ? '443' : '80')",
    );
  });
});

describe('WEB-11 new-row badge', () => {
  it('WEB-11: the badge counts every row newer than the last observation', () => {
    expect(logsSource).toContain('realtime.feed.filter((row) => row.ts > seenFeedTs.current).length');
    expect(logsSource).toContain('setPendingNew((count) => count + Math.max(1, added));');
  });
});

describe('WEB-13 provider cooldown ticker', () => {
  it('WEB-13: the per-second clock is owned by a ProviderCooldown child', () => {
    expect(providersSource).toContain('function ProviderCooldown({ cooldownUntil, fallback }');
    expect(providersSource).toContain('<ProviderCooldown cooldownUntil={cooldownUntil} fallback={fallback} />');
  });
});

describe('WEB-14 restore confirmation', () => {
  it('WEB-14: the file summary is shown before restoring and a typed phrase is required', () => {
    expect(settingsSource).toContain('transferFile.snapshot.providers.length');
    expect(settingsSource).toContain('transferFile.snapshot.models.length');
    expect(settingsSource).toContain('transferFile.snapshot.apiKeys.length');
    expect(settingsSource).toContain('formatDateTime(transferFile.snapshot.exportedAt)');
    expect(settingsSource).toContain("const transferConfirmValid = transferConfirm.trim().toLowerCase() === 'restore';");
    expect(settingsSource).toContain('!transferConfirmValid');
    expect(settingsSource).toContain('id="transfer-confirm"');
    // The password re-prompt stays.
    expect(settingsSource).toContain('id="transfer-password"');
  });
});

describe('WEB-15 Logs time view', () => {
  it('WEB-15: the absolute/relative toggle is URL-owned and the drawer timestamp is copyable', () => {
    expect(logsSource).toContain("timeMode === 'absolute' ? formatDateTime(log.ts) : <RelativeTime ts={log.ts} />");
    expect(logsSource).toContain('ariaLabel="Timestamp display"');
    expect(logsSource).toContain('<CopyButton value={new Date(log.ts).toISOString()} label="Copy timestamp" />');
  });
});

describe('WEB-16 filter reset and chips', () => {
  it('WEB-16: Clear keeps display preferences and every chip is individually dismissible', () => {
    expect(logsSource).toContain('updateFilters({ ...DEFAULT_LOG_FILTERS, pageSize, timeMode });');
    expect(logsSource).toContain('onClick={filter.clear}');
    expect(logsSource).toContain('aria-label={`Remove filter ${filter.label}`}');
  });
});

describe('WEB-19 drill-down links', () => {
  it('WEB-19: Logs cells and Overview cards link into the filtered Logs query', () => {
    expect(logsSource).toContain('logsHref({ ...filters, ...patch, page: 1, liveTail: false })');
    expect(logsSource).toContain('filterHref({ model: log.model })');
    expect(logsSource).toContain('filterHref({ providerId: log.providerId })');
    expect(logsSource).toContain('filterHref({ keyId: log.keyId })');
    expect(overviewSource).toContain('logsHref({ ...DEFAULT_LOG_FILTERS, ...patch, liveTail: false })');
    expect(overviewSource).toContain('logsLink({ model: model.model })');
    expect(overviewSource).toContain("logsLink({ ok: 'error'");
  });
});

describe('WEB-20 live-tail indication', () => {
  it('WEB-20: the tab title carries the pending count and only page 1 auto-refreshes', () => {
    expect(logsSource).toContain('`(${pendingNew} new) Logs · OpenCode Router`');
    expect(logsSource).toContain('if (liveTail && page === 1) refreshList();');
    // A hidden tab keeps counting (title indicator) instead of flushing in place.
    // B-23: the coalesced SSE timer reads the current page from a ref, not its old closure.
    expect(logsSource).toContain('if (pageRef.current === 1 && !document.hidden) {');
    expect(logsSource).toContain('if (page === 1) flushNewRows();');
  });
});

describe('WEB-21 per-field reset to defaults', () => {
  it('WEB-21: the mirrored DEFAULTS drive a reset affordance per field', () => {
    const resets = settingsSource.match(/<ResetFieldButton/g)?.length ?? 0;
    expect(resets).toBeGreaterThanOrEqual(9);
    expect(settingsSource).toContain("onReset={() => patch('max_retries', DEFAULTS.max_retries ?? '')}");
    expect(settingsSource).toContain("onReset={() => patch('log_retention_days', DEFAULTS.log_retention_days ?? '')}");
    expect(settingsSource).toContain('to default`}');
  });
});

describe('WEB-22 Logs sorting and permalink', () => {
  it('WEB-22: Time/Status/Latency/Tokens are sortable and the request id is a permalink', () => {
    for (const key of ['ts', 'status', 'latencyMs', 'totalTokens']) {
      expect(logsSource).toContain(`aria-sort={ariaSortFor('${key}')}`);
    }
    expect(logsSource).toContain('function SortHeader(');
    expect(logsSource).toContain('permalink={filterHref({ search: detail.data.log.id })}');
    expect(logsSource).toContain('aria-label={`Filter logs by request id ${log.id}`}');
  });
});

/* --------------------------------------- A14 … A19 dashboard hardening batch */

describe('A14 settings cannot PATCH client defaults over live settings', () => {
  it('A14: the draft is gated on the loaded payload and Save is disabled until then', () => {
    // The dirty-key derivation uses the *server* baseline, never `settings = server ?? DEFAULTS`.
    expect(settingsSource).toContain('const dirtyKeys = useMemo(() => computeDirtyKeys(draft, serverSettings), [draft, serverSettings]);');
    expect(settingsSource).toContain('if (!draft || !serverSettings || dirtyKeys.length === 0) return;');
    // `patch()` cannot seed a draft before the payload exists.
    expect(settingsSource).toContain('current === null || serverSettings === null ? current :');
    expect(settingsSource).not.toContain('...(current ?? settings)');
    // Save is not merely disabled: its label says the payload is still loading.
    expect(settingsSource).toContain('disabled={draft === null || dirtyKeys.length === 0 || invalidDirtyKeys.length > 0}');
    expect(settingsSource).toContain("'Waiting for the current settings to load.'");
  });
});

describe('A15 Models switch keeps its new state after a successful PATCH', () => {
  it('A15: the optimistic override survives until a refreshed payload agrees', () => {
    expect(modelsSource).toContain('setEnabledOverrides((current) => reconcileEnabledOverrides(current, models));');
    // The success path refreshes the resource instead of letting the 30 s poll catch up.
    const toggle = /const toggleEnabled = async[\s\S]*?\n  \};/.exec(modelsSource)?.[0] ?? '';
    expect(toggle).toContain('await api.models.update(model.id, { enabled });');
    expect(toggle).toContain('resource.refresh();');
    // The override is deleted only on the failure rollback, never in the `finally`.
    expect(modelsSource.match(/delete next\[model\.id\]/g)?.length ?? 0).toBe(1);
    expect(toggle.indexOf('delete next[model.id]')).toBeLessThan(toggle.indexOf('} finally {'));
  });
});

describe('A16 copy failures are reported instead of faked', () => {
  it('A16: useCopy resolves a boolean and tracks the failed state', () => {
    expect(hooksSource).toContain('copyWithFallback(value, copyEnvironment())');
    expect(hooksSource).toContain('setFailed(!ok)');
    expect(hooksSource).toContain('return ok;');
    expect(hooksSource).toContain('export interface CopyState');
    expect(hooksSource).toContain('failed: boolean;');
  });

  it('A16: CopyButton/CopyableId surface the failure (the secret modal stays open)', () => {
    expect(miscSource).toContain("toast.error('Copy failed'");
    expect(miscSource).toContain('void copy(value).then((ok) => {');
    // The rotated signing secret can only be dismissed by the explicit acknowledgement.
    expect(settingsSource.match(/setNewSecret\(null\)/g)?.length ?? 0).toBe(1);
    expect(settingsSource).toContain("setNewSecret(null);\n    setSecretInfo(null);");
    expect(settingsSource).toContain("label=\"Copy secret\"");
  });
});

describe('A17 charts expose values without hover', () => {
  it('A17: every bar is a focusable labelled point and the chart carries a summary', () => {
    expect(barsSource).toContain('summariseBars(data, formatValue)');
    expect(barsSource).toContain('aria-label={`Bar chart — ${summary}`}');
    expect(barsSource).toContain('tabIndex={0}');
    expect(barsSource).toContain('aria-label={describeBar(datum, formatValue)}');
    expect(barsSource).toContain('onFocus={() => setActive(index)}');
    expect(barsSource).toContain('onBlur={() => setActive(null)}');
    expect(barsSource).toContain('const summary = summariseBars(data, formatValue);');
  });

  it('A17: the area chart name carries totals/peak/latest and a hidden text fallback', () => {
    expect(areaChartSource).toContain('summariseSeries(series, {');
    expect(areaChartSource).toContain('aria-label={summary}');
    expect(areaChartSource).toContain('const summary = useMemo(');
    // The static, value-free label is gone.
    expect(areaChartSource).not.toContain('aria-label={`${primaryLabel} over time`}');
  });

  it('A17: donut slices are focusable labelled points, not hover-only', () => {
    expect(donutSource).toContain('role="img"');
    expect(donutSource).toContain('tabIndex={0}');
    expect(donutSource).toContain('aria-label={`${segment.slice.label}: ${formatValue(segment.slice.value)}');
    expect(donutSource).toContain('onFocus={() => setActive(segment.index)}');
  });
});

describe('A18 no default-password claim before the payload loads', () => {
  it('A18: the pill has an unknown state until the settings payload arrives', () => {
    expect(settingsSource).toContain("const passwordState: 'unknown' | 'set' | 'default' =");
    expect(settingsSource).toContain("settingsView === null ? 'unknown' : passwordSet ? 'set' : 'default'");
    expect(settingsSource).toContain("'Checking password state'");
    // The warning copy only renders for the loaded, confirmed default-password state.
    expect(settingsSource).toContain("{passwordState === 'default' ? (");
    expect(settingsSource).not.toContain('{!passwordSet ? (');
  });
});

describe('A19 small hardening batch', () => {
  it('A19: the OS-theme listener is detached before it is replaced', () => {
    expect(themeSource).toContain('let detachSystemTheme: (() => void) | null = null;');
    expect(themeSource).toContain("media.removeEventListener('change', onChange)");
    expect(themeSource).toContain('export function disposeTheme');
    expect(themeSource).toContain('disposeTheme();\n  watchStoredTheme();\n  const stored = readStored();');
    expect(themeSource).toContain("detachSystemTheme?.();\n  detachSystemTheme = null;");
  });

  it('A19/I-06: toast timers are cleared on eviction and hover/focus pause independently', () => {
    expect(toastSource).toContain('nextToasts(current, { id, tone, title, message }).visible');
    expect(toastSource).toContain('for (const id of [...timers.current.keys()])');
    expect(toastSource).toContain('timers.current.delete(id);');
    expect(toastSource).toContain("onMouseEnter={() => hold(toast.id, 'hover', true)}");
    expect(toastSource).toContain("onMouseLeave={() => hold(toast.id, 'hover', false)}");
    expect(toastSource).toContain("onFocus={() => hold(toast.id, 'focus', true)}");
    expect(toastSource).toContain('entry.remainingMs = Math.max(0, entry.expiresAt - Date.now());');
  });

  it('A19: every previously unguarded busy mutation takes a same-tick in-flight ref', () => {
    expect(modelsSource).toContain('const syncingRef = useRef(false);');
    expect(modelsSource).toContain('const bulkRef = useRef(false);');
    expect(modelsSource).toContain('if (syncingRef.current) return;');
    expect(modelsSource.match(/if \(bulkRef\.current\) return;/g)?.length ?? 0).toBe(2);
    expect(providersSource).toContain('const busyRef = useRef<Set<string>>(new Set());');
    // Per provider+action ownership: settling one row must not clear another row's guard.
    expect(providersSource).toContain('const next = startAction(busyRef.current, key);');
    expect(providersSource).toContain('const next = finishAction(busyRef.current, key);');
    expect(providersSource).toContain('if (!beginBusy(actionKey)) return;');
    expect(settingsSource).toContain('const syncingRef = useRef(false);');
    expect(settingsSource).toContain('const revokingRef = useRef(false);');
    expect(settingsSource).toContain('if (syncingRef.current) return;');
    expect(settingsSource).toContain('if (revokingRef.current) return;');
  });

  it('A19: the Drawer backdrop dismissal is target-guarded like Modal', () => {
    expect(drawerSource).toContain('if (event.target === event.currentTarget) onClose();');
    expect(drawerSource).not.toContain('<div className="backdrop" onClick={onClose} aria-hidden />');
  });
});
