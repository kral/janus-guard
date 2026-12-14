import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertionsIn, diffSpec, parseSpec, specMarkdown } from '../src/spec.ts';
import { assess, reportMarkdown } from '../src/report.ts';
import type { Check } from '../src/verify.ts';

const before = `import { it, describe, expect } from 'vitest';
describe('price', () => {
  it('adds VAT', () => {
    expect(price(100)).toBe(121);
  });
  // it('commented out', () => {})
  it.each([[1], [2]])('row %i', (n) => {
    expect(n).toBeTruthy();
  });
  describe("rounding", () => {
    test(\`half \${'up'}\`, () => { expect(round(0.5)).toBe(1); });
  });
  it('old name', () => { expect(a()).toBe(1); });
  it('goes away', () => { expect(b()).toBe(2); });
});
it('top level', () => { const s = "describe('not a test', () => {})"; expect(s).toBeTruthy(); });
`;
const after = before
  .replace('toBe(121)', 'toBe(115)')
  .replace("'old name'", "'new name'")
  .replace(/\n  it\('goes away'[^\n]*/, '')
  .replace("it('top level'", "it.skip('top level'")
  .replace('});\nit.skip', "  it('brand new', () => { expect(c()).toEqual([]); });\n});\nit.skip");

test('parseSpec: nesting, modifiers, comments and strings', () => {
  const s = parseSpec(before);
  assert.deepEqual(
    s.map((e) => [e.path.join(' > '), e.kind, e.modifier]),
    [
      ['price', 'describe', null],
      ['price > adds VAT', 'test', null],
      ['price > row %i', 'test', 'each'],
      ['price > rounding', 'describe', null],
      ["price > rounding > half ${'up'}", 'test', null],
      ['price > old name', 'test', null],
      ['price > goes away', 'test', null],
      ['top level', 'test', null],
    ],
  );
  assert.deepEqual(s[1].assertions, ['expect(price(100)).toBe(121);']);
});

test('diffSpec: added, removed, renamed, changed with assertions, skipped', () => {
  const d = diffSpec('price.test.ts', parseSpec(before), parseSpec(after));
  assert.deepEqual(d.added, [['price', 'brand new']]);
  assert.deepEqual(d.removed, [['price', 'goes away']]);
  assert.deepEqual(d.renamed, [{ from: ['price', 'old name'], to: ['price', 'new name'] }]);
  assert.deepEqual(d.changed, [['price', 'adds VAT']]);
  assert.deepEqual(d.assertionChanges, [{ removed: ['expect(price(100)).toBe(121);'], added: ['expect(price(100)).toBe(115);'] }]);
  assert.deepEqual(d.skipped, [['top level']]);
  const md = specMarkdown([d]);
  assert.match(md, /1 added · 1 removed · 1 renamed · 1 changed · 1 newly skipped/);
  assert.match(md, /- toBe|- expect\(price\(100\)\)\.toBe\(121\);/);
  assert.match(md, /\+ expect\(price\(100\)\)\.toBe\(115\);/);
});

test('diffSpec: new and deleted files', () => {
  assert.equal(diffSpec('a.test.ts', null, parseSpec(before)).status, 'added');
  assert.equal(diffSpec('a.test.ts', parseSpec(before), null).removed.length, 7 - 1);
});

const spec = diffSpec('price.test.ts', parseSpec(before), parseSpec(after));
const check = (kind: Check['kind'], outcome: Check['outcome'], verdict: Check['verdict']): Check => ({ kind, file: 'price.test.ts', outcome, verdict, message: '' });

test('assess: unexplained old-test failure and missing reasons', () => {
  const r = assess({ specs: [spec], checks: [check('old-tests-on-new-code', 'fail', 'error'), check('new-tests-on-old-code', 'pass', 'warning')], declarations: ['feat: price'], files: ['src/price.ts', 'price.test.ts'] });
  const levels = r.missing.map((m) => m.level);
  assert.equal(levels.filter((l) => l === 'error').length, 2); // old test fails, test skipped without reason
  assert.ok(r.missing.some((m) => /would not notice/.test(m.text)));
  assert.ok(r.missing.some((m) => /Test-Changed/.test(m.text)));
  assert.ok(r.missing.some((m) => /Test-Removed/.test(m.text)));
});

test('assess: stated reasons count, vague ones do not', () => {
  const r = assess({
    specs: [spec],
    checks: [check('old-tests-on-new-code', 'fail', 'ok')],
    declarations: ['fix\n\nTest-Changed: VAT for books lowered from 21 % to 15 % by the 2027 law\nTest-Removed: cleanup\nTest-Disabled: top level check needs a browser, tracked in #12'],
    files: ['src/price.ts', 'price.test.ts'],
  });
  assert.equal(r.reasons.changed, 'VAT for books lowered from 21 % to 15 % by the 2027 law');
  assert.equal(r.reasons.removed, null);
  assert.ok(r.missing.some((m) => /too vague/.test(m.text)));
  assert.ok(!r.missing.some((m) => m.level === 'error'));
});

test('assess: code changed without any test change', () => {
  const r = assess({ specs: [], checks: [], declarations: [], files: ['src/price.ts', 'docs/x.md'] });
  assert.ok(r.missing.some((m) => /no test did/.test(m.text)));
});

test('reportMarkdown: verdict line and table', () => {
  const md = reportMarkdown({ specs: [], checks: [check('old-tests-on-new-code', 'pass', 'ok')], declarations: [], files: [] });
  assert.match(md, /\*\*✅ nothing missing\*\*/);
  assert.match(md, /\| ✅ \| Old tests on the new code \| 1 pass · 0 fail \|/);
});

test('assertionsIn: whole multi-line statements, formatting-insensitive', () => {
  const a = assertionsIn(`expect(r.provenance).toEqual({\n  mapping: 'a@1',\n  fields: { x: 1 },\n});\nexpect(list).toEqual([\n  A,\n]);`);
  assert.deepEqual(a, ["expect(r.provenance).toEqual({ mapping: 'a@1', fields: { x: 1 } });", 'expect(list).toEqual([A]);']);
  assert.deepEqual(assertionsIn('expect(list).toEqual([A]);'), ['expect(list).toEqual([A]);']);
});
