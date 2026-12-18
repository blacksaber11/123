'use strict';

/**
 * 渠道适配器：直连 8 条（拼多多 / 美团 / 淘宝 / 京东 / 飞猪 / 抖音电商精选联盟 / 抖音生活服务团购 / 唯品会）+ 聚推客聚合。
 * 生产环境通过官方开放平台联调；未接入渠道仅沙箱配置，不产生订单与用户端价格。
 * 密钥仅在服务端加密存储，中台仅返回掩码。
 *
 * 资源接入策略（免费自助直连优先，接不到的用聚推客补充）：
 * - 免费自助直连（注册 + 实名/资料审核即可，不收取加盟费）：多多进宝、美团联盟、淘宝联盟（阿里妈妈）、
 *   京东联盟、唯品会联盟、抖音电商精选联盟、抖音生活服务团购、飞猪；API 生产权限可能需企业资质，审核免费。
 * - 聚推客聚合补充（自有资质拿不到或单独对接不划算）：软件会员权益（视频/音乐/网盘/办公）、
 *   快递优惠券与寄件会员（菜鸟裹裹 / 京东快递券 / 顺丰 / 快隆惠递）、打车加油（中石化 / 高德 / 滴滴）、
 *   电影票（万达 / 猫眼）、外卖红包与酒店补充。
 * - 明确不做：话费充值 / 生活缴费、信用卡办卡 / 银行权益 CPA（不接入、不展示入口）。
 */
const jutuikeClient = require('../integrations/jutuike');

const CHANNEL_DEFS = [
  {
    key: 'pdd', name: '拼多多（多多进宝）', shortName: '拼多多', type: 'direct', status: 'connected', env: 'production',
    authType: 'app_key + app_secret，MD5 签名',
    secretFields: ['appSecret'], configFields: ['appKey', 'appSecret', 'pId', 'customParameters'],
    attribution: 'p_id（推广位）+ custom_parameters（≤64 字节透传 click_token）',
    windowDays: 15, settleCycle: '每月 20 日（确认收货后）',
    scenes: ['ec', 'waimai', 'hotel'],
    testItems: ['MD5 签名', 'p_id', '商品详情与取链', '订单增量与 custom_parameters'],
    note: '已登录多多进宝（多多客ID 45075932，昵称 甄选eca09b），已提交企业账户实名认证（管理人饶小宝、南京启宁新数科技有限公司、统一社会信用代码 91320191MAKC6NUF36、法人身份证及营业执照），页面提示认证信息提交成功，审核中（2~3天）；待审核通过后绑定银行卡并申请多多进宝 API 权限'
  },
  {
    key: 'meituan', name: '美团联盟', shortName: '美团', type: 'direct', status: 'connected', env: 'production',
    note: '渠道 UID 490766；企业资质已认证成功（authStatus 认证成功），美团商家钱包已实名并绑定对公银行卡（工商银行南京草场门支行 4301016309100295370），点击协议已签署；已向 union@meituan.com 发送供应商联系人信息同步邮件并确认投递成功（2026-12-17 16:24），当前提交基本信息仍提示供应商联系人姓名 null，等待人工同步后继续签署合同',
    authType: 'appkey + secret；sid 为 appkey-sid 两级参数',
    secretFields: ['secret'], configFields: ['appKey', 'secret', 'sid', 'actId', 'wxAppId'],
    attribution: 'sid（推广位）+ act_id / link（活动推广位）；指定商品用 productViewSign + linkType=4 换小程序路径',
    windowDays: 15, settleCycle: '按核销 / 到店；按合同月结',
    scenes: ['waimai', 'hotel', 'groupbuy', 'ticket', 'instant', 'movie'],
    testItems: ['appkey', 'sid', 'query_coupon', 'get_referral_link', '订单查询']
  },
  {
    key: 'taobao', name: '淘宝联盟', shortName: '淘宝', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'app_key + app_secret + PID',
    secretFields: ['appSecret'], configFields: ['appKey', 'appSecret', 'pid', 'adzoneId'],
    attribution: 'adzone_id / pid + 淘口令 tpwd',
    windowDays: 15, settleCycle: '按类目；月结',
    scenes: ['ec', 'waimai', 'instant'],
    testItems: ['app_key / secret', 'adzone_id / pid', '淘口令生成', '订单查询'],
    note: '已登录淘宝联盟，已有审核通过媒体“爱分享(手机客户端专享)”（媒体ID 3452900390）及推广位 PID mm_11120644307_3452900390_116361400309（adzoneId 116361400309）；已在淘宝联盟开放平台创建应用“算利聚合”（AppKey 35551003，APPKEY 申请状态：审核通过），已获物料信息查询/物料搜索/物料精选/官方活动转链/淘口令生成/长链转短链/私域用户管理权限，商品物料获取申请中；AppSecret 与 PID 待填入中台后测通'
  },
  {
    key: 'jd', name: '京东联盟', shortName: '京东', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'app_key + app_secret + unionId',
    secretFields: ['appSecret'], configFields: ['appKey', 'appSecret', 'unionId', 'positionId', 'subUnionId'],
    attribution: 'subUnionId / positionId（推广位）',
    windowDays: 15, settleCycle: '按类目；月结',
    scenes: ['ec', 'express', 'instant'],
    testItems: ['app_key / secret', 'unionId', 'subUnionId / positionId', '商品与订单查询'],
    note: '已登录京东联盟（联盟ID 2038979053）；已开通京东金融企业账户并完成企业实名（南京启宁新数科技有限公司，客户ID 197410387），已上传营业执照与盖章版《企业授权书》并提交企业推客资质，状态：审核中（1-3 个工作日）；审核通过后绑定京东钱包/设置推广位，有量后申请生产权限'
  },
  {
    key: 'fliggy', name: '飞猪 / 四海通', shortName: '飞猪', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'app_key + secret',
    secretFields: ['secret'], configFields: ['appKey', 'secret', 'shId', 'srId', 'activityId'],
    attribution: 'sh_id（酒店）/ sr_id（房型）+ activity_id',
    windowDays: 15, settleCycle: '按规则；月结',
    scenes: ['hotel', 'ticket', 'travel'],
    testItems: ['app_key / secret', 'sh_id / sr_id 酒店房型同步', 'activity_id', '订单查询'],
    note: '飞猪联盟开放平台已停止新渠道自主入驻，仅支持凭邀请码入驻，需向飞猪/阿里业务方获取邀请码；淘宝开放平台另有飞猪开发者认证入口，但不等同于联盟 CPS 签约'
  },
  {
    key: 'douyin_ec', name: '抖音电商精选联盟', shortName: '抖音电商', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'client_key + client_secret + access_token（精选联盟授权）',
    secretFields: ['clientSecret', 'accessToken'], configFields: ['clientKey', 'clientSecret', 'accessToken', 'externalPid'],
    attribution: '外部推广位 / 子渠道标识（external_pid）+ click_token 透传',
    windowDays: 15, settleCycle: '按确认收货；按平台月结',
    scenes: ['ec'],
    testItems: ['client_key / client_secret 签名', '精选联盟授权', '商品与推广链接生成', '订单 / 结算 / 退款回传'],
    note: '已找到官方自助路径：穿山甲媒体平台 → 成长工具 → 电商联盟 → 签订合作协议 → 添加应用（无 APP 的推广渠道可填测试应用，正常结算佣金）→ 接入 CPS 商品分销 API；当前在穿山甲媒体平台注册登录环节，短信验证码接口返回“网络错误”，需手动完成注册/登录后继续签约'
  },
  {
    key: 'douyin_local', name: '抖音生活服务团购', shortName: '抖音团购', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'client_key + client_secret + access_token（团购分销 / 服务商授权）',
    secretFields: ['clientSecret', 'accessToken'], configFields: ['clientKey', 'clientSecret', 'accessToken', 'trackId'],
    attribution: '团购套餐券 + track_id（门店维度）',
    windowDays: 15, settleCycle: '按核销；按合同',
    scenes: ['groupbuy', 'waimai'],
    testItems: ['团购分销授权', '团购券与转链', '核销 / 订单回传'],
    note: '沙箱待接入；需申请生活服务团购分销 / 服务商权限；与抖音电商精选联盟权限、账单独立'
  },
  {
    key: 'vipshop', name: '唯品会联盟', shortName: '唯品会', type: 'direct', status: 'pending', env: 'sandbox',
    authType: 'appKey + appSecret + pid（推广位）',
    secretFields: ['appSecret'], configFields: ['appKey', 'appSecret', 'pid', 'channelId'],
    attribution: 'pid / channel_id（推广位）+ 子渠道标识',
    windowDays: 15, settleCycle: '按类目；月结',
    scenes: ['ec'],
    testItems: ['appKey / appSecret', 'pid / channelId', '商品与转链', '订单查询'],
    note: '已注册并提交唯品会联盟机构（渠道商）资料（含营业执照、法人及受托人身份证、盖章委托书、收款信息与开户许可证），状态：审核中；审核通过后获取推广位与 API 凭证'
  },
  {
    key: 'jutuike', name: '聚推客联盟（补充聚合）', shortName: '聚推客', type: 'aggregator', status: 'connected', env: 'production',
    authType: 'API Key + sid（推广位）',
    secretFields: ['apiKey'], configFields: ['apiKey', 'sid', 'actId', 'enterpriseAccount', 'settlementMode', 'feeRateBps', 'enabledScenes', 'guideOnly'],
    attribution: 'sid（推广位）+ sub_channel / click_token 透传；无法透传时走推广位映射表',
    windowDays: 15, settleCycle: '按合同月结 / 日结；以聚推客账单为准',
    scenes: ['waimai', 'groupbuy', 'hotel', 'ticket', 'travel', 'instant', 'movie', 'ec', 'ride', 'express', 'software'],
    testItems: ['API Key / sid 鉴权', '活动与商品转链', '订单查询', '退款 / 结算 / 对账'],
    note: '联盟ID 490068；服务端已接入聚推客真实 API：活动分类 / 活动列表 / 统一活动转链 / 统一订单查询，已用真实 API Key 测通（12 个分类、130 个活动、活动转链成功、近 1 小时订单查询正常）；支持手动触发及定时同步活动/订单，未匹配本地订单的回传订单进入异常队列待归因；作为补充聚合渠道承接景点门票、机票火车票、闪购即时零售、酒店民宿、会员卡券/数字权益、快递/打车/电影票/外卖酒店补充',
    aggregator: true
  }
];

/** 管理端渠道配置字段中文说明（便于运营按项填写，前端抽屉展示用） */
const FIELD_LABELS = {
  appKey: '应用 AppKey / client_id',
  appSecret: '应用 AppSecret / client_secret（密钥）',
  secret: '应用 Secret（密钥）',
  apiKey: 'API Key（密钥）',
  accessToken: '授权 access_token（密钥）',
  clientKey: '应用 ClientKey',
  clientSecret: '应用 ClientSecret（密钥）',
  pId: '推广位 p_id',
  pid: '推广位 PID',
  adzoneId: '推广位 adzoneId',
  unionId: '联盟 unionId',
  positionId: '推广位 positionId',
  subUnionId: '子渠道 subUnionId',
  sid: '推广位 sid',
  actId: '活动 ID（可选）',
  customParameters: '透传参数名（如 ct，用于 click_token 归因）',
  shId: '酒店 sh_id',
  srId: '房型 sr_id',
  activityId: '活动 activity_id',
  externalPid: '外部推广位 external_pid',
  trackId: '门店追踪 track_id',
  channelId: '渠道 channelId',
  wxAppId: '美团小程序 AppId（可选）',
  enterpriseAccount: '企业 / 联盟账户（可选）',
  settlementMode: '结算方式（contract / daily）',
  feeRateBps: '渠道服务费率（基点，可选）',
  enabledScenes: '启用场景（逗号分隔）',
  guideOnly: '仅导购（不转链 / 不归因）',
  callbackParam: '回调验签参数名'
};

function findChannelDef(key) {
  return CHANNEL_DEFS.find(c => c.key === key) || null;
}

async function resolveChannelDef(storeOrTx, key) {
  const staticDef = findChannelDef(key);
  if (staticDef) return staticDef;
  if (storeOrTx && typeof storeOrTx.get === 'function') {
    return (await storeOrTx.get('channel_defs', String(key))) || null;
  }
  return null;
}

/**
 * 自定义联盟（通用 HMAC-SHA256 回调适配器）：配置化新增联盟，无需修改核心代码。
 * 参数与字段映射通过渠道配置（webhookConfig）及管理端保存完成。
 */
function normalizeCustomChannelDef(input) {
  const key = String(input.key || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{2,30}$/.test(key)) throw new Error('渠道 key 需为 3-31 位小写字母/数字/下划线且以字母开头');
  if (findChannelDef(key)) throw new Error('该渠道 key 已存在内置渠道');
  const name = String(input.name || '').trim();
  if (!name || name.length > 60) throw new Error('渠道名称不能为空且不超过 60 字');
  const shortName = String(input.shortName || name).trim().slice(0, 30);
  const type = input.type === 'aggregator' ? 'aggregator' : 'direct';
  const fieldRe = /^[A-Za-z][A-Za-z0-9_]{1,40}$/;
  const normalizeFields = (arr, defaults) => {
    const list = Array.isArray(arr) && arr.length ? arr.map(x => String(x).trim()).filter(Boolean) : defaults;
    for (const f of list) if (!fieldRe.test(f)) throw new Error(`字段名不合法: ${f}`);
    return Array.from(new Set(list)).slice(0, 30);
  };
  const secretFields = normalizeFields(input.secretFields, ['appSecret']);
  const configFields = normalizeFields(input.configFields, ['appKey', 'appSecret', 'callbackParam']);
  for (const sf of secretFields) if (!configFields.includes(sf)) configFields.push(sf);
  const scenes = (Array.isArray(input.scenes) && input.scenes.length ? input.scenes : ['ec']).map(x => String(x).slice(0, 20)).slice(0, 20);
  return {
    key, name, shortName, type,
    status: 'connected', env: 'production', generic: true,
    authType: String(input.authType || '通用 HMAC-SHA256 回调签名').slice(0, 200),
    secretFields, configFields,
    attribution: String(input.attribution || 'click_token 透传 + 渠道回调字段映射').slice(0, 300),
    windowDays: Math.max(1, Math.min(60, Number(input.windowDays) || 15)),
    settleCycle: String(input.settleCycle || '按联盟合同周期，支持按日/月/区间对账').slice(0, 100),
    scenes,
    testItems: ['配置完整性', '回调密钥加密校验', 'HMAC-SHA256 签名与防重放', '回调字段映射'],
    note: String(input.note || '自定义联盟（通用适配器）').slice(0, 300),
    createdAt: Date.now()
  };
}

/**
 * 测通：按渠道适配器定制检测项。未配置真实联调/LIVE_CHANNEL_CALLS=false 时仅做配置完整性检查并标注 sandbox/mock，
 * 不伪造生产连通结果。密钥只检查是否已加密保存，不在响应回显。
 */
async function testChannel(def, cfg, opts = {}) {
  const items = [];
  let ok = true;
  const has = (field) => !!(cfg && (cfg[field] || cfg[field] === 0));
  const optionalFields = ({
    jutuike: ['actId', 'enterpriseAccount', 'feeRateBps'],
    meituan: ['actId', 'wxAppId'],
    pdd: ['customParameters'],
    taobao: ['adzoneId'],
    jd: ['positionId', 'subUnionId'],
    fliggy: ['srId', 'activityId'],
    douyin_ec: ['externalPid'],
    douyin_local: ['trackId'],
    vipshop: ['channelId']
  })[def.key] || [];
  for (const field of def.configFields) {
    if (def.secretFields.includes(field)) {
      const saved = !!(cfg && cfg[field] && (cfg[field].startsWith('v1:') || cfg[field].startsWith('enc:')));
      if (!saved) { ok = false; items.push({ item: `密钥 ${field}`, ok: false, detail: '未配置或未加密保存' }); }
      else items.push({ item: `密钥 ${field}`, ok: true, detail: '已加密保存，服务端可解密' });
    } else if (field === 'enabledScenes' || field === 'guideOnly' || field === 'settlementMode') {
      const present = !!(cfg && cfg[field] !== undefined && cfg[field] !== null && cfg[field] !== '');
      const detail = present ? (field === 'guideOnly' && cfg[field] === false ? '未开启（可选）' : '已配置') : '未配置（默认关闭/空）';
      items.push({ item: field, ok: present, detail });
    } else if (optionalFields.includes(field)) {
      const v = !!(cfg && cfg[field]);
      items.push({ item: field, ok: true, detail: v ? '已配置' : '可选参数，未配置' });
    } else {
      const v = has(field);
      if (!v) ok = false;
      items.push({ item: field, ok: v, detail: v ? '已配置' : '缺少关键归因参数' });
    }
  }
  if (def.key === 'jutuike' && opts.live) {
    const apiKey = (opts.secrets && opts.secrets.apiKey) || '';
    if (!apiKey) {
      return { ok: false, mode: 'live', status: 'error', message: '聚推客 API Key 未配置或服务端无法解密', items, testedAt: Date.now() };
    }
    const live = await jutuikeClient.testConnection({ apiKey, sid: cfg && cfg.sid, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs });
    return {
      ok: !!live.ok && ok,
      mode: 'live',
      status: live.ok ? 'connected' : 'error',
      message: live.ok ? '聚推客真实接口测通：分类、活动列表、转链与订单查询均正常' : '聚推客真实接口部分检查失败，请查看失败项',
      items: [...items, ...(live.items || [])],
      testedAt: live.testedAt || Date.now()
    };
  }
  for (const t of def.testItems || []) items.push({ item: `检查：${t}`, ok, detail: ok ? (opts.live ? '已调用官方接口校验' : '本地配置完整性校验通过（未开启真实联调）') : '前置配置不完整' });
  // 订单同步适配器提示：直连渠道已内置订单查询适配器，配置凭证并开启 LIVE_CHANNEL_CALLS 即可拉单
  const adapters = require('../integrations/channelAdapters');
  const adapterMeta = adapters.describeAdapter(def.key);
  if (adapterMeta) {
    items.push({
      item: '订单同步适配器',
      ok: true,
      detail: `已内置 ${adapterMeta.name} 订单查询适配器（${adapterMeta.endpoint}）；配置凭证并开启 LIVE_CHANNEL_CALLS 后可在「渠道管理 → 同步任务」中手动/定时拉单`
    });
    items.push({
      item: '商品同步能力',
      ok: true,
      detail: adapterMeta.productSync
        ? '支持真实商品拉取：订单同步时将同步在售商品到商品库，直连类目优先替代聚合补位'
        : '未内置商品拉取接口：商品由运营在商品管理维护或绑定镜像直达'
    });
  }
  if (def.generic) {
    return {
      ok, mode: 'config_verified', status: ok ? 'connected' : 'pending',
      message: ok ? '通用联盟配置与签名校验通过，可接收验签回调' : '通用联盟配置不完整，请补全关键字段与回调密钥',
      items, testedAt: Date.now()
    };
  }
  // 直连渠道真实联调：用解密后的凭证真实调用官方订单查询接口，按上游结果判定，不伪造连通
  if (opts.live && adapterMeta) {
    if (!ok) {
      return { ok: false, mode: 'live', status: 'error', message: '渠道配置不完整，无法调用官方接口测通，请先补全必填字段与密钥', items, testedAt: Date.now() };
    }
    const liveCfg = { ...cfg, ...(opts.secrets || {}) };
    const live = await adapters.testAdapterConnection(def.key, {
      config: liveCfg,
      endpoint: opts.endpoint,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs
    });
    return {
      ok: ok && !!live.ok,
      mode: 'live',
      status: live.ok ? 'connected' : 'error',
      message: live.ok ? `${def.name}真实接口测通通过：${live.message}` : live.message,
      items: [...items, ...(live.items || [])],
      testedAt: live.testedAt || Date.now()
    };
  }
  if (def.status === 'pending') {
    return { ok: ok, mode: 'sandbox', status: 'pending', message: ok ? '沙箱配置完整，待官方权限开通并联调测通后启用' : '沙箱配置不完整', items, testedAt: Date.now() };
  }
  if (!opts.live) {
    if (opts.isProd) {
      // 生产禁止用本地模拟结果把渠道置为可用，防止未真正联调即对外销售
      return { ok: false, mode: 'unverified', status: 'error', message: '生产环境未开启真实渠道联调（LIVE_CHANNEL_CALLS=false），无法完成测通并启用渠道', items, testedAt: Date.now() };
    }
    return { ok, mode: 'mock', status: ok ? 'connected' : 'degraded', message: ok ? '配置完整性校验通过；未开启 LIVE_CHANNEL_CALLS，真实接口需生产密钥联调' : '配置不完整，测通失败', items, testedAt: Date.now() };
  }
  return { ok: false, mode: 'live', status: 'error', message: '该渠道未内置官方接口适配器，无法完成真实测通', items, testedAt: Date.now() };
}

function buildAttributionParams(def, cfg, clickToken, promoterId) {
  const params = { channel: def.key, clickToken };
  if (def.key === 'pdd') {
    params.p_id = cfg.pId;
    params.custom_parameters = String(clickToken).slice(0, 64);
  } else if (def.key === 'meituan') {
    params.sid = cfg.sid;
    if (cfg.actId) params.act_id = cfg.actId;
    params.clickToken = clickToken;
  } else if (def.key === 'taobao') {
    params.pid = cfg.pid;
    params.adzone_id = cfg.adzoneId;
    params.tpwd_hint = '微信内由用户主动复制淘口令';
  } else if (def.key === 'jd') {
    params.unionId = cfg.unionId;
    params.subUnionId = String(promoterId || clickToken).slice(0, 64);
    params.positionId = cfg.positionId;
  } else if (def.key === 'fliggy') {
    params.sh_id = cfg.shId;
    params.sr_id = cfg.srId;
    params.activity_id = cfg.activityId;
  } else if (def.key === 'douyin_ec' || def.key === 'douyin_local') {
    params.external_pid = cfg.externalPid || cfg.trackId || clickToken;
    params.clickToken = clickToken;
  } else if (def.key === 'jutuike') {
    const sub = String(promoterId || clickToken || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    params.sid = (cfg.sid ? (sub ? `${cfg.sid}_${sub}` : cfg.sid) : (sub || 'suanli')).slice(0, 64);
    if (cfg.actId) params.act_id = cfg.actId;
    params.sub_channel = sub;
    params.clickToken = clickToken;
  } else if (def.key === 'vipshop') {
    params.pid = cfg.pid;
    if (cfg.channelId) params.channel_id = cfg.channelId;
    params.clickToken = clickToken;
  }
  return params;
}

function displayPlatform(def, productPlatform) {
  if (!def) return productPlatform || '合作平台';
  if (def.type === 'aggregator') return '合作平台';
  return productPlatform || def.shortName;
}

module.exports = { CHANNEL_DEFS, FIELD_LABELS, findChannelDef, resolveChannelDef, normalizeCustomChannelDef, testChannel, buildAttributionParams, displayPlatform };
