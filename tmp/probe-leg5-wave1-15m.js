'use strict';
// 探针：用 Binance 15m 数据补验 BTC 第(5)腿内部浪1（74967.97→76305.99，2026-09-15 18:00–19:00 UTC）
// 的 impulse|leading 角色。复现 wave-subwave-verification 的级联路径（finestTf='15m'）。
const E = require('../analyze-wave-tree');
const { createSubwaveVerifier } = require('../wave-subwave-verification');
const { getCandles } = require('../candle-cache');
const { fetchBinancePage, BINANCE_GRANULARITIES } = require('../binance-candle-transport');

(async () => {
  // 覆盖整条第(5)腿窗口（端点定位需要完整 1h 桶），15m 粒度
  const start = new Date(1789430400 * 1000); // 2026-09-15T18:00Z（腿起点）
  const end = new Date((1789948800 + 86400) * 1000); // 2026-09-22T00:00Z（覆盖终点所在完整日线桶）
  const bars = await getCandles('BTCUSDT', 900, start, end, {
    source: 'binance', transport: fetchBinancePage, granularities: BINANCE_GRANULARITIES,
  });
  console.log('15m bars:', bars.length, 'fetchErrors:', JSON.stringify(bars.fetchErrors || []));
  if (!bars.length) { console.log('无 15m 数据，终止'); return; }

  const v = createSubwaveVerifier(E, { hourly: bars, mainTf: '1d', finestTf: '15m', pricePrecision: 2 });

  // 目标段：1h 拆解里的内部浪1
  const from = { timestamp: 1789495200, index: 0, type: 'L', price: 74967.97 }; // 18:00Z
  const to = { timestamp: 1789498800, index: 1, type: 'H', price: 76305.99 };   // 19:00Z
  const ev = v.evaluate(from, to, 'impulse|leading', '1h');
  console.log('\n== 内部浪1 impulse|leading ==');
  console.log('status:', ev.status, '| reason:', ev.reason);
  console.log('located:', JSON.stringify(ev.located || null));
  for (const a of ev.attempts || []) {
    console.log(`attempt ${a.timeframe}: ${a.status} pivots=${a.pivotCount} pattern=${a.patternId || '-'} proven=${a.provenRoles}/${a.requiredRoles} limited=${a.searchLimited}`);
    if (a.structure && a.structure.points) console.log('  points:', a.structure.points.map(p => `${p.type} ${p.price} @${new Date(p.timestamp * 1000).toISOString().slice(5, 16)}`).join(' → '));
    for (const x of (a.structure && a.structure.evidence) || []) console.log(`  leg ${x.legLabel} [${x.role}] ${x.status} ${x.reason || ''}`);
    for (const viol of a.violations || []) console.log('  violation:', JSON.stringify(viol));
  }

  // 对照：整条第(5)腿在 finestTf='15m' 下能否整体升级为 verified
  const legFrom = { timestamp: 1789430400, index: 345, type: 'L', price: 74967.97 };
  const legTo = { timestamp: 1789948800, index: 351, type: 'H', price: 87395.67 };
  const leg = v.evaluate(legFrom, legTo, 'impulse|ending', '1d');
  console.log('\n== 整条第(5)腿 impulse|ending（finestTf=15m）==');
  console.log('status:', leg.status, '| reason:', leg.reason);
  for (const a of leg.attempts || []) {
    console.log(`attempt ${a.timeframe}: ${a.status} pivots=${a.pivotCount} pattern=${a.patternId || '-'} proven=${a.provenRoles}/${a.requiredRoles} limited=${a.searchLimited}`);
    for (const x of (a.structure && a.structure.evidence) || []) console.log(`  leg ${x.legLabel} [${x.role}] ${x.status} ${x.reason || ''}`);
  }
})().catch(e => { console.error(e); process.exit(1); });