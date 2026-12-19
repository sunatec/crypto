import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {extractCore} from './build-validation.mjs';

const root = new URL('../../', import.meta.url);
const digest = value => createHash('sha256').update(value).digest('hex');

function replaceOnce(source, marker, replacement) {
    assert.equal(source.split(marker).length, 2, 'Expected one occurrence of ' + marker);
    return source.replace(marker, replacement);
}

// Compact RT5.2 audit plus the hypothetical-part injector. The injector only feeds the
// production candidate preview path (chan_signal_candidates) on a probe copy; it never writes
// to engine, analysisWindow, MACD or the committed signal runtime.
const helpers = String.raw`
chan_signal_record_text(ChanSignal signal) =>
    signal.id + "|" + signal.type + "|L" + str.tostring(signal.layer) + "|" + str.tostring(signal.side) + "|" + str.tostring(signal.priceTicks) + "|" + str.tostring(signal.occurredAt) + "|" + str.tostring(signal.confirmedAt) + "|" + signal.ruleId + "|" + array.join(signal.dependencies, ",")

chan_live_fold(string sourceText) =>
    int a = 0
    int b = 0
    string alphabet = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_\`abcdefghijklmnopqrstuvwxyz{|}~"
    if str.length(sourceText) > 0
        for i = 0 to str.length(sourceText) - 1
            int code = str.pos(alphabet, str.substring(sourceText, i, i + 1))
            if na(code)
                runtime.error("RT5.2: unsupported audit character")
            a := (a * 257 + code + 1) % 1000000007
            b := (b * 263 + code + 1) % 1000000009
    str.tostring(a) + ":" + str.tostring(b)

chan_inj_state(ChanSignalRuntime runtime, ChanRuntime engine, ChanWindow window, ChanMacd macd) =>
    str.tostring(runtime.d1.count) + "/" + str.tostring(runtime.d2.count) + "/" + str.tostring(runtime.d3.count) + "|" + chan_live_fold(chan_runtime_signature(engine)) + "|" + chan_window_signature(window) + "|" + str.tostring(macd.times.size()) + ":" + str.tostring(macd.dropped)

chan_signal_live_records(ChanSignalRuntime runtime) =>
    array<string> ids = array.new<string>()
    array<int> confirmed = array.new<int>()
    string snapshot = ""
    for layer in array.from(runtime.d1, runtime.d2, runtime.d3)
        for signal in layer.signals
            ids.push(signal.id)
            snapshot += chan_signal_record_text(signal) + "~"
            confirmed.push(signal.confirmedAt)
    [ids, snapshot, confirmed]

chan_signal_live_digest(ChanSignalRuntime runtime) =>
    [ids, snapshot, confirmed] = chan_signal_live_records(runtime)
    str.tostring(ids.size()) + ":" + chan_live_fold(snapshot)

chan_inject_component(string id, string previousId, int startTime, int endTime, int startTicks, int endTicks, int direction, int confirmedAt, int ordinal) =>
    int low = math.min(startTicks, endTicks)
    int high = math.max(startTicks, endTicks)
    int lowTime = direction == 1 ? startTime : endTime
    int highTime = direction == 1 ? endTime : startTime
    int analysisStart = direction == 1 ? low : high
    int analysisEnd = direction == 1 ? high : low
    ChanComponent.new(id, id, startTime, endTime, startTicks, endTicks, low, high, lowTime, highTime, startTime, endTime, analysisStart, analysisEnd, direction, confirmedAt, "RT5.2-INJECT", array.from(previousId), ordinal)

// Hypothetical L0 parts that close the active center on the probe runtime only: with no pending
// departure, a leaving part plus a non-touching return; with a pending departure (last input
// already outside the core), just a non-touching return. D1 then emits a third-class candidate.
chan_inject_parts(ChanSignalRuntime runtime, int nowTime, int confirmTime) =>
    array<ChanComponent> parts = array.new<ChanComponent>()
    ChanCenterState centers = runtime.stack.centers
    if not na(centers.center) and centers.center.lifecycle != "closed" and not na(centers.lastInput) and centers.lastInput.direction != 0 and centers.inputCount == centers.lastInput.ordinal
        int lastTime = centers.lastInput.realEndTime
        if nowTime > lastTime
            int startTicks = centers.lastInput.realEndTicks
            int coreLow = centers.center.coreLowTicks
            int coreHigh = centers.center.coreHighTicks
            string prefix = "RT5.2-INJECT/" + str.tostring(nowTime) + "/"
            if na(centers.pendingLeave)
                int midTime = lastTime + math.max(1000, (nowTime - lastTime) / 2)
                if nowTime > midTime
                    int d1 = -centers.lastInput.direction
                    int end1 = d1 == 1 ? math.max(startTicks + 1, coreHigh + 4) : math.min(startTicks - 1, coreLow - 4)
                    ChanComponent first = chan_inject_component(prefix + "1", centers.lastInput.id, lastTime, midTime, startTicks, end1, d1, confirmTime, centers.inputCount + 1)
                    int end2 = d1 == 1 ? math.max(coreHigh + 1, end1 - 2) : math.min(coreLow - 1, end1 + 2)
                    parts.push(first)
                    parts.push(chan_inject_component(prefix + "2", first.id, midTime, nowTime, end1, end2, -d1, confirmTime, centers.inputCount + 2))
            else if centers.pendingLeave.id == centers.lastInput.id and (startTicks > coreHigh or startTicks < coreLow)
                int d2 = -centers.lastInput.direction
                bool above = startTicks > coreHigh
                int end2 = above ? (d2 == 1 ? startTicks + 2 : math.max(coreHigh + 1, startTicks - 2)) : (d2 == -1 ? startTicks - 2 : math.min(coreLow - 1, startTicks + 2))
                if d2 * (end2 - startTicks) > 0 and (above ? end2 > coreHigh : end2 < coreLow)
                    parts.push(chan_inject_component(prefix + "2", centers.lastInput.id, lastTime, nowTime, startTicks, end2, d2, confirmTime, centers.inputCount + 1))
    parts
`;

const beforeSchedule = String.raw`
varip float injPrevClose = na
varip bool injInjected = false
varip bool livePassed = false
varip string liveFailure = ""
// Candidates need a completed center and at least three confirmed segments; 1500+ one-minute
// bars reliably carry several centers. The injection gate is driven by the real tick close
// against the previous tick close, so candidates appear on up/flat ticks and vanish on down ticks.
bool liveReady = supported and timeframe.in_seconds() == 60 and not fixedStart and initialBars >= 1500 and initialBars <= 5000 and signalsOn and showCandidates
bool liveWatch = liveReady and barstate.isrealtime and barstate.islast and timenow >= time and timenow < time_close + 60000 and not livePassed and liveFailure == ""
bool liveSubmitted = false
`;

const candidateMarker = `    if supported and inRange and signalsOn and showCandidates and not barstate.isconfirmed
        ChanSegmentPreview candidateProjection = chan_runtime_segment_preview(engine, visible, strokePreview)
        array<ChanComponent> candidateParts = chan_signal_preview_parts(engine.normalized, candidateProjection.events, time_close)
        ChanSignalCandidates candidates = chan_signal_candidates(signals, candidateParts, chan_macd_preview(macd, time, close))`;

const candidateReplacement = `    if supported and inRange and signalsOn and showCandidates and not barstate.isconfirmed
        ChanSegmentPreview candidateProjection = chan_runtime_segment_preview(engine, visible, strokePreview)
        array<ChanComponent> candidateParts = chan_signal_preview_parts(engine.normalized, candidateProjection.events, time_close)
        bool injInjectedNow = false
        bool injUp = na(injPrevClose) or close >= injPrevClose
        injPrevClose := close
        if candidateParts.size() == 0 and injUp
            array<ChanComponent> injParts = chan_inject_parts(signals, time, time_close)
            if injParts.size() > 0
                candidateParts := injParts
                injInjectedNow := true
        injInjected := injInjectedNow
        // The injected probe only walks the L1 center and D1 signal layer on copies; synthetic
        // parts must not fabricate upper-layer movements/centers.
        ChanSignalRuntime candidateBase = signals
        if injInjectedNow
            candidateBase := signals.copy()
            candidateBase.levelLimit := 1
            candidateBase.stack := signals.stack.copy()
            candidateBase.stack.movements := signals.stack.movements.copy()
            candidateBase.stack.movements.blocked := true
            candidateBase.stack.levels := signals.stack.levels.copy()
            candidateBase.stack.levels.levelLimit := 1
        ChanSignalCandidates candidates = chan_signal_candidates(candidateBase, candidateParts, chan_macd_preview(macd, time, close))`;

const recorder = String.raw`

varip int liveBarTime = na
varip int liveOpenTicks = 0
varip int liveCheckedBars = 0
varip int liveCommittedTotal = 0
varip int liveDuplicateFound = 0
varip int livePrevTime = na
varip int livePrevTicks = 0
varip bool livePrevSubmitted = false
varip string livePrevIds = ""
varip int liveBuyMax = 0
varip int liveSellMax = 0
varip bool liveSawAdd = false
varip bool liveSawRemove = false
varip bool liveSawInject = false
varip bool liveRemoveLogged = false
varip string liveEvidence = ""
varip string liveOpenState = ""

if liveWatch
    bool newAuditBar = na(liveBarTime) or time != liveBarTime
    if newAuditBar
        [ids, recordText, confirmed] = chan_signal_live_records(signals)
        if not na(livePrevTime)
            if livePrevTicks >= 2
                liveCheckedBars += 1
            int fresh = 0
            for [index, id] in ids
                if not str.contains(livePrevIds, id + "|")
                    fresh += 1
                    if not livePrevSubmitted
                        liveFailure := "未提交部件的 K 线产生了新信号：" + id
                    if confirmed.get(index) != livePrevTime and confirmed.get(index) != livePrevTime + 60000
                        liveFailure := "新信号的确认时刻不是上一根收盘：" + id
            int dupes = 0
            if ids.size() > 1
                for left = 0 to ids.size() - 2
                    for right = left + 1 to ids.size() - 1
                        if ids.get(left) == ids.get(right)
                            dupes += 1
            if dupes > 0
                liveDuplicateFound += dupes
                liveFailure := "同一信号 ID 被提交两次"
            int layerTotal = signals.d1.count + signals.d2.count + signals.d3.count
            if layerTotal != ids.size()
                liveFailure := "层计数与保留记录不一致"
            liveCommittedTotal := ids.size()
            if liveFailure == "" and liveSawAdd and liveSawRemove and liveSawInject and liveCheckedBars >= 30
                livePassed := true
                log.info("RT5.2 PASS | closed=" + str.tostring(liveCheckedBars) + " | 候选出现与盘中消失 | 收盘无重复提交 | 证据 " + liveEvidence + " | CORE __CORE_TAG__")
                log.info("RT5.2 在线完整记录 | 起点 " + str.format_time(analysisWindow.firstInput, "yyyy-MM-dd HH:mm", "UTC") + " | 摘要 " + chan_signal_live_digest(signals) + "\n" + recordText)
        liveBarTime := time
        liveOpenTicks := 0
        liveOpenState := ""
        liveBuyMax := 0
        liveSellMax := 0
        livePrevTime := time
        livePrevTicks := 0
        livePrevSubmitted := false
        livePrevIds := recordText
    int buyCount = chan_draw_count(drawings, "label", "D-candidate-buy")
    int sellCount = chan_draw_count(drawings, "label", "D-candidate-sell")
    string afterProjection = chan_inj_state(signals, engine, analysisWindow, macd)
    if afterProjection != liveAfterSchedule
        liveFailure := "末根投影改动了已确认序列"
    else if not barstate.isconfirmed
        if liveSubmitted
            liveFailure := "未收盘 K 线提交了部件"
        else
            if liveOpenTicks > 0 and afterProjection != liveOpenState
                liveFailure := "未收盘 K 线改动已确认序列"
            liveOpenState := afterProjection
            liveOpenTicks += 1
            if buyCount > liveBuyMax or sellCount > liveSellMax
                liveSawAdd := true
                if injInjected
                    liveSawInject := true
                if liveEvidence == ""
                    liveEvidence := "升至 " + str.tostring(buyCount) + "/" + str.tostring(sellCount) + " @" + str.tostring(close)
            if (liveBuyMax > 0 and buyCount < liveBuyMax) or (liveSellMax > 0 and sellCount < liveSellMax)
                liveSawRemove := true
                if not liveRemoveLogged and liveEvidence != ""
                    liveRemoveLogged := true
                    liveEvidence := liveEvidence + " → 降至 " + str.tostring(buyCount) + "/" + str.tostring(sellCount) + " @" + str.tostring(close)
            liveBuyMax := math.max(liveBuyMax, buyCount)
            liveSellMax := math.max(liveSellMax, sellCount)
    livePrevTicks := liveOpenTicks
    livePrevSubmitted := livePrevSubmitted or liveSubmitted
    if liveFailure != ""
        log.error("RT5.2 FAIL | time=" + str.tostring(time) + " | " + liveFailure)

var table livePanel = table.new(position.bottom_right, 1, 5)
if barstate.islast
    int liveCenters = centers.history.size() + (na(centers.center) ? 0 : 1)
    string result = liveFailure != "" ? "RT5.2 FAIL | " + liveFailure : livePassed ? "RT5.2 PASS" : liveReady ? "RT5.2 等待注入候选证据" : "RT5.2 请用 1 分钟普通 K 线、初始 1500～5000 根并打开候选信号"
    string coverage = "盘中 " + str.tostring(liveOpenTicks) + " tick · 收盘 " + str.tostring(liveCheckedBars) + " · 出现 " + str.tostring(liveSawAdd) + " · 消失 " + str.tostring(liveSawRemove) + " · 注入 " + str.tostring(liveSawInject) + " · 本根 " + str.tostring(liveBuyMax) + "买/" + str.tostring(liveSellMax) + "卖"
    string committed = "已提交 " + str.tostring(liveCommittedTotal) + " · 重复 " + str.tostring(liveDuplicateFound) + " · 证据 " + (liveEvidence == "" ? "无" : liveEvidence)
    string structure = "L0 " + str.tostring(normalized.count) + " · L1 " + str.tostring(liveCenters) + " · D " + str.tostring(signals.d1.count) + "/" + str.tostring(signals.d2.count) + "/" + str.tostring(signals.d3.count)
    string snapshot = "快照 " + chan_signal_live_digest(signals) + " · 实时 · " + str.format_time(analysisWindow.firstInput, "MM-dd HH:mm", "UTC")
    color panelBg = color.rgb(22, 27, 34)
    color panelText = color.white
    table.cell(livePanel, 0, 0, result, text_color = panelText, bgcolor = liveFailure != "" ? color.maroon : livePassed ? color.green : panelBg)
    table.cell(livePanel, 0, 1, coverage, text_color = panelText, bgcolor = panelBg)
    table.cell(livePanel, 0, 2, committed, text_color = panelText, bgcolor = panelBg)
    table.cell(livePanel, 0, 3, structure, text_color = color.silver, bgcolor = panelBg)
    table.cell(livePanel, 0, 4, snapshot, text_color = color.silver, bgcolor = panelBg)
`;

export function buildSignalInjectValidation() {
    const production = fs.readFileSync(new URL('chanlun_original.pine', root), 'utf8');
    const coreHash = digest(extractCore(production));
    let pine = production.replaceAll('\r\n', '\n');
    pine = replaceOnce(pine, 'indicator("缠论原文 · 形态研究预览", "缠论原文·预览"', 'indicator("缠论信号注入实时验收 RT5.2", "RT5.2-INJ"');
    pine = replaceOnce(pine, 'initialBars = input.int(5000,', 'initialBars = input.int(2000,');
    pine = replaceOnce(pine, 'bool showCandidates = input.bool(false,', 'bool showCandidates = input.bool(true,');
    pine = replaceOnce(pine, 'ChanWindowFrame windowFrame = chan_window_step(analysisWindow,', helpers + '\n' + beforeSchedule + 'ChanWindowFrame windowFrame = chan_window_step(analysisWindow,');
    pine = replaceOnce(pine, '    engine := frame.committed\n', '    liveSubmitted := frame.submitted\n    engine := frame.committed\n');
    pine = replaceOnce(pine, candidateMarker, candidateReplacement);
    const projection = '// ==================== Last-bar research projection ====================';
    pine = replaceOnce(pine, projection, 'string liveAfterSchedule = liveWatch ? chan_inj_state(signals, engine, analysisWindow, macd) : ""\n\n' + projection);
    pine += recorder.replaceAll('__CORE_TAG__', coreHash.slice(0, 8));
    if (production.includes('\r\n')) pine = pine.replaceAll('\n', '\r\n');
    assert.equal(digest(extractCore(pine)), coreHash, 'Generated indicator changed the shared core');
    const output = new URL('tmp/chanlun/signal-inject-validation.pine', root);
    fs.mkdirSync(new URL('.', output), {recursive: true});
    fs.writeFileSync(output, pine);
    const manifest = {
        output: fileURLToPath(output), sha256: digest(pine), bytes: Buffer.byteLength(pine), coreHash, productionSha256: digest(production),
        scope: 'injected hypothetical L0 parts drive the production candidate preview path on real ticks; observe add/remove, committed immutability and close-only single submission',
        execution: 'awaiting live TradingView run'
    };
    fs.writeFileSync(new URL(output.href + '.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    console.log(JSON.stringify(buildSignalInjectValidation(), null, 2));
}
