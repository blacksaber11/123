'use strict';
/**
 * 电商全品类商品扩充（定时任务）：用聚推客 /union/search 按“全品类关键词”实时检索京东/拼多多商品并落库。
 *  - 解决本地同步只覆盖头部热销、长尾品类（冰箱/电视/数码/美妆/母婴/家纺等）商品太少的问题；
 *  - 同一商品按「标题+店铺」生成稳定 ID 去重，可重复执行；
 *  - 每次默认全量关键词 × 2 页 ≈ 3000+ 商品，API 有 10 分钟级缓存，按需增量补齐。
 *
 * 用法：node scripts/expandEcCatalog.js [--pages=2] [--sources=jd,pdd] [--delay=80] [--max-keywords=0]
 */
const path = require('node:path');
const { buildConfig, loadEnvFile } = require('../src/env');
const { createStore } = require('../src/store');
const channelSync = require('../src/integrations/channelSync');
const jutuike = require('../src/integrations/jutuike');
const jutuikeSync = require('../src/integrations/jutuikeSync');

const ROOT = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT, '.env'));

function arg(name, def) {
  const hit = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const idx = hit.indexOf('=');
  return idx >= 0 ? hit.slice(idx + 1) : true;
}

const KEYWORDS = Array.from(new Set([
  // 大家电 / 厨电 / 小家电
  '冰箱', '洗衣机', '空调', '电视', '热水器', '油烟机', '燃气灶', '洗碗机', '消毒柜', '扫地机器人', '吸尘器', '电风扇', '取暖器', '净水器',
  '电饭煲', '空气炸锅', '微波炉', '破壁机', '电水壶', '吹风机', '剃须刀', '电动牙刷', '电热毯', '加湿器', '挂烫机', '投影仪',
  // 数码 / 手机 / 电脑 / 配件
  '手机', '平板电脑', '笔记本电脑', '显示器', '耳机', '蓝牙音箱', '智能手表', '充电宝', '数据线', '键盘', '鼠标', '路由器', '摄像头', '相机', '无人机', '游戏机', '内存卡', '硬盘',
  // 食品 / 生鲜 / 酒水
  '零食', '坚果', '饼干', '糖果', '牛奶', '饮料', '咖啡', '茶叶', '白酒', '啤酒', '大米', '食用油', '调味品', '自热火锅', '方便面', '水果', '牛肉干',
  // 日化 / 家清 / 个护美妆
  '抽纸', '卷纸', '洗衣液', '洗发水', '沐浴露', '牙膏', '护肤品', '面膜', '口红', '香水', '防晒霜', '洗洁精', '垃圾袋', '收纳箱',
  // 母婴 / 玩具 / 童装
  '奶粉', '尿不湿', '婴儿车', '玩具', '童装', '儿童书包',
  // 服饰 / 鞋包 / 运动户外
  '男装', '女装', '运动鞋', '箱包', '内衣', '袜子', '羽绒服', '卫衣', '牛仔裤', '帽子', '围巾',
  // 家纺 / 家居 / 厨具 / 灯具 / 五金
  '家纺', '四件套', '枕头', '被子', '窗帘', '地垫', '厨具', '锅具', '餐具', '水杯', '保温杯', '灯具', '台灯', '五金工具', '电动工具', '收纳柜',
  // 汽车 / 宠物 / 图书文具 / 健身 / 保健
  '汽车用品', '行车记录仪', '宠物粮', '猫砂', '图书', '文具', '健身器材', '瑜伽垫', '户外帐篷', '登山鞋', '雨伞', '眼镜', '手表', '保健品', '维生素',
  // 长尾品类补充：家具 / 清洁电器 / 厨房小电 / 个护 / 家纺 / 宠物 / 户外运动 / 食品饮料
  '沙发', '床垫', '衣柜', '书桌', '餐桌', '鞋柜', '餐边柜', '置物架',
  '洗地机', '空气净化器', '除湿机', '电烤箱', '电煮锅', '豆浆机', '电磁炉', '榨汁机', '咖啡机', '挂烫机',
  '落地灯', '吸顶灯', '浴巾', '毛巾', '牙刷', '牙线', '护手霜', '身体乳', '染发剂', '润唇膏',
  '凉席', '蚊帐', '拖鞋', '拖鞋男', '雨衣', '宠物零食', '狗粮', '猫抓板', '猫窝', '仓鼠笼',
  '哑铃', '跳绳', '瑜伽服', '冲锋衣', '登山包', '露营椅', '保温饭盒', '饮用水', '气泡水', '酸奶', '巧克力', '果冻'
]));

// 高频搜索品类额外深挖（京东翻到第 4~8 页）：避免“冰箱/空调/抽纸”等大词滑到底只有两三页商品
const DEEP_KEYWORDS = ['冰箱', '洗衣机', '空调', '电视', '手机', '抽纸', '洗衣液', '洗发水', '零食', '牛奶', '面膜', '奶粉', '运动鞋', '四件套', '锅具'];

(async () => {
  const pages = Math.max(1, Math.min(3, Number(arg('pages', 2)) || 2));
  const sources = String(arg('sources', 'jd,pdd')).split(',').map(s => s.trim().toLowerCase()).filter(s => ['jd', 'pdd', 'taobao'].includes(s));
  const delayMs = Math.max(0, Math.min(1000, Number(arg('delay', 80)) || 0));
  const maxKeywords = Math.max(0, Number(arg('max-keywords', 0)) || 0);
  const keywords = maxKeywords ? KEYWORDS.slice(0, maxKeywords) : KEYWORDS;
  const config = buildConfig({ ...process.env, NODE_ENV: process.env.NODE_ENV || 'production' });
  const store = await createStore(config);
  const ctx = { store, config, fetchImpl: fetch };
  const ch = await store.get('channels', 'jutuike');
  if (!ch || ch.status !== 'connected') { console.error('聚推客渠道未连接'); process.exit(1); }
  const cfg = channelSync.plainChannelConfig(ctx, ch);
  const pubId = String(cfg.pubId || cfg.enterpriseAccount || cfg.pub_id || '').replace(/[^\d]/g, '');
  const sid = String(cfg.sid || 'suanli').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'suanli';
  if (!pubId || !cfg.apiKey) { console.error('聚推客 apiKey/pub_id 未配置'); process.exit(1); }
  const t0 = Date.now();
  const stats = { apiCalls: 0, fetched: 0, inserted: 0, updated: 0, skipped: 0, errors: [] };
  const seenAll = new Set();
  const logProgress = () => {
    if ((stats.apiCalls % 40) === 0 && stats.apiCalls) {
      console.log(`[expandEc] api=${stats.apiCalls} fetched=${stats.fetched} +${stats.inserted} ~${stats.updated} (${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  };
  const fetchAndStore = async (source, kw, page) => {
    let res = { items: [] };
    try {
      stats.apiCalls += 1;
      res = await jutuike.searchEcommerceGoods({ pubId, sid, keyword: kw, source, page, pageSize: 20, timeoutMs: 8000, fetchImpl: fetch });
    } catch (e) {
      stats.errors.push(`${source}/${kw}/p${page}: ${String(e && e.message || e).slice(0, 80)}`);
      return -1;
    }
    const items = res.items || [];
    stats.fetched += items.length;
    if (!items.length) return 0;
    const now = Date.now();
    const docs = [];
    for (const g of items) {
      const g2 = Object.assign({}, g, {
        goodsName: g.goodsName || g.title || g.name || '',
        goodsThumbUrl: g.goodsThumbUrl || g.goodsImg || g.goodsImage || g.imageUrl || g.picUrl || '',
        price: g.price !== undefined ? g.price : (g.priceAfter !== undefined ? g.priceAfter : 0),
        marketPrice: g.marketPrice !== undefined ? g.marketPrice : (g.linePrice !== undefined ? g.linePrice : g.price),
        commission: g.commission !== undefined ? g.commission : (g.commissionAmount !== undefined ? g.commissionAmount : 0),
        commissionRate: g.commissionRate !== undefined ? g.commissionRate : (g.cosRatio !== undefined ? g.cosRatio : 0)
      });
      const doc = jutuikeSync.normalizeEcommerceProduct(g2, source, '', now);
      if (!doc || seenAll.has(doc.id)) { stats.skipped += 1; continue; }
      seenAll.add(doc.id);
      docs.push(doc);
    }
    if (docs.length) {
      try {
        for (let i = 0; i < docs.length; i += 20) {
          const chunk = docs.slice(i, i + 20);
          await store.transaction(async (tx) => {
            for (const d of chunk) {
              const existing = await tx.get('products', d.id);
              if (existing) {
                if (existing.manual) continue;
                await tx.update('products', d.id, Object.assign({}, d, { createdAt: existing.createdAt || now, updatedAt: now }), { expectedVersion: existing._v });
                stats.updated += 1;
              } else {
                await tx.insert('products', d.id, d);
                stats.inserted += 1;
              }
            }
          });
        }
      } catch (e) {
        stats.errors.push(`write/${kw}: ${String(e && e.message || e).slice(0, 80)}`);
      }
    }
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    return items.length;
  };
  const deepOnly = arg('deep-only', false) === true || arg('deep-only', '') === '1';
  if (!deepOnly) {
    for (const source of sources) {
      for (const kw of keywords) {
        for (let page = 1; page <= pages; page += 1) {
          const n = await fetchAndStore(source, kw, page);
          logProgress();
          if (n <= 0) break;
        }
      }
    }
  }
  // 热门品类深挖：京东额外翻到第 4~8 页，保证冰箱/空调/抽纸等高频搜索词有足够可翻页的商品储备
  for (const kw of DEEP_KEYWORDS) {
    for (let page = 4; page <= 8; page += 1) {
      const n = await fetchAndStore('jd', kw, page);
      logProgress();
      if (n <= 0) break;
    }
  }
  console.log(`[expandEc] 完成：${JSON.stringify({ ...stats, errors: stats.errors.slice(0, 5), errorCount: stats.errors.length })}，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
  try { if (store.close) await store.close(); } catch (e) {}
  process.exit(0);
})().catch((e) => { console.error('[expandEc] 失败：', e && e.stack || e); process.exit(1); });
