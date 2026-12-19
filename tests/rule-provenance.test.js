'use strict';
// demote-non-manual-rules：只有验证手册（§4.1/§5.1/§6.2/§7.1）的规则是硬规则；
// 手册外的正文条款与引擎闸门为辅助条款——不计违规、不判无效，排序排在指引之后。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree');
const B = require('../wave-book-validation');

const base = Date.UTC(2025, 9, 5) / 1000;
function points(prices, indices = prices.map((_, i) => i * 10)) {
  const up = prices.at(-1) >= prices[0];
  return prices.map((price, i) => ({ price, index: indices[i], timestamp: base + indices[i] * 3600, type: up === (i % 2 === 0) ? 'L' : 'H' }));
}
// 折线插值 K 线；spikes: {index: high} 在指定 K 线上抬高最高价
function candles(p, spikes = {}) {
  return Array.from({ length: p.at(-1).index + 1 }, (_, i) => {
    let end = p.findIndex((x) => x.index >= i); if (end < 0) end = p.length - 1;
    const a = p[Math.max(0, end - 1)], b = p[end];
    const v = a.index === b.index ? b.price : a.price + (b.price - a.price) * (i - a.index) / (b.index - a.index);
    return { index: i, timestamp: base + i * 3600, high: spikes[i] != null ? spikes[i] : v, low: v, open: v, close: v, volume: 1 };
  });
}
const scoreOf = (manual, prices, spikes, indices) => {
  const p = points(prices, indices);
  const direction = prices.at(-1) >= prices[0] ? 'up' : 'down';
  return E.scoreCandidate({ points: p, candles: candles(p, spikes), direction }, manual(direction));
};

test('判据默认来源为手册；§7.4 0-x 连线三条判据为辅助条款', () => {
  assert.equal(E.makeJudge('x', 'ratio', 'd', () => ({ pass: true })).source, 'manual');
  const ids = [
    [E.buildDoubleZigzagManual, 'zigzag-double.pattern.y-inside-0x'],
    [E.buildTripleZigzagManual, 'zigzag-triple.pattern.y-inside-0x'],
    [E.buildTripleZigzagManual, 'zigzag-triple.pattern.z-inside-0x'],
  ];
  for (const [build, id] of ids) {
    const r = build('down').rules.find((x) => x.id === id);
    assert.equal(r.source, 'auxiliary', id);
    assert.equal(r.basisRef, '§7.4');
  }
  // 手册内规则保持硬规则
  assert.ok(E.buildDoubleZigzagManual('down').rules.filter((r) => !r.id.includes('inside-0x')).every((r) => r.source === 'manual'));
});

test('双锯齿 y 越过 0-x 连线：tier1=0，记一条辅助条款', () => {
  // w 100→60，x 60→80，y 80→40；0-x 连线在 y 段约 80→70，第 22 根 K 线冲到 79 越线
  const s = scoreOf(E.buildDoubleZigzagManual, [100, 60, 80, 40], { 22: 79 });
  assert.equal(s.tier1, 0);
  assert.equal(s.severe, 0);
  assert.equal(s.auxiliary, 1);
  assert.equal(s.auxFailed[0].id, 'zigzag-double.pattern.y-inside-0x');
  assert.equal(s.penalized, false);
});

test('三角形：b 浪路径与 §6.6 交点区间为辅助；通道不收缩仍为硬违规', () => {
  const m = E.buildContractingTriangleManual('down');
  assert.equal(m.rules.find((r) => r.id === 'triangle.pattern.path-b').source, 'auxiliary');
  assert.equal(m.rules.find((r) => r.id === 'triangle.pattern.apex-in-longest-range').source, 'auxiliary');
  for (const id of ['triangle.pattern.ac-bd-converge', 'triangle.pattern.path-c', 'triangle.pattern.path-d', 'triangle.pattern.path-e'])
    assert.equal(m.rules.find((r) => r.id === id).source, 'manual', id);
  // 平行通道：手册几何不成立
  const parallel = B.triangleGeometry(points([100, 60, 100, 60, 100, 60]));
  assert.equal(parallel.manualPass, false);
  // 收缩但交点高于 a/b 最长浪区间：手册几何成立，辅助不成立
  const g = B.triangleGeometry(points([100, 60, 90, 70, 85, 75], [0, 10, 20, 30, 40, 50]));
  assert.equal(typeof g.manualPass, 'boolean');
  assert.equal(g.pass, g.manualPass && g.auxPass);
});

test('文法辅助条款：§4.6/§5.3/§6.8 只计辅助，不计违规', () => {
  const trunc = { patternId: 'impulse-strict', direction: 'down', points: points([100, 80, 90, 60, 70, 65]), score: { failed: [] } };
  const issues = B.parentChildIssues('flat', [null, null, { primary: trunc }]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].id, 'flat.children.c5-not-truncated');
  assert.equal(issues[0].source, 'auxiliary');
  assert.equal(issues[0].overshoot, 0);
});

test('排序：辅助条款排在指引之后、跨级别指引之前', () => {
  const base = { severe: 0, tier1: 0, tier2: 0, incompleteness: 0, complexity: 1, tier4: 0 };
  const moreGuideWithAux = { ...base, guideHits: { pattern: 0, ratio: 2, time: 0 }, auxiliary: 1 };
  const fewerGuideClean = { ...base, guideHits: { pattern: 0, ratio: 1, time: 0 }, auxiliary: 0 };
  assert.ok(E.compareCandidates(moreGuideWithAux, fewerGuideClean) < 0, '指引多者在前，即便有辅助不符');
  const sameGuideAux = { ...base, guideHits: { pattern: 0, ratio: 1, time: 0 }, auxiliary: 1, tier4: 3 };
  assert.ok(E.compareCandidates(fewerGuideClean, sameGuideAux) < 0, '指引持平时辅助少者在前，先于 tier4');
  const hardViolation = { ...base, tier1: 1, guideHits: { pattern: 0, ratio: 5, time: 0 }, auxiliary: 0 };
  assert.ok(E.compareCandidates(moreGuideWithAux, hardViolation) < 0, '硬违规仍排在辅助不符之后');
});

test('报告：只有辅助不符时显示「辅助」前缀而非违规', () => {
  const c = { score: { failed: [], grammarNotes: [], auxNotes: [{ id: 'a', desc: 'y任意子浪不得越过0-x连线', basisRef: '§7.4', overshoot: 0.01 }] } };
  assert.deepEqual(E.candidateViolations(c), []);
  const aux = E.candidateAuxiliary(c);
  assert.equal(aux.length, 1);
  assert.match(E.fmtViolReason(aux[0]), /^辅助：y任意子浪不得越过0-x连线.*（不计违规）$/);
  assert.equal(E.countInvalid({ score: { tier1: 0, verificationStatus: 'verified', auxiliary: 2 } }), false);
});

test('框架B 振幅比闸门（书中无此条）：只记辅助，不改 tier1 与验证状态', () => {
  const c = { points: points([100, 10, 11, 0]), score: { tier1: 0, tier2: 0, verificationStatus: 'verified', failed: [], auxiliary: 0 } };
  assert.equal(E.legProportionViolated(c.points), true);
  const g = E.gateFrameworkBCandidate(c);
  assert.equal(g.score.tier1, 0);
  assert.equal(g.score.verificationStatus, 'verified');
  assert.equal(g.score.auxiliary, 1);
  assert.equal(g.score.auxNotes[0].id, 'leg-proportion-gate');
  assert.equal(c.score.auxiliary, 0, '不改原始候选');
});

test('三角形 §6.6：收缩通道但交点不在 a/b 最长浪区间 → manualPass 真、auxPass 假', () => {
  // a 100→60（最长），b 60→90，c 90→70，d 70→85，e 85→75；两线向右收缩，交点价格落在 a 区间内为常态
  const ok = B.triangleGeometry(points([100, 60, 90, 70, 85, 75], [0, 10, 20, 30, 40, 50]));
  // 把 a-c 线拉平（a 终点与 c 终点同价）：§6.6 禁止 a-c 水平，手册不禁止
  const flatAc = B.triangleGeometry(points([100, 60, 90, 60, 80, 70], [0, 10, 20, 30, 40, 50]));
  assert.equal(flatAc.manualPass, true, '只要两线收缩、交点在 e 之外，手册几何成立');
  assert.equal(flatAc.auxPass, false, 'a-c 水平只违反 §6.6 辅助条款');
  assert.equal(typeof ok.auxPass, 'boolean');
});

// 书§3.10：较小周期验证要补数据下钻；数据补不上的子浪不计入未验证比例，不当作反面证据。
test('未验证比例：数据补不上的角色不计入分母', () => {
  assert.equal(E.pendingRatioOf({ requiredRoles: 5, provenRoles: 1, unavailableRoles: 4 }), 0, '五浪：1 条已验证、4 条缺数据');
  assert.equal(E.pendingRatioOf({ requiredRoles: 3, provenRoles: 1, unavailableRoles: 2 }), 0, '双锯齿：1 条已验证、2 条缺数据');
  assert.equal(E.pendingRatioOf({ requiredRoles: 5, provenRoles: 1, unavailableRoles: 0 }), 0.8, '有数据但未验证仍计入');
  assert.equal(E.pendingRatioOf({ requiredRoles: 3, provenRoles: 1, unavailableRoles: 1 }), 0.5);
  assert.equal(E.pendingRatioOf({ requiredRoles: 2, provenRoles: 0, unavailableRoles: 2 }), 0, '全部缺数据：无可比较的证据');
});

