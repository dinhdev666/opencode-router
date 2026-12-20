import { loadConfig, loadDotEnv, SHIPPED_DEFAULT_DASHBOARD_PASSWORD } from './config.js';
import { openDatabase } from './db/index.js';
import { Repo } from './db/repos.js';
import { EventBus } from './core/events.js';
import { seedDefaults, verifyDashboardPassword } from './core/seed.js';
import { startRetentionSweeper, sweepRetention } from './core/retention.js';
import { registerGracefulShutdown } from './core/shutdown.js';
import { buildServer } from './server.js';
import { startScheduler } from './admin/scheduler.js';

async function main(): Promise<void> {
  // `.env` is loaded before the config is read so the template copy works out of the box;
  // real environment variables still win. A broken file is reported, never fatal.
  const dotEnv = loadDotEnv();
  if (dotEnv.error !== null) console.warn(`Ignoring ${dotEnv.path}: ${dotEnv.error}`);
  const config = loadConfig();
  const handle = openDatabase(config);
  const repo = new Repo(handle.db);
  const events = new EventBus();

  const startedAt = Date.now();
  const ctx = {
    config,
    db: handle,
    repo,
    events,
    logger: null as never,
    startedAt,
  };
  // buildServer assigns ctx.logger once the Fastify instance exists.
  const app = await buildServer(ctx);

  seedDefaults(ctx);
  // SEC-09: the shipped default password opens every fresh install, so say so loudly.
  // A warning (not a failure) keeps first-run usable while making the risk visible.
  if (verifyDashboardPassword(ctx, SHIPPED_DEFAULT_DASHBOARD_PASSWORD)) {
    app.log.warn(
      'The dashboard password is still the built-in default. Change it in Settings > Security, or set DASHBOARD_PASSWORD before the first boot.',
    );
  }
  const stopScheduler = startScheduler(ctx);

  app.addHook('onClose', async () => {
    stopScheduler();
    handle.db.close();
  });

  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(
      { port: config.port, web: config.webDistDir, db: config.dbPath },
      'OpenCode Router ready on http://127.0.0.1:' + config.port,
    );
  } catch (error) {
    app.log.error({ err: error }, 'failed to start');
    process.exitCode = 1;
    return;
  }

  // Minimal logging: purge anything older than the retention windows at boot, then keep
  // sweeping every local midnight. `sweepRetention` reports its own failures.
  const bootRemoved = sweepRetention(ctx);
  if (bootRemoved > 0) app.log.info({ removed: bootRemoved }, 'pruned old request logs at boot');
  const stopRetention = startRetentionSweeper(ctx, {
    onSweep: (removed) => {
      if (removed > 0) app.log.info({ removed }, 'pruned old request logs');
    },
  });

  // FEAT-07: bound the drain; `app.close()` also runs the `onClose` hook that stops
  // the scheduler and closes the database (flushing the WAL).
  registerGracefulShutdown(app, {
    timeoutMs: 10_000,
    onShutdownStart: stopRetention,
  });
}

void main();
