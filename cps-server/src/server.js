'use strict';

const { createApp } = require('./app');
const { createScheduler } = require('./jobs');

async function main() {
  const app = await createApp();
  const addr = await app.listen();
  console.log(JSON.stringify({ level: 'info', msg: 'cps-server started', env: app.config.nodeEnv, driver: app.config.dbDriver, host: addr.host, port: addr.port }));
  let scheduler = null;
  if (process.env.JOBS_ENABLED !== 'false') {
    scheduler = createScheduler(app.ctx, { intervalMs: Number(process.env.JOBS_INTERVAL_MS || 60000) });
    scheduler.start();
  }
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
    if (scheduler) scheduler.stop();
    const force = setTimeout(() => process.exit(1), 10000);
    force.unref?.();
    try {
      await app.close();
      process.exit(0);
    } catch (e) {
      console.error('shutdown error', e.message);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error(JSON.stringify({ level: 'error', msg: 'unhandledRejection', error: String(reason && reason.message || reason) }));
  });
  process.on('uncaughtException', (err) => {
    console.error(JSON.stringify({ level: 'error', msg: 'uncaughtException', error: err.message, stack: err.stack }));
    shutdown('uncaughtException');
  });
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'fatal', msg: 'failed to start', error: e.message }));
  process.exit(1);
});
