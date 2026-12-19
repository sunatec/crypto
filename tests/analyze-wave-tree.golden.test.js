'use strict';

// 金标准回归（Q14 第③层）：加载固化的 BTC-USD 1d 蜡烛 fixture（不联网），
// 断言引擎产出的「最大级别 → 当前浪」计数树的关键结构不变量。
// 目的：后续按 Q10b 逐条审规则时，任何让此真实案例计数倒退的改动都会在此暴露。
//
// 采「结构golden」而非「整串快照」：只钉稳定不变量（顶层形态族、起终锚点、进行中腿存在性、
// 序列化可round-trip），避免每次微调 overshoot 阈值都误报——真正的倒退（顶层换族、
// 起点丢失、进行中腿消失、schema 破裂）仍会被抓到。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const t = require('../analyze-wave-tree.js');
const rawCandles = require('./fixtures/btc-usd-1d-golden.json');

function buildGoldenTree() {
  const candles = rawCandles.map((c, i) => ({ ...c, index: i }));
  let fine = t.detectPivots(candles, 1, {});
  fine = t.anchorBoundaryExtremes(candles, fine);
  return { tree: t.buildCountTree(fine, candles, { maxDepth: 5, beamK: 3 }), candles };
}

test('金标准：BTC 2026-10-05 回撤锚点、173% XX、升级线与轴③结局一致，主树不变', async () => {
  const fixture = require('./fixtures/btc-usd-pullback-20261005.json');
  const fine = fixture.pivots;
  const high = fine.find(p => p.price === 87397);
  const bounceHyp = t.bounceHypotheses([{ price: 126296 }, fine[0]], 'corrective', 87397);
  bounceHyp.xx.aftermath = 'Y 浪下跌';
  bounceHyp.parentKey = 'combination';
  const tree = {
    pricePrecision: 2,
    assessment: { bounceHyp, invalidation: 57717.55, structDir: 'down' },
    inProgressStruct: { structUp: true, swingExtreme: high, rallyStart: fine[0], invalidation: 57717.55,
      pullback: { from: high, to: fine.at(-1), currentLegDir: 'down' } },
  };
  const before = JSON.stringify({ fine, assessment: tree.assessment });
  const nr = await t.enrichCurrentPullback(tree, { product: 'BTC-USD', mainTf: '1d', finePivots: fine, candles: [] },
    async () => { throw new Error('日线完成段足够，不应下钻'); });
  assert.equal(nr.structureLine, 82510.37);
  assert.equal(nr.level.depth, 4886.63);
  assert.equal(nr.level.maxInternal.depth, 7395.5);
  assert.equal(nr.upgradeLine, 80001.5);
  assert.equal(nr.combinationReading.legs.XX.to, 87249.05);
  assert.equal(Math.round(nr.combinationReading.xxRetracePct * 100), 173);
  assert.match(nr.text, /87397\*\*（2026-09-21）/);
  assert.match(nr.text, /79770\.74（低于升级线 80001\.5）/);
  // 去向取自轴②：本夹具未建 currentWaveStructures → 无存活情景，不得回落到轴③身份
  assert.deepEqual(nr.axis2Roles, []);
  assert.match(nr.text, /前段上涨视为已走完；轴②暂无存活情景，去向待定/);
  assert.doesNotMatch(nr.text, /按轴③主选/);
  assert.equal(nr.afterUpgrade.basis, 'generic');
  const report = t.renderAxis3(tree, 2);
  // slim-wave-tree-report：回撤位进价位梯子；默认轴③先出大白话条件目标，逐形态条件段落折叠在 <details>，verbose 直接展开
  const plain = t.renderPullbackTargetsPlain(nr, 2);
  const targetsSec = report.slice(report.indexOf('## 进行中腿的条件目标'));
  const foldTag = '<details><summary>展开各形态倍数、指引线与失效价</summary>';
  const foldIdx = targetsSec.indexOf(foldTag);
  assert.ok(foldIdx > 0, '默认 md 条件目标应带折叠块');
  const targetsVisible = targetsSec.slice(0, foldIdx);
  const targetsFolded = targetsSec.slice(foldIdx);
  assert.ok(plain && targetsVisible.includes(plain), '轴③默认可见区挂大白话条件目标');
  assert.ok(!targetsVisible.includes('见 `--verbose`'), '默认 md 不再留见 --verbose 占位');
  assert.ok(!targetsVisible.includes('**(z) 浪两条路**'), '逐形态条件段落折叠在默认 md 的 <details> 内');
  assert.ok(targetsFolded.includes(t.renderPullbackTargets(nr, 2, { compact: true })), '折叠块内含逐形态条件段落');
  const reportV = t.renderAxis3(tree, 2, null, { verbose: true });
  assert.ok(!reportV.includes(foldTag), 'verbose 直接展开，不套条件目标折叠块');
  assert.ok(reportV.includes(t.renderPullbackTargets(nr, 2, { compact: true })), 'verbose 轴③挂回撤条件段落');
  assert.ok(!report.includes('## 回撤目标位'), '旧回撤目标位小节并入价位梯子');
  assert.ok(!report.includes('## 进行腿细化'), '结构细化不在轴③（轴③只留一句导读）');
  assert.equal(JSON.stringify({ fine, assessment: tree.assessment }), before);
  const serialized = JSON.parse(JSON.stringify(nr));
  assert.equal(serialized.structureLow.timestamp, Date.parse('2026-09-28') / 1000);
  assert.equal(serialized.zwaveTargets.breakPath.extreme[0].belowUpgradeLine, true);
});

test('金标准：fixture 为 314 根 1d 蜡烛', () => {
  assert.equal(rawCandles.length, 314);
});

test('金标准：顶层从区间高点 126296 起锚（缺陷1不得回归）', () => {
  const { tree } = buildGoldenTree();
  const s = t.serializeTree(tree);
  assert.equal(s.points[0].price, 126296);
});

test('金标准：顶层为已知形态、净向下', () => {
  // 注：不固定具体形态族——随规则逐章转录完善，最佳拟合会在推动/调整间迁移（属预期）。
  // 稳定不变量是「起自126296、净向下、有进行中腿、优雅降级」，见其余各条。
  const { tree } = buildGoldenTree();
  const s = t.serializeTree(tree);
  assert.equal(s.direction, 'down');
  const knownIds = t.PATTERNS.map((p) => p.id);
  assert.ok(knownIds.includes(s.patternId), `顶层应为已知形态，实际 ${s.patternId}`);
});

test('金标准：存在当前进行中腿（缺陷2不得回归）', () => {
  const { tree } = buildGoldenTree();
  const s = t.serializeTree(tree);
  assert.ok(s.inProgress, '应挂出当前进行中腿');
  assert.equal(s.inProgress.currentLegDir, 'up'); // 主跌见底后当前反弹向上
  assert.equal(s.inProgress.from, 57717.55); // 顶层结构止于主趋势低点57717，之后为进行中反弹
});

test('金标准：无小时证据时保留暂定结构与真极值，不制造零违规楔形', () => {
  const {tree}=buildGoldenTree();const s=t.serializeTree(tree);
  assert.equal(s.points[0].price,126296);assert.equal(s.points.at(-1).price,57717.55);
  // §3.15 permits orthodox endpoints; exact inner pivots can change with book constraints.
  assert.equal(s.completionStatus,'potentially_complete');
  assert.ok(s.points.every(p=>p.timestamp && p.index>=0));
  assert.equal(s.verificationStatus,'pending');
  assert.ok(s.fitScore.pendingRoles>0);
});
test('金标准：旧楔形因边界发散退出主选，W-X-Y 子角色要求仍然严格', () => {
  const {tree}=buildGoldenTree();
  assert.notEqual(tree.primary.patternId,'diagonal-leading');
  const old=[tree.primary,...tree.alternates].find(c=>c.patternId==='diagonal-leading' && c.points[1].price===80524.65 && c.points[3].price===60001 && c.points[4].price===82814.23);
  assert.ok(old,'旧读法仍可供查看违规原因');
  assert.ok(old.score.failed.some(r=>r.id==='diagonal.pattern.boundaries-converge'));
  assert.equal(old.score.verificationStatus,'invalid');
  assert.equal(tree.primary.score.verificationStatus,'pending');
});
test('金标准：序列化 schema 完整且可 round-trip', () => {
  const { tree } = buildGoldenTree();
  const s = t.serializeTree(tree);
  for (const key of ['patternId', 'label', 'direction', 'points', 'fitScore', 'children']) {
    assert.ok(key in s, `顶层缺字段 ${key}`);
  }
  const rt = JSON.parse(JSON.stringify(s));
  assert.equal(rt.patternId, s.patternId);
  assert.ok(Array.isArray(rt.children));
});

test('金标准：给我的数法打分——W-X-Y 保留单锯齿子角色要求，书§7.4完整Y通道为辅助条款，OV-001仍是指引', () => {
  const candles = rawCandles.map((c, i) => ({ ...c, index: i }));
  let fine = t.detectPivots(candles, 1, {});
  fine = t.anchorBoundaryExtremes(candles, fine);
  const findIdx = (price, kind) => {
    let bi = -1; let bd = 1e9;
    candles.forEach((c, i) => { const v = kind === 'H' ? c.high : c.low; const d = Math.abs(v - price); if (d < bd) { bd = d; bi = i; } });
    return bi;
  };
  const P = (price, type) => { const idx = findIdx(price, type); return { index: idx, type, price, timestamp: candles[idx].timestamp }; };
  const wxy = [P(126296, 'H'), P(80524.65, 'L'), P(97963.62, 'H'), P(57717.55, 'L')];
  const res = t.evaluateExplicitCount(wxy, fine, candles);
  assert.equal(res.direction, 'down');
  assert.ok(res.results.length >= 4, '应至少匹配单锯齿/双锯齿/平台/双重横向4种');
  // 书籍勘误后 y/w≈0.879 已不违反价格规则。w(126296→80524)、y(97964→57718) 在日线上不再被拆成双锯齿：
  // 旧枢轴在 w 腿末段有一对方向颠倒的 L94012→H93080（且漏掉 11-05 的 104550 / 11-07 的 99170），修正后 w、y 子角色待验证、不计文法违规
  const double = res.results.find((r) => r.patternId === 'zigzag-double');
  assert.ok(double, '应含双锯齿读法');
  assert.ok(double.ruleResults.filter(rr=>!rr.desc.includes('0-x')).every(rr=>rr.pass),'OV-001不得成为硬失败');
  const channel = double.ruleResults.find(rr=>rr.desc.includes('0-x'));
  assert.equal(channel.pass,false,'书§7.4：实际完整Y路径越线');
  // demote-non-manual-rules：§7.4 在验证手册（§7.1）之外，越线只记辅助条款，不计硬违规
  assert.equal(channel.source,'auxiliary');
  assert.equal(double.total.tier1,double.grammarViolations,'辅助条款不计入 tier1');
  assert.equal(double.total.auxiliary,1,'0-x 越线记一条辅助条款');
  assert.notEqual(double.verificationStatus,'invalid','辅助条款不判无效');
  assert.equal(double.grammarViolations,0,double.legNotes.join('; '));
  assert.deepEqual([double.evidence[0].role,double.evidence[2].role],['zigzag','zigzag'],'W/Y仍须各自单锯齿，未知或改选不改变角色要求');
  assert.equal(double.grammarViolations,double.legNotes.length);
  // 其余读法（单锯齿/平台/联合形等）与该规则无关，仍应各自非零违规
  const others = res.results.filter((r) => r.patternId !== 'zigzag-double');
  assert.ok(others.every((r) => r.total.tier1 > 0), '其余读法仍应各自非零违规');
  // 联合形读法：x 回撤 70% 规则应不通过
  const sideways = res.results.find((r) => r.patternId === 'sideways-double');
  const xRule = sideways.ruleResults.find((rr) => rr.desc.includes('x浪须回撤w浪'));
  assert.equal(xRule.pass, false, '联合形 x 回撤70%规则应不通过');
});

test('金标准：暂定调整身份、失效点=57717、父级X与目标参考一致', () => {
  const { tree } = buildGoldenTree();
  const a = tree.assessment;
  assert.ok(a, '应生成现状研判');
  // 同周期暂按调整读取；旧楔形失败不再作为身份前提。
  assert.equal(a.positionPending, false, '失效楔形不再冒充位置待定主选');
  assert.equal(a.bigTrend, 'up', '当前调整读法的方向解释');
  assert.equal(a.invalidation, 57717.55, '失效点=顶层完成结构终点极值');
  assert.equal(a.currentDir, 'up', '当前波段=反弹向上');
  const h = a.bounceHyp;
  assert.ok(h, '应有当前反弹身份研判');
  assert.equal(h.lean, 'xx');
  assert.equal(h.parentKey,'combination');
  assert.equal(h.xx.aftermath,'Y 浪下跌');
  assert.equal(h.xx.targets[0].price,57717.55+0.2*(126296-57717.55));
  // XX 上方目标在失效点上方、其下跌段在失效点下方
  assert.ok(h.xx.targets.every((t2) => t2.price > a.invalidation));
  assert.ok(h.xx.down.every((t2) => t2.price < a.invalidation));
  // Y 从 X 终点起算：X 未完，暂取目前反弹极值；比 W＝整段
  assert.equal(h.anchor, tree.inProgressStruct.swingExtreme.price);
  assert.ok(Math.abs(h.xx.down[0].price - (h.anchor - 0.618 * (126296 - 57717.55))) < 1e-6);
  // B 目标含 0.7×整段 ≈ 105722
  const b07 = h.b.targets.find((t2) => t2.ratio === 0.7);
  assert.ok(Math.abs(b07.price - 105722) < 500, `B 0.7目标应≈105722，实际 ${b07.price.toFixed(0)}`);
  // 近端触发线取 57717→反弹首个高点
  assert.ok(a.nearTerm && a.nearTerm.from === 57717.55);
});

test('金标准：--count 用户 W-X-Y 的身份研判——XX 复现作者 65766–82589', () => {
  const candles = rawCandles.map((c, i) => ({ ...c, index: i }));
  let fine = t.detectPivots(candles, 1, {});
  fine = t.anchorBoundaryExtremes(candles, fine);
  const pts = t.pointsFromPrices([126296, 80524.65, 97963.62, 57717.55], candles);
  const ue = t.evaluateExplicitCount(pts, fine, candles);
  const h = ue.bounceHyp;
  assert.ok(h, '应有身份研判');
  // 用户结构的"上一子浪"=Y(97963→57717)=40246；XX 0.2/0.618 ≈ 65766 / 82589
  const xx02 = h.xx.targets.find((x) => x.ratio === 0.2);
  const xx618 = h.xx.targets.find((x) => x.ratio === 0.618);
  assert.ok(Math.abs(xx02.price - 65766) < 300, `XX 0.2 应≈65766，实际 ${xx02.price.toFixed(0)}`);
  assert.ok(Math.abs(xx618.price - 82589) < 500, `XX 0.618 应≈82589，实际 ${xx618.price.toFixed(0)}`);
});

test('金标准：Markdown 报告非空且含进行中浪与计数树两节', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  assert.ok(md.includes('技术细节'), '应含技术细节折叠节');
});

// ── brief-report-summary：报告以 4 条波浪分析简报开头，三轴明细折叠 ──

test('金标准：报告以 4 条简报开头，失效点=assessment.invalidation', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  assert.ok(md.startsWith('# BTC/USD 日线波浪分析简报'), '首行应为简报标题');
  const idx = ['1. 大局研判', '2. 当前浪型', '3. 核心生死线', '4. 关键目标与交易位置'].map((s) => md.indexOf(s));
  assert.ok(idx.every((i) => i > 0), '简报 4 条均应出现');
  assert.ok(idx.every((i, k) => k === 0 || i > idx[k - 1]), '简报 4 条应按序出现');
  const inv = t.formatPrice(tree.assessment.invalidation);
  assert.ok(md.includes(`3. 核心生死线（失效点）：${inv}`), `失效点应为 ${inv}`);
  assert.ok(md.includes('警惕 Y 浪下跌'), '主选 XX 时应提示警惕 Y 浪下跌');
  assert.ok(md.includes('非投资建议'), '应有免责声明');
  assert.ok(md.includes('1. 大局研判：126296 → 57717.55 的整体下跌为主选 W 浪，第一段已完成，结构为单锯齿 Zigzag 5-3-5（子浪待验证）；大级别调整大概率未结束（反弹后仍有 Y 浪下跌风险）。'), '大局研判应写父级身份与完整形态名');
  assert.ok(md.includes('备选：推动浪（大级别之字形 A 浪，现反弹为 B 浪）'), '备选应注明大级别身份');
  assert.ok(!md.includes('大级别背景见轴①') && !md.includes('触底看反弹/转势'), '旧指引与转势措辞应删除');
});

test('金标准：大局研判随框架/合法性/父级身份变化', () => {
  const { tree } = buildGoldenTree();
  const meta = { product: 'BTC-USD', timeframe: '1d' };
  const line1 = (tr) => t.renderBrief(meta, tr).split('\n').find((l) => l.startsWith('1. 大局研判'));
  // 框架B末浪在建胜出：不说已经完成
  const b = line1({ ...tree, primary: { ...tree.primary, score: { ...tree.primary.score, severe: 9 } }, alternates: [] });
  assert.ok(b.includes('为主选 W 浪，结构为单锯齿 Zigzag 5-3-5，但末浪可能仍在进行'), b);
  // 无合法数法：不写父级身份
  const bad = line1({ ...tree, primary: { ...tree.primary, score: { ...tree.primary.score, tier1: 1 } }, alternates: [], frameworkB: null });
  assert.ok(bad.includes('违规最轻的读法是单锯齿 Zigzag 5-3-5') && !bad.includes('为主选'), bad);
  // 反弹走成五浪 → 父级主选新推动浪；驱动类备选不得写成"之前的调整"
  const imp = t.renderBrief(meta, { ...tree, inProgressStruct: { ...tree.inProgressStruct, swingChar: 'driving' } });
  assert.ok(imp.includes('整体下跌为主选新推动浪之前的熊市调整，已经完成'), imp);
  assert.ok(imp.includes('备选：推动浪；'), '驱动类备选在新推动浪父级下不写身份');
});

test('金标准：顶层位置待定的楔形备选按父级 A 浪定名为引导楔形', () => {
  const { tree } = buildGoldenTree();
  const alt = tree.alternates[0];
  const wedge = { ...alt, patternId: 'diagonal-leading', manual: { ...alt.manual, label: '驱动浪（楔形 Diagonal，位置待定）' } };
  const brief = t.renderBrief({ product: 'BTC-USD', timeframe: '1d' }, { ...tree, alternates: [wedge], frameworkB: null });
  assert.ok(brief.includes('备选：引导楔形（大级别之字形 A 浪，现反弹为 B 浪）'), brief);
});

test('金标准：回撤终点、最近枢轴和现价分开标注；越过摆动极值时不再说回调中', () => {
  const { tree } = buildGoldenTree();
  const ips = tree.inProgressStruct;
  const pt = ips.pullback.lastPivot || ips.pullback.to, ext = ips.swingExtreme.price;
  const when = new Date(pt.timestamp * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10); // UTC+8 日期
  const kind = pt.type === 'H' ? '最近高点' : '最近低点';
  const meta = { product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314, lastClose: (pt.price + ext) / 2 };
  const md = t.renderMarkdownReport(meta, tree);
  const P = t.formatPrice;
  assert.ok(md.includes(`目前处于回调/震荡中（${kind} ${P(pt.price)} @ ${when}，现 ${P(meta.lastClose)}）`), '简报第 2 条应分开标最近枢轴与现价');
  // 轴②进行腿终点=回撤极值（夹具里回撤低点 62209.81 之后又反抽到最近高点 63123.68），最近枢轴与现价另标
  const pe = tree.currentWaveStructures.pullbackExtreme;
  assert.notEqual(pe.price, pt.price, '夹具应覆盖"回撤极值≠最后一个枢轴"的情形');
  const peWhen = new Date(pe.timestamp * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const peKind = pe.type === 'H' ? '回撤高点' : '回撤低点';
  const endText = `${peKind} ${P(pe.price)} @ ${peWhen}`;
  const recentText = `${kind} ${P(pt.price)} @ ${when}`;
  assert.ok(md.includes(`→ 回撤中（未确认）：${P(ext)} → ${endText}，${recentText}`), '轴①应分开标回撤终点及最近枢轴');
  assert.ok(md.includes(`→ ${P(pe.price)}（${peKind} @ ${peWhen}）**；${kind} ${P(pt.price)} @ ${when}；现价 ${P(meta.lastClose)}`), '轴②开头应标回撤极值，并分开标最近枢轴与现价');
  assert.ok(!md.includes('## 上表内部细化导读'), '内部导读只在 verbose');
  const mdV = t.renderMarkdownReport(meta, tree, null, { verbose: true });
  assert.ok(mdV.includes(`→ ${peKind} ${P(pe.price)} @ ${peWhen}，${kind} ${P(pt.price)} @ ${when}，进行中）`), '轴②内部导读与表同口径');
  assert.ok(mdV.includes(`当前回撤子腿（未确认）：${P(ext)}→${endText}，${recentText}`), '调试输出与回撤终点一致');
  const json = t.serializeInProgress(ips).currentPullback;
  assert.equal(json.to, pe.price);
  assert.equal(json.lastPivot.price, pt.price);
  assert.equal(json.lastPivot.timestamp, pt.timestamp);
  if (json.subtree) assert.equal(json.subtree.points.at(-1).price, pe.price);
  assert.ok(!md.includes('（现在）'), '不应再把最近枢轴称为现在');
  const beyond = t.renderBrief({ ...meta, lastClose: ext * 1.01 }, tree);
  // track-live-swing-extreme：越过即并入摆动段，简报与轴②同写"仍在延伸中"，不再出现"回调或已结束"
  assert.ok(beyond.includes(`现 ${P(ext * 1.01)} 已越过 ${P(ext)}，仍在延伸中。`), beyond);
  assert.ok(!beyond.includes('回调或已结束'));
  assert.ok(!beyond.includes('震荡中'), '越过极值后不应再写回调/震荡中');
});

test('金标准：摆动段内部三波列出各腿（括号记号低一级），三处同名', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  const up = tree.inProgressStruct.upTree.primary;
  const P = t.formatPrice;
  assert.ok(md.includes('内部三波(偏调整)，单锯齿，待确认）'), '轴① ② 应写摆动段形态');
  const legs = md.split('\n').find((l) => l.startsWith('内部各腿（括号记号为摆动段 '));
  assert.ok(legs, '应列出摆动段各腿');
  ['a', 'b', 'c'].forEach((lab, i) => assert.ok(legs.includes(`(${lab}) ${P(up.points[i].price)} → ${P(up.points[i + 1].price)}`), `${lab} 腿区间应出现`));
  // 64669.42 → 61750.9 → 65559.5 → 62452.52：b 越过 a 起点、c 未破 a 终点且与 a 重叠，属标准顺势平台形（书§5.4.3）
  assert.ok(legs.includes('(b) 64669.42 → 62452.52 顺势平台形 ⏳子浪待验证'), legs);
  assert.ok(md.includes('内部走出偏调整的 3 波形态（单锯齿，待确认）'), '简报第 2 条应带形态名');
  assert.ok(md.includes('内部性格：**三波(偏调整，单锯齿，待确认)**'), '轴②开头应带形态名');
  assert.ok(/→ 回撤中（未确认）：[\d.]+ → 回撤(高|低)点 /.test(md) && !md.includes('→ 现回撤中（未确认）'), '轴①回撤行应标真实回撤极值');
});

test('金标准：元信息与数浪范围紧随标题、位于简报 4 条之前', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  const idx = ['# BTC/USD 日线波浪分析简报', '- 品种：BTC-USD', '- 数据来源：fixture', '> 数浪范围：', '1. 大局研判', '非投资建议', '<details>'].map((s) => md.indexOf(s));
  assert.ok(idx.every((i) => i >= 0), '标题/元信息/数浪范围/简报/免责声明/明细均应出现');
  assert.ok(idx.every((i, k) => k === 0 || i > idx[k - 1]), '顺序应为 标题 → 元信息 → 数浪范围 → 简报 → 免责声明 → 明细');
  assert.equal(md.split('波浪分析简报').length - 1, 1, '简报标题应只出现一次');
});

test('金标准：简报与最新收盘比对——跌破支撑标"已跌破"，摆动极值已越过的目标标"已到"', () => {
  const { tree } = buildGoldenTree();
  const base = { product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 };
  const swing = tree.inProgressStruct.swingExtreme.price;
  const low = tree.assessment.invalidation;
  // 现价压到支撑区下方（失效点之上一点）
  const broken = t.renderBrief({ ...base, lastClose: low + (swing - low) * 0.1 }, tree);
  assert.ok(/下预警\/支撑：.*已跌破（现 .*），回踩低吸区失效/.test(broken), '跌破支撑区应标已跌破');
  // 现价在支撑区上方：保持"回踩低吸区"
  const ok = t.renderBrief({ ...base, lastClose: swing * 0.99 }, tree);
  assert.ok(ok.includes('（回踩低吸区）'), '未跌破时应保持回踩低吸区');
  // 低于摆动高点的 XX 目标 = 反弹已摸到过 → 标已到
  const tg = tree.assessment.bounceHyp.xx.targets.filter((x) => x.price > 0).slice(0, 3);
  const expected = tg.filter((x) => x.price <= swing).length;
  assert.equal(expected,0,'父级X按W整体计算，fixture尚未到目标');
  assert.equal((ok.match(/（已到）/g) || []).length, expected, '越过的目标应标已到');
  if (expected === tg.length) assert.ok(ok.includes('目标均已到，警惕 Y 浪下跌'));
});

test('金标准：三轴明细折叠在 <details> 内，TL;DR/大白话版不再出现', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  const open = md.indexOf('<details>');
  const close = md.lastIndexOf('</details>');
  ['# 轴① 大跌走完了什么形态', '# 轴② 当前反弹是什么结构', '# 轴③ 接下来往哪、何时'].forEach((h) => {
    const i = md.indexOf(h);
    assert.ok(i > open && i < close, `${h} 应位于 <details> 内`);
  });
  assert.ok(!md.includes('现状研判（先看这里，TL;DR）'), '现状研判 TL;DR 不应再出现');
  assert.ok(!md.includes('大白话版'), '大白话版不应再出现');
});

// ── consolidate-report-by-theme：按主题轴单一权威呈现（旧节标题字面断言已改为主题级断言）──

test('金标准：报告按三条主题轴组织，各轴标题恰好出现一次', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  const countOf = (needle) => md.split(needle).length - 1;
  assert.equal(countOf('# 轴① 大跌走完了什么形态'), 1, '轴①标题应恰好出现一次');
  assert.equal(countOf('# 轴② 当前反弹是什么结构'), 1, '轴②标题应恰好出现一次');
  assert.equal(countOf('# 轴③ 接下来往哪、何时'), 1, '轴③标题应恰好出现一次');
  const idxBrief = md.indexOf('波浪分析简报');
  const idxAxis1 = md.indexOf('# 轴① 大跌走完了什么形态');
  const idxAxis2 = md.indexOf('# 轴② 当前反弹是什么结构');
  const idxAxis3 = md.indexOf('# 轴③ 接下来往哪、何时');
  assert.ok(idxBrief < idxAxis1 && idxAxis1 < idxAxis2 && idxAxis2 < idxAxis3, '顺序应为 简报 → 轴① → 轴② → 轴③');
});

test('金标准：转折时间窗全报告仅出现一次（归属轴③）', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  const countOf = (needle) => md.split(needle).length - 1;
  assert.equal(countOf('可能的转折时间窗'), 1, '斐波时间窗全文应仅出现一次');
  assert.ok(!md.includes('可能的转折时间窗（斐波时间共振'), '大白话版旧的重复时间窗小节不应再出现');
});

test('金标准：关键数字（主选形态/失效点/反弹目标）仍在，且各自只有一个权威落点', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  assert.ok(md.includes('57718') || md.includes('57717'), '失效点数字应仍在报告中');
  assert.ok(md.includes(tree.primary.manual.label), '采用候选的形态名称应仍在报告中（轴①）');
  // 反弹目标梯度（XX/B/推动3 三选一）只应在轴③出现一次，不与轴①父级候选表重复列出
  assert.equal((md.match(/^- \*\*X{1,2} 连接浪\*\*/gm) || []).length, 1, 'X/XX 连接浪身份说明应只在轴③出现一次');
  // slim-wave-tree-report：XX 目标价在价位梯子中各只占一行
  for (const tg of tree.assessment.bounceHyp.xx.targets) {
    const px = t.formatPrice(tg.price, tree.pricePrecision);
    assert.equal(md.split(`| ${px} |`).length - 1, 1, `${px} 在价位梯子中只出现一次`);
  }
  assert.ok(!md.includes('反弹目标（回撤比×参考腿）'), '轴①父级候选表不应再重列目标价梯度');
});

test('金标准：大白话版不再整体复述三轴明细', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  assert.ok(!md.includes('拆成几大段'), '大白话版不应再有"拆成几大段"明细节');
  assert.ok(!md.includes('现在走到哪了'), '大白话版不应再有"现在走到哪了"明细节');
  assert.ok(!md.includes('接下来可能到哪'), '大白话版不应再有"接下来可能到哪"明细节');
});

test('金标准：序列化仍保留排名/当前结构，且新增待验证证据', () => {
  const { tree } = buildGoldenTree();
  const s = t.serializeTree(tree);
  assert.equal(s.patternId, 'zigzag');
  assert.equal(s.verificationStatus,'pending');
  assert.deepEqual(s.points.map(p=>p.price),tree.primary.points.map(p=>p.price));
  assert.equal(s.points[0].price,126296);assert.equal(s.points.at(-1).price,57717.55);
  const rc = t.serializeRankedCounts(tree) || [];
  assert.ok(rc.length >= 4, 'rankedCounts 候选数应不受呈现层改动影响');
  assert.equal(rc[0].framing, 'A');
  const cws = t.serializeCurrentWaveStructures(tree);
  assert.ok(cws && Array.isArray(cws.structures) && cws.structures.length >= 3, 'currentWaveStructures 应不受呈现层改动影响');
});

// ── gate-extending-final-leg-rules（延伸中末腿：终点锚真极值 + 可判定性规则闸门）──
// 金标准 now(63123) 高于全局低点 57717.55 → 逆势回撤中，触发本次改动的两条机制。

test('金标准：框架B主选末腿锚全局极值57717.55、标延伸中，非回撤价 (§2.1)', () => {
  const { tree } = buildGoldenTree();
  const rc = t.serializeRankedCounts(tree) || [];
  const b = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress);
  assert.ok(b, '应有末浪进行中的框架B候选');
  const last = b.legs[b.legs.length - 1];
  assert.equal(Math.round(last.to), 57718, '末腿终点=全局极值57718（不是now回撤价）');
  assert.equal(last.status, '⏳ 延伸中', '末腿状态应为延伸中');
});

test('金标准：书籍勘误后"y须>90%w"已降为指引，任何候选都不再因此计违规/待判；框架B末浪进行中仍保留 (§2.2/2.3)', () => {
  const { tree } = buildGoldenTree();
  const rc = t.serializeRankedCounts(tree) || [];
  // 严格文法后框架B双锯齿因 w 为三锯齿出局，改为全表断言 y 下界不再作为规则出现；
  // 框架B继续保留；边界发散不能因延伸中而豁免。
  const b = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress);
  assert.ok(b, '应保留框架B末浪进行中候选');
  rc.forEach((r) => {
    assert.ok(!(r.deferred || []).some((d) => d.desc.includes('y浪价格须>w浪90%')), 'y须>90%w 已非规则，不应再出现在待判里');
    assert.ok(!(r.violations || []).some((v) => v.desc.includes('y浪价格须>w浪90%')), 'y须>90%w 已非规则，不应再计违规');
  });
});

test('金标准：与末腿终点无关的规则(已完成的y)仍照计违规——闸门不误伤 (§2.2)', () => {
  // 书籍勘误后 y>90%w 已降为指引，golden 行情里不再有"已完成腿的违规"可测，改用构造点位直测闸门：
  // 下跌三锯齿 w:100→60 x:60→90 y:90→70 xx:70→80 z:80→75（进行中）。
  // y(20) < x(30) → 违反 y-gt-x（只涉已完成腿，末点延伸改变不了）→ 必须照计；
  // z(5) < xx(10) → 违反 z 规则（z 继续下探可翻转）→ 应标待判。
  const pat = t.PATTERNS.find((p) => p.id === 'zigzag-triple');
  const manual = pat.build('down');
  const points = [100, 60, 90, 70, 80, 75].map((price, i) => ({ price, index: i * 10, type: i % 2 === 0 ? 'H' : 'L' }));
  const ctx = { points, direction: 'down', candles: [], measures: {} };
  const failed = manual.rules
    .map((r) => ({ r, res: r.test(ctx) }))
    .filter(({ res }) => !res.pass)
    .map(({ r, res }) => ({ id: r.id, desc: r.desc, overshoot: res.overshoot }));
  const failedIds = failed.map((f) => f.id);
  assert.ok(failedIds.includes('zigzag-triple.ratio.y-gt-x'), '构造点位应违反 y-gt-x');
  assert.ok(failedIds.includes('zigzag-triple.ratio.z-vs-xx-y-w'), '构造点位应违反 z 规则');
  const gated = t.applyInProgressRuleGate({ points, finalWaveInProgress:true, direction: 'down', manual, measures: {}, score: { failed, tier1:failed.length, tier2:failed.reduce((n,f)=>n+f.overshoot,0) } }, []);
  const deferredIds = (gated.deferred || []).map((d) => d.id);
  assert.ok(!deferredIds.includes('zigzag-triple.ratio.y-gt-x'), '已完成 y 浪的规则不应被闸门暂缓（照计违规）');
  assert.ok(deferredIds.includes('zigzag-triple.ratio.z-vs-xx-y-w'), '进行中 z 浪的规则应被闸门暂缓（待判）');
});

test('金标准：闸门后框架B候选仍带未完成度惩罚、不顶替框架A主选 (§2.4)', () => {
  const { tree } = buildGoldenTree();
  const rc = t.serializeRankedCounts(tree) || [];
  assert.equal(rc[0].framing, 'A', '主选仍是框架A（已完成候选）');
  const b = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress);
  assert.ok(b, '应保留框架B末浪进行中候选');
  assert.ok(b.score.incompleteness > 0, '即便规则全过仍带未完成度惩罚');
  assert.ok(rc.indexOf(b) > 0, '排在框架A主选之后，不因规则全过顶替主选');
});

// ── mark-extending-leg-character-fork（进行中末腿"两可"性格分叉的保留与标注）──
// 用户 explore 场景：BTC 备选1（双锯齿 w-x-y），y=97964→57718⏳ 的末端子腿 82814→57718
// 被显示为单锯齿（调整），但该子腿两可——驱动/5浪读法同样零违规，只是被 y 位(调整角色)压掉。

test('金标准：框架B末端两可腿标注与当前实际选择的子候选一致 (§2/§4.1)', () => {
  // 收敛规则修复后，末端两可子腿变为78015→57718，仍须保留对侧读法。
  const { tree } = buildGoldenTree();
  const rc = t.serializeRankedCounts(tree) || [];
  const dz = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress && r.altCharacter);
  assert.ok(dz, '应保留框架B末浪进行中候选');
  const alt = dz.altCharacter;
  assert.ok(alt, '末端两可腿应带 altCharacter');
  assert.ok(alt.legFrom.index<alt.legTo.index,'两可子段按时间有序');
  assert.equal(Math.round(alt.legTo.price), 57718, '两可腿终点=57718（与末腿终点重合，是末端子腿）');
  assert.ok(['driving','corrective'].includes(alt.shownCharacter));
  assert.equal(alt.character,alt.shownCharacter==='driving'?'corrective':'driving','对侧性格与当前采用子树相反');
  assert.ok(Array.isArray(alt.points) && alt.points.length >= 4, '对侧读法应带完整点位序列');
  assert.equal(alt.points[0].price,alt.legFrom.price);
  assert.equal(Math.round(alt.points[alt.points.length - 1].price), 57718);
});

test('金标准：altCharacter 标注不改变选中的计数与排名（纯标注，回归金标准快照）(§5)', () => {
  const { tree } = buildGoldenTree();
  const rc = t.serializeRankedCounts(tree) || [];
  // 与既有金标准断言完全一致：主选仍为框架A、顶层结构不变——加标注前后这些不变量应保持一致
  assert.equal(rc[0].framing, 'A', '标注后主选仍是框架A（未被两可标注影响排名）');
  assert.equal(tree.primary.patternId, 'zigzag', '标注不重新引入失效楔形');
  const dz = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress && r.altCharacter);
  assert.equal(dz.score.tier1,tree.primary.score.tier1,'两可标注不抹去既有结构问题');
});

test('金标准：Markdown 报告在备选表格行内联两可提示、表格下方附对侧点位 (inline-extending-leg-fork-in-table §4)', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderRankedCounts(tree);
  const rc = t.serializeRankedCounts(tree) || [];
  const dz = rc.find((r) => r.framing === 'B' && r.finalWaveInProgress && r.altCharacter);
  const alt = dz.altCharacter;
  const shortShown = alt.shownLabel.replace(/（.*?）/, '');
  const shortAlt = alt.label.replace(/（.*?）/, '');
  assert.ok(md.includes(`两可:${shortShown}/${shortAlt}`), '备选表格"腿"列应内联"两可:现取/对侧"短标签后缀');
  assert.ok(!md.includes('对侧点位'), '对侧点位附注默认不进 md（只在 --verbose 下输出）');
  const mdV = t.renderRankedCounts(tree, undefined, [], null, { verbose: true });
  assert.ok(mdV.includes('对侧点位'), '--verbose 下应含表格下方的对侧点位附注行');
  assert.ok(mdV.includes(t.formatPrice(alt.legFrom.price)), '--verbose 下应含当前实际采用的两可腿起点');
  assert.ok(!mdV.includes('对侧读法点位'), '旧的表格外两行式脚注（含"对侧读法点位"）不应再出现在备选表格处');
});

// ── enumerate-current-wave-structures（当前进行浪：枚举所有合规的具体结构）──
// 金标准场景：spanLast=57717.55(L，已确认低点)，之后先反弹到摆动极值66923.95，再回落到
// now=63123.68(prov)。post-spanLast 细枢轴数=13(≥5)，同时满足 T1/T2/T3 三个2腿模板与
// T4 的5腿"末浪"模板的触发门槛，供本节验证枚举、去重、排名与失效点/投影是否都对。

test('金标准：当前进行浪结构表非空，至少含一条看跌(续大势)+一条看多/中继(反弹侧)，各带子计数/当前浪位/投影/失效点', () => {
  const { tree } = buildGoldenTree();
  const cws = tree.currentWaveStructures;
  assert.ok(cws && Array.isArray(cws.structures) && cws.structures.length >= 3, '当前进行浪结构表不应为空');
  const bearish = cws.structures.find((s) => s.tendency === '看跌');
  const bullishOrCont = cws.structures.find((s) => s.tendency === '看多' || s.tendency === '中继');
  assert.ok(bearish, '应至少有一条"看跌"结构（续大势创新低一侧）');
  assert.ok(bullishOrCont, '应至少有一条"看多"或"中继"结构（反弹一侧）');
  [bearish, bullishOrCont].forEach((s) => {
    assert.ok(Array.isArray(s.legs) && s.legs.length, '每条结构应带子计数腿');
    assert.ok(typeof s.currentWave === 'string' && s.currentWave, '每条结构应标当前浪位');
    assert.ok(Array.isArray(s.projection) && s.projection.length, '每条结构应带下一浪投影');
    assert.ok(s.invalidation && Number.isFinite(s.invalidation.price), '每条结构应带失效点');
  });
});

test('金标准：在建型读法"浪②进行中"出现，未走的浪③不计入违规（tier1=0，标待判）(§2.3 在建部分不误判)', () => {
  const { tree } = buildGoldenTree();
  const cws = tree.currentWaveStructures;
  const t2 = cws.structures.find((s) => s.id === 'reverse-impulse-2');
  assert.ok(t2, '应有"新上涨推动·浪②进行中"在建型读法，而非被强行读成已完成结构');
  const leg2 = t2.legs.find((l) => l.name === '②');
  const leg3 = t2.legs.find((l) => l.name === '③');
  assert.equal(leg2.status, '⏳进行中', '②应标进行中');
  assert.equal(leg3.status, '未走', '③尚未走，不应被当成已完成腿');
  assert.equal(leg3.to, null, '未走浪③无终点，规则天然不对它判定');
  // ③未走：只投影、不判定；①（57717→66924）日线上 4 浪入 1 浪区域、也非楔形，是已走腿的真实违规。
  const ev3 = t2.evidence.find((e) => e.legLabel === '③');
  assert.equal(ev3.status, 'pending', '未走的③不应产生任何硬规则违规');
  const ev1 = t2.evidence.find((e) => e.legLabel === '①');
  assert.equal(ev1.status, 'invalid', '已走的①拆不出推动/引导楔形，违规照计');
  assert.equal(t2.tier1, 1, '违规只来自已走的①');
  assert.ok(t2.deferred.some((d) => d.includes('未走')), '未走浪③应标为待判说明，不是被判违规后又清除');
});

test('金标准：细枢轴充足(≥5)时产出 T4"上涨5浪推动·⑤进行中"，label去重不压掉同倾向的T3 (§1.4/1.5/2.1-2.4/5.3)', () => {
  const { tree } = buildGoldenTree();
  const cws = tree.currentWaveStructures;
  const t4 = cws.structures.find((s) => s.id === 'reverse-impulse-5');
  assert.ok(t4, 'spanLast之后细枢轴≥5个时应产出T4"⑤进行中"读法');
  assert.equal(t4.legs.length, 5, '子计数应完整含①②③④(完成)+⑤(进行中)');
  assert.deepEqual(t4.legs.map((l) => l.name), ['①', '②', '③', '④', '⑤']);
  assert.equal(t4.scenarioOnly,true,'⑤模板是条件情景，不冒充已确认结构');
  assert.ok(t4.legs.slice(0,4).every(l=>l.status!=='完成'),'未证明的①②③④不能宣告完成');
  assert.equal(t4.evidence.length,5,'每条假设腿都有引擎证据或待判原因');
  assert.equal(t4.verificationStatus,t4.tier1>0?'invalid':'pending','情景状态与可判价格/角色违规同步');
  assert.equal(t4.completionStatus,t4.tier1>0?'invalidated':'forming');
  assert.equal(t4.legs[4].status, '⏳进行中', '⑤应标进行中');
  // 失效点=p4（④底），不随每根新K线漂移——直接等于④腿的终点
  assert.equal(Math.round(t4.invalidation.price), Math.round(t4.legs[3].to), '失效点应锚定在p4（④底）');
  assert.ok(t4.projection.every((p) => p.price > t4.invalidation.price), '⑤目标投影应在p4上方（顺revDir延伸）');
  assert.equal(t4.tendency, '看多', 'BTC此段spanLast为确认低点，T4应为看多(末浪)读法');
  // label去重生效：T3"浪②进行中"与T4"⑤进行中"同为"看多"倾向、外层身份不同，都应保留
  const t3 = cws.structures.find((s) => s.id === 'reverse-impulse-2');
  assert.ok(t3, 'T3"浪②进行中"不应因倾向去重被同倾向的T4压掉（label去重）');
  assert.notEqual(t3.label, t4.label, 'T3/T4 label（外层身份）应不同——新起步 vs 末浪');
});

test('金标准：Markdown 报告含"当前进行浪：可能的具体结构"新节，_tree.json 平级挂 currentWaveStructures (§3.1-3.3)', () => {
  const { tree } = buildGoldenTree();
  const md = t.renderMarkdownReport({ product: 'BTC-USD', timeframe: '1d', startUtc: new Date().toISOString(), endUtc: new Date().toISOString(), generatedAtUtc: new Date().toISOString(), source: 'fixture', sampleCount: 314 }, tree);
  assert.ok(md.includes('当前进行浪：可能的具体结构'), '报告应含新节标题（现归入轴②）');
  assert.ok(md.includes('上涨5浪推动·⑤进行中'), '报告新节应列出T4读法');
  const s = t.serializeTree(tree);
  assert.ok(s, 'serializeTree 应返回顶层节点');
  // currentWaveStructures 是与 tree 平级的字段（非 serializeTree 的一部分），单独校验其存在
  assert.ok(tree.currentWaveStructures && Array.isArray(tree.currentWaveStructures.structures), 'tree.currentWaveStructures 应平级挂出、结构非空');
});

// enforce-strict-wave-grammar：真实案例整树不变量——凡子腿形态不在该位置允许集合内，父级必须已计文法违规
test('金标准：树中不存在未计违规的嵌套联合形 / 错位楔形', () => {
  const { tree } = buildGoldenTree();
  const bad = [];
  const seen = new Set();
  function walk(cand) {
    if (!cand || seen.has(cand)) return;
    seen.add(cand);
    const pid = cand.patternId;
    assert.notEqual(pid, 'diagonal', '不得再出现 diagonal');
    const pat = t.PATTERNS.find((p) => p.id === pid);
    (cand.children || []).forEach((child, i) => {
      if (!child || child.isLeaf || !child.primary) return;
      const cid = child.primary.patternId;
      const roles = [pat.childRoles, ...(pat.childRolesAlt || [])].map((rs) => rs[i]);
      const allowed = roles.some((r) => t.roleAllows(r, cid));
      if (!allowed && !(cand.score && cand.score.grammarViolations > 0)) {
        bad.push(`${cid} 位于 ${pid} 第${i + 1}腿（须 ${roles.join('/')}）却未计违规`);
      }
      [child.primary, ...(child.alternates || [])].forEach(walk);
    });
  }
  [tree.primary, ...(tree.alternates || [])].forEach(walk);
  assert.deepEqual(bad, []);
});
