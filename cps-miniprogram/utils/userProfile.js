/**
 * 本地推荐画像（仅保存在本机，不上传服务器）：
 * - 性别 / 年龄段用于“还没有行为数据”时的冷启动推荐；
 * - 行为数据（reco.history + prefs 点击/转跳记录）积累后，推荐以行为数据为主，
 *   画像只做明显不合适品类的基础过滤（男性不推卫生巾、年轻人不推轮椅、不推花草种子等）。
 */
const KEY = 'cps_mp_user_profile_v1';

const GENDER_OPTIONS = [
  { value: 'unknown', label: '不设置' },
  { value: 'male', label: '男' },
  { value: 'female', label: '女' }
];

const AGE_OPTIONS = [
  { value: 'unknown', label: '不设置' },
  { value: 'under18', label: '18岁以下' },
  { value: '18-24', label: '18-24岁' },
  { value: '25-34', label: '25-34岁' },
  { value: '35-44', label: '35-44岁' },
  { value: '45plus', label: '45岁及以上' }
];

// 花草种子 / 园艺类：默认不推荐
const FLOWER_RE = /种子|种籽|花籽|花肥|肥料|营养土|园艺|盆栽|鲜花|绿植|多肉|花苗|草坪|割草|修枝|花盆|农资园艺/;
// 女性私护 / 内衣：男性或未设置性别时不推荐，避免错推
const FEMALE_ONLY_RE = /卫生巾|卫生棉条?|安心裤|安睡裤|护垫|经期|文胸|胸罩|女士内裤|女士内衣|女式内裤|私处护理|妇科/;
// 行动辅助 / 成人护理：年轻人或未设置年龄时不推荐
const MOBILITY_RE = /轮椅|拐杖|助行器?|助行架|护理床|成人纸尿裤|成人尿裤|护理垫|助听器|褥疮|坐便椅|便盆/;
// 中老年向商品：年轻人不推荐
const SENIOR_RE = /中老年|老年人?|老人机|大字版/;
// 未成年人禁推：烟酒 / 母婴
const MINOR_BAN_RE = /白酒|啤酒|红酒|葡萄酒|洋酒|黄酒|果酒|酒类|电子烟|香烟|烟草|母婴|纸尿裤|拉拉裤|奶粉|婴儿|婴童|宝宝|新生儿|孕妇|产妇|月子/;
// 便宜数码配件（数据线等）
const DIGITAL_RE = /数据线|充电线|充电器|充电头|充电宝|转接头|转接线|网线|分线器|扩展坞|读卡器|手机壳|钢化膜|鼠标垫|U盘|耳机|排插|插座/;
const CHEAP_DIGITAL_MAX = 40;

// 日化 / 零食 / 居家 / 服饰（与 ecReco 分类保持一致）
const DAILY_CATS = ['家庭清洁/纸品', '个人护理'];
const DAILY_RE = /牙膏|牙刷|漱口|口腔|洗发|护发|沐浴|洗衣|柔顺剂|香皂|洗手液|纸巾|抽纸|卫生纸|湿巾|卫生巾|洗洁精|消毒液|驱蚊|身体乳|洁面|洗面奶|面霜|护肤/;
const SNACK_CATS = ['休闲食品', '食品', '食品饮料', '水饮冲调', '生鲜', '粮油调味'];
const SNACK_RE = /零食|坚果|饼干|糕点|糖果|巧克力|薯片|辣条|肉干|果脯|饮料|牛奶|咖啡|茶饮|方便面|速食|自热/;
const HOME_CATS = ['家居', '厨具', '家用电器', '居家布艺', '厨房卫浴', '收纳用品', '床上用品', '家居饰品', '家纺', '家具', '灯饰照明', '生活日用', '餐饮具'];
const APPAREL_CATS = ['服饰内衣', '女装', '男装', '鞋靴', '运动鞋', '箱包', '内衣裤袜', '童装', '运动服/休闲服装', '时尚饰品', '服饰配件/皮带/帽子/围巾', '孕妇装/孕产妇用品/营养'];

const BEHAVIOR_THRESHOLD = 3;

let cache = null;
let cacheAt = 0;

function normalize(raw) {
  const g = raw && GENDER_OPTIONS.some(x => x.value === raw.gender) ? raw.gender : 'unknown';
  const a = raw && AGE_OPTIONS.some(x => x.value === raw.ageGroup) ? raw.ageGroup : 'unknown';
  return { gender: g, ageGroup: a, updatedAt: Number(raw && raw.updatedAt) || 0 };
}

function get() {
  const now = Date.now();
  if (cache && now - cacheAt < 800) return cache;
  let raw = null;
  try { raw = wx.getStorageSync(KEY); } catch (e) { /* 忽略 */ }
  cache = normalize(raw && typeof raw === 'object' ? raw : {});
  cacheAt = now;
  return cache;
}

function set(patch) {
  const cur = get();
  const next = normalize(Object.assign({}, cur, patch || {}, { updatedAt: Date.now() }));
  try { wx.setStorageSync(KEY, next); } catch (e) { /* 忽略 */ }
  cache = next;
  cacheAt = Date.now();
  return next;
}

/** 合并后端实名画像字段；后端未下发的字段不覆盖本地已有值。 */
function syncFromUser(user) {
  if (!user || typeof user !== 'object') return get();
  const patch = {};
  if (user.gender !== undefined && user.gender !== null && user.gender !== '') patch.gender = user.gender;
  if (user.ageGroup !== undefined && user.ageGroup !== null && user.ageGroup !== '') patch.ageGroup = user.ageGroup;
  return Object.keys(patch).length ? set(patch) : get();
}

function clear() {
  try { wx.removeStorageSync(KEY); } catch (e) { /* 忽略 */ }
  cache = null;
  cacheAt = 0;
}

function labelOf(list, value) {
  const hit = list.find(x => x.value === value);
  return hit ? hit.label : list[0].label;
}

function labels(profile) {
  const p = profile || get();
  return { gender: labelOf(GENDER_OPTIONS, p.gender), ageGroup: labelOf(AGE_OPTIONS, p.ageGroup) };
}

function textOf(p) {
  if (!p) return '';
  return [
    String(p.title || ''),
    String(p.spec || ''),
    String(p.brand || ''),
    String(p.category || ''),
    String(p.categoryName || ''),
    Array.isArray(p.tags) ? p.tags.join(' ') : '',
    Array.isArray(p.categoryPath) ? p.categoryPath.join(' ') : ''
  ].filter(Boolean).join(' ');
}

/** 明显不合适的品类过滤（只用于推荐流，不影响用户主动搜索/选分类） */
function isExcluded(p, profile) {
  if (!p) return false;
  const conf = profile || get();
  const text = textOf(p);
  if (!text) return false;
  if (FLOWER_RE.test(text)) return true;
  const gender = conf.gender || 'unknown';
  if (gender !== 'female' && FEMALE_ONLY_RE.test(text)) return true;
  const age = conf.ageGroup || 'unknown';
  const young = age === 'unknown' || age === 'under18' || age === '18-24' || age === '25-34' || age === '35-44';
  if (young && MOBILITY_RE.test(text)) return true;
  if (young && SENIOR_RE.test(text)) return true;
  if (age === 'under18' && MINOR_BAN_RE.test(text)) return true;
  return false;
}

/** 是否为便宜的数据线/数码配件 */
function isDigital(p) {
  if (!p) return false;
  const price = Number(p.price);
  if (!(price > 0) || price > CHEAP_DIGITAL_MAX) return false;
  return DIGITAL_RE.test(textOf(p));
}

function personaClass(p) {
  if (isDigital(p)) return 'digital';
  const c = String((p && p.category) || '').trim();
  const t = String((p && p.title) || '');
  if (DAILY_CATS.indexOf(c) >= 0 || DAILY_RE.test(t)) return 'daily';
  if (SNACK_CATS.indexOf(c) >= 0 || SNACK_RE.test(t)) return 'snack';
  if (APPAREL_CATS.indexOf(c) >= 0) return 'apparel';
  if (HOME_CATS.indexOf(c) >= 0) return 'home';
  return 'other';
}

/**
 * 冷启动画像分：无行为数据时，按年龄/性别推荐便宜的数据线、零食、日化用品
 * 分数越高越靠前。
 */
function personaScore(p, profile) {
  if (!p) return 0;
  const conf = profile || get();
  const cls = personaClass(p);
  const text = textOf(p);
  const price = Number(p.price) || 0;
  let score = 0;
  if (cls === 'digital') score = 540 - Math.min(6, Math.floor(price * 0.12));
  else if (cls === 'daily') score = 460 - Math.min(6, Math.floor(price * 0.05));
  else if (cls === 'snack') score = 440 - Math.min(6, Math.floor(price * 0.08));
  else if (cls === 'home') score = 240;
  else if (cls === 'apparel') score = 160;
  else score = 120;
  const age = conf.ageGroup || 'unknown';
  if (age === 'under18' || age === '18-24' || age === '25-34') {
    if (cls === 'digital' || cls === 'snack') score += 40;
  } else if (age === '35-44') {
    if (cls === 'daily') score += 50;
    if (cls === 'snack') score += 20;
    if (cls === 'digital') score -= 60;
  } else if (age === '45plus') {
    if (cls === 'daily' || cls === 'home') score += 60;
    if (cls === 'snack') score += 20;
    if (cls === 'digital') score -= 100;
  }
  if (conf.gender === 'female' && cls === 'daily' && /洗护|护肤|面膜|沐浴|洗发|身体乳|洁面|化妆品|卫生巾|安睡裤/.test(text)) score += 45;
  if (conf.gender === 'male' && cls === 'daily' && /剃须|男士|洗发|沐浴|牙膏|牙刷|洗衣|清洁|纸品|抽纸/.test(text)) score += 30;
  if (!(price > 0)) score -= 200;
  return score;
}

/** 本地行为是否已达到“按行为推荐”的阈值 */
function behaviorActive(histLen, prefSummary) {
  const h = Number(histLen) || 0;
  const s = prefSummary || {};
  const views = Number(s.views) || 0;
  const jumps = Number(s.jumps) || 0;
  const tags = Array.isArray(s.topTags) ? s.topTags.length : 0;
  return (h + views + jumps * 2) >= BEHAVIOR_THRESHOLD || tags >= 3;
}

module.exports = {
  KEY, GENDER_OPTIONS, AGE_OPTIONS, CHEAP_DIGITAL_MAX,
  get, set, clear, labels, syncFromUser, isExcluded, isDigital, personaClass, personaScore, behaviorActive
};
