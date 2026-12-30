// Used by e2e/run.js: one spec per scenario, reported to $NR_OUT.
module.exports = {
  testDir: __dirname,
  retries: 0,
  reporter: [['../../src/playwright-reporter.js', { outputFile: `${process.env.NR_OUT}/index.html`, jsonFile: `${process.env.NR_OUT}/run.json`, title: 'e2e' }]],
  outputDir: `${process.env.NR_OUT}/results`,
};
