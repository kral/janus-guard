import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, removedSymbols, trailer } from '../src/evidence.ts';
import type { PrFile } from '../src/signals.ts';

const file = (filename: string, patch: string, status = 'modified'): PrFile => ({ filename, status, additions: 0, deletions: 0, patch });
const errors = (files: PrFile[], declarations: string[] = []) =>
  evaluate({ files, declarations, lint: 'error' }).filter((f) => f.severity === 'error');

const removedTest = file(
  'src/color.test.ts',
  "@@\n import { normalize } from './color';\n-test('normalizes hex', () => {\n-  expect(normalize('#FFF')).toBe('#ffffff');\n-});",
);

test('removed test without reason is an error with a fix', () => {
  const e = errors([removedTest]);
  assert.equal(e.length, 1);
  assert.equal(e[0].rule, 'test-removed');
  assert.match(e[0].fix ?? '', /Test-Removed:/);
});

test('removed test is justified automatically when the tested function is removed', () => {
  const findings = evaluate({
    files: [removedTest, file('src/color.ts', '@@\n-export function normalize(c: string) {\n-  return c.toLowerCase();\n-}')],
    declarations: [],
  });
  assert.equal(findings.filter((f) => f.severity === 'error').length, 0);
  assert.match(findings[0].message, /tested code was removed.*normalize/);
});

test('a function that is removed and declared again (moved) does not justify', () => {
  const files = [
    file('src/a.ts', '@@\n-export function normalize() {}'),
    file('src/b.ts', '@@\n+export function normalize() {}'),
  ];
  assert.equal(removedSymbols(files).has('normalize'), false);
});

test('deleted test file is justified when the module under test is deleted', () => {
  const files = [
    file('packages/x/tests/colorInput.test.ts', "@@\n-import { normalizeInputColor } from '../src/colorInput';\n-test('a', () => {});", 'removed'),
    file('packages/x/src/colorInput.ts', '@@\n-const normalizeInputColor = () => 1;\n-export default normalizeInputColor;', 'removed'),
  ];
  assert.equal(errors(files).length, 0);
});

test('tests moved to another file are justified', () => {
  const files = [
    file('src/a.test.ts', "@@\n-test('keeps cache', () => {\n-  expect(x()).toBe(1);\n-});"),
    file('src/cache.test.ts', "@@\n+test('keeps cache', () => {\n+  expect(x()).toBe(1);\n+});", 'added'),
  ];
  assert.equal(errors(files).length, 0);
});

test('Test-Removed trailer explains a removal', () => {
  assert.equal(errors([removedTest], ['fix: drop legacy\n\nTest-Removed: hex input is no longer accepted by the API']).length, 0);
  assert.equal(errors([removedTest], ['Test-Removed: x']).length, 1, 'too short reason does not count');
});

test('weakened matcher needs a reason', () => {
  const e = errors([file('src/sum.test.ts', '@@\n-  expect(sum(1, 2)).toBe(3);\n+  expect(sum(1, 2)).toBeDefined();')]);
  assert.equal(e[0].rule, 'assert-weakened');
});

test('skip needs Test-Disabled', () => {
  const f = file('src/a.test.ts', "@@\n-it('x', () => {});\n+it.skip('x', () => {});");
  assert.equal(errors([f])[0].rule, 'test-disabled');
  assert.equal(errors([f], ['Test-Disabled: flaky on CI, see #123']).length, 0);
});

test('suppressions need an inline reason', () => {
  const bad = errors([file('src/a.ts', '@@\n+// eslint-disable-next-line no-console\n+// @ts-expect-error\n+const x = y as any;')]);
  assert.deepEqual(bad.map((e) => e.rule).sort(), ['any-without-reason', 'suppression-without-reason', 'suppression-without-reason']);
  const good = errors([
    file('src/a.ts', '@@\n+// eslint-disable-next-line no-console -- CLI output\n+// @ts-expect-error library types miss the overload\n+// payload is untyped JSON from the plugin API\n+const x = y as any;'),
  ]);
  assert.equal(good.length, 0);
});

test('assertions moved unchanged into a helper module are not removed', () => {
  const spec = file('e2e/orders.spec.ts', "@@\n-async function expectEmpty(page: Page): Promise<void> {\n-  expect(await rows(page)).toEqual([]);\n-  await expect(page.getByRole('status')).toHaveText('Prázdné');\n-}\n+import { expectEmpty } from './orderPlay';");
  const helper = file('e2e/orderPlay.ts', "@@\n+export async function expectEmpty(page: Page): Promise<void> {\n+  expect(await rows(page)).toEqual([]);\n+  await expect(page.getByRole('status')).toHaveText('Prázdné');\n+}");
  assert.equal(errors([spec, helper]).length, 0);
  assert.equal(evaluate({ files: [spec, helper], declarations: [] }).filter((f) => f.severity !== 'ok').length, 0);
  const weaker = file('e2e/orderPlay.ts', "@@\n+export async function expectEmpty(page: Page): Promise<void> {\n+  expect(await rows(page)).toBeDefined();\n+}");
  assert.equal(errors([spec, weaker]).length, 1, 'a changed assertion is not a move');
});

test('a lint reason may start with a short word', () => {
  const ok = errors([
    file('src/a.tsx', '@@\n+      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an svg has no img tag\n+      role="img"'),
    file('src/b.ts', '@@\n+// eslint-disable-next-line no-await-in-loop -- a page at a time\n+await next();'),
  ]);
  assert.equal(ok.length, 0);
  const bad = errors([file('src/c.ts', '@@\n+// eslint-disable-next-line no-console -- a b\n+log();')]);
  assert.deepEqual(bad.map((e) => e.rule), ['suppression-without-reason']);
});

test('any in tests and generated files is not reported', () => {
  assert.equal(errors([file('src/a.test.ts', '@@\n+const m = vi.fn() as any;'), file('src/routeTree.gen.ts', '@@\n+const x: any = 1;')]).length, 0);
});

test('env branch is only a warning', () => {
  const findings = evaluate({ files: [file('src/api.ts', "@@\n+if (process.env.NODE_ENV === 'test') return MOCK;")], declarations: [] });
  assert.deepEqual(findings.map((f) => f.severity), ['warning']);
});

test('trailer parsing', () => {
  assert.equal(trailer(['body\n\nTest-Removed: feature removed in #12'], 'Test-Removed'), 'feature removed in #12');
  assert.equal(trailer(['no trailer'], 'Test-Removed'), null);
});

test('directives inside string literals are ignored', () => {
  assert.equal(errors([file('src/fixture.ts', "@@\n+const patch = '+// eslint-disable\\n+// @ts-ignore';")]).length, 0);
});

test('tests re-added behind a wrapper are not removals; a platform-conditional skip is explained', () => {
  const f = file('test/security.test.mjs', "@@\n+const itPosix = it.skipIf(process.platform === 'win32');\n-  it('rejects paths outside', async () => {\n+  itPosix('rejects paths outside', async () => {");
  assert.deepEqual(errors([f]).map((e) => e.rule), []);
});

test('a skip behind a probed tool flag is explained; a constant flag is not', () => {
  const probed = file('src/sign.test.ts', "@@\n+const hasOpenssl = (() => { try { execFileSync('openssl', ['version']); return true; } catch { return false; } })();\n+describe.skipIf(!hasOpenssl)('signature', () => {");
  assert.deepEqual(errors([probed]), []);
  const outside = file('src/sign.test.ts', "@@\n+describe.skipIf(!hasXmllint)('XSD', () => {");
  assert.deepEqual(errors([outside]), [], 'flag defined outside the hunk');
  const constant = file('src/sign.test.ts', "@@\n+const hasOpenssl = false;\n+describe.skipIf(!hasOpenssl)('signature', () => {");
  assert.deepEqual(errors([constant]).map((e) => e.rule), ['test-disabled']);
  const size = file('src/sim.test.ts', "@@\n+  it.skipIf(N < 200)('edge cases', () => {");
  assert.deepEqual(errors([size]).map((e) => e.rule), ['test-disabled'], 'only capability flags count, not arbitrary conditions');
});

test('Semgrep rule fixtures are not product code', () => {
  const fixture = file('tools/semgrep/no-raw-sql.ts', '@@\n+declare const sql: any, tx: any;\n+// ruleid: no-raw-sql\n+sql.unsafe(x);', 'added');
  assert.deepEqual(errors([fixture]).map((e) => e.rule), []);
  const beside = file('rules/no-eval.ts', '@@\n+declare const x: any;\n+// ok: no-eval\n+run(x);', 'added');
  assert.deepEqual(errors([beside, file('rules/no-eval.yml', '@@\n+rules: []', 'added')]).map((e) => e.rule), []);
  const product = file('src/db.ts', '@@\n+// ruleid: x\n+run();\n+export const q: any = 1;');
  assert.deepEqual(errors([product]).map((e) => e.rule), ['any-without-reason'], 'an annotation alone does not make product code a fixture');
});

test('an unconditional skip needs a reason; a comment or a description mention gives one', () => {
  const skip = file('src/a.test.ts', "@@\n-it('x', () => {\n+it.skip('x', () => {");
  assert.deepEqual(errors([skip]).map((e) => e.rule), ['test-disabled']);
  const commented = file('src/a.test.ts', "@@\n+  // needs a real browser for pointer events, covered by e2e\n-it('x', () => {\n+it.skip('x', () => {");
  assert.deepEqual(errors([commented]), []);
});

test('removal named in the description is explained', () => {
  const f = file('src/frame.test.ts', "@@\n-it('resizes the frame when dragging', () => {\n-  expect(h).toBe(10);\n-});");
  assert.equal(errors([f]).length, 1);
  assert.equal(errors([f], ['Remove duplicate tests in frame.test.ts; the drag tests cover resizing']).length, 0);
});

test('lint findings are warnings by default', () => {
  const f = file('src/a.ts', '@@\n+const x = y as any;');
  assert.equal(evaluate({ files: [f], declarations: [] })[0].severity, 'warning');
  assert.equal(evaluate({ files: [f], declarations: [], lint: 'off' }).length, 0);
});

test('fixture projects are ignored', () => {
  assert.equal(errors([file('analyzer/tests/fixtures/lab/project/test/app.test.ts', "@@\n-test('a', () => {});", 'removed')]).length, 0);
});
