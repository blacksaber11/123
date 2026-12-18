'use strict';

/**
 * 恢复：
 *  - file：node scripts/restore.js <备份文件.json>（校验 sha256 与快照 checksum 后替换快照并清空日志）
 *  - mysql：node scripts/restore.js <备份文件.sql> --yes（校验 .sha256 后通过 mysql 客户端导入）
 * 恢复前请停止服务；恢复后执行 npm run migrate && npm run seed 校验。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { buildConfig } = require('../src/env');

function sha256Text(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

function main() {
  const config = buildConfig();
  const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const fileArg = args[0];
  if (!fileArg) throw new Error('请指定备份文件路径');
  const file = path.resolve(fileArg);
  if (!fs.existsSync(file)) throw new Error('备份文件不存在: ' + file);
  const shaFile = file + '.sha256';
  const expected = fs.existsSync(shaFile) ? fs.readFileSync(shaFile, 'utf8').trim() : null;
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (expected && expected !== actual) throw new Error('备份文件 sha256 校验失败，拒绝恢复');
  if (config.dbDriver === 'file') {
    const raw = fs.readFileSync(file, 'utf8');
    const env = JSON.parse(raw);
    if (env.format !== 1 || !env.data) throw new Error('备份文件格式错误');
    const dataChecksum = sha256Text(JSON.stringify(env.data));
    if (dataChecksum !== env.checksum) throw new Error('快照内部 checksum 校验失败，拒绝恢复');
    fs.mkdirSync(config.dataDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    if (fs.existsSync(path.join(config.dataDir, 'cps-data.json'))) {
      fs.copyFileSync(path.join(config.dataDir, 'cps-data.json'), path.join(config.dataDir, `cps-data.pre-restore-${stamp}.json`));
    }
    const tmp = path.join(config.dataDir, 'cps-data.json.restore-tmp');
    fs.writeFileSync(tmp, raw, { mode: 0o600 });
    fs.renameSync(tmp, path.join(config.dataDir, 'cps-data.json'));
    try { fs.truncateSync(path.join(config.dataDir, 'cps-journal.ndjson'), 0); } catch {}
    console.log(`[restore] file snapshot restored -> ${path.join(config.dataDir, 'cps-data.json')}`);
    return;
  }
  if (!process.argv.includes('--yes')) throw new Error('MySQL 恢复将覆盖目标库，请追加 --yes 确认');
  const env = { ...process.env };
  if (config.mysql.password) env.MYSQL_PWD = config.mysql.password;
  const r = spawnSync('mysql', [`-h${config.mysql.host}`, `-P${config.mysql.port}`, `-u${config.mysql.user}`, config.mysql.database], {
    input: fs.readFileSync(file), env, maxBuffer: 1024 * 1024 * 512, encoding: 'utf8'
  });
  if (r.error) throw new Error('mysql 客户端执行失败：' + r.error.message);
  if (r.status !== 0) throw new Error('恢复失败：' + String(r.stderr || '').slice(0, 300));
  console.log('[restore] mysql restored from', file);
}

try { main(); } catch (e) { console.error('[restore] failed:', e.message); process.exit(1); }
