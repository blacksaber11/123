'use strict';

const ordersSvc = require('../services/orders');

function registerWebhookRoutes(router) {
  router.post('/api/webhooks/channel/:channel', { auth: 'none', webhook: true, signed: false, rate: 'webhook' }, async (h) => {
    // 有界并发闸门削峰：超出处理能力返回 503，联盟渠道按重试策略重发，避免集中回调打垮数据库
    return h.ctx.webhookGate.run(() => ordersSvc.processChannelWebhook(h.ctx, h.params.channel, h.rawBody, h.req.headers, h.body || {}, h.meta.ip));
  });
  // 微信支付商家转账回调：验签 + 解密后更新提现打款结果（轮询任务作为兜底）
  router.post('/api/webhooks/wechat-transfer', { auth: 'none', webhook: true, signed: false, rate: 'webhook' }, async (h) => {
    const wechatTransfer = require('../integrations/wechatTransfer');
    const withdrawSvc = require('../services/withdraw');
    try {
      const evt = wechatTransfer.parseNotify(h.ctx.config, h.req.headers, h.rawBody);
      const actor = { type: 'system', id: 'wechat_transfer_notify', name: '微信打款回调', role: 'system' };
      await withdrawSvc.applyWechatTransferEvent(h.ctx, evt, actor);
      return { code: 'SUCCESS', message: '成功' };
    } catch (e) {
      return { __status: e.status || 400, code: 'FAIL', message: String((e && e.message) || '回调处理失败').slice(0, 200) };
    }
  });
}

module.exports = { registerWebhookRoutes };
