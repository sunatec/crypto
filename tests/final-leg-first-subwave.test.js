'use strict';
// 末腿只走完第一子浪（三锯齿 z 进行中）：末腿角色违规移入 deferred，不再判违规。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree');

const pts = [126199.63, 80600, 97924.49, 57800.19, 87395.67, 55130].map((price, i) => ({ price, index: i * 10, timestamp: i * 864000, type: i % 2 ? 'L' : 'H' }));
const leg = (patternId, tier1 = 0) => ({ isLeaf: false, primary: { patternId, score: { tier1 }, manual: { label: patternId === 'impulse-strict' ? '推动浪（标准 Impulse）' : '单锯齿（Zigzag 5-3-5）' } } });
const triple = (lastChild, extraNotes = []) => ({
  patternId: 'zigzag-triple', points: pts,
  children: [leg('zigzag'), leg('zigzag'), leg('zigzag'), leg('zigzag-double'), lastChild],
  evidence: [0, 1, 2, 3, 4].map((i) => ({ legLabel: 'wxy'[i] || String(i), status: i === 4 ? 'invalid' : 'verified' })),
  score: { tier1: 1 + extraNotes.length, tier2: 0.25 * (1 + extraNotes.length), grammarViolations: 1 + extraNotes.length, verificationStatus: 'invalid',
    grammarNotes: [...extraNotes, { kind: 'grammar', desc: 'z 须为单锯齿，实测为推动浪', overshoot: 0, legIndex: 4 }], failed: [] },
});

test('三锯齿末腿为干净推动浪：z 角色违规移入 deferred，标记 z-a', () => {
  const r = E.deferFinalLegFirstSub(triple(leg('impulse-strict')));
  assert.ok(r);
  assert.equal(r.score.tier1, 0);
  assert.equal(r.score.grammarViolations, 0);
  assert.equal(r.score.verificationStatus, 'pending');
  assert.equal(r.evidence[4].status, 'pending');
  assert.equal(r.info.subLabel, 'z-a');
  assert.match(r.score.deferred.at(-1).desc, /只算 z-a/);
});

test('末腿自身违规、或末腿不是推动浪时不暂缓', () => {
  assert.equal(E.deferFinalLegFirstSub(triple(leg('impulse-strict', 1))), null, '末腿推动浪自身违规');
  assert.equal(E.deferFinalLegFirstSub(triple(leg('flat'))), null, '末腿是平台形，不是 a 浪形态');
});

test('其他腿的文法违规保留', () => {
  const r = E.deferFinalLegFirstSub(triple(leg('impulse-strict'), [{ kind: 'grammar', desc: 'w 须为单锯齿', overshoot: 0, legIndex: 0 }]));
  assert.equal(r.score.tier1, 1);
  assert.equal(r.score.grammarNotes.length, 1);
  assert.equal(r.score.verificationStatus, 'invalid');
});

test('腿列显示末腿进行中及 z-a 终点', () => {
  const legs = E.candidateLegs({ patternId: 'zigzag-triple', points: pts, finalWaveInProgress: true, finalLegFirstSub: { subLabel: 'z-a' } });
  assert.equal(legs.at(-1).status, '⏳ 进行中');
  assert.equal(legs.at(-1).subNote, 'z-a 至 55130');
});
