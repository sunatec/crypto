'use strict';

/**
 * 波浪计数引擎（递归拆解 + 最佳拟合）—— 独立并行模块。
 *
 * 设计依据：
 *   - openspec/changes/rebuild-wave-tree-best-fit-engine/（grilling 定稿 Q1–Q18，M1–M4 架构基线）
 *   - openspec/changes/rank-competing-wave-counts/（搜索补全 / 顶层区间焊死解开 / 排名数法输出）
 * 定位：以《波浪理论详解》全部可计算知识为准绳的「最佳拟合浪型识别器」，产出：
 *   ① 一条「最大级别 → 当前所处浪型」的计数树（主链 + 每层备选 + 进行中预期）；
 *   ② 顶层「排名数法表」：同一段行情按吻合度排出主选1+备选3的完整数法竞争结果，
 *      候选池含两种框架——框架A（区间止于全局极值，已完成）、框架B（区间延伸到
 *      now，表达"当前走势可能是更高级别、尚未走完的浪的内部子腿"），同一把尺排名
 *      （框架B候选带未完成度惩罚，防止半成品因"还没机会违规"而虚高）。
 *
 * 对旧文件 analyze-wave-manual.js 采「采石场，非依赖」策略：
 *   - 管道（取数/枢轴/度量/通道/斐波，理论中立）直接 require 复用；
 *   - 形态规则的「内容」搬进本文件的新判据层（test 返回 {pass, overshoot}）；
 *   - legShape 家族与滑窗/固定三档（scan 系列、DEGREE_CONFIGS）不搬，被递归取代。
 *
 * 关键内部机制（rank-competing-wave-counts，见该 change 的 design.md 详解）：
 *   - segmentations()：显著性短名单（拓扑存活序）+ 交替子序列穷举，每形态可回多套
 *     合法切分（而非单一贪心坍缩），交给 decompose() 逐套打分排名；
 *   - decompose()：两段式 beam——先用不含子树的基础分粗排前沿，只对少数幸存者才
 *     递归展开子树（否则多解搜索会让分支因子随深度指数放大），并按「区间+角色+
 *     深度」记忆化缓存跨候选共享的重复子树计算；
 *   - buildCountTree()：framework A（directionalTopSpan）与 framework B
 *     （directionalSpanToNow，仅当其严格长于A时才计算）并行拆解，供排名表合并。
 */

// ---- 复用旧模块的管道（plumbing，理论中立）----
const manual = require('./analyze-wave-manual.js');
const book = require('./wave-book-validation.js');
// 多市场数据源（add-stock-data-sources）：美股 Twelve Data、A 股东方财富
const marketData = require('./market-data.js');
const { getCandles } = require('./candle-cache.js');
const { fetchBinancePage, fetchBinanceTickSize, binanceSymbol, BINANCE_GRANULARITIES } = require('./binance-candle-transport.js');
const spikeDetection = require('./spike-detection.js');
const recentAnalysis = require('./recent-subdegree-analysis.js');

const SOURCE_LABELS = {
  coinbase: 'Coinbase Exchange candles API',
  binance: 'Binance 现货 K线 API（USDT 计价）',
  twelvedata: 'Twelve Data time_series API',
  eastmoney: '东方财富 K线 API',
};

// Binance 现货原生支持全部所需周期，日内/日线直接原生取（不合成）；周/月/年从日线无损派生，
// 避开变长月份与周起始日在固定秒网格缓存里的对齐问题（与大级别背景「清洗后日线→聚合」同源）。
const BINANCE_NATIVE_GRANULARITY = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
function binanceFetchPlan(tfKey, tf) {
  const native = BINANCE_NATIVE_GRANULARITY[tfKey];
  if (native) return { gran: native, aggTf: { fetchGranularity: native, aggregate: 'none' } };
  return { gran: 86400, aggTf: tf }; // 1w/1m/1y：取日线再按既有聚合派生
}

/**
 * 截断落在 endTs 处的未走完尾柱：仅用严格收盘于 endTs 之前的子柱重算 OHLCV，绝不泄漏未来极值。
 */
function clipPartialTailCandle(candles, { barSec, endTs, finerCandles = [], finerBarSec = 0 } = {}) {
  const list = Array.isArray(candles)
    ? candles.filter((c) => c && Number.isFinite(c.timestamp) && (!Number.isFinite(endTs) || c.timestamp <= endTs))
    : [];
  if (!list.length || !Number.isFinite(barSec) || !Number.isFinite(endTs) || barSec <= 0) return list;
  const last = list[list.length - 1];
  if (endTs >= last.timestamp + barSec) return list;
  if (endTs <= last.timestamp) return list.slice(0, -1);

  const step = Number.isFinite(finerBarSec) && finerBarSec > 0 ? finerBarSec : 0;
  const sub = step > 0 && Array.isArray(finerCandles)
    ? finerCandles
        .filter((c) => c && Number.isFinite(c.timestamp) && c.timestamp >= last.timestamp && c.timestamp + step <= endTs)
        .sort((a, b) => a.timestamp - b.timestamp)
    : [];
  if (sub.length > 0) {
    const built = {
      ...last,
      timestamp: last.timestamp,
      open: sub[0].open,
      high: Math.max(...sub.map((c) => c.high)),
      low: Math.min(...sub.map((c) => c.low)),
      close: sub[sub.length - 1].close,
      volume: sub.reduce((s, c) => s + (Number.isFinite(c.volume) ? c.volume : 0), 0),
    };
    return [...list.slice(0, -1), built];
  }
  return list.length > 1 ? list.slice(0, -1) : list;
}

/**
 * 历史盘中回测（--end 早于当前）时，若尾柱尚未完整收盘，拉取细周期并截断重算尾柱；实时 --end now 不触发。
 */
async function clipHistoricalTailIfNeeded(candles, { barSec, endTs, nowSec = Math.floor(Date.now() / 1000), fetchFinerFn } = {}) {
  const list = Array.isArray(candles)
    ? candles.filter((c) => c && Number.isFinite(c.timestamp) && (!Number.isFinite(endTs) || c.timestamp <= endTs))
    : [];
  if (!Number.isFinite(endTs) || endTs >= nowSec - 60 || !Number.isFinite(barSec) || barSec <= 300) {
    return list;
  }
  if (!list.length) return list;
  const last = list[list.length - 1];
  if (endTs >= last.timestamp + barSec) return list;
  if (endTs <= last.timestamp) return list.slice(0, -1);

  const finerBarSec = (barSec >= 14400 && (endTs - last.timestamp) >= 900) ? 900 : 300;
  let finerCandles = [];
  if (typeof fetchFinerFn === 'function') {
    try {
      const res = await fetchFinerFn(finerBarSec, new Date(last.timestamp * 1000), new Date(endTs * 1000));
      if (Array.isArray(res)) finerCandles = res;
    } catch (_) {
      finerCandles = [];
    }
  }
  return clipPartialTailCandle(list, { barSec, endTs, finerCandles, finerBarSec });
}
const {
  fetchCandles,
  transformCandles,
  computeATR,
  detectPivots,
  anchorBoundaryExtremes,
  computeMeasures,
  rangeExtreme,
  TIMEFRAMES,
  // 书02章 艾略特通道（复用老模块按本书的实现）
  buildChannel,
  channelTypeFor,
  channelExitHint,
} = manual;

// ============================================================
// 0. 本地小工具（旧模块未导出的 safeRatio/absLen 等，均为理论中立的算术）
// ============================================================

function safeRatio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

function absLen(a, b) {
  return Math.abs(Number(b.price) - Number(a.price));
}

const MAX_PRICE_DECIMALS = 12;

/** 返回一个数实际需要的小数位数（兼容 1e-8），并限制异常浮点尾数。 */
function decimalPlaces(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const s = String(n).toLowerCase();
  const [coefficient, exponentText] = s.split('e');
  const exponent = exponentText == null ? 0 : Number(exponentText);
  const fractionLength = (coefficient.split('.')[1] || '').length;
  return Math.max(0, Math.min(MAX_PRICE_DECIMALS, fractionLength - exponent));
}

/** Coinbase quote_increment 优先；没有元数据时，从本次 OHLC 的实际精度推断。 */
function inferPricePrecision(candles) {
  let precision = 0;
  for (const candle of candles || []) {
    for (const key of ['open', 'high', 'low', 'close']) {
      const places = decimalPlaces(candle && candle[key]);
      if (places != null) precision = Math.max(precision, places);
    }
  }
  return Math.min(MAX_PRICE_DECIMALS, precision);
}

function resolvePricePrecision(quoteIncrement, candles) {
  const increment = Number(quoteIncrement);
  if (Number.isFinite(increment) && increment > 0) return decimalPlaces(increment);
  return inferPricePrecision(candles);
}

/** 价格统一出口：按产品精度四舍五入，但去掉无意义的末尾 0。 */
function formatPrice(value, precision) {
  if (value == null) return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const inferred = decimalPlaces(n);
  const digits = Number.isInteger(precision)
    ? Math.max(0, Math.min(MAX_PRICE_DECIMALS, precision))
    : inferred;
  const text = n.toFixed(digits == null ? 0 : digits).replace(/(?:\.0+|(\.\d*?[1-9])0+)$/, '$1');
  return text === '-0' ? '0' : text;
}

/** 产品元数据是增强项：失败时主流程会回退到 K 线精度，不阻断分析。 */
async function fetchQuoteIncrement(product, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(`https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'wave-tree-analyzer/1.0', Accept: 'application/json' },
    });
    if (!res || !res.ok) return null;
    const data = await res.json();
    const increment = data && data.quote_increment;
    return Number.isFinite(Number(increment)) && Number(increment) > 0 ? String(increment) : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function legIndexTime(p0, p1) {
  return Math.max(1, Math.abs(p1.index - p0.index));
}

// ============================================================
// 1. 判据契约（Q6/Q3 的地基）：test 返回 { pass, overshoot }
// ============================================================
//
// overshoot = 违反时「相对阈值归一化的越界距离」，通过时为 0。
//   · 比率规则：超出 [lo,hi] 区间的量 ÷ 区间宽度（单侧则 ÷ 阈值）。
//   · 形态规则（闸门）：归一化价格距离 ÷ 参考浪幅。
// 这样拟合分才能在 tier2 累加「违反有多重」，并支撑 near-miss 可解释。

const LAYER_ORDER = { pattern: 0, ratio: 1, time: 2 };

// 越界超过此归一化阈值即算「严重违规/致命伤」（书外工程阈值，可后审调整）。
const SEVERE_OVERSHOOT = 0.5;

// 文法违规（子腿性格无法胜任所需角色）在 tier2(越界和) 里的固定权重（structured-wave-report §2.4）。
// 此前文法违规只计 tier1 条数、tier2 记 0，导致"结构性格不对"的候选在越界维度白占便宜、平票压过
// "仅差一丝比例"的候选。给它一个权重后，"腿性格根本不对"这类结构硬伤不再被当作比小比例越界更轻。
// 取 0.25：重于常见的小比例越界(如 0.5%~2%)，与较大比例越界(~19%)量级相当；可后审标定。
const GRAMMAR_OVERSHOOT = 0.25;

/**
 * 比率型判据的归一化结果：要求 r ∈ [lo, hi]（hi 可为 Infinity 表示单侧）。
 */
function normRange(r, lo, hi, { inclusiveMin = true, inclusiveMax = true } = {}) {
  if (r === null || !Number.isFinite(r)) return { pass: false, overshoot: 1 };
  const hasHi = Number.isFinite(hi);
  const width = hasHi ? (hi - lo) : Math.abs(lo);
  const denom = width > 0 ? width : 1;
  if (r < lo || (!inclusiveMin && r === lo)) return { pass: false, overshoot: Math.max(1e-9, (lo - r) / denom) };
  if (hasHi && (r > hi || (!inclusiveMax && r === hi))) return { pass: false, overshoot: Math.max(1e-9, (r - hi) / denom) };
  return { pass: true, overshoot: 0 };
}

/**
 * 闸门型判据的归一化结果：pass 为布尔，margin 为违反时的越界量，ref 为归一化参考浪幅。
 */
function normGate(pass, margin, ref) {
  if (pass) return { pass: true, overshoot: 0 };
  const denom = Number.isFinite(ref) && ref > 0 ? ref : 1;
  return { pass: false, overshoot: Math.abs(margin) / denom };
}

/**
 * 判据工厂。test(ctx) MUST 返回 { pass, overshoot }。
 * 指引可只关心 pass（overshoot 恒 0），仍走同一契约以便统一求值。
 */
function makeJudge(id, layer, desc, test, options = {}) {
  return {
    id,
    layer,
    basis: options.basis || null,
    desc,
    test,
    kind: options.kind || 'rule', // 'rule' | 'guideline'
    // 书§3.6：只有各浪型「验证手册」（§4.1/§5.1/§6.2/§7.1）里的规则是硬规则；手册外的正文条款与
    // 引擎自加闸门为 'auxiliary'——不计违规、不判无效，排序排在指引之后（demote-non-manual-rules）。
    source: options.source || 'manual', // 'manual' | 'auxiliary'
    ...(options.basisRef ? { basisRef: options.basisRef } : {}),
  };
}

function safeTest(judge, ctx) {
  try {
    const res = judge.test(ctx);
    if (res && typeof res === 'object' && 'pass' in res) {
      return { pass: Boolean(res.pass), overshoot: Number.isFinite(res.overshoot) ? res.overshoot : (res.pass ? 0 : 1), ...(res.undetermined ? {undetermined:true,reason:res.reason} : {}) };
    }
    // 兼容返回裸布尔的指引
    return { pass: Boolean(res), overshoot: 0 };
  } catch (err) {
    return { pass: false, overshoot: 1 };
  }
}

// ============================================================
// 2. 拟合分（Q6=a + Q11=b）：分层字典序 + 优雅降级（Q3=b）
// ============================================================
//
// 排序键（全部升序，越小越优，tier4 例外为「命中越多越优」→ 比较时降序）：
//   tier1 = 违反硬规则条数
//   tier2 = 违反规则的越界距离之和
//   tier3 = 形态内指引未命中率 (1 - 命中率)
//   tier4 = 跨级别指引命中数（交替/父子斐波/通道/浪个性）—— 仅平局裁决，M3 填充

function scoreCandidate(ctx, m) {
  const rules = m.rules.slice().sort((a, b) => LAYER_ORDER[a.layer] - LAYER_ORDER[b.layer]);

  const failed = [], pendingRules=[], auxFailed=[];
  let overshootSum = 0;
  for (const r of rules) {
    const res = safeTest(r, ctx);
    if(res.undetermined) { pendingRules.push({id:r.id,desc:r.desc,layer:r.layer,reason:res.reason});continue; }
    if (!res.pass && r.source === 'auxiliary') {
      auxFailed.push({ id: r.id, layer: r.layer, desc: r.desc, overshoot: res.overshoot, source: 'auxiliary', basisRef: r.basisRef || null });
      continue;
    }
    if (!res.pass) {
      failed.push({ id: r.id, layer: r.layer, desc: r.desc, overshoot: res.overshoot });
      overshootSum += res.overshoot;
    }
  }

  const guidelines = m.guidelines || [];
  const hits = [];
  const guideHits = { pattern: 0, ratio: 0, time: 0 };
  for (const g of guidelines) {
    if (safeTest(g, ctx).pass) {
      hits.push({ id: g.id, desc: g.desc, layer: g.layer });
      guideHits[g.layer] += 1;
    }
  }
  const total = guidelines.length;

  return {
    manual: m, pendingRules,
    // 严重违规数：越界>SEVERE_OVERSHOOT 的硬规则失败（致命伤）。排在条数之前，
    // 使"一条致命伤"不能被"少违规一条"救回来（用户定：严重程度可盖过条数差）。
    severe: failed.filter((f) => f.overshoot > SEVERE_OVERSHOOT).length,
    tier1: failed.length,
    tier2: overshootSum,
    // tier3 用「命中数的负值」（越多越优），而非未命中率——否则「没有任何指引」的形态
    // 会拿到满分未命中率 0，白白压过命中了部分指引的形态。
    tier3: -hits.length,
    guideHits, // 书§3.6：浪型指引 > 比率指引 > 时间指引，排名按层比较（compareCandidates）
    tier4: 0, // 跨级别指引，M3 接入
    failed,
    auxFailed, // 辅助条款不符（不计 tier1/tier2/severe）
    auxiliary: auxFailed.length,
    hits,
    guidelineTotal: total,
    penalized: failed.length > 0, // Q3=b：带违规即被降级标记
  };
}

/**
 * 分层字典序比较：tier1↑, tier2↑, incompleteness↑, complexity↑, 指引(浪型/比率/时间逐层)↓, tier4↓。
 * complexity（简约原则）插在硬规则拟合之后、软指引之前：书里明确「多重调整（双/三）
 * 是最后手段」，故同等规则拟合下，越简单的形态越优——防止规则稀少的联合形/多锯齿
 * 靠"没什么可违反"白捡第一。
 * incompleteness（rank-competing-wave-counts §3.2，Q6=a 同一把尺）：框架B（在建）
 * 候选专属，插在 tier2 之后、complexity 之前——防止「还没机会违反规则」的半成品
 * 单凭 tier1/tier2 干净就虚高，压过已完成、真正规则全过的框架A候选。框架A候选恒为 0。
 */
function compareCandidates(a, b) {
  const sa = a.severe || 0;
  const sb = b.severe || 0;
  if (sa !== sb) return sa - sb; // 严重违规最少者优先（致命伤盖过条数差）
  if (a.tier1 !== b.tier1) return a.tier1 - b.tier1;
  if (a.tier2 !== b.tier2) return a.tier2 - b.tier2;
  const pa = a.evidenceMode ? a.pendingRatio || 0 : 0, pb = b.evidenceMode ? b.pendingRatio || 0 : 0;
  if (pa !== pb) return pa - pb;
  const ia = a.incompleteness || 0;
  const ib = b.incompleteness || 0;
  if (ia !== ib) return ia - ib;
  const ta = (a.nonExtremeEnd || a.truncated) ? 1 : 0;
  const tb = (b.nonExtremeEnd || b.truncated) ? 1 : 0;
  if (ta !== tb) return ta - tb;
  const ca = a.complexity || 0;
  const cb = b.complexity || 0;
  if (ca !== cb) return ca - cb;
  const g = compareGuideHits(a, b);
  if (g !== 0) return g;
  // 辅助条款（验证手册之外的正文条款/引擎闸门）排在指引之后：不符越少越优（demote-non-manual-rules）
  const xa = a.auxiliary || 0, xb = b.auxiliary || 0;
  if (xa !== xb) return xa - xb;
  if (a.tier4 !== b.tier4) return b.tier4 - a.tier4;
  return 0;
}

// 书§3.6：指引按 浪型→比率→时间 的重要性逐层比较命中数（越多越优），前层分出高下即定，
// 不让多条时间指引压过一条浪型指引。缺分层数据的旧式分数退回总命中数（tier3）。
const GUIDE_LAYERS = ['pattern', 'ratio', 'time'];
function compareGuideHits(a, b) {
  if (a.guideHits && b.guideHits) {
    for (const layer of GUIDE_LAYERS) {
      const d = (b.guideHits[layer] || 0) - (a.guideHits[layer] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }
  return (a.tier3 || 0) - (b.tier3 || 0);
}
function sumGuideHits(a, b) {
  if (!a || !b) return a || b || undefined;
  return Object.fromEntries(GUIDE_LAYERS.map((layer) => [layer, (a[layer] || 0) + (b[layer] || 0)]));
}

// 简约度：单形态=1，双重=2，三重=3（书：多重调整是最后手段）。
function patternComplexity(id) {
  if (id.endsWith('-triple')) return 3;
  if (id.endsWith('-double')) return 2;
  return 1;
}

/**
 * 未完成度惩罚（rank-competing-wave-counts §3.2，Q6=a）：框架B候选的末点是 provisional
 * （尚未确认），末腿仍在成形中。这里用「末腿已走过的幅度 ÷ 参考腿（前一条已完成腿）幅度」
 * 估计末腿完成度——刚起步（比值趋近0）→ 惩罚趋近1（几乎完全未定）；已跟其它腿相当或
 * 更大（比值≥1）→ 惩罚趋近0（大概率已近尾声）。
 *
 * 进行中可解除的下限规则列 deferred 并从实际评分中移除；上限和已走路径仍照计。
 */
function computeIncompleteness(pts) {
  const last = pts[pts.length - 1];
  if (!last || !last.provisional || pts.length < 2) return 0;
  const lastLegAmp = Math.abs(last.price - pts[pts.length - 2].price);
  let refAmp = 0;
  for (let i = 0; i < pts.length - 2; i += 1) {
    refAmp = Math.max(refAmp, Math.abs(pts[i + 1].price - pts[i].price));
  }
  if (refAmp <= 0) return 1; // 无参考腿可比，视为完全未定
  const progress = Math.min(1, lastLegAmp / refAmp);
  return 1 - progress;
}

/**
 * 从一组候选中选出主选 + 备选（beam K）。优雅降级（Q3=b）天然内建：
 * 字典序让 tier1=0 的候选排最前；若无人 tier1=0，主选即最轻违规者且已带 penalized。
 */
function selectBest(scored, beamK = 3) {
  const sorted = scored.slice().sort(compareCandidates);
  return {
    primary: sorted[0] || null,
    alternates: sorted.slice(1, beamK),
    all: sorted,
  };
}

// ============================================================
// 3. 样板手册：标准推动浪（从 analyze-wave-manual.js 机械搬运 + 换 overshoot 契约）
// ============================================================
//
// 判据 id / 章节对照沿用旧模块（书 1.5）。规则内容原样搬运，仅把布尔 test 升级为
// {pass, overshoot}。可疑阈值处打 TODO 待后审（Q10b=a：先跑通架构，规则对错独立迭代）。

function percentageThirdGate(ctx,segments) {
  // §3.12 的价格 0 虚拟起点：从 0 涨到任何正价的价格运动百分比为 +∞（极限），不是不可计算。
  // 规则「3 浪不能同时小于 1、5 浪」随之化为「3 浪不得小于 5 浪」，照常判定。
  const movePct=(r,from)=>r.lo===0 && from.virtual && from.price===0 && r.hi>0 ? Infinity : safeRatio(r.hi-r.lo,r.lo);
  const bounds=(segments || [0,2,4].map(i=>({ctx,from:ctx.points[i],to:ctx.points[i+1]}))).map(segment=>{
    const full=book.extrema(segment.ctx,segment.from,segment.to);
    const observed=book.extrema(segment.ctx,segment.from,segment.to,{excludeStartBar:true});
    return {min:movePct(observed,segment.from),max:movePct(full,segment.from)};
  });
  if(bounds.some(b=>b.min==null || b.max==null)) return {pass:false,overshoot:1};
  const [a,b,c]=bounds;
  if(b.min>=Math.min(a.max,c.max)) return {pass:true,overshoot:0};
  if(b.max<Math.min(a.min,c.min)) return normGate(false,Math.min(a.min,c.min)-b.max,Math.min(a.min,c.min));
  return {pass:false,overshoot:0,undetermined:true,reason:'价格运动百分比受共享起点K线极值先后影响，须用较小周期定位'};
}

// The shared pivot candle may contain an extremum from the preceding wave.
// Fail only if the minimum ratio also fails with that unknown wick excluded.
function truncatedFifthGate(ctx,points,isUp,rangeSegment) {
  const p=points;
  if(!(isUp ? p[5].price<p[3].price : p[5].price>p[3].price)) return {pass:true,overshoot:0};
  const segment=rangeSegment || {ctx,from:p[3],to:p[4]};
  const full=book.extrema(segment.ctx,segment.from,segment.to);
  const observed=book.extrema(segment.ctx,segment.from,segment.to,{excludeStartBar:true});
  const amount=absLen(p[4],p[5]);
  const result=normRange(safeRatio(amount,full.hi-full.lo),0.7,Infinity);
  if(result.pass || !normRange(safeRatio(amount,observed.hi-observed.lo),0.7,Infinity).pass) return result;
  return {pass:false,overshoot:0,undetermined:true,reason:'4浪运行总量受起点K线极值先后影响，衰竭5浪70%条件须用较小周期定位'};
}

// 书§3.21：4浪时间超过3浪时间2倍即推翻驱动浪假设。d3/d4 为两腿跨度，unit 为K线宽度（同单位）。
// 拐点只定位到所在K线，每条腿的真实时长有 ±1 根误差：名义超2倍但误差内可能不超时，须较小周期定位。
function waveFourTimeGate(d3, d4, unit) {
  if (!(d4 > 2 * d3)) return { pass: true, overshoot: 0 };
  if (d4 - unit > 2 * (d3 + unit)) return normRange(d4 / Math.max(d3, unit), 0, 2);
  return { pass: false, overshoot: 0, undetermined: true, reason: '4浪/3浪时长比接近2倍，受拐点所在K线位置影响，须用较小周期定位' };
}

function buildImpulseStrictManual(direction) {
  const isUp = direction === 'up';

  const rules = [
    makeJudge('impulse.pattern.wave2-not-retrace-100', 'pattern', '2浪不能折返1浪的100%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const w1 = absLen(p0, p1);
      return book.pathGate(ctx,p1,p2,p0.price,isUp,w1);
    }),
    makeJudge('impulse.pattern.wave3-exceeds-wave1-end', 'pattern', '3浪须超过1浪的终点', (ctx) => {
      const [p0, p1, , p3] = ctx.points;
      const w1 = absLen(p0, p1);
      const pass = isUp ? p3.price > p1.price : p3.price < p1.price;
      return normGate(pass, absLen(p1, p3), w1);
    }),
    makeJudge('impulse.pattern.wave4-not-cross-wave1', 'pattern', '推动浪的4浪不能切入1浪', (ctx) => {
      const [p0, p1, , p3, p4] = ctx.points;
      const w1 = absLen(p0, p1);
      return book.waveFourGate(ctx,ctx.points,isUp);
    }),
    makeJudge('impulse.pattern.wave3-not-shortest', 'pattern', '3浪一定不是1/3/5浪中最短的', (ctx) => {
      const [p0, p1, p2, p3, p4, p5] = ctx.points;
      const w1 = absLen(p0, p1);
      const w3 = absLen(p2, p3);
      const w5 = absLen(p4, p5);
      const threshold = Math.min(w1, w5);
      const pass = w3 >= threshold;
      return normGate(pass, threshold - w3, threshold);
    }),
    makeJudge('impulse.pattern.wave3-percent-not-shortest', 'pattern', '3浪价格运动百分比不能同时小于1/5浪（书§3.16）', ctx => {
      return percentageThirdGate(ctx);
    }, {basis:'movePct'}),
    makeJudge('impulse.pattern.truncated-five-min-70-four', 'pattern', '衰竭5浪至少达到4浪的70%（书§3.8）', ctx => {
      return truncatedFifthGate(ctx,ctx.points,isUp);
    }, {basis:'gross'}),
    // 书§3.18.2：回撤不足20%「肯定不是2浪」——唯一的比率硬下限；上限只有§1.5的100%（见上方 pattern 规则）。
    makeJudge('impulse.ratio.wave2-retrace-min-20', 'ratio', '2浪回撤须≥1浪的20%（书§3.18.2）', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(safeRatio(absLen(p1, p2), absLen(p0, p1)), 0.2, Infinity);
    }, { basis: 'price' }),
    makeJudge('impulse.time.wave4-le-2x-wave3', 'time', '4浪时间≤3浪时间2倍（书§3.21）', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      return waveFourTimeGate(Math.abs(p3.index - p2.index), Math.abs(p4.index - p3.index), 1);
    }),
  ];

  const guidelines = [
    // 2/4浪交替（书§1.7 陡直/横向）依赖子浪形态，建子树后由 alternationHit 计入浪型指引。
    makeJudge('impulse.guide.wave3-common-extension', 'ratio', '3浪扩展接近常见斐波那契倍数（1.618/2.618）', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = safeRatio(absLen(p2, p3), absLen(p0, p1));
      const pass = r !== null && (Math.abs(r - 1.618) < 0.3 || Math.abs(r - 2.618) < 0.4);
      return { pass, overshoot: 0 };
    }, { kind: 'guideline', basis: 'price' }),
    makeJudge('impulse.guide.wave4-time-balance', 'time', '4浪与2浪耗时比在0.2~5倍之间（时间平衡）', (ctx) => {
      const [, p1, p2, p3, p4] = ctx.points;
      const r = legIndexTime(p3, p4) / legIndexTime(p1, p2);
      return { pass: r >= 0.2 && r <= 5.0, overshoot: 0 };
    }, { kind: 'guideline' }),
  ];

  return { patternType: 'impulse', direction, mode: 'strict', label: '推动浪（标准 Impulse）', rules, guidelines };
}

// ---- 楔形（Diagonal，驱动类）：搬运 buildImpulseDiagonalManual 的价格/比率规则 ----
// 结构规则（子浪须为驱动/调整）不在此，由文法承担。position 仅影响标签。

function buildDiagonalManual(direction, position) {
  const isUp = direction === 'up';
  const isLeading = position === 'leading';
  const mode = isLeading ? 'leading_diagonal' : 'ending_diagonal';
  const label = isLeading ? '驱动浪（引导楔形 Leading Diagonal）' : '驱动浪（终结楔形 Ending Diagonal）';

  const rules = [
    makeJudge('diagonal.pattern.wave2-not-retrace-100', 'pattern', '2浪不能折返1浪的100%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return book.pathGate(ctx,p1,p2,p0.price,isUp,absLen(p0,p1));
    }),
    makeJudge('diagonal.pattern.wave3-exceeds-wave1-end', 'pattern', '3浪须超过1浪的终点', (ctx) => {
      const [p0, p1, , p3] = ctx.points;
      return normGate(isUp ? p3.price > p1.price : p3.price < p1.price, absLen(p1, p3), absLen(p0, p1));
    }),
    makeJudge('diagonal.pattern.wave4-allowed-cross-wave1', 'pattern', '楔形允许4浪切入1浪，但须落在2、1浪终点之间', (ctx) => {
      const [, p1, p2, , p4] = ctx.points;
      const pass = isUp ? (p4.price <= p1.price && p4.price > p2.price) : (p4.price >= p1.price && p4.price < p2.price);
      const margin = isUp ? Math.min(Math.abs(p4.price - p1.price), Math.abs(p4.price - p2.price)) : Math.min(Math.abs(p4.price - p1.price), Math.abs(p4.price - p2.price));
      return normGate(pass, pass ? 0 : margin, absLen(p1, p2));
    }),
    makeJudge('diagonal.pattern.wave4-not-retrace-100-of-3', 'pattern', '4浪不能折返3浪的100%', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      return book.pathGate(ctx, p3, p4, p2.price, isUp, absLen(p2, p3));
    }),
    makeJudge('diagonal.pattern.wave3-not-shortest', 'pattern', '3浪一定不是最短的', (ctx) => {
      const [p0, p1, p2, p3, p4, p5] = ctx.points;
      const w1 = absLen(p0, p1); const w3 = absLen(p2, p3); const w5 = absLen(p4, p5);
      const thr = Math.min(w1, w5);
      return normGate(w3 >= thr, thr - w3, thr);
    }),
    makeJudge('diagonal.pattern.boundaries-converge', 'pattern', '楔形的1–3与2–4边界须向未来收敛', (ctx) => {
      const [,p1,p2,p3,p4] = ctx.points;
      const t = p => Number.isFinite(p.timestamp) ? p.timestamp : p.index;
      const dt13=t(p3)-t(p1), dt24=t(p4)-t(p2);
      if (!(dt13>0 && dt24>0)) return {pass:false,overshoot:1};
      const m13=(p3.price-p1.price)/dt13, m24=(p4.price-p2.price)/dt24;
      const width = x => Math.abs(p1.price+m13*(x-t(p1))-p2.price-m24*(x-t(p2)));
      const w2=width(t(p2)), w4=width(t(p4));
      const signed2=p1.price+m13*(t(p2)-t(p1))-p2.price;
      const signed4=p3.price+m13*(t(p4)-t(p3))-p4.price;
      const pass=w2>0 && w4<w2 && signed2*signed4>0;
      return {pass,overshoot:pass?0:Math.max(1e-6,(w4-w2)/Math.max(w2,1))};
    }, {basis:'price'}),
    makeJudge('diagonal.ratio.wave2-retrace-min-20', 'ratio', '2浪回撤须≥1浪的20%（书§3.18.2）', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(safeRatio(absLen(p1, p2), absLen(p0, p1)), 0.2, Infinity);
    }, { basis: 'price' }),
    makeJudge('diagonal.time.wave4-le-2x-wave3', 'time', '4浪时间≤3浪时间2倍（书§3.21，驱动浪通用）', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      return waveFourTimeGate(Math.abs(p3.index - p2.index), Math.abs(p4.index - p3.index), 1);
    }),
  ];

  // 3浪短于1浪、5浪短于3浪是 Frost & Prechter 对收缩楔形的描述，本书第1~7章无此原文（楔形专章缺失）；
  // 书§2.3 只要求楔形用收缩通道，已由 boundaries-converge 硬判。故长度递减只作指引，不淘汰。
  const guidelines = [
    makeJudge('diagonal.ratio.converging', 'ratio', '楔形通常3浪短于1浪、5浪短于3浪（指引；书§2.3 只要求边界收敛）', (ctx) => {
      const [p0, p1, p2, p3, p4, p5] = ctx.points;
      const w1 = absLen(p0, p1); const w3 = absLen(p2, p3); const w5 = absLen(p4, p5);
      return { pass: w3 < w1 && w5 < w3, overshoot: 0 };
    }, { kind: 'guideline', basis: 'price' }),
    makeJudge('diagonal.guide.wave5-time-shorter', 'time', '5浪耗时通常短于3浪', (ctx) => {
      const [, , p2, p3, p4, p5] = ctx.points;
      return { pass: legIndexTime(p4, p5) <= legIndexTime(p2, p3), overshoot: 0 };
    }, { kind: 'guideline' }),
  ];

  return { patternType: 'impulse', direction, mode, label, rules, guidelines };
}

// §4.6 explicitly permits expansion at 5/C. Chapter 11 is absent in the supplied source.
function buildExpandingEndingManual(direction) {
  const base=buildDiagonalManual(direction,'ending');
  const rules=base.rules.filter(r=>r.id!=='diagonal.pattern.boundaries-converge');
  const guidelines=base.guidelines.filter(g=>g.id!=='diagonal.ratio.converging');
  guidelines.push(makeJudge('diagonal-expanding.guide.expanding-lengths', 'ratio', '扩散楔形通常呈扩张趋势（3浪>1浪且5浪>3浪，指引）', (ctx) => {
    const [p0, p1, p2, p3, p4, p5] = ctx.points;
    const w1 = absLen(p0, p1); const w3 = absLen(p2, p3); const w5 = absLen(p4, p5);
    return { pass: w3 > w1 && w5 > w3, overshoot: 0 };
  }, { kind: 'guideline', basis: 'price' }));
  rules.push(makeJudge('diagonal-expanding.pattern.boundaries-diverge','pattern','扩散终结：1-3与2-4边界向未来张开（书§4.6；详细专章未提供）',ctx=>{
    const [,a,b,c,d]=ctx.points,l=book.line(a,c),r=book.line(b,d);
    if(!l||!r) return {pass:false,overshoot:1};
    const width=x=>l.at(x)-r.at(x),w2=width(book.time(b)),w4=width(book.time(d));
    return normGate(w2*w4>0 && Math.abs(w4)>Math.abs(w2),1,1);
  }));
  return {...base,mode:'ending_diagonal_expanding',label:'驱动浪（扩散终结楔形；专章待补）',rules,guidelines,sourceIncomplete:true,
    sourceLimitations:['书§4.6允许在5/C；第11章缺失，扩散内部完整判据待补']};
}

// ---- 单锯齿（Zigzag 5-3-5，调整类）：仅保留价格/比率/时间规则 ----
// a/c 须驱动、b 须调整 → 由文法承担，不在此。

function buildZigzagManual(direction) {
  const isUp = direction === 'up';

  const rules = [
    makeJudge('zigzag.ratio.b-price-between-0.2a-and-a', 'ratio', 'b浪价格须在a浪的20%~100%之间', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(safeRatio(absLen(p1, p2), absLen(p0, p1)), 0.2, 1.0);
    }, { basis: 'price' }),
    makeJudge('zigzag.ratio.b-not-break-a-start', 'ratio', 'b浪任何部分不能超过a浪起点', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const ext = rangeExtreme(ctx.candles, p1.index, p2.index);
      const pass = isUp ? ext.minLow >= p0.price - 1e-9 : ext.maxHigh <= p0.price + 1e-9;
      const margin = isUp ? p0.price - ext.minLow : ext.maxHigh - p0.price;
      return normGate(pass, margin, absLen(p0, p1));
    }, { basis: 'gross' }),
    // 书 §4.1/§4.8：b浪的运行总量须≤a浪的运行总量。b浪的子浪向 a 的方向多走（如先冲高再跌破 a 浪终点）
    // 也计入 b 的运行总量，仅检查"不越过 a 浪起点"会漏掉这种读法。
    makeJudge('zigzag.ratio.b-gross-le-a-gross', 'ratio', 'b浪运行总量须≤a浪运行总量', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const aM = computeMeasures([p0, p1], direction, ctx.candles);
      const bM = computeMeasures([p1, p2], isUp ? 'down' : 'up', ctx.candles);
      return normRange(safeRatio(bM.gross, aM.gross), 0, 1.0);
    }, { basis: 'gross' }),
    makeJudge('zigzag.ratio.c-between-0.9b-and-5b', 'ratio', 'c浪须≥b浪90%且<b浪5倍且<a浪5倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const a = absLen(p0, p1); const b = absLen(p1, p2); const c = absLen(p2, p3);
      const r1 = normRange(safeRatio(c, b), 0.9, 5, { inclusiveMax: false });
      const r2 = normRange(safeRatio(c, a), 0, 5, { inclusiveMax: false });
      return { pass: r1.pass && r2.pass, overshoot: r1.overshoot + r2.overshoot };
    }, { basis: 'price' }),
    makeJudge('zigzag.time.b-lt-10a', 'time', 'b浪时间≤a浪10倍', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(legIndexTime(p1, p2) / legIndexTime(p0, p1), 0, 10);
    }),
    makeJudge('zigzag.time.c-lt-10a-and-10b', 'time', 'c浪时间≤a、b浪10倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const ra = normRange(legIndexTime(p2, p3) / legIndexTime(p0, p1), 0, 10);
      const rb = normRange(legIndexTime(p2, p3) / legIndexTime(p1, p2), 0, 10);
      return { pass: ra.pass && rb.pass, overshoot: ra.overshoot + rb.overshoot };
    }),
  ];

  const guidelines = [
    makeJudge('zigzag.guide.b-common-ratio', 'ratio', 'b浪接近常见比率(0.382/0.5/0.618)', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = Math.abs(safeRatio(absLen(p1, p2), absLen(p0, p1)) || 0);
      return { pass: [0.382, 0.5, 0.618].some((t) => Math.abs(r - t) < 0.08), overshoot: 0 };
    }, { kind: 'guideline' }),
    makeJudge('zigzag.guide.c-common-ratio', 'ratio', 'c浪接近常见比率(1/0.618/1.618)', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = Math.abs(safeRatio(absLen(p2, p3), absLen(p0, p1)) || 0);
      return { pass: [1, 0.618, 1.618].some((t) => Math.abs(r - t) < 0.1), overshoot: 0 };
    }, { kind: 'guideline' }),
    // 书 §4.8：b浪价格大于a浪的0.86倍，倾向于认为不是单锯齿（到1倍非常少见）
    makeJudge('zigzag.guide.b-not-approach-a-start', 'ratio', 'b浪通常不接近a浪起点（回撤≤a的86%）', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = safeRatio(absLen(p1, p2), absLen(p0, p1));
      return { pass: r !== null && r <= 0.86, overshoot: 0 };
    }, { kind: 'guideline' }),
    // 书 §4.1 补：c浪未远超a浪的161.8%（否则更可能是推动浪开始，而非锯齿）
    makeJudge('zigzag.guide.c-not-far-beyond-1.618a', 'ratio', 'c浪未远超a浪的1.618倍（否则更像推动浪）', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = Math.abs(safeRatio(absLen(p2, p3), absLen(p0, p1)) || 0);
      return { pass: r <= 1.618, overshoot: 0 };
    }, { kind: 'guideline' }),
    // 书 §4.1 补：b浪时间通常介于a浪时间的61.8%~161%
    makeJudge('zigzag.guide.b-time-window', 'time', 'b浪时间通常介于a浪的61.8%~161%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = legIndexTime(p1, p2) / legIndexTime(p0, p1);
      return { pass: r >= 0.618 && r <= 1.61, overshoot: 0 };
    }, { kind: 'guideline' }),
  ];

  return { patternType: 'zigzag', direction, mode: 'single', label: '单锯齿（Zigzag 5-3-5）', rules, guidelines };
}

// ---- 平台形（Flat 3-3-5 基础版，调整类）：仅保留运行总量/比率/时间规则 ----

// 平台形各腿度量（书 §5.1：a/b/c 的运行总量 gross、a 的价格 price）
function flatMeasures(ctx, direction) {
  const oppo = direction === 'up' ? 'down' : 'up';
  const [p0, p1, p2, p3] = ctx.points;
  return {
    p0, p1, p2, p3,
    aM: computeMeasures([p0, p1], direction, ctx.candles),
    bM: computeMeasures([p1, p2], oppo, ctx.candles),
    cM: p3 ? computeMeasures([p2, p3], direction, ctx.candles) : null,
    aPrice: absLen(p0, p1),
  };
}

// 平台形共享基础规则（书 §5.1）：b∈[0.7,2)a运行总量、c与a重叠、c运行总量≤2×max(a,b)且≤3×a价格、时间≤10倍
function flatBaseRules(direction) {
  const isUp = direction === 'up';
  return [
    makeJudge('flat.ratio.b-gross-at-least-70pct-of-a', 'ratio', 'b浪运行总量须≥a浪70%', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      return normRange(safeRatio(bM.gross, aM.gross), 0.7, Infinity);
    }, { basis: 'gross' }),
    makeJudge('flat.ratio.b-gross-below-200pct-of-a', 'ratio', 'b浪运行总量须<a浪2倍', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      return normRange(safeRatio(bM.gross, aM.gross), 0, 2.0, { inclusiveMax: false });
    }, { basis: 'gross' }),
    makeJudge('flat.ratio.c-overlaps-a', 'ratio', 'c浪必须与a浪有价格重叠', (ctx) => {
      const { aM, cM } = flatMeasures(ctx, direction);
      const pass = isUp ? cM.lo <= aM.hi : cM.hi >= aM.lo;
      const margin = isUp ? cM.lo - aM.hi : aM.lo - cM.hi;
      return normGate(pass, margin, aM.gross || 1);
    }, { basis: 'gross' }),
    makeJudge('flat.ratio.c-gross-limit', 'ratio', 'c浪运行总量≤max(a,b)的2倍 且 ≤a价格的3倍', (ctx) => {
      const { aM, bM, cM, aPrice } = flatMeasures(ctx, direction);
      const r1 = normRange(safeRatio(cM.gross, Math.max(aM.gross, bM.gross)), 0, 2.0);
      const r2 = normRange(safeRatio(cM.gross, aPrice), 0, 3.0);
      return { pass: r1.pass && r2.pass, overshoot: r1.overshoot + r2.overshoot };
    }, { basis: 'gross' }),
    makeJudge('flat.time.b-lt-10a', 'time', 'b浪时间≤a浪10倍', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(legIndexTime(p1, p2) / legIndexTime(p0, p1), 0, 10);
    }),
    makeJudge('flat.time.c-lt-10a-and-10b', 'time', 'c浪时间≤a、b浪10倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const ra = normRange(legIndexTime(p2, p3) / legIndexTime(p0, p1), 0, 10);
      const rb = normRange(legIndexTime(p2, p3) / legIndexTime(p1, p2), 0, 10);
      return { pass: ra.pass && rb.pass, overshoot: ra.overshoot + rb.overshoot };
    }),
  ];
}

const flatCommonGuideline = (direction) => makeJudge('flat.guide.c-common-ratio', 'ratio', 'c浪接近常见比率(c=a 或 c=1.618a)', (ctx) => {
  const [p0, p1, p2, p3] = ctx.points;
  const r = Math.abs(safeRatio(absLen(p2, p3), absLen(p0, p1)) || 0);
  return { pass: Math.abs(r - 1) < 0.15 || Math.abs(r - 1.618) < 0.2, overshoot: 0 };
}, { kind: 'guideline' });

function buildFlatManual(direction) {
  return { patternType: 'flat', direction, mode: 'basic', label: '平台形（Flat 3-3-5，基础版）', rules: flatBaseRules(direction), guidelines: [flatCommonGuideline(direction)] };
}

// 书 §5.4.1 规则平台形：b运行总量≤a（外观像 N）
function buildRegularFlatManual(direction) {
  const rules = [...flatBaseRules(direction),
    makeJudge('flat-regular.ratio.b-le-a', 'ratio', '规则平台形：b浪运行总量≤a浪', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      return normRange(safeRatio(bM.gross, aM.gross), 0, 1.0);
    }, { basis: 'gross' }),
  ];
  return { patternType: 'flat', direction, mode: 'regular', label: '规则平台形（Regular Flat）', rules, guidelines: [flatCommonGuideline(direction)] };
}

// 书 §5.4.2 扩散平台形：b运行总量>a，c超过a终点（外观像喇叭）
function buildExpandedFlatManual(direction) {
  const isUp = direction === 'up';
  const rules = [...flatBaseRules(direction),
    makeJudge('flat-expanded.ratio.b-gt-a', 'ratio', '扩散平台形：b浪运行总量>a浪', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      return normRange(safeRatio(bM.gross, aM.gross), 1.0, Infinity, { inclusiveMin: false });
    }, { basis: 'gross' }),
    makeJudge('flat-expanded.pattern.b-exceeds-a-start', 'pattern', '扩散平台形：b浪终点须超过a浪起点', (ctx) => {
      const { p0, p2, aPrice } = flatMeasures(ctx, direction);
      const pass = isUp ? p2.price < p0.price : p2.price > p0.price;
      return normGate(pass, absLen(p0, p2), aPrice);
    }),
    makeJudge('flat-expanded.pattern.c-exceeds-a-end', 'pattern', '扩散平台形：c浪须超过a浪终点', (ctx) => {
      const { p1, p3, aPrice } = flatMeasures(ctx, direction);
      const pass = isUp ? p3.price > p1.price : p3.price < p1.price;
      return normGate(pass, absLen(p1, p3), aPrice);
    }),
  ];
  const guidelines = [
    makeJudge('flat-expanded.guide.b-near-1.236a', 'ratio', '扩散平台形：b浪运行总量通常接近a浪的1.236倍（书§5.4.2）', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      const r = safeRatio(bM.gross, aM.gross);
      return { pass: r !== null && Math.abs(r - 1.236) <= 0.15, overshoot: 0 };
    }, { kind: 'guideline', basis: 'gross' }),
    makeJudge('flat-expanded.guide.c-1.236-1.618', 'ratio', '扩散平台形：c浪运行总量通常为a/b浪的1.236~1.618倍（书§5.4.2）', (ctx) => {
      const { aM, bM, cM } = flatMeasures(ctx, direction);
      const ra = safeRatio(cM.gross, aM.gross);
      const rb = safeRatio(cM.gross, bM.gross);
      const ok = (r) => r !== null && r >= 1.1 && r <= 1.78;
      return { pass: ok(ra) || ok(rb), overshoot: 0 };
    }, { kind: 'guideline', basis: 'gross' }),
  ];
  return { patternType: 'flat', direction, mode: 'expanded', label: '扩散平台形（Expanded Flat）', rules, guidelines };
}

// 书 §5.4.3 顺势平台形：b运行总量>a，c不超过a终点但与a重叠（外观像菱形）
function buildRunningFlatManual(direction) {
  const isUp = direction === 'up';
  const rules = [...flatBaseRules(direction),
    makeJudge('flat-running.ratio.b-gt-a', 'ratio', '顺势平台形：b浪运行总量>a浪', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      return normRange(safeRatio(bM.gross, aM.gross), 1.0, Infinity, { inclusiveMin: false });
    }, { basis: 'gross' }),
    makeJudge('flat-running.pattern.b-exceeds-a-start', 'pattern', '顺势平台形：b浪终点须超过a浪起点', (ctx) => {
      const { p0, p2, aPrice } = flatMeasures(ctx, direction);
      const pass = isUp ? p2.price < p0.price : p2.price > p0.price;
      return normGate(pass, absLen(p0, p2), aPrice);
    }),
    makeJudge('flat-running.pattern.c-not-exceed-a-end', 'pattern', '顺势平台形：c浪不超过a浪终点', (ctx) => {
      const { p1, p3, aPrice } = flatMeasures(ctx, direction);
      const pass = isUp ? p3.price <= p1.price : p3.price >= p1.price;
      return normGate(pass, absLen(p1, p3), aPrice);
    }),
  ];
  const guidelines = [
    makeJudge('flat-running.guide.b-near-1.236a', 'ratio', '顺势平台形：b浪运行总量通常接近a浪的1.236倍（书§5.4.3）', (ctx) => {
      const { aM, bM } = flatMeasures(ctx, direction);
      const r = safeRatio(bM.gross, aM.gross);
      return { pass: r !== null && Math.abs(r - 1.236) <= 0.15, overshoot: 0 };
    }, { kind: 'guideline', basis: 'gross' }),
    makeJudge('flat-running.guide.c-0.618-1.0', 'ratio', '顺势平台形：c浪运行总量通常为a/b浪的0.618~1倍（书§5.4.3）', (ctx) => {
      const { aM, bM, cM } = flatMeasures(ctx, direction);
      const ra = safeRatio(cM.gross, aM.gross);
      const rb = safeRatio(cM.gross, bM.gross);
      const ok = (r) => r !== null && r >= 0.55 && r <= 1.1;
      return { pass: ok(ra) || ok(rb), overshoot: 0 };
    }, { kind: 'guideline', basis: 'gross' }),
  ];
  return { patternType: 'flat', direction, mode: 'running', label: '顺势平台形（Running Flat）', rules, guidelines };
}

// ---- 联合形：双重 / 三重横向整理（书 1.7；调整类）----
// w/y/z 须是调整浪（文法承担）；连接段有量化门槛：x 回撤 w 的70%（三重另加 xx 回撤 y 的70%）。

function buildDoubleSidewaysManual(direction) {
  const oppo = direction === 'up' ? 'down' : 'up';
  const rules = [
    makeJudge('sideways-double.ratio.x-retrace-70pct-of-w', 'ratio', 'x浪须回撤w浪运行总量的70%以上', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const wM = computeMeasures([p0, p1], direction, ctx.candles);
      const xM = computeMeasures([p1, p2], oppo, ctx.candles);
      return normRange(safeRatio(xM.gross, wM.gross), 0.7, Infinity);
    }, { basis: 'gross' }),
    makeJudge('sideways-double.ratio.x-le-1.5w-gross','ratio','x运行总量≤w的1.5倍（书§6.11）',ctx=>{
      const p=ctx.points,w=book.extrema(ctx,p[0],p[1]),x=book.extrema(ctx,p[1],p[2]);
      return normRange(safeRatio(x.hi-x.lo,w.hi-w.lo),0,1.5);
    },{basis:'gross'}),
    makeJudge('sideways-double.time.y-le-5w','time','y时间≤w时间5倍（书§6.11）',ctx=>{
      const p=ctx.points;return normRange(legIndexTime(p[2],p[3])/legIndexTime(p[0],p[1]),0,5);
    }),
  ];
  return { patternType: 'sideways', direction, mode: 'double', label: '双重横向整理（联合形 w-x-y）', rules, guidelines: [] };
}

function buildTripleSidewaysManual(direction) {
  const oppo = direction === 'up' ? 'down' : 'up';
  const rules = [
    makeJudge('sideways-triple.ratio.x-retrace-70pct-of-w', 'ratio', 'x浪须回撤w浪运行总量的70%以上', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const wM = computeMeasures([p0, p1], direction, ctx.candles);
      const xM = computeMeasures([p1, p2], oppo, ctx.candles);
      return normRange(safeRatio(xM.gross, wM.gross), 0.7, Infinity);
    }, { basis: 'gross' }),
    makeJudge('sideways-triple.ratio.xx-retrace-70pct-of-y', 'ratio', 'xx浪须回撤y浪运行总量的70%以上', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      const yM = computeMeasures([p2, p3], direction, ctx.candles);
      const xxM = computeMeasures([p3, p4], oppo, ctx.candles);
      return normRange(safeRatio(xxM.gross, yM.gross), 0.7, Infinity);
    }, { basis: 'gross' }),
    makeJudge('sideways-triple.ratio.x-le-1.5w-gross','ratio','x运行总量≤w的1.5倍（书§6.11）',ctx=>{
      const p=ctx.points,w=book.extrema(ctx,p[0],p[1]),x=book.extrema(ctx,p[1],p[2]);
      return normRange(safeRatio(x.hi-x.lo,w.hi-w.lo),0,1.5);
    },{basis:'gross'}),
    makeJudge('sideways-triple.time.y-le-5w','time','y时间≤w时间5倍（书§6.11）',ctx=>{
      const p=ctx.points;return normRange(legIndexTime(p[2],p[3])/legIndexTime(p[0],p[1]),0,5);
    }),
    // 第8章缺失：对称于 §6.11（x≤1.5w、y≤5w）的 xx/z 上限记为手册外辅助条款，不计硬违规。
    makeJudge('sideways-triple.ratio.xx-le-1.5y-gross','ratio','xx运行总量≤y的1.5倍（对照书§6.11，手册外辅助条款）',ctx=>{
      const p=ctx.points,y=book.extrema(ctx,p[2],p[3]),xx=book.extrema(ctx,p[3],p[4]);
      return normRange(safeRatio(xx.hi-xx.lo,y.hi-y.lo),0,1.5);
    },{basis:'gross',source:'auxiliary',basisRef:'§6.11'}),
    makeJudge('sideways-triple.time.z-le-5y','time','z时间≤y时间5倍（对照书§6.11，手册外辅助条款）',ctx=>{
      const p=ctx.points;return normRange(legIndexTime(p[4],p[5])/legIndexTime(p[2],p[3]),0,5);
    },{source:'auxiliary',basisRef:'§6.11'}),
  ];
  return { patternType: 'sideways', direction, mode: 'triple', label: '三重横向整理（联合形 w-x-y-xx-z）', rules, guidelines: [] };
}

// ---- 收缩三角形（书 06 章；调整类，a-b-c-d-e，扩散三角形书 6.1 明说不存在）----

// 收缩三角形（书 §6.2 完整转录）。a-b-c-d-e，各腿 price=absLen。
// 子浪类型（a/b锯齿类等）与"子浪的子浪运行总量<105%"需子结构，暂标 TODO。
function buildContractingTriangleManual(direction) {
  const legs = (pts) => [absLen(pts[0], pts[1]), absLen(pts[1], pts[2]), absLen(pts[2], pts[3]), absLen(pts[3], pts[4]), absLen(pts[4], pts[5])];

  const rules = [
    // 手册§6.2：两线向右收缩、不平行、交点在 e 终点之外（只能一条水平由「不平行」蕴含）。
    makeJudge('triangle.pattern.ac-bd-converge', 'pattern', 'a-c/b-d须向右收缩、不平行，交点在e终点之外（书§6.2）', ctx => {
      return normGate(book.triangleGeometry(ctx.points).manualPass,1,1);
    }),
    // §6.6 外观（手册外）：交点在 a/b 最长浪价格区间内、只有 b-d 可水平。
    makeJudge('triangle.pattern.apex-in-longest-range', 'pattern', '通道交点落在a/b最长浪价格区间内、a-c线不水平（书§6.6，手册外辅助条款）', ctx => {
      return normGate(book.triangleGeometry(ctx.points).auxPass,1,1);
    }, { source: 'auxiliary', basisRef: '§6.6' }),
    // 手册§6.2 只限 c/d/e 越线 ≤10%；b 浪「须在通道内」出自 §6.14 正文，为辅助条款。
    ...[1,2,3,4].map(i=>makeJudge('triangle.pattern.path-'+['a','b','c','d','e'][i], 'pattern', '三角形'+['a','b','c','d','e'][i]+'完整路径越线限幅'+(i===1?'（书§6.14，手册外辅助条款）':'（书§6.2）'),ctx=>{
      const p=ctx.points, r=book.extrema(ctx,p[i===4?3:2],p[i===4?4:3]);
      const allowance=i===1?0:0.1*(r.hi-r.lo);
      const excursion=book.triangleExcursion(ctx,i);
      return normGate(excursion<=allowance+1e-9,excursion-allowance,r.hi-r.lo);
    },i===1?{basis:'gross',source:'auxiliary',basisRef:'§6.14'}:{basis:'gross'})),
    makeJudge('triangle.pattern.longest-is-a-or-b', 'pattern', '最长子浪只能是a或b（c/d/e 不能最长）', (ctx) => {
      const [w1, w2, w3, w4, w5] = legs(ctx.points);
      const cap = Math.max(w1, w2);
      const pass = w3 <= cap && w4 <= cap && w5 <= cap;
      const margin = Math.max(0, w3 - cap) + Math.max(0, w4 - cap) + Math.max(0, w5 - cap);
      return normGate(pass, margin, cap || 1);
    }),
    makeJudge('triangle.pattern.e-within-a-range', 'pattern', 'e浪终点必须回到a浪价格区域内', (ctx) => {
      const [p0, p1] = ctx.points;
      const p5 = ctx.points[5];
      const aLo = Math.min(p0.price, p1.price);
      const aHi = Math.max(p0.price, p1.price);
      const pass = p5.price >= aLo && p5.price <= aHi;
      const margin = pass ? 0 : Math.min(Math.abs(p5.price - aLo), Math.abs(p5.price - aHi));
      return normGate(pass, margin, absLen(p0, p1) || 1);
    }),
    makeJudge('triangle.ratio.b-vs-a', 'ratio', 'b浪价格须≥a浪50%且<a浪2倍', (ctx) => {
      const [w1, w2] = legs(ctx.points);
      return normRange(safeRatio(w2, w1), 0.5, 2.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('triangle.ratio.c-vs-b', 'ratio', 'c浪价格须<b浪且≥b浪50%', (ctx) => {
      const [, w2, w3] = legs(ctx.points);
      return normRange(safeRatio(w3, w2), 0.5, 1.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('triangle.ratio.d-vs-c', 'ratio', 'd浪价格须≤c浪且≥c浪50%', (ctx) => {
      const [, , w3, w4] = legs(ctx.points);
      return normRange(safeRatio(w4, w3), 0.5, 1.0);
    }, { basis: 'price' }),
    makeJudge('triangle.ratio.e-vs-d', 'ratio', 'e浪价格须<d浪且≥d浪25%', (ctx) => {
      const [, , , w4, w5] = legs(ctx.points);
      return normRange(safeRatio(w5, w4), 0.25, 1.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('triangle.time.d-le-4c', 'time', 'd浪时间≤c浪4倍', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      return normRange(legIndexTime(p3, p4) / legIndexTime(p2, p3), 0, 4);
    }),
    makeJudge('triangle.time.e-le-4c', 'time', 'e浪时间≤c浪4倍', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      const p5 = ctx.points[5];
      return normRange(legIndexTime(p4, p5) / legIndexTime(p2, p3), 0, 4);
    }),
  ];

  const guidelines = [
    makeJudge('triangle.guide.618-pair', 'ratio', '通常有一对同向浪比例约61.8%（c/a 或 d/b）', (ctx) => {
      const [w1, w2, w3, w4] = legs(ctx.points);
      const rca = Math.abs(safeRatio(w3, w1) || 0);
      const rdb = Math.abs(safeRatio(w4, w2) || 0);
      return { pass: Math.abs(rca - 0.618) < 0.1 || Math.abs(rdb - 0.618) < 0.1, overshoot: 0 };
    }, { kind: 'guideline' }),
    makeJudge('triangle.guide.e-retrace-70-of-d', 'ratio', 'e浪通常回撤d浪的70%', (ctx) => {
      const [, , , w4, w5] = legs(ctx.points);
      const r = Math.abs(safeRatio(w5, w4) || 0);
      return { pass: Math.abs(r - 0.7) < 0.15, overshoot: 0 };
    }, { kind: 'guideline' }),
  ];

  return { patternType: 'triangle', direction, mode: 'contracting', label: '收缩三角形（a-b-c-d-e）', rules, guidelines };
}

// ---- 双锯齿 / 三锯齿（书 07 章；调整类）----
// 与联合形的区别：w/y/z 腿须**自身恰好是单锯齿**（文法用具体形态 'zigzag' 约束），
// 故本手册自身几乎无量化规则，全靠文法；只留一条量级指引。

// 「y浪不能既价格>x价格N倍，又时间>x时间N倍」复合规则的越界度量
function notBothBeyond(priceRatio, timeRatio, mult) {
  const fail = priceRatio > mult && timeRatio > mult;
  const over = fail ? Math.min((priceRatio - mult) / mult, (timeRatio - mult) / mult) : 0;
  return normGate(!fail, over, 1);
}

// 双锯齿（书 §7.1 完整转录）。结构类规则（w须单锯齿、x任意调整）由文法承担；
// 「w的c浪不能失败 / 相邻子浪不同时5浪衰竭」需子浪内部结构，暂标 TODO 待接。
function buildDoubleZigzagManual(direction) {
  const rules = [
    makeJudge('zigzag-double.ratio.x-retrace-20-100', 'ratio', 'x浪价格须回撤w浪价格的20%~100%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(safeRatio(absLen(p1, p2), absLen(p0, p1)), 0.2, 1.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    // 书籍勘误：原"y浪须>w浪90%"并非硬规则，只有上界(<5倍w)是——下界改列入 guidelines（见下）。
    makeJudge('zigzag-double.ratio.y-lt-5w', 'ratio', 'y浪价格须<w浪5倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      return normRange(safeRatio(absLen(p2, p3), absLen(p0, p1)), 0, 5, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('zigzag-double.ratio.y-gt-x', 'ratio', 'y浪价格须大于x浪价格的1倍', (ctx) => {
      const [, p1, p2, p3] = ctx.points;
      return normRange(safeRatio(absLen(p2, p3), absLen(p1, p2)), 1.0, Infinity, { inclusiveMin: false });
    }, { basis: 'price' }),
    makeJudge('zigzag-double.time.x-lt-5w', 'time', 'x浪时间≤w浪5倍', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(legIndexTime(p1, p2) / legIndexTime(p0, p1), 0, 5);
    }),
    makeJudge('zigzag-double.time.y-lt-5w', 'time', 'y浪时间≤w浪5倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      return normRange(legIndexTime(p2, p3) / legIndexTime(p0, p1), 0, 5);
    }),
    makeJudge('zigzag-double.time.y-not-both-5x', 'time', 'y浪不能既价格>x浪5倍又时间>x浪5倍', (ctx) => {
      const [, p1, p2, p3] = ctx.points;
      const rp = safeRatio(absLen(p2, p3), absLen(p1, p2)) || 0;
      const rt = legIndexTime(p2, p3) / legIndexTime(p1, p2);
      return notBothBeyond(rp, rt, 5);
    }),
    makeJudge('zigzag-double.pattern.y-inside-0x','pattern','y任意子浪不得越过0-x连线（书§7.4 艾略特通道，手册外辅助条款）',ctx=>{
      const p=ctx.points,rail=book.line(p[0],p[2]);
      if(!rail) return {pass:false,overshoot:1};
      const bars=(ctx.candles||[]).slice(p[2].index,p[3].index+1);
      const values=bars.length?bars.map(c=>({timestamp:c.timestamp,high:c.high,low:c.low})):p.slice(2,4).map(q=>({timestamp:book.time(q),high:q.price,low:q.price}));
      const over=Math.max(0,...values.map(c=>direction==='down'?c.high-rail.at(c.timestamp):rail.at(c.timestamp)-c.low));
      return normGate(over<=1e-9,over,absLen(p[0],p[1]));
    },{basis:'gross',source:'auxiliary',basisRef:'§7.4'}),
  ];
  const guidelines = [
    makeJudge('zigzag-double.guide.x-retrace-30-70', 'ratio', 'x浪通常回撤w浪的30%~70%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = safeRatio(absLen(p1, p2), absLen(p0, p1));
      return { pass: r !== null && r >= 0.3 && r <= 0.7, overshoot: 0 };
    }, { kind: 'guideline' }),
    // 书籍勘误：y浪不是必须大于w浪的0.9倍，只是通常如此——原硬规则下界降为指引。
    makeJudge('zigzag-double.guide.y-gt-0.9w', 'ratio', 'y浪价格通常>w浪90%（非必须）', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = safeRatio(absLen(p2, p3), absLen(p0, p1));
      return { pass: r !== null && r > 0.9, overshoot: 0 };
    }, { kind: 'guideline' }),
    makeJudge('zigzag-double.guide.y-near-w-or-1.618', 'ratio', 'y浪价格倾向=w浪或1.618倍w浪', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = Math.abs(safeRatio(absLen(p2, p3), absLen(p0, p1)) || 0);
      return { pass: Math.abs(r - 1) < 0.15 || Math.abs(r - 1.618) < 0.2, overshoot: 0 };
    }, { kind: 'guideline' }),
    makeJudge('zigzag-double.guide.x-time-window', 'time', 'x浪时间通常介于w浪的61.8%~161.8%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = legIndexTime(p1, p2) / legIndexTime(p0, p1);
      return { pass: r >= 0.618 && r <= 1.618, overshoot: 0 };
    }, { kind: 'guideline' }),
  ];
  return { patternType: 'zigzag', direction, mode: 'double', label: '双锯齿（Double Zigzag w-x-y）', rules, guidelines };
}

// 三锯齿（书 §7.1 完整转录）。w/y/z 须单锯齿、x/xx 任意调整 → 文法承担。
function buildTripleZigzagManual(direction) {
  const rules = [
    makeJudge('zigzag-triple.ratio.x-retrace-20-100', 'ratio', 'x浪价格须回撤w浪价格的20%~100%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(safeRatio(absLen(p1, p2), absLen(p0, p1)), 0.2, 1.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    // 书籍勘误：y浪不是必须大于w浪的0.9倍，只是通常如此——原硬规则下界降为指引，上界(<5w)仍为规则。
    makeJudge('zigzag-triple.ratio.y-lt-5w', 'ratio', 'y浪价格须<w浪5倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      return normRange(safeRatio(absLen(p2, p3), absLen(p0, p1)), 0, 5, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('zigzag-triple.ratio.y-gt-x', 'ratio', 'y浪价格须大于x浪价格的1倍', (ctx) => {
      const [, p1, p2, p3] = ctx.points;
      return normRange(safeRatio(absLen(p2, p3), absLen(p1, p2)), 1.0, Infinity, { inclusiveMin: false });
    }, { basis: 'price' }),
    makeJudge('zigzag-triple.ratio.xx-retrace-20-100', 'ratio', 'xx浪价格须回撤y浪价格的20%~100%', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      return normRange(safeRatio(absLen(p3, p4), absLen(p2, p3)), 0.2, 1.0, { inclusiveMax: false });
    }, { basis: 'price' }),
    makeJudge('zigzag-triple.ratio.z-vs-xx-y-w', 'ratio', 'z浪须≥xx浪1倍、<y浪5倍、<w浪5倍', (ctx) => {
      const [p0, p1, p2, p3, p4, p5] = ctx.points;
      const z = absLen(p4, p5);
      const r1 = normRange(safeRatio(z, absLen(p3, p4)), 1.0, Infinity);
      const r2 = normRange(safeRatio(z, absLen(p2, p3)), 0, 5, { inclusiveMax: false });
      const r3 = normRange(safeRatio(z, absLen(p0, p1)), 0, 5, { inclusiveMax: false });
      return { pass: r1.pass && r2.pass && r3.pass, overshoot: r1.overshoot + r2.overshoot + r3.overshoot };
    }, { basis: 'price' }),
    makeJudge('zigzag-triple.time.x-lt-5w', 'time', 'x浪时间≤w浪5倍', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      return normRange(legIndexTime(p1, p2) / legIndexTime(p0, p1), 0, 5);
    }),
    makeJudge('zigzag-triple.time.y-lt-5w', 'time', 'y浪时间≤w浪5倍', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      return normRange(legIndexTime(p2, p3) / legIndexTime(p0, p1), 0, 5);
    }),
    makeJudge('zigzag-triple.time.z-lt-5w-5y', 'time', 'z浪时间≤w浪5倍且≤y浪5倍', (ctx) => {
      const [p0, p1, p2, p3, p4, p5] = ctx.points;
      const tz = legIndexTime(p4, p5);
      const ra = normRange(tz / legIndexTime(p0, p1), 0, 5);
      const rb = normRange(tz / legIndexTime(p2, p3), 0, 5);
      return { pass: ra.pass && rb.pass, overshoot: ra.overshoot + rb.overshoot };
    }),
    makeJudge('zigzag-triple.time.y-not-both-5x', 'time', 'y浪不能既价格>x浪5倍又时间>x浪5倍', (ctx) => {
      const [, p1, p2, p3] = ctx.points;
      return notBothBeyond(safeRatio(absLen(p2, p3), absLen(p1, p2)) || 0, legIndexTime(p2, p3) / legIndexTime(p1, p2), 5);
    }),
    makeJudge('zigzag-triple.time.z-not-both-5x', 'time', 'z浪不能既价格>x浪5倍又时间>x浪5倍（书§7.1）', ctx => {
      const [,p1,p2,,p4,p5]=ctx.points;
      return notBothBeyond(safeRatio(absLen(p4,p5),absLen(p1,p2))||0,legIndexTime(p4,p5)/legIndexTime(p1,p2),5);
    }),
    makeJudge('zigzag-triple.time.z-not-both-5xx', 'time', 'z浪不能既价格>xx浪5倍又时间>xx浪5倍', (ctx) => {
      const [, , , p3, p4, p5] = ctx.points;
      return notBothBeyond(safeRatio(absLen(p4, p5), absLen(p3, p4)) || 0, legIndexTime(p4, p5) / legIndexTime(p3, p4), 5);
    }),
    makeJudge('zigzag-triple.pattern.y-inside-0x','pattern','y任意子浪不得越过0-x连线（书§7.4 艾略特通道，手册外辅助条款）',ctx=>{
      const p=ctx.points,rail=book.line(p[0],p[2]);
      if(!rail) return {pass:false,overshoot:1};
      const bars=(ctx.candles||[]).slice(p[2].index,p[3].index+1);
      const values=bars.length?bars.map(c=>({timestamp:c.timestamp,high:c.high,low:c.low})):p.slice(2,4).map(q=>({timestamp:book.time(q),high:q.price,low:q.price}));
      const over=Math.max(0,...values.map(c=>direction==='down'?c.high-rail.at(c.timestamp):rail.at(c.timestamp)-c.low));
      return normGate(over<=1e-9,over,absLen(p[0],p[1]));
    },{basis:'gross',source:'auxiliary',basisRef:'§7.4'}),
    makeJudge('zigzag-triple.pattern.z-inside-0x','pattern','z任意子浪不得越过0-x连线（书§7.4 艾略特通道，手册外辅助条款）',ctx=>{
      const p=ctx.points,rail=book.line(p[0],p[2]);
      if(!rail) return {pass:false,overshoot:1};
      const bars=(ctx.candles||[]).slice(p[4].index,p[5].index+1);
      const values=bars.length?bars.map(c=>({timestamp:c.timestamp,high:c.high,low:c.low})):p.slice(4,6).map(q=>({timestamp:book.time(q),high:q.price,low:q.price}));
      const over=Math.max(0,...values.map(c=>direction==='down'?c.high-rail.at(c.timestamp):rail.at(c.timestamp)-c.low));
      return normGate(over<=1e-9,over,absLen(p[0],p[1]));
    },{basis:'gross',source:'auxiliary',basisRef:'§7.4'}),
  ];
  const guidelines = [
    makeJudge('zigzag-triple.guide.x-retrace-30-70', 'ratio', 'x浪通常回撤w浪的30%~70%', (ctx) => {
      const [p0, p1, p2] = ctx.points;
      const r = safeRatio(absLen(p1, p2), absLen(p0, p1));
      return { pass: r !== null && r >= 0.3 && r <= 0.7, overshoot: 0 };
    }, { kind: 'guideline' }),
    makeJudge('zigzag-triple.guide.xx-retrace-30-70', 'ratio', 'xx浪通常回撤y浪的30%~70%', (ctx) => {
      const [, , p2, p3, p4] = ctx.points;
      const r = safeRatio(absLen(p3, p4), absLen(p2, p3));
      return { pass: r !== null && r >= 0.3 && r <= 0.7, overshoot: 0 };
    }, { kind: 'guideline' }),
    // 书籍勘误：y浪价格通常>w浪90%，但非必须——由硬规则下界降为指引。
    makeJudge('zigzag-triple.guide.y-gt-0.9w', 'ratio', 'y浪价格通常>w浪90%（非必须）', (ctx) => {
      const [p0, p1, p2, p3] = ctx.points;
      const r = safeRatio(absLen(p2, p3), absLen(p0, p1));
      return { pass: r !== null && r > 0.9, overshoot: 0 };
    }, { kind: 'guideline' }),
  ];
  return { patternType: 'zigzag', direction, mode: 'triple', label: '三锯齿（Triple Zigzag w-x-y-xx-z）', rules, guidelines };
}

// ============================================================
// 4. 形态注册表（Q8 全形态竞争的候选集） + 文法（Q2 父浪限定子浪类别）
// ============================================================
//
// 每个形态声明：类别(klass: driving|corrective)、点数(points)、类型序列(seq)、
// 各腿子浪应有的类别(childRoles)、手册构造器。klass 决定它能否被某个角色采用；
// childRoles 决定递归拆解每条腿时的可选假设集——这就是「级别涌现」的机制。

const DRIVING = 'driving';
const CORRECTIVE = 'corrective';

function seqOf(direction, points) {
  const up = direction === 'up';
  const first = up ? 'L' : 'H';
  const arr = [];
  for (let i = 0; i < points; i += 1) arr.push(i % 2 === 0 ? first : (first === 'L' ? 'H' : 'L'));
  return arr;
}

// 几何交替校验：内部宏观点必须是相邻宏观点里的真极值——H 高于左右相邻、L 低于左右相邻。
// 类型交替(H/L)不足以保证方向真反转：下跌途中的"更低的高点(lower-high)"被选作连接浪的
// 向上目标时，"L→H"这条腿反而在下降，形态方向反了却仍过类型检查。这类骨架非近失、是结构
// 无效（连接浪/回撤浪没真正反向），须硬淘汰。所有合法形态（含收缩/扩散三角、扩散平台）都满足此式。
function macroAlternates(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return true;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const p = pts[i];
    if (p.type === 'H') {
      if (!(p.price > pts[i - 1].price && p.price > pts[i + 1].price)) return false;
    } else if (!(p.price < pts[i - 1].price && p.price < pts[i + 1].price)) return false;
  }
  return true;
}

// 宏观腿端点须为跨度内真极值（macro-endpoint-span-extreme）：每个内部宏观点，须是其左右相邻
// 宏观点之间那一段 segFine 细枢轴里的真极值——去 H 的严格高于窗口内每个细枢轴、去 L 的严格
// 低于。堵住"用更低的高点/更高的低点当端点、把真极值埋进腿里"的退化骨架（如 a 段收在 65705、
// 内部却藏着更高的 66924）。比 macroAlternates 更强并包含它（相邻宏观点也在窗口内）。
function legEndpointsSpanExtreme(pts, segFine) {
  if (!Array.isArray(pts) || pts.length < 3 || !Array.isArray(segFine)) return true;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const p = pts[i];
    const lo = pts[i - 1].index;
    const hi = pts[i + 1].index;
    for (const f of segFine) {
      if (f.index <= lo || f.index >= hi) continue;
      if (p.type === 'H') { if (f.price > p.price) return false; }
      else if (f.price < p.price) return false;
    }
  }
  return true;
}

// 腿内越过自身起点的约束（书§1.5、§4.1、§5.4/§6.2、§7.1；macro-endpoint-span-extreme 的收窄版）：
//   · 驱动腿、锯齿类调整腿：起点之后出现更极端价没有合法读法（2浪不过1浪起点、锯齿 b<a、x<w）。
//   · 可为平台/三角/联合形的调整腿：只有其 b' 能越过起点，且 b'<2a'，即越过幅度须小于此前
//     同腿顺向走出的最大幅度 a'。
// §3.15/§4.7 的正统终点（失败5浪/短C：腿终点之前已出现更极端价）不受影响。不能指望子浪文法
// 兜底：子腿点数不足成叶子时根本不检查。任一子角色方案允许越界即按宽松口径。
// 允许内部 b 越过本腿起点的形态：扩散/顺势平台（§5.4）、顺势三角（§6.2）、以平台/三角为子浪的联合形。
// 单锯齿 b<a、双/三锯齿 x<w，驱动腿 2 浪不过 1 浪起点——这些都不允许。
const ORIGIN_EXCURSION_PATTERNS = ['flat', 'flat-regular', 'flat-expanded', 'flat-running', 'triangle', 'sideways-double', 'sideways-triple'];
// 某腿在所有子角色方案下都不允许越过起点 → strict。
function legOriginStrict(pat, i) {
  const roleSets = [pat.childRoles, ...(pat.childRolesAlt || [])];
  return roleSets.every((roles) => roles && !(ROLE_PATTERNS[roles[i]] || [roles[i]]).some((id) => ORIGIN_EXCURSION_PATTERNS.includes(id)));
}
// 价格 price 出现在腿 start→end 之内（或之后、末腿仍在延伸）是否违反起点约束。progress 为此前顺向最大幅度 a'。
function originBreached(start, end, price, progress, strict) {
  const sign = end.price >= start.price ? 1 : -1;
  const move = sign * (price - start.price);
  return move < 0 && (strict || -move >= progress);
}

function legsRespectOrigin(pts, segFine, pat) {
  if (!Array.isArray(pts) || !Array.isArray(segFine) || !pat) return true;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const strict = legOriginStrict(pat, i);
    const p = pts[i];
    const q = pts[i + 1];
    const sign = q.price >= p.price ? 1 : -1; // 腿的顺向
    let progress = 0; // 此前顺向最大幅度 a'
    for (const f of segFine) {
      if (f.index <= p.index || f.index >= q.index) continue;
      const move = sign * (f.price - p.price);
      if (move > progress) progress = move;
      if (originBreached(p, q, f.price, progress, strict)) return false;
    }
  }
  return true;
}

// 子浪位置角色（enforce-strict-wave-grammar）：除类别 driving/corrective 外，按书细化到具体形态集合。
//   · 推动浪 1 浪=推动/引导楔形、3 浪=推动、5 浪=推动/终结楔形（书 1–7 章未明文，按 EWP 补足，ewpLegs 标注）
//   · 单锯齿 a=推动/引导楔形、c=推动/终结楔形（书 4.5）；平台形 c=推动/终结楔形（书 5.3）
//   · 双/三锯齿 w/y/z=单锯齿（书 7.3）；联合形 w/y/z=简单调整浪（书 1.7）
// 引导楔形内部 5-3-5-3-5 或 3-3-3-3-3（childRolesAlt 择一）；终结楔形内部 3-3-3-3-3（书 3.17 例）。
const ROLE_IMPULSE = 'impulse';
const ROLE_IMPULSE_LEADING = 'impulse|leading';
const ROLE_IMPULSE_ENDING = 'impulse|ending';
const ROLE_ZIGZAG = 'zigzag';
const ROLE_SIMPLE_CORRECTIVE = 'simple-corrective';
const ROLE_NON_TRIANGLE = 'corrective-no-triangle';
const ROLE_SIMPLE_NON_TRIANGLE = 'simple-corrective-no-triangle';
const ROLE_ZIGZAG_FAMILY = 'zigzag-family';
const ROLE_TRIANGLE_A = 'triangle-a';
const ROLE_TRIANGLE_E = 'triangle-e';

const PATTERNS = [
  {
    id: 'impulse-strict', klass: DRIVING, points: 6,
    childRoles: [ROLE_IMPULSE_LEADING, ROLE_NON_TRIANGLE, ROLE_IMPULSE, CORRECTIVE, ROLE_IMPULSE_ENDING],
    ewpLegs: [0, 2, 4],
    build: (dir) => buildImpulseStrictManual(dir),
  },
  {
    id: 'diagonal-leading', klass: DRIVING, points: 6,
    childRoles: [DRIVING, ROLE_NON_TRIANGLE, DRIVING, CORRECTIVE, DRIVING],
    childRolesAlt: [[CORRECTIVE, ROLE_NON_TRIANGLE, CORRECTIVE, CORRECTIVE, CORRECTIVE]],
    build: (dir) => buildDiagonalManual(dir, 'leading'),
  },
  {
    id: 'diagonal-ending', klass: DRIVING, points: 6,
    childRoles: [CORRECTIVE, ROLE_NON_TRIANGLE, CORRECTIVE, CORRECTIVE, CORRECTIVE],
    build: (dir) => buildDiagonalManual(dir, 'ending'),
  },
  {
    id:'diagonal-ending-expanding',klass:DRIVING,points:6,
    childRoles:[CORRECTIVE,ROLE_NON_TRIANGLE,CORRECTIVE,CORRECTIVE,CORRECTIVE],
    build:dir=>buildExpandingEndingManual(dir),
  },
  {
    id: 'zigzag', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_IMPULSE_LEADING, CORRECTIVE, ROLE_IMPULSE_ENDING],
    build: (dir) => buildZigzagManual(dir),
  },
  {
    id: 'flat', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_IMPULSE_ENDING],
    build: (dir) => buildFlatManual(dir),
  },
  // 书 05 章：平台形三子类（a/b 调整、c 驱动）。
  {
    id: 'flat-regular', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_IMPULSE_ENDING],
    build: (dir) => buildRegularFlatManual(dir),
  },
  {
    id: 'flat-expanded', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_IMPULSE_ENDING],
    build: (dir) => buildExpandedFlatManual(dir),
  },
  {
    id: 'flat-running', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_IMPULSE_ENDING],
    build: (dir) => buildRunningFlatManual(dir),
  },
  // 书 07 章：双/三锯齿。w/y/z 腿须「自身是单锯齿」→ 文法用具体形态 'zigzag' 约束。
  {
    id: 'zigzag-double', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_ZIGZAG, CORRECTIVE, ROLE_ZIGZAG],
    build: (dir) => buildDoubleZigzagManual(dir),
  },
  {
    id: 'zigzag-triple', klass: CORRECTIVE, points: 6,
    childRoles: [ROLE_ZIGZAG, CORRECTIVE, ROLE_ZIGZAG, CORRECTIVE, ROLE_ZIGZAG],
    build: (dir) => buildTripleZigzagManual(dir),
  },
  // 书 1.7：联合形（双/三重横向整理）。w/y/z 为简单调整浪，x/xx 任意，连接段有 70% 门槛。
  {
    id: 'sideways-double', klass: CORRECTIVE, points: 4,
    childRoles: [ROLE_SIMPLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_SIMPLE_CORRECTIVE],
    build: (dir) => buildDoubleSidewaysManual(dir),
  },
  {
    id: 'sideways-triple', klass: CORRECTIVE, points: 6,
    childRoles: [ROLE_SIMPLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_SIMPLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_SIMPLE_CORRECTIVE],
    build: (dir) => buildTripleSidewaysManual(dir),
  },
  // 书 06 章：收缩三角形 a-b-c-d-e（各腿均为调整浪）。
  {
    id: 'triangle', klass: CORRECTIVE, points: 6,
    childRoles: [ROLE_TRIANGLE_A, ROLE_ZIGZAG_FAMILY, ROLE_NON_TRIANGLE, ROLE_NON_TRIANGLE, ROLE_TRIANGLE_E],
    build: (dir) => buildContractingTriangleManual(dir),
  },
];

const MIN_POINTS = {
  [DRIVING]: Math.min(...PATTERNS.filter((p) => p.klass === DRIVING).map((p) => p.points)),
  [CORRECTIVE]: Math.min(...PATTERNS.filter((p) => p.klass === CORRECTIVE).map((p) => p.points)),
};

// 文法角色 → 允许的形态集合：'driving'/'corrective' 按类别，细化角色按书列出具体形态。
const ROLE_PATTERNS = {
  [DRIVING]: PATTERNS.filter((p) => p.klass === DRIVING).map((p) => p.id),
  [CORRECTIVE]: PATTERNS.filter((p) => p.klass === CORRECTIVE).map((p) => p.id),
  [ROLE_IMPULSE]: ['impulse-strict'],
  [ROLE_IMPULSE_LEADING]: ['impulse-strict', 'diagonal-leading'],
  [ROLE_IMPULSE_ENDING]: ['impulse-strict', 'diagonal-ending', 'diagonal-ending-expanding'],
  [ROLE_ZIGZAG]: ['zigzag'],
  [ROLE_SIMPLE_CORRECTIVE]: ['zigzag', 'flat', 'flat-regular', 'flat-expanded', 'flat-running', 'triangle'],
  [ROLE_NON_TRIANGLE]: PATTERNS.filter(p=>p.klass===CORRECTIVE && p.id!=='triangle').map(p=>p.id),
  [ROLE_SIMPLE_NON_TRIANGLE]: ['zigzag','flat','flat-regular','flat-expanded','flat-running'],
  [ROLE_ZIGZAG_FAMILY]: ['zigzag','zigzag-double','zigzag-triple'],
  [ROLE_TRIANGLE_A]: ['zigzag','zigzag-double','zigzag-triple','flat','flat-regular','flat-expanded','flat-running'],
  [ROLE_TRIANGLE_E]: ['zigzag','zigzag-double','zigzag-triple','triangle'],
};

// 角色中文名（违规描述用）
const ROLE_CN = {
  [DRIVING]: '驱动浪(五浪)',
  [CORRECTIVE]: '调整浪(三波)',
  [ROLE_IMPULSE]: '推动浪',
  [ROLE_IMPULSE_LEADING]: '推动浪或引导楔形',
  [ROLE_IMPULSE_ENDING]: '推动浪或终结楔形',
  [ROLE_ZIGZAG]: '单锯齿',
  [ROLE_NON_TRIANGLE]: '非三角形调整浪',
  [ROLE_SIMPLE_NON_TRIANGLE]: '非三角形简单调整浪',
  [ROLE_ZIGZAG_FAMILY]: '锯齿类调整浪',
  [ROLE_TRIANGLE_A]: '锯齿类或平台形',
  [ROLE_TRIANGLE_E]: '锯齿类或一次三角形',
  [ROLE_SIMPLE_CORRECTIVE]: '简单调整浪（单锯齿/平台形/收缩三角形）',
};

// 允许"末浪失败、正统终点不是价格极值"的形态（§3.8 失败5浪、§4.7 短C、§5 C未达的平台），
// 且须有对应的失败闸门兜底：推动浪 truncated-five-min-70-four、锯齿 c≥0.9b、平台 c 比例。
// 楔形没有实现失败5浪的 70% 闸门，不纳入——否则底部之后的反弹/回落会被吞成"失败的5浪"。
const ORTHODOX_END_PATTERNS = ['impulse-strict', 'zigzag', 'flat', 'flat-regular', 'flat-expanded', 'flat-running'];

function roleAllows(role, patternId) {
  const ids = ROLE_PATTERNS[role];
  return ids ? ids.includes(patternId) : role === patternId;
}

function patternMatchesRole(pat, role) {
  return roleAllows(role, pat.id);
}

const rolePointsMemo = new Map();
function rolePoints(role) {
  if (rolePointsMemo.has(role)) return rolePointsMemo.get(role);
  const ids = ROLE_PATTERNS[role] || [role];
  const pts = PATTERNS.filter((p) => ids.includes(p.id)).map((p) => p.points);
  const n = pts.length ? Math.min(...pts) : 4;
  rolePointsMemo.set(role, n);
  return n;
}

function isDrivingPattern(patternId) {
  return roleAllows(DRIVING, patternId);
}

// ============================================================
// 5. 切分（Q8 + rank-competing-wave-counts §2）：把一段细枢轴按目标点数 n
//    枚举「显著性短名单 + 交替子序列」多套合法切分，交给 decompose 逐套打分排名。
// ============================================================
//
// 交替序列（首尾类型固定）长度与 n 同奇偶；旧版每次删掉一对「最小振幅的内部相邻枢轴」
// 贪心坍缩到 n，只回一种切分——搜索空间=1，可能漏掉更优的宏观分法（如把某个大摆动
// 误当噪音坍缩掉）。coarsenByPairs 保留作为兜底，segmentations() 改为多解枚举。

function coarsenByPairs(segFine, n) {
  if (segFine.length < n) return null;
  if ((segFine.length - n) % 2 !== 0) return null;
  const arr = segFine.slice();
  // 保护全段的全局最高/最低枢轴：它们几乎必是浪型的关键拐点，不该在坍缩中被当噪音删掉
  // （修「全局最低 57717 被 6 点坍缩吞掉」这类与边界 126296 同类的极值丢失）。
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < arr.length; i += 1) {
    if (arr[i].price > arr[hiI].price) hiI = i;
    if (arr[i].price < arr[loI].price) loI = i;
  }
  const protHi = arr[hiI];
  const protLo = arr[loI];
  const isProtected = (p) => p === protHi || p === protLo;
  while (arr.length > n) {
    let bestI = -1;
    let bestAmp = Infinity;
    let fbI = -1; // 兜底：若无法在不动极值的前提下坍缩，则允许删最小对
    let fbAmp = Infinity;
    for (let i = 1; i + 1 <= arr.length - 2; i += 1) {
      const amp = Math.abs(arr[i].price - arr[i + 1].price);
      if (amp < fbAmp) { fbAmp = amp; fbI = i; }
      if (isProtected(arr[i]) || isProtected(arr[i + 1])) continue;
      if (amp < bestAmp) { bestAmp = amp; bestI = i; }
    }
    const rm = bestI >= 0 ? bestI : fbI;
    if (rm < 0) return null;
    arr.splice(rm, 2);
  }
  return arr;
}

// 摆动显著性（拓扑存活序）：复用 coarsenByPairs 同一套「反复删相邻振幅最小对」的
// 贪心化简，但不停在目标点数 n，一路做到只剩首尾，并记录每个内部枢轴被删除的次序。
// 存活越久（越晚被删）代表在全局拓扑上越显著——这比「只看紧邻两侧的价格落差」更稳健：
// 后者是纯局部量度，会把 97963/82814 这类全局关键拐点误判为不显著（若其紧邻枢轴恰好
// 很近），反而让无关紧要的小反弹挤进短名单、产出不合理的宏观切分。
function significanceRank(segFine) {
  const rankByIdx = new Map();
  const n = segFine.length;
  if (n <= 2) return rankByIdx;
  const arr = segFine.map((p, idx) => ({ price: p.price, idx }));
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < arr.length; i += 1) {
    if (arr[i].price > arr[hiI].price) hiI = i;
    if (arr[i].price < arr[loI].price) loI = i;
  }
  const protHi = arr[hiI];
  const protLo = arr[loI];
  const isProtected = (x) => x === protHi || x === protLo;
  let step = 0;
  while (arr.length > 2) {
    let bestI = -1;
    let bestAmp = Infinity;
    let fbI = -1;
    let fbAmp = Infinity;
    for (let i = 1; i + 1 <= arr.length - 2; i += 1) {
      const amp = Math.abs(arr[i].price - arr[i + 1].price);
      if (amp < fbAmp) { fbAmp = amp; fbI = i; }
      if (isProtected(arr[i]) || isProtected(arr[i + 1])) continue;
      if (amp < bestAmp) { bestAmp = amp; bestI = i; }
    }
    const rm = bestI >= 0 ? bestI : fbI;
    if (rm < 0) break;
    rankByIdx.set(arr[rm].idx, step);
    rankByIdx.set(arr[rm + 1].idx, step);
    arr.splice(rm, 2);
    step += 1;
  }
  for (const x of arr) rankByIdx.set(x.idx, Infinity); // 存活到最后（含首尾、被保护极值）= 最高显著性
  return rankByIdx;
}

const SEG_SHORTLIST_M = 12; // 显著性短名单上限：约束组合规模的护栏（design §2.2）
const SEG_MAX_COMBOS = 60; // 单次 segmentations 调用返回的组合数上限（性能护栏）

// 显著性短名单：内部枢轴（不含首尾）按拓扑存活序取前 M 个，恒并入全局最高/最低
// （它们几乎必是关键拐点，不该被坍缩当噪音丢弃）。按原始时间序（索引升序）返回。
function significantShortlist(segFine, maxM) {
  const n = segFine.length;
  if (n <= 2) return [];
  const internal = [];
  for (let i = 1; i < n - 1; i += 1) internal.push(i);
  if (internal.length <= maxM) return internal;

  let hiI = internal[0];
  let loI = internal[0];
  for (const i of internal) {
    if (segFine[i].price > segFine[hiI].price) hiI = i;
    if (segFine[i].price < segFine[loI].price) loI = i;
  }
  const picked = new Set([hiI, loI]);
  const rankByIdx = significanceRank(segFine);
  const ranked = internal
    .filter((i) => !picked.has(i))
    .sort((a, b) => (rankByIdx.get(b) ?? -1) - (rankByIdx.get(a) ?? -1));
  for (const i of ranked) {
    if (picked.size >= maxM) break;
    picked.add(i);
  }
  return Array.from(picked).sort((a, b) => a - b);
}

// 在已按原始顺序排好的候选索引里，穷举所有「恰选 k 个、保持相对顺序」的组合。
function indexCombinations(idxArr, k) {
  const out = [];
  const n = idxArr.length;
  if (k < 0 || k > n) return out;
  if (k === 0) return [[]];
  const combo = [];
  const go = (start) => {
    if (combo.length === k) { out.push(combo.slice()); return; }
    for (let i = start; i <= n - (k - combo.length); i += 1) {
      combo.push(idxArr[i]);
      go(i + 1);
      combo.pop();
    }
  };
  go(0);
  return out;
}

/**
 * 宏观分段（rank-competing-wave-counts §2）：显著性短名单 + 交替子序列穷举，产出
 * 多套合法切分交给 decompose 逐套打分排名（下游 scoreCandidate/compareCandidates/
 * beam 原样复用，不改契约）。首尾固定；内部从短名单选 n-2 个、保持时间序；只留
 * 与首点类型交替相符的组合——细枢轴本就严格交替，故等价于「相邻所选点在原数组中
 * 的索引间隔为奇数」。按组合内枢轴显著性之和降序截断到 SEG_MAX_COMBOS。
 * 旧贪心坍缩结果始终作为兜底纳入（短名单枚举为空时不回退到空结果）。
 */
function segmentations(segFine, n) {
  if (segFine.length === n) return [segFine.slice()];
  if (segFine.length < n) return [];

  const k = n - 2;
  const lastIdx = segFine.length - 1;
  const shortlist = significantShortlist(segFine, SEG_SHORTLIST_M);
  const rankByIdx = significanceRank(segFine);
  const seen = new Set();
  const scored = [];

  if (k >= 0 && shortlist.length >= k) {
    for (const idxCombo of indexCombinations(shortlist, k)) {
      let ok = true;
      let prev = 0;
      for (const i of idxCombo) {
        if ((i - prev) % 2 === 0) { ok = false; break; }
        prev = i;
      }
      if (ok && (lastIdx - prev) % 2 === 0) ok = false; // 末段间隔也须为奇数
      if (!ok) continue;

      const pts = [segFine[0], ...idxCombo.map((i) => segFine[i]), segFine[lastIdx]];
      const key = pts.map((p) => p.index).join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      const sig = idxCombo.reduce((s, i) => s + Math.min(rankByIdx.get(i) ?? 0, 1e6), 0);
      scored.push({ pts, sig });
    }
  }

  scored.sort((a, b) => b.sig - a.sig);
  const results = scored.slice(0, SEG_MAX_COMBOS).map((x) => x.pts);

  // 兜底：原贪心坍缩结果始终纳入，防短名单枚举为空、也保持既有行为不回退
  const greedy = coarsenByPairs(segFine, n);
  if (greedy) {
    const key = greedy.map((p) => p.index).join(',');
    if (!seen.has(key)) results.push(greedy);
  }

  return results;
}

// 楔形专用枚举（diagonal-candidate-enumeration）：楔形的 3、4、5 浪是小幅收敛摆动，常被 segmentations 的
// 显著性短名单整体漏掉。这里不看显著性，按价格几何直接枚举 6 点读法，只用所有楔形共有的普适条件预筛：
// 2 浪不越过 0 点、3 浪越过 1 浪终点、4 浪回撤小于 3 浪（终点不越过 3 浪起点）。
// 收敛、4 浪可否切入 1 浪等楔形专有判断留给形态自带规则集（scoreCandidate），避免预筛与规则分叉。
const DIAG_ENUM_MAX_PIVOTS = 60; // 内部枢轴超过它不枚举（组合量级失控）；沿用原搜索并保持 searchLimited
const DIAG_ENUM_KEEP = 12; // 枚举结果经基础分筛选后保留的读法数上限
const DIAGONAL_PATTERN_IDS = ['diagonal-leading', 'diagonal-ending', 'diagonal-ending-expanding'];
function diagonalSegmentations(segFine, direction) {
  const n = segFine.length;
  if (n < 6 || n - 2 > DIAG_ENUM_MAX_PIVOTS) return [];
  const seq = seqOf(direction, 6);
  const s = direction === 'up' ? 1 : -1;
  const px = (i) => s * segFine[i].price;
  if (segFine[0].type !== seq[0] || segFine[n - 1].type !== seq[5]) return [];
  const out = [];
  for (let i1 = 1; i1 < n - 1; i1 += 1) {
    if (segFine[i1].type !== seq[1]) continue;
    for (let i2 = i1 + 1; i2 < n - 1; i2 += 1) {
      if (segFine[i2].type !== seq[2] || px(i2) <= px(0)) continue; // 2 浪不越过 0 点
      for (let i3 = i2 + 1; i3 < n - 1; i3 += 1) {
        if (segFine[i3].type !== seq[3] || px(i3) <= px(i1)) continue; // 3 浪越过 1 浪终点
        for (let i4 = i3 + 1; i4 < n - 1; i4 += 1) {
          if (segFine[i4].type !== seq[4] || px(i4) <= px(i2)) continue; // 4 浪回撤小于 3 浪
          out.push([segFine[0], segFine[i1], segFine[i2], segFine[i3], segFine[i4], segFine[n - 1]]);
        }
      }
    }
  }
  return out;
}

// 按枢轴身份切片：外包线同一根 K 线上有高低两个枢轴，只按 index 切会多带/少带一个点
// （子腿首尾与父级端点对不上）。端点不在 segFine 里时退回按 index 区间。
function sliceFine(segFine, a, b) {
  const pos = (q) => segFine.findIndex((p) => p === q || (p.index === q.index && p.type === q.type && p.price === q.price));
  const ia = pos(a);
  const ib = pos(b);
  if (ia >= 0 && ib >= 0) return segFine.slice(Math.min(ia, ib), Math.max(ia, ib) + 1);
  const lo = Math.min(a.index, b.index);
  const hi = Math.max(a.index, b.index);
  return segFine.filter((p) => p.index >= lo && p.index <= hi);
}

// 书 3.16 特例：收缩三角形的「运行总量」= 其最长一个子浪的最高点到最低点的价差，
// 而非整段的高低差（通用 computeMeasures 的定义）。用于纠正三角形节点的 gross 口径。
function triangleGross(points, candles) {
  if (!Array.isArray(points) || points.length < 2) return null;
  let fromIdx = points[0].index;
  let toIdx = points[1].index;
  let longest = -1;
  for (let i = 0; i < points.length - 1; i += 1) {
    const len = absLen(points[i], points[i + 1]);
    if (len > longest) { longest = len; fromIdx = points[i].index; toIdx = points[i + 1].index; }
  }
  const ext = rangeExtreme(candles, fromIdx, toIdx);
  return Number.isFinite(ext.maxHigh) && Number.isFinite(ext.minLow) ? ext.maxHigh - ext.minLow : null;
}

// ============================================================
// 5.5 跨级别指引（Q11=b：tier4 平局裁决）+ 量能注记（Q16=b：仅注记）
// ============================================================
//
// tier4 用「建树后才能查」的软判别：需要子树信息（交替）或多腿几何（浪个性）。
// 只在 tier1–tier3 持平时影响排序，不动摇硬规则主序。

/**
 * 跨级别指引命中数（越多越优）。当前实现两条可计算项：
 *   · 浪个性（Q15=b）：推动浪的 3 浪最强（幅度≥1、5 浪）。
 *   · 交替（书 1.7）：以子形态族区分——2 浪与 4 浪拆解出的形态族不同即视为交替。
 */
function crossDegreeHits(candidate) {
  let hits = 0;
  const pts = candidate.points;
  const isImpulseFamily = isDrivingPattern(candidate.patternId);

  if (isImpulseFamily && pts.length >= 6) {
    const w1 = absLen(pts[0], pts[1]);
    const w3 = absLen(pts[2], pts[3]);
    const w5 = absLen(pts[4], pts[5]);
    if (w3 >= w1 && w3 >= w5) hits += 1; // 3浪最强
  }

  return hits;
}

// 书§1.7：调整浪分「陡直」（单/双/三锯齿）与「横向」（平台、收缩三角形、联合形）；以单锯齿起始的
// 双重横向整理「有时」算陡直——两可，不计。null = 子浪未识别或两可。
function correctiveSlope(node) {
  const c = node && !node.isLeaf && node.primary;
  if (!c) return null;
  const id = c.patternId;
  if (id === 'zigzag' || id === 'zigzag-double' || id === 'zigzag-triple') return 'steep';
  if (id.startsWith('sideways-')) {
    const w = c.children && c.children[0] && c.children[0].primary;
    return w && w.patternId === 'zigzag' ? null : 'sideways';
  }
  if (id.startsWith('flat') || id === 'triangle') return 'sideways';
  return null;
}

// 书§1.7：推动浪2浪与4浪「陡直/横向」交替（不是简单/复杂、也不是时间长短的交替）；楔形几乎不交替，不计。
function alternationHit(candidate) {
  if (candidate.patternId !== 'impulse-strict' || !candidate.children) return false;
  const s2 = correctiveSlope(candidate.children[1]), s4 = correctiveSlope(candidate.children[3]);
  return !!(s2 && s4 && s2 !== s4);
}

function avgVol(candles, i0, i1) {
  let s = 0;
  let n = 0;
  for (let i = Math.min(i0, i1); i <= Math.max(i0, i1); i += 1) {
    const c = candles[i];
    if (c && Number.isFinite(c.volume)) { s += c.volume; n += 1; }
  }
  return n ? s / n : null;
}

/**
 * 量能注记（不参与评分，Q16=b）：推动浪 3 浪均量与 1 浪均量的配合/背离。
 */
function volumeNote(candidate, candles) {
  const isImpulseFamily = isDrivingPattern(candidate.patternId);
  if (!isImpulseFamily || candidate.points.length < 6) return null;
  const p = candidate.points;
  const v1 = avgVol(candles, p[0].index, p[1].index);
  const v3 = avgVol(candles, p[2].index, p[3].index);
  if (v1 == null || v3 == null || v1 === 0) return null;
  return v3 > v1 ? '量能配合：3浪均量>1浪' : '量能背离：3浪均量≤1浪';
}

// ============================================================
// 6. 递归拆解引擎（Q2 + Q8 + Q7 + Q12）
// ============================================================
//
// decompose 对一段细枢轴（含首尾、交替）在 allowedClasses 限定下全形态竞争，
// 每形态按需点数切分、评分，并递归拆每条腿（文法：childRoles 限定子浪类别）。
// 子腿若能拆但其最优（受限类别）仍带违规 → 记一次文法违规并入父级 tier1（硬约束）。
// 子腿数据不足以成形（末级）→ 叶子，不计违规（Q3=b 宽容：数据不足不证伪）。

function leafNode(segFine, role, timeframe = null) {
  return { isLeaf: true, segFine, role, primary: null, alternates: [], label: '末级/不可再分', timeframe, verificationStatus:'pending', verificationReason:'数据点数或递归深度不足，位置角色待验证' };
}

/**
 * 子浪结构判定：对一条腿分别按「驱动(五浪)」和「调整(三波)」各拆一次、比较拟合，
 * 得出这条腿的真实性格。这是「a浪(须驱动) 还是 W浪(须调整)」下定论的关键——
 * 不再只问"能不能凑成所需角色"，而是问"它本质更像五浪还是三波"。
 */
function legCharacter(legFine, candles, depth, opts) {
  const asCorr = decompose(legFine, candles, [CORRECTIVE], depth, opts);
  const asDrv = legFine.length >= MIN_POINTS[DRIVING]
    ? decompose(legFine, candles, [DRIVING], depth, opts) : null;
  const cS = asCorr && !asCorr.isLeaf && asCorr.primary ? asCorr.primary.score : null;
  const dS = asDrv && !asDrv.isLeaf && asDrv.primary ? asDrv.primary.score : null;
  // 「能干净地走成五浪」即是驱动性（书：合法的5浪计数=推动）；仅当它当不成干净五浪时，
  // 才考虑调整性——否则规则稀少的6点调整形态会把干净推动腿误判成调整。
  const dClean = dS && dS.tier1 === 0;
  const cClean = cS && cS.tier1 === 0;
  let character = null;
  if (dClean) character = 'driving';
  else if (cClean) character = 'corrective';
  else if (dS && cS) character = compareCandidates(dS, cS) <= 0 ? 'driving' : 'corrective';
  else if (dS) character = 'driving';
  else if (cS) character = 'corrective';
  // canDrive/canCorrect（grammar-role-fulfillment）：这条腿「能否胜任」某角色 = 该方向存在
  // 干净拆解（tier1=0）。文法判定用它，而非「最佳性格 character」——歧义腿（两者都干净）应能
  // 胜任任一角色，不因「驱动优先」的 character 在调整位被误报违规。
  return { character, drivingNode: asDrv, correctiveNode: asCorr, canDrive: !!dClean, canCorrect: !!cClean };
}

// 文法违规判据（grammar-role-fulfillment §2）：这条腿是否「无法胜任」所需角色。
// 胜任 = 所需方向存在干净拆解（canDrive/canCorrect）。歧义腿（两者都干净）胜任任一角色→不违规。
// 仅当所需方向拆不干净时才违规；当两方向都拆不干净时，退回旧口径（用最佳性格 character 判），
// 避免「腿本身成不了任何干净结构」时漏判。
function grammarViolatesRole(lc, requiredChar) {
  if (!lc) return false;
  if (lc.canDrive || lc.canCorrect) {
    return requiredChar === 'driving' ? !lc.canDrive : !lc.canCorrect;
  }
  return !!(lc.character && lc.character !== requiredChar);
}

// 位置角色违规判据（enforce-strict-wave-grammar，严格口径）：该腿须在角色允许的形态内存在
// 规则全过（tier1=0）的拆解才算胜任（歧义腿亦然）；否则一律违规——不再因「各读法都不干净」
// 退回比最佳读法（旧 grammarViolatesRole 口径）。点数不足的叶子不走这里（数据不足不证伪）。
function legRoleViolation(role, info) {
  return !info.roleClean;
}

// 形态标签缩写：去掉括号里的英文记法；楔形标签形如「推动浪（引导楔形 …）」，须保留楔形名，
// 否则会缩成「推动浪」，写出「须为推动浪，实测为推动浪」这种自相矛盾的说明。
function shortPatternName(label) {
  const m = label.match(/（(引导楔形|终结楔形|楔形)/);
  return m ? m[1] : label.replace(/（.*$/, '');
}

// 简报/说明用的形态简称：楔形类保留具体楔形名，否则"驱动浪（楔形…）"与"驱动浪（扩散终结楔形…）"都缩成"驱动浪"。
function briefPatternName(label) {
  const m = String(label || '').match(/（([^（）；，]*?楔形)/);
  return m ? m[1] : String(label || '').replace(/（.*$/, '');
}

// bestLabel：该腿的最佳读法；bestAllowed：最佳读法本属于允许形态、只是自身带违规
function roleViolationNote(legLabel, role, bestLabel, ewp, bestAllowed = false) {
  const need = ROLE_CN[role] || role;
  const name = bestLabel ? shortPatternName(bestLabel) : null;
  let actual;
  if (!name) actual = '拆不出干净结构';
  else if (bestAllowed) actual = `拆不出规则全过的读法（最接近：${name}，自身违规）`;
  else actual = `实测为${name}`;
  return `${legLabel} 须为${need}，${actual}${ewp ? '（EWP）' : ''}`;
}

// 类别角色（driving / corrective）违规说明。严格口径下，最佳性格与所需一致、只是拆不出规则全过的
// 读法时也违规——此时不能写「更像同一性格」，改写成「最接近：X，自身违规」。
function classRoleViolationNote(legLabel, role, character, closestLabel) {
  const cn = (c) => (c === DRIVING ? '驱动浪(五浪)' : '调整浪(三波)');
  if (character === role) {
    const name = closestLabel ? shortPatternName(closestLabel) : null;
    return `${legLabel} 须为${cn(role)}，拆不出规则全过的${cn(role)}${name ? `（最接近：${name}，自身违规）` : ''}`;
  }
  return `${legLabel} 须为${cn(role)}，走不成干净的${cn(role)}（更像${cn(character)}）`;
}

// 单锯齿配对约束（书 4.5）：a 为引导楔形时 c 不得为终结楔形。只有两腿都「只能」读成楔形时才违规。
function zigzagDiagonalPairViolates(a, c) {
  return !!(a.leading && !a.impulse && c.ending && !c.impulse);
}

const primaryClean = (n) => !!(n && !n.isLeaf && n.primary && n.primary.score.tier1 === 0);

/**
 * 子腿按位置角色判定（decompose 与 evaluateExplicitCount 共用）。depth 为父级深度。
 * 返回 { node, violates, note }：node 为挂进树的子节点——胜任时取角色内最优拆解，
 * 违规时（细化角色）取该腿的最佳读法，让读者看到它实际像什么；点数不足 → 叶子、不违规（Q3=b）。
 */
function evaluateLegRole(childFine, role, candles, depth, opts, legLabel = '', ewp = false) {
  const local = evaluateLocalLegRole(childFine, role, candles, depth, opts, legLabel, ewp);
  const node = local.node;
  const status = node && !node.isLeaf && node.primary
    ? node.primary.score.verificationStatus || 'pending' : 'pending';
  let evidence = {status:local.violates || status === 'invalid' ? 'pending' : status, role, sourceTimeframe:opts.timeframe || null,
    verificationScope:node && node.primary ? node.primary.verificationScope : null,
    reason:local.violates ? '本周期未找到干净结构；较小周期和搜索覆盖待验证' : node && node.isLeaf ? node.verificationReason : '子角色证据继承', attempts:[],
    provenRoles:node && !node.isLeaf && node.primary ? node.primary.score.provenRoles || 0 : 0,
    requiredRoles:node && !node.isLeaf && node.primary ? node.primary.score.requiredRoles || 1 : 1};
  if (opts.verification && evidence.status !== 'verified' && childFine && childFine.length>=2) {
    evidence = opts.verification.evaluate(childFine[0],childFine[childFine.length-1],role,opts.timeframe);
  }
  // 本周期已拆出的角色违规是已知失败：只有较小周期给出 verified 的合法结构才能撤销。
  // 较小周期"没证伪"（pending、缺数据、搜索预算耗尽）不等于证明合法，不得把违规降成 pending。
  const lowerProof = evidence.status === 'verified';
  const violates = local.violates ? !lowerProof : !!opts.evidenceMode && evidence.status === 'invalid';
  const adopted=(!local.violates || lowerProof) && evidence.adoptedNode || local.node;
  const publicEvidence={...evidence};delete publicEvidence.adoptedNode;
  if (local.violates && !lowerProof) {
    publicEvidence.status='invalid';
    publicEvidence.reason='本周期拆不出该角色的合法结构'+(evidence.reason ? '；较小周期：'+evidence.reason : '');
  }
  if(adopted && adopted.primary) { publicEvidence.adoptedPatternId=adopted.primary.patternId;publicEvidence.adoptedTimeframe=adopted.primary.timeframe || null; }
  return {...local, node:adopted, evidence:publicEvidence, violates,
    note:violates ? (local.note || (legLabel+' 的位置角色在较小周期验证失败')) : null};
}

function evaluateLocalLegRole(childFine, role, candles, depth, opts, legLabel = '', ewp = false) {
  if (childFine.length < rolePoints(role) || depth + 1 >= opts.maxDepth) {
    return { node: leafNode(childFine, role, opts.timeframe), violates: false, note: null };
  }
  const lc = legCharacter(childFine, candles, depth + 1, opts);
  let roleNode;
  if (role === DRIVING) roleNode = lc.drivingNode || lc.correctiveNode;
  else if (role === CORRECTIVE) roleNode = lc.correctiveNode;
  else {
    // 快路径：legCharacter 已算出的同类候选里若已有「规则全过且形态属于该角色」者，直接采用；
    // 否则再按角色单独拆解确认（类别拆解的前沿可能漏掉角色内的干净读法，违规判定仍须严格）
    const classNode = ROLE_PATTERNS[role].every((id) => isDrivingPattern(id)) ? lc.drivingNode : lc.correctiveNode;
    const pool = classNode && !classNode.isLeaf ? [classNode.primary, ...(classNode.alternates || [])] : [];
    const hit = pool.find((c) => c && c.score.tier1 === 0 && roleAllows(role, c.patternId));
    roleNode = hit
      ? { isLeaf: false, segFine: childFine, primary: hit, alternates: pool.filter((c) => c && c !== hit && roleAllows(role, c.patternId)) }
      : decompose(childFine, candles, [role], depth + 1, opts);
  }
  let roleClean;
  if (role === DRIVING) roleClean = lc.canDrive;
  else if (role === CORRECTIVE) roleClean = lc.canCorrect;
  else roleClean = primaryClean(roleNode);
  const bestNode = lc.character === 'driving' ? lc.drivingNode : lc.correctiveNode;
  const best = bestNode && !bestNode.isLeaf && bestNode.primary ? bestNode.primary : null;
  const violates = legRoleViolation(role, {
    roleClean, anyClean: lc.canDrive || lc.canCorrect, bestPatternId: best ? best.patternId : null,
  });
  if (!violates) return { node: roleNode || leafNode(childFine, role, opts.timeframe), violates: false, note: null };

  // 类别角色沿用旧展示节点（报告/测试依赖）；细化角色展示最佳读法并写明实测形态
  if (role === DRIVING || role === CORRECTIVE) {
    const closest = roleNode && !roleNode.isLeaf && roleNode.primary ? roleNode.primary.manual.label : null;
    return {
      node: roleNode || leafNode(childFine, role, opts.timeframe),
      violates: true,
      note: classRoleViolationNote(legLabel, role, lc.character, closest),
    };
  }
  // 最佳读法本属于允许形态（只是自身带违规）→ 展示角色内最优拆解；否则展示最佳读法（它实际像什么）
  const bestAllowed = !!(best && roleAllows(role, best.patternId));
  const shown = bestAllowed || !bestNode || bestNode.isLeaf ? (roleNode || leafNode(childFine, role, opts.timeframe)) : bestNode;
  const shownLabel = shown && !shown.isLeaf && shown.primary ? shown.primary.manual.label : null;
  return {
    node: shown,
    violates: true,
    note: roleViolationNote(legLabel, role, shownLabel, ewp, bestAllowed),
  };
}

// 该腿能否以某单一形态干净成立（配对约束用；按形态 id 走 decompose，命中缓存）
function legCleanAs(childFine, patternId, candles, depth, opts) {
  if (childFine.length < rolePoints(patternId)) return false;
  return primaryClean(decompose(childFine, candles, [patternId], depth + 1, opts));
}

/**
 * 按形态 childRoles（及 childRolesAlt）逐腿判定，取违规最少的一套；单锯齿追加 a/c 楔形配对约束。
 * legFines[i] 为第 i 腿的细枢轴。
 */
function childPairScore(a,c) {
  const sa=a.score,sc=c.score;
  return {severe:(sa.severe||0)+(sc.severe||0),tier1:sa.tier1+sc.tier1,tier2:sa.tier2+sc.tier2,tier3:sa.tier3+sc.tier3,guideHits:sumGuideHits(sa.guideHits,sc.guideHits),tier4:sa.tier4+sc.tier4,
    auxiliary:(sa.auxiliary||0)+(sc.auxiliary||0),evidenceMode:sa.evidenceMode||sc.evidenceMode,pendingRatio:((sa.pendingRatio||0)+(sc.pendingRatio||0))/2,
    incompleteness:(sa.incompleteness||0)+(sc.incompleteness||0),complexity:(sa.complexity||0)+(sc.complexity||0)};
}
function selectedChildEvidence(previous,node) {
  const c=node.primary;
  return {...previous,status:c.score.verificationStatus || 'pending',verificationScope:c.verificationScope || null,
    adoptedPatternId:c.patternId,adoptedTimeframe:c.timeframe || null,
    selection:{reason:'采用满足父子约束的实际候选',points:c.points.map(p=>({price:p.price,index:p.index,timestamp:p.timestamp})),verificationStatus:c.score.verificationStatus || 'pending'}};
}

// 文法问题按来源分档：手册条款计违规；辅助条款（手册外正文）只计辅助数。排序键 = 硬×1000 + 辅助。
const isAuxIssue = (x) => x && x.source === 'auxiliary';
const issueRank = (issues) => issues.filter((x) => !isAuxIssue(x)).length * 1000 + issues.filter(isAuxIssue).length;
function evaluateChildRoles(pat, legFines, candles, depth, opts) {
  const legLabels = waveLabelsFor(pat.id);
  const ewpLegs = pat.ewpLegs || [];
  let best = null;
  for (const roles of [pat.childRoles, ...(pat.childRolesAlt || [])]) {
    const children = [];
    const notes = [];
    const evidence = [];
    let violations = 0;
    roles.forEach((role, i) => {
      const childOpts=pat.id==='triangle' && i===4 ? (opts.triangleEContext && depth===opts.triangleEContext.depth ? {...opts,forbidTriangle:true} : {...opts,triangleEContext:{depth:depth+1}}) : {...opts,forbidTriangle:false};
      const effectiveRole=childOpts.forbidTriangle && role===ROLE_TRIANGLE_E ? ROLE_ZIGZAG_FAMILY : role;
      const r = evaluateLegRole(legFines[i], effectiveRole, candles, depth, childOpts, legLabels[i] || `第${i + 1}腿`, ewpLegs.includes(i));
      children.push(r.node);
      evidence.push({...r.evidence,legLabel:legLabels[i] || String(i+1)});
      if (r.violates) { violations += 1; notes.push({ kind: 'grammar', desc: r.note, overshoot: 0, legIndex: i }); }
    });
    // Parent constraints use adopted structures even when finer descendants remain pending.
    // Try compatible A/C alternatives before rejecting their greedy pair.
    if(pat.id==='zigzag') {
      const choices=i=>children[i] && !children[i].isLeaf ? [children[i].primary,...(children[i].alternates||[])].filter(c=>c && c.score.tier1===0 && roleAllows(roles[i],c.patternId)) : [];
      let compatible=null;
      for(const a of choices(0)) for(const c of choices(2)) {
        const trial=[{...children[0],primary:a},children[1],{...children[2],primary:c}];
        if(!book.parentChildIssues(pat.id,trial).some(x=>!isAuxIssue(x)) && (!compatible || compareCandidates(childPairScore(a,c),childPairScore(compatible[0].primary,compatible[2].primary))<0)) compatible=trial;
      }
      if(compatible) { children[0]=compatible[0];children[2]=compatible[2];
        for(const i of [0,2]) evidence[i]=selectedChildEvidence(evidence[i],children[i]); }
    }
    // Flat C, multi-zigzag W/Y and triangle 105% constraints can require a non-greedy child.
    for(let i=0;i<children.length;i++) {
      const n=children[i];if(!n || n.isLeaf) continue;
      let issueCount=issueRank(book.parentChildIssues(pat.id,children,(k,c)=>roleAllows(roles[k],c.patternId)));
      for(const alternative of n.alternates||[]) {
        if(!alternative || alternative.score.tier1!==0 || !roleAllows(roles[i],alternative.patternId)) continue;
        const trial=children.slice();trial[i]={...n,primary:alternative};
        const count=issueRank(book.parentChildIssues(pat.id,trial,(k,c)=>roleAllows(roles[k],c.patternId)));
        if(count<issueCount) { children[i]=trial[i];evidence[i]=selectedChildEvidence(evidence[i],trial[i]);issueCount=count; }
      }
    }
    const issues=book.parentChildIssues(pat.id,children,(i,c)=>roleAllows(roles[i],c.patternId));
    const auxNotes=issues.filter(isAuxIssue);
    const hardIssues=issues.filter(x=>!isAuxIssue(x));
    violations+=hardIssues.length;notes.push(...hardIssues);
    const auxViolations=auxNotes.length;
    const pendingRoles = evidence.filter(e => e.status === 'pending').length;
    if (!best || violations < best.violations || (violations === best.violations && (pendingRoles < best.pendingRoles
      || (pendingRoles === best.pendingRoles && auxViolations < best.auxViolations)))) best = {children, notes, violations, auxNotes, auxViolations, evidence, pendingRoles,
      provenRoles:evidence.filter(e=>e.status==='verified').length,
      unavailableRoles:evidence.filter(e=>e.status!=='verified' && e.dataUnavailable).length,
      // §3.23 酌情忽略的子浪：本腿直接豁免 + 采用子结构内部已累计的豁免
      waivedRoles:evidence.filter(e=>e.waived).length+children.reduce((n,c)=>n+((c && !c.isLeaf && c.primary && c.primary.score && c.primary.score.waivedRoles)||0),0),
      requiredRoles:roles.length};
    if (violations === 0 && pendingRoles === 0 && auxViolations === 0) break;
  }
  return best;
}

function atResolutionBoundary(opts,depth,candles,points) {
  if(!opts.finestResolution || opts.timeframe!==opts.finestResolution || depth<1 || opts.maxDepth<=depth || points.some(p=>p.provisional)) return false;
  const step={'5m':300,'15m':900,'1h':3600,'4h':14400}[opts.finestResolution]||null;
  if(!step) return false;
  const bars=(candles||[]).slice(points[0].index,points.at(-1).index+1);
  return bars.length===points.at(-1).index-points[0].index+1 && bars.length>=2 && bars.every((c,i)=>Number.isFinite(c.high)&&Number.isFinite(c.low)&&c.high>=c.low&&(!i||c.timestamp-bars[i-1].timestamp===step));
}
function resolveParentPathRules(score,pts,children,direction,candles) {
  if(!score.pendingRules || !score.pendingRules.length) return score;
  const pendingRules=[],failed=score.failed.slice();
  for(const rule of score.pendingRules) {
    if(rule.id==='impulse.pattern.wave4-not-cross-wave1') {
      const segment=i=>{
        const child=children[i] && children[i].primary;
        return child && child.validationCandles ? {ctx:{points:child.points,candles:child.validationCandles},from:child.points[0],to:child.points.at(-1)} : {ctx:{points:pts,candles},from:pts[i],to:pts[i+1]};
      };
      const result=book.waveFourGate(null,pts,direction==='up',segment(0),segment(3));
      if(result.undetermined) pendingRules.push(rule);
      else if(!result.pass) failed.push({...rule,overshoot:result.overshoot});
      continue;
    }
    if(rule.id==='impulse.pattern.wave3-percent-not-shortest') {
      const segments=[0,2,4].map(i=>{
        const child=children[i] && children[i].primary;
        return child && child.validationCandles ? {ctx:{points:child.points,candles:child.validationCandles},from:child.points[0],to:child.points.at(-1)} : {ctx:{points:pts,candles},from:pts[i],to:pts[i+1]};
      });
      const result=percentageThirdGate(null,segments);
      if(result.undetermined) pendingRules.push(rule);
      else if(!result.pass) failed.push({...rule,overshoot:result.overshoot});
      continue;
    }
    if(rule.id.endsWith('.time.wave4-le-2x-wave3')) {
      const three=children[2] && children[2].primary,four=children[3] && children[3].primary;
      const span=c=>c && c.validationCandles && c.validationCandles.length>1 && Number.isFinite(c.points[0].timestamp) && Number.isFinite(c.points.at(-1).timestamp)
        ? {d:Math.abs(c.points.at(-1).timestamp-c.points[0].timestamp),unit:Math.abs(c.validationCandles[1].timestamp-c.validationCandles[0].timestamp)} : null;
      const s3=span(three),s4=span(four);
      const result=s3 && s4 ? waveFourTimeGate(s3.d,s4.d,Math.max(s3.unit,s4.unit)) : {undetermined:true};
      if(result.undetermined) pendingRules.push(rule);
      else if(!result.pass) failed.push({...rule,overshoot:result.overshoot});
      continue;
    }
    const isDiagW4 = rule.id === 'diagonal.pattern.wave4-not-retrace-100-of-3';
    const i = isDiagW4 || rule.id.includes('wave4-not-cross') || rule.id === 'impulse.pattern.truncated-five-min-70-four'
      ? 3 : rule.id.includes('wave2-not-retrace') ? 1 : null;
    const child = i == null ? null : children[i] && children[i].primary;
    if (!child || !child.validationCandles) { pendingRules.push(rule); continue; }
    const threshold = isDiagW4 ? pts[2].price : (i === 3 ? pts[1].price : pts[0].price);
    const refAmp = isDiagW4 ? absLen(pts[2], pts[3]) : absLen(pts[0], pts[1]);
    const childCtx = { points: child.points, candles: child.validationCandles };
    const res = rule.id === 'impulse.pattern.truncated-five-min-70-four'
      ? truncatedFifthGate(null, pts, direction === 'up', { ctx: childCtx, from: child.points[0], to: child.points.at(-1) })
      : book.pathGate(childCtx, child.points[0], child.points.at(-1), threshold, direction === 'up', refAmp);
    if(res.undetermined) pendingRules.push(rule);
    else if(!res.pass) failed.push({...rule,overshoot:res.overshoot});
  }
  const tier1=failed.length,tier2=failed.reduce((n,r)=>n+r.overshoot,0);
  return {...score,pendingRules,failed,tier1,tier2,severe:failed.filter(f=>f.overshoot>SEVERE_OVERSHOOT).length,penalized:tier1>0};
}

const SCOPE_RANK={'1w':6,'1d':5,'4h':4,'1h':3,'15m':2,'5m':1};
function coarsestBoundedScope(scopes) {
  let best=null;
  for(const scope of scopes) {
    if(!scope || scope.kind!=='bounded') continue;
    if(!best || (SCOPE_RANK[scope.finestTimeframe]||0)>(SCOPE_RANK[best.finestTimeframe]||0)) best=scope;
  }
  return best;
}

// 未验证比例：较小周期数据补不上（dataUnavailable）的角色不计入分母，也不计入分子——
// 书§3.10 要求补数据下钻验证；补不上时它对任何读法都不是证据，不得因腿数多少拉开比例。
function pendingRatioOf(ev) {
  const checkable=(ev.requiredRoles||0)-(ev.unavailableRoles||0);
  return checkable>0 ? 1-(ev.provenRoles||0)/checkable : 0;
}
function scopedVerification(score,ev,manual,boundary) {
  if(score.tier1>0 || ev.violations>0 || ev.evidence.some(e=>e.status==='invalid')) return 'invalid';
  if(manual.sourceIncomplete || score.pendingRules && score.pendingRules.length || score.deferred && score.deferred.length) return 'pending';
  return boundary || !ev.pendingRoles ? 'verified' : 'pending';
}

function decompose(segFine, candles, allowedRoles, depth, opts) {
  if(allowedRoles.includes(ROLE_TRIANGLE_E) && !opts.triangleEContext) opts={...opts,triangleEContext:{depth}};
  if (!Array.isArray(segFine) || segFine.length < 2) return leafNode(segFine, allowedRoles[0], opts.timeframe);

  // 记忆化（rank-competing-wave-counts §2 的配套修复）：不同顶层候选常共享同一段
  // 子腿区间（如两种分段都会切出「97963→60001」），legCharacter 会对它重复递归。
  // 用「区间起止索引 + 允许角色 + 深度」为键缓存，命中直接复用，同 run 内跨候选共享。
  const cacheKey = opts.cache
    ? `${segFine[0].index}|${segFine[segFine.length - 1].index}|${allowedRoles.join(',')}|${depth}|${opts.triangleEContext ? opts.triangleEContext.depth : ''}|${!!opts.forbidTriangle}|${opts.finestResolution || ''}|${opts.timeframe || ''}|${opts.maxDepth}|${opts.beamK}|${!!opts.evidenceMode}|${!!opts.diagonalEnumeration}`
    : null;
  if (cacheKey && opts.cache.has(cacheKey)) return opts.cache.get(cacheKey);

  const start = segFine[0];
  const end = segFine[segFine.length - 1];
  const direction = end.price >= start.price ? 'up' : 'down';

  // 终止（Q7）：点数不足以成形任一允许形态 → 叶子
  const minPts = Math.min(...allowedRoles.map((r) => rolePoints(r)));
  if (depth >= opts.maxDepth || segFine.length < minPts) {
    const leaf = leafNode(segFine, allowedRoles[0], opts.timeframe);
    if (cacheKey) opts.cache.set(cacheKey, leaf);
    return leaf;
  }

  // 两段式 beam（rank-competing-wave-counts §2 的配套修复）：segmentations() 现在
  // 每形态可回多套切分，若像旧版那样对每个原始候选都先递归展开子树（含 legCharacter
  // 对每条子腿的双向 decompose）再统一排序截断，分支因子会随深度指数级放大、直接 OOM。
  // 改为「先用不含子树的基础分（scoreCandidate 本就不需要子树）做前沿筛选，
  // 只对少数幸存者才展开子树」——标准 beam search 做法，也是 beamK 命名本该有的语义。
  // 顶层无父级位置：引导/终结楔形价格规则相同、引导楔形内部结构包含终结楔形的 3-3-3-3-3，
  // 两者会以同一点位重复出现——只保留引导楔形一条，标「位置待定」（enforce-strict-wave-grammar）
  const positionless = depth === 0 && (allowedRoles.includes(DRIVING) || !!opts.positionlessTop);
  const lite = [];
  const diagonalEnum = depth === 0 && !!opts.diagonalEnumeration;
  const diagonalStats = [];
  for (const pat of PATTERNS) {
    if (!allowedRoles.some((r) => patternMatchesRole(pat, r))) continue;
    if (opts.forbidTriangle && pat.id==='triangle') continue;
    if (positionless && pat.id === 'diagonal-ending') continue;
    const seq = seqOf(direction, pat.points);
    if (start.type !== seq[0] || end.type !== seq[seq.length - 1]) continue;
    if (segFine.length < pat.points) continue;

    // 「区间 × 形态」的切分与基础分与所需角色无关：同一段腿按 corrective / zigzag / simple-corrective
    // 等不同角色各拆一次时共享（enforce-strict-wave-grammar 引入细化角色后的性能配套）
    const liteKey = opts.cache ? `lite|${start.index}|${end.index}|${pat.id}|${diagonalEnum ? 'diag' : ''}` : null;
    let entries = liteKey ? opts.cache.get(liteKey) : null;
    if (!entries) {
      entries = [];
      const liteEntry = (pts) => {
        if (!pts.every((p, i) => p.type === seq[i])) return null;
        if (!macroAlternates(pts)) return null; // 快筛：淘汰"下降的连接浪"（lower-high 当上冲目标）
        // §3.15/§4.7：正统终点可不同于极值；但腿内越过自身起点受限（驱动腿禁止，调整腿须 b'<2a'）。
        if (!legsRespectOrigin(pts, segFine, pat)) return null;

        const measures = computeMeasures(pts, direction, candles);
        // 书 3.16 特例：三角形的运行总量按「最长子浪高低差」口径纠正
        if (pat.id === 'triangle') {
          const tg = triangleGross(pts, candles);
          if (tg != null) measures.gross = tg;
        }
        const ctx = { points: pts, direction, candles, measures };
        const manual=pat.build(direction);
        const score = applyInProgressRuleGate({points:pts,direction,manual,score:scoreCandidate(ctx,manual)},candles);
        score.incompleteness = computeIncompleteness(pts); // 同样便宜（只看 pts），提前计入前沿筛选
        return { pat, pts, measures, score };
      };
      const ptsKey = (pts) => pts.map((p) => p.index).join(',');
      const seen = new Set();
      for (const pts of segmentations(segFine, pat.points)) {
        seen.add(ptsKey(pts));
        const entry = liteEntry(pts);
        if (entry) entries.push(entry);
      }
      // 楔形补充枚举：只在验证窗口根（depth 0）且显式开启时做；合格（tier1=0）者按基础分取前 DIAG_ENUM_KEEP
      if (diagonalEnum && DIAGONAL_PATTERN_IDS.includes(pat.id)) {
        const stat = { considered: 0, kept: 0, skipped: segFine.length - 2 > DIAG_ENUM_MAX_PIVOTS };
        const extra = [];
        for (const pts of diagonalSegmentations(segFine, direction)) {
          if (seen.has(ptsKey(pts))) continue;
          stat.considered += 1;
          const entry = liteEntry(pts);
          if (entry && entry.score.tier1 === 0) extra.push(entry);
        }
        extra.sort((a, b) => compareCandidates(a.score, b.score) || (ptsKey(a.pts) < ptsKey(b.pts) ? -1 : 1));
        const kept = extra.slice(0, DIAG_ENUM_KEEP);
        stat.kept = kept.length;
        entries.push(...kept);
        entries.diagonalEnumeration = stat;
      }
      if (liteKey) opts.cache.set(liteKey, entries);
    }
    if (entries.diagonalEnumeration) diagonalStats.push({ patternId: pat.id, ...entries.diagonalEnumeration });
    lite.push(...entries);
  }

  if (lite.length === 0) {
    const leaf = leafNode(segFine, allowedRoles[0], opts.timeframe);
    if (cacheKey) opts.cache.set(cacheKey, leaf);
    return leaf;
  }

  // 前沿筛选：按基础分（tier1/tier2/complexity/tier3，grammar 与 tier4 尚未计入）
  // 粗排，只对前 preRankKeep 名展开子树。grammar 违规只会把 tier1 往上加（不会减），
  // 缓冲区留够余量以降低「基础分领先者被 grammar 反超」时漏选真实最优的概率。
  // 顶层（depth 0）额外放宽：排名数法表要「按形态去重后全列」，需要更多顶层候选原料
  // （rank-competing-wave-counts）。放宽只发生在最外层这一个节点，不进深层递归，
  // 故不会引发分支因子爆炸——指数放大来自深层嵌套，顶层单节点多展开一些是安全的。
  // 顶层全量展开只给主图最外层；子周期验证器传 expandAllTop:false，按普通深层前沿收敛（性能/内存）。
  const isTop = depth === 0 && opts.expandAllTop !== false;
  const preRankKeep = isTop
    ? Math.max((opts.beamK || 3) * 4, 30)
    : Math.max((opts.beamK || 3) * 4, 12);
  const liteSorted = lite
    .slice()
    .sort((a, b) => compareCandidates(
      { ...a.score, tier4: 0, complexity: patternComplexity(a.pat.id) },
      { ...b.score, tier4: 0, complexity: patternComplexity(b.pat.id) },
    ));
  // 顶层（最外层单节点）全量展开所有候选切分——不做 preRankKeep 截断。原因：排名数法表
  // 要「按形态去重后全列」，而每种形态族的「干净代表」用的分点各不相同，且是否干净往往取决于
  // 展开子树后的文法违规（base score 看不出），故必须把每种形态的多个分点都全量打分，才能
  // 稳定找到各族的干净代表。顶层只有一个节点、且 legCharacter 的子腿分解经 opts.cache 大量
  // 共享，378 个候选的实际增量成本有限（实测详见 tasks 4）。深层仍按 preRankKeep 收敛。
  const shortlisted = isTop ? liteSorted : liteSorted.slice(0, preRankKeep);

  const candidates = shortlisted.map(({ pat, pts, measures, score:baseScore }) => {
    let score=baseScore;
    // 文法：逐腿按位置角色递归拆解（enforce-strict-wave-grammar：角色细化到书中规定的具体形态）
    const legFines = pat.childRoles.map((_, i) => sliceFine(segFine, pts[i], pts[i + 1]));
    const boundary=atResolutionBoundary(opts,depth,candles,pts);
    const ev = boundary ? {
      children:legFines.map((fine,i)=>({...leafNode(fine,pat.childRoles[i],opts.timeframe),resolutionBoundary:true})),
      evidence:pat.childRoles.map((role,i)=>({status:'resolution_boundary',role,legLabel:waveLabelsFor(pat.id)[i],reason:'§3.23最细分辨率工程豁免：不证明该子角色',sourceTimeframe:opts.timeframe})),
      violations:0,notes:[],auxNotes:[],auxViolations:0,pendingRoles:pat.childRoles.length,provenRoles:0,requiredRoles:pat.childRoles.length,
    } : evaluateChildRoles(pat, legFines, candles, depth, opts);
    const children = ev.children;
    score=resolveParentPathRules(score,pts,children,direction,candles);
    const grammarViolations = ev.violations;
    const grammarNotes = ev.notes; // 文法违规明细（供报告"违规原因"展示，Q2=a）

    const manual = pat.build(direction);
    const positionPending = positionless && (pat.id === 'diagonal-leading' || pat.id === 'diagonal-ending-expanding');
    const candidate = {
      patternId: pat.id,
      klass: pat.klass,
      manual: positionPending && pat.id==='diagonal-leading' ? { ...manual, label: '驱动浪（楔形 Diagonal，位置待定）' } : manual,
      direction,
      points: pts,
      measures,
      children,
      evidence:ev.evidence,
      timeframe:opts.timeframe || null,
    };
    if (positionPending) candidate.positionPending = true;
    // tier4 跨级别指引（需 children，故此处计算）；衰竭与量能为注记（不评分）
    const tier4 = crossDegreeHits(candidate);
    const totalTier1 = score.tier1 + grammarViolations;
    // 文法违规带越界权重计入 tier2（structured-wave-report §2.4）：不再让"结构性格不对"
    // 在越界维度白占便宜、平票压过"仅差一丝比例"的候选。
    const totalTier2 = score.tier2 + grammarViolations * GRAMMAR_OVERSHOOT;
    const incompleteness = computeIncompleteness(pts); // 框架A候选恒为0（末点非provisional）
    const alternates24 = alternationHit(candidate);
    const guideHits = alternates24 ? { ...score.guideHits, pattern: score.guideHits.pattern + 1 } : score.guideHits;
    const hits = alternates24 ? [...score.hits, { id: 'impulse.guide.alternation-2-4', desc: '2浪与4浪陡直/横向交替（书§1.7）', layer: 'pattern' }] : score.hits;
    const auxNotes = [...(score.auxFailed || []), ...(ev.auxNotes || [])];
    const isTrunc = book.isTruncated(candidate);
    const isFailedC = book.failedC(candidate);
    candidate.score = { ...score, hits, guideHits, tier3: -hits.length, guidelineTotal: score.guidelineTotal + (pat.id === 'impulse-strict' ? 1 : 0),
      tier1: totalTier1, tier2: totalTier2, grammarViolations, grammarNotes, auxNotes, auxiliary: auxNotes.length, tier4, incompleteness, truncated: (isTrunc || isFailedC) ? 1 : 0, complexity: patternComplexity(pat.id), penalized: totalTier1 > 0,
      evidenceMode:!!opts.evidenceMode, pendingRoles:ev.pendingRoles,
      provenRoles:ev.provenRoles, requiredRoles:ev.requiredRoles,
      unavailableRoles:ev.unavailableRoles||0,
      waivedRoles:ev.waivedRoles||0,
      pendingRatio:pendingRatioOf(ev),
      verificationStatus:scopedVerification(score,ev,manual,boundary) };
    // 逐级验证下各腿可能截止于不同周期（有的 4h、有的 1h）：父级取最粗的一档，报告不夸大成更细的验证范围。
    const inheritedScope=coarsestBoundedScope([...ev.evidence.map(e=>e.verificationScope),...children.map(c=>c.primary && c.primary.verificationScope)]);
    candidate.verificationScope={kind:boundary || children.some(c=>c.primary && c.primary.verificationScope && c.primary.verificationScope.kind==='bounded') || ev.evidence.some(e=>e.verificationScope && e.verificationScope.kind==='bounded') ? 'bounded' : 'recursive',
      finestTimeframe:opts.finestResolution || inheritedScope && inheritedScope.finestTimeframe || null,policy:opts.finestResolution?'book-3.23-resolution-boundary':inheritedScope && inheritedScope.policy || null,
      exemptedRoles:boundary?pat.childRoles.map((role,i)=>({role,legLabel:waveLabelsFor(pat.id)[i]})):[],
      note:boundary?'本层结构已识别；更细子角色按声明分辨率豁免，不等于无限级别验证':null};
    candidate.sourceLimitations=manual.sourceLimitations || [];
    candidate.truncated = isTrunc;
    candidate.completionStatus=book.completion(candidate);
    candidate.status=book.COMPLETION_CN[candidate.completionStatus];
    Object.defineProperty(candidate, "validationCandles", {value:candles,enumerable:false});
    candidate.volumeNote = volumeNote(candidate, candles);
    return candidate;
  });

  const ranked = candidates.slice().sort((a, b) => compareCandidates(a.score, b.score));
  // 顶层保留全部备选（供排名表按形态去重全列，覆盖所有形态族）；序列化时会另行去重截断
  // （dedupeAlternatesForSerialize）以控制 JSON 体积。深层仍按 beamK 收敛，控制树体积与性能。
  const result = {
    isLeaf: false,
    segFine,
    timeframe:opts.timeframe || null,
    searchLimited: segFine.length > 8 || (!isTop && liteSorted.length > preRankKeep),
    primary: ranked[0],
    alternates: isTop ? ranked.slice(1) : ranked.slice(1, opts.beamK),
  };
  if (diagonalEnum) Object.defineProperty(result, 'diagonalEnumeration', { value: diagonalStats, enumerable: false });
  if (cacheKey) opts.cache.set(cacheKey, result);
  return result;
}

// ============================================================
// 6.5 进行中浪与投影层（Q9=a）：标注末浪 + 预期（斐波目标，标注为推断）
// ============================================================
//
// 进行中的判定锚点是边界锚定打上的 provisional 末枢轴：凡某节点主选的末点带 provisional，
// 说明该结构的末浪正落在当前边缘、尚未走完。沿主链的最后一条腿逐层下探，最深处即当前微浪。

/**
 * 投影层（不评分）：给进行中的末腿一个「完成区间」预期。参考浪取该形态第 1 腿的幅度，
 * 以 0.618/1.0/1.618 倍从末腿起点投影。明确标注为推断、非确定。
 */
function computeLegExpectation(from, to, refAmp) {
  const up = to.price >= from.price;
  const amp = refAmp || Math.abs(to.price - from.price);
  const dir = up ? 1 : -1;
  return {
    note: '推断，非确定',
    currentLegDir: up ? 'up' : 'down',
    fibTargets: [0.618, 1.0, 1.618].map((m) => ({ mult: m, price: from.price + dir * amp * m })),
  };
}

function computeExpectation(pattern, k) {
  const pts = pattern.points;
  const refAmp = absLen(pts[0], pts[1]) || Math.abs(pts[k].price - pts[k - 1].price);
  return computeLegExpectation(pts[k - 1], pts[k], refAmp);
}

// 书02章 通道 → 投影层（不评分）：为一个形态节点建艾略特通道，投影下一拐点边界价（作用二），
// 并给完成判定提示（作用一）。复用老模块 buildChannel/channelExitHint。
const CHANNEL_CN = { parallel: '平行', contracting: '收缩', expanding: '扩散' };

// 书03章 3.22 斐波那契时间共振 → 面向未来的「转折时间窗」（投影层，不评分）：
// 从每个枢轴按斐波数列向后（越过当前 K 线）投影潜在转折 K 线，≥2 个枢轴重合的未来日
// 即多源共振时间窗。用等间隔外推时间戳。
const FIB_SEQ = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144];

function fibTimeWindows(finePivots, candles, horizon = 60) {
  if (!Array.isArray(candles) || candles.length < 2 || !Array.isArray(finePivots)) return [];
  const lastIdx = candles.length - 1;
  const interval = (candles[1].timestamp - candles[0].timestamp) || 86400;
  const marks = new Map();
  for (const piv of finePivots) {
    for (const n of FIB_SEQ) {
      const bar = piv.index + n;
      if (bar > lastIdx && bar <= lastIdx + horizon) marks.set(bar, (marks.get(bar) || 0) + 1);
    }
  }
  const windows = [];
  for (const [bar, count] of marks.entries()) {
    if (count >= 2) windows.push({ bar, count, ts: candles[lastIdx].timestamp + (bar - lastIdx) * interval });
  }
  windows.sort((a, b) => a.bar - b.bar);
  return windows.slice(0, 3);
}

function channelProjection(primary, candles) {
  if (!primary || !Array.isArray(primary.points) || primary.points.length < 4) return null;
  const p = primary.points;
  const shim = {
    patternType: primary.manual.patternType,
    mode: primary.manual.mode,
    direction: primary.direction,
    points: p,
    endIndex: p[p.length - 1].index,
    label: primary.manual.label,
  };
  let channel = null;
  try { channel = buildChannel(shim); } catch (e) { channel = null; }
  if (!channel) return null;
  const lastLegSpan = Math.max(1, p[p.length - 1].index - p[p.length - 2].index);
  const projIndex = shim.endIndex + lastLegSpan;
  let exitHint = null;
  try { exitHint = channelExitHint(shim, candles, channel); } catch (e) { exitHint = null; }
  // 作用二（下一拐点投影）仅在数值合理时可信：收敛/发散通道外推常给出负价或天量价，
  // 尤其当该形态已走完时无意义。用参考价过滤，不合理则置 null，只保留作用一（完成提示）。
  const refPrice = Math.abs(p[p.length - 1].price) || 1;
  const sane = (v) => Number.isFinite(v) && v > refPrice * 0.5 && v < refPrice * 2;
  const baseAt = channel.base.at(projIndex);
  const railAt = channel.rail.at(projIndex);
  return {
    channelType: channel.channelType,
    channelTypeCn: CHANNEL_CN[channel.channelType] || channel.channelType,
    note: channel.note,
    projIndex,
    baseAt: sane(baseAt) ? baseAt : null,
    railAt: sane(railAt) ? railAt : null,
    targetSane: sane(baseAt) || sane(railAt),
    exitHint,
  };
}

/**
 * 沿主链下探标注进行中浪（就地写入 node.primary.status / currentWave / totalWaves / expectation）。
 */
function annotateInProgress(node) {
  if (!node || node.isLeaf || !node.primary) return node;
  const p=node.primary;
  p.completionStatus=book.completion(p);p.status=book.COMPLETION_CN[p.completionStatus];
  (p.children||[]).forEach(annotateInProgress);
  if(p.points.at(-1).provisional) {
    p.currentWave=p.points.length-1;p.totalWaves=p.currentWave;
    const last=p.children.at(-1);
    if(!last || last.isLeaf) p.expectation=computeExpectation(p,p.currentWave);
  }
  return node;
}

/**
 * 顶层入口的方向性裁剪：顶层结构应覆盖「主趋势的完整段」——从一个全局极值走到另一个全局极值，
 * 而不是硬拖到最后一根K线。否则会把「已走完的大跌 + 之后的反弹」塞进一个形态，使第1浪长得离谱。
 *
 * 做法：起点取更早出现的全局极值，终点取另一个全局极值（如 BTC：126296高 → 57717低）。
 * 极值之后的走势（57717→现在的反弹）留给 buildCountTree 作为进行中的后续结构处理。
 * 首尾天然一高一低、方向明确。这是 Q8「起点锚→主趋势终点」的落地细化，属可迭代的入口启发式。
 */
function directionalTopSpan(fine) {
  if (!Array.isArray(fine) || fine.length < 2) return fine;
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < fine.length; i += 1) {
    if (fine[i].price > fine[hiI].price) hiI = i;
    if (fine[i].price < fine[loI].price) loI = i;
  }
  const startI = Math.min(hiI, loI); // 更早出现的全局极值
  const endI = Math.max(hiI, loI);   // 另一个全局极值 = 主趋势的终点
  const span = fine.slice(startI, endI + 1);
  return span.length >= 2 ? span : fine.slice(startI);
}

/**
 * 框架B的顶层区间（rank-competing-wave-counts §3.1，解开 directionalTopSpan 焊死）：
 * 起点与框架A相同（更早出现的全局极值），但终点不再钦定"另一个全局极值"，而是延伸到
 * now（最后一个细枢轴，通常 provisional）。表达"读法2"——当前走势可能是更高级别、
 * 尚未走完的浪的内部子腿，而非"已完成结构 + 附加反弹"。
 */
function directionalSpanToNow(fine) {
  if (!Array.isArray(fine) || fine.length < 2) return fine;
  let hiI = 0;
  let loI = 0;
  for (let i = 1; i < fine.length; i += 1) {
    if (fine[i].price > fine[hiI].price) hiI = i;
    if (fine[i].price < fine[loI].price) loI = i;
  }
  const startI = Math.min(hiI, loI);
  return fine.slice(startI);
}

/**
 * 引擎入口：对整段细枢轴（应已含边界锚定）做顶层全形态竞争（driving + corrective）。
 */
function buildCountTree(finePivots, candles, options = {}) {
  const opts = { ...options, beamK: options.beamK || 3, maxDepth: options.maxDepth || 6, variants: options.variants || 1, cache: new Map() };
  let topSpan = options.trimTop === false ? finePivots : directionalTopSpan(finePivots);
  let tree = decompose(topSpan, candles, [DRIVING, CORRECTIVE], 0, opts);
  if(options.trimTop!==false && topSpan && topSpan.length) {
    const start=topSpan[0],lastConfirmed=[...finePivots].reverse().find(p=>!p.provisional && p.type!==start.type);
    if(lastConfirmed && lastConfirmed.index>topSpan.at(-1).index) {
      // §3.15/§4.7 正统终点只覆盖"末浪失败"：失败5浪（推动/楔形）、短C（单锯齿）、C未达（平台）。
      // 联合形/三角形等的末点仍须是极值；且全局极值须落在该结构内部（它是被失败末浪"没再越过"的那个点），
      // 否则就是把当前尚在进行的走势硬塞进"已完成的历史结构"。
      const extreme=topSpan.at(-1);
      const orthodox=finePivots.filter(p=>p.index>=start.index && p.index<=lastConfirmed.index);
      const extra=decompose(orthodox,candles,ORTHODOX_END_PATTERNS,0,{...opts,positionlessTop:true});
      const extraPool=[extra.primary,...(extra.alternates||[])]
        .filter(c=>c && c.points.some(p=>p.index===extreme.index))
        .map(c=>{
          const endPrice=c.points.at(-1).price;
          const nonExtreme=c.direction==='down' ? endPrice>extreme.price+1e-9 : endPrice<extreme.price-1e-9;
          return nonExtreme
            ? {...c, orthodoxNonExtreme:true, innerExtreme:extreme.price, score:{...c.score, nonExtremeEnd:1}}
            : c;
        });
      const pool=[tree.primary,...(tree.alternates||[]),...extraPool].filter(Boolean).sort((a,b)=>compareCandidates(a.score,b.score));
      if(pool.length) { tree={...tree,isLeaf:false,primary:pool[0],alternates:pool.slice(1)};
        topSpan=finePivots.filter(p=>p.index>=pool[0].points[0].index && p.index<=pool[0].points.at(-1).index);tree.segFine=topSpan;
      }
    }
  }
  annotateInProgress(tree);
  if (tree && tree.primary) {
    tree.channel = channelProjection(tree.primary, candles);
    tree.fibTimeWindows = fibTimeWindows(finePivots, candles);
  }

  // 当进行中的 provisional 末枢轴与顶层起点同型、被方向裁剪剔除时（完成结构走到最后一个
  // 确认枢轴、当前正沿反向走一条尚未确认的腿），把这条在建腿作为顶层进行中浪单独挂出。
  const globalLast = Array.isArray(finePivots) && finePivots.length ? finePivots[finePivots.length - 1] : null;
  const spanLast = Array.isArray(topSpan) && topSpan.length ? topSpan[topSpan.length - 1] : null;
  if (globalLast && globalLast.provisional && spanLast && globalLast.index > spanLast.index) {
    // 参考幅度取「紧邻的上一条完成腿」（同量级的可比波），而非顶级大浪1，避免投影尺度失真。
    const idx = finePivots.indexOf(spanLast);
    const prev = idx > 0 ? finePivots[idx - 1] : null;
    const refAmp = prev ? Math.abs(spanLast.price - prev.price) : 0;
    const exp = computeLegExpectation(spanLast, globalLast, refAmp);
    // 修正：refAmp 是「刚在极值处、投影第一条反向小腿」的口径；当这条在建腿已顺势跑过基于
    // refAmp 的完成投影（如 57718→72427 已远超 57718+3121×1.618），原目标会全部落在现价的
    // 逆势一侧、早被走穿。此时改为从当前端点按本腿自身幅度向前延伸投影，保证目标在现价顺势一侧。
    const up = globalLast.price >= spanLast.price;
    const allPast = exp.fibTargets.every((t) => (up ? t.price <= globalLast.price : t.price >= globalLast.price));
    const legAmp = Math.abs(globalLast.price - spanLast.price);
    if (allPast && legAmp > 0) {
      const sgn = up ? 1 : -1;
      exp.fibTargets = [0.382, 0.618, 1.0].map((m) => ({ mult: m, price: globalLast.price + sgn * legAmp * m }));
    }
    tree.inProgress = { from: spanLast, to: globalLast, ...exp };
  }
  // 进行中结构（未确认）：把「已确认低/高点 → 现在」这段单独拆成带标签的子树，
  // 让报告能像历史段一样看到「哪里到哪里 = 什么浪型」，并研判当前浪位。
  // track-live-swing-extreme：进行中这一层补上"末枢轴之后又创的新极值"（主树/验证/排名不受影响）
  const liveFine = appendLiveExtreme(finePivots, spanLast, candles);
  tree.inProgressStruct = buildInProgressStructure(liveFine, spanLast, candles, opts);
  const primaryPts = tree && tree.primary && Array.isArray(tree.primary.points) ? tree.primary.points : null;
  const primaryLastLegStart = primaryPts && primaryPts.length >= 2 ? primaryPts[primaryPts.length - 2] : null;
  tree.currentWaveStructures = buildCurrentWaveStructures(liveFine, spanLast, candles, { ...opts, primaryLastLegStart });
  tree.assessment = situationAssessment(tree, candles, liveFine);
  applyParentDegreeToAssessment(tree);

  // 框架B（rank-competing-wave-counts §3.1）：解开焊死——当前走势可能是更高级别、
  // 尚未走完的浪的内部子腿（"读法2"），而非"框架A已完成结构 + 附加反弹"。只在B真的
  // 延伸超过A时才值得算（若二者终点相同，即无未确认的后续走势，B就是A，算了也是重复）。
  // 独立 opts.cache：B 的区间与 A 不同，共享缓存反而互相污染。
  if (options.trimTop !== false) {
    const topSpanB = directionalSpanToNow(finePivots);
    if (topSpanB.length > topSpan.length) {
      const optsB = { ...opts, cache: new Map() };
      const naiveB = decompose(topSpanB, candles, [DRIVING, CORRECTIVE], 0, optsB);
      // gate-extending-final-leg-rules §2.1：不再让朴素框架B 独占。
      //  · 朴素B 先过"末腿终点=区间顺势极值"不变量：藏了更极端点的畸形拟合（如双锯齿把 57718
      //    压进 y 腿、终点却停在反弹价 78301）剔除；末腿本就终结于区间极值者（如推动浪
      //    81265→78301 单调下行）保留——它是合法的"顺势延伸中"读法。
      //  · 始终另算逆势框架B（锚全局极值、末浪延伸中、投影新极值），供被剔除形态的正确表达。
      //  · 合并两池，交 buildRankedCounts 按形态去重（同形取分高者）。
      const naiveKept = filterFinalLegAnchored(naiveB, finePivots);
      const counterB = buildCounterTrendFrameworkB(tree, finePivots, candles);
      // mark-extending-leg-character-fork：counterB 的候选沿用框架A原树的子节点引用（reframe 只
      // 浅拷贝），故用同一个 opts（含其 cache）标注，才能命中缓存、拿到与树中一致的对侧读法节点。
      if (counterB) {
        if (counterB.primary) annotateExtendingLegForks(counterB.primary, candles, opts);
        (counterB.alternates || []).forEach((c) => annotateExtendingLegForks(c, candles, opts));
      }
      tree.frameworkB = mergeFrameworkB(naiveKept, counterB);
      tree.counterTrendExcluded = counterB ? counterB.excluded || [] : [];
    }
  }
  // 排名表判断"端点是否为所在区间极值"需要全量细枢轴（不进 JSON）
  if (tree && !tree.isLeaf) Object.defineProperty(tree, 'finePivots', { value: finePivots, enumerable: false, configurable: true });
  return tree;
}

/**
 * 进行中结构（未确认）：从已确认结构终点（spanLast，如 BTC 低点 57718）到当前边缘，拆成两部分：
 *   · upStructure：终点 → 该段摆动极值（如 66924）——真实走完的那条冲/跌腿，走全形态竞争打标签；
 *   · currentPullback：摆动极值 → 最后一个已确认枢轴（不是最后一根K线；枢轴两侧须有K线，最近 1–2 根不在内）
 *     ——尚未走完的当前回撤子腿（⏳进行中）。现价另见 meta.lastClose，报告须把两者分开标注。
 * 口径中性（Q4=a）：只客观拆内部几波/什么形态，5波/3波结论反哺①③身份研判；深度封顶 2 级（Q5）。
 */
/**
 * 进行中段的暂定新极值（track-live-swing-extreme D1）。anchorBoundaryExtremes 在右端只补"与末确认枢轴反向"
 * 的极值（末确认 H 78164 之后补 L 77748.09），此后 K 线若再越过摆动极值（如 78556.01），这个新高不会成为枢轴。
 * 这里扫末枢轴之后的 K 线：比 spanLast 之后的摆动极值更极端时，返回补上 { provisional, boundary:'end', live }
 * 极值的副本（末枢轴与它同型则替换、反向则追加，保持高低交替）；否则原样返回同一数组。
 */
function appendLiveExtreme(finePivots, spanLast, candles) {
  if (!Array.isArray(finePivots) || !spanLast || !Array.isArray(candles) || !candles.length) return finePivots;
  const iStart = finePivots.indexOf(spanLast);
  if (iStart < 0 || iStart >= finePivots.length - 1) return finePivots;
  const up = spanLast.type === 'L';
  const type = up ? 'H' : 'L';
  let ext = finePivots[iStart + 1];
  for (const p of finePivots.slice(iStart + 1)) if (up ? p.price > ext.price : p.price < ext.price) ext = p;
  const last = finePivots[finePivots.length - 1];
  if (last === ext) return finePivots;
  const replace = last.type === type;
  let best = null;
  for (let i = replace ? last.index : last.index + 1; i < candles.length; i += 1) {
    const c = candles[i];
    if (!c) continue;
    const v = up ? c.high : c.low;
    if (best == null || (up ? v > best.price : v < best.price)) best = { index: i, price: v, timestamp: c.timestamp };
  }
  if (!best || !(up ? best.price > ext.price : best.price < ext.price)) return finePivots;
  const live = { ...best, type, provisional: true, boundary: 'end', live: true };
  if (replace) return [...finePivots.slice(0, -1), live];
  // 原末枢轴（边界补的反向极值）之后已有更极端的 K 线，它成了摆动段内部的子浪端点、不再是"当前在建"的末点
  const { provisional, ...settled } = last;
  return [...finePivots.slice(0, -1), settled, live];
}

function buildInProgressStructure(finePivots, spanLast, candles, options = {}) {
  if (!Array.isArray(finePivots) || !spanLast) return null;
  const iStart = finePivots.indexOf(spanLast);
  if (iStart < 0) return null;
  const post = finePivots.slice(iStart + 1);
  if (!post.length) return null;

  const structUp = spanLast.type === 'L'; // 已确认段收在低点 → 之后是上涨（反弹）；收在高点 → 之后下跌
  // 摆动极值：post 段里最远离终点的那个枢轴（上涨取最高、下跌取最低）
  let ext = post[0];
  for (const p of post) {
    if (structUp ? p.price > ext.price : p.price < ext.price) ext = p;
  }
  const last = finePivots[finePivots.length - 1];
  const iExt = finePivots.indexOf(ext);

  const ipOpts = { ...options, beamK: options.beamK || 3, maxDepth: 2, cache: new Map() }; // 进行中段样本少，封顶 2 级避免过拟合
  const upSpanFine = finePivots.slice(iStart, iExt + 1);
  const upTree = upSpanFine.length >= 2
    ? decompose(upSpanFine, candles, [DRIVING, CORRECTIVE], 0, ipOpts) : null;
  annotateInProgress(upTree); // 若极值本身还是 provisional（仍在创新高/低、无回撤），末腿标进行中

  // 内部性格（5波/3波）——中性口径的客观判定，用于反哺身份研判
  const swingChar=upTree && upTree.primary ? upTree.primary.klass : null;

  // 当前回撤子腿（仅当价格已从极值回撤、极值不是最后一根K线时才有）
  let pullback = null;
  if (iExt >= 0 && iExt < finePivots.length - 1) {
    const pbFine = finePivots.slice(iExt);
    const pbTree = pbFine.length >= MIN_POINTS[CORRECTIVE]
      ? decompose(pbFine, candles, [CORRECTIVE], 0, ipOpts) : null;
    const upAmp = Math.abs(ext.price - spanLast.price);
    const s = structUp ? -1 : 1; // 回撤方向与上冲/下跌相反
    pullback = {
      from: ext, to: last,
      currentLegDir: structUp ? 'down' : 'up',
      note: '回撤，推断非确定',
      // 回撤目标 = 上冲段的斐波回撤位（非投影）
      fibTargets: [0.382, 0.5, 0.618].map((m) => ({ mult: m, price: ext.price + s * upAmp * m })),
      subtree: pbTree,
    };
  }

  const out = { structUp, swingExtreme: ext, swingChar, upTree, pullback, invalidation: spanLast.price, rallyStart: spanLast };
  // 暂定新极值（仍在延伸、尚无回撤）：回撤位按新极值重算，供轴③价位梯子使用（D2：pullback 为 null）
  if (ext.live && !pullback) {
    const amp = Math.abs(ext.price - spanLast.price);
    const s = structUp ? -1 : 1;
    out.retraceTargets = [0.382, 0.5, 0.618].map((m) => ({ mult: m, price: ext.price + s * amp * m }));
  }
  return out;
}

const CUR_RANKED_MAX = 6;

/**
 * 当前进行浪竞争结构（enumerate-current-wave-structures）：对当前进行浪段（已确认极值 spanLast → now）
 * 枚举一组"当前浪位模板"，每条给出【具体子计数 + 当前浪位 + 下一浪投影 + 失效点】。既含完成型也含
 * 在建型（"你正处形态P的第k浪、其后浪位投影"）。否定法排名（硬约束破了的先淘汰、软信号=leg1性格
 * 契合度排名）、按 label（外层身份）去重、设 CUR_RANKED_MAX 上限。投影/失效点均为推断。
 *
 * v1 用有界模板目录（非组合搜索）；在建部分只对已走腿查可判定的结构约束（失效点是否已破、回撤比是否
 * 越界），未走的浪只投影、不判违规——天然满足 gate-extending-final-leg-rules 的"在建部分不误判违规"。
 */
function buildCurrentWaveStructures(finePivots, spanLast, candles, options = {}) {
  if (!Array.isArray(finePivots) || !spanLast) return null;
  const iStart = finePivots.indexOf(spanLast);
  if (iStart < 0) return null;
  const post = finePivots.slice(iStart + 1);
  if (post.length < 1) return null;

  const lowConfirmed = spanLast.type === 'L'; // 确认低点 → 反弹向上、大势续跌；确认高点镜像
  let ext = post[0];
  for (const p of post) {
    if (lowConfirmed ? p.price > ext.price : p.price < ext.price) ext = p;
  }
  const now = finePivots[finePivots.length - 1];
  // 暂定新极值（track-live-swing-extreme）：上冲/下跌仍在延伸，当前腿是 a/① 或 ②，下一腿尚未开始
  const extending = ext === now && !!ext.live;
  if (ext === now && !extending) return null; // 还没回撤、只有一条腿，不足以定当前浪位
  const iExt = finePivots.indexOf(ext);
  const prior = iStart > 0 ? finePivots[iStart - 1] : null; // 进入极值的前腿起点
  // 进行腿已走到的回撤极值：ext 之后反向最远的枢轴（如 87395.67 后的 79220.74）。进行腿终点与下一浪投影起点
  // 都锚在这里，而不是最后一个枢轴——后者可能只是回撤途中的小反抽点（如 81033.69），会把更深的低点吞掉。
  let pbExt = extending ? null : finePivots[iExt + 1];
  for (const p of extending ? [] : finePivots.slice(iExt + 1)) {
    if (lowConfirmed ? p.price < pbExt.price : p.price > pbExt.price) pbExt = p;
  }

  const amp1 = Math.abs(ext.price - spanLast.price); // leg1: spanLast→ext（已走）
  const amp2 = pbExt ? Math.abs(pbExt.price - ext.price) : 0; // leg2: ext→回撤极值（进行中）
  const amp0 = prior ? Math.abs(spanLast.price - prior.price) : amp1; // 进入极值前腿
  const retrace2 = amp1 > 0 ? amp2 / amp1 : 1;

  const leg1Fine = finePivots.slice(iStart, iExt + 1);
  const templateOpts={...options,beamK:3,maxDepth:3,cache:new Map()};
  const leg1Tree=leg1Fine.length>=2?decompose(leg1Fine,candles,[DRIVING,CORRECTIVE],0,templateOpts):null;
  const leg1Char=options.leg1CharOverride || (leg1Tree && leg1Tree.primary ? leg1Tree.primary.klass : null);

  const contDir = lowConfirmed ? -1 : 1; // 大势续行方向（续跌=-1 / 续涨=+1）
  const revDir = -contDir;
  const proj = (base, sign, refAmp, mults) => mults.map((m) => ({ mult: m, price: base + sign * refAmp * m }));
  const safeProj = (base, sign, refFrom, refTo, mults) => {
    const lin = proj(base, sign, Math.abs(refTo - refFrom), mults);
    if (lin.every((p) => p.price > 0) || !(base > 0 && refFrom > 0 && refTo > 0)) return lin;
    const ratio = sign > 0 ? Math.max(refFrom, refTo) / Math.min(refFrom, refTo) : Math.min(refFrom, refTo) / Math.max(refFrom, refTo);
    return mults.map((m) => ({ mult: m, price: base * (ratio ** m), log: true }));
  };
  const R = (v) => formatPrice(v, options.pricePrecision);
  const templates = [];

  // T1 续行/直接续跌（续大势）：若 prior 只是主树末浪内部子枢轴（如 61500 在 87395→40832 内），不再硬借
  // prior→spanLast 当浪①；改为「直接续跌·反弹已见顶(末浪延伸)」按双腿呈现。
  if (prior) {
    const primaryLegStart = options.primaryLastLegStart || null;
    const priorIsSubPivot = !!(primaryLegStart && Number.isFinite(prior.index) && Number.isFinite(primaryLegStart.index) && prior.index > primaryLegStart.index);
    if (priorIsSubPivot) {
      const breach = lowConfirmed ? ext.price > primaryLegStart.price : ext.price < primaryLegStart.price;
      const bounceName = lowConfirmed ? '反弹' : '回调';
      const contName = lowConfirmed ? '续跌' : '续涨';
      templates.push({
        id: 'cont-impulse-3',
        directContinuation: true,
        label: lowConfirmed ? '直接续跌·反弹已见顶(末浪延伸)' : '直接续涨·回调已见底(末浪延伸)',
        tendency: lowConfirmed ? '看跌' : '看多',
        legs: extending ? [
          { name: bounceName, from: spanLast.price, to: ext.price, status: '⏳延伸中' },
          { name: contName, from: ext.price, to: null, status: '未走' },
        ] : [
          { name: bounceName, from: spanLast.price, to: ext.price, status: '完成' },
          { name: contName, from: ext.price, to: pbExt.price, status: '⏳进行中' },
        ],
        currentWave: extending ? `${bounceName}（延伸中），之后${contName}` : `${contName}（进行中）`,
        projection: safeProj(ext.price, contDir, primaryLegStart.price, spanLast.price, [0.618, 1.0, 1.618]),
        invalidation: (breach || extending)
          ? { price: primaryLegStart.price, reason: `${bounceName}不得越过末浪起点 ${R(primaryLegStart.price)}` }
          : { price: ext.price, reason: `${lowConfirmed ? '站上' : '跌破'} ${R(ext.price)} 则${lowConfirmed ? '反弹未见顶、直接续跌' : '回调未见底、直接续涨'}暂证伪` },
        tier1: breach ? 1 : 0,
        charFit: leg1Char === 'corrective' ? 1 : 0, // 反弹应为调整(3波)
        deferred: [`${contName}腿内部形态待走完再判`],
      });
    } else {
      const breach = lowConfirmed ? ext.price > prior.price : ext.price < prior.price;
      templates.push({
        id: 'cont-impulse-3',
        label: lowConfirmed ? '下跌推动·浪③进行中' : '上涨推动·浪③进行中',
        tendency: lowConfirmed ? '看跌' : '看多',
        legs: extending ? [
          { name: '①', from: prior.price, to: spanLast.price, status: '完成', preSpan: true },
          { name: '②', from: spanLast.price, to: ext.price, status: '⏳延伸中' },
          { name: '③', from: ext.price, to: null, status: '未走' },
        ] : [
          { name: '①', from: prior.price, to: spanLast.price, status: '完成', preSpan: true },
          { name: '②', from: spanLast.price, to: ext.price, status: '完成' },
          { name: '③', from: ext.price, to: pbExt.price, status: '⏳进行中' },
        ],
        currentWave: extending ? '浪②（延伸中），之后 浪③' : '浪③（进行中）',
        projection: safeProj(ext.price, contDir, prior.price, spanLast.price, [1.0, 1.618, 2.618]),
        invalidation: { price: prior.price, reason: `浪②不得超浪①起点 ${R(prior.price)}` },
        tier1: breach ? 1 : 0,
        charFit: leg1Char === 'corrective' ? 1 : 0, // ②应为调整(3波)
        deferred: ['浪③内部形态待走完再判'],
      });
    }
  }

  // T2 连接浪/B·中继（先反弹后续大势）：a=leg1 b=leg2进行中 c=投影(反弹方向)
  templates.push({
    id: 'connector-bx',
    label: lowConfirmed ? 'X连接浪/B·中继(先上后跌)' : 'X连接浪/B·中继(先下后涨)',
    tendency: '中继',
    legs: extending ? [
      { name: 'a', from: spanLast.price, to: ext.price, status: '⏳延伸中' },
      { name: 'b', from: ext.price, to: null, status: '未走' },
      { name: 'c', from: null, to: null, status: '未走' },
    ] : [
      { name: 'a', from: spanLast.price, to: ext.price, status: '完成' },
      { name: 'b', from: ext.price, to: pbExt.price, status: '⏳进行中' },
      { name: 'c', from: pbExt.price, to: null, status: '未走' },
    ],
    currentWave: extending ? `a 腿（延伸中），之后 b 腿${lowConfirmed ? '回落' : '反弹'}` : 'b腿（进行中），之后 c 腿反弹',
    // 延伸中：下一腿是 b，投影按 a 腿的回撤位（随新极值平移）
    projection: extending ? proj(ext.price, contDir, amp1, [0.382, 0.5, 0.618]) : proj(pbExt.price, revDir, amp1, [0.618, 1.0]),
    invalidation: { price: spanLast.price, reason: `跌破 ${R(spanLast.price)} 则反弹结构坏` },
    tier1: 0,
    charFit: leg1Char === 'corrective' ? 1 : 0, // 三波反弹→连接浪/B 为主（与轴③身份研判同口径）
    deferred: ['c 腿未走，仅投影'],
  });

  // T3 反转推动·浪②进行中（转势）：①=leg1 ②=leg2进行中 ③=投影(反弹方向)
  {
    const breach = retrace2 >= 1.0; // ②回撤超①100% = 跌破 spanLast
    templates.push({
      id: 'reverse-impulse-2',
      label: lowConfirmed ? '新上涨推动·浪②进行中(转势)' : '新下跌推动·浪②进行中(转势)',
      tendency: lowConfirmed ? '看多' : '看跌',
      legs: extending ? [
        { name: '①', from: spanLast.price, to: ext.price, status: '⏳延伸中' },
        { name: '②', from: ext.price, to: null, status: '未走' },
        { name: '③', from: null, to: null, status: '未走' },
      ] : [
        { name: '①', from: spanLast.price, to: ext.price, status: '完成' },
        { name: '②', from: ext.price, to: pbExt.price, status: '⏳进行中' },
        { name: '③', from: pbExt.price, to: null, status: '未走' },
      ],
      currentWave: extending ? `浪①（延伸中），之后 浪②${lowConfirmed ? '回落' : '反弹'}` : '浪②（进行中），之后 浪③',
      // 延伸中：下一腿是浪②，投影按浪①的常见回撤 0.5/0.618
      projection: extending ? proj(ext.price, contDir, amp1, [0.5, 0.618]) : proj(pbExt.price, revDir, amp1, [1.0, 1.618]),
      invalidation: { price: spanLast.price, reason: `浪②不得回撤超浪①100%（跌破 ${R(spanLast.price)}）` },
      tier1: breach ? 1 : 0,
      charFit: leg1Char === 'driving' ? 1 : 0, // ①应为5浪
      deferred: ['浪③未走，仅投影'],
    });
  }

  // T4 上涨/下跌5浪推动·⑤进行中（enumerate-current-wave-structures 设计§2）：当细枢轴足够
  // （spanLast 之后 ≥4 个已确认枢轴 + now 与 p4 不重合），把前4条腿指派为①②③④（顺 revDir 方向
  // 交替），④之后到 now 的一切（可能内含多个更细的枢轴，如设计例子里落在⑤内部的 82283/76630）
  // 收拢为一条在建的⑤腿。只对已走完的①②③④跑可判定硬规则；⑤未走不判违规（天然满足闸门语义）。
  // 不受 ips.swingChar 门槛：T4 与 T1/T2/T3 各自独立生成，swingChar 只用于旧"进行中结构"叙述的
  // 主选口径，不在此处阻断任何模板（design §5「与 swingChar 独占性的关系」）。
  if (post.length >= 5) {
    const p1 = post[0].price;
    const p2 = post[1].price;
    const p3 = post[2].price;
    const p4 = post[3].price;
    const amp1_4 = Math.abs(p1 - spanLast.price);
    const net13 = Math.abs(p3 - spanLast.price);
    // ⑤ 已走到的极值：④ 之后的摆动极值（若 ext 在 ④ 之后），而不是当前价——当前价可能已从极值回撤。
    const fifthEnd = iExt > finePivots.indexOf(post[3]) ? ext : now;
    const fifthFormed = Math.max(0, revDir * (fifthEnd.price - p4));
    const pulledBack = fifthEnd !== now && now.price !== fifthEnd.price;
    const breach2 = revDir > 0 ? p2 <= spanLast.price : p2 >= spanLast.price; // ②入①起点
    const breach3 = (revDir > 0 ? p3 <= p1 : p3 >= p1) || Math.abs(p3-p2) < Math.min(amp1_4,fifthFormed); // §1.5：3可第二长，5已形成部分提供下界
    // ⑤ 常用目标（指引，非规则）：按距 ④ 由近到远；⑤ 已走到的极值越过者记"已到"，不再当前方目标。
    const fifthTargets = [
      { label: '⑤=0.618×(①~③)', mult: 0.618, price: p4 + revDir * net13 * 0.618 },
      { label: '⑤=①', mult: 1.0, price: p4 + revDir * amp1_4 },
      { label: '⑤=①~③', mult: 1.0, price: p4 + revDir * net13 },
      { label: '⑤=1.618×①', mult: 1.618, price: p4 + revDir * amp1_4 * 1.618 },
    ].sort((x, y) => revDir * (x.price - y.price));
    const reached = (t) => revDir * (t.price - fifthEnd.price) <= 0;
    const breach4 = revDir > 0 ? p4 <= p1 : p4 >= p1; // ④入①领地（④触及/越过①终点）
    const fifthBack = fifthEnd === ext ? (pbExt || now) : now; // ⑤ 见顶后回撤走到的最远点，中途反抽不掩盖破位
    const breach5 = revDir > 0 ? fifthBack.price < p4 : fifthBack.price > p4; // 回撤已越过该情景声明的⑤起点失效线
    const time4 = waveFourTimeGate(Math.abs(post[2].index - post[1].index), Math.abs(post[3].index - post[2].index), 1);
    const breach4time = !time4.pass && !time4.undetermined; // §3.21 ④时间>③时间2倍
    templates.push({
      id: 'reverse-impulse-5',
      label: lowConfirmed ? '上涨5浪推动·⑤进行中(末浪)' : '下跌5浪推动·⑤进行中(末浪)',
      tendency: lowConfirmed ? '看多' : '看跌',
      legs: [
        { name: '①', from: spanLast.price, to: p1, status: '完成' },
        { name: '②', from: p1, to: p2, status: '完成' },
        { name: '③', from: p2, to: p3, status: '完成' },
        { name: '④', from: p3, to: p4, status: '完成' },
        { name: '⑤', from: p4, to: fifthEnd.price, status: '⏳进行中' },
      ],
      currentWave: pulledBack
        ? `浪⑤（已至 ${R(fifthEnd.price)}，现回撤中：⑤内部回撤或⑤已完成）`
        : '浪⑤（进行中，末浪）',
      projection: fifthTargets.filter((t) => !reached(t)),
      projectionReached: fifthTargets.filter(reached),
      invalidation: { price: p4, reason: `跌破④底 ${R(p4)}（严格版另需守住①顶 ${R(p1)}，即④不入①领地）` },
      tier1: (breach2 ? 1 : 0) + (breach3 ? 1 : 0) + (breach4 ? 1 : 0) + (breach4time ? 1 : 0) + (breach5 ? 1 : 0),
      charFit: leg1Char === 'driving' ? 1 : 0, // ①应为5浪
      deferred: ['浪⑤内部形态与目标待走完再判'],
    });
  }

  const charCn = leg1Char === 'driving' ? '五浪' : leg1Char === 'corrective' ? '三波' : '性格待明';
  // 否定法排名：tier1 升序、soft 降序；按 label 去重（不按 tendency——T3/T4 同为"看多/看跌"
  // 但外层身份(新起步 vs 末浪)截然不同，按倾向去重会误压掉一条，enumerate-current-wave-structures §3）、
  // 设上限。
  for(const tpl of templates) {
    tpl.scenarioOnly=true;tpl.completionStatus=tpl.tier1>0?'invalidated':'forming';tpl.evidence=[];
    const structuralRoles = tpl.directContinuation
      ? [CORRECTIVE, ROLE_IMPULSE]
      : tpl.id === 'connector-bx'
        ? [ROLE_IMPULSE_LEADING, CORRECTIVE, ROLE_IMPULSE_ENDING]
        : [ROLE_IMPULSE_LEADING, ROLE_NON_TRIANGLE, ROLE_IMPULSE, CORRECTIVE, ROLE_IMPULSE_ENDING];
    // Identify exact source pivots in chronological order; absent endpoints stay unknown.
    let cursor=0;
    for(let i=0;i<tpl.legs.length;i++) {
      const leg=tpl.legs[i];
      if(leg.from==null || leg.to==null || leg.status.includes('进行中') || leg.status.includes('延伸中') || leg.status.includes('未走')) { tpl.evidence.push({status:'pending',role:structuralRoles[i],legLabel:leg.name,reason:'情景中的在建或未走腿'});continue; }
      const begin=finePivots.findIndex((p,j)=>j>=cursor && p.price===leg.from);
      const finish=finePivots.findIndex((p,j)=>j>begin && p.price===leg.to);
      if(begin<0 || finish<0) { leg.status='待验证';tpl.evidence.push({status:'pending',role:structuralRoles[i],legLabel:leg.name});continue; }
      cursor=finish;
      const checked=evaluateLegRole(finePivots.slice(begin,finish+1),structuralRoles[i],candles,0,templateOpts,leg.name);
      tpl.evidence.push({...checked.evidence,legLabel:leg.name});
      leg.status=checked.node && checked.node.primary?book.COMPLETION_CN[book.completion(checked.node.primary)]:'待验证';
      if(checked.evidence.status==='invalid') tpl.tier1++;
    }
    // 软分 = spanLast 之后已验证腿数 + 上冲段性格契合度：不计入 preSpan 历史腿，避免靠多借一条前腿白拿 +1 分；已验证腿数不得覆盖性格信号
    const verified = tpl.evidence.filter((e, i) => e.status === 'verified' && !(tpl.legs[i] && tpl.legs[i].preSpan)).length;
    tpl.soft=verified+tpl.charFit;
    tpl.softReasons=[`已验证腿 ${verified} 条`,`上冲段${charCn}，${tpl.charFit?'契合':'不契合'}本情景对首腿的要求`];
    tpl.completionStatus=tpl.tier1>0?'invalidated':'forming';
  }

  const TPL_TIE_ORDER = { 'connector-bx': 0, 'reverse-impulse-2': 1, 'reverse-impulse-5': 2, 'cont-impulse-3': 3 };
  templates.sort((a, b) => (a.tier1 - b.tier1) || (b.soft - a.soft) || ((TPL_TIE_ORDER[a.id] ?? 9) - (TPL_TIE_ORDER[b.id] ?? 9)));
  const seen = new Set();
  const ranked = [];
  for (const tpl of templates) {
    if (seen.has(tpl.label)) continue;
    seen.add(tpl.label);
    ranked.push({...tpl,verificationStatus:tpl.tier1>0?'invalid':'pending'});
    if (ranked.length >= CUR_RANKED_MAX) break;
  }
  const pivotRef = (p) => {
    const ref = { price: p.price, type: p.type, timestamp: p.timestamp };
    if (p.provisional) Object.defineProperty(ref, 'provisional', { value: true, enumerable: false, configurable: true });
    return ref;
  };
  return {
    spanLast: spanLast.price, ext: ext.price, now: now.price,
    rallyStart: pivotRef(spanLast), swingExtreme: pivotRef(ext),
    pullbackExtreme: pbExt ? pivotRef(pbExt) : null, lastPivot: pivotRef(now),
    ...(extending ? { extending: true } : {}),
    leg1Char, structures: ranked,
  };
}

/**
 * 进行中结构的调试文本（技术细节块内，缩进树）。
 */
function renderInProgressText(ips, pricePrecision) {
  if (!ips) return '（无在建结构：当前结构大致已走完最后一浪）';
  const px = (v) => formatPrice(v, pricePrecision);
  const L = [];
  const charCn = ips.swingChar === 'driving' ? '内部五浪(偏推动)'
    : ips.swingChar === 'corrective' ? '内部三波(偏调整)' : '内部结构待明';
  const dirSeg = ips.structUp == null ? '上冲/下跌' : (ips.structUp ? '上冲' : '下跌');
  L.push(`⏳ 进行中结构（未确认）｜${dirSeg}段极值 ${px(ips.swingExtreme.price)}｜${charCn}｜失效点 ${px(ips.invalidation)}`);
  if (ips.upTree) L.push(renderTreeText(ips.upTree, 0, pricePrecision));
  if (ips.pullback) {
    const pb = ips.pullback;
    const tg = pb.fibTargets.map((t) => `${t.mult}×→${formatPrice(t.price, pricePrecision)}`).join(', ');
    L.push(`⏳ 当前回撤子腿（未确认）：${px(pb.from.price)}→${px(pb.to.price)}（末腿${pb.currentLegDir}）｜回撤位(${pb.note}) ${tg}`);
    if (pb.subtree) L.push(renderTreeText(pb.subtree, 1, pricePrecision));
  }
  return L.join('\n');
}

/**
 * 进行中结构序列化（JSON 平级字段 inProgressTree，与 tree 并列）。
 */
function serializeInProgress(ips) {
  if (!ips) return null;
  const pt = (p) => (p ? { price: p.price, type: p.type, index: p.index, timestamp: p.timestamp, provisional: p.provisional || undefined } : null);
  return {
    status: '进行中/未确认',
    structDir: ips.structUp ? 'up' : 'down',
    swingExtreme: pt(ips.swingExtreme),
    swingCharacter: ips.swingChar, // 'driving'(五浪) | 'corrective'(三波) | null
    ...(ips.swingSubDegree ? { swingSubDegree: ips.swingSubDegree } : {}),
    invalidation: ips.invalidation,
    upStructure: ips.upTree ? serializeNode(ips.upTree, 0, null) : null,
    currentPullback: ips.pullback ? {
      from: ips.pullback.from.price, to: ips.pullback.to.price,
      currentLegDir: ips.pullback.currentLegDir, note: ips.pullback.note,
      fibTargets: ips.pullback.fibTargets,
      subtree: ips.pullback.subtree ? serializeNode(ips.pullback.subtree, 0, null) : null,
      // narrate-current-pullback：与主树平级隔离；无法计算的子字段为 null，不报错
      level: ips.pullback.narrative ? ips.pullback.narrative.level : null,
      structureLine: ips.pullback.narrative ? ips.pullback.narrative.structureLine : null,
      subDegree: ips.pullback.narrative ? ips.pullback.narrative.subDegree : null,
      combinationReading: ips.pullback.narrative ? ips.pullback.narrative.combinationReading : null,
      zwaveTargets: ips.pullback.narrative ? ips.pullback.narrative.zwaveTargets : null,
      narrative: ips.pullback.narrative || null,
    } : null,
  };
}

// ============================================================
// 6.55 当前高点回撤叙述（narrate-current-pullback）
// ============================================================
//
// 引擎已拆出 currentPullback（摆动高点 → 今），但只吐斐波目标价。本节把它补成可读研判：
//   ①级别（书§3.3，比较前段内部最大回撤）②回撤内部竞争形态（多选，滤除违规）③续涨条件（结构线=真低点）
//   ④联合形浪位读法（W-X-Y-XX-Z）+ Z 浪双路径与完整目标阶梯。
// 拆不出（枢轴 < 4）时下钻子级别补结构（自适应步降，级别隔离，不改主计数树）。
// 规格见 openspec/specs/current-pullback-narrative/spec.md。

// tf 降级阶梯（粗→细）；stepDown 取更细一级
const TF_LADDER = ['1y', '1m', '1w', '1d', '4h', '1h', '5m'];
function tfStepDown(tfKey) {
  const i = TF_LADDER.indexOf(tfKey);
  return (i >= 0 && i < TF_LADDER.length - 1) ? TF_LADDER[i + 1] : null;
}

// 镜像 main() 管道，取某级别某窗口的 {tfKey, candles, fine}；fetchFn 可注入便于离线测试
async function loadCandlesAndPivots(product, tfKey, start, end, fetchFn = getCandles, tfSpec = null) {
  const tf = tfSpec || TIMEFRAMES[tfKey];
  if (!tf) return null;
  const base = await fetchFn(product, tf.fetchGranularity, start, end);
  const startTs = Math.floor(start.getTime() / 1000);
  const endTs = Math.floor(end.getTime() / 1000);
  const candles = transformCandles(base, tf)
    .filter((c) => c.timestamp >= startTs && c.timestamp <= endTs)
    .map((c, i) => ({ ...c, index: i }));
  if (candles.length < 2) return { tfKey, candles, fine: [] };
  let fine = detectPivots(candles, 1, {});
  fine = anchorBoundaryExtremes(candles, fine);
  return { tfKey, candles, fine };
}

// 自适应步降下钻：从 mainTf 的下一级起，逐级下探直到回撤窗枢轴 ≥ MIN_POINTS.corrective(4)
async function drillPullback(product, mainTfKey, window, fetchFn, options = {}) {
  const fetcher = fetchFn || ((...args) => getCandles(...args, options));
  const start = new Date(window.fromTs * 1000);
  const end = new Date(window.toTs * 1000);
  let tfKey = tfStepDown(mainTfKey);
  let best = null;
  while (tfKey) {
    // eslint-disable-next-line no-await-in-loop
    const loaded = await loadCandlesAndPivots(product, tfKey, start, end, fetcher);
    if (loaded && loaded.fine.length >= MIN_POINTS[CORRECTIVE]) return loaded;
    if (loaded && loaded.fine.length) best = loaded; // 记住最细一次兜底
    tfKey = tfStepDown(tfKey);
  }
  return best; // 仍不足则交由上层降级
}

// 把回撤剥两截：摆动极值 → 真低点（已走完、拆形态）/ 真低点 → 今（进行中反弹、不拆）
// structUp=true：回撤向下，极值取最高枢轴、真低点取其后最低枢轴。
function splitPullbackAtLow(fine, structUp) {
  if (!Array.isArray(fine) || fine.length < 2) return null;
  let extIdx = 0;
  for (let i = 1; i < fine.length; i += 1) {
    if (structUp ? fine[i].price > fine[extIdx].price : fine[i].price < fine[extIdx].price) extIdx = i;
  }
  const after = fine.slice(extIdx);
  if (after.length < 2) return null;
  let loIdx = 0;
  for (let i = 1; i < after.length; i += 1) {
    if (structUp ? after[i].price < after[loIdx].price : after[i].price > after[loIdx].price) loIdx = i;
  }
  const swingExtreme = after[0];
  const trueLow = after[loIdx];
  // 反弹极值：真低点之后离真低点最远的反向枢轴（当前 XX 连接浪的高点）
  const tail = after.slice(loIdx);
  let bounce = tail[0];
  for (const p of tail) if (structUp ? p.price > bounce.price : p.price < bounce.price) bounce = p;
  return {
    swingExtreme,
    trueLow,
    bounceExtreme: bounce,
    completed: after.slice(0, loIdx + 1), // 极值 → 真低点
    inProgress: tail, // 真低点 → 今
  };
}

// 书§3.3：前段走势（如5浪上涨）之后的回撤，若超过该段内部任何一次回撤，可假设该段已结束、
// 回撤属于比其内部子浪高一级的调整；未超过则仍可能只是该段内部的子浪调整。
// 内部回撤按枢轴的「段内已创出的极值 → 之后的反向极值」量（如2浪：1浪顶→2浪底），取最大一次。
// 两价之差按两端小数位取整，免浮点噪声（87397 - 82682.86 → 4714.14）。
function priceDiff(a, b) {
  const d = Math.max(decimalPlaces(a) || 0, decimalPlaces(b) || 0);
  return Number((a - b).toFixed(Math.min(d, MAX_PRICE_DECIMALS)));
}

function maxInternalRetrace(swingPivots, up) {
  if (!Array.isArray(swingPivots) || swingPivots.length < 3) return null;
  const s = up ? 1 : -1;
  let peak = swingPivots[0], best = null;
  for (const pt of swingPivots.slice(1, -1)) {
    if (s * (pt.price - peak.price) > 0) peak = pt;
    const depth = s * priceDiff(peak.price, pt.price);
    if (depth > 0 && (!best || depth > best.depth)) {
      best = { depth, from: peak.price, to: pt.price, fromTs: peak.timestamp, toTs: pt.timestamp };
    }
  }
  return best;
}

// 全部历史背景只生成证据，不参与评分、数法或父级候选排序。
function buildHigherDegreeBackground({ daily, structure, listingTs, spikes: classifiedSpikes }) {
  if (!Array.isArray(daily) || !daily.length) return { available: false, reason: '全部日线为空' };
  if (daily.fetchErrors && daily.fetchErrors.length) return { available: false, reason: daily.fetchErrors.map(e => e.reason).join('；') };
  const points = structure && structure.points;
  if (!points || points.length < 2) return { available: false, reason: '窗口结构起终点不足' };
  const S = points[0], E = points[points.length - 1];
  const before = daily.slice().sort((a, b) => a.timestamp - b.timestamp);
  const listing = before.find(c => c.timestamp === listingTs);
  if (!listing) return { available: false, reason: '上市首日发现失败或首根日线缺失' };
  const candidates = classifiedSpikes || spikeDetection.classifyMainSpikes(spikeDetection.detectSpikeCandidates(before, { timeframe: '1d' }), { candles: before });
  const { candles: cleaned, clips } = spikeDetection.clipThinSpikes(before, candidates);
  const spikes = spikeDetection.markSpikeTreatment(candidates, clips);
  const high = cleaned.reduce((a, b) => b.high > a.high ? b : a);
  const low = cleaned.reduce((a, b) => b.low < a.low ? b : a);
  const up = E.price < S.price; // 前段方向与窗口结构相反。
  const extreme = up ? high.high : low.low;
  const weekly = transformCandles(cleaned, TIMEFRAMES['1w']);
  const monthly = transformCandles(cleaned, TIMEFRAMES['1m']);
  // 聚合 K 线的时间为桶起点；背景枢轴保留桶索引，日期还原到日线极值。
  const datedPivots = (bars) => anchorBoundaryExtremes(bars, detectPivots(bars, 1)).map(p => {
    const stop = bars[p.index + 1] ? bars[p.index + 1].timestamp : Infinity;
    const day = cleaned.find(c => c.timestamp >= bars[p.index].timestamp && c.timestamp < stop
      && (p.type === 'H' ? c.high : c.low) === p.price);
    return { ...p, timestamp: day ? day.timestamp : p.timestamp };
  });
  const sWeek = transformCandles([{ timestamp: S.timestamp, open: S.price, close: S.price, high: S.price, low: S.price, volume: 0 }], TIMEFRAMES['1w'])[0].timestamp;
  const priorWeeks = weekly.filter(c => c.timestamp < sWeek);
  const pivots = datedPivots(priorWeeks);
  const end = { ...S, index: priorWeeks.length, type: up ? 'H' : 'L' };
  const measure = (start, zero = false) => {
    const segment = [start, ...pivots.filter(p => p.index > start.index), end];
    const internalAbsolute = maxInternalRetrace(segment, up);
    let peak = start.price, internalPercentage = null;
    for (const p of segment.slice(1, -1)) {
      if (up ? p.price > peak : p.price < peak) peak = p.price;
      const depth = up ? priceDiff(peak, p.price) : priceDiff(p.price, peak);
      const ratio = safeRatio(depth, peak);
      if (ratio > 0 && (!internalPercentage || ratio > internalPercentage.ratio)) {
        internalPercentage = { ratio, from: peak, to: p.price };
      }
    }
    const windowAbsolute = Math.abs(priceDiff(S.price, E.price));
    const windowPercentage = safeRatio(windowAbsolute, S.price);
    const absoluteExceeds = windowAbsolute > (internalAbsolute ? internalAbsolute.depth : 0);
    const percentageExceeds = windowPercentage == null ? null : windowPercentage > (internalPercentage ? internalPercentage.ratio : 0);
    const consistent = absoluteExceeds === percentageExceeds;
    const prior = up ? '上涨' : '下跌';
    const correction = up ? '下跌' : '上涨';
    return {
      zero, start: { timestamp: start.timestamp, price: start.price }, end: { timestamp: S.timestamp, price: S.price },
      amplitude: { absolute: Math.abs(priceDiff(S.price, start.price)), percentage: zero ? null : safeRatio(Math.abs(priceDiff(S.price, start.price)), start.price) },
      retrace: {
        absolute: safeRatio(windowAbsolute, Math.abs(priceDiff(S.price, start.price))),
        percentage: zero || Math.min(S.price, E.price, start.price) <= 0 ? null : safeRatio(Math.log(S.price / E.price), Math.log(S.price / start.price)),
      },
      windowMove: { absolute: windowAbsolute, percentage: windowPercentage },
      maxInternalRetrace: { absolute: internalAbsolute, percentage: internalPercentage },
      section33: {
        absoluteExceeds, percentageExceeds, consistent,
        conclusion: !consistent ? '口径不一致，书未规定口径'
          : absoluteExceeds ? `按 §3.3 可假设这段${prior}已结束，窗口${correction}属于比其内部子浪高一级的调整`
            : `未超过前段内部最大回撤，窗口${correction}仍可能是内部子浪调整`,
      },
    };
  };
  const groups = [];
  let deepest = up ? Infinity : -Infinity;
  for (const p of pivots.slice().reverse()) {
    if (p.type !== (up ? 'L' : 'H') || !(up ? p.price < deepest : p.price > deepest)) continue;
    deepest = p.price;
    if (!(up ? p.price < E.price : p.price > E.price)) continue;
    const level = measure(p);
    const last = groups[groups.length - 1];
    const internal = level.maxInternalRetrace;
    const previous = last && last.maxInternalRetrace;
    const greater = !last || (internal.absolute ? internal.absolute.depth : 0) > (previous.absolute ? previous.absolute.depth : 0)
      || (internal.percentage ? internal.percentage.ratio : 0) > (previous.percentage ? previous.percentage.ratio : 0);
    if (greater) groups.push(level);
    else groups[groups.length - 1] = level; // 同级合并，向前保留最深起点。
  }
  const zero = up ? measure({ timestamp: listingTs - 86400, price: 0, index: -1 }, true) : null;
  const limit = zero ? 7 : 8;
  const ladder = [...groups.slice(0, limit), ...(zero ? [zero] : [])].map((l, i) => ({ level: i + 1, ...l }));
  const background = {
    available: true,
    listing: { timestamp: listingTs, price: listing.open },
    extremes: { high: { price: high.high, timestamp: high.timestamp }, low: { price: low.low, timestamp: low.timestamp } },
    startPosition: { timestamp: S.timestamp, price: S.price, extremeType: up ? 'high' : 'low', isHistoricalExtreme: S.price === extreme, distancePercentage: safeRatio(Math.abs(S.price - extreme), extreme) },
    monthlySwings: datedPivots(monthly).map(({ timestamp, price, type }) => ({ timestamp, price, type })),
    ladder, omittedLevels: Math.max(0, groups.length - limit), spikes,
    basis: '周线枢轴；背景仅作证据，未经 §3.10/§3.12 自上而下数浪验证，父级身份为推断',
  };
  // 复用同一次背景取数与截取结果，不增加既有 background JSON 字段。
  Object.defineProperty(background, 'cleanedDaily', { value: cleaned });
  return background;
}

function buildTopLevelReadings(background, structure) {
  return require('./top-level-readings').buildTopLevelReadings(module.exports, background, structure);
}

function renderTopLevelReadings(topLevel, precision, opts) {
  return require('./top-level-readings').renderTopLevelReadings(module.exports, topLevel, precision, opts);
}

// 默认 md 的大级别背景先给一段大白话（不出 §3.3 / 级别阶梯 / 顶层读法等术语），详细推算过程在下方二级 <details> 折叠展示
function renderHigherDegreePlain(background, precision) {
  const L = ['## 大级别背景（一句话）', ''];
  const l = background && background.available && background.ladder && background.ladder[0];
  if (!background || !background.available) {
    L.push(`本次没有生成大级别背景（${background ? background.reason : '未提供背景'}）。`, '');
    return L.join('\n');
  }
  if (!l || !l.windowMove) { L.push('没有找到可对比的前一段走势。', ''); return L.join('\n'); }
  const px = (v) => formatPrice(v, precision);
  const ym = (ts) => new Date(ts * 1000).toISOString().slice(0, 7);
  const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(0)}%`);
  const up = l.end.price > l.start.price; // 前段为上涨 → 窗口走势为下跌
  const prior = up ? '上涨' : '下跌';
  const move = up ? '下跌' : '上涨';
  const winEnd = up ? l.end.price - l.windowMove.absolute : l.end.price + l.windowMove.absolute;
  const inner = l.maxInternalRetrace && l.maxInternalRetrace.percentage ? l.maxInternalRetrace.percentage.ratio : null;
  const s33 = l.section33 || {};
  const head = `前面那段大${prior} ${px(l.start.price)}→${px(l.end.price)}（${ym(l.start.timestamp)} 至 ${ym(l.end.timestamp)}），`
    + `${inner ? `途中最深一次回调 ${pct(inner)}` : '途中没有像样的回调'}；这轮${move} ${px(l.end.price)}→${px(winEnd)} ${up ? '跌了' : '涨了'} ${pct(l.windowMove.percentage)}`;
  let body;
  if (!s33.consistent) body = `${head}。按价差和按百分比比较得出的结论不一致，暂不判断那段${prior}是否已经走完。`;
  else if (s33.absoluteExceeds) body = `${head}，${inner ? '比那次回调更深' : '已经超过前段内部任何回调'}——那段大${prior}大概率已经走完，现在处在更大一级的调整里。`
    + `所以 ${px(winEnd)} 之后的走势，要么只是大调整中途的${up ? '反弹（之后还会再跌）' : '回落（之后还会再涨）'}，要么是新一轮${prior}的开始。`;
  else body = `${head}，没超过那次回调——那段${prior}可能还没走完，这轮${move}更像它中途的一次回调。`;
  if (!l.zero && l.start.price > 0 && l.end.price > 0 && winEnd > 0) {
    const ampLin = Math.abs(l.end.price - l.start.price);
    const linRet = ampLin > 0 ? Math.abs(l.end.price - winEnd) / ampLin : null;
    const logDen = Math.abs(Math.log(l.start.price / l.end.price));
    const logRet = logDen > 0 ? Math.abs(Math.log(winEnd / l.end.price)) / logDen : null;
    if (linRet != null && linRet > 0 && linRet < 1) {
      const fold = Math.max(l.start.price, l.end.price) / Math.min(l.start.price, l.end.price);
      const beyond = (p) => (up ? (p < winEnd && p > l.start.price) : (p > winEnd && p < l.start.price));
      const pctLabel = (r) => `${Number((r * 100).toFixed(1))}%`;
      const rawRefs = [];
      const linSign = up ? -1 : 1;
      const linRatios = fold >= 2 ? [0.618, 0.786] : [0.382, 0.5, 0.618, 0.786];
      for (const r of linRatios) {
        const p = l.end.price + linSign * ampLin * r;
        if (beyond(p)) rawRefs.push({ price: p, label: fold >= 2 ? `线性 ${pctLabel(r)}` : pctLabel(r) });
      }
      if (fold >= 2 && logRet != null) {
        for (const r of [0.382, 0.5, 0.618, 0.786]) {
          const p = l.end.price * ((l.start.price / l.end.price) ** r);
          if (beyond(p)) rawRefs.push({ price: p, label: `对数 ${pctLabel(r)}` });
        }
      }
      rawRefs.sort((a, b) => (up ? b.price - a.price : a.price - b.price));
      const refs = [];
      for (const item of rawRefs) {
        const prevRef = refs[refs.length - 1];
        if (prevRef && Math.abs(prevRef.price - item.price) / Math.max(Math.abs(item.price), 1) <= LADDER_MERGE_TOL) continue;
        refs.push(item);
        if (refs.length >= 3) break;
      }
      const curRetText = fold >= 2 && logRet != null
        ? `已回撤 ${pct(linRet)}（线性）/ ${pct(logRet)}（对数）`
        : `已回撤 ${pct(linRet)}`;
      body += refs.length
        ? `按前段大${prior} ${px(l.start.price)}→${px(l.end.price)} 衡量，${px(winEnd)} ${curRetText}；${up ? '若继续深调，下方参考回撤位在' : '若继续反弹，上方参考回撤位在'} ${refs.map((x) => `${px(x.price)}（${x.label}）`).join('、')}（仅比例参考，非必到）。`
        : `按前段大${prior} ${px(l.start.price)}→${px(l.end.price)} 衡量，${px(winEnd)} ${curRetText}。`;
    }
  }
  L.push(body, '');
  return L.join('\n');
}

async function loadHigherDegreeBackground({ product, source, isStock, mode = 'on', end, refresh, structure, fetchFiner }, fetchFn = getCandles) {
  if (isStock) return { available: false, reason: '股票本次未生成大级别背景' };
  if (mode === 'off') return { available: false, reason: '--background off：本次未生成大级别背景' };
  if (source !== 'coinbase' && source !== 'binance') return { available: false, reason: '该数据源不支持大级别背景' };
  try {
    const daily = await fetchFn(product, 86400, 'all', end, { refresh });
    if (daily.fetchErrors && daily.fetchErrors.length) return { available: false, reason: daily.fetchErrors.map(e => e.reason).join('；') };
    const spikes = await spikeDetection.classifySpikes(spikeDetection.detectSpikeCandidates(daily, { timeframe: '1d' }),
      { candles: daily, product, timeframe: '1d', refresh, fetchFiner });
    return buildHigherDegreeBackground({ daily, structure, listingTs: daily.listingTs, spikes });
  } catch (e) {
    return { available: false, reason: `全部历史取数失败：${e.message}` };
  }
}

function buildWaveScope(meta, tree, background) {
  const points = tree && (tree.primary ? tree.primary.points : tree.segFine);
  const start = points && points[0];
  return {
    startUtc: meta.startUtc, timeframe: meta.timeframe, startPrice: start ? start.price : null,
    structureStartUtc: start ? new Date(start.timestamp * 1000).toISOString() : null,
    startIsWindowExtreme: !!start && (start.price === meta.rangeHigh || start.price === meta.rangeLow),
    topDown: false,
    note: '未按 §3.10/§3.12 自上而下数浪，父级身份为推断；'
      + (background && background.available ? '大级别背景仅作证据' : `本次未生成大级别背景（${background ? background.reason : '未提供背景'}）`),
  };
}

function backgroundSummary(background, precision) {
  if (!background || !background.available) return `大级别背景不可用：${background ? background.reason : '未提供背景'}。父级身份仍为推断。`;
  const pos = background.startPosition;
  return `大级别背景：S ${pos.isHistoricalExtreme ? '为' : '距'}历史${pos.extremeType === 'high' ? '最高' : '最低'}价${pos.isHistoricalExtreme ? '' : ` ${(pos.distancePercentage * 100).toFixed(2)}%`}（${formatPrice(background.extremes[pos.extremeType].price, precision)}），展示 ${background.ladder.length} 级前段证据；父级身份仍为推断。`;
}

function renderHigherDegreeBackground(background, precision) {
  const L = ['## 大级别背景（周线/月线）', ''];
  if (!background || !background.available) return [...L, backgroundSummary(background, precision), ''].join('\n');
  const px = v => formatPrice(v, precision);
  const date = ts => new Date(ts * 1000).toISOString().slice(0, 10);
  const pct = v => v == null ? '—' : `${(v * 100).toFixed(2)}%`;
  const { listing, extremes, monthlySwings, ladder } = background;
  if (background.historyNote) L.push(`> ${background.historyNote}`, '');
  L.push(`- 上市首日（本交易所）：${date(listing.timestamp)}，首日开盘 ${px(listing.price)}。`);
  L.push(`- 历史最高：${px(extremes.high.price)} @ ${date(extremes.high.timestamp)}；历史最低：${px(extremes.low.price)} @ ${date(extremes.low.timestamp)}。${backgroundSummary(background, precision)}`);
  L.push(`- 月线主要摆动（最近 10 个，JSON 全量）：${monthlySwings.slice(-10).map(p => `${p.type} ${px(p.price)} @ ${date(p.timestamp)}`).join(' → ') || '暂无可识别枢轴'}。`);
  L.push('', '| 级别 | 前段起点 | 前段幅度（价差 / 百分比） | 回撤比（价差 / 对数百分比） | 内部最大回撤（价差 / 百分比） | §3.3（价差 / 百分比） |', '|---|---|---|---|---|---|');
  for (const l of ladder) {
    const internal = l.maxInternalRetrace, c = l.section33;
    const exceeds = v => v == null ? '—' : v ? '超过' : '未超过';
    L.push(`| ${l.level}${l.zero ? '（§3.12 价格 0）' : ''} | ${px(l.start.price)} @ ${date(l.start.timestamp)}${l.zero ? '（上市前）' : ''} | ${px(l.amplitude.absolute)} / ${pct(l.amplitude.percentage)} | ${pct(l.retrace.absolute)} / ${pct(l.retrace.percentage)} | ${px(internal.absolute ? internal.absolute.depth : 0)} / ${pct(internal.percentage ? internal.percentage.ratio : 0)} | ${exceeds(c.absoluteExceeds)} / ${exceeds(c.percentageExceeds)}；${c.conclusion} |`);
  }
  if (background.omittedLevels) L.push('', `级数上限 8，省略 ${background.omittedLevels} 级${ladder.some(l => l.zero) ? '；价格 0 级保留' : ''}。`);
  L.push('', '读法：内部回撤取自 S 所在周之前的周线枢轴，以 S 本身为终点；百分比回撤比使用对数比率。§3.3 只给出“可假设”的证据，不改变排名，也不代表完成大级别数浪。');
  if (background.spikes.length) {
    L.push('', '扎针（§3.15，仅背景截取疑似乌龙针；结构 ≥2×ATR(14) 或价格 50% / 2 倍，量能 ≥5 倍为有量扎针；阈值为工程设定）：');
    for (const p of background.spikes) L.push(`- ${spikeDetection.formatSpike(p, px)}`);
  }
  L.push('');
  return L.join('\n');
}

// swingPivots：前段走势的枢轴（起点 → 段极值）；pullbackEnd：回撤到达的价位。
function classifyPullbackDegree(swingPivots, up, pullbackEnd) {
  const pivots = Array.isArray(swingPivots) ? swingPivots : [];
  const anchor = p => p ? { price: p.price, timestamp: p.timestamp } : null;
  const extreme = anchor(pivots[pivots.length - 1]);
  const rallyStart = anchor(pivots[0]);
  const ext = extreme ? extreme.price : NaN;
  const depth = Number.isFinite(ext) && Number.isFinite(pullbackEnd) ? (up ? priceDiff(ext, pullbackEnd) : priceDiff(pullbackEnd, ext)) : NaN;
  const base = { depth, depthRatio: ext > 0 ? depth / ext : NaN, extreme, rallyStart, maxInternal: null, basis: '书§3.3' };
  const inner = maxInternalRetrace(swingPivots, up);
  if (!inner || !(depth > 0)) return { ...base, level: '级别待定', exceeds: null };
  const exceeds = depth > inner.depth;
  const upgradeLine = priceDiff(ext, up ? inner.depth : -inner.depth);
  return { ...base, maxInternal: inner, upgradeLine, exceeds, level: exceeds ? '高一级' : '子浪级' };
}

// 拆回撤"已走完"段：竞争形态（滤除 severe/文法违规、按形态族去重）+ 联合形候选（供浪位读法）
function analyzePullbackCompleted(completedFine, candles) {
  if (!Array.isArray(completedFine) || completedFine.length < MIN_POINTS[CORRECTIVE]) {
    return { patterns: [], comboCand: null };
  }
  const res = decompose(completedFine, candles, [CORRECTIVE], 0, { beamK: 6, maxDepth: 2, cache: new Map() });
  if (!res || res.isLeaf) return { patterns: [], comboCand: null };
  const all = [res.primary, ...(res.alternates || [])].filter(Boolean);
  const clean = (c) => !((c.score || {}).severe > 0 || (c.score || {}).grammarViolations > 0);
  const toPattern = (c, family) => {
    const sc = c.score || {};
    return {
      label: (c.manual && c.manual.label) || c.patternId,
      patternType: family,
      score: { tier1: sc.tier1, tier2: sc.tier2, tier3: sc.tier3 },
      // 保留各候选的腿拐点，供叙述展开 a-b-c（联合形另有 comboCand；此前这里只存 label 丢了 points）。
      points: Array.isArray(c.points) ? c.points.map((p) => ({ price: p.price, timestamp: p.timestamp, type: p.type, index: p.index })) : null,
      beyondEnds: legBeyondEnds(c.points, completedFine),
    };
  };
  const patterns = [];
  const seen = new Set();
  let comboCand = null;
  for (const c of all) {
    if (!clean(c)) continue; // 滤除 severe/文法违规
    if (c.patternId === 'zigzag-double') continue; // 另行挑选，见下
    // 平台形各子类、双重/三重联合形仍按族合并；三锯齿是独立形态，不并入单锯齿族（pullback-internal-roles D3）
    const family = c.patternId === 'zigzag-triple' ? 'zigzag-triple' : ((c.manual && c.manual.patternType) || c.patternId);
    if (!comboCand && (c.patternId === 'sideways-double' || c.patternId === 'sideways-triple')) comboCand = c;
    if (seen.has(family)) continue; // 按形态族去重
    seen.add(family);
    patterns.push(toPattern(c, family));
  }
  // 双锯齿与单锯齿同属锯齿族，但分段不同（第一段可止于真极值），单独成族、排在单锯齿之后。族内优先
  // 端点均为跨度极值、且分段不与别族形态重复的候选（与平台形同链的双锯齿不提供新分段）；都没有时退取引擎首选。
  // 与单锯齿同链不算重复：同一组拐点，单锯齿要求首段为五浪、双锯齿要求 (w) 为三波，区别正在内部。
  const chainKey = (pts) => (pts || []).map((p) => p.price).join('>');
  const listed = new Set(patterns.filter((p) => p.patternType !== 'zigzag').map((p) => chainKey(p.points)));
  const doubles = all.filter((c) => c.patternId === 'zigzag-double' && clean(c));
  const doublePick = doubles.find((c) => legEndpointsSpanExtreme(c.points, completedFine) && !listed.has(chainKey(c.points)))
    || doubles.find((c) => legEndpointsSpanExtreme(c.points, completedFine)) || doubles[0] || null;
  if (doublePick) {
    const iSingle = patterns.findIndex((p) => p.patternType === 'zigzag');
    patterns.splice(iSingle + 1, 0, toPattern(doublePick, 'zigzag-double'));
  }
  for (const p of patterns) p.roles = pullbackRolesOf(p.patternType);
  return { patterns, comboCand, fiveWave: analyzePullbackFiveWave(completedFine, candles) };
}

// 浪②/b 前提下，已走完段可扮演的角色（pullback-internal-roles D2）：平台形 a、联合形 w 须为三波，双锯齿 w 须为单锯齿，
// 单锯齿 a 须为五浪（推动浪或引导楔形）。三角形已在上游滤除（浪② 不可为三角形）。
const PULLBACK_ROLE_CN = {
  whole: '整条 ⏳(进行中)腿', 'flat-a': '平台形的 (a)', 'double-zigzag-w': '双锯齿的 (w)',
  'combination-w': '联合形的 (w)', 'zigzag-a': '单锯齿的 (a)',
};
function pullbackRolesOf(family) {
  if (family === 'driving') return ['zigzag-a'];
  if (family === 'zigzag') return ['whole', 'flat-a', 'double-zigzag-w', 'combination-w'];
  return ['whole', 'flat-a', 'combination-w'];
}

// 五浪类读法：按单锯齿 a 浪的位置角色（推动浪 / 引导楔形）拆同一组枢轴，只留硬规则与文法全过的候选，每种形态取排名最前的一个。
// 楔形另附收敛程度与指引命中，只作注记、不淘汰（书 §2.3 只要求边界收敛；pullback-internal-roles D4）。
function analyzePullbackFiveWave(completedFine, candles) {
  if (!Array.isArray(completedFine) || completedFine.length < 6) return [];
  const res = decompose(completedFine, candles, [ROLE_IMPULSE_LEADING], 0, { beamK: 6, maxDepth: 2, cache: new Map() });
  if (!res || res.isLeaf) return [];
  const out = [];
  for (const c of [res.primary, ...(res.alternates || [])].filter(Boolean)) {
    const sc = c.score || {};
    if (sc.severe > 0 || sc.grammarViolations > 0 || sc.tier1 > 0) continue;
    if (!Array.isArray(c.points) || c.points.length !== 6 || out.some((x) => x.patternId === c.patternId)) continue;
    const points = c.points.map((p) => ({ price: p.price, timestamp: p.timestamp, type: p.type, index: p.index }));
    out.push({
      label: (c.manual && c.manual.label) || c.patternId,
      patternId: c.patternId,
      patternType: 'driving',
      roles: pullbackRolesOf('driving'),
      score: { tier1: sc.tier1, tier2: sc.tier2, tier3: sc.tier3 },
      points,
      beyondEnds: legBeyondEnds(c.points, completedFine),
      diagonal: c.patternId === 'diagonal-leading' ? diagonalShapeNote(points, candles) : null,
    });
  }
  return out;
}

// 楔形形状注记：2 浪时→4 浪时的通道收窄比例（与 diagonal.pattern.boundaries-converge 同口径），以及指引逐条命中情况。
function diagonalShapeNote(points, candles) {
  const [, p1, p2, p3, p4] = points;
  const t = (p) => (Number.isFinite(p.timestamp) ? p.timestamp : p.index);
  const dt13 = t(p3) - t(p1);
  const dt24 = t(p4) - t(p2);
  let narrowPct = null;
  if (dt13 > 0 && dt24 > 0) {
    const m13 = (p3.price - p1.price) / dt13;
    const m24 = (p4.price - p2.price) / dt24;
    const width = (x) => Math.abs(p1.price + m13 * (x - t(p1)) - p2.price - m24 * (x - t(p2)));
    const w2 = width(t(p2));
    if (w2 > 0) narrowPct = 1 - width(t(p4)) / w2;
  }
  const direction = points[5].price < points[0].price ? 'down' : 'up';
  const guidelines = buildDiagonalManual(direction, 'leading').guidelines.map((g) => {
    let pass = null;
    try { pass = !!g.test({ points, candles, direction }).pass; } catch (e) { pass = null; }
    return { id: g.id, desc: g.desc, pass };
  });
  return { narrowPct, guidelines };
}

// 腿内出现比腿终点更极端的价（§3.15 失败第五浪 / §4.7 截断）：引擎允许正统终点不是跨度极值，
// 叙述须把那个更极端的价写出来，免得读者以为漏看了真低点。只看非末腿（末腿终点即回撤真低点）。
function legBeyondEnds(points, fine) {
  if (!Array.isArray(points) || points.length < 3 || !Array.isArray(fine)) return [];
  const out = [];
  for (let k = 0; k < points.length - 2; k += 1) {
    const from = points[k];
    const end = points[k + 1];
    const down = end.price < from.price;
    let beyond = null;
    for (const f of fine) {
      if (!(f.index > from.index && f.index < end.index)) continue;
      if (down ? f.price < (beyond || end).price : f.price > (beyond || end).price) beyond = f;
    }
    if (beyond) out.push({ leg: k, end: { price: end.price, timestamp: end.timestamp }, beyond: { price: beyond.price, timestamp: beyond.timestamp } });
  }
  return out;
}

// 联合形浪位读法：从联合形候选取 W/X/Y 边界，XX=真低点→当前反弹极值，Z 待走；给 XX 对 Y 的回撤%
function readCombination(comboCand, trueLow, bounceExtreme) {
  if (!comboCand || !Array.isArray(comboCand.points)) return null;
  const p = comboCand.points;
  const names = comboCand.patternId === 'sideways-triple' ? ['W', 'X', 'Y', 'XX', 'Z'] : ['W', 'X', 'Y'];
  const legs = {};
  for (let i = 0; i < names.length && i + 1 < p.length; i += 1) {
    legs[names[i]] = { from: p[i].price, to: p[i + 1].price, fromTs: p[i].timestamp, toTs: p[i + 1].timestamp };
  }
  const yLeg = legs.Y;
  const yAmp = yLeg ? Math.abs(yLeg.from - yLeg.to) : null;
  const xxAmp = Math.abs(bounceExtreme.price - trueLow.price);
  legs.XX = { from: trueLow.price, to: bounceExtreme.price, fromTs: trueLow.timestamp, toTs: bounceExtreme.timestamp };
  legs.Z = { pending: true };
  const xxRetracePct = (yAmp && yAmp > 0) ? xxAmp / yAmp : null;
  return { legs, xxRetracePct, yAmp };
}

// Z 浪双路径投影（架构同 bounceHypotheses）：跌破路径完整目标阶梯 + 三角收缩路径
function zwaveProjection(wAmp, yAmp, trueLowPrice, bounceHighPrice, upgradeLine) {
  if (!Number.isFinite(yAmp) || yAmp <= 0) return null;
  const belowUpgrade = price => Number.isFinite(upgradeLine) && price < upgradeLine;
  const markUpgrade = e => ({ ...e, belowUpgradeLine: belowUpgrade(e.price) });
  const wRef = Number.isFinite(wAmp) && wAmp > 0 ? wAmp : yAmp;
  // 路径①是"跌破 Y 低（trigger）之后"：这条路径里的目标都须在 trigger 之下，且逐档加深——
  // 主目标（Z=W/Z=Y 等长，自 XX 高点量）→ 延伸 → 极端。比上一档还浅的弱目标不列入后档，
  // 高于 trigger 的等长位单独记 aboveTrigger（Z 可不创新低就此完成，不属破位路径）。
  const below = (x) => x < trueLowPrice;
  const equal = [
    { label: 'Z=W 等长', price: bounceHighPrice - wRef },
    { label: 'Z=Y 等长', price: bounceHighPrice - yAmp },
  ].map(markUpgrade);
  const mainLevels = equal.filter((e) => below(e.price));
  const breakFib0236 = trueLowPrice - 0.236 * yAmp;
  const main = {
    label: 'Z=W=Y 等长带',
    low: mainLevels.length ? Math.min(...mainLevels.map((e) => e.price)) : breakFib0236,
    high: mainLevels.length ? Math.max(...mainLevels.map((e) => e.price)) : breakFib0236,
    breakFib0236,
    aboveTrigger: equal.filter((e) => !below(e.price)),
  };
  main.belowUpgradeLine = belowUpgrade(main.low);
  main.lowBelowUpgradeLine = belowUpgrade(main.low);
  main.highBelowUpgradeLine = belowUpgrade(main.high);
  main.breakFib0236BelowUpgradeLine = belowUpgrade(breakFib0236);
  const deeperThan = (floor, list) => list.filter((e) => e.price < floor).sort((x, y) => y.price - x.price).map(markUpgrade);
  const extension = deeperThan(Math.min(main.low, breakFib0236), [
    { label: 'XX高−1.272×Y', price: bounceHighPrice - 1.272 * yAmp },
    { label: 'Y低−0.618×Y', price: trueLowPrice - 0.618 * yAmp },
  ]);
  const extFloor = extension.length ? extension[extension.length - 1].price : Math.min(main.low, breakFib0236);
  const extreme = deeperThan(extFloor, [
    { label: 'Y低−1.0×Y', price: trueLowPrice - yAmp },
    { label: 'XX高−1.618×Y', price: bounceHighPrice - 1.618 * yAmp },
  ]);
  return {
    trigger: trueLowPrice, // 跌破真低点确认 Z 启动
    // 有升级线时，结局在渲染时结合轴③主选生成，避免保留无条件转涨结论。
    breakPath: { main, extension, extreme, aftermath: Number.isFinite(upgradeLine) ? null : 'Z 浪走完后转向上涨' },
    trianglePath: { note: '横向收缩三角（在结构线附近震荡收敛，无单一价目标）', aftermath: Number.isFinite(upgradeLine) ? null : '完成后转向上涨' },
  };
}

// 高一级读法（pullback-higher-degree-flat-reading）：回撤真低点之前的整段看作平台形 a 浪 / 联合形 w 浪，
// 真低点之后的反弹看作 b 浪 / x 浪。只做价格算术，不拆反弹内部。
//   · 70% 线：平台形 b 运行总量 ≥ a 的 70%（书§5.1，不满足一定不是平台形）；联合形 x ≥ w 的 70%（书§1.7）。
//   · 上限：规则型 = 摆动高点（b/x 不越过 a/w 起点）；联合形 x ≤ 1.5×w（书§6.11）；平台形 b < 2×a（书§5.1）。
//   · 平台形 c 目标（书§5.4）：规则 0.618/1/1.236，扩散 1.236~1.618，对 a 运行总量，自 b 终点往回撤方向量。
//   · 联合形 y 的下限/目标在书第 8 章（手机整理版未收录），不给。
const HD_C_REGULAR = [0.618, 1, 1.236];
const HD_C_EXPANDED = [1.236, 1.618];
const HD_MIN_REBOUND = 0.2; // 状态③取 a 终点时，此前反弹至少要有整段的 20%（单锯齿 b 浪价格下限）

function buildHigherDegreeReading({ split, patterns, combinationReading, fiveWave } = {}) {
  if (!split || !split.swingExtreme || !split.trueLow) return null;
  // 整段内部必须有调整浪读法（三角形不能充当平台形 a 浪 / 联合形 w 浪）
  const forms = (patterns || []).map((p) => p && p.label).filter((l) => l && !/三角/.test(l));
  if (!forms.length) return null;

  const extreme = split.swingExtreme;
  const newLow = split.trueLow;
  const completed = split.completed || [];
  const tail = split.inProgress || [];
  let aEnd = newLow;
  let bounce = split.bounceExtreme || newLow;
  let broken = false;

  // 刚创新低、尚无反弹：a 终点取此前最后一次"创新低的低点"，b 最高取其后到新低之间的最高枢轴
  if (tail.length <= 1) {
    const records = [];
    let lowest = Infinity;
    for (const pt of completed.slice(1)) {
      if (pt.type === 'L' && pt.price < lowest) { lowest = pt.price; records.push(pt); }
    }
    if (records.length >= 2) {
      const prevLow = records[records.length - 2];
      let top = null;
      for (const pt of completed) {
        if (pt.type === 'H' && pt.index > prevLow.index && pt.index < newLow.index && (!top || pt.price > top.price)) top = pt;
      }
      const gross0 = priceDiff(extreme.price, prevLow.price);
      if (top && prevLow.price > newLow.price && gross0 > 0 && top.price - prevLow.price >= HD_MIN_REBOUND * gross0) {
        aEnd = prevLow; bounce = top; broken = true;
      }
    }
  }

  const gross = priceDiff(extreme.price, aEnd.price);
  if (!(gross > 0)) return null;
  const bh = Math.max(bounce.price, aEnd.price);
  const line70 = aEnd.price + 0.7 * gross;
  // 单锯齿 (b) 价格须在 (a) 的 20%~100% 之间（zigzag.ratio.b-price-between-0.2a-and-a）：20% 线是以 aEnd 为 (a) 终点时 (b) 的下限
  const line20 = aEnd.price + 0.2 * gross;
  const comboCap = aEnd.price + 1.5 * gross;
  const flatCap = aEnd.price + 2 * gross;
  const touched70 = bh >= line70;
  const invalid = bh >= flatCap;
  const comboExcluded = bh > comboCap;
  const subtype = bh > extreme.price ? 'expanded' : 'regular';
  const state = broken ? 'broken' : (touched70 ? 'reached' : 'below');
  const mults = subtype === 'regular' ? HD_C_REGULAR : HD_C_EXPANDED;
  const cTargets = state === 'reached' && !invalid ? mults.map((m) => ({ mult: m, price: bh - m * gross })) : [];

  // 联合形读法（W-X-Y-XX）的 70% 线量的是 Y 浪，与本节整段的 70% 线基准不同，另记价位供正文区分
  const cr = combinationReading;
  let lineXX = null;
  if (!broken && cr && cr.xxRetracePct != null && cr.legs && cr.legs.Y) {
    lineXX = newLow.price + 0.7 * Math.abs(cr.legs.Y.from - cr.legs.Y.to);
  }

  return {
    state, subtype, forms,
    extreme: { price: extreme.price, timestamp: extreme.timestamp },
    aEnd: { price: aEnd.price, timestamp: aEnd.timestamp },
    newLow: { price: newLow.price, timestamp: newLow.timestamp },
    bounce: { price: bh, timestamp: bounce.timestamp },
    gross, line70, line20, regularCap: extreme.price, comboCap, flatCap,
    shortfall: touched70 ? 0 : line70 - bh,
    xPct: (bh - aEnd.price) / gross,
    touched70, touched20: bh >= line20, comboExcluded, invalid, cTargets, lineXX,
    // 整段内部有无五浪类读法（单锯齿 (a) 的依据）；跌破后 (a) 终点已换成此前低点，与已拆的整段不再是同一段，记为未知
    fiveWaveA: broken ? null : !!(Array.isArray(fiveWave) && fiveWave.length),
  };
}

// 读法三（⏳ 腿已在回撤真低点走完）：摆动极值 → 回撤真低点整段即轴②该进行中腿本身，真低点之后的反弹是下一腿的开头
// （轴②下一腿投影本就从这里起量）。与读法一并列：只在读法一成立且未跌破 (a) 终点时给出——跌破后真低点已换。
// 否定：跌破真低点；与读法一的区分：下一腿须五浪，读法一的 (b)/(x) 须三波。
function buildCompletedReading({ hd, patterns, roles, fiveWave, recentFiveWave } = {}) {
  if (!hd || hd.state === 'broken') return null;
  const forms = (patterns || []).map((p) => p && p.label).filter((l) => l && !/三角/.test(l)).slice(0, 4);
  if (!forms.length) return null;
  // 浪②若为单锯齿，其 (a) 是单锯齿首段（不是整段），对浪①的倍数同为指引
  const zz = (patterns || []).find((p) => /单锯齿/.test(p.label) && Array.isArray(p.points) && p.points.length === 4);
  const withA = (roles || []).find((r) => r.aRatio);
  let zigzagA = null;
  if (zz && withA) {
    const from = zz.points[0].price;
    const to = zz.points[1].price;
    const amp = Math.abs(from - to);
    zigzagA = {
      from, to, amp, value: amp / withA.aRatio.refAmp, typical: withA.aRatio.typical, typicalPrices: withA.aRatio.typicalPrices,
      legCn: withA.legCn, refCn: withA.refCn,
    };
  }
  return {
    legEnd: hd.aEnd, extreme: hd.extreme, bounce: hd.bounce, forms,
    invalidation: hd.aEnd.price, line70: hd.line70, regularCap: hd.regularCap,
    nextLegs: (roles || []).filter((r) => !isContinuationRole(r)).map((r) => ({ rank: r.rank, label: r.label, legCn: r.legCn, nextLeg: r.next.legName, projection: r.next.projection })),
    zigzagA,
    // 整段若为五浪（单锯齿的 (a)），⏳腿未走完，本读法不成立（pullback-internal-roles）
    fiveWaveRisk: !!(Array.isArray(fiveWave) && fiveWave.length),
    fiveWaveVerified: !!(recentFiveWave && recentFiveWave.verified),
    fiveWaveTf: recentFiveWave ? recentFiveWave.tf : null,
  };
}

// 本回撤在轴②各情景中的身份约束（pullback-anchored-to-axis2 D3）。页码指 reports/wave-book-audit/book-extract；
// timeTypical / aRatioTypical 是书里的"常见现象"，只作指引，不计违规、不改轴②排名。
const AXIS2_ROLE_RULES = {
  'reverse-impulse-2': {
    role: 'impulse-2', legCn: '浪②', refCn: '浪①', touchAllowed: false, timeMax: 9, timeTypical: null,
    formsCn: '单锯齿最常见，也可横向（平台形 / 联合形）；不可为收缩三角形', mustDrive: false, aRatioTypical: [0.31, 0.5],
    refs: ['ch005 p0083', 'ch005 p0094', 'ch005 p0133', 'ch005 p0154', 'ch005 p0156', 'ch002 p0134', 'ch007 p0200'],
  },
  'connector-bx': {
    role: 'zigzag-b', legCn: 'b 腿', refCn: 'a', touchAllowed: true, timeMax: 10, timeTypical: [0.618, 1.618],
    formsCn: '任意调整形态（含三角形）', mustDrive: false, aRatioTypical: null,
    refs: ['ch005 p0083', 'ch005 p0086', 'ch005 p0094', 'ch005 p0060'],
  },
  'cont-impulse-3': {
    role: 'impulse-3', legCn: '浪③', refCn: '浪①', touchAllowed: null, timeMax: null, timeTypical: null,
    formsCn: '须为五浪驱动', mustDrive: true, aRatioTypical: null, refs: [],
  },
};
const isContinuationRole = (r) => !!(r && (r.id === 'cont-impulse-3' || r.role === 'impulse-3' || r.role === 'continuation'));

/**
 * 本回撤在轴②存活情景中的身份对照（D2）：只认 tier1=0、且 ⏳ 腿从摆动极值起步的情景；T4 的 ⏳ 腿是 ④→极值的 ⑤，
 * 回撤只是"⑤内部或⑤后"，不给身份，存活时只出备注。时间按 K 线根数（与 waveFourTimeGate 同口径）。
 */
function buildAxis2Roles(cws, { candles, aEnd, internalForms } = {}) {
  const out = { roles: [], t4Alive: false };
  if (!cws || !Array.isArray(cws.structures) || !cws.rallyStart || !cws.swingExtreme) return out;
  const idxOf = (ts) => (Array.isArray(candles) ? candles.findIndex((c) => c.timestamp === ts) : -1);
  const iStart = idxOf(cws.rallyStart.timestamp);
  const iExt = idxOf(cws.swingExtreme.timestamp);
  const iLast = Array.isArray(candles) ? candles.length - 1 : -1;
  // 平均每根 K 线的秒数：股票跨周末/假日不等距，只看最后两根会把常见时间窗日期放大
  const barSec = iLast >= 1 ? (candles[iLast].timestamp - candles[0].timestamp) / iLast : null;
  const refBars = iStart >= 0 && iExt > iStart ? iExt - iStart : null;
  const elapsedBars = iExt >= 0 && iLast >= iExt ? iLast - iExt : null;
  const refAmp = Math.abs(cws.swingExtreme.price - cws.rallyStart.price);

  cws.structures.forEach((s, i) => {
    if (s.id === 'reverse-impulse-5' && s.tier1 === 0) out.t4Alive = true;
    const rule = AXIS2_ROLE_RULES[s.id];
    const live = s.legs.find((l) => l.status === '⏳进行中');
    if (!rule || s.tier1 !== 0 || !live || live.from !== cws.ext) return;
    const next = s.legs.find((l) => l.status === '未走');
    const legCn = (name) => (/^[①-⑨]$/.test(name) ? `浪${name}` : `${name} 腿`);
    const time = rule.timeMax == null || refBars == null || elapsedBars == null ? null : {
      refBars, elapsedBars, ratio: elapsedBars / refBars, max: rule.timeMax,
      typical: rule.timeTypical && barSec ? {
        mults: rule.timeTypical,
        from: cws.swingExtreme.timestamp + Math.round(rule.timeTypical[0] * refBars) * barSec,
        to: cws.swingExtreme.timestamp + Math.round(rule.timeTypical[1] * refBars) * barSec,
      } : null,
    };
    // (a) 测算带上起止价与常见区间对应的 (a) 终点价，读者不必自己换算
    const back = cws.swingExtreme.price > cws.rallyStart.price ? -1 : 1; // 回撤方向
    const aRatio = rule.aRatioTypical && aEnd && refAmp > 0 ? {
      value: Math.abs(cws.swingExtreme.price - aEnd.price) / refAmp, typical: rule.aRatioTypical,
      from: cws.swingExtreme.price, to: aEnd.price, amp: Math.abs(cws.swingExtreme.price - aEnd.price),
      refFrom: cws.rallyStart.price, refTo: cws.swingExtreme.price, refAmp,
      typicalPrices: rule.aRatioTypical.map((m) => cws.swingExtreme.price + back * m * refAmp),
    } : null;
    // 只做可判的形态相容：浪③须五浪，而回撤内部拆出的都是调整形态（直接续跌腿不强求五浪）
    const direct = !!s.directContinuation;
    const roleKind = direct ? 'continuation' : rule.role;
    const roleLegCn = direct ? (live.name === '续涨' ? '续涨腿' : '续跌腿') : rule.legCn;
    const formsText = direct ? '顺大势续行腿（常为推动/锯齿）' : rule.formsCn;
    const conflict = !direct && rule.mustDrive && Array.isArray(internalForms) && internalForms.length ? '回撤内部读成三波调整，与浪③须为五浪不符' : null;
    out.roles.push({
      rank: i + 1, id: s.id, label: s.label, tendency: s.tendency, role: roleKind, legCn: roleLegCn, refCn: rule.refCn,
      priceLimit: rule.touchAllowed == null ? null : { price: cws.rallyStart.price, touchAllowed: rule.touchAllowed },
      time, aRatio, forms: { text: formsText, conflict },
      next: next ? { legName: legCn(next.name), projection: (s.projection || []).map((p) => p.price) }
        : { legName: direct ? `${live.name}目标` : `${rule.legCn}目标`, projection: (s.projection || []).map((p) => p.price) },
      refs: rule.refs,
    });
  });
  return out;
}

// 上冲段回撤位与 (z) 档位的共振（D7）：相距不超过回撤位价格的 1% 记共振；主带按区间算距离
const CONFLUENCE_TOL = 0.01;
function zLevelsOf(zt) {
  const bp = zt && zt.breakPath;
  return bp ? [
    { label: '(z) 主带', low: Math.min(bp.main.low, bp.main.high), high: Math.max(bp.main.low, bp.main.high) },
    ...(Number.isFinite(bp.main.breakFib0236) && bp.main.low !== bp.main.breakFib0236 && bp.main.high !== bp.main.breakFib0236
      ? [{ label: '(z) 破位档', low: bp.main.breakFib0236, high: bp.main.breakFib0236 }] : []),
    ...(bp.extension || []).map((e) => ({ label: '(z) 延伸', low: e.price, high: e.price })),
    ...(bp.extreme || []).map((e) => ({ label: '(z) 极端', low: e.price, high: e.price })),
  ] : [];
}
// 价位与一组档位（点或区间）的共振：相距不超过该价位的 1%
function confluenceAt(price, levels) {
  return levels.filter((z) => {
    const d = price < z.low ? z.low - price : price > z.high ? price - z.high : 0;
    return d <= CONFLUENCE_TOL * price;
  }).map((z) => ({ label: z.label, low: z.low, high: z.high }));
}
function retraceLevelsWithConfluence(fibTargets, zt) {
  if (!Array.isArray(fibTargets) || !fibTargets.length) return [];
  // 回撤位只比 (z) 主带 / 延伸 / 极端（破位档已含在主带口径内，沿用既有判定）
  const zLevels = zLevelsOf(zt).filter((z) => z.label !== '(z) 破位档');
  return fibTargets.map((t) => ({ mult: t.mult, price: t.price, confluence: confluenceAt(t.price, zLevels) }));
}

// 末段延伸读法（跌破回撤真低点后，⏳ 腿仍是同一形态、末段继续走、新低为终点）：单锯齿 / 平台形 / 双重横向
// 各给常见目标、指引线、规则失效价与时间上限。倍数取自对应形态的引擎规则与指引（见各项 ruleId）：
// 单锯齿按价格；平台形 (c) 上限按运行总量，换成价格时用净幅度，是"最晚失效价"（运行总量 ≥ 净幅度）。
// 双重横向的 (y) 书中（第 1~7 章）无价格下限，只给时间上限。双锯齿的 (y) 按 (w) 量。
// wxy：腿名用 (w)/(y)；timeBars：'ab10' = 末段 ≤ 前两段时间的 10 倍，'w5' = 末段 ≤ 首段时间的 5 倍。
const EXTENSION_RULES = {
  zigzag: {
    common: [0.618, 1, 1.618], // zigzag.guide.c-common-ratio
    guide: { mult: 1.618, ruleId: 'zigzag.guide.c-not-far-beyond-1.618a', cn: '(c) 远超 (a) 的 1.618 倍，更像推动浪' },
    limitCn: '(c) 须小于 (b) 的 5 倍且小于 (a) 的 5 倍', limitRuleId: 'zigzag.ratio.c-between-0.9b-and-5b',
    timeBars: 'ab10', timeCn: '(c) 时间 ≤ (a)、(b) 时间的 10 倍', timeRuleId: 'zigzag.time.c-lt-10a-and-10b',
  },
  'zigzag-double': {
    wxy: true,
    common: [1, 1.618], // zigzag-double.guide.y-near-w-or-1.618（容差 ±0.15 / ±0.2）
    usualMin: { mult: 0.9, ruleId: 'zigzag-double.guide.y-gt-0.9w', cn: '(y) 通常大于 (w) 的 0.9 倍' },
    guide: { mult: 1.818, ruleId: 'zigzag-double.guide.y-near-w-or-1.618', cn: '(y) 超过 (w) 的 1.818 倍，不再接近常见比率 y=w / y=1.618w' },
    limitCn: '(y) 价格须小于 (w) 的 5 倍', limitRuleId: 'zigzag-double.ratio.y-lt-5w',
    timeBars: 'w5', timeCn: '(y) 时间 ≤ (w) 时间的 5 倍', timeRuleId: 'zigzag-double.time.y-lt-5w',
  },
  flat: {
    common: [1, 1.618], // flat.guide.c-common-ratio（容差 ±0.15 / ±0.2）
    guide: { mult: 1.818, ruleId: 'flat.guide.c-common-ratio', cn: '(c) 超过 (a) 的 1.818 倍，不再接近常见比率 c=a / c=1.618a' },
    limitCn: '(c) 运行总量 ≤ max((a),(b)) 运行总量的 2 倍且 ≤ (a) 价格的 3 倍；运行总量含内部来回，实际可能更早失效', limitRuleId: 'flat.ratio.c-gross-limit',
    timeBars: 'ab10', timeCn: '(c) 时间 ≤ (a)、(b) 时间的 10 倍', timeRuleId: 'flat.time.c-lt-10a-and-10b',
  },
  sideways: {
    wxy: true,
    common: [], guide: null, limitCn: null, noLimitCn: '书中 (y) 无价格下限（第 8 章未收录）',
    timeBars: 'w5', timeCn: '(y) 时间 ≤ (w) 时间的 5 倍（书§6.11）', timeRuleId: 'sideways-double.time.y-le-5w',
  },
};

function buildExtensionReading(patterns, candles, { zt, fibTargets, trigger, state } = {}) {
  if (!Array.isArray(patterns) || !Array.isArray(candles) || candles.length < 2) return null;
  const iLast = candles.length - 1;
  const barSec = (candles[iLast].timestamp - candles[0].timestamp) / iLast;
  const levels = [
    ...zLevelsOf(zt),
    ...(fibTargets || []).map((t) => ({ label: `回撤位 ${t.mult}`, low: t.price, high: t.price })),
  ];
  const kindOf = (p) => (/^单锯齿/.test(p.label) ? 'zigzag' : /^双锯齿/.test(p.label) ? 'zigzag-double'
    : /平台形/.test(p.label) ? 'flat' : /^双重横向/.test(p.label) ? 'sideways' : null);
  const forms = [];
  for (const p of patterns) {
    const kind = p && kindOf(p);
    const pts = p && p.points;
    if (!kind || !Array.isArray(pts) || pts.length !== 4 || pts.some((x) => !Number.isFinite(x.index))) continue;
    if (forms.some((f) => f.kind === kind)) continue;
    const rule = EXTENSION_RULES[kind];
    const [p0, p1, p2, p3] = pts;
    const s = Math.sign(p1.price - p0.price); // 末段（与首段同向）的方向
    const a = Math.abs(p1.price - p0.price);
    const b = Math.abs(p2.price - p1.price);
    const c = Math.abs(p3.price - p2.price);
    const at = (m) => p2.price + s * m * a;
    const mark = (price) => ({ price, confluence: confluenceAt(price, levels) });
    const commons = rule.common.map((m) => ({ mult: m, ...mark(at(m)), reached: c >= m * a }));
    const guide = rule.guide ? { ...rule.guide, ...mark(at(rule.guide.mult)) } : null;
    const usualMin = rule.usualMin ? { ...rule.usualMin, ...mark(at(rule.usualMin.mult)), reached: c > rule.usualMin.mult * a } : null;
    let limit = null;
    if (kind === 'zigzag') {
      limit = { ...mark(p2.price + s * Math.min(5 * b, 5 * a)), basis: 'price', cn: rule.limitCn, ruleId: rule.limitRuleId };
    } else if (kind === 'zigzag-double') {
      limit = { ...mark(p2.price + s * 5 * a), basis: 'price', cn: rule.limitCn, ruleId: rule.limitRuleId };
    } else if (kind === 'flat') {
      const dirA = s < 0 ? 'down' : 'up';
      const aG = computeMeasures([p0, p1], dirA, candles).gross;
      const bG = computeMeasures([p1, p2], s < 0 ? 'up' : 'down', candles).gross;
      limit = { ...mark(p2.price + s * Math.min(2 * Math.max(aG, bG), 3 * a)), basis: 'gross-latest', cn: rule.limitCn, ruleId: rule.limitRuleId };
    }
    const bars = (x, y) => Math.max(1, Math.abs(y.index - x.index)); // 同 legIndexTime
    const maxBars = rule.timeBars === 'w5' ? 5 * bars(p0, p1) : 10 * Math.min(bars(p0, p1), bars(p1, p2));
    forms.push({
      kind, label: p.label, wxy: !!rule.wxy,
      points: pts.map((x) => ({ price: x.price, timestamp: x.timestamp })),
      ratioNow: a > 0 ? c / a : null,
      commons, usualMin, guide, limit, noLimitCn: rule.noLimitCn || null,
      time: { maxBars, elapsedBars: iLast - p2.index, until: p2.timestamp + maxBars * barSec, cn: rule.timeCn, ruleId: rule.timeRuleId },
    });
  }
  if (!forms.length) return null;
  return { trigger, state: state || null, forms };
}

// ============================================================
// 止跌后的反弹确认线 + 推动浪门槛（rebound-start-confirmation）
// ============================================================
// 回调（高点 → 低点）止跌后，反弹要越过哪些价位才算开始；反弹走出"一段上涨 + 一次回调"后，守住/冲破哪里才可能是五浪。
// 低点按 K 线取（边界锚定只补一个反向极值，最后几根 K 线的新低在枢轴里看不到），跌出新低即全部重算。
const REBOUND_TARGET_MULTS = [1, 1.618];

// 低点之后按 K 线分段：最高价创新高开新段，段内（新高那根之后）记最低价；最深一段给出 ① 高点 / ② 低点。
function reboundImpulseGate(candles, iLow, lowPrice) {
  const segs = [];
  let seg = null;
  for (let i = iLow + 1; i < candles.length; i += 1) {
    const c = candles[i];
    if (!seg || c.high > seg.h1) { seg = { h1: c.high, iH: i, l2: null, iL: null }; segs.push(seg); continue; }
    if (seg.l2 == null || c.low < seg.l2) { seg.l2 = c.low; seg.iL = i; }
  }
  let best = null;
  for (const s of segs) if (s.l2 != null && s.l2 < s.h1 && (!best || s.h1 - s.l2 > best.h1 - best.l2)) best = s;
  if (!best) return null;
  const after = candles.slice(best.iL + 1);
  const brokeAt = after.find((c) => c.high > best.h1);
  const iBroke = brokeAt ? candles.indexOf(brokeAt) : -1;
  const backBelow = iBroke >= 0 ? candles.slice(iBroke + 1).find((c) => c.low < best.h1) : null;
  const amp1 = best.h1 - lowPrice;
  const state = iBroke < 0 ? 'pending' : backBelow ? 'overlap' : 'third';
  return {
    state,
    h1: { price: best.h1, timestamp: candles[best.iH].timestamp },
    l2: { price: best.l2, timestamp: candles[best.iL].timestamp, provisional: best.iL === candles.length - 1 },
    amp1,
    retrace2: amp1 > 0 ? (best.h1 - best.l2) / amp1 : null,
    brokeAt: brokeAt ? brokeAt.timestamp : null,
    backBelowAt: backBelow ? backBelow.timestamp : null,
    targets: state === 'overlap' ? [] : REBOUND_TARGET_MULTS.map((m) => ({ mult: m, price: best.l2 + m * amp1 })),
  };
}

// 纯函数：candles/fine 为同一细周期（1h 等）自摆动极值起的 K 线与枢轴；finerFine 为可选的 15m 枢轴（覆盖末段）。
function buildReboundConfirmation({ candles, fine, swingExtreme, finerFine = null, tf = null, finerTf = null } = {}) {
  if (!Array.isArray(candles) || candles.length < 2 || !swingExtreme) return null;
  const fromTs = swingExtreme.timestamp;
  let iHi = -1;
  candles.forEach((c, i) => { if (c.timestamp >= fromTs - 1 && (iHi < 0 || c.high > candles[iHi].high)) iHi = i; });
  if (iHi < 0 || iHi >= candles.length - 1) return null;
  let iLow = iHi + 1;
  for (let i = iHi + 1; i < candles.length; i += 1) if (candles[i].low < candles[iLow].low) iLow = i;
  const hi = { price: candles[iHi].high, timestamp: candles[iHi].timestamp };
  const low = { price: candles[iLow].low, timestamp: candles[iLow].timestamp };
  if (!(low.price < hi.price)) return null;

  const inner = (Array.isArray(fine) ? fine : []).filter((p) => p.timestamp > hi.timestamp && p.timestamp < low.timestamp);
  const D = [{ type: 'H', price: hi.price, timestamp: hi.timestamp }, ...inner, { type: 'L', price: low.price, timestamp: low.timestamp }];
  const lastH = [...inner].reverse().find((p) => p.type === 'H' && p.price > low.price && p.price < hi.price) || null;
  const maxBounce = maxInternalRetrace(D, false);

  const lines = [];
  const add = (key, price, extra = {}) => {
    if (!Number.isFinite(price) || !(price > low.price) || price > hi.price) return;
    if (lines.some((l) => l.price === price)) return;
    lines.push({ key, price, ...extra });
  };
  if (lastH && Array.isArray(finerFine)) {
    const f = [...finerFine].reverse().find((p) => p.type === 'H' && p.timestamp > lastH.timestamp && p.timestamp < low.timestamp
      && p.price < lastH.price && p.price > low.price);
    if (f) add('finer', f.price, { timestamp: f.timestamp, tf: finerTf });
  }
  if (lastH) add('finalLeg', lastH.price, { timestamp: lastH.timestamp, tf });
  if (maxBounce) add('degree', priceDiff(low.price, -maxBounce.depth), { bounce: maxBounce });
  add('origin', hi.price, { timestamp: hi.timestamp });
  lines.sort((a, b) => a.price - b.price);

  const post = candles.slice(iLow + 1);
  const bounceHigh = post.length ? Math.max(...post.map((c) => c.high)) : low.price;
  for (const l of lines) {
    const c = post.find((x) => x.high >= l.price);
    l.crossed = !!c;
    l.crossedAt = c ? c.timestamp : null;
  }
  const gate = reboundImpulseGate(candles, iLow, low.price);
  const last = candles[candles.length - 1];
  return {
    tf, finerTf: lines.some((l) => l.key === 'finer') ? finerTf : null,
    high: hi, low, bounceHigh, lastClose: last.close, lastTs: last.timestamp,
    fib236: priceDiff(low.price, -(hi.price - low.price) * 0.236),
    lines, gate,
    next: lines.find((l) => !l.crossed) || null,
  };
}

// 取数（D1）：主周期 ≤1h 直接用主周期；否则取 1h（超 3000 根改 4h），1h 时再取末段起点至今的 15m 找最早信号。
const REBOUND_TFS = { ...TIMEFRAMES, '15m': { fetchGranularity: 900, aggregate: 'none' } };
async function loadReboundConfirmation(ctx, swingExtreme, fetchFn) {
  const { product, mainTf, finePivots, candles, endTs, recentSub } = ctx;
  const endMs = endTs * 1000 + 1000;
  let src;
  if (['1h', '5m'].includes(mainTf)) {
    src = { tf: mainTf, candles: candles.filter((c) => c.timestamp >= swingExtreme.timestamp), fine: finePivots.filter((p) => p.timestamp >= swingExtreme.timestamp) };
  } else if (recentSub && recentSub.tf === '1h' && Array.isArray(recentSub.candles) && recentSub.candles.length >= 2) {
    src = {
      tf: '1h',
      candles: recentSub.candles.filter((c) => c.timestamp >= swingExtreme.timestamp),
      fine: (recentSub.fine || []).filter((p) => p.timestamp >= swingExtreme.timestamp),
    };
  } else {
    const tf = (endMs / 1000 - swingExtreme.timestamp) / 3600 > 3000 ? '4h' : '1h';
    const loaded = await loadCandlesAndPivots(product, tf, new Date(swingExtreme.timestamp * 1000), new Date(endMs), fetchFn);
    if (!loaded || loaded.candles.length < 2) return null;
    src = { tf, candles: loaded.candles, fine: loaded.fine };
  }
  if (!src || src.candles.length < 2) return null;
  const draft = buildReboundConfirmation({ ...src, swingExtreme });
  const finerTf = src.tf === '1h' ? '15m' : null;
  const fl = draft && draft.lines.find((l) => l.key === 'finalLeg');
  if (!finerTf || !fl) return draft;
  try {
    const r = await loadCandlesAndPivots(product, finerTf, new Date(fl.timestamp * 1000), new Date(endMs), fetchFn, REBOUND_TFS[finerTf]);
    if (r && r.fine && r.fine.length) return buildReboundConfirmation({ ...src, swingExtreme, finerFine: r.fine, finerTf });
  } catch (e) { /* 15m 只是最早信号那一行，取不到就省掉 */ }
  return draft;
}

const MAIN_BAR_SEC = { '1y': 366 * 86400, '1m': 31 * 86400, '1w': 7 * 86400, '1d': 86400, '4h': 14400, '1h': 3600, '15m': 900, '5m': 300 };

// 从子级别枢轴序列中切出「起点极值 → 至今最新异型枢轴」（默认标末点 provisional: true，交给通用引擎 gate-extending-final-leg-rules 拆解在建末浪）
function sliceSwingSpan(fine, structUp, { markProvisional = true } = {}) {
  if (!Array.isArray(fine) || fine.length < 2) return [];
  const startType = structUp ? 'L' : 'H';
  const pickIdx = (arr, from, type, pickMax) => {
    let best = -1;
    for (let i = from; i < arr.length; i += 1) {
      if (type && arr[i].type !== type) continue;
      if (best < 0 || (pickMax ? arr[i].price > arr[best].price : arr[i].price < arr[best].price)) best = i;
    }
    return best;
  };
  let iStart = pickIdx(fine, 0, startType, !structUp);
  if (iStart < 0) iStart = pickIdx(fine, 0, null, !structUp);
  if (iStart < 0 || iStart >= fine.length - 1) return [];
  const span = fine.slice(iStart);
  while (span.length > 2 && span[span.length - 1].type === span[0].type) span.pop();
  if (span.length < 2 || span[span.length - 1].type === span[0].type) return [];
  if (markProvisional) {
    const last = span[span.length - 1];
    span[span.length - 1] = { ...last, provisional: true };
  }
  return span;
}

// 用通用 decompose() 对极值起步至今整段（如 40832.87 → 今）拆解五浪推动与三波调整合法候选（纯函数，离线可测）
function analyzeSwingSubDegree(fine, candles, structUp, tfKey, options = {}) {
  const spanFine = sliceSwingSpan(fine, structUp, { markProvisional: options.liveEdge !== false });
  if (spanFine.length < 2) return null;
  const subOpts = { beamK: 5, maxDepth: 2, cache: new Map() };
  const drvTree = spanFine.length >= MIN_POINTS[DRIVING] ? decompose(spanFine, candles, [DRIVING], 0, subOpts) : null;
  const corTree = spanFine.length >= MIN_POINTS[CORRECTIVE] ? decompose(spanFine, candles, [CORRECTIVE], 0, subOpts) : null;
  const extractLegal = (t) => {
    if (!t) return [];
    const seen = new Set();
    const out = [];
    for (const c of [t.primary, ...(t.alternates || [])].filter(Boolean)) {
      if (!c.score || c.score.tier1 !== 0) continue;
      const key = `${c.patternId}|${c.points.map((p) => p.price).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        klass: c.klass,
        patternId: c.patternId,
        label: c.manual.label.replace(/；专章待补/g, ''),
        legLabels: waveLabelsFor(c.patternId),
        points: c.points.map((p) => ({ price: p.price, timestamp: p.timestamp, type: p.type })),
        tier1: c.score.tier1,
      });
      if (out.length >= 2) break;
    }
    return out;
  };
  const driving = extractLegal(drvTree);
  const corrective = extractLegal(corTree);
  const verdict = driving.length && corrective.length ? 'both'
    : driving.length ? 'driving'
    : corrective.length ? 'corrective'
    : 'unclear';
  return {
    tf: tfKey,
    drilled: true,
    structUp: !!structUp,
    from: { price: spanFine[0].price, timestamp: spanFine[0].timestamp, type: spanFine[0].type },
    to: { price: spanFine[spanFine.length - 1].price, timestamp: spanFine[spanFine.length - 1].timestamp, type: spanFine[spanFine.length - 1].type },
    finalProvisional: !!spanFine[spanFine.length - 1].provisional,
    pivotCount: spanFine.length,
    verdict,
    driving,
    corrective,
  };
}

// 当主周期「极值起步段」枢轴不足（swingChar 为空）时，自动下钻 4h → 1h 拆解其内部五浪/三波候选
async function enrichCurrentSwing(tree, ctx, fetchFn) {
  const ips = tree && tree.inProgressStruct;
  if (!ips || ips.swingChar || !ips.rallyStart || !ips.swingExtreme || typeof fetchFn !== 'function') return null;
  const mainIdx = TF_LADDER.indexOf(ctx.mainTf);
  const candidates = ['4h', '1h'].filter((tf) => TF_LADDER.indexOf(tf) > mainIdx);
  if (!candidates.length) return null;
  const fromTs = ips.rallyStart.timestamp;
  const barSec = MAIN_BAR_SEC[ctx.mainTf] || 86400;
  const swingEndTs = ips.swingExtreme.timestamp + barSec;
  const toTs = ips.pullback
    ? (Number.isFinite(ctx.endTs) ? ctx.endTs : Math.max(swingEndTs, ips.pullback.to.timestamp + barSec))
    : (Number.isFinite(ctx.endTs) ? Math.min(ctx.endTs, swingEndTs) : swingEndTs);
  if (!(toTs > fromTs)) return null;

  let best = null;
  for (const tfKey of candidates) {
    if (tfKey === '1h' && (toTs - fromTs) / 3600 > 3000) continue;
    // eslint-disable-next-line no-await-in-loop
    const loaded = await loadCandlesAndPivots(ctx.product, tfKey, new Date(fromTs * 1000), new Date(toTs * 1000), fetchFn);
    if (!loaded || !loaded.fine || loaded.fine.length < 2) continue;
    const res = analyzeSwingSubDegree(loaded.fine, loaded.candles, ips.structUp, tfKey);
    if (!res) continue;
    best = res;
    if (res.pivotCount >= MIN_POINTS[DRIVING]) break;
  }
  if (!best) return null;
  ips.swingSubDegree = best;
  return best;
}

// 把下钻子级别（4h/1h）定位到的更深回撤真极值同步回写到轴②（进行腿终点、下一腿投影起点与硬失效判定），
// 消除「轴②表格按日线极值、下方细化按 4h/1h 真极值」的不一致。
function syncPullbackExtremeToCws(cws, structureLow, { structUp = true } = {}) {
  if (!cws || cws.extending || !cws.pullbackExtreme || !structureLow || !Number.isFinite(structureLow.price)) return false;
  const deeper = structUp ? structureLow.price < cws.pullbackExtreme.price : structureLow.price > cws.pullbackExtreme.price;
  if (!deeper) return false;
  cws.pullbackExtreme = {
    price: structureLow.price,
    type: structUp ? 'L' : 'H',
    timestamp: structureLow.timestamp,
    ...(structureLow.tf ? { tf: structureLow.tf } : {}),
  };
  const amp1 = Math.abs(cws.ext - cws.spanLast);
  const revDir = structUp ? 1 : -1;
  for (const st of cws.structures || []) {
    const live = (st.legs || []).find((l) => l.status === '⏳进行中' && l.from === cws.ext);
    if (!live) continue;
    live.to = structureLow.price;
    const next = (st.legs || []).find((l) => l.status === '未走');
    if (next) {
      next.from = structureLow.price;
      if ((st.id === 'connector-bx' || st.id === 'reverse-impulse-2') && amp1 > 0) {
        st.projection = (st.projection || []).map((p) => ({ ...p, price: structureLow.price + revDir * amp1 * p.mult }));
      }
    }
    if (st.tier1 === 0) {
      const breached = st.id === 'reverse-impulse-2'
        ? (structUp ? structureLow.price <= cws.spanLast : structureLow.price >= cws.spanLast)
        : st.id === 'connector-bx'
          ? (structUp ? structureLow.price < cws.spanLast : structureLow.price > cws.spanLast)
          : false;
      if (breached) {
        st.tier1 += 1;
        st.completionStatus = 'invalidated';
        st.verificationStatus = 'invalid';
      }
    }
  }
  return true;
}

// 编排：对进行中的高点回撤做子级别下钻 + 竞争形态 + 定级 + 联合形 + Z 投影，结果挂到 pullback.narrative
// 纯计算部分（split/rank/level/combo/zwave）离线可测；仅 drillPullback 触网（拆不出时才触发）。
async function enrichCurrentPullback(tree, ctx, fetchFn) {
  const ips = tree && tree.inProgressStruct;
  const pb = ips && ips.pullback;
  if (!ips || !pb || ips.structUp !== true) return null; // 仅"高点回撤"（confirmed low → 上冲 → 回撤下行）
  const { product, mainTf, finePivots, candles } = ctx;
  const swingExtreme = ips.swingExtreme;
  const trueLowMain = pb.to; // 主级别回撤末点（当前边缘）

  // 选子级别数据：若已有近期精细小级别分析结果，优先采用（替代粗糙 4h 下钻，防止冲突）
  const recentSub = ctx.recentSub || (ips && ips.pullbackRecentSub) || null;
  const iExt = finePivots.indexOf(swingExtreme);
  const mainSub = iExt >= 0 ? { tfKey: mainTf, candles, fine: finePivots.slice(iExt) } : null;
  const mainSplit = mainSub ? splitPullbackAtLow(mainSub.fine, true) : null;
  let sub = (mainSplit && mainSplit.completed.length >= MIN_POINTS[CORRECTIVE]) ? mainSub : null;
  let drilled = false;
  if (recentSub && Array.isArray(recentSub.candles) && recentSub.candles.length >= 2 && Array.isArray(recentSub.fine) && recentSub.fine.length >= 2) {
    sub = { tfKey: recentSub.tf, candles: recentSub.candles, fine: recentSub.fine };
    drilled = true;
  } else if (!sub) {
    const barSec = MAIN_BAR_SEC[mainTf] || 86400;
    const toTs = Number.isFinite(ctx.endTs)
      ? Math.max(trueLowMain.timestamp, ctx.endTs)
      : trueLowMain.timestamp + barSec;
    const window = { fromTs: swingExtreme.timestamp, toTs };
    const d = await drillPullback(product, mainTf, window, fetchFn, { refresh: ctx.refresh });
    if (d && d.fine.length >= 2) { sub = d; drilled = true; }
  }

  const narrative = {
    level: null,
    tf: mainTf,
    structureLine: (mainSplit && mainSplit.trueLow.price) || trueLowMain.price,
    structureLow: { price: (mainSplit ? mainSplit.trueLow : trueLowMain).price,
      timestamp: (mainSplit ? mainSplit.trueLow : trueLowMain).timestamp, tf: mainTf,
      ...(!mainSplit ? { fallback: '主级别边缘' } : {}) },
    subDegree: null,
    combinationReading: null,
    higherDegree: null,
    zwaveTargets: null,
  };
  let zInputs = null;

  if (sub) {
    const split = splitPullbackAtLow(sub.fine, true);
    if (split) {
      narrative.structureLine = split.trueLow.price;
      narrative.structureLow = { price: split.trueLow.price, timestamp: split.trueLow.timestamp, tf: sub.tfKey };
      const { patterns, comboCand, fiveWave } = analyzePullbackCompleted(split.completed, sub.candles);
      const mergedFiveWave = Array.isArray(fiveWave) ? fiveWave.slice() : [];
      if (recentSub && recentSub.verifiedFiveWave) {
        const vw = recentSub.verifiedFiveWave;
        const idx = mergedFiveWave.findIndex((x) => x.patternId === vw.patternId);
        if (idx >= 0) mergedFiveWave[idx] = { ...mergedFiveWave[idx], verified: vw.verified, verifyTf: vw.verifyTf };
        else mergedFiveWave.unshift(vw);
      }
      narrative.subDegree = { tf: sub.tfKey, drilled, rankedPatterns: patterns, fiveWavePatterns: mergedFiveWave };
      const combo = readCombination(comboCand, split.trueLow, split.bounceExtreme);
      if (combo) {
        narrative.combinationReading = { legs: combo.legs, xxRetracePct: combo.xxRetracePct };
        const wLeg = combo.legs.W;
        const wAmp = wLeg ? Math.abs(wLeg.from - wLeg.to) : null;
        zInputs = [wAmp, combo.yAmp, split.trueLow.price, split.bounceExtreme.price];
      }
      narrative.higherDegree = buildHigherDegreeReading({ split, patterns, combinationReading: narrative.combinationReading, fiveWave: mergedFiveWave });
    }
  }

  // 级别（书§3.3）：回撤深度按"高点 → 真低点（结构线）"度量，与前段上涨内部最大一次回撤比较
  const rallyStart = ips.rallyStart && finePivots.indexOf(ips.rallyStart) >= 0
    ? finePivots.indexOf(ips.rallyStart)
    : finePivots.findIndex((p, i) => i < iExt && p.type === 'L' && p.price === ips.invalidation);
  const rally = rallyStart >= 0 && iExt > rallyStart ? finePivots.slice(rallyStart, iExt + 1) : null;
  narrative.level = classifyPullbackDegree(rally || [swingExtreme], true, narrative.structureLine);
  if (!rally) narrative.level.rallyStart = ips.rallyStart
    ? { price: ips.rallyStart.price, timestamp: ips.rallyStart.timestamp } : null;
  if (Number.isFinite(narrative.level.upgradeLine)) narrative.upgradeLine = narrative.level.upgradeLine;
  if (zInputs) narrative.zwaveTargets = zwaveProjection(...zInputs, narrative.upgradeLine);

  // 身份、约束与去向取自轴②（pullback-anchored-to-axis2）；轴②极值与本回撤高点不是同一点时不硬套
  const cws = tree.currentWaveStructures;
  const sameSwing = cws && cws.ext === swingExtreme.price;
  if (sameSwing && narrative.structureLow) {
    syncPullbackExtremeToCws(cws, narrative.structureLow, { structUp: ips.structUp });
  }
  const hd = narrative.higherDegree;
  const roleData = sameSwing ? buildAxis2Roles(cws, {
    candles, aEnd: hd ? hd.aEnd : narrative.structureLow,
    internalForms: narrative.subDegree ? narrative.subDegree.rankedPatterns : null,
  }) : { roles: [], t4Alive: false };
  narrative.axis2Roles = roleData.roles;
  narrative.axis2T4Alive = roleData.t4Alive;
  narrative.completedReading = buildCompletedReading({
    hd, patterns: narrative.subDegree ? narrative.subDegree.rankedPatterns : null, roles: roleData.roles,
    fiveWave: narrative.subDegree ? narrative.subDegree.fiveWavePatterns : null,
    recentFiveWave: recentSub && recentSub.verifiedFiveWave ? recentSub.verifiedFiveWave : null,
  });
  narrative.axis2CharMismatch = !!(cws && ips.swingChar && cws.leg1Char && ips.swingChar !== cws.leg1Char);
  narrative.retraceLevels = retraceLevelsWithConfluence(pb.fibTargets, narrative.zwaveTargets);
  // 末段延伸：跌破结构线只否定"在此走完"，同一形态可继续走（已跌破时同样保留）
  narrative.extensionReading = hd && sub && narrative.subDegree ? buildExtensionReading(narrative.subDegree.rankedPatterns, sub.candles, {
    zt: narrative.zwaveTargets, fibTargets: pb.fibTargets, trigger: narrative.structureLine, state: hd.state,
  }) : null;

  // 止跌后的反弹确认线（rebound-start-confirmation）：只在 main() 传入 endTs 时取数，离线测试不触网
  narrative.reboundConfirmation = null;
  if (Number.isFinite(ctx.endTs)) {
    try { narrative.reboundConfirmation = await loadReboundConfirmation(ctx, swingExtreme, fetchFn); } catch (e) { narrative.reboundConfirmation = null; }
  }

  finalizePullbackAftermath(narrative, tree.pricePrecision);
  narrative.text = renderPullbackNarrative(narrative, tree.pricePrecision);
  pb.narrative = narrative;
  return narrative;
}

// 日线及以上按 UTC 日期；日内/下钻点保留时分，便于回到图上核对。
function formatPullbackDate(timestamp, tf = '1d') {
  if (!Number.isFinite(timestamp)) return '日期待定';
  const iso = new Date(timestamp * 1000).toISOString();
  return ['1d', '1w', '1m', '1y'].includes(tf) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

// 轴②各存活情景走完 ⏳ 腿之后的下一腿（去向一律取自轴②，不再读轴③身份研判）。
function axis2NextLegsCn(roles, n) {
  if (!Array.isArray(roles) || !roles.length) return '轴②暂无存活情景，去向待定';
  return roles.map((r) => `#${r.rank} ${r.label} → ${r.next.legName}${r.next.projection.length ? ` ${r.next.projection.map(n).join(' / ')}` : ''}`).join('；');
}

// 跌破升级线后的去向：前段上涨视为已走完（轴②转势 / 中继情景的共同前提），之后按轴②各情景的下一腿。
function pullbackAfterUpgrade(level, roles, n) {
  if (!Array.isArray(roles) || !roles.length) {
    return { basis: 'generic', lean: null, text: '前段上涨视为已走完；轴②暂无存活情景，去向待定' };
  }
  return { basis: 'axis2', lean: null, text: `前段上涨视为已走完（轴②各情景把它当作完整的首腿）；本回撤走完后：${axis2NextLegsCn(roles, n)}` };
}

// (z) 结局与跌破升级线后的去向（纯函数）。结局按升级线分叉：上方走完仍属前段上涨内部的子浪调整；
// 跌破（或已跌破）则前段走完、按轴②各情景的下一腿。
function pullbackAftermath(nr, n) {
  const lv = nr.level || {};
  const upgradeLine = nr.upgradeLine ?? lv.upgradeLine;
  const hasUpgrade = lv.exceeds != null && Number.isFinite(upgradeLine);
  const roles = nr.axis2Roles || [];
  const pbRoles = roles.filter((r) => !isContinuationRole(r));
  const afterUpgrade = hasUpgrade ? pullbackAfterUpgrade(lv, pbRoles, n) : null;
  const head = '两路 **(z) 浪走完即 ⏳(进行中)腿走完**';
  const ending = !hasUpgrade ? `${head}，之后按轴②：${axis2NextLegsCn(pbRoles, n)}。`
    : lv.exceeds === true ? `${head}。已跌破升级线 ${n(upgradeLine)}：${afterUpgrade.text}。`
    : `${head}：在升级线 ${n(upgradeLine)} 上方走完，仍属前段上涨内部的子浪调整、上冲延续；跌破升级线 ${n(upgradeLine)} 则${afterUpgrade.text}。`;
  return { afterUpgrade, ending };
}

// 数据层写入结局字段（afterUpgrade、zwaveTargets.*.aftermath）；渲染只读，避免重渲改写 JSON 与 narrative.text 不一致。
// 轴②身份变化后须重新调用。
function finalizePullbackAftermath(nr, pricePrecision) {
  if (!nr) return nr;
  const n = (v) => (Number.isFinite(v) ? formatPrice(v, pricePrecision) : v);
  const { afterUpgrade, ending } = pullbackAftermath(nr, n);
  if (afterUpgrade) nr.afterUpgrade = afterUpgrade;
  else delete nr.afterUpgrade;
  const zt = nr.zwaveTargets;
  if (zt && zt.breakPath) {
    zt.breakPath.aftermath = ending;
    zt.trianglePath.aftermath = ending;
  }
  return nr;
}

// 读法一（⏳(进行中)腿整体，随状态①未触及 / ②已触及 / ③已跌破 (a) 终点而变）。每段独立成行，末尾带空行。
// 即轴②该腿本身的形态，腿内部浪名一律低一级括号记号。
function renderHigherDegree(hd, n, dated, legNames = '') {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const L = [];
  const self = legNames ? `即轴② ${legNames} 本身的形态：` : '即轴②该进行中腿本身的形态：';
  const head = `**读法一（⏳(进行中)腿整体）**：${self}把 ${dated(hd.extreme)}→${dated(hd.aEnd)}（运行总量 **${n(hd.gross)}**）看作平台形的 (a) 浪或联合形的 (w) 浪（其内部见上），${n(hd.aEnd.price)} 之后的反弹看作 (b) 浪或 (x) 浪；反弹最高 **${dated(hd.bounce)}**，占 (a)/(w) 的 ${pct(hd.xPct)}。`;
  const line = `70% 线 **${n(hd.line70)}**（=${n(hd.aEnd.price)}+0.7×${n(hd.gross)}）：平台形的 (b) 浪须回撤 (a) 浪运行总量的 70% 以上（不满足一定不是平台形），联合形的 (x) 浪须回撤 (w) 浪运行总量的 70% 以上，二者是同一条线。`;
  L.push(`${head}${line}`);
  L.push('');

  const caps = `联合形上限 ${n(hd.comboCap)}（(x) 运行总量不超过 (w) 的 1.5 倍），平台形上限 ${n(hd.flatCap)}（(b) 运行总量须小于 (a) 的 2 倍）`;
  const cNote = `平台形的 (c) 浪视子类与 ${n(hd.aEnd.price)} 的关系各异：规则型可略低或略高但接近，扩散型须越过，顺势型到不了但须与 (a) 浪有价格重叠，所以守住 ${n(hd.aEnd.price)} 本身不构成回撤结束的证据；联合形 (y) 浪的下限本书（第 1~7 章）未给出，不下断言。`;
  const threeWave = '随后的 (c)/(y) 浪走成五浪是平台形、走成三波是联合形，走出前不断言二者之一；(b)/(x) 本身须是三波调整，越过 70% 线的这段若走成五浪则是推动浪、不是 (b)。';

  // 单锯齿 (b) 合法范围是 (a) 的 20%~100%：越过 70% 线仍可是单锯齿（深 (b)），与平台形 / 联合形的区别在 (a) 内部五浪还是三波
  const line20 = Number.isFinite(hd.line20) ? hd.line20 : hd.aEnd.price + 0.2 * hd.gross;
  const fiveNote = hd.fiveWaveA === false ? '；整段内部未拆出五浪类读法，单锯齿这条路目前缺少内部结构依据'
    : hd.fiveWaveA ? '；整段内部已拆出五浪类读法，见上方' : '';
  const zzDeep = `单锯齿（深 (b)，要求 (a) 为五浪类${fiveNote}）在最高未越过 ${n(hd.extreme.price)} 时仍合规；三者的区别在 (a) 内部：五浪为单锯齿，三波为平台形或联合形`;
  // 跌破 (a) 终点且 (b)/(x) 不足 70% 时剩下的读法：过 20% 线留单锯齿（须 (a) 五浪）与双锯齿；不到 20% 线则以 aEnd 为 (a) 终点的单锯齿不合规
  const onBreak = (touched20) => (touched20
    ? `只剩单锯齿（要求 (a) 浪为推动浪或引导楔形，即五浪类${fiveNote}）或双锯齿`
    : `(a) 在 ${n(hd.aEnd.price)} 结束的单锯齿也不合规（(b) 不足 (a) 的 20%，20% 线 ${n(line20)}），更可能是 (a) 或末段在延伸；只剩双锯齿`);

  if (hd.state === 'below') {
    const band = hd.xPct >= 0.3 && hd.xPct <= 0.7 ? '落在书中常见的 30%~70% 区间内' : '不在书中常见的 30%~70% 区间内';
    const touched20 = hd.touched20 != null ? hd.touched20 : hd.bounce.price >= line20;
    const line20Cn = `单锯齿 (b) 须回撤 (a) 的 20%～100%：20% 线 **${n(line20)}**，反弹${touched20 ? '已越过' : '尚未越过'}。`;
    L.push(`反弹尚差 **${n(hd.shortfall)}** 才到该线。${line20Cn}①冲破 ${n(hd.line70)}：⏳(进行中)腿可成**平台形（3-3-5）或双重横向整理（3-3-3）**，最高未越过 ${n(hd.extreme.price)} 为规则型；${zzDeep}。${threeWave}②没到 ${n(hd.line70)} 就跌破 ${n(hd.aEnd.price)}：(b)/(x) 不足 70%，平台形与联合形都被排除，${onBreak(touched20)} (w)-(x)-(y)（(x) 价格回撤 (w) 价格 ${pct(hd.xPct)}，${band}）。${cNote}`);
  } else if (hd.state === 'reached') {
    const kind = hd.subtype === 'regular'
      ? `最高 ${n(hd.bounce.price)} 未越过 ${n(hd.extreme.price)}，属规则型`
      : `最高 ${n(hd.bounce.price)} 已越过 ${n(hd.extreme.price)}，属扩散 / 顺势型（规则平台形与单锯齿 / 双锯齿已被排除）`;
    const cap = hd.invalid
      ? `；已达平台形上限 ${n(hd.flatCap)}（(b) 运行总量须小于 (a) 的 2 倍），读法一整体作废`
      : hd.comboExcluded ? `；已越过联合形上限 ${n(hd.comboCap)}，联合形被排除，平台形上限 ${n(hd.flatCap)}` : `；${caps}`;
    const zzReached = hd.subtype === 'regular' && !hd.invalid ? `${zzDeep}。` : '';
    L.push(`反弹已触及 70% 线，平台形 / 联合形门槛已开：${kind}${cap}。${zzReached}${hd.invalid ? '' : threeWave}${hd.invalid ? '' : cNote}${hd.cTargets.length ? '平台形 (c) 浪参考位见轴③「回撤目标位」。' : ''}`);
  } else {
    const touched = hd.touched70;
    const t20 = hd.touched20 != null ? hd.touched20 : hd.bounce.price >= line20;
    L.push(`价格已跌破此前的 (a)/(w) 终点 ${n(hd.aEnd.price)}，最新低 **${n(hd.newLow.price)}**（此前反弹最高 ${n(hd.bounce.price)}，${touched ? `曾触及` : '始终未触及'} 70% 线 ${n(hd.line70)}，${t20 ? '曾触及' : '未触及'} 20% 线 ${n(line20)}），按 (c)/(y) 浪进行中表述。${touched ? `平台形（(c) 浪此时已越过 (a) 终点）与联合形仍在候选内：(c)/(y) 走成五浪是平台形、走成三波是联合形，走出前不断言二者之一。` : `(b)/(x) 不足 70%，平台形与联合形已被排除，${onBreak(t20)} (w)-(x)-(y)（(x) 价格回撤 (w) 价格 ${pct(hd.xPct)}）。`}联合形 (y) 浪的下限本书（第 1~7 章）未给出，不下断言。`);
  }
  L.push('');

  if (!hd.invalid) {
    L.push(`**失效线（分级）**：越过 ${n(hd.regularCap)} 仅排除单锯齿 / 双锯齿 / 规则平台形，**不等于回撤结束**——届时以轴②为准：轴②改以新高为摆动极值重新研判（上冲在延伸）。备注：书中扩散 / 顺势平台形的 (b) 可越过 (a) 起点；越过 ${n(hd.comboCap)} 另排除联合形，越过 ${n(hd.flatCap)} 读法一整体作废。`);
    L.push('');
  }
  return L;
}

// 读法三（⏳(进行中)腿已在回撤真低点走完）。每段独立成行，末尾带空行。
function renderCompletedReading(cr, n, dated, legNames = '', hasCombo = false, hasExt = false) {
  const L = [];
  const nextNames = [...new Set(cr.nextLegs.map((x) => x.nextLeg))];
  const nextCn = nextNames.length ? ` ${nextNames.join(' / ')} ` : '下一腿';
  let head = `**读法三（⏳(进行中)腿已在 ${n(cr.legEnd.price)} 走完）**：把 ${dated(cr.extreme)}→${dated(cr.legEnd)}整段看作已走完的${legNames ? ` ${legNames}` : '进行中腿'}（内部即上面的${cr.forms.join(' / ')}），${n(cr.legEnd.price)} 之后的反弹（最高 ${n(cr.bounce.price)}）就是${nextCn}的开头；轴②表里下一腿的投影正是从 ${n(cr.legEnd.price)} 起量。`;
  const a = cr.zigzagA;
  if (a) {
    const [lo, hi] = a.typical;
    head += `若${a.legCn}为单锯齿，其 (a) 是单锯齿首段 ${n(a.from)}→${n(a.to)}，${a.to < a.from ? '跌' : '涨'} ${n(a.amp)}，是${a.refCn}的 ${a.value.toFixed(3)} 倍（常见 ${lo}～${hi} 倍${a.typicalPrices ? `，对应 (a) 终点 ${a.typicalPrices.map(n).join('～')}` : ''}，指引）。`;
  }
  if (cr.fiveWaveRisk) head += `若整段为五浪（单锯齿的 (a)，见上方「五浪类读法」），${legNames || '⏳(进行中)腿'}尚未走完，本读法不成立。`;
  L.push(head);
  L.push('');
  const beyond = [];
  if (nextNames.includes('浪③')) beyond.push('浪③ 须长于浪②，即须越过浪① 终点');
  if (nextNames.includes('c 腿')) beyond.push('c 腿通常越过 a 终点');
  const others = [hasExt ? '同一形态末段继续走（见下方「末段延伸」）' : '', `回到读法一${hasCombo ? ' / 读法二' : ''}`].filter(Boolean).join('，也可能');
  L.push(`**读法三的否定与区分**：跌破 **${n(cr.invalidation)}** 只否定"⏳(进行中)腿在 ${n(cr.invalidation)} 走完"，不否定形态本身：腿未完，可能是${others}；守住它只是本读法的必要条件，不是回撤已结束的证据。${nextNames.length ? nextNames.join(' / ') : '下一腿'}须为五浪驱动，而读法一的 (b)/(x) 须为三波：冲过 ${n(cr.line70)} 后两种读法都相容，要看这段反弹走成五浪还是三波；越过 ${n(cr.regularCap)} 则单锯齿 / 双锯齿 / 规则平台形读法被排除、本读法得到支持${beyond.length ? `（${beyond.join('；')}）` : ''}，但扩散 / 顺势平台形的 (b) 也可越过，仍以五浪 / 三波区分。`);
  L.push('');
  return L;
}

// 两条 70% 线：读法二 (xx) 对 (y) 浪 vs 读法一对 (a)/(w) 整段，基准不同须分别说明。
function renderTwoLines70(hd, n) {
  if (!hd || hd.lineXX == null || Math.abs(hd.lineXX - hd.line70) <= 1e-6) return [];
  const bh = hd.bounce.price;
  const passXX = bh >= hd.lineXX;
  const passAll = bh >= hd.line70;
  const where = passXX && !passAll ? `现在反弹最高 ${n(bh)} 介于二者之间：读法二的 (xx) 已过线、读法一尚未过线。`
    : !passXX && passAll ? `现在反弹最高 ${n(bh)} 已过读法一的线、尚未到读法二的 (xx) 线。`
    : passXX && passAll ? `现在反弹最高 ${n(bh)} 两条线都已越过。` : `现在反弹最高 ${n(bh)} 两条线都尚未触及。`;
  return [`**两条 70% 线的区别**：读法二里 (xx) 对 (y) 浪的 70% 线是 **${n(hd.lineXX)}**（基准是 (y) 浪运行总量）；读法一的 **${n(hd.line70)}** 基准是 (a)/(w) 运行总量。${where}`, ''];
}

// 身份对照表（轴②存活情景 → 本回撤是哪条腿、书中约束、现状对照、之后）。
function renderAxis2Roles(nr, n, { refs: showRefs = true } = {}) {
  const roles = nr.axis2Roles || [];
  const L = [];
  if (!roles.length) {
    L.push('**身份对照**：轴②暂无存活情景，身份待定。');
    L.push('');
    return L;
  }
  const fmt2 = (v) => (Math.round(v * 100) / 100).toString();
  const day = (ts) => formatPullbackDate(ts, nr.tf);
  L.push('**身份对照**（按轴②排名；常见倍数为指引，不计违规、不改排名）：');
  L.push('');
  L.push('| 排名 | 情景 | 本回撤 | 价格上限 | 时间（已走 / 上限 / 常见窗） | 形态 | 现状对照 | 之后 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const r of roles) {
    const price = !r.priceLimit ? '—'
      : r.priceLimit.touchAllowed ? `可到 ${n(r.priceLimit.price)}，不得越过` : `不得触及 ${n(r.priceLimit.price)}`;
    const t = r.time;
    const time = !t ? '—' : `已走 ${t.elapsedBars} 根 = ${r.refCn} ${t.refBars} 根的 ${fmt2(t.ratio)} 倍；上限 ${t.max} 倍${t.typical ? `；常见 ${t.typical.mults.join('～')} 倍（${day(t.typical.from)} ~ ${day(t.typical.to)}）` : ''}`;
    const now = [];
    if (r.aRatio) {
      const a = r.aRatio;
      const [lo, hi] = a.typical;
      const v = a.value;
      const down = a.to < a.from;
      const verdict = v < lo ? (down ? '现在跌得偏浅' : '现在涨得偏少') : v > hi ? (down ? '现在跌得偏深' : '现在涨得偏多') : '现在落在常见区间内';
      now.push(`读法一若为单锯齿：(a) ${n(a.from)}→${n(a.to)} ${down ? '跌' : '涨'} ${n(a.amp)}，是${r.refCn}（${n(a.refFrom)}→${n(a.refTo)}，${down ? '涨' : '跌'} ${n(a.refAmp)}）的 ${v.toFixed(3)} 倍；常见 ${lo}～${hi} 倍，对应 (a) 终点 ${a.typicalPrices.map(n).join('～')}，${verdict}（指引）`);
    }
    if (t && t.typical) {
      const [lo, hi] = t.typical.mults;
      now.push(t.ratio < lo ? '尚未进入常见时间窗' : t.ratio > hi ? '已超出常见时间窗' : '已在常见时间窗内');
    }
    if (r.forms.conflict) now.push(r.forms.conflict);
    const after = `${r.next.legName}${r.next.projection.length ? ` ${r.next.projection.map(n).join(' / ')}` : ''}`;
    L.push(`| ${r.rank} | ${r.label} | ${r.legCn} | ${price} | ${time} | ${r.forms.text} | ${now.join('；') || '—'} | ${after} |`);
  }
  L.push('');
  const refs = [...new Set(roles.flatMap((r) => r.refs))];
  const notes = [];
  if (showRefs && refs.length) notes.push(`约束出处：书 ${refs.join('、')}`); // md 默认不列，JSON axis2Roles[].refs 恒有
  if (nr.axis2T4Alive) notes.push('"5浪推动·⑤进行中"情景的 ⏳(进行中)腿是 ⑤ 本身，本回撤属"⑤内部或⑤后"，不列身份');
  if (nr.axis2CharMismatch) notes.push('轴③主选按另一口径判定上冲段性格，与本表排序可能不同');
  if (notes.length) { L.push(`> ${notes.join('；')}。`); L.push(''); }
  return L;
}

// 五浪类读法（pullback-internal-roles）：整段为推动浪 / 引导楔形时只能作单锯齿的 (a)——⏳腿未完，真低点后是 (b) 三波反弹，之后还有 (c)。
// 楔形附通道收窄比例与指引命中，只作注记。不写前提之外的读法（如新一轮下跌的第 1 浪），不改轴②排名。
function renderFiveWaveReading(fiveWave, nr, n, pd) {
  const lv = nr.level || {};
  const ext = lv.extreme ? lv.extreme.price : (fiveWave[0].points[0] || {}).price;
  const low = nr.structureLow ? nr.structureLow.price : (fiveWave[0].points[5] || {}).price;
  if (!Number.isFinite(ext) || !Number.isFinite(low)) return [];
  const line20 = low + 0.2 * (ext - low);
  const ordCn = ['首段', '第二段', '第三段', '第四段'];
  const items = fiveWave.map((p) => {
    const chain = p.points.map((pt) => pd(pt.price, pt.timestamp)).join(' → ');
    const notes = [];
    const d = p.diagonal;
    if (d) {
      if (Number.isFinite(d.narrowPct)) notes.push(`通道从 2 浪到 4 浪收窄 ${(d.narrowPct * 100).toFixed(1)}%`);
      const missed = (d.guidelines || []).filter((g) => g.pass === false).map((g) => g.desc.replace(/（.*$/, ''));
      const hit = (d.guidelines || []).filter((g) => g.pass === true).length;
      if ((d.guidelines || []).length) notes.push(`楔形指引命中 ${hit}/${d.guidelines.length}${missed.length ? `，未满足：${missed.join('；')}` : ''}`);
    }
    for (const b of p.beyondEnds || []) {
      const down = b.beyond.price < b.end.price;
      notes.push(`${ordCn[b.leg] || `第 ${b.leg + 1} 段`}内部${down ? '低点' : '高点'} ${n(b.beyond.price)} ${down ? '低于' : '高于'}该段终点 ${n(b.end.price)}，正统终点取 ${n(b.end.price)}`);
    }
    return `**${p.label}**（${chain}${notes.length ? `；${notes.join('；')}` : ''}）`;
  });
  return [
    `**五浪类读法（只作${PULLBACK_ROLE_CN['zigzag-a']}）**：${items.join('；或 ')}。若成立，⏳(进行中)腿还没走完：${n(low)} 之后是 (b) 三波反弹（须回撤 (a) 的 20%～100%，即 ${n(line20)}～${n(ext)}，不越过 ${n(ext)}），之后还有 (c)；楔形的收敛程度与指引只作参考，不据此淘汰。`,
    '',
  ];
}

// 轴②「进行腿细化」：身份对照 / 级别 / (a) 内部 / 结构线 / 读法一 / 读法二 / 两条 70% 线。
// md：报告内渲染（slim-wave-tree-report）——不列书页出处（verbose 除外）、导读指向轴③价位表；
// narrative.text（JSON）保持原样。
function renderPullbackLegDetail(nr, pricePrecision, { md = false, verbose = false } = {}) {
  if (!nr) return '';
  const n = (v) => (Number.isFinite(v) ? formatPrice(v, pricePrecision) : v);
  const L = [];
  const roles = nr.axis2Roles || [];
  const pbRoles = roles.filter((r) => !isContinuationRole(r));
  const legNames = [...new Set(pbRoles.map((r) => r.legCn))].join(' / ');
  const lv = nr.level || {};
  L.push('## 进行腿细化（⏳(进行中)腿的内部，低一级记号）');
  L.push('');
  L.push(`> 本节细化轴②表中自摆动极值${lv.extreme ? ` **${n(lv.extreme.price)}**` : ''} 起的 ⏳(进行中)腿${legNames ? `（${legNames}）` : ''}；腿内部浪名用低一级括号记号 (a)(b)(c)、(w)(x)(y)，更深一级只写形态与价链。目标位见轴③${md ? '价位表' : '「回撤目标位」'}。`);
  L.push('');
  L.push(...renderAxis2Roles(nr, n, { refs: !md || verbose }));

  const sd = nr.subDegree;
  const fiveWave = (sd && sd.fiveWavePatterns) || [];
  const forms = sd && sd.rankedPatterns && sd.rankedPatterns.length
    ? sd.rankedPatterns.map((p) => p.label).join(' 或 ')
    : '形态待明（进行中枢轴不足）';
  const fiveForms = fiveWave.map((p) => p.label).join(' 或 ');
  const tfNote = sd && sd.drilled ? `（下钻 ${sd.tf} 子级别）` : '';
  const dated = (p, tf = nr.tf) => `${n(p.price)}（${formatPullbackDate(p.timestamp, tf)}）`;
  const subTf = (sd && sd.tf) || nr.tf || '1d';
  const pd = (price, ts) => `${n(price)}${Number.isFinite(ts) ? ` @${formatPullbackDate(ts, subTf)}` : ''}`;
  const upgradeLine = nr.upgradeLine ?? lv.upgradeLine;
  const hasUpgrade = lv.exceeds != null && Number.isFinite(upgradeLine);
  let s1 = lv.extreme && nr.structureLow
    ? `**级别**：自高点 **${n(lv.extreme.price)}**（${formatPullbackDate(lv.extreme.timestamp, nr.tf)}）回撤至结构低点 **${n(nr.structureLow.price)}**（${formatPullbackDate(nr.structureLow.timestamp, nr.structureLow.tf)}${nr.structureLow.fallback ? '，主级别边缘' : ''}），幅 **${n(lv.depth)}**（${(lv.depthRatio * 100).toFixed(1)}%）`
    : Number.isFinite(lv.depth) ? `**级别**：自高点回撤 **${n(lv.depth)}**（${(lv.depthRatio * 100).toFixed(1)}%）` : '**级别**：自高点回撤';
  if (lv.maxInternal) {
    const m = lv.maxInternal;
    const rally = lv.rallyStart && lv.extreme ? `${dated(lv.rallyStart)}→${dated(lv.extreme)}` : '';
    s1 += `。前段上涨 ${rally} 内部最大一次回撤为 ${dated({ price: m.from, timestamp: m.fromTs })}→${dated({ price: m.to, timestamp: m.toTs })}，幅 ${n(m.depth)}，本次约为其 ${(lv.depth / m.depth * 100).toFixed(1)}%`;
  }
  if (lv.exceeds === true) {
    s1 += `，已超过前段上涨内部任何一次回撤${hasUpgrade ? `，已跌破升级线 ${n(upgradeLine)}（=${n(lv.extreme.price)}−${n(lv.maxInternal.depth)}）` : ''}：按书§3.3 可假设该段上涨已经结束——这正是轴②各情景把它当作完整首腿的前提${nr.axis2T4Alive ? '，并削弱"⑤进行中"情景里"⑤ 内部回撤"的分支' : ''}（仅作证据，不改轴②排名）`;
  } else if (lv.exceeds === false) s1 += '，未超过前段上涨内部最大一次回撤：仍可能只是该段上涨**内部的子浪调整**，上涨未必结束';
  else s1 += '，级别待定（前段上涨内部没有可比的回撤）';
  s1 += fiveWave.length
    ? `。摆动极值至回撤真低点这段${tfNote}按三段式调整较符合 **${forms}**；按五浪读较符合 **${fiveForms}**（只能作单锯齿的 (a)）。`
    : `。摆动极值至回撤真低点这段${tfNote}较符合 **${forms}**。`;
  L.push(s1);
  L.push('');

  const hd = nr.higherDegree || null;
  const done = hd ? nr.completedReading || null : null;
  if (hd) {
    L.push(`**续涨条件**：结构线 **${n(nr.structureLine)}**（回撤真低点）。守住它只说明回撤结构未坏；平台形的 (c) 浪可以在它上方结束，所以守住结构线不单独构成回撤结束的证据，是否到头见下方「读法一」${done ? '与「读法三」' : ''}。`);
  } else {
    L.push(`**续涨条件**：守住结构线 **${n(nr.structureLine)}** 上方，回撤结构未坏，仍有上攻动力。`);
  }
  L.push('');
  if (hasUpgrade && lv.exceeds === false) {
    L.push(`**级别升级线**：跌破 **${n(upgradeLine)}**（=${n(lv.extreme.price)}−${n(lv.maxInternal.depth)}），回撤幅度即超过前段上涨内部最大一次，按书§3.3 视为 ${n(lv.rallyStart.price)}→${n(lv.extreme.price)} 这段上涨已经走完——轴②各情景把它当作完整首腿的前提随之成立。`);
    L.push('');
  }

  // 这段内部：单锯齿/双锯齿/平台形只写形态名 + 拐点价链（再低一级，不用字母）；相同骨架合并只列一次。
  const cr = nr.combinationReading;
  const hasCombo = cr && cr.xxRetracePct != null;
  if (sd && sd.rankedPatterns && sd.rankedPatterns.length) {
    const chain = (p) => (p.points && p.points.length >= 2 ? p.points.map((pt) => pd(pt.price, pt.timestamp)).join(' → ') : '');
    const simpleList = sd.rankedPatterns.filter((p) => /单锯齿|双锯齿|平台形/.test(p.label)).slice(0, 3);
    if (simpleList.length) {
      const groups = new Map();
      for (const p of simpleList) {
        const key = (p.points || []).map((pt) => pt.price).join('>');
        if (!groups.has(key)) groups.set(key, { chain: chain(p), names: [], beyondEnds: p.beyondEnds || [], label: p.label });
        groups.get(key).names.push(p.label);
      }
      const desc = [...groups.values()].map((g) => `**${g.names.join(' / ')}**${g.chain ? `（${g.chain}）` : ''}`).join('；或 ');
      // 正统终点不是跨度极值时写出更极端的价，说明为何不取它（失败第五浪 / 截断）
      const ordCn = ['首段', '第二段', '第三段', '第四段'];
      const beyondNotes = [...groups.values()].flatMap((g) => g.beyondEnds.map((b) => {
        const counts = (g.label.match(/(\d)-(\d)-(\d)/) || []).slice(1).map(Number);
        const down = b.beyond.price < b.end.price;
        const why = counts[b.leg] === 5
          ? `该段第 5 浪未${down ? '跌破' : '升破'}第 3 浪${down ? '低点' : '高点'}（失败第五浪，书§3.15）`
          : `该段末浪未${down ? '跌破' : '升破'}此前${down ? '低点' : '高点'}（截断，书§4.7）`;
        return `${g.names[0].replace(/（.*$/, '')}${ordCn[b.leg] || `第 ${b.leg + 1} 段`}内部${down ? '低点' : '高点'} ${pd(b.beyond.price, b.beyond.timestamp)} ${down ? '低于' : '高于'}该段终点 ${n(b.end.price)}：${why}，正统终点仍取 ${n(b.end.price)}`;
      }));
      const beyondCn = beyondNotes.length ? `${beyondNotes.join('；')}。` : '';
      // 单锯齿与双锯齿同链合并时，说明二者只差首段内部
      const sameChainCn = [...groups.values()].some((g) => g.names.some((x) => /单锯齿/.test(x)) && g.names.some((x) => /双锯齿/.test(x)))
        ? '单锯齿与双锯齿是同一组拐点，区别在首段内部：单锯齿要求首段为五浪（推动浪或引导楔形），双锯齿要求 (w) 为三波。'
        : '';
      const span = lv.extreme && nr.structureLow ? `${n(lv.extreme.price)}→${n(nr.structureLow.price)} ` : '';
      const whose = [done ? '读法三把这段看作整条 ⏳(进行中)腿（已走完）' : '', '读法一把它看作 (a)/(w)', hasCombo ? '读法二另把它拆成 (w)(x)(y)' : ''].filter(Boolean).join('，');
      // 浪②/b 前提下的角色（pullback-internal-roles D2）：三段式可作整条腿、平台形 (a)、联合形 (w)，单锯齿另可作双锯齿 (w)
      const rolesCn = `三段式在本腿中可作${['whole', 'flat-a', 'combination-w'].map((k) => PULLBACK_ROLE_CN[k]).join(' / ')}，单锯齿另可作${PULLBACK_ROLE_CN['double-zigzag-w']}`;
      if (fiveWave.length) {
        L.push(hd
          ? `**${span}这段的内部（三段式调整类）**：${desc}。${rolesCn}。${sameChainCn}${beyondCn}${whose}。`
          : `**回撤内部（三段式调整类）**：${desc}。${rolesCn}；守住结构线 **${n(nr.structureLine)}** 只说明回撤结构未坏${hasCombo ? '；若为读法二（三重联合形）则回撤未完、后面还有 (z) 浪' : ''}。${sameChainCn}${beyondCn}`);
      } else {
        L.push(hd
          ? `**${span}这段的内部**：${desc}——均为三段式调整。${sameChainCn}${beyondCn}${whose}。`
          : `**回撤内部**：${desc}——均为三段式调整，走完即到头，守住结构线 **${n(nr.structureLine)}** 后按轴②各情景的下一腿${hasCombo ? '；若为读法二（三重联合形）则回撤未完、后面还有 (z) 浪' : ''}。${sameChainCn}${beyondCn}`);
      }
      L.push('');
    }
  }
  if (fiveWave.length) {
    L.push(...renderFiveWaveReading(fiveWave, nr, n, pd));
  }
  if (hd) {
    L.push(...renderHigherDegree(hd, n, (p) => `${n(p.price)}（${formatPullbackDate(p.timestamp, subTf)}）`, legNames));
  }
  if (hasCombo) {
    const key = { W: '(w)', X: '(x)', Y: '(y)' };
    const legStr = ['W', 'X', 'Y'].filter((k) => cr.legs[k]).map((k) => `${key[k]}(${pd(cr.legs[k].from, cr.legs[k].fromTs)}→${pd(cr.legs[k].to, cr.legs[k].toTs)})`).join('、');
    L.push(`**读法二（三重联合形）**：${legStr}；当前反弹 **(xx)** 已回撤 (y) 浪 **${(cr.xxRetracePct * 100).toFixed(0)}%**${cr.xxRetracePct >= 0.7 ? '（≥70% 门槛，看作连接浪）' : '（未达 70% 门槛）'}，之后还有 (z) 浪（目标见轴③）。`);
    L.push('');
  }
  L.push(...renderTwoLines70(hd, n));
  const ext = hd ? nr.extensionReading || null : null;
  if (done) L.push(...renderCompletedReading(done, n, (p) => `${n(p.price)}（${formatPullbackDate(p.timestamp, subTf)}）`, legNames, hasCombo, !!ext));
  if (ext) {
    const names = ext.forms.map((f) => f.label.replace(/（.*$/, '')).join(' / ');
    const lastCn = ext.forms.some((f) => f.wxy) ? '(c)/(y)' : '(c)';
    L.push(ext.state === 'broken'
      ? `**末段延伸（已跌破 ${n(hd.aEnd.price)}）**：⏳(进行中)腿仍可是同一个${names}，末段 ${lastCn} 走到 ${n(ext.trigger)} 或继续走、新低为终点；与读法一的 (c)/(y) 进行中并列。各形态的常见目标、指引线、规则失效价与时间上限见轴③「回撤目标位」。`
      : `**末段延伸（若跌破 ${n(ext.trigger)}）**：⏳(进行中)腿仍可是同一个${names}，末段 ${lastCn} 越过 ${n(ext.trigger)} 继续走、新低为终点，${n(ext.trigger)} 之后的反弹${hd.bounce ? `（最高 ${n(hd.bounce.price)}）` : ''}只是末段内部的反弹（如 (c) 的第 4 浪）。各形态的常见目标、指引线、规则失效价与时间上限见轴③「回撤目标位」。`);
    L.push('');
  }
  return L.join('\n');
}

// 轴③「末段延伸的目标与失效」：每种形态一行（常见目标 / 指引线 / 规则失效价 / 时间上限），末尾列轴②价格底线。
// 末段延伸的大白话目标：各形态未到的常见目标按离 trigger 由近到远排，相距 ≤1% 合并；取前两档 + 最早时间上限。
function extensionPlainTargets(ext) {
  if (!ext || !ext.forms || !ext.forms.length) return null;
  const down = ext.forms[0].points[1].price < ext.forms[0].points[0].price;
  const cands = ext.forms.flatMap((f) => (f.commons || []).filter((t) => !t.reached)
    .map((t) => ({ price: t.price, conf: !!(t.confluence && t.confluence.length), form: f.label })));
  cands.sort((x, y) => (down ? y.price - x.price : x.price - y.price));
  const groups = [];
  for (const c of cands) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(g.price - c.price) / Math.max(Math.abs(c.price), 1) <= 0.01) {
      g.forms.add(c.form); g.conf = g.conf || c.conf;
    } else groups.push({ price: c.price, forms: new Set([c.form]), conf: c.conf });
  }
  const first = [...ext.forms].sort((x, y) => x.time.until - y.time.until)[0];
  return { down, trigger: ext.trigger, broken: ext.state === 'broken', targets: groups.slice(0, 2), until: first.time.until, untilForm: first.label.replace(/（.*$/, '') };
}

// 轴③「进行中腿的条件目标」默认 md：先压成一两句（slim-wave-tree-report）；逐形态倍数 / 指引线 / 失效价在下方二级 <details> 折叠展示。
function renderPullbackTargetsPlain(nr, pricePrecision) {
  if (!nr) return '';
  const n = (v) => formatPrice(v, pricePrecision);
  const hd = nr.higherDegree;
  const parts = [];
  const et = hd ? extensionPlainTargets(nr.extensionReading) : null;
  const zt = nr.zwaveTargets;
  if (et && et.targets.length) {
    const [t1, t2] = et.targets;
    const tag = (t) => (t.conf || t.forms.size > 1 ? '（多种读法共振）' : '');
    const day = formatPullbackDate(et.until, (nr.subDegree && nr.subDegree.tf) || nr.tf);
    parts.push(`${et.broken ? `已${et.down ? '跌破' : '升破'} ${n(et.trigger)}` : `${et.down ? '跌破' : '升破'} ${n(et.trigger)} 时`}：目标先看 **${n(t1.price)}**${tag(t1)}${t2 ? `，再${et.down ? '下' : '上'}看 **${n(t2.price)}**${tag(t2)}` : ''}；时间上最早到期的是${et.untilForm}（${day}），到期仍未走完则该形态不成立。`);
  } else if (zt && zt.breakPath) {
    const m = zt.breakPath.main;
    parts.push(`跌破 ${n(zt.trigger)} 时：目标看 **${m.low === m.high ? n(m.low) : `${n(m.low)}–${n(m.high)}`}** 一带。`);
  }
  if (hd && hd.state === 'reached' && hd.cTargets && hd.cTargets.length) {
    parts.push(`若横着走（平台形），回落一段的参考位 ${hd.cTargets.map((t) => n(t.price)).join(' / ')}。`);
  }
  if (!parts.length) return '';
  return parts.join('');
}

// 止跌后反弹到哪算开始（rebound-start-confirmation）：默认先出价位 / 说明 / 现状与推动浪门槛，推算与规则折叠在二级 <details>；verbose 直接展开。
const REBOUND_LINE_CN = {
  finer: '最后一小段下跌里的最后一次小反弹被越过：最早的止跌信号',
  finalLeg: '最后一小段下跌结束，小级别反弹开始',
  degree: (rc, n) => `反弹超过下跌途中最大的一次反弹：${n(rc.high.price)} → ${n(rc.low.price)} 这一级下跌结束`,
  origin: (rc, n, leg, contCn = '') => (leg
    ? `整段回调结束（${leg} 走完${contCn ? `；${contCn} 情景证伪` : ''}）`
    : contCn ? `越过起点（${contCn} 情景证伪）` : '整段回调结束'),
};

function reboundSupportCn(nr) {
  const hd = nr && nr.higherDegree;
  const alive = hd && !hd.invalid && hd.state !== 'broken';
  return {
    five: alive && nr.completedReading ? '支持“已走完”' : '回调可能已经走完',
    three: alive ? '支持“横着走”' : '只是中途反抽',
  };
}

function renderReboundGateLines(rc, nr, n, tfCn) {
  const g = rc.gate;
  if (!g) return [];
  const sup = reboundSupportCn(nr);
  const L = [`**反弹能不能走成五浪**（${tfCn}）：`];
  const l2 = `**${n(g.l2.price)}**${g.l2.provisional ? '（暂定，还在往下走）' : ''}`;
  if (g.state === 'pending') {
    L.push(`- 守住 ${l2} 且冲破 **${n(g.h1.price)}** → 可能在走五浪，${sup.five}`);
    L.push(`- 没冲破 ${n(g.h1.price)} 就先跌破 ${n(g.l2.price)} → 反弹更像三波，${sup.three}`);
  } else if (g.state === 'third') {
    L.push(`- 已冲破 **${n(g.h1.price)}**：可能在走第 3 浪，目标 ${g.targets.map((t) => `**${n(t.price)}**`).join(' / ')}，${sup.five}`);
    L.push(`- 之后的回调不得跌回 ${n(g.h1.price)} 下方，跌回去更像三波（A-B-C），${sup.three}`);
  } else {
    L.push(`- 冲破 ${n(g.h1.price)} 后又跌回它下方：更像三波（A-B-C），${sup.three}`);
  }
  L.push(`- 跌破 **${n(rc.low.price)}** → 新低，以上全部从新低重算`);
  return L;
}

function renderSwingSubDegree(sub, pricePrecision) {
  if (!sub || !sub.from || !sub.to) return '';
  const n = (v) => formatPrice(v, pricePrecision);
  const dirCn = sub.structUp ? '从最低点反弹' : '从最高点回调';
  const fromDate = formatPullbackDate(sub.from.timestamp, sub.tf);
  const toDate = formatPullbackDate(sub.to.timestamp, sub.tf);
  const fmtCand = (c) => {
    const legs = [];
    for (let i = 0; i < c.points.length - 1; i += 1) {
      const lbl = (c.legLabels && c.legLabels[i]) || String(i + 1);
      const tail = sub.finalProvisional && i === c.points.length - 2 ? '⏳(进行中)' : '';
      legs.push(`(${lbl}) ${n(c.points[i].price)}→${n(c.points[i + 1].price)}${tail}`);
    }
    return `**${c.label}**（${legs.join(' ｜ ')}）`;
  };
  const verdictMap = {
    both: `**五浪与三波两种读法目前都合规**（不能单凭这段${sub.structUp ? '上冲' : '下跌'}定性转势或中继，需结合后续回撤与突破确认）`,
    driving: '**偏五浪（推动/楔形）**（支持潜在转势或更大一级首段，仍需后续回撤不破起点确认）',
    corrective: `**偏三波（调整形态）**（更偏中继${sub.structUp ? '反弹' : '回调'}，非独立新趋势）`,
    unclear: '**子级别也暂未拆出无违规结构**（样本或波段仍不足，形态待明）',
  };
  const L = [
    `## ${dirCn}的内部浪型（${n(sub.from.price)} → ${n(sub.to.price)}，下钻 ${sub.tf}）`,
    '',
    `> 主周期跨度较短拆不出子浪，自动下钻 **${sub.tf}** 拆解极值起步至今（${n(sub.from.price)} @ ${fromDate} → ${n(sub.to.price)} @ ${toDate}）；仅作子级别结构参考，不改变主周期排名。`,
    '',
    `结论：${verdictMap[sub.verdict] || verdictMap.unclear}。`,
  ];
  if (sub.driving && sub.driving.length) L.push(`- **按五浪（偏推动 / 潜在转势或首段）**：${sub.driving.map(fmtCand).join('；或 ')}`);
  if (sub.corrective && sub.corrective.length) L.push(`- **按三波（偏调整 / 中继${sub.structUp ? '反弹' : '回调'}）**：${sub.corrective.map(fmtCand).join('；或 ')}`);
  L.push('');
  return L.join('\n');
}

function renderReboundConfirmation(nr, pricePrecision, { verbose = false } = {}) {
  const rc = nr && nr.reboundConfirmation;
  if (!rc || !rc.lines || !rc.lines.length) return '';
  const n = (v) => formatPrice(v, pricePrecision);
  const day = (ts, tf) => formatPullbackDate(ts, tf || rc.tf);
  const allRoles = nr.axis2Roles || [];
  const pbRoles = allRoles.filter((r) => !isContinuationRole(r));
  const contRoles = allRoles.filter(isContinuationRole);
  const leg = [...new Set(pbRoles.map((r) => r.legCn))].join(' / ');
  const contCn = [...new Set(contRoles.map((r) => r.legCn))].join(' / ');
  const tfCn = `按 ${rc.tf} K 线${rc.finerTf ? `，最早信号一行按 ${rc.finerTf}` : ''}`;
  const L = [`### 止跌后反弹到哪算开始（低点 ${n(rc.low.price)} @ ${day(rc.low.timestamp)}，跌出新低就重算）`, ''];
  L.push('| 反弹到 | 说明什么 | 现状 |', '|---|---|---|');
  for (const l of rc.lines) {
    const cn = REBOUND_LINE_CN[l.key];
    const what = typeof cn === 'function' ? cn(rc, n, leg, contCn) : cn;
    const gap = rc.lastClose > 0 ? ((l.price - rc.lastClose) / rc.lastClose) * 100 : null;
    const st = l.crossed ? `已越过（${day(l.crossedAt, l.key === 'finer' ? rc.finerTf : rc.tf)}）` : `未到${gap != null && gap > 0 ? `（距现价 +${gap.toFixed(1)}%）` : ''}`;
    L.push(`| ${n(l.price)} | ${what} | ${st} |`);
  }
  L.push('');
  const gate = renderReboundGateLines(rc, nr, n, tfCn);
  if (gate.length) L.push(...gate, '');
  const D = ['**每条线的来历**：'];
  for (const l of rc.lines) {
    if (l.key === 'finer') D.push(`- ${n(l.price)}：${rc.finerTf} 上，末段下跌之内、低点之前的最后一个高点。越过它说明最后一小段的跌势停了，是最早、也最不可靠的信号。`);
    if (l.key === 'finalLeg') D.push(`- ${n(l.price)}：${rc.tf} 上低点之前的最后一个高点（${day(l.timestamp)}），即末段下跌的起点。末段若还在延伸，其内部反弹不能越过起点；越过即说明这一小段走完。`);
    if (l.key === 'degree') D.push(`- ${n(l.price)} = ${n(rc.low.price)} + ${n(l.bounce.depth)}，后者是下跌途中最大的一次反弹（${n(l.bounce.from)} → ${n(l.bounce.to)}）。书§3.3 的镜像：反弹超过下跌内部任何一次反弹，可假设这段下跌已经结束，反弹属于高一级。`);
    if (l.key === 'origin') D.push(`- ${n(l.price)}：整段回调的起点，越过即回调${leg ? `（${leg}）` : ''}结束、更大一级的走势在延续${contCn ? `（同时证伪 ${contCn} 情景）` : ''}。`);
  }
  D.push(`- 参考：0.236 回撤位 ${n(rc.fib236)}（= ${n(rc.low.price)} + 0.236 × ${n(priceDiff(rc.high.price, rc.low.price))}），只是比例位、没有结构含义，不进表。`);
  const g = rc.gate;
  if (g) {
    D.push('', '**五浪门槛的来历**：');
    D.push(`- 取低点之后最深的一次回调：① = ${n(rc.low.price)} → ${n(g.h1.price)}（${n(g.amp1)}），② = ${n(g.h1.price)} → ${n(g.l2.price)}（回撤 ① 的 ${Math.round(g.retrace2 * 100)}%）。取最深而不取第一次，是因为第一次回调常只是 ① 内部的小波动。`);
    D.push(`- 书面规则只要求浪② 不跌破浪① 起点 ${n(rc.low.price)}；这里用 ② 低点 ${n(g.l2.price)} 作门槛更严——跌破它不违规，但说明 ② 还在加深、五浪的读法变弱。`);
    D.push(`- 冲破 ① 高点并不能区分推动浪与锯齿形：锯齿形的 C 浪同样会越过 A 浪终点。真正区分要等后续：浪③ 不是最短的一浪，浪④ 不跌进浪① 区域（不跌回 ${n(g.h1.price)} 下方）。`);
    if (g.targets.length) D.push(`- 浪③ 目标 = ${n(g.l2.price)} + 1 / 1.618 × ${n(g.amp1)} = ${g.targets.map((t) => n(t.price)).join(' / ')}（推断）。`);
  }
  if (verbose) L.push(...D, '');
  else L.push(wrapDetails(g ? '展开每条线与五浪门槛的来历' : '展开每条线的来历', D.join('\n')), '');
  return L.join('\n');
}

// 轴②「进行腿细化」默认 md：先给一节大白话——这段回调走完了吗、三种可能、看哪几条线、时间窗。
// 身份对照表 / §3.3 级别 / 读法一二三 / 两条 70% 线 / 分级失效线在下方二级 <details> 折叠展示（verbose 直接展开）。
function renderPullbackPlain(nr, pricePrecision) {
  if (!nr) return '';
  const n = (v) => formatPrice(v, pricePrecision);
  const pct = (v) => `${Math.round(v * 100)}%`;
  const lv = nr.level || {};
  const roles = nr.axis2Roles || [];
  const pbRoles = roles.filter((r) => !isContinuationRole(r));
  const legNames = [...new Set(pbRoles.map((r) => r.legCn))].join(' / ');
  const hi = lv.extreme;
  const lo = nr.structureLow;
  const down = hi && lo ? hi.price > lo.price : true;
  const pb = down ? '回调' : '反弹';
  const L = [`## 这段${pb}走完了吗${hi && lo ? `（${n(hi.price)} → ${n(lo.price)}）` : ''}`, ''];
  const hd = nr.higherDegree;
  const done = hd ? nr.completedReading : null;
  const ext = hd ? nr.extensionReading : null;
  if (!hd) {
    const originCn = hi ? `（${down ? '站上' : '跌破'} **${n(hi.price)}** 才算${pb}走完）` : '';
    L.push(`守住目前${pb}${down ? '低点' : '高点'} **${n(nr.structureLine)}**：短线暂未创${down ? '新低' : '新高'}，仍有${down ? '止跌再攻' : '遇阻回落'}的可能${originCn}；${down ? '跌破' : '升破'}则${pb}还在继续。`, '');
  } else if (hd.invalid) {
    L.push(`反弹已收回这段回调的 2 倍以上，按“回调未完”的读法已不成立，以轴② 为准。`, '');
  } else {
    const next = done ? [...new Set(done.nextLegs.map((x) => x.nextLeg))].join(' / ') : '';
    const ways = [];
    if (hd.state === 'broken') {
      L.push(`已跌破此前低点 **${n(hd.aEnd.price)}**，最新低 **${n(hd.newLow.price)}**：回调还没走完，正在走最后一段（目标见轴③）。`, '');
    } else {
      L.push(hd.state === 'reached'
        ? `现在反弹最高到 **${n(hd.bounce.price)}**，已收回这段回调的 ${pct(hd.xPct)}，过了 70% 线 ${n(hd.line70)}。可能有这几种：`
        : `现在反弹最高到 **${n(hd.bounce.price)}**，收回了这段回调的 ${pct(hd.xPct)}。可能有这几种：`);
      // pullback-internal-roles：整段有五浪类读法时，"已走完"须提示可能只是第一段（单锯齿的 (a)），"横着走"并列单锯齿
      const fiveRisk = !!(done && done.fiveWaveRisk);
      const fiveVerTxt = done && done.fiveWaveVerified && done.fiveWaveTf
        ? `（${done.fiveWaveTf} 已验证 ${n(hd.extreme.price)}→${n(hd.aEnd.price)} 内部为五浪，单段五浪不能作为完整的${legNames || '回调'}，至多是单锯齿的 (a) 浪，回调大概率尚未走完。）`
        : (fiveRisk ? `但若 ${n(hd.extreme.price)}→${n(hd.aEnd.price)} 本身是五浪，它只是第一段，回调还没走完。` : '');
      if (done) ways.push(`**已走完**：${n(hd.aEnd.price)} 就是${legNames ? ` ${legNames} ` : '这段回调'}的低点，现在的反弹是${next ? ` ${next} ` : '下一腿'}的开头。${fiveVerTxt}`);
      const sideForms = `${hd.fiveWaveA && hd.subtype !== 'expanded' ? '单锯齿 / ' : ''}平台形 / 联合形`;
      ways.push(hd.state === 'reached'
        ? `**横着走**：现在只是中间的反弹，之后多半还要回落一段（${sideForms}，过了 70% 线后已成为可能）。`
        : `**横着走**：现在只是中间的反弹，之后还会再回落一段（${sideForms}）。`);
      if (ext) ways.push(`**还要新低**：跌破 ${n(hd.aEnd.price)}，回调继续往下（目标见轴③）。`);
      ways.forEach((w, i) => L.push(`${i + 1}. ${w}`));
      L.push('');
      const iDone = done ? 1 : 0;
      const iSide = iDone + 1;
      const iNew = ext ? iSide + 1 : 0;
      L.push('看这几条线：');
      if (done) L.push(`- 越过 **${n(hd.regularCap)}** → 支持 ${iDone}（还需这段反弹走成五浪）`);
      if (hd.state === 'below') {
        L.push(`- 冲过 **${n(hd.line70)}**（回调的 70%）但没过 ${n(hd.regularCap)} → ${iSide} 成为可能`);
        L.push(`- 没到 ${n(hd.line70)} 就跌破 **${n(hd.aEnd.price)}** → ${iNew ? `${iNew}，` : ''}回调还没走完`);
        if (Number.isFinite(hd.line20) && hd.touched20 === false) {
          L.push(`- 连 **${n(hd.line20)}**（回调的 20%）都没到就跌破 ${n(hd.aEnd.price)} → 这段下跌本身还在延伸，不只是最后一段`);
        }
      } else {
        L.push(`- 跌破 **${n(hd.aEnd.price)}** → ${iNew ? `${iNew}，` : ''}回调还没走完`);
      }
      L.push('');
    }
  }
  const times = roles.filter((r) => r.time && r.time.typical).map((r) => {
    const t = r.time;
    const [loM, hiM] = t.typical.mults;
    const state = t.ratio < loM ? '还没到' : t.ratio > hiM ? '已超出' : '正在窗口内';
    return `${r.legCn} 常见在 ${formatPullbackDate(t.typical.from, nr.tf)} ~ ${formatPullbackDate(t.typical.to, nr.tf)} 走完（${state}）`;
  });
  const noWin = pbRoles.filter((r) => !(r.time && r.time.typical)).map((r) => r.legCn);
  if (times.length) L.push(`时间：${times.join('；')}${noWin.length ? `；${[...new Set(noWin)].join(' / ')} 没有常见时间窗` : ''}。`, '');
  return L.join('\n');
}

function renderExtensionTargets(ext, n, day, roles = []) {
  if (!ext || !ext.forms || !ext.forms.length) return [];
  const conf = (x) => (x.confluence && x.confluence.length
    ? `（共振：${x.confluence.map((z) => `${z.label} ${z.low === z.high ? n(z.low) : `${n(z.low)}–${n(z.high)}`}`).join('、')}）` : '');
  const L = [];
  L.push(`**末段延伸的目标与失效**（${ext.state === 'broken' ? `已跌破，末段终点暂取 ${n(ext.trigger)}` : `跌破 ${n(ext.trigger)} 时`}；与 (z) 档位、回撤位相距 ≤1% 标共振；比率与上限取自对应形态的规则 / 指引）：`);
  L.push('');
  for (const f of ext.forms) {
    const name = f.label.replace(/（.*$/, '');
    const chain = `${f.points.slice(0, 3).map((p) => n(p.price)).join('→')}→…`;
    const legA = f.wxy ? '(w)' : '(a)';
    const legC = f.wxy ? '(y)' : '(c)';
    const parts = [];
    if (f.ratioNow != null && f.kind !== 'sideways') parts.push(`${legC} 现为 ${legA} 的 ${f.ratioNow.toFixed(3)} 倍`);
    if (f.usualMin) {
      const um = f.usualMin;
      const umConf = um.confluence.length ? `；共振：${um.confluence.map((z) => `${z.label} ${z.low === z.high ? n(z.low) : `${n(z.low)}–${n(z.high)}`}`).join('、')}` : '';
      parts.push(`${um.cn}（${n(um.price)}，${um.reached ? '已过' : '未到'}${umConf}）`);
    }
    if (f.commons.length) {
      const ahead = f.commons.filter((t) => !t.reached);
      const passed = f.commons.filter((t) => t.reached).map((t) => `${t.mult} 倍 ${n(t.price)}`);
      parts.push(ahead.length
        ? `常见目标 ${ahead.map((t) => `${t.mult} 倍 **${n(t.price)}**${conf(t)}`).join('、')}${passed.length ? `（${passed.join('、')} 已过）` : ''}`
        : `常见倍数均已到（${passed.join('、')} 已过）`);
    }
    if (f.guide) {
      const same = f.commons.find((t) => Math.abs(t.price - f.guide.price) < 1e-6);
      parts.push(`指引线${same ? `即 ${same.mult} 倍处 ${n(f.guide.price)}` : ` ${n(f.guide.price)}${conf(f.guide)}`}（越过则 ${f.guide.cn}）`);
    }
    if (f.limit) {
      // 失效价已在轴②价格底线之外时，实际先受底线约束
      const down = f.points[1].price < f.points[0].price;
      const floor = (roles || []).find((r) => r.priceLimit);
      const beyondFloor = floor && (down ? f.limit.price < floor.priceLimit.price : f.limit.price > floor.priceLimit.price);
      parts.push(`规则失效${f.limit.basis === 'gross-latest' ? '最晚' : ''} **${n(f.limit.price)}**${conf(f.limit)}（${f.limit.cn}${beyondFloor ? `；已在轴②底线 ${n(floor.priceLimit.price)} 之外，实际以底线为准` : ''}）`);
    }
    else if (f.noLimitCn) parts.push(f.noLimitCn);
    const t = f.time;
    parts.push(`时间上限 **${day(t.until)}**（${t.cn}；已走 ${Math.max(0, t.elapsedBars)} 根 / 上限 ${t.maxBars} 根）`);
    L.push(`- **${name}**（${chain}）：${parts.join('；')}。`);
  }
  const floors = (roles || []).filter((r) => r.priceLimit).map((r) => `${r.legCn}${r.priceLimit.touchAllowed ? '不得越过' : '不得触及'} ${n(r.priceLimit.price)}`);
  const first = [...ext.forms].sort((x, y) => x.time.until - y.time.until)[0];
  L.push('');
  L.push(`${floors.length ? `轴②底线：${floors.join('；')}。` : ''}时间上限最早到期的是${first.label.replace(/（.*$/, '')}（${day(first.time.until)}）：到期仍在创新低、未走完，该形态即不成立。`);
  L.push('');
  return L;
}

// 轴③「回撤目标位」：上冲段回撤位（含共振）/ 平台形 (c) 参考 / (z) 两条路 / 走完后去向（指向轴②各情景下一腿）。
// compact（slim-wave-tree-report）：轴③价位梯子已收回撤位与轴②下一腿，这里只留条件段落
// （平台形 (c)、(z) 两条路、读法三、末段延伸），无标题/导读/免责声明；无条件段落时返回空串。
function renderPullbackTargets(nr, pricePrecision, { compact = false } = {}) {
  if (!nr) return '';
  const n = (v) => (Number.isFinite(v) ? formatPrice(v, pricePrecision) : v);
  const L = [];
  const lv = nr.level || {};
  const roles = nr.axis2Roles || [];
  const upgradeLine = nr.upgradeLine ?? lv.upgradeLine;
  const hasUpgrade = lv.exceeds != null && Number.isFinite(upgradeLine);
  if (!compact) {
    L.push('## 回撤目标位（⏳(进行中)腿）');
    L.push('');
    L.push('> ⏳(进行中)腿在轴②各情景中的身份、约束与内部读法见轴②「进行腿细化」。');
    L.push('');
  }
  const rl = nr.retraceLevels || [];
  if (!compact && rl.length && lv.rallyStart && lv.extreme) {
    const items = rl.map((t) => `${t.mult} → **${n(t.price)}**${t.confluence.length ? `（共振：${t.confluence.map((z) => `${z.label} ${z.low === z.high ? n(z.low) : `${n(z.low)}–${n(z.high)}`}`).join('、')}）` : ''}`);
    L.push(`**回撤位**（对上冲段 ${n(lv.rallyStart.price)}→${n(lv.extreme.price)}；与 (z) 档位相距 ≤1% 标共振）：${items.join(' / ')}。`);
    L.push('');
  }
  const hd = nr.higherDegree;
  if (hd && hd.state === 'reached' && hd.cTargets.length) {
    const tag = hd.subtype === 'regular' ? '规则平台形' : '扩散平台形';
    L.push(`**平台形 (c) 浪参考**（读法一，${tag}，按 (a) 运行总量 ${n(hd.gross)} 自 (b) 终点往下量；暂取目前反弹高点 ${n(hd.bounce.price)} 为 (b) 终点，随反弹高点平移）：${hd.cTargets.map((t) => `${t.mult} 倍 → ${n(t.price)}`).join(' / ')}。联合形 (y) 浪不给目标。`);
    L.push('');
  }
  const nextCn = axis2NextLegsCn(roles, n);
  const { ending } = pullbackAftermath(nr, n);
  const zt = nr.zwaveTargets;
  if (zt && zt.breakPath) {
    const m = zt.breakPath.main;
    const mark = price => hasUpgrade && price < upgradeLine ? `（低于升级线 ${n(upgradeLine)}）` : '';
    const target = price => `${n(price)}${mark(price)}`;
    const band = m.low === m.high ? target(m.low) : `${target(m.low)}–${target(m.high)}`;
    const ext = zt.breakPath.extension.map((e) => target(e.price)).join(' / ');
    const xtr = zt.breakPath.extreme.map((e) => target(e.price)).join(' / ');
    const aboveList = m.aboveTrigger || [];
    const above = aboveList.map((e) => `${e.label}位 ${target(e.price)}`).join('、');
    // 等长位全在 trigger 之上时，破位路径的主目标只剩 0.236 破位档，不能再标"(z)=(w)=(y) 等长"
    const eqCn = { 'Z=W': '(z)=(w)', 'Z=Y': '(z)=(y)' };
    const mainCn = aboveList.length >= 2
      ? `主目标为破位档 **${n(m.breakFib0236)}**${mark(m.breakFib0236)}`
      : `主目标 **${band}** 一带（${aboveList.length ? eqCn[['Z=W', 'Z=Y'].find((l) => !aboveList.some((e) => e.label.startsWith(l)))] : '(z)=(w)=(y)'} 等长，含破位档 ${target(m.breakFib0236)}）`;
    L.push(`**(z) 浪两条路**（读法二）：①跌破 **${n(zt.trigger)}** 后，${mainCn}${ext ? `，延伸看 ${ext}` : ''}${xtr ? `，极端 ${xtr}` : ''}${above ? `（${above} 在 ${n(zt.trigger)} 之上：(z) 也可能不破位就在此完成）` : ''}；②走收缩三角横向收敛。${ending}`);
    L.push('');
  } else if (!compact) {
    L.push(`**走完之后**：按轴②——${nextCn}。`);
    L.push('');
  }
  const done = hd ? nr.completedReading : null;
  if (done) {
    L.push(`**若读法三成立**（⏳(进行中)腿已在 ${n(done.legEnd.price)} 走完）：下方不再有回撤目标，跌破 **${n(done.invalidation)}** 即否定"在此走完"（形态本身未必作废，见下方末段延伸）；上方按轴②——${nextCn}。`);
    L.push('');
  }
  const ext = hd ? nr.extensionReading : null;
  if (ext) L.push(...renderExtensionTargets(ext, n, (ts) => formatPullbackDate(ts, (nr.subDegree && nr.subDegree.tf) || nr.tf), roles));
  if (compact) return L.join('\n').trim();
  L.push('> 以上为概率性研判、非确定，不构成买卖建议；数字由本次 K 线计算。');
  return L.join('\n');
}

// 完整叙述（narrative.text 与单测用）：轴②进行腿细化 + 轴③回撤目标位。
function renderPullbackNarrative(nr, pricePrecision) {
  if (!nr) return '';
  return `${renderPullbackLegDetail(nr, pricePrecision)}\n${renderPullbackTargets(nr, pricePrecision)}`;
}

// ============================================================
// 6.6 现状研判（把历史浪型收敛成四问：当前浪型/趋势/目标/依据）
// ============================================================
//
// 内核（grilling 定稿）：
//   · 大级别趋势 = 顶层完成结构的 motive/corrective 推断（推动→新趋势确立；调整→修正完成、原趋势恢复）
//   · 当前浪角色 = 对进行中腿跑 legCharacter（五浪→"新势1浪"；三波→"修正A浪"）
//   · 失效点 = 顶层完成结构终点极值
//   · 目标 = 双情景：回撤(逆结构=反弹/转势) + 扩展(顺结构=延续)，各条带依据；主选=与大趋势一致的那套

// 当前反弹的「身份研判」（作者框架）：同一段反弹，身份不同→回撤参考不同→目标与之后走向不同。
//   · XX 连接段：回撤"上一子浪"的 0.2/0.382/0.618；之后 Z 浪续跌
//   · B 反弹：回撤"整段"的 0.5/0.618/0.7；之后 C 浪续跌
//   · 推动 3 浪：反弹内部为五浪→趋势转、无上方回撤上限
// 主次由反弹子浪性格定：五浪→推动3为主；三波→XX为主、B为备。
// 反弹之后的续跌浪（Y/Z/C）从反弹终点起算、按同向前浪的倍数量（书§7 Y 对 W、§4 C 对 A）：
//   · X（父级联合形）之后的 Y 比 W＝整段；XX 之后的 Z 比上一子浪；B 之后的 C 比 A＝整段。
// 反弹尚未走完时，终点暂取目前的反弹极值 swingExtremePrice（anchorProvisional）；反弹再延伸则目标随之平移。
// 未给反弹极值（或它没越过结构终点）时退回结构终点，仍标暂定。
// truncated：结构是衰竭5浪的驱动浪时，整段回撤按书§3.18.3 取 0 与 3（该浪最低到最高），不取 0 与 5。
function bounceHypotheses(structPoints, bounceChar, swingExtremePrice = null, { truncated = false } = {}) {
  if (!Array.isArray(structPoints) || structPoints.length < 2) return null;
  const start = structPoints[0];
  const term = structPoints[structPoints.length - 1];
  const prev = structPoints[structPoints.length - 2];
  const structDown = term.price < start.price;
  const s = structDown ? 1 : -1; // 反弹方向（逆结构）为正
  const contCn = structDown ? '下跌' : '上涨'; // 反弹走完后的续行浪顺结构方向
  const lastSub = Math.abs(term.price - prev.price);
  const whole = Math.abs(start.price - term.price);
  const retraceEnd = truncated && structPoints.length === 6 ? structPoints[3] : term;
  const retraceAmp = Math.abs(start.price - retraceEnd.price);
  const anchor = Number.isFinite(swingExtremePrice) && s * (swingExtremePrice - term.price) > 0 ? swingExtremePrice : term.price;
  const up = (ratios, ref) => ratios.map((r) => ({ ratio: r, price: term.price + s * r * ref })); // 反弹上方目标
  const retrace = (ratios) => ratios.map((r) => ({ ratio: r, price: retraceEnd.price + s * r * retraceAmp })); // 整段斐波回撤位
  const dn = (ratios, ref) => ratios.map((r) => ({ ratio: r, price: anchor - s * r * ref })); // 反弹走完后的续跌目标
  const res = {
    term: term.price, startPrice: start.price, prevPrice: prev.price, lastSub, whole, structDown, bounceChar,
    retraceTo: retraceEnd.price, retraceAmp, retraceBasis: retraceEnd === term ? '0-end' : '0-3',
    anchor, anchorProvisional: true,
    three: { targets: retrace([0.382, 0.5, 0.618]), note: '反弹内部若五浪→趋势转、上方无回撤上限（以整段回撤位作参考阻力）' },
    xx: { targets: up([0.2, 0.382, 0.618], lastSub), down: dn([0.618, 1.0, 1.618], lastSub), downRef: lastSub, downRefCn: '上一子浪', aftermath: `Z 浪${contCn}` },
    b: { targets: retrace([0.5, 0.618, 0.7]), down: dn([0.618, 1.0, 1.618], whole), downRef: whole, downRefCn: 'A 浪＝整段', aftermath: `C 浪${contCn}`, timing: '走完 C 通常耗时较长，时间上多半不够' },
    lean: bounceChar === 'driving' ? 'three' : 'xx',
  };
  // 反弹越过末腿起点：按末腿量回撤已 >100%（书双锯齿比率规则：x/xx 价格 <w/y 的 100%），X 不能再以末腿为 W，
  // 改按整段 W 度量（与联合形读法同口径）。
  if (s * (anchor - prev.price) > 0) {
    res.xx = {
      ...res.xx, ref: 'whole', refLastSubBroken: true,
      targets: retrace([0.2, 0.382, 0.618]),
      down: dn([0.618, 1.0, 1.618], whole), downRef: whole, downRefCn: 'W 浪＝整段',
      // 改按整段 W 度量即父级联合形的 X（书§7：X 之后的 Y 对比 W），续行浪是 Y 而非 XX 之后的 Z
      aftermath: `Y 浪${contCn}`,
    };
  }
  return res;
}

// 统一提取主选反弹/回调走完后的顺大势续行浪目标（如 Y/Z/C 浪）；线性出现 <=0 时整组切换为对数等比。
function resolveAftermathTargets(h) {
  if (!h || h.lean === 'three') return null;
  const k = h.lean === 'b' ? 'b' : 'xx';
  const branch = h[k];
  const arr = branch && branch.down;
  if (!Array.isArray(arr) || !arr.length) return null;
  const xxWhole = h.parentKey === 'combination' || (h.xx && h.xx.ref === 'whole');
  const refFrom = (k === 'b' || xxWhole) ? h.startPrice : h.prevPrice;
  const refTo = h.term;
  const pos = arr.filter((t) => t.price > 0);
  let targets;
  let log = false;
  if (pos.length === arr.length) {
    targets = arr.map((t) => ({ ratio: t.ratio, price: t.price, log: false }));
  } else if (h.anchor > 0 && refFrom > 0 && refTo > 0) {
    targets = arr.map((t) => ({ ratio: t.ratio, price: h.anchor * ((refTo / refFrom) ** t.ratio), log: true }));
    log = true;
  } else {
    targets = pos.map((t) => ({ ratio: t.ratio, price: t.price, log: false }));
  }
  if (!targets.length) return null;
  const waveLabel = branch.aftermath || `${k === 'b' ? 'C' : (xxWhole ? 'Y' : 'Z')} 浪${h.structDown ? '下跌' : '上涨'}`;
  return { key: k, waveLabel, anchor: h.anchor, targets, log };
}

// 整段回撤的取点（书§3.18.3）：起点 → 回撤终点，衰竭5浪时注明取 0–3。
function retraceLeg(h, n) {
  const to = h.retraceTo != null ? h.retraceTo : h.term;
  const amp = h.retraceAmp != null ? h.retraceAmp : h.whole;
  const note = h.retraceBasis === '0-3' ? '，5浪衰竭按 0–3 取点（书§3.18.3）' : '';
  return { from: h.startPrice, to, amp, note, text: `${n(h.startPrice)}→${n(to)}` };
}

// 近端触发线（Q7）：取反弹第一条腿（结构终点→反弹首个反向枢轴）的 0.382/0.5/0.618 回撤
function nearTermTrigger(termPivot, finePivots) {
  if (!termPivot || !Array.isArray(finePivots)) return null;
  const after = finePivots.filter((p) => p.index > termPivot.index);
  if (!after.length) return null;
  // 取反弹的极值（离终点最远的那个枢轴 = 反弹的摆动高/低），而非第一个小枢轴
  const hi = after.reduce((acc, p) => (p.price > acc.price ? p : acc), after[0]);
  const lo = after.reduce((acc, p) => (p.price < acc.price ? p : acc), after[0]);
  const swing = Math.abs(hi.price - termPivot.price) >= Math.abs(lo.price - termPivot.price) ? hi : lo;
  const amp = Math.abs(swing.price - termPivot.price);
  if (amp <= 0) return null;
  const s = swing.price > termPivot.price ? -1 : 1; // 回撤方向
  const levels = [0.382, 0.5, 0.618].map((r) => ({ ratio: r, price: swing.price + s * r * amp }));
  return { from: termPivot.price, to: swing.price, levels };
}

// 叙述化渲染（可读性 grilling 定稿：作者口吻，把参考浪/依据/之后走向揉进整句；
// 每种身份一句有因果的话，而非带括号的价格；主选就近标注，全精度数字）。
function renderBounceHypotheses(h, nearTerm, pricePrecision) {
  if (!h) return '';
  const n = (v) => formatPrice(v, pricePrecision);
  const px = (arr) => arr.filter((t) => t.price > 0).map((t) => n(t.price)).join(' / ');
  const main = (k) => (h.lean === k ? '（主选）' : '');
  const charCn = h.bounceChar === 'driving' ? '内部更像五浪（偏推动）'
    : h.bounceChar === 'corrective' ? '内部更像三波（偏调整）'
      : '内部结构还看不清';
  const leanCn = h.lean === 'three' ? '推动 3 浪' : h.lean === 'b' ? 'B 浪' : 'X 连接浪';
  const rl = retraceLeg(h, n);
  const xxWhole = h.parentKey === 'combination' || h.xx.ref === 'whole';
  const refLeg = xxWhole ? rl.text + rl.note : `${n(h.prevPrice)}→${n(h.term)}`;
  const wholeLeg = rl.text + rl.note;
  // 续跌浪从反弹终点起算；反弹未完，终点暂取目前反弹极值
  const extremeCn = h.structDown ? '反弹高点' : '回调低点';
  const shiftCn = h.structDown ? '上移' : '下移';
  const nextWave = (k, waveCn) => {
    const d = h[k];
    if (!d.down) return '';
    return `${waveCn}从${k === 'b' ? ' B' : ' X'} 终点起算（暂取目前${extremeCn} ${n(h.anchor)}，${k === 'b' ? 'B' : 'X'} 未走完则目标随之${shiftCn}），按 0.618/1/1.618 倍 ${d.downRefCn}（幅 ${n(d.downRef)}）看 ${px(d.down) || '（均已越过零价，无有效目标）'}`;
  };
  // 结构向上时当前段是回调：叙述用词整体镜像（数字已按 s 定向）
  const bounceCn = h.structDown ? '反弹' : '回调';
  const reachCn = h.structDown ? '涨到' : '跌到';
  const sideCn = h.structDown ? '上方' : '下方';
  const L = [];
  L.push(`眼下从 **${n(h.term)}** 起的这波${bounceCn}，身份还没定。按${bounceCn}${charCn}，**${leanCn}是主选**；三种可能各自的参考浪、目标、之后走向都不一样：`);
  L.push('');
  const xxBrokenNote = h.xx.refLastSubBroken && h.parentKey !== 'combination'
    ? `（${bounceCn}已越过末腿起点 ${n(h.prevPrice)}，按末腿量回撤会超过 100%，所以改按整段 W 度量）` : '';
  L.push(`- **若是 X 连接浪**${main('xx')}：它是对${xxWhole ? 'W 浪整体' : '上一子浪'}（${refLeg}，幅 ${n(xxWhole ? rl.amp : h.lastSub)}）的${bounceCn}${xxBrokenNote}，通常吃掉该段的 0.2–0.618，也就是 **${px(h.xx.targets)}**；X 可以是任意一种调整形态，但幅度有界：双锯齿的 x 须小于 W 的 100%，联合形的 x 须回撤 W 运行总量的 70% 以上、且不超过 1.5 倍；走完之后是 **${h.xx.aftermath}**——${nextWave('xx', h.xx.aftermath.slice(0, 3))}。`);
  L.push(`- **若是 B ${bounceCn}**${main('b')}：针对的是整段（${wholeLeg}，幅 ${n(rl.amp)}），需要${reachCn} 0.5/0.618/0.7 一线、即 **${px(h.b.targets)}**，之后是 **${h.b.aftermath}**——${nextWave('b', 'C 浪')}；只是${h.b.timing}。`);
  L.push(`- **若直接是推动 3 浪（转势）**${main('three')}：那${sideCn} ${px(h.three.targets)} 一线只作参考${h.structDown ? '阻力' : '支撑'}，前提是${bounceCn}内部得走成五浪；果真如此，趋势就此${h.structDown ? '翻多' : '翻空'}、${sideCn}不再设回撤${h.structDown ? '上限' : '下限'}。`);
  if (nearTerm) {
    const lv = nearTerm.levels;
    L.push('');
    const holdCn = h.structDown ? `须站上 **${n(lv[0].price)}** 才算真正好转，否则回落` : `须压在 **${n(lv[0].price)}** 之下才算继续走弱，否则反抽`;
    L.push(`近端看：这波${bounceCn}取 ${n(nearTerm.from)}→${n(nearTerm.to)} 这条腿，${holdCn} **${n(lv[2].price)}**（中间 ${n(lv[1].price)} 是分水岭）。`);
  }
  return L.join('\n');
}

// ============================================================
// 6.7 多级别结论（父级大结构 + 当前段内部细化）：否定法派生、候选排名
// ============================================================
//
// 把「已走完的大跌 + 现在的反弹」放进一个更大的父级大浪型：
//   · 父级候选由「大跌性质(调整/推动) + 反弹性质(3波/5浪)」的硬闸门筛出，回撤深度做软信号排名；
//   · 被硬规则淘汰者照样列出并注明原因（否定法的价值＝看到什么被排除、为什么）。
// 再往下钻一层：当前段(X)内部最像什么形态、当前处于哪条腿（主选/次选，含分水岭）。

/**
 * 将 deriveParentDegree 的主选身份回写至 tree.assessment.bounceHyp，供主建树与近期小级别回填重算复用。
 */
function applyParentDegreeToAssessment(tree) {
  const parent = deriveParentDegree(tree);
  if (parent && parent.primary && tree.assessment && tree.assessment.bounceHyp) {
    const h = tree.assessment.bounceHyp;
    h.lean = parent.primary.key === 'combination' ? 'xx' : parent.primary.key === 'impulse' ? 'three' : 'b';
    h.parentKey = parent.primary.key;
    if (parent.primary.key === 'combination') {
      const dir = h.structDown ? 1 : -1;
      const leg = retraceLeg(h, (v) => v);
      h.xx = {
        ...h.xx,
        targets: [0.2, 0.382, 0.618].map((ratio) => ({ ratio, price: leg.to + dir * ratio * leg.amp })),
        down: [0.618, 1, 1.618].map((ratio) => ({ ratio, price: h.anchor - dir * ratio * h.whole })),
        downRef: h.whole,
        downRefCn: 'W 浪＝整段',
        aftermath: 'Y 浪' + (h.structDown ? '下跌' : '上涨'),
      };
    }
  }
  return parent;
}

/**
 * 父级大结构派生（否定法）：返回幸存/淘汰候选，幸存者按回撤吻合度排名。
 * patternId 可换成备选形态，只替换大跌形态这一项硬闸门（反弹实测、回撤、验证状态仍取主选上下文）。
 */
function deriveParentDegree(tree, { patternId } = {}) {
  const p = tree && tree.primary;
  const ips = tree && tree.inProgressStruct;
  if (!p || !ips || !ips.swingExtreme) return null;
  const dropMotive = p.klass === DRIVING;
  const bounceMotive = ips.swingChar === 'driving';
  const dropPending=p.score.verificationStatus !== 'verified';
  const bouncePending=!ips.upTree || !ips.upTree.primary || ips.upTree.primary.score.verificationStatus !== 'verified';
  const pid = patternId || p.patternId;
  const dropStart = p.points[0];
  const dropEnd = p.points[p.points.length - 1];
  const dropAmp = Math.abs(dropStart.price - dropEnd.price);
  const bh = tree.assessment && tree.assessment.bounceHyp;
  // 书§3.18.3：反弹对整段的回撤比按回撤取点量（衰竭5浪取 0–3）
  const rl = bh ? retraceLeg(bh, (v) => v) : { to: dropEnd.price, amp: dropAmp };
  const retrace = rl.amp > 0 ? Math.abs(ips.swingExtreme.price - rl.to) / rl.amp : 0;
  const inval = dropEnd.price;
  const tgt = (arr) => (arr ? arr.filter((t) => t.price > 0).map((t) => t.price) : []);
  // targetsFull：保留每档回撤比（原 targets 只留价格、供既有 JSON 消费者兼容）。
  const tgtR = (arr) => (arr ? arr.filter((t) => t.price > 0).map((t) => ({ ratio: t.ratio, price: t.price })) : []);
  // 参考腿：投影目标是这条腿的斐波回撤位。X 连接浪量的是「大跌最后一条子腿」(修正前一子结构)，
  // B 浪/转势量的是「整段大跌」。把端点+幅度摆进报告，读者可自行验算 目标=终点+比×幅。
  const wholeLeg = bh ? { cn: '整段大跌' + rl.note, from: bh.startPrice, to: rl.to, amp: rl.amp } : null;
  const lastLeg = bh ? { cn: '大跌末腿', from: bh.prevPrice, to: bh.term, amp: bh.lastSub } : null;

  const cands = [
    {
      key: 'combination', parentCn: '更大的联合调整（w-x-y）', dropLabel: 'W', curLabel: 'X 连接浪',
      hardOk: roleAllows(ROLE_SIMPLE_NON_TRIANGLE,pid), elimReason: !roleAllows(ROLE_SIMPLE_NON_TRIANGLE,pid) ? '联合W须为非三角形简单调整；当前采用结构不满足' : null,
      band: [0, 0.5], targets: bh ? tgt(bh.xx.targets) : [], targetsFull: bh ? tgtR(bh.xx.targets) : [], refLeg: wholeLeg,
      basis: 'X 连接浪通常浅、可为任意调整形态，与当前浅反弹吻合',
    },
    {
      key: 'flat', parentCn: '更大的平台型调整（a-b-c）', dropLabel: 'A', curLabel: 'B 浪',
      hardOk: roleAllows(ROLE_NON_TRIANGLE,pid), elimReason: !roleAllows(ROLE_NON_TRIANGLE,pid) ? '平台A须为非三角形调整；当前采用结构不满足' : null,
      band: [0.5, 1.05], targets: bh ? tgt(bh.b.targets) : [], targetsFull: bh ? tgtR(bh.b.targets) : [], refLeg: wholeLeg,
      basis: '规则平台 B 浪须回撤 A 的约 90%+；当前回撤浅，按比例偏弱',
    },
    {
      key: 'zigzag', parentCn: '更大的之字型调整（a-b-c）', dropLabel: 'A', curLabel: 'B 浪',
      hardOk: roleAllows(ROLE_IMPULSE_LEADING,pid), elimReason: !roleAllows(ROLE_IMPULSE_LEADING,pid) ? '单锯齿A须为推动或引导楔形；当前采用结构不满足' : null,
      band: [0.5, 0.79], targets: bh ? tgt(bh.b.targets) : [], targetsFull: bh ? tgtR(bh.b.targets) : [], refLeg: wholeLeg,
      basis: '之字的 A 浪须为推动',
    },
    {
      key: 'impulse', parentCn: '新的推动浪（转势）', dropLabel: '（前置熊市调整）', curLabel: '1/3 浪',
      hardOk: bounceMotive, elimReason: !bounceMotive ? (ips.swingChar === 'corrective' ? '反弹内部须为 5 浪，而实测 3 波' : '反弹内部须为 5 浪，当前结构待明') : null,
      // 新推动的 1 浪对前一段调整的回撤比没有书面下限，带宽不设门槛；结构证据（五浪）才是判据。
      band: [0, 99], targets: bh ? tgt(bh.three.targets) : [], targetsFull: bh ? tgtR(bh.three.targets) : [],
      refLeg: wholeLeg ? { ...wholeLeg, cn: '整段(作阻力参考)' } : null,
      basis: bounceMotive ? '反弹内部已走成五浪，符合新推动浪的 1 浪（子浪待验证）' : '反弹内部须走成五浪方成立',
    },
  ];

  // X 连接浪 / B 浪本身是调整浪：反弹若已走成干净五浪，它只能是 X/B 的第一段（a 浪），
  // 读法仍然成立但要多假设"尚未走完"，排在把五浪直接读成 1 浪的推动读法之后。
  const BOUNCE_FIVE_PENALTY = 0.5;
  if (bounceMotive) {
    cands.filter((c) => c.key !== 'impulse' && c.hardOk).forEach((c) => {
      c.basis += '；但反弹内部已走成五浪，只能是' + c.curLabel + '的第一段，' + c.curLabel + '尚未走完';
    });
  }
  const scoreOf = (c) => {
    if (!c.hardOk) return Infinity;
    const [lo, hi] = c.band;
    const structural = bounceMotive && c.key !== 'impulse' ? BOUNCE_FIVE_PENALTY : 0;
    if (retrace >= lo && retrace <= hi) {
      const center = (lo + Math.min(hi, 1.05)) / 2;
      return structural + Math.abs(retrace - center); // 命中带内，越靠中心越好
    }
    return structural + 10 + Math.min(Math.abs(retrace - lo), Math.abs(retrace - hi)); // 带外罚分
  };
  cands.forEach(c => {
    if ((c.key === 'impulse' ? bouncePending : dropPending)) {
      c.verificationStatus=c.hardOk?'pending':'invalid';
    } else c.verificationStatus=c.hardOk?'verified':'invalid';
    c.score=scoreOf(c);
  });
  const survivors = cands.filter((c) => c.hardOk).sort((a, b) => a.score - b.score);
  const eliminated = cands.filter((c) => !c.hardOk);
  survivors.forEach((c, i) => { c.rank = i === 0 ? 'primary' : 'alt'; c.rankNo = i; });
  eliminated.forEach((c) => { c.rank = 'eliminated'; });
  return {
    retrace, invalidation: inval,
    dropStart: dropStart.price, dropEnd: dropEnd.price,
    survivors, eliminated, primary: survivors[0] || null, all: [...survivors, ...eliminated],
  };
}

/**
 * 当前段(X)内部细化：内部最像什么形态、当前处于哪条腿（主选/次选，含分水岭）。用日线枢轴。
 */
function deriveCurrentInternal(tree, parentCurLabel, tfLabel, pricePrecision) {
  const ips=tree && tree.inProgressStruct;
  if(!ips || !ips.swingExtreme) return null;
  const actual=ips.upTree && ips.upTree.primary;
  const tf=tfLabel||'本周期',cur=parentCurLabel||'当前段';
  const legs=actual?candidateLegs(actual).map((l,i)=>({...l,dirCn:actual.points[i+1].price>=actual.points[i].price?'上涨':'下跌',current:!!actual.points[i+1].provisional})):[];
  if(ips.pullback) legs.push({name:'未定回撤',dirCn:ips.structUp?'下跌':'上涨',from:ips.swingExtreme.price,to:ips.pullback.to.price,status:'进行中',current:true});
  const now=ips.pullback?ips.pullback.to:ips.swingExtreme;
  const current=legs.find(l=>l.current);
  return {refPatCn:actual?plainLabel(actual.patternId):'结构待识别',patternId:actual && actual.patternId,verificationStatus:actual?actual.score.verificationStatus:'pending',tf,cur,structUp:ips.structUp,
    startPrice:ips.invalidation,ext:ips.swingExtreme.price,now:now.price,hasPb:!!ips.pullback,legs,currentLegName:current?current.name:null,
    altLabelNote:'标签来自当前采用的局部结构；回撤角色须另行验证',confirmWord:ips.structUp?'重上':'跌破',invalWord:ips.structUp?'跌破':'升破',
    confirm:ips.swingExtreme.price,invalidation:ips.invalidation,structHint:actual?cur+'局部候选：'+plainLabel(actual.patternId)+'（子浪与完成仍须验证）':'当前局部结构待识别'};
}

/**
 * 轴①子块：整段（大跌+反弹）在更大结构里的角色（父级候选排名）。
 * consolidate-report-by-theme §3.1：只讲"扮演什么角色"，不重列大跌形态本身；
 * 目标价/参考腿改指向轴③（避免与 bounceHyp 的目标梯度重复）。
 */
function renderParentRole(tree, pricePrecision, background, topLevel, { verbose = false } = {}) {
  const pd = deriveParentDegree(tree);
  if (!pd || !pd.primary) return '';
  const L = [];
  L.push('## 在更大结构里的角色（父级候选，按吻合排序）');
  L.push('');
  L.push(`> 把「已走完的大跌 + 现在的反弹」放进更大的父级浪型——「否定法」派生：硬规则淘汰、软信号排名。反弹最高已回撤大跌的 **${(pd.retrace * 100).toFixed(0)}%**（浅→偏 X 连接、深→偏 B、超越前高→偏转势）。目标价与失效点见轴③。`);
  L.push('');
  L.push('| 排名 | 父级大浪型 | 大跌= | 现在= | 依据 |');
  L.push('|---|---|---|---|---|');
  pd.survivors.forEach((c, i) => {
    const tag = i === 0 ? '⏳ 暂定主选（未经大级别数浪验证）' : `次选${i}`;
    L.push(`| ${tag} | ${c.parentCn} | ${c.dropLabel} | ${c.curLabel} | ${c.basis} |`);
  });
  pd.eliminated.forEach((c) => {
    L.push(`| ❌ 淘汰 | ${c.parentCn} | ${c.dropLabel} | ${c.curLabel} | ${c.elimReason} |`);
  });
  // 顶层读法逐条佐证与"展示 N 级前段证据"属推算过程，只在 --verbose 下输出
  if (verbose && topLevel) {
    L.push('');
    for (const c of pd.all) L.push(`- ${c.parentCn}，顶层：${require('./top-level-readings').parentEvidence(topLevel, c.key)}`);
  }
  if (verbose && background && background.status === 'ok') L.push('', backgroundSummary(background, pricePrecision));
  L.push('');
  return L.join('\n');
}

/**
 * 轴②子块：当前段内部细化的一句导读（D2 标签统一）。
 * consolidate-report-by-theme §4.2/§4.3：不再重列 a/b/c 全部逐腿（已被轴②权威表覆盖），
 * 只给一句"当前在哪条内部腿"+ 分水岭；父级=联合调整时改用 w/x/y，并标注级别归属。
 */
function renderCurrentInternalNote(tree, tfLabel, pricePrecision, meta = null) {
  const pd = deriveParentDegree(tree);
  if (!pd || !pd.primary) return '';
  const P = pd.primary;
  const ci = deriveCurrentInternal(tree, P.curLabel, tfLabel, pricePrecision);
  if (!ci || !ci.currentLegName) return '';
  const n = (v) => formatPrice(v, pricePrecision == null ? tree.pricePrecision : pricePrecision);
  const dispName = nm => nm;
  const cur = ci.legs.find((l) => l.current);
  const L = [];
  L.push('## 上表内部细化导读');
  L.push('');
  const pbTo = tree.inProgressStruct && tree.inProgressStruct.pullback && tree.inProgressStruct.pullback.to;
  // 与轴②表同口径：未定回撤腿的终点写回撤极值，最后一个枢轴（若不同）另标
  const legEnd = cur && cur.name === '未定回撤' ? currentLegEndCn(tree.currentWaveStructures, meta, n, tree.inProgressStruct) : null;
  const toCn = legEnd ? legEnd.labelWithPrice + (legEnd.lastCn ? `，${legEnd.lastCn}` : '')
    : cur && cur.name === '未定回撤' && pbTo ? lastPivotCn(pbTo, meta, n(cur.to)) : n(cur && cur.to);
  const posTxt = (cur && cur.from != null) ? `（${n(cur.from)} → ${toCn}，${cur.status}）` : '（进行中）';
  L.push(`若把 **${P.curLabel}** 再细分一层（${tfLabel || '本周期'}），当前处于其 **${dispName(ci.currentLegName)} 腿**${posTxt}。`);
  L.push(`局部候选：${ci.refPatCn}；标签与 JSON 使用同一结构证据。`);
  L.push(`分水岭：${ci.confirmWord} **${n(ci.confirm)}** 提示可能转折，仍需结构确认；${ci.invalWord} **${n(ci.invalidation)}** 则整套作废（与失效点同源，详见简报/轴③）。`);
  L.push('');
  return L.join('\n');
}

// 多级别结论序列化（JSON：parentDegree + currentInternal）
function serializeMultiDegree(tree, tfLabel) {
  const pd = deriveParentDegree(tree);
  if (!pd || !pd.primary) return null;
  const ci = deriveCurrentInternal(tree, pd.primary.curLabel, tfLabel);
  const candJson = (c) => ({
    parent: c.parentCn, dropLabel: c.dropLabel, currentLabel: c.curLabel,
    verificationStatus:c.verificationStatus,
    rank: c.rank, targets: c.targets, targetsFull: c.targetsFull || undefined, refLeg: c.refLeg || undefined,
    basis: c.basis, elimReason: c.elimReason || undefined,
  });
  return {
    invalidation: pd.invalidation, retrace: pd.retrace,
    dropRange: [pd.dropStart, pd.dropEnd],
    parentCandidates: pd.all.map(candJson),
    currentInternal: ci ? {
      refPattern: ci.refPatCn, patternId:ci.patternId, verificationStatus:ci.verificationStatus, currentLeg: ci.currentLegName,
      startPrice: ci.startPrice, ext: ci.ext, now: ci.now,
      legs: ci.legs.map((l) => ({ name: l.name, dir: l.dirCn, from: l.from, to: l.to, status: l.status, current: !!l.current, refs: l.refs, targets: l.targets })),
      altLabelNote: ci.altLabelNote, confirm: ci.confirm, invalidation: ci.invalidation,
    } : null,
  };
}

// ============================================================
// 6.8 排名数法（rank-competing-wave-counts §4）：把「结论」升级为多套完整数法排名
// ============================================================
//
// 与「父级候选」（deriveParentDegree，回答「大跌+反弹在组成什么更大结构」）是不同的轴：
// 这里回答「大跌本身最像哪种数法」——decompose() 现在能搜出多套顶层候选（框架A，
// 当前先只这一框架，框架B留给阶段三），把 tree.primary + tree.alternates 摊开成
// 主选1+备选3 的排名表，各带①现在的浪型 ②已走完的腿 ③当前在哪 ④评分。
// ③沿用 tree.inProgressStruct——框架A的所有候选共享同一个终点（全局低点），
// 所以「现在在哪」对每条候选都一样，不需要重算。

// 书§3.6：前三类规则（浪型/比率/时间）任一不满足即推翻假设。排名第一的候选若仍违规，说明没有一种数法
// 成立——报告不能再称其为「主选」，只能作为「违规最轻的读法」并提示重新划分。
// 兼容原始候选（score.verificationStatus）与 buildRankedCounts 条目（verificationStatus）。
function countInvalid(c) {
  if (!c) return false;
  const s = c.score || {};
  return (c.verificationStatus || s.verificationStatus) === 'invalid' || s.tier1 > 0;
}
const NO_LEGAL_COUNT_CN = '无合法数法：全部候选均违反硬规则，按书§3.6须推翻假设、重新划分';

// 汇总一个候选的全部违规原因（规则违规 + 文法违规），供报告展示（违规原因写进文档）。
// 规则违规来自 score.failed（带 desc + overshoot 越界程度）；文法违规来自 score.grammarNotes。
function candidateViolations(candidate) {
  const s = candidate && candidate.score;
  if (!s) return [];
  // deferred 已从实际评分移除；这里保留去重保护，与排名共用 failed。
  const deferredIds = new Set((s.deferred || []).map((d) => d.id));
  const rules = (s.failed || [])
    .filter((f) => !deferredIds.has(f.id))
    .map((f) => ({ kind: 'rule', desc: f.desc, overshoot: f.overshoot || 0 }));
  const grammar = (s.grammarNotes || []).map((g) => ({ kind: 'grammar', desc: g.desc, overshoot: g.overshoot || 0 }));
  // 越界大的排前（更重的违规先显示）
  return [...rules, ...grammar].sort((a, b) => (b.overshoot || 0) - (a.overshoot || 0));
}

// 辅助条款不符（验证手册之外的正文条款/引擎闸门，demote-non-manual-rules）：不计违规，单独列出。
function candidateAuxiliary(candidate) {
  const s = candidate && candidate.score;
  if (!s || !s.auxNotes || !s.auxNotes.length) return [];
  return s.auxNotes.map((f) => ({ kind: 'auxiliary', desc: f.desc, basisRef: f.basisRef || f.basis || null, overshoot: f.overshoot || 0 }));
}

// 被可判定性闸门暂缓的规则（gate-extending-final-leg-rules §2.3）：进行中末腿上"延伸能翻转判决"
// 的规则不计违规，但透明列出为"待判"，供报告展示。
function candidateDeferred(candidate) {
  const s = candidate && candidate.score;
  if (!s || !s.deferred || !s.deferred.length) return [];
  return s.deferred.map((f) => ({ kind: 'deferred', desc: f.desc, overshoot: f.overshoot || 0, ...(f.plain ? { plain: true } : {}) }));
}

// 违规原因一句话（供两份报告共用）：赘述规则本身 + 越界的定性程度。
// 不再显示 "(差 0.5%)" 这种归一化数值——它易被误当"差0.5个百分点"（实际 y 是 w 的 87.9%、
// 差 2.1 个百分点，归一化后才 0.005）。改为叙述规则 + 差一丝/差一点/差较多，并附归一化越界值。
function fmtViolReason(v) {
  if (!v) return '';
  if (v.kind === 'deferred' && v.plain) return `⏳ ${v.desc}`;
  if (v.kind === 'deferred') {
    const o = v.overshoot || 0;
    const mag = o < 0.02 ? '差一丝' : (o < 0.1 ? '差一点' : (o < 0.3 ? '差较多' : '差很远'));
    return `⏳ ${v.desc}：待末腿走完再判（当前${mag}，延伸可能翻转判定）`;
  }
  if (v.kind === 'auxiliary') {
    const o = v.overshoot || 0;
    const mag = !o ? '' : `，${o < 0.02 ? '差一丝' : (o < 0.1 ? '差一点' : (o < 0.3 ? '差较多' : '差很远'))}`;
    return `辅助：${v.desc}${mag}（不计违规）`;
  }
  if (v.kind === 'grammar' || !v.overshoot) return v.desc;
  const o = v.overshoot;
  const mag = o < 0.02 ? '差一丝' : (o < 0.1 ? '差一点' : (o < 0.3 ? '差较多' : '差很远'));
  return `${v.desc}（${mag}，归一化越界 ${o.toFixed(3)}）`;
}

function candidateLegs(candidate) {
  const labels = waveLabelsFor(candidate.patternId);
  const pts = candidate.points;
  const lastIdx = pts.length - 2; // 末腿在 legs 里的下标
  const legs = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    // 末腿状态三态：
    //   · 落在 provisional 末点（朴素框架B：区间延伸到 now）→「⏳ 进行中」
    //   · 逆势框架B 的末浪进行中（finalWaveInProgress）→「⏳ 延伸中」——终点(全局极值)只是
    //     末浪内部拐点，之后可能延伸出新极值
    //   · 其余（框架A：终点=全局极值已确认）→「完成」
    const child=candidate.children && candidate.children[i];
    let status = child && child.primary ? book.COMPLETION_CN[book.completion(child.primary)] : '潜在完成（待确认）';
    if (pts[i + 1].provisional) status = '⏳ 进行中';
    else if (candidate.finalWaveInProgress && i === lastIdx) status = candidate.finalLegFirstSub ? '⏳ 进行中' : '⏳ 延伸中';
    const sub = candidate.finalLegFirstSub && i === lastIdx ? { subNote: `${candidate.finalLegFirstSub.subLabel} 至 ${pts[i + 1].price}` } : {};
    legs.push({ name: labels[i] || String(i + 1), from: pts[i].price, to: pts[i + 1].price, status, ...sub });
  }
  return legs;
}

// 腿间比例硬闸门（rank-competing-wave-counts §3.3，Q7=a）：替代原一刀切裁区间防"大跌+
// 反弹硬塞一个形态、第1浪畸长"。只对框架B的顶层候选生效（post-hoc，不进 decompose 的
// 共享递归路径）——若把它做成通用规则会误伤深层合法的"3浪延伸"型推动浪（3浪本就该比
// 1/5浪大得多，是书内标准指引而非缺陷），只在"整段区间"这个入口层面把关才对症。
const LEG_PROPORTION_MAX_RATIO = 6;
function legProportionViolated(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return false; // 只一条腿，无兄弟浪可比
  const amps = [];
  for (let i = 0; i < pts.length - 1; i += 1) amps.push(Math.abs(pts[i + 1].price - pts[i].price));
  const mn = Math.min(...amps);
  const mx = Math.max(...amps);
  if (mn <= 0) return true;
  return mx / mn > LEG_PROPORTION_MAX_RATIO;
}

function gateFrameworkBCandidate(c) {
  if (!legProportionViolated(c.points)) return c;
  // 违规：克隆一份带惩罚的分数，不动原始候选对象（框架B树仍可能被其它逻辑读取原始分）
  // 书中无此条，属引擎自加闸门 → 辅助条款：不计 tier1、不改验证状态，排序排在指引之后。
  const auxNotes = [...(c.score.auxNotes || []), { id: 'leg-proportion-gate', layer: 'ratio', kind: 'auxiliary', source: 'auxiliary', basisRef: null,
    desc: `同级兄弟浪振幅比超过${LEG_PROPORTION_MAX_RATIO}倍（防大跌+反弹畸长塞入；引擎闸门，书中无此条）`, overshoot: 0 }];
  return {
    ...c,
    score: { ...c.score, auxNotes, auxiliary: auxNotes.length },
  };
}

// 末腿终点不变量（gate-extending-final-leg-rules §2.1）：进行中末腿的终点 MUST 是该末腿区间内的
// 顺势极值——下跌腿取区间最低、上涨腿取区间最高。判据基于价格而非 now.type（now 处于"反弹后
// 回撤中"时枢轴类型可能与全局极值同型，type 判据失灵）。区间极值取自落在末腿 index 跨度内的细枢轴。
function finalLegAnchored(candidate, finePivots) {
  const pts = candidate && candidate.points;
  if (!Array.isArray(pts) || pts.length < 2) return true;
  const finalChild=candidate.children && candidate.children.at(-1);
  if(finalChild && finalChild.primary && finalChild.primary.score.tier1===0 && book.isTruncated(finalChild.primary)) return true;
  const start = pts[pts.length - 2];
  const end = pts[pts.length - 1];
  const lo = Math.min(start.index, end.index);
  const hi = Math.max(start.index, end.index);
  const inSpan = (finePivots || []).filter((p) => p.index >= lo && p.index <= hi);
  const prices = inSpan.map((p) => p.price).concat(end.price);
  if (candidate.direction === 'down') {
    return end.price <= Math.min(...prices) + 1e-6; // 终点须为区间最低
  }
  return end.price >= Math.max(...prices) - 1e-6;   // 终点须为区间最高
}

// 过滤朴素框架B：剔除"末腿藏了更极端点"的畸形拟合（如双锯齿把 57718 压进 y 腿、终点却停在 78301），
// 只保留末腿终点=区间顺势极值者（如推动浪 81265→78301 单调下行、78301 即真低点）。
function filterFinalLegAnchored(fw, finePivots) {
  if (!fw || !fw.primary) return null;
  const kept = [fw.primary, ...(fw.alternates || [])].filter((c) => finalLegAnchored(c, finePivots));
  if (!kept.length) return null;
  return { ...fw, primary: kept[0], alternates: kept.slice(1) };
}

// 合并框架B 候选池（gate-extending-final-leg-rules §2.1）：过滤后的朴素B（顺势延伸中）∪ 逆势B
// （末浪延伸中、锚全局极值）。合并成单个 {primary, alternates}，交 buildRankedCounts 按形态去重。
function mergeFrameworkB(naiveKept, counterB) {
  const pool = [];
  if (naiveKept && naiveKept.primary) pool.push(naiveKept.primary, ...(naiveKept.alternates || []));
  if (counterB && counterB.primary) pool.push(counterB.primary, ...(counterB.alternates || []));
  if (!pool.length) return null;
  pool.sort((x, y) => compareCandidates(x.score, y.score));
  return { primary: pool[0], alternates: pool.slice(1), counterTrend: !!(counterB && counterB.counterTrend) };
}

// 书籍 P1：只按已声明的末腿下限规则暂缓，不用价格微扰猜测 OHLC 规则适用性。
// failed、tier1/tier2、severe、状态同时更新，展示与排序共用分数。
function applyInProgressRuleGate(candidate, candles) {
  const s=candidate && candidate.score;if(!s) return s;
  const p=candidate.points;
  if(!candidate.finalWaveInProgress && !p.at(-1).provisional) return s;
  const canDefer=id=>{
    if(id==='zigzag.ratio.c-between-0.9b-and-5b') {
      const c=absLen(p[2],p[3]),a=absLen(p[0],p[1]),b=absLen(p[1],p[2]);
      return c<0.9*b && c<5*a && c<5*b;
    }
    if(p.length===4 && id.endsWith('.ratio.y-gt-x')) return absLen(p[2],p[3])<=absLen(p[1],p[2]);
    if(id==='zigzag-triple.ratio.z-vs-xx-y-w') {
      const z=absLen(p[4],p[5]);return z<absLen(p[3],p[4]) && z<5*absLen(p[2],p[3]) && z<5*absLen(p[0],p[1]);
    }
    return ['flat.ratio.c-overlaps-a','flat-expanded.pattern.c-exceeds-a-end','impulse.pattern.truncated-five-min-70-four'].includes(id);
  };
  const added=(s.failed||[]).filter(f=>canDefer(f.id));
  if(!added.length) return s;
  const ids=new Set(added.map(f=>f.id)),failed=(s.failed||[]).filter(f=>!ids.has(f.id));
  const tier1=Math.max(0,(s.tier1 == null ? (s.failed||[]).length : s.tier1)-added.length),tier2=Math.max(0,(s.tier2 == null ? (s.failed||[]).reduce((n,f)=>n+(f.overshoot||0),0) : s.tier2)-added.reduce((n,f)=>n+(f.overshoot||0),0));
  const deferred=[...(s.deferred||[]),...added];
  return {...s,failed,deferred,tier1,tier2,severe:failed.filter(f=>f.overshoot>SEVERE_OVERSHOOT).length,penalized:tier1>0,
    verificationStatus:tier1>0?'invalid':'pending'};
}

// 框架B 逆势末浪进行中（model-unfinished-final-wave §3.1）：当 now 处于逆势极值（反弹高点/
// 回抽低点），朴素框架B（decompose 到 now）会因首尾类型不匹配返回空。此时改为复用框架A 的
// 顶层数法（同宏观骨架），但把其「最后一个宏观浪」重新解读为「进行中、还没终结在全局极值」——
// 全局极值只是末浪内部的一个拐点，当前逆势走势是末浪内部的回撤，之后可能延伸出新极值。
// 返回 { primary, alternates, counterTrend:true }，与朴素框架B 同形，供 buildRankedCounts 消费。
// 末腿只走完了第一子浪（如三锯齿 z 进行中：87395.67→55130 只是 z-a）。末腿角色要求单锯齿类，
// 单锯齿的 a 浪必须是推动浪或引导楔形（书§4.1）；已走部分若正是干净的推动/引导楔形，
// "末腿须为单锯齿、实测为推动浪"就不是违规，而是末腿未走完、暂不可判 → 移入 deferred。
// 只处理末腿这一条角色违规；其余腿的文法违规与规则违规照常计入。
function deferFinalLegFirstSub(c) {
  const pat = c && PATTERNS.find((x) => x.id === c.patternId);
  const s = c && c.score;
  if (!pat || !s || !Array.isArray(c.children) || !Array.isArray(c.points) || c.points.length < 2) return null;
  const last = c.points.length - 2;
  const role = pat.childRoles && pat.childRoles[last];
  if (!role || !roleAllows(role, 'zigzag') || roleAllows(role, 'impulse-strict')) return null;
  const child = c.children[last] && !c.children[last].isLeaf ? c.children[last].primary : null;
  if (!child || !child.score || child.score.tier1 !== 0 || !roleAllows(ROLE_IMPULSE_LEADING, child.patternId)) return null;
  const note = (s.grammarNotes || []).find((g) => g.legIndex === last);
  if (!note) return null;
  const label = waveLabelsFor(c.patternId)[last] || '末腿';
  const from = c.points[last].price, to = c.points[last + 1].price;
  const tier1 = Math.max(0, s.tier1 - 1);
  const deferred = [...(s.deferred || []), { id: 'final-leg-first-subwave', layer: 'pattern', plain: true, overshoot: 0,
    desc: `${label} 浪进行中：${from}→${to} 是${shortPatternName(child.manual.label)}，只算 ${label}-a；${label}-b、${label}-c 走完后再判 ${label} 是否单锯齿（书§4.1）` }];
  const evidence = (c.evidence || []).map((e, i) => (i === last && e.status === 'invalid'
    ? { ...e, status: 'pending', reason: `${label} 浪未走完：已走部分 ${from}→${to} 作 ${label}-a（${shortPatternName(child.manual.label)}）` } : e));
  const stillInvalid = evidence.some((e) => e.status === 'invalid');
  return {
    score: { ...s, tier1, tier2: Math.max(0, s.tier2 - GRAMMAR_OVERSHOOT), grammarViolations: Math.max(0, (s.grammarViolations || 0) - 1),
      grammarNotes: (s.grammarNotes || []).filter((g) => g !== note), deferred, penalized: tier1 > 0,
      verificationStatus: tier1 > 0 || stillInvalid ? 'invalid' : (s.verificationStatus === 'invalid' ? 'pending' : s.verificationStatus) },
    evidence,
    info: { label, subLabel: `${label}-a`, from, to },
  };
}
function buildCounterTrendFrameworkB(tree, finePivots, candles) {
  const p = tree && tree.primary;
  if (!p || !Array.isArray(p.points) || p.points.length < 2) return null;
  const now = Array.isArray(finePivots) && finePivots.length ? finePivots[finePivots.length - 1] : null;
  if (!now || !now.provisional) return null;

  // 守卫改为价格判据（gate-extending-final-leg-rules §2.1）：now 已是顺势新极值（下跌创新低/
  // 上涨创新高）→ 朴素框架B 已能处理，不走这里。每个候选按各自终点 cTerm 独立判定。
  const canExtendCounter = (c) => {
    if (!c || !Array.isArray(c.points) || c.points.length < 2) return false;
    const cTerm = c.points[c.points.length - 1];
    if (!cTerm || now.index <= cTerm.index) return false;
    const cDown = c.direction === 'down';
    return !(cDown ? now.price <= cTerm.price : now.price >= cTerm.price);
  };

  const allA = [p, ...(tree.alternates || [])].filter(Boolean);
  if (!allA.some(canExtendCounter)) return null;

  // 末浪若仍在延伸，极值之后的逆势走势就是末浪内部的回撤：受各自末浪起点与极值 cTerm 约束。
  const excluded = [];
  const excludedKeys = new Set();
  const extensionBroken = (c) => {
    const pat = PATTERNS.find((x) => x.id === c.patternId);
    if (!pat || !Array.isArray(c.points) || c.points.length < 2) return false;
    const cTerm = c.points[c.points.length - 1];
    const cDown = c.direction === 'down';
    const afterC = finePivots.filter((q) => q.index > cTerm.index);
    const counterExtremeC = afterC.reduce((m, q) => (cDown ? Math.max(m, q.price) : Math.min(m, q.price)), now.price);
    const start = c.points[c.points.length - 2];
    const end = cTerm;
    const lastChild = Array.isArray(c.children) ? c.children[c.children.length - 1] : null;
    const childId = lastChild && !lastChild.isLeaf && lastChild.primary ? lastChild.primary.patternId : null;
    const strict = legOriginStrict(pat, c.points.length - 2) || (!!childId && !ORIGIN_EXCURSION_PATTERNS.includes(childId));
    if (!originBreached(start, end, counterExtremeC, Math.abs(end.price - start.price), strict)) return false;
    const exKey = `${c.patternId}:${start.price}:${end.price}`;
    if (!excludedKeys.has(exKey)) {
      excludedKeys.add(exKey);
      excluded.push({
        patternId: c.patternId,
        label: c.manual.label,
        finalLegFrom: start.price,
        finalLegTo: end.price,
        counterExtreme: counterExtremeC,
        reason: `极值后逆势走到 ${counterExtremeC}，已越过末浪起点 ${start.price}${strict ? '' : '且 b′≥2a′'}，末浪不可能仍在延伸`,
      });
    }
    return true;
  };

  const reframe = (c) => {
    // 末浪延伸的投影极值：从候选自身末点 cTerm 按末腿幅度的 0.382/0.618/1.0 倍继续（推断、非确定）；线性落 <=0 时自动改按对数等比
    const cTerm = c.points[c.points.length - 1];
    const cDown = c.direction === 'down';
    const cSgn = cDown ? -1 : 1;
    const finalStart = c.points[c.points.length - 2];
    const lastLegAmp = Math.abs(cTerm.price - finalStart.price);
    const mults = [0.382, 0.618, 1.0];
    const linProj = mults.map((m) => ({ mult: m, price: cTerm.price + cSgn * lastLegAmp * m }));
    let projection = linProj;
    if (linProj.some((pt) => pt.price <= 0) && cTerm.price > 0 && finalStart.price > 0) {
      const ratio = cSgn > 0
        ? Math.max(finalStart.price, cTerm.price) / Math.min(finalStart.price, cTerm.price)
        : Math.min(finalStart.price, cTerm.price) / Math.max(finalStart.price, cTerm.price);
      projection = mults.map((m) => ({ mult: m, price: cTerm.price * (ratio ** m), log: true }));
    }
    // 未完成度：当前逆势回撤越深 → "末浪还在延伸"越不可能（越可能已见底/见顶）→ 惩罚越大。
    const retraceRatio = lastLegAmp > 0 ? Math.min(1, Math.abs(now.price - cTerm.price) / lastLegAmp) : 1;
    // 末腿只走完第一子浪时，末腿角色违规先移入 deferred（deferFinalLegFirstSub）。
    const sub = deferFinalLegFirstSub(c);
    const base = sub ? { ...c, score: sub.score, evidence: sub.evidence } : c;
    // 先按可判定性闸门把"延伸能翻转判决"的规则从违规移入 deferred，再叠未完成度惩罚。
    const gated = applyInProgressRuleGate({ ...base, finalWaveInProgress: true }, candles);
    return {
      ...base,
      ...(sub ? { finalLegFirstSub: sub.info } : {}),
      finalWaveInProgress: true,
      finalLegFrom: finalStart,
      projection,
      retraceFrom: cTerm,
      retraceNow: now,
      score: { ...gated, incompleteness: retraceRatio },
    };
  };

  // 保留前 4 条与全部零违规非破位候选再按各自终点重计 incompleteness 后排序：
  // 不可按 patternId 先行去重，否则同形态中 framework-B 完成度更高（incompleteness 更小）的变体会被截断。
  const head = [];
  for (const c of allA) {
    if (!canExtendCounter(c)) continue;
    if (extensionBroken(c)) continue;
    if (head.length < 4 || (c.score && c.score.tier1 === 0)) {
      head.push(c);
    }
  }
  const headSet = new Set(head);
  const firstSub = allA
    .filter((c) => !headSet.has(c) && canExtendCounter(c) && /^zigzag-(double|triple)$/.test(c.patternId) && deferFinalLegFirstSub(c));
  const head2 = head.map(reframe);
  const extra = firstSub.filter((c) => !extensionBroken(c)).map(reframe)
    .filter((c) => c.score.tier1 === 0)
    .sort((x, y) => compareCandidates(x.score, y.score)).slice(0, 3);
  const kept = [...head2, ...extra].sort((x, y) => compareCandidates(x.score, y.score));
  return {
    counterTrend: true,
    primary: kept[0] || null,
    alternates: kept.slice(1),
    excluded,
  };
}

// 进行中末腿"两可"性格分叉标注（mark-extending-leg-character-fork）：post-hoc，只加标注，不改
// 选中的计数与排名。只作用于 finalWaveInProgress 候选，沿"末端成形链"（每层取最后一条子腿——
// 其终点即候选自身的全局极值终点，见上方 buildCounterTrendFrameworkB 的 term）逐层下探；标出链
// 上最浅的一条"两可"腿（跳过宏观末腿本身 depth 0——它的对侧读法通常已作为独立顶层备选出现）。
// 两可 = legCharacter 判定 canDrive && canCorrect（驱动/调整读法均 tier1=0 零违规）。
// 复用 opts.cache：legCharacter 对同一细枢轴段/深度/允许角色会命中原树已算好的缓存，返回与树中
// 现有子节点引用相同的对象，藉此零额外递归成本地判定"当前显示的是驱动还是调整读法"（引用比对）。
function annotateExtendingLegForks(candidate, candles, opts) {
  if (!candidate || !candidate.finalWaveInProgress) return candidate;
  let node = candidate;
  let depth = 0;
  while (node && Array.isArray(node.children) && node.children.length) {
    const lastChild = node.children[node.children.length - 1];
    if (!lastChild || lastChild.isLeaf || !lastChild.primary) break;
    if (depth >= 1) {
      const childCandles=lastChild.primary.validationCandles || candles;
      const lc = legCharacter(lastChild.segFine, childCandles, depth + 1, {...opts,timeframe:lastChild.primary.timeframe || opts.timeframe});
      if (lc.canDrive && lc.canCorrect) {
        // 按显示节点的类别判定（enforce-strict-wave-grammar：子节点可能来自细化角色的拆解，
        // 不再与 legCharacter 的驱动/调整节点引用相同）
        const shownIsCorrective = lastChild.primary.klass === CORRECTIVE;
        const shownIsDriving = lastChild.primary.klass === DRIVING;
        const altNode = shownIsCorrective ? lc.drivingNode : (shownIsDriving ? lc.correctiveNode : null);
        if (altNode && !altNode.isLeaf && altNode.primary) {
          const seg = lastChild.segFine;
          candidate.altCharacter = {
            legFrom: seg[0],
            legTo: seg[seg.length - 1],
            shownCharacter: shownIsCorrective ? 'corrective' : 'driving',
            shownLabel: lastChild.primary.manual.label,
            character: shownIsCorrective ? 'driving' : 'corrective',
            label: altNode.primary.manual.label,
            points: altNode.primary.points,
          };
        }
        break; // 只标最浅一条，更深两可腿不逐层展开（design §2「取哪一层」）
      }
    }
    node = lastChild.primary;
    depth += 1;
  }
  return candidate;
}

const RANKED_MAX = 8; // 排名表上限：按形态去重后全列，设个上限防爆（rank-competing-wave-counts Q3 复议）

/**
 * 汇聚排名候选池（rank-competing-wave-counts §4.1）：框架A（完成，终点=全局极值）∪
 * 框架B（在建，终点=now，若存在）。同一把尺排序（compareCandidates 已含 incompleteness），
 * 然后「按形态去重、全列」：同一 (框架 + 形态) 只保留分最高的一条代表——真实行情里
 * 常有 5+ 条同形态、只差内部分点的近似重复（如多条双重横向整理），全列是噪音；
 * 去重后剩几条由「实际有几种本质不同的合规读法」决定，比钉死数量更诚实。上限 RANKED_MAX。
 */
function buildRankedCounts(tree) {
  if (!tree || tree.isLeaf || !tree.primary) return null;
  const fromA = [tree.primary, ...(tree.alternates || [])].map((c) => ({ c, framing: 'A' }));
  const fromB = tree.frameworkB && tree.frameworkB.primary
    ? [tree.frameworkB.primary, ...(tree.frameworkB.alternates || [])].map((c) => ({ c: gateFrameworkBCandidate(c), framing: 'B' }))
    : [];
  const sorted = [...fromA, ...fromB].sort((x, y) => compareCandidates(x.c.score, y.c.score));
  // 去重：同一 (框架 + patternId) 只留分最高的（sorted 已按分排序，故取首次出现即最优代表）。
  // 框架A的zigzag 与 框架B的zigzag 视为不同读法（完成 vs 在建），故键含 framing。
  // 同形态另一分法：代表分法若把某个区间极值藏在浪内部（端点不是所在区间的极值，如把最低点
  // 57800.19 压进 xx 浪），再补一条"各端点均为区间极值"的最优合规分法，标"另一分法"。
  // 只差内部小分点的近似分法仍合并；另一分法每形态最多一条，不占 RANKED_MAX 名额。
  const fine = tree.finePivots || null;
  const natural = (c) => !fine || legEndpointsSpanExtreme(c.points, fine);
  const seen = new Map();
  const deduped = [];
  let mainCount = 0;
  for (const item of sorted) {
    const key = `${item.framing}:${item.c.patternId}`;
    const rep = seen.get(key);
    if (!rep) {
      if (mainCount >= RANKED_MAX) continue;
      seen.set(key, { natural: natural(item.c), variant: false });
      deduped.push(item);
      mainCount += 1;
      continue;
    }
    if (rep.natural || rep.variant || item.c.score.tier1 > 0 || !natural(item.c)) continue;
    rep.variant = true;
    deduped.push({ ...item, variant: true });
  }
  // patternId 等渲染辅字段不可枚举，以免改动 rankedCounts JSON schema。
  return deduped.map(({ c, framing, variant }, i) => {
    const pts = Array.isArray(c.points) ? c.points : [];
    const endPt = pts.length ? pts[pts.length - 1] : null;
    const calcInnerExtreme = pts.length
      ? (c.direction === 'down' ? Math.min(...pts.map((pt) => pt.price)) : Math.max(...pts.map((pt) => pt.price)))
      : null;
    const isTrunc = !!(c.truncated || book.isTruncated(c));
    const resolvedInnerExtreme = c.innerExtreme != null ? c.innerExtreme : calcInnerExtreme;
    const isNonExtremeEnd = !!(c.orthodoxNonExtreme || isTrunc || (endPt && resolvedInnerExtreme != null && (c.direction === 'down' ? resolvedInnerExtreme < endPt.price - 1e-9 : resolvedInnerExtreme > endPt.price + 1e-9)));
    return Object.defineProperties({
      rank: i === 0 ? 'primary' : `alt${i}`,
      framing,
      label: c.manual.label + (variant ? '·另一分法（端点均为区间极值）' : ''),
      ...(variant ? { variant: true } : {}),
      direction: c.direction,
      legs: candidateLegs(c),
      completionStatus:book.completion(c),verificationScope:c.verificationScope || null,
      verificationStatus:c.score.verificationStatus || 'pending',
      pendingRules:c.score.pendingRules || [],sourceLimitations:c.sourceLimitations || [], evidence:c.evidence || [],
      violations: candidateViolations(c), // 违规原因明细（规则+文法），md/json 同源
      auxiliary: candidateAuxiliary(c), // 辅助条款不符（手册外，不计违规），md/json 同源
      deferred: candidateDeferred(c), // 可判定性闸门暂缓的规则（"待判"），md/json 同源
      // 逆势框架B 的"末浪进行中"标记与投影，供渲染层展示"57718只是拐点、投影新低"
      finalWaveInProgress: !!c.finalWaveInProgress,
      projection: c.projection || null,
      invalidation: c.retraceFrom ? c.retraceFrom.price : null,
      // mark-extending-leg-character-fork：末端成形链上最浅两可腿的对侧读法（若有），md/json 同源
      altCharacter: c.altCharacter || null,
      // 排名与展示共享实际分数；deferred 不再二次扣减。
      score: (() => {
        return {
          verificationStatus:c.score.verificationStatus || 'pending',
          pendingRoles:c.score.pendingRoles || 0,
          pendingRatio:c.score.pendingRatio || 0,
          tier1: c.score.tier1,
          tier2: c.score.tier2,
          incompleteness: c.score.incompleteness || 0,
          complexity: c.score.complexity,
          auxiliary: c.score.auxiliary || 0,
          waivedRoles: c.score.waivedRoles || 0,
          penalized: c.score.tier1 > 0,
        };
      })(),
    }, {
      patternId: { value: c.patternId },
      truncated: { value: isTrunc },
      orthodoxNonExtreme: { value: isNonExtremeEnd },
      innerExtreme: { value: resolvedInnerExtreme },
    });
  });
}

function spikeEndpointDependencies(tree, spikes) {
  const p = tree && tree.primary;
  if (!p || !p.points) return [];
  const labels = waveLabelsFor(p.patternId);
  const dependencies = [];
  p.points.slice(0, -1).forEach((from, i) => {
    for (const [endpoint, point] of [['起点', from], ['终点', p.points[i + 1]]]) {
      for (const s of spikes) {
        if (point.timestamp >= s.timestamp && point.timestamp < s.endTimestamp && point.price === s.originalPrice) {
          dependencies.push({ leg: labels[i] || String(i + 1), endpoint, spikeTimestamp: s.timestamp, type: s.type, price: point.price, classification: s.classification });
        }
      }
    }
  });
  return dependencies;
}

function renderRankedCounts(tree, pricePrecision, spikes = [], meta = null, { verbose = false } = {}) {
  const ranked = buildRankedCounts(tree);
  if (!ranked || !ranked.length) return '';
  const n = (v) => formatPrice(v, pricePrecision == null ? tree.pricePrecision : pricePrecision);
  const dirCn = (d) => (d === 'up' ? '上涨' : '下跌');
  const waivedTf = (tree.verification && tree.verification.finestTimeframe) || '最细周期';
  const scoreTag = (s, scopeTf) => (s.tier1 > 0 ? `❌ 违规×${s.tier1}` : s.verificationStatus === 'invalid' ? '❌ 子浪违规' : s.verificationStatus === 'pending' ? '⏳ 子浪待验证'
    : s.waivedRoles ? `✅ 结构已验证（验证至 ${scopeTf || waivedTf}，以下子浪按§3.23酌情忽略）` : '✅ 结构已验证');
  const fmtViol = fmtViolReason; // 共用：赘述规则 + 定性越界程度（不再显示易误解的归一化%）
  const L = [];
  L.push('# 轴① 大跌走完了什么形态（数法排名，按吻合排序）');
  L.push('');
  if (verbose) {
    L.push('> 「否定法」派生：先比较明确硬约束，同档比较证据覆盖，再按未完成度与简约度排名。主选展开，备选精简。');
    L.push('> 候选池含两种框架：**框架A**——历史段的潜在完成结构（同时保留非极值正统终点）；**框架B**——区间延伸到现在，当前走势可能只是更高级别、尚未走完的浪的内部子腿（"读法2"）。');
  } else {
    L.push('> 框架 A＝已完成的结构；框架 B＝区间延伸到现在，当前走势是更大一浪尚未走完的内部子腿。');
  }
  L.push('');

  // 框架标签：框架A 的"完成"软化为"待确认"（model-unfinished-final-wave §3.2）；
  // 框架B 分「末浪进行中（逆势）」与「区间延伸到now（顺势）」两种措辞。
  const framingLine = (item) => {
    const ext = item.legs.length ? item.legs[item.legs.length - 1].to : null;
    const dn = item.direction === 'down';
    if (item.framing === 'A') {
      if (ext != null && item.orthodoxNonExtreme && item.innerExtreme != null && Math.abs(item.innerExtreme - ext) > 1e-9) {
        return `⏳ 暂定结构（${item.truncated ? '末浪衰竭，' : ''}正统终点 **${n(ext)}**，未越过极值 **${n(item.innerExtreme)}**）；若${dn ? '跌破' : '升破'} **${n(ext)}** 须重评，${dn ? '跌破' : '升破'} **${n(item.innerExtreme)}** 则末浪可能延伸、见框架B 读法`;
      }
      return ext != null
        ? `⏳ 暂定结构：末点位于全局极值 **${n(ext)}**；若${dn ? '跌破' : '升破'} **${n(ext)}** 则末浪可能延伸、见框架B 读法`
        : '⏳ 暂定结构（框架A：区间止于全局极值）';
    }
    if (item.finalWaveInProgress) {
      const proj = (item.projection || []).map((t) => n(t.price)).join(' / ');
      return `⏳ 末浪进行中（框架B）：**${n(item.invalidation)}** 不是终点、只是末浪内部拐点；当前逆势走势是末浪的回撤，之后可能延伸出新${dn ? '低' : '高'}——投影 **${proj}**（推断）。重回极值另一侧提供潜在完成线索，仍须结构确认`;
    }
    return '⏳ 在建（框架B：区间延伸到now，当前是其内部子腿）';
  };

  // mark-extending-leg-character-fork：末端成形链上最浅两可腿的"性格分叉"提示 + 对侧读法点位
  // （decompose 已算出、原先被丢弃的那份，不新增计算；不递归下钻对侧读法内部找新分叉）。
  const fmtTs = (sec) => fmtTime(sec * 1000);
  // inline-extending-leg-fork-in-table：剥掉标签括注，供表格内联后缀使用（"单锯齿（Zigzag 5-3-5）"→"单锯齿"）。
  const shortLabel = (label) => (label || '').replace(/（.*?）/, '');
  const altForkLines = (alt) => {
    if (!alt) return [];
    const seq = (alt.points || []).map((pt) => `${n(pt.price)}(${fmtTs(pt.timestamp).slice(0, 10)})`).join(' → ');
    return [
      `⏳ 末端腿 ${n(alt.legFrom.price)}→${n(alt.legTo.price)} 两可：现取 **${alt.shownLabel}**，也可读作 **${alt.label}**（同样零违规）；改此性格则该结构翻向对侧族。（更深子腿亦可能两可。）`,
      `对侧读法点位：${seq}`,
    ];
  };
  // inline-extending-leg-fork-in-table：只产出点位序列这一行，供"备选"表格下方的精简附注使用。
  const altPointsLine = (alt) => {
    if (!alt) return '';
    return (alt.points || []).map((pt) => `${n(pt.price)}(${fmtTs(pt.timestamp).slice(0, 10)})`).join(' → ');
  };
  // inline-extending-leg-fork-in-table：备选表格"腿"列拼接——带 altCharacter 的候选，把两可后缀
  // 内联到当前带 ⏳ 状态的那条腿上（altCharacter 的端点是末端成形链下探出来的子腿端点，跟宏观腿
  // 自身端点不同，不能按端点匹配；⏳ 状态腿在 finalWaveInProgress 候选里有且只有一条，可直接复用）。
  const legsStrWithFork = (c) => c.legs.map((l) => {
    const inProgress = l.status === '⏳ 进行中' || l.status === '⏳ 延伸中';
    const forkSuffix = (inProgress && c.altCharacter)
      ? `两可:${shortLabel(c.altCharacter.shownLabel)}/${shortLabel(c.altCharacter.label)}` : '';
    if (l.subNote) return `${l.name}:${n(l.from)}→⏳(进行中；${l.subNote.replace(/[\d.]+$/, (v) => n(Number(v)))})${forkSuffix}`;
    return `${l.name}:${n(l.from)}→${n(l.to)}${inProgress ? (l.status === '⏳ 延伸中' ? '⏳(延伸中)' : '⏳(进行中)') : ''}${forkSuffix}`;
  }).join(' ');

  const [primary, ...alts] = ranked;
  if (countInvalid(primary)) {
    L.push(`## ❌ ${NO_LEGAL_COUNT_CN}`);
    L.push('');
    L.push(`违规最轻的读法：${primary.label}（${dirCn(primary.direction)}）——仅供对照，不是成立的数法。`);
  } else L.push(`## ${primary.verificationStatus === 'verified' ? '✅' : '⏳(待验证)'} 主选：${primary.label}（${dirCn(primary.direction)}）`);
  L.push('');
  L.push(framingLine(primary));
  L.push('');
  for (const d of spikeEndpointDependencies(tree, spikes)) {
    L.push(`扎针端点依赖：主选 ${d.leg} 浪${d.endpoint} ${n(d.price)}（${new Date(d.spikeTimestamp * 1000).toISOString().slice(0, 10)}）；此数法依赖该扎针。${d.classification === 'thin' ? '可用 --ignore-thin-spikes 对照。' : d.classification === 'volume' ? '有量扎针按 §3.15 保留，常作为 X 连接段。' : '量能分类待定，保留原价。'}`);
    L.push('');
  }
  if (primary.altCharacter) {
    altForkLines(primary.altCharacter).forEach((l) => L.push(l));
    L.push('');
  }
  let tag = scoreTag(primary.score, primary.verificationScope && primary.verificationScope.finestTimeframe);
  if (primary.score.tier1) tag += `（越界 ${primary.score.tier2.toFixed(3)}）`;
  if (primary.score.incompleteness > 0) tag += `｜未完成度 ${(primary.score.incompleteness * 100).toFixed(0)}%`;
  L.push(tag);
  for(const rule of primary.pendingRules || []) L.push(`⏳ ${rule.desc}：${rule.reason}。`);
  if(primary.verificationScope && primary.verificationScope.kind==='bounded') {
    const tf=TF_CN[primary.verificationScope.finestTimeframe] || primary.verificationScope.finestTimeframe;
    L.push(`验证范围截至${tf}；更细子浪按声明的分辨率边界保留未证，不等于浪完成确认。`);
  }
  L.push('');
  // 违规原因写全（Q1a/Q2a/Q3a）：主选逐条列，规则+文法都带
  if (primary.violations && primary.violations.length) {
    L.push('**⚠️ 违规原因：**');
    primary.violations.forEach((v) => L.push(`- ${fmtViol(v)}`));
    L.push('');
  }
  if (primary.auxiliary && primary.auxiliary.length) {
    L.push('**ℹ 辅助条款不符（验证手册之外，不计违规）：**');
    primary.auxiliary.forEach((v) => L.push(`- ${fmtViol(v)}`));
    L.push('');
  }
  // 可判定性闸门暂缓项（gate-extending-final-leg-rules §2.3）：透明列出、不计违规
  if (primary.deferred && primary.deferred.length) {
    L.push('**⏳ 待判（延伸中末腿，暂不计违规）：**');
    primary.deferred.forEach((v) => L.push(`- ${fmtViol(v)}`));
    L.push('');
  }
  if (verbose && primary.evidence && primary.evidence.length) {
    L.push('**子浪验证证据：**');
    primary.evidence.forEach((e) => {
      const attemptsTxt = (e.attempts || []).map((a) => `${a.timeframe} ${a.status}（${a.pivotCount}枢轴）`).join(' → ');
      const parts = [e.status, attemptsTxt, e.reason].filter(Boolean);
      L.push(`- ${e.legLabel} [${e.role}]：${parts.join('；')}`);
    });
    L.push('');
  }
  L.push('**① 各宏观腿（末腿若标"⏳(进行中)"或"⏳(延伸中)"即当前所在）：**');
  primary.legs.forEach((l) => L.push(`- ${l.name} 腿：${n(l.from)} → ${n(l.to)}（${l.status}）`));
  L.push('');
  if (primary.framing === 'A' && tree.inProgressStruct) {
    const ips = tree.inProgressStruct;
    const charCn = ips.swingChar === 'driving' ? '内部五浪(偏推动)'
      : ips.swingChar === 'corrective' ? '内部三波(偏调整)' : '内部结构待明';
    const pat = swingPatternCn(ips);
    L.push(`**② 当前在哪：** ${n(ips.invalidation)} → 摆动极值 **${n(ips.swingExtreme.price)}**（${charCn}${pat ? `，${pat}` : ''}）`);
    const legsCn = swingLegsCn(ips, n);
    if (legsCn) L.push(`内部各腿（括号记号为摆动段 ${n(ips.invalidation)}→${n(ips.swingExtreme.price)} 的内部子浪）：${legsCn}`);
    if (ips.pullback) {
      const pb = ips.pullback;
      const cws1 = tree.currentWaveStructures;
      const pbEnd = cws1 && cws1.ext === ips.swingExtreme.price && isNoiseProvisionalTail(cws1, ips)
        ? cws1.pullbackExtreme
        : pb.to;
      // 回撤位只在轴③价位梯子列一次（slim-wave-tree-report）
      L.push(`→ 回撤中（未确认）：${n(pb.from.price)} → ${lastPivotCn(pbEnd, meta, n(pbEnd.price))}（末腿${pb.currentLegDir === 'up' ? '上' : '下'}）｜回撤位见轴③`);
    } else {
      const close = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
      const extP = ips.swingExtreme.price;
      const amp = Math.abs(extP - ips.invalidation);
      const retreatFrac = close != null && amp > 0 ? (ips.structUp ? (extP - close) / amp : (close - extP) / amp) : 0;
      if (retreatFrac >= 0.382) {
        L.push(`→ 已从极值 **${n(extP)}** ${ips.structUp ? '回落' : '反抽'}至现价 **${n(close)}**（回吐 ${(retreatFrac * 100).toFixed(0)}%，尚未形成完整回撤枢轴，末腿未确认）。`);
      } else {
        L.push(`→ 仍在创${ips.structUp ? '新高' : '新低'}，尚未回撤，末腿进行中（未确认）。`);
      }
    }
    L.push('');
  }

  if (alts.length) {
    L.push('## 备选');
    L.push('');
    L.push('| 排名 | 框架 | 浪型 | 方向 | 腿 | 评分 | 违规原因（最重一条） |');
    L.push('|---|---|---|---|---|---|---|');
    // 同框架、同方向、各腿点位完全相同的备选合并为一行（slim-wave-tree-report），排名取最靠前者
    const groups = [];
    alts.forEach((c, i) => {
      const fr = c.framing === 'B' ? (c.finalWaveInProgress ? 'B·⏳(末浪进行中)' : 'B·⏳(在建)') : 'A';
      const key = `${fr}|${c.direction}|${c.legs.map((l) => `${l.from}>${l.to}>${l.status || ''}`).join(',')}`;
      let g = groups.find((x) => x.key === key);
      if (!g) { g = { key, fr, first: c, ranks: [], labels: [], whyItems: [] }; groups.push(g); }
      g.ranks.push(i + 1);
      g.labels.push(c.label);
      // Q4a：备选只列最重的一条违规原因（violations 已按越界降序，取首条）；规则全过则显示待判项（若有）
      const why = (c.violations && c.violations.length) ? fmtViol(c.violations[0])
        : ((c.deferred && c.deferred.length) ? fmtViol(c.deferred[0])
          : ((c.auxiliary && c.auxiliary.length) ? fmtViol(c.auxiliary[0]) : '—'));
      g.whyItems.push({ owner: briefPatternName(c.label), why });
    });
    groups.forEach((g) => {
      const c = g.first;
      let sc = scoreTag(c.score, c.verificationScope && c.verificationScope.finestTimeframe);
      if (c.score.incompleteness > 0) sc += `(未完${(c.score.incompleteness * 100).toFixed(0)}%)`;
      const r = g.ranks;
      const rankCn = r.length === 1 ? `备选${r[0]}` : (r[r.length - 1] - r[0] === r.length - 1 ? `备选${r[0]}–${r[r.length - 1]}` : `备选${r.join('/')}`);
      const nonEmpty = g.whyItems.filter((w) => w.why !== '—');
      const allSameWhy = nonEmpty.length === g.whyItems.length && new Set(nonEmpty.map((w) => w.why)).size === 1;
      const whys = [];
      for (const item of nonEmpty) {
        const txt = (g.ranks.length > 1 && !allSameWhy) ? `${item.owner}：${item.why}` : item.why;
        if (!whys.includes(txt)) whys.push(txt);
      }
      L.push(`| ${rankCn} | ${g.fr} | ${g.labels.join(' / ')} | ${dirCn(c.direction)} | ${legsStrWithFork(c)} | ${sc} | ${whys.length ? whys.join('；') : '—'} |`);
    });
    L.push('');
    // 逆势"末浪未完"读法被极值后的走势否定时，说明为什么表里没有它
    // 只在 --verbose 下输出：解释"表里为什么没有它"，读者用不上；数据在 _tree.json 的 counterTrendExcluded
    const ex = tree.counterTrendExcluded || [];
    if (verbose && ex.length) {
      const first = ex[0];
      L.push(`> 末浪延伸读法已排除：极值后逆势走到 **${n(first.counterExtreme)}**，越过末浪起点 **${[...new Set(ex.map((e) => n(e.finalLegFrom)))].join(' / ')}**——末浪若仍在延伸，其内部回撤不能越过起点（${[...new Set(ex.map((e) => briefPatternName(e.label)))].join('、')}）。`);
      L.push('');
    }
    // 若有"末浪进行中"的框架B 备选，补一行投影说明（否则表里只有"延伸中"三字、没数）
    const cb = alts.find((c) => c.finalWaveInProgress);
    if (cb) {
      const cbLegFrom = cb.legs && cb.legs.length ? cb.legs[cb.legs.length - 1].from : null;
      const cbBase = briefPatternName(cb.label);
      const extraNames = [...new Set(
        alts
          .filter((c) => c !== cb && c.finalWaveInProgress && c.invalidation === cb.invalidation && c.direction === cb.direction
            && ((c.legs && c.legs.length ? c.legs[c.legs.length - 1].from : null) === cbLegFrom))
          .map((c) => briefPatternName(c.label))
          .filter((nm) => nm && nm !== cbBase),
      )];
      const cbLabelWithPeers = `${cb.label}${extraNames.length ? `（及${extraNames.join(' / ')}）` : ''}`;
      const posProj = (cb.projection || []).filter((t) => t.price > 0);
      const proj = posProj.map((t) => n(t.price)).join(' / ');
      const logNote = posProj.some((t) => t.log) ? '，对数' : '';
      const projCn = proj ? `，投影 **${proj}**（推断${logNote}）` : '';
      L.push(`> B·⏳(末浪进行中)：${cbLabelWithPeers} 的末浪可能未走完——**${n(cb.invalidation)}** 只是拐点，若${cb.direction === 'down' ? '跌破' : '升破'}则延伸新${cb.direction === 'down' ? '低' : '高'}${projCn}。`);
      if (verbose) L.push(`> （这是"顶层数法"这一轴的看跌可能；轴③的 XX/B 反弹身份是"反弹在更大结构里是什么"这一轴的同一看跌可能，两者互为印证、非重复。）`);
      L.push('');
    }
    // inline-extending-leg-fork-in-table：两可提示已内联进表格"腿"列，这里只补一行对侧读法的
    // 完整点位序列（塞不进表格单元格），逐条列出带 altCharacter 的备选（可能不止一条）。
    // 只在 --verbose 下输出（备选末段的另一种细分点位，层级太深；数据在 _tree.json 的 altCharacter）
    if (verbose) {
      const waveWord = (ch) => (ch === 'corrective' ? '三波' : '五波');
      const altGroups = [];
      alts.forEach((c, i) => {
        if (!c.altCharacter) return;
        const a = c.altCharacter;
        const legStr = `${n(a.legFrom.price)}→${n(a.legTo.price)}`;
        const ptsLine = altPointsLine(a);
        const key = `${legStr}|${a.shownCharacter}|${a.shownLabel}|${a.character}|${a.label}|${ptsLine}`;
        let g = altGroups.find((x) => x.key === key);
        if (!g) { g = { key, ranks: [], a, legStr, ptsLine }; altGroups.push(g); }
        g.ranks.push(i + 1);
      });
      altGroups.forEach((g) => {
        const r = g.ranks;
        const rankCn = r.length === 1 ? `备选${r[0]}` : (r[r.length - 1] - r[0] === r.length - 1 ? `备选${r[0]}–${r[r.length - 1]}` : `备选${r.join('/')}`);
        const a = g.a;
        L.push(`> ${rankCn} 对侧点位：${g.ptsLine}`);
        L.push(`> ↳ 大白话：${rankCn}的最后一段 ${g.legStr} 也能换个数法——现在算作${waveWord(a.shownCharacter)}（${shortLabel(a.shownLabel)}），上面这串点位是改算作${waveWord(a.character)}（${shortLabel(a.label)}）时的拐点。两种数法都不违规，谁对要等后续走势才能定。`);
      });
    }
    if (verbose && alts.some((c) => c.altCharacter)) L.push('');
  }
  return L.join('\n');
}

function serializeRankedCounts(tree) {
  return buildRankedCounts(tree);
}

// 当前进行浪竞争结构渲染（enumerate-current-wave-structures）。
function renderCurrentWaveStructures(tree, pricePrecision, meta = null) {
  const cws = tree && tree.currentWaveStructures;
  if (!cws || !Array.isArray(cws.structures) || !cws.structures.length) return '';
  const n = (v) => formatPrice(v, pricePrecision == null ? tree.pricePrecision : pricePrecision);
  const L = [];
  L.push('# 轴② 当前反弹是什么结构（当前进行浪：可能的具体结构，按吻合排序）');
  L.push('');
  const pb = tree.inProgressStruct && tree.inProgressStruct.pullback;
  const legEnd = currentLegEndCn(cws, meta, n, tree.inProgressStruct);
  // 旧 JSON 无 pullbackExtreme：退回最后一个枢轴口径
  const endPrice = legEnd ? legEnd.price : cws.now;
  const endCn = legEnd ? legEnd.label : (pb && pb.to.price === cws.now ? lastPivotCn(pb.to, meta) : '最近枢轴');
  const lastCn = legEnd && legEnd.lastCn ? `；${legEnd.lastCn}` : '';
  const closeCn = meta && meta.lastClose != null ? `；现价 ${n(meta.lastClose)}` : '';
  const ipsC = tree.inProgressStruct;
  const swingPat = ipsC && ipsC.swingChar === cws.leg1Char ? swingPatternCn(ipsC) : null;
  const segCn = cws.extending ? `${n(cws.spanLast)} → ${n(cws.ext)}（暂定极值，仍在延伸）` : `${n(cws.spanLast)} → ${n(cws.ext)}（摆动极值）→ ${n(endPrice)}（${endCn}）`;
  L.push(`> 当前进行浪段 **${segCn}**${cws.extending ? '' : lastCn}${closeCn}；上冲/回落段内部性格：**${cws.leg1Char === 'driving' ? '五浪(偏推动' : cws.leg1Char === 'corrective' ? '三波(偏调整' : '(待明'}${swingPat ? `，${swingPat}` : ''})**。`);
  L.push('> 下表为条件情景：子计数 + 假设浪位 + 下一浪投影 + 失效点；待验证情景不等同于当前结构结论。');
  L.push('');
  // 违规情景不占表格行，表下一行"已排除"（slim-wave-tree-report）；排名号保持原序
  const alive = [];
  const excluded = [];
  cws.structures.forEach((s, i) => {
    if (s.tier1 !== 0) { excluded.push(s); return; }
    alive.push({ s, rank: i + 1 });
  });
  if (alive.length) {
    L.push('| 排名 | 结构 | 倾向 | 子计数（腿） | 当前浪位 | 下一浪投影 | 失效点 | 评分 |');
    L.push('|---|---|---|---|---|---|---|---|');
    alive.forEach(({ s, rank }) => {
      const legs = s.legs.map((l) => `${l.name}:${l.from == null ? '?' : n(l.from)}→${l.to == null ? '?' : n(l.to)}${l.status === '⏳进行中' ? '⏳(进行中)' : l.status === '⏳延伸中' ? '⏳(延伸中)' : (l.status === '未走' ? '…(未走)' : '')}`).join(' ');
      const ahead = (s.projection || []).map((p) => n(p.price)).join(' / ');
      const logTag = ahead && (s.projection || []).some((p) => p.log) ? '（对数）' : '';
      const hit = (s.projectionReached || []).map((p) => n(p.price)).join(' / ');
      // 常用倍数全部已到 → 延长浪，不给常规目标；部分已到则在前方目标后注明
      const projTxt = !ahead && hit ? `常用倍数均已到（${hit}），⑤为延长浪，不给常规目标`
        : `${ahead}${logTag}` + (hit ? `（已到 ${hit}）` : '');
      const score = s.tier1 === 0 ? '⏳ 可判价格条件通过，子浪待验证' : `❌ 违规×${s.tier1}`;
      L.push(`| ${rank} | ${s.label} | ${s.tendency} | ${legs} | ${s.currentWave} | ${projTxt} | ${n(s.invalidation.price)}（${s.invalidation.reason}） | ${score} |`);
    });
    L.push('');
  } else {
    L.push('当前无存活条件情景（候选均已被失效点排除）。');
    L.push('');
  }
  if (excluded.length) {
    L.push(`已排除：${excluded.map((s) => `${s.label}（${s.invalidation && s.invalidation.reason ? s.invalidation.reason : `违规×${s.tier1}`}）`).join('；')}。`);
    L.push('');
  }
  L.push('> ⏳(进行中)=还没走完的腿，…(未走)=尚未开始、只给投影；谁被失效点证伪谁淘汰。');
  L.push('');
  return L.join('\n');
}

function serializeCurrentWaveStructures(tree) {
  return tree && tree.currentWaveStructures ? tree.currentWaveStructures : null;
}

function situationAssessment(tree, candles, finePivots) {
  if (!tree || tree.isLeaf || !tree.primary) return null;
  const p = tree.primary;
  const topStart = p.points[0];
  const topEnd = p.points[p.points.length - 1];
  const isMotive = p.klass === DRIVING;
  const structDir = p.direction;
  const bigTrend = isMotive ? structDir : (structDir === 'up' ? 'down' : 'up');

  // 身份研判改由「进行中上冲/下跌段」的内部性格驱动（QB=自动改主选）：
  // 上冲段走成五浪→倾向推动3(转势)；三波→倾向 XX/B 反弹。取代旧的「整条在建腿」口径
  // （旧口径把已回撤的震荡也算进去，性格会被噪声污染）。
  const ips = tree.inProgressStruct;
  const ip = tree.inProgress;
  let currentDir = null;
  let roleChar = null;
  if (ips && ips.swingChar) {
    roleChar = ips.swingChar;
    currentDir = ips.structUp ? 'up' : 'down';
  } else if (ip) {
    currentDir = ip.currentLegDir;
    const lo = Math.min(ip.from.index, ip.to.index);
    const hi = Math.max(ip.from.index, ip.to.index);
    const legFine = (finePivots || []).filter((x) => x.index >= lo && x.index <= hi);
    if (legFine.length >= MIN_POINTS[CORRECTIVE]) {
      roleChar = legCharacter(legFine, candles, 0, { beamK: 3, maxDepth: 4 }).character;
    }
  }

  const invalidation = topEnd.price;

  return {
    topLabel: p.manual.label, topStart, topEnd, isMotive, structDir,
    // 顶层楔形位置待定（enforce-strict-wave-grammar D7）：bigTrend 按引导楔形读法取结构方向，终结楔形读法则相反
    positionPending: !!p.positionPending,
    bigTrend, currentDir, roleChar, invalidation, primary: bigTrend,
    // Q8=a：身份框架（XX/B/推动3）取代旧的看涨/看跌双情景
    bounceHyp: bounceHypotheses(p.points, roleChar, ips && ips.swingExtreme ? ips.swingExtreme.price : null, { truncated: book.isTruncated(p) }),
    nearTerm: nearTermTrigger(topEnd, finePivots),
    channel: tree.channel, fibTimeWindows: tree.fibTimeWindows,
    // 进行中结构：两个锚点（摆动极值 + 当前价）与当前浪位一句话所需数据
    inProgressStruct: ips,
    swingExtreme: ips ? ips.swingExtreme : null,
    currentPrice: ips && ips.pullback ? ips.pullback.to : (ip ? ip.to : null),
  };
}

// 现状研判：TL;DR 化（consolidate-report-by-theme §2.2）——只留一句结论 + 失效点 + 指路，
// 具体浪型/反弹结构/目标价与时间窗的明细分别归轴①②③权威呈现，这里不重述。
function renderAssessment(a, pricePrecision) {
  if (!a) return '# 现状研判（先看这里，TL;DR）\n\n（数据不足，暂无法研判）';
  const n = (v) => formatPrice(v, pricePrecision);
  const L = [];
  L.push('# 现状研判（先看这里，TL;DR）');
  L.push('');
  const trendWhy = a.positionPending
    ? '上一段是**楔形**、位置待定——若为引导楔形则新趋势已经确立，若为终结楔形则原趋势走完、将要转向'
    : a.isMotive
    ? '上一段是**推动浪**，新趋势已经确立'
    : '上一段是**调整浪**，这轮修正已经走完、原来的趋势正在恢复';
  let s = `大级别看**偏${a.bigTrend === 'up' ? '多' : '空'}**（${trendWhy}），失效点 **${n(a.invalidation)}**——一旦${a.structDir === 'down' ? '跌破' : '升破'}它，大局就作废。`;
  s += ' 具体形态见轴①，当前反弹结构见轴②，目标价与时间窗见轴③。';
  L.push(s);
  return L.join('\n');
}

// ============================================================
// 轴③ 价位梯子（slim-wave-tree-report D1）：从既有派生数据收集全部关键价位 → 降序 →
// 相距 ≤0.03% 合并含义 → 以现价分上下。只换呈现、不新算数字（X 上限即整段 W 起点）。
// ============================================================
const LADDER_MERGE_TOL = 0.0003; // 0.03%：1h 级 BTC 约 ±23 点，只合并同一价位的不同口径

function collectPriceLevels(tree, meta = null) {
  const a = tree && tree.assessment;
  if (!a) return [];
  const h = a.bounceHyp;
  const ips = tree.inProgressStruct;
  const nr = ips && ips.pullback && ips.pullback.narrative;
  const cws = tree.currentWaveStructures;
  const raw = [];
  const add = (price, tag) => { if (Number.isFinite(price) && price > 0) raw.push({ price, tags: [tag] }); };
  const pctLbl = (r) => `${Number((r * 100).toFixed(1))}%`;
  const close = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
  // 轴②存活情景的下一腿投影
  if (cws && Array.isArray(cws.structures)) {
    cws.structures.forEach((st, i) => {
      if (st.tier1 !== 0) return;
      const next = (st.legs || []).find((l) => l.status === '未走');
      const legCn = next ? (/^[a-z]$/i.test(next.name) ? `${next.name} 腿` : /^[①-⑨]$/.test(next.name) ? `浪${next.name}` : next.name) : '下一腿';
      (st.projection || []).forEach((pj) => {
        const logCn = pj.log ? '，对数' : '';
        let tag;
        if (st.id === 'connector-bx') tag = `短线中继·${legCn}目标（${pj.mult}× 首段${logCn}）`;
        else if (st.id === 'reverse-impulse-2') tag = `短线转势·${legCn}目标（${pj.mult}× 首段${logCn}）`;
        else if (st.id === 'reverse-impulse-5') tag = `短线末浪·浪⑤目标（${pj.label ? pj.label.replace(/^⑤=/, '') : `${pj.mult}×`}${logCn}）`;
        else if (st.id === 'cont-impulse-3') {
          tag = st.directContinuation
            ? `直接${st.tendency === '看多' ? '续涨' : '续跌'}目标（${pj.mult}× 末浪${logCn}）`
            : `续行推动·浪③目标（${pj.mult}× 浪①${logCn}）`;
        } else tag = `情景${i + 1} ${legCn} ${pj.mult}×${pj.log ? '（对数）' : ''}`;
        add(pj.price, tag);
      });
    });
  }
  // 反弹身份目标（XX/X、B、推动3）：若有父级派生结果，过滤掉已淘汰角色的参考位，避免主表杂乱
  const pd = deriveParentDegree(tree);
  const keepX = !pd || (h && h.lean === 'xx') || pd.survivors.some((c) => c.key === 'combination');
  const keepB = !pd || (h && h.lean === 'b') || pd.survivors.some((c) => c.key === 'flat' || c.key === 'zigzag');
  const keepThree = !pd || (h && h.lean === 'three') || pd.survivors.some((c) => c.key === 'impulse');
  if (h) {
    const xxWhole = h.parentKey === 'combination' || h.xx.ref === 'whole';
    const xName = xxWhole ? 'X' : 'XX';
    const bounceCn = h.structDown ? '反弹' : '回调';
    if (keepX) h.xx.targets.forEach((t) => add(t.price, `大级别 ${xName} 浪${bounceCn} ${pctLbl(t.ratio)}`));
    if (keepB) h.b.targets.forEach((t) => add(t.price, `大级别 B 浪${bounceCn} ${pctLbl(t.ratio)}${t.ratio === 0.7 ? '（平台门槛）' : ''}`));
    if (keepThree) h.three.targets.forEach((t) => add(t.price, `大级别推动3 参考 ${pctLbl(t.ratio)}`));
    if (xxWhole && keepX) add(h.startPrice, `${xName} 上限（越过则 X 读法失效）`);
    const af = resolveAftermathTargets(h);
    if (af) {
      af.targets.forEach((t) => add(t.price, `大级别 ${af.waveLabel}参考（${t.ratio}×${af.log ? '，对数' : ''}；按现极值试算）`));
    }
  }
  const prec = meta && meta.pricePrecision != null ? meta.pricePrecision : tree.pricePrecision;
  const px = (v) => formatPrice(v, prec);
  const retraceTag = (isDownBounce, from, to, ratio, confluence) => {
    const span = Number.isFinite(from) && Number.isFinite(to) ? `${px(from)}→${px(to)}` : (isDownBounce ? '本轮反弹' : '本轮回调');
    const conf = confluence && confluence.length ? `；共振 ${confluence.map((z) => z.label).join('、')}` : '';
    return isDownBounce
      ? `短线回调支撑（回吐 ${span} 的 ${pctLbl(ratio)}${conf}）`
      : `短线反抽阻力（收复 ${span} 的 ${pctLbl(ratio)}${conf}）`;
  };
  // 进行中腿回撤位、结构线
  const rl = nr && nr.retraceLevels && nr.retraceLevels.length ? nr.retraceLevels
    : (ips && ips.pullback && ips.pullback.fibTargets) || (ips && ips.retraceTargets) || [];
  const rlFrom = nr && nr.level && nr.level.rallyStart ? nr.level.rallyStart.price
    : (ips && Number.isFinite(ips.invalidation) ? ips.invalidation : null);
  const rlTo = nr && nr.level && nr.level.extreme ? nr.level.extreme.price
    : (ips && ips.swingExtreme ? ips.swingExtreme.price : null);
  const isDownBounceRl = !(ips && ips.structUp === false);
  rl.forEach((t) => add(t.price, retraceTag(isDownBounceRl, rlFrom, rlTo, t.mult, t.confluence)));
  if (nr && Number.isFinite(nr.structureLine)) add(nr.structureLine, '回撤真低点 / 结构线');
  // 进行中腿的 70% 线与跌破结构线后的目标（slim：轴②/③ 大白话引用的数字须在梯子里）
  const hdl = nr && nr.higherDegree;
  if (hdl && !hdl.invalid && hdl.state === 'below') add(hdl.line70, '回调 70% 线（冲过则“横着走”成为可能）');
  // 止跌后反弹确认线与五浪门槛（rebound-start-confirmation）：未越过的确认线、①高点 / ②低点、浪③目标
  const rbc = nr && nr.reboundConfirmation;
  if (rbc) {
    const lineTag = { finer: '反弹确认：最早止跌信号', finalLeg: '反弹确认：小级别反弹开始', degree: '反弹确认：这一级下跌结束', origin: '反弹确认：整段回调结束' };
    rbc.lines.filter((l) => !l.crossed && l.key !== 'origin').forEach((l) => add(l.price, lineTag[l.key]));
    add(rbc.low.price, '止跌低点（跌破则反弹确认线全部重算）');
    const g = rbc.gate;
    if (g && g.state === 'pending') { add(g.h1.price, '反弹 ① 高点（冲破且守住 ② 低点 → 可能走五浪）'); add(g.l2.price, '反弹 ② 低点（先跌破 → 更像三波）'); }
    if (g && g.state === 'third') add(g.h1.price, '反弹 ① 高点（之后回调不得跌回）');
    if (g && g.state !== 'overlap') g.targets.forEach((t) => add(t.price, `反弹浪③ ${t.mult}×`));
  }
  const etl = hdl ? extensionPlainTargets(nr.extensionReading) : null;
  if (etl) etl.targets.forEach((t) => add(t.price, `${etl.down ? '跌破' : '升破'} ${formatPrice(etl.trigger, tree.pricePrecision)} 后目标${t.conf || t.forms.size > 1 ? '（多种读法共振）' : ''}`));
  else if (ips && ips.pullback && ips.pullback.to) {
    if (!ips.pullback.to.provisional) {
      add(ips.pullback.to.price, `最近${ips.pullback.to.type === 'H' ? '高' : '低'}点`);
    } else {
      const pe = tree.currentWaveStructures && tree.currentWaveStructures.pullbackExtreme;
      if (pe && !pe.provisional && Number.isFinite(pe.price)) {
        add(pe.price, pe.type === 'H' ? '反抽高点' : '回撤低点');
      }
    }
  }
  // 近端触发线：仅当回撤位 rl 已实际覆盖同一条腿时才跳过，避免梯子里漏掉短线回踩/反抽支撑阻力
  const nt = a.nearTerm;
  const sameLeg = nt && ips && ips.swingExtreme && Math.abs(nt.to - ips.swingExtreme.price) < 1e-9 && Math.abs(nt.from - ips.invalidation) < 1e-9;
  if (nt && !(sameLeg && rl.length > 0)) {
    const isDownBounceNt = a.structDir === 'down';
    nt.levels.forEach((lv) => add(lv.price, retraceTag(isDownBounceNt, nt.from, nt.to, lv.ratio, null)));
  }
  if (ips && ips.swingExtreme) add(ips.swingExtreme.price, `${ips.structUp ? '反弹高点' : '回调低点'}（摆动极值）`);
  if (a.channel && a.channel.targetSane) {
    const cVals = [a.channel.baseAt, a.channel.railAt].filter((v) => Number.isFinite(v) && v > 0);
    if (cVals.length === 2) {
      add(Math.max(cVals[0], cVals[1]), '通道上轨');
      add(Math.min(cVals[0], cVals[1]), '通道下轨');
    } else if (cVals.length === 1) {
      add(cVals[0], '通道边界');
    }
  }
  if (meta) {
    add(meta.rangeHigh, '窗口最高');
    add(meta.rangeLow, '窗口最低');
  }
  add(a.invalidation, `失效位（${a.structDir === 'down' ? '跌破' : '升破'}则现状研判整体作废）`);
  if (Number.isFinite(close)) {
    let tag = '现价';
    if (h && h.whole > 0 && (h.structDown ? close > h.term : close < h.term)) {
      const pct = Math.round((Math.abs(close - h.term) / h.whole) * 100);
      tag += h.structDown
        ? `；反弹已收复整段 W 跌幅的 ${pct}%`
        : `；回调已回吐整段 W 涨幅的 ${pct}%`;
    }
    raw.push({ price: close, tags: [tag], now: true });
  }
  raw.sort((x, y) => y.price - x.price);
  const out = [];
  for (const r of raw) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.price - r.price) / Math.max(Math.abs(r.price), 1) <= LADDER_MERGE_TOL) {
      if (r.now) { last.now = true; last.price = r.price; last.tags.unshift(...r.tags); }
      else r.tags.forEach((t) => { if (!last.tags.includes(t)) last.tags.push(t); });
    } else out.push({ price: r.price, tags: [...r.tags], now: !!r.now });
  }
  return out;
}

function renderPriceLadder(levels, n) {
  if (!levels.length) return '';
  const L = ['| 价位 | 含义 |', '|---|---|'];
  for (const lv of levels) L.push(lv.now ? `| **▶ ${n(lv.price)}** | **${lv.tags.join('；')}** |` : `| ${n(lv.price)} | ${lv.tags.join('；')} |`);
  return L.join('\n');
}

// 身份说明（不重列梯度，数字见梯子）+ 走完之后（续行浪目标，只此一处）
function renderIdentityNotes(h, n, { hasAxis2 = true, pd = null } = {}) {
  if (!h) return [];
  const bounceCn = h.structDown ? '反弹' : '回调';
  const main = (k) => (h.lean === k ? '（主选）' : '');
  const rl = retraceLeg(h, n);
  const xxWhole = h.parentKey === 'combination' || h.xx.ref === 'whole';
  const xName = xxWhole ? 'X' : 'XX';
  const refLeg = xxWhole ? rl.text + rl.note : `${n(h.prevPrice)}→${n(h.term)}`;
  const brokenCn = h.xx.refLastSubBroken && h.parentKey !== 'combination' ? `；因已越过末腿起点 ${n(h.prevPrice)}，改按整段度量` : '';
  const threeElim = pd && h.lean !== 'three' && !pd.survivors.some((c) => c.key === 'impulse');
  const bElim = pd && h.lean !== 'b' && !pd.survivors.some((c) => c.key === 'flat' || c.key === 'zigzag');
  const L = [];
  L.push(`- **${xName} 连接浪**${main('xx')}：按${xxWhole ? '整段 W' : '上一子浪'}（${refLeg}）测算${brokenCn}，常见走到 20%–61.8%（对应上表 \`大级别 ${xName} 浪${bounceCn} 20% / 38.2% / 61.8%\`）；不越过前极值 ${n(h.startPrice)} 都仍属中继${bounceCn}。`);
  if (bElim) {
    L.push(`- **B ${bounceCn}**（当前已排除）：结构不满足更大一级平台/锯齿的 B 浪条件。`);
  } else {
    L.push(`- **B ${bounceCn}**${main('b')}：按整段（${rl.text + rl.note}）测算，常见走到 50%–70%（对应上表 \`大级别 B 浪${bounceCn} 50% / 61.8% / 70%\`）；${h.b.timing}。`);
  }
  if (threeElim) {
    L.push(`- **推动 3 浪（转势，当前已排除）**：须${bounceCn}内部先走出清晰五浪才成立；若后续走成五浪，则趋势${h.structDown ? '翻多' : '翻空'}、不再受上方回撤上限约束。`);
  } else {
    L.push(`- **推动 3 浪（转势）**${main('three')}：须${bounceCn}内部走成五浪；成立则趋势${h.structDown ? '翻多' : '翻空'}，不设回撤${h.structDown ? '上限' : '下限'}（上表 38.2%–61.8% 仅作参考）。`);
  }
  const fmtDown = (arr, refFrom, refTo, refAmp, refCn) => {
    const pos = arr.filter((t) => t.price > 0);
    const ratiosStr = pos.map((t) => t.ratio).join('/');
    const pricesStr = pos.map((t) => n(t.price)).join(' / ');
    const hasLog = pos.length < arr.length && refFrom > 0 && refTo > 0 && h.anchor > 0;
    const logPrices = hasLog
      ? arr.map((t) => n(h.anchor * ((refTo / refFrom) ** t.ratio))).join(' / ')
      : '';
    if (pos.length === arr.length) {
      return `按算术 ${ratiosStr} 倍（${refCn}，幅 ${n(refAmp)}）看 **${pricesStr}**`;
    }
    if (pos.length > 0) {
      return hasLog
        ? `按算术 ${ratiosStr} 倍看 **${pricesStr}**（更高倍数线性已落至 0 以下，改按对数等比 0.618/1/1.618 倍参考 **${logPrices}**）`
        : `按算术 ${ratiosStr} 倍看 **${pricesStr}**`;
    }
    return hasLog
      ? `因前段跌幅较大、线性等幅已落至 0 以下，改按对数等比 0.618/1/1.618 倍参考 **${logPrices}**`
      : `按算术等幅（幅 ${n(refAmp)}）已落至 0 以下`;
  };
  const px = (arr) => arr.filter((t) => t.price > 0).map((t) => n(t.price)).join(' / ');
  const shiftCn = h.structDown ? '上移' : '下移';
  const peakCn = h.structDown ? '见顶' : '见底';
  const fromCn = `若${bounceCn}在 **${n(h.anchor)}** 附近${peakCn}（继续延伸则目标随之${shiftCn}）`;
  const same = px(h.xx.down) === px(h.b.down) && h.xx.downRef === h.b.downRef;
  const xxFrom = xxWhole ? h.startPrice : h.prevPrice;
  const tail = same
    ? `后续 ${h.xx.aftermath.slice(0, 3)}（${xName} 之后）/ ${h.b.aftermath.slice(0, 3)}（B 之后）${fmtDown(h.b.down, h.startPrice, h.term, h.b.downRef, h.b.downRefCn)}`
    : `后续 ${h.xx.aftermath}${fmtDown(h.xx.down, xxFrom, h.term, h.xx.downRef, h.xx.downRefCn)}；${h.b.aftermath}${fmtDown(h.b.down, h.startPrice, h.term, h.b.downRef, h.b.downRefCn)}`;
  L.push('');
  L.push(`**${bounceCn}走完之后**：${fromCn}，${tail}。${hasAxis2 ? '轴②各情景的下一腿目标见上表。' : ''}`);
  return L;
}

/**
 * 轴③「接下来往哪、何时」：价位梯子为全报告唯一的点位权威（slim-wave-tree-report）；
 * 短线支撑/阻力、大方向情景、走完之后、进行中腿条件段落、时间窗各一次。
 */
function renderAxis3(tree, pricePrecision, meta = null, { verbose = false, hasAxis2 = true } = {}) {
  const a = tree && tree.assessment;
  if (!a) return '';
  const prec = pricePrecision == null ? tree.pricePrecision : pricePrecision;
  const n = (v) => formatPrice(v, prec);
  const L = [];
  L.push('# 轴③ 接下来往哪、何时');
  L.push('');
  L.push('> 关键价位按高低排列（价差 ≤0.03% 合并为一档），以 **▶ 现价** 分上下；其它节只引用数字，不重列梯度。');
  L.push('');
  const ladder = renderPriceLadder(collectPriceLevels(tree, meta), n);
  if (ladder) { L.push(ladder); L.push(''); }
  const ips = tree.inProgressStruct;
  const nr = ips && ips.pullback && ips.pullback.narrative;
  if (ips && ips.retraceTargets && !ips.pullback) {
    L.push(`回撤位按${ips.structUp ? '上冲' : '下跌'}段 ${n(ips.invalidation)}→${n(ips.swingExtreme.price)} 计（${n(ips.swingExtreme.price)} 为暂定极值、仍在延伸，再创${ips.structUp ? '新高' : '新低'}则随之平移）。`);
  }
  const nt = a.nearTerm;
  // 延伸中且近端腿就是摆动段：其回撤位已在梯子里，"站上/压在 0.382 才算好转"对仍在创新高的走势不成立
  const ntSameSwing = nt && ips && ips.retraceTargets && Math.abs(nt.to - ips.swingExtreme.price) < 1e-9;
  if (nt && nt.levels && nt.levels.length === 3 && !ntSameSwing) {
    const lv = nt.levels;
    const span = `${n(nt.from)}→${n(nt.to)}`;
    const closeNow = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
    if (a.bounceHyp && !a.bounceHyp.structDown) {
      if (closeNow != null && closeNow > lv[2].price) {
        L.push(`近端：现价 **${n(closeNow)}** 已升破 **${n(lv[2].price)}**；须重压在 **${n(lv[0].price)}** 之下才算继续走弱，否则上测失效位 **${n(a.invalidation)}**（${n(lv[1].price)} 为 50% 分水岭：收复未过半偏弱、过半转强）。`);
      } else if (closeNow != null && closeNow <= lv[0].price) {
        L.push(`短线阻力：若从低点反抽 ${span}，先看 **${n(lv[0].price)}**（收复 38.2%）～**${n(lv[2].price)}**（收复 61.8%），中间 **${n(lv[1].price)}**（收复 50%）是强弱分水岭——压在下方代表反抽未过半、空头占优，站上则跌幅收复过半、短线转强；受阻则回调延续，升破 **${n(a.invalidation)}** 则回调研判作废。`);
      } else {
        L.push(`近端：压在 **${n(lv[0].price)}** 之下才算继续走弱，否则反抽 **${n(lv[2].price)}**（${n(lv[1].price)} 为 50% 分水岭：收复未过半偏弱、过半转强）。`);
      }
    } else if (closeNow != null && closeNow < lv[2].price) {
      L.push(`近端：现价 **${n(closeNow)}** 已跌破 **${n(lv[2].price)}**；须重站 **${n(lv[0].price)}** 才算好转，否则下测失效位 **${n(a.invalidation)}**（${n(lv[1].price)} 为 50% 分水岭：回吐未过半偏强、过半转弱）。`);
    } else if (closeNow != null && closeNow >= lv[0].price) {
      L.push(`短线支撑：若从高点回踩 ${span}，先看 **${n(lv[0].price)}**（回吐 38.2%）～**${n(lv[2].price)}**（回吐 61.8%），中间 **${n(lv[1].price)}**（回吐 50%）是强弱分水岭——守住代表回吐未过半、多头占优，跌破则涨幅回吐过半、短线转弱；守住区间则反弹延续，跌破 **${n(a.invalidation)}** 则反弹研判作废。`);
    } else {
      L.push(`近端：站上 **${n(lv[0].price)}** 才算真正好转，否则回落 **${n(lv[2].price)}**（${n(lv[1].price)} 为 50% 分水岭：回吐未过半偏强、过半转弱）。`);
    }
  }
  if (a.channel && a.channel.exitHint) L.push(`通道提示：${a.channel.exitHint}。`);
  L.push('');
  if (a.bounceHyp) {
    const pd = deriveParentDegree(tree);
    L.push(`## ${a.bounceHyp.structDown ? '反弹' : '回调'}方向与情景（数字见上表）`);
    L.push('');
    L.push(...renderIdentityNotes(a.bounceHyp, n, { hasAxis2, pd }));
    L.push('');
  }
  const condFull = nr ? renderPullbackTargets(nr, prec, { compact: true }) : '';
  const condPlain = nr && !verbose ? renderPullbackTargetsPlain(nr, prec) : '';
  if (verbose ? condFull : (condPlain || condFull)) {
    L.push('## 进行中腿的条件目标');
    L.push('');
    if (verbose) {
      L.push(condFull);
    } else {
      if (condPlain) { L.push(condPlain); L.push(''); }
      if (condFull) L.push(wrapDetails('展开各形态倍数、指引线与失效价', condFull));
    }
    L.push('');
  }
  if (a.fibTimeWindows && a.fibTimeWindows.length) {
    L.push(`**可能的转折时间窗**（多组历史高低点的斐波时间共振，仅辅助参考）：${a.fibTimeWindows.map((w) => `**${fmtTime(w.ts * 1000)}**（${w.count}组共振）`).join('、')}——留意在此前后若触及上方阻力或下方支撑，是否出现阶段拐点。`);
    L.push('');
  }
  return L.join('\n');
}

/**
 * 「给我的数法打分」：用户手动指定一组宏观点（W-X-Y 之类），逐条评估它在各匹配形态下
 * 的规则是否通过、文法是否成立，按拟合分排序返回。用来回答「我这个数法行不行」。
 *
 * @param macroPoints [{price,type,index,timestamp}] 用户指定的浪型端点（交替 H/L）
 * @param finePivots  细枢轴全集（用于文法：判断每条腿的子结构）
 */
function evaluateExplicitCount(macroPoints, finePivots, candles, options = {}) {
  const opts = { ...options, beamK: options.beamK || 3, maxDepth: options.maxDepth || 4, cache: new Map() };
  const start = macroPoints[0];
  const end = macroPoints[macroPoints.length - 1];
  const direction = end.price >= start.price ? 'up' : 'down';
  const results = [];

  for (const pat of PATTERNS) {
    if (pat.points !== macroPoints.length) continue;
    const seq = seqOf(direction, pat.points);
    if (!macroPoints.every((p, i) => p.type === seq[i])) continue;

    const measures = computeMeasures(macroPoints, direction, candles);
    const ctx = { points: macroPoints, direction, candles, measures };
    const m = pat.build(direction);
    let score = scoreCandidate(ctx, m);
    const ruleResults = m.rules.map((r) => {
      const res = safeTest(r, ctx);
      return { id:r.id,desc: r.desc, source:r.source || 'manual', pass: res.pass, status:res.undetermined?'pending':res.pass?'passed':'failed',overshoot: res.overshoot };
    });

    // 文法：与 decompose 共用同一套位置角色判定（enforce-strict-wave-grammar）
    const legFines = pat.childRoles.map((_, i) => sliceFine(finePivots, macroPoints[i], macroPoints[i + 1]));
    const ev = evaluateChildRoles(pat, legFines, candles, 0, opts);
    score=resolveParentPathRules(score,macroPoints,ev.children,direction,candles);
    for(const result of ruleResults.filter(r=>r.status==='pending')) {
      if(score.pendingRules.some(r=>r.id===result.id)) continue;
      const failure=score.failed.find(r=>r.id===result.id);
      result.pass=!failure;result.status=failure?'failed':'passed';result.overshoot=failure?failure.overshoot:0;
    }
    const grammarViolations = ev.violations;
    const legNotes = ev.notes.map((n) => n.desc);
    const auxNotes = [...(score.auxFailed || []), ...(ev.auxNotes || [])];

    const total = {
      tier1: score.tier1 + grammarViolations,
      tier2: score.tier2 + grammarViolations * GRAMMAR_OVERSHOOT,
      severe:score.severe,
      tier3: score.tier3,
      guideHits: score.guideHits,
      auxiliary: auxNotes.length,
      tier4: 0,
      complexity: patternComplexity(pat.id),
    };
    total.evidenceMode=!!opts.evidenceMode;total.pendingRules=score.pendingRules;
    total.pendingRoles = ev.pendingRoles;
    total.provenRoles=ev.provenRoles;
    total.requiredRoles=ev.requiredRoles;
    total.unavailableRoles=ev.unavailableRoles||0;
    total.waivedRoles=ev.waivedRoles||0;
    total.pendingRatio=pendingRatioOf(ev);
    total.verificationStatus = scopedVerification(score,ev,m,false);
    results.push({ patternId: pat.id, label: m.label, ruleResults, grammarViolations, legNotes, auxNotes: auxNotes.map((n) => ({ id: n.id, desc: n.desc, basisRef: n.basisRef || n.basis || null })), evidence:ev.evidence, verificationStatus:total.verificationStatus, total, guidelineHits: score.hits.length, guidelineTotal: score.guidelineTotal });
  }

  results.sort((a, b) => compareCandidates(a.total, b.total));

  // 当前反弹身份研判：反弹 = 用户结构终点 → 最新细枢轴；性格用 legCharacter
  let bounceHyp = null;
  let nearTerm = null;
  const term = macroPoints[macroPoints.length - 1];
  const edge = finePivots && finePivots.length ? finePivots[finePivots.length - 1] : null;
  const subsequentCrossesTerm = (finePivots || []).some(p=>p.index>term.index && (term.type==='L' ? p.price<term.price : p.price>term.price));
  // A historical substructure followed by another leg is not the entire current bounce.
  if (edge && edge.index > term.index && !subsequentCrossesTerm) {
    const lo = Math.min(term.index, edge.index);
    const hi = Math.max(term.index, edge.index);
    const bounceFine = finePivots.filter((x) => x.index >= lo && x.index <= hi);
    let bounceChar = null;
    if (bounceFine.length >= MIN_POINTS[CORRECTIVE]) {
      bounceChar = legCharacter(bounceFine, candles, 0, { beamK: 3, maxDepth: 4 }).character;
    }
    const swing = bounceFine.reduce((m, x) => (term.type === 'L' ? (x.price > m ? x.price : m) : (x.price < m ? x.price : m)), term.price);
    const best = results.find((r) => r.total.tier1 === 0) || null;
    bounceHyp = bounceHypotheses(macroPoints, bounceChar, swing, { truncated: !!best && book.isTruncated({ patternId: best.patternId, points: macroPoints, direction }) });
    nearTerm = nearTermTrigger(term, finePivots);
  }
  return { direction, results, bounceHyp, nearTerm };
}

/**
 * 从一串价格构造宏观点（类型按交替推断：若首价高于次价则起于 H，否则起于 L），
 * 每个点定位到最接近的 K 线高/低点。供 --count 让用户直接喂自己的数法。
 */
function pointsFromPrices(prices, candles) {
  if (!Array.isArray(prices) || prices.length < 2) return null;
  const startH = prices[0] > prices[1];
  return prices.map((price, i) => {
    const type = ((i % 2 === 0) === startH) ? 'H' : 'L';
    let bi = -1;
    let bd = Infinity;
    for (let idx = 0; idx < candles.length; idx += 1) {
      const v = type === 'H' ? candles[idx].high : candles[idx].low;
      const d = Math.abs(v - price);
      if (d < bd) { bd = d; bi = idx; }
    }
    return { index: bi, type, price, timestamp: candles[bi] ? candles[bi].timestamp : 0 };
  });
}

/**
 * 「给我的数法打分」的大白话渲染。
 */
function renderExplicitVerdict(evalResult, pricePrecision) {
  const L = [];
  if (evalResult.results.length === 0) {
    return '这组点数不匹配任何已知形态（点数或高低点类型对不上）。';
  }
  L.push(`方向：${evalResult.direction === 'up' ? '上涨' : '下跌'}　可套用的形态（按拟合优劣排序）：`);
  evalResult.results.forEach((r, idx) => {
    const clean = r.total.tier1 === 0;
    L.push('');
    L.push(`${idx + 1}. **${r.label}** —— ${clean ? (r.verificationStatus === 'verified' ? '✅ 结构已验证' : '⏳ 价格规则通过，子浪待验证') : `❌ 有 ${r.total.tier1} 处不符`}`);
    (r.evidence || []).forEach(e => L.push('- '+e.legLabel+' '+e.role+'：'+e.status+'；'+(e.attempts || []).map(a => a.timeframe+' '+a.status).join(' → ')+'；'+(e.reason || '')));
    r.ruleResults.forEach((rr) => {
      const aux = rr.source === 'auxiliary';
      L.push(`   - ${rr.pass ? '✔' : (aux ? 'ℹ' : '✗')} ${rr.desc}${rr.pass ? '' : `（越界约 ${(rr.overshoot * 100).toFixed(0)}%${aux ? '；辅助条款，不计违规' : ''}）`}`);
    });
    if (r.grammarViolations > 0) r.legNotes.forEach((n) => L.push(`   - ✗ ${n}`));
    (r.auxNotes || []).filter((n) => !r.ruleResults.some((rr) => rr.id === n.id)).forEach((n) => L.push(`   - ℹ 辅助：${n.desc}（不计违规）`));
  });
  if (evalResult.bounceHyp) {
    L.push('');
    L.push(`#### 按这个数法，当前${evalResult.bounceHyp.structDown ? '反弹' : '回调'}的三种身份`);
    L.push('');
    L.push(renderBounceHypotheses(evalResult.bounceHyp, evalResult.nearTerm, pricePrecision));
  }
  return L.join('\n');
}

/**
 * 调试用：把计数树主链渲染成缩进文本（M4 的正式报告在后续里程碑）。
 */
function renderTreeText(node, depth = 0, pricePrecision) {
  const pad = '  '.repeat(depth);
  if (depth === 0 && node && node.inProgress) {
    const ip = node.inProgress;
    const tg = ip.fibTargets.map((t) => `${t.mult}×→${formatPrice(t.price, pricePrecision)}`).join(', ');
    const head = `⏳ 当前进行中浪（未确认）：${formatPrice(ip.from.price, pricePrecision)}→${formatPrice(ip.to.price, pricePrecision)}（末腿${ip.currentLegDir}）｜预期(${ip.note}) ${tg}`;
    return `${head}\n${renderTreeText({ ...node, inProgress: undefined }, depth, pricePrecision)}`;
  }
  if (!node || node.isLeaf) {
    const seg = node && node.segFine;
    const rng = seg && seg.length ? `${formatPrice(seg[0].price, pricePrecision)}→${formatPrice(seg[seg.length - 1].price, pricePrecision)}` : '';
    return `${pad}· 末级/不可再分 ${rng}`;
  }
  const p = node.primary;
  const s = p.score;
  const tag = s.verificationStatus === 'pending' ? '子浪待验证' : s.tier1 > 0 ? `违规×${s.tier1}` : '已验证';
  const marks = [];
  if (p.status === '进行中') marks.push(`进行中(第${p.currentWave}/共${p.totalWaves}浪)`);
  if (s.tier4) marks.push(`跨级别+${s.tier4}`);
  if (p.truncated) marks.push('衰竭');
  if (p.volumeNote) marks.push(p.volumeNote);
  const suffix = marks.length ? ` 《${marks.join('；')}》` : '';
  const lines = [`${pad}${p.manual.label} · ${p.direction} [${tag}, 越界${s.tier2.toFixed(3)}, 指引${p.score.hits.length}/${p.score.guidelineTotal}] ${formatPrice(p.points[0].price, pricePrecision)}→${formatPrice(p.points[p.points.length - 1].price, pricePrecision)}${suffix}`];
  if (p.expectation) {
    const tg = p.expectation.fibTargets.map((t) => `${t.mult}×→${formatPrice(t.price, pricePrecision)}`).join(', ');
    lines.push(`${'  '.repeat(depth + 1)}↳ 预期(${p.expectation.note})：末腿${p.expectation.currentLegDir}，完成区间 ${tg}`);
  }
  for (const child of p.children) lines.push(renderTreeText(child, depth + 1, pricePrecision));
  return lines.join('\n');
}

// ============================================================
// 7. 输出（Q13）：JSON 计数树 schema + Markdown 报告 + CLI
// ============================================================

const fs = require('fs/promises');

function pad2(n) { return String(n).padStart(2, '0'); }

function fmtTime(input, offsetHours = 8) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return String(input);
  const s = new Date(d.getTime() + offsetHours * 3600 * 1000);
  return `${s.getUTCFullYear()}-${pad2(s.getUTCMonth() + 1)}-${pad2(s.getUTCDate())} ${pad2(s.getUTCHours())}:${pad2(s.getUTCMinutes())}`;
}

// 秒级时间戳：YYYY-MM-DD HH:mm:ss（默认 UTC+8），报告头用
function fmtTimeSec(input, offsetHours = 8) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return String(input);
  const s = new Date(d.getTime() + offsetHours * 3600 * 1000);
  return `${s.getUTCFullYear()}-${pad2(s.getUTCMonth() + 1)}-${pad2(s.getUTCDate())} ${pad2(s.getUTCHours())}:${pad2(s.getUTCMinutes())}:${pad2(s.getUTCSeconds())}`;
}

// 报告头（分析报告元信息块）
function renderReportMeta(meta) {
  const px = (v) => formatPrice(v, meta && meta.pricePrecision);
  const L = [];
  // add-stock-data-sources D6：股票按交易所时区显示区间；日线时间戳即交易日（UTC 零点），只显示日期
  const mk = meta.market && marketData.MARKETS[meta.market];
  const stockTz = mk && mk.tz;
  L.push(`- 品种：${meta.product}${meta.binanceSymbol ? `（Binance 现货 ${meta.binanceSymbol}，USDT 计价）` : ''}${meta.name ? ` ${meta.name}` : ''}`);
  L.push(`- 周期：${meta.timeframe}`);
  if (stockTz) {
    L.push(`- 时间范围（${mk.tzLabel}）：${marketData.fmtTimeInTz(meta.startUtc, stockTz)} ~ ${marketData.fmtTimeInTz(meta.endUtc, stockTz)}`);
  } else {
    L.push(`- 时间范围（UTC+8）：${fmtTimeSec(meta.startUtc)} ~ ${fmtTimeSec(meta.endUtc)}`);
  }
  L.push(`- 样本数量：${meta.sampleCount} 根K线`);
  L.push(`- 区间最高/最低：${px(meta.rangeHigh)} / ${px(meta.rangeLow)}`);
  if (meta.lastClose != null) {
    const when = stockTz
      ? `${new Date(meta.lastCloseTs * 1000).toISOString().slice(0, 10)} 交易日`
      : `${fmtTimeSec(meta.lastCloseTs * 1000)} UTC+8`;
    L.push(`- 最新收盘：${px(meta.lastClose)}（${when}）`);
  }
  L.push(`- 生成时间：${fmtTimeSec(meta.generatedAtUtc)}（UTC+8）`);
  L.push(`- 数据来源：${meta.source}`);
  if (meta.spikes && meta.spikes.length) {
    L.push('- 扎针：结构 ≥2×ATR(14) 或价格 50% / 2 倍；量能 ≥5 倍为有量扎针（工程设定，书无量化标准）。');
    for (const s of meta.spikes) L.push(`- 扎针：${spikeDetection.formatSpike(s, px)}`);
  }
  return L.join('\n');
}

// 文件名用的紧凑时间戳：YYYYMMDDHHmm（默认 UTC+8）
function stampCompact(input, offsetHours = 8) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const s = new Date(d.getTime() + offsetHours * 3600 * 1000);
  return `${s.getUTCFullYear()}${pad2(s.getUTCMonth() + 1)}${pad2(s.getUTCDate())}${pad2(s.getUTCHours())}${pad2(s.getUTCMinutes())}`;
}

function waveLabelsFor(patternId) {
  if (isDrivingPattern(patternId)) return ['1', '2', '3', '4', '5'];
  if (patternId === 'zigzag-double' || patternId === 'sideways-double') return ['w', 'x', 'y'];
  if (patternId === 'zigzag-triple' || patternId === 'sideways-triple') return ['w', 'x', 'y', 'xx', 'z'];
  return ['a', 'b', 'c', 'd', 'e']; // 单锯齿/平台/三角
}

/**
 * 计数树节点序列化（Q13 schema）。alternates 只做浅层（label + fitScore），避免体积爆炸。
 */
function serializeNode(node, depth, waveLabel, recursionDepth = 0) {
  if (!node || node.isLeaf) {
    const seg = node && node.segFine;
    return {
      isLeaf: true, degree: depth, recursionDepth, waveIndexInParent: waveLabel, status: '末级/不可再分', timeframe:node && node.timeframe || null, role:node && node.role, verificationStatus:'pending', resolutionBoundary:!!(node && node.resolutionBoundary), verificationReason:node && node.verificationReason,
      from: seg && seg[0] ? seg[0].price : null,
      to: seg && seg.length ? seg[seg.length - 1].price : null,
    };
  }
  const p = node.primary;
  const labels = waveLabelsFor(p.patternId);
  return {
    isLeaf: false, degree: depth, recursionDepth, waveIndexInParent: waveLabel,
    patternId: p.patternId, label: p.manual.label, direction: p.direction,
    timeframe:p.timeframe || node.timeframe || null, verificationStatus:p.score.verificationStatus || 'pending', evidence:p.evidence || [],
    points: p.points.map((pt) => ({ price: pt.price, type: pt.type, index: pt.index, timestamp: pt.timestamp, provisional: pt.provisional || undefined })),
    fitScore: {
      tier1: p.score.tier1, tier2: p.score.tier2, tier3: p.score.tier3, tier4: p.score.tier4, auxiliary: p.score.auxiliary || 0, auxNotes: candidateAuxiliary(p),
      pendingRoles:p.score.pendingRoles || 0, pendingRatio:p.score.pendingRatio || 0,
      grammarViolations: p.score.grammarViolations, penalized: p.score.penalized, pendingRules:p.score.pendingRules || [],
      violations: p.score.failed, guidelineHits: p.score.hits.length, guidelineTotal: p.score.guidelineTotal,
    },
    status: p.status || book.COMPLETION_CN[book.completion(p)], completionStatus:book.completion(p),
    verificationScope:p.verificationScope || null, completionEvidence:p.completionEvidence || null, sourceLimitations:p.sourceLimitations || [],
    currentWave: p.currentWave, totalWaves: p.totalWaves,
    expectation: p.expectation || null,
    truncated: !!p.truncated, volumeNote: p.volumeNote || null,
    children: p.children.map((c, i) => serializeNode(c, depth + book.childDegreeOffset(p.patternId,i), labels[i] || String(i + 1), recursionDepth+1)),
    // 顶层 alternates 现在可能很多（供排名表按形态去重全列，见 decompose 顶层不截断），
    // 序列化时按形态去重、只留每族最优代表、上限 8，避免 JSON 体积爆炸。
    alternates: dedupeAlternatesForSerialize(node.alternates).map((a) => ({
      patternId: a.patternId, label: a.manual.label, direction: a.direction,
      timeframe:a.timeframe || null, verificationStatus:a.score.verificationStatus || 'pending',
      fitScore: { tier1: a.score.tier1, tier2: a.score.tier2, tier3: a.score.tier3, tier4: a.score.tier4, auxiliary: a.score.auxiliary || 0 },
    })),
  };
}

// 序列化用：alternates 按 patternId 去重（保留分最高的代表，node.alternates 已按分排序）、上限 8。
function dedupeAlternatesForSerialize(alts) {
  const seen = new Set();
  const out = [];
  for (const a of alts || []) {
    if (seen.has(a.patternId)) continue;
    seen.add(a.patternId);
    out.push(a);
    if (out.length >= 8) break;
  }
  return out;
}

function serializeTree(tree) {
  const root = serializeNode(tree, 0, null);
  root.verification = tree && tree.verification || null;
  if (tree && tree.channel) {
    root.channel = {
      channelType: tree.channel.channelType,
      baseAt: tree.channel.baseAt,
      railAt: tree.channel.railAt,
      note: tree.channel.note,
      exitHint: tree.channel.exitHint,
    };
  }
  if (tree && Array.isArray(tree.fibTimeWindows) && tree.fibTimeWindows.length) {
    root.fibTimeWindows = tree.fibTimeWindows.map((w) => ({ bar: w.bar, count: w.count, timestamp: w.ts }));
  }
  if (tree && tree.inProgress) {
    root.inProgress = {
      from: tree.inProgress.from.price, to: tree.inProgress.to.price,
      currentLegDir: tree.inProgress.currentLegDir, note: tree.inProgress.note,
      fibTargets: tree.inProgress.fibTargets,
    };
  }
  return root;
}

// 形态 id → 大白话名称（藏掉英文与打分术语）
function plainLabel(patternId) {
  const map = {
    'impulse-strict': '五浪推动',
    'diagonal-leading': '引导楔形驱动',
    'diagonal-ending': '终结楔形驱动',
    'diagonal-ending-expanding': '扩散终结楔形（待补专章）',
    zigzag: '锯齿型调整（a-b-c）',
    'zigzag-double': '双锯齿（w-x-y）',
    'zigzag-triple': '三锯齿（w-x-y-xx-z）',
    flat: '平台型调整（a-b-c）',
    'flat-regular': '规则平台形',
    'flat-expanded': '扩散平台形',
    'flat-running': '顺势平台形',
    'sideways-double': '双重横向整理（w-x-y）',
    'sideways-triple': '三重横向整理（w-x-y-xx-z）',
    triangle: '收缩三角形（a-b-c-d-e）',
  };
  return map[patternId] || patternId;
}

/**
 * 大白话版：降级为 TL;DR（consolidate-report-by-theme §6.1/D3）——只留一句大局、一句
 * 当前处境、指向轴②/轴③，不再整体复述三轴明细（拆成几大段/现在走到哪了/接下来可能到哪/
 * 转折时间窗均已删除，内容分别归轴①②③权威呈现）。
 */
function renderNarrative(meta, tree, pricePrecision) {
  const L = [];
  const dirCn = (d) => (d === 'up' ? '上涨' : '下跌');
  const px = (v) => formatPrice(v, pricePrecision == null ? (meta && meta.pricePrecision) : pricePrecision);
  L.push('# BTC 数浪（大白话版，TL;DR）');
  L.push('');

  if (!tree || tree.isLeaf || !tree.primary) {
    L.push('数据不足，暂时数不出浪型。');
    return L.join('\n');
  }

  const p = tree.primary;
  const a = p.points[0];
  const b = p.points[p.points.length - 1];
  if (countInvalid(p)) L.push(`大局：从 **${px(a.price)}** 到 **${px(b.price)}**，${NO_LEGAL_COUNT_CN}；违规最轻的读法是 **${plainLabel(p.patternId)}**，方向 **${dirCn(p.direction)}**，仅供对照（细节见轴①）。`);
  else L.push(`大局：从 **${px(a.price)}** 到 **${px(b.price)}**，整段走势最像一个 **${plainLabel(p.patternId)}**，方向 **${dirCn(p.direction)}**（细节与备选见轴①）。`);
  L.push('');

  const ips = tree.inProgressStruct;
  if (ips) {
    const ext = ips.swingExtreme;
    const hasPb = !!(ips.pullback && ips.pullback.to.index !== ext.index);
    const nowPt = hasPb ? ips.pullback.to : ext;
    const moveCn = ips.structUp ? '上冲' : '下跌';
    const pbVerb = ips.structUp ? '回落' : '反抽';
    let line = `当前处境：**${px(b.price)}** 之后先${moveCn}到 **${px(ext.price)}**`;
    line += hasPb ? `，之后${pbVerb}到 **${px(nowPt.price)}**（今天）` : `（仍在创新${ips.structUp ? '高' : '低'}）`;
    line += '，具体结构见轴②，目标价与时间窗见轴③。';
    L.push(line);
  } else if (tree.inProgress) {
    L.push('当前处境：仍有一段还没走完的行情，具体结构见轴②，目标价见轴③。');
  } else {
    L.push('当前处境：这套结构大致已走完最后一浪，暂无明显在建的新腿。');
  }
  L.push('');
  return L.join('\n');
}

// brief-report-summary：报告开头的 4 条波浪分析简报（D2 数据来源 / D3 措辞随主选身份 / D4 周期名）。
// 每个数字都取自既有派生（ranked / inProgressStruct / assessment.bounceHyp），不新增引擎计算。
const TF_CN = { '5m': '5分钟线', '15m': '15分钟线', '1h': '1小时线', '4h': '4小时线', '1d': '日线', '1w': '周线', '1m': '月线', '1y': '年线' };

function renderBriefTitle(meta) {
  const product = String((meta && meta.product) || '').replace(/-/g, '/');
  const tf = (meta && meta.timeframe) || '';
  return `# ${product}${meta && meta.name ? ` ${meta.name}` : ''} ${TF_CN[tf] || tf}波浪分析简报`;
}

// withTitle=false 时只输出简报正文，供主报告把元信息插在标题与正文之间。
// withDisclaimer=false 时省略结尾免责声明（供双层简报合并后只在底部输出一条）。
function renderBrief(meta, tree, { withTitle = true, withDisclaimer = true } = {}) {
  const px = (v) => formatPrice(v, meta && meta.pricePrecision != null ? meta.pricePrecision : (tree && tree.pricePrecision));
  const L = [];
  if (withTitle) {
    L.push(renderBriefTitle(meta));
    L.push('');
  }
  const ranked = tree ? buildRankedCounts(tree) : null;
  const a = tree && tree.assessment;
  if (!ranked || !ranked.length || !a) {
    // 顶层区间=两极值之间；若它太短（如一波急涨急跌），引擎不再细拆，此时点明原因与对策
    const seg = tree && tree.isLeaf ? tree.segFine : null;
    if (seg && seg.length >= 2) {
      L.push(`区间最高/最低之间这一段（${px(seg[0].price)} → ${px(seg[seg.length - 1].price)}）太短，拆不出浪型。可把 --start 提前到更早的大级别高/低点再试；当前进行浪结构见下方技术细节（轴②）。`);
      return L.join('\n');
    }
    L.push('数据不足，暂时数不出浪型，详见下方技术细节。');
    return L.join('\n');
  }
  const down = a.structDir === 'down';
  const breakCn = down ? '跌破' : '升破';
  const bounceCn = down ? '反弹' : '回调';
  const pbCn = down ? '回调' : '反抽';

  // 1. 大局研判：主选形态 + 至多一行备选/框架B末浪延伸
  const [primary, ...alts] = ranked;
  const first = primary.legs[0];
  const last = primary.legs[primary.legs.length - 1];
  const moveCn = primary.direction === 'down' ? '下跌' : '上涨';
  // 主句形态名去括号保留英文与记法："单锯齿（Zigzag 5-3-5）"→"单锯齿 Zigzag 5-3-5"
  const fullLabel = primary.label.replace(/（(.+)）$/, ' $1');
  // 父级身份取 deriveParentDegree 幸存首位，与第 2 条 bounceHyp.lean 同源。
  // "新推动浪"候选只闸反弹、不闸大跌形态：驱动类大跌不能称作"之前的调整"，此时不写身份。
  const parentOf = (c) => {
    const pd = deriveParentDegree(tree, { patternId: c.patternId });
    const top = pd && pd.primary;
    return top && !(top.key === 'impulse' && isDrivingPattern(c.patternId)) ? top : null;
  };
  const h = a.bounceHyp;
  const ips = tree.inProgressStruct;
  const closeNow = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
  const pm = parentOf(primary);
  const wholeAmp = h && h.whole > 0 ? h.whole : Math.abs(first.from - last.to);
  const swingRecRatio = (ips && ips.swingExtreme && wholeAmp > 0)
    ? Math.abs(ips.swingExtreme.price - ips.invalidation) / wholeAmp
    : null;
  const swingRecPct = swingRecRatio != null ? Math.round(swingRecRatio * 100) : null;
  const beyondExtreme = Boolean(
    ips && ips.swingExtreme && closeNow != null
    && (ips.structUp ? closeNow > ips.swingExtreme.price : closeNow < ips.swingExtreme.price),
  );
  const shallowFiveWave = Boolean(
    primary.framing === 'A'
    && !countInvalid(primary)
    && pm && pm.key === 'impulse'
    && ips && ips.swingExtreme
    && ips.swingChar === 'driving'
    && swingRecRatio != null && swingRecRatio < 0.25
    && !beyondExtreme,
  );
  const recVerb = down ? '收复' : '回吐';
  const confirmVerb = down ? '突破' : '跌破';
  const mainMoveCn = down ? '主升' : '主跌';
  const role = pm ? `为主选${pm.key === 'impulse' ? '新推动浪之前的熊市调整' : ` ${pm.dropLabel} 浪`}，` : '';
  let state;
  if (countInvalid(primary)) state = `没有一种数法通过全部硬规则（按书§3.6须推翻假设、重新划分），违规最轻的读法是${fullLabel}`;
  else if (primary.framing === 'A') {
    const verCn = primary.verificationStatus === 'verified' ? '子浪已验证' : '子浪待验证';
    if (pm && pm.key !== 'impulse') {
      const contWave = pm.key === 'combination' ? ((h && h.lean === 'xx' && h.xx && h.xx.aftermath) || `Y 浪${moveCn}`) : `C 浪${moveCn}`;
      state = `${role}第一段已完成，结构为${fullLabel}（${verCn}）；大级别调整大概率未结束（${bounceCn}后仍有 ${contWave}风险）`;
    } else {
      state = `${role}已经完成，结构为${fullLabel}（${verCn}）`;
      if (shallowFiveWave) {
        state += `；但当前${bounceCn}仅${recVerb}前段 ${swingRecPct}%，五浪首段亦可仅为调整 a 腿，转势待${confirmVerb} ${px(ips.swingExtreme.price)} 确认`;
      }
    }
  } else if (primary.finalWaveInProgress) state = `${role}结构为${fullLabel}，但末浪可能仍在进行`;
  else state = `${role}结构为${fullLabel}，仍在建`;
  L.push(`1. 大局研判：${px(first.from)} → ${px(last.to)} 的整体${moveCn}${state}。`);
  const altParts = [];
  if (alts[0]) {
    // 备选只写成立的大级别身份；顶层"位置待定"的楔形按父级位置定名（A 浪只容引导楔形）
    const ap = parentOf(alts[0]);
    let name = briefPatternName(alts[0].label);
    if (name === '楔形' && ap && ap.dropLabel === 'A') name = '引导楔形';
    const shortCn = { combination: '联合调整', flat: '平台形', zigzag: '之字形' }[ap && ap.key];
    const altRole = !ap ? '' : ap.key === 'impulse'
      ? `（大级别新推动浪之前的调整，现${bounceCn}为 ${ap.curLabel}）`
      : `（大级别${shortCn} ${ap.dropLabel} 浪，现${bounceCn}为 ${ap.curLabel}）`;
    altParts.push(`备选：${name}${altRole}`);
  }
  const cb = alts.find((c) => c.finalWaveInProgress && c.projection && c.projection.length);
  const ext = cb ? cb.projection.filter((t) => t.price > 0) : [];
  if (ext.length && primary.framing === 'A') {
    const lastLeg = cb.legs[cb.legs.length - 1];
    const triggerPx = cb.invalidation != null ? cb.invalidation : a.invalidation;
    const peers = alts.filter((c) => c.finalWaveInProgress && c.invalidation === cb.invalidation && c.direction === cb.direction
      && c.legs && c.legs.length && c.legs[c.legs.length - 1].from === lastLeg.from);
    const peerNames = [...new Set([cb, ...peers].map((c) => briefPatternName(c.label)).filter(Boolean))].join('/');
    const peerLegNames = [...new Set([cb, ...peers].map((c) => c.legs[c.legs.length - 1].name).filter(Boolean))].join('/');
    const extLog = ext.some((t) => t.log) ? '，对数' : '';
    altParts.push(`若${breakCn} ${px(triggerPx)}，则按${peerNames}末浪（${peerLegNames} 浪，${px(lastLeg.from)} 起）未完看延伸（${ext.map((t) => px(t.price)).join(' / ')}${extLog}）`);
  }
  if (altParts.length) L.push(`   ${altParts.join('；')}。`);

  // 2. 当前浪型：起点 → 摆动极值 + 内部性格 + 主选身份 + 现处回调/延伸
  const lean = h ? h.lean : null;
  const leanCn = lean === 'three' ? '推动 3 浪（转势）' : lean === 'xx' ? 'X 连接浪（中继）' : lean === 'b' ? `B 浪（${bounceCn}）` : null;
  const hasAxis2 = !!(tree.currentWaveStructures && Array.isArray(tree.currentWaveStructures.structures) && tree.currentWaveStructures.structures.length);
  const unformed = !!(ips && ips.swingExtreme && !ips.swingChar && !hasAxis2);
  if (ips && ips.swingExtreme) {
    const hasPb = !!(ips.pullback && ips.pullback.to.index !== ips.swingExtreme.index);
    let line;
    if (unformed) {
      const recPct = swingRecPct;
      const recNote = recPct != null
        ? (down
          ? `，仅收复整段大跌（${px(first.from)}→${px(last.to)}）跌幅的 ${recPct}%`
          : `，仅回吐整段大涨（${px(first.from)}→${px(last.to)}）涨幅的 ${recPct}%`)
        : '';
      const startWord = down ? '短线反抽' : '短线回落';
      const stopWord = down ? '止跌' : '见顶';
      line = `2. 当前浪型：自${down ? '低点' : '高点'} ${px(ips.invalidation)} ${startWord}至 ${px(ips.swingExtreme.price)}${recNote}，内部结构尚未成形，不能确认已${stopWord}`;
      if (leanCn) line += `；暂按 ${leanCn}观察`;
    } else {
      const charCn = ips.swingChar === 'driving' ? '偏推动的 5 浪形态'
        : ips.swingChar === 'corrective' ? '偏调整的 3 波形态' : '结构待明的形态';
      const pat = swingPatternCn(ips);
      line = `2. 当前浪型：${px(ips.invalidation)} 启动的${bounceCn}（已至 ${px(ips.swingExtreme.price)}）内部走出${charCn}${pat ? `（${pat}）` : ''}`;
      if (leanCn) {
        line += (shallowFiveWave && lean === 'three')
          ? `，暂按大浪①（转势）与 X/B 调整首段 a 腿（中继）两可观察（仅${recVerb}前段 ${swingRecPct}%，须${confirmVerb} ${px(ips.swingExtreme.price)} 走${mainMoveCn}方偏转势）`
          : `，主选为 ${leanCn}`;
      }
    }
    // 现价越过摆动极值时，回调/反抽或已结束——与第 4 条"已站上/已跌破"同口径
    const close = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
    const extP = ips.swingExtreme.price;
    const beyond = close != null && (ips.structUp ? close > extP : close < extP);
    const cwsB = tree.currentWaveStructures;
    const usePeB = hasPb && cwsB && cwsB.ext === extP && isNoiseProvisionalTail(cwsB, ips);
    const pt = hasPb ? (usePeB ? cwsB.pullbackExtreme : ips.pullback.to) : null;
    // 引擎已把越过的新极值并入摆动段（track-live-swing-extreme），beyond 只剩旧 JSON 的兜底
    const amp = Math.abs(extP - ips.invalidation);
    const retreatFrac = close != null && amp > 0 ? (ips.structUp ? (extP - close) / amp : (close - extP) / amp) : 0;
    if (beyond) line += `，现 ${px(close)} 已${ips.structUp ? '越过' : '跌破'} ${px(extP)}，仍在延伸中。`;
    else if (hasPb) line += `，目前处于${pbCn}/震荡中（${lastPivotCn(pt, meta, px(pt.price))}${close != null ? `，现 ${px(close)}` : ''}）。`;
    else if (retreatFrac >= 0.382) line += `，现价 ${px(close)} 已从${ips.structUp ? '高点回落' : '低点反抽'}（回吐 ${(retreatFrac * 100).toFixed(0)}%，尚未确认新枢轴）。`;
    else line += '，仍在延伸中。';
    L.push(line);
  } else {
    L.push(`2. 当前浪型：${px(a.invalidation)} 之后暂无明显在建的新腿。`);
  }

  // 3. 核心生死线
  L.push(`3. 核心生死线（失效点）：${px(a.invalidation)}（${breakCn}须重评反弹及末浪延伸）。`);

  // 4. 关键目标与交易位置
  L.push('4. 关键目标与交易位置：');
  // 已被越过的阻力 / 已到的目标顺延到价位梯子中现价前方最近的档（slim-wave-tree-report）
  const ahead = closeNow == null ? [] : collectPriceLevels(tree, meta)
    .filter((lv) => !lv.now && (down ? lv.price > closeNow : lv.price < closeNow))
    .sort((x, y) => Math.abs(x.price - closeNow) - Math.abs(y.price - closeNow));
  const lvCn = (lv) => `${px(lv.price)}（${lv.tags.map((t) => t.replace(/（.*?）/g, '')).join('；')}）`;
  if (ips && ips.swingExtreme) {
    const ext = ips.swingExtreme.price;
    const amp = ext - ips.invalidation;
    const fib = ips.pullback && ips.pullback.fibTargets
      ? ips.pullback.fibTargets.filter((t) => t.mult === 0.5 || t.mult === 0.618).map((t) => t.price)
      : [0.5, 0.618].map((m) => ext - amp * m);
    fib.sort((x, y) => x - y);
    const zone = fib.map(px).join(' ~ ');
    const turnCn = lean === 'three'
      ? (shallowFiveWave ? '站稳开启 3 浪主升，此前仍防仅属调整 a 腿' : '站稳开启 3 浪主升')
      : '突破提示下一上涨腿，转势仍需推动结构验证';
    const turnCnDn = lean === 'three'
      ? (shallowFiveWave ? '跌破开启 3 浪主跌，此前仍防仅属调整 a 腿' : '跌破开启 3 浪主跌')
      : '跌破提示下一下跌腿，转势仍需推动结构验证';
    // 与最新收盘比对：区间已被穿越则点明失效，免得把早已跌破的支撑仍写成"低吸区"
    const close = meta && meta.lastClose != null ? Number(meta.lastClose) : null;
    if (down) {
      const zoneLabel = unformed ? '短线回踩支撑' : '回踩低吸区';
      const zoneNote = close != null && close < fib[0] ? `已跌破（现 ${px(close)}），${zoneLabel}失效` : zoneLabel;
      L.push(`   * 下预警/支撑：${zone}（${zoneNote}）`);
      if (close != null && close > ext && ahead.length) L.push(`   * 上阻力/突破：${lvCn(ahead[0])}（${px(ext)} 已站上，现 ${px(close)}）`);
      else L.push(`   * 上阻力/突破：${px(ext)}（${close != null && close > ext ? `已站上（现 ${px(close)}）` : turnCn}）`);
    } else {
      const zoneLabel = unformed ? '短线反抽阻力' : '反抽高抛区';
      const zoneNote = close != null && close > fib[fib.length - 1] ? `已升破（现 ${px(close)}），${zoneLabel}失效` : zoneLabel;
      L.push(`   * 上预警/阻力：${zone}（${zoneNote}）`);
      if (close != null && close < ext && ahead.length) L.push(`   * 下支撑/破位：${lvCn(ahead[0])}（${px(ext)} 已跌破，现 ${px(close)}）`);
      else L.push(`   * 下支撑/破位：${px(ext)}（${close != null && close < ext ? `已跌破（现 ${px(close)}）` : turnCnDn}）`);
    }
  }
  if (h) {
    const tg = (lean === 'three' ? h.three.targets : lean === 'b' ? h.b.targets : h.xx.targets).filter((t) => t.price > 0).slice(0, 3);
    // 本段摆动极值已越过的目标标"已到"（反弹已经摸到过，不再是前方目标）
    const swing = ips && ips.swingExtreme ? ips.swingExtreme.price : null;
    const reached = (p) => swing != null && (down ? p <= swing : p >= swing);
    const allReached = tg.length && tg.every((t) => reached(t.price));
    // 续行浪名取数据层 aftermath，与轴③、JSON 同源（XX→Z、整段 X→Y、B→C）
    const zNote = (lean === 'b' ? h.b.aftermath : h.xx.aftermath) || `${lean === 'b' ? 'C' : 'Y'} 浪${down ? '下跌' : '上涨'}`;
    const note = lean === 'three'
      ? (shallowFiveWave && ips && ips.swingExtreme
        ? `按转势推动 3 浪试算，须先${confirmVerb} ${px(ips.swingExtreme.price)} 确认，仅作参考${down ? '阻力' : '支撑'}`
        : `主选推动 3 浪，仅作参考${down ? '阻力' : '支撑'}`)
      : (allReached ? `主选 ${lean === 'b' ? 'B' : 'X'}；目标均已到，警惕 ${zNote}` : `主选 ${lean === 'b' ? 'B' : 'X'}；到位后警惕 ${zNote}`);
    if (allReached && lean !== 'three' && ahead.length) {
      L.push(`   * ${bounceCn}目标位：主选 ${lean === 'b' ? 'B' : 'X'} 的常见目标均已到；前方看 ${ahead.slice(0, 2).map(lvCn).join(' / ')}；警惕 ${zNote}`);
    } else {
      L.push(`   * ${bounceCn}目标位：${tg.map((t) => `${px(t.price)}${reached(t.price) ? '（已到）' : ''}`).join(' / ')}（${note}）`);
    }
  }
  // 条件触发的顺大势续行目标（路径A：反弹/回调走完后 Y/C 浪；路径B：直接跌破/升破失效点后的续行或末浪延伸）
  const contLines = [];
  const af = resolveAftermathTargets(h);
  if (af) {
    contLines.push(`     - 若${bounceCn}在 ${px(af.anchor)} 附近${down ? '见顶' : '见底'}后走 ${af.waveLabel}：${af.targets.map((t) => px(t.price)).join(' / ')}（${af.log ? '对数；' : ''}${bounceCn}若延续则同步${down ? '上移' : '下移'}）`);
  }
  const cwsStructs = tree.currentWaveStructures && Array.isArray(tree.currentWaveStructures.structures)
    ? tree.currentWaveStructures.structures : [];
  const directCont = cwsStructs.find((s) => s.tier1 === 0 && s.id === 'cont-impulse-3' && s.directContinuation);
  const dirProj = directCont && Array.isArray(directCont.projection)
    ? directCont.projection.filter((t) => t.price > 0) : [];
  if (dirProj.length) {
    contLines.push(`     - 若直接${breakCn} ${px(a.invalidation)}（直接续${down ? '跌' : '涨'}）：${dirProj.map((t) => px(t.price)).join(' / ')}${dirProj.some((t) => t.log) ? '（对数）' : ''}`);
  } else if (ext.length && primary.framing === 'A') {
    contLines.push(`     - 若直接${breakCn} ${px(a.invalidation)}（末浪延伸）：${ext.map((t) => px(t.price)).join(' / ')}${ext.some((t) => t.log) ? '（对数）' : ''}`);
  }
  if (contLines.length) {
    L.push(`   * ${down ? '下方下跌目标' : '上方延续目标'}（条件触发，仅比例参考）：`);
    L.push(...contLines);
  }
  // 止跌后反弹确认（rebound-start-confirmation）：只写最近一条未越过的确认线
  const rbcNr = ips && ips.pullback && ips.pullback.narrative;
  const rbc = rbcNr && rbcNr.reboundConfirmation;
  if (rbc && rbc.next) {
    const cn = REBOUND_LINE_CN[rbc.next.key];
    const what = typeof cn === 'function' ? cn(rbc, px, '') : cn;
    L.push(`   * 反弹确认：站上 ${px(rbc.next.price)}（${what.replace(/：.*$/, '')}；止跌低点 ${px(rbc.low.price)}）`);
  }
  if (withDisclaimer) {
    L.push('');
    L.push('> 以上为概率性推断，非投资建议；明细见下方技术细节。');
  }
  return L.join('\n');
}

// 形态简称取各形态自身标签（"推动浪（标准 Impulse）"→"推动浪"），与报告其余处叫法一致。
function patternShortName(patternId) {
  const pat = PATTERNS.find((p) => p.id === patternId);
  return pat ? briefPatternName(pat.build('up').label) : plainLabel(patternId);
}

// 摆动段（反弹/回落到摆动极值）整体读法："单锯齿，待确认"；无结构时返回 null。
function swingPatternCn(ips) {
  const up = ips && ips.upTree && ips.upTree.primary;
  if (!up) return null;
  return `${patternShortName(up.patternId)}，${up.score.verificationStatus === 'verified' ? '已验证' : '待确认'}`;
}

// 摆动段各腿：括号记号表示摆动段的内部子浪（级别随轴②读法而定，故不写死相对级别），附内部形态与子浪验证状态。
function swingLegsCn(ips, n) {
  const up = ips && ips.upTree && ips.upTree.primary;
  if (!up || !up.points || up.points.length < 2) return null;
  const labels = waveLabelsFor(up.patternId);
  return up.points.slice(1).map((p, i) => {
    const e = up.evidence && up.evidence[i];
    const name = e && e.adoptedPatternId ? ` ${patternShortName(e.adoptedPatternId)}` : '';
    const st = e && e.status === 'verified' ? ' ✅' : ' ⏳子浪待验证';
    return `(${labels[i] || i + 1}) ${n(up.points[i].price)} → ${n(p.price)}${name}${st}`;
  }).join(' ｜ ');
}

// 进行中段的终点是最后一个已确认枢轴而非现价：统一标成「最近低点/高点 @ 日期」，免得读者当成现价。
// prefix='回撤' 时标成「回撤低点/高点 @ 日期」，用于进行腿已走到的回撤极值。
function lastPivotCn(pt, meta, priceTxt = '', prefix = '最近') {
  const when = pt && pt.timestamp != null ? scopeTime(new Date(pt.timestamp * 1000).toISOString(), meta, 'bar') : null;
  return `${prefix}${pt && pt.type === 'H' ? '高点' : '低点'}${priceTxt ? ` ${priceTxt}` : ''}${when ? ` @ ${when}` : ''}`;
}

const PROVISIONAL_TAIL_MIN_RETRACE = 0.15;

// 过滤无意义的右端未确认边界尾点：仅当存在更极端的 pullbackExtreme，且末尾枢轴为 provisional、
// 对前段回撤的折返幅度不足 15% 时视为噪音（如刚开盘数分钟 K 线的小幅下影）。
function isNoiseProvisionalTail(cws, ips = null) {
  const pe = cws && cws.pullbackExtreme;
  const lp = cws && cws.lastPivot;
  if (!pe || !lp || Math.abs(pe.price - lp.price) <= 1e-9) return false;
  const pbTo = ips && ips.pullback && ips.pullback.to;
  const isProv = !!(lp.provisional || (pbTo && pbTo.provisional && Math.abs(pbTo.price - lp.price) <= 1e-9));
  if (!isProv) return false;
  const extPrice = Number.isFinite(cws.ext)
    ? cws.ext
    : (ips && ips.swingExtreme ? ips.swingExtreme.price : null);
  if (!Number.isFinite(extPrice)) return false;
  const pbAmp = Math.abs(pe.price - extPrice);
  if (!(pbAmp > 0)) return false;
  return Math.abs(lp.price - pe.price) / pbAmp < PROVISIONAL_TAIL_MIN_RETRACE;
}

// 轴②进行腿：终点=回撤极值；最后一个枢轴若不是它（回撤途中又反抽），另起一句标出，避免与腿终点混读。
function currentLegEndCn(cws, meta, n, ips = null) {
  const pe = cws && cws.pullbackExtreme;
  if (!pe) return null;
  const lp = cws.lastPivot;
  const ignoreLast = isNoiseProvisionalTail(cws, ips);
  const sameOrIgnored = !lp || lp.price === pe.price || ignoreLast;
  const prefix = sameOrIgnored ? '最近' : '回撤';
  const subTf = pe.tf && meta && pe.tf !== meta.timeframe ? pe.tf : null;
  const peMeta = subTf ? { ...meta, timeframe: subTf } : meta;
  const tfNote = subTf ? `，${subTf}` : '';
  return {
    price: pe.price,
    label: `${lastPivotCn(pe, peMeta, '', prefix)}${tfNote}`,
    labelWithPrice: `${lastPivotCn(pe, peMeta, n(pe.price), prefix)}${tfNote}`,
    lastCn: sameOrIgnored ? '' : lastPivotCn(lp, meta, n(lp.price)),
  };
}

// 数浪范围里的时间与报告元信息同一时区：加密货币 UTC+8，股票按交易所时区（日线 K 线时间戳即交易日，直接取日期）。
// 日线及以上只显示日期，日内周期显示到分钟。kind='bar' 表示 K 线开始时间，'window' 表示用户给的区间起点。
function scopeTime(iso, meta, kind) {
  if (!iso) return null;
  const mk = meta && meta.market && marketData.MARKETS[meta.market];
  if (mk && mk.tz) return kind === 'bar' ? String(iso).slice(0, 10) : marketData.fmtTimeInTz(iso, mk.tz).slice(0, 10);
  const text = fmtTime(iso);
  return ['1d', '1w', '1m', '1y'].includes(meta && meta.timeframe) ? text.slice(0, 10) : text;
}

function wrapDetails(summary, body) {
  const text = String(body || '').trim();
  if (!text) return '';
  return `<details><summary>${summary}</summary>\n\n${text}\n\n</details>`;
}

// 报告顺序：简报标题 → 元信息（含扎针）→ 数浪范围 → 简报 4 条 + 免责声明 → <details>（轴①②③ + 折叠推算过程 + 用户数法评分 + 规则树）。
// 现状研判 TL;DR 与大白话版由简报取代，不再输出；三轴仍按 consolidate-report-by-theme 单一权威呈现。
function renderMarkdownReport(meta, tree, userEval, context = {}) {
  const lines = [];
  const verbose = !!context.verbose;
  const pricePrecision = meta && meta.pricePrecision;
  lines.push(renderBriefTitle(meta));
  lines.push('');
  lines.push(renderReportMeta(meta));
  lines.push('');
  const scope = context.scope || buildWaveScope(meta, tree, context.background);
  const scopeStart = scopeTime(scope.startUtc, meta, 'window'), scopeS = scopeTime(scope.structureStartUtc, meta, 'bar');
  lines.push(`> 数浪范围：从 ${scopeStart || '未知日期'} 起按${TF_CN[scope.timeframe] || scope.timeframe}数浪，起点${scope.startIsWindowExtreme ? '为窗口内极值' : '价格为'} ${formatPrice(scope.startPrice, pricePrecision)}${scopeS ? `（S @ ${scopeS}）` : ''}；${scope.note}。`);
  lines.push('');
  const hasRecent = !!context.recent;
  if (hasRecent) {
    const hTfCn = TF_CN[meta && meta.timeframe] || (meta && meta.timeframe) || '';
    lines.push(`## 大级别简报（${hTfCn}）`);
    lines.push('');
    lines.push(renderBrief(meta, tree, { withTitle: false, withDisclaimer: false }));
    lines.push('');
    const recentBrief = recentAnalysis.renderRecentBrief(module.exports, context.recent, meta, tree);
    if (recentBrief) lines.push(recentBrief);
    const outlook = recentAnalysis.renderCombinedOutlook(module.exports, tree, meta, context.recent);
    if (outlook) lines.push(outlook);
    lines.push('> 以上为概率性推断，非投资建议；明细见下方技术细节。');
    lines.push('');
  } else {
    const outlook = recentAnalysis.renderCombinedOutlook(module.exports, tree, meta, null);
    if (outlook) {
      lines.push(renderBrief(meta, tree, { withTitle: false, withDisclaimer: false }));
      lines.push('');
      lines.push(outlook);
      lines.push('> 以上为概率性推断，非投资建议；明细见下方技术细节。');
      lines.push('');
    } else {
      lines.push(renderBrief(meta, tree, { withTitle: false }));
      lines.push('');
    }
  }
  const ranked = tree ? renderRankedCounts(tree, pricePrecision, meta.spikes || [], meta, { verbose }) : '';
  const curWave = tree ? renderCurrentWaveStructures(tree, pricePrecision, meta) : '';
  const pp = pricePrecision == null && tree ? tree.pricePrecision : pricePrecision;
  const swingSub = tree && tree.inProgressStruct && tree.inProgressStruct.swingSubDegree
    ? renderSwingSubDegree(tree.inProgressStruct.swingSubDegree, pp)
    : '';
  const hasAxis2 = !!(curWave || swingSub);
  const axis3 = tree ? renderAxis3(tree, pricePrecision, meta, { verbose, hasAxis2 }) : '';
  const axesLabel = `${ranked ? '①' : ''}${hasAxis2 ? '②' : ''}${axis3 ? '③' : ''}` || '①②③';
  const detailPrefix = hasRecent ? `大级别技术细节（${(meta && meta.timeframe) || ''} ` : '技术细节（';
  lines.push(verbose ? `<details><summary>${detailPrefix}轴${axesLabel} 全文、数法打分）</summary>` : `<details><summary>${detailPrefix}轴${axesLabel}）</summary>`);
  lines.push('');
  // 默认先出大白话，周线/月线阶梯表与"顶层读法（自价格 0）"收进二级 <details>；--verbose 直接展开
  const pushBackground = () => {
    if (verbose) {
      lines.push(renderHigherDegreeBackground(context.background, pricePrecision));
      if (!context.topLevel) return;
      lines.push(renderTopLevelReadings(context.topLevel, pricePrecision, { spikesShown: (context.background && context.background.spikes) || [] }));
      return;
    }
    lines.push(renderHigherDegreePlain(context.background, pricePrecision));
    if (!context.background || !context.background.available) return;
    const detailParts = [renderHigherDegreeBackground(context.background, pricePrecision)];
    if (context.topLevel) {
      detailParts.push(renderTopLevelReadings(context.topLevel, pricePrecision, { spikesShown: (context.background && context.background.spikes) || [] }));
    }
    const summary = context.topLevel
      ? '展开大级别推算过程（周/月线阶梯表、顶层读法）'
      : '展开大级别推算过程（周/月线阶梯表）';
    lines.push(wrapDetails(summary, detailParts.join('\n')), '');
  };
  if (ranked) {
    lines.push(ranked);
    const parentRole = tree ? renderParentRole(tree, pricePrecision, context.background, context.topLevel, { verbose }) : '';
    if (parentRole) lines.push(parentRole);
    pushBackground();
    lines.push('---');
    lines.push('');
  }
  if (!ranked) pushBackground();
  if (curWave) {
    lines.push(curWave);
    if (swingSub) lines.push(swingSub);
    // ⏳ 腿的结构细化归轴②、紧随权威表（pullback-anchored-to-axis2）；目标位留在轴③
    const pbNarr = tree.inProgressStruct && tree.inProgressStruct.pullback && tree.inProgressStruct.pullback.narrative;
    if (pbNarr) {
      const pp = pricePrecision == null ? tree.pricePrecision : pricePrecision;
      if (verbose) {
        lines.push(renderPullbackLegDetail(pbNarr, pp, { md: true, verbose: true }));
      } else {
        lines.push(renderPullbackPlain(pbNarr, pp));
        const pbDetail = renderPullbackLegDetail(pbNarr, pp, { md: true, verbose: false });
        if (pbDetail) lines.push(wrapDetails('展开进行腿细化与推算过程（身份对照、各种读法、70% 线）', pbDetail), '');
      }
      const rebound = renderReboundConfirmation(pbNarr, pp, { verbose });
      if (rebound) lines.push(rebound);
    }
    // 「上表内部细化导读」与轴②表、上一节重复，只在 --verbose 下输出
    const internalNote = tree && verbose ? renderCurrentInternalNote(tree, meta && meta.timeframe, pricePrecision, meta) : '';
    if (internalNote) lines.push(internalNote);
    lines.push('---');
    lines.push('');
  } else if (swingSub) {
    lines.push(`# 轴② 当前${tree.inProgressStruct.structUp ? '反弹' : '回调'}是什么结构`, '');
    lines.push(swingSub);
    lines.push('---');
    lines.push('');
  }
  if (axis3) {
    lines.push(axis3);
    lines.push('---');
    lines.push('');
  }
  // 用户指定的数法评分（--count）
  if (userEval && Array.isArray(userEval.results) && userEval.results.length) {
    lines.push('## 你指定的数法评分');
    lines.push('');
    lines.push(renderExplicitVerdict(userEval, pricePrecision));
    lines.push('');
  }
  // 规则树（含打分）与进行中结构代码块：调试信息，仅 --verbose（默认只进 JSON）
  if (verbose) {
    lines.push('## 规则树与打分');
    lines.push('');
    lines.push('> 评分方法：否定法（Negation Method）。规则（Rules）是硬性闸门：全过规则的候选永远优先于有违规的候选；');
    lines.push('> 指引（Guidelines）只用于给同档候选排名，不能抵消规则的失败。RSI 等书外技术指标不参与判定。');
    lines.push('> 优雅降级：当某段没有任何一种数法能全过规则时（真实行情常见），引擎不返回空，而是退取「违规最少、越界最小」的一种，标注为存疑（penalized），仅供参考。');
    lines.push('>');
    lines.push('> 术语：`违规×N`=不满足 N 条硬规则；`越界`=违反程度；`指引x/y`=命中软性指引数；');
    lines.push('> `衰竭`=末端未达极值；`跨级别+N`=交替/浪个性等加分；`末级/不可再分`=该段太小不再拆。');
    lines.push('> `两可:A/B`=该腿现取A读法，也可读作B读法（同样零违规）；改此性格则上层结构翻向对侧族，详见表格下方的对侧点位附注。');
    lines.push('');
    const treeText = renderTreeText(tree, 0, pricePrecision);
    const treeLineCount = treeText ? treeText.split('\n').length : 0;
    lines.push(`<details><summary>展开规则树（共 ${treeLineCount} 行）</summary>`);
    lines.push('');
    lines.push('```');
    lines.push(treeText);
    lines.push('```');
    lines.push('');
    lines.push('</details>');
    lines.push('');
    lines.push('**进行中结构（未确认）**');
    lines.push('');
    lines.push('```');
    lines.push(renderInProgressText(tree && tree.inProgressStruct, pricePrecision));
    lines.push('```');
    lines.push('');
  }
  lines.push('</details>');
  if (hasRecent) {
    const recentDetails = recentAnalysis.renderRecentDetails(module.exports, context.recent, meta, { verbose });
    if (recentDetails) {
      lines.push('');
      lines.push(recentDetails);
    }
  }
  const md = lines.join('\n');
  // 开发备注不进 md（形态标签本身随 JSON 保持不变）
  return md.replace(/；专章待补/g, '');
}

// ============================================================
// 8. 结构化波浪分析报告（structured-wave-report）：固定 7 节、自然语言、不替换现有报告
// ============================================================

// 强弱分档（探索 B + 6节 b）：不给概率，用 高/中/低——按 违规数 + 越界 + 未完成度客观分。
function strengthTier(score) {
  if (!score) return '低';
  const t1 = score.tier1 || 0;
  const t2 = score.tier2 || 0;
  const inc = score.incompleteness || 0;
  if (score.verificationStatus === 'pending') return t1 >= 2 || t2 >= 0.5 ? '低' : '中';
  if (t1 === 0 && inc < 0.5) return '高';            // 规则全过且非明显在建
  if (t1 <= 1 && t2 < 0.05 && inc < 0.5) return '高'; // 仅差一丝比例
  if (t1 >= 2 || t2 >= 0.5) return '低';              // 多违规 或 大越界
  return '中';                                        // 其余：1违规 / 规则全过但在建
}

// 一条腿的时长（K线根数）
function legBars(a, b) { return Math.abs((b.index || 0) - (a.index || 0)); }

// wave-3 结构验证清单（探索 C：只做书内结构验证，不引入动量）：判"新推动3浪"前逐条查。
// 面向"低点之后的上涨"（structUp）；数据不足则标"无法验证"。
function wave3Checklist(tree, pricePrecision) {
  const ips = tree && tree.inProgressStruct;
  if (!ips || !ips.upTree || !ips.upTree.primary || !ips.structUp) return null;
  const up = ips.upTree.primary;
  const start = ips.invalidation;            // 上涨起点（全局低，如 57718）= 候选第1浪起点
  const nowP = ips.pullback ? ips.pullback.to.price : ips.swingExtreme.price;
  const w1High = up.points[1] ? up.points[1].price : null;   // 首个上冲子腿的顶 = 候选第1浪高点
  const w2Low = up.points[2] ? up.points[2].price : null;    // 其后回撤低 = 候选第2浪低点
  // 前一轮下跌的关键结构高点：主结构里最后一个高点（如 W-X-Y 的 x 顶）
  const priorHighs = (tree.primary ? tree.primary.points : []).filter((p) => p.type === 'H');
  const priorKeyHigh = priorHighs.length ? priorHighs[priorHighs.length - 1].price : null;
  const R = (v) => formatPrice(v, pricePrecision == null ? tree.pricePrecision : pricePrecision);
  const chk = (item, pass, note) => ({ item, pass, note });
  return [
    chk('存在可识别的第1浪', isDrivingPattern(up.patternId) && !!(up.evidence && up.evidence[0] && up.evidence[0].status==='verified'), w1High != null ? `首上冲腿 ${R(start)}→${R(w1High)}` : '上涨内部拆不出第1子腿'),
    chk('存在符合规则的第2浪', isDrivingPattern(up.patternId) && !!(up.evidence && up.evidence[1] && up.evidence[1].status==='verified'), w2Low != null ? `其后回撤到 ${R(w2Low)}` : '无明显第2浪回撤'),
    chk('第2浪未跌破第1浪起点', w2Low == null ? false : w2Low > start, w2Low != null ? `回撤低 ${R(w2Low)} vs 起点 ${R(start)}` : '—'),
    chk('当前突破第1浪高点', w1High != null && nowP > w1High, `现价 ${R(nowP)} vs 第1浪高 ${w1High != null ? R(w1High) : '?'}`),
    chk('内部形成五浪推动', ips.swingChar === 'driving', `上冲段内部实测像 ${ips.swingChar === 'driving' ? '五浪' : '三波'}`),
    chk('突破前一轮下跌关键结构高点', priorKeyHigh != null && nowP > priorKeyHigh, `现价 ${R(nowP)} vs 关键高 ${priorKeyHigh != null ? R(priorKeyHigh) : '?'}`),
  ];
}

/**
 * 结构化波浪分析报告：固定 7 节、自然语言。复用现有派生（tree/parentDegree/bounceHyp/
 * inProgressStruct/数法排名），只做组织与叙述，不臆造数字。
 */
function renderStructuredReport(meta, tree, candles, fine) {
  const R = (v) => formatPrice(v, meta && meta.pricePrecision);
  const fmtTs = (sec) => fmtTime(sec * 1000);
  const dirCn = (d) => (d === 'up' ? '上涨' : '下跌');
  const L = [];
  L.push(`# ${meta.product} 波浪结构分析`);
  L.push('');

  // ── 1. 分析范围 ──
  L.push('## 1. 分析范围');
  L.push('');
  L.push(`- 品种：${meta.product}${meta.binanceSymbol ? `（Binance 现货 ${meta.binanceSymbol}，USDT 计价）` : ''}`);
  L.push(`- 周期：${meta.timeframe}`);
  L.push(`- 时间范围（UTC+8）：${fmtTimeSec(meta.startUtc)} ~ ${fmtTimeSec(meta.endUtc)}`);
  L.push(`- 样本数量：${meta.sampleCount} 根K线`);
  L.push(`- 区间最高/最低：${R(meta.rangeHigh)} / ${R(meta.rangeLow)}`);
  if (meta.lastClose != null) L.push(`- 最新收盘：${R(meta.lastClose)}（${fmtTimeSec(meta.lastCloseTs * 1000)} UTC+8）`);
  L.push(`- 生成时间：${fmtTimeSec(meta.generatedAtUtc)}（UTC+8）`);
  L.push(`- 数据来源：${meta.source}`);
  L.push('');

  if (!tree || tree.isLeaf || !tree.primary) {
    L.push('数据不足，暂时数不出浪型。');
    return L.join('\n');
  }

  const p = tree.primary;
  const labels = waveLabelsFor(p.patternId);
  const ranked = buildRankedCounts(tree) || [];
  const pd = deriveParentDegree(tree);
  const bh = tree.assessment && tree.assessment.bounceHyp;
  const ips = tree.inProgressStruct;

  // ── 2. 关键转折点 ──
  L.push('## 2. 关键转折点');
  L.push('');
  L.push('| 序号 | 日期 | 价格 | 类型 | 暂定浪型位置 |');
  L.push('|---|---|---:|---|---|');
  const tps = p.points.slice();
  // 追加低点之后的在建关键点（摆动极值 + now），标为"其后在建"
  if (ips && ips.swingExtreme && ips.swingExtreme.index > tps[tps.length - 1].index) tps.push(ips.swingExtreme);
  tps.forEach((pt, i) => {
    let pos;
    if (i < p.points.length) {
      pos = i === 0 ? `${labels[0] || '起'} 浪起点` : `${labels[i - 1] || `第${i}`} 浪终点`;
    } else {
      pos = `${p.direction === 'down' ? '低点后' : '高点后'}在建段极值`;
    }
    L.push(`| ${i + 1} | ${fmtTs(pt.timestamp)} | ${R(pt.price)} | ${pt.type} | ${pos} |`);
  });
  L.push('');

  // ── 3. 已完成浪型 ──
  const pInvalid = countInvalid(p);
  L.push(pInvalid ? '## 3. 浪型（无合法数法）' : p.score.verificationStatus === 'verified' ? '## 3. 已验证浪型' : '## 3. 暂定浪型');
  L.push('');
  if (pInvalid) {
    L.push(`> ❌ ${NO_LEGAL_COUNT_CN}。以下按违规最轻的读法展开，仅供对照。违规：${candidateViolations(p).map(fmtViolReason).join('；') || '子浪验证未通过'}`);
    L.push('');
  }
  const dropAmp = Math.abs(p.points[0].price - p.points[p.points.length - 1].price);
  L.push(`从 **${R(p.points[0].price)}** ${dirCn(p.direction)}至 **${R(p.points[p.points.length - 1].price)}** 这一整段，${pInvalid ? '违规最轻的读法' : '主方案'}划分为 **${plainLabel(p.patternId)}**。`);
  L.push('');
  const legAmps = [];
  const legBarsArr = [];
  for (let i = 0; i < p.points.length - 1; i += 1) {
    legAmps.push(Math.abs(p.points[i + 1].price - p.points[i].price));
    legBarsArr.push(legBars(p.points[i], p.points[i + 1]));
  }
  p.children.forEach((c, i) => {
    const lab = labels[i] || `第${i + 1}`;
    const a = p.points[i];
    const b = p.points[i + 1];
    const inner = (c.isLeaf || !c.primary) ? '较小、不再细分' : plainLabel(c.primary.patternId);
    L.push(`- **${lab} 浪** · ${dirCn(b.price >= a.price ? 'up' : 'down')}：${R(a.price)}（${fmtTs(a.timestamp)}） → ${R(b.price)}（${fmtTs(b.timestamp)}）；内部结构：${inner}`);
  });
  L.push('');
  L.push(`- 价格比例：各腿幅度 ${legAmps.map(R).join(' : ')}`);
  L.push(`- 时间比例：各腿K线数 ${legBarsArr.join(' : ')}`);
  L.push('');
  // 选择理由 / 为何不是其它形态：从全部候选（非仅去重后的 top）里找该形态的最优代表、引用其违规
  L.push('**为何是该结构、而非其它：**');
  const allCands = [tree.primary, ...(tree.alternates || [])];
  const whyNot = (patId, patName) => {
    if (p.patternId === patId) return null; // 主方案本身就是它，不用"为何不是"
    const c = allCands.find((x) => x.patternId === patId);
    if (!c) return `- 不是${patName}：这段数不出该形态（首尾/点数不符）`;
    const vs = candidateViolations(c);
    const v = vs.length ? vs[0].desc : '评分更低';
    return `- 不是${patName}：该读法${c.score.tier1 ? `违规×${c.score.tier1}（${v}）` : '虽合规但简约度/吻合更低'}`;
  };
  [['zigzag', '单一锯齿'], ['impulse-strict', '五浪推动'], ['flat', '平台形']].forEach(([id, nm]) => {
    const s = whyNot(id, nm); if (s) L.push(s);
  });
  // 主方案自身的瑕疵：把违规规则赘述清楚（不只报"越界 0.005"这种归一化数值）
  const primViol = (ranked[0] && ranked[0].violations) ? ranked[0].violations : [];
  if (primViol.length) {
    L.push(`- 主方案自身唯一瑕疵：${primViol.map(fmtViolReason).join('；')}——是所有候选里最轻的。`);
  }
  L.push(`- 选择理由：主方案 ${plainLabel(p.patternId)} 在同台竞争里${p.score.tier1 ? `违规最少（×${p.score.tier1}）` : '本周期价格规则通过，子浪仍待验证'}；主选是当前候选排名，完整结构尚需子浪证据。 `);
  L.push('');

  // ── 4. 当前主方案（低点之后的在建行情）──
  L.push('## 4. 当前主方案');
  L.push('');
  if (pd && pd.primary && bh) {
    const P = pd.primary;
    const term = R(pd.dropEnd);
    const isXX = P.key === 'combination';
    const rl = retraceLeg(bh, R);
    const corrObj = isXX
      ? `W 浪整体（${rl.text}，幅 ${R(rl.amp)}${rl.note}）`
      : `整段完整结构（${rl.text}，幅 ${R(rl.amp)}${rl.note}）`;
    const tgt = isXX ? bh.xx.targets : (P.key === 'impulse' ? bh.three.targets : bh.b.targets);
    const tgtStr = (tgt || []).filter((t) => t.price > 0).map((t) => R(t.price)).join(' / ');
    // 两种级别叫法（用户要求）：升一级看＝X 连接浪；同级别看＝已完成 w-x-y 的 xx 连接段，
    // 之后接 z 则整段延伸成 w-x-y-xx-z（三锯齿/三重）。
    const doneDouble = p.patternId === 'zigzag-double' || p.patternId === 'sideways-double';
    const dualNote = (isXX && doneDouble)
      ? `——两种叫法：升一级看是 **X 连接浪**；同级别看是已完成 w-x-y 的 **xx 连接段**，若之后再接 z 浪，整段就延伸成 **w-x-y-xx-z**`
      : '';
    L.push(`- 当前浪型：**${P.curLabel}**（大跌在更大结构里是 ${P.dropLabel} 浪，现在这波${dirCn(tree.assessment.currentDir)}是其后的 ${P.curLabel}）${dualNote}`);
    L.push(`- 修正对象：${corrObj}`);
    L.push(`- 计算基准：${isXX ? 'W 浪整体幅度' : '整段结构的幅度'}`);
    L.push(`- 比例规则：${isXX ? '连接浪常吃该段 0.2–0.618' : (P.key === 'flat' ? 'B 浪常回撤整段 0.5/0.618/0.7' : '转势推动，上方目标作参考阻力')}`);
    L.push(`- 目标价格：**${tgtStr || '—'}**（推断，非确定）`);
    L.push(`- 确认条件：${isXX ? `内部维持三波、回撤到位后转跌（走完转 Y 浪）` : 'B 浪须涨到回撤带、之后转 C 浪下跌'}`);
    L.push(`- 失效条件：跌破 **${term}**（跌破则此数法作废、见框架B/更低目标）`);
  } else {
    L.push('- 当前无明显在建反弹，暂不研判。');
  }
  L.push('');

  // ── 5. 备选方案 ──
  L.push('## 5. 备选方案');
  L.push('');
  if (pd && bh) {
    const alts = pd.all.filter((c) => c !== pd.primary);
    alts.slice(0, 3).forEach((c) => {
      const isB = c.key === 'flat' || c.key === 'zigzag';
      const isImp = c.key === 'impulse';
      const corr = isImp ? `（转势：${R(pd.dropEnd)} 结束整个调整、之后为新推动）`
        : (isB ? `针对整段完整结构（${R(bh.startPrice)}→${R(bh.term)}）` : `针对上一子浪（${R(bh.prevPrice)}→${R(bh.term)}）`);
      const tgt = isImp ? bh.three.targets : (isB ? bh.b.targets : bh.xx.targets);
      const tgtStr = (tgt || []).filter((t) => t.price > 0).map((t) => R(t.price)).join(' / ');
      const stat = c.rank === 'eliminated' ? `已淘汰（${c.elimReason}）` : '保留';
      L.push(`- **${c.parentCn}**（${stat}）：修正对象＝${corr}；目标 ${tgtStr || '—'}。`);
    });
  }
  L.push('');

  // ── 6. 方案排序（高/中/低，不给概率）──
  L.push('## 6. 方案排序');
  L.push('');
  L.push('| 方案 | 强弱 | 支持依据 | 不利因素 | 确认条件 |');
  L.push('|---|---|---|---|---|');
  if (pd) {
    pd.all.forEach((c) => {
      const tier = c.rank === 'primary' ? (c.verificationStatus === 'pending' ? '中' : '高') : (c.rank === 'eliminated' ? '低' : '中');
      const support = c.basis || '—';
      const against = c.rank === 'eliminated' ? c.elimReason : '尚未确认、需继续验证';
      let confirm = '—';
      if (c.key === 'combination') confirm = `回撤到位后转跌、跌破 ${R(pd.dropEnd)} 走 Y`;
      else if (c.key === 'flat') confirm = '涨到整段 0.5–0.7 回撤带后转 C';
      else if (c.key === 'impulse') confirm = '内部走出完整五浪并突破关键前高（见 wave-3 验证）';
      else if (c.key === 'zigzag') confirm = '（需 A 浪为五浪推动，当前不满足）';
      L.push(`| ${c.parentCn}（大跌=${c.dropLabel}） | ${tier} | ${support} | ${against} | ${confirm} |`);
    });
  }
  L.push('');
  // wave-3 验证清单（判"新推动3浪"前的书内结构验证，去动能）
  const w3 = wave3Checklist(tree, meta && meta.pricePrecision);
  if (w3) {
    L.push('**"新推动 3 浪"方案的结构验证（书内、不含动量；不得因涨幅大直接判 3 浪）：**');
    w3.forEach((c) => L.push(`- ${c.pass ? '✅' : '❌'} ${c.item}（${c.note}）`));
    const passN = w3.filter((c) => c.pass).length;
    L.push('');
    L.push(`→ ${passN}/${w3.length} 项通过。${passN < w3.length ? '关键项未过，暂不提升"新推动 3 浪"档位。' : '全过，可提升该方案档位。'}`);
    L.push('');
  }

  // ── 7. 最终分析话术 ──
  L.push('## 7. 最终分析话术');
  L.push('');
  const s = [];
  s.push(`从 **${R(p.points[0].price)}** ${dirCn(p.direction)}至 **${R(p.points[p.points.length - 1].price)}** 的行情，目前优先看作一组 **${plainLabel(p.patternId)}**。`);
  if (p.points.length >= 4) {
    const seg = [];
    p.children.forEach((c, i) => {
      const lab = labels[i] || `第${i + 1}`;
      const a = p.points[i]; const b = p.points[i + 1];
      seg.push(`${lab} 浪从 ${R(a.price)} ${dirCn(b.price >= a.price ? 'up' : 'down')}至 ${R(b.price)}`);
    });
    s.push(`其中，${seg.join('；')}。`);
  }
  if (pd && pd.primary && bh) {
    const P = pd.primary;
    const isXX = P.key === 'combination';
    const tgt = isXX ? bh.xx.targets : (P.key === 'impulse' ? bh.three.targets : bh.b.targets);
    const tp = (tgt || []).filter((t) => t.price > 0).map((t) => R(t.price));
    const tgtStr = tp.length ? `${tp[0]}–${tp[tp.length - 1]}` : '—';
    const doneDouble2 = p.patternId === 'zigzag-double' || p.patternId === 'sideways-double';
    s.push(`从 **${R(pd.dropEnd)}** 开始的${dirCn(tree.assessment.currentDir)}，当前优先考虑 **${P.curLabel}**${isXX && doneDouble2 ? '（同级别看即已完成 w-x-y 的 xx 连接段，之后接 z 则延伸成 w-x-y-xx-z）' : ''}，同时保留更大级别 B 浪与新推动浪两种可能。`);
    if (isXX) s.push(`如果属于父级 X 连接浪，它针对 W 整体（${R(bh.startPrice)}→${R(bh.term)}）修正，目标区间约 **${tgtStr}**；走完后候选为 Y 浪。`);
    s.push(`如果属于更大级别 B 浪，则针对整段（${R(bh.startPrice)}→${R(bh.term)}）修正，0.7 回撤位约 **${R((bh.b.targets.find((t) => t.ratio === 0.7) || {}).price)}**。`);
    s.push(`更强势的备选是 ${R(pd.dropEnd)} 已结束整个调整、之后为新一轮推动浪；但只有当上涨内部走出完整五浪、并突破关键前高后，才能提高"第 3 浪"方案的概率。`);
  }
  L.push(s.join(''));
  L.push('');
  L.push('> 以上为概率性研判、非确定，不构成买卖建议；所有数字由本次 K 线自动计算。');
  return L.join('\n');
}

async function main() {
  const args = manual.parseArgs(process.argv.slice(2));
  const argv = process.argv.slice(2);
  const refresh = argv.includes('--refresh');
  const argOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] ? argv[i + 1] : null; };
  if (args.help) {
    console.log('Usage:\n  node analyze-wave-tree.js --product BTC-USD --tf 1d --start 2025-10-05T00:00:00+08:00 --end now\n'
      + '  node analyze-wave-tree.js --product AAPL --tf 1d --start 2023-01-01 [--apikey KEY]   # 美股：Twelve Data\n'
      + '  node analyze-wave-tree.js --product 600519 --tf 1d --start 2023-01-01               # A 股：东方财富\n'
      + '  --verify-tf 5m|15m|1h|4h|off  子浪验证下探周期（加密货币 1h/5m 默认 5m，4h/1d/1w+ 默认 1h；5m 按需补拉局部窗口）\n'
      + '  --recent-tf auto|1d|4h|1h|15m|5m|off  近期小级别联动周期（主周期 ≥4h 默认 auto 自适应，1h/5m 默认关）\n'
      + '  --recent-start ISO8601        手动指定近期小级别起始时间（默认自动锚定大级别极值或进行中末浪起点）\n'
      + '  --recent-verify-tf 5m|15m|1h|4h|off  近期小级别的子浪验证下探周期（默认按小级别自身周期取）\n'
      + '  node analyze-wave-tree.js --product BTC-USD --tf 1d --start 2025-10-05 --source coinbase  # 加密货币改用 Coinbase（USD）\n'
      + '  --refresh  重新拉取本次区间并更新缓存\n'
      + '  --verbose  md 输出完整展开版（规则树、子浪证据、书页出处、已排除读法与对侧点位附注等）；默认只写进 JSON\n'
      + '  --background on|off  全部历史周线/月线背景（加密货币默认 on，股票关闭）\n'
      + '  --ignore-thin-spikes  截取疑似乌龙针并同步处理小时线；有量扎针保留\n'
      + '  --source coinbase|binance|twelvedata|eastmoney  手动指定数据源（加密货币默认 binance，USDT 计价）\n'
      + '  --binance-symbol SYMBOL  覆盖 Binance 交易对（默认 BTC-USD→BTCUSDT，-USD→USDT）\n\n以《波浪理论详解》为准绳，递归拆解产出「最大级别 → 当前浪」计数树。');
    return;
  }
  const tf = TIMEFRAMES[args.tf];
  if (!tf) throw new Error(`Unsupported timeframe: ${args.tf}. Use: ${Object.keys(TIMEFRAMES).join(', ')}`);
  // add-stock-data-sources：按代码识别市场；股票仅日线/周线（周线由日线合成）
  const { market, source } = marketData.detectMarket(args.product, argOf('--source'));
  const isStock = market !== 'crypto';
  const ignoreThinSpikes = argv.includes('--ignore-thin-spikes');
  const backgroundMode = argOf('--background') || 'on';
  if (argv.includes('--background') && !['on', 'off'].includes(argOf('--background'))) throw new Error('--background 须为 on / off');
  const defaultVerifyTf = isStock ? 'off' : (args.tf === '1h' || args.tf === '5m' ? '5m' : '1h');
  const finestTf = argOf('--verify-tf') || defaultVerifyTf;
  if (!['off','4h','1h','15m','5m'].includes(finestTf)) throw new Error('--verify-tf 须为 off / 4h / 1h / 15m / 5m');
  const recentTfArg = argOf('--recent-tf');
  if (recentTfArg && !['auto','1d','4h','1h','15m','5m','off'].includes(recentTfArg.toLowerCase())) {
    throw new Error('--recent-tf 须为 auto / 1d / 4h / 1h / 15m / 5m / off');
  }
  const recentStartArg = argOf('--recent-start');
  if (recentStartArg && Number.isNaN(new Date(recentStartArg).getTime())) {
    throw new Error(`--recent-start 时间格式无效：${recentStartArg}`);
  }
  const recentVerifyTfArg = argOf('--recent-verify-tf');
  if (recentVerifyTfArg && !['off','4h','1h','15m','5m'].includes(recentVerifyTfArg.toLowerCase())) {
    throw new Error('--recent-verify-tf 须为 off / 4h / 1h / 15m / 5m');
  }
  if (isStock && !['1d', '1w'].includes(args.tf)) throw new Error(`股票仅支持 1d / 1w 周期，收到 ${args.tf}`);

  const end = args.end && String(args.end).toLowerCase() !== 'now' ? new Date(args.end) : new Date();
  const start = args.start ? new Date(args.start) : new Date(end.getTime() - 30 * 24 * 3600 * 1000);

  const binSym = source === 'binance' ? (argOf('--binance-symbol') || binanceSymbol(args.product)) : null;
  // 源无关的加密取数闭包：binance 映射符号 + 注入 binance transport/粒度集；coinbase 原样走 getCandles。
  // 下钻/验证/背景/扎针所有取数点都复用它，保证 --source 一处切换、全链路一致。
  const cryptoFetch = (product, gran, s, e, opts = {}) => (source === 'binance'
    ? getCandles(binSym, gran, s, e, { ...opts, source: 'binance', transport: fetchBinancePage, granularities: BINANCE_GRANULARITIES })
    : getCandles(product, gran, s, e, opts));

  let base;
  let quoteIncrement = null;
  let name = null;
  let aggTf = tf;
  let fetchGran = tf.fetchGranularity;
  if (source === 'coinbase' || source === 'binance') {
    const plan = source === 'binance' ? binanceFetchPlan(args.tf, tf) : { gran: tf.fetchGranularity, aggTf: tf };
    aggTf = plan.aggTf; fetchGran = plan.gran;
    [base, quoteIncrement] = await Promise.all([
      cryptoFetch(args.product, plan.gran, start, end, { refresh }),
      source === 'binance' ? fetchBinanceTickSize(binSym) : fetchQuoteIncrement(args.product),
    ]);
    if (base.fetchErrors.length) throw new Error(`${source === 'binance' ? 'Binance' : 'Coinbase'} K 线 ${base.fetchErrors.length} 个分页请求失败：${base.fetchErrors[0].reason}`
      + (source === 'binance' ? '（若 binance.com 网络/地区不可达，可加 --source coinbase 改用 Coinbase）' : ''));
  } else {
    const apiKey = argOf('--apikey') || process.env.TWELVE_DATA_API_KEY;
    ({ candles: base, name } = await marketData.fetchStockDaily({ product: args.product, market, source, start, end, apiKey }));
  }
  const isHistoricalEnd = Boolean(args.end && String(args.end).toLowerCase() !== 'now');
  // 股票日线 timestamp 为交易日 UTC 零点，区间按日期比较（起止当天都算）
  const startTs = isStock ? Math.floor(Date.parse(`${start.toISOString().slice(0, 10)}T00:00:00Z`) / 1000) : Math.floor(start.getTime() / 1000);
  const endTs = Math.floor(end.getTime() / 1000);
  if (!isStock && isHistoricalEnd) {
    base = await clipHistoricalTailIfNeeded(base, {
      barSec: fetchGran,
      endTs,
      fetchFinerFn: (gran, s, e) => cryptoFetch(args.product, gran, s, e, { refresh }),
    });
  }
  let candles = transformCandles(base, aggTf)
    .filter((c) => c.timestamp >= startTs && c.timestamp <= endTs)
    .map((c, i) => ({ ...c, index: i }));
  if (!candles.length) throw new Error(`${args.product} 在所选区间内没有 K 线`);
  const stockDecimals = marketData.priceDecimals(market, args.product);
  const pricePrecision = stockDecimals != null ? stockDecimals : resolvePricePrecision(quoteIncrement, candles);
  let spikes = await spikeDetection.classifySpikes(spikeDetection.detectSpikeCandidates(candles, { timeframe: args.tf }),
    { candles, product: args.product, timeframe: args.tf, isStock, refresh, ...(source === 'binance' ? { fetchFiner: (...a) => cryptoFetch(...a) } : {}) });
  if (ignoreThinSpikes) {
    const clipped = spikeDetection.clipThinSpikes(candles, spikes);
    candles = clipped.candles;
    spikes = spikeDetection.markSpikeTreatment(spikes, clipped.clips);
  }
  const transformHourly = ignoreThinSpikes ? hours => spikeDetection.clipThinSpikes(hours, spikes).candles : undefined;

  let fine = detectPivots(candles, 1, {});
  fine = anchorBoundaryExtremes(candles, fine);
  // beamK:4 → 顶层排名表可给「主选1+备选3」（rank-competing-wave-counts Q3）
  const { tree, verifier, verificationOptions } = await require('./wave-subwave-verification').buildVerifiedCountTree(module.exports,fine,candles,{maxDepth:5,beamK:4,pricePrecision,product:args.product,mainTf:args.tf,finestTf,endTs,refresh,transformHourly,hourly:fetchGran === (finestTf === '5m' ? 300 : finestTf === '15m' ? 900 : 3600) ? base : undefined,fetchHourly: source === 'binance' ? (p,g,s,e) => cryptoFetch(p,g,s,e,{refresh}) : undefined});
  if (tree) tree.pricePrecision = pricePrecision;

  // --count "126296,80524,97963,57717"：把用户指定的数法喂进去逐条打分，并入报告
  let userEval = null;
  const ci = argv.indexOf('--count');
  if (ci >= 0 && argv[ci + 1]) {
    const prices = argv[ci + 1].split(',').map(Number).filter((x) => Number.isFinite(x));
    const pts = pointsFromPrices(prices, candles);
    if (pts) userEval = evaluateExplicitCount(pts, fine, candles, verificationOptions);
  }

  if (tree.verification) Object.assign(tree.verification,verifier.stats);
  const last = candles.length ? candles[candles.length - 1] : null;
  const meta = {
    product: args.product, timeframe: args.tf,
    startUtc: start.toISOString(), endUtc: end.toISOString(),
    generatedAtUtc: new Date().toISOString(),
    source: SOURCE_LABELS[source], sampleCount: candles.length,
    binanceSymbol: source === 'binance' ? binSym : null,
    market, name, displayTz: marketData.MARKETS[market].tz,
    quoteIncrement,
    pricePrecision,
    rangeHigh: candles.length ? Math.max(...candles.map((c) => c.high)) : null,
    rangeLow: candles.length ? Math.min(...candles.map((c) => c.low)) : null,
    lastClose: last ? last.close : null,
    lastCloseTs: last ? last.timestamp : null,
    ...(spikes.length ? { spikes } : {}),
  };

  // 近期小级别联动分析（recent-subdegree-wave-analysis）：大级别自身下探完成后，对最近极值起步段跑完整小级别引擎并实证回填
  let recentResult = null;
  if (recentTfArg !== 'off' && !(isStock && args.tf !== '1w')) {
    const recentFetchFn = isStock
      ? async () => base
      : (p, gran, s, e, opts = {}) => cryptoFetch(p, gran, s, e, { refresh, ...opts });
    try {
      recentResult = await recentAnalysis.runRecentSubDegreeAnalysis({
        engine: module.exports,
        verifierModule: require('./wave-subwave-verification'),
        higherTree: tree,
        higherMeta: meta,
        options: {
          product: args.product,
          mainTf: args.tf,
          source,
          isStock,
          endTs,
          isHistoricalEnd,
          refresh,
          pricePrecision,
          quoteIncrement,
          binanceSymbol: binSym,
          market,
          name,
          displayTz: marketData.MARKETS[market].tz,
          sourceLabel: SOURCE_LABELS[source],
          requestedRecentTf: recentTfArg,
          manualRecentStart: recentStartArg,
          mainVerifyTf: finestTf,
          explicitRecentVerifyTf: recentVerifyTfArg,
          ignoreThinSpikes,
          spikeDetection,
        },
        fetchCandlesFn: recentFetchFn,
        transformHourly,
        spikes,
      });
      if (recentResult) {
        recentAnalysis.applyRecentFeedbackToHigherTree(module.exports, tree, recentResult, {
          candles,
          finePivots: fine,
          opts: { maxDepth: 5, beamK: 4, pricePrecision },
        });
        recentResult.mapping = recentAnalysis.buildHigherDegreeMapping(module.exports, tree, meta, recentResult);
      }
    } catch (e) {
      // 近期小级别联动属增量增强，失败时安全降级回既有下钻逻辑
      recentResult = null;
    }
  }

  // 当前极值起步段 & 当前高点回撤叙述：近期小级别已回填时跳过重复 4h 起步拆解，回撤叙述优先对齐近期小级别；均为可选增量，失败不阻断
  // 股票不做子级别下钻（add-stock-data-sources：仅日线/周线，下钻依赖 Coinbase 分钟级）
  if (!isStock && finestTf !== 'off') {
    const fetchClipped = ignoreThinSpikes
      ? async (...fetchArgs) => spikeDetection.clipThinSpikes(await cryptoFetch(...fetchArgs, { refresh }), spikes).candles
      : (source === 'binance' ? (...fetchArgs) => cryptoFetch(...fetchArgs, { refresh }) : undefined);
    if (!(tree.inProgressStruct && tree.inProgressStruct.swingChar)) {
      try {
        await enrichCurrentSwing(tree, { product: args.product, mainTf: args.tf, endTs, refresh }, fetchClipped);
      } catch (e) {
        // 子级别起步段拆解属增量输出，失败时不影响主报告
      }
    }
    try {
      const recentSub = tree.inProgressStruct && tree.inProgressStruct.pullbackRecentSub;
      await enrichCurrentPullback(tree, { product: args.product, mainTf: args.tf, finePivots: fine, candles, refresh, endTs, recentSub }, fetchClipped);
    } catch (e) {
      // 叙述属增量输出，取数/拆解失败时不影响主报告
    }
  }
  const background = await loadHigherDegreeBackground(
    { product: args.product, source, isStock, mode: backgroundMode, end, refresh, structure: tree.primary,
      ...(source === 'binance' ? { fetchFiner: (...a) => cryptoFetch(...a) } : {}) },
    source === 'binance' ? (...a) => cryptoFetch(...a) : undefined);
  if (source === 'binance' && background && background.available && background.listing) {
    background.historyNote = `Binance 现货（USDT 计价）历史自 ${new Date(background.listing.timestamp * 1000).toISOString().slice(0, 10)}，早于此的更长历史缺失。`;
  }
  const topLevel = buildTopLevelReadings(background, tree.primary);
  const scope = buildWaveScope(meta, tree, background);

  const safeProduct = args.product.replace(/[^A-Za-z0-9-]/g, '_');
  const stamp = `${stampCompact(start)}_${stampCompact(end)}`;
  const outName = args.out || `${safeProduct}_${args.tf}_${stamp}_tree.json`;
  const reportName = args.report || `${safeProduct}_${args.tf}_${stamp}_tree.md`;
  const recentSerialized = recentResult ? recentAnalysis.serializeRecentResult(module.exports, recentResult) : null;
  await fs.writeFile(outName, JSON.stringify({
    meta,
    scope,
    background,
    topLevel,
    spikes,
    userCount:userEval,
    tree: serializeTree(tree),
    inProgressTree: serializeInProgress(tree.inProgressStruct),
    rankedCounts: serializeRankedCounts(tree),
    noLegalCount: !!(tree && tree.primary && countInvalid(tree.primary)),
    counterTrendExcluded: tree.counterTrendExcluded || [],
    currentWaveStructures: serializeCurrentWaveStructures(tree),
    parentDegree: serializeMultiDegree(tree, args.tf),
    ...(recentSerialized ? { recent: recentSerialized } : {}),
  }, null, 2), 'utf8');
  await fs.writeFile(reportName, renderMarkdownReport(meta, tree, userEval, { scope, background, topLevel, recent: recentResult, verbose: argv.includes('--verbose') }), 'utf8');
}

if (require.main === module) {
  main().catch((err) => { console.error(err.stack || err.message); process.exit(1); });
}

// ============================================================
// 导出（M1 + M2 + M3 + M4）
// ============================================================

module.exports = {
  buildTopLevelReadings,
  renderTopLevelReadings,
  renderHigherDegreePlain,
  renderPullbackPlain,
  renderPullbackTargetsPlain,
  // 复用管道（透传，便于测试/后续引擎）
  fetchCandles,
  transformCandles,
  computeATR,
  detectPivots,
  anchorBoundaryExtremes,
  computeMeasures,
  rangeExtreme,
  TIMEFRAMES,
  // 本地工具
  safeRatio,
  absLen,
  decimalPlaces,
  inferPricePrecision,
  resolvePricePrecision,
  formatPrice,
  fetchQuoteIncrement,
  // 判据契约
  book,
  buildExpandingEndingManual,
  evaluateChildRoles,
  deriveCurrentInternal,
  deriveParentDegree,
  applyParentDegreeToAssessment,
  applyInProgressRuleGate,
  normRange,
  normGate,
  makeJudge,
  safeTest,
  // 拟合分
  scoreCandidate,
  compareCandidates,
  selectBest,
  // 手册
  buildImpulseStrictManual,
  waveFourTimeGate,
  countInvalid,
  buildDiagonalManual,
  buildZigzagManual,
  buildFlatManual,
  buildRegularFlatManual,
  buildExpandedFlatManual,
  buildRunningFlatManual,
  buildDoubleSidewaysManual,
  buildTripleSidewaysManual,
  buildContractingTriangleManual,
  buildDoubleZigzagManual,
  buildTripleZigzagManual,
  // M2 引擎
  DRIVING,
  CORRECTIVE,
  ROLE_IMPULSE_LEADING,
  PATTERNS,
  ROLE_PATTERNS,
  roleAllows,
  isDrivingPattern,
  legRoleViolation,
  roleViolationNote,
  classRoleViolationNote,
  shortPatternName,
  zigzagDiagonalPairViolates,
  evaluateLegRole,
  evaluateChildRoles,
  MIN_POINTS,
  seqOf,
  macroAlternates,
  legEndpointsSpanExtreme,
  legsRespectOrigin,
  legOriginStrict,
  briefPatternName,
  patternShortName,
  waveLabelsFor,
  ORTHODOX_END_PATTERNS,
  candidateViolations, candidateAuxiliary, fmtViolReason, pendingRatioOf, deferFinalLegFirstSub, buildCounterTrendFrameworkB, candidateLegs,
  coarsenByPairs,
  segmentations,
  sliceFine,
  triangleGross,
  legCharacter,
  grammarViolatesRole,
  crossDegreeHits,
  alternationHit,
  correctiveSlope,
  volumeNote,
  decompose,
  computeLegExpectation,
  computeExpectation,
  channelProjection,
  fibTimeWindows,
  annotateInProgress,
  directionalTopSpan,
  directionalSpanToNow,
  buildCountTree,
  // rank-competing-wave-counts：搜索补全 / 在建打分 / 腿间比例闸门 / 排名输出
  significanceRank,
  significantShortlist,
  indexCombinations,
  diagonalSegmentations,
  DIAG_ENUM_MAX_PIVOTS,
  DIAG_ENUM_KEEP,
  computeIncompleteness,
  legProportionViolated, gateFrameworkBCandidate,
  buildCounterTrendFrameworkB,
  annotateExtendingLegForks,
  buildRankedCounts,
  renderRankedCounts,
  spikeEndpointDependencies,
  serializeRankedCounts,
  buildCurrentWaveStructures,
  serializeCurrentWaveStructures,
  renderCurrentWaveStructures,
  situationAssessment,
  renderAssessment,
  // consolidate-report-by-theme：轴①「父级角色」子块 + 轴②内部细化导读 + 轴③汇总
  renderParentRole,
  serializeMultiDegree,
  renderCurrentInternalNote,
  renderAxis3,
  serializeInProgress,
  appendLiveExtreme,
  // narrate-current-pullback
  tfStepDown,
  MAIN_BAR_SEC,
  TF_CN,
  fmtTime,
  fmtTimeSec,
  lastPivotCn,
  isNoiseProvisionalTail,
  currentLegEndCn,
  clipPartialTailCandle,
  clipHistoricalTailIfNeeded,
  loadCandlesAndPivots,
  drillPullback,
  splitPullbackAtLow,
  maxInternalRetrace,
  buildHigherDegreeBackground,
  loadHigherDegreeBackground,
  buildWaveScope,
  scopeTime,
  renderHigherDegreeBackground,
  classifyPullbackDegree,
  analyzePullbackCompleted,
  analyzePullbackFiveWave,
  diagonalShapeNote,
  pullbackRolesOf,
  legBeyondEnds,
  buildCompletedReading,
  renderCompletedReading,
  buildExtensionReading,
  renderExtensionTargets,
  extensionPlainTargets,
  EXTENSION_RULES,
  buildHigherDegreeReading,
  renderHigherDegree,
  readCombination,
  zwaveProjection,
  analyzeSwingSubDegree,
  enrichCurrentSwing,
  renderSwingSubDegree,
  syncPullbackExtremeToCws,
  enrichCurrentPullback,
  buildReboundConfirmation,
  reboundImpulseGate,
  loadReboundConfirmation,
  renderReboundConfirmation,
  renderPullbackNarrative,
  renderPullbackLegDetail,
  renderPullbackTargets,
  pullbackAfterUpgrade,
  finalizePullbackAftermath,
  buildAxis2Roles,
  retraceLevelsWithConfluence,
  AXIS2_ROLE_RULES,
  bounceHypotheses,
  resolveAftermathTargets,
  nearTermTrigger,
  renderBounceHypotheses,
  collectPriceLevels,
  renderPriceLadder,
  renderTreeText,
  renderInProgressText,
  renderReportMeta,
  evaluateExplicitCount,
  pointsFromPrices,
  renderExplicitVerdict,
  serializeTree,
  plainLabel,
  renderNarrative,
  renderBrief,
  renderMarkdownReport,
  renderStructuredReport,
  strengthTier,
  wave3Checklist,
  main,
};
