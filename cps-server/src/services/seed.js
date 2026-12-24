'use strict';

const crypto = require('node:crypto');
const { CHANNEL_DEFS } = require('../domain/channels');
const { DEFAULT_CONFIG, normalizeConfig } = require('../domain/commission');
const { encryptField, hashPassword } = require('../security/crypto');
const { DEFAULT_LEVELS, DEFAULT_WITHDRAW_RULES, DEFAULT_RISK_RULES, DEFAULT_SYSTEM_PARAMS, DEFAULT_PRODUCT_POLICY } = require('./config');
const { PRODUCTS, ACTIVITIES } = require('../seed/catalog');

const DEMO_CHANNEL_CREDS = {
  pdd: { appKey: 'demo_pdd_appkey', appSecret: 'demo_pdd_secret', pId: 'demo_pid_1001', customParameters: 'ct' },
  meituan: { appKey: 'demo_meituan_appkey', secret: 'demo_meituan_secret', sid: 'demo_sid_2001', actId: '', wxAppId: '' },
  taobao: { appKey: 'demo_taobao_appkey', appSecret: 'demo_taobao_secret', pid: 'mm_demo_001', adzoneId: 'demo_adzone' },
  jd: { appKey: 'demo_jd_appkey', appSecret: 'demo_jd_secret', unionId: 'demo_union', positionId: 'demo_pos', subUnionId: '' },
  fliggy: { appKey: 'demo_fliggy_appkey', secret: 'demo_fliggy_secret', shId: 'demo_sh', srId: 'demo_sr', activityId: 'demo_act' },
  douyin_ec: { clientKey: 'demo_dyec_key', clientSecret: 'demo_dyec_secret', accessToken: 'demo_dyec_token', externalPid: 'demo_ext_pid' },
  douyin_local: { clientKey: 'demo_dylocal_key', clientSecret: 'demo_dylocal_secret', accessToken: 'demo_dylocal_token', trackId: 'demo_track' },
  vipshop: { appKey: 'demo_vipshop_appkey', appSecret: 'demo_vipshop_secret', pid: 'demo_vip_pid', channelId: 'demo_vip_channel' },
  jutuike: { apiKey: process.env.JUTUIKE_API_KEY || 'demo_jutuike_apikey', sid: process.env.JUTUIKE_SID || 'suanli', actId: '', enterpriseAccount: '490068', settlementMode: 'contract', feeRateBps: 0, enabledScenes: ['waimai', 'groupbuy', 'hotel', 'ticket', 'travel', 'instant', 'movie', 'ec', 'ride', 'express', 'software'], guideOnly: false }
};

/**
 * 幂等初始化默认配置 / 渠道 / 商品 / 演示账号。
 * production: 不写入演示密钥与默认密码账号；由部署脚本执行 npm run seed 并显式设置 SEED_ADMIN_PASSWORD。
 */
async function ensureDefaults(ctx, opts = {}) {
  const { store, config } = ctx;
  const demo = opts.demo === true || (!config.isProd && opts.demo !== false);
  const now = Date.now();
  await store.transaction(async (tx) => {
    const existingCommission = await tx.get('configs', 'commission');
    if (!existingCommission) {
      const cfg = normalizeConfig(DEFAULT_CONFIG);
      const initVersion = cfg.version;
      await tx.insert('configs', 'commission', { version: initVersion, config: { ...cfg, version: initVersion, publishedAt: now, publishedBy: 'system', reviewerId: 'system', reason: 'initial default' }, createdAt: now, updatedAt: now });
      await tx.insert('config_versions', newIdLocal('cv'), { key: 'commission', version: initVersion, status: 'published', payload: cfg, publishedBy: 'system', reviewerId: 'system', reason: 'initial default', createdAt: now });
    } else {
      // 分润规则升级：v1 旧默认 → v2 单层分佣；v4 及以下 → v5（自购45%、分享20/25/30%、团长5%、区域代理按已分佣10%）
      const old = existingCommission.config || {};
      const oldVersion = Number(existingCommission.version || 1);
      const isLegacyDefault = oldVersion < 2 && !old.rShareNormal
        && Number(old.rLeader) === 3000 && Number(old.capNormalBps) === 5000 && Number(old.rSelf && old.rSelf[1]) === 1000;
      const needV5Migration = oldVersion < 5;
      if (isLegacyDefault || needV5Migration) {
        const cfg = normalizeConfig(DEFAULT_CONFIG);
        const version = cfg.version;
        const reason = 'migrate to commission v5: 自购45%、分享20/25/30%、团长5%、区域代理按已分佣10%';
        await tx.update('configs', 'commission', {
          version,
          config: { ...cfg, version, publishedAt: now, publishedBy: 'system', reviewerId: 'system', reason },
          updatedAt: now
        }, { expectedVersion: existingCommission._v });
        const oldVersions = await tx.list('config_versions', d => d.key === 'commission' && d.status === 'published');
        for (const v of oldVersions) await tx.update('config_versions', v.id, { status: 'archived', archivedAt: now });
        await tx.insert('config_versions', newIdLocal('cv'), { key: 'commission', version, status: 'published', payload: cfg, publishedBy: 'system', reviewerId: 'system', reason, createdAt: now });
      }
    }
    if (!(await tx.get('configs', 'promoter_levels'))) {
      await tx.insert('configs', 'promoter_levels', { version: 1, config: { ...DEFAULT_LEVELS, version: 1 }, createdAt: now, updatedAt: now });
      await tx.insert('config_versions', newIdLocal('cv'), { key: 'promoter_levels', version: 1, status: 'published', payload: { ...DEFAULT_LEVELS, version: 1 }, publishedBy: 'system', reviewerId: 'system', createdAt: now });
    }
    for (const [key, value] of [['withdraw_rules', DEFAULT_WITHDRAW_RULES], ['risk_rules', DEFAULT_RISK_RULES], ['system', DEFAULT_SYSTEM_PARAMS], ['product_policy', DEFAULT_PRODUCT_POLICY]]) {
      if (!(await tx.get('system_params', key))) await tx.insert('system_params', key, { key, value, createdAt: now, updatedAt: now });
    }
    if (demo || opts.channels) {
      for (const def of CHANNEL_DEFS) {
        if (await tx.get('channels', def.key)) continue;
        const creds = DEMO_CHANNEL_CREDS[def.key] || {};
        const configObj = {};
        for (const f of def.configFields) {
          if (def.secretFields.includes(f)) configObj[f] = creds[f] ? encryptField(creds[f], config.fieldKey) : '';
          else configObj[f] = creds[f] !== undefined ? creds[f] : '';
        }
        // 测试夹具（demo）保持原演示渠道连通状态；真实环境（demo=false）一律按静态定义的真实状态初始化
        const demoConnected = demo && ['pdd', 'meituan', 'jutuike'].includes(def.key);
        const doc = {
          key: def.key, name: def.name, type: def.type,
          status: demo ? (demoConnected ? 'connected' : 'pending') : def.status,
          env: demo ? (demoConnected ? 'production' : 'sandbox') : def.env,
          config: configObj, settlementMode: configObj.settlementMode || null, feeRateBps: configObj.feeRateBps || 0,
          guideOnly: !!configObj.guideOnly, lastTestAt: null, lastTestOk: false, createdAt: now, updatedAt: now
        };
        await tx.insert('channels', def.key, doc);
        await tx.insert('aggregator_configs', def.key, { channelKey: def.key, type: def.type, settlementMode: doc.settlementMode, feeRateBps: doc.feeRateBps, enabledScenes: configObj.enabledScenes || def.scenes, guideOnly: doc.guideOnly, createdAt: now, updatedAt: now });
      }
      // 供应与场景
      if ((await tx.list('supply_channels')).length === 0) {
        const sceneNames = { ec: '电商隐藏券', waimai: '外卖红包 / 同店套餐', hotel: '酒店门票 / 同房型比价', groupbuy: '到店团购核销', ride: '打车加油', movie: '电影票', express: '快递优惠券', software: '软件会员' };
        for (const def of CHANNEL_DEFS) {
          const chDoc = await tx.get('channels', def.key);
          for (const scene of def.scenes) {
            const id = `${def.key}_${scene}`;
            await tx.insert('supply_channels', id, {
              channelKey: def.key, channelName: def.name, scene, sceneName: sceneNames[scene] || scene,
              status: chDoc ? chDoc.status : def.status, enabled: chDoc ? chDoc.status === 'connected' : def.status === 'connected',
              guideOnly: !!(chDoc && chDoc.guideOnly), createdAt: now, updatedAt: now
            });
          }
        }
        // 抖音电商精选券场景已包含在 douyin_ec 的 scenes 中，补充说明字段
        const dy = await tx.get('supply_channels', 'douyin_ec_ec');
        if (dy) await tx.update('supply_channels', 'douyin_ec_ec', { sceneName: '抖音电商精选券', note: '待接入；精选联盟不是穿山甲广告联盟', updatedAt: now });
      }
    }
    if (demo) {
      if ((await tx.list('products')).length === 0) {
        for (const p of PRODUCTS) {
          await tx.insert('products', p.id, {
            ...p, status: 'active', otherDeductCents: 0, channelType: (CHANNEL_DEFS.find(c => c.key === p.channelKey) || {}).type || 'direct',
            createdAt: now, updatedAt: now
          });
        }
      }
      if ((await tx.list('activities')).length === 0) {
        for (const a of ACTIVITIES) await tx.insert('activities', a.id, { ...a, createdAt: now, updatedAt: now });
      }
      if (!(await tx.get('resource_slots', 'home_main'))) {
        await tx.insert('resource_slots', 'home_main', { name: '首页精选流', position: 'home', productIds: PRODUCTS.map(p => p.id).slice(0, 10), enabled: true, createdAt: now, updatedAt: now });
      }
    }
    if (opts.admins !== false) {
      const existingAdmins = await tx.list('admin_users');
      if (existingAdmins.length === 0) {
        const accounts = [];
        if (demo) {
          accounts.push({ username: config.seedAdmin.username || 'admin', name: config.seedAdmin.name || '超级管理员', role: 'super_admin', password: config.seedAdmin.password || '123456' });
          if (!opts.onlySuperAdmin) {
            accounts.push({ username: 'finance', name: '财务专员', role: 'finance', password: '123456' });
            accounts.push({ username: 'service', name: '客服专员', role: 'service', password: '123456' });
          }
        } else if (config.seedAdmin.password) {
          if (config.isProd && (config.seedAdmin.password.length < 10 || !/[A-Za-z]/.test(config.seedAdmin.password) || !/\d/.test(config.seedAdmin.password))) {
            throw new Error('生产环境 SEED_ADMIN_PASSWORD 至少 10 位且需包含字母与数字');
          }
          accounts.push({ username: config.seedAdmin.username, name: config.seedAdmin.name, role: 'super_admin', password: config.seedAdmin.password });
        }
        for (const a of accounts) {
          await tx.insert('admin_users', newIdLocal('adm'), {
            username: a.username, name: a.name, role: a.role, status: 'active',
            passwordHash: hashPassword(a.password), failedAttempts: 0, lockedUntil: null, createdAt: now
          });
        }
      }
    }
  });
}

function newIdLocal(prefix) { return `${prefix}_${crypto.randomBytes(10).toString('hex')}`; }

module.exports = { ensureDefaults, DEMO_CHANNEL_CREDS };
