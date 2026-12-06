import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fieldAriaIds, mergeDescribedBy } from '../web/src/lib/field-aria.js';

const webRoot = new URL('../web/src/', import.meta.url);
const stylesCss = readFileSync(fileURLToPath(new URL('styles.css', webRoot)), 'utf8');
const inputSource = readFileSync(fileURLToPath(new URL('components/ui/Input.tsx', webRoot)), 'utf8');
const miscSource = readFileSync(fileURLToPath(new URL('components/ui/misc.tsx', webRoot)), 'utf8');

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
