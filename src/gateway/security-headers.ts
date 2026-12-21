import { createHash } from 'node:crypto';

/**
 * A7: one place that owns the app-wide response header policy, so the global `onSend`
 * hook (dashboard shell, static assets, `/admin/api/*`) and the router-owned
 * `writeHead` calls of hijacked `/v1/*` replies cannot drift apart.
 */

/**
 * A17: hashes of the inline scripts in the served dashboard shell. Vite's build emits
 * none, but `web/index.html` ships a pre-paint theme bootstrap inline, so a CSP without
 * its hash would silently drop the stored theme. The hash is recomputed whenever the
 * shell file changes on disk (see `buildServer`), never per response body.
 */
const inlineScriptHashes = new Set<string>();
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

export function rememberInlineScriptHashes(html: string): void {
  inlineScriptHashes.clear();
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const body = match[1] ?? '';
    if (body.trim().length === 0) continue;
    inlineScriptHashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
}

/**
 * A17: one policy for the whole app. `default-src 'self'` blocks third-party script and
 * style origins; the inline theme script is authorised by its hash; the data: allowance
 * covers the CSS noise texture in `web/src/styles.css`.
 */
function contentSecurityPolicy(): string {
  return [
    "default-src 'self'",
    `script-src ${["'self'", ...inlineScriptHashes].join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/**
 * The static security headers every response must carry. Returns a fresh object because
 * the CSP embeds the shell's inline-script hashes, which can change with the build.
 */
export function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'cross-origin-opener-policy': 'same-origin',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'content-security-policy': contentSecurityPolicy(),
  };
}
