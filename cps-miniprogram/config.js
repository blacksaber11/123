/**
 * 算利聚合原生微信小程序配置。
 * 普通功能页面均为原生页面；仅当确实无法直跳小程序时，才在页面内展示可点击链接，
 * 通过 pages/webview 在微信内打开（需在微信公众平台配置业务域名，失败自动降级为复制链接）。
 * 上线前需要：
 *   1) 把 API_BASE_PRODUCTION 改成真实 HTTPS 域名（与 cps-server 同域或已配置 request 合法域名）；
 *   2) 在 TARGET_APP_IDS 中声明允许跳转的目标小程序 AppID（需与各渠道后台白名单一致）；
 *   3) 生产环境 cps-server 需配置微信小程序 AppID / AppSecret 以校验 wx.login code。
 */
const MINI_APP_ID_RE = /^wx[0-9a-fA-F]{16}$/;
// 已对接平台微信小程序 AppID（与服务端 PLATFORM_MINI_ROUTES 保持一致；服务端下发的合法 appId 均允许直跳）
const TARGET_APP_IDS = [
  'wxde8ac0a21135c07d', // 美团
  'wx2c348cf579062e56', // 美团外卖
  'wx77af438b3505c00e', // 美团优选
  'wx91d27dbf599dff74', // 京东
  'wxaf35009675aa0b2a', // 滴滴出行
  'wxbc0cf9b963bd3550', // 高德打车
  'wxd98a20e429ce834b', // 花小猪打车
  'wxece3a9a4c82f58c9', // 饿了么
  'wx336dcaf6a1ecf632', // 同程旅行（渠道下发活动）
  'wx6a96c49f29850eb5', // 飞猪（渠道下发活动）
  'wx6ce7b07bf7fe6048', // 电影票合作方（渠道下发活动）
  'wx89752980e795bfde', // 品牌点餐小程序（肯德基/汉堡王/必胜客/星巴克/瑞幸/喜茶/奈雪/百果园，渠道下发活动）
  'wxfdba1f3193621ebf'  // 美团试吃官（渠道下发活动）
];

function isValidMiniAppId(appId) {
  return MINI_APP_ID_RE.test(String(appId || '').trim());
}

// 中台动态追加的直跳小程序白名单（后续接入拼多多/抖音等新平台只改中台配置，无需重发小程序）
const dynamicTargetAppIds = [];
function setDynamicTargetAppIds(list) {
  dynamicTargetAppIds.length = 0;
  (Array.isArray(list) ? list : []).forEach(v => {
    const id = String(v || '').trim();
    if (MINI_APP_ID_RE.test(id) && dynamicTargetAppIds.indexOf(id) < 0) dynamicTargetAppIds.push(id);
  });
}

// 防止服务端 / 中间人下发任意小程序 AppID：只允许白名单内目标
function isAllowedTargetAppId(appId) {
  const id = String(appId || '').trim();
  return isValidMiniAppId(id) && (TARGET_APP_IDS.indexOf(id) >= 0 || dynamicTargetAppIds.indexOf(id) >= 0);
}

// 目标小程序路径安全校验：禁止控制字符、空白、目录穿越（含 URL 编码形式）
function isSafeMiniPath(rawPath) {
  const path = String(rawPath || '').trim().replace(/^\/+/, '');
  if (!path) return true;
  // 京东等平台内嵌 webview 路径需携带完整推广链接（含归因参数），放宽到 1200 字符
  if (path.length > 1200) return false;
  if (/[\u0000-\u001f\u007f\s\\]/.test(path)) return false;
  if (/\.\./.test(path) || /%2e%2e/i.test(path) || /%5c/i.test(path)) return false;
  return true;
}

module.exports = {
  // 小程序版本号唯一来源：页面内展示与上传脚本均读取此值，发版时只改这里
  APP_VERSION: '1.4.22',
  API_BASE_DEVELOP: 'http://127.0.0.1:3100',
  API_BASE_PRODUCTION: 'https://sljh.qining.xin',
  TARGET_APP_IDS,
  isValidMiniAppId,
  setDynamicTargetAppIds,
  isAllowedTargetAppId,
  isSafeMiniPath
};
