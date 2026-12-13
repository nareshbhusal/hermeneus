'use strict';
// Tiny test runner shared by all suites (no dependencies).
const tests = [];
exports.test = (name, fn) => tests.push([name, fn]);
exports.run = async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('PASS', name);
    } catch (err) {
      failed++;
      const msg = String((err && err.message) || err).split('\n').slice(0, 6).join('\n     ');
      console.log('FAIL', name, '\n     ' + msg.slice(0, 600));
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
};
