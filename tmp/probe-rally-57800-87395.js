// 探针：57800.19→87395.67 上冲腿的全形态竞争（与真实报告同路径：日线树 + 小时线复核）
// 数据用离线夹具：日线 btcusdt-1d-20261025.json + 浪(1) 小时线 btcusdt-1h-wave1-202607.json
const E = require('../analyze-wave-tree.js');
const { buildVerifiedCountTree } = require('../wave-subwave-verification');

(async () => {
  const hourly = require('../tests/fixtures/btcusdt-1h-wave1-202607.json');
  const candles = require('../tests/fixtures/btcusdt-1d-20261025.json').map((v, index) => ({ ...v, index }));
  const fine = E.anchorBoundaryExtremes(candles, E.detectPivots(candles, 1, {}));
  const { tree } = await buildVerifiedCountTree(E, fine, candles, {
    maxDepth: 5, beamK: 3, product: 'BTC-USD', mainTf: '1d',
    fetchHourly: async (_, g, a, b) => hourly.filter((x) => x.timestamp >= a.getTime() / 1000 && x.timestamp <= b.getTime() / 1000),
  });
  const ips = tree.inProgressStruct;
  console.log('swingChar:', ips.swingChar, '| 极值:', ips.swingExtreme.price);
  const up = ips.upTree;
  const all = [up.primary, ...(up.alternates || [])].filter(Boolean);
  console.log(`候选数：${all.length}\n`);
  const fmt = (x) => (typeof x === 'string' ? x : x.desc || x.msg || x.id || JSON.stringify(x));
  const shown = new Set();
  let rank = 0;
  for (const c of all) {
    const s = c.score || {};
    const key = c.patternId; // 按形态族去重，每族只留排名最前的一套切分
    if (shown.has(key)) continue;
    shown.add(key);
    rank++;
    const failed = (s.failed || []).map((f) => `${fmt(f)}${f.overshoot ? `(越界${Number(f.overshoot).toFixed(3)})` : ''}`);
    const grammar = (s.grammarNotes || []).map(fmt);
    console.log(`#${rank} ${c.patternId} [${c.klass}] ${c.label || ''}｜硬违规=${s.tier1} 越界和=${Number(s.tier2 || 0).toFixed(3)} 指引命中=${-(s.tier3 || 0)} 跨级别=${s.tier4} 复杂度=${s.complexity}｜验证=${s.verificationStatus}`);
    console.log(`    已证角色=${s.provenRoles}/${s.requiredRoles} pendingRatio=${Number(s.pendingRatio || 0).toFixed(3)}`);
    if (rank <= 2 && c.evidence) {
      for (const e of c.evidence) {
        console.log(`    腿${e.legLabel || '?'} [${e.role}] ${e.status}｜采用=${e.adoptedPatternId || '-'}@${e.adoptedTimeframe || '-'}｜${e.from.price}→${e.to.price}`);
        console.log(`      原因: ${e.reason || '-'}`);
        for (const a of e.attempts || []) console.log(`      尝试 ${a.timeframe}: ${a.status}${a.reason ? '｜' + a.reason : ''}${a.pivotCount ? '｜' + a.pivotCount + '枢轴' : ''}`);
      }
    }
    console.log(`    腿: ${(c.points || []).map((p) => p.price).join(' → ')}`);
    if (failed.length) console.log(`    硬规则失败: ${failed.join(' | ')}`);
    if (grammar.length) console.log(`    文法: ${grammar.join(' | ')}`);
  }
})().catch((e) => { console.error(e); process.exit(1); });