/* 模块 09-10：数据报表、系统与权限 */
RENDER['rp-overview'] = () => {
  const cur = AState.tabs['rp-overview'] || '近 7 日';
  const data = {
    '今日': { gmv:'¥128,640.00', orders:'1,284', cg:'¥10,950.00', c:'¥9,860.40', back:'¥4,645.80', backSub:'折合 464,580 金豆', keep:'¥5,214.60', keepSub:'占净佣金 52.9%', refund:'1.8%', refundSub:'<span class="up">-0.3pt</span> 较昨日', bars:[6.8,7.4,7.1,8.2,8.9,9.2,9.86], labels:['12-10','12-11','12-12','12-13','12-14','12-15','今日'], barSub:'近 7 日', note:'今日实时快照' },
    '近 7 日': { gmv:'¥862,400.00', orders:'8,640', cg:'¥73,420.00', c:'¥66,180.00', back:'¥31,420.00', backSub:'折合 3,142,000 金豆', keep:'¥34,760.00', keepSub:'占净佣金 52.5%', refund:'1.9%', refundSub:'<span class="up">-0.2pt</span> 较上周期', bars:[8.4,9.1,8.8,10.2,10.6,11.2,12.3], labels:['12-10','12-11','12-12','12-13','12-14','12-15','12-16'], barSub:'近 7 日', note:'近 7 日滚动汇总' },
    '近 30 日': { gmv:'¥3,862,400.00', orders:'38,420', cg:'¥328,640.00', c:'¥296,420.00', back:'¥139,860.00', backSub:'折合 13,986,000 金豆', keep:'¥156,560.00', keepSub:'占净佣金 52.8%', refund:'2.1%', refundSub:'与上月持平', bars:[8.9,9.4,9.1,9.8,10.4,10.9,11.6], labels:['W1','W2','W3','W4','W5','W6','本周'], barSub:'近 7 周', note:'近 30 日滚动汇总' }
  };
  const d = data[cur] || data['近 7 日'];
  return H.head('经营看板','今日 / 7 日 / 30 日：GMV（联盟口径）、订单数、C_gross 与净佣金 C、渠道对比（直连 vs 聚推客）、平台留存（年费 / 订阅费单列）',[H.btn('导出看板','','导出经营看板'),`<button class="btn primary" onclick="adminCycleOverviewPeriod()">切换周期</button>`]) +
  H.card('', `<div style="padding:8px 8px 0">${H.tabs(['今日','近 7 日','近 30 日'],1)}</div>`,{plain:true}) +
  H.kpis([
    ['GMV（联盟口径）', d.gmv, `<span class="up">+12.4%</span> 较上周期`],
    ['订单数', d.orders, `<span class="up">+8.6%</span> 较上周期`],
    ['C_gross', d.cg, `扣费前展示佣金`],
    ['净佣金 C', d.c, `C = C_gross 扣渠道费后`],
    ['用户返还（含分享 / 团长管理奖）', d.back, d.backSub],
    ['平台留存', d.keep, d.keepSub],
    ['退款率', d.refund, d.refundSub],
    ['聚推客年费 / 固定成本','¥0.00',`年费模式时单列`]
  ]) +
  H.grid(
    H.card('GMV 与净佣金趋势', H.bars(d.bars, d.labels)+`<div class="small muted" style="margin-top:6px">柱形高度为净佣金 C（千元）；当前统计周期：${cur}；直连 + 补充聚合合并口径，渠道对比见下表。</div>`,{sub:d.barSub}),
    H.card('渠道对比（直连 vs 聚推客）', H.table(['渠道','订单','GMV','C_gross','净佣金 C','用户返还','平台留存','占比'],[
      `<tr><td>拼多多（直连）</td><td class="num">820</td><td class="num">¥82,400</td><td class="num">¥7,040</td><td class="num strong">¥6,820</td><td class="num">¥3,180</td><td class="num">¥3,640</td><td class="num">69.2%</td></tr>`,
      `<tr><td>美团（直连）</td><td class="num">398</td><td class="num">¥38,900</td><td class="num">¥3,120</td><td class="num strong">¥2,860</td><td class="num">¥1,400</td><td class="num">¥1,460</td><td class="num">29.0%</td></tr>`,
      `<tr><td>补充聚合（内部）</td><td class="num">66</td><td class="num">¥7,340</td><td class="num">¥540</td><td class="num strong">¥486</td><td class="num">¥240</td><td class="num">¥246</td><td class="num">1.8%</td></tr>`
    ]),{plain:true,sub:'全部为净佣金 C 口径'})
  ,'','grid-2') +
  `<div class="mt12">${H.card('分类目表现', H.table(['类目','订单数','GMV','净佣金 C','用户返还','退款率','平台留存率'],[
    `<tr><td>抽纸 / 家清</td><td class="num">420</td><td class="num">¥24,800</td><td class="num">¥2,980</td><td class="num">¥1,340</td><td class="num">1.1%</td><td class="num">55%</td></tr>`,
    `<tr><td>外卖</td><td class="num">398</td><td class="num">¥38,900</td><td class="num">¥2,860</td><td class="num">¥1,400</td><td class="num">2.4%</td><td class="num">51%</td></tr>`,
    `<tr><td>酒店 / 门票</td><td class="num">146</td><td class="num">¥42,600</td><td class="num">¥2,140</td><td class="num">¥982</td><td class="num">1.6%</td><td class="num">54%</td></tr>`,
    `<tr><td>打车 / 快递 / 会员 / 电影</td><td class="num">66</td><td class="num">¥7,340</td><td class="num">¥486</td><td class="num">¥240</td><td class="num">0.9%</td><td class="num">51%</td></tr>`
  ]),{plain:true, sub:d.note})}</div>` +
  H.note('口径说明：GMV 为联盟 / 聚合回传口径；平台留存 = 净佣金 C − 用户返还（含分享佣金 / 团长管理奖）；聚推客年费 / 订阅费单列平台固定成本，不进单笔分润基数。');
};

RENDER['rp-goods'] = () => {
  return H.head('商品 / 渠道分析','点击 → 转链 → 下单 → 结算转化漏斗、券后价、返现金额与金豆、同款比价胜率、渠道错误率、TOP 商品、退款商品',[`<button class="btn" onclick="adminToggleGoodsPeriod()">切换到${AState.periodGoods === '近 7 日' ? '近 30 日' : '近 7 日'}</button>`,H.btn('导出分析','','导出商品渠道分析')]) +
  H.kpis([
    ['曝光 / 点击','128,420 / 28,640','点击率 22.3%'],
    ['转链 / 下单','21,480 / 1,284','下单转化 5.98%'],
    ['结算率','92.4%','过售后期结算'],
    ['同款比价胜率','61.2%','已启用同款映射'],
    ['平均券后价','¥59.2','已接入商品'],
    ['渠道错误率','0.42%','近 24 小时']
  ]) +
  H.grid(
    H.card('TOP 商品（按净佣金 C）', H.table(['商品','平台','点击','下单','券后价','净佣金 C','试算 Lv3 返现 / 金豆','退款率'],[
      `<tr><td>心相印抽纸 24 包</td><td>拼多多</td><td class="num">8,420</td><td class="num">320</td><td class="num">¥59.0</td><td class="num">¥2,304</td><td class="num">¥1,037 / 103,680 豆</td><td class="num">1.1%</td></tr>`,
      `<tr><td>伊利金典牛奶 12 盒</td><td>拼多多</td><td class="num">5,120</td><td class="num">210</td><td class="num">¥54.9</td><td class="num">¥1,058</td><td class="num">¥476 / 47,600 豆</td><td class="num">0.8%</td></tr>`,
      `<tr><td>飞利浦电动牙刷 HX3216</td><td>拼多多</td><td class="num">3,980</td><td class="num">118</td><td class="num">¥159.0</td><td class="num">¥1,784</td><td class="num">¥803 / 80,240 豆</td><td class="num">1.3%</td></tr>`,
      `<tr><td>肯德基香辣鸡腿堡套餐</td><td>美团</td><td class="num">4,260</td><td class="num">164</td><td class="num">¥28.9</td><td class="num">¥426</td><td class="num">¥192 / 19,200 豆</td><td class="num">2.1%</td></tr>`
    ]),{plain:true,sub:'返现为内部试算值'}),
    H.card('渠道转化与比价表现', H.table(['指标','拼多多','美团','补充聚合'],[
      `<tr><td>点击</td><td class="num">18,420</td><td class="num">8,210</td><td class="num">2,010</td></tr>`,
      `<tr><td>转链成功率</td><td class="num">99.4%</td><td class="num">99.1%</td><td class="num">98.8%</td></tr>`,
      `<tr><td>下单转化率</td><td class="num">6.2%</td><td class="num">5.4%</td><td class="num">4.6%</td></tr>`,
      `<tr><td>结算率</td><td class="num">93.1%</td><td class="num">91.8%</td><td class="num">92.2%</td></tr>`,
      `<tr><td>同款比价胜率</td><td class="num">64%</td><td class="num">57%</td><td class="num">—</td></tr>`,
      `<tr><td>错误率</td><td class="num">0.31%</td><td class="num">0.48%</td><td class="num">0.62%</td></tr>`
    ]) +
    `<div class="divider"></div><div class="card-h" style="padding:0 0 8px;border:0"><h3 style="font-size:12px">退款率偏高商品</h3></div>
    <div class="list-item"><div><div class="nm">临期乳品组合装</div><div class="ds">退款率 8.2% · 建议复核商品与活动</div></div><div class="r">${H.badge('关注','warn')}</div></div>
    <div class="list-item"><div><div class="nm">酒店预售券</div><div class="ds">退款率 4.6% · 核对取消政策展示</div></div><div class="r">${H.badge('关注','warn')}</div></div>`, {plain:true})
  ,'','grid-2') +
  H.note('漏斗与比价胜率仅中台可见；用户端不展示渠道名、内部试算或平台留存。');
};

RENDER['rp-promoters'] = () => {
  return H.head('推客分析','拉新、首单率、升级率、Top 推客、分享单、团长 / 团员贡献、团长管理奖贡献、异常推客',[H.btn('导出推客分析','','导出任务已创建')]) +
  H.kpis([
    ['推客总数 / 活跃','4,280 / 1,126','月活跃率 26.3%'],
    ['首单率','38.6%','新推客 30 日内'],
    ['Lv2 / Lv3 升级率','27.4%','累计升级'],
    ['分享单占比','32.6%','今日 418 单'],
    ['团长管理奖（今日）','¥286.40','团长体系开启演示'],
    ['异常推客','26','待风控复核']
  ]) +
  H.grid(
    H.card('TOP 推客（按累计净收益）', H.table(['UID','昵称','等级','有效订单','分享单','累计金豆','团长 / 团队贡献','状态'],[
      `<tr><td>U1002</td><td>阿明</td><td>Lv3</td><td class="num">120</td><td class="num">54</td><td class="num">21,600</td><td class="num">¥328.00</td><td>${H.badge('正常','ok')}</td></tr>`,
      `<tr><td>U8831</td><td>小周</td><td>Lv3</td><td class="num">68</td><td class="num">28</td><td class="num">12,480</td><td class="num">¥182.40</td><td>${H.badge('正常','ok')}</td></tr>`,
      `<tr><td>U1027</td><td>阿杰</td><td>Lv2</td><td class="num">22</td><td class="num">9</td><td class="num">4,200</td><td class="num">¥48.60</td><td>${H.badge('正常','ok')}</td></tr>`,
      `<tr><td>U0912</td><td>小敏</td><td>Lv1</td><td class="num">6</td><td class="num">2</td><td class="num">820</td><td class="num">¥3.70</td><td>${H.badge('正常','ok')}</td></tr>`
    ]),{plain:true,sub:'内部数据'}),
    H.card('等级分布与异常', H.table(['等级','人数','占比','贡献订单','贡献净佣金 C'],[
      `<tr><td>Lv1 初级</td><td class="num">3,108</td><td class="num">72.6%</td><td class="num">1,420</td><td class="num">¥3,120</td></tr>`,
      `<tr><td>Lv2 中级</td><td class="num">860</td><td class="num">20.1%</td><td class="num">2,480</td><td class="num">¥5,460</td></tr>`,
      `<tr><td>Lv3 高级</td><td class="num">312</td><td class="num">7.3%</td><td class="num">1,680</td><td class="num">¥1,280</td></tr>`
    ]) +
    `<div class="divider"></div><div class="card-h" style="padding:0 0 8px;border:0"><h3 style="font-size:12px">异常推客（待复核）</h3></div>
    <div class="list-item"><div><div class="nm">U1188 · 异常账号</div><div class="ds">同设备多账号 + 退款率异常 · 已限制提现</div></div><div class="r">${H.badge('风控中','danger')}</div></div>
    <div class="list-item"><div><div class="nm">U1210 · 待审核用户</div><div class="ds">邀请关系疑似异常 · 待风控复核</div></div><div class="r">${H.badge('待复核','warn')}</div></div>`,{sub:'需复核'})
  ,'','grid-2') +
  H.note('推客分析对外不可见；等级升级按累计有效订单 / 到账金豆 / 直邀有效用户统计；普通推客无上级 / 三级奖，仅达标团长在团内订单获得团长管理奖（固定 30% C，团内整链 ≤80% C）；团长须联系平台开通。');
};

RENDER['rp-finance'] = () => {
  const tab = AState.tabs['rp-finance'] || '资金日报';
  let body = '';
  if(tab === '资金日报'){
    body = H.card('', H.table(['项目','金额','说明'],[
      `<tr><td>GMV（联盟口径）</td><td class="num">¥128,640.00</td><td class="muted">直连 + 聚合补充</td></tr>`,
      `<tr><td>C_gross（上游展示佣金）</td><td class="num">¥10,950.00</td><td class="muted">扣渠道费前</td></tr>`,
      `<tr><td>渠道服务费 / 技术服务费</td><td class="num">-¥1,089.60</td><td class="muted">直连官方净额 + 聚推客标准版 10% 技术服务费</td></tr>`,
      `<tr><td>净佣金 C</td><td class="num strong">¥9,860.40</td><td class="muted">唯一分润基数</td></tr>`,
      `<tr><td>用户返还（含分享佣金 / 团长管理奖）</td><td class="num">-¥4,645.80</td><td class="muted">金豆发放与现金兑换对应</td></tr>`,
      `<tr><td>平台留存（净佣金 − 用户返还）</td><td class="num strong">¥5,214.60</td><td class="muted">覆盖税费 / 通道 / 运营 / 风险</td></tr>`,
      `<tr><td>聚推客年费 / 订阅费（如旗舰版）</td><td class="num">-¥0.00</td><td class="muted">平台固定成本，单列，不重复扣减</td></tr>`,
      `<tr><td>平台毛利（税前）</td><td class="num strong">¥4,680.00</td><td class="muted">按运营成本估算口径 · 仅内部</td></tr>`
    ]),{plain:true, sub:'2026-12-16 资金日报 · 实时快照'});
  } else if(tab === '资金月报'){
    body = H.card('', H.table(['项目','本月累计','上月同期','环比'],[
      `<tr><td>GMV（联盟口径）</td><td class="num">¥3,862,400.00</td><td class="num">¥3,420,600.00</td><td class="num up">+12.9%</td></tr>`,
      `<tr><td>C_gross（上游展示佣金）</td><td class="num">¥328,640.00</td><td class="num">¥296,800.00</td><td class="num up">+10.7%</td></tr>`,
      `<tr><td>净佣金 C</td><td class="num strong">¥286,420.00</td><td class="num">¥258,120.00</td><td class="num up">+11.0%</td></tr>`,
      `<tr><td>用户返还（含分享佣金 / 团长管理奖）</td><td class="num">-¥134,860.00</td><td class="num">-¥119,420.00</td><td class="num">+12.9%</td></tr>`,
      `<tr><td>平台留存（净佣金 − 用户返还）</td><td class="num strong">¥151,560.00</td><td class="num">¥138,700.00</td><td class="num up">+9.3%</td></tr>`,
      `<tr><td>聚推客年费 / 订阅费</td><td class="num">-¥0.00</td><td class="num">-¥0.00</td><td class="num">—</td></tr>`,
      `<tr><td>平台毛利（税前）</td><td class="num strong">¥126,840.00</td><td class="num">¥115,900.00</td><td class="num up">+9.4%</td></tr>`
    ]),{plain:true, sub:'2026-12 月度汇总 · 演示数据'});
  } else if(tab === '提现 / 税务'){
    body = H.card('', H.table(['月份','提现笔数','提现金额','预扣税额','实际到账','申报状态'],[
      `<tr><td>2026-12</td><td class="num">1,284</td><td class="num">¥126,840.00</td><td class="num">¥21,420.00</td><td class="num">¥105,420.00</td><td>${H.badge('待申报','warn')}</td></tr>`,
      `<tr><td>2026-11</td><td class="num">1,120</td><td class="num">¥112,480.00</td><td class="num">¥18,620.00</td><td class="num">¥93,860.00</td><td>${H.badge('已申报','ok')}</td></tr>`,
      `<tr><td>2026-10</td><td class="num">980</td><td class="num">¥98,320.00</td><td class="num">¥15,980.00</td><td class="num">¥82,340.00</td><td>${H.badge('已申报','ok')}</td></tr>`
    ]),{plain:true, sub:'提现与个税预扣汇总', right:`<button class="btn sm" onclick="go('wd-tax','m07')">查看税务台账</button>`});
  } else if(tab === '对账差异'){
    body = H.card('', H.table(['渠道','对账批次','差异笔数','差异金额','处理状态','操作'],[
      `<tr><td>拼多多（多多进宝）</td><td class="code">202612-PDD-01</td><td class="num">2</td><td class="num">¥160.00</td><td>${H.badge('已对平','ok')}</td><td><button class="btn sm" onclick="go('or-recon','m05')">查看批次</button></td></tr>`,
      `<tr><td>美团联盟</td><td class="code">202612-MT-01</td><td class="num">1</td><td class="num">¥120.00</td><td>${H.badge('待处理','warn')}</td><td><button class="btn sm" onclick="go('or-recon','m05')">去处理</button></td></tr>`,
      `<tr><td>补充聚合 · 内部</td><td class="code">202612-YZ-01</td><td class="num">0</td><td class="num">¥0.00</td><td>${H.badge('已对平','ok')}</td><td><button class="btn sm" onclick="go('or-recon','m05')">查看批次</button></td></tr>`
    ]),{plain:true, sub:'对账差异汇总与处理入口'});
  } else {
    body = H.grid(
      H.card('自定义导出', `<div class="form-grid">
        ${H.field('数据类别',H.select('财务报表',['财务报表','订单明细','分润流水','提现与税务','用户与推客','商品与渠道']))}
        ${H.field('时间范围',H.select('本月',['今日','近 7 日','本月','上月','自定义']))}
        ${H.field('导出格式',H.select('CSV（脱敏）',['CSV（脱敏）','Excel（脱敏）']))}
        ${H.field('水印 / 用途',H.input('内部经营分析','用途将记录在导出审计中'),'导出需权限审批，敏感字段脱敏并加水印',true)}
        <div class="field full" style="flex-direction:row;gap:8px">${H.btn('提交导出申请','primary','导出财务报表')}${H.btn('查看导出审批','','查看导出审批记录')}</div>
      </div>`,{sub:'导出独立选择页面'}),
      H.card('导出规范（内部）', H.kv([
        ['导出流程','选择数据类别 → 确认范围 → 审批 → 下载'],
        ['脱敏要求','手机号 / 身份证 / 地址掩码；密钥不导出'],
        ['审计要求','记录导出人、用途、时间、条数'],
        ['权限范围','仅超管 / 财务 / 运营负责人可导出敏感数据'],
        ['水印','导出文件附加账号与时间水印']
      ]),{sub:'安全与合规'})
    ,'','grid-2');
  }
  return H.head('财务报表与导出','资金日报 / 月报、提现 / 税务 / 对账差异、平台毛利（C − 用户返还 − 成本）；自定义导出需权限、水印、审计与数据脱敏',[H.btn('导出日报','','导出资金日报'),H.btn('自定义导出','primary','自定义导出')]) +
  H.kpis([
    ['本月净佣金 C','¥286,420.00','直连 + 聚合补充'],
    ['用户返还（含分享 / 团长管理奖）','¥134,860.00','折合 1,348.6 万金豆'],
    ['平台毛利（税前）','¥126,840.00',`毛利率 44.3%`],
    ['聚推客年费 / 固定成本','¥0.00','年费模式时单列']
  ]) +
  H.card('', H.tabs(['资金日报','资金月报','提现 / 税务','对账差异','自定义导出'],0) + `<div class="card-b">${body}</div>`,{plain:true}) +
  H.note('导出遵循独立选择页面：选择数据类别 → 确认 → 导出；脱敏导出并加水印，记录导出人、用途与时间；财务报表仅供内部授权角色。');
};

RENDER['sy-accounts'] = () => {
  const roles=['超管','运营负责人','商品运营','渠道 / 技术','财务','客服','风控 / 审核','只读'];
  const mods=['工作台','渠道与供给','商品与内容','用户与推客','订单与归因','分润与金豆','提现与财税','风控与工单','数据报表','系统与权限'];
  const matrix=[
    ['超管',['全','全','全','全','全','全','全','全','全','全']],
    ['运营负责人',['看','改','改','看','看','审','审','看','看','看']],
    ['商品运营',['看','看','全','看','看','看','—','看','看','—']],
    ['渠道 / 技术',['看','全','看','看','全','看','看','看','看','看']],
    ['财务',['看','看','看','看','对账','看','全','看','全','看']],
    ['客服',['看','看','看','看','查','看','查','工单','—','—']],
    ['风控 / 审核',['看','看','看','审','看','看','审','全','看','看']],
    ['只读',['看','看','看','看','看','看','看','看','看','看']]
  ];
  const cell=v=>v==='全'?`<span class="y">●</span>`:v==='—'?`<span class="n">—</span>`:v==='看'?`<span class="p">◐</span>`:`<span class="p">${v}</span>`;
  return H.head('账号与角色','后台账号、角色（超管 / 运营负责人 / 商品运营 / 渠道技术 / 财务 / 客服 / 风控审核 / 只读）、菜单权限、按钮权限、敏感数据与导出权限',[H.btn('新建账号','primary','新建后台账号')]) +
  H.card('后台账号', H.filters([H.select('全部角色',['全部角色','超管','运营负责人','商品运营','渠道 / 技术','财务','客服','风控 / 审核','只读']),H.select('全部状态',['全部状态','启用','停用'])]) +
  H.table(['账号','姓名','角色','最近登录','状态','操作'],[
    `<tr><td>admin</td><td>超级管理员</td><td>${H.badge('超管','purple')}</td><td>12-16 09:30</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑账号与权限', this)\">编辑</button></td></tr>`,
    `<tr><td>ops_lead</td><td>李运营</td><td>${H.badge('运营负责人','info')}</td><td>12-16 09:22</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑账号与权限', this)\">编辑</button></td></tr>`,
    `<tr><td>finance_zhou</td><td>周财务</td><td>${H.badge('财务','ok')}</td><td>12-16 09:05</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑账号与权限', this)\">编辑</button></td></tr>`,
    `<tr><td>cs_zhou</td><td>周客服</td><td>${H.badge('客服','info')}</td><td>12-16 08:48</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑账号与权限', this)\">编辑</button></td></tr>`
  ]),{plain:true}) +
  `<div class="mt12">${H.card('角色权限矩阵（● 全部 / ◐ 只读 / 审 / 改等按标签）', `<div class="table-wrap"><table class="tbl matrix"><thead><tr><th>角色</th>${mods.map(m=>`<th>${m}</th>`).join('')}</tr></thead><tbody>${matrix.map(r=>`<tr><td><b>${r[0]}</b></td>${r[1].map(v=>`<td>${cell(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <div class="mt8">${H.notice('敏感权限：聚推客密钥 / 渠道配置仅超管、渠道/技术可见（掩码）；提现审核 / 打款、金豆人工调整、人工调级、配置发布、导出敏感数据需二次授权与双人复核；所有操作留审计。','blue')}</div>`,{plain:false,sub:'按角色最小权限'})}</div>` +
  H.note('账号停用即时生效并保留历史操作记录；高权限角色变更需超管复核；中台不可查看或导出明文密钥 / 完整证件号。');
};

RENDER['sy-audit'] = () => {
  const rows = [
    ['12-16 09:32','李运营','运营负责人','10.20.8.31','分润配置','v9 草稿','保存草稿','C 口径 / 展示口径','原因：补充聚推客净佣金说明','—','成功'],
    ['12-16 09:28','周财务','财务','10.20.8.42','提现审核','WD-20261216-01','审核通过','待审核 → 待打款','原因：实名与风控正常','李运营','成功'],
    ['12-16 09:21','陈渠道','渠道 / 技术','10.20.8.18','聚合渠道（聚推客）','启用场景 / 打车加油','接口测通','— → 已测通','测试环境联调','—','成功'],
    ['12-16 09:12','赵风控','风控 / 审核','10.20.8.55','风险事件','RE-901','冻结提现','正常 → 冻结','同设备多账号命中 R-01','李运营','成功'],
    ['12-16 08:58','李运营','运营负责人','10.20.8.31','首页资源位','v12 草稿','保存草稿','活动卡内容调整','双 12 活动','—','成功'],
    ['12-16 08:40','admin','超管','10.20.8.10','系统参数','协议版本 v2.1','发布','v2.0 → v2.1','法务确认更新','周财务','成功']
  ];
  return H.head('审计日志','操作人、角色、IP、时间、模块、对象、动作、变更前后值、原因、审批人、结果；全部不可删除',[H.btn('导出审计（审批）','','已提交导出审批')]) +
  H.kpis([
    ['今日操作记录','1,284',`<span class="up">全部已记录</span>`],
    ['高风险操作','18','全部双人复核'],
    ['失败 / 拦截','3','权限不足或校验失败'],
    ['日志保留','≥ 3 年','不可删除 / 不可篡改']
  ]) +
  H.card('',H.filters([H.select('全部模块',['全部模块','分润配置','提现审核','聚合渠道（聚推客）','首页资源位','风险事件','系统参数']),H.select('全部角色',['全部角色','超管','运营负责人','财务','渠道 / 技术','风控 / 审核']),H.select('全部结果',['全部结果','成功','失败']),H.input('','输入操作人 / 对象')]) +
  H.table(['时间','操作人','角色','IP','模块','对象','动作','变更前后值','原因','审批人','结果'],rows.map(r=>H.tr([
    r[0],r[1],H.badge(r[2],r[2]==='超管'?'purple':r[2]==='财务'?'ok':'info'),r[3],`<span class="strong">${r[4]}</span>`,r[5],r[6],r[7],r[8],r[9],H.badge(r[10],r[10]==='成功'?'ok':'danger')
  ]))),{plain:true}) +
  H.note('审计日志覆盖配置发布、提现 / 资金、金豆调整、人工调级、订单人工归属、风控告警、导出敏感数据、权限变更等；导出需审批并脱敏。');
};

RENDER['sy-alerts'] = () => {
  const rows = [
    ['AL-01','接口错误率','> 1%（5 分钟）','企业微信 + 短信','渠道 / 技术','09:18 触发','待处理'],
    ['AL-02','同步延迟 / 失败','失败数 > 5 或延迟 > 5 分钟','企业微信','渠道 / 技术','09:02 触发','已通知'],
    ['AL-03','死信积压','> 10 条或超 24h 未处理','企业微信 + 邮件','运营 / 技术','08:40 触发','待处理'],
    ['AL-04','提现打款失败','任意失败或通道异常','企业微信 + 短信','财务 / 技术','12-15 18:22','已恢复'],
    ['AL-05','对账差异','差异金额 > ¥100 或差异笔数 > 0','企业微信 + 邮件','财务','08:30 触发','待处理'],
    ['AL-06','风险事件','高风险规则命中 / 申诉超时','企业微信','风控 / 审核','今日 6 次','已通知'],
    ['AL-07','归因异常 / 无法归因误配','无法归因场景配置为返金豆','企业微信 + 短信','技术 / 风控','12-14 11:20','已处置']
  ];
  return H.head('告警与通知','告警项（接口错误、同步延迟、死信、提现失败、对账差异、活动到期、风险事件）、阈值、通知渠道（企微 / 短信 / 邮件）、接收人、状态',[H.btn('新建告警规则','primary','新建告警规则'),H.btn('通知模板','','打开通知模板（系统参数）')]) +
  H.kpis([
    ['生效告警规则','14','覆盖接口 / 资金 / 风控 / 对账'],
    ['今日触发','6','待处理 3'],
    ['已恢复','2','平均恢复 8 分钟'],
    ['通知送达','100%','企微 / 短信 / 邮件']
  ]) +
  H.card('',H.table(['告警 ID','告警项','阈值','通知渠道','接收人','最近触发','状态','操作'],rows.map(r=>H.tr([
    `<span class="code">${r[0]}</span>`,`<span class="strong">${r[1]}</span>`,r[2],r[3],r[4],r[5],H.badge(r[6],r[6]==='待处理'?'danger':r[6]==='已通知'?'warn':'ok'),
    `<button class="btn sm" onclick="adminAct('查看告警详情与规则', this)\">查看</button>`
  ]))),{plain:true}) +
  `<div class="mt12">${H.card('用户端通知机制说明（内部）',H.kv([
    ['站内信','订单入账、提现结果、工单回复、申诉结果'],
    ['订阅消息','模板字段自动匹配；单次授权 ≤ 3 个模板 ID；频控按用户设置'],
    ['消息提醒','仅消息页顶部引导用户授权；设置页提供开关；不将订阅消息作为唯一通知'],
    ['通知内容','只包含必要金额 / 金豆 / 状态；不包含渠道名、内部费率、平台留存或上级分账']
  ]),{sub:'中台模板在系统参数维护'})}</div>` +
  H.note('告警记录不可删除并进入审计；关键告警升级通知负责人；无法归因场景被配置为返金豆必须立即阻断并通知技术 / 风控。');
};

RENDER['sy-params'] = () => {
  const tab = AState.tabs['sy-params'] || '协议版本';
  let body = '';
  if(tab === '协议版本'){
    body = H.grid(
      H.card('协议版本（当前生效）', H.table(['协议','当前版本','生效时间','适用范围','操作'],[
        `<tr><td>用户协议</td><td>v2.1</td><td>12-01</td><td>全部用户</td><td><button class="btn sm" onclick="adminAct('查看协议版本与差异', this)">查看</button></td></tr>`,
        `<tr><td>隐私政策</td><td>v2.0</td><td>11-15</td><td>全部用户</td><td><button class="btn sm" onclick="adminAct('查看协议版本与差异', this)">查看</button></td></tr>`,
        `<tr><td>推客协议</td><td>v1.3</td><td>12-05</td><td>已开通推客</td><td><button class="btn sm" onclick="adminAct('查看协议版本与差异', this)">查看</button></td></tr>`,
        `<tr><td>实名授权</td><td>v1.2</td><td>11-15</td><td>提现 / 实名前</td><td><button class="btn sm" onclick="adminAct('查看协议版本与差异', this)">查看</button></td></tr>`,
        `<tr><td>税务授权</td><td>v1.1</td><td>11-15</td><td>提现前</td><td><button class="btn sm" onclick="adminAct('查看协议版本与差异', this)">查看</button></td></tr>`
      ]),{plain:true, sub:'协议变更需双人复核并保留用户同意版本'}),
      H.card('协议维护规范', H.kv([
        ['版本留痕','每次变更生成新版本号并保留历史'],
        ['用户同意','登录 / 开通 / 提现前展示并记录同意版本'],
        ['双人复核','发布前需法务 / 运营负责人复核'],
        ['回滚','可回滚至上一生效版本并留审计']
      ]),{sub:'仅内部配置'})
    ,'','grid-2');
  } else if(tab === '用户通知模板'){
    body = H.grid(
      H.card('用户通知模板（站内信 / 订阅消息）', H.table(['模板','触发场景','字段示例','频控','状态','操作'],[
        `<tr><td>订单入账通知</td><td>金豆入账</td><td>订单号、金豆、时间</td><td>每单 1 次</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑通知模板', this)">编辑</button></td></tr>`,
        `<tr><td>提现结果通知</td><td>审核 / 打款 / 驳回</td><td>金额、状态、时间</td><td>每次 1 条</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑通知模板', this)">编辑</button></td></tr>`,
        `<tr><td>工单回复通知</td><td>客服回复 / 申诉结果</td><td>工单号、摘要</td><td>按回复</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑通知模板', this)">编辑</button></td></tr>`,
        `<tr><td>优惠活动提醒</td><td>用户主动订阅</td><td>活动名、时间</td><td>每日 ≤ 1 条</td><td>${H.badge('启用','ok')}</td><td><button class="btn sm" onclick="adminAct('编辑通知模板', this)">编辑</button></td></tr>`
      ]),{plain:true}),
      H.card('通知与频控要求', H.kv([
        ['站内信','订单入账、提现结果、工单回复、申诉结果'],
        ['订阅消息','模板字段自动匹配；单次授权 ≤ 3 个模板 ID'],
        ['消息提醒','仅消息页顶部引导授权；设置页提供开关'],
        ['内容边界','只含必要金额 / 金豆 / 状态；不含渠道名、内部费率、平台留存']
      ]),{sub:'用户端通知机制'})
    ,'','grid-2');
  } else if(tab === '客服配置'){
    body = H.grid(
      H.card('客服配置', `<div class="form-grid">
        ${H.field('客服入口名称',H.input('在线客服（工作日 9:00-21:00）'))}
        ${H.field('团长开通咨询入口',H.select('联系平台客服开通',['联系平台客服开通','企业微信客服','客服电话']))}
        ${H.field('客服工作时间',H.input('09:00 - 21:00'))}
        ${H.field('紧急工单升级阈值',H.input('高优先级 2 小时未响应'))}
        ${H.field('开场白 / 兜底话术',`<textarea class="input" style="height:76px">您好，请描述您遇到的问题（订单号 / 提现单号 / 用户 UID），我们将尽快核实处理。</textarea>`,'',true)}
        ${H.field('团长入驻说明（客服话术）',`<textarea class="input" style="height:76px">团长需联系平台客服开通：客服将说明入驻费用（如有）、团长返利高低与月度考核要求，并核实实名、等级与业绩条件。</textarea>`,'',true)}
        <div class="field full" style="flex-direction:row;gap:8px">${H.btn('保存草稿','','保存客服配置草稿')}${H.btn('发布','primary','发布客服配置')}</div>
      </div>`,{sub:'客服与团长咨询入口'}),
      H.card('服务指标', H.kv([
        ['在线客服','工作日 9:00-21:00，非工作时间留言建单'],
        ['工单 SLA','高优先级 2 小时，中优先级 4 小时，低优先级 24 小时'],
        ['团长开通','仅联系平台客服登记 → 运营核实 → 后台人工开通'],
        ['用户端展示','不展示内部佣金、平台留存与渠道来源']
      ]),{sub:'服务规范'})
    ,'','grid-2');
  } else if(tab === '合规文案'){
    body = H.grid(
      H.card('全局合规文案', `<div class="form-grid">
        ${H.field('页面固定文案',`<textarea class="input" style="height:84px">本平台仅提供优惠信息，交易在原平台完成；返利金额以实际结算为准。</textarea>`,'禁止聚推客 / 聚合渠道名、渠道费、内部佣金、分成与绝对化收益',true)}
        ${H.field('未开通推客提示',`<textarea class="input" style="height:76px">未开通推客时仅展示官方优惠券与券后价，不展示返现金额与金豆。</textarea>`,'',true)}
        ${H.field('返利脚注文案',`<textarea class="input" style="height:76px">不同商品不同比例，商品返利金额为系统按照等级比例算出，示例仅供参考，以实际商品返利为准。</textarea>`,'推客中心 / 等级页 / 规则页统一使用',true)}
        <div class="field full" style="flex-direction:row;gap:8px">${H.btn('保存草稿','','保存合规文案草稿')}${H.btn('发布','primary','发布合规文案')}</div>
      </div>`,{sub:'全端统一展示口径'}),
      H.card('敏感词与禁用项', H.table(['类型','示例','处理'],[
        `<tr><td>绝对化收益</td><td>躺赚 / 保收益 / 稳赚 / 无风险</td><td>${H.badge('拦截','danger')}</td></tr>`,
        `<tr><td>诱导分享</td><td>不转不是 / 强制分享</td><td>${H.badge('拦截','danger')}</td></tr>`,
        `<tr><td>多级分销</td><td>拉人头 / 无限层级</td><td>${H.badge('拦截','danger')}</td></tr>`,
        `<tr><td>虚假价格</td><td>全网最低 / 第一</td><td>${H.badge('提示','warn')}</td></tr>`,
        `<tr><td>内部术语</td><td>聚推客 / C_gross / 平台留存 / 应得佣金</td><td>${H.badge('禁止用户端','danger')}</td></tr>`
      ]),{plain:true, sub:'作用于搜索、标题、活动、海报、客服话术'})
    ,'','grid-2');
  } else {
    body = H.grid(
      H.card('功能开关与缓存', `<div class="form-grid">
        ${H.field('团长体系开关',`<span>${H.sw(false)} leader_system_enabled</span>`,`默认关闭；开启前需微信规则与法务确认`)}
        ${H.field('补充聚合场景开关',`<span>${H.sw(true)} 打车加油 / 电影票 / 快递优惠券 / 软件会员</span>`,`启用后用户端显示入口，不展示渠道名`)}
        ${H.field('维护模式',`<span>${H.sw(false)} 关闭</span>`,`维护期间用户端展示维护提示`)}
        ${H.field('敏感词拦截',`<span>${H.sw(true)} 开启</span>`,`作用于搜索词 / 标题 / 文案`)}
        ${H.field('缓存刷新',`<button class="btn" onclick="adminAct('刷新缓存')">刷新商品 / 活动缓存</button>`,`刷新不影响已发布数据`)}
        ${H.field('当前参数版本',H.input('v15 · 生效中'),'变更需双人复核')}
      </div>`,{sub:'系统运行参数'}),
      H.card('系统状态', H.kv([
        ['小程序前端','算利聚合 · V1.8 正常'],
        ['接口成功率','98.9%（近 24h）'],
        ['同步队列','正常，延迟 < 3s'],
        ['维护窗口','无计划维护'],
        ['配置版本','v15（2026-12-16 08:40 发布）']
      ]),{sub:'运行概览'})
    ,'','grid-2');
  }
  return H.head('系统参数','协议版本（用户 / 隐私 / 推客 / 实名 / 税务授权）、用户通知模板（站内信 / 订阅消息模板与频控）、客服配置、全局合规文案、缓存刷新、维护开关、功能开关',[H.btn('版本历史','','查看参数版本历史'),H.btn('保存草稿','','保存系统参数草稿'),H.btn('发布','primary','发布系统参数')]) +
  H.card('', H.tabs(['协议版本','用户通知模板','客服配置','合规文案','功能开关与缓存'],0) + `<div class="card-b">${body}</div>`,{plain:true}) +
  H.note('变更流程：草稿 → 校验 → 双人复核 → 发布 → 回滚；涉及协议、分润、通知模板、通道开关的变更需双人复核与版本留痕；缓存刷新不影响已发布数据。');
};
