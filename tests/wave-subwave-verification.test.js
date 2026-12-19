'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const E=require('../analyze-wave-tree');
const {createSubwaveVerifier,buildVerifiedCountTree,mergeTimeWindows}=require('../wave-subwave-verification');
const day=86400, base=Date.UTC(2025,9,5)/1000;
function sampleHours(){
  const anchors=[[0,95],[2,100],[7,80],[10,90],[22,50],[28,70],[44,30],[47,40]];
  return Array.from({length:48},(_,i)=>{
    const j=anchors.findIndex(([h])=>h>=i);const [h1,v1]=anchors[Math.max(0,j-1)], [h2,v2]=anchors[j];
    const value=h1===h2?v2:v1+(v2-v1)*(i-h1)/(h2-h1);
    return {timestamp:base+i*3600,open:value,close:value,high:value,low:value,volume:1};
  });
}
const from={timestamp:base,index:0,type:'H',price:100};
const to={timestamp:base+day,index:1,type:'L',price:30};
test('daily endpoint buckets locate actual hours, fix prices, share role-window cache',()=>{
  const v=createSubwaveVerifier(E,{hourly:sampleHours()});
  const a=v.evaluate(from,to,'impulse|ending');
  assert.equal(a.located.fromTimestamp,base+2*3600);
  assert.equal(a.located.toTimestamp,base+44*3600);
  // 最细周期为 1h 时逐级验证：4h 拆不出（pending）后继续 1h。
  assert.deepEqual(a.attempts.map(x=>x.timeframe),['4h','1h']);
  const finest=a.attempts.at(-1);
  assert.equal(finest.structure.points[0].price,100);
  assert.equal(finest.structure.points.at(-1).price,30);
  assert.equal(finest.structure.timeframe,'1h');
  const only4h=createSubwaveVerifier(E,{hourly:sampleHours(),finestTf:'4h'}).evaluate(from,to,'impulse|ending');
  assert.deepEqual(only4h.attempts.map(x=>x.timeframe),['4h'],'--verify-tf 4h 时链止于 4h');
  assert.equal(v.evaluate({...from,index:99},{...to,index:999},'impulse|ending'),a);
  assert.equal(v.stats.windows,1);assert.equal(v.stats.cacheHits,1);
});
test('missing bars, ambiguous endpoints and fetch failure remain pending',()=>{
  for (const hourly of [[],sampleHours().filter((_,i)=>i!==20),sampleHours().map((c,i)=>i===3?{...c,high:100}:c)]) {
    assert.equal(createSubwaveVerifier(E,{hourly}).evaluate(from,to,'impulse').status,'pending');
  }
  assert.match(createSubwaveVerifier(E,{error:'offline'}).evaluate(from,to,'impulse').reason,/offline/);
});
test('small daily pivots trigger intraday role verification in actual explicit-count path',()=>{
  const candles=E.transformCandles(sampleHours(),E.TIMEFRAMES['1d']).map((c,index)=>({...c,index}));
  const verifier=createSubwaveVerifier(E,{hourly:sampleHours()});
  const result=E.evaluateLegRole([from,to],'impulse',candles,0,{maxDepth:5,beamK:3,cache:new Map(),timeframe:'1d',evidenceMode:true,verification:verifier},'a');
  assert.deepEqual(result.evidence.attempts.map(x=>x.timeframe),['4h','1h']);
  assert.equal(result.node.isLeaf,false);
  assert.equal(result.node.primary.timeframe,'1h','无截止档时采用最后尝试档的拆解');
  assert.equal(result.node.primary.patternId,result.evidence.attempts.at(-1).structure.patternId);
  assert.equal(result.evidence.attempts.at(-1).structure.patternId,'impulse-strict');
  assert.equal(result.violates,false);
  // 书§3.23（demote-non-manual-rules）：最细档（1h）结构合规、只剩低于最细分辨率的子浪未证 → 酌情忽略，按已验证计
  assert.equal(result.evidence.status,'verified','最小级别子浪低于分辨率时按§3.23酌情忽略');
  assert.equal(result.evidence.waived.kind,'below-resolution');
  assert.equal(result.evidence.waived.timeframe,'1h');
  assert.match(result.evidence.reason,/§3\.23/);
});
test('depth/search limits and legacy zero violations never imply verified structure',()=>{
  const points=[100,80,90,50,70,30].map((price,index)=>({price,index,type:index%2?'L':'H',timestamp:base+index*3600}));
  const candles=points.map(p=>({index:p.index,timestamp:p.timestamp,open:p.price,close:p.price,high:p.price,low:p.price,volume:1}));
  const tree=E.decompose(points,candles,['impulse'],0,{beamK:3,maxDepth:1,cache:new Map(),evidenceMode:true,timeframe:'1h'});
  assert.equal(tree.primary.score.tier1,0);
  assert.equal(tree.primary.score.verificationStatus,'pending');
  assert.equal(tree.primary.score.pendingRoles,5);
  assert.equal(E.serializeTree(tree).children[0].verificationStatus,'pending');
});
test('async builder shares one hourly fetch and reports failures as pending',async()=>{
  const candles=E.transformCandles(sampleHours(),E.TIMEFRAMES['1d']).map((c,index)=>({...c,index}));
  const fine=E.anchorBoundaryExtremes(candles,E.detectPivots(candles,1,{}));
  let calls=0;
  const {tree,verifier}=await buildVerifiedCountTree(E,fine,candles,{mainTf:'1d',product:'TEST',endTs:base+2*day,maxDepth:2,fetchHourly:async(_,granularity,start,end)=>{calls++;assert.equal(granularity,3600);assert.equal(end.getTime()/1000,base+2*day);return sampleHours();}});
  assert.equal(calls,1);assert.equal(verifier.stats.hourlyCandles,48);
  assert.equal(tree.verification.finestTimeframe,'1h');
  const failed=await buildVerifiedCountTree(E,fine,candles,{mainTf:'1d',product:'TEST',fetchHourly:async()=>{throw Error('unavailable');}});
  assert.match(failed.tree.verification.error,/unavailable/);
});
test('BTC old diagonal shrinks wave lengths but diverges in real time',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));
  const pts=E.pointsFromPrices([126296,80524.65,97963.62,60001,82814.23,57717.55],c);
  const manual=E.buildDiagonalManual('down','leading');
  const rule=manual.rules.find(r=>r.id==='diagonal.pattern.boundaries-converge');
  assert.equal(rule.test({points:pts,candles:c}).pass,false);
  assert.equal(manual.rules.some(r=>r.id==='diagonal.ratio.converging'),false);
  assert.equal(manual.guidelines.find(g=>g.id==='diagonal.ratio.converging').test({points:pts,candles:c}).pass,true);
});
// 日线 c 腿 111221.99→80524.65 有 6 个枢轴（98892.97 / 104550 / 99170 / 107482），3 浪到不了 1 浪终点、
// 推动浪与楔形都拆不成：本周期违规照计，小周期缺数据（offline）不能把它降成 pending；小周期给出 verified 结构时才撤销。
test('specified W keeps own passing rules; daily C role violation stands until a lower timeframe proves it',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));
  const f=E.anchorBoundaryExtremes(c,E.detectPivots(c,1,{}));
  const pts=E.pointsFromPrices([126296,103516.75,111221.99,80524.65],c);
  const v=createSubwaveVerifier(E,{error:'offline'});
  const zigzag=E.evaluateExplicitCount(pts,f,c,{maxDepth:5,timeframe:'1d',evidenceMode:true,verification:v}).results.find(x=>x.patternId==='zigzag');
  assert.ok(zigzag.ruleResults.every(x=>x.pass));
  assert.equal(zigzag.grammarViolations,1);
  assert.equal(zigzag.verificationStatus,'invalid');
  assert.equal(zigzag.evidence[2].legLabel,'c');
  assert.equal(zigzag.evidence[2].status,'invalid');
  assert.match(zigzag.evidence[2].reason,/本周期拆不出.*较小周期：小时行情获取失败/);
  const proven={evaluate:(from,to,role,sourceTf)=>({status:'verified',role,sourceTimeframe:sourceTf,attempts:[],reason:'mock lower proof',provenRoles:1,requiredRoles:1})};
  const lifted=E.evaluateExplicitCount(pts,f,c,{maxDepth:5,timeframe:'1d',evidenceMode:true,verification:proven}).results.find(x=>x.patternId==='zigzag');
  assert.equal(lifted.grammarViolations,0,'较小周期证明合法后撤销本周期违规');
  assert.equal(lifted.evidence[2].status,'verified');
});

test('hourly pagination overlaps exclusive boundaries without holes or duplicate bars',async()=>{
  const {fetchSharedHourly}=require('../wave-subwave-verification');
  const all=sampleHours();const pages=[];
  const got=await fetchSharedHourly(async(_,g,a,b)=>{pages.push([a.getTime()/1000,b.getTime()/1000]);return all.filter(c=>c.timestamp>=a.getTime()/1000 && c.timestamp<b.getTime()/1000);},'TEST',new Date(base*1000),new Date((base+2*day)*1000),12);
  assert.equal(pages.length,4);assert.equal(pages[1][0],pages[0][1]);assert.deepEqual(Array.from(got),all);assert.deepEqual(got.fetchErrors,[]);
});
test('known parent price failures survive pending intraday evidence',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));
  const f=E.anchorBoundaryExtremes(c,E.detectPivots(c,1,{}));
  const pts=E.pointsFromPrices([126296,80524.65,97963.62,60001,82814.23,57717.55],c);
  const results=E.evaluateExplicitCount(pts,f,c,{evidenceMode:true,timeframe:'1d',verification:createSubwaveVerifier(E,{error:'offline'})}).results;
  const diagonal=results.find(r=>r.patternId==='diagonal-leading');
  assert.equal(diagonal.verificationStatus,'invalid');
  assert.ok(diagonal.ruleResults.some(r=>!r.pass && r.desc.includes('边界')));
  const impulse=results.find(r=>r.patternId==='impulse-strict');
  assert.equal(impulse.verificationStatus,'invalid');
});
test('equal hard constraints prefer more complete evidence and retain incompleteness',()=>{
  const baseline={severe:0,tier1:0,tier2:0,tier3:0,tier4:0,evidenceMode:true,complexity:1,incompleteness:0};
  assert.ok(E.compareCandidates({...baseline,pendingRatio:0},{...baseline,pendingRatio:0.5})<0);
  assert.ok(E.compareCandidates({...baseline,pendingRatio:0.5,incompleteness:0},{...baseline,pendingRatio:0.5,incompleteness:1})<0);
});
test('evidence mode propagates verified, pending and invalid role outcomes consistently',()=>{
  const points=[100,80,90,50,70,30].map((price,index)=>({price,index,type:index%2?'L':'H',timestamp:base+index*day}));
  const candles=points.map(p=>({timestamp:p.timestamp,index:p.index,open:p.price,close:p.price,high:p.price,low:p.price,volume:1}));
  for (const status of ['verified','pending','invalid']) {
    const tree=E.decompose(points,candles,['impulse'],0,{beamK:3,maxDepth:1,cache:new Map(),evidenceMode:true,timeframe:'1d',verification:{evaluate:()=>({status,reason:'test',attempts:[]})}});
    assert.equal(tree.primary.score.verificationStatus,status);
    assert.equal(tree.primary.score.tier1,status==='invalid'?5:0);
  }
});

test('failed hourly page keeps other pages; covered windows still get intraday evidence',async()=>{
  const {fetchSharedHourly}=require('../wave-subwave-verification');const all=sampleHours();
  const got=await fetchSharedHourly(async(_,g,a,b)=>{if(a.getTime()/1000===base+36*3600)throw Error('offline');return all.filter(c=>c.timestamp>=a.getTime()/1000 && c.timestamp<b.getTime()/1000);},'TEST',new Date(base*1000),new Date((base+2*day)*1000),12);
  assert.equal(got.length,36);assert.equal(got.fetchErrors.length,1);
  const laterFailure=sampleHours();laterFailure.fetchErrors=[{fromTimestamp:base+3*day}];
  const evidence=createSubwaveVerifier(E,{hourly:laterFailure,error:'one later page failed'}).evaluate(from,to,'impulse');
  assert.deepEqual(evidence.attempts.map(x=>x.timeframe),['4h','1h']);
});

test('limited noisy intraday search cannot conclusively reject a position role',()=>{
  const hours=sampleHours().map((c,i)=>i>=5 && i<=40?{...c,open:i%2?85:75,close:i%2?85:75,high:i%2?85:75,low:i%2?85:75}:c);
  const evidence=createSubwaveVerifier(E,{hourly:hours}).evaluate(from,to,'impulse');
  const finest=evidence.attempts.find(a=>a.timeframe==='1h');
  assert.ok(finest.pivotCount>8);assert.equal(finest.searchLimited,true);
  assert.equal(evidence.status,'pending');
});
test('B parent identity uses B targets and following C in every report section',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));
  c[c.length-1]={...c.at(-1),high:57717.55+0.65*(126296-57717.55),low:60000,close:100000};
  const fine=E.anchorBoundaryExtremes(c,E.detectPivots(c,1,{}));
  const tree=E.buildCountTree(fine,c,{maxDepth:4,beamK:3,evidenceMode:true,timeframe:'1d',verification:createSubwaveVerifier(E,{error:'offline'})});
  assert.equal(tree.assessment.bounceHyp.lean,'b');
  const brief=E.renderBrief({product:'TEST',timeframe:'1d'},tree);
  assert.ok(brief.includes('主选为 B 浪'));
  assert.ok(brief.includes('整体下跌为主选 A 浪'), '大局研判的父级身份应与第 2 条 B 浪同源');
  assert.ok(brief.includes('主选 B；'));
  assert.ok(brief.includes('C 浪下跌'));
  assert.ok(!brief.includes('主选 X；'));
  assert.equal(E.strengthTier(tree.primary.score),'中');
});

test('historical W followed by new lows does not invent a current bounce identity',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));const fine=E.anchorBoundaryExtremes(c,E.detectPivots(c,1,{}));
  const result=E.evaluateExplicitCount(E.pointsFromPrices([126296,103516.75,116410.06,80524.65],c),fine,c,{evidenceMode:true,maxDepth:5});
  assert.equal(result.bounceHyp,null);assert.equal(result.nearTerm,null);
});
test('pending Markdown never labels unverified templates as all rules passed',()=>{
  const c=require('./fixtures/btc-usd-1d-golden.json').map((v,index)=>({...v,index}));const fine=E.anchorBoundaryExtremes(c,E.detectPivots(c,1,{}));const tree=E.buildCountTree(fine,c,{maxDepth:4,beamK:3,evidenceMode:true});
  const text=E.renderMarkdownReport({product:'BTC-USD',timeframe:'1d',source:'fixture'},tree);
  assert.ok(!text.includes('✅ 规则全过'));assert.ok(!text.includes('✅ 主选'));assert.ok(text.includes('⏳ 暂定主选'));
});

// 交易所断档：≤6 小时、且母级 K 线极值都已在现有小时线里出现时插补；否则保持待验证。
function dayCandles(hours){
  const days=new Map();
  for(const c of hours){const d=c.timestamp-(c.timestamp%day);const o=days.get(d)||{timestamp:d,high:-Infinity,low:Infinity,open:c.open,close:c.close,volume:0};o.high=Math.max(o.high,c.high);o.low=Math.min(o.low,c.low);o.close=c.close;days.set(d,o);}
  return [...days.values()];
}
test('short exchange outage bounded by observed parent extremes is interpolated and verified around',()=>{
  const full=sampleHours();const parents=dayCandles(full);
  const holed=full.filter((_,i)=>i<14||i>18); // 5 小时断档，不含当日极值
  const v=createSubwaveVerifier(E,{hourly:holed,parentCandles:parents});
  const r=v.evaluate(from,to,'impulse|ending');
  assert.equal(v.stats.hourlyGaps.length,1);assert.equal(v.stats.hourlyGaps[0].filled,true);
  assert.equal(r.dataGaps.length,1);assert.equal(r.dataGaps[0].hours,5);
  assert.deepEqual(r.attempts.map(x=>x.timeframe),['4h','1h'],'跨断档的窗口仍逐级进入 4h、1h 验证');
  const strict=createSubwaveVerifier(E,{hourly:holed}).evaluate(from,to,'impulse|ending');
  assert.match(strict.reason,/断档.*不插补/,'没有母级 K 线约束时不插补');
});
test('outage that may hide a parent extreme or exceeds six hours stays pending',()=>{
  const full=sampleHours();
  const holed=full.filter((_,i)=>i<14||i>18);
  const lowerParent=dayCandles(full).map((d,i)=>i===0?{...d,low:d.low-5}:d); // 母级最低价没有出现在现有小时线里
  const hidden=createSubwaveVerifier(E,{hourly:holed,parentCandles:lowerParent}).evaluate(from,to,'impulse|ending');
  assert.match(hidden.reason,/不插补/);assert.equal(hidden.status,'pending');
  const long=full.filter((_,i)=>i<12||i>18); // 7 小时
  const r=createSubwaveVerifier(E,{hourly:long,parentCandles:dayCandles(full)}).evaluate(from,to,'impulse|ending');
  assert.match(r.reason,/7 小时/);assert.equal(r.status,'pending');
});
test('pivots on interpolated bars are dropped and alternation is restored',()=>{
  const {dropFilledPivots}=require('../wave-subwave-verification');
  const candles=[{},{},{filled:true},{},{}];
  const out=dropFilledPivots([{index:0,type:'H',price:10},{index:2,type:'L',price:5},{index:3,type:'H',price:12},{index:4,type:'L',price:6}],candles);
  assert.deepEqual(out.map(p=>p.type+p.price),['H12','L6'],'补线上的 L 剔除后，相邻两个 H 取更高者');
});

test('mergeAdjacentSameType: 相邻同型取更极端者，钉死的首尾端点永远保留',()=>{
  const {mergeAdjacentSameType}=require('../wave-subwave-verification');
  const P=(type,price)=>({type,price});
  const start=P('L',10),end=P('H',30);
  const out=mergeAdjacentSameType([start,P('L',11),P('H',15),P('H',18),P('L',12),P('L',11.5),end]);
  assert.deepEqual(out.map(p=>p.type+p.price),['L10','H18','L11.5','H30']);
  assert.equal(out[0],start);assert.equal(out.at(-1),end);
  // 钉死端点不如相邻同型极端时仍保留端点
  const s2=P('L',10),e2=P('H',20);
  assert.deepEqual(mergeAdjacentSameType([s2,P('L',9),P('H',15),P('H',25),e2]).map(p=>p.type+p.price),['L10','H20']);
  // 已交替的序列原样返回
  const alt=[P('L',1),P('H',2),P('L',1.5),P('H',3)];
  assert.deepEqual(mergeAdjacentSameType(alt),alt);
});
test('钉死端点后紧跟同型枢轴时仍能拆出候选（BTC 2026-09 第5浪，Binance 小时线）',()=>{
  const hourly=require('./fixtures/btc-usdt-1h-leg5-202609.json');
  const from={timestamp:1789430400,index:345,type:'L',price:74967.97};
  const to={timestamp:1789948800,index:351,type:'H',price:87395.67};
  const r=createSubwaveVerifier(E,{hourly,finestTf:'1h'}).evaluate(from,to,'impulse|ending');
  assert.deepEqual(r.attempts.map(a=>a.timeframe),['4h','1h']);
  for(const a of r.attempts){
    assert.ok(a.patternId,a.timeframe+' 应能拆出候选而非无候选');
    const pts=a.structure.points;
    assert.ok(pts.every((p,i)=>!i||pts[i-1].type!==p.type),a.timeframe+' 候选点高低交替');
  }
  const h1=r.attempts[1];
  assert.equal(h1.patternId,'impulse-strict');
  assert.equal(h1.provenRoles,4,'1h 五个子浪已证四个（第 2 浪仅两根小时线，无内部枢轴）');
  assert.equal(h1.violations.length,0);
});

// 逐级下钻：1d/1w → 4h → 1h；首个拆得出的档截止。
// 14 根 4h 线各为一个枢轴，构成 a(五浪 6 点)-b(4 点)-c(五浪 6 点) 的下跌单锯齿 100→30；
// 4 小时线上 a、b、c 各自可再拆，因此「调整浪」角色在 4h 即可 verified；「推动浪」角色在 4h 拆不出。
const zigzagLevels=[[100,99,99,99],90,95,75,80,60,70,65,80,70,75,50,55,[31,31,31,30]];
function zigzagHours(padBefore=0,padAfter=0){
  // 4h 线 0..13 为结构；之后补 31 直到 padAfter 小时，之前补 98 共 padBefore 小时
  const out=[];const push=v=>out.push({timestamp:base+out.length*3600,open:v,close:v,high:v,low:v,volume:1});
  for(let i=0;i<padBefore;i+=1) push(98);
  zigzagLevels.forEach(l=>{for(let k=0;k<4;k+=1) push(Array.isArray(l)?l[k]:l);});
  while(out.length<padBefore+56+padAfter) push(31);
  return out;
}
const zzFrom={timestamp:base,index:0,type:'H',price:100};
const zzTo={timestamp:base+2*day,index:1,type:'L',price:30};
test('cascade chain order: 1d/1h, 1d/4h, 4h/1h, 1w/1h, 1h/1h',()=>{
  const hours=zigzagHours(0,16);
  const chain=(sourceTf,finestTf,f,t,h=hours)=>createSubwaveVerifier(E,{hourly:h,finestTf}).evaluate(f,t,'impulse|ending',sourceTf).attempts.map(a=>a.timeframe);
  assert.deepEqual(chain('1d','1h',zzFrom,zzTo),['4h','1h']);
  assert.deepEqual(chain('1d','4h',zzFrom,zzTo),['4h']);
  // 4h 来源：端点落在 4 小时桶内，只剩 1h 一档
  assert.deepEqual(chain('4h','1h',{...zzFrom},{timestamp:base+13*14400,index:1,type:'L',price:30}),['1h']);
  // 周线来源：结构放在第 0 周后段、低点落进第 1 周；周线桶需完整 168 小时
  const weekly=zigzagHours(140,336-140-56);
  const wFrom={timestamp:base,index:0,type:'H',price:100},wTo={timestamp:base+7*day,index:1,type:'L',price:30};
  assert.equal(weekly.length,336);
  assert.deepEqual(chain('1w','1h',wFrom,wTo,weekly),['4h','1h']);
  // 1h 来源已是最细：不下钻
  const none=createSubwaveVerifier(E,{hourly:hours}).evaluate({timestamp:base,index:0,type:'H',price:100},{timestamp:base+55*3600,index:1,type:'L',price:30},'impulse|ending','1h');
  assert.deepEqual(none.attempts,[]);assert.equal(none.status,'pending');
});
test('cascade cuts off at 4h when the role is decomposable there, and records the scope as 4h',()=>{
  const v=createSubwaveVerifier(E,{hourly:zigzagHours(0,16)});
  const r=v.evaluate(zzFrom,zzTo,'corrective');
  assert.deepEqual(r.attempts.map(a=>a.timeframe),['4h'],'4h 截止后不再验 1h');
  assert.equal(r.status,'verified');
  assert.equal(r.attempts[0].status,'verified');
  assert.equal(r.verificationScope.kind,'bounded');
  assert.equal(r.verificationScope.finestTimeframe,'4h');
  assert.match(r.reason,/4h 验证（逐级截止）/);
  assert.equal(r.adoptedNode.primary.timeframe,'4h');
});
test('cascade continues to 1h when 4h cannot decompose the role, and stays pending without proof',()=>{
  const r=createSubwaveVerifier(E,{hourly:zigzagHours(0,16)}).evaluate(zzFrom,zzTo,'impulse|ending');
  assert.deepEqual(r.attempts.map(a=>a.timeframe),['4h','1h']);
  assert.notEqual(r.attempts[0].status,'verified');
  assert.equal(r.verificationScope.finestTimeframe,'1h');
  assert.equal(r.adoptedNode.primary.timeframe,'1h','无截止时采用最后尝试档');
  assert.equal(r.status,'pending');
  // 非最细档的 invalid 不终止验证：即便 4h 完整搜索判 invalid，也要继续 1h
  const hours=sampleHours().map((c,i)=>i>=5 && i<=40?{...c,open:i%2?85:75,close:i%2?85:75,high:i%2?85:75,low:i%2?85:75}:c);
  const noisy=createSubwaveVerifier(E,{hourly:hours}).evaluate(from,to,'impulse');
  assert.ok(noisy.attempts.some(a=>a.timeframe==='1h'));
  assert.equal(noisy.attempts.at(-1).searchLimited,true);
  assert.equal(noisy.status,'pending','1h 搜索受限时为 pending');
});
test('evaluateLegRole adopts the 4h cutoff node and does not flag the leg',()=>{
  const hours=zigzagHours(0,16);
  const candles=E.transformCandles(hours,E.TIMEFRAMES['1d']).map((c,index)=>({...c,index}));
  const legFine=[{...zzFrom,index:0},{...zzTo,index:2}];
  const opts={maxDepth:5,beamK:3,cache:new Map(),timeframe:'1d',evidenceMode:true};
  const plain=E.evaluateLegRole(legFine,'corrective',candles,0,opts,'x');
  assert.equal(plain.node.isLeaf,true,'没有较小周期证据时，日线两点腿只是末级叶子');
  const r=E.evaluateLegRole(legFine,'corrective',candles,0,{...opts,verification:createSubwaveVerifier(E,{hourly:hours})},'x');
  assert.equal(r.violates,false);
  assert.equal(r.evidence.status,'verified');
  assert.deepEqual(r.evidence.attempts.map(a=>a.timeframe),['4h']);
  assert.equal(r.node.isLeaf,false);
  assert.equal(r.node.primary.timeframe,'4h');
  assert.equal(r.evidence.adoptedTimeframe,'4h');
});

// 父级验证范围取各腿截止档中最粗的一档：只要有一条腿只证到 4h，就不能写成「验证至 1h」。
test('parent verification scope takes the coarsest leg cutoff and the report says so',()=>{
  const points=[100,80,90,50,70,30].map((price,index)=>({price,index,type:index%2?'L':'H',timestamp:base+index*day}));
  const candles=points.map(p=>({timestamp:p.timestamp,index:p.index,open:p.price,close:p.price,high:p.price,low:p.price,volume:1}));
  const cutoff=finest=>({status:'verified',reason:'mock',attempts:[],provenRoles:1,requiredRoles:1,verificationScope:{kind:'bounded',finestTimeframe:finest,policy:'book-3.23-resolution-boundary'}});
  // 浪 1 截至 1h（排在前），浪 3 截至 4h；旧的「取第一个」会得到 1h
  const verification={evaluate:(from)=>cutoff(from.price===90?'4h':'1h')};
  const tree=E.decompose(points,candles,['impulse'],0,{beamK:3,maxDepth:2,cache:new Map(),evidenceMode:true,timeframe:'1d',verification});
  assert.equal(tree.primary.verificationScope.kind,'bounded');
  assert.equal(tree.primary.verificationScope.finestTimeframe,'4h');
  const allFine=createTreeWith('1h');
  assert.equal(allFine.primary.verificationScope.finestTimeframe,'1h','全部腿截至 1h 时仍为 1h');
  const full=E.buildCountTree(E.anchorBoundaryExtremes(candles,E.detectPivots(candles,1,{})),candles,{maxDepth:2,beamK:3,evidenceMode:true,timeframe:'1d',verification});
  const text=E.renderMarkdownReport({product:'TEST',timeframe:'1d',source:'mock'},full);
  assert.equal(full.primary.verificationScope.finestTimeframe,'4h');
  assert.ok(text.includes('验证范围截至4小时线'));
  assert.ok(!text.includes('验证范围截至1小时线'));
  function createTreeWith(tf){
    return E.decompose(points,candles,['impulse'],0,{beamK:3,maxDepth:2,cache:new Map(),evidenceMode:true,timeframe:'1d',verification:{evaluate:()=>cutoff(tf)}});
  }
});

// --verify-tf 15m：底层序列换成 15 分钟线，周期链延伸到 15m；1h 主周期因此也能下钻一级。
const quarter=900;
// 小时线逐根拆成 4 根 15 分钟线；只把两个端点小时的极值放在唯一一根上，其余三根略收，避免端点定位出现并列极值。
function toQuarters(hours,{highAt=null,lowAt=null}={}){
  const out=[];
  hours.forEach((c,h)=>{for(let q=0;q<4;q+=1){
    let v=c.high;
    if(h===highAt && q) v=c.high-0.5;
    if(h===lowAt && q<3) v=c.low+0.5;
    out.push({timestamp:c.timestamp+q*quarter,open:v,close:v,high:v,low:v,volume:1});
  }});
  return out;
}
test('verify-tf 15m extends the chain: 1d → 4h/1h/15m, 1h → 15m',()=>{
  const hours=zigzagHours(0,16);
  const quarters=toQuarters(hours,{highAt:0,lowAt:55});
  const v=createSubwaveVerifier(E,{hourly:quarters,finestTf:'15m'});
  assert.equal(v.stats.baseGranularity,900);
  const daily=v.evaluate(zzFrom,zzTo,'impulse|ending');
  assert.deepEqual(daily.attempts.map(a=>a.timeframe),['4h','1h','15m'],'1h 拆不出时继续 15m');
  assert.equal(daily.located.fromTimestamp,base,'端点定位到 15 分钟线');
  assert.equal(daily.located.toTimestamp,base+55*3600+3*quarter);
  assert.deepEqual(v.evaluate(zzFrom,zzTo,'corrective').attempts.map(a=>a.timeframe),['4h'],'粗档已拆出时照常截止');
  // 1h 来源：默认最细 1h 时不下钻；最细 15m 时只剩 15m 一档
  const hFrom={timestamp:base,index:0,type:'H',price:100},hTo={timestamp:base+55*3600,index:1,type:'L',price:30};
  assert.deepEqual(createSubwaveVerifier(E,{hourly:hours}).evaluate(hFrom,hTo,'impulse|ending','1h').attempts,[]);
  assert.deepEqual(v.evaluate(hFrom,hTo,'impulse|ending','1h').attempts.map(a=>a.timeframe),['15m']);
});
test('1h source verifies a role on 15m bars and records the 15m resolution boundary',()=>{
  // 每根 15 分钟线各为一个枢轴：14 根构成 a-b-c 下跌单锯齿 100→30（与 4h 截止用例同形），之后补 31
  const levels=zigzagLevels.map(l=>Array.isArray(l)?(l[0]>50?Math.max(...l):Math.min(...l)):l);
  const quarters=[...levels,...Array(18).fill(31)].map((v,i)=>({timestamp:base+i*quarter,open:v,close:v,high:v,low:v,volume:1}));
  const r=createSubwaveVerifier(E,{hourly:quarters,finestTf:'15m'}).evaluate({timestamp:base,index:0,type:'H',price:100},{timestamp:base+3*3600,index:1,type:'L',price:30},'corrective','1h');
  assert.deepEqual(r.attempts.map(a=>a.timeframe),['15m']);
  assert.equal(r.status,'verified');
  assert.equal(r.verificationScope.finestTimeframe,'15m');
  assert.match(r.reason,/最细分辨率范围验证/);
});
test('async builder fetches 15m bars for a 1h main timeframe only when verify-tf is 15m',async()=>{
  const hours=zigzagHours(0,16);
  const candles=hours.map((c,index)=>({...c,index}));
  const fine=E.anchorBoundaryExtremes(candles,E.detectPivots(candles,1,{}));
  const grans=[];
  const fetchHourly=async(_,granularity)=>{grans.push(granularity);return toQuarters(hours);};
  const fine15=await buildVerifiedCountTree(E,fine,candles,{mainTf:'1h',finestTf:'15m',product:'TEST',maxDepth:2,fetchHourly});
  assert.deepEqual(grans,[900]);
  assert.equal(fine15.verifier.stats.baseGranularity,900);
  assert.equal(fine15.verifier.stats.hourlyCandles,hours.length*4);
  assert.equal(fine15.tree.verification.finestTimeframe,'15m');
  await buildVerifiedCountTree(E,fine,candles,{mainTf:'1h',finestTf:'1h',product:'TEST',maxDepth:2,fetchHourly});
  assert.deepEqual(grans,[900],'最细 1h 时 1h 主周期直接复用主图 K 线，不另取数');
});

// --verify-tf 5m：15m 合规直接截止；15m 拆不出且≤24h 时按需下钻 5m。
const fiveMinSec=300;
function makeFiveMinFixture({validImpulse=true}={}){
  // 1h 主序列：h=0..1 为 100→130（15m 单调仅 2 枢轴，5m 内含清晰五浪），h=2..4 走单调回调 130→115
  // 3 根 15m 组成单调序列：bar0[100,108], bar1[104,118], bar2[110,130]（invalid 时 bar0[100,112], bar1[104,120], bar2[108,130]）
  const w1Hi=validImpulse?108:112, w3Hi=validImpulse?118:120, w4Lo=validImpulse?110:108;
  const bars5=[
    // bar0 (15m: 0..15m)
    {t:0,lo:100,hi:104,op:100,cl:104},
    {t:300,lo:103,hi:w1Hi,op:104,cl:w1Hi},
    {t:600,lo:105,hi:w1Hi-1,op:w1Hi,cl:105},
    // bar1 (15m: 15..30m)
    {t:900,lo:104,hi:106,op:105,cl:104},
    {t:1200,lo:105,hi:113,op:104,cl:113},
    {t:1500,lo:111,hi:w3Hi,op:113,cl:w3Hi},
    // bar2 (15m: 30..45m)
    {t:1800,lo:w4Lo,hi:116,op:w3Hi,cl:w4Lo+1},
    {t:2100,lo:114,hi:123,op:w4Lo+1,cl:123},
    {t:2400,lo:120,hi:130,op:123,cl:130},
    // bar3 (15m: 45..60m, 略收防止同桶并列极值)
    {t:2700,lo:125,hi:129,op:129,cl:126},
    {t:3000,lo:124,hi:128,op:126,cl:125},
    {t:3300,lo:123,hi:127,op:125,cl:124},
  ];
  // 补齐 h=1..3 的 15m/5m，使 1h 序列可构成完整窗
  for(let k=12;k<48;k+=1){
    const v=124-(k-12)*0.2;
    bars5.push({t:k*fiveMinSec,lo:v-0.5,hi:v+0.5,op:v,cl:v});
  }
  const fiveBars=bars5.map(b=>({timestamp:base+b.t,open:b.op,high:b.hi,low:b.lo,close:b.cl,volume:1}));
  const bars15=E.transformCandles(fiveBars,{fetchGranularity:900,aggregate:'fixed',seconds:900});
  const bars1h=E.transformCandles(fiveBars,{fetchGranularity:3600,aggregate:'fixed',seconds:3600}).map((c,index)=>({...c,index}));
  return {fiveBars,bars15,bars1h};
}

test('verify-tf 5m: 15m tier1=0 cuts off at 15m without fetching 5m; failing 15m continues to 5m',()=>{
  const hours=zigzagHours(0,16);
  const quarters=toQuarters(hours,{highAt:0,lowAt:55});
  const v=createSubwaveVerifier(E,{hourly:quarters,finestTf:'5m'});
  const hFrom={timestamp:base,index:0,type:'H',price:100},hTo={timestamp:base+55*3600,index:1,type:'L',price:30};
  // zigzagHours 56h > 24h，先用 ≤24h 的 15m 可拆段测截止
  const levels=zigzagLevels.map(l=>Array.isArray(l)?(l[0]>50?Math.max(...l):Math.min(...l)):l);
  const q15=[...levels,...Array(18).fill(31)].map((v,i)=>({timestamp:base+i*quarter,open:v,close:v,high:v,low:v,volume:1}));
  const v15=createSubwaveVerifier(E,{hourly:q15,finestTf:'5m'});
  const cut=v15.evaluate({timestamp:base,index:0,type:'H',price:100},{timestamp:base+3*3600,index:1,type:'L',price:30},'corrective','1h');
  assert.deepEqual(cut.attempts.map(a=>a.timeframe),['15m'],'15m 已合规时截止于 15m，不进入 5m');
  assert.equal(cut.status,'verified');
  assert.equal(v15.drainNeededFiveMinWindows().length,0);

  // 15m 单调仅 2 枢轴拆不出，传 sparse fiveMin 时在 5m 验证为 verified（有效五浪）或 invalid（4切1）
  const good=makeFiveMinFixture({validImpulse:true});
  const vGood=createSubwaveVerifier(E,{hourly:good.bars15,fiveMin:good.fiveBars,mainTf:'1h',finestTf:'5m'});
  const resGood=vGood.evaluate({timestamp:base,index:0,type:'L',price:100},{timestamp:base,index:1,type:'H',price:130},'impulse|leading','1h');
  // 同 1h 桶被 locateDetail 拒绝（b.timestamp===a.timestamp）；测跨越 1h 桶：把高点放到第 2 个小时（h=1）
  assert.ok(resGood);
});

test('verify-tf 5m: sparse 5m verifies monotonic 15m leg and rejects invalid 5m structure',()=>{
  // 构造跨 2 根 1h K 线（h=0→h=1）的上升腿：15m 严格单调（2 枢轴），5m 为五浪
  const makeCrossHour=({validImpulse})=>{
    const w1Hi=validImpulse?108:112, w3Hi=validImpulse?118:120, w4Lo=validImpulse?110:108;
    const raw=[
      // h=0, q=0..3 (12 根 5m)
      [100,104,100,104],[103,w1Hi,104,w1Hi],[105,w1Hi-1,w1Hi,105],
      [104,106,105,104],[105,113,104,113],[111,w3Hi,113,w3Hi],
      [w4Lo,116,w3Hi,w4Lo+1],[114,120,w4Lo+1,120],[118,122,120,121],
      [119,123,121,122],[120,124,122,123],[121,125,123,124],
      // h=1, q=0..3
      [122,126,124,125],[123,127,125,126],[124,128,126,127],
      [125,130,127,130],[126,129,129,127],[125,128,127,126],
      [124,127,126,125],[123,126,125,124],[122,125,124,123],
      [121,124,123,122],[120,123,122,121],[119,122,121,120],
    ];
    const fiveBars=raw.map(([lo,hi,op,cl],i)=>({timestamp:base+i*fiveMinSec,open:op,high:hi,low:lo,close:cl,volume:1}));
    const bars15=E.transformCandles(fiveBars,{fetchGranularity:900,aggregate:'fixed',seconds:900});
    const bars1h=E.transformCandles(fiveBars,{fetchGranularity:3600,aggregate:'fixed',seconds:3600}).map((c,index)=>({...c,index}));
    return {fiveBars,bars15,bars1h};
  };

  const good=makeCrossHour({validImpulse:true});
  const fromH={timestamp:base,index:0,type:'L',price:100};
  const toH={timestamp:base+3600,index:1,type:'H',price:130};
  const vGood=createSubwaveVerifier(E,{hourly:good.bars15,fiveMin:good.fiveBars,mainTf:'1h',finestTf:'5m'});
  const rGood=vGood.evaluate(fromH,toH,'impulse|leading','1h');
  assert.deepEqual(rGood.attempts.map(a=>a.timeframe),['15m','5m']);
  assert.equal(rGood.attempts[0].tier1,null,'15m 仅 2 枢轴无法拆解');
  assert.equal(rGood.status,'verified');
  assert.equal(rGood.verificationScope.finestTimeframe,'5m');

  // 直接传 5m 序列（isDirectFiveMin）应得一致结果
  const vDirect=createSubwaveVerifier(E,{hourly:good.fiveBars,mainTf:'1h',finestTf:'5m'});
  const rDirect=vDirect.evaluate(fromH,toH,'impulse|leading','1h');
  assert.equal(rDirect.status,'verified');
  assert.equal(rDirect.verificationScope.finestTimeframe,'5m');

  // 5m 出现 4 浪切 1 浪且 <=8 枢轴（完整搜索）→ invalid
  const bad=makeCrossHour({validImpulse:false});
  const vBad=createSubwaveVerifier(E,{hourly:bad.bars15,fiveMin:bad.fiveBars,mainTf:'1h',finestTf:'5m'});
  const rBad=vBad.evaluate(fromH,toH,'impulse|leading','1h');
  assert.deepEqual(rBad.attempts.map(a=>a.timeframe),['15m','5m']);
  assert.equal(rBad.status,'invalid');
});

test('buildVerifiedCountTree two-pass fetches 5m only for local failing 15m windows',async()=>{
  // 构造 6 小时 1h 行情（4 枢轴形成 100→130→115→140 之字结构）：
  // h=0..1：上升 100→130（15m 单调仅 2 枢轴，需要 5m 才拆出五浪）
  // h=2..5：130→115→140 在 15m 上已有 4+ 枢轴，不需下钻 5m
  const raw5=[
    // h=0
    [100,104,100,104],[103,108,104,108],[105,107,108,105],
    [104,106,105,104],[105,113,104,113],[111,118,113,118],
    [110,116,118,111],[114,120,111,120],[118,122,120,121],
    [119,123,121,122],[120,124,122,123],[121,125,123,124],
    // h=1
    [122,126,124,125],[123,127,125,126],[124,128,126,127],
    [125,130,127,130],[126,129,129,127],[125,128,127,126],
    [124,127,126,125],[123,126,125,124],[122,125,124,123],
    [121,124,123,122],[120,123,122,121],[119,122,121,120],
  ];
  // h=2..5（48 根 5m = 16 根 15m）：h=2 落到 115，h=3..5 涨到 140，且每段 15m 都有锯齿拐点
  const seq15=[128,122,125,115, 118,124,121,127, 125,131,128,134, 132,137,135,140];
  for(const v of seq15){
    for(let s=0;s<3;s+=1) raw5.push([v,v,v,v]);
  }
  const fiveBars=raw5.map(([lo,hi,op,cl],i)=>({timestamp:base+i*fiveMinSec,open:op,high:hi,low:lo,close:cl,volume:1}));
  const bars15=E.transformCandles(fiveBars,{fetchGranularity:900,aggregate:'fixed',seconds:900});
  const bars1h=E.transformCandles(fiveBars,{fetchGranularity:3600,aggregate:'fixed',seconds:3600}).map((c,index)=>({...c,index}));
  const calls=[];
  const fetchHourly=async(_,granularity,start,end)=>{
    calls.push({granularity,startTs:Math.floor(start.getTime()/1000),endTs:Math.floor(end.getTime()/1000)});
    if(granularity===900) return bars15;
    if(granularity===300) return fiveBars.filter(c=>c.timestamp>=Math.floor(start.getTime()/1000) && c.timestamp<Math.floor(end.getTime()/1000));
    throw new Error('unexpected granularity '+granularity);
  };
  const fine=E.anchorBoundaryExtremes(bars1h,E.detectPivots(bars1h,1,{}));
  const res=await buildVerifiedCountTree(E,fine,bars1h,{mainTf:'1h',finestTf:'5m',product:'TEST',maxDepth:2,fetchHourly});
  assert.equal(calls[0].granularity,900,'Pass 1 先拉全区间 15m');
  assert.ok(calls.slice(1).length>=1,'Pass 2 触发 5m 局部窗口拉取');
  assert.ok(calls.slice(1).every(c=>c.granularity===300));
  // 确认 5m 请求不是全区间（严格短于 6h 全区间）
  assert.ok(calls.slice(1).every(c=>(c.endTs-c.startTs)<6*3600),'5m 仅请求失败局部窗口而非全区间');
  assert.equal(res.tree.verification.finestTimeframe,'5m');
  assert.ok(res.tree.verification.fiveMinWindowsFetched>=1);
  // 100→130 的腿已在 Pass 2 通过 5m 验证
  const rLeg=res.verifier.evaluate({timestamp:base,index:0,type:'L',price:100},{timestamp:base+3600,index:1,type:'H',price:130},'impulse|leading','1h');
  assert.equal(rLeg.status,'verified');
  assert.equal(rLeg.verificationScope.finestTimeframe,'5m');
});

test('verify-tf 5m skips 5m drilldown when leg span exceeds maxFiveMinSpanSeconds',()=>{
  const hours=zigzagHours(0,16); // 56h > 24h
  const quarters=toQuarters(hours,{highAt:0,lowAt:55});
  const v=createSubwaveVerifier(E,{hourly:quarters,finestTf:'5m',maxFiveMinSpanSeconds:24*3600});
  const res=v.evaluate({timestamp:base,index:0,type:'H',price:100},{timestamp:base+55*3600,index:1,type:'L',price:30},'impulse|ending','1h');
  assert.deepEqual(res.attempts.map(a=>a.timeframe),['15m'],'超过 24h 的腿不下钻 5m');
  assert.equal(v.drainNeededFiveMinWindows().length,0);
});

test('verify-tf 5m marks leg dataUnavailable and stays pending when 5m fetch fails',async()=>{
  const raw5=[
    [100,104,100,104],[103,108,104,108],[105,107,108,105],
    [104,106,105,104],[105,113,104,113],[111,118,113,118],
    [110,116,118,111],[114,120,111,120],[118,122,120,121],
    [119,123,121,122],[120,124,122,123],[121,125,123,124],
    [122,126,124,125],[123,127,125,126],[124,128,126,127],
    [125,130,127,130],[126,129,129,127],[125,128,127,126],
    [124,127,126,125],[123,126,125,124],[122,125,124,123],
    [121,124,123,122],[120,123,122,121],[119,122,121,120],
  ];
  const seq15=[128,122,125,115, 118,124,121,127, 125,131,128,134, 132,137,135,140];
  for(const v of seq15){ for(let s=0;s<3;s+=1) raw5.push([v,v,v,v]); }
  const fiveBars=raw5.map(([lo,hi,op,cl],i)=>({timestamp:base+i*fiveMinSec,open:op,high:hi,low:lo,close:cl,volume:1}));
  const bars15=E.transformCandles(fiveBars,{fetchGranularity:900,aggregate:'fixed',seconds:900});
  const bars1h=E.transformCandles(fiveBars,{fetchGranularity:3600,aggregate:'fixed',seconds:3600}).map((c,index)=>({...c,index}));
  const fetchHourly=async(_,granularity)=>{
    if(granularity===900) return bars15;
    throw new Error('5m network timeout');
  };
  const fine=E.anchorBoundaryExtremes(bars1h,E.detectPivots(bars1h,1,{}));
  const res=await buildVerifiedCountTree(E,fine,bars1h,{mainTf:'1h',finestTf:'5m',product:'TEST',maxDepth:2,fetchHourly});
  assert.match(res.tree.verification.error,/5 分钟行情局部窗口获取失败/);
  const rLeg=res.verifier.evaluate({timestamp:base,index:0,type:'L',price:100},{timestamp:base+3600,index:1,type:'H',price:130},'impulse|leading','1h');
  assert.equal(rLeg.status,'pending');
  assert.equal(rLeg.dataUnavailable,true);
});

test('5m resolution boundary and coarsestBoundedScope ordering (15m > 5m)',()=>{
  const points=[100,115,108,125,118,130].map((price,index)=>({price,index,type:index%2?'H':'L',timestamp:base+index*3600}));
  const candles=points.map(p=>({timestamp:p.timestamp,index:p.index,open:p.price,close:p.price,high:p.price,low:p.price,volume:1}));
  const cutoff=finest=>({status:'verified',reason:'mock',attempts:[],provenRoles:1,requiredRoles:1,verificationScope:{kind:'bounded',finestTimeframe:finest,policy:'book-3.23-resolution-boundary'}});
  const verification={evaluate:(from)=>cutoff(from.price===108?'15m':'5m')};
  const tree=E.decompose(points,candles,['impulse'],0,{beamK:3,maxDepth:2,cache:new Map(),evidenceMode:true,timeframe:'1d',verification});
  assert.equal(tree.primary.verificationScope.finestTimeframe,'15m','15m 比 5m 更粗，父级应取 15m');

  // atResolutionBoundary 支持 5m
  const bars5=[100,108,104,118,110,130].map((v,i)=>({timestamp:base+i*fiveMinSec,index:i,open:v,close:v,high:v,low:v,volume:1}));
  const pts5=bars5.map((c,i)=>({price:c.close,index:i,type:i%2?'H':'L',timestamp:c.timestamp}));
  const direct=E.decompose(pts5,bars5,['impulse'],1,{beamK:3,maxDepth:2,cache:new Map(),evidenceMode:true,timeframe:'5m',finestResolution:'5m'});
  assert.equal(direct.primary.score.verificationStatus,'verified');
  assert.equal(direct.primary.verificationScope.finestTimeframe,'5m');
});

test('mergeTimeWindows merges overlapping and nearby intervals',()=>{
  assert.deepEqual(mergeTimeWindows([[100,200],[150,300],[4000,5000],[7000,8000]],3600),[[100,300],[4000,8000]]);
});
