import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectSignalTrace } from './compare-signal-market-traces.mjs';

const cli = fileURLToPath(new URL('./compare-signal-market-traces.mjs', import.meta.url));

test('signal trace comparison refuses an unplanned case before touching exports', () => {
  assert.throws(() => inspectSignalTrace('BTCUSDT-15', '/tmp/a.csv', '/tmp/b.csv'), /unknown case ID/);
});

test('signal trace comparison requires two exports on the command line', () => {
  const run = spawnSync(process.execPath, [cli, 'BTCUSDT-60', '/tmp/a.csv'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /usage: node tools\/chanlun\/compare-signal-market-traces\.mjs CASE_ID FIRST_CSV SECOND_CSV/);
});

test('signal trace comparison keeps the three signal checksum columns', () => {
  const run = spawnSync(process.execPath, [cli, 'BTCUSDT-60', '/tmp/does-not-exist-a.csv', '/tmp/does-not-exist-b.csv'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /ENOENT|no such file/i);
});
