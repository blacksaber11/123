'use strict';
/** 管理后台 / 性能 / 安全 验收探测（只读为主） */
const http = require('node:http');
const fs = require('node:fs');
const { buildSignHeaders } = require('/Users/raoxiaobao/Desktop/算力交易平台/cps-server/src/http/signing');
const BASE = 'http://127.0.0.1:3100';
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  · ' + String(detail).slice(0, 140) : '')); }
  else { fail++; failures.push(name + (detail ? ' | ' + String(detail).slice(0, 200) : '')); console.log('FAIL  ' + name + (detail ? '  · ' + String(detail).slice(0, 200) : '')); }
}
function call(method, path, body, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const raw = body ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (raw) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(raw); }
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.signed && method !== 'GET') Object.assign(headers, buildSignHeaders(opts.csrf || '', method, path.split('?')[0], raw));
    const u = new URL(BASE + path);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, timeout: 20000 }, (res) => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => { let json = buf; try { json = JSON.parse(buf); } catch (e) {} resolve({ status: res.statusCode, json, raw: buf, ms: Date.now() - t0 }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, json: null, raw: String(e.message), ms: Date.now() - t0 }));
    if (raw) req.write(raw);
    req.end();
  });
}
function hasForbidden(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj || '');
  return ['聚推客', '合作平台', '上游单号', '原平台', '归因', '直达', '佣金比例', '佣金基数'].find(w => s.includes(w)) || '';
}
(async () => {
  /* 管理端 */
  const login = await call('POST', '/api/admin/auth/login', { username: 'admin', password: '123456' });
  const admin = { token: login.json && login.json.token, csrf: login.json && login.json.csrfToken };
  check('ADMIN 管理员登录', login.status === 200 && !!admin.token, 'http=' + login.status);
  if (admin.token) {
    const paths = [
      ['/api/admin/dashboard', '仪表盘'],
      ['/api/admin/channels', '渠道管理'],
      ['/api/admin/products?pageSize=5', '商品管理'],
      ['/api/admin/activities?pageSize=5', '活动管理'],
      ['/api/admin/orders?pageSize=5', '订单管理'],
      ['/api/admin/withdrawals?pageSize=5', '提现管理'],
      ['/api/admin/withdraw-rules', '提现规则'],
      ['/api/admin/withdraw-batches', '待打款批次'],
      ['/api/admin/fund-reconciliation', '资金对账'],
      ['/api/admin/profit-flows?pageSize=5', '分润流水'],
      ['/api/admin/bean-accounts?pageSize=5', '金豆账户'],
      ['/api/admin/promoters?pageSize=5', '推客管理'],
      ['/api/admin/invites?pageSize=5', '邀请关系'],
      ['/api/admin/audit-logs?pageSize=5', '审计日志'],
      ['/api/admin/system/params', '系统参数'],
      ['/api/admin/configs/commission', '分佣配置'],
      ['/api/admin/risk-rules', '风控规则']
    ];
    for (const [p, name] of paths) {
      const r = await call('GET', p, null, admin);
      check('ADMIN ' + name + ' 可访问', r.status === 200, 'http=' + r.status + ' ' + r.ms + 'ms' + (r.status !== 200 ? ' ' + r.raw.slice(0, 80) : ''));
    }
    const channels = await call('GET', '/api/admin/channels', null, admin);
    const rawChannels = channels.raw || '';
    let rawSecret = '';
    try {
      const snap = JSON.parse(fs.readFileSync('/Users/raoxiaobao/Desktop/算力交易平台/cps-server/var/data/cps-data.json', 'utf8'));
      const ch = snap.data.channels.jutuike || {};
      rawSecret = (ch.config && ch.config.apiKey) || '';
    } catch (e) { /* 忽略 */ }
    check('SAFE 后台渠道接口不回显明文密钥', !!rawSecret && rawChannels.indexOf(rawSecret) < 0 && !/fieldKey/.test(rawChannels), 'secretLen=' + rawSecret.length);
    const audit = await call('GET', '/api/admin/audit-logs?pageSize=5', null, admin);
    check('ADMIN 审计日志有记录结构', audit.status === 200 && (Array.isArray(audit.json) ? true : (typeof audit.json.total === 'number' || Array.isArray(audit.json.items))), 'http=' + audit.status);
    // 越权访问：不带 admin token 访问管理接口
    const noAuth = await call('GET', '/api/admin/dashboard');
    check('SAFE 未登录不可访问管理后台', noAuth.status === 401 || noAuth.status === 403, 'http=' + noAuth.status);
    // 用户 token 访问管理接口
    const ulogin = await call('POST', '/api/auth/wx-login', { code: 'accept_perm_' + Date.now(), agreed: true, nickname: '权限测试' });
    const withUser = await call('GET', '/api/admin/dashboard', null, { token: ulogin.json && ulogin.json.token });
    check('SAFE 普通用户不可访问管理后台', withUser.status === 401 || withUser.status === 403, 'http=' + withUser.status);
  }

  /* 安全/错误处理 */
  const nf = await call('GET', '/api/products/not_exist_id_xyz');
  check('SAFE 不存在商品返回 404 且无堆栈', nf.status === 404 && !/at\s+\w+\s+\(|node_modules|\.js:\d+/.test(nf.raw || ''), 'http=' + nf.status);
  const bad = await call('POST', '/api/search/lookup', '{bad json');
  // 上面 body 是字符串，这里直接发原始非法 JSON 需要特殊处理，改为空文本校验
  const emptyPaste = await call('POST', '/api/search/lookup', { text: '' });
  check('SAFE 空粘贴返回 400 友好提示', emptyPaste.status === 400 && /请粘贴/.test(String((emptyPaste.json && emptyPaste.json.message) || '')), 'http=' + emptyPaste.status + ' msg=' + ((emptyPaste.json && emptyPaste.json.message) || ''));
  const unsigned = await call('POST', '/api/search/lookup', { text: 'x' }, { token: 'invalid.token.value' });
  check('SAFE 非法 token 不导致 500', unsigned.status > 0 && unsigned.status < 500, 'http=' + unsigned.status);

  /* 性能（本地基线） */
  const perfUser = await call('POST', '/api/auth/wx-login', { code: 'accept_perf_' + Date.now(), agreed: true, nickname: '性能测试' });
  const perfToken = perfUser.json && perfUser.json.token;
  const perfPaths = ['/api/home', '/api/products?scene=ec&platform=' + encodeURIComponent('京东') + '&pageSize=20', '/api/activities', '/api/withdraw/rules'];
  for (const p of perfPaths) {
    const times = [];
    let status = 0;
    for (let i = 0; i < 5; i++) { const r = await call('GET', p, null, p === '/api/withdraw/rules' ? { token: perfToken } : {}); times.push(r.ms); status = r.status; }
    times.sort((a, b) => a - b);
    const med = times[2];
    check('PERF ' + p.split('?')[0] + ' 响应中位数 < 800ms', status === 200 && med < 800, 'median=' + med + 'ms max=' + times[4] + 'ms');
  }
  // 首页响应体大小
  const home = await call('GET', '/api/home');
  check('PERF 首页响应体 < 300KB', (home.raw || '').length < 300 * 1024, 'size=' + Math.round((home.raw || '').length / 1024) + 'KB');

  console.log('\n============ 后台/性能/安全 汇总 ============');
  console.log(`PASS=${pass} FAIL=${fail}`);
  if (failures.length) failures.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
  process.exit(fail ? 1 : 0);
})();
