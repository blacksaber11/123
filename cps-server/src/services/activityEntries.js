'use strict';

/**
 * 场景领券入口（外卖 / 闪购 / 酒店 / 门票）服务端下发：
 * 把原先写死在小程序里的入口规则（霸王餐、试吃官、外卖红包、闪购红包…）迁到服务端，
 * 后续替换/新增活动只需在后台调整活动或此处规则，小程序无需重新发版。
 *
 * 输入为对外活动视图（listActivities publicOnly 返回的 userActivityView 结构），输出：
 * { waimai: [...], instant: [...], hotel: [...], ticket: [...] }
 * 每个入口：{ id(活动id), label, desc, emoji, rewardLabel, go, hot }
 */

const SCENES = ['waimai', 'instant', 'hotel', 'ticket'];

const ENTRIES = {
  waimai: [
    { label: '霸王餐', desc: '下单试吃得返现 · 最低1元吃外卖', emoji: '🍖', badge: '力度超大', vivid: true, match: /霸王餐/, prefer: /美团|试吃|返现|最低1元/ },
    { label: '试吃官', desc: '下单试吃得返现 · 最低1元吃外卖', emoji: '🍱', badge: '力度超大', vivid: true, match: /试吃/, prefer: /美团|试吃官|返现/ },
    { label: '美团外卖红包', desc: '先领红包再下单', emoji: '🧧', match: (t) => /美团/.test(t) && /外卖/.test(t), prefer: /外卖推广/, avoid: /霸王餐|试吃|赏金|私域|神券包/ },
    { label: '饿了么红包', desc: '无门槛红包 / 霸王餐', emoji: '🧧', match: (t) => /饿了么/.test(t), prefer: /高返|红包/, avoid: /霸王餐|试吃/ },
    { label: '京东外卖', desc: '京东外卖优惠券', emoji: '🛵', match: (t) => /京东/.test(t) && /外卖/.test(t), prefer: /综合/ },
    { label: '大牌饮品券', desc: '奶茶咖啡到店券', emoji: '🥤', match: (t) => /饮品/.test(t) },
    { label: '美团神券包', desc: '神券包 / 赏金红包', emoji: '🎫', match: (t) => /美团/.test(t) && /神券|赏金|红包/.test(t), prefer: /神券包/ }
  ],
  instant: [
    { label: '美团闪购红包', desc: '天天领红包再下单', emoji: '🧧', match: (t) => /美团/.test(t) && /闪购/.test(t), prefer: /红包天天领|综合会场/, avoid: /神价|买药|水果|超市|屈臣氏|精选商家/ },
    { label: '超市便利店', desc: '超市便利专场券', emoji: '🏪', match: (t) => /超市|便利/.test(t), prefer: /超市便利店/ },
    { label: '水果生鲜', desc: '水果神券再下单', emoji: '🍉', match: (t) => /水果/.test(t), prefer: /水果会场/ },
    { label: '美团神价', desc: '神价频道好价', emoji: '⚡', match: (t) => /神价/.test(t) },
    { label: '美团买药', desc: '常用药 / 健康用品', emoji: '💊', match: (t) => /买药/.test(t) },
    { label: '淘宝闪购', desc: '爆品好价 / 品牌日', emoji: '🛒', match: (t) => /淘宝/.test(t) && /闪购/.test(t), prefer: /综合活动/, avoid: /免单/ },
    { label: '淘宝闪购免单卡', desc: '先领卡再下单', emoji: '🎟️', match: (t) => /淘宝/.test(t) && /免单/.test(t) }
  ],
  hotel: [
    { label: '飞猪酒店特惠', desc: '热门精选天天特惠', emoji: '🏨', match: (t) => /飞猪/.test(t) && /酒店/.test(t), prefer: /酒店特惠/ },
    { label: '飞猪酒店闪购', desc: '限时闪促好价', emoji: '🏨', match: (t) => /飞猪/.test(t) && /闪购|闪促/.test(t), prefer: /闪购/ },
    { label: '飞猪百元好房', desc: '百元住好房', emoji: '💰', match: (t) => /百元好房/.test(t) },
    { label: '同程特价酒店', desc: '经济酒店 / 钟点房', emoji: '🏨', match: (t) => /同程/.test(t) && /酒店/.test(t), prefer: /特价酒店/ },
    { label: '滴滴酒店新客', desc: '酒店新客礼', emoji: '🚕', match: (t) => /滴滴/.test(t) && /酒店/.test(t) }
  ],
  ticket: [
    { label: '飞猪特价门票', desc: '特价门票先领券', emoji: '🎫', match: (t) => /特价门票/.test(t) },
    { label: '大牌乐园', desc: '乐园限时热销', emoji: '🎡', match: (t) => /大牌乐园|乐园/.test(t), prefer: /限时热销/ },
    { label: '飞猪门票', desc: '景点门票优惠', emoji: '🎟️', match: (t) => /飞猪/.test(t) && /门票/.test(t), avoid: /特价/, prefer: /门票活动/ },
    { label: '飞猪度假', desc: '度假会场好价', emoji: '🏖️', match: (t) => /度假/.test(t) }
  ]
};

const SCENE_FALLBACK_EMOJI = { waimai: '🥡', instant: '🛒', hotel: '🏨', ticket: '🎫' };

function textOf(a) {
  return [a && a.platform, a && a.title, a && a.rules].filter(Boolean).join(' ');
}

function entryScore(def, a) {
  const title = String((a && a.title) || '');
  const full = [title, a && a.rules].filter(Boolean).join(' ');
  let s = 0;
  if (def.prefer && def.prefer.test(title)) s += 20;
  else if (def.prefer && def.prefer.test(full)) s += 8;
  if (def.avoid && def.avoid.test(full)) s -= 10;
  return s;
}

function matches(def, a) {
  const text = textOf(a);
  // avoid 命中的活动不参与该入口（除非标题明确命中 prefer），把活动留给更合适的入口
  if (def.avoid && def.avoid.test(text) && !(def.prefer && def.prefer.test(String((a && a.title) || '')))) return false;
  if (typeof def.match === 'function') return def.match(text, a);
  return def.match.test(text);
}

/** 当前场景可用活动池（与小程序原来的过滤口径保持一致） */
function poolForScene(scene, acts) {
  return (acts || []).filter((a) => {
    if (!a || !a.id) return false;
    if (scene === 'hotel') return a.scene === 'hotel' || (a.scene === 'travel' && /酒店/.test(String(a.title || '')));
    return a.scene === scene;
  });
}

function pickEntries(defs, pool) {
  const used = {};
  const out = [];
  (defs || []).forEach((def) => {
    const list = (pool || []).filter((a) => {
      if (!a || used[String(a.id)]) return false;
      return matches(def, a);
    }).slice().sort((a, b) => (entryScore(def, b) - entryScore(def, a)) || ((Number(a.actId) || 9999) - (Number(b.actId) || 9999)));
    const a = list[0];
    if (!a) return;
    used[String(a.id)] = 1;
    out.push({
      id: String(a.id), label: def.label, desc: def.desc, emoji: def.emoji,
      rewardLabel: def.badge || a.rewardLabel || '', go: !!a.highValue || !!def.vivid, hot: !!def.vivid
    });
  });
  return { out, used };
}

function buildActivityEntries(acts) {
  const result = {};
  for (const scene of SCENES) {
    const pool = poolForScene(scene, acts);
    const { out, used } = pickEntries(ENTRIES[scene] || [], pool);
    // 兜底：未被入口规则匹配到的高返活动（后续新增高返活动自动成为入口，无需小程序发版）
    const extras = pool
      .filter((a) => a.highValue && !used[String(a.id)])
      .sort((a, b) => (Number(b.highValue ? 1 : 0) - Number(a.highValue ? 1 : 0)) || ((Number(a.actId) || 9999) - (Number(b.actId) || 9999)))
      .slice(0, 2);
    for (const a of extras) {
      const rl = String(a.rewardLabel || '高返活动').slice(0, 8);
      if (out.some(e => e.label === rl)) continue; // 避免与已生成入口同名
      out.push({
        id: String(a.id), label: rl, desc: String(a.title || '专属优惠活动').slice(0, 16),
        emoji: SCENE_FALLBACK_EMOJI[scene] || '🎟️', rewardLabel: rl, go: true, hot: /霸王餐|试吃|免单/.test(String(a.title || ''))
      });
    }
    result[scene] = out;
  }
  return result;
}

module.exports = { buildActivityEntries, SCENES };
