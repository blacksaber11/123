'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { jobReportFailure, jobClearFailure } = require('../src/jobs');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-job-alerts-')); }

test('定时任务失败告警去重：同一任务只保留一条 open 告警并累加次数，成功后自动闭环', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false'
  });
  const ctx = app.ctx;
  t.after(async () => { await app.close(); });

  const openAlerts = async () => (await ctx.store.list('alerts', a => a && a.status === 'open' && a.title === '定时任务失败：maintain_activities'));

  // 连续失败 3 次（含 _startup 补跑名）只产生 1 条 open 告警，次数累加
  await jobReportFailure(ctx, 'maintain_activities', new Error('Deadlock found when trying to get lock; try restarting transaction'));
  await jobReportFailure(ctx, 'maintain_activities_startup', new Error('Lock wait timeout exceeded; try restarting transaction'));
  await jobReportFailure(ctx, 'maintain_activities', new Error('Deadlock found when trying to get lock; try restarting transaction'));

  let open = await openAlerts();
  assert.equal(open.length, 1);
  assert.equal(open[0].failCount, 3);
  assert.match(open[0].detail, /Deadlock/);

  // 其它任务的告警互不影响
  await jobReportFailure(ctx, 'product_patrol', new Error('Lock wait timeout exceeded'));
  const allOpen = await ctx.store.list('alerts', a => a && a.status === 'open' && typeof a.title === 'string' && a.title.startsWith('定时任务失败：'));
  assert.equal(allOpen.length, 2);

  // 任务成功一次即自动闭环
  await jobClearFailure(ctx, 'maintain_activities');
  open = await openAlerts();
  assert.equal(open.length, 0);
  const resolved = await ctx.store.list('alerts', a => a && a.status === 'resolved' && a.title === '定时任务失败：maintain_activities');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].resolvedBy, 'scheduler');

  // 成功后再失败会重新建一条告警
  await jobReportFailure(ctx, 'maintain_activities', new Error('Deadlock found when trying to get lock'));
  open = await openAlerts();
  assert.equal(open.length, 1);
  assert.equal(open[0].failCount, 1);
});
