import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {extractCore} from './build-validation.mjs';
import {sha} from './import-market-csv.mjs';
import {buildSignalInjectValidation} from './build-signal-inject-validation.mjs';

const source = fs.readFileSync(new URL('../../chanlun_original.pine', import.meta.url), 'utf8');
const manifest = buildSignalInjectValidation();
const generated = fs.readFileSync(manifest.output, 'utf8');

test('signal inject script keeps the shared core and only overrides validation settings', () => {
    assert.equal(extractCore(generated), extractCore(source));
    assert(generated.includes('indicator("缠论信号注入实时验收 RT5.2", "RT5.2-INJ"'));
    assert(generated.includes('initialBars = input.int(2000,'));
    assert(generated.includes('bool showCandidates = input.bool(true,'));
    assert(!generated.includes('initialBars = input.int(5000,'));
    assert(!generated.includes('bool showCandidates = input.bool(false,'));
});

test('injection feeds only the production candidate preview path and uses a probe copy', () => {
    const blockAt = generated.indexOf('ChanSegmentPreview candidateProjection = chan_runtime_segment_preview(engine, visible, strokePreview)');
    assert(blockAt > 0);
    const block = generated.slice(blockAt, generated.indexOf('\n    if showFractals', blockAt));
    for (const needle of [
        'array<ChanComponent> candidateParts = chan_signal_preview_parts(engine.normalized, candidateProjection.events, time_close)',
        'if candidateParts.size() == 0 and injUp',
        'array<ChanComponent> injParts = chan_inject_parts(signals, time, time_close)',
        'candidateBase := signals.copy()',
        'candidateBase.levelLimit := 1',
        'candidateBase.stack.movements.blocked := true',
        'candidateBase.stack.levels.levelLimit := 1',
        'chan_signal_candidates(candidateBase, candidateParts, chan_macd_preview(macd, time, close))',
        'bool injUp = na(injPrevClose) or close >= injPrevClose',
    ]) assert(block.includes(needle), needle);
    // The injection block must not assign to production state.
    for (const forbidden of ['signals :=', 'engine :=', 'macd :=', 'analysisWindow :=', 'drawings :='])
        assert(!block.includes(forbidden), forbidden);
});

test('injected parts are continuous valid hypothetical L0 parts closing the active center', () => {
    const helperAt = generated.indexOf('chan_inject_parts(ChanSignalRuntime runtime, int nowTime, int confirmTime) =>');
    assert(helperAt > 0);
    const helper = generated.slice(helperAt, generated.indexOf('\n\n', helperAt));
    for (const needle of [
        'centers.center.lifecycle != "closed"',
        'na(centers.pendingLeave)',
        'centers.inputCount == centers.lastInput.ordinal',
        'int midTime = lastTime + math.max(1000, (nowTime - lastTime) / 2)',
        'int d1 = -centers.lastInput.direction',
        'coreHigh + 4',
        'coreLow - 4',
        'else if centers.pendingLeave.id == centers.lastInput.id and (startTicks > coreHigh or startTicks < coreLow)',
        'int d2 = -centers.lastInput.direction',
        'ChanComponent first = chan_inject_component(',
        'chan_inject_component(prefix + "2", first.id',
        'chan_inject_component(prefix + "2", centers.lastInput.id',
        'parts.push(first)',
    ]) assert(helper.includes(needle), needle);
    assert(generated.includes('ChanComponent.new(id, id, startTime, endTime, startTicks, endTicks, low, high, lowTime, highTime, startTime, endTime, analysisStart, analysisEnd, direction, confirmedAt, "RT5.2-INJECT", array.from(previousId), ordinal)'));
    // No helper may write back to committed state.
    const helpersAt = generated.indexOf('chan_signal_record_text(ChanSignal signal) =>');
    assert(helpersAt > 0 && helpersAt < helperAt);
    assert(!generated.slice(helpersAt, helperAt).includes('signals :='));
});

test('live audit observes injected candidate add and removal on real ticks without duplication', () => {
    const auditAt = generated.indexOf('varip int liveBarTime = na');
    const projectionAt = generated.indexOf('// ==================== Last-bar research projection ====================');
    assert(projectionAt > 0 && auditAt > projectionAt);
    for (const needle of [
        'chan_draw_count(drawings, "label", "D-candidate-buy")',
        'chan_draw_count(drawings, "label", "D-candidate-sell")',
        'liveSawAdd := true',
        'liveSawRemove := true',
        'if injInjected\n                    liveSawInject := true',
        'liveFailure == "" and liveSawAdd and liveSawRemove and liveSawInject and liveCheckedBars >= 30',
        'if not str.contains(livePrevIds, id + "|")',
        'livePrevIds := recordText',
        'RT5.2 PASS | closed=',
        'RT5.2 在线完整记录 | 起点 ',
        'chan_signal_live_digest(signals)',
        'chan_signal_live_records(signals)',
        'chan_signal_live_digest(ChanSignalRuntime runtime) =>',
        '未提交部件的 K 线产生了新信号：',
        '新信号的确认时刻不是上一根收盘：',
        '同一信号 ID 被提交两次',
        '层计数与保留记录不一致',
        '末根投影改动了已确认序列',
        '未收盘 K 线提交了部件',
        '未收盘 K 线改动已确认序列',
    ]) assert(generated.includes(needle), needle);
    for (const forbidden of ['signals :=', 'engine :=', 'macd :=', 'analysisWindow :=', 'drawings :='])
        assert(!generated.slice(auditAt).includes(forbidden), forbidden);
    // The state snapshot must sit after the window step and before the projection.
    const afterAt = generated.indexOf('string liveAfterSchedule = ');
    const windowAt = generated.indexOf('ChanWindowFrame windowFrame = chan_window_step(analysisWindow,');
    assert(afterAt > windowAt && afterAt < projectionAt);
    assert(generated.slice(afterAt, projectionAt).includes('chan_inj_state(signals, engine, analysisWindow, macd)'));
});

test('signal inject manifest binds generated bytes without claiming platform execution', () => {
    assert.equal(manifest.productionSha256, sha(source));
    assert.equal(manifest.coreHash, sha(extractCore(source)));
    assert.equal(manifest.sha256, sha(generated));
    assert.equal(manifest.bytes, Buffer.byteLength(generated));
    assert.equal(manifest.execution, 'awaiting live TradingView run');
    assert(fs.existsSync(manifest.output + '.json'));
});
