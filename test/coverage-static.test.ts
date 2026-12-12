import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertionsOf, coverageVerdict } from '../src/coverage-static.ts';

test('assertions are read from expect and assert lines', () => {
  const a = assertionsOf(["-  expect(formatPrice(1234)).toBe('12,34 Kč');", "-  assert.equal(isCode('AB'), false);", '-  const x = 1;']);
  assert.deepEqual(a.map((x) => [x.callee, x.expected]), [['formatPrice', "'12,34Kč'"], ['isCode', 'false']]);
});

test('verdicts', () => {
  const hit = { strength: 'strong' as const, file: 'a.test.ts', line: 3, text: '' };
  assert.equal(coverageVerdict({ strong: [hit], weak: [], assertions: 1 }).covered, 'yes');
  assert.equal(coverageVerdict({ strong: [], weak: [{ ...hit, strength: 'weak' }], assertions: 1 }).covered, 'partly');
  assert.equal(coverageVerdict({ strong: [], weak: [], assertions: 2 }).covered, 'no');
  assert.equal(coverageVerdict({ strong: [], weak: [], assertions: 0 }).covered, 'unknown');
});
