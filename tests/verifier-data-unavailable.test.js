'use strict';
// 书§3.10：较小周期验证要补数据下钻；补不上数据的子浪标 dataUnavailable，不计入未验证比例。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree');
const { createSubwaveVerifier } = require('../wave-subwave-verification');

const day = 86400, t0 = Date.UTC(2026, 6, 1) / 1000;
const bar = (timestamp, high, low) => ({ timestamp, open: low, close: low, high, low, volume: 1 });

test('验证器：端点所在日线缺少小时线 → dataUnavailable', () => {
  // 只给第一天的小时线；第二天（终点所在日）整天缺数据
  const hourly = Array.from({ length: 24 }, (_, i) => bar(t0 + i * 3600, i === 5 ? 110 : 101, 100));
  const parent = [{ index: 0, ...bar(t0, 110, 100) }, { index: 1, ...bar(t0 + day, 105, 90) }];
  const v = createSubwaveVerifier(E, { hourly, parentCandles: parent, mainTf: '1d', finestTf: '1h' });
  const e = v.evaluate({ timestamp: t0, type: 'H', price: 110 }, { timestamp: t0 + day, type: 'L', price: 90 }, 'impulse', '1d');
  assert.equal(e.status, 'pending');
  assert.equal(e.dataUnavailable, true, e.reason);
});

test('验证器：没有任何小时线 → dataUnavailable', () => {
  const parent = [{ index: 0, ...bar(t0, 110, 100) }, { index: 1, ...bar(t0 + day, 105, 90) }];
  const v = createSubwaveVerifier(E, { hourly: [], parentCandles: parent, mainTf: '1d', finestTf: '1h' });
  const e = v.evaluate({ timestamp: t0, type: 'H', price: 110 }, { timestamp: t0 + day, type: 'L', price: 90 }, 'impulse', '1d');
  assert.equal(e.dataUnavailable, true, e.reason);
});

test('验证器：端点未确认（provisional）不算缺数据，仍计入未验证', () => {
  const hourly = Array.from({ length: 48 }, (_, i) => bar(t0 + i * 3600, i === 5 ? 110 : 101, i === 40 ? 90 : 100));
  const parent = [{ index: 0, ...bar(t0, 110, 100) }, { index: 1, ...bar(t0 + day, 101, 90) }];
  const v = createSubwaveVerifier(E, { hourly, parentCandles: parent, mainTf: '1d', finestTf: '1h' });
  const e = v.evaluate({ timestamp: t0, type: 'H', price: 110 }, { timestamp: t0 + day, type: 'L', price: 90, provisional: true }, 'impulse', '1d');
  assert.equal(e.status, 'pending');
  assert.ok(!e.dataUnavailable, e.reason);
});

// 书§3.23：最小级别酌情忽略，只在最细档结构本身合规时适用
test('waiveAtFinest：最细档合规才豁免，最细档违规或未拆不豁免', () => {
  const { waiveAtFinest } = require('../wave-subwave-verification');
  assert.equal(waiveAtFinest([{ timeframe: '4h', tier1: 0 }, { timeframe: '1h', tier1: 0 }], '1h').kind, 'below-resolution');
  assert.equal(waiveAtFinest([{ timeframe: '4h', tier1: 0 }, { timeframe: '1h', tier1: 1 }], '1h'), null, '最细档实际违规是反证');
  assert.equal(waiveAtFinest([{ timeframe: '4h', tier1: 0 }, { timeframe: '1h', tier1: null }], '1h'), null, '最细档未拆出结构');
  assert.equal(waiveAtFinest([{ timeframe: '4h', tier1: 0 }], '1h'), null, '未到最细档');
  assert.equal(waiveAtFinest([], '1h'), null);
});
