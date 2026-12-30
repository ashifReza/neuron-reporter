'use strict';
// Runs that must not look like passes, secrets that must not leak, and other
// bugs found by probing edge cases.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { StepReporter, render, history, createRedactor, createClassifier, mergeRuns } = require('../src');
const attachments = require('../src/attachments');
const junit = require('../src/adapters/junit');
const maestro = require('../src/adapters/maestro');
const PlaywrightReporter = require('../src/playwright-reporter');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-reporter-'));
const quiet = { console: false, history: false };
const R = '••••••';
const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'neuron-reporter.js'), ...args], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function write(files) {
  const dir = tmp();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

// ---------- JUnit ----------

test('junit: empty, cut-off and non-JUnit files fail the run', () => {
  const good = '<testsuite name="s"><testcase name="a"/></testsuite>';
  for (const [name, text, why] of [
    ['empty', '', /empty/],
    ['cut in a tag', '<testsuite name="s"><testcase name="a"/><testcase name="b"><fail', /ends before/],
    ['cut between tags', '<testsuite name="s"><testcase name="a"/>', /ends before/],
    ['cut in CDATA', '<testsuite name="s"><testcase name="a"><system-out><![CDATA[log', /ends before/],
  ]) {
    const { tree } = junit.buildTree(write({ 'bad.xml': text, 'good.xml': good }));
    const failed = tree.filter((n) => n.status === 'FAILED');
    assert.equal(failed.length, 1, name);
    assert.match(failed[0].error, why, name);
  }
  // Another tool's XML in the folder is fine, but not when it is named explicitly.
  const dir = write({ 'pom.xml': '<project/>', 'good.xml': good });
  assert.deepEqual(junit.buildTree(dir).tree.map((n) => n.status), ['COMPLETED']);
  assert.equal(junit.buildTree(path.join(dir, 'pom.xml')).tree[0].status, 'FAILED');
});

test('junit: suite-level errors and test cases directly under <testsuites> are kept', () => {
  const one = (xml) => junit.buildTree(write({ 'r.xml': xml })).tree;
  const [setup] = one('<testsuite name="db" tests="0" errors="1"><error message="boom in setup"/></testsuite>');
  assert.equal(setup.status, 'FAILED');
  assert.match(setup.error, /boom in setup/);
  assert.equal(one('<testsuites><testsuite name="db" tests="0" errors="1"/></testsuites>')[0].status, 'FAILED');
  assert.equal(one('<testsuites><testcase name="direct"><failure message="x"/></testcase></testsuites>')[0].status, 'FAILED');
});

test('junit: a pass in one job never hides a failure in another', () => {
  const xml = (inner) => `<testsuite name="s"><testcase name="login" classname="T">${inner}</testcase></testsuite>`;
  const dir = write({ 'windows/junit.xml': xml('<failure message="broken"/>'), 'zlinux/junit.xml': xml('') });
  const { tree } = junit.buildTree(dir);
  assert.deepEqual(tree.map((n) => [n.description, n.status, !!n.flaky]), [
    ['login [windows/junit]', 'FAILED', false],
    ['login [zlinux/junit]', 'COMPLETED', false],
  ]);
  assert.notEqual(tree[0].id, tree[1].id);
  const merged = junit.buildTree(dir, { mergeReruns: true }).tree;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].flaky, true);
  assert.equal(merged[0].id, 'T::login');
});

test('junit: durations with separators, and invalid character references', () => {
  const time = (t) => junit.buildTree(write({ 'r.xml': `<testsuite><testcase name="a&#x110000;" time="${t}"/></testsuite>` })).tree[0].duration;
  assert.equal(time('1.5'), 1500);
  assert.equal(time('1,234.5'), 1234500);
  assert.equal(time('1,234'), 1234000);
  assert.equal(time('0,25'), 250);
  assert.equal(time('0,123'), 123);
  assert.equal(time('1.234,5'), 1234500);
});

// ---------- CLI ----------

test('CLI: no test cases, bad flags and missing input exit 2', () => {
  const dir = write({ 'none.xml': '<testsuite name="s" tests="0"/>', 'ok.xml': '<testsuite><testcase name="a"/></testsuite>' });
  const out = path.join(dir, 'r.html');
  const none = path.join(dir, 'none.xml');
  const ok = path.join(dir, 'ok.xml');
  const empty = cli('junit', none, '-o', out);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /no test cases/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(cli('junit', none, '-o', out, '--allow-empty').status, 0);
  assert.equal(cli('junit').status, 2);
  assert.equal(cli('nonsense').status, 2);
  assert.match(cli('junit', ok, '-o', out, '--nohistory').stderr, /unknown option --nohistory/);
  assert.match(cli('junit', ok, '-o', out, '--group', 'bogus').stderr, /Unknown group/);
  assert.match(cli('junit', ok, '-o', '--no-history').stderr, /-o needs a value/);
  assert.equal(cli('junit', ok, `--out=${out}`, '--no-history').status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'history')) && fs.readdirSync(path.join(dir, 'history')).includes('ok.json'), false);
});

test('render accepts nodes with only the fields the schema requires', () => {
  const dir = write({ 'run.json': JSON.stringify([{ description: 'a', status: 'COMPLETED' }, { description: 'g', status: 'COMPLETED', children: [{ description: 'c', status: 'COMPLETED' }] }]) });
  const { tree } = mergeRuns(path.join(dir, 'run.json'));
  assert.equal(tree[1].isGroup, true);
  assert.doesNotMatch(render({ title: 't', tree }), /undefinedms/);
});

// ---------- Playwright ----------

function playwright(status, { errors = [], tests = [] } = {}) {
  const dir = tmp();
  const reporter = new PlaywrightReporter({ outputFile: path.join(dir, 'i.html'), jsonFile: path.join(dir, 'run.json'), history: false });
  reporter.onBegin({ projects: [] }, {});
  errors.forEach((e) => reporter.onError(e));
  for (const [title, outcome, results, extra = {}] of tests) {
    const t = { id: title, title, titlePath: () => ['', '', 'a.spec.js', title], outcome: () => outcome, annotations: [], ...extra };
    results.forEach((r) => reporter.onTestEnd(t, { duration: 1, steps: [], attachments: [], ...r }));
  }
  reporter.onEnd({ status, duration: 1 });
  return JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')).tree;
}

test('Playwright: errors outside tests, timeouts and interruptions fail the report', () => {
  const [load] = playwright('failed', { errors: [{ message: 'SyntaxError: bad spec' }] });
  assert.equal(load.status, 'FAILED');
  assert.match(load.error, /bad spec/);
  assert.equal(playwright('failed')[0].status, 'FAILED');
  const ok = ['fine', 'expected', [{ status: 'passed' }]];
  assert.deepEqual(playwright('timedout', { tests: [ok] }).map((n) => n.status), ['COMPLETED', 'FAILED']);
  assert.deepEqual(playwright('interrupted', { tests: [ok] }).map((n) => n.status), ['COMPLETED', 'FAILED']);
  assert.deepEqual(playwright('passed', { tests: [ok] }).map((n) => n.status), ['COMPLETED']);
  const bad = ['bad', 'unexpected', [{ status: 'failed', error: { message: 'x' } }]];
  assert.equal(playwright('failed', { tests: [bad] }).length, 1);
});

test('Playwright: a test.fail() test that passes is a failure, with or without retries', () => {
  const expected = { expectedStatus: 'failed' };
  const [once] = playwright('failed', { tests: [['bug', 'unexpected', [{ status: 'passed' }], expected]] });
  assert.equal(once.status, 'FAILED');
  assert.match(once.error, /Expected to fail/);
  const [twice] = playwright('failed', { tests: [['bug', 'unexpected', [{ status: 'passed' }, { status: 'passed' }], expected]] });
  assert.deepEqual(twice.attempts.map((a) => a.status), ['FAILED', 'FAILED']);
  const [flaky] = playwright('passed', { tests: [['bug', 'flaky', [{ status: 'passed' }, { status: 'failed', error: { message: 'x' } }], expected]] });
  assert.equal(flaky.status, 'COMPLETED');
  assert.equal(flaky.flaky, true);
});

test('Playwright: every error of a test is shown, and a step error is not lost behind passing children', () => {
  const [node] = playwright('failed', { tests: [['soft', 'unexpected', [{ status: 'failed', error: { message: 'first' }, errors: [{ message: 'first' }, { message: 'second' }] }]]] });
  assert.equal(node.error, 'first\n\nsecond');
  const [step] = PlaywrightReporter.convertSteps([{ title: 'Pay', category: 'test.step', error: { message: 'thrown late' }, steps: [{ title: 'ok', category: 'expect', steps: [] }] }], ['test.step', 'expect']);
  assert.equal(step.error, 'thrown late');
});

// ---------- redaction ----------

test('redaction hides whole values: spaces, &, escaped quotes, @ and cut-off lines', () => {
  const redact = createRedactor({ env: false });
  for (const [input, expected] of [
    ['password: "my secret phrase" ok', `password: "${R}" ok`],
    ["pwd='a b&c'", `pwd='${R}'`],
    ['{"password":"ab&cdEF123","user":"a"}', `{"password":"${R}","user":"a"}`],
    ['{"password":"a\\"bcdef","user":"a"}', `{"password":"${R}","user":"a"}`],
    ['"{\\"password\\":\\"a b\\",\\"user\\":\\"a\\"}"', `"{\\"password\\":\\"${R}\\",\\"user\\":\\"a\\"}"`],
    ['password: "cut off here', `password: "${R}`],
    ['https://u:p@ss@host/x', `https://u:${R}@host/x`],
    ['redis://:hunter22@cache:6379', `redis://:${R}@cache:6379`],
    ['Cookie: sid=abc; theme=dark', `Cookie: ${R}`],
    ['otp: 123456', `otp: ${R}`],
    ['Authorization: Bearer abcdefghij', `Authorization: Bearer ${R}`],
  ]) assert.equal(redact(input), expected, input);
  const quoted = createRedactor({ env: false, values: ['a"b"c'] });
  assert.equal(quoted(JSON.stringify({ typed: 'a"b"c' })), `{"typed":"${R}"}`);
});

test('redaction leaves ordinary test names and URLs alone', () => {
  const redact = createRedactor({ env: false });
  for (const s of ['Basic authentication works', 'Token expiration is handled', 'Enter pin: field visible', 'Bearer authentication', 'GET http://localhost:3000/a?mail=a@b.co', 'http://localhost:3000?mail=a@b.co', 'Cookie: banner is shown'.replace('Cookie:', 'Cookie')]) {
    assert.equal(redact(s), s);
  }
});

test('redaction stays fast on long input', () => {
  const redact = createRedactor({ env: false });
  const start = Date.now();
  for (const s of ['password="'.repeat(5000), `password="${'\\a'.repeat(50000)}`, 'a'.repeat(200000), 'http://a:'.repeat(5000), 'token token '.repeat(5000)]) redact(s);
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`);
});

test('the title and run name are redacted', async () => {
  assert.doesNotMatch(render({ title: 'run password=hunter22x', tree: [] }), /hunter22x/);
  const r = new StepReporter('run password=hunter22x', quiet);
  const file = r.writeJSON(path.join(tmp(), 'r.json'));
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /hunter22x/);
});

test('Maestro: typed secrets reach neither the report nor the history', () => {
  const command = (type, body, evaluated, sequenceNumber) => ({ command: { [type]: body }, metadata: { status: 'COMPLETED', duration: 1, depth: 0, sequenceNumber, evaluatedCommand: { [type]: evaluated } } });
  const dir = write({
    'login/commands.json': JSON.stringify([
      command('defineVariablesCommand', { env: { APP_PASSWORD: 'Hunter2Secret', USER: 'ann' } }, undefined, 0),
      command('inputTextCommand', { text: '${APP_PASSWORD}' }, { text: 'Hunter2Secret' }, 1),
      command('inputTextCommand', { text: '${output.otp}' }, { text: '918273' }, 2),
      command('inputTextCommand', { text: '${USER}' }, { text: 'ann' }, 3),
      command('assertConditionCommand', { label: 'Shows Hunter2Secret and 918273' }, { label: 'Shows Hunter2Secret and 918273' }, 4),
    ]),
  });
  assert.deepEqual(maestro.buildTree(path.join(dir, 'login')).tree.slice(0, 3).map((n) => n.description), ['Input text "${APP_PASSWORD}"', 'Input text "${output.otp}"', 'Input text "ann"']);
  const out = path.join(dir, 'r.html');
  assert.equal(cli('maestro', path.join(dir, 'login'), '-o', out).status, 0);
  for (const f of [out, path.join(dir, 'history', 'login.json')]) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /Hunter2Secret|918273/);
});

// ---------- triage and history ----------

test('numbers in a message are not taken for HTTP statuses', () => {
  const c = createClassifier();
  for (const [message, key] of [
    ['Expected "500" but screen shows "499"', 'mismatch'],
    ['Expected 512 items but got 511', 'mismatch'],
    ['Expected $429 but screen shows $430', 'mismatch'],
    ['expect(received).toBe(expected)\n\nExpected: 503\nReceived: 200', 'mismatch'],
    ['Expected title "Forbidden Forest" but got ""', 'mismatch'],
    ['Element not displayed after 500 ms', 'element'],
    ['Expected status 200 but got 503', 'server'],
    ['Expected 200 but the request failed with 503', 'server'],
    ['GET /api/payments → 503 Service Unavailable', 'server'],
    ['Request failed with status code 500', 'server'],
    ['HTTP/1.1 502 Bad Gateway', 'server'],
    ['POST https://x.test/pay 500', 'server'],
    ['Login failed for user ann', 'auth'],
    ['401 Unauthorized', 'auth'],
    ['Error: 429', 'rate-limit'],
    ['403', 'blocked'],
  ]) assert.equal(c(message).key, key, message);
});

test('history files: names in any script get their own file, and existing names keep theirs', () => {
  const f = (n) => path.basename(history.historyFile('h', n));
  assert.equal(f('demo store/checkout'), 'demo_store_checkout.json');
  assert.notEqual(f('登录'), f('支付'));
  assert.notEqual(f('🚀'), f('🔥'));
});

// ---------- StepReporter ----------

test('groups and steps run in parallel stay in their own group', async () => {
  const r = new StepReporter('par', quiet);
  await Promise.all([
    r.group('A', async () => { await sleep(20); await r.step('a1', () => {}); r.attachDetail('for a1'); }),
    r.group('B', async () => { await sleep(5); await r.step('b1', () => {}); await sleep(30); await r.step('b2', () => {}); }),
  ]);
  assert.deepEqual(r.root.map((g) => [g.description, g.children.map((c) => c.description)]), [['A', ['a1']], ['B', ['b1', 'b2']]]);
  assert.equal(r.root[0].children[0].detail, 'for a1');
  await Promise.all(['x', 'y'].map((n, i) => r.step(n, async () => { await sleep(10 - i * 5); r.attachDetail(n); })));
  assert.deepEqual(r.root.slice(2).map((n) => n.detail), ['x', 'y']);
});

test('attachments from an event listener go to the step that is running', async () => {
  const r = new StepReporter('listener', quiet);
  let release;
  const event = new Promise((resolve) => { release = resolve; }).then(() => r.attachLog('console', 'hi'));
  await r.group('G', () => r.step('s', async () => { release(); await event; }));
  assert.equal(r.root[0].children[0].attachments.length, 1);
});

test('screenshots: no caption, and Uint8Array data', async () => {
  const r = new StepReporter('shots', { ...quiet, screenshot: () => new Uint8Array([137, 80, 78, 71]) });
  await r.step('Open cart', () => {});
  await r.attachScreenshot();
  assert.deepEqual(r.root[0].screenshot, { dataUri: 'data:image/png;base64,iVBORw==', caption: 'Open cart' });
  assert.match(render({ title: 't', tree: [{ description: 'no caption', status: 'COMPLETED', duration: 1, isGroup: false, children: [], screenshot: { dataUri: 'data:,' } }] }), /alt="no caption"/);
});

test('one run can be written to several folders with working links', async () => {
  const dir = write({ 'v.webm': 'x' });
  const r = new StepReporter('links', quiet);
  await r.step('x', () => {});
  r.attachFile('v', path.join(dir, 'v.webm'), { embed: false });
  const link = () => r.root[0].attachments[0].path;
  r.writeReport(path.join(dir, 'a', 'r.html'));
  assert.equal(link(), '../v.webm');
  r.writeReport(path.join(dir, 'b', 'c', 'r.html'));
  assert.equal(link(), '../../v.webm');
  const json = r.writeJSON(path.join(dir, 'd', 'r.json'));
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).tree[0].attachments[0].path, '../v.webm');
  assert.equal(link(), '../../v.webm');
});

test('SVG attachments are images, and binary content may be a Uint8Array', () => {
  const dir = write({ 'i.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  const svg = attachments.fromFile('pic', path.join(dir, 'i.svg'));
  assert.match(svg.dataUri, /^data:image\/svg\+xml;base64,/);
  assert.equal(attachments.kindOf(svg), 'image');
  assert.match(attachments.fromContent('pic', '<svg/>', { contentType: 'image/svg+xml' }).dataUri, /^data:image/);
  assert.equal(attachments.fromContent('bin', new Uint8Array([1, 2]), {}).dataUri, 'data:application/octet-stream;base64,AQI=');
});

// ---------- the page ----------

test('the page is a complete HTML document and shows details of test cases with steps', () => {
  const html = render({ title: 't', tree: [{ description: 'T', status: 'COMPLETED', duration: 1, isGroup: true, detail: 'cart.spec.ts:12', children: [] }] });
  assert.match(html, /^<!DOCTYPE html>\n<html lang="en">/);
  assert.match(html, /<\/html>\s*$/);
  assert.match(html, /cart\.spec\.ts:12/);
});
