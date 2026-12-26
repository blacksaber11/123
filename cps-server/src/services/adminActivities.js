'use strict';

/**
 * 管理端活动中心服务：
 * - 一键同步聚推客（CPS 平台）给推广商的活动；
 * - 手动执行活动/链接清理巡检；
 * - 为某个活动生成可直接参与/预览的推广链接（不占用用户 click_logs）。
 */
const crypto = require('node:crypto');
const { badRequest, notFound } = require('../util');
const { audit } = require('./config');
const { decryptField } = require('../security/crypto');
const jutuike = require('../integrations/jutuike');
const jutuikeSync = require('../integrations/jutuikeSync');
const activityMaintenance = require('./activityMaintenance');

async function syncCpsActivities(ctx, actor, meta = {}) {
  const channel = await ctx.store.get('channels', 'jutuike');
  if (!channel) throw badRequest('聚推客渠道尚未配置');
  const res = await jutuikeSync.syncActivities(ctx, channel, { maxPages: 5 });
  await ctx.store.transaction(async (tx) => {
    await audit(tx, {
      action: 'activities_sync', module: 'catalog', actor, target: 'jutuike',
      detail: { fetched: res.fetched || 0, upserted: res.upserted || 0, offline: res.offline || 0 },
      ip: meta.ip, requestId: meta.requestId
    });
  });
  return { ok: true, ...res, syncedAt: Date.now() };
}

async function maintainActivities(ctx, actor, input = {}, meta = {}) {
  const res = await activityMaintenance.runActivityMaintenance(ctx, {
    probe: input.probe !== false,
    probeLimit: Number(input.probeLimit) || 6
  });
  await ctx.store.transaction(async (tx) => {
    await audit(tx, {
      action: 'activities_maintain', module: 'catalog', actor, target: 'activities',
      detail: { expiredOffline: res.expiredOffline, productsOffline: res.productsOffline, linkChecked: res.linkChecked, linkOffline: res.linkOffline },
      ip: meta.ip, requestId: meta.requestId
    });
  });
  return { ok: true, summary: res };
}

async function previewActivityLink(ctx, actor, activityId, meta = {}) {
  const id = String(activityId || '').trim();
  const act = await ctx.store.get('activities', id);
  if (!act) throw notFound('活动不存在');
  if (act.status !== 'online') throw badRequest('活动已下线或已结束，请先同步更新活动');
  let out = { ok: true, id: act.id, title: act.title || '', platform: act.platform || '', scene: act.scene || '', actionType: 'h5', url: '', copyCode: '', miniPath: '', appId: '' };
  const directUrl = String(act.entryUrl || act.h5Url || act.url || '').trim();
  if (Number(act.actId) > 0 && (act.source === 'jutuike' || act.channelKey === 'jutuike' || !directUrl)) {
    const channel = await ctx.store.get('channels', 'jutuike');
    if (!channel || channel.status !== 'connected') throw badRequest('聚推客渠道未接入，无法生成参与链接');
    const enc = channel.config && channel.config.apiKey;
    const apiKey = enc ? decryptField(enc, ctx.config.fieldKey) : '';
    if (!apiKey) throw badRequest('聚推客 API Key 未配置或解密失败');
    const sid = 'adm' + crypto.randomBytes(8).toString('hex');
    const link = await jutuike.generateLink({ apiKey, sid, actId: Number(act.actId) });
    const h5 = link.h5 || link.url || '';
    const weApp = link.we_app_info || link.weAppInfo || null;
    const miniAppId = weApp && (weApp.app_id || weApp.appId || weApp.miniAppId) || '';
    const miniPath = weApp && (weApp.page_path || weApp.path || weApp.miniPath) || '';
    out = {
      ...out,
      actionType: miniAppId ? 'mini_program' : 'h5',
      url: h5 || link.long_h5 || link.longUrl || '',
      copyCode: link.tkl || link.tpwd || link.tp_wd || '',
      miniAppId, miniPath,
      sid,
      message: '已生成参与链接（仅用于管理端预览/参与，不记录用户归因）'
    };
    if (!out.url && !out.miniAppId && !out.copyCode && (link.miniCode || link.mini_code || link.mini_code_url)) {
      out.qrcodeUrl = link.miniCode || link.mini_code || link.mini_code_url;
      out.actionType = 'qrcode';
    }
  } else if (directUrl) {
    out.url = directUrl;
    out.actionType = 'h5';
  }
  if (!out.url && !out.miniAppId && !out.copyCode && !out.qrcodeUrl) throw badRequest('该活动暂无可用的参与链接');
  await ctx.store.transaction(async (tx) => {
    await audit(tx, {
      action: 'activity_preview_link', module: 'catalog', actor, target: act.id,
      detail: { actionType: out.actionType, hasUrl: !!out.url, hasCode: !!out.copyCode },
      ip: meta.ip, requestId: meta.requestId
    });
  });
  return out;
}

/** 管理端控制活动是否在用户端活动广场展示（不改变活动上下架状态） */
async function setActivityDisplay(ctx, actor, activityId, input = {}, meta = {}) {
  const id = String(activityId || '').trim();
  const enabled = !(input.enabled === false || input.enabled === 'false' || input.enabled === 0 || input.enabled === '0');
  const saved = await ctx.store.transaction(async (tx) => {
    const cur = await tx.get('activities', id);
    if (!cur) throw notFound('活动不存在');
    const next = await tx.update('activities', id, { displayEnabled: enabled, updatedAt: Date.now() }, { expectedVersion: cur._v });
    await audit(tx, {
      action: 'activity_display_update', module: 'catalog', actor, target: id,
      detail: { from: cur.displayEnabled !== false, to: enabled }, ip: meta.ip, requestId: meta.requestId
    });
    return next;
  });
  try { if (ctx.cache && ctx.cache.invalidatePrefix) ctx.cache.invalidatePrefix('catalog:'); } catch (e) {}
  return { ok: true, id, displayEnabled: saved.displayEnabled !== false };
}

async function setActivityStatus(ctx, actor, activityId, input = {}, meta = {}) {
  const id = String(activityId || '').trim();
  const status = input.status === 'online' ? 'online' : 'offline';
  const saved = await ctx.store.transaction(async (tx) => {
    const cur = await tx.get('activities', id);
    if (!cur) throw notFound('活动不存在');
    if (status === 'online' && cur.endAt && Number(cur.endAt) <= Date.now()) throw badRequest('活动已过期，无法重新上架，请先续期');
    const next = await tx.update('activities', id, {
      status,
      offlineReason: status === 'online' ? null : 'admin_offline',
      offlineAt: status === 'online' ? null : Date.now(),
      updatedAt: Date.now()
    }, { expectedVersion: cur._v });
    await audit(tx, {
      action: 'activity_status_update', module: 'catalog', actor, target: id,
      detail: { from: cur.status || '', to: status }, ip: meta.ip, requestId: meta.requestId
    });
    return next;
  });
  try { if (ctx.cache && ctx.cache.invalidatePrefix) ctx.cache.invalidatePrefix('catalog:'); } catch (e) {}
  return { ok: true, id, status: saved.status };
}

module.exports = { syncCpsActivities, maintainActivities, previewActivityLink, setActivityStatus, setActivityDisplay };
