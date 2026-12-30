const { test, expect } = require('@playwright/test');
test('adds', () => { expect(1 + 1).toBe(2); });
test('known bug', () => { test.fail(); expect(1).toBe(2); });
