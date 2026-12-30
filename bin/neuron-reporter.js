#!/usr/bin/env node
'use strict';
// neuron-reporter CLI
//
//   neuron-reporter render  <run.json> [options]
//   neuron-reporter merge   <run.json | dir>... [options]      one report from parallel jobs / shards
//   neuron-reporter junit   <file.xml | dir>... [--group none|suite|class] [options]
//   neuron-reporter maestro <flow-dir | flow-name> [options]
//
// <run.json> is either an array of nodes or { name, startedAt, duration, tree }
// (what StepReporter#toJSON()/writeJSON() produce). See schema/run.schema.json.
//
// Exit codes: 0 all passed, 1 a test case failed (or --fail-on-flaky and one
// was flaky), 2 the CLI itself failed (bad arguments, unreadable input, or no
// test cases at all: a run that produced nothing must not look like a pass).

const fs = require('fs');
const path = require('path');
const { render, history, readableTime } = require('../src');
const attachments = require('../src/attachments');
const { createRedactor } = require('../src/redact');
const { mergeRuns } = require('../src/merge');

const USAGE = `Usage:
  neuron-reporter render  <run.json> [options]
  neuron-reporter merge   <run.json | dir>... [options]
  neuron-reporter junit   <file.xml | dir>... [--group none|suite|class] [options]
  neuron-reporter maestro <flow-dir | flow-name> [options]

Options:
  -o, --out FILE      where to write the report (default: <name>.html)
  --title NAME        report and history name
  --history DIR       run-history folder (default: <report dir>/history)
  --no-history        do not read or write run history
  --allow-empty       accept a run with no test cases (otherwise exit 2)
  --merge-reruns      junit: the same test in several files is one retried test
                      (default: a test case per file, e.g. one per CI job)
  --fail-on-flaky     exit 1 when a step passed only on a retry
  --no-embed          link attachment files instead of embedding them
  --redact REGEX      also hide text matching REGEX (repeatable)
  --no-redact         turn secret redaction off`;

// flag -> [args key, takes a value]
const FLAGS = {
  '-o': ['out', true],
  '--out': ['out', true],
  '--title': ['title', true],
  '--history': ['history', true],
  '--no-history': ['noHistory'],
  '--group': ['group', true],
  '--fail-on-flaky': ['failOnFlaky'],
  '--allow-empty': ['allowEmpty'],
  '--merge-reruns': ['mergeReruns'],
  '--no-embed': ['noEmbed'],
  '--redact': ['redact', true],
  '--no-redact': ['noRedact'],
  '-h': ['help'],
  '--help': ['help'],
  '-v': ['version'],
  '--version': ['version'],
};

function parseArgs(argv) {
  const args = { _: [], redact: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!/^-./.test(a)) {
      args._.push(a);
      continue;
    }
    const [, name, inline] = a.match(/^(--[^=]+)=([\s\S]*)$/) || [null, a];
    if (!Object.hasOwn(FLAGS, name)) throw new Error(`unknown option ${name} (see --help)`);
    const [key, takesValue] = FLAGS[name];
    if (!takesValue) {
      if (inline !== undefined) throw new Error(`${name} does not take a value`);
      args[key] = true;
      continue;
    }
    const value = inline !== undefined ? inline : argv[++i];
    if (value === undefined || (inline === undefined && Object.hasOwn(FLAGS, value))) throw new Error(`${name} needs a value`);
    if (key === 'redact') args.redact.push(value);
    else args[key] = value;
  }
  if (args.noHistory) args.history = false;
  return args;
}

function writeWithHistory({ name, startTime, duration, tree, labels, out, historyDir, runInfo = {}, failOnFlaky, allowEmpty, redact, shards }) {
  if (!tree.length && !allowEmpty) throw new Error('no test cases found in the input. Did the tests run? (--allow-empty accepts this)');
  let runs = null;
  if (historyDir !== false) {
    const file = history.historyFile(historyDir || path.join(path.dirname(out), 'history'), name);
    runs = history.record(file, { startTime, duration, tree, labels, redact, shards });
  }
  attachments.resolveLinks(tree, out);
  const html = render({
    title: name,
    subtitle: `Run on ${readableTime(startTime)}`,
    labels,
    tree,
    history: runs,
    redact,
    runInfo: { Suite: name, ...runInfo, Started: readableTime(startTime, true) },
  });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, html);
  const counts = { COMPLETED: 0, FAILED: 0, WARNED: 0, SKIPPED: 0 };
  for (const n of tree) counts[n.status] = (counts[n.status] || 0) + 1;
  const flaky = history.collectFlaky(tree).length;
  console.log(`📊 ${counts.COMPLETED}/${tree.length} test cases passed, ${counts.FAILED} failed, ${counts.WARNED} warned${counts.SKIPPED ? `, ${counts.SKIPPED} skipped` : ''}${flaky ? `, ${flaky} flaky` : ''}${shards > 1 ? ` (${shards} shards)` : ''} → ${out}`);
  return counts.FAILED || (failOnFlaky && flaky) ? 1 : 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(require('../package.json').version);
    return 0;
  }
  const [command, ...inputs] = args._;
  const input = inputs[0];
  if (args.help || !command) {
    console.log(USAGE);
    return 0;
  }
  if (!['render', 'merge', 'junit', 'maestro'].includes(command)) {
    console.error(`Unknown command "${command}"\n${USAGE}`);
    return 2;
  }
  if (!input) {
    console.error(`neuron-reporter ${command}: no input given\n${USAGE}`);
    return 2;
  }
  const redactor = (values = []) => (args.noRedact ? createRedactor(false) : createRedactor({ values, patterns: args.redact.map((p) => new RegExp(p, 'g')) }));
  const redact = redactor();
  const common = { historyDir: args.history, failOnFlaky: args.failOnFlaky, allowEmpty: args.allowEmpty, redact };

  if (command === 'render' || command === 'merge') {
    const run = mergeRuns(command === 'render' ? [input] : inputs);
    const name = args.title || run.name;
    return writeWithHistory({ ...common, name, startTime: run.startTime, duration: run.duration, tree: run.tree, labels: run.labels, runInfo: run.runInfo, shards: run.shards > 1 ? run.shards : undefined, out: args.out || `${name}.html` });
  }

  if (command === 'junit') {
    const junit = require('../src/adapters/junit');
    const result = junit.buildTree(inputs, { groupBy: args.group || 'none', embed: args.noEmbed ? false : 'auto', mergeReruns: args.mergeReruns });
    const name = args.title || result.name;
    const startTime = result.startedAt ? new Date(result.startedAt).getTime() : Date.now() - result.duration;
    return writeWithHistory({ ...common, name, startTime, duration: result.duration, tree: result.tree, labels: {}, runInfo: { Source: `${result.files.length} JUnit file${result.files.length === 1 ? '' : 's'}` }, out: args.out || `${name}.html` });
  }

  {
    const maestro = require('../src/adapters/maestro');
    const { tree, envVars, secrets, flowName } = maestro.buildTree(input);
    const name = args.title || flowName;
    const duration = tree.reduce((s, n) => s + (n.duration || 0), 0);
    const labels = Object.fromEntries(Object.entries(envVars).filter(([k]) => !maestro.isSecretName(k)));
    return writeWithHistory({ ...common, redact: redactor(secrets), name, startTime: Date.now() - duration, duration, tree, labels, out: args.out || `${name}.html` });
  }
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`neuron-reporter: ${error.message}`);
  process.exitCode = 2;
}
