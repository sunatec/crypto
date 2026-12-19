import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateMarketValidation } from './build-market-validation.mjs';
import { extractSection } from './build-validation.mjs';
import { parseCsv, sha } from './import-market-csv.mjs';
import { compareMarketTraces, validateMarketTrace } from './compare-market-traces.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

function replaceOnce(source, marker, value) {
  assert.equal(source.split(marker).length, 2, 'expected one marker: ' + marker);
  return source.replace(marker, value);
}

// Include every confirmed signal in the existing two-checksum stream. The
// optional Pine log retains the full record for investigating a mismatch.
const signalRecord = `
chan_mv_signal_record(ChanSignal event) =>
    event.id + "|" + event.type + "|" + str.tostring(event.layer) + "|" + str.tostring(event.side) + "|" + str.tostring(event.priceTicks) + "|" + str.tostring(event.occurredAt) + "|" + str.tostring(event.confirmedAt) + "|" + event.ruleId + "|" + array.join(event.dependencies, ",")
`;

export function generateSignalMarketValidation(production, baseline, receipt, plan) {
  const base = generateMarketValidation(production, baseline, receipt, plan);
  const macd = extractSection(production, 'SIGNALS');
  const divergence = extractSection(production, 'DIVERGENCE');
  let source = base.source;
  source = replaceOnce(source, '\ntype ChanMarketDigest\n', '\n' + macd + '\n' + divergence + '\ntype ChanMarketDigest\n');
  source = replaceOnce(source, '\nchan_mv_tick(', signalRecord + '\nchan_mv_tick(');
  source = replaceOnce(source, 'var ChanMarketDigest digest = ChanMarketDigest.new()',
    'var ChanMarketDigest digest = ChanMarketDigest.new()\nvar ChanMarketDigest signalDigest = ChanMarketDigest.new()\nvar ChanMacd signalMacd = chan_macd_new(12, 26, 9, bars)\nvar ChanSignalRuntime signals = chan_signal_runtime_new(syminfo.tickerid + "/" + timeframe.period + "/" + str.tostring(syminfo.mintick), 3)');
  source = replaceOnce(source, '        engine := frame.committed\n        observed := true', `        chan_macd_push(signalMacd, time, close)
        for component in frame.componentEvents
            signals := chan_signal_part(signals, component, signalMacd)
            for event in signals.events
                signalDigest := chan_mv_event(signalDigest, "signal", chan_mv_signal_record(event), eventLogs)
                lastSignal := event.type + "@" + str.tostring(event.priceTicks) + "@" + str.tostring(event.confirmedAt)
        if gate.state.count == 252 or gate.state.count == 504 or gate.state.count == 756 or gate.state.count == 1008
            int slot = gate.state.count == 252 ? 0 : gate.state.count == 504 ? 1 : gate.state.count == 756 ? 2 : 3
            array.set(cpSignalCount, slot, signalDigest.count)
            array.set(cpSignalA, slot, signalDigest.a)
            array.set(cpSignalB, slot, signalDigest.b)
            array.set(cpEventA, slot, digest.a)
        engine := frame.committed
        observed := true`);
  // Four fixed prefixes are enough to compare two loads from the panel alone:
  // the signal record checksum is cumulative over the whole freeze, so equal
  // values at 252/504/756/1008 mean every record before those points matched.
  source = replaceOnce(source, 'var ChanMarketDigest digest = ChanMarketDigest.new()',
    `var ChanMarketDigest digest = ChanMarketDigest.new()
var array<int> cpSignalCount = array.from(0, 0, 0, 0)
var array<int> cpSignalA = array.from(0, 0, 0, 0)
var array<int> cpSignalB = array.from(0, 0, 0, 0)
var array<int> cpEventA = array.from(0, 0, 0, 0)
var string lastSignal = "无"`);
  source = replaceOnce(source, 'var table result = table.new(position.top_right, 1, 4)', 'var table result = table.new(position.top_right, 5, 10)');
  source += `
if barstate.islast
    array<string> cpHead = array.from("前缀", "信号", "信号校验A", "信号校验B", "事件校验A")
    for [column, text] in cpHead
        table.cell(result, column, 4, text, text_color=color.white, bgcolor=color.rgb(30,36,44), text_size=size.small)
    array<int> cpPrefixes = array.from(252, 504, 756, 1008)
    for [row, prefix] in cpPrefixes
        table.cell(result, 0, 5 + row, str.tostring(prefix), text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
        table.cell(result, 1, 5 + row, str.tostring(cpSignalCount.get(row)), text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
        table.cell(result, 2, 5 + row, str.tostring(cpSignalA.get(row)), text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
        table.cell(result, 3, 5 + row, str.tostring(cpSignalB.get(row)), text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
        table.cell(result, 4, 5 + row, str.tostring(cpEventA.get(row)), text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
    table.cell(result, 0, 9, "末信号", text_color=color.white, bgcolor=color.rgb(30,36,44), text_size=size.small)
    table.merge_cells(result, 1, 9, 4, 9)
    table.cell(result, 1, 9, lastSignal, text_color=color.white, bgcolor=color.rgb(22,27,34), text_size=size.small)
plot(observed ? signalDigest.count : na, "audit_signal_count", display=display.data_window)
plot(observed ? signalDigest.a : na, "audit_signal_hash_a", display=display.data_window)
plot(observed ? signalDigest.b : na, "audit_signal_hash_b", display=display.data_window)
`;
  return Object.assign({}, base, { source, sha256: sha(source), bytes: Buffer.byteLength(source), signalSectionSha256: sha(macd), divergenceSha256: sha(divergence),
    signalTraceFields: ['audit_signal_count', 'audit_signal_hash_a', 'audit_signal_hash_b'],
    scope: 'Frozen OHLC and signal-event checksums; optional logs include each event record.' });
}

export function compareSignalMarketTraces(leftCsv, rightCsv, baseline, manifest) {
  const left = validateMarketTrace(leftCsv, baseline, manifest);
  const right = validateMarketTrace(rightCsv, baseline, manifest);
  const comparison = compareMarketTraces(left, right);
  const fields = ['audit_signal_count', 'audit_signal_hash_a', 'audit_signal_hash_b'];
  function readSignals(csv) {
    const parsed = parseCsv(csv);
    const prefix = parsed.headers.indexOf('audit_prefix');
    const indexes = fields.map(field => parsed.headers.indexOf(field));
    assert(indexes.every(index => index >= 0), 'missing signal trace column');
    const result = [];
    for (let i = 0; i < parsed.rows.length; i++) {
      const row = parsed.rows[i];
      if (!row[prefix].trim() || /^na$/i.test(row[prefix].trim())) continue;
      result.push(indexes.map(index => {
        const value = row[index].trim();
        assert(/^\d+$/.test(value), 'invalid signal trace value');
        return Number(value);
      }));
    }
    return result;
  }
  const a = readSignals(leftCsv);
  const b = readSignals(rightCsv);
  for (let i = 0; i < comparison.comparedPrefixes; i++) {
    assert.deepEqual(a[i], b[i], 'signal mismatch at prefix-' + (i + 1));
  }
  return Object.assign({}, comparison, { signalFields: fields, scope: 'Matched numeric event checksums; inspect Pine logs for full signal records.' });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const market = path.join(root, 'tests/fixtures/chanlun/market');
  const plan = JSON.parse(fs.readFileSync(path.join(market, 'plan.json'), 'utf8'));
  const production = fs.readFileSync(path.join(root, 'chanlun_original.pine'), 'utf8');
  const output = path.resolve(process.argv[2] || '/tmp/chanlun-signal-market-validation');
  fs.mkdirSync(output, { recursive: true });
  for (let i = 0; i < plan.cases.length; i++) {
    const item = plan.cases[i];
    const directory = path.join(market, 'baselines', item.id);
    const baseline = JSON.parse(fs.readFileSync(path.join(directory, 'bars.json'), 'utf8'));
    const receipt = JSON.parse(fs.readFileSync(path.join(directory, 'receipt.json'), 'utf8'));
    const result = generateSignalMarketValidation(production, baseline, receipt, plan);
    const target = path.join(output, item.id.toLowerCase() + '.pine');
    fs.writeFileSync(target, result.source);
    const metadata = Object.assign({}, result);
    delete metadata.source;
    fs.writeFileSync(target + '.json', JSON.stringify(metadata, null, 2) + '\n');
    console.log(item.id + ' ' + result.sha256 + ' ' + target);
  }
}
