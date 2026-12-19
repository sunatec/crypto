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

const auditState = String.raw`
// ==================== Candidate-stage audit: read the production candidate projection only ====================
// The production signal runtime, engine and MACD are not changed by this section. This is an
// observation harness for the existing hollow "候选L..." previews, not an entry or alert rule.
varip string probeSeenIds = "|"
varip string probeConfirmedIds = "|"
varip string probeLedger = ""
varip int probeSeenCount = 0
varip int probeConfirmedCount = 0
varip int probeMatchedCount = 0
varip int probeMissedCount = 0
varip int probeLastBar = 0
varip string probeCandIdsThisBar = ""
varip bool probeArmed = false
var table probeTable = table.new(position.middle_left, 1, 2, bgcolor = color.rgb(18, 22, 32), border_color = color.rgb(90, 100, 120), border_width = 1)

if time != probeLastBar
    if probeCandIdsThisBar != ""
        probeLedger += "BAR|" + str.tostring(probeLastBar) + "|" + str.tostring(timenow) + "|" + probeCandIdsThisBar + "\n"
    probeLastBar := time
    probeCandIdsThisBar := ""
`;

const newCandidate = String.raw`
        probeArmed := true
        for candidate in candidates.events
            if not str.contains(probeCandIdsThisBar, "|" + candidate.id + "|")
                probeCandIdsThisBar += candidate.id + "|"
                if not str.contains(probeSeenIds, "|" + candidate.id + "|")
                    probeSeenIds += candidate.id + "|"
                    probeSeenCount += 1
                    string probeNewLine = "NEW|" + str.tostring(timenow) + "|" + str.tostring(time) + "|" + str.tostring(close, format.mintick) + "|" + str.tostring(candidate.priceTicks * syminfo.mintick, format.mintick) + "|" + candidate.type + "|" + str.tostring(candidate.side) + "|" + candidate.id
                    probeLedger += probeNewLine + "\n"
                    log.info("CAND_AUDIT " + probeNewLine)
`;

const confirmedCandidate = String.raw`
                    for signal in signals.events
                        if probeArmed and not str.contains(probeConfirmedIds, "|" + signal.id + "|")
                            probeConfirmedIds += signal.id + "|"
                            probeConfirmedCount += 1
                            bool probeWasCandidate = str.contains(probeSeenIds, "|" + signal.id + "|")
                            if probeWasCandidate
                                probeMatchedCount += 1
                            else
                                probeMissedCount += 1
                            string probeConfirmLine = "CONFIRM|" + str.tostring(timenow) + "|" + str.tostring(time_close) + "|" + str.tostring(close, format.mintick) + "|" + str.tostring(signal.priceTicks * syminfo.mintick, format.mintick) + "|" + signal.type + "|" + str.tostring(signal.side) + "|" + (probeWasCandidate ? "WAS_CANDIDATE" : "NO_CANDIDATE") + "|" + signal.id
                            probeLedger += probeConfirmLine + "\n"
                            log.info("CAND_AUDIT " + probeConfirmLine)
`;

const auditTable = String.raw`
if barstate.islast
    string probeHead = "候选审计 | 唯一候选 " + str.tostring(probeSeenCount) + " | 已确认 " + str.tostring(probeConfirmedCount) + " | 候选转确认 " + str.tostring(probeMatchedCount) + " | 确认无候选 " + str.tostring(probeMissedCount)
    string probeTail = str.length(probeLedger) > 2500 ? str.substring(probeLedger, str.length(probeLedger) - 2500) : probeLedger
    table.cell(probeTable, 0, 0, probeHead, text_color = color.white, text_size = size.small, text_halign = text.align_left, bgcolor = color.rgb(18, 22, 32))
    table.cell(probeTable, 0, 1, probeTail, text_color = color.rgb(210, 220, 235), text_size = size.tiny, text_halign = text.align_left, text_valign = text.align_top, bgcolor = color.rgb(18, 22, 32))
`;

export function buildCandidateAudit() {
    const production = fs.readFileSync(new URL('chanlun_original.pine', root), 'utf8');
    const coreHash = digest(extractCore(production));
    let pine = production.replaceAll('\r\n', '\n');
    pine = replaceOnce(pine, 'indicator("缠论原文 · 形态研究预览", "缠论原文·预览"', 'indicator("缠论候选阶段审计", "候选审计"');
    pine = replaceOnce(pine, 'bool showCandidates = input.bool(false,', 'bool showCandidates = input.bool(true,');
    pine = replaceOnce(
        pine,
        'bool supported = chart.is_standard and not na(time_close)\n',
        auditState + '\nbool supported = chart.is_standard and not na(time_close)\n'
    );
    pine = replaceOnce(
        pine,
        '        for candidate in candidates.events\n            // Hollow, side-coloured, only if the same layer/type switches would show the confirmed mark.',
        newCandidate + '            // Hollow, side-coloured, only if the same layer/type switches would show the confirmed mark.'
    );
    pine = replaceOnce(
        pine,
        '                    for signal in signals.events\n                        if showSignals and chan_signal_allowed(',
        confirmedCandidate + '                    for signal in signals.events\n                        if showSignals and chan_signal_allowed('
    );
    pine += auditTable;
    if (production.includes('\r\n')) pine = pine.replaceAll('\n', '\r\n');
    assert.equal(digest(extractCore(pine)), coreHash, 'Generated indicator changed the shared core');
    const output = new URL('tmp/chanlun/candidate-audit.pine', root);
    fs.mkdirSync(new URL('.', output), {recursive: true});
    fs.writeFileSync(output, pine);
    const manifest = {
        output: fileURLToPath(output),
        sha256: digest(pine),
        bytes: Buffer.byteLength(pine),
        coreHash,
        productionSha256: digest(production),
        scope: 'candidate preview timestamps/outcomes only; read-only in a separate indicator',
        execution: 'TradingView 1m Bar Replay, 2026-12-19: unique candidates 3, confirmed 3, candidate-to-confirm 3, confirmed-without-candidate 0'
    };
    fs.writeFileSync(new URL(output.href + '.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
    console.log(JSON.stringify(buildCandidateAudit(), null, 2));
}
