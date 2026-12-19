import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {extractCore} from './build-validation.mjs';
import {sha} from './import-market-csv.mjs';
import {buildSignalLiveValidation} from './build-signal-live-validation.mjs';

const source = fs.readFileSync(new URL('../../chanlun_original.pine', import.meta.url), 'utf8');
const manifest = buildSignalLiveValidation();
const generated = fs.readFileSync(manifest.output, 'utf8');

test('signal live script keeps the shared core and only overrides live settings', () => {
    assert.equal(extractCore(generated), extractCore(source));
    assert(generated.includes('indicator("缠论信号实时验收 RT5.2", "RT5.2"'));
    assert(generated.includes('initialBars = input.int(2000,'));
    assert(generated.includes('string viewMode = input.string("普通", "视图"'));
    assert(generated.includes('bool showCandidates = input.bool(true,'));
    // Everything else, including the signals and alerts groups, stays as production.
    assert(generated.includes('int initialBars = input.int(2000, "初始最近K线数"'));
    assert(!generated.includes('initialBars = input.int(5000,'));
    assert(!generated.includes('bool showCandidates = input.bool(false,'));
});

test('observation window is wide enough for a center to form', () => {
    // A signal candidate requires a completed center, and a center requires at least three confirmed
    // segments. 300 one-minute bars only yield two segments and zero centers, so the add/remove
    // evidence could never appear; the default window has to carry several centers.
    assert(generated.includes('initialBars >= 1500 and initialBars <= 5000'));
    assert(!generated.includes('initialBars <= 300'));
    // The panel names the structural prerequisite instead of waiting silently.
    assert(generated.includes('中枢未成，候选不可能出现'));
});

test('audit reads the production projection and never writes back', () => {
    const auditAt = generated.indexOf('varip int liveBarTime = na');
    const projectionAt = generated.indexOf('// ==================== Last-bar research projection ====================');
    assert(projectionAt > 0 && auditAt > projectionAt, 'audit must run after the last-bar projection');
    // Candidates are the ephemeral labels the production projection owns this frame.
    for (const needle of [
        'chan_signal_candidate_counts(drawings)',
        'chan_draw_count(registry, "label", "D-candidate-buy")',
        'chan_signal_live_id_list(signals)',
        '未收盘 K 线提交了部件',
        '末根投影改动了已确认序列',
        '未收盘 K 线改动已确认序列',
        '同一信号 ID 被提交两次',
        '未提交部件的 K 线产生了新信号',
        '新信号的确认时刻不是上一根收盘：',
        '候选出现',
        '盘中消失',
        'RT5.2 PASS'
    ]) assert(generated.includes(needle), needle);
    // The audit must not assign to any production state variable.
    for (const forbidden of ['signals :=', 'engine :=', 'macd :=', 'analysisWindow :=', 'drawings :='])
        assert(!generated.slice(auditAt).includes(forbidden), forbidden);
    // Signal state is read right before the projection and compared again afterwards.
    const afterAt = generated.indexOf('string liveAfterSchedule = ');
    assert(afterAt > 0 && afterAt < projectionAt, 'state snapshot must precede the projection');
    assert(generated.slice(afterAt, projectionAt).includes('chan_signal_live_state(signals, engine, analysisWindow, macd)'));
});

test('open-bar isolation compares ticks of the same bar, not the pre-window-step state', () => {
    // A close legitimately advances the window, the MACD prefix and the signal runtime, so a snapshot
    // taken before chan_window_step would fail on the first realtime close and latch liveFailure,
    // which in turn disables liveWatch and leaves the panel at 0 ticks.
    assert(!generated.includes('liveBefore'));
    const windowAt = generated.indexOf('ChanWindowFrame windowFrame = chan_window_step(analysisWindow,');
    assert(windowAt > 0, 'window step must exist');
    const scheduleAt = generated.indexOf('string liveAfterSchedule = ');
    assert(scheduleAt > windowAt, 'snapshot must be taken after the window step');
    // The per-tick reference is reset when a new bar starts and set from the settled tick state.
    const newBarAt = generated.indexOf('liveOpenState := ""');
    assert(newBarAt > windowAt, 'per-bar reference must reset with the bar');
    assert(generated.includes('if liveOpenTicks > 0 and afterProjection != liveOpenState'));
    assert(generated.includes('liveOpenState := afterProjection'));
});

test('runtime signature is folded into a bounded checksum, not compared as raw text', () => {
    // chan_runtime_signature concatenates the whole retained K/F/P/S/N/Z/R/levels history; on the
    // 2000-bar RT5.2 window it reached 46310 chars and Pine rejected it ("String is too long ...,
    // max allowed length is 40960", RE10000 on chan_signal_live_state). The live audit must fold it
    // into two bounded rolling checksums (same technique as chan_mv_event) instead of embedding the
    // raw text, so the audit's own state string stays short regardless of window size.
    assert(generated.includes('chan_live_fold(string sourceText)'));
    assert(generated.includes('chan_live_fold(chan_runtime_signature(engine))'));
    const liveStateAt = generated.indexOf('chan_signal_live_state(ChanSignalRuntime runtime, ChanRuntime engine, ChanWindow window, ChanMacd macd) =>');
    const liveStateBody = generated.slice(liveStateAt, generated.indexOf('\n\n', liveStateAt));
    assert(!liveStateBody.includes('+ chan_runtime_signature(engine) +'), 'raw signature must not be concatenated directly into the audit state string');
    // The fold itself must stay read-only: no assignment to any production state variable.
    const foldAt = generated.indexOf('chan_live_fold(string sourceText) =>');
    const foldBody = generated.slice(foldAt, generated.indexOf('\n\n', foldAt));
    for (const forbidden of ['signals :=', 'engine :=', 'macd :=', 'analysisWindow :=', 'drawings :='])
        assert(!foldBody.includes(forbidden), forbidden);
});

test('live audit helpers do not declare parameters named like a Pine namespace', () => {
    // TradingView rejects a parameter named after a namespace: the first 2000-bar build failed with
    // CE10150 `"text" cannot be used as a variable or function name` on chan_live_fold(string text).
    // Keep the audit-only code free of that class of name; production CORE is unchanged.
    // "runtime" is deliberately not in this list: ChanSignalRuntime runtime in the helper signatures
    // is part of the 300-bar build that TradingView compiled and ran, whereas "text" was rejected.
    const reserved = ['text', 'label', 'line', 'box', 'table', 'color', 'str', 'math', 'array', 'map', 'matrix', 'chart', 'syminfo', 'timeframe', 'barstate', 'alert', 'input', 'size', 'position', 'plot', 'strategy', 'ta', 'request', 'session', 'ticker', 'time', 'format', 'font'];
    const helpersAt = generated.indexOf('// RT5.2 live audit');
    const windowAt = generated.indexOf('ChanWindowFrame windowFrame = chan_window_step', helpersAt);
    const recorderAt = generated.indexOf('varip int liveBarTime = na');
    assert(helpersAt > 0 && windowAt > helpersAt && recorderAt > windowAt);
    const audit = generated.slice(helpersAt, windowAt) + generated.slice(recorderAt);
    const found = [];
    for (const line of audit.split('\n').filter(row => !row.trim().startsWith('//'))) {
        const declared = /^\s*(?:string|int|float|bool|color|string\[\]|int\[\]|Chan\w+)\s+(\w+)\s*(?:=|:=)/.exec(line);
        if (declared && reserved.includes(declared[1])) found.push(declared[1]);
        const params = /^chan_\w+\((.*)\) =>/.exec(line);
        if (params) for (const part of params[1].split(',')) {
            const name = part.trim().split(/\s+/).pop();
            if (reserved.includes(name)) found.push(name);
        }
    }
    assert.deepEqual(found, []);
});

test('live and fixed-start reload snapshots cover every signal field, including dependencies', () => {
    assert(generated.includes('str.tostring(signal.confirmedAt) + "|" + signal.ruleId + "|" + array.join(signal.dependencies, ",")'));
    assert(generated.includes('chan_signal_live_snapshot(ChanSignalRuntime runtime) =>'));
    assert(generated.includes('chan_signal_live_digest(ChanSignalRuntime runtime) =>'));
    assert(generated.includes('RT5.2 在线完整记录 | 起点 '));
    assert(generated.includes('RT5.2 固定重载快照 | 起点 '));
    assert(generated.includes('if fixedStart and barstate.islast and barstate.isrealtime and not fixedSnapshotLogged'));
    // The digest is shown in both live and fixed mode so the reload comparison is visible on the panel.
    assert(generated.includes('string snapshot = "快照 " + chan_signal_live_digest(signals) + (fixedStart ? " · 固定起点" : " · 实时")'));
});

test('signal live manifest binds generated bytes without claiming platform execution', () => {
    assert.equal(manifest.productionSha256, sha(source));
    assert.equal(manifest.coreHash, sha(extractCore(source)));
    assert.equal(manifest.sha256, sha(generated));
    assert.equal(manifest.bytes, Buffer.byteLength(generated));
    assert.equal(manifest.execution, 'awaiting live TradingView run');
    assert(fs.existsSync(manifest.output + '.json'));
});
