'use strict';

/**
 * 门店搜索验收脚本（只读调用线上公开接口）：
 *   node scripts/acceptance/store-search.js [baseUrl]
 * 验收点：
 *   1) 默认全部（不传 scene）搜「十足便利店 / 好想来」命中真实门店，且不再出现标题沾边噪音；
 *   2) 即使在团购/外卖/闪购分类下，门店命中也不被场景过滤掉；
 *   3) 单门店精确搜索可命中，二次搜索命中本地门店索引（storeIndex.tableMatches > 0）；
 *   4) 接口耗时可接受，无 30s 超时；
 *   5) 无门店城市不伪造结果（返回空或同类推荐，不出现其他城市门店冒充本地）。
 */
const https = require('node:https');
const http = require('node:http');

const BASE = (process.argv[2] || 'https://sljh.qining.xin').replace(/\/$/, '');
let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS  ' + name + (detail ? '  · ' + String(detail).slice(0, 180) : '')); }
  else { fail += 1; failures.push(name + (detail ? ' | ' + String(detail).slice(0, 240) : '')); console.log('FAIL  ' + name + (detail ? '  · ' + String(detail).slice(0, 240) : '')); }
}

function getJson(path, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const u = new URL(BASE + path);
    const lib = u.protocol === 'https:' ? https : http;
    const started = Date.now();
    const req = lib.get({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, headers: { Accept: 'application/json' }, timeout: timeoutMs
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* ignore */ }
        resolve({ status: res.statusCode, json, raw: buf, ms: Date.now() - started });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, raw: 'timeout', ms: Date.now() - started }); });
    req.on('error', (e) => resolve({ status: 0, json: null, raw: String(e.message), ms: Date.now() - started }));
  });
}

async function search(params) {
  const qs = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&');
  const r = await getJson('/api/search?' + qs, 12000);
  const data = (r.json && (r.json.data || r.json)) || {};
  return { ...r, data, items: Array.isArray(data.items) ? data.items : [], groups: Array.isArray(data.storeGroups) ? data.storeGroups : [] };
}

function namesOf(res) {
  return res.groups.map(g => g.storeName).filter(Boolean);
}
function anyNoise(res, kw) {
  // 标题含 kw 但门店名不含 kw 的条目（标题沾边噪音）
  return res.items.filter(it => {
    const title = String(it.title || '');
    const store = String(it.storeName || it.shopName || '');
    return title.includes(kw) && !store.includes(kw) && !String(it.brand || '').includes(kw);
  });
}

(async () => {
  const targets = [
    { city: '杭州市', kw: '十足便利店', expect: '十足便利店', scenes: ['', 'groupbuy', 'instant'] },
    { city: '苏州市', kw: '十足便利店', expect: '十足便利店', scenes: [''] },
    { city: '宁波市', kw: '十足便利店', expect: '十足便利店', scenes: [''] },
    { city: '杭州市', kw: '好想来', expect: '好想来', scenes: ['', 'groupbuy', 'instant'] },
    { city: '南京市', kw: '好想来', expect: '好想来', scenes: [''] },
    { city: '苏州市', kw: '好想来', expect: '好想来', scenes: [''] }
  ];
  for (const t of targets) {
    for (const scene of t.scenes) {
      const label = `${t.city}/${t.kw}${scene ? '/' + scene : '/全部'}`;
      const res = await search({ q: t.kw, city: t.city, scene, page: 1, pageSize: 20, sort: 'relevance' });
      const hit = namesOf(res).some(n => n.includes(t.expect)) || res.items.some(it => String(it.storeName || it.shopName || '').includes(t.expect));
      check(`命中门店 ${label}`, res.status === 200 && hit, `http=${res.status} ms=${res.ms} total=${res.data.total} groups=${namesOf(res).slice(0, 4).join(' / ')} live=${JSON.stringify(res.data.liveSearch || {})}`);
      const noise = anyNoise(res, t.kw);
      check(`无标题沾边噪音 ${label}`, noise.length === 0, noise.slice(0, 3).map(x => `${x.storeName || x.shopName} | ${String(x.title).slice(0, 20)}`).join(' ; '));
      check(`耗时<10s ${label}`, res.status === 200 && res.ms < 10000, `ms=${res.ms}`);
      if (res.data.storeIndex) console.log('      storeIndex=' + JSON.stringify(res.data.storeIndex));
    }
  }

  // 单门店精确搜索 + 门店索引沉淀验证
  const exactName = '十足便利店（杭州华联大厦店）';
  const first = await search({ q: exactName, city: '杭州市', page: 1, pageSize: 20, sort: 'relevance' });
  const firstHit = namesOf(first).some(n => n.includes('十足便利店')) || first.items.some(it => String(it.storeName || '').includes('十足便利店'));
  check('单门店精确搜索命中', first.status === 200 && firstHit, `http=${first.status} ms=${first.ms} groups=${namesOf(first).slice(0, 3).join(' / ')}`);
  const second = await search({ q: exactName, city: '杭州市', page: 1, pageSize: 20, sort: 'relevance' });
  const idx = second.data.storeIndex || {};
  check('搜索即入门店索引（二次搜索命中本地门店索引）', second.status === 200 && Number(idx.tableMatches) > 0, `tableMatches=${idx.tableMatches} focused=${idx.focused} upserted=${idx.upserted} ms=${second.ms}`);

  // 团购场景搜十足便利店：不能出现“咖位十足”等噪音（门店命中优先）
  const gb = await search({ q: '十足便利店', city: '杭州市', scene: 'groupbuy', page: 1, pageSize: 20, sort: 'relevance' });
  const gbNoise = anyNoise(gb, '十足便利店');
  check('团购场景门店优先且过滤噪音', gb.status === 200 && gbNoise.length === 0 && (namesOf(gb).some(n => n.includes('十足便利店')) || gb.items.some(it => String(it.storeName || '').includes('十足便利店'))), `groups=${namesOf(gb).slice(0, 4).join(' / ')} noise=${gbNoise.length}`);

  // 无门店城市不伪造：搜一个极冷门词应不出现跨城冒充的十足门店
  const none = await search({ q: '十足便利店', city: '上海市', page: 1, pageSize: 10, sort: 'relevance' });
  const fakeLocal = none.items.filter(it => String(it.city || '') && String(it.city) !== '上海市' && String(it.storeName || '').includes('十足便利店'));
  check('无门店城市不跨城伪造门店', none.status === 200 && fakeLocal.length === 0, `items=${none.items.length} total=${none.data.total}`);

  console.log(`\n验收结果：PASS=${pass} FAIL=${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
})().catch((e) => { console.error('acceptance crashed:', e); process.exit(1); });
