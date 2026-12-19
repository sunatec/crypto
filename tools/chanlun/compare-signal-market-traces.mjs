import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSignalMarketTraces } from './build-signal-market-validation.mjs';
import { sha } from './import-market-csv.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// The signal manifest binds the generated Pine file, the frozen OHLC receipt and
// the full trace column list, so a comparison cannot silently drop the signal
// columns or run against a different script revision.
export function inspectSignalTrace(caseId, firstPath, secondPath) {
  const market = path.join(root, 'tests/fixtures/chanlun/market');
  const plan = JSON.parse(fs.readFileSync(path.join(market, 'plan.json'), 'utf8'));
  assert(plan.cases.some(entry => entry.id === caseId), 'unknown case ID');
  const directory = path.join(market, 'baselines', caseId);
  const raw = fs.readFileSync(path.join(directory, 'bars.json'));
  const receipt = JSON.parse(fs.readFileSync(path.join(directory, 'receipt.json'), 'utf8'));
  assert.equal(sha(raw), receipt.canonicalSha256, 'baseline corrupted');
  const baseline = JSON.parse(raw);
  const manifestPath = path.join(root, 'tmp/chanlun/signal-market-validation', caseId.toLowerCase() + '.pine.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.caseId, caseId, 'signal manifest case mismatch');
  assert.deepEqual(manifest.signalTraceFields, ['audit_signal_count', 'audit_signal_hash_a', 'audit_signal_hash_b'], 'unsupported signal trace columns');
  const leftCsv = fs.readFileSync(firstPath, 'utf8');
  const rightCsv = fs.readFileSync(secondPath, 'utf8');
  const report = compareSignalMarketTraces(leftCsv, rightCsv, baseline, manifest);
  return Object.assign({}, report, {
    scriptSha256: manifest.sha256,
    scriptPath: 'tmp/chanlun/signal-market-validation/' + caseId.toLowerCase() + '.pine',
    firstPath: path.resolve(firstPath),
    secondPath: path.resolve(secondPath),
    firstRawCsvSha256: sha(leftCsv),
    secondRawCsvSha256: sha(rightCsv),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.argv.length, 5, 'usage: node tools/chanlun/compare-signal-market-traces.mjs CASE_ID FIRST_CSV SECOND_CSV');
    const report = inspectSignalTrace(process.argv[2], process.argv[3], process.argv[4]);
    const outputDirectory = path.join(root, 'tmp/chanlun/signal-market-validation');
    const output = path.join(outputDirectory, process.argv[2].toLowerCase() + '-compare-' + sha(JSON.stringify(report)).slice(0, 16) + '.json');
    fs.writeFileSync(output, JSON.stringify(Object.assign({}, report, { output }), null, 2) + '\n');
    console.log(JSON.stringify(Object.assign({}, report, { output }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
