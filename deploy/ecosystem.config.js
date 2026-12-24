/**
 * PM2 低负载部署（生产要求：DB_DRIVER=mysql、NODE_ENV=production；有 Redis 时配置 REDIS_URL）。
 * 当前无流量阶段按 1 个 API 进程 + 1 个定时任务进程部署，两台进程合计常驻内存约 150~300MB；
 * 后续流量上来再把 cps-api.instances 调到 2（PM2 cluster 自动分摊连接，MySQL 连接池按实例数计）。
 * - cps-api：承载 HTTP 请求，JOBS_ENABLED=false
 * - cps-jobs：1 个独立进程跑定时任务（订单同步/低频电商同步/对账/清理/告警），内部有锁防重复执行
 * 启动前：npm ci && NODE_ENV=production npm run migrate && NODE_ENV=production npm run seed
 * 启动：pm2 start deploy/ecosystem.config.js --env production && pm2 save
 */
module.exports = {
  apps: [
    {
      name: 'cps-api',
      cwd: '/opt/cps/cps-server',
      script: 'src/server.js',
      interpreter: '/opt/node22/bin/node',
      instances: 1,
      exec_mode: 'cluster',
      max_memory_restart: '360M',
      kill_timeout: 12000,
      listen_timeout: 8000,
      env_production: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3100,
        JOBS_ENABLED: 'false',
        REQUIRE_SIGNED_WRITES: 'true',
        COOKIE_SECURE: 'true',
        TRUST_PROXY: '1',
        MYSQL_POOL_SIZE: 5,
        CACHE_MAX_ENTRIES: '3000',
        CACHE_TTL_MS: '30000'
      }
    },
    {
      name: 'cps-jobs',
      cwd: '/opt/cps/cps-server',
      script: 'src/server.js',
      interpreter: '/opt/node22/bin/node',
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '360M',
      kill_timeout: 12000,
      env_production: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3101,
        JOBS_ENABLED: 'true',
        JOBS_INTERVAL_MS: 60000,
        REQUIRE_SIGNED_WRITES: 'true',
        COOKIE_SECURE: 'true',
        TRUST_PROXY: '1',
        MYSQL_POOL_SIZE: 3,
        CACHE_MAX_ENTRIES: '2000'
      }
    }
  ]
};
