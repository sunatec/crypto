'use strict';

const { getCandles } = require('./candle-cache');

// Overlap page boundaries because the API's end can be exclusive.
// options.granularity：底层序列粒度（默认 3600；--verify-tf 15m 时为 900）。
async function fetchSharedHourly(fetchPage, product, start, end, pageHours = 298, options = {}) {
  if (!(pageHours > 0 && pageHours < 299)) throw new Error('Hourly page must be below the API limit');
  const { granularity = 3600, ...cacheOptions } = options;
  if (!fetchPage) return getCandles(product, granularity, start, end, { ...cacheOptions, pageBars: pageHours });
  // Explicitly injected fetchers retain the original offline, non-persistent path.
  const pages=[];
  for (let cursor=start.getTime();cursor<end.getTime();) {
    const stop=Math.min(cursor+pageHours*granularity*1000,end.getTime());pages.push([cursor,stop]);cursor=stop;
  }
  const merged=new Map(),fetchErrors=[];
  // Fetch independent pages in small batches; merge in page order for deterministic overlaps.
  for (let i=0;i<pages.length;i+=3) {
    const batch=pages.slice(i,i+3);
    const results=await Promise.allSettled(batch.map(([from,to])=>fetchPage(product,granularity,new Date(from),new Date(to))));
    results.forEach((r,j)=>{
      if(r.status==='fulfilled') for (const c of r.value) merged.set(c.timestamp,c);
      else fetchErrors.push({fromTimestamp:batch[j][0]/1000,toTimestamp:batch[j][1]/1000,reason:'小时行情分页请求失败'});
    });
  }
  const result=[...merged.values()].sort((a,b)=>a.timestamp-b.timestamp);
  result.fetchErrors=fetchErrors;
  return result;
}

// 交易所断档（如 Coinbase 2025-10-25、2026-05-08 各缺 5 小时，5 分钟线同样缺失）会让跨过它的整条腿
// 无法验证。只补"藏不住新极值"的短缺口：≤MAX_GAP_HOURS，且缺口所在母级 K 线的最高/最低价都已出现在
// 现有小时线里——缺口内价格因此被夹在已观测区间内。补线按前收→后开线性插值、高低相同，标 filled；
// 端点定位只认真实 K 线，落在补线上的枢轴剔除。无母级 K 线、缺口过长或母级极值可能落在缺口里则不补。
const MAX_GAP_HOURS = 6;
// 子腿验证的下钻周期链（由粗到细）；4h/1h/15m 共用同一份底层行情，5m 在 15m 拆不出且腿长≤24h 时按局部窗口按需下钻。
const CASCADE = ['4h', '1h', '15m', '5m'];
const SECONDS = { '1w':604800, '1d':86400, '4h':14400, '1h':3600, '15m':900, '5m':300 };
const MAX_FIVE_MIN_SPAN_SECONDS = 24 * 3600;
// 最细验证周期决定全区间底层序列粒度：15m/5m 先取 15 分钟线，5m 仅按需补局部窗口；其余沿用小时线。
const baseSecondsFor = finestTf => (finestTf === '15m' || finestTf === '5m') ? 900 : 3600;
const unitLabel = step => step === 3600 ? '小时' : (step / 60) + ' 分钟';

function mergeTimeWindows(windows, gapSeconds = 3600) {
  const merged = [];
  const valid = (windows || [])
    .filter(w => Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1]) && w[0] < w[1])
    .map(([a, b]) => [a, b])
    .sort((a, b) => a[0] - b[0]);
  for (const [from, to] of valid) {
    const prev = merged.at(-1);
    if (prev && from <= prev[1] + gapSeconds) prev[1] = Math.max(prev[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
function fillShortGaps(hours, parentCandles, parentWidth, tolerance, step = 3600) {
  const gaps = [];
  if (!hours.length) return { series: hours, gaps };
  const parents = new Map((parentCandles || []).map(c => [c.timestamp, c]));
  const bucketOf = ts => ts - ((ts % parentWidth) + parentWidth) % parentWidth;
  const observed = new Map(); // 母级桶 → 已观测小时线的最高/最低
  if (parentWidth) for (const c of hours) {
    const k = bucketOf(c.timestamp);
    const o = observed.get(k) || { hi: -Infinity, lo: Infinity };
    o.hi = Math.max(o.hi, c.high); o.lo = Math.min(o.lo, c.low); observed.set(k, o);
  }
  const bounded = (fromTs, toTs) => {
    if (!parents.size || !parentWidth) return false;
    for (let k = bucketOf(fromTs); k <= toTs; k += parentWidth) {
      const parent = parents.get(k), o = observed.get(k);
      if (!parent || !o || Math.abs(o.hi - parent.high) > tolerance || Math.abs(o.lo - parent.low) > tolerance) return false;
    }
    return true;
  };
  const series = [hours[0]];
  for (let i = 1; i < hours.length; i += 1) {
    const prev = hours[i - 1], next = hours[i];
    const missing = Math.round((next.timestamp - prev.timestamp) / step) - 1;
    if (missing > 0) {
      const gap = { fromTimestamp: prev.timestamp + step, toTimestamp: next.timestamp - step, hours: missing * step / 3600, filled: false };
      if (missing * step <= MAX_GAP_HOURS * 3600 && bounded(gap.fromTimestamp, gap.toTimestamp)) {
        for (let k = 1; k <= missing; k += 1) {
          const v = prev.close + (next.open - prev.close) * k / (missing + 1);
          series.push({ timestamp: prev.timestamp + k * step, open: v, close: v, high: v, low: v, volume: 0, filled: true });
        }
        gap.filled = true;
      }
      gaps.push(gap);
    }
    series.push(next);
  }
  return { series, gaps };
}

function describeGaps(list) {
  return list.map(g => new Date(g.fromTimestamp*1000).toISOString().slice(0,13).replace('T',' ')+'Z 起 '+g.hours+' 小时').join('、');
}

// 补线上的枢轴不是观测到的转折：剔除后按同型取更极端者恢复高低交替。
function dropFilledPivots(pivots, candles) {
  const out = [];
  for (const p of pivots) {
    if (candles[p.index] && candles[p.index].filled) continue;
    const last = out[out.length - 1];
    if (last && last.type === p.type) {
      if (p.type === 'H' ? p.price >= last.price : p.price <= last.price) out[out.length - 1] = p;
    } else out.push(p);
  }
  return out;
}

// 钉死端点后，端点与紧邻的同型枢轴会破坏高低交替（如钉死低点后紧跟一个更高的低点），拆解将一个候选都找不到。
// 相邻同型取更极端者；被钉死的首尾端点永远保留。
function mergeAdjacentSameType(pivots) {
  const first = pivots[0], lastP = pivots[pivots.length - 1];
  const pinned = p => p === first || p === lastP;
  const out = [];
  for (const p of pivots) {
    const last = out[out.length - 1];
    if (last && last.type === p.type) {
      const better = p.type === 'H' ? p.price >= last.price : p.price <= last.price;
      if (pinned(p) || (!pinned(last) && better)) out[out.length - 1] = p;
    } else out.push(p);
  }
  return out;
}

// Intraday evidence uses its own candle indices. Parent points are never rewritten.
function createSubwaveVerifier(engine, { hourly, fiveMin = null, fiveMinFetchAttempted = null, maxFiveMinSpanSeconds = MAX_FIVE_MIN_SPAN_SECONDS, parentCandles = null, mainTf = '1d', finestTf = '1h', error = null, endTs = Infinity, pricePrecision = 2 } = {}) {
  const rawHours = [...new Map((hourly || []).map(c => [c.timestamp, c])).values()].sort((a,b) => a.timestamp-b.timestamp);
  const isDirectFiveMin = finestTf === '5m' && !fiveMin && rawHours.length >= 2 && rawHours.some((c, i) => i && c.timestamp - rawHours[i - 1].timestamp === 300);
  const baseStep = isDirectFiveMin ? 300 : baseSecondsFor(finestTf), unit = unitLabel(baseStep);
  const memo = new Map();
  // 同一窗口、同一周期按不同位置角色各验证一次（P1 细分角色后同一条腿常被 4–6 个角色查询）：
  // 共享聚合 K 线、枢轴与 decompose 缓存，子腿拆解跨角色复用。LRU 限量，防长区间常驻内存。
  const prepared = new Map();
  const PREPARED_MAX = 16;
  function prepare(window, tf, from, to) {
    const key = [tf, window[0].timestamp, window.at(-1).timestamp, from.type, from.price, to.type, to.price].join('|');
    if (prepared.has(key)) { const hit = prepared.get(key); prepared.delete(key); prepared.set(key, hit); stats.preparedHits = (stats.preparedHits || 0) + 1; return hit; }
    const tfStep = SECONDS[tf];
    const tfFrame = tfStep === baseStep || tf === '5m' ? { fetchGranularity: tfStep, aggregate: 'none' } : { fetchGranularity: baseStep, aggregate: 'fixed', seconds: tfStep };
    const candles = engine.transformCandles(window, tfFrame).map((c,index) => ({...c,index}));
    // 聚合桶内全是补线时整根标 filled（如 4h 桶落在 ≤6 小时的缺口里）
    const filledTs = new Set(window.filter(c => c.filled).map(c => c.timestamp));
    if (filledTs.size) {
      const scanStep = tf === '5m' ? 300 : baseStep;
      candles.forEach(c => { let all = true; for (let t = c.timestamp; t < c.timestamp + tfStep; t += scanStep) if (!filledTs.has(t)) { all = false; break; } if (all) c.filled = true; });
    }
    let fine = engine.anchorBoundaryExtremes(candles,dropFilledPivots(engine.detectPivots(candles,1,{}),candles));
    const start = {type:from.type,price:from.price,index:0,timestamp:candles[0].timestamp};
    const finish = {type:to.type,price:to.price,index:candles.length-1,timestamp:candles.at(-1).timestamp};
    // Crop by actual event hours before aggregation, then pin the supplied prices.
    // 端点钉死后，原始序列末位枢轴不再是「末端未确认」：清掉 anchorBoundaryExtremes 留下的 provisional/boundary 标记，
    // 否则含它的末腿永远过不了分辨率边界检查（atResolutionBoundary 拒绝含 provisional 点的腿）。
    fine = mergeAdjacentSameType([start,...fine.filter(p => p.index>0 && p.index<finish.index).map(({provisional,boundary,...p}) => p),finish]);
    const entry = { candles, fine, start, finish, cache: new Map() };
    prepared.set(key, entry);
    if (prepared.size > PREPARED_MAX) prepared.delete(prepared.keys().next().value);
    return entry;
  }
  const fiveMinByTs = new Map();
  if (Array.isArray(fiveMin)) for (const c of fiveMin) if (c && Number.isFinite(c.timestamp)) fiveMinByTs.set(c.timestamp, c);
  let fiveMinLoaded = fiveMinFetchAttempted ?? Array.isArray(fiveMin);
  const neededFiveMin = [];
  const pendingFiveMinKeys = new Set();
  const stats = { hourlyCandles: rawHours.length, baseGranularity: baseStep, failedPages:hourly && hourly.fetchErrors || [], windows: 0, cacheHits: 0, ...(finestTf === '5m' ? { fiveMinCandles: isDirectFiveMin ? rawHours.length : fiveMinByTs.size, fiveMinFailedWindows: [] } : {}) };
  const seconds = SECONDS;
  const tolerance = Math.max(1e-8, 10 ** -pricePrecision / 2);
  const { series: hours, gaps } = fillShortGaps(rawHours, parentCandles, seconds[mainTf], tolerance, baseStep);
  stats.hourlyGaps = gaps;
  const position = new Map(hours.map((c, i) => [c.timestamp, i]));
  const span = (fromTs, toTs) => { // 按时间取连续底层 K 线（序列已排序去重）
    let i = position.get(fromTs);
    if (i === undefined) { i = hours.findIndex(c => c.timestamp >= fromTs); if (i < 0) return []; }
    const out = [];
    for (; i < hours.length && hours[i].timestamp <= toTs; i += 1) out.push(hours[i]);
    return out;
  };
  function locateFiveMin(point, bucketStart, bucketWidth) {
    const count = Math.round(bucketWidth / 300);
    if (!count || point.provisional) return { candle: null, why: point.provisional ? 'provisional' : 'nodata' };
    const bucket = [];
    for (let i = 0; i < count; i += 1) {
      const c = fiveMinByTs.get(bucketStart + i * 300);
      if (!c || c.timestamp + 300 > endTs || !Number.isFinite(c.high) || !Number.isFinite(c.low) || c.high < c.low) {
        return { candle: null, why: 'nodata' };
      }
      bucket.push(c);
    }
    const field = point.type === 'H' ? 'high' : 'low';
    const extreme = point.type === 'H' ? Math.max(...bucket.map(c => c.high)) : Math.min(...bucket.map(c => c.low));
    if (Math.abs(extreme - point.price) > tolerance) return { candle: null, why: 'nodata' };
    const matches = bucket.filter(c => Math.abs(c[field] - point.price) <= tolerance);
    return matches.length === 1 ? { candle: matches[0], why: null } : { candle: null, why: 'ambiguous' };
  }
  function spanFiveMin(fromTs, toTs) {
    if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || toTs < fromTs) return null;
    const out = [];
    for (let ts = fromTs; ts <= toTs; ts += 300) {
      const c = fiveMinByTs.get(ts);
      if (!c) return null;
      out.push(c);
    }
    return out.length ? out : null;
  }
  function drainNeededFiveMinWindows() {
    const windows = mergeTimeWindows(neededFiveMin, 3600);
    neededFiveMin.length = 0;
    return windows;
  }
  function setFiveMinBars(bars, failedWindows = []) {
    for (const c of bars || []) if (c && Number.isFinite(c.timestamp)) fiveMinByTs.set(c.timestamp, c);
    stats.fiveMinCandles = fiveMinByTs.size;
    stats.fiveMinFailedWindows = failedWindows;
    fiveMinLoaded = true;
    for (const k of pendingFiveMinKeys) memo.delete(k);
    pendingFiveMinKeys.clear();
  }
  // 定位母级端点；失败时 why 区分「数据补不上」（nodata：桶不完整/极值不在已有数据里）与其他原因
  // （provisional 端点未确认、ambiguous 等值极值不唯一），前者不计入未验证比例（书§3.10：补数据下钻，补不上不计）。
  function locateDetail(point, sourceTf) {
    const width = seconds[sourceTf];
    if (!width) return {candle:null,why:'nodata'};
    if (point.provisional) return {candle:null,why:'provisional'};
    const bucket=span(point.timestamp, point.timestamp+width-1);
    if (bucket.length!==width/baseStep || bucket.some((c,i)=>c.timestamp!==point.timestamp+i*baseStep || c.timestamp+baseStep>endTs || !Number.isFinite(c.high) || !Number.isFinite(c.low) || c.high<c.low)) return {candle:null,why:'nodata'};
    const field = point.type === 'H' ? 'high' : 'low';
    const real = bucket.filter(c=>!c.filled); // 端点只认真实成交的 K 线
    if (!real.length) return {candle:null,why:'nodata'};
    const extreme=point.type==='H'?Math.max(...real.map(c=>c.high)):Math.min(...real.map(c=>c.low));
    if (Math.abs(extreme-point.price)>tolerance) return {candle:null,why:'nodata'};
    const matches = real.filter(c=>Math.abs(c[field]-point.price)<=tolerance);
    // Repeated equal extremes do not identify one unique event.
    return matches.length === 1 ? {candle:matches[0],why:null} : {candle:null,why:'ambiguous'};
  }
  function locate(point, sourceTf) { return locateDetail(point, sourceTf).candle; }
  function evaluate(from, to, role, sourceTf = mainTf) {
    const key = [sourceTf,from.timestamp,from.type,from.price,to.timestamp,to.type,to.price,role,finestTf].join('|');
    if (memo.has(key)) { stats.cacheHits++; return memo.get(key); }
    stats.windows++;
    const evidence = { status:'pending', role, sourceTimeframe:sourceTf, from:{...from}, to:{...to}, attempts:[], reason:null,provenRoles:0,requiredRoles:1 };
    const save = reason => { evidence.reason = reason; memo.set(key,evidence); return evidence; };
    // dataUnavailable：较小周期数据补不上，无从下钻验证——该角色不计入未验证比例（不当作反面证据）
    const noData = reason => { evidence.dataUnavailable = true; return save(reason); };
    if (error && !hours.length) return noData(`${unit}行情获取失败：${error}`);
    if (!hours.length) return noData(`缺少${unit}行情`);
    const la = locateDetail(from,sourceTf), lb = locateDetail(to,sourceTf);
    const a = la.candle, b = lb.candle;
    if (!a || !b || b.timestamp <= a.timestamp) {
      const width = seconds[sourceTf] || 0;
      const inBucket = pt => gaps.filter(g => !g.filled && g.toTimestamp >= pt.timestamp && g.fromTimestamp < pt.timestamp + width);
      const open = [...inBucket(from), ...inBucket(to)];
      if (open.length) return noData('母级端点所在 K 线有'+unit+'数据断档（'+describeGaps(open)+'；缺口过长或母级极值可能落在缺口内，不插补），无法定位端点');
      if (la.why === 'nodata' || lb.why === 'nodata') return noData('母级端点所在 K 线缺少完整'+unit+'数据，无法下钻验证');
      return save('母级端点未能在完整桶内唯一定位（或端点尚未确认）');
    }
    evidence.located = { fromTimestamp:a.timestamp, toTimestamp:b.timestamp };
    const window = span(a.timestamp, Math.min(b.timestamp, endTs));
    const crossing = gaps.filter(g => g.fromTimestamp > a.timestamp && g.toTimestamp < b.timestamp);
    if (crossing.length) evidence.dataGaps = crossing.map(g => ({ ...g }));
    if (!window.length || window[0].timestamp !== a.timestamp || window.at(-1).timestamp !== b.timestamp || window.some((c,i) => i && c.timestamp-window[i-1].timestamp !== baseStep)) {
      const detail = describeGaps(crossing.filter(g => !g.filled));
      return noData(unit+'窗口缺失 K 线'+(detail ? '（'+detail+'；缺口过长或母级极值可能落在缺口内，不插补）' : '')+'，不能完成结构验证');
    }
    // A bar containing both endpoints has no observable intrabar event order.
    // 周期链逐级下钻（4h → 1h → 15m → 5m，取比来源细、且不细于声明最细周期的部分）：每一档都当作临时分辨率边界，
    // 该档拆得出（verified）或 15m 已有合规结构（§3.23）即截止，不再验更细周期；拆不出（含 invalid、搜索受限）继续下一档，
    // 只有最细一档的完整搜索失败才判 invalid。
    const lowerFrames = CASCADE.filter(tf => seconds[tf] < seconds[sourceTf] && seconds[tf] >= seconds[finestTf]);
    if (!lowerFrames.length) return save('已到配置的最细验证周期');
    const coarseFrames = isDirectFiveMin ? lowerFrames : lowerFrames.filter(tf => tf !== '5m');
    const wantsSparseFiveMin = !isDirectFiveMin && lowerFrames.includes('5m');
    const adopt = node => Object.defineProperty(evidence,'adoptedNode',{value:node,writable:true,enumerable:false,configurable:true});
    const attemptNodes = []; // 与 attempts 对齐的采用节点（§3.23 豁免时取最后一个合规档）
    const runDecomposeStep = (tf, win) => {
      adopt(undefined); // 采用节点 = 截止档的拆解；无截止时为最后尝试档的拆解
      const { candles, fine, start, finish, cache } = prepare(win, tf, from, to);
      if (start.index === finish.index) { evidence.attempts.push({timeframe:tf,status:'pending',tier1:null,reason:'端点位于同一根 K 线，事件顺序不明'}); attemptNodes.push(null); return { done: false }; }
      // expandAllTop:false：验证窗口只按 beam 前沿展开，不像主图顶层那样全量展开（否则全年 1h 验证 OOM）。
      const node = engine.decompose(fine,candles,[role],0,{beamK:3,maxDepth:3,cache,evidenceMode:true,timeframe:tf,finestResolution:tf,expandAllTop:false,diagonalEnumeration:tf==='4h'});
      const best = node.primary;
      // 采用树会挂进母级候选、跨候选长期驻留：只留主选与 beam 内备选，避免上千个窗口各自保留整棵候选池。
      if(best) adopt({...node,alternates:(node.alternates||[]).slice(0,2)});
      const searchLimited = fine.length > 8 || node.searchLimited;
      const status = !best ? 'pending' : best.score.tier1 === 0 ? best.score.verificationStatus : searchLimited ? 'pending' : 'invalid';
      evidence.provenRoles=best ? best.score.provenRoles || 0 : 0;
      evidence.requiredRoles=best ? best.score.requiredRoles || 1 : 1;
      evidence.verificationScope=best && best.verificationScope || null;
      const attempt = {timeframe:tf,status:status || 'pending',tier1:best ? best.score.tier1 : null,pivotCount:fine.length,searchLimited:!!searchLimited,provenRoles:evidence.provenRoles,requiredRoles:evidence.requiredRoles,patternId:best && best.patternId,violations:best ? engine.candidateViolations(best) : [],pendingRoles:best ? best.score.pendingRoles : 1,structure:engine.serializeTree(node)};
      if (node.diagonalEnumeration) attempt.diagonalEnumeration = {considered:node.diagonalEnumeration.reduce((n,x)=>n+x.considered,0),kept:node.diagonalEnumeration.reduce((n,x)=>n+x.kept,0),skipped:node.diagonalEnumeration.some(x=>x.skipped)};
      evidence.attempts.push(attempt);
      attemptNodes.push(best ? evidence.adoptedNode : null);
      if (status === 'verified') {
        evidence.status='verified';
        const filledHours=(evidence.dataGaps||[]).filter(g=>g.filled).reduce((n,g)=>n+g.hours,0);
        const gapNote=filledHours?'；窗口内 '+filledHours+' 小时交易所断档按母级极值约束插补':'';
        return { done: true, msg: (tf === finestTf ? '所需角色及直接子结构已在声明的最细分辨率范围验证；边界以下子角色未证明' : `所需角色及直接子结构已在 ${tf} 验证（逐级截止）；更细周期未检查`)+gapNote };
      }
      if (tf === '15m' && lowerFrames.includes('5m') && best && best.score.tier1 === 0) {
        const waiver = waiveAtFinest(evidence.attempts, '15m');
        if (waiver) {
          evidence.status = 'verified';
          evidence.waived = waiver;
          adopt(attemptNodes[waiver.adoptIndex] || undefined);
          delete waiver.adoptIndex;
          return { done: true, msg: waiver.reason };
        }
      }
      return { done: false };
    };
    for (const tf of coarseFrames) {
      const step = runDecomposeStep(tf, window);
      if (step.done) return save(step.msg);
    }
    let effectiveFinest = finestTf;
    if (wantsSparseFiveMin) {
      const locatedSpan = (b.timestamp + baseStep) - a.timestamp;
      if (locatedSpan > maxFiveMinSpanSeconds) {
        effectiveFinest = coarseFrames.at(-1) || finestTf;
      } else {
        const reqEnd = Math.min(b.timestamp + baseStep, endTs);
        const la5 = locateFiveMin(from, a.timestamp, baseStep);
        const lb5 = locateFiveMin(to, b.timestamp, baseStep);
        const span5 = la5.candle && lb5.candle && lb5.candle.timestamp > la5.candle.timestamp
          ? spanFiveMin(la5.candle.timestamp, Math.min(lb5.candle.timestamp, endTs))
          : null;
        if (!fiveMinLoaded && (la5.why === 'nodata' || lb5.why === 'nodata' || (la5.candle && lb5.candle && !span5))) {
          neededFiveMin.push([a.timestamp, reqEnd]);
          pendingFiveMinKeys.add(key);
          return save('待下钻 5 分钟线验证');
        }
        if (la5.why === 'nodata' || lb5.why === 'nodata') {
          return noData('母级端点所在 15 分钟 K 线缺少完整 5 分钟数据，无法下钻验证');
        }
        if (!la5.candle || !lb5.candle || lb5.candle.timestamp <= la5.candle.timestamp) {
          return save('5 分钟端点未能在完整桶内唯一定位（或位于同根 K 线）');
        }
        if (!span5) {
          return noData('5 分钟窗口缺失 K 线，不能完成结构验证');
        }
        evidence.located = { fromTimestamp: la5.candle.timestamp, toTimestamp: lb5.candle.timestamp };
        const step5 = runDecomposeStep('5m', span5);
        if (step5.done) return save(step5.msg);
      }
    }
    // 书§3.23：逐级下降到最小级别仍不完全符合时，若该级结构本身合规（剩余未证子浪低于最细分辨率），
    // 或上面各级都已合规（最细一级才不符合），可酌情忽略——记为 waived，按已验证计，不判无效。
    const waiver = waiveAtFinest(evidence.attempts, effectiveFinest);
    if (waiver) {
      evidence.status = 'verified';
      evidence.waived = waiver;
      adopt(attemptNodes[waiver.adoptIndex] || undefined);
      delete waiver.adoptIndex;
      return save(waiver.reason);
    }
    if (evidence.attempts.at(-1) && evidence.attempts.at(-1).timeframe === effectiveFinest && evidence.attempts.at(-1).status === 'invalid') {
      evidence.status='invalid'; return save('最细周期的完整候选搜索不满足位置角色');
    }
    return save('已检查较小周期，子角色或搜索覆盖仍待验证');
  }
  return { evaluate, stats, memo, locate, drainNeededFiveMinWindows, setFiveMinBars };
}

// 书§3.23 最小级别酌情忽略。attempts 为逐级尝试（粗→细），tier1 为该档最优拆解的硬违规数（null=未拆）。
// 只在最细档拆出合规结构（tier1=0）、剩余未证的只是低于最细分辨率的子浪时豁免。
// 最细档出现实际违规（tier1>0）不豁免：较细级别的违规是真实反证（§3.10「验证不通过则返回修正」），
// 较粗档的 tier1=0 往往只因细节不足、子浪全未证，不构成「上级符合数量已经很多」。
function waiveAtFinest(attempts, finestTf) {
  const last = attempts.at(-1);
  if (!last || last.timeframe !== finestTf || last.tier1 !== 0) return null;
  const hint = finestTf === '5m' ? '' : finestTf === '15m' ? '（需要更细可用 --verify-tf 5m）' : '（需要更细可用 --verify-tf 15m 或 5m）';
  return { kind: 'below-resolution', timeframe: finestTf, adoptIndex: attempts.length - 1,
    reason: `验证至 ${finestTf}：该级结构合规，以下子浪低于分辨率未再下钻；按书§3.23 酌情忽略${hint}` };
}

async function buildVerifiedCountTree(engine, fine, candles, options = {}) {
  const mainTf = options.mainTf || '1d';
  const baseStep = baseSecondsFor(options.finestTf);
  let hourly = options.hourly || ((SECONDS[mainTf] === baseStep || (mainTf === '5m' && options.finestTf === '5m')) ? candles : null);
  let error = null;
  if (!hourly && options.finestTf !== 'off' && SECONDS[mainTf] > baseStep) {
    const seconds = SECONDS[mainTf];
    // Include the entire endpoint bucket; a daily timestamp is the bucket start.
    const start = new Date(candles[0].timestamp*1000);
    const end = new Date(Math.min(candles.at(-1).timestamp+seconds,options.endTs || Infinity)*1000);
    const unit = unitLabel(baseStep);
    try { hourly = options.fetchHourly ? await options.fetchHourly(options.product,baseStep,start,end) : await fetchSharedHourly(null,options.product,start,end,298,{refresh:options.refresh,granularity:baseStep}); }
    catch (e) { error = options.fetchHourly ? e.message : `Coinbase ${unit}行情请求失败`; }
    if (hourly && hourly.fetchErrors && hourly.fetchErrors.length) error=hourly.fetchErrors.length+` 个${unit}行情分页获取失败；保留已获取数据，缺口窗口待验证`;
  }
  if (hourly && options.transformHourly) hourly = options.transformHourly(hourly);
  const verifier = createSubwaveVerifier(engine,{...options,hourly,parentCandles:candles,mainTf,error});
  const verificationOptions = {...options,timeframe:mainTf,evidenceMode:true,finestResolution:mainTf===(options.finestTf||'1h')?mainTf:null,verification:options.finestTf === 'off' ? null : verifier};
  let tree = engine.buildCountTree(fine,candles,verificationOptions);
  if (options.finestTf === '5m' && !options.fiveMin && verifier.drainNeededFiveMinWindows) {
    const windows = verifier.drainNeededFiveMinWindows();
    if (windows.length) {
      const fiveMinMerged = new Map();
      const failedWindows = [];
      for (const [fromTs, toTs] of windows) {
        const winStart = new Date(fromTs * 1000);
        const winEnd = new Date(toTs * 1000);
        try {
          const bars = options.fetchHourly
            ? await options.fetchHourly(options.product, 300, winStart, winEnd)
            : await fetchSharedHourly(null, options.product, winStart, winEnd, 298, { refresh: options.refresh, granularity: 300 });
          if (bars && bars.fetchErrors && bars.fetchErrors.length) failedWindows.push(...bars.fetchErrors);
          const transformed = options.transformHourly ? options.transformHourly(bars || []) : (bars || []);
          for (const c of transformed) if (c && Number.isFinite(c.timestamp)) fiveMinMerged.set(c.timestamp, c);
        } catch (e) {
          failedWindows.push({ fromTimestamp: fromTs, toTimestamp: toTs, reason: e.message });
        }
      }
      verifier.setFiveMinBars([...fiveMinMerged.values()].sort((a, b) => a.timestamp - b.timestamp), failedWindows);
      verifier.stats.fiveMinWindowsFetched = windows.length;
      if (failedWindows.length) {
        const msg = `${failedWindows.length} 个 5 分钟行情局部窗口获取失败；缺口窗口待验证`;
        error = error ? `${error}；${msg}` : msg;
      }
      tree = engine.buildCountTree(fine, candles, verificationOptions);
    }
  }
  tree.verification = {mainTimeframe:mainTf,finestTimeframe:options.finestTf || '1h',...verifier.stats,error};
  return {tree,verifier,verificationOptions,hourly};
}
module.exports = {waiveAtFinest,createSubwaveVerifier,buildVerifiedCountTree,fetchSharedHourly,fillShortGaps,dropFilledPivots,mergeAdjacentSameType,mergeTimeWindows,MAX_GAP_HOURS,MAX_FIVE_MIN_SPAN_SECONDS};
