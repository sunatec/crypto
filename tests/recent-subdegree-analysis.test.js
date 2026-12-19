'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../analyze-wave-tree.js');
const R = require('../recent-subdegree-analysis.js');

function makeCandles(prices, startTs = 1764979200, stepSec = 3600) {
  return prices.map((p, i) => {
    const o = typeof p === 'number' ? p : p.open;
    const h = typeof p === 'number' ? p * 1.005 : p.high;
    const l = typeof p === 'number' ? p * 0.995 : p.low;
    const c = typeof p === 'number' ? p : p.close;
    return { timestamp: startTs + i * stepSec, open: o, high: h, low: l, close: c, volume: 100, index: i };
  });
}

test('selectRecentTimeframe：按最近段时长自适应选择周期并处理股票与主周期边界', () => {
  const D = 86400;
  assert.equal(R.selectRecentTimeframe({ mainTf: '1d', spanSeconds: 2 * D }), '15m');
  assert.equal(R.selectRecentTimeframe({ mainTf: '1d', spanSeconds: 9 * D }), '1h');
  assert.equal(R.selectRecentTimeframe({ mainTf: '1d', spanSeconds: 60 * D }), '4h');
  assert.equal(R.selectRecentTimeframe({ mainTf: '1w', spanSeconds: 180 * D }), '1d');
  // 1h/5m 主周期默认不自动再套一层，显式传参时才开启
  assert.equal(R.selectRecentTimeframe({ mainTf: '1h', spanSeconds: 3 * D }), null);
  assert.equal(R.selectRecentTimeframe({ mainTf: '1h', spanSeconds: 3 * D, requestedTf: '15m' }), '15m');
  // off 直接关闭
  assert.equal(R.selectRecentTimeframe({ mainTf: '1d', spanSeconds: 9 * D, requestedTf: 'off' }), null);
  // 股票仅 1w 允许下钻 1d
  assert.equal(R.selectRecentTimeframe({ mainTf: '1w', spanSeconds: 180 * D, isStock: true }), '1d');
  assert.equal(R.selectRecentTimeframe({ mainTf: '1d', spanSeconds: 30 * D, isStock: true }), null);
});

test('resolveRecentVerifyTf：小级别按自身周期取验证深度并受 --verify-tf off 与 --recent-verify-tf 控制', () => {
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '1h', mainVerifyTf: '1h' }), '5m');
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '15m', mainVerifyTf: '1h' }), '5m');
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '4h', mainVerifyTf: '1h' }), '1h');
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '1h', mainVerifyTf: 'off' }), 'off');
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '1h', mainVerifyTf: 'off', explicitRecentVerifyTf: '15m' }), '15m');
  assert.equal(R.resolveRecentVerifyTf({ recentTf: '1d', mainVerifyTf: '1h', isStock: true }), 'off');
});

test('trimCandlesToAnchorExtreme：在日线极值桶内精准裁剪到小周期真实最低/最高点', () => {
  const dayStart = Math.floor(Date.parse('2026-12-05T00:00:00Z') / 1000);
  const hourly = makeCandles([
    { open: 42000, high: 42100, low: 41800, close: 41900 }, // 00:00 UTC
    { open: 41900, high: 41950, low: 41200, close: 41300 }, // 01:00 UTC
    { open: 41300, high: 41500, low: 40832.87, close: 41100 }, // 02:00 UTC <- 真实低点
    { open: 41100, high: 42500, low: 41000, close: 42300 }, // 03:00 UTC
    { open: 42300, high: 43000, low: 42100, close: 42800 }, // 04:00 UTC
  ], dayStart, 3600);
  const trimmed = R.trimCandlesToAnchorExtreme(hourly, { timestamp: dayStart, type: 'L', price: 40832.87 }, 86400);
  assert.equal(trimmed.length, 3);
  assert.equal(trimmed[0].timestamp, dayStart + 2 * 3600);
  assert.equal(trimmed[0].low, 40832.87);
  assert.equal(trimmed[0].index, 0);
});

test('selectRecentAnchor：框架 A 选 post-extreme，框架 B 与过短极值自动回退 extending-final-leg', () => {
  const pts = [
    { price: 126199.63, type: 'H', timestamp: 1759708800, index: 0 },
    { price: 57800.19, type: 'L', timestamp: 1782864000, index: 10 },
    { price: 87395.67, type: 'H', timestamp: 1789948800, index: 20 },
    { price: 40832.87, type: 'L', timestamp: 1796428800, index: 30 },
  ];
  const baseTree = {
    primary: {
      patternId: 'zigzag',
      direction: 'down',
      klass: 'corrective',
      manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
      points: pts,
      score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: {
      structUp: true,
      swingExtreme: { price: 51100.24, type: 'H', timestamp: 1796774400 },
      invalidation: 40832.87,
    },
  };

  // 框架 A + 9 天后：post-extreme
  const anchorA = R.selectRecentAnchor(E, baseTree, { mainTf: '1d', endTs: 1796428800 + 9 * 86400 });
  assert.equal(anchorA.mode, 'post-extreme');
  assert.equal(anchorA.startTs, 1796428800);
  assert.equal(anchorA.tf, '1h');

  // 极值距今仅 1 小时（即使 5m 也不足 20 根）：回退 extending-final-leg
  const anchorShort = R.selectRecentAnchor(E, baseTree, { mainTf: '1d', endTs: 1796428800 + 3600 });
  assert.equal(anchorShort.mode, 'extending-final-leg');
  assert.equal(anchorShort.startTs, 1789948800);

  // 框架 B 胜出：回退 extending-final-leg
  const treeB = {
    ...baseTree,
    frameworkB: {
      primary: {
        ...baseTree.primary,
        framing: 'B',
        finalWaveInProgress: true,
        points: pts.map((p, i) => (i === 3 ? { ...p, provisional: true } : p)),
        score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
      },
      alternates: [],
    },
  };
  // 人为让主选树有违规，使框架 B 成为 ranked[0]
  treeB.primary = { ...treeB.primary, score: { tier1: 1, tier2: 0.2, incompleteness: 0, verificationStatus: 'invalid' } };
  const anchorB = R.selectRecentAnchor(E, treeB, { mainTf: '1d', endTs: 1796428800 + 9 * 86400 });
  assert.equal(anchorB.mode, 'extending-final-leg');
  assert.equal(anchorB.startTs, 1789948800);

  // --recent-start 手动覆盖
  const manualStart = 1796500000;
  const anchorM = R.selectRecentAnchor(E, baseTree, { mainTf: '1d', endTs: 1796428800 + 9 * 86400, manualStartTs: manualStart });
  assert.equal(anchorM.mode, 'post-extreme');
  assert.equal(anchorM.startTs, manualStart);
  assert.equal(anchorM.exactStart, true);
});

test('applyRecentFeedbackToHigherTree 与 enrichCurrentPullback：1h 五浪推动回填 1d、消除结构待明并保留止跌确认', async () => {
  // 构造一个带 1d 回调枢轴的高级别树，模拟 1d 自身未拆出反弹性格（swingChar=null）
  const d0 = Math.floor(Date.parse('2025-10-06T00:00:00Z') / 1000);
  const higherCandles = [
    { timestamp: d0, open: 126199.63, high: 126199.63, low: 120000, close: 121000 },
    { timestamp: d0 + 50 * 86400, open: 58000, high: 60000, low: 57800.19, close: 59000 },
    { timestamp: d0 + 100 * 86400, open: 85000, high: 87395.67, low: 84000, close: 86000 },
    { timestamp: d0 + 150 * 86400, open: 42000, high: 43000, low: 40832.87, close: 41500 }, // 2026-12-05
    { timestamp: d0 + 154 * 86400, open: 49500, high: 51100.24, low: 49000, close: 50500 },
    { timestamp: d0 + 157 * 86400, open: 47000, high: 47500, low: 46853.64, close: 46944.31 },
  ].map((c, i) => ({ ...c, volume: 1000, index: i }));
  const higherFine = [
    { price: 126199.63, type: 'H', timestamp: higherCandles[0].timestamp, index: 0 },
    { price: 57800.19, type: 'L', timestamp: higherCandles[1].timestamp, index: 1 },
    { price: 87395.67, type: 'H', timestamp: higherCandles[2].timestamp, index: 2 },
    { price: 40832.87, type: 'L', timestamp: higherCandles[3].timestamp, index: 3 },
    { price: 51100.24, type: 'H', timestamp: higherCandles[4].timestamp, index: 4 },
    { price: 46853.64, type: 'L', timestamp: higherCandles[5].timestamp, index: 5, provisional: true },
  ];
  const higherTree = E.buildCountTree(higherFine, higherCandles, { maxDepth: 3, beamK: 4, pricePrecision: 2 });
  assert.equal(higherTree.inProgressStruct.swingChar, null);

  // 构造模拟 1h 近期结果：40832.87→51100.24 推动浪 + 51100.24→45649.23 推动浪（含反弹确认 K 线）
  const hStart = higherCandles[3].timestamp + 13 * 3600;
  const hRaw = [
    { ts: hStart, o: 40832.87, h: 41500, l: 40832.87, c: 41400 },
    { ts: hStart + 10 * 3600, o: 43800, h: 44000, l: 43500, c: 43900 },
    { ts: hStart + 20 * 3600, o: 42600, h: 42900, l: 42400, c: 42500 },
    { ts: hStart + 40 * 3600, o: 47200, h: 47524, l: 47000, c: 47400 },
    { ts: hStart + 60 * 3600, o: 46000, h: 46300, l: 45800, c: 45900 },
    { ts: higherCandles[4].timestamp + 16 * 3600, o: 50600, h: 51100.24, l: 50400, c: 50900 }, // idx 5: 51100.24
    { ts: higherCandles[4].timestamp + 24 * 3600, o: 49300, h: 49400, l: 49123, c: 49200 },
    { ts: higherCandles[4].timestamp + 30 * 3600, o: 50200, h: 50642.12, l: 50000, c: 50400 },
    { ts: higherCandles[4].timestamp + 36 * 3600, o: 48700, h: 48800, l: 48536, c: 48600 },
    { ts: higherCandles[4].timestamp + 42 * 3600, o: 48750, h: 48886, l: 48600, c: 48700 },
    { ts: higherCandles[4].timestamp + 48 * 3600, o: 46000, h: 46200, l: 45649.23, c: 45800 }, // idx 10: 45649.23
    { ts: higherCandles[4].timestamp + 60 * 3600, o: 48400, h: 48745.12, l: 48200, c: 48500 },
    { ts: higherCandles[4].timestamp + 72 * 3600, o: 47000, h: 47200, l: 46804.92, c: 46944.31 },
  ];
  const recentCandles = hRaw.map((x, i) => ({ timestamp: x.ts, open: x.o, high: x.h, low: x.l, close: x.c, volume: 500, index: i }));
  const recentFine = [
    { price: 40832.87, type: 'L', timestamp: recentCandles[0].timestamp, index: 0 },
    { price: 44000, type: 'H', timestamp: recentCandles[1].timestamp, index: 1 },
    { price: 42400, type: 'L', timestamp: recentCandles[2].timestamp, index: 2 },
    { price: 47524, type: 'H', timestamp: recentCandles[3].timestamp, index: 3 },
    { price: 45800, type: 'L', timestamp: recentCandles[4].timestamp, index: 4 },
    { price: 51100.24, type: 'H', timestamp: recentCandles[5].timestamp, index: 5 },
    { price: 49123, type: 'L', timestamp: recentCandles[6].timestamp, index: 6 },
    { price: 50642.12, type: 'H', timestamp: recentCandles[7].timestamp, index: 7 },
    { price: 48536, type: 'L', timestamp: recentCandles[8].timestamp, index: 8 },
    { price: 48886, type: 'H', timestamp: recentCandles[9].timestamp, index: 9 },
    { price: 45649.23, type: 'L', timestamp: recentCandles[10].timestamp, index: 10 },
    { price: 48745.12, type: 'H', timestamp: recentCandles[11].timestamp, index: 11 },
    { price: 46804.92, type: 'L', timestamp: recentCandles[12].timestamp, index: 12, provisional: true },
  ];
  const recentTree = E.buildCountTree(recentFine, recentCandles, { maxDepth: 3, beamK: 4, pricePrecision: 2 });
  const impCand = [recentTree.primary, ...(recentTree.alternates || [])].find((c) => c && c.klass === 'driving');
  assert.ok(impCand, '1h 摆动段存在零违规推动浪候选');
  recentTree.primary = { ...impCand, score: { ...impCand.score, verificationStatus: 'verified' } };
  if (recentTree.inProgressStruct && recentTree.inProgressStruct.upTree) {
    const rUp = recentTree.inProgressStruct.upTree;
    const pbImp = [rUp.primary, ...(rUp.alternates || [])].find((c) => c && c.klass === 'driving');
    assert.ok(pbImp, '1h 回调段存在零违规推动浪候选');
    rUp.primary = { ...pbImp, score: { ...pbImp.score, verificationStatus: 'verified' } };
    recentTree.inProgressStruct.swingChar = 'driving';
  }
  const recentResult = {
    mode: 'post-extreme',
    tf: '1h',
    verifyTf: '5m',
    anchor: { mode: 'post-extreme', startTs: recentCandles[0].timestamp, anchorPoint: higherFine[3], finalLegName: 'c' },
    candles: recentCandles,
    fine: recentFine,
    tree: recentTree,
    meta: {
      product: 'BTC-USD', timeframe: '1h',
      startUtc: new Date(recentCandles[0].timestamp * 1000).toISOString(),
      endUtc: new Date(recentCandles[12].timestamp * 1000).toISOString(),
      generatedAtUtc: new Date().toISOString(),
      source: 'Binance 现货 K线 API（USDT 计价）',
      sampleCount: recentCandles.length,
      pricePrecision: 2,
      rangeHigh: 51100.24, rangeLow: 40832.87,
      lastClose: 46944.31, lastCloseTs: recentCandles[12].timestamp,
    },
    scope: { startUtc: new Date(recentCandles[0].timestamp * 1000).toISOString(), timeframe: '1h', startPrice: 40832.87, structureStartUtc: new Date(recentCandles[0].timestamp * 1000).toISOString(), startIsWindowExtreme: true, note: '已承接大级别背景' },
  };

  const fb = R.applyRecentFeedbackToHigherTree(E, higherTree, recentResult, {
    candles: higherCandles,
    finePivots: higherFine,
    opts: { maxDepth: 3, beamK: 4, pricePrecision: 2 },
  });
  assert.equal(fb.applied, true);
  assert.equal(fb.prevSwingChar, null);
  assert.equal(fb.newSwingChar, 'driving');
  assert.equal(higherTree.inProgressStruct.swingChar, 'driving');
  assert.equal(higherTree.currentWaveStructures.leg1Char, 'driving');
  assert.equal(higherTree.assessment.roleChar, 'driving');
  assert.equal(fb.pullbackFiveWaveVerified, true);

  // 对齐 enrichCurrentPullback 并检查五浪风险提示 & 止跌确认表
  const nr = await E.enrichCurrentPullback(higherTree, {
    product: 'BTC-USD',
    mainTf: '1d',
    finePivots: higherFine,
    candles: higherCandles,
    endTs: recentCandles[12].timestamp,
    recentSub: higherTree.inProgressStruct.pullbackRecentSub,
  }, async () => []);
  assert.ok(nr.completedReading && nr.completedReading.fiveWaveVerified);
  assert.equal(nr.completedReading.fiveWaveTf, '1h');
  assert.ok(nr.reboundConfirmation && Array.isArray(nr.reboundConfirmation.lines) && nr.reboundConfirmation.lines.length >= 2);
  const plainPb = E.renderPullbackPlain(nr, 2);
  assert.match(plainPb, /1h 已验证 51100\.24→45649\.23 内部为五浪/);

  // 语境映射与双层报告输出
  const higherMeta = {
    product: 'BTC-USD', timeframe: '1d',
    startUtc: new Date(higherCandles[0].timestamp * 1000).toISOString(),
    endUtc: new Date(recentCandles[12].timestamp * 1000).toISOString(),
    generatedAtUtc: new Date().toISOString(),
    source: 'Binance 现货 K线 API（USDT 计价）',
    sampleCount: higherCandles.length,
    pricePrecision: 2,
    rangeHigh: 126199.63, rangeLow: 40832.87,
    lastClose: 46944.31, lastCloseTs: recentCandles[12].timestamp,
  };
  recentResult.mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  assert.match(recentResult.mapping.currentHigherTranslation, /单锯齿的 \(a\) 浪/);
  assert.match(recentResult.mapping.currentHigherTranslation, /40832\.87/);

  const md = E.renderMarkdownReport(higherMeta, higherTree, null, { recent: recentResult });
  assert.match(md, /## 大级别简报（日线）/);
  assert.match(md, /## 近期精细分析（1小时线/);
  assert.match(md, /<details><summary>大级别技术细节（1d 轴/);
  assert.match(md, /<details><summary>近期小级别技术细节（1h 轴/);
  assert.equal((md.match(/不构成买卖建议|非投资建议/g) || []).length, 1);
  assert.doesNotMatch(md, /从最低点反弹的内部浪型/);
  assert.match(md, /止跌后反弹到哪算开始/);
  assert.equal((md.match(/## 大级别背景（周线\/月线）/g) || []).length, 0);

  const jsonRecent = R.serializeRecentResult(E, recentResult);
  assert.equal(jsonRecent.tf, '1h');
  assert.equal(jsonRecent.verifyTf, '5m');
  assert.equal(jsonRecent.feedback.applied, true);
  assert.ok(jsonRecent.tree && jsonRecent.rankedCounts);
  assert.equal(jsonRecent.candles, undefined);

  // 向后兼容：不传 recent 时 renderMarkdownReport 保持旧标题与单折叠块
  const legacyMd = E.renderMarkdownReport(higherMeta, higherTree, null, {});
  assert.doesNotMatch(legacyMd, /## 大级别简报/);
  assert.match(legacyMd, /<details><summary>技术细节（轴/);
  assert.equal((legacyMd.match(/不构成买卖建议|非投资建议/g) || []).length, 1);
});

test('runRecentSubDegreeAnalysis：离线 mock 取数完成锚点裁剪与小级别验证，且过短时自动二次回退末浪', async () => {
  const day0 = Math.floor(Date.parse('2026-11-20T00:00:00Z') / 1000);
  const dayEnd = Math.floor(Date.parse('2026-12-05T00:00:00Z') / 1000);
  const higherTree = {
    pricePrecision: 2,
    primary: {
      patternId: 'zigzag',
      direction: 'down',
      klass: 'corrective',
      manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
      points: [
        { price: 126199.63, type: 'H', timestamp: day0 - 30 * 86400, index: 0 },
        { price: 57800.19, type: 'L', timestamp: day0 - 15 * 86400, index: 1 },
        { price: 87395.67, type: 'H', timestamp: day0, index: 2 },
        { price: 40832.87, type: 'L', timestamp: dayEnd, index: 3 },
      ],
      score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: {
      structUp: true,
      swingExtreme: { price: 42500, type: 'H', timestamp: dayEnd + 3600 },
      invalidation: 40832.87,
    },
  };
  // 让 2026-12-05 的真实低点出现在 23:00 UTC，裁剪后在 5m 下仅剩 13 根（< 20 根），触发二次回退到 11-20 末浪起点
  const endTs = dayEnd + 24 * 3600;
  const mockFetcher = async (_product, gran, s, e) => {
    const startSec = Math.floor(s.getTime() / 1000);
    const endSec = Math.floor(e.getTime() / 1000);
    const bars = [];
    for (let ts = startSec; ts <= endSec; ts += gran) {
      let price = 44000 + Math.sin(ts / 14400) * 1500;
      let low = price - 300;
      if (ts === dayEnd + 23 * 3600) low = 40832.87;
      bars.push({ timestamp: ts, open: price, high: price + 300, low, close: price + 100, volume: 100 });
    }
    return bars;
  };
  const res = await R.runRecentSubDegreeAnalysis({
    engine: E,
    verifierModule: require('../wave-subwave-verification'),
    higherTree,
    higherMeta: { product: 'BTC-USD', timeframe: '1d', pricePrecision: 2, source: 'Binance' },
    options: {
      product: 'BTC-USD',
      mainTf: '1d',
      source: 'binance',
      endTs,
      pricePrecision: 2,
      mainVerifyTf: 'off',
    },
    fetchCandlesFn: mockFetcher,
  });
  assert.ok(res);
  assert.equal(res.mode, 'extending-final-leg');
  assert.equal(res.anchor.startTs, day0);
  assert.ok(res.meta.sampleCount > 20);
});

function buildMappingFixture({
  higherDirection = 'down',
  higherPatternId = 'zigzag',
  recentMode = 'post-extreme',
  recentPrimaryPatternId = 'impulse-strict',
  swingChar = 'corrective',
  upPatternId = 'zigzag',
  upVerified = true,
  upPoints = null,
  hasPullback = true,
  noInProgress = false,
} = {}) {
  const down = higherDirection === 'down';
  const baseTs = 1796428800;
  const higherPts = down
    ? [
        { price: 126199.63, type: 'H', timestamp: baseTs - 90 * 86400, index: 0 },
        { price: 57800.19, type: 'L', timestamp: baseTs - 60 * 86400, index: 1 },
        { price: 87395.67, type: 'H', timestamp: baseTs - 30 * 86400, index: 2 },
        { price: 40832.87, type: 'L', timestamp: baseTs, index: 3 },
      ]
    : [
        { price: 40832.87, type: 'L', timestamp: baseTs - 90 * 86400, index: 0 },
        { price: 87395.67, type: 'H', timestamp: baseTs - 60 * 86400, index: 1 },
        { price: 57800.19, type: 'L', timestamp: baseTs - 30 * 86400, index: 2 },
        { price: 126199.63, type: 'H', timestamp: baseTs, index: 3 },
      ];
  const higherEndPrice = higherPts[higherPts.length - 1].price;
  const leg1EndPrice = down ? 51100.24 : 98000;
  const pbExtPrice = down ? 43675 : 112000;
  const bouncePrice = down ? 44943.77 : 109000;

  const higherTree = {
    pricePrecision: 2,
    primary: {
      patternId: higherPatternId,
      direction: higherDirection,
      klass: 'corrective',
      manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
      points: higherPts,
      score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: {
      structUp: down,
      swingExtreme: { price: leg1EndPrice, type: down ? 'H' : 'L', timestamp: baseTs + 4 * 86400 },
      swingChar: 'driving',
      invalidation: higherEndPrice,
    },
  };

  const recentLeg1Pts = down
    ? [
        { price: higherEndPrice, type: 'L', timestamp: baseTs, index: 0 },
        { price: 44997.69, type: 'H', timestamp: baseTs + 36000, index: 1 },
        { price: 42540.02, type: 'L', timestamp: baseTs + 72000, index: 2 },
        { price: 48266.67, type: 'H', timestamp: baseTs + 144000, index: 3 },
        { price: 46191.05, type: 'L', timestamp: baseTs + 216000, index: 4 },
        { price: leg1EndPrice, type: 'H', timestamp: baseTs + 288000, index: 5 },
      ]
    : [
        { price: higherEndPrice, type: 'H', timestamp: baseTs, index: 0 },
        { price: 115000, type: 'L', timestamp: baseTs + 36000, index: 1 },
        { price: 118000, type: 'H', timestamp: baseTs + 72000, index: 2 },
        { price: 105000, type: 'L', timestamp: baseTs + 144000, index: 3 },
        { price: 109000, type: 'H', timestamp: baseTs + 216000, index: 4 },
        { price: leg1EndPrice, type: 'L', timestamp: baseTs + 288000, index: 5 },
      ];

  const defaultUpPts = down
    ? [
        { price: leg1EndPrice, type: 'H', timestamp: baseTs + 288000 },
        { price: 45649.23, type: 'L', timestamp: baseTs + 324000 },
        { price: 48745.12, type: 'H', timestamp: baseTs + 360000 },
        { price: pbExtPrice, type: 'L', timestamp: baseTs + 432000 },
      ]
    : [
        { price: leg1EndPrice, type: 'L', timestamp: baseTs + 288000 },
        { price: 106000, type: 'H', timestamp: baseTs + 324000 },
        { price: 102000, type: 'L', timestamp: baseTs + 360000 },
        { price: pbExtPrice, type: 'H', timestamp: baseTs + 432000 },
      ];

  const ipsStruct = noInProgress
    ? {
        structUp: !down,
        swingExtreme: null,
        swingChar: null,
        upTree: null,
        pullback: null,
        invalidation: leg1EndPrice,
      }
    : {
        structUp: !down,
        swingExtreme: { price: pbExtPrice, type: down ? 'L' : 'H', timestamp: baseTs + 432000 },
        swingChar,
        upTree: upPatternId
          ? {
              primary: {
                patternId: upPatternId,
                points: upPoints || defaultUpPts,
                score: { verificationStatus: upVerified ? 'verified' : 'pending' },
              },
            }
          : null,
        pullback: hasPullback
          ? {
              from: { price: pbExtPrice, type: down ? 'L' : 'H', timestamp: baseTs + 432000 },
              to: { price: bouncePrice, type: down ? 'H' : 'L', timestamp: baseTs + 450000 },
            }
          : null,
        invalidation: leg1EndPrice,
      };

  const recentTree = {
    pricePrecision: 2,
    primary: {
      patternId: recentPrimaryPatternId,
      direction: down ? 'up' : 'down',
      klass: recentPrimaryPatternId === 'zigzag' ? 'corrective' : 'driving',
      manual: {
        label: recentPrimaryPatternId === 'zigzag' ? '单锯齿（Zigzag 5-3-5）' : '推动浪（标准 Impulse）',
        legs: recentPrimaryPatternId === 'zigzag' ? ['a', 'b', 'c'] : ['1', '2', '3', '4', '5'],
      },
      points: recentLeg1Pts,
      legs: recentLeg1Pts.slice(1).map((p, i) => ({ from: recentLeg1Pts[i].price, to: p.price })),
      score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: ipsStruct,
    assessment: { invalidation: leg1EndPrice },
  };

  const higherMeta = {
    product: 'BTC-USD',
    timeframe: '1d',
    pricePrecision: 2,
    lastClose: bouncePrice,
  };

  const recentResult = {
    mode: recentMode,
    tf: '1h',
    verifyTf: '5m',
    anchor: { finalLegName: 'c' },
    meta: {
      product: 'BTC-USD',
      timeframe: '1h',
      startUtc: new Date(baseTs * 1000).toISOString(),
      endUtc: new Date((baseTs + 453600) * 1000).toISOString(),
      pricePrecision: 2,
      lastClose: down ? 44931.47 : 109100,
    },
    tree: recentTree,
  };

  return { higherTree, higherMeta, recentResult };
}

test('buildHigherDegreeMapping 与 renderRecentBrief：三波锯齿调整(已验证+反抽中)输出真实含义、分支与紧凑子浪点位', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  recentResult.mapping = mapping;

  assert.equal(mapping.currentHigherKind, 'corrective');
  assert.match(mapping.currentHigherTranslation, /完整调整结构已验证/);
  assert.match(mapping.currentHigherTranslation, /43675 已具备见底结束调整的条件/);
  assert.match(mapping.currentHigherTranslation, /突破前极值 51100\.24 偏向开启大浪③上涨/);
  assert.match(mapping.currentHigherTranslation, /升级为更大复杂调整（如 w-x-y）/);
  assert.match(mapping.currentHigherTranslation, /跌破 40832\.87 则结构失效/);
  assert.ok(!mapping.currentHigherTranslation.endsWith('。'));

  const brief = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(brief, /\(a\) 51100\.24→45649\.23 \/ \(b\) 45649\.23→48745\.12 \/ \(c\) 48745\.12→43675/);
  assert.match(brief, /完整调整结构已验证/);
  assert.doesNotMatch(brief, /。。|，，/);
});

test('buildHigherDegreeMapping：三波调整(待验证+仍在延伸中)不误判见底并提示待拐点确认', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: false,
    hasPullback: false,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  assert.equal(mapping.currentHigherKind, 'corrective');
  assert.match(mapping.currentHigherTranslation, /尚未出现有效反抽拐点/);
  assert.match(mapping.currentHigherTranslation, /子浪待验证/);
  assert.match(mapping.currentHigherTranslation, /待出现止跌回撤确认/);
});

test('buildHigherDegreeMapping：收缩三角形输出尾声蓄势与突破/失效边界', () => {
  const triPts = [
    { price: 51100.24, type: 'H', timestamp: 1796700000 },
    { price: 44500, type: 'L', timestamp: 1796710000 },
    { price: 49200, type: 'H', timestamp: 1796720000 },
    { price: 45200, type: 'L', timestamp: 1796730000 },
    { price: 47800, type: 'H', timestamp: 1796740000 },
    { price: 43675, type: 'L', timestamp: 1796750000 },
  ];
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'triangle',
    upVerified: true,
    upPoints: triPts,
    hasPullback: false,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  assert.equal(mapping.currentHigherKind, 'triangle');
  assert.match(mapping.currentHigherTranslation, /收缩三角形整理/);
  assert.match(mapping.currentHigherTranslation, /三角形通常出现在调整尾声/);
  assert.match(mapping.currentHigherTranslation, /40832\.87/);
});

test('buildHigherDegreeMapping：结构待明输出区分五浪(a)浪与完整三波的观察边界', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: null,
    upPatternId: null,
    upVerified: false,
    hasPullback: false,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  assert.equal(mapping.currentHigherKind, 'unknown');
  assert.match(mapping.currentHigherTranslation, /暂无法区分是五浪 \(a\) 浪/);
  assert.match(mapping.currentHigherTranslation, /51100\.24/);
  assert.match(mapping.currentHigherTranslation, /40832\.87/);
});

test('buildHigherDegreeMapping 与 renderRecentBrief：尚无明显反向腿时解释首段延续且不报错', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    noInProgress: true,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  recentResult.mapping = mapping;
  assert.equal(mapping.currentHigherKind, 'none');
  assert.match(mapping.currentHigherTranslation, /尚未展开同级别反向回撤/);
  assert.match(mapping.currentHigherTranslation, /51100\.24/);
  assert.match(mapping.currentHigherTranslation, /40832\.87/);

  const brief = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(brief, /暂无明显在建新腿 → \*\*大级别语境\*\*：/);
  assert.doesNotMatch(brief, /。。/);
});

test('buildHigherDegreeMapping：大级别上涨见顶后下行首段（反向镜像）在五浪与三波下方向语义完全对称', () => {
  // 1) 五浪反抽
  const f5 = buildMappingFixture({
    higherDirection: 'up',
    swingChar: 'driving',
    upPatternId: 'impulse-strict',
    upVerified: true,
    hasPullback: true,
  });
  const m5 = R.buildHigherDegreeMapping(E, f5.higherTree, f5.higherMeta, f5.recentResult);
  assert.equal(m5.currentHigherKind, 'driving');
  assert.match(m5.currentHigherTranslation, /单锯齿的 \(a\) 浪/);
  assert.match(m5.currentHigherTranslation, /回踩 \(b\) 后仍有 \(c\) 浪上冲风险/);
  assert.match(m5.currentHigherTranslation, /一旦升破 126199\.63，才转化为日线直接续涨\/末浪延伸/);

  // 2) 三波反抽 + 回落
  const f3 = buildMappingFixture({
    higherDirection: 'up',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const m3 = R.buildHigherDegreeMapping(E, f3.higherTree, f3.higherMeta, f3.recentResult);
  assert.equal(m3.currentHigherKind, 'corrective');
  assert.match(m3.currentHigherTranslation, /112000 已具备见顶结束调整的条件/);
  assert.match(m3.currentHigherTranslation, /跌破前极值 98000 偏向开启大浪③下跌/);
  assert.match(m3.currentHigherTranslation, /升破 126199\.63 则结构失效/);
});

test('buildHigherDegreeMapping：终结楔形与 extending-final-leg 均给出清晰结构含义', () => {
  const diag = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'driving',
    upPatternId: 'diagonal-ending',
    upVerified: true,
    hasPullback: true,
  });
  const mDiag = R.buildHigherDegreeMapping(E, diag.higherTree, diag.higherMeta, diag.recentResult);
  assert.equal(mDiag.currentHigherKind, 'driving');
  assert.match(mDiag.currentHigherTranslation, /终结楔形/);
  assert.match(mDiag.currentHigherTranslation, /40832\.87/);

  const ext = buildMappingFixture({
    higherDirection: 'down',
    recentMode: 'extending-final-leg',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: false,
  });
  const mExt = R.buildHigherDegreeMapping(E, ext.higherTree, ext.higherMeta, ext.recentResult);
  assert.equal(mExt.currentHigherKind, 'extending-final-leg');
  assert.match(mExt.currentHigherTranslation, /c 浪内部子结构/);
  assert.match(mExt.currentHigherTranslation, /跌破 40832\.87 则确认日线 c 浪继续延伸/);
});

test('破局部极值未破大级别生死线：corrective 第 2 条与第 3 条给出否定止跌/延续或升级复杂调整语义（无 conditional targets 时）', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  recentResult.mapping = mapping;

  assert.match(
    mapping.currentHigherTranslation,
    /否定 43675 已止跌，转为原末段继续延伸或升级为更大复杂调整（如 w-x-y）并向下考验 40832\.87/,
  );

  const brief = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(brief, /破位 43675 否定止跌，回调延续考验大级别生死线 40832\.87/);
  assert.doesNotMatch(brief, /。。|，，/);
});

test('extractBreakExtremeTargets 与 renderRecentBrief：第 3 条仅带出落在局部极值与大级别生死线之间的延续目标，触发位不匹配时忽略', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  recentResult.mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);

  // 触发位匹配（43675）：保留 43294.11（位于 43675~40832.87 之间），过滤越过 40832.87 的 40455.18
  higherTree.inProgressStruct.pullback = {
    narrative: {
      higherDegree: { state: 'below' },
      extensionReading: {
        trigger: 43675,
        state: 'pending',
        forms: [
          {
            label: '单锯齿（a-b-c）',
            points: [{ price: 51100.24 }, { price: 45649.23 }],
            commons: [
              { price: 43294.11, reached: false, confluence: [{ label: '共振' }] },
              { price: 40455.18, reached: false, confluence: [] },
            ],
            time: { until: 1797966000 },
          },
        ],
      },
    },
  };
  const targets = R.extractBreakExtremeTargets(
    E,
    higherTree,
    recentResult.tree.inProgressStruct,
    recentResult.mapping.higherInvalidation,
  );
  assert.deepEqual(targets, [43294.11]);

  const brief = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(brief, /破位 43675 否定止跌，回调延续先看 43294\.11、再考验大级别生死线 40832\.87/);
  assert.doesNotMatch(brief, /40455\.18/);

  // 触发位偏差 >0.5% 时忽略
  higherTree.inProgressStruct.pullback.narrative.extensionReading.trigger = 46000;
  const mismatchTargets = R.extractBreakExtremeTargets(
    E,
    higherTree,
    recentResult.tree.inProgressStruct,
    recentResult.mapping.higherInvalidation,
  );
  assert.deepEqual(mismatchTargets, []);
  const briefMismatch = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(briefMismatch, /破位 43675 否定止跌，回调延续考验大级别生死线 40832\.87/);
  assert.doesNotMatch(briefMismatch, /43294\.11/);
});

test('破局部极值未破大级别生死线：反向镜像（higherDirection=up）及 driving / triangle / unknown 对称正确', () => {
  // 1) higherDirection='up' + corrective
  const upCorr = buildMappingFixture({
    higherDirection: 'up',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  upCorr.recentResult.mapping = R.buildHigherDegreeMapping(E, upCorr.higherTree, upCorr.higherMeta, upCorr.recentResult);
  assert.match(
    upCorr.recentResult.mapping.currentHigherTranslation,
    /若再升破 112000 但守住 126199\.63，则否定 112000 已止涨，转为原末段继续延伸或升级为更大复杂调整（如 w-x-y）并向上考验 126199\.63/,
  );
  const upBrief = R.renderRecentBrief(E, upCorr.recentResult, upCorr.higherMeta, upCorr.higherTree);
  assert.match(upBrief, /升破 112000 否定见顶，反抽延续考验大级别生死线 126199\.63/);
  assert.doesNotMatch(upBrief, /。。|，，/);

  // 2) driving（标准五浪 + 终结楔形）
  const drv5 = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'driving',
    upPatternId: 'impulse-strict',
    upVerified: true,
    hasPullback: true,
  });
  const mDrv5 = R.buildHigherDegreeMapping(E, drv5.higherTree, drv5.higherMeta, drv5.recentResult);
  assert.match(mDrv5.currentHigherTranslation, /若直接跌破 43675 但守住 40832\.87，则 \(a\) 浪延伸或已转入 \(c\) 浪下探并向下考验 40832\.87/);

  const drvDiag = buildMappingFixture({
    higherDirection: 'up',
    swingChar: 'driving',
    upPatternId: 'diagonal-ending',
    upVerified: true,
    hasPullback: true,
  });
  const mDrvDiag = R.buildHigherDegreeMapping(E, drvDiag.higherTree, drvDiag.higherMeta, drvDiag.recentResult);
  assert.match(mDrvDiag.currentHigherTranslation, /若再升破 112000 但守住 126199\.63 则末浪短暂延伸考验 126199\.63/);

  // 3) triangle
  const triPts = [
    { price: 51100.24, type: 'H', timestamp: 1796700000 },
    { price: 44500, type: 'L', timestamp: 1796710000 },
    { price: 49200, type: 'H', timestamp: 1796720000 },
    { price: 45200, type: 'L', timestamp: 1796730000 },
    { price: 47800, type: 'H', timestamp: 1796740000 },
    { price: 43675, type: 'L', timestamp: 1796750000 },
  ];
  const tri = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'triangle',
    upVerified: true,
    upPoints: triPts,
    hasPullback: false,
  });
  const mTri = R.buildHigherDegreeMapping(E, tri.higherTree, tri.higherMeta, tri.recentResult);
  assert.match(mTri.currentHigherTranslation, /若反向跌破 43675 但守住 40832\.87，则三角形收敛失效、转入更深调整考验 40832\.87/);

  // 4) unknown
  const unk = buildMappingFixture({
    higherDirection: 'down',
    swingChar: null,
    upPatternId: null,
    upVerified: false,
    hasPullback: false,
  });
  const mUnk = R.buildHigherDegreeMapping(E, unk.higherTree, unk.higherMeta, unk.recentResult);
  assert.match(mUnk.currentHigherTranslation, /若继续跌破 43675 则原回落延续并向下考验 40832\.87/);
});

test('selectRecentAnchor：刚形成的衰竭5浪（<1根主周期K线）自动回退 extending-final-leg，避免切进过短15m', () => {
  const day0 = 1796428800; // 40832.87
  const day4 = day0 + 4 * 86400; // 51100.24
  const day12 = day0 + 12 * 86400; // 42507 (truncated 5th)
  const higherTree = {
    primary: {
      patternId: 'impulse-strict',
      direction: 'down',
      klass: 'driving',
      truncated: true,
      manual: { label: '推动浪（标准 Impulse）', legs: ['1', '2', '3', '4', '5'] },
      points: [
        { price: 126199.63, type: 'H', timestamp: day0 - 70 * 86400, index: 0 },
        { price: 60000, type: 'L', timestamp: day0 - 40 * 86400, index: 5 },
        { price: 87395.67, type: 'H', timestamp: day0 - 20 * 86400, index: 10 },
        { price: 40832.87, type: 'L', timestamp: day0, index: 20 },
        { price: 51100.24, type: 'H', timestamp: day4, index: 25 },
        { price: 42507, type: 'L', timestamp: day12, index: 30 },
      ],
      score: { tier1: 0, tier2: 0, incompleteness: 0, truncated: 1, nonExtremeEnd: 1, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: {
      structUp: true,
      swingExtreme: { price: 45363, type: 'H', timestamp: day12 + 12 * 3600 },
      invalidation: 42507,
    },
  };
  // 距 42507 仅 14 小时（< 1 根 1d K 线），虽已有 14*4=56 根 15m，也应因主选为刚形成的衰竭5浪而回退拆末浪
  const anchor = R.selectRecentAnchor(E, higherTree, { mainTf: '1d', endTs: day12 + 14 * 3600 });
  assert.ok(anchor);
  assert.equal(anchor.mode, 'extending-final-leg');
  assert.equal(anchor.startTs, day4);
});

test('renderRecentBrief：当 pullbackExtreme 与 lastPivot 不同时第 2 条同时展示真正反抽/回撤极值与最近枢轴', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const baseTs = 1796428800;
  // 真实反抽高点 46185.45 与最近高点 44600 不同
  recentResult.tree.inProgressStruct.pullback.to = { price: 44600, type: 'H', timestamp: baseTs + 450000 };
  recentResult.meta.lastClose = 44247.45;
  recentResult.tree.currentWaveStructures = {
    ext: 43675,
    pullbackExtreme: { price: 46185.45, type: 'H', timestamp: baseTs + 440000 },
    lastPivot: { price: 44600, type: 'H', timestamp: baseTs + 450000 },
  };
  recentResult.mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  const briefDiff = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(briefDiff, /目前反抽\/回撤中（反抽高点 46185\.45 @ [^，）]+，最近高点 44600 @ [^，）]+，现 44247\.45）/);

  // 两者相同时只显示一个，不重复
  recentResult.tree.currentWaveStructures.pullbackExtreme = { price: 44600, type: 'H', timestamp: baseTs + 450000 };
  const briefSame = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(briefSame, /目前反抽\/回撤中（最近高点 44600 @ [^，）]+，现 44247\.45）/);
  assert.doesNotMatch(briefSame, /反抽高点/);
});

test('runRecentSubDegreeAnalysis：开启 isHistoricalEnd 时对盘中未走完尾柱截断，不泄漏 endTs 后极值', async () => {
  const day0 = Math.floor(Date.parse('2026-12-05T00:00:00Z') / 1000);
  const day11 = day0 + 11 * 86400; // 2026-12-16 00:00Z
  const endTs = day11 + 8 * 3600 + 1800; // 16:30+08:00（16:00 这一根 1h 柱走到一半）
  const higherTree = {
    pricePrecision: 2,
    primary: {
      patternId: 'zigzag',
      direction: 'down',
      klass: 'corrective',
      manual: { label: '单锯齿（Zigzag 5-3-5）', legs: ['a', 'b', 'c'] },
      points: [
        { price: 126199.63, type: 'H', timestamp: day0 - 30 * 86400, index: 0 },
        { price: 57800.19, type: 'L', timestamp: day0 - 15 * 86400, index: 1 },
        { price: 87395.67, type: 'H', timestamp: day0 - 5 * 86400, index: 2 },
        { price: 40832.87, type: 'L', timestamp: day0, index: 3 },
      ],
      score: { tier1: 0, tier2: 0, incompleteness: 0, verificationStatus: 'verified' },
    },
    alternates: [],
    inProgressStruct: {
      structUp: true,
      swingExtreme: { price: 51100.24, type: 'H', timestamp: day0 + 4 * 86400 },
      invalidation: 40832.87,
    },
  };
  const mockFetcher = async (_product, gran, s, e) => {
    const startSec = Math.floor(s.getTime() / 1000);
    const endSec = Math.floor(e.getTime() / 1000);
    const bars = [];
    for (let ts = startSec; ts <= endSec; ts += gran) {
      if (gran === 3600) {
        const isPartialTail = ts === day11 + 8 * 3600;
        // 完整收盘的 1h 柱曾打穿未来低点 41000（发生在 16:45，即 endTs 之后）
        bars.push({
          timestamp: ts,
          open: 44500,
          high: 45000 + (Math.sin(ts / 7200) * 500),
          low: isPartialTail ? 41000 : (ts === day0 ? 40832.87 : 43800),
          close: isPartialTail ? 41200 : 44400,
          volume: 100,
        });
      } else if (gran === 300) {
        // 5m 子柱在 endTs 前只到 44150，41000 在 endTs 之后
        bars.push({
          timestamp: ts,
          open: 44400,
          high: 44550,
          low: ts >= endTs ? 41000 : 44150,
          close: ts >= endTs ? 41200 : 44247.45,
          volume: 10,
        });
      }
    }
    return bars;
  };
  const res = await R.runRecentSubDegreeAnalysis({
    engine: E,
    verifierModule: require('../wave-subwave-verification'),
    higherTree,
    higherMeta: { product: 'BTC-USD', timeframe: '1d', pricePrecision: 2, source: 'Binance' },
    options: {
      product: 'BTC-USD',
      mainTf: '1d',
      source: 'binance',
      endTs,
      isHistoricalEnd: true,
      pricePrecision: 2,
      mainVerifyTf: 'off',
    },
    fetchCandlesFn: mockFetcher,
  });
  assert.ok(res && res.meta);
  assert.equal(res.meta.lastClose, 44247.45, '截断后 1h 尾柱收盘应来自 endTs 前 5m 子柱，而非未来 41200');
  assert.ok(res.meta.rangeLow >= 40832.87 && res.meta.lastClose > 44000);
});

test('renderCombinedOutlook 与 renderMarkdownReport：双层报告输出综合情景①②③、总结展望与时间上限，单层与反向镜像均准确', () => {
  // 1) 双层报告（1d + 1h）：含 46185.45、46770.89、43294.11 与时间上限
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const pts = higherTree.primary.points;
  const bh = E.bounceHypotheses(pts, 'driving', 51100.24);
  bh.lean = 'three';
  higherTree.assessment = {
    structDir: 'down',
    invalidation: 40832.87,
    bounceHyp: bh,
  };
  const untilTs = Math.floor(Date.parse('2026-12-22T19:00:00Z') / 1000);
  higherTree.inProgressStruct.pullback = {
    fibTargets: [0.382, 0.5, 0.618].map((m) => ({ mult: m, price: 51100.24 - (51100.24 - 40832.87) * m })),
    from: { price: 51100.24, type: 'H', timestamp: 1796774400 },
    to: { price: 43675, type: 'L', timestamp: 1796800000 },
    currentLegDir: 'down',
    narrative: {
      swingExtreme: { price: 51100.24 },
      higherDegree: {
        state: 'below',
        bounce: { price: 46185.45 },
        extreme: { price: 51100.24 },
        aEnd: { price: 43675 },
        line70: 48872.67,
        regularCap: 51100.24,
        xPct: 0.34,
      },
      structureLine: 43675,
      reboundConfirmation: {
        tf: '1h',
        high: { price: 51100.24, timestamp: 1796774400 },
        low: { price: 43675, timestamp: 1796800000 },
        fib236: 45427.36,
        next: { key: 'degree', price: 46770.89 },
        lines: [{
          key: 'degree',
          price: 46770.89,
          crossed: false,
          bounce: { depth: 3095.89, from: 45649.23, to: 48745.12 },
        }],
      },
      extensionReading: {
        trigger: 43675,
        state: 'pending',
        forms: [
          {
            label: '双锯齿（w-x-y）',
            points: [{ price: 51100.24 }, { price: 45649.23 }],
            commons: [
              { price: 43294.11, reached: false, confluence: [{ label: '共振' }] },
              { price: 40455.18, reached: false, confluence: [] },
            ],
            time: { until: untilTs },
          },
        ],
      },
    },
  };
  higherTree.currentWaveStructures = {
    ext: 51100.24,
    pullbackExtreme: { price: 43675, type: 'L', timestamp: 1796800000 },
    lastPivot: { price: 44600, type: 'H', timestamp: 1796850000 },
    structures: [
      {
        id: 'cont-impulse-3',
        label: '直接续跌·反弹已见顶(末浪延伸)',
        tendency: '看跌',
        directContinuation: true,
        tier1: 0,
        legs: [{ name: '反弹', from: 40832.87, to: 51100.24, status: '完成' }, { name: '续跌', from: 51100.24, to: 43675, status: '⏳进行中' }],
        currentWave: '续跌（进行中）',
        projection: [
          { mult: 0.618, price: 31929.07, log: true },
          { mult: 1, price: 23874.98, log: true },
          { mult: 1.618, price: 14917.85, log: true },
        ],
        invalidation: { price: 51100.24, reason: '升破 51100.24 则直接续跌证伪' },
      },
    ],
  };

  recentResult.meta.lastClose = 44247.45;
  recentResult.tree.currentWaveStructures = {
    ext: 43675,
    pullbackExtreme: { price: 46185.45, type: 'H', timestamp: 1796820000 },
    lastPivot: { price: 44600, type: 'H', timestamp: 1796850000 },
    structures: [],
  };
  recentResult.mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);

  const outlook = R.renderCombinedOutlook(E, higherTree, higherMeta, recentResult);
  assert.match(outlook, /^## 综合情景与盯盘总结/);
  assert.match(outlook, /1\. \*\*情景①（偏多\/突破确认）\*\*：守住 \*\*43675\*\*，先看突破反抽前高 \*\*46185\.45\*\*（延续上攻）、站上反弹确认位 \*\*46770\.89\*\*（确认止跌），进一步突破前极值 \*\*51100\.24\*\*/);
  assert.match(outlook, /2\. \*\*情景②（偏空\/破位续跌）\*\*：若跌破 \*\*43675\*\*.*43294\.11.*40832\.87.*31929\.07 \/ 23874\.98 \/ 14917\.85（对数）/);
  assert.match(outlook, /3\. \*\*情景③（区间震荡\/复杂整理）\*\*：.*43675 ~ 51100\.24.*近端留意反抽前高 \*\*46185\.45\*\* 得失.*双锯齿上限 \*\*2026-12-23 03:00\*\*/);
  assert.match(outlook, /4\. \*\*总结与展望\*\*（日线\+1小时线）：现价 \*\*44247\.45\*\*.*43675.*46185\.45 \/ 46770\.89.*51100\.24.*40832\.87/);
  assert.doesNotMatch(outlook, /\||可能的转折时间窗|不构成买卖建议|非投资建议|。。|，，/);

  // 1b) 仅存在 pullbackExtreme（例如反弹确认线已过、next 直接等于 51100.24）时不误写反弹确认位 / 短线止跌
  recentResult.tree.currentWaveStructures.pullbackExtreme = { price: 45864.09, type: 'H', timestamp: 1796820000 };
  higherTree.inProgressStruct.pullback.narrative.reboundConfirmation.next = { key: 'origin', price: 51100.24 };
  const pivotOnlyOutlook = R.renderCombinedOutlook(E, higherTree, higherMeta, recentResult);
  assert.match(pivotOnlyOutlook, /1\. \*\*情景①（偏多\/突破确认）\*\*：守住 \*\*43675\*\*，先看突破反抽前高 \*\*45864\.09\*\*（延续上攻），进一步突破前极值 \*\*51100\.24\*\*/);
  assert.doesNotMatch(pivotOnlyOutlook, /反弹确认位|短线止跌/);
  assert.match(pivotOnlyOutlook, /3\. \*\*情景③（区间震荡\/复杂整理）\*\*：.*近端留意反抽前高 \*\*45864\.09\*\* 得失/);

  // 1c) 仅存在 reboundConfirmation.next 时标为反弹确认位（确认止跌）
  recentResult.tree.currentWaveStructures.pullbackExtreme = { price: 43675, type: 'L', timestamp: 1796800000 };
  higherTree.inProgressStruct.pullback.narrative.reboundConfirmation.next = { key: 'degree', price: 46770.89 };
  const confirmOnlyOutlook = R.renderCombinedOutlook(E, higherTree, higherMeta, recentResult);
  assert.match(confirmOnlyOutlook, /1\. \*\*情景①（偏多\/突破确认）\*\*：守住 \*\*43675\*\*，先看站上反弹确认位 \*\*46770\.89\*\*（确认止跌），进一步突破前极值 \*\*51100\.24\*\*/);
  assert.doesNotMatch(confirmOnlyOutlook, /反抽前高/);
  assert.match(confirmOnlyOutlook, /3\. \*\*情景③（区间震荡\/复杂整理）\*\*：.*近端留意反弹确认位 \*\*46770\.89\*\* 得失/);

  // 还原夹具状态用于后续单层报告测试
  recentResult.tree.currentWaveStructures.pullbackExtreme = { price: 46185.45, type: 'H', timestamp: 1796820000 };

  const fullMd = E.renderMarkdownReport(
    { ...higherMeta, lastClose: 44247.45, rangeHigh: 126199.63, rangeLow: 40832.87 },
    higherTree,
    null,
    { recent: recentResult },
  );
  assert.equal((fullMd.match(/不构成买卖建议|非投资建议/g) || []).length, 1);
  assert.ok(fullMd.indexOf('## 综合情景与盯盘总结') > fullMd.indexOf('## 近期精细分析'));
  assert.ok(fullMd.indexOf('## 综合情景与盯盘总结') < fullMd.indexOf('<details><summary>大级别技术细节'));

  // 2) 单层报告（recentResult = null）同样输出收口块，且无重复免责声明
  const singleMd = E.renderMarkdownReport(
    { ...higherMeta, lastClose: 44247.45, rangeHigh: 126199.63, rangeLow: 40832.87 },
    higherTree,
    null,
    {},
  );
  assert.match(singleMd, /## 综合情景与盯盘总结/);
  assert.equal((singleMd.match(/不构成买卖建议|非投资建议/g) || []).length, 1);

  // 3) 反向镜像（higherDirection = 'up'）：多空措辞完全对称
  const upFix = buildMappingFixture({
    higherDirection: 'up',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const upBh = E.bounceHypotheses(upFix.higherTree.primary.points, 'corrective', 98000);
  upBh.lean = 'b';
  upFix.higherTree.assessment = { structDir: 'up', invalidation: 126199.63, bounceHyp: upBh };
  const upOutlook = R.renderCombinedOutlook(E, upFix.higherTree, upFix.higherMeta, upFix.recentResult);
  assert.match(upOutlook, /1\. \*\*情景①（偏空\/破位确认）\*\*：守住 \*\*112000\*\*，进一步跌破前极值 \*\*98000\*\*/);
  assert.match(upOutlook, /2\. \*\*情景②（偏多\/突破续涨）\*\*：若升破 \*\*112000\*\*.*向上考验大级别生死线 \*\*126199\.63\*\*/);
  assert.match(upOutlook, /3\. \*\*情景③（区间震荡\/复杂整理）\*\*：.*98000 ~ 112000/);
  assert.match(upOutlook, /4\. \*\*总结与展望\*\*（日线\+1小时线）：.*\*\*126199\.63\*\* 为日线结构总生死线（升破即原结构失效）/);
});

test('renderRecentBrief：provisional 微小尾点（回折 <15%）不显示在简报第 2 条，大幅 provisional 仍保留', () => {
  const { higherTree, higherMeta, recentResult } = buildMappingFixture({
    higherDirection: 'down',
    swingChar: 'corrective',
    upPatternId: 'zigzag',
    upVerified: true,
    hasPullback: true,
  });
  const baseTs = 1796428800;
  recentResult.tree.inProgressStruct.swingExtreme = { price: 42507, type: 'L', timestamp: baseTs + 420000 };
  recentResult.tree.inProgressStruct.pullback.to = { price: 45692.81, type: 'L', timestamp: baseTs + 450000, provisional: true };
  recentResult.meta.lastClose = 45788.93;
  recentResult.tree.currentWaveStructures = {
    ext: 42507,
    pullbackExtreme: { price: 45864.09, type: 'H', timestamp: baseTs + 440000 },
    lastPivot: { price: 45692.81, type: 'L', timestamp: baseTs + 450000 },
  };
  recentResult.mapping = R.buildHigherDegreeMapping(E, higherTree, higherMeta, recentResult);
  const briefFiltered = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(briefFiltered, /目前反抽\/回撤中（反抽高点 45864\.09 @ [^，）]+，现 45788\.93）/);
  assert.doesNotMatch(briefFiltered, /最近低点 45692\.81/);

  // 大幅 provisional 折返 (>= 15%)：45864.09 → 45000 (25.7%) 仍同时显示反抽高点与最近低点
  recentResult.tree.inProgressStruct.pullback.to = { price: 45000, type: 'L', timestamp: baseTs + 450000, provisional: true };
  recentResult.tree.currentWaveStructures.lastPivot = { price: 45000, type: 'L', timestamp: baseTs + 450000 };
  const briefKept = R.renderRecentBrief(E, recentResult, higherMeta, higherTree);
  assert.match(briefKept, /目前反抽\/回撤中（反抽高点 45864\.09 @ [^，）]+，最近低点 45000 @ [^，）]+，现 45788\.93）/);
});



