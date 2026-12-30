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

function run(spec) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-e2e-'));
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'test', '-c', config, spec], { env: { ...process.env, NR_OUT: out }, encoding: 'utf8' });
  const file = path.join(out, 'run.json');
  assert.ok(fs.existsSync(file), `${spec}: no report written\n${stdout}\n${stderr}`);
  return { status, tree: JSON.parse(fs.readFileSync(file, 'utf8')).tree };
}

const pass = run('pass.spec.js');
assert.equal(pass.status, 0);
assert.deepEqual(pass.tree.map((n) => n.status), ['COMPLETED', 'COMPLETED']);

const fixed = run('unexpected-pass.spec.js');
assert.equal(fixed.status, 1);
assert.deepEqual(fixed.tree.map((n) => n.status), ['FAILED']);

const broken = run('broken.spec.js');
assert.equal(broken.status, 1);
assert.ok(broken.tree.some((n) => n.status === 'FAILED' && /this spec does not load/.test(n.error)), JSON.stringify(broken.tree));

console.log('Playwright e2e: 3 scenarios passed');
