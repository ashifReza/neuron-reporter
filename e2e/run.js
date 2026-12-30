'use strict';
// Runs real Playwright Test with this reporter and checks the outcome of each
// scenario. Needs @playwright/test, but no browser:
//   npm install --no-save @playwright/test && node e2e/run.js
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const cli = require.resolve('@playwright/test/cli');
const config = path.join(__dirname, 'fixtures', 'playwright.config.js');

// Playwright takes the file name as a pattern, so no spec's name may contain another's.
function run(spec, expectedStatus) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-e2e-'));
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'test', '-c', config, spec], { env: { ...process.env, NR_OUT: out }, encoding: 'utf8' });
  const file = path.join(out, 'run.json');
  assert.ok(fs.existsSync(file), `${spec}: no report written\n${stdout}\n${stderr}`);
  const { tree } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(status, expectedStatus, `${spec}: Playwright exited ${status}\n${stdout}\n${stderr}\n${JSON.stringify(tree, null, 1)}`);
  return tree;
}

const pass = run('pass.spec.js', 0);
assert.deepEqual(pass.map((n) => n.status), ['COMPLETED', 'COMPLETED']);

const fixed = run('fixed-bug.spec.js', 1);
assert.deepEqual(fixed.map((n) => n.status), ['FAILED']);

const broken = run('broken.spec.js', 1);
assert.ok(broken.some((n) => n.status === 'FAILED' && /this spec does not load/.test(n.error)), JSON.stringify(broken));

console.log('Playwright e2e: 3 scenarios passed');
