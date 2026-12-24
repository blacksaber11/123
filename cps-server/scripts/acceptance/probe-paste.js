'use strict';
const http = require('http');
const { buildSignHeaders } = require('/Users/raoxiaobao/Desktop/算力交易平台/cps-server/src/http/signing');
const BASE = 'http://127.0.0.1:3100';
let token = '', csrf = '';
function call(method, path, body, signed) {
  return new Promise((resolve, reject) => {
    const raw = body ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (raw) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(raw); }
    if (token) headers.Authorization = 'Bearer ' + token;
    if (signed && method !== 'GET') Object.assign(headers, buildSignHeaders(csrf, method, path.split('?')[0], raw));
    const req = http.request(BASE + path, { method, headers }, res => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', c => buf += c);
      res.on('end', () => { let j = buf; try { j = JSON.parse(buf); } catch (e) {} resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}
(async () => {
  const login = await call('POST', '/api/auth/wx-login', { code: 'paste_probe_001', agreed: true, nickname: '粘贴链路探测' }, false);
  token = login.json.token; csrf = login.json.csrfToken;

  const cases = [
    ['京东PC链接', 'https://item.jd.com/100000115674.html'],
    ['京东手机链接', '加购 https://item.m.jd.com/product/100000115674.html 京东自营'],
    ['京东分享文案', '【京东】高洁丝卫生巾 https://item.jd.com/100002193311.html 点击打开'],
    ['淘宝分享文案', '【淘宝】华夏万卷幼小衔接趣味诵读识字每日晨读 https://item.taobao.com/item.htm?id=123456789012 复制打开'],
    ['淘宝纯链接', 'https://item.taobao.com/item.htm?id=123456789012'],
    ['文本标题', '高洁丝 卫生巾']
  ];
  for (const [name, text] of cases) {
    const r = await call('POST', '/api/search/lookup', { text }, false);
    const j = r.json || {};
    const matches = j.matches || [];
    console.log('\n===', name, 'http', r.status, 'platform', j.sourcePlatform, 'itemId', j.itemId, 'kw', JSON.stringify(j.keyword || ''), 'matches', matches.length);
    if (matches[0]) {
      const m = matches[0];
      console.log('  first:', m.id, '|', m.platform, '|', String(m.title || '').slice(0, 26), '| ¥', m.price, '| shop', m.shopName || '');
      if (name === '京东PC链接') {
        const detail = await call('GET', '/api/products/' + encodeURIComponent(m.id), null, false);
        const lk = await call('POST', `/api/products/${encodeURIComponent(m.id)}/link`, { platform: '京东' }, true);
        const l = lk.json || {};
        console.log('  detail http', detail.status, 'title', String((detail.json && detail.json.title) || '').slice(0, 20));
        console.log('  link http', lk.status, JSON.stringify({ ok: l.ok, linkMode: l.linkMode, targetAppId: l.targetAppId, miniPath: (l.miniPath || '').slice(0, 110), clickToken: l.clickToken ? 'YES' : '', message: l.message || l.error || l.code }));
      }
    }
    if (j.note) console.log('  note:', String(j.note).slice(0, 120));
  }
})().catch(e => { console.error('ERR', e); process.exit(1); });
