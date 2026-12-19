'use strict';

// slim-wave-tree-report：价位梯子、轴②已排除折叠、轴①同点位备选合并、调试信息只进 JSON / --verbose、
// 免责声明一次、简报顺延下一档。

const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree.js');

// BTC-USD 1h 2026-11-04 样例的最小树：W=78878.01→75736.38（末腿起点 77886.86），反弹高点 78164，现价 78462
function btc1hMiniTree() {
  const pts = [78878.01, 77886.86, 75736.38].map((price, i) => ({ price, index: i }));
  const h = E.bounceHypotheses(pts, null, 78164);
  const fibTargets = [0.382, 0.5, 0.618].map((m) => ({ mult: m, price: 78164 - (78164 - 75736.38) * m }));
  return {
    pricePrecision: 2,
    assessment: { bounceHyp: h, invalidation: 75736.38, structDir: 'down', nearTerm: null },
    inProgressStruct: { structUp: true, swingExtreme: { price: 78164, type: 'H' }, invalidation: 75736.38,
      pullback: { fibTargets, to: { price: 77748.09, type: 'L' } } },
  };
}
const META = { lastClose: 78462, rangeHigh: 78878.01, rangeLow: 75736.38 };

test('价位梯子：窗口高点即 X 上限、现价档写回撤 W 比例、降序且同价只一行', () => {
  const lv = E.collectPriceLevels(btc1hMiniTree(), META);
  const top = lv.find((l) => l.price === 78878.01);
  assert.ok(top.tags.some((t) => /^X 上限/.test(t)), 'X 上限');
  assert.ok(top.tags.includes('窗口最高'));
  const now = lv.find((l) => l.now);
  assert.equal(now.price, 78462);
  assert.match(now.tags[0], /反弹已收复整段 W 跌幅的 87%/);
  for (let i = 1; i < lv.length; i += 1) assert.ok(lv[i - 1].price > lv[i].price, '严格降序');
  assert.equal(new Set(lv.map((l) => l.price)).size, lv.length, '同一价位只一行');
  // 0.03% 内合并：大级别 B 浪反弹 61.8% 与 X 浪反弹 61.8% 同为 77677.91 → 一档两个含义
  const shared = lv.find((l) => Math.abs(l.price - 77677.91) < 0.01);
  assert.ok(shared.tags.includes('大级别 X 浪反弹 61.8%') && shared.tags.includes('大级别 B 浪反弹 61.8%'));
  assert.ok(lv.some((l) => l.tags.includes('大级别 B 浪反弹 70%（平台门槛）')));
  assert.ok(lv.some((l) => l.tags.includes('短线回调支撑（回吐 75736.38→78164 的 38.2%）')));
  // 短线回调支撑（回吐 75736.38→78164 的 38.2%，77236.65）不被大级别 B 浪反弹 50%（77307.2）吞掉
  assert.ok(lv.some((l) => Math.abs(l.price - 77236.65) < 0.01));
});

test('轴③：回撤梯度只在价位梯子出现一次，续行浪名为 Y，时间窗一次', () => {
  const tree = btc1hMiniTree();
  tree.assessment.fibTimeWindows = [{ ts: 1793790000, count: 6 }];
  const md = E.renderAxis3(tree, 2, META);
  assert.equal(md.split('| 77236.65 |').length - 1, 1);
  assert.doesNotMatch(md, /0\.382×→/);
  assert.match(md, /Y 浪（X 之后）/);
  assert.doesNotMatch(md, /Z 浪/);
  assert.equal(md.split('可能的转折时间窗').length - 1, 1);
  assert.doesNotMatch(md, /## 回撤目标位|## 通道参考|近端看/);
});

let golden;
function goldenTree() {
  if (!golden) {
    const candles = require('./fixtures/btc-usd-1d-golden.json').map((c, i) => ({ ...c, index: i }));
    golden = E.buildCountTree(E.anchorBoundaryExtremes(candles, E.detectPivots(candles, 1, {})), candles, { maxDepth: 5, beamK: 4 });
  }
  return golden;
}
const GMETA = { product: 'BTC-USD', timeframe: '1d', startUtc: '2025-10-05T00:00:00Z', endUtc: '2026-10-03T00:00:00Z',
  generatedAtUtc: '2026-10-04T00:00:00Z', sampleCount: 314, rangeHigh: 126296, rangeLow: 57717.55 };

test('轴①备选：框架与各腿点位相同的备选只占一行', () => {
  const md = E.renderMarkdownReport(GMETA, goldenTree());
  const sec = md.slice(md.indexOf('## 备选'), md.indexOf('\n\n', md.indexOf('|---|', md.indexOf('## 备选'))));
  const rows = sec.split('\n').filter((l) => /^\| 备选/.test(l)).map((l) => l.split(' | '));
  const keys = rows.map((c) => `${c[1]}|${c[3]}|${c[4]}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('调试信息：默认 md 不含规则树/子浪证据/内部 id/开发备注，--verbose 恢复', () => {
  const tree = goldenTree();
  const md = E.renderMarkdownReport(GMETA, tree);
  for (const s of ['规则树与打分', '进行中结构（未确认）**', '子浪验证证据', '专章待补', '越界0.', 'corrective-no-triangle', 'impulse-strict', '约束出处']) {
    assert.ok(!md.includes(s), `默认 md 不应含「${s}」`);
  }
  assert.ok(!md.includes('见 `--verbose`'), '默认 md 不再留见 --verbose 占位');
  const full = E.renderMarkdownReport(GMETA, tree, null, { verbose: true });
  assert.ok(full.includes('## 规则树与打分'));
  assert.ok(full.length > md.length);
});

test('免责声明全报告只一条', () => {
  const md = E.renderMarkdownReport({ ...GMETA, lastClose: 63000 }, goldenTree());
  assert.equal((md.match(/不构成买卖建议|非投资建议/g) || []).length, 1);
});

test('简报：上阻力已被站上时顺延到价位梯子前方一档', () => {
  const tree = goldenTree();
  const ext = tree.inProgressStruct.swingExtreme.price;
  const close = Math.round(ext * 1.02);
  const md = E.renderBrief({ ...GMETA, lastClose: close }, tree, { withTitle: false });
  const line = md.split('\n').find((l) => /上阻力\/突破/.test(l));
  assert.ok(line, '有上阻力行');
  assert.match(line, new RegExp(`${String(ext).replace('.', '\\.')} 已站上`));
  const next = Number(line.match(/上阻力\/突破：([0-9.]+)/)[1]);
  assert.ok(next > close, '顺延价在现价之上');
});

test('报告一致性优化：大幅回落口径、对数投影兜底、无轴②不悬空、验证深度统一', () => {
  const pts = [126199.63, 57800.19, 87395.67, 50855].map((price, i) => ({ price, index: i, timestamp: 1759708800 + i * 86400 }));
  const h = E.bounceHypotheses(pts, 'unknown', 53637.54);
  const nt = { from: 50855, to: 53637.54, levels: [0.382, 0.5, 0.618].map((r) => ({ ratio: r, price: 53637.54 - (53637.54 - 50855) * r })) };
  const primary = {
    patternId: 'zigzag', label: '单锯齿（Zigzag 5-3-5）', direction: 'down', klass: 'corrective',
    manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
    points: pts, score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified', waivedRoles: 1 },
    verificationScope: { kind: 'bounded', finestTimeframe: '4h' },
    children: ['a', 'b', 'c'].map((label, i) => ({ label, points: [pts[i], pts[i + 1]], primary: null })),
    violations: [], deferred: [], auxiliary: [],
  };
  const tree = {
    pricePrecision: 2,
    verification: { finestTimeframe: '1h' },
    primary,
    alternatives: [],
    assessment: { bounceHyp: h, invalidation: 50855, structDir: 'down', nearTerm: nt },
    inProgressStruct: { structUp: true, swingChar: null, swingExtreme: { price: 53637.54, type: 'H' }, invalidation: 50855, pullback: null },
  };
  const meta = { ...GMETA, lastClose: 51331.44, rangeHigh: 126199.63, rangeLow: 50855 };
  const md = E.renderMarkdownReport(meta, tree);
  // 1. 现价回吐 83% 时，简报、轴①、轴③不再矛盾
  assert.match(md, /2\. 当前浪型：[^\n]*已从高点回落/);
  assert.doesNotMatch(md, /仍在创新高\/新低/);
  assert.match(md, /已从极值 \*\*53637\.54\*\* 回落至现价 \*\*51331\.44\*\*/);
  assert.match(md, /近端：现价 \*\*51331\.44\*\* 已跌破 \*\*51917\.93\*\*；须重站 \*\*52574\.61\*\* 才算好转，否则下测失效位 \*\*50855\*\*（52246\.27 为 50% 分水岭：回吐未过半偏强、过半转弱）/);
  // 2. 验证深度与 verificationScope 一致（均为 4h）
  assert.match(md, /验证至 4h/);
  assert.doesNotMatch(md, /验证至 1h/);
  // 3. 结构待明时父级淘汰理由不再误写"实测 3 波"
  assert.match(md, /反弹内部须为 5 浪，当前结构待明/);
  assert.doesNotMatch(md, /而实测 3 波/);
  // 4. 无轴②时不出现"轴①②③"和"轴②各情景"悬空引用
  assert.match(md, /技术细节（轴①③）/);
  assert.doesNotMatch(md, /轴②各情景/);
  // 5. 算术 1/1.618 倍落至 0 以下时，比例与价位对齐并附对数等比参考
  assert.match(md, /按算术 0\.618 倍/);
  assert.match(md, /改按对数等比 0\.618\/1\/1\.618 倍参考/);
});

test('--verbose 报告优化：去重背景/对侧点位、消除空分号、无空表头、规则树子折叠', () => {
  const full = E.renderMarkdownReport({ ...GMETA, lastClose: 63000 }, goldenTree(), null, { verbose: true });
  // 1. 大级别背景不可用提示只出现一次
  assert.equal((full.match(/大级别背景不可用：未提供背景/g) || []).length, 1);
  // 2. 子浪验证证据不含空分号 "；；"
  assert.doesNotMatch(full, /；；/);
  // 3. 备选7与备选8相同对侧点位合并为一条
  assert.match(full, /备选7–8 对侧点位/);
  assert.equal((full.match(/对侧点位：/g) || []).length, 1);
  // 4. 废弃节名 "详见现状研判/轴③" 已替换为 "详见简报/轴③"
  assert.doesNotMatch(full, /详见现状研判\/轴③/);
  assert.match(full, /详见简报\/轴③/);
  // 5. 轴②全被排除时不印空表头
  const allExcl = goldenTree();
  allExcl.currentWaveStructures = { ...allExcl.currentWaveStructures, structures: allExcl.currentWaveStructures.structures.map((s) => ({ ...s, tier1: 1 })) };
  const fullExcl = E.renderMarkdownReport({ ...GMETA, lastClose: 63000 }, allExcl, null, { verbose: true });
  assert.match(fullExcl, /当前无存活条件情景/);
  assert.doesNotMatch(fullExcl, /\| 排名 \| 结构 \|/);
  // 6. 规则树嵌套子折叠、无 "专章待补"、方向明确为 "上冲段极值"
  assert.match(full, /<details><summary>展开规则树（共 \d+ 行）<\/summary>/);
  assert.doesNotMatch(full, /专章待补/);
  assert.match(full, /上冲段极值/);
  assert.doesNotMatch(full, /上冲\/下跌段极值/);
});

test('轴③可读性：高位现价给短线支撑且进梯子、已淘汰推动3不入主表、通道分上下轨、全负对数兜底无病句', () => {
  const pts = [126199.63, 57800.19, 87395.67, 40832.87].map((price, i) => ({ price, index: i, timestamp: 1759708800 + i * 86400 }));
  const h = E.bounceHypotheses(pts, 'unknown', 47640.49);
  h.parentKey = 'combination';
  h.xx.ref = 'whole';
  h.xx.aftermath = 'Y 浪下跌';
  h.xx.down = h.b.down;
  h.xx.downRef = h.b.downRef;
  h.xx.downRefCn = h.b.downRefCn;
  const nt = { from: 40832.87, to: 47640.49, levels: [0.382, 0.5, 0.618].map((r) => ({ ratio: r, price: 47640.49 - (47640.49 - 40832.87) * r })) };
  const primary = {
    patternId: 'zigzag', label: '单锯齿（Zigzag 5-3-5）', direction: 'down', klass: 'corrective',
    manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
    points: pts, score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified', waivedRoles: 1 },
    children: ['a', 'b', 'c'].map((label, i) => ({ label, points: [pts[i], pts[i + 1]], primary: null })),
    violations: [], deferred: [], auxiliary: [],
  };
  const tree = {
    pricePrecision: 2, primary, alternatives: [],
    assessment: {
      bounceHyp: h, invalidation: 40832.87, structDir: 'down', nearTerm: nt,
      channel: { baseAt: 70765.4, railAt: 32078.71, targetSane: true },
      fibTimeWindows: [{ ts: 1796688000, count: 6 }],
    },
    inProgressStruct: { structUp: true, swingChar: null, swingExtreme: { price: 47640.49, type: 'H' }, invalidation: 40832.87, pullback: null },
  };
  const meta = { lastClose: 47511.12, rangeHigh: 126199.63, rangeLow: 40832.87 };
  const md = E.renderAxis3(tree, 2, meta, { hasAxis2: false });
  // 1. 高位现价（47511.12 > 45039.98）不再误写"站上 45039.98 才算真正好转"，改为短线支撑，且三档进入价位表
  assert.match(md, /短线支撑：若从高点回踩 40832\.87→47640\.49，先看 \*\*45039\.98\*\*（回吐 38\.2%）～\*\*43433\.38\*\*（回吐 61\.8%），中间 \*\*44236\.68\*\*（回吐 50%）是强弱分水岭——守住代表回吐未过半、多头占优，跌破则涨幅回吐过半、短线转弱/);
  assert.doesNotMatch(md, /站上 \*\*45039\.98\*\* 才算真正好转/);
  assert.match(md, /\| 45039\.98 \| 短线回调支撑（回吐 40832\.87→47640\.49 的 38\.2%） \|/);
  assert.match(md, /\| 44236\.68 \| 短线回调支撑（回吐 40832\.87→47640\.49 的 50%） \|/);
  assert.match(md, /\| 43433\.38 \| 短线回调支撑（回吐 40832\.87→47640\.49 的 61\.8%） \|/);
  // 镜像：上涨行情回调反抽时输出「短线反抽阻力（收复 高点→低点 的 N%）」
  const upTree = {
    pricePrecision: 2,
    assessment: { bounceHyp: null, invalidation: 1200, structDir: 'up', nearTerm: null },
    inProgressStruct: {
      structUp: false, swingExtreme: { price: 1000, type: 'L' }, invalidation: 1200,
      pullback: { fibTargets: [0.382, 0.5, 0.618].map((m) => ({ mult: m, price: 1000 + 200 * m })) },
    },
  };
  const upTags = E.collectPriceLevels(upTree, { lastClose: 1050, rangeHigh: 1200, rangeLow: 1000 }).flatMap((l) => l.tags);
  assert.ok(upTags.includes('短线反抽阻力（收复 1200→1000 的 38.2%）'));
  // 2. 已淘汰的推动 3 浪不混入价位表，且情景说明标注"当前已排除"
  assert.doesNotMatch(md, /推动3 参考/);
  assert.match(md, /推动 3 浪（转势，当前已排除）/);
  // 3. 通道区分上下轨
  assert.match(md, /\| 70765\.4 \| 通道上轨 \|/);
  assert.match(md, /\| 32078\.71 \| 通道下轨 \|/);
  // 4. 线性全负时无"均……均已落至 0 以下"重复病句
  assert.doesNotMatch(md, /均按算术.*均已落至 0 以下/);
  assert.match(md, /改按对数等比 0\.618\/1\/1\.618 倍参考/);
  // 5. 时间窗说明"组共振"
  assert.match(md, /6组共振/);
  // 6. 现价行说明"收复整段 W 跌幅"
  assert.match(md, /反弹已收复整段 W 跌幅的 8%/);
  // 7. 简报在无轴②且结构待明时，写清收复哪段大跌的跌幅、提示不能确认已止跌、并弱化"回踩低吸区"为"短线回踩支撑"
  const brief = E.renderBrief({ ...GMETA, ...meta }, tree, { withTitle: false });
  assert.match(brief, /自低点 40832\.87 短线反抽至 47640\.49，仅收复整段大跌（126199\.63→40832\.87）跌幅的 8%，内部结构尚未成形，不能确认已止跌/);
  assert.match(brief, /（短线回踩支撑）/);
  assert.doesNotMatch(brief, /回踩低吸区/);
});

test('轴③价位梯子直白标签：轴②各情景直接标中继/转势/直接续跌与对数，不用情景1/2/3缩写', () => {
  const tree = btc1hMiniTree();
  tree.currentWaveStructures = {
    structures: [
      { id: 'connector-bx', tier1: 0, legs: [{ name: 'a', status: '完成' }, { name: 'b', status: '⏳进行中' }, { name: 'c', status: '未走' }], projection: [{ mult: 1, price: 81000 }] },
      { id: 'reverse-impulse-2', tier1: 0, legs: [{ name: '①', status: '完成' }, { name: '②', status: '⏳进行中' }, { name: '③', status: '未走' }], projection: [{ mult: 1.618, price: 83000 }] },
      { id: 'cont-impulse-3', directContinuation: true, tendency: '看跌', tier1: 0, legs: [{ name: '反弹', status: '完成' }, { name: '续跌', status: '⏳进行中' }], projection: [{ mult: 0.618, price: 70000, log: true }] },
    ],
  };
  const lv = E.collectPriceLevels(tree, META);
  const allTags = lv.flatMap((l) => l.tags);
  assert.ok(allTags.includes('短线中继·c 腿目标（1× 首段）'));
  assert.ok(allTags.includes('短线转势·浪③目标（1.618× 首段）'));
  assert.ok(allTags.includes('直接续跌目标（0.618× 末浪，对数）'));
  assert.ok(allTags.every((t) => !/^情景\d/.test(t)));
});

test('下方下跌目标：简报第1/4条、价位梯子 Y 浪参考与框架B末浪对数兜底', () => {
  // 1. 简报第1条与第4条（含 Y 浪下跌对数目标与直接续跌目标）
  const tree = goldenTree();
  const h = tree.assessment.bounceHyp;
  // 构造跨度大、线性 Y 浪目标落负的场景（类似 126199.63 -> 40832.87）
  const deepPts = [126199.63, 57800.19, 87395.67, 40832.87].map((price, i) => ({ price, index: i, timestamp: 1759708800 + i * 86400 }));
  const deepH = E.bounceHypotheses(deepPts, null, 51100.24);
  deepH.parentKey = 'combination';
  deepH.xx.ref = 'whole';
  deepH.xx.aftermath = 'Y 浪下跌';
  deepH.xx.down = deepH.b.down;
  deepH.xx.downRef = deepH.b.downRef;
  deepH.xx.downRefCn = deepH.b.downRefCn;
  const deepTree = {
    ...tree,
    pricePrecision: 2,
    primary: { ...tree.primary, points: deepPts },
    assessment: { ...tree.assessment, bounceHyp: deepH, invalidation: 40832.87 },
    inProgressStruct: { ...tree.inProgressStruct, invalidation: 40832.87, swingExtreme: { price: 51100.24, type: 'H' } },
    currentWaveStructures: {
      structures: [{
        id: 'cont-impulse-3', directContinuation: true, tendency: '看跌', tier1: 0,
        legs: [{ name: '反弹', status: '完成' }, { name: '续跌', status: '⏳进行中' }],
        projection: [{ mult: 0.618, price: 31929.07, log: true }, { mult: 1, price: 23874.98, log: true }],
      }],
    },
  };
  const brief = E.renderBrief({ ...GMETA, pricePrecision: 2, lastClose: 48945.74, rangeHigh: 126199.63, rangeLow: 40832.87 }, deepTree, { withTitle: false });
  assert.match(brief, /1\. 大局研判：126199\.63 → 40832\.87 的整体下跌为主选 W 浪，第一段已完成，.*大级别调整大概率未结束（反弹后仍有 Y 浪下跌风险）/);
  assert.match(brief, /下方下跌目标（条件触发，仅比例参考）：/);
  assert.match(brief, /若反弹在 51100\.24 附近见顶后走 Y 浪下跌：25443\.28 \/ 16533\.88 \/ 8232\.37（对数；反弹若延续则同步上移）/);
  assert.match(brief, /若直接跌破 40832\.87（直接续跌）：31929\.07 \/ 23874\.98（对数）/);
  // 新推动浪前置调整仍写"已经完成"且不附带 Y/C 浪下跌风险
  const impBrief = E.renderBrief(GMETA, { ...tree, inProgressStruct: { ...tree.inProgressStruct, swingChar: 'driving' } }, { withTitle: false });
  assert.match(impBrief, /1\. 大局研判：[^\n]*已经完成/);
  assert.doesNotMatch(impBrief, /大级别调整大概率未结束/);

  // 2. 轴③价位梯子包含大级别 Y 浪下跌参考
  const lv = E.collectPriceLevels(deepTree, { lastClose: 48945.74, rangeHigh: 126199.63, rangeLow: 40832.87 });
  const tags = lv.flatMap((l) => l.tags);
  assert.ok(tags.some((t) => t === '大级别 Y 浪下跌参考（0.618×，对数；按现极值试算）'));
  assert.ok(tags.some((t) => t === '大级别 Y 浪下跌参考（1×，对数；按现极值试算）'));
  assert.ok(tags.some((t) => t === '大级别 Y 浪下跌参考（1.618×，对数；按现极值试算）'));

  // 3. 框架 B 末浪延伸：线性落 <=0 时自动切对数且保留 3 个正值（带 log: true）
  assert.ok(h, 'bounceHyp exists');
  const candles = Array.from({ length: 12 }, (_, i) => ({
    timestamp: 1759708800 + i * 86400, open: 100000, high: 126199.63, low: 40832.87, close: 51100.24, volume: 100, index: i,
  }));
  const p0 = { price: 126199.63, type: 'H', index: 0, timestamp: candles[0].timestamp };
  const p1 = { price: 57800.19, type: 'L', index: 3, timestamp: candles[3].timestamp };
  const p2 = { price: 87395.67, type: 'H', index: 6, timestamp: candles[6].timestamp };
  const p3 = { price: 40832.87, type: 'L', index: 8, timestamp: candles[8].timestamp };
  const nowP = { price: 51100.24, type: 'H', index: 11, timestamp: candles[11].timestamp, provisional: true };
  const fakePrimary = {
    patternId: 'zigzag', direction: 'down', klass: 'corrective',
    manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
    points: [p0, p1, p2, p3],
    children: ['a', 'b', 'c'].map((label, i) => ({ label, points: [[p0, p1, p2, p3][i], [p0, p1, p2, p3][i + 1]], primary: null })),
    score: { tier1: 0, tier2: 0, severe: 0, tier3: 0, guideHits: 0, auxiliary: 0, tier4: 0, complexity: 1, failed: [], pendingRules: [] },
  };
  const fb = E.buildCounterTrendFrameworkB({ primary: fakePrimary, alternates: [] }, [p0, p1, p2, p3, nowP], candles, {});
  const bp = [fb.primary, ...fb.alternates].find((c) => c.finalWaveInProgress);
  assert.ok(bp && bp.projection.length === 3, '框架B应给出3档对数延伸目标');
  assert.ok(bp.projection.every((t) => t.log === true && t.price > 0 && t.price < 40832.87), '线性落负时改按对数且全为40832.87下方正值');
});
