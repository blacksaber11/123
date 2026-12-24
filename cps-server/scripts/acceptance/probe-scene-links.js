'use strict';
/** 12 品类真实转链抽检：每场景取第一个商品（有商品时）与第一个活动（有活动时）探测链接生成 */
const http = require('node:http');
const { buildSignHeaders } = require('/Users/raoxiaobao/Desktop/算力交易平台/cps-server/src/http/signing');
const BASE = 'http://127.0.0.1:3100';
function call(method, path, body, opts = {}) {
  return new Promise((resolve) => {
    const raw = body ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (raw) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(raw); }
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.signed && method !== 'GET') Object.assign(headers, buildSignHeaders(opts.csrf || '', method, path.split('?')[0], raw));
    const u = new URL(BASE + path);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, timeout: 25000 }, (res) => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => { let json = buf; try { json = JSON.parse(buf); } catch (e) {} resolve({ status: res.statusCode, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, json: { message: String(e.message) } }));
    if (raw) req.write(raw); req.end();
  });
}
(async () => {
  const login = await call('POST', '/api/auth/wx-login', { code: 'probe_scene_' + Date.now(), agreed: true, nickname: '场景抽检' });
  const { token, csrfToken: csrf } = login.json || {};
  const scenes = ['waimai', 'ec', 'groupbuy', 'instant', 'hotel', 'ticket', 'movie', 'ride', 'express', 'software', 'travel', 'price-tool'];
  const summary = [];
  for (const s of scenes) {
    const pr = await call('GET', '/api/products?scene=' + s + '&pageSize=1');
    const ar = await call('GET', '/api/activities?scene=' + s);
    const acts = Array.isArray(ar.json) ? ar.json : ((ar.json && ar.json.items) || []);
    const p = (pr.json && pr.json.items && pr.json.items[0]) || null;
    let pRes = null;
    if (p) {
      const lk = await call('POST', '/api/products/' + encodeURIComponent(p.id) + '/link', { platform: p.platform }, { token, csrf, signed: true });
      pRes = `product[${p.platform}] http=${lk.status} mode=${(lk.json && lk.json.linkMode) || ''} ${String((lk.json && lk.json.message) || (lk.json && lk.json.error) || '').slice(0, 36)}`;
    } else pRes = 'product n/a';
    let aRes = null;
    if (acts[0]) {
      const a = acts[0];
      const lk = await call('POST', '/api/activities/' + encodeURIComponent(a.id) + '/link', {}, { token, csrf, signed: true });
      aRes = `activity[${a.platform}] http=${lk.status} mode=${(lk.json && lk.json.linkMode) || ''} ${String((lk.json && lk.json.message) || (lk.json && lk.json.error) || '').slice(0, 36)}`;
    } else aRes = 'activity n/a';
    console.log(s.padEnd(10), '|', pRes, '|', aRes);
    summary.push({ s, pOk: pRes.includes('http=200'), aOk: aRes.includes('http=200'), pRes, aRes });
  }
  console.log('\n汇总:', summary.map(x => `${x.s}:${x.pOk ? 'P' : '-'}${x.aOk ? 'A' : '-'}`).join(' '));
})();
