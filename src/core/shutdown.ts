/**
 * FEAT-07: bounded graceful shutdown.
 *
 * `app.close()` waits for in-flight requests (a long SSE stream can hold it for
 * minutes) while `onClose` hooks flush pending writes (scheduler stop, `db.close()`
 * which checkpoints WAL). After `timeoutMs` the remaining sockets are force-closed
 * so a stuck client cannot hang the process forever.
 */
import type { FastifyBaseLogger } from 'fastify';
import { setDraining } from './context.js';

export interface ShutdownHost {
  close(): Promise<void>;
  server?: { closeAllConnections?: () => void };
  log: FastifyBaseLogger;
}

/** How long to let in-flight requests finish before force-closing their sockets. */
const SHUTDOWN_DRAIN_MS = 10_000;

export interface ShutdownOptions {
  timeoutMs?: number;
  /** Called once when a shutdown starts (clear intervals, stop schedulers). */
  onShutdownStart?: () => void;
  /** Signal source; defaults to `process` (injectable for tests). */
  signals?: Pick<NodeJS.EventEmitter, 'on'>;
  /** Defaults to `process.exit`; injectable for tests. */
  exit?: (code: number) => void;
}

export interface ShutdownController {
  shutdown(signal: string): Promise<void>;
  readonly started: boolean;
}

export function registerGracefulShutdown(host: ShutdownHost, options: ShutdownOptions = {}): ShutdownController {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_DRAIN_MS;
  const signals = options.signals ?? process;
  const exit = options.exit ?? ((code: number): void => process.exit(code));
  let started = false;

  const shutdown = async (signal: string): Promise<void> => {
    // A second SIGTERM during the drain must not start a competing shutdown.
    if (started) return;
    started = true;
    setDraining(true);
    host.log.info({ signal, timeoutMs }, 'shutting down; draining in-flight requests');
    try {
      options.onShutdownStart?.();
    } catch (error) {
      host.log.warn({ err: error }, 'shutdown start hook failed');
    }

    const force = setTimeout(() => {
      host.log.warn({ timeoutMs }, 'shutdown drain timed out; force-closing connections');
      try {
        host.server?.closeAllConnections?.();
      } catch (error) {
        host.log.warn({ err: error }, 'force-closing connections failed');
      }
    }, timeoutMs);
    force.unref?.();

    let code = 0;
    try {
      await host.close();
      host.log.info({ signal }, 'shutdown complete');
    } catch (error) {
      code = 1;
      host.log.error({ err: error, signal }, 'shutdown failed');
    } finally {
      clearTimeout(force);
    }
    exit(code);
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    signals.on(signal, () => {
      void shutdown(signal);
    });
  }
  return {
    shutdown,
    get started(): boolean {
      return started;
    },
  };
}
