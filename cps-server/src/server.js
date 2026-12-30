'use strict';

const { createApp } = require('./app');
const { createScheduler } = require('./jobs');
const cityCatalog = require('./services/cityCatalog');

async function main() {
  // 独立任务进程（JOBS_ENABLED=true）固定监听独立的内部端口，避免被 --update-env 重置为 API 端口导致重复启动崩溃
  if (process.env.JOBS_ENABLED === 'true') {
    process.env.PORT = String(process.env.JOBS_PORT || 3101);
  }
  const app = await createApp();
  const addr = await app.listen();
  console.log(JSON.stringify({ level: 'info', msg: 'cps-server started', env: app.config.nodeEnv, driver: app.config.dbDriver, host: addr.host, port: addr.port }));
  let closing = false;
  let warmupTimer = null;
  let deepTimer = null;
  // 1) 先对重点城市做深度全量导入（完整同城供给：关键词/榜单/品牌深度翻页）；
  // 2) 深度导入结束后自动转入全城轻量预热（已同步城市按 TTL 跳过，可断点续跑）。
  // CITY_WARMUP=false 可关闭全部预热；CITY_DEEP_WARMUP=false 关闭重点城市深度导入
  const startLightWarmup = () => {
    try {
      if (process.env.CITY_WARMUP === 'false' || process.env.CITY_LIGHT_WARMUP === 'false') return;
      const st = cityCatalog.startWarmup(app.ctx, { delayMs: 500 });
      if (st.running) {
        console.log(JSON.stringify({ level: 'info', msg: 'city catalog warmup started', total: st.total }));
      }
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', msg: 'city catalog warmup failed', error: e && e.message ? e.message : String(e) }));
    }
  };
  const startDeepWarmup = () => {
    if (closing) return;
    try {
      if (process.env.CITY_WARMUP === 'false' || process.env.CITY_DEEP_WARMUP === 'false') {
        cityCatalog.prewarmSearchIndex(app.ctx).catch(() => {});
        startLightWarmup();
        return;
      }
      const started = cityCatalog.startWarmup(app.ctx, {
        deep: true,
        priorityOnly: true,
        maxCities: Number(process.env.CITY_DEEP_WARMUP_CITIES || 12),
        delayMs: 1500
      });
      if (started.running) {
        console.log(JSON.stringify({ level: 'info', msg: 'city catalog deep warmup started', total: started.total }));
      }
      let checks = 0;
      const poll = () => {
        deepTimer = setTimeout(() => {
          if (closing) return;
          if (cityCatalog.warmupStatus().running) {
            checks += 1;
            if (checks < 720) poll();
            return;
          }
          // 深度导入完成后把重点城市的关键词检索索引页预热进缓冲池，避免首次搜索冷盘扫描
          cityCatalog.prewarmSearchIndex(app.ctx).catch(() => {});
          startLightWarmup();
        }, 30000);
        deepTimer.unref?.();
      };
      poll();
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', msg: 'city catalog deep warmup failed', error: e && e.message ? e.message : String(e) }));
      cityCatalog.prewarmSearchIndex(app.ctx).catch(() => {});
      startLightWarmup();
    }
  };
  warmupTimer = setTimeout(startDeepWarmup, Number(process.env.CITY_DEEP_WARMUP_DELAY_MS || 15000));
  warmupTimer.unref?.();
  let scheduler = null;
  if (process.env.JOBS_ENABLED !== 'false') {
    scheduler = createScheduler(app.ctx, { intervalMs: Number(process.env.JOBS_INTERVAL_MS || 60000) });
    scheduler.start();
  }
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
    if (warmupTimer) clearTimeout(warmupTimer);
    if (deepTimer) clearTimeout(deepTimer);
    try { cityCatalog.stopWarmup(); } catch (e) {}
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
