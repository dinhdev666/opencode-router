/**
 * Opt-in outbound incident alerts. Webhook payloads contain only sanitized metadata
 * (provider id/state/status) and are signed with HMAC-SHA256 when a secret is set.
 */
import { createHmac } from 'node:crypto';
import type { AppContext } from '../core/context.js';
import type { ProviderEvent } from '../core/events.js';
import { assertPublicProviderUrl } from './util.js';

const SEVERITY_RANK: Record<string, number> = { info: 1, warn: 2, error: 3 };
const recentAlerts = new Map<string, number>();
const queue: Array<() => Promise<void>> = [];
let flushing = false;

function minRank(value: string | undefined): number {
  return SEVERITY_RANK[value ?? 'warn'] ?? SEVERITY_RANK.warn;
}

async function deliver(ctx: AppContext, payload: Record<string, unknown>): Promise<void> {
  const url = ctx.repo.getSetting('alert_webhook_url');
  if (!url) return;
  assertPublicProviderUrl(url, ctx.config.providerAllowPrivateHosts);
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'opencode-router-alerts/1.0',
  };
  const secret = ctx.repo.getSetting('alert_webhook_secret') ?? '';
  if (secret) {
    headers['x-opencode-router-signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  }
  try {
    await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, 'alert webhook delivery failed');
  }
}

function enqueue(ctx: AppContext, payload: Record<string, unknown>): void {
  if (queue.length >= 100) return;
  queue.push(() => deliver(ctx, payload));
  if (flushing) return;
  flushing = true;
  void (async () => {
    try {
      while (queue.length > 0) await queue.shift()!();
    } finally {
      flushing = false;
    }
  })();
}

function shouldSend(ctx: AppContext, key: string, severity: string): boolean {
  if (!ctx.repo.getSetting('alert_webhook_url')) return false;
  if (SEVERITY_RANK[severity]! < minRank(ctx.repo.getSetting('alert_min_severity') ?? 'warn')) return false;
  const now = Date.now();
  const last = recentAlerts.get(key);
  if (last !== undefined && now - last < 60_000) return false;
  if (recentAlerts.size > 256) {
    for (const [entry, at] of recentAlerts) if (now - at >= 60_000) recentAlerts.delete(entry);
  }
  recentAlerts.set(key, now);
  return true;
}

export function notifyProviderEvent(ctx: AppContext, event: ProviderEvent): void {
  const severity = event.state === 'ok' ? 'info' : 'warn';
  if (!shouldSend(ctx, `provider:${event.providerId}:${event.state}`, severity)) return;
  enqueue(ctx, {
    type: 'provider.state',
    severity,
    ts: event.ts,
    providerId: event.providerId,
    state: event.state,
    status: event.status,
  });
}

export function notifyAllProvidersFailed(ctx: AppContext, status: number, message: string): void {
  if (!shouldSend(ctx, `all_providers_failed:${status}`, 'error')) return;
  enqueue(ctx, {
    type: 'all_providers_failed',
    severity: 'error',
    ts: Date.now(),
    status,
    message: message.slice(0, 200),
  });
}

export async function sendTestAlert(ctx: AppContext): Promise<void> {
  await deliver(ctx, {
    type: 'test',
    severity: 'info',
    ts: Date.now(),
    message: 'OpenCode Router alert webhook test',
  });
}

export function resetAlertsForTests(): void {
  recentAlerts.clear();
  queue.length = 0;
  flushing = false;
}
