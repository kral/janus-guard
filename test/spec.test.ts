import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertionsIn, diffSpec, direction, parseSpec, specMarkdown } from '../src/spec.ts';
import { assess, report, reportMarkdown } from '../src/report.ts';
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
  assert.deepEqual(d.assertionChanges, [{ removed: ['expect(price(100)).toBe(121);'], added: ['expect(price(100)).toBe(115);'], direction: 'value' }]);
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

test('direction: softened, tightened, value, setup', () => {
  assert.equal(direction(['expect(a).toEqual({ x: 1 });'], ['expect(a).toBeDefined();']), 'softened');
  assert.equal(direction(['expect(a).toBeDefined();'], ['expect(a).toEqual({ x: 1 });']), 'tightened');
  assert.equal(direction([], ['expect(b).toBe(2);']), 'tightened');
  assert.equal(direction(['expect(a).toBe(1);'], ['expect(a).toBe(2);']), 'value');
  assert.equal(direction([], []), 'setup');
});

test('lint: only touched tests, generic titles, duplicates, no assertion, rejection not checked', () => {
  const old = `it('legacy works', () => {});\n`;
  const neu = `${old}it('funguje', () => { expect(x).toBe(1); });
describe('dávka', () => {
  it('odmítne doklad bez IČP', () => { expect(check(d).ok).toBe(true); });
  it('spočítá body za výkon', () => { run(); });
  it('spočítá body za výkon', () => { expect(body(v)).toBe(30); });
  it('odmítne prázdný doklad', () => { expect(() => validate({})).toThrow(); });
});`;
  const d = diffSpec('d.test.ts', parseSpec(old), parseSpec(neu));
  const found = d.lint.map((f) => `${f.path.join(' > ')}: ${f.rule}`);
  assert.deepEqual(found.sort(), [
    'dávka > odmítne doklad bez IČP: title-says-rejects',
    'dávka > spočítá body za výkon: duplicate-title',
    'dávka > spočítá body za výkon: duplicate-title',
    'dávka > spočítá body za výkon: no-assertion',
    'funguje: generic-title',
  ].sort());
  assert.ok(!found.some((f) => f.startsWith('legacy')), 'untouched older test is not linted');
  assert.match(specMarkdown([d]), /🔎 `funguje`: title does not say/);
});

test('report: softened change without Test-Changed is an error, lint findings are warnings', () => {
  const old = `it('vrátí cenu s DPH', () => { expect(price(100)).toEqual({ net: 100, vat: 21 }); });\n`;
  const neu = `it('vrátí cenu s DPH', () => { expect(price(100)).toBeDefined(); });\nit('funguje', () => { expect(1).toBe(1); });\n`;
  const specs = [diffSpec('p.test.ts', parseSpec(old), parseSpec(neu))];
  const r = report({ specs, checks: [], declarations: [], files: ['src/p.ts', 'p.test.ts'] });
  assert.equal(r.errors, 1);
  assert.match(r.markdown, /🔻 1 softened/);
  assert.match(r.markdown, /assertions softened/);
  assert.match(r.markdown, /title does not say/);
  const ok = report({ specs, checks: [], declarations: ['Test-Changed: p.test.ts – cena s DPH – výpočet se přesunul do modulu vat, tady jen kontrola volání'], files: [] });
  assert.equal(ok.errors, 0);
});

test('lint: weak new tests – tautology, mock only, snapshot only, swallowed, conditional', () => {
  const neu = `describe('výpočet', () => {
  it('vrátí součet', () => { expect(1).toBe(1); });
  it('zavolá uložení', () => { run(); expect(save).toHaveBeenCalled(); expect(log).toHaveBeenCalledWith('ok'); });
  it('vykreslí kartu', () => { expect(render(c)).toMatchSnapshot(); });
  it('odmítne zápis bez autora', () => {
    try { write({}); expect(true).toBe(false); } catch (e) { console.log(e); }
  });
  it('přepočte body', () => {
    const r = calc(v);
    if (r.ok) { expect(r.points).toBe(30); }
  });
  it('vrátí body za výkon 09543', () => { expect(points('09543')).toBe(30); });
});`;
  const d = diffSpec('w.test.ts', parseSpec(''), parseSpec(neu));
  const rules = (t: string) => d.lint.filter((f) => f.path[1] === t).map((f) => f.rule).sort();
  assert.deepEqual(rules('vrátí součet'), ['tautology']);
  assert.deepEqual(rules('zavolá uložení'), ['mock-only']);
  assert.deepEqual(rules('vykreslí kartu'), ['snapshot-only']);
  assert.deepEqual(rules('odmítne zápis bez autora'), ['swallowed']);
  assert.deepEqual(rules('přepočte body'), ['conditional']);
  assert.deepEqual(rules('vrátí body za výkon 09543'), []);
});

test('report: test configuration change is flagged with its diff', async () => {
  const { TEST_CONFIG } = await import('../src/report.ts');
  for (const f of ['vitest.config.ts', 'apps/web/vitest.workspace.ts', 'jest.config.js', 'playwright.config.ts', 'stryker.config.json', 'test/setup.ts', 'vitest.setup.ts'])
    assert.ok(TEST_CONFIG.test(f), f);
  for (const f of ['src/config.ts', 'vite-env.d.ts', 'src/setup-wizard.tsx']) assert.ok(!TEST_CONFIG.test(f), f);
  const md = reportMarkdown({ specs: [], checks: [], declarations: [], files: ['vitest.config.ts'], configChanges: [{ file: 'vitest.config.ts', lines: ["-    include: ['**/*.test.ts'],", "+    include: ['src/**/*.test.ts'],"] }] });
  assert.match(md, /⚠️ \| Test configuration \| 1 file\(s\) changed/);
  assert.match(md, /```diff\n-    include/);
});

test('report: mutation score of changed files and survivors on changed lines', async () => {
  const { mutationOf } = await import('../src/report.ts');
  const mk = (status: string, line: number, mutatorName = 'EqualityOperator', replacement = 'a !== b') => ({ status, mutatorName, replacement, location: { start: { line } } });
  const mutation = mutationOf(
    { files: { 'src/p.ts': { mutants: [mk('Killed', 3), mk('Survived', 10), mk('Survived', 40), mk('NoCoverage', 11, 'BlockStatement', '{}')] }, 'src/other.ts': { mutants: [mk('Survived', 1)] } } },
    new Map([['src/p.ts', new Set([10, 11, 12])]]),
    60,
  );
  assert.deepEqual(mutation.files.map((f) => [f.file, f.score, f.survivedOnChanged.map((m) => m.line)]), [['src/p.ts', 25, [10, 11]]]);
  const r = report({ specs: [], checks: [], declarations: [], files: ['src/p.ts', 'src/p.test.ts'], mutation });
  assert.equal(r.errors, 1);
  assert.match(r.markdown, /❌ \| Mutation testing of changed code \| p\.ts 25 % \(min 60 %\) · 2 survived on changed lines/);
  assert.match(r.markdown, /`src\/p\.ts:10` – EqualityOperator `a !== b` survives/);
});
