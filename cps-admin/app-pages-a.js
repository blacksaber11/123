/* 模块 01-02：工作台、渠道与供给 */
RENDER['dash-home'] = () => {
  const todos = [
    ['提','#fff1e8','#c95622','待审提现','6 笔 · 最早等待 2h 18m','¥3,280','wd-review'],
    ['单','#eef5ff','#3568ad','异常订单','归因失败 / 金额不一致','12','or-attribution'],
    ['信','#f2f0ff','#5b46b8','死信任务','待人工处理','4','or-dlq'],
    ['对','#fff8e6','#9a6a12','对账差异','拼多多 / 聚推客账单','3','or-recon'],
    ['工','#edf9f3','#147a55','客诉工单','2 笔临近 SLA','9','rk-tickets'],
    ['警','#fff0ee','#b83b24','接口告警','聚推客回调延迟','2','sy-alerts'],
    ['映','#eef7ff','#2f5fa8','映射待审核','外卖门店 / 酒店房型','7','pr-mapping'],
    ['巡','#f5f7fa','#5e6b7f','内容巡检','敏感词命中','1','rk-content']
  ];
  const recent = AState.audit.length ? AState.audit.slice(0, 6) : [
    { text:'李运营 保存分润配置 v9 草稿', time: Date.now() - 32*60000 },
    { text:'周财务 审核通过提现 WD-20261216-01 → 待打款', time: Date.now() - 44*60000 },
    { text:'陈渠道 完成聚合渠道接口测通（4 项通过）', time: Date.now() - 55*60000 },
    { text:'赵风控 处置风险事件 RE-901 冻结提现', time: Date.now() - 70*60000 },
    { text:'李运营 保存首页资源位 v12 草稿', time: Date.now() - 84*60000 }
  ];
  const readAll = AState.readTodos['dash-home'];
  return `<div class="wb-hero">
      <div>
        <h1>工作台</h1>
        <p>运营负责人 · 2026-12-16 周三 · 今日需优先处理提现审核与 12 笔异常订单</p>
      </div>
      <div class="wbh-r">
        ${H.btn('刷新数据','', '刷新数据')}
        ${H.btn('导出日报','', '导出日报')}
        <button class="hbtn solid" onclick="go('wd-review','m07')">去审核提现</button>
      </div>
    </div>` +
  H.kpis([
    ['今日 GMV（联盟口径）','¥128,640',`<span class="up">+12.4%</span> 较昨日`],
    ['今日订单数','1,284',`<span class="up">+8.6%</span> 较昨日`],
    ['预估净佣金 C','¥9,860.40',`C_gross 扣费后`],
    ['平台留存（今日）','¥5,214.60',`约占净佣金 52.9%`],
    ['已发金豆','¥7,428.00',`742,800 金豆 · 含团长管理奖`],
    ['待结算金豆','¥1,246.00',`124,600 金豆 · 待对账`],
    ['提现待审金额','¥3,280.00',`6 笔待处理`],
    ['退款率','1.8%',`<span class="up">-0.3pt</span> 较昨日`]
  ]) +
  H.grid(
    H.card('待办中心', '<div class="todo-grid">'+todos.map(t=>`<div class="todo ${readAll?'read':''}" onclick="go('${t[6]}')"><div class="ic" style="background:${t[1]};color:${t[2]}">${t[0]}</div><div style="min-width:0"><b>${t[3]}</b><small>${t[4]}</small></div><div class="cnt">${t[5]}</div></div>`).join('')+'</div>',
      {right:`<button class="btn sm" data-todo-read ${readAll?'disabled':''} onclick="adminMarkAllRead()">${readAll?'已全部已读':'全部已读'}</button>`, sub:'点击卡片直达处理页面'}),
    H.card('快捷操作', `<div class="quick-grid">
        ${[
          ['单','查订单',"go('or-list','m05')"],
          ['审','提现审核',"go('wd-review','m07')"],
          ['工','新建工单',"adminOpenTicketForm()"],
          ['调','金豆调整',"adminOpenAdjustForm()"],
          ['团','团长开通',"go('us-leader','m04')"],
          ['对','差异对账',"go('or-recon','m05')"],
          ['课','系统参数',"go('sy-params','m10')"],
          ['客','用户端预览',"adminAct('预览用户端')"]
        ].map(q=>`<div class="quick" onclick="${q[2]}"><i>${q[0]}</i>${q[1]}</div>`).join('')}
      </div>
      <div class="divider"></div>
      <div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">最近操作</h3><span class="sub">实时审计</span></div>
      <div class="timeline">${recent.map(a=>`<div class="tl-item"><span class="t">${fmtTime(a.time)}</span><span class="c">${esc(a.text)}</span></div>`).join('')}</div>`,
      {sub:'常用入口'})
  ,'','grid-2') +
  H.grid(
    H.card('渠道健康', '<div class="health">'+
      [['拼多多（多多进宝）','g','正常','今日调用 32.1k','错误率 0.31%, 最近同步 09:42'],
       ['美团联盟','g','正常','今日调用 16.0k','错误率 0.48%, 最近同步 09:41'],
       ['聚推客（内部聚合）','o','关注','今日调用 2.4k','回调延迟 42s, 3 场景启用'],
       ['淘宝联盟（V1.1）','b','待接入','扩展接入位','完成权限与淘口令流程'],
       ['京东联盟（V1.1）','b','待接入','扩展接入位','subUnionId 待有量申请'],
       ['飞猪（V1.1）','b','待接入','扩展接入位','酒店同步 / 房型映射']]
      .map(x=>`<div class="health-item"><span class="dot ${x[1]}"></span><div><b>${x[0]}</b><small>${x[4]||''}</small></div><div class="r">${x[2]}<br>${x[3]}</div></div>`).join('')+
      '</div>',{sub:'直连 + 聚合'}),
    H.card('近 7 日净佣金 C 趋势', H.bars([6.8,7.4,7.1,8.2,8.9,9.2,9.86],['12-10','12-11','12-12','12-13','12-14','12-15','今日']) + `<div class="small muted" style="margin-top:6px">单位：千元；近 7 日累计净佣金 C ¥60.46k，日环比 +7.2%。</div>`, {sub:'直连 + 聚合补充'})
  ,'','grid-2') +
  H.card('今日渠道表现', H.table(['渠道','渠道类型','订单数','GMV','C_gross','服务费率 f','净佣金 C','平台留存','错误率'],[
    `<tr><td><span class="strong">拼多多（多多进宝）</span></td><td>${H.badge('直连','info')}</td><td class="num">820</td><td class="num">¥82,400</td><td class="num">¥7,040</td><td class="num">官方净额</td><td class="num strong">¥6,820</td><td class="num">¥3,640</td><td class="num">0.31%</td></tr>`,
    `<tr><td><span class="strong">美团联盟</span></td><td>${H.badge('直连','info')}</td><td class="num">398</td><td class="num">¥38,900</td><td class="num">¥3,120</td><td class="num">官方净额</td><td class="num strong">¥2,860</td><td class="num">¥1,460</td><td class="num">0.48%</td></tr>`,
    `<tr><td><span class="strong">补充聚合渠道（内部）</span></td><td>${H.badge('聚合','purple')}</td><td class="num">66</td><td class="num">¥7,340</td><td class="num">¥540</td><td class="num">10%</td><td class="num strong">¥486</td><td class="num">¥240</td><td class="num">0.62%</td></tr>`
  ]),{plain:true, sub:'实时快照 · 演示数据', right:`<button class="btn sm" onclick="go('or-list','m05')">查看全部订单</button>`}) +
  H.note('净佣金口径：全部按 <b>C = C_gross × (1 − f) − 其他应扣</b> 计算；聚合渠道按合同费率 f 计算净佣金 C，年费 / 保证金单列平台成本。用户端不展示聚推客 / 聚合渠道名、渠道服务费、C_gross / 净佣金 C、平台留存或上级分账；内部字段仅中台可见。');
};

RENDER['ch-list'] = () => {
  const TABS = ['直连渠道','聚合渠道（聚推客）'];
  const cur = TABS.includes(AState.tabs['ch-list']) ? AState.tabs['ch-list'] : TABS[0];
  const chCfg = AState.channelConfigs || {};
  const customList = Array.isArray(chCfg.customList) ? chCfg.customList : [];
  const customDirect = customList.filter(c => c.type !== 'aggregator');
  const customAgg = customList.filter(c => c.type === 'aggregator');
  const yz = chCfg.jutuike || {};
  const CHANNEL_ROWS = [
    { name:'拼多多（多多进宝）', env:'生产', state:'已接入', dot:'g',
      auth:'app_key + app_secret（MD5 签名）<br><span class="small muted">当前：pdd_****8f2c</span>',
      attr:'p_id（推广位）+ custom_parameters（≤64 字节透传 click_token）',
      win:'15 天', settle:'每月 20 日（确认收货后）', sync:'09:42:10',
      form:[
        ['app_key','拼多多开放平台 app_key','保持不变可留空（当前 pdd_****8f2c）'],
        ['app_secret','app_secret 密钥','保持不变可留空；修改后需重新测通'],
        ['p_id / 推广位 ID','1092****88','多多进宝推广位 ID，用于取链与订单归因'],
        ['custom_parameters','click_token / sub_channel','≤64 字节；承载推客或渠道 click_token 透传'],
        ['归因 / 转化窗口','15 天','以联盟订单回传为准'],
        ['结算周期','每月 20 日（确认收货后）','以多多进宝账单为准']
      ] },
    { name:'美团联盟', env:'生产', state:'已接入', dot:'g',
      auth:'appkey + secret（sid 二级参数）<br><span class="small muted">当前：mt_****4a91</span>',
      attr:'sid（appkey-sid）+ act_id / link（活动推广位）',
      win:'按核销 / 到店', settle:'按合同月结', sync:'09:41:38',
      form:[
        ['appkey','美团联盟 appkey','保持不变可留空（当前 mt_****4a91）'],
        ['secret','secret 密钥','保持不变可留空；修改后需重新测通'],
        ['sid','sid_****_01','美团联盟后台创建的 sid，格式 appkey-sid，二级参数'],
        ['act_id / 活动位','ACT-MT-018','外卖神券 / 到店 / 酒店活动位 ID，按场景配置'],
        ['归因 / 转化窗口','按核销 / 到店','以美团联盟订单与核销回传为准'],
        ['结算周期','按合同月结','以美团联盟账单为准']
      ] },
    { name:'淘宝联盟', env:'沙箱', state:'待接入', dot:'b',
      auth:'app_key + app_secret + PID<br><span class="small muted">当前：tb_****b71e</span>',
      attr:'adzone_id / pid + 淘口令 tpwd',
      win:'按类目', settle:'月结', sync:'—',
      form:[
        ['app_key','淘宝开放平台 app_key','沙箱 app_key（当前 tb_****b71e）'],
        ['app_secret','app_secret 密钥','沙箱密钥，待生产权限申请后替换'],
        ['adzone_id / pid','','淘宝联盟推广位 PID，用于归因'],
        ['淘口令（tpwd）','开启','微信内需生成淘口令 / 导购链接'],
        ['归因 / 转化窗口','按类目','以淘宝联盟订单回传为准'],
        ['结算周期','月结','以淘宝联盟账单为准']
      ] },
    { name:'京东联盟', env:'沙箱', state:'待接入', dot:'b',
      auth:'app_key + app_secret + unionId<br><span class="small muted">当前：jd_****22c0</span>',
      attr:'subUnionId / positionId（推广位）',
      win:'按类目', settle:'月结', sync:'—',
      form:[
        ['app_key','京东联盟 app_key','沙箱 app_key（当前 jd_****22c0）'],
        ['app_secret','app_secret 密钥','沙箱密钥，待有量后申请生产权限'],
        ['unionId','','京东联盟 unionId（媒体 ID）'],
        ['subUnionId / positionId','','子媒体 / 推广位 ID，用于透传推客归因'],
        ['归因 / 转化窗口','按类目','以京东联盟订单回传为准'],
        ['结算周期','月结','以京东联盟账单为准']
      ] },
    { name:'飞猪 / 四海通', env:'沙箱', state:'待接入', dot:'b',
      auth:'app_key + secret<br><span class="small muted">当前：fl_****9ad3</span>',
      attr:'sh_id（酒店）/ sr_id（房型）+ activity_id',
      win:'按规则', settle:'月结', sync:'—',
      form:[
        ['app_key','飞猪 / 四海通 app_key','沙箱 app_key（当前 fl_****9ad3）'],
        ['secret','secret 密钥','沙箱密钥，待酒店同步权限开通后替换'],
        ['sh_id / sr_id','','酒店 ID / 房型 ID，需先做酒店与房型同步'],
        ['activity_id','','活动 ID，用于转链与归因'],
        ['归因 / 转化窗口','按规则','以飞猪订单回传为准'],
        ['结算周期','月结','以飞猪 / 四海通账单为准']
      ] },
    { name:'抖音电商精选联盟', env:'沙箱', state:'待接入', dot:'b',
      auth:'client_key + client_secret + access_token（精选联盟授权）<br><span class="small muted">当前：dyec_****a1b2</span>',
      attr:'外部推广位 / 子渠道标识（external_pid）+ click_token 透传',
      win:'按确认收货', settle:'按平台月结', sync:'—',
      form:[
        ['client_key','抖音开放平台 / 抖店开放平台 client_key','沙箱 client_key（当前 dyec_****a1b2）'],
        ['client_secret','client_secret 密钥','需申请抖店开放平台应用与精选联盟推广权限'],
        ['access_token / 授权','待授权','店铺 / 达人 / 服务商授权令牌，过期需刷新'],
        ['外部推广位 / 子渠道标识','','external_pid / sub_channel 透传，以精选联盟开放平台接口文档为准'],
        ['归因 / 转化窗口','按确认收货','以精选联盟订单回传为准'],
        ['结算周期','按平台月结','以精选联盟账单为准']
      ] },
    { name:'抖音生活服务团购', env:'沙箱', state:'待接入', dot:'b',
      auth:'client_key + secret + access_token（团购分销）<br><span class="small muted">当前：dy_****3c7d</span>',
      attr:'团购套餐券 + track_id（门店维度）',
      win:'按核销', settle:'按合同', sync:'—',
      form:[
        ['client_key','抖音开放平台 client_key','沙箱 client_key（当前 dy_****3c7d）'],
        ['client_secret','client_secret 密钥','需申请生活服务团购分销 / 服务商权限'],
        ['access_token / 授权','待授权','服务商或团购分销授权令牌，过期需刷新'],
        ['track_id / 门店绑定','','团购套餐归因参数与门店绑定'],
        ['归因 / 转化窗口','按核销','以抖音生活服务核销回传为准'],
        ['结算周期','按合同','以抖音生活服务账单为准']
      ] }
  ];
  const customDirectHtml = customDirect.length ? H.card('自定义直连联盟（配置化接入）', H.table(['渠道','环境','接入状态','鉴权与密钥','归因参数','结算周期','操作'], customDirect.map(c => H.tr([
    `<span class="strong">${esc(c.name)}</span><div class="small muted">${esc(c.key)}</div>`,
    H.badge(c.env || '沙箱', c.env === '生产' ? 'info' : 'off'),
    H.badge(c.status || '待对接', c.status === '已接入' ? 'ok' : 'off'),
    `<span class="small">${esc(c.authType || '通用 HMAC-SHA256 回调')}<br>app_key：${c.appKey ? esc(c.appKey) : '<span class="muted">未填写</span>'} · 密钥${c.appSecretConfigured ? '已配置' : '未配置'}</span>`,
    `<span class="small">${esc(c.attribution || 'click_token 透传')}</span>`,
    `<span class="small">${esc(c.settleCycle || '月结（按合同）')}</span>`,
    `<button class="btn sm" onclick="adminOpenCustomChannelForm('${escAttr(c.key)}')">配置</button> <button class="btn sm danger" onclick="adminDeleteCustomChannel('${escAttr(c.key)}')">删除</button>`
  ]))), {plain:true, sub:'通过右上角「新建渠道」新增，无需修改核心代码；生产回调需配置独立回调密钥'}) : '';
  const directBody = H.filters([
    H.select('全部类型',['全部类型','拼多多','美团','淘宝','京东','飞猪','抖音']),
    H.select('全部状态',['全部状态','已接入','待接入','停用']),
    H.select('全部环境',['全部环境','生产','沙箱'])
  ]) + H.table(['渠道','环境','接入状态','密钥与鉴权','关键归因参数与透传','归因 / 转化窗口','结算周期','最近同步','操作'], CHANNEL_ROWS.map(r=>H.tr([
    `<span class="strong">${esc(r.name)}</span>`,
    H.badge(r.env, r.env==='生产'?'info':'off'),
    `<span class="dot ${r.dot}"></span> ${H.badge(r.state, r.state==='已接入'?'ok':'off')}`,
    `<span class="small">${r.auth}</span>`,
    `<span class="small">${esc(r.attr)}</span>`,
    `<span class="small">${esc(r.win)}</span>`,
    `<span class="small">${esc(r.settle)}</span>`,
    `<span class="small">${esc(r.sync)}</span>`,
    `<button class="btn sm" onclick="adminAct('测试', this)">测通</button> <button class="btn sm" onclick="adminAct('渠道配置', this)">配置</button>`
  ]))) + `<div style="padding:2px 14px 12px">${H.note('适配约定：拼多多 custom_parameters 透传 click_token（≤64 字节，超长走映射表）；美团 sid 为 appkey-sid 两级参数，需先在美团联盟后台创建推广位；淘宝 / 京东按 PID / subUnionId 归因，微信内淘宝走淘口令；飞猪需先同步 sh_id / sr_id；抖音团购需申请团购分销权限。标记「待接入」的渠道仅保留沙箱配置，不产生订单与价格数据。')}</div>` + customDirectHtml;
  const yzOpts = (curVal, opts) => opts.map(x => `<option ${x === curVal ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const yzSceneSet = new Set(Array.isArray(yz.scenes) && yz.scenes.length ? yz.scenes : ['ride','movie','express','software']);
  const yzScenes = [['ride','打车加油'],['movie','电影票'],['express','快递优惠券'],['software','软件会员'],['hotel','酒店 / 本地生活补充'],['waimai','外卖 / 本地生活补充']];
  const aggForm = `<div class="form-grid">
    ${H.field('企业账号（联盟 ID）', `<input class="input" id="yzAccount" value="${esc(yz.enterpriseAccount || '490068')}">`, '聚推客联盟 ID / 身份 ID')}
    ${H.field('API Key', `<input class="input" id="yzKey" value="${esc(yz.apiKey || '')}" placeholder="聚推客个人中心获取 API Key">`)}
    ${H.field('sid（自定义跟单参数）', `<input class="input" id="yzSid" value="${esc(yz.sid || 'suanli')}" placeholder="例如 suanli">`, '与推客 / click_token 拼接后用于取链与订单归因')}
    ${H.field('webhookSecret（独立回调密钥）', `<input class="input" id="yzWebhookSecret" type="password" placeholder="${yz.webhookSecretConfigured ? '已配置，留空保持原值' : '生产必须配置 8-256 位独立回调密钥'}">`, '生产环境未配置将拒绝聚推客回调')}
    ${H.field('结算模式', `<select class="select" id="yzSettleMode">${yzOpts(yz.settlementMode || '按合同月结', ['按合同月结','按合同日结','直接净额'])}</select>`, '以聚推客账单与合同约定为准')}
    ${H.field('渠道服务费率 f', `<input class="input" id="yzFee" value="${esc(yz.feeRate || '0%')}">`, '按合同费率生效；金额精确到分，范围 0%-50%')}
    ${H.field('接口跳转方式', `<select class="select" id="yzRedirect">${yzOpts(yz.redirectMode || '小程序路径 / H5（按权限）', ['小程序路径 / H5（按权限）','H5（权限受限）','仅活动 / 券链接'])}</select>`)}
    ${H.field('返现模式', `<select class="select" id="yzRefundMode">${yzOpts(yz.refundMode || '可归因返金豆', ['可归因返金豆','仅导购不返金豆'])}</select>`, '仅当支持子渠道 / 自定义参数或订单级归因时可选「可归因返金豆」')}
    ${H.field('子渠道 / click_token 映射', `<input class="input" id="yzSubMap" value="${esc(yz.subChannelMap || 'sub_channel + click_token')}">`, '无法透传时使用推广位 / 子渠道映射表兜底')}
    ${H.field('启用场景', `<div style="display:flex;gap:14px;flex-wrap:wrap;padding-top:4px">${yzScenes.map(x => `<label style="display:inline-flex;align-items:center;gap:5px"><input type="checkbox" class="yz-scene" value="${x[0]}" ${yzSceneSet.has(x[0]) ? 'checked' : ''}> ${x[1]}</label>`).join('')}</div>`, '未启用时用户端入口标「待接入」或隐藏', true)}
    ${H.field('结算周期', `<select class="select" id="yzCycle">${yzOpts(yz.settleCycle || '月结（按合同）', ['月结（按合同）','日结（按合同）','周结（按合同）'])}</select>`, '以聚推客账单 / 对账单为准')}
    ${H.field('预充值 / 保证金', `<input class="input" id="yzDeposit" value="${esc(yz.deposit || '¥0.00')}">`, '会员直充 / 快递券若需预充值需另行审批')}
    ${H.field('对账单 / 发票', `<select class="select" id="yzInvoice">${yzOpts(yz.invoice || '月结账单 + 增值税专票', ['月结账单 + 增值税专票','电子普票','待确认'])}</select>`)}
  </div>
  <div class="divider"></div><div class="page-actions" style="justify-content:flex-end">
    <button class="btn" onclick="adminSubmitYunzhan('test')">接口测通</button>
    <button class="btn" onclick="adminSubmitYunzhan('draft')">保存草稿</button>
    <button class="btn primary" onclick="adminSubmitYunzhan('publish')">发布</button>
  </div>`;
  const aggBody = `<div style="padding:14px">
    ${H.notice('<b>用户端隔离：</b>聚推客名称、渠道服务费、C_gross、净佣金 C、平台留存、上级分账与内部系数均不得进入小程序任何页面、订单、协议、客服、海报或通知；渠道来源仅中台可见。','orange')}
    ${H.kpis([
      ['当前结算模式','按合同费率',`<span class="up">月结 / 日结</span>`],
      ['启用场景','6 个',`打车加油 · 电影票 · 快递优惠券 · 软件会员 · 酒店 · 外卖`],
      ['分润基数口径','净佣金 C',`C = C_gross × (1 − f) − 其他应扣`],
      ['今日聚合净佣金 C','¥486.60',`今日聚合订单 66 笔`]
    ])}
    ${H.grid(
      H.card('渠道配置',aggForm,{sub:`聚推客开放平台 · 仅内部可见 · ${yz.published ? '已发布 v' + (yz.version || 11) : '草稿 / 待发布'}${yz.testOkAt ? ' · 已测通' : ''}`}),
      H.card('净佣金试算与接口状态',
        `<div class="notice blue" style="margin-bottom:10px"><b>试算示例：</b>C_gross = ¥8.00，f = 10%，其他应扣 = ¥0 → 净佣金 C = ¥7.20；普通 Lv3 自购返还 ¥1.08（108 金豆，15% C），Lv3 分享佣金 ¥2.16（216 金豆，30% C）；普通分享单整链最高（B Lv3 自购 108 + A 分享 216）= ¥3.24（324 豆，45% C ≤ 50% C 上限 ¥3.60）；团长达标团队示例（A 团长 → B 团员 Lv3 → C 团员 Lv3 已开通）= C 团内自购 144 + B 分享 216 + A 管理奖 180 = ¥5.40（540 豆，75% C ≤ 80% C 上限 ¥5.76）；f 以合同费率为准。</div>`+
        H.kv([
          ['关联用户端','完全隐藏渠道名 / 费用 / C'],
          ['取链接口','已测通（3 场景）'],
          ['订单 / 退款接口','已测通'],
          ['结算 / 对账接口','待首次月结对账'],
          ['子渠道归因','已配置映射表'],
          ['预充值 / 保证金','¥0.00'],
          ['最近对账批次','2026-11 月结 · 已完成'],
          ['接口错误率','0.62%（近 24h）']
        ]) + `<div class="divider"></div><div class="card-h" style="padding:0 0 8px;border:0"><h3 style="font-size:12px">场景接入状态</h3></div>`+
        H.table(['场景','接口权限','归因模式','用户端','状态'],[
          `<tr><td>打车加油</td><td>${H.badge('已开通','ok')}</td><td>可归因</td><td>显示金豆</td><td>${H.badge('启用','ok')}</td></tr>`,
          `<tr><td>电影票</td><td>${H.badge('已开通','ok')}</td><td>可归因</td><td>显示金豆</td><td>${H.badge('启用','ok')}</td></tr>`,
          `<tr><td>快递优惠券</td><td>${H.badge('已开通','ok')}</td><td>可归因</td><td>显示金豆</td><td>${H.badge('启用','ok')}</td></tr>`,
          `<tr><td>软件会员</td><td>${H.badge('已开通','ok')}</td><td>可归因</td><td>显示金豆</td><td>${H.badge('启用','ok')}</td></tr>`,
          `<tr><td>酒店 / 本地生活补充</td><td>${H.badge('待确认','warn')}</td><td>—</td><td>隐藏</td><td>${H.badge('未启用','off')}</td></tr>`
        ]) +
        `<div class="mt8">${H.notice('无法归因的场景禁止开放返金豆 / 推客分享 / 团长管理奖，只能作为官方券或活动入口（中台标记「仅导购」）。','red')}</div>`,
        {sub:'不对外展示'})
    , '', 'grid-2')}
    ${customAgg.length ? H.card('自定义聚合联盟（配置化接入）', H.table(['渠道','环境','接入状态','鉴权方式','归因参数','结算周期','操作'], customAgg.map(c => H.tr([
      `<span class="strong">${esc(c.name)}</span><div class="small muted">${esc(c.key)}</div>`,
      H.badge(c.env || '沙箱', c.env === '生产' ? 'info' : 'off'),
      H.badge(c.status || '待对接', c.status === '已接入' ? 'ok' : 'off'),
      `<span class="small">${esc(c.authType || '通用 HMAC-SHA256 回调')}</span>`,
      `<span class="small">${esc(c.attribution || 'click_token 透传')}</span>`,
      `<span class="small">${esc(c.settleCycle || '月结（按合同）')}</span>`,
      `<button class="btn sm" onclick="adminOpenCustomChannelForm('${escAttr(c.key)}')">配置</button> <button class="btn sm danger" onclick="adminDeleteCustomChannel('${escAttr(c.key)}')">删除</button>`
    ]))), {plain:true, sub:'通用 HMAC-SHA256 回调适配器'}) : ''}
    ${H.note('净佣金 C 是唯一分润基数：直连渠道按官方净额；聚合渠道按合同费率 f 计算 C = C_gross × (1 − f) − 其他应扣，年费 / 保证金单列为平台固定成本。')}
  </div>`;
  return H.head('渠道管理','直连官方联盟（拼多多、美团、淘宝、京东、飞猪/四海通、抖音电商精选联盟、抖音生活服务团购）+ 聚合渠道（聚推客）+ 自定义联盟统一维护：鉴权密钥、回调独立密钥、归因参数与透传、转化窗口、结算周期、测通；未接入渠道仅保留沙箱配置',[`<button class="btn" onclick="adminJumpYunzhan()">配置聚推客</button>`,H.btn('新建渠道','primary','新建渠道配置')]) +
  H.notice('<b>聚推客在哪里配置：</b>点击右上角「配置聚推客」或切换到上方「聚合渠道（聚推客）」标签页，可配置企业账号、API Key、sid 推广位、独立回调密钥、结算模式、服务费率 f、返现模式、启用场景与结算周期。','blue') +
  H.kpis([
    ['已接入直连渠道','2',`<span class="up">拼多多 · 美团</span>`],
    ['扩展接入位（V1.1）','5','淘宝 · 京东 · 飞猪 · 抖音团购 · 抖音电商'],
    ['聚合渠道','1','聚推客（6 场景启用）'],
    ['今日接口调用','48.2k',`<span class="up">98.9% 成功 · 平均错误率 0.42%</span>`]
  ]) +
  H.card('', H.tabs(TABS,0) + (cur === '直连渠道' ? directBody : aggBody), {plain:true}) +
  H.card('渠道字段差异与 Adapter 适配（统一字段 + 原始字段 JSON 快照）', H.table(['渠道','接口粒度与关键原始字段','统一模型映射与适配要点','接入状态'], [
    ['拼多多（多多进宝）','goods_id / goods_sign / min_group_price / coupon_discount / promotion_rate（千分比）/ custom_parameters（≤64 字节）','券后价 = 拼团价 − 券；C_gross 按实付 × 佣金率并以联盟结算为准；custom_parameters 承载 click_token，超长截断或走映射表；千分比统一转费率', H.badge('已接入','ok')],
    ['美团联盟','外卖 / 到店 / 酒店接口分开；query_coupon：coupon_name / sale_price / commission_rate / 可配送门店 / delivery_fee / distance / validity；sid 两级','C 取官方净额口径；不返回完整门店菜单；门店由券返回可配送门店解析；到店 / 酒店按核销后结算', H.badge('已接入','ok')],
    ['淘宝联盟','item_id / zk_final_price / coupon_amount / commission_rate / pid / tpwd（淘口令）','微信内以淘口令 / 导购链接跳转；归因以 PID 为准', H.badge('待接入','off')],
    ['京东联盟','skuId / skuName / price / coupon / commissionShare / subUnionId / 推广位','推广位 / subUnionId 映射到推客或平台公共位；有量后申请权限', H.badge('待接入','off')],
    ['飞猪 / 四海通','sh_id（酒店）/ sr_id（房型）/ activity_id；hotel.compare 返回同酒店同房型最低价 + 含早','需先做酒店 / 房型同步；接口不直接返回分平台价格行；分平台行需逐平台接入', H.badge('待接入','off')],
    ['抖音电商精选联盟（CPS）','精选联盟商品 / 推广链接 / 订单 / 结算接口（字段以抖店开放平台与精选联盟文档为准）','外部推广位 / 子渠道标识透传归因；需申请抖店开放平台应用与精选联盟推广权限；不是穿山甲广告联盟', H.badge('待接入','off')],
    ['抖音生活服务 / 抖音团购','到店团购券、核销、转链（字段以团购分销权限开通后接口为准）','需申请生活服务团购分销 / 服务商权限；未接入不展示价格，仅登记「待接入」', H.badge('待接入','off')],
    ['聚推客（补充聚合）','API Key / sid 推广位；子渠道与 click_token；覆盖快递优惠券、电影票、打车加油、外卖、酒店与软件会员充值','按合同费率 f：C = C_gross × (1 − f) − 其他应扣；无法订单级归因时仅作导购、不展示金豆', H.badge('已签约','info')]
  ].map(r=>H.tr([`<span class="strong">${r[0]}</span>`,`<span class="small">${r[1]}</span>`,`<span class="small">${r[2]}</span>`,r[3]]))), {plain:true, sub:'每个业务对象同时保存平台统一字段与渠道原始字段快照；同步、转链、对账按渠道 Adapter 适配'}) +
  H.note('说明：密钥只展示掩码，修改密钥后需重新测通；生产环境每个渠道必须配置独立回调密钥 webhookSecret 与可选 webhookConfig 字段映射；直连 / 聚推客 / 自定义联盟均支持配置化维护；当前页面为前端原型演示，真实保存 / 测通 / 双人复核需对接后端 /api/admin/channels/:key、/api/admin/channels/:key/test 与 /api/admin/review-grants。');
};

RENDER['ch-slots'] = () => {
  const rows = [
    ['slot_pdd_pub_01','拼多多公共位','拼多多（多多进宝）','电商隐藏券','平台公共位','启用','12,840','09:40'],
    ['slot_mt_pub_01','美团公共位','美团联盟','外卖 / 酒店','平台公共位','启用','6,210','09:38'],
    ['slot_pdd_share_08','推客专属位 A','拼多多（多多进宝）','商品转链','推客 U8831','启用','982','09:12'],
    ['slot_mt_activity_02','外卖神券活动位','美团联盟','外卖红包','活动 ACT-MT-018','启用','3,420','09:05'],
    ['slot_yz_taxi_01','出行服务位','补充聚合渠道','打车加油','平台公共位','启用','1,204','08:56'],
    ['slot_pdd_share_12','推客专属位 B','拼多多（多多进宝）','商品转链','推客 U1027','停用','—','昨日 18:20']
  ];
  return H.head('推广位管理','公共推广位 / 专属推广位 / 活动推广位；绑定渠道、场景、推客或活动，支撑归因与订单归属',[H.btn('新建推广位','primary','新建推广位')])+
  H.card('',H.tabs(['公共推广位','专属推广位','活动推广位'])+H.filters([H.select('全部渠道',['全部渠道','拼多多（多多进宝）','美团联盟','补充聚合渠道']),H.select('全部状态',['全部状态','启用','停用'])]) +
  H.table(['推广位 ID','名称','绑定渠道','场景','绑定对象','状态','使用中订单','最近使用','操作'],rows.map(r=>H.tr([
    `<span class="code">${r[0]}</span>`,`<span class="strong">${r[1]}</span>`,r[2],r[3],r[4],H.badge(r[5],r[5]==='启用'?'ok':'off'),r[6],r[7],
    `<button class="btn sm" onclick="adminAct('查看推广位', this)\">详情</button>`
  ]))),{plain:true,sub:'推广位与 click_token 映射共同完成归因'}) +
  H.note('公共位用于平台内容与未绑定归因；推客专属位按推广位 × click_token 归属；渠道参数无法透传时由中台映射表兜底。');
};

RENDER['ch-supply'] = () => {
  const rows = [
    ['外卖红包','一级场景','直连 · 美团','已接入','开启','已开通用户显示金豆','1','启用'],
    ['外卖同店比价','二级场景','直连 · 美团（单平台兜底）','部分接入','开启','同店同套餐对比','2','启用'],
    ['电商隐藏券','一级场景','直连 · 拼多多','已接入','开启','已开通用户显示金豆','3','启用'],
    ['酒店门票','一级场景','直连 · 美团','已接入','开启','酒店 / 门票商品券','4','启用'],
    ['酒店同房型比价','二级场景','直连 · 飞猪 / 携程（待接入）','部分接入','开启','仅接入平台展示','5','启用'],
    ['打车加油','一级场景（V1.1）','补充聚合 · 内部渠道','已签约 / 已验收','开启','不展示渠道名','6','启用'],
    ['快递优惠券','一级场景（V1.2）','补充聚合 · 内部渠道','已签约 / 已验收','开启','不展示渠道名','8','启用'],
    ['电影票','一级场景（V1.1）','补充聚合 · 内部渠道','已签约 / 已验收','开启','不展示渠道名','8','启用'],
    ['酒店 / 本地生活补充','择优补充','补充聚合 · 内部渠道','待确认','开启','未接入不展示','9','停用'],
    ['团购套餐比价','二级场景','美团团购（抖音团购待接入）','部分接入','开启','同品牌同门店同套餐对比；未接入平台不展示价格','10','启用'],
    ['抖音电商精选券','一级场景（V1.1）','抖音电商精选联盟（待接入）','待接入','关闭','未接入不展示价格；与穿山甲广告联盟无关','11','停用']
  ];
  return H.head('供应与场景','统一管理直连官方联盟与补充聚合渠道的场景接入、单平台兜底、排序与用户端可见范围',[H.btn('调整排序','','排序已保存'),H.btn('新增场景','primary','新增场景')]) +
  H.notice('<b>展示规则：</b>用户端只看到场景与商品，不展示聚推客 / 聚合渠道名；无法归因的补充聚合场景仅作为官方券 / 活动入口，不展示金豆、不参与分享与团内三级管理奖。','orange') +
  H.kpis([
    ['V1.0 已接入场景','5','外卖 / 隐藏券 / 酒店及同店比价'],
    ['补充聚合场景','6','打车加油 · 电影票 · 快递优惠券 · 软件会员 · 酒店 · 外卖'],
    ['单平台兜底','已开启','同店 / 同房型仅展示有数据平台'],
    ['待确认供应','1','酒店 / 本地生活补充']
  ]) +
  H.card('',H.table(['场景','层级','渠道来源','接入状态','单平台兜底','用户端可见范围','排序','状态','操作'],rows.map(r=>H.tr([
    `<span class="strong">${r[0]}</span>`,r[1],r[2],H.badge(r[3],r[3]==='已接入'?'ok':r[3]==='待确认'?'warn':'info'),r[4],r[5],r[6],H.badge(r[7],r[7]==='启用'?'ok':'off'),
    `<button class="btn sm" onclick="adminAct('编辑场景配置', this)\">配置</button>`
  ]))),{plain:true});
};

RENDER['pr-mapping'] = () => {
  const TABS = ['同款 SPU','外卖门店套餐','团购套餐','酒店房型'];
  const cur = TABS.includes(AState.tabs['pr-mapping']) ? AState.tabs['pr-mapping'] : TABS[0];
  const MAP_DATA = {
    '同款 SPU': {
      rows: [
        { id:'SPU-1021', title:'心相印抽纸 100抽*24包', spec:'抽纸 / 标品 · 条码 + 规格', match:'条码 + 规格', conf:'98%', status:'启用', updated:'09:40', platforms:[
          { p:'拼多多', pid:'887132940615', raw:'goods_id / goods_sign / min_group_price / coupon_discount / promotion_rate', price:'¥59.0', fee:'C_gross ¥8.00 · f 10% · 净 C ¥7.20', sync:'09:40', state:'启用' },
          { p:'美团', pid:'MT-2077', raw:'query_coupon: coupon_name / sale_price / commission_rate', price:'¥55.0', fee:'官方净额 · 净 C ¥6.40', sync:'09:38', state:'启用' }
        ]},
        { id:'SPU-1026', title:'维达抽纸 100抽*24包', spec:'抽纸 / 标品 · 人工确认', match:'人工审核', conf:'96%', status:'启用', updated:'09:38', platforms:[
          { p:'拼多多', pid:'887132940622', raw:'goods_id / min_group_price / coupon_discount', price:'¥39.9', fee:'C_gross ¥4.60 · f 0% · 净 C ¥4.60', sync:'09:38', state:'启用' },
          { p:'淘宝', pid:'—', raw:'需接入淘宝联盟后补充 item_id / pid', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'SPU-2041', title:'伊利金典纯牛奶 250ml*12', spec:'乳品 · 条码', match:'条码', conf:'99%', status:'待审核', updated:'09:31', platforms:[
          { p:'拼多多', pid:'887132940701', raw:'goods_id / min_group_price / coupon_discount', price:'¥54.9', fee:'C_gross ¥5.60 · f 10% · 净 C ¥5.04', sync:'09:31', state:'待审核' },
          { p:'京东', pid:'—', raw:'待接入京东联盟后补充 skuId / commissionShare', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'SPU-3108', title:'飞利浦电动牙刷 HX3216', spec:'个护 · 型号 + 图片', match:'型号 + 图片', conf:'92%', status:'启用', updated:'09:27', platforms:[
          { p:'拼多多', pid:'887132940802', raw:'goods_id / goods_sign / promotion_rate', price:'¥159.0', fee:'C_gross ¥16.80 · f 10% · 净 C ¥15.12', sync:'09:27', state:'启用' }
        ]}
      ]
    },
    '外卖门店套餐': {
      rows: [
        { id:'WM-018', title:'瑞幸咖啡（南京新街口店）', spec:'门店 + 套餐券 · 同店 2 个套餐', match:'券返回可配送门店 + 套餐规格', conf:'95%', status:'启用', updated:'09:22', platforms:[
          { p:'美团外卖', pid:'外卖券 88301 / 88302', raw:'query_coupon: store_name / coupon_name / sale_price / delivery_fee / validity', price:'套餐 ¥19.9 / ¥21.9', fee:'官方净额 · 按核销售后期结算', sync:'09:22', state:'启用' },
          { p:'饿了么 / 淘宝本地生活', pid:'—', raw:'需接入淘宝本地生活单店推广接口后补充', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'WM-026', title:'肯德基（南京新街口店）', spec:'门店 + 套餐券 · 同店 2 个套餐', match:'券返回可配送门店 + 套餐规格', conf:'91%', status:'冲突', updated:'09:18', platforms:[
          { p:'美团外卖', pid:'外卖券 88362 / 88365', raw:'query_coupon: coupon_name / sale_price / delivery_fee / distance / validity', price:'套餐 ¥24.9 / ¥29.9', fee:'官方净额', sync:'09:18', state:'启用' },
          { p:'聚推客', pid:'query_coupon 87410', raw:'query_coupon 返回可配送门店与售卖价', price:'¥26.9', fee:'C = C_gross × (1 − 10%)', sync:'09:16', state:'待审核' }
        ]},
        { id:'WM-031', title:'麦当劳（南京新街口店）', spec:'门店 + 套餐券 · 同店 2 个套餐', match:'券返回可配送门店 + 套餐规格', conf:'96%', status:'启用', updated:'09:15', platforms:[
          { p:'美团外卖', pid:'外卖券 88388 / 88390', raw:'query_coupon: coupon_name / sale_price / delivery_fee / validity', price:'套餐 ¥19.9 / ¥21.9', fee:'官方净额', sync:'09:15', state:'启用' }
        ]}
      ]
    },
    '团购套餐': {
      rows: [
        { id:'GB-001', title:'海底捞 · 双人畅享套餐', spec:'品牌 + 套餐内容 · 全国部分门店', match:'品牌 + 套餐规格 + 人工审核', conf:'93%', status:'启用', updated:'09:20', platforms:[
          { p:'美团团购', pid:'到店券 77201', raw:'query_coupon / get_referral_link: coupon_name / sale_price / stores / validity', price:'¥168.0', fee:'官方净额 · 核销后结算', sync:'09:20', state:'启用' },
          { p:'抖音团购', pid:'待申请团购分销权限', raw:'生活服务团购 API（待接入，不返回价格）', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'GB-002', title:'奈雪的茶 · 双人下午茶套餐', spec:'品牌 + 套餐内容 · 全国部分门店', match:'品牌 + 套餐规格 + 人工审核', conf:'90%', status:'待审核', updated:'09:14', platforms:[
          { p:'抖音团购', pid:'待申请团购分销权限', raw:'生活服务团购 API（待接入，不展示真实价格）', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'GB-003', title:'西贝莜面村 · 100 元代金券', spec:'品牌 + 代金券面额 · 全国部分门店', match:'品牌 + 券面额', conf:'97%', status:'启用', updated:'09:10', platforms:[
          { p:'美团团购', pid:'到店券 77235', raw:'query_coupon: coupon_name / sale_price / stores / validity', price:'¥88.0', fee:'官方净额 · 核销后结算', sync:'09:10', state:'启用' }
        ]}
      ]
    },
    '酒店房型': {
      rows: [
        { id:'HT-301', title:'全季酒店（南京新街口店）· 高级双床房', spec:'含双早 · 免费取消 · 28㎡', match:'酒店 + 房型 + 含早 + 取消政策', conf:'96%', status:'启用', updated:'09:12', platforms:[
          { p:'美团', pid:'酒店券 H-2201', raw:'酒店商品券: sale_price / 含早 / 取消政策', price:'¥329.0', fee:'官方净额', sync:'09:12', state:'启用' },
          { p:'飞猪', pid:'待同步 sh_id / sr_id', raw:'alibaba.fliggy.cps.hotel.compare：返回同房型最低价 + 含早，无分平台行', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'HT-312', title:'南京中心大酒店 · 高级大床房', spec:'含单早 · 入住前可取消 · 32㎡', match:'酒店 + 房型 + 含早 + 取消政策', conf:'90%', status:'待审核', updated:'09:06', platforms:[
          { p:'飞猪', pid:'待同步 sh_id / sr_id', raw:'需先完成酒店 / 房型同步（sh_id / sr_id）', price:'待接入', fee:'—', sync:'—', state:'待接入' }
        ]},
        { id:'HT-318', title:'南京金陵饭店 · 豪华大床房', spec:'含双早 · 免费取消 · 36㎡', match:'酒店 + 房型 + 含早 + 取消政策', conf:'94%', status:'启用', updated:'09:04', platforms:[
          { p:'美团', pid:'酒店券 H-2208', raw:'酒店商品券: sale_price / 含早 / 取消政策', price:'¥588.0', fee:'官方净额', sync:'09:04', state:'启用' }
        ]}
      ]
    }
  };
  const recToMap = (r, t) => ({
    id: r.id, title: (r.raw && r.raw.title) || r.name, spec: (r.raw && r.raw.spec) || t,
    match: (r.raw && r.raw.match) || '人工审核', conf: (r.raw && r.raw.conf) || '待评估', status: r.status || '待审核',
    updated: fmtTime(r.time || Date.now()).slice(0,5),
    platforms: [{ p:(r.raw && r.raw.platform) || '美团', pid:(r.raw && r.raw.pid) || '—', raw:(r.raw && r.raw.rawText) || '人工录入', price:'待同步', fee:'—', sync:'—', state:'待审核' }]
  });
  const recsOf = t => (AState.records['pr-mapping'] || []).filter(r => r.raw && r.raw.mapType === t).map(r => recToMap(r, t));
  const rows = recsOf(cur).concat(MAP_DATA[cur].rows);
  const allMaps = TABS.reduce((acc,t) => acc.concat(MAP_DATA[t].rows, recsOf(t)), []);
  const countStatus = st => allMaps.filter(m => m.status === st).length;
  const pendingPlatforms = allMaps.reduce((n,m) => n + m.platforms.filter(p => p.state === '待接入').length, 0);
  const mapBadge = s => H.badge(s, s==='启用'?'ok':s==='待审核'?'warn':s==='冲突'?'danger':'off');
  const allPlatforms = rows.reduce((acc,m) => acc.concat(m.platforms.map(pf => ({ mapId:m.id, ...pf }))), []);
  return H.head('同款映射库（映射主表 + 平台子表）','自建映射：平台商品 / 券 / 房源池拉取 → 自动匹配候选 → 人工审核启用；未接入平台只保留「待接入」且不展示价格',[H.btn('批量导入','','导入模板已下载：包含映射主表 + 平台子表两个 Sheet'),H.btn('新建映射','primary','新建映射')]) +
  H.kpis([
    ['启用映射', String(countStatus('启用')), '仅启用映射参与比价'],
    ['待审核 / 冲突', `${countStatus('待审核')} / ${countStatus('冲突')}`, '低置信度不得自动启用'],
    ['待接入平台记录', String(pendingPlatforms), '不展示真实价格']
  ]) +
  H.notice('<b>数据获取：</b>各联盟 / 聚推客 / 飞猪酒店同步任务拉取商品、券、房源原始字段入库 → 自动匹配生成候选（SPU 按条码 / 型号 / 规格 + 图片；外卖 / 团购按品牌 + 门店 + 套餐内容；酒店按酒店 + 房型 + 含早 + 取消政策）→ 人工审核启用 / 停用 / 合并 / 拆分 → 同款价格同步任务刷新价格与更新时间。各联盟无跨平台同款 ID，匹配失败回退单平台。','blue') +
  H.card('', H.tabs(TABS,0) + H.filters([
    H.select('全部状态',['全部状态','启用','待审核','冲突','停用']),
    H.select('全部平台',['全部平台','拼多多','美团','淘宝','京东','飞猪','抖音团购','美团外卖','美团团购','聚推客'])
  ]) +
  H.table(['映射 ID','标准标题 / 对齐维度','平台数','匹配方式','置信度','状态','最近价格更新','操作'], rows.map(m => H.tr([
    `<span class="code">${esc(m.id)}</span>`,
    `<span class="strong">${esc(m.title)}</span><div class="small muted">${esc(m.spec)}</div>`,
    H.badge(`${m.platforms.length} 平台`, 'info') + ` <span class="small muted">已接入 ${m.platforms.filter(p=>p.state==='启用').length} · ${esc(m.platforms.map(p=>p.p).join(' / '))}</span>`,
    esc(m.match), esc(m.conf), mapBadge(m.status), esc(m.updated),
    `<button class="btn sm" onclick="adminAct('审阅映射', this)">审阅</button>`
  ]))),{plain:true, sub:'映射主表 · 当前类型：' + cur}) +
  H.card('平台子表（每个平台一行，保留渠道原始字段与口径）', H.table(['映射 ID','平台','平台商品 / 券 / 房源 ID','原始字段 / 接口来源','券后价 / 套餐价 / 房型价','佣金 / 结算口径','同步时间','接入状态','操作'], allPlatforms.map(pf => H.tr([
    `<span class="code">${esc(pf.mapId)}</span>`,
    `<span class="strong">${esc(pf.p)}</span>`,
    `<span class="code">${esc(pf.pid)}</span>`,
    `<span class="small">${esc(pf.raw)}</span>`,
    pf.state === '待接入' ? H.badge('待接入', 'off') : `<span class="strong">${esc(pf.price)}</span>`,
    esc(pf.fee), esc(pf.sync),
    H.badge(pf.state, pf.state==='启用'?'ok':pf.state==='待接入'?'off':'warn'),
    `<button class="btn sm" onclick="adminAct('查看原始字段', this)">原始字段</button>`
  ]))), {plain:true, sub:'未接入平台只登记待接入记录，不展示价格；原始字段按渠道 JSON 快照保存'}) +
  H.note('四类对齐口径：同款 SPU = 条码 / 型号 / 规格；外卖门店套餐 = 门店 + 套餐规格（同店不同套餐只作同店选择参考，不是同款）；团购套餐 = 品牌 + 门店 / 城市 + 套餐内容规格；酒店房型 = 酒店 + 房型 + 含早 + 取消政策。仅启用映射参与比价；外卖、团购与酒店只对接入平台展示，单平台兜底。');
};

RENDER['ch-sync'] = () => {
  const rows = [
    ['商品同步','拼多多（多多进宝）','09:40:12','2.1s','0','0','—','重跑','g','成功'],
    ['活动同步','美团联盟','09:38:05','1.4s','0','0','—','重跑','g','成功'],
    ['订单增量','拼多多（多多进宝）','09:42:10','3.2s','0','0','—','重跑','g','成功'],
    ['订单增量','美团联盟','09:41:38','2.6s','0','0','—','重跑','g','成功'],
    ['订单增量','补充聚合渠道','09:41:02','4.8s','2','2','回调延迟 42s，部分订单待重试','重跑','o','部分失败'],
    ['对账','补充聚合渠道','08:30:00','6.1s','0','0','—','查看','g','成功'],
    ['同款价格','拼多多 / 拼多多同款','09:37:44','1.7s','0','0','—','重跑','g','成功']
  ];
  return H.head('同步任务','商品 / 活动 / 订单 / 对账 / 同款价格同步：状态、耗时、失败数、重试与错误摘要',[H.btn('新建同步任务','','新建同步任务'),H.btn('立即同步','primary','已触发同步')]) +
  H.kpis([
    ['今日任务数','128',`<span class="up">124 成功</span>`],
    ['失败任务','4',`<span class="down">2 个待重试</span>`],
    ['平均耗时','2.4s','近 24 小时'],
    ['死信队列','4','待人工处理']
  ]) +
  H.card('',H.filters([H.select('全部类型',['全部类型','商品同步','活动同步','订单增量','对账','同款价格']),H.select('全部渠道',['全部渠道','拼多多（多多进宝）','美团联盟','补充聚合渠道']),H.select('全部状态',['全部状态','成功','部分失败','失败'])]) +
  H.table(['任务类型','渠道','最近成功','耗时','失败数','重试次数','错误摘要','状态','操作'],rows.map(r=>H.tr([
    `<span class="strong">${r[0]}</span>`,r[1],r[2],r[3],r[4],r[5],r[6]||'—',`<span class="dot ${r[8]}"></span> ${r[9]}`,
    `<button class="btn sm" onclick="adminAct('${r[7]}任务', this)\">${r[7]}</button>`
  ]))),{plain:true}) +
  H.note('同步失败自动重试 + 死信兜底；订单增量建议保留 5 秒回退窗口；聚推客订单字段需同时保存 C_gross、f、其他扣款、净佣金 C 与结算批次。');
};
