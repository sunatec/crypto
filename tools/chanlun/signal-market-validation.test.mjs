import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compareSignalMarketTraces, generateSignalMarketValidation } from './build-signal-market-validation.mjs';
import { extractSection } from './build-validation.mjs';

const root = new URL('../../', import.meta.url);
const read = name => fs.readFileSync(new URL(name, root), 'utf8');
const plan = JSON.parse(read('tests/fixtures/chanlun/market/plan.json'));
const production = read('chanlun_original.pine');
const baseDir = 'tests/fixtures/chanlun/market/baselines/BTCUSDT-60/';
const baseline = JSON.parse(read(baseDir + 'bars.json'));
const receipt = JSON.parse(read(baseDir + 'receipt.json'));
const generated = generateSignalMarketValidation(production, baseline, receipt, plan);

test('market harness includes production signal code and records every confirmed event', () => {
  assert(generated.source.includes(extractSection(production, 'SIGNALS')));
  assert(generated.source.includes(extractSection(production, 'DIVERGENCE')));
  assert(generated.source.includes('signalDigest := chan_mv_event(signalDigest, "signal", chan_mv_signal_record(event), eventLogs)'));
  assert(generated.source.indexOf('chan_macd_push(signalMacd, time, close)') < generated.source.indexOf('signals := chan_signal_part(signals, component, signalMacd)'));
});

function csv(signalHash) {
  const headers = ['time', 'open', 'high', 'low', 'close'].concat(generated.traceFields, generated.signalTraceFields);
  const values = {};
  for (let i = 0; i < generated.traceFields.length; i++) values[generated.traceFields[i]] = 0;
  for (let i = 0; i < generated.nullableFields.length; i++) values[generated.nullableFields[i]] = '';
  const bar = baseline.bars[0];
  const p = generated.parameters;
  Object.assign(values, {
    time: new Date(bar.time).toISOString(),
    open: (bar.openTicks * baseline.tickSize).toFixed(2), high: (bar.highTicks * baseline.tickSize).toFixed(2),
    low: (bar.lowTicks * baseline.tickSize).toFixed(2), close: (bar.closeTicks * baseline.tickSize).toFixed(2),
    audit_feed_code: generated.feedCode, audit_timeframe_seconds: generated.seconds, audit_tick_size: generated.tickSize,
    audit_standard: 1, audit_core_tag: generated.coreTag, audit_baseline_tag: generated.baselineTag,
    audit_requested_start: p.requestedStart, audit_sample_limit: generated.bars, audit_initial_bars: p.initialBars,
    audit_segment_pending_limit: p.segmentPendingLimit, audit_segment_work_limit: p.segmentWorkLimit,
    audit_center_sources: p.centerSources, audit_prefix: 1, audit_close_time_ms: bar.closeTime,
    audit_signal_count: 1, audit_signal_hash_a: signalHash, audit_signal_hash_b: 42,
  });
  return headers.join(',') + '\n' + headers.map(field => values[field]).join(',') + '\n';
}

test('signal comparison detects a changed event stream at the same market prefix', () => {
  assert.equal(compareSignalMarketTraces(csv(17), csv(17), baseline, generated).comparedPrefixes, 1);
  assert.throws(() => compareSignalMarketTraces(csv(17), csv(18), baseline, generated), /signal mismatch at prefix-1/);
});
