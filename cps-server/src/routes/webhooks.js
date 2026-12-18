'use strict';

const ordersSvc = require('../services/orders');

function registerWebhookRoutes(router) {
  router.post('/api/webhooks/channel/:channel', { auth: 'none', webhook: true, signed: false, rate: 'webhook' }, async (h) => {
    // 有界并发闸门削峰：超出处理能力返回 503，联盟渠道按重试策略重发，避免集中回调打垮数据库
    return h.ctx.webhookGate.run(() => ordersSvc.processChannelWebhook(h.ctx, h.params.channel, h.rawBody, h.req.headers, h.body || {}, h.meta.ip));
  });
}

module.exports = { registerWebhookRoutes };
