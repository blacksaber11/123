/* 页面：推客中心、等级、转链、邀请、规则、团长开通/中心、入团确认 */
(function () {
  const A = App;
  const FOOT = '不同商品返现金额不同，商品页展示的预计返利与预估金豆仅供示意，以订单最终结算为准。';

  /* ===== 推客中心 ===== */
  A.registerPage('promoter', () => {
    const s = A.state;
    if (!s.opened) {
      return {
        title: '推客中心',
        tab: 'promoter',
        html: `
        <div class="page">
          <div class="pk-hero">
            <div class="pk-top">
              <span class="pk-av">${A.icon('user')}</span>
              <div class="pk-nm"><b>${A.esc(s.phone || '微信用户')}</b><span>普通用户 · 未开通推客（自购返现已可用）</span></div>
              <span class="pk-lv">未开通</span>
            </div>
            <div style="position:relative;z-index:1;margin-top:14px;font-size:11.5px;color:rgba(255,255,255,.68);line-height:1.7">你已登录，自购返现已默认可用；开通推客后可额外解锁分享赚佣金与推广工具，自购返现规则不变。</div>
          </div>
          <div class="card">
            <div class="sec-h" style="margin-top:0"><h3><i></i>开通后可享</h3></div>
            ${[
              ['gift', '#FFF3EA', '#FF7A1A', '自购返现（已默认享有）', '所有登录用户均可享，开通 / 入团后不变'],
              ['link', '#EAF2FF', '#3B7BFF', '分享订单佣金', '好友通过你的链接下单，等级越高分享佣金越高，加入团队更有优势'],
              ['rocket', '#E7F8F1', '#12A673', '推广工具解锁', '商品转链、生成分享链接、文案复制、邀请好友'],
              ['chart', '#F1EDFF', '#7C5CFC', '推客等级成长', '按有效订单与到账金豆自动升级，等级越高分享佣金越高（仅一层分佣）']
            ].map(x => `<div style="display:flex;gap:11px;padding:10px 0;border-bottom:1px dashed var(--line);align-items:center">
              ${A.iconTile(x[0], x[1], x[2])}<div><b style="font-size:12.5px">${x[3]}</b><div class="small muted" style="margin-top:1px">${x[4]}</div></div>
            </div>`).join('')}
          </div>
          <div class="card">
            <div class="small muted" style="margin-bottom:8px">开通条件</div>
            ${A.kv('实名认证', s.realName ? '<span class="green">已完成</span>' : '<span class="orange">待完成</span>')}
            ${A.kv('同意《推客协议》', '<a class="orange" onclick="App.openDoc(\'推客协议\')">查看完整协议</a>')}
            ${A.kv('开通费用', '<span class="green">0 元免费开通</span>')}
          </div>
          <button class="btn" onclick="App.openPromoter()">0 元开通</button>
          <div class="tip" style="margin-top:10px">${A.icon('info')}<span>开通后立即生效，分享佣金仅对开通后的有效订单计算，开通前已下单的订单不追溯；自购返现不受开通影响。等级按有效订单与到账金豆自动升级，只升不降。</span></div>
        </div>`
      };
    }
    const s2 = s;
    const promoOrders = s2.orders.filter(o => o.type === 'share');
    const recent = promoOrders.slice(0, 3);
    const settledBeans = promoOrders.filter(o => o.status === '已返利').reduce((a, o) => a + o.beans, 0);
    return {
      title: '推客中心',
      tab: 'promoter',
      html: `
      <div class="page">
        <div class="pk-hero ${s2.isLeader ? 'leader' : 'pro'}">
          <div class="pk-top">
            <span class="pk-av">${A.icon(s2.isLeader ? 'crown' : 'rocket')}</span>
            <div class="pk-nm"><b>${A.esc(s2.phone || '微信用户')}</b><span>${s2.isLeader ? '推客团长' : s2.team ? '已加入「' + A.esc(s2.team.teamName) + '」· 团员' : '已开通推客中心'}</span></div>
            <span class="pk-lv">${s2.isLeader ? '团长' : A.levelName(s2.level).split(' ')[0]}</span>
          </div>
          <div class="pk-stats">
            <div><span>我的金豆</span><b>${s2.beans}</b></div>
            <div><span>分享成交入账</span><b>${settledBeans}</b></div>
            <div><span>累计到账</span><b>${s2.stats.beansEarned}</b></div>
          </div>
        </div>
        <div class="bean-strip" onclick="App.go('exchange')">
          <div class="bs-l"><span class="bs-ic">${A.icon('coin')}</span><div><b>${s2.beans} 金豆</b><span>≈ ${A.beanYuan(s2.beans)} · 100 金豆 = ¥1</span></div></div>
          <div class="bs-r">去换钱 ${A.icon('chev')}</div>
        </div>
        ${s2.team ? `<div class="pk-note">你已加入「${A.esc(s2.team.teamName)}」· 团内分享佣金更有优势，自购返现规则不变（由团长小程序卡片邀请加入）。</div>` : ''}
        ${s2.isLeader ? `<div class="pk-note">团长身份已开通：团内其他成员的订单可额外获得团长奖励（团长本人购买或直接分享不重复叠加）。</div>` : ''}
        <div class="tree-menu">
          ${[
            { title: '收益与资产', items: [
              { icon: 'megaphone', bg: '#FFF1E6', ink: '#FF7A1A', name: '推广订单', sub: promoOrders.length ? `好友通过你的链接下单 · ${promoOrders.length} 笔` : '好友通过你的专属链接下单的订单', act: "App.go('promo-orders')" },
              { icon: 'coin', bg: '#FFF5E2', ink: '#E0A012', name: '我的金豆', sub: `${s2.beans} 金豆 ≈ ${A.money(s2.beans / 100)} · 100 金豆 = ¥1`, act: "App.go('wallet')" },
              { icon: 'exchange', bg: '#E7F8F1', ink: '#12A673', name: '金豆换钱', sub: '金豆兑换为现金余额', act: "App.go('exchange')" },
              { icon: 'bank', bg: '#EAF2FF', ink: '#3B7BFF', name: '提现', sub: `现金余额 ${A.money(s2.cash)} · 提现到微信零钱`, act: "App.go('withdraw')" },
              { icon: 'idcard', bg: '#F1EDFF', ink: '#7C5CFC', name: '实名认证', sub: s2.realName ? '已完成实名认证' : '未实名，点击去认证', act: "App.go('realname')" }
            ]},
            { title: '推广与成长', items: [
              { icon: 'medal', bg: '#FFF3EA', ink: '#FF7A1A', name: '推客等级', sub: A.levelName(s2.level) + ' · 查看升级条件与等级权益', act: "App.go('levels')" },
              { icon: 'link', bg: '#EAF2FF', ink: '#3B7BFF', name: '商品转链', sub: '生成专属分享链接，好友下单得分享佣金', act: "App.go('tool')" },
              { icon: 'team', bg: '#E7F8F1', ink: '#12A673', name: '邀请好友', sub: `直邀有效用户 ${s2.directInvites} 人 · 邀请仅用于等级统计`, act: "App.go('invite')" },
              { icon: 'book', bg: '#F1EDFF', ink: '#7C5CFC', name: '返现说明', sub: '自购返现 · 分享佣金 · 团队权益说明', act: "App.go('rules')" }
            ]},
            { title: '团队', items: [
              { icon: 'team', bg: '#E7F8F1', ink: '#12A673', name: '我的团队', sub: s2.team ? `已加入「${A.esc(s2.team.teamName)}」· 团内分享佣金更有优势` : s2.isLeader ? '团长 · 可发送小程序卡片邀请团员' : '未加入团队（由团长小程序卡片邀请）', act: 'App.openTeamInfo()' },
              { icon: 'crown', bg: '#FFEFE0', ink: '#E07A12', name: s2.isLeader ? '团长中心' : '团长入驻', sub: s2.isLeader ? '团员情况 · 团长管理奖 · 团队邀请' : '联系客服了解入驻费用与团长返利政策', act: `App.go('${s2.isLeader ? 'leader-center' : 'leader-apply'}')` }
            ]}
          ].map(g => `<div class="tree-group">
            <div class="tree-title"><i></i>${g.title}</div>
            ${g.items.map(it => `<div class="tree-row" onclick="${it.act}">
              <span class="tree-ic" style="background:${it.bg};color:${it.ink}">${A.icon(it.icon)}</span>
              <div class="tree-tx"><b>${it.name}</b><span>${it.sub}</span></div>
              <span class="tree-chev">${A.icon('chev')}</span>
            </div>`).join('')}
          </div>`).join('')}
        </div>
        <div class="foot-note">${A.icon('info')}<span>不同商品返现金额不同，页面仅展示预计返现金额与金豆，不展示内部结算口径；展示金额仅供示意，以订单最终结算为准。</span></div>
      </div>`
    };
  });

  /* ===== 推客等级 ===== */
  A.registerPage('levels', () => {
    const s = A.state;
    if (!s.opened) {
      return { title: '推客等级', back: true, tab: false, html: `<div class="page">${A.empty('medal', '开通推客后可查看等级成长', '')}<button class="btn" onclick="App.openPromoter()">0 元开通推客</button></div>` };
    }
    const info = [
      { lv: 1, name: 'Lv1 初级推客', cond: '完成实名 + 同意《推客协议》+ 0 元开通，开通即 Lv1', selfR: '已享', shareR: '基础档', teamShareR: '基础档+' },
      { lv: 2, name: 'Lv2 中级推客', cond: '近 30 天有效订单 ≥ 10 单，或累计到账金豆 ≥ 1,000', selfR: '已享', shareR: '进阶档', teamShareR: '进阶档+' },
      { lv: 3, name: 'Lv3 高级推客', cond: '近 30 天有效订单 ≥ 50 单，且累计到账金豆 ≥ 8,000，且直邀有效用户 ≥ 10 人', selfR: '已享', shareR: '高阶档', teamShareR: '高阶档+' }
    ];
    return {
      title: '推客等级', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card" style="display:flex;align-items:center;gap:12px">
          <div style="width:46px;height:46px;border-radius:50%;background:linear-gradient(135deg,#FFB02E,#FF6A1F);display:grid;place-items:center;color:#fff;font-weight:800;font-size:17px">${A.levelName(s.level).split(' ')[0]}</div>
          <div style="flex:1"><b style="font-size:15px">${A.levelName(s.level)}</b><div class="small muted">${s.team ? '团内团员 · 团内分享佣金更优' : s.isLeader ? '推客团长 · 团内订单额外奖励' : '普通推客 · 自购返现 + 分享佣金'}</div></div>
        </div>
        ${info.map(x => `<div class="level-card ${s.level === x.lv ? 'cur' : ''}">
          <div class="lc-top"><b>${x.name}</b>${s.level === x.lv ? '<span class="badge orange">当前等级</span>' : s.level > x.lv ? '<span class="badge green">已达成</span>' : '<span class="badge">待升级</span>'}</div>
          <div class="lc-grid">
            <div class="lc-box"><span>自购返现</span><b>${x.selfR}</b></div>
            <div class="lc-box"><span>分享佣金</span><b>${x.shareR}</b></div>
            <div class="lc-box"><span>加团分享</span><b>${x.teamShareR}</b></div>
          </div>
          <div class="lc-cond">升级条件：${x.cond}</div>
        </div>`).join('')}
        <div class="foot-note">${A.icon('info')}<span>100 金豆 = ¥1.00；具体返现金额以下单页展示及订单最终结算为准。${FOOT}</span></div>
        <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>自购返现所有登录用户均可享，开通推客或加入团队后不变；分享佣金需开通推客，等级越高分享佣金越高，加入团队更有优势；团长对团内其他成员的订单另有额外奖励（本人购买或直接分享不重复享受）。具体返佣口径属于平台内部规则，不对外公示。</span></div>
        <button class="btn ghost" onclick="App.go('rules')">查看返现说明</button>
      </div>`
    };
  });

  /* ===== 商品转链工具 ===== */
  A.registerPage('tool', () => {
    const s = A.state;
    if (!s.opened) {
      return { title: '商品转链', back: true, tab: false, html: `<div class="page">${A.empty('link', '开通推客后可解锁转链工具', '')}<button class="btn" onclick="App.openPromoter()">0 元开通推客</button></div>` };
    }
    const list = DATA.PRODUCTS.slice(0, 8);
    const acts = (DATA.ACTIVITIES || []).filter(a => a && a.status !== 'offline' && /^jutuike_\d+$/.test(String(a.id))).slice(0, 8);
    return {
      title: '商品转链工具', back: true, tab: false,
      html: `
      <div class="page">
        <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>选择商品生成专属分享链接，好友通过你的链接下单后可获得分享佣金；仅对支持归因的商品开放转链。</span></div>
        ${list.map(p => {
          const rb = A.shareRebate(p);
          return `<div class="tool-item">
            <div class="ti-pic" style="background:${p.bg}">${p.emoji}</div>
            <div class="ti-tx"><b>${A.esc(p.title)}</b><span>券后 ${A.money(p.price)} · 分享成交预估 ${rb ? rb.beans : 0} 金豆 ≈ ${A.money(rb ? rb.amount : 0)}</span></div>
            <button class="btn xs" onclick="App.openShareProduct('${p.id}')">转链</button>
          </div>`;
        }).join('')}
        ${acts.length ? `<div class="sec-h"><h3><i></i>平台活动转链（真实 sid）</h3><a>${acts.length} 个</a></div>
        ${acts.map(a => `<div class="tool-item">
          <div class="ti-pic" style="background:#EAF2FF">🎁</div>
          <div class="ti-tx"><b>${A.esc(A.actTitleShort(a.title))}</b><span>${A.esc(A.activitySceneName(a.scene))} · 成交按 sid 自动归因</span></div>
          <button class="btn xs" onclick="App.openActivityLink('${A.esc(a.id)}')">转链</button>
        </div>`).join('')}` : ''}
        <div class="comp-bar">${A.icon('shield')}<span>分享链接仅用于归因与优惠展示，不自动写入剪切板；预估金额以最终结算为准。</span></div>
      </div>`
    };
  });

  /* ===== 邀请好友 ===== */
  A.registerPage('invite', () => {
    const s = A.state;
    if (!s.opened) {
      return { title: '邀请好友', back: true, tab: false, html: `<div class="page">${A.empty('team', '开通推客后可邀请好友', '')}<button class="btn" onclick="App.openPromoter()">0 元开通推客</button></div>` };
    }
    if (!s.invitedList) s.invitedList = [];
    const code = s.inviteCode || '';
    const link = s.inviteLink || (s.invitePath ? (location.origin + location.pathname + '#' + s.invitePath) : (code ? (location.origin + location.pathname + '#/login?inviteCode=' + encodeURIComponent(code)) : ''));
    return {
      title: '邀请好友', back: true, tab: false,
      html: `
      <div class="page">
        <div class="pk-hero pro">
          <div class="pk-top"><span class="pk-av">${A.icon('team')}</span><div class="pk-nm"><b>邀请好友</b><span>邀请仅用于等级统计与成长，不产生人头奖励</span></div></div>
          <div class="pk-stats">
            <div><span>直邀有效用户</span><b>${s.directInvites || 0}</b></div>
            <div><span>我的等级</span><b>${A.levelName(s.level).split(' ')[0]}</b></div>
          </div>
        </div>
        <div class="card">
          <div class="small muted" style="margin-bottom:5px">我的邀请码</div>
          <div style="display:flex;align-items:center;justify-content:space-between">
            <b style="font-size:22px;letter-spacing:3px">${A.esc(code || '—')}</b>
            <button class="btn soft xs" onclick="App.copyText('${A.esc(code)}')">复制邀请码</button>
          </div>
          <div class="divider"></div>
          <div class="small muted">邀请链接：${A.esc(link || '—')}</div>
          <div style="display:flex;gap:8px;margin-top:10px">
            <button class="btn sm" onclick="App.copyText('${A.esc(link)}')">复制链接</button>
          </div>
        </div>
        <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>加入团队需要由团长在微信里发送「团队邀请小程序卡片」，你点击卡片后才能进入入团确认页；不能在推客中心自行加入。</span></div>
        <div class="sec-h"><h3><i></i>已邀请好友</h3><a>${s.invitedList.length} 人</a></div>
        <div class="card">
          ${s.invitedList.length ? s.invitedList.map(u => `<div class="tx-row">
            <div class="tx-ic">${A.iconTile('user', '#F1EDFF', '#6544E8')}</div>
            <div class="tx-tx"><b>${A.esc(u.name)}</b><span>${A.time(u.time)} 绑定 · ${u.valid ? '已完成首单' : '待首单'}</span></div>
            <span class="badge ${u.valid ? 'green' : 'orange'}">${u.valid ? '有效' : '待激活'}</span>
          </div>`).join('') : `<div class="small muted" style="text-align:center;padding:14px 0">还没有邀请记录</div>`}
        </div>
        <div class="tip" style="margin-top:10px">${A.icon('info')}<span>邀请关系用于等级统计（直邀有效用户）；不按人头计酬。团队邀请另由团长发起，好友需打开链接确认后加入。</span></div>
      </div>`
    };
  });

  /* ===== 返现说明（不展示佣金比例与平台佣金基数） ===== */
  A.registerPage('rules', () => ({
    title: '返现说明', back: true, tab: false,
    html: `
      <div class="page">
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>返现怎么到账</h3></div>
          <div class="small" style="color:var(--ink2);line-height:1.8">
            商品页会直接展示本单预计返现金额与金豆，无需自己换算。原平台订单完成且平台收到渠道结算款后，金豆自动到账；100 金豆 = ¥1.00，可「金豆换钱」后提现。不同商品、品类与活动对应的返现金额可能不同，以下单页展示与最终结算为准。
          </div>
        </div>
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>自购与分享</h3></div>
          <div class="small" style="color:var(--ink2);line-height:1.8">
            <b>自购返现：</b>所有登录用户下单均可享自购返现，开通推客或加入团队后自购返现规则不变。<br>
            <b>分享佣金：</b>开通推客后，好友通过你的专属链接下单，你可获得分享佣金；等级越高，分享佣金越高；加入团队后，分享佣金更有优势。<br>
            <b>好友同享：</b>好友通过你的链接下单，好友本人同样可享自购返现。<br>
            <b>单层分佣：</b>所有链路仅一层，不设二级 / 三级分佣——A 分享给 B、B 再分享给 C 时，C 的订单只归属 B，A 不再获得分佣。<br><br>
            具体返佣规则与结算口径属于平台内部规则，不对外公示；你不必计算比例，页面会直接展示预计到账金额。
          </div>
        </div>
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>推客团长与团队</h3></div>
          <div class="small" style="color:var(--ink2);line-height:1.8">
            团长入驻需先联系平台客服，核实后人工开通并按月考核。团员加入团队后分享佣金更有优势；团长对团内其他成员的订单可另享团长奖励，团长本人购买或直接分享的订单不重复享受；团长可查看团内团员脱敏汇总。入团需通过团长分享的小程序卡片确认，同一时间只属于一个团，加入团队不收取任何费用。
          </div>
        </div>
        <div class="foot-note">${A.icon('info')}<span>${FOOT}</span></div>
        <div class="tip" style="margin-bottom:10px">${A.icon('shield')}<span>禁止绝对化收益承诺；页面展示的预估金额均以最终结算为准。退款 / 售后将按各角色实际所得分别冲正。</span></div>
        <button class="btn ghost" onclick="App.go('promoter')">返回推客中心</button>
      </div>`
  }));

  /* ===== 团长入驻（联系客服了解费用与返利） ===== */
  A.registerPage('leader-apply', () => {
    const s = A.state;
    if (s.isLeader) {
      return { title: '团长中心', back: true, tab: false, html: `<div class="page">${A.empty('crown', '你已开通团长中心', '可在团长中心查看团员情况与团长管理奖')}<button class="btn" onclick="App.go('leader-center')">进入团长中心</button></div>` };
    }
    const lv3ok = s.opened && s.level === 3;
    const perfOk = s.stats.validOrders >= 50 || s.stats.beansEarned >= 800;
    return {
      title: '团长入驻', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card" style="display:flex;align-items:center;gap:11px">
          <span class="icon-tile" style="background:#FFEFE0;color:#E07A12;width:44px;height:44px;border-radius:14px">${A.icon('crown')}</span>
          <div style="flex:1;min-width:0"><b style="font-size:15px">团长入驻</b><div class="small muted">带小团队 · 团内订单额外奖励 · 查看团员情况</div></div>
          <span class="badge orange">需联系客服</span>
        </div>
        <div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>团长入驻不支持自助开通：需 Lv3 推客并联系平台客服，由客服核实业绩、说明<b>团长奖励政策</b>与月度考核要求后人工开通。团长本人购买或直接分享的订单不重复享受团长奖励。</span></div>

        <div class="sec-h"><h3><i></i>入驻条件（客服核实）</h3></div>
        <div class="card">
          ${A.kv('已完成实名认证', s.realName ? '<span class="green">✓ 已达成</span>' : '<span class="red">待完成</span>')}
          ${A.kv('当前为 Lv3 高级推客', lv3ok ? '<span class="green">✓ 已达成</span>' : `<span class="red">${s.opened ? A.levelName(s.level) : '未开通推客'}</span>`)}
          ${A.kv('账号无风控冻结 / 违规记录', '<span class="green">✓ 正常</span>')}
          ${A.kv('近 30 天有效订单或综合业绩达标（标准以客服说明为准）', perfOk ? '<span class="green">✓ 已达成</span>' : `<span class="orange">当前 ${s.stats.validOrders} 单，可联系客服核实</span>`)}
        </div>

        <div class="sec-h"><h3><i></i>入驻前客服会说明</h3></div>
        <div class="tree-menu" style="padding:4px 12px">
          ${[
            ['bank', '#FFF3EA', '#FF7A1A', '入驻费用', '由客服按当期政策说明，不收取任何未说明的费用'],
            ['chart', '#E7F8F1', '#12A673', '团长奖励政策', '客服会结合你的等级说明团内分享权益与团长奖励规则'],
            ['users', '#EAF2FF', '#3B7BFF', '团队与月度考核', '团员加入方式、团长可查看的团员信息、月度达标与退出规则']
          ].map(x => `<div class="tree-row" style="padding-left:2px" onclick="App.openLeaderContact()">
            <span class="tree-ic" style="background:${x[1]};color:${x[2]}">${A.icon(x[0])}</span>
            <div class="tree-tx"><b>${x[3]}</b><span>${x[4]}</span></div>
            <span class="tree-chev">${A.icon('chev')}</span>
          </div>`).join('')}
        </div>

        <button class="btn" onclick="App.openLeaderContact()">联系客服咨询入驻</button>
        <div class="comp-bar">${A.icon('shield')}<span>团长入驻需客服核实后办理，资格不得转让、售卖；具体费用与返利政策以客服说明及协议为准。</span></div>
      </div>`
    };
  });

  A.openLeaderContact = function () {
    const s = A.state;
    const lv = s.opened ? A.levelName(s.level) : '未开通推客';
    A.openSheet(`
      <h3>联系客服 · 团长入驻</h3>
      <div class="sheet-sub">在线客服 · 每天 09:00–21:00</div>
      <div class="chat-box">
        <div class="chat-time">今天 09:41</div>
        <div class="chat-msg left"><span class="chat-av">客</span><div class="chat-bubble">你好，想了解团长入驻吗？团长入驻需要联系客服办理，我会先说明入驻费用，以及团长这边的返利政策。</div></div>
        <div class="chat-msg right"><div class="chat-bubble me">我想了解团长入驻，费用和返利怎么算？</div></div>
        <div class="chat-msg left"><span class="chat-av">客</span><div class="chat-bubble">团长需 Lv3 并完成实名，由平台核实后人工开通；团内其他成员的订单，团长可额外获得团长奖励（本人购买或直接分享不重复享受），团员加入团队后分享佣金更有优势，自购返现规则不变。具体奖励标准、费用与月度考核要求以客服说明、当期政策和协议为准。</div></div>
        <div class="chat-msg left"><span class="chat-av">客</span><div class="chat-bubble">你当前是 ${A.esc(lv)}。如果确认了解费用与返利规则，可以添加平台运营微信，运营同事会帮你核对条件并办理入驻。</div></div>
      </div>
      <div class="card" style="background:#FAFBFD;margin:10px 0">
        ${A.kv('平台运营微信', 'suanli-service')}
        ${A.kv('在线客服', '每天 09:00–21:00')}
        ${A.kv('入驻办理', '客服核实条件后人工开通')}
      </div>
      <button class="btn" onclick="App.copyText('suanli-service')">复制平台运营微信</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">我知道了</button>
    `);
  };

  A.seedLeader = function () {
    const s = A.state;
    if (!s.leaderData) {
      s.leaderData = {
        teamName: '省钱小分队', teamCount: 18, monthOrders: 126, monthIncome: 1680,
        members: JSON.parse(JSON.stringify(DATA.SAMPLE_TEAM_MEMBERS))
      };
    }
    if (!s.orders.some(o => o.type === 'team')) {
      const p = DATA.product('p1');
      const award = Math.max(1, Math.floor((Number(p.price) || 59) * 0.8 * 100) % 200 + 20);
      const now = Date.now();
      const o1 = {
        id: 'G' + String(now - 86400000).slice(-9), productId: p.id, title: '团员自购 · ' + p.title, emoji: p.emoji, bg: p.bg,
        platform: p.platform, price: p.price, type: 'team', kind: 'leader', status: '已入账',
        beans: award, rebate: award / 100, createdAt: now - 86400000,
        timeline: [{ label: '团员自购', time: now - 86400000 }, { label: '原平台订单完成', time: now - 86000000 }, { label: '渠道结算到账 · 已入账', time: now - 85000000 }]
      };
      const o2 = {
        id: 'G' + String(now - 3600000).slice(-9), productId: p.id, title: '团员分享订单 · ' + p.title, emoji: p.emoji, bg: p.bg,
        platform: p.platform, price: p.price, type: 'team', kind: 'leader', status: '待审核',
        beans: award, rebate: award / 100, createdAt: now - 3600000,
        timeline: [{ label: '团员分享 · 好友下单', time: now - 3600000 }, { label: '原平台订单完成 · 待渠道结算', time: now - 1800000 }]
      };
      s.orders.unshift(o2, o1);
      s.beans += award;
      s.beanTx.unshift({ id: 'T' + String(now).slice(-8), type: 'in', title: '团长管理奖入账', sub: o1.title, beans: award, time: now - 85000000 });
    }
  };
  A.demoOpenLeader = function () {
    const s = A.state;
    s.realName = true;
    s.opened = true;
    s.level = 3;
    s.team = null;
    s.isLeader = true;
    s.leaderData = null;
    A.seedLeader();
    A.save();
    A.closeSheet();
    A.go('leader-center');
    A.toast('平台已为你开通团长中心');
  };

  /* ===== 团长中心 ===== */
  A.registerPage('leader-center', () => {
    const s = A.state;
    if (!s.isLeader) {
      return { title: '团长中心', back: true, tab: false, html: `<div class="page">${A.empty('crown', '你还不是推客团长', '团长需联系平台开通')}<button class="btn" onclick="App.go('leader-apply')">了解团长开通</button></div>` };
    }
    const ld = s.leaderData || { teamName: '我的团队', teamCount: 0, monthOrders: 0, monthIncome: 0, members: [], awardFlows: [] };
    const awardFlows = ld.awardFlows || [];
    const totalAward = ld.awardTotalBeans || 0;
    const settledAward = ld.awardSettledBeans || 0;
    const members = ld.members || [];
    return {
      title: '团长中心', back: true, tab: false,
      html: `
      <div class="page">
        <div class="pk-hero leader">
          <div class="pk-top">
            <span class="pk-av">${A.icon('crown')}</span>
            <div class="pk-nm"><b>团长中心</b><span>${A.esc(ld.teamName)} · 团长 · ${ld.qualified ? '本月已达标' : '本月考核中'}</span></div>
            <span class="pk-lv">团长</span>
          </div>
          <div class="pk-stats">
            <div><span>团队人数</span><b>${ld.teamCount || members.length} <small style="font-size:10px;opacity:.7">人</small></b></div>
            <div><span>本月团队订单</span><b>${ld.monthOrders} <small style="font-size:10px;opacity:.7">/ 100</small></b></div>
            <div><span>累计团长管理奖</span><b>${totalAward} <small style="font-size:10px;opacity:.7">豆</small></b></div>
          </div>
        </div>
        <div class="pk-note">本月达标进度：团队有效订单 ${ld.monthOrders} / 100 单（${ld.qualified ? '已达标' : '考核中'}）· 综合业绩是否达标以平台内部考核为准。新团长首月为保护期，次月起按自然月考核。</div>

        <div class="card">
          <div style="display:flex;align-items:center;gap:10px">
            ${A.iconTile('megaphone', '#FFF3EA', '#FF7A1A', 'tile-40')}
            <div style="flex:1;min-width:0"><b style="font-size:13px">邀请好友入团</b><div class="small muted">服务端生成团队邀请码 · 好友确认后才绑定</div></div>
            <button class="btn xs" onclick="App.openInviteTeam()">生成邀请</button>
          </div>
          <div class="small muted" style="margin-top:8px;line-height:1.65">入团确认页会展示团长昵称、团员权益与绑定规则；未勾选协议 / 未确认不建立团队关系。同一用户同一时间只能加入一个团（锁定期 30 天）。</div>
        </div>

        <div class="sec-h"><h3><i></i>团员情况</h3><a>仅展示本团脱敏数据</a></div>
        <div class="card">
          ${members.length ? members.map(m => `<div class="member-row">
            <div class="m-av">${A.icon('user')}</div>
            <div class="m-tx"><b>${A.esc(m.name)}</b><span>Lv${m.level} 团员 · 本月 ${m.orders} 单 · 团员返利 ${A.money(m.commission)}</span></div>
            <span class="badge ${m.orders >= 10 ? 'green' : 'orange'}">${m.orders >= 10 ? '活跃' : '本月'}</span>
          </div>`).join('') : `<div class="small muted" style="text-align:center;padding:14px 0">还没有团员，生成邀请链接分享给好友吧</div>`}
        </div>
        <div class="small muted" style="padding:0 4px 8px;line-height:1.65">以上为团员订单产生的返利汇总（仅金额 / 单量 / 状态）；团长奖励由平台按规则结算入团长金豆账户，团员自购返现与分享佣金照常到账。团长不可查看团员手机号、实名、地址等敏感信息。</div>

        <div class="sec-h"><h3><i></i>团长管理奖明细</h3><a>共 ${awardFlows.length} 笔</a></div>
        <div class="card">
          ${awardFlows.length ? awardFlows.map(f => `<div class="tx-row">
            <div class="tx-ic" style="background:${f.status === 'settled' ? '#E7F8F1' : '#FFF5E2'};color:${f.status === 'settled' ? '#00A36C' : '#C07B0A'}">${A.icon(f.status === 'settled' ? 'check' : 'clock')}</div>
            <div class="tx-tx"><b>团长管理奖</b><span>${A.time(f.createdAt)} · ${f.status === 'settled' ? '已入账' : '待结算'}</span></div>
            <div class="tx-amt in">+${f.beans || 0}<span class="st">${f.status === 'settled' ? '已入账' : '待结算'}</span></div>
          </div>`).join('') : `<div class="small muted" style="text-align:center;padding:14px 0">暂无团长管理奖记录</div>`}
        </div>
        <div class="tip orange">${A.icon('info')}<span>已入账管理奖 ${settledAward} 金豆；未达标 / 团关系未确认时团长管理奖暂停发放，连续 2 个月未达标自动退出团长。</span></div>
        <div class="comp-bar">${A.icon('shield')}<span>团长奖励按平台规则结算，具体金额以实际到账为准，不展示内部结算口径。</span></div>
      </div>`
    };
  });

  A.openInviteTeam = async function () {
    const s = A.state;
    const teamName = (s.leaderData && s.leaderData.teamName) || '我的团队';
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录'); return; }
    try {
      const res = await CPS_API.leaderTeamInvite();
      const path = res.sharePath || ('/join-confirm/' + encodeURIComponent(res.inviteCode));
      const link = location.origin + location.pathname + '#' + path;
      const miniEnv = A.isMiniProgramEnv();
      A._miniSharePayload = { page: 'team-join', code: String(res.inviteCode || ''), title: '邀请你加入团队「' + (res.teamName || teamName) + '」', text: '好友通过团长邀请加入团队，团内分享佣金更有优势，自购返现规则不变，入团免费。' };
      A.openSheet(`
        <h3>分享团队邀请</h3>
        <div class="sheet-sub">好友通过你的邀请进入入团确认页，确认后加入「${A.esc(res.teamName || teamName)}」</div>
        <div class="card" style="background:#FAFBFD;margin-bottom:10px">
          <div class="small muted" style="margin-bottom:3px">团队邀请码</div>
          <b style="font-size:20px;letter-spacing:2px">${A.esc(res.inviteCode)}</b>
          <div class="small muted" style="margin-top:8px;word-break:break-all">${A.esc(link)}</div>
        </div>
        ${miniEnv ? `<button class="btn" onclick="App.openMiniSharePage()">转发给微信好友（小程序卡片）</button>
        <button class="btn soft" style="margin-top:8px" onclick="App.copyText('${A.esc(link)}')">复制邀请链接</button>` : `<button class="btn" onclick="App.copyText('${A.esc(link)}')">复制邀请链接</button>`}
        <button class="btn soft" style="margin-top:8px" onclick="App.copyText('${A.esc(res.inviteCode)}')">复制邀请码</button>
        <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
      `);
    } catch (e) {
      A.toast('生成团队邀请失败：' + ((e && e.message) || '请稍后重试'));
    }
  };
  A.openJoinFromCard = function (code) {
    A.closeSheet();
    A.go('join-confirm' + (code ? '/' + encodeURIComponent(code) : ''));
  };
  A.openDemoInviteCard = function () {
    A.closeSheet();
    A.openInviteTeam();
  };

  /* ===== 入团确认页 ===== */
  A.registerPage('join-confirm', (param) => {
    const s = A.state;
    const code = String(param || s.pendingInviteCode || '').trim().toUpperCase();
    if (code && s.pendingInviteCode !== code) { s.pendingInviteCode = code; s.pendingTeamCard = null; A.save(); }
    if (code && !s.pendingTeamCard && window.CPS_API && CPS_API.user && !A._fetchingTeamCard) {
      A._fetchingTeamCard = true;
      CPS_API.teamCard(code).then(card => {
        s.pendingTeamCard = card; A._fetchingTeamCard = false; A.save(); A.render();
      }).catch(() => { A._fetchingTeamCard = false; });
    }
    const card = s.pendingTeamCard || {};
    const teamName = card.teamName || (s.team && s.team.teamName) || '团队';
    const joined = !!s.team;
    if (!code && !joined && !s.isLeader) {
      return { title: '入团确认', back: true, tab: false, html: `<div class="page">${A.empty('team', '还没有团队邀请', '请通过团长发送的邀请链接进入')}<button class="btn ghost" onclick="App.back()">返回</button></div>` };
    }
    return {
      title: '入团确认', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card" style="display:flex;align-items:center;gap:11px">
          <div style="width:44px;height:44px;border-radius:50%;background:linear-gradient(140deg,#FFB02E,#FF6A1F);display:grid;place-items:center;color:#fff;font-weight:700;font-size:16px;flex:none">团</div>
          <div style="flex:1;min-width:0"><b style="font-size:15px">${A.esc(card.leaderNickname || '团长')}</b><div class="small muted">邀请你加入团队「${A.esc(teamName)}」${card.memberCount != null ? ' · 当前 ' + card.memberCount + ' 人' : ''}</div></div>
          <span class="badge orange">团长</span>
        </div>
        <div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>你通过团长发送的<b>团队邀请</b>进入本页；确认后加入团队，团内分享佣金更有优势。邀请码：${A.esc(code || '—')}</span></div>

        <div class="sec-h"><h3><i></i>入团后你能得到</h3></div>
        <div class="card">
          <div class="small" style="color:var(--ink2);line-height:1.9">
            <b>· 团内分享佣金更有优势：</b>加入团队后，你的分享佣金按团内权益计算，等级越高分享佣金越高。<br>
            <b>· 自购返现规则不变：</b>所有登录用户均可享自购返现，入团后自购返现规则不变。<br>
            <b>· 加入不收费：</b>入团不收取任何费用，不设二级 / 三级分佣。<br>
            <b>· 返利仍到本人账户：</b>自购返现、分享佣金均结算到你本人金豆账户，可换钱 / 提现 / 查流水。
          </div>
        </div>

        <div class="sec-h"><h3><i></i>入团规则与授权</h3></div>
        <div class="card">
          <div class="small" style="color:var(--ink2);line-height:1.9">
            · 同一时间只能加入一个团；入团后 30 天锁定期内不可更换团队；退出后 30 天内不可加入新团。<br>
            · 团长可查看你的脱敏昵称、UID、等级、订单数及产生的佣金汇总 / 明细（不包含手机号、实名、地址）。<br>
            · 团队关系用于团员权益与团队管理，不改变订单归因与你的等级权益；可申请退出团队。<br>
            · 未开通推客需先 0 元开通后才能确认入团；未确认不会绑定。
          </div>
        </div>

        ${s.isLeader ? `<div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>你当前是团长身份，无需加入其他团队。</span></div>` : joined ? `<div class="tip green" style="margin-bottom:10px">${A.icon('check')}<span>你已加入「${A.esc(s.team.teamName)}」，团内分享佣金已按团内权益计算。</span></div>` : `
        <div class="check-row" onclick="App.toggleJoinAgree(this)">
          <span class="check" id="joinAgree">${A.icon('check')}</span>
          <span>我已阅读并同意《团规》与《信息授权》，确认加入「${A.esc(teamName)}」。</span>
        </div>
        <button class="btn" onclick="App.confirmJoin()">${s.opened ? '确认加入团队' : '0 元开通推客并加入'}</button>
        <button class="btn ghost" style="margin-top:8px" onclick="App.back()">暂不加入</button>${''}`}
        ${!s.opened && !s.isLeader ? `<div class="tip" style="margin-top:10px">${A.icon('info')}<span>你还未开通推客：点击上方按钮将先完成实名认证并 0 元开通，随后返回本页确认入团。</span></div>` : ''}
        <div class="comp-bar">${A.icon('shield')}<span>确认加入前不会绑定团队关系；推客中心没有直接加入团队的入口，只能通过团长发送的邀请进入。</span></div>
      </div>`
    };
  });
  A.toggleJoinAgree = function (row) {
    const c = row.querySelector('.check');
    if (c) c.classList.toggle('on');
  };
  A.confirmJoin = async function () {
    const s = A.state;
    if (s.isLeader) { A.toast('团长身份无需加入团队'); return; }
    const agree = document.getElementById('joinAgree');
    if (!agree || !agree.classList.contains('on')) { A.toast('请先勾选同意《团规》与《信息授权》'); return; }
    const code = String(s.pendingInviteCode || '').trim().toUpperCase();
    if (!s.opened) {
      s.pendingJoin = true;
      A.save();
      await A.openPromoter();
      return;
    }
    if (!code) { A.toast('缺少团队邀请码，请通过团长邀请链接进入'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录'); return; }
    try {
      const res = await CPS_API.joinTeam(code, true);
      await A.syncRemoteAccount();
      s.pendingInviteCode = '';
      s.pendingTeamCard = null;
      A.save();
      A.tabGo('promoter');
      A.toast('已加入「' + ((res && res.teamName) || (s.team && s.team.teamName) || '团队') + '」');
    } catch (e) { A.toast('加入团队失败：' + ((e && e.message) || '请稍后重试')); }
  };
})();
