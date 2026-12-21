/**
 * `/admin/api/logs` — filtered query, detail with attempts, clear/prune and
 * JSON/CSV export.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { AttemptRow, RequestLogRow } from '../types.js';
import {
  ADMIN_ROUTE_LIMITS,
  HttpError,
  asStrictInt,
  asString,
  audit,
  csvEscape,
  fail,
  jsonBody,
  parseLogQuery,
  queryOf,
} from './util.js';
import { clearHeartbeatMemo, clearStatsCache } from './stats.js';
import { securityHeaders } from '../gateway/security-headers.js';

const CSV_COLUMNS: Array<keyof RequestLogRow> = [
  'id',
  'ts',
  'keyId',
  'keyName',
  'providerId',
  'providerName',
  'model',
  'surface',
  'stream',
  'status',
  'ok',
  'errorCode',
  'errorMessage',
  'latencyMs',
  'ttfbMs',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'reasoningTokens',
  'cachedTokens',
  'attempts',
  'clientIp',
  'userAgent',
  'upstreamRequestId',
];

function toCsv(rows: RequestLogRow[]): string {
  const header = [...CSV_COLUMNS, 'iso'].join(',');
  const lines = rows.map((row) => {
    const cells = CSV_COLUMNS.map((column) => csvEscape(row[column]));
    cells.push(csvEscape(new Date(row.ts).toISOString()));
    return cells.join(',');
  });
  return `${[header, ...lines].join('\r\n')}\r\n`;
}

/**
 * Minimal logging: a request that succeeded on its first attempt stores no
 * `request_attempts` row (the request log already carries everything). The detail view
 * still needs its one-entry timeline, so it is reconstructed from the log row on read.
 */
function synthesizedAttempt(row: RequestLogRow): AttemptRow[] {
  if (row.attempts !== 1 || row.providerId === null) return [];
  return [
    {
      id: `${row.id}:attempt-1`,
      requestId: row.id,
      ts: row.ts,
      providerId: row.providerId,
      providerName: row.providerName,
      attempt: 1,
      status: row.status,
      ok: row.ok,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      latencyMs: row.latencyMs,
    },
  ];
}

export function registerLogRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/logs', async (request) => {
    const query = parseLogQuery(request);
    const { rows, total } = ctx.repo.listLogs(query);
    return { logs: rows, total, limit: query.limit ?? 50, offset: query.offset ?? 0 };
  });

  scope.get('/logs/export', async (request, reply) => {
    // B-17: parseLogQuery also rejects a repeated `format` parameter (O04), so the
    // export cannot silently ignore the second value.
    const query = parseLogQuery(request);
    const rawFormat = asString(queryOf(request).format) ?? 'json';
    const format = rawFormat.toLowerCase();
    if (format !== 'json' && format !== 'csv' && format !== 'ndjson') {
      fail(400, 'invalid_request', 'format must be json, csv or ndjson');
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    if (format === 'ndjson') {
      // Keyset-ish streaming export: pages of 500 are written with backpressure instead
      // of truncating at the first page. No client buffers the full history in memory.
      query.limit = 500;
      query.offset = 0;
      audit(ctx, 'log.export', null, 'format=ndjson streaming', request);
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="opencode-router-logs-${stamp}.ndjson"`,
        'cache-control': 'no-store',
        ...securityHeaders(),
      });
      let offset = 0;
      for (;;) {
        query.offset = offset;
        const page = ctx.repo.listLogs(query);
        if (page.rows.length === 0) break;
        const ok = reply.raw.write(page.rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
        if (!ok) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 15_000);
            reply.raw.once('drain', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        offset += page.rows.length;
        if (page.rows.length < 500 || offset >= page.total) break;
      }
      reply.raw.end();
      return;
    }
    query.limit = 500;
    query.offset = 0;
    const { rows, total } = ctx.repo.listLogs(query);
    const truncated = total > rows.length;
    audit(ctx, 'log.export', null, `format=${format} rows=${rows.length} total=${total}`, request);
    if (truncated) reply.header('x-export-truncated', 'true');
    reply.header('cache-control', 'no-store');
    if (format === 'csv') {
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="opencode-router-logs-${stamp}.csv"`);
      return reply.send(toCsv(rows));
    }
    reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="opencode-router-logs-${stamp}.json"`);
    return reply.send(
      JSON.stringify({ exportedAt: Date.now(), total, count: rows.length, truncated, logs: rows }, null, 2),
    );
  });

  scope.get('/logs/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const row = ctx.repo.getLog(id);
    if (!row) throw new HttpError(404, 'log_not_found', `Log "${id}" not found`);
    const stored = ctx.repo.listAttempts(id);
    return { log: row, attempts: stored.length > 0 ? stored : synthesizedAttempt(row) };
  });

  scope.delete('/logs', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const removed = ctx.repo.clearLogs();
    // A10: the TTL caches still hold the pre-mutation aggregate for up to 2 s.
    clearStatsCache();
    clearHeartbeatMemo();
    ctx.metricsCache = undefined;
    audit(ctx, 'log.clear', null, `removed=${removed}`, request);
    return { ok: true, removed };
  });

  scope.post('/logs/prune', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    // B-17: strict integer parsing (fractions and "1e2" are rejected, not truncated).
    const parsed = asStrictInt(body.days);
    if (parsed === null || parsed < 1 || parsed > 3650) {
      fail(400, 'invalid_request', 'days must be an integer between 1 and 3650');
    }
    const cutoff = Date.now() - parsed * 24 * 60 * 60 * 1000;
    const removed = ctx.repo.deleteLogsBefore(cutoff);
    clearStatsCache();
    clearHeartbeatMemo();
    ctx.metricsCache = undefined;
    audit(ctx, 'log.prune', null, `days=${parsed} removed=${removed}`, request);
    return { removed };
  });
}
