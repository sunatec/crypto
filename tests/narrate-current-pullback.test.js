'use strict';

// narrate-current-pullback：当前高点回撤叙述的单元/集成测试。
// 纯计算部分离线可测；async 下钻用注入的 fetchFn 桩，不联网。
// 关键回归：Z 浪主目标落在 Z=W=Y 等长带、含 0.236 破位档（BTC 实盘 74758 案例）。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  tfStepDown,
  splitPullbackAtLow,
  maxInternalRetrace,
  classifyPullbackDegree,
  zwaveProjection,
  readCombination,
  drillPullback,
  enrichCurrentPullback,
  renderPullbackNarrative,
  renderPullbackPlain,
  finalizePullbackAftermath,
} = require('../analyze-wave-tree.js');

// 合成枢轴：{price,type,index,timestamp}
function pv(price, type, index) {
  return { price, type, index, timestamp: 1700000000 + index * 3600 };
}

test('tfStepDown：粗→细逐级降，末级返回 null', () => {
  assert.equal(tfStepDown('1d'), '4h');
  assert.equal(tfStepDown('4h'), '1h');
  assert.equal(tfStepDown('1h'), '5m');
  assert.equal(tfStepDown('5m'), null);
  assert.equal(tfStepDown('unknown'), null);
});

// 前段上涨：100 → 130(1) → 118(2，回撤12) → 160(3) → 150(4，回撤10) → 175(5)
const RALLY = [pv(100, 'L', 0), pv(130, 'H', 1), pv(118, 'L', 2), pv(160, 'H', 3), pv(150, 'L', 4), pv(175, 'H', 5)];

test('maxInternalRetrace：取段内已创极值到之后反向极值的最大一次回撤', () => {
  assert.deepEqual(maxInternalRetrace(RALLY, true), { depth: 12, from: 130, to: 118, fromTs: RALLY[1].timestamp, toTs: RALLY[2].timestamp });
  // 次级反弹未创新高时，回撤仍从此前最高点量起
  const nested = [pv(100, 'L', 0), pv(130, 'H', 1), pv(120, 'L', 2), pv(125, 'H', 3), pv(112, 'L', 4), pv(170, 'H', 5)];
  assert.deepEqual(maxInternalRetrace(nested, true), { depth: 18, from: 130, to: 112, fromTs: nested[1].timestamp, toTs: nested[4].timestamp });
  assert.equal(maxInternalRetrace(RALLY.slice(0, 2), true), null);
});

test('§3.3：回撤超过前段上涨内部任何一次回撤 → 高一级', () => {
  const r = classifyPullbackDegree(RALLY, true, 162); // 175→162，幅13 > 12
  assert.equal(r.level, '高一级');
  assert.equal(r.exceeds, true);
  assert.equal(r.depth, 13);
});

test('§3.3：未超过前段内部最大回撤 → 仍可能是子浪调整（等于不算超过）', () => {
  assert.equal(classifyPullbackDegree(RALLY, true, 163).level, '子浪级'); // 幅12 = 最大内部回撤
  assert.equal(classifyPullbackDegree(RALLY, true, 170).exceeds, false);
});

test('§3.3：前段无内部回撤或数据不足时级别待定', () => {
  assert.equal(classifyPullbackDegree([pv(100, 'L', 0), pv(150, 'H', 1)], true, 120).level, '级别待定');
  assert.equal(classifyPullbackDegree(null, true, 120).level, '级别待定');
});

test('§3.3：下跌段之后的反弹同样适用', () => {
  const drop = [pv(200, 'H', 0), pv(170, 'L', 1), pv(185, 'H', 2), pv(140, 'L', 3)];
  assert.equal(classifyPullbackDegree(drop, false, 160).level, '高一级'); // 反弹20 > 15
  assert.equal(classifyPullbackDegree(drop, false, 150).level, '子浪级');
});

test('§3.3 叙述：写明比较对象与结论', () => {
  const text = renderPullbackNarrative({ level: classifyPullbackDegree(RALLY, true, 162), structureLine: 162, subDegree: null, combinationReading: null, zwaveTargets: null }, 2);
  assert.match(text, /内部最大一次回撤为 130（2023-11-14）→118（2023-11-15），幅 12/);
  assert.match(text, /已超过前段上涨内部任何一次回撤/);
  assert.match(text, /书§3\.3/);
  const sub = renderPullbackNarrative({ level: classifyPullbackDegree(RALLY, true, 170), structureLine: 170, subDegree: null, combinationReading: null, zwaveTargets: null }, 2);
  assert.match(sub, /内部的子浪调整/);
});

test('splitPullbackAtLow：剥出摆动极值/真低点/反弹极值与两截', () => {
  // 高点 79500 → 真低点 75538 → 反弹 78055（当前）
  const fine = [
    pv(79500, 'H', 0), pv(76202, 'L', 1), pv(78828, 'H', 2),
    pv(75538, 'L', 3), pv(78055, 'H', 4),
  ];
  const s = splitPullbackAtLow(fine, true);
  assert.equal(s.swingExtreme.price, 79500);
  assert.equal(s.trueLow.price, 75538);
  assert.equal(s.bounceExtreme.price, 78055);
  assert.equal(s.completed[s.completed.length - 1].price, 75538); // 完成段收在真低点
  assert.equal(s.completed[0].price, 79500);
  assert.equal(s.inProgress[0].price, 75538); // 进行中段从真低点起
});

test('BTC XX 173%：反弹极值取真低点之后的高点，不取随后回落边缘或之前的高点', () => {
  const prices = [87397, 82708.96, 85250, 82510.37, 87249.05, 84425.07];
  const fine = prices.map((p, i) => pv(p, i % 2 ? 'L' : 'H', i));
  const split = splitPullbackAtLow(fine, true);
  assert.equal(split.trueLow, fine[3]);
  assert.equal(split.bounceExtreme, fine[4]);
  assert.ok(split.bounceExtreme.timestamp > split.trueLow.timestamp);
  const combo = readCombination({ patternId: 'sideways-double', points: split.completed }, split.trueLow, split.bounceExtreme);
  assert.equal(Math.round(combo.xxRetracePct * 100), 173);
  assert.equal(combo.legs.XX.from, 82510.37);
  assert.equal(combo.legs.XX.to, 87249.05);
});

test('readCombination：联合形 W/X/Y 逐腿 + XX 对 Y 回撤%', () => {
  const comboCand = {
    patternId: 'sideways-double',
    points: [pv(79500, 'H', 0), pv(76202, 'L', 1), pv(78828, 'H', 2), pv(75538, 'L', 3)],
  };
  const combo = readCombination(comboCand, pv(75538, 'L', 3), pv(78055, 'H', 4));
  assert.deepEqual([combo.legs.W.from, combo.legs.W.to], [79500, 76202]);
  assert.deepEqual([combo.legs.Y.from, combo.legs.Y.to], [78828, 75538]);
  assert.deepEqual([combo.legs.XX.from, combo.legs.XX.to], [75538, 78055]);
  assert.equal(combo.legs.Z.pending, true);
  // XX 幅=2517.25，Y 幅=3290.25 → 76.5%
  assert.ok(Math.abs(combo.xxRetracePct - (78055 - 75538) / (78828 - 75538)) < 1e-9);
  assert.ok(combo.xxRetracePct >= 0.7); // 满足连接浪门槛
});

test('zwaveProjection：主目标 = Z=W=Y 等长带，含 0.236 破位档（锁 74758 案例）', () => {
  const wAmp = 79500 - 76202.06; // 3297.94
  const yAmp = 78828.37 - 75538.12; // 3290.25
  const z = zwaveProjection(wAmp, yAmp, 75538.12, 78055.25);
  const m = z.breakPath.main;
  assert.equal(z.trigger, 75538.12);
  // 等长带含 74758；0.236 破位档 ≈ 74761.6
  assert.ok(m.low <= 74758 && m.high >= 74757, `等长带应含74758，实际 ${m.low}-${m.high}`);
  assert.ok(Math.abs(m.breakFib0236 - (75538.12 - 0.236 * yAmp)) < 1e-6);
  assert.ok(Math.abs(m.breakFib0236 - 74761.6) < 1);
  assert.equal(z.breakPath.aftermath, 'Z 浪走完后转向上涨');
  assert.ok(z.trianglePath); // 三角路径存在
  assert.equal(zwaveProjection(1, 0, 100, 110), null); // yAmp<=0 降级
});

test('renderPullbackNarrative：无子结构时形态待明、无警戒线措辞', () => {
  const txt = renderPullbackNarrative({
    level: { level: '级别待定', exceeds: null, depth: NaN },
    structureLine: 75538,
    subDegree: null, combinationReading: null, zwaveTargets: null,
  });
  assert.match(txt, /级别待定/);
  assert.match(txt, /形态待明/);
  assert.match(txt, /守住结构线 \*\*75538\*\*/);
  assert.doesNotMatch(txt, /警惕|警戒/); // 警戒线已砍
});

// ---- async：下钻 + 编排（注入 fetchFn 桩，不联网）----

// 构造一段有清晰 高→低→反弹 的 1h 蜡烛（fetchCandles 返回形状），供 detectPivots 拆出 ≥4 枢轴
function stub1hCandles() {
  const path = [
    79500, 79000, 78200, 77000, 76202, 77200, 78300, 78828, 78000,
    77000, 76471, 75900, 75538, 76200, 77100, 78055, 77600, 78016,
  ];
  return path.map((p, i) => ({
    timestamp: 1700000000 + i * 3600,
    low: p - 60, high: p + 60, open: p, close: p, volume: 100,
  }));
}

test('drillPullback：自适应步降到子级别并拿到 ≥4 枢轴（注入 fetchFn）', async () => {
  const fetchStub = async () => stub1hCandles();
  const window = { fromTs: 1700000000, toTs: 1700000000 + 17 * 3600 };
  const out = await drillPullback('X-USD', '4h', window, fetchStub); // 4h→1h
  assert.ok(out, '应返回子级别数据');
  assert.equal(out.tfKey, '1h');
  assert.ok(out.fine.length >= 4, `子级别枢轴应 ≥4，实际 ${out.fine.length}`);
});

test('enrichCurrentPullback：structUp=false（下跌途中反弹）不产叙述', async () => {
  const tree = {
    inProgressStruct: {
      structUp: false,
      swingExtreme: pv(60000, 'L', 0),
      pullback: { from: pv(60000, 'L', 0), to: pv(63000, 'H', 5), currentLegDir: 'up' },
    },
  };
  const res = await enrichCurrentPullback(tree, { product: 'X-USD', mainTf: '1d', finePivots: [], candles: [] }, async () => []);
  assert.equal(res, null);
  assert.equal(tree.inProgressStruct.pullback.narrative, undefined);
});

test('enrichCurrentPullback：高点回撤经下钻产出 subDegree/structureLine（注入 fetchFn）', async () => {
  const swingHigh = pv(79500, 'H', 10);
  const edge = pv(78016, 'H', 27);
  // 主级别 finePivots 只有 高→低→反弹 3 点（拆不出，触发下钻）；带若干历史 H→L 供定级
  const finePivots = [
    pv(57717, 'L', 0), pv(66924, 'H', 4), pv(62210, 'L', 8),
    swingHigh, pv(75538, 'L', 12), edge,
  ];
  const tree = {
    inProgressStruct: {
      structUp: true,
      swingExtreme: swingHigh,
      pullback: { from: swingHigh, to: edge, currentLegDir: 'down' },
    },
  };
  const fetchStub = async () => stub1hCandles().map((c) => ({ ...c, timestamp: c.timestamp + 10 * 3600 }));
  const res = await enrichCurrentPullback(
    tree, { product: 'X-USD', mainTf: '1d', finePivots, candles: [] }, fetchStub,
  );
  assert.ok(res, '应产出叙述');
  assert.ok(res.subDegree && res.subDegree.drilled, '应标记已下钻');
  assert.equal(res.subDegree.tf, '4h');
  assert.ok(Number.isFinite(res.structureLine));
  assert.equal(res.structureLow.price, res.structureLine);
  assert.equal(res.structureLow.tf, '4h');
  assert.match(res.text, /2023-11-15 \d\d:\d\d UTC/);
  assert.ok(res.level && res.level.level, '应给出级别');
  assert.ok(typeof res.text === 'string' && res.text.includes('进行腿细化') && res.text.includes('回撤目标位'));
  assert.deepEqual(res.axis2Roles, [], '无轴②结构时身份为空');
  // 挂到 pullback 上，供序列化/渲染读取
  assert.equal(tree.inProgressStruct.pullback.narrative, res);
});

test('enrichCurrentPullback：未形成枢轴的新低更新结构线、形态和回撤幅度', async () => {
  const finePivots = [...RALLY, pv(155, 'L', 6), pv(165, 'H', 7), pv(140, 'L', 8), pv(143, 'H', 9)];
  const swingExtreme = RALLY.at(-1);
  const edge = pv(133, 'L', 10);
  const candles = [...finePivots, edge].map((p) => ({
    timestamp: p.timestamp, open: p.price, high: p.price, low: p.price, close: p.price,
  }));
  const tree = { inProgressStruct: {
    structUp: true, swingExtreme, rallyStart: RALLY[0],
    pullback: { from: swingExtreme, to: finePivots.at(-1), fibTargets: [] },
  } };
  const nr = await enrichCurrentPullback(tree, { mainTf: '1d', finePivots, candles }, async () => {
    assert.fail('日线枢轴足够，无需下钻');
  });

  assert.deepEqual(nr.structureLow, { price: 133, timestamp: edge.timestamp, tf: '1d' });
  assert.equal(nr.structureLine, 133);
  assert.equal(nr.level.depth, 42);
  assert.match(nr.text, /回撤至结构低点 \*\*133\*\*/);
  assert.ok(nr.subDegree.rankedPatterns.length > 0);
  assert.ok(nr.subDegree.rankedPatterns.every((p) => p.points.at(-1).price === 133));
  assert.equal(nr.higherDegree.bounce.price, 133, '此前反弹高点不能计入新低之后的反弹');
  assert.equal(nr.zwaveTargets, null, '新低之后尚无反弹枢轴，不能从新低投影 (z) 浪');
  assert.match(nr.text, /本级别尚无反弹枢轴/);
  assert.equal(finePivots.at(-1).price, 143, '主树的枢轴序列保持原样');
});

test('zwaveProjection：破位路径各档在 trigger 之下且逐档加深；trigger 之上的等长位单列（BTC 82510 案例）', () => {
  const z = zwaveProjection(87397 - 82708.96, 85250 - 82510.37, 82510.37, 85613.72);
  const { main, extension, extreme } = z.breakPath;
  assert.ok(main.high < z.trigger, '主目标须在 Y 低之下');
  assert.deepEqual(main.aboveTrigger.map((e) => e.label), ['Z=Y 等长'], '82874 在 82510 之上，单列不入破位路径');
  const ladder = [main.low, ...extension.map((e) => e.price), ...extreme.map((e) => e.price)];
  ladder.forEach((v, i) => { if (i) assert.ok(v < ladder[i - 1], `第 ${i} 档 ${v} 须深于上一档 ${ladder[i - 1]}`); });
  assert.ok(!extension.some((e) => e.price > main.low), '延伸不得比主目标浅（旧版 82128.91 浅于 80925.68）');
});

test('Z 浪叙述：等长位都在 trigger 之上时主目标只写破位档，不再标 Z=W=Y 等长', () => {
  const t = (hi) => renderPullbackNarrative({ level: { kind: 'minor', depthPct: 5, medianPct: 5 }, structureLine: 82510.37,
    zwaveTargets: zwaveProjection(87397 - 82708.96, 85250 - 82510.37, 82510.37, hi), combinationReading: null, subDegree: null }, 2)
    .split('\n').find((l) => l.includes('(z) 浪两条路'));
  const both = t(87249.43);
  assert.match(both, /主目标为破位档 \*\*81863\.82\*\*/);
  assert.doesNotMatch(both, /\(z\)=\(w\)=\(y\) 等长/);
  assert.match(t(85613.72), /主目标 \*\*80925\.68\*\* 一带（\(z\)=\(w\) 等长/);
});

const datedPivot = (price, type, date, index) => ({ price, type, timestamp: Date.parse(date) / 1000, index });
const BTC_RALLY = [
  datedPivot(57717.55, 'L', '2026-06-22', 0),
  datedPivot(82283, 'H', '2026-09-03', 1),
  datedPivot(74887.5, 'L', '2026-09-15', 2),
  datedPivot(87397, 'H', '2026-09-21', 3),
];
function btcNarrative(low = 82510.37, tf = '1d') {
  const level = classifyPullbackDegree(BTC_RALLY, true, low);
  return {
    tf: '1d', level, upgradeLine: level.upgradeLine,
    structureLine: low, structureLow: { price: low, timestamp: Date.parse('2026-09-28T14:00:00Z') / 1000, tf },
    subDegree: null, combinationReading: null,
    zwaveTargets: zwaveProjection(87397 - 82708.96, 85250 - 82510.37, 82510.37, 87249.05, level.upgradeLine),
  };
}

test('锚点：价与日期齐备、幅度和比较比例自洽、日线日期无时分', () => {
  const nr = btcNarrative();
  const text = renderPullbackNarrative(nr, 2);
  const first = text.split('\n').find((l) => l.startsWith('**级别**'));
  for (const [price, date] of [[87397, '2026-09-21'], [82510.37, '2026-09-28'], [57717.55, '2026-06-22'], [82283, '2026-09-03'], [74887.5, '2026-09-15']]) {
    assert.match(first, new RegExp(String(price).replace('.', '\\.') + '(?:\\*\\*)?（' + date + '）'));
  }
  assert.match(first, /幅 \*\*4886\.63\*\*/);
  assert.match(first, /本次约为其 66\.1%/);
  assert.doesNotMatch(first, /UTC|日期待定|undefined|NaN/);
  assert.deepEqual(nr.level.extreme, { price: 87397, timestamp: BTC_RALLY[3].timestamp });
  assert.deepEqual(nr.level.rallyStart, { price: 57717.55, timestamp: BTC_RALLY[0].timestamp });
  assert.equal(nr.level.maxInternal.fromTs, BTC_RALLY[1].timestamp);
  assert.equal(nr.level.maxInternal.toTs, BTC_RALLY[2].timestamp);
});

test('下钻锚点：只有子级别结构低点写时分和 UTC', () => {
  const text = renderPullbackNarrative(btcNarrative(82510.37, '4h'), 2);
  assert.match(text, /82510\.37\*\*（2026-09-28 14:00 UTC）/);
  assert.match(text, /87397\*\*（2026-09-21）/);
  assert.match(text, /82283（2026-09-03）/);
});

test('升级线：子浪级单列在续涨条件之后，等于内部最大幅度仍为子浪级', () => {
  for (const low of [82510.37, 80001.5]) {
    const nr = btcNarrative(low);
    const text = renderPullbackNarrative(nr, 2);
    assert.equal(nr.level.exceeds, false);
    assert.equal(nr.upgradeLine, 80001.5);
    assert.ok(text.indexOf('**级别升级线**') > text.indexOf('**续涨条件**'));
    assert.match(text, /跌破 \*\*80001\.5\*\*（=87397−7395\.5）/);
    assert.doesNotMatch(text, /警惕|警戒|注意风险/);
  }
});

test('升级线：已超过时第一段注明跌破，Z 直接使用升级结局', () => {
  const nr = finalizePullbackAftermath(btcNarrative(79000), 2);
  const text = renderPullbackNarrative(nr, 2);
  assert.equal(nr.level.exceeds, true);
  assert.match(text.split('\n').find((l) => l.startsWith('**级别**')), /已跌破升级线 80001\.5/);
  assert.doesNotMatch(text, /\*\*级别升级线\*\*|上方走完，仍属前段上涨内部/);
  assert.match(text, /已跌破升级线 80001\.5：前段上涨视为已走完；轴②暂无存活情景，去向待定/);
  assert.match(nr.zwaveTargets.breakPath.aftermath, /已跌破升级线/);
});

test('无可比回撤：JSON 无升级线，Z 仍沿用原转涨结论', () => {
  const level = classifyPullbackDegree([BTC_RALLY[0], BTC_RALLY[3]], true, 82510.37);
  const nr = { tf: '1d', level, structureLine: 82510.37, zwaveTargets: zwaveProjection(4688.04, 2739.63, 82510.37, 87249.05) };
  const text = renderPullbackNarrative(nr, 2);
  assert.equal(level.exceeds, null);
  assert.equal(Object.hasOwn(level, 'upgradeLine'), false);
  assert.equal(Object.hasOwn(nr, 'afterUpgrade'), false);
  assert.doesNotMatch(JSON.stringify(nr), /upgradeLine/);
  assert.doesNotMatch(text, /升级线|警惕|警戒|NaN|undefined/);
  assert.match(text, /两路 \*\*\(z\) 浪走完即 ⏳\(进行中\)腿走完\*\*，之后按轴②：轴②暂无存活情景，去向待定/);
});

test('下跌方向：升级线为低点加内部最大反弹，保留反弹起止时间', () => {
  const drop = [pv(200, 'H', 0), pv(170, 'L', 1), pv(185, 'H', 2), pv(140, 'L', 3)];
  const level = classifyPullbackDegree(drop, false, 160);
  assert.equal(level.upgradeLine, 155);
  assert.equal(level.extreme.price, 140);
  assert.deepEqual(level.maxInternal, { depth: 15, from: 170, to: 185, fromTs: drop[1].timestamp, toTs: drop[2].timestamp });
});

test('Z 档：主/破位/延伸/极端与 trigger 上方等长位各有升级线标记，正文逐价标注', () => {
  const nr = btcNarrative();
  const text = renderPullbackNarrative(nr, 2);
  const { main, extension, extreme } = nr.zwaveTargets.breakPath;
  assert.equal(main.belowUpgradeLine, false);
  assert.equal(main.breakFib0236BelowUpgradeLine, false);
  assert.ok(extension.every(e => e.belowUpgradeLine === false));
  assert.ok(extreme.every(e => e.belowUpgradeLine === true));
  assert.ok(main.aboveTrigger.every(e => e.belowUpgradeLine === false));
  assert.match(text, /79770\.74（低于升级线 80001\.5）/);
  const crossing = zwaveProjection(20, 10, 100, 105, 90);
  assert.equal(crossing.breakPath.main.lowBelowUpgradeLine, true);
  assert.equal(crossing.breakPath.main.highBelowUpgradeLine, false);
  assert.equal(crossing.breakPath.main.breakFib0236BelowUpgradeLine, false);
  const allBelow = zwaveProjection(20, 10, 100, 105, 101);
  assert.equal(allBelow.breakPath.main.breakFib0236BelowUpgradeLine, true);
  assert.equal(zwaveProjection(20, 10, 100, 105, 85).breakPath.main.lowBelowUpgradeLine, false); // 相等未跌破
});

// 去向取自轴②存活情景（pullback-anchored-to-axis2）：不再读轴③身份研判
const axis2Role = (rank, label, legName, projection) => ({ rank, label, legCn: '浪②', refCn: '浪①', next: { legName, projection }, refs: [], forms: { text: '', conflict: null } });
const BTC_ROLES = [axis2Role(1, '新上涨推动·浪②进行中(转势)', '浪③', [108816.22, 127106.23]), axis2Role(2, 'X连接浪/B·中继(先上后跌)', 'c 腿', [97510.75, 108816.22])];

test('跌破结局：去向逐条列出轴②存活情景的下一腿', () => {
  const nr = finalizePullbackAftermath({ ...btcNarrative(), axis2Roles: BTC_ROLES }, 2);
  const text = renderPullbackNarrative(nr, 2);
  assert.equal(nr.afterUpgrade.basis, 'axis2');
  assert.match(text, /#1 新上涨推动·浪②进行中\(转势\) → 浪③ 108816\.22 \/ 127106\.23；#2 X连接浪\/B·中继\(先上后跌\) → c 腿 97510\.75 \/ 108816\.22/);
  assert.match(text, /在升级线 80001\.5 上方走完/);
  assert.match(text, /跌破升级线 80001\.5 则前段上涨视为已走完/);
  assert.doesNotMatch(text, /按轴③主选|警惕|警戒|注意风险/);
  assert.equal(nr.zwaveTargets.breakPath.aftermath, nr.zwaveTargets.trianglePath.aftermath);
});

test('轴②无存活情景：通用回退，不引用轴③身份', () => {
  for (const roles of [undefined, []]) {
    const nr = finalizePullbackAftermath({ ...btcNarrative(), axis2Roles: roles }, 2);
    const text = renderPullbackNarrative(nr, 2);
    assert.equal(nr.afterUpgrade.basis, 'generic');
    assert.match(text, /前段上涨视为已走完；轴②暂无存活情景，去向待定/);
    assert.match(text, /身份对照\*\*：轴②暂无存活情景，身份待定/);
    assert.doesNotMatch(text, /按轴③主选（/);
  }
});

test('Z 结局始终分叉：即使列出的所有目标均在升级线上方，跌破路径仍向下无界', () => {
  const nr = btcNarrative();
  nr.zwaveTargets = zwaveProjection(10, 10, 82510.37, 82515, nr.upgradeLine);
  assert.ok(nr.zwaveTargets.breakPath.extreme.every(e => e.price > nr.upgradeLine));
  assert.match(renderPullbackNarrative(nr, 2), /跌破升级线 80001\.5 则前段上涨视为已走完/);
});

test('渲染只读：轴②身份变化后重渲文字随之更新，JSON 结局须经 finalize 才更新', () => {
  const nr = finalizePullbackAftermath({ ...btcNarrative(), axis2Roles: BTC_ROLES }, 2);
  const before = JSON.stringify(nr);
  renderPullbackNarrative(nr, 2);
  assert.equal(JSON.stringify(nr), before, '渲染不得改写 narrative');
  nr.axis2Roles = BTC_ROLES.slice(1).map((r) => ({ ...r, rank: 1 }));
  const text = renderPullbackNarrative(nr, 2);
  assert.match(text, /#1 X连接浪\/B·中继\(先上后跌\) → c 腿/);
  assert.doesNotMatch(text, /→ 浪③/);
  assert.match(nr.zwaveTargets.breakPath.aftermath, /→ 浪③/, '未 finalize 前 JSON 保持上次数据层结果');
  finalizePullbackAftermath(nr, 2);
  assert.match(nr.zwaveTargets.breakPath.aftermath, /#1 X连接浪\/B·中继\(先上后跌\) → c 腿 97510\.75/);
  assert.doesNotMatch(nr.zwaveTargets.breakPath.aftermath, /→ 浪③/);
});

test('enrichCurrentPullback：下钻窗口覆盖到 endTs / 日线末尾，不截断当天盘中新低（BTC 51100.24→47505.4）', async () => {
  const day0 = Date.parse('2026-12-09T00:00:00Z') / 1000;
  const day1 = Date.parse('2026-12-10T00:00:00Z') / 1000;
  const endTs = Date.parse('2026-12-10T10:47:40Z') / 1000;
  const swingHigh = { price: 51100.24, type: 'H', index: 2, timestamp: day0 };
  const trueLowMain = { price: 47505.4, type: 'L', index: 3, timestamp: day1 };
  const finePivots = [
    { price: 40832.87, type: 'L', index: 0, timestamp: day0 - 4 * 86400 },
    { price: 46000, type: 'H', index: 1, timestamp: day0 - 2 * 86400 },
    swingHigh,
    trueLowMain,
  ];
  // 2026-12-09 00:00 UTC ~ 2026-12-10 10:00 UTC 共 35 根 1h K 线：第19根低点 49123，第33根(12-10 09:00 UTC)新低 47505.4
  const prices = [
    50800, 50700, 50900, 51100.24, 50600, 50400, 50300, 50200, 50100, 50000,
    49900, 49800, 49700, 49600, 49500, 49400, 49300, 49200, 49180, 49123,
    49500, 49900, 50300, 50642.12, 50100, 49600, 49200, 48886, 48600, 48300,
    48100, 47900, 47700, 47505.4, 47847.32,
  ];
  const hourly = prices.map((p, i) => ({
    timestamp: day0 + i * 3600,
    open: p,
    high: p === 51100.24 ? 51100.24 : p + 10,
    low: (p === 49123 || p === 47505.4) ? p : p - 10,
    close: p,
    volume: 100,
  }));
  const fetchStub = async (_prod, gran, start, end) => {
    const s = Math.floor(start.getTime() / 1000);
    const e = Math.floor(end.getTime() / 1000);
    // 4h 下钻不够 4 枢轴，自动落到 1h
    return gran === 3600 ? hourly.filter((c) => c.timestamp >= s && c.timestamp <= e) : [];
  };

  for (const ctxExtra of [{ endTs }, {}]) {
    const tree = {
      pricePrecision: 2,
      inProgressStruct: {
        structUp: true,
        swingExtreme: swingHigh,
        invalidation: 40832.87,
        pullback: { from: swingHigh, to: trueLowMain, currentLegDir: 'down' },
      },
    };
    const res = await enrichCurrentPullback(
      tree,
      { product: 'BTC-USD', mainTf: '1d', finePivots, candles: [], ...ctxExtra },
      fetchStub,
    );
    assert.ok(res, '应产出叙述');
    assert.equal(res.structureLine, 47505.4, '不应截断在 12-09 晚上的 49123');
    assert.equal(res.structureLow.price, 47505.4);
    assert.match(renderPullbackPlain(res, 2), /## 这段回调走完了吗（51100\.24 → 47505\.4）/);
  }
});
