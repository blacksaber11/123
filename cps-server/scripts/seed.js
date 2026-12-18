'use strict';

/**
 * 初始化默认配置 / 渠道 / 商品与管理员账号（幂等）。
 * 生产环境必须显式设置 SEED_ADMIN_PASSWORD，且不会写入演示渠道密钥与 123456 演示账号。
 * 用法：npm run seed
 */
const { buildConfig } = require('../src/env');
const { createStore } = require('../src/store');
const { ensureDefaults } = require('../src/services/seed');

async function main() {
  const config = buildConfig();
  if (config.isProd) {
    if (!config.seedAdmin.password || config.seedAdmin.password.length < 10) {
      console.error('[seed] 生产环境必须设置 SEED_ADMIN_PASSWORD（至少 10 位且含字母数字），已中止');
      process.exit(1);
    }
  }
  const store = await createStore(config);
  const ctx = { config, store };
  await ensureDefaults(ctx, {
    demo: !config.isProd,
    channels: !config.isProd,
    admins: true,
    onlySuperAdmin: config.isProd
  });
  const counts = {
    admins: (await store.list('admin_users')).length,
    channels: (await store.list('channels')).length,
    products: (await store.list('products')).length,
    activities: (await store.list('activities')).length,
    configs: (await store.list('configs')).length
  };
  console.log('[seed] done', JSON.stringify(counts), 'driver=' + config.dbDriver);
  if (!config.isProd) console.log('[seed] 开发演示后台账号：admin/123456（超管）、finance/123456（财务）、service/123456（客服）');
  await store.close();
}

main().catch((e) => { console.error('[seed] failed:', e.message); process.exit(1); });
