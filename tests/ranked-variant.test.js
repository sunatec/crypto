'use strict';
// 排名表同形态另一分法：代表分法把区间极值藏在浪内部时，补列"各端点均为区间极值"的合规分法。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree');

const pv = (price, index) => ({ price, index, timestamp: index * 86400, type: index % 2 === 0 ? 'H' : 'L' });
// 细枢轴：100H 60L 80H 50L(区间最低) 70H 40L
const fine = [pv(100, 0), pv(60, 1), pv(80, 2), pv(50, 3), pv(70, 4), pv(40, 5)];
const cand = (points, guides, tier1 = 0) => ({
  patternId: 'zigzag', manual: { label: '单锯齿（Zigzag 5-3-5）' }, direction: 'down', points, children: [], evidence: [],
  score: { severe: 0, tier1, tier2: 0, incompleteness: 0, complexity: 1, guideHits: { pattern: 0, ratio: guides, time: 0 }, auxiliary: 0, tier4: 0, verificationStatus: 'pending', failed: [] },
});
const tree = (cands) => {
  const t = { isLeaf: false, primary: cands[0], alternates: cands.slice(1) };
  Object.defineProperty(t, 'finePivots', { value: fine, enumerable: false });
  return t;
};

test('代表分法藏了极值 → 补列端点均为极值的另一分法', () => {
  const hidden = cand([fine[0], fine[1], fine[4], fine[5]], 3); // b 终点 60，区间内还有更低的 50（藏在 b 里）
  const naturalOne = cand([fine[0], fine[3], fine[4], fine[5]], 1);
  const rk = E.buildRankedCounts(tree([hidden, naturalOne]));
  assert.equal(rk.length, 2);
  assert.equal(rk[1].variant, true);
  assert.match(rk[1].label, /另一分法/);
});

test('代表分法本身端点都是极值 → 不补列', () => {
  const a = cand([fine[0], fine[3], fine[4], fine[5]], 3);
  const b = cand([fine[0], fine[1], fine[2], fine[5]], 1);
  assert.equal(E.buildRankedCounts(tree([a, b])).length, 1);
});

test('另一分法有硬违规 → 不补列', () => {
  const hidden = cand([fine[0], fine[1], fine[4], fine[5]], 3);
  const bad = cand([fine[0], fine[3], fine[4], fine[5]], 1, 1);
  assert.equal(E.buildRankedCounts(tree([hidden, bad])).length, 1);
});
