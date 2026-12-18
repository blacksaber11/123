'use strict';

/**
 * 备份：
 *  - file：先压缩快照，再复制到备份目录，生成 .sha256 与 manifest（含校验和）
 *  - mysql：调用 mysqldump 生成 .sql（权限 600）+ sha256 + manifest
 * 用法：npm run backup；环境变量 BACKUP_DIR 可指定备份目录，BACKUP_KEEP_DAYS 控制保留天数（默认 14）
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { buildConfig } = require('../src/env');
const { createStore } = require('../src/store');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function pruneOld(targetDir, keepDays) {
  const cutoff = Date.now() - keepDays * 86400000;
  let removed = 0;
  for (const name of fs.readdirSync(targetDir)) {
    const full = path.join(targetDir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff && /^cps-data-|^mysql-/.test(name)) { fs.unlinkSync(full); removed += 1; }
    } catch {}
  }
  return removed;
}

async function main() {
  const config = buildConfig();
  const rootDir = config.rootDir;
  const targetDir = path.resolve(rootDir, process.env.BACKUP_DIR || './backups');
  fs.mkdirSync(targetDir, { recursive: true });
  let result;
  if (config.dbDriver === 'file') {
    const store = await createStore(config);
    result = await store.backupTo(targetDir);
    await store.close();
    console.log(`[backup] file snapshot -> ${result.file} (${result.bytes} bytes) sha256=${result.checksum}`);
  } else {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(targetDir, `mysql-cps-${stamp}.sql`);
    const args = [
      `-h${config.mysql.host}`, `-P${config.mysql.port}`, `-u${config.mysql.user}`,
      '--single-transaction', '--routines', '--triggers', '--set-gtid-purged=OFF', config.mysql.database
    ];
    const env = { ...process.env };
    if (config.mysql.password) env.MYSQL_PWD = config.mysql.password;
    const r = spawnSync('mysqldump', args, { env, encoding: 'utf8', maxBuffer: 1024 * 1024 * 512 });
    if (r.error) throw new Error('mysqldump 执行失败：' + r.error.message);
    if (r.status !== 0) throw new Error('mysqldump 失败：' + String(r.stderr || '').slice(0, 300));
    fs.writeFileSync(file, r.stdout, { mode: 0o600 });
    const checksum = sha256File(file);
    fs.writeFileSync(file + '.sha256', checksum + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(targetDir, `manifest-${stamp}.json`), JSON.stringify({ file: path.basename(file), checksum, createdAt: new Date().toISOString(), driver: 'mysql', bytes: fs.statSync(file).size }, null, 2));
    result = { file, checksum };
    console.log(`[backup] mysql dump -> ${file} sha256=${checksum}`);
  }
  const removed = pruneOld(targetDir, Number(process.env.BACKUP_KEEP_DAYS || 14));
  if (removed) console.log(`[backup] pruned ${removed} old backup file(s)`);
}

main().catch((e) => { console.error('[backup] failed:', e.message); process.exit(1); });
