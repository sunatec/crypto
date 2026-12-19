'use strict';

/**
 * 近期小级别联动分析模块（recent-subdegree-wave-analysis）。
 *
 * 设计定位：
 *   1. 保留大级别自身的主结构、子浪验证下探、周/月线背景、顶层读法与止跌确认线不变；
 *   2. 对「从大级别最近极值点（或框架 B 进行中末浪起点）开始的近期走势」自动运行
 *      完整小级别波浪树引擎与子浪验证；
 *   3. 双向语义联动：
 *      - 小 → 大：实证回填摆动段浪型与回调五浪，重算大级别父级角色、轴②与简报，升级替代粗糙 4h 下钻；
 *      - 大 → 小：去掉重复大背景，在大级别语境下承接定位并翻译小级别局部结论；
 *   4. 双层简报 + 双折叠技术细节排版，保留原文件名并在 JSON 顶层挂 `recent` 字段。
 */

const RECENT_TF_ORDER = ['1d', '4h', '1h', '15m', '5m'];
const RECENT_TF_SECONDS = {
  '1y': 366 * 86400,
  '1m': 31 * 86400,
  '1w': 7 * 86400,
  '1d': 86400,
  '4h': 14400,
  '1h': 3600,
  '15m': 900,
  '5m': 300,
};
const VALID_RECENT_TFS = new Set(['auto', '1d', '4h', '1h', '15m', '5m', 'off']);
const VALID_VERIFY_TFS = new Set(['5m', '15m', '1h', '4h', 'off']);
const MIN_POST_EXTREME_BARS = 20;
const AUTO_TARGET_MIN_BARS = 80;
const AUTO_TARGET_MAX_BARS = 400;
const AUTO_TARGET_CENTER_BARS = 180;

/**
 * 根据主周期与最近段时长自适应选择近期小级别周期。
 *
 * @param {object} params
 * @param {string} params.mainTf 主周期（如 '1w' | '1d' | '4h' | '1h' | '5m'）
 * @param {number} params.spanSeconds 近期段时长（秒）
 * @param {string|null} [params.requestedTf] 用户指定的 --recent-tf（auto/具体周期/off）
 * @param {boolean} [params.isStock] 是否为股票市场（仅日线/周线）
 * @returns {string|null} 目标小周期，关闭或不可用时返回 null
 */
function selectRecentTimeframe({ mainTf, spanSeconds, requestedTf = null, isStock = false } = {}) {
  const req = requestedTf ? String(requestedTf).toLowerCase() : null;
  if (req === 'off') return null;
  if (req && !VALID_RECENT_TFS.has(req)) {
    throw new Error(`--recent-tf 须为 auto / 1d / 4h / 1h / 15m / 5m / off，收到 ${requestedTf}`);
  }

  const mainSec = RECENT_TF_SECONDS[mainTf] || 86400;
  // 主周期小于 4h（1h/15m/5m）默认不再自动套一层，显式传参时才开启
  if (!req && mainSec < RECENT_TF_SECONDS['4h']) return null;

  if (isStock) {
    if (mainTf !== '1w') return null;
    if (req && req !== 'auto' && req !== '1d') {
      throw new Error(`股票近期分析仅支持 1d 周期（周线主周期下），收到 ${requestedTf}`);
    }
    return '1d';
  }

  const finerCandidates = RECENT_TF_ORDER.filter((tf) => RECENT_TF_SECONDS[tf] < mainSec);
  if (!finerCandidates.length) return null;

  if (req && req !== 'auto') {
    if (!finerCandidates.includes(req)) {
      throw new Error(`--recent-tf ${req} 必须严格细于主周期 ${mainTf}`);
    }
    return req;
  }

  const span = Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds : 7 * 86400;
  const scored = finerCandidates.map((tf) => {
    const bars = span / RECENT_TF_SECONDS[tf];
    const inBand = bars >= AUTO_TARGET_MIN_BARS && bars <= AUTO_TARGET_MAX_BARS;
    const distToBand = inBand
      ? 0
      : (bars < AUTO_TARGET_MIN_BARS
        ? Math.log(AUTO_TARGET_MIN_BARS / Math.max(bars, 0.1))
        : Math.log(bars / AUTO_TARGET_MAX_BARS));
    const distToCenter = Math.abs(Math.log(Math.max(bars, 0.1) / AUTO_TARGET_CENTER_BARS));
    return { tf, bars, inBand, distToBand, distToCenter };
  });

  scored.sort((a, b) => {
    if (a.inBand !== b.inBand) return a.inBand ? -1 : 1;
    if (Math.abs(a.distToBand - b.distToBand) > 1e-9) return a.distToBand - b.distToBand;
    return a.distToCenter - b.distToCenter;
  });
  return scored[0].tf;
}

/**
 * 决定近期小级别的子浪验证下探深度（与单独运行该小周期时保持一致）。
 */
function resolveRecentVerifyTf({ recentTf, mainVerifyTf = '1h', explicitRecentVerifyTf = null, isStock = false } = {}) {
  if (isStock) return 'off';
  if (explicitRecentVerifyTf) {
    const ex = String(explicitRecentVerifyTf).toLowerCase();
    if (!VALID_VERIFY_TFS.has(ex)) {
      throw new Error(`--recent-verify-tf 须为 off / 4h / 1h / 15m / 5m，收到 ${explicitRecentVerifyTf}`);
    }
    return ex;
  }
  if (mainVerifyTf === 'off') return 'off';
  return ['1h', '15m', '5m'].includes(recentTf) ? '5m' : '1h';
}

/**
 * 为大级别树确定近期小级别的起点与分析模式。
 *
 * 模式：
 *   - manual：用户通过 --recent-start 手动指定
 *   - post-extreme：框架 A 主结构止于终点，且终点后已有足够反向样本
 *   - extending-final-leg：框架 B 末浪延伸中，或终点距今过短不足 20 根，回退拆解末浪
 */
function selectRecentAnchor(engine, higherTree, { mainTf, endTs, manualStartTs = null, requestedTf = null, isStock = false } = {}) {
  if (!higherTree || higherTree.isLeaf || !higherTree.primary) return null;
  const primary = higherTree.primary;
  const points = Array.isArray(primary.points) ? primary.points : [];
  if (points.length < 2) return null;

  const endPt = points[points.length - 1];
  const prevPt = points[points.length - 2];
  const labels = typeof engine.waveLabelsFor === 'function' ? engine.waveLabelsFor(primary.patternId) : [];
  const finalLegName = labels[points.length - 2] || '末';
  const ranked = typeof engine.buildRankedCounts === 'function' ? engine.buildRankedCounts(higherTree) : [];
  const topRanked = ranked && ranked[0];
  const ips = higherTree.inProgressStruct;

  if (Number.isFinite(manualStartTs)) {
    const span = Math.max(0, endTs - manualStartTs);
    const tf = selectRecentTimeframe({ mainTf, spanSeconds: span, requestedTf, isStock });
    if (!tf) return null;
    const afterEnd = manualStartTs >= endPt.timestamp;
    return {
      mode: afterEnd ? 'post-extreme' : 'manual',
      tf,
      startTs: manualStartTs,
      anchorPoint: afterEnd ? endPt : null,
      exactStart: true,
      finalLegName,
      reason: '用户指定 --recent-start',
    };
  }

  const isFrameworkBTop = !!(topRanked && topRanked.framing === 'B');
  const postSpan = Math.max(0, endTs - endPt.timestamp);
  const mainBarSec = RECENT_TF_SECONDS[mainTf] || 86400;
  const isFreshNonExtremeEnd = !!(primary.truncated || primary.orthodoxNonExtreme) && postSpan < mainBarSec;
  const postTf = (!isFrameworkBTop && !isFreshNonExtremeEnd && ips && ips.swingExtreme)
    ? selectRecentTimeframe({ mainTf, spanSeconds: postSpan, requestedTf, isStock })
    : null;
  const postBarsEst = postTf ? postSpan / RECENT_TF_SECONDS[postTf] : 0;

  if (!isFrameworkBTop && !isFreshNonExtremeEnd && ips && ips.swingExtreme && postTf && postBarsEst >= MIN_POST_EXTREME_BARS) {
    return {
      mode: 'post-extreme',
      tf: postTf,
      startTs: endPt.timestamp,
      anchorPoint: endPt,
      exactStart: false,
      direction: ips.structUp ? 'up' : 'down',
      finalLegName,
      reason: `大级别极值 ${endPt.price} 之后走出反向段`,
    };
  }

  // 回退：框架 B 末浪延伸中，或极值距今太短 → 拆解大级别最后一条腿
  const legSpan = Math.max(0, endTs - prevPt.timestamp);
  const legTf = selectRecentTimeframe({ mainTf, spanSeconds: legSpan, requestedTf, isStock });
  if (!legTf) return null;
  return {
    mode: 'extending-final-leg',
    tf: legTf,
    startTs: prevPt.timestamp,
    anchorPoint: prevPt,
    finalLegEnd: endPt,
    exactStart: false,
    direction: endPt.price >= prevPt.price ? 'up' : 'down',
    finalLegName,
    reason: isFrameworkBTop
      ? `大级别主选为框架 B（${finalLegName} 浪延伸中），回退拆解该进行中末浪`
      : `大级别极值距今较短（约 ${Math.floor(postBarsEst)} 根），回退拆解 ${finalLegName} 浪内部结构`,
  };
}

/**
 * 将小周期 K 线精确裁剪到大级别锚点极值所在的小周期 K 线（例如 1d 桶内定位 1h 最低/最高价）。
 * 若已精确指定起点或找不到桶内极值，则原样重编 index 返回。
 */
function trimCandlesToAnchorExtreme(candles, anchorPoint, mainBarSec, { exactStart = false } = {}) {
  if (!Array.isArray(candles) || !candles.length) return [];
  const reindex = (arr) => arr.map((c, i) => ({ ...c, index: i }));
  if (exactStart || !anchorPoint || !Number.isFinite(anchorPoint.timestamp) || !Number.isFinite(mainBarSec)) {
    return reindex(candles);
  }
  const winStart = anchorPoint.timestamp;
  const winEnd = winStart + mainBarSec;
  const isLow = anchorPoint.type === 'L';
  let bestIdx = -1;
  let bestVal = isLow ? Infinity : -Infinity;
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (!c || c.timestamp < winStart || c.timestamp >= winEnd) continue;
    const val = isLow ? c.low : c.high;
    if (isLow ? val < bestVal : val > bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return reindex(candles);
  return reindex(candles.slice(bestIdx));
}

function buildBinanceFetchPlan(tfKey, tfSpec) {
  const native = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }[tfKey];
  if (native) return { gran: native, aggTf: { fetchGranularity: native, aggregate: 'none' } };
  return { gran: 86400, aggTf: tfSpec };
}

/**
 * 异步运行近期小级别完整波浪树分析（不重复计算周/月线大背景与顶层读法）。
 */
async function runRecentSubDegreeAnalysis({
  engine,
  verifierModule,
  higherTree,
  higherMeta,
  options = {},
  fetchCandlesFn,
  transformHourly = null,
  spikes = [],
}) {
  const {
    product,
    mainTf,
    source,
    isStock = false,
    endTs,
    isHistoricalEnd = false,
    refresh = false,
    pricePrecision,
    quoteIncrement = null,
    binanceSymbol = null,
    market = 'crypto',
    name = null,
    displayTz = null,
    sourceLabel = '',
    requestedRecentTf = null,
    manualRecentStart = null,
    mainVerifyTf = '1h',
    explicitRecentVerifyTf = null,
    ignoreThinSpikes = false,
    spikeDetection = null,
  } = options;

  let manualStartTs = null;
  if (manualRecentStart) {
    const parsed = new Date(manualRecentStart);
    if (Number.isNaN(parsed.getTime())) throw new Error(`--recent-start 时间格式无效：${manualRecentStart}`);
    manualStartTs = Math.floor(parsed.getTime() / 1000);
  }

  let anchor = selectRecentAnchor(engine, higherTree, {
    mainTf,
    endTs,
    manualStartTs,
    requestedTf: requestedRecentTf,
    isStock,
  });
  if (!anchor) return null;

  const timeframes = { ...engine.TIMEFRAMES, '15m': { fetchGranularity: 900, aggregate: 'none' } };
  const mainBarSec = RECENT_TF_SECONDS[mainTf] || 86400;

  async function loadAndBuild(curAnchor) {
    const tfKey = curAnchor.tf;
    const tfSpec = timeframes[tfKey];
    if (!tfSpec) return null;
    const verifyTf = resolveRecentVerifyTf({
      recentTf: tfKey,
      mainVerifyTf,
      explicitRecentVerifyTf,
      isStock,
    });
    const start = new Date(curAnchor.startTs * 1000);
    const end = new Date(endTs * 1000);
    let rawCandles;
    let fetchGran;
    let aggTf;
    if (isStock) {
      rawCandles = await fetchCandlesFn(product, 86400, start, end, { refresh });
      fetchGran = 86400;
      aggTf = tfSpec;
    } else if (source === 'binance') {
      const plan = buildBinanceFetchPlan(tfKey, tfSpec);
      fetchGran = plan.gran;
      aggTf = plan.aggTf;
      rawCandles = await fetchCandlesFn(product, plan.gran, start, end, { refresh });
    } else {
      fetchGran = tfSpec.fetchGranularity;
      aggTf = tfSpec;
      rawCandles = await fetchCandlesFn(product, tfSpec.fetchGranularity, start, end, { refresh });
    }
    if (rawCandles && rawCandles.fetchErrors && rawCandles.fetchErrors.length) {
      throw new Error(`近期小级别 ${tfKey} K 线 ${rawCandles.fetchErrors.length} 个分页请求失败：${rawCandles.fetchErrors[0].reason}`);
    }
    if (!isStock && isHistoricalEnd && typeof engine.clipHistoricalTailIfNeeded === 'function') {
      rawCandles = await engine.clipHistoricalTailIfNeeded(rawCandles, {
        barSec: fetchGran,
        endTs,
        fetchFinerFn: (gran, s, e) => fetchCandlesFn(product, gran, s, e, { refresh }),
      });
    }
    let transformed = engine.transformCandles(rawCandles, aggTf)
      .filter((c) => c.timestamp >= curAnchor.startTs && c.timestamp <= endTs);
    if (ignoreThinSpikes && spikeDetection && spikes.length) {
      transformed = spikeDetection.clipThinSpikes(transformed, spikes).candles;
    }
    const candles = trimCandlesToAnchorExtreme(transformed, curAnchor.anchorPoint, mainBarSec, {
      exactStart: curAnchor.exactStart,
    });
    if (!candles.length) return { candles: [], verifyTf, curAnchor };

    // 非 post-extreme 或手动起点之外的过短样本校验
    if (curAnchor.mode === 'post-extreme' && candles.length < MIN_POST_EXTREME_BARS) {
      return { tooShort: true, candles, verifyTf, curAnchor };
    }

    let fine = engine.detectPivots(candles, 1, {});
    fine = engine.anchorBoundaryExtremes(candles, fine);
    const verifyStep = verifyTf === '5m' ? 300 : verifyTf === '15m' ? 900 : verifyTf === '4h' ? 14400 : 3600;
    const { tree, verifier } = await verifierModule.buildVerifiedCountTree(engine, fine, candles, {
      maxDepth: 5,
      beamK: 4,
      pricePrecision,
      product,
      mainTf: tfKey,
      finestTf: verifyTf,
      endTs,
      refresh,
      transformHourly,
      hourly: fetchGran === verifyStep ? rawCandles : undefined,
      fetchHourly: isStock ? undefined : (p, g, s, e) => fetchCandlesFn(p, g, s, e, { refresh }),
    });
    if (tree) tree.pricePrecision = pricePrecision;
    if (tree && tree.verification) Object.assign(tree.verification, verifier.stats);

    const last = candles[candles.length - 1];
    const meta = {
      product,
      timeframe: tfKey,
      startUtc: new Date(candles[0].timestamp * 1000).toISOString(),
      endUtc: new Date(endTs * 1000).toISOString(),
      generatedAtUtc: (higherMeta && higherMeta.generatedAtUtc) || new Date().toISOString(),
      source: sourceLabel || (higherMeta && higherMeta.source) || '',
      sampleCount: candles.length,
      binanceSymbol,
      market,
      name,
      displayTz: displayTz || (higherMeta && higherMeta.displayTz),
      quoteIncrement,
      pricePrecision,
      rangeHigh: Math.max(...candles.map((c) => c.high)),
      rangeLow: Math.min(...candles.map((c) => c.low)),
      lastClose: last ? last.close : null,
      lastCloseTs: last ? last.timestamp : null,
    };
    const scope = engine.buildWaveScope(meta, tree, { available: false, reason: '大级别已在上方呈现' });
    return {
      tooShort: false,
      mode: curAnchor.mode,
      tf: tfKey,
      verifyTf,
      anchor: curAnchor,
      candles,
      fine,
      tree,
      meta,
      scope,
    };
  }

  let built = await loadAndBuild(anchor);
  if (!built) return null;

  // 若裁剪到小级别真实极值后发现样本不足 20 根，自动二次回退到「进行中末浪」
  if (built.tooShort && anchor.mode === 'post-extreme') {
    const pts = higherTree.primary.points;
    const prevPt = pts[pts.length - 2];
    const endPt = pts[pts.length - 1];
    const legSpan = Math.max(0, endTs - prevPt.timestamp);
    const legTf = selectRecentTimeframe({
      mainTf,
      spanSeconds: legSpan,
      requestedTf: requestedRecentTf,
      isStock,
    });
    if (!legTf) return null;
    anchor = {
      mode: 'extending-final-leg',
      tf: legTf,
      startTs: prevPt.timestamp,
      anchorPoint: prevPt,
      finalLegEnd: endPt,
      exactStart: false,
      direction: endPt.price >= prevPt.price ? 'up' : 'down',
      finalLegName: anchor.finalLegName,
      reason: `裁剪至极值后仅 ${built.candles.length} 根 K 线，回退拆解 ${anchor.finalLegName} 浪内部结构`,
    };
    built = await loadAndBuild(anchor);
    if (!built || built.tooShort || !built.candles.length) return null;
  }

  if (!built.candles || !built.candles.length) return null;
  return {
    mode: built.mode,
    tf: built.tf,
    verifyTf: built.verifyTf,
    anchor: built.anchor,
    candles: built.candles,
    fine: built.fine,
    tree: built.tree,
    meta: built.meta,
    scope: built.scope,
    feedback: { applied: false },
    mapping: null,
  };
}

function approxPriceEqual(a, b, tol = 0.01) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * tol);
}

/**
 * 小级别回调是否已完成并验证为五浪驱动（用于大级别回撤风险同步）。
 */
function extractPullbackSubFromRecent(engine, recentResult, higherSwingExtreme) {
  const { tf, verifyTf, candles, fine, tree } = recentResult || {};
  const rIps = tree && tree.inProgressStruct;
  if (!candles || !candles.length || !fine || !fine.length || !higherSwingExtreme) return null;

  // 在小级别中找到与大级别 swingExtreme 对应的起点
  const startCandIdx = candles.findIndex((c) => c.timestamp >= higherSwingExtreme.timestamp);
  const slicedCandles = startCandIdx >= 0 ? candles.slice(startCandIdx).map((c, i) => ({ ...c, index: i })) : candles;
  const pivotStartIdx = fine.findIndex((p) => p.timestamp >= higherSwingExtreme.timestamp && approxPriceEqual(p.price, higherSwingExtreme.price, 0.005));
  let slicedFine = pivotStartIdx >= 0
    ? fine.slice(pivotStartIdx)
    : fine.filter((p) => p.timestamp >= higherSwingExtreme.timestamp);
  // 重映射 fine 中 index 到 slicedCandles 索引，保证 computeMeasures/rangeExtreme 一致
  const tsToIdx = new Map(slicedCandles.map((c) => [c.timestamp, c.index]));
  slicedFine = slicedFine
    .filter((p) => tsToIdx.has(p.timestamp))
    .map((p) => ({ ...p, index: tsToIdx.get(p.timestamp) }));

  let verifiedFiveWave = null;
  if (rIps && rIps.upTree && rIps.upTree.primary) {
    const up = rIps.upTree.primary;
    const isDriving = typeof engine.isDrivingPattern === 'function' ? engine.isDrivingPattern(up.patternId) : up.klass === 'driving';
    if (isDriving && up.score && up.score.tier1 === 0) {
      verifiedFiveWave = {
        label: (up.manual && up.manual.label) || engine.plainLabel(up.patternId),
        patternId: up.patternId,
        patternType: 'driving',
        roles: ['zigzag-a'],
        score: { tier1: up.score.tier1, tier2: up.score.tier2, tier3: up.score.tier3 },
        points: up.points.map((p) => ({ price: p.price, timestamp: p.timestamp, type: p.type, index: tsToIdx.get(p.timestamp) ?? p.index })),
        beyondEnds: false,
        verified: up.score.verificationStatus === 'verified',
        verifyTf,
        tf,
      };
    }
  }
  return {
    tf,
    verifyTf,
    candles: slicedCandles,
    fine: slicedFine,
    swingChar: rIps ? rIps.swingChar : null,
    swingExtreme: rIps ? rIps.swingExtreme : null,
    verifiedFiveWave,
  };
}

/**
 * 小 → 大实证回填：将近期小级别已验证的摆动段浪型与回调五浪结构同步回大级别树并重算派生。
 */
function applyRecentFeedbackToHigherTree(engine, higherTree, recentResult, { candles, finePivots, opts = {} } = {}) {
  const noFeedback = { applied: false };
  if (!higherTree || higherTree.isLeaf || !higherTree.primary || !recentResult || !recentResult.tree) {
    if (recentResult) recentResult.feedback = noFeedback;
    return noFeedback;
  }
  const ips = higherTree.inProgressStruct;
  const rTree = recentResult.tree;
  if (!ips || !ips.swingExtreme || rTree.isLeaf || !rTree.primary) {
    recentResult.feedback = noFeedback;
    return noFeedback;
  }

  const rPri = rTree.primary;
  const rStart = rPri.points[0];
  const rEnd = rPri.points[rPri.points.length - 1];
  const dirMatches = (rPri.direction === 'up') === Boolean(ips.structUp);
  const endpointsMatch = recentResult.mode === 'post-extreme'
    && dirMatches
    && approxPriceEqual(rStart.price, ips.invalidation, 0.01)
    && approxPriceEqual(rEnd.price, ips.swingExtreme.price, 0.01);

  if (!endpointsMatch) {
    recentResult.feedback = noFeedback;
    return noFeedback;
  }

  const prevParent = engine.deriveParentDegree(higherTree);
  const prevParentKey = prevParent && prevParent.primary ? prevParent.primary.key : null;
  const prevSwingChar = ips.swingChar || null;

  // 回填摆动段主结构与性格（标记来源周期，不替换大级别 K 线索引）
  ips.upTree = {
    primary: rPri,
    alternates: rTree.alternates || [],
    sourceTf: recentResult.tf,
  };
  ips.swingChar = rPri.klass;
  ips.swingVerifiedByRecent = {
    tf: recentResult.tf,
    verifyTf: recentResult.verifyTf,
    patternId: rPri.patternId,
    label: (rPri.manual && rPri.manual.label) || engine.plainLabel(rPri.patternId),
    verificationStatus: rPri.score ? rPri.score.verificationStatus : 'pending',
  };

  // 提取覆盖大级别回调的精细子级别数据
  const pbSub = extractPullbackSubFromRecent(engine, recentResult, ips.swingExtreme);
  if (pbSub) {
    ips.pullbackRecentSub = pbSub;
    if (ips.pullback) ips.pullback.recentSub = pbSub;
  }

  // 重算大级别轴②、现状研判与父级角色
  const primaryPts = higherTree.primary.points;
  const spanLast = primaryPts[primaryPts.length - 1];
  const primaryLastLegStart = primaryPts.length >= 2 ? primaryPts[primaryPts.length - 2] : null;
  const liveFine = Array.isArray(finePivots) ? engine.appendLiveExtreme(finePivots, spanLast, candles) : null;

  if (liveFine && Array.isArray(candles)) {
    higherTree.currentWaveStructures = engine.buildCurrentWaveStructures(liveFine, spanLast, candles, {
      ...opts,
      primaryLastLegStart,
      leg1CharOverride: ips.swingChar,
    });
    if (pbSub && pbSub.swingExtreme && higherTree.currentWaveStructures) {
      engine.syncPullbackExtremeToCws(higherTree.currentWaveStructures, { ...pbSub.swingExtreme, tf: recentResult.tf }, { structUp: ips.structUp });
    }
    higherTree.assessment = engine.situationAssessment(higherTree, candles, liveFine);
    if (typeof engine.applyParentDegreeToAssessment === 'function') {
      engine.applyParentDegreeToAssessment(higherTree);
    }
  } else if (higherTree.assessment) {
    higherTree.assessment.roleChar = ips.swingChar;
    higherTree.assessment.bounceHyp = engine.bounceHypotheses(
      primaryPts,
      ips.swingChar,
      ips.swingExtreme.price,
      { truncated: !!(engine.book && engine.book.isTruncated && engine.book.isTruncated(higherTree.primary)) },
    );
    if (typeof engine.applyParentDegreeToAssessment === 'function') {
      engine.applyParentDegreeToAssessment(higherTree);
    }
  }

  const nextParent = engine.deriveParentDegree(higherTree);
  const newParentKey = nextParent && nextParent.primary ? nextParent.primary.key : null;
  const feedback = {
    applied: true,
    prevSwingChar,
    newSwingChar: ips.swingChar,
    prevParentKey,
    newParentKey,
    swingPatternId: rPri.patternId,
    swingVerified: !!(rPri.score && rPri.score.verificationStatus === 'verified'),
    pullbackFiveWaveVerified: !!(pbSub && pbSub.verifiedFiveWave && pbSub.verifiedFiveWave.verified),
  };
  recentResult.feedback = feedback;
  return feedback;
}

const DRIVING_PATTERN_IDS = new Set([
  'impulse-strict',
  'diagonal-leading',
  'diagonal-ending',
  'diagonal-ending-expanding',
]);

function subWaveLabelsFor(patternId) {
  if (DRIVING_PATTERN_IDS.has(patternId)) return ['1', '2', '3', '4', '5'];
  if (patternId === 'zigzag-double' || patternId === 'sideways-double') return ['w', 'x', 'y'];
  if (patternId === 'zigzag-triple' || patternId === 'sideways-triple') return ['w', 'x', 'y', 'xx', 'z'];
  return ['a', 'b', 'c', 'd', 'e'];
}

function formatSubLegsCompact(upTree, px) {
  const up = upTree && upTree.primary;
  if (!up || !Array.isArray(up.points) || up.points.length < 2) return '';
  const labels = subWaveLabelsFor(up.patternId);
  return up.points.slice(1).map((pt, i) => `(${labels[i] || i + 1}) ${px(up.points[i].price)}→${px(pt.price)}`).join(' / ');
}

function classifyInProgressStructure(rIps) {
  if (!rIps || !rIps.swingExtreme) {
    return { kind: 'none', patternId: null, verified: false, hasPullback: false, isDown: false, isEndingDiagonal: false };
  }
  const upPri = rIps.upTree && rIps.upTree.primary;
  const patternId = upPri ? upPri.patternId : null;
  const verified = !!(upPri && upPri.score && upPri.score.verificationStatus === 'verified');
  const hasPullback = !!rIps.pullback;
  const isDown = rIps.structUp === false;
  const isEndingDiagonal = patternId === 'diagonal-ending' || patternId === 'diagonal-ending-expanding';
  let kind = 'unknown';
  if (rIps.swingChar === 'driving') kind = 'driving';
  else if (patternId === 'triangle') kind = 'triangle';
  else if (rIps.swingChar === 'corrective') kind = 'corrective';
  return { kind, patternId, verified, hasPullback, isDown, isEndingDiagonal };
}

/**
 * 大 → 小语境映射：把小级别局部结构与局部父级结论翻译成大级别语境下的对应含义。
 */
function buildHigherDegreeMapping(engine, higherTree, higherMeta, recentResult) {
  if (!higherTree || higherTree.isLeaf || !higherTree.primary || !recentResult) return null;
  const px = (v) => engine.formatPrice(v, (higherMeta && higherMeta.pricePrecision) ?? higherTree.pricePrecision);
  const hPri = higherTree.primary;
  const hPts = hPri.points;
  const hStart = hPts[0];
  const hEnd = hPts[hPts.length - 1];
  const hTfCn = (engine.TF_CN && engine.TF_CN[higherMeta.timeframe]) || higherMeta.timeframe;
  const rTfCn = (engine.TF_CN && engine.TF_CN[recentResult.tf]) || recentResult.tf;
  const down = hPri.direction === 'down';
  const hLabel = engine.plainLabel(hPri.patternId);
  const pd = engine.deriveParentDegree(higherTree);
  const pTop = pd && pd.primary;
  const rTree = recentResult.tree;
  const rPri = rTree && !rTree.isLeaf ? rTree.primary : null;
  const rIps = rTree && rTree.inProgressStruct;

  if (recentResult.mode === 'extending-final-leg') {
    const legName = (recentResult.anchor && recentResult.anchor.finalLegName) || '末';
    const breakWord = down ? '跌破' : '升破';
    const endWord = down ? '见底' : '见顶';
    let currentHigherTranslation = `${rTfCn}所见的局部反弹/回撤均属${hTfCn} ${legName} 浪内部结构，是否${endWord}须结合${hTfCn}极值确认`;
    if (rPri && rIps && rIps.swingExtreme) {
      const rLeg1End = px(rPri.points[rPri.points.length - 1].price);
      const rExt = px(rIps.swingExtreme.price);
      const rForm = engine.plainLabel(rPri.patternId);
      currentHigherTranslation = `${rTfCn}中首段已走出 ${rForm} 至 ${rLeg1End}、当前反向推进至 ${rExt}，均属${hTfCn}进行中的 ${legName} 浪内部子结构；守在 ${px(hEnd.price)} 内属末浪内部整理，${breakWord} ${px(hEnd.price)} 则确认${hTfCn} ${legName} 浪继续延伸，是否${endWord}仍须结合${hTfCn}极值确认`;
    } else if (rPri) {
      const rLeg1End = px(rPri.points[rPri.points.length - 1].price);
      const rForm = engine.plainLabel(rPri.patternId);
      currentHigherTranslation = `${rTfCn}当前（${rForm}至 ${rLeg1End}）仍在${hTfCn} ${legName} 浪内部延伸，尚未出现同级别反向段；若继续越过 ${px(hEnd.price)} 则${hTfCn} ${legName} 浪直接延伸，是否${endWord}须结合${hTfCn}极值确认`;
    }
    return {
      mode: recentResult.mode,
      contextSummary: `承接${hTfCn} ${px(hStart.price)} → ${px(hEnd.price)}（${hLabel}）进行中的 **${legName} 浪**内部精细拆解`,
      leg1HigherRole: `${rTfCn}当前拆解的就是${hTfCn}主结构的末浪（${legName} 浪）内部子浪`,
      currentHigherTranslation,
      currentHigherKind: 'extending-final-leg',
      higherInvalidation: hEnd.price,
    };
  }

  const rPd = rTree && !rTree.isLeaf ? engine.deriveParentDegree(rTree) : null;
  const rTop = rPd && rPd.primary;

  const higherParentRoleCn = pTop ? pTop.curLabel : (down ? '反弹浪' : '回调浪');
  const contextSummary = `承接${hTfCn} ${px(hStart.price)} → ${px(hEnd.price)}（${hLabel}）之后、自 **${px(hEnd.price)}** 起步的 ${higherParentRoleCn}`;

  let leg1HigherRole = `对应${hTfCn}「${higherParentRoleCn}」的首段内部结构`;
  if (rPri && pTop) {
    const rForm = engine.plainLabel(rPri.patternId);
    if (pTop.key === 'impulse') {
      leg1HigherRole = `${rTfCn}已验证「${px(rPri.points[0].price)}→${px(rPri.points[rPri.points.length - 1].price)}」为 ${rForm}，在${hTfCn}新推动浪读法下对应 **大浪①**（而在备选 X/B 调整读法下仅为第一段 a 腿）`;
    } else {
      leg1HigherRole = `${rTfCn}走出的「${px(rPri.points[0].price)}→${px(rPri.points[rPri.points.length - 1].price)}」（${rForm}）在${hTfCn} **${pTop.curLabel}** 中对应首段（若为五浪则仅为 a 腿、非完整调整）`;
    }
  }

  const cls = classifyInProgressStructure(rIps);
  const breakWord = down ? '跌破' : '升破';
  const reclaimWord = down ? '突破' : '跌破';
  const trendDir = down ? '跌' : '涨';
  const resumeDir = down ? '上涨' : '下跌';
  const nextWaveLabel = (pTop && pTop.key === 'impulse') ? '大浪③' : '下一段主推/C 浪';
  const higherAdjustLabel = `${hTfCn}大浪② / b 腿`;
  const hEndPx = px(hEnd.price);

  let currentHigherTranslation = '';
  if (cls.kind !== 'none' && rPri) {
    const pbStart = px(rPri.points[rPri.points.length - 1].price);
    const pbExt = px(rIps.swingExtreme.price);
    const rDown = cls.isDown;
    const reverseAction = rDown ? '回落' : '反抽';
    const counterBounceWord = rDown ? '反抽' : '回踩';
    const probeWord = rDown ? '下探' : '上冲';
    const breakExtWord = rDown ? '跌破' : '升破';
    const testDir = rDown ? '下' : '上';
    const bottomTopWord = rDown ? '见底' : '见顶';
    const stopWord = rDown ? '止跌' : '止涨';
    const localRole = rTop ? rTop.curLabel : '';
    const localRoleTxt = localRole ? `局部${localRole}` : '局部结构待明';
    const upPri = rIps.upTree && rIps.upTree.primary;

    if (cls.kind === 'driving') {
      if (cls.isEndingDiagonal) {
        currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 走出终结楔形五浪（${localRoleTxt}），终结楔形属末段衰竭结构，易出现急转反转；若再${breakExtWord} ${pbExt} 但守住 ${hEndPx} 则末浪短暂延伸考验 ${hEndPx}，在未${breakWord}${hTfCn}生死线 ${hEndPx} 前仍属${higherAdjustLabel}，一旦${breakWord} ${hEndPx} 则转化为${hTfCn}直接续${trendDir}/末浪延伸${cls.verified ? '' : '（当前子浪待验证）'}`;
      } else {
        currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 局部已成五浪（${localRoleTxt}），映射回${hTfCn}大局并非独立大空/大多转势：**在未${breakWord}${hTfCn}生死线 ${hEndPx} 前，它对应${hTfCn}大浪②/b 腿单锯齿的 (a) 浪（单段五浪不代表调整结束，${counterBounceWord} (b) 后仍有 (c) 浪${probeWord}风险；若直接${breakExtWord} ${pbExt} 但守住 ${hEndPx}，则 (a) 浪延伸或已转入 (c) 浪${probeWord}并向${testDir}考验 ${hEndPx}）；一旦${breakWord} ${hEndPx}，才转化为${hTfCn}直接续${trendDir}/末浪延伸**${cls.verified ? '' : '（当前子浪待验证，须防形态演变）'}`;
      }
    } else if (cls.kind === 'corrective') {
      const patLabel = upPri ? engine.plainLabel(upPri.patternId) : '三波调整';
      const verifyPrefix = cls.verified ? '完整调整结构已验证' : '三波调整初现（子浪待验证）';
      if (cls.hasPullback) {
        currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 为${patLabel}（${localRoleTxt}），对应${higherAdjustLabel}内部子结构：**${verifyPrefix}，${pbExt} 已具备${bottomTopWord}结束调整的条件**——守住 ${pbExt} 并${reclaimWord}前极值 ${pbStart} 偏向开启${nextWaveLabel}${resumeDir}；若再${breakExtWord} ${pbExt} 但守住 ${hEndPx}，则否定 ${pbExt} 已${stopWord}，转为原末段继续延伸或升级为更大复杂调整（如 w-x-y）并向${testDir}考验 ${hEndPx}；${breakWord} ${hEndPx} 则结构失效`;
      } else {
        currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 虽已走成${patLabel}（${localRoleTxt}），对应${higherAdjustLabel}内部子结构，**但价格仍在延伸、尚未出现有效${counterBounceWord}拐点**（${cls.verified ? `形态已具备随时${bottomTopWord}条件` : '子浪待验证'}）：待出现${stopWord}回撤确认后方看转向${nextWaveLabel}；继续${breakExtWord} ${pbExt} 则原末段直接延伸并向${testDir}考验 ${hEndPx}，守住 ${hEndPx} 结构维持，${breakWord}则结构失效`;
      }
    } else if (cls.kind === 'triangle') {
      currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 呈收缩三角形整理（${localRoleTxt}），对应${higherAdjustLabel}或中继蓄势末段：**三角形通常出现在调整尾声**，守住 ${pbExt} 并${reclaimWord} ${pbStart} 易直接触发${nextWaveLabel}${resumeDir}冲刺；若反向${breakExtWord} ${pbExt} 但守住 ${hEndPx}，则三角形收敛失效、转入更深调整考验 ${hEndPx}；${breakWord} ${hEndPx} 则形态与大结构一并失效${cls.verified ? '' : '（当前子浪待验证）'}`;
    } else {
      currentHigherTranslation = `${rTfCn}中 ${pbStart}→${pbExt} 处于${reverseAction}初期、内部结构待明（${localRoleTxt}），对应${higherAdjustLabel}早期阶段：**暂无法区分是五浪 (a) 浪（后续仍有二次${probeWord}）还是完整三波调整**，若继续${breakExtWord} ${pbExt} 则原${reverseAction}延续并向${testDir}考验 ${hEndPx}；暂以 ${pbStart} 与${hTfCn}生死线 ${hEndPx} 为上下边界观察，待小级别走出清晰 3 波或 5 波后再定性`;
    }
  } else if (cls.kind === 'none' && rPri) {
    const rEndPrice = px(rPri.points[rPri.points.length - 1].price);
    currentHigherTranslation = `${rTfCn}首段自 ${hEndPx} 推进至 ${rEndPrice} 后尚未展开同级别反向回撤，仍处于原方向首段延续期；继续${reclaimWord} ${rEndPrice} 则首段延伸，出现有效回撤后再按${higherAdjustLabel}跟踪，守住 ${hEndPx} 结构维持`;
  }

  return {
    mode: recentResult.mode,
    contextSummary,
    leg1HigherRole,
    currentHigherTranslation,
    currentHigherKind: cls.kind,
    higherInvalidation: hEnd.price,
  };
}

/**
 * 提取大级别 pullbackNarrative 中落在「当前局部极值 ext」与「大级别生死线 higherInvalidation」之间的条件延续目标。
 */
function extractBreakExtremeTargets(engine, higherTree, ips, higherInvalidation) {
  try {
    const nr = higherTree && higherTree.inProgressStruct && higherTree.inProgressStruct.pullback
      ? higherTree.inProgressStruct.pullback.narrative
      : null;
    if (!nr || !nr.higherDegree || !nr.extensionReading) return [];
    if (!ips || !ips.swingExtreme || !Number.isFinite(ips.swingExtreme.price)) return [];
    if (!engine || typeof engine.extensionPlainTargets !== 'function') return [];

    const ext = ips.swingExtreme.price;
    const et = engine.extensionPlainTargets(nr.extensionReading);
    if (!et || !Array.isArray(et.targets) || !et.targets.length) return [];

    const isBreakDown = !ips.structUp;
    if (et.down !== isBreakDown) return [];
    if (!Number.isFinite(et.trigger) || Math.abs(et.trigger - ext) / Math.max(Math.abs(ext), 1) > 0.005) {
      return [];
    }

    const hInval = Number.isFinite(higherInvalidation) ? higherInvalidation : null;
    const hasHigherBound = hInval != null && (isBreakDown ? hInval < ext : hInval > ext);
    return et.targets
      .map((t) => t && t.price)
      .filter((p) => {
        if (!Number.isFinite(p)) return false;
        if (isBreakDown ? p >= ext : p <= ext) return false;
        if (hasHigherBound && (isBreakDown ? p <= hInval : p >= hInval)) return false;
        return true;
      })
      .slice(0, 2);
  } catch (_) {
    return [];
  }
}

/**
 * 渲染顶部双层简报中的「近期精细分析」部分（不带独立免责声明）。
 */
function renderRecentBrief(engine, recentResult, higherMeta, higherTree) {
  if (!recentResult || !recentResult.meta) return '';
  const { meta, tree, tf, mode, anchor, feedback, mapping } = recentResult;
  const px = (v) => engine.formatPrice(v, meta.pricePrecision ?? (tree && tree.pricePrecision));
  const tfCn = (engine.TF_CN && engine.TF_CN[tf]) || tf;
  const startLabel = engine.scopeTime(meta.startUtc, meta, 'bar') || engine.fmtTime(meta.startUtc);
  const L = [];
  const modeTag = mode === 'extending-final-leg' ? `（进行中 ${anchor.finalLegName} 浪内部）` : '';
  L.push(`## 近期精细分析（${tfCn}${modeTag}，自 ${startLabel} 起）`);
  L.push('');
  if (mapping && mapping.contextSummary) {
    L.push(`> 承接定位：${mapping.contextSummary}${feedback && feedback.applied ? `；已将 ${tf} 实证结构回填校准上方大级别结论` : ''}。`);
    L.push('');
  }

  if (!tree || tree.isLeaf || !tree.primary) {
    L.push(`近期 ${tfCn}（${meta.sampleCount} 根 K 线）区间太短，暂未拆出独立浪型，详细数据见下方 ${tf} 技术细节。`);
    L.push('');
    return L.join('\n');
  }

  const ranked = engine.buildRankedCounts(tree) || [];
  const primary = ranked[0];
  const ips = tree.inProgressStruct;
  const a = tree.assessment;
  const verifyTxt = primary && primary.verificationStatus === 'verified' ? `子浪已验证至 ${recentResult.verifyTf}` : '子浪待验证';

  if (primary) {
    const first = primary.legs[0];
    const last = primary.legs[primary.legs.length - 1];
    const fullLabel = primary.label.replace(/（(.+)）$/, ' $1');
    const moveCn = primary.direction === 'down' ? '下跌' : '上涨';
    const roleHint = mapping && mapping.leg1HigherRole ? `；${mapping.leg1HigherRole}` : '';
    L.push(`1. 近期首段结构：${px(first.from)} → ${px(last.to)} 的${moveCn}结构为 **${fullLabel}**（${verifyTxt}）${roleHint}。`);
  }

  const transTxt = mapping && mapping.currentHigherTranslation ? ` → **大级别语境**：${mapping.currentHigherTranslation}` : '';
  if (ips && ips.swingExtreme) {
    const dirCn = ips.structUp ? '反弹' : '回调';
    const charCn = ips.swingChar === 'driving' ? '五浪推动' : ips.swingChar === 'corrective' ? '三波调整' : '结构待明';
    const upPat = ips.upTree && ips.upTree.primary ? engine.plainLabel(ips.upTree.primary.patternId) : '';
    const ver = ips.upTree && ips.upTree.primary && ips.upTree.primary.score && ips.upTree.primary.score.verificationStatus === 'verified' ? '已验证' : '待验证';
    const subLegs = formatSubLegsCompact(ips.upTree, px);
    const subLegsTxt = subLegs ? `：${subLegs}` : '';
    let pbInner = '';
    if (ips.pullback) {
      const pivotTxt = engine.lastPivotCn(ips.pullback.to, meta, px(ips.pullback.to.price));
      const cws = tree.currentWaveStructures;
      const legEnd = (cws && cws.ext === ips.swingExtreme.price && typeof engine.currentLegEndCn === 'function')
        ? engine.currentLegEndCn(cws, meta, px, ips)
        : null;
      if (legEnd && legEnd.lastCn && Math.abs(ips.pullback.to.price - legEnd.price) > 1e-9) {
        const extLbl = !ips.structUp
          ? legEnd.labelWithPrice.replace(/^回撤高点/, '反抽高点')
          : legEnd.labelWithPrice;
        pbInner = `${extLbl}，${legEnd.lastCn}`;
      } else if (legEnd && typeof engine.isNoiseProvisionalTail === 'function' && engine.isNoiseProvisionalTail(cws, ips)) {
        pbInner = !ips.structUp
          ? legEnd.labelWithPrice.replace(/^最近高点/, '反抽高点')
          : legEnd.labelWithPrice.replace(/^最近低点/, '回撤低点');
      } else {
        pbInner = pivotTxt;
      }
    }
    const pbTxt = ips.pullback
      ? `，目前反抽/回撤中（${pbInner}${meta.lastClose != null ? `，现 ${px(meta.lastClose)}` : ''}）`
      : '，仍在延伸中';
    L.push(`2. 眼下进行结构：${px(ips.invalidation)} 启动的${dirCn}已至 **${px(ips.swingExtreme.price)}**（内部 ${charCn}${upPat ? `·${upPat}，${ver}` : ''}${subLegsTxt}）${pbTxt}${transTxt}。`);
  } else {
    const noLegInval = a && a.invalidation != null
      ? px(a.invalidation)
      : (mapping && mapping.higherInvalidation != null ? px(mapping.higherInvalidation) : '—');
    L.push(`2. 眼下进行结构：${noLegInval} 之后暂无明显在建新腿${transTxt}。`);
  }

  // 短线关键位与生死线
  const closeNow = meta.lastClose != null ? Number(meta.lastClose) : null;
  const hInvalNum = mapping && mapping.higherInvalidation != null && Number.isFinite(Number(mapping.higherInvalidation))
    ? Number(mapping.higherInvalidation)
    : null;
  const hInval = hInvalNum != null ? px(hInvalNum) : null;
  const keyParts = [];
  if (ips && ips.swingExtreme) {
    const ext = ips.swingExtreme.price;
    const amp = ext - ips.invalidation;
    const fib = ips.pullback && ips.pullback.fibTargets
      ? ips.pullback.fibTargets.filter((t) => t.mult === 0.5 || t.mult === 0.618).map((t) => t.price).sort((x, y) => x - y)
      : [0.5, 0.618].map((m) => ext - amp * m).sort((x, y) => x - y);
    if (ips.structUp) {
      keyParts.push(`短线回踩支撑 ${fib.map(px).join(' ~ ')}`);
    } else {
      keyParts.push(`短线反抽阻力 ${fib.map(px).join(' ~ ')}`);
    }
    const isBreakDown = !ips.structUp;
    const hasHigherBoundOnBreakSide = hInvalNum != null && (isBreakDown ? hInvalNum < ext : hInvalNum > ext);
    if (hasHigherBoundOnBreakSide) {
      const breakTargets = extractBreakExtremeTargets(engine, higherTree, ips, hInvalNum);
      const breakVerb = isBreakDown ? '破位' : '升破';
      const denyTxt = ips.pullback ? (isBreakDown ? '否定止跌，' : '否定见顶，') : '';
      const contTxt = isBreakDown ? '回调延续' : '反抽延续';
      if (breakTargets.length) {
        keyParts.push(`${breakVerb} ${px(ext)} ${denyTxt}${contTxt}先看 ${breakTargets.map(px).join(' / ')}、再考验大级别生死线 ${hInval}`);
      } else {
        keyParts.push(`${breakVerb} ${px(ext)} ${denyTxt}${contTxt}考验大级别生死线 ${hInval}`);
      }
    } else {
      keyParts.push(ips.structUp ? `突破 ${px(ext)} 转强` : `破位 ${px(ext)} 续跌`);
    }
  }
  const rInval = a ? px(a.invalidation) : null;
  const invalNote = hInval && rInval && hInval !== rInval
    ? `近期结构线 **${rInval}**，大级别生死线 **${hInval}**`
    : `关键位 **${rInval || hInval}**`;
  L.push(`3. 短线位置与生死线：${invalNote}${keyParts.length ? `；${keyParts.join('；')}` : ''}（现价 ${closeNow != null ? px(closeNow) : '—'}）。`);

  if (a && Array.isArray(a.fibTimeWindows) && a.fibTimeWindows.length) {
    const winTxt = a.fibTimeWindows.slice(0, 3).map((w) => `**${engine.fmtTime(w.ts * 1000)}**（${w.count}组共振）`).join('、');
    L.push(`4. 近期时间窗（${tf} 共振参考）：${winTxt}。`);
  }
  L.push('');
  return L.join('\n');
}

/**
 * 渲染简报末尾「综合情景与盯盘总结」（3 条条件情景 + 1 条总结与展望），严格取自引擎既有数值。
 */
function renderCombinedOutlook(engine, higherTree, higherMeta, recentResult = null) {
  if (!higherTree || higherTree.isLeaf || !higherTree.primary || !higherTree.assessment) return '';
  const a = higherTree.assessment;
  const hInval = a.invalidation;
  if (!Number.isFinite(hInval)) return '';

  const pp = (higherMeta && higherMeta.pricePrecision != null)
    ? higherMeta.pricePrecision
    : higherTree.pricePrecision;
  const px = (v) => engine.formatPrice(v, pp);
  const hPri = higherTree.primary;
  const down = a.structDir === 'down';
  const breakVerb = down ? '跌破' : '升破';
  const reclaimVerb = down ? '突破' : '跌破';
  const confirmAction = down ? '站上' : '跌破';
  const contMove = down ? '上涨' : '下跌';
  const stopWord = down ? '止跌' : '见顶';

  const hIps = higherTree.inProgressStruct;
  const hExt = hIps && hIps.swingExtreme && Number.isFinite(hIps.swingExtreme.price)
    ? hIps.swingExtreme.price : null;
  const hNr = hIps && hIps.pullback ? hIps.pullback.narrative : null;

  const rTree = recentResult && recentResult.tree && !recentResult.tree.isLeaf ? recentResult.tree : null;
  const rIps = rTree ? rTree.inProgressStruct : null;
  const rCws = rTree ? rTree.currentWaveStructures : null;

  let localExt = null;
  if (
    recentResult && recentResult.mode !== 'extending-final-leg'
    && rIps && rIps.swingExtreme && Number.isFinite(rIps.swingExtreme.price)
    && Boolean(rIps.structUp) !== down
  ) {
    const cand = rIps.swingExtreme.price;
    if (down ? cand > hInval : cand < hInval) localExt = cand;
  }
  if (localExt == null && hNr && Number.isFinite(hNr.structureLine) && hExt != null) {
    const cand = hNr.structureLine;
    if (down ? (cand > hInval && cand < hExt) : (cand < hInval && cand > hExt)) {
      localExt = cand;
    }
  }

  // 严格位于 localExt 与 hExt 之间的近端关键位，区分「实际反抽/回撤极值 (pivot)」与「止跌/见顶确认位 (confirm)」
  const confirmItems = [];
  if (localExt != null && hExt != null) {
    const inBetween = (p) => Number.isFinite(p) && (down ? (p > localExt && p < hExt) : (p < localExt && p > hExt));
    const rawConfirms = [];
    if (rCws && rCws.ext === localExt && rCws.pullbackExtreme && inBetween(rCws.pullbackExtreme.price)) {
      rawConfirms.push({ price: rCws.pullbackExtreme.price, kind: 'pivot' });
    }
    if (hNr && hNr.reboundConfirmation && hNr.reboundConfirmation.next && inBetween(hNr.reboundConfirmation.next.price)) {
      rawConfirms.push({ price: hNr.reboundConfirmation.next.price, kind: 'confirm' });
    }
    rawConfirms.sort((x, y) => Math.abs(x.price - localExt) - Math.abs(y.price - localExt));
    for (const item of rawConfirms) {
      const dup = confirmItems.find((kept) => Math.abs(kept.price - item.price) / Math.max(Math.abs(item.price), 1) <= 0.0005);
      if (dup) {
        if (item.kind === 'confirm') dup.kind = 'confirm';
        continue;
      }
      confirmItems.push({ ...item });
      if (confirmItems.length >= 2) break;
    }
  }
  const confirmLevels = confirmItems.map((x) => x.price);
  const confirmItemLabel = (kind) => (kind === 'confirm'
    ? (down ? '反弹确认位' : '见顶确认位')
    : (down ? '反抽前高' : '回撤前低'));
  const formatConfirmClause = (item) => (item.kind === 'confirm'
    ? `${confirmAction}${confirmItemLabel('confirm')} **${px(item.price)}**（确认${stopWord}）`
    : `${reclaimVerb}${confirmItemLabel('pivot')} **${px(item.price)}**（延续${down ? '上攻' : '下探'}）`);

  // 破 localExt 但守住 hInval 之间的延续目标
  let midTargets = [];
  if (localExt != null) {
    const targetIps = (rIps && rIps.swingExtreme && Math.abs(rIps.swingExtreme.price - localExt) <= 1e-9)
      ? rIps
      : { structUp: !down, swingExtreme: { price: localExt } };
    midTargets = extractBreakExtremeTargets(engine, higherTree, targetIps, hInval);
  }

  // 破 hInval 后的大级别续行目标
  const cwsStructs = (higherTree.currentWaveStructures && Array.isArray(higherTree.currentWaveStructures.structures))
    ? higherTree.currentWaveStructures.structures : [];
  const directCont = cwsStructs.find((s) => s.tier1 === 0 && s.id === 'cont-impulse-3' && s.directContinuation);
  const dirProj = directCont && Array.isArray(directCont.projection)
    ? directCont.projection.filter((t) => t.price > 0) : [];
  const ranked = (typeof engine.buildRankedCounts === 'function' ? engine.buildRankedCounts(higherTree) : []) || [];
  const cb = ranked.slice(1).find((c) => c.finalWaveInProgress && Array.isArray(c.projection) && c.projection.length);
  const extProj = cb ? cb.projection.filter((t) => t.price > 0) : [];
  const rawAfter = dirProj.length ? dirProj : extProj;
  const afterBreakTxt = rawAfter.length
    ? `，续${down ? '跌' : '涨'}参考 ${rawAfter.slice(0, 3).map((t) => px(t.price)).join(' / ')}${rawAfter.some((t) => t.log) ? '（对数）' : ''}`
    : '';

  const closeNow = (recentResult && recentResult.meta && recentResult.meta.lastClose != null)
    ? Number(recentResult.meta.lastClose)
    : (higherMeta && higherMeta.lastClose != null ? Number(higherMeta.lastClose) : null);

  // 顺大级别当前波段方向的前方目标与浅五浪护栏
  const h = a.bounceHyp;
  const lean = h ? h.lean : null;
  const tgRaw = h ? (lean === 'three' ? h.three.targets : lean === 'b' ? h.b.targets : h.xx.targets).filter((t) => t.price > 0) : [];
  const aheadTargets = tgRaw
    .filter((t) => (hExt != null ? (down ? t.price > hExt : t.price < hExt) : true))
    .slice(0, 3);
  const followTxt = aheadTargets.length
    ? `，${down ? '上看' : '下看'}目标 ${aheadTargets.map((t) => px(t.price)).join(' / ')}`
    : '';

  const pd = typeof engine.deriveParentDegree === 'function' ? engine.deriveParentDegree(higherTree) : null;
  const pm = pd && pd.primary;
  const wholeAmp = h && h.whole > 0 ? h.whole : Math.abs(hPri.points[0].price - hPri.points[hPri.points.length - 1].price);
  const swingRecRatio = (hExt != null && wholeAmp > 0) ? Math.abs(hExt - hInval) / wholeAmp : null;
  const beyondExtreme = hExt != null && closeNow != null && (down ? closeNow > hExt : closeNow < hExt);
  const shallowFiveWave = Boolean(
    pm && pm.key === 'impulse'
    && hIps && hIps.swingChar === 'driving'
    && swingRecRatio != null && swingRecRatio < 0.25
    && !beyondExtreme,
  );

  let roleNote;
  if (lean === 'three') {
    roleNote = shallowFiveWave
      ? '偏向确认转势推动（未越过前仍防仅属 X/B 调整 a 腿）'
      : '偏向开启推动 3 浪主推';
  } else if (lean === 'b') {
    roleNote = `延续大级别 B 浪（后续仍须防 C 浪${down ? '下跌' : '上涨'}）`;
  } else {
    roleNote = `延续大级别 X 连接浪（后续仍须防 Y 浪${down ? '下跌' : '上涨'}）`;
  }

  let timeLimitTxt = '';
  if (hNr && hNr.higherDegree && hNr.extensionReading && typeof engine.extensionPlainTargets === 'function' && typeof engine.fmtTime === 'function') {
    const et = engine.extensionPlainTargets(hNr.extensionReading);
    if (et && Number.isFinite(et.until) && et.untilForm) {
      timeLimitTxt = `；形态时间参考：${et.untilForm}上限 **${engine.fmtTime(et.until * 1000)}**，到期未走完则该形态排除`;
    }
  }

  const L = ['## 综合情景与盯盘总结', ''];

  // 情景①：顺当前反向段方向突破/确认
  const s1Title = down ? '情景①（偏多/突破确认）' : '情景①（偏空/破位确认）';
  if (localExt != null && hExt != null) {
    const cStr = confirmItems.length
      ? `，先看${confirmItems.map(formatConfirmClause).join('、')}`
      : '';
    L.push(`1. **${s1Title}**：守住 **${px(localExt)}**${cStr}，进一步${reclaimVerb}前极值 **${px(hExt)}** 后${roleNote}${followTxt}。`);
  } else if (localExt != null) {
    const cStr = confirmItems.length ? `并${confirmItems.map(formatConfirmClause).join('、')}，` : '，';
    L.push(`1. **${s1Title}**：守住 **${px(localExt)}**${cStr}${reclaimVerb}后偏向${contMove}${followTxt}。`);
  } else if (hExt != null) {
    L.push(`1. **${s1Title}**：守住大级别生死线 **${px(hInval)}** 并有效${reclaimVerb}前极值 **${px(hExt)}** 后${roleNote}${followTxt}。`);
  } else {
    L.push(`1. **${s1Title}**：守住大级别生死线 **${px(hInval)}**，待小级别走出明确反转结构后看${contMove}${followTxt}。`);
  }

  // 情景②：破近期极值 -> 大级别生死线 -> 续行
  const s2Title = down ? '情景②（偏空/破位续跌）' : '情景②（偏多/突破续涨）';
  if (localExt != null) {
    const midTxt = midTargets.length ? `先看区间延续位 **${midTargets.map(px).join(' / ')}**、` : '';
    L.push(`2. **${s2Title}**：若${breakVerb} **${px(localExt)}**，则否定 ${px(localExt)} 已${stopWord}，${midTxt}继续向${down ? '下' : '上'}考验大级别生死线 **${px(hInval)}**；一旦${breakVerb} **${px(hInval)}** 则原结构失效，转入大级别直接续${down ? '跌' : '涨'}${afterBreakTxt}。`);
  } else {
    L.push(`2. **${s2Title}**：若直接${breakVerb}大级别生死线 **${px(hInval)}**，则原阶段结构失效，转入大级别直接续${down ? '跌' : '涨'}${afterBreakTxt}。`);
  }

  // 情景③：区间震荡/复杂整理
  if (localExt != null && hExt != null) {
    const [rLo, rHi] = [localExt, hExt].sort((x, y) => x - y);
    const nearNote = confirmItems.length
      ? `；近端留意${confirmItemLabel(confirmItems[0].kind)} **${px(confirmItems[0].price)}** 得失`
      : '';
    L.push(`3. **情景③（区间震荡/复杂整理）**：在未有效${reclaimVerb} **${px(hExt)}** 也未${breakVerb} **${px(localExt)}** 前，处于 **${px(rLo)} ~ ${px(rHi)}** 区间内延续横盘或复杂调整（如平台形 / w-x-y）${nearNote}${timeLimitTxt}。`);
  } else if (hExt != null) {
    const [rLo, rHi] = [hInval, hExt].sort((x, y) => x - y);
    L.push(`3. **情景③（区间震荡/复杂整理）**：在 **${px(rLo)} ~ ${px(rHi)}** 区间内维持震荡整固，待选择方向破位${timeLimitTxt}。`);
  } else {
    L.push(`3. **情景③（区间震荡/复杂整理）**：在守住 **${px(hInval)}** 前仍属内部整理蓄势，待走出清晰子结构后再定方向${timeLimitTxt}。`);
  }

  // 总结与展望
  const hTfCn = (engine.TF_CN && engine.TF_CN[higherMeta && higherMeta.timeframe]) || (higherMeta && higherMeta.timeframe) || '大级别';
  const rTfCn = recentResult && recentResult.tf ? ((engine.TF_CN && engine.TF_CN[recentResult.tf]) || recentResult.tf) : null;
  const scopeLabel = rTfCn ? `${hTfCn}+${rTfCn}` : hTfCn;
  const closeTxt = closeNow != null ? `现价 **${px(closeNow)}**，` : '';
  const posTxt = hExt != null
    ? `处于 ${px(hInval)}→${px(hExt)} ${down ? '反弹' : '回调'}后的${localExt != null ? ` ${px(localExt)} 附近整理` : '运行'}阶段`
    : `围绕 **${px(hInval)}** 运行`;
  const localSideWord = down ? '支撑' : '阻力';
  const confirmSideWord = down ? '压力' : '支撑';
  let pivotWatch;
  if (localExt != null && hExt != null) {
    const upLevels = confirmLevels.length ? `${confirmLevels.map(px).join(' / ')}** / **${px(hExt)}` : px(hExt);
    pivotWatch = `短线紧盯 **${px(localExt)}** ${localSideWord}与 **${upLevels}** ${confirmSideWord}得失`;
  } else if (hExt != null) {
    pivotWatch = `短线紧盯 **${px(hExt)}** ${confirmSideWord}突破确认`;
  } else {
    pivotWatch = '待小级别方向明朗';
  }
  L.push(`4. **总结与展望**（${scopeLabel}）：${closeTxt}${posTxt}；${pivotWatch}；**${px(hInval)}** 为${hTfCn}结构总生死线（${breakVerb}即原结构失效）。`);
  L.push('');
  return L.join('\n');
}

/**
 * 渲染近期小级别折叠技术细节（含轴①②③，已去重周/月线大背景与顶层读法）。
 */
function renderRecentDetails(engine, recentResult, higherMeta, { verbose = false } = {}) {
  if (!recentResult || !recentResult.meta) return '';
  const { meta, tree, tf, scope, mapping } = recentResult;
  const pp = meta.pricePrecision ?? (tree && tree.pricePrecision);
  const L = [];
  const ranked = tree ? engine.renderRankedCounts(tree, pp, [], meta, { verbose }) : '';
  const curWave = tree ? engine.renderCurrentWaveStructures(tree, pp, meta) : '';
  const hasAxis2 = !!curWave;
  const axis3 = tree ? engine.renderAxis3(tree, pp, meta, { verbose, hasAxis2 }) : '';
  const axesLabel = `${ranked ? '①' : ''}${hasAxis2 ? '②' : ''}${axis3 ? '③' : ''}` || '①②③';

  L.push(`<details><summary>近期小级别技术细节（${tf} 轴${axesLabel}${verbose ? ' 全文、数法打分' : ''}，含大级别映射）</summary>`);
  L.push('');
  L.push(engine.renderReportMeta(meta));
  L.push('');
  if (scope) {
    const scopeStart = engine.scopeTime(scope.startUtc, meta, 'window');
    const scopeS = engine.scopeTime(scope.structureStartUtc, meta, 'bar');
    const tfCn = (engine.TF_CN && engine.TF_CN[tf]) || tf;
    L.push(`> 近期数浪范围：从 ${scopeStart || '未知'} 起按${tfCn}数浪，起点价格 ${engine.formatPrice(scope.startPrice, pp)}${scopeS ? `（S @ ${scopeS}）` : ''}；已承接大级别背景，此处不再重复周/月线背景。`);
    L.push('');
  }
  if (mapping) {
    L.push('## 与大级别对应关系（大级别语境映射）');
    L.push('');
    if (mapping.contextSummary) L.push(`- 承接定位：${mapping.contextSummary}`);
    if (mapping.leg1HigherRole) L.push(`- 首段对应：${mapping.leg1HigherRole}`);
    if (mapping.currentHigherTranslation) L.push(`- 当前进行段翻译：${mapping.currentHigherTranslation}`);
    L.push('');
  }
  if (ranked) {
    L.push(ranked);
    const parentRole = tree ? engine.renderParentRole(tree, pp, null, null, { verbose }) : '';
    if (parentRole) L.push(parentRole);
    L.push('---', '');
  }
  if (curWave) {
    L.push(curWave);
    L.push('---', '');
  }
  if (axis3) {
    L.push(axis3);
    L.push('---', '');
  }
  if (verbose && tree) {
    const treeText = engine.renderTreeText(tree, 0, pp);
    const treeLineCount = treeText ? treeText.split('\n').length : 0;
    L.push('## 近期小级别规则树与打分', '');
    L.push(`<details><summary>展开 ${tf} 规则树（共 ${treeLineCount} 行）</summary>`, '', '```', treeText, '```', '', '</details>', '');
    L.push('**近期小级别进行中结构（未确认）**', '', '```', engine.renderInProgressText(tree.inProgressStruct, pp), '```', '');
  }
  L.push('</details>');
  return L.join('\n').replace(/；专章待补/g, '');
}

/**
 * 序列化近期小级别结果，挂载到主 JSON 顶层 `recent` 字段（不含原始 K 线数组）。
 */
function serializeRecentResult(engine, recentResult) {
  if (!recentResult || !recentResult.meta) return null;
  const { mode, tf, verifyTf, anchor, feedback, mapping, meta, scope, tree } = recentResult;
  return {
    mode,
    tf,
    verifyTf,
    anchor: anchor ? {
      mode: anchor.mode,
      startTs: anchor.startTs,
      startUtc: new Date(anchor.startTs * 1000).toISOString(),
      exactStart: !!anchor.exactStart,
      anchorPrice: anchor.anchorPoint ? anchor.anchorPoint.price : null,
      anchorType: anchor.anchorPoint ? anchor.anchorPoint.type : null,
      finalLegName: anchor.finalLegName || null,
      reason: anchor.reason || null,
    } : null,
    feedback: feedback || { applied: false },
    mapping: mapping || null,
    meta,
    scope,
    tree: tree ? engine.serializeTree(tree) : null,
    inProgressTree: tree ? engine.serializeInProgress(tree.inProgressStruct) : null,
    rankedCounts: tree ? engine.serializeRankedCounts(tree) : null,
    noLegalCount: !!(tree && tree.primary && engine.countInvalid(tree.primary)),
    counterTrendExcluded: (tree && tree.counterTrendExcluded) || [],
    currentWaveStructures: tree ? engine.serializeCurrentWaveStructures(tree) : null,
    parentDegree: tree ? engine.serializeMultiDegree(tree, tf) : null,
  };
}

module.exports = {
  RECENT_TF_ORDER,
  RECENT_TF_SECONDS,
  MIN_POST_EXTREME_BARS,
  selectRecentTimeframe,
  resolveRecentVerifyTf,
  selectRecentAnchor,
  trimCandlesToAnchorExtreme,
  runRecentSubDegreeAnalysis,
  extractPullbackSubFromRecent,
  applyRecentFeedbackToHigherTree,
  subWaveLabelsFor,
  formatSubLegsCompact,
  classifyInProgressStructure,
  buildHigherDegreeMapping,
  extractBreakExtremeTargets,
  renderRecentBrief,
  renderCombinedOutlook,
  renderRecentDetails,
  serializeRecentResult,
};
