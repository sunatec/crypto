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

// Read-only helpers. Every one of them either inspects the committed signal runtime or the
// drawing registry the production projection already filled; none of them writes back.
const helpers = String.raw`
// RT5.2 live audit: one record per retained committed signal, in commit order.
chan_signal_record_text(ChanSignal signal) =>
    signal.id + "|" + signal.type + "|L" + str.tostring(signal.layer) + "|" + str.tostring(signal.side) + "|" + str.tostring(signal.priceTicks) + "|" + str.tostring(signal.occurredAt) + "|" + str.tostring(signal.confirmedAt) + "|" + signal.ruleId + "|" + array.join(signal.dependencies, ",")

chan_signal_layer_live(ChanSignalLayer layer) =>
    string result = str.tostring(layer.count) + "," + str.tostring(layer.signals.size()) + "," + str.tostring(layer.lastOrdinal) + "," + (layer.blocked ? "1" : "0") + "," + str.tostring(layer.dropped)
    if layer.signals.size() > 0
        result := result + "," + layer.signals.last().id
    result

// chan_runtime_signature concatenates the full K/F/P/S/N/Z/R/levels history as text; its length
// grows with the retained window and blows past Pine's 40960-char string limit once a few thousand
// bars have accumulated (hit on the 2000-bar RT5.2 window: "String is too long 46310"). Fold it into
// two bounded rolling checksums instead of comparing the raw text, the same technique already used
// by chan_mv_event in build-market-validation.mjs for the frozen-market audit. This stays read-only:
// it only reads the signature string, it never writes back to engine/window/macd/runtime.
chan_live_fold(string sourceText) =>
    int a = 0
    int b = 0
    string alphabet = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_\`abcdefghijklmnopqrstuvwxyz{|}~"
    if str.length(sourceText) > 0
        for i = 0 to str.length(sourceText) - 1
            int code = str.pos(alphabet, str.substring(sourceText, i, i + 1))
            if na(code)
                runtime.error("RT5.2: unsupported audit character in runtime signature")
            a := (a * 257 + code + 1) % 1000000007
            b := (b * 263 + code + 1) % 1000000009
    str.tostring(a) + ":" + str.tostring(b)

// Everything the open bar must not touch: layer counters, morphology and the MACD prefix.
chan_signal_live_state(ChanSignalRuntime runtime, ChanRuntime engine, ChanWindow window, ChanMacd macd) =>
    chan_signal_layer_live(runtime.d1) + ";" + chan_signal_layer_live(runtime.d2) + ";" + chan_signal_layer_live(runtime.d3) + "|" + chan_live_fold(chan_runtime_signature(engine)) + "|" + chan_window_signature(window) + "|" + str.tostring(macd.times.size()) + ":" + str.tostring(macd.cumPos.size()) + ":" + str.tostring(macd.dropped)

// Which half of the signature moved, so a failure names the component instead of the whole string.
chan_signal_live_state_part(string state, int part) =>
    string[] pieces = str.split(state, "|")
    part < pieces.size() ? pieces.get(part) : "?"

chan_signal_live_state_delta(string before, string after) =>
    string result = ""
    for part = 0 to 2
        if chan_signal_live_state_part(before, part) != chan_signal_live_state_part(after, part)
            result := result + (result == "" ? "" : " ") + (part == 0 ? "信号层" : part == 1 ? "形态" : part == 2 ? "窗口" : "MACD")
    result == "" ? "未知段" : result

// id, full record and confirmation time of every retained committed signal across D1..D3.
chan_signal_live_records(ChanSignalRuntime runtime) =>
    array<string> ids = array.new<string>()
    array<string> records = array.new<string>()
    array<int> confirmed = array.new<int>()
    for signal in runtime.d1.signals
        ids.push(signal.id)
        records.push(chan_signal_record_text(signal))
        confirmed.push(signal.confirmedAt)
    for signal in runtime.d2.signals
        ids.push(signal.id)
        records.push(chan_signal_record_text(signal))
        confirmed.push(signal.confirmedAt)
    for signal in runtime.d3.signals
        ids.push(signal.id)
        records.push(chan_signal_record_text(signal))
        confirmed.push(signal.confirmedAt)
    [ids, records, confirmed]

// Candidate marks of the open bar are ephemeral labels owned by the production projection. Counting
// them is enough to see a mark appear and vanish inside the same bar, and it avoids per-id label
// lookups that throw when the projection recycles a label inside one frame.
chan_signal_candidate_counts(ChanDrawRegistry registry) =>
    [chan_draw_count(registry, "label", "D-candidate-buy"), chan_draw_count(registry, "label", "D-candidate-sell")]

// One delimited string of retained ids, so a new bar can tell which signals the close added.
chan_signal_live_id_list(ChanSignalRuntime runtime) =>
    string result = "|"
    for signal in runtime.d1.signals
        result := result + signal.id + "|"
    for signal in runtime.d2.signals
        result := result + signal.id + "|"
    for signal in runtime.d3.signals
        result := result + signal.id + "|"
    result

// Complete retained records, joined with a printable separator so the same text can be folded.
chan_signal_live_snapshot(ChanSignalRuntime runtime) =>
    [ids, records, confirmed] = chan_signal_live_records(runtime)
    string result = ""
    for record in records
        result := result + record + "~"
    result

// Count and two bounded checksums over every field of every retained signal (including dependencies).
chan_signal_live_digest(ChanSignalRuntime runtime) =>
    [ids, records, confirmed] = chan_signal_live_records(runtime)
    string result = ""
    for record in records
        result := result + record + "~"
    str.tostring(ids.size()) + ":" + chan_live_fold(result)
`;

const beforeSchedule = String.raw`
varip bool livePassed = false
varip string liveFailure = ""
// A signal candidate needs a completed center, and a center needs at least three confirmed segments.
// On a 1-minute chart 300 bars produce two segments and zero centers, so no divergence can ever be
// judged and the add/remove evidence is unreachable. 1500 bars is the smallest window that reliably
// carries several centers on BTC 1m without approaching the sample ceiling.
bool liveReady = supported and timeframe.in_seconds() == 60 and not fixedStart and initialBars >= 1500 and initialBars <= 5000 and signalsOn and showCandidates
bool liveWatch = liveReady and barstate.isrealtime and barstate.islast and timenow >= time and timenow < time_close + 60000 and not livePassed and liveFailure == ""
bool liveSubmitted = false
`;

const recorder = String.raw`

varip int liveBarTime = na
varip int liveOpenTicks = 0
varip int liveCheckedBars = 0
varip int liveClosedBars = 0
varip int liveCommittedTotal = 0
varip int liveDuplicateFound = 0
varip int livePrevTime = na
varip int livePrevTicks = 0
varip bool livePrevSubmitted = false
varip string livePrevIds = ""
varip int liveBuyMax = 0
varip int liveSellMax = 0
varip array<string> liveKnownIds = array.new<string>()
varip bool liveSawAdd = false
varip bool liveSawRemove = false
varip string liveEvidence = ""
varip string liveOpenState = ""

if liveWatch
    bool newAuditBar = na(liveBarTime) or time != liveBarTime
    if newAuditBar
        // The bar that just closed is finalised here: TradingView does not recalculate a closed bar
        // on the first tick of the next one, so the close branch has to run from the new bar.
        if not na(livePrevTime)
            liveClosedBars += 1
            if livePrevTicks >= 2
                liveCheckedBars += 1
            [ids, records, confirmed] = chan_signal_live_records(signals)
            int fresh = 0
            string freshText = ""
            for [index, id] in ids
                if not str.contains(livePrevIds, "|" + id + "|")
                    fresh += 1
                    freshText := freshText == "" ? records.get(index) : freshText + "\n" + records.get(index)
                    if not livePrevSubmitted
                        liveFailure := "未提交部件的 K 线产生了新信号"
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
                liveFailure := "层计数 " + str.tostring(layerTotal) + " 与保留记录 " + str.tostring(ids.size()) + " 不一致"
            liveCommittedTotal := ids.size()
            if fresh > 0 or livePrevTicks >= 2
                log.info("RT5.2 收盘 time=" + str.tostring(livePrevTime) + " openTicks=" + str.tostring(livePrevTicks) + " committed=" + str.tostring(liveCommittedTotal) + " fresh=" + str.tostring(fresh) + "\n" + freshText)
            if liveFailure == "" and liveSawAdd and liveSawRemove and liveCheckedBars >= 30
                livePassed := true
                log.info("RT5.2 PASS | closed bars=" + str.tostring(liveCheckedBars) + " | 候选出现与盘中消失 | 收盘无重复提交 | 证据 " + liveEvidence + " | CORE __CORE_TAG__")
                log.info("RT5.2 在线完整记录 | 起点 " + str.format_time(analysisWindow.firstInput, "yyyy-MM-dd HH:mm", "UTC") + " | 摘要 " + chan_signal_live_digest(signals) + "\n" + chan_signal_live_snapshot(signals))
        liveBarTime := time
        liveOpenTicks := 0
        liveOpenState := ""
        liveBuyMax := 0
        liveSellMax := 0
        livePrevTime := time
        livePrevTicks := 0
        livePrevSubmitted := false
        livePrevIds := chan_signal_live_id_list(signals)
    [buyCount, sellCount] = chan_signal_candidate_counts(drawings)
    string afterProjection = chan_signal_live_state(signals, engine, analysisWindow, macd)
    // Isolation invariant: inside one open bar the committed state may not move between ticks. The
    // reference is the state this same bar settled on after its last tick (window step included), so a
    // legal close-side advance on the preceding bar never trips it. On the first tick of a bar there
    // is no reference yet, and that tick is the one allowed to carry the close-side advance.
    if afterProjection != liveAfterSchedule
        liveFailure := "末根投影改动了已确认序列：" + chan_signal_live_state_delta(liveAfterSchedule, afterProjection)
    else if not barstate.isconfirmed
        if liveSubmitted
            liveFailure := "未收盘 K 线提交了部件"
        else
            if liveOpenTicks > 0 and afterProjection != liveOpenState
                liveFailure := "未收盘 K 线改动已确认序列：" + chan_signal_live_state_delta(liveOpenState, afterProjection)
            liveOpenState := afterProjection
            liveOpenTicks += 1
            if buyCount > liveBuyMax or sellCount > liveSellMax
                liveSawAdd := true
                if liveEvidence == ""
                    liveEvidence := "候选升至 " + str.tostring(buyCount) + " 买 / " + str.tostring(sellCount) + " 卖"
            if (liveBuyMax > 0 and buyCount < liveBuyMax) or (liveSellMax > 0 and sellCount < liveSellMax)
                liveSawRemove := true
                if liveEvidence == ""
                    liveEvidence := "候选降到 " + str.tostring(buyCount) + " 买 / " + str.tostring(sellCount) + " 卖"
            liveBuyMax := math.max(liveBuyMax, buyCount)
            liveSellMax := math.max(liveSellMax, sellCount)
    livePrevTicks := liveOpenTicks
    livePrevSubmitted := livePrevSubmitted or liveSubmitted
    if liveFailure != ""
        log.error("RT5.2 FAIL | time=" + str.tostring(time) + " | " + liveFailure)

var table livePanel = table.new(position.bottom_right, 1, 5)
if barstate.islast
    int liveCenters = centers.history.size() + (na(centers.center) ? 0 : 1)
    string result = liveFailure != "" ? "RT5.2 FAIL | " + liveFailure : livePassed ? "RT5.2 PASS" : liveReady ? "RT5.2 等待实时候选证据" : "RT5.2 请用 1 分钟普通 K 线、初始 1500～5000 根并打开候选信号"
    string coverage = "盘中 " + str.tostring(liveOpenTicks) + " tick · 收盘 " + str.tostring(liveCheckedBars) + "/" + str.tostring(liveClosedBars) + " · 候选出现 " + str.tostring(liveSawAdd) + " · 盘中消失 " + str.tostring(liveSawRemove) + " · 本根最高 " + str.tostring(liveBuyMax) + " 买 / " + str.tostring(liveSellMax) + " 卖"
    string committed = "已提交 " + str.tostring(liveCommittedTotal) + " · 重复 " + str.tostring(liveDuplicateFound) + " · 证据 " + (liveEvidence == "" ? "无" : liveEvidence)
    // A candidate cannot exist before a center does; surfacing the prerequisite keeps an empty
    // observation window from looking like a passing one.
    string structure = "结构 L0 " + str.tostring(normalized.count) + " · L1中枢 " + str.tostring(liveCenters) + (liveCenters == 0 ? " · 中枢未成，候选不可能出现" : " · D1/D2/D3 " + str.tostring(signals.d1.count) + "/" + str.tostring(signals.d2.count) + "/" + str.tostring(signals.d3.count))
    string snapshot = "快照 " + chan_signal_live_digest(signals) + (fixedStart ? " · 固定起点" : " · 实时") + " · 起点 " + str.format_time(analysisWindow.firstInput, "MM-dd HH:mm", "UTC")
    table.cell(livePanel, 0, 0, result, text_color = color.white, bgcolor = liveFailure != "" ? color.maroon : livePassed ? color.green : color.rgb(22, 27, 34))
    table.cell(livePanel, 0, 1, coverage, text_color = color.white, bgcolor = color.rgb(22, 27, 34))
    table.cell(livePanel, 0, 2, committed, text_color = color.white, bgcolor = color.rgb(22, 27, 34))
    table.cell(livePanel, 0, 3, structure, text_color = color.silver, bgcolor = color.rgb(22, 27, 34))
    table.cell(livePanel, 0, 4, snapshot, text_color = color.silver, bgcolor = color.rgb(22, 27, 34))

// A fixed-start reload has no liveWatch counter. Log one complete snapshot on its final realtime
// tick so the reloaded signal set can be compared field by field with the online PASS snapshot.
varip bool fixedSnapshotLogged = false
if fixedStart and barstate.islast and barstate.isrealtime and not fixedSnapshotLogged
    fixedSnapshotLogged := true
    log.info("RT5.2 固定重载快照 | 起点 " + str.format_time(analysisWindow.firstInput, "yyyy-MM-dd HH:mm", "UTC") + " | 摘要 " + chan_signal_live_digest(signals) + " | CORE __CORE_TAG__\n" + chan_signal_live_snapshot(signals))
`;

export function buildSignalLiveValidation() {
    const production = fs.readFileSync(new URL('chanlun_original.pine', root), 'utf8');
    const coreHash = digest(extractCore(production));
    let pine = production.replaceAll('\r\n', '\n');
    pine = replaceOnce(pine, 'indicator("缠论原文 · 形态研究预览", "缠论原文·预览"', 'indicator("缠论信号实时验收 RT5.2", "RT5.2"');
    // The live audit needs a window wide enough for centers to form, plus the candidate switch. The
    // candidate path is not gated by the research view, so the view stays at production default and
    // the label budget keeps room for candidates.
    pine = replaceOnce(pine, 'initialBars = input.int(5000,', 'initialBars = input.int(2000,');
    pine = replaceOnce(pine, 'bool showCandidates = input.bool(false,', 'bool showCandidates = input.bool(true,');
    pine = replaceOnce(pine, 'ChanWindowFrame windowFrame = chan_window_step(analysisWindow,', helpers + '\n' + beforeSchedule + 'ChanWindowFrame windowFrame = chan_window_step(analysisWindow,');
    pine = replaceOnce(pine, '    engine := frame.committed\n', '    liveSubmitted := frame.submitted\n    engine := frame.committed\n');
    const projection = '// ==================== Last-bar research projection ====================';
    pine = replaceOnce(pine, projection, 'string liveAfterSchedule = liveWatch ? chan_signal_live_state(signals, engine, analysisWindow, macd) : ""\n\n' + projection);
    pine += recorder.replaceAll('__CORE_TAG__', coreHash.slice(0, 8));
    if (production.includes('\r\n')) pine = pine.replaceAll('\n', '\r\n');
    assert.equal(digest(extractCore(pine)), coreHash, 'Generated indicator changed the shared core');
    const output = new URL('tmp/chanlun/signal-live-validation.pine', root);
    fs.mkdirSync(new URL('.', output), {recursive: true});
    fs.writeFileSync(output, pine);
    const manifest = {
        output: fileURLToPath(output), sha256: digest(pine), bytes: Buffer.byteLength(pine), coreHash, productionSha256: digest(production),
        scope: 'open-bar candidate add/remove, committed signal immutability, close-only single submission, next-open continuity',
        execution: 'awaiting live TradingView run'
    };
    fs.writeFileSync(new URL(output.href + '.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    console.log(JSON.stringify(buildSignalLiveValidation(), null, 2));
}
