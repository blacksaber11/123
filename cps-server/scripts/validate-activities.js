'use strict';

/**
 * CPS 活动每日有效性校验脚本：
 * 1) 同步聚推客活动（新增 / 更新）；
 * 2) 逐个调用转链接口核验活动是否能正常展开参与，上游返回活动结束/暂停推广/不存在时自动下线剔除；
 * 3) 之前因上游不可用下线的活动重新探测，恢复可用则重新上线；
 * 4) 过期活动下线并清理对应合成活动商品。
 *
 * 用法：node scripts/validate-activities.js [--no-sync] [--concurrency=4]
 */
const path = require('node:path');
const { loadEnvFile, buildConfig } = require('../src/env');
const { createStore } = require('../src/store');
const jutuikeSync = require('../src/integrations/jutuikeSync');
const activityMaintenance = require('../src/services/activityMaintenance');

async function main() {
  loadEnvFile(path.join(__dirname, '..', '.env'));
  const config = buildConfig({ NODE_ENV: process.env.NODE_ENV || 'production' });
  const store = await createStore(config);
  const ctx = { store, config };
  const args = process.argv.slice(2);
  const noSync = args.includes('--no-sync');
  const concurrencyArg = args.find(a => a.startsWith('--concurrency='));
  const concurrency = concurrencyArg ? Number(concurrencyArg.split('=')[1]) || 4 : 4;

  const channel = await store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected') {
    console.error('聚推客渠道未连接，无法校验活动');
    process.exit(1);
  }

  const out = { startedAt: new Date().toISOString() };
  if (!noSync) {
    out.synced = await jutuikeSync.syncActivities(ctx, channel, { maxPages: 20, pageSize: 100 });
  }
  out.probed = await activityMaintenance.probeAllActivities(ctx, { concurrency });
  out.maintenance = await activityMaintenance.runActivityMaintenance(ctx, { probe: false });

  const acts = await store.list('activities');
  const now = Date.now();
  out.online = acts.filter(a => a && a.status === 'online' && (!a.endAt || Number(a.endAt) > now)).length;
  out.offline = acts.filter(a => a && a.status !== 'online').length;
  out.total = acts.length;
  out.finishedAt = new Date().toISOString();
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

main().catch((e) => {
  console.error('活动校验失败：', (e && e.stack) || e);
  process.exit(1);
});
