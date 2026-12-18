'use strict';

const { FileStore } = require('./fileStore');
const { MysqlStore } = require('./mysqlStore');
const { IndexedStore } = require('./indexed');

async function createStore(cfg) {
  let inner;
  if (cfg.dbDriver === 'mysql') inner = new MysqlStore(cfg);
  else if (cfg.dbDriver === 'file') inner = new FileStore(cfg);
  else throw new Error(`不支持的 DB_DRIVER: ${cfg.dbDriver}`);
  await inner.init();
  return new IndexedStore(inner);
}

module.exports = { createStore, FileStore, MysqlStore, IndexedStore };
