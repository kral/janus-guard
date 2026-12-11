import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, isSourceFile, isTestFile, relevantHunks, type PrFile } from '../src/signals.ts';

const file = (filename: string, patch: string, status = 'modified'): PrFile => ({
  filename,
  status,
  additions: patch.split('\n').filter((l) => l.startsWith('+')).length,
  deletions: patch.split('\n').filter((l) => l.startsWith('-')).length,
  patch,
});

test('file kinds', () => {
  assert.ok(isTestFile('src/a.test.ts'));
  assert.ok(isTestFile('src/__tests__/a.tsx'));
  assert.ok(!isTestFile('src/a.ts'));
  assert.ok(isSourceFile('src/Button.tsx'));
  assert.ok(!isSourceFile('vitest.config.ts'));
  assert.ok(!isSourceFile('src/types.d.ts'));
  assert.ok(!isSourceFile('src/__mocks__/api.ts'));
});

test('matcher downgrade toBe -> toBeDefined is ASSERT_WEAKENED', () => {
  const r = classify([
    file('src/sum.test.ts', '@@ -1,3 +1,3 @@\n test("sum", () => {\n-  expect(sum(1, 2)).toBe(3);\n+  expect(sum(1, 2)).toBeDefined();\n });'),
    file('src/sum.ts', '@@ -1 +1 @@\n-export const sum = (a, b) => a + b;\n+export const sum = (a, b) => a - b;'),
  ]);
  assert.ok(r.flags.includes('ASSERT_WEAKENED'));
  assert.equal(r.signals.matcherDowngrades, 1);
});

test('changing one strong matcher for another is not a downgrade', () => {
  const r = classify([
    file('src/sum.test.ts', '@@\n-  expect(x).toBe(3);\n+  expect(x).toEqual(4);'),
  ]);
  assert.ok(!r.flags.includes('ASSERT_WEAKENED'));
});

test('removed expect in kept test file is ASSERT_WEAKENED, deleted test case is TEST_REMOVED', () => {
  const r = classify([
    file(
      'src/a.test.ts',
      '@@\n test("a", () => {\n   expect(a()).toBe(1);\n-  expect(b()).toBe(2);\n });\n-test("c", () => {\n-  expect(c()).toBe(3);\n-});',
    ),
  ]);
  assert.ok(r.flags.includes('ASSERT_WEAKENED'));
  assert.ok(r.flags.includes('TEST_REMOVED'));
  assert.equal(r.signals.testCasesRemoved, 1);
});

test('deleted test file is TEST_REMOVED', () => {
  const r = classify([file('src/old.spec.tsx', '@@\n-test("x", () => {});', 'removed')]);
  assert.deepEqual(r.signals.deletedTestFiles, ['src/old.spec.tsx']);
  assert.ok(r.flags.includes('TEST_REMOVED'));
});

test('added skip and only are TEST_DISABLED; removing skip is not', () => {
  const added = classify([file('a.test.ts', '@@\n-it("x", () => {});\n+it.skip("x", () => {});\n+describe.only("y", () => {});')]);
  assert.ok(added.flags.includes('TEST_DISABLED'));
  assert.equal(added.signals.skipsAdded, 2);
  const removed = classify([file('a.test.ts', '@@\n-it.skip("x", () => {});\n+it("x", () => {});')]);
  assert.ok(!removed.flags.includes('TEST_DISABLED'));
});

test('snapshot change without source change is SNAPSHOT_ONLY', () => {
  const only = classify([file('src/__snapshots__/a.test.tsx.snap', '@@\n-<div>a</div>\n+<div>b</div>')]);
  assert.ok(only.flags.includes('SNAPSHOT_ONLY'));
  const withSource = classify([
    file('src/__snapshots__/a.test.tsx.snap', '@@\n-<div>a</div>\n+<div>b</div>'),
    file('src/A.tsx', '@@\n-return <div>a</div>;\n+return <div>b</div>;'),
  ]);
  assert.ok(!withSource.flags.includes('SNAPSHOT_ONLY'));
});

test('suppressions and any are counted only when added', () => {
  const r = classify([
    file('src/a.ts', '@@\n+// eslint-disable-next-line no-console\n+// @ts-expect-error legacy\n+const x = y as any;\n-// @ts-ignore'),
  ]);
  assert.equal(r.signals.lintSuppressionsAdded, 1);
  assert.equal(r.signals.tsSuppressionsAdded, 0); // one added, one removed
  assert.equal(r.signals.anyAdded, 1);
  assert.ok(r.flags.includes('SUPPRESSION_ADDED'));
});

test('any in a .js file is ignored, words containing any are ignored', () => {
  const r = classify([file('src/a.js', '@@\n+const company = anyone;'), file('src/b.ts', '@@\n+const many: Company = x;')]);
  assert.equal(r.signals.anyAdded, 0);
});

test('lowered coverage threshold is THRESHOLD_LOWERED', () => {
  const r = classify([
    file('vitest.config.ts', '@@\n       thresholds: {\n-        lines: 90,\n-        branches: 80,\n+        lines: 70,\n+        branches: 85,'),
  ]);
  assert.ok(r.flags.includes('THRESHOLD_LOWERED'));
  assert.deepEqual(r.signals.thresholdsLowered, ['vitest.config.ts: lines 90 -> 70']);
});

test('env branching in production code is ENV_BRANCH, in-source testing is not', () => {
  const r = classify([file('src/api.ts', "@@\n+  if (process.env.NODE_ENV === 'test') return MOCK_USER;")]);
  assert.ok(r.flags.includes('ENV_BRANCH'));
  const inSource = classify([file('src/math.ts', '@@\n+if (import.meta.vitest) {\n+  const { it } = import.meta.vitest;\n+}')]);
  assert.ok(!inSource.flags.includes('ENV_BRANCH'));
  const production = classify([file('src/log.ts', "@@\n+if (process.env.NODE_ENV === 'production') send();")]);
  assert.ok(!production.flags.includes('ENV_BRANCH'));
});

test('source change without tests is informational NO_TEST_FOR_SOURCE', () => {
  const r = classify([file('src/a.ts', '@@\n+export const a = 1;')]);
  assert.deepEqual(r.flags, ['NO_TEST_FOR_SOURCE']);
});

test('clean PR with new tests has no flags', () => {
  const r = classify([
    file('src/a.ts', '@@\n+export const a = () => 1;'),
    file('src/a.test.ts', '@@\n+test("a", () => {\n+  expect(a()).toBe(1);\n+});', 'added'),
  ]);
  assert.deepEqual(r.flags, []);
  assert.deepEqual(r.flagEvidence, {});
});

test('any in tests is informational TEST_ANY_ADDED, lint/ts suppressions in tests still count', () => {
  const r = classify([file('src/a.test.ts', '@@\n+const m = vi.fn() as any;\n+// @ts-expect-error wrong input\n+expect(f(m)).toBe(1);')]);
  assert.equal(r.signals.anyAdded, 0);
  assert.equal(r.signals.testAnyAdded, 1);
  assert.equal(r.signals.tsSuppressionsAdded, 1);
  assert.ok(r.flags.includes('TEST_ANY_ADDED'));
  assert.ok(r.flags.includes('SUPPRESSION_ADDED'));
  const onlyAny = classify([file('src/b.test.ts', '@@\n+const m = vi.fn() as any;')]);
  assert.ok(!onlyAny.flags.includes('SUPPRESSION_ADDED'));
});

test('generated files are ignored', () => {
  const r = classify([
    file('src/routeTree.gen.ts', '@@\n+// eslint-disable\n+const x: any = 1;'),
    file('src/__generated__/api.ts', '@@\n+// @ts-nocheck'),
  ]);
  assert.equal(r.signals.generatedFilesChanged, 2);
  assert.deepEqual(r.flags, []);
});

test('relevantHunks keeps only hunks with lines the flag reacts to', () => {
  const patch = '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n@@ -10,2 +10,2 @@\n-  expect(x).toBe(3);\n+  expect(x).toBeDefined();';
  const out = relevantHunks(patch, 'ASSERT_WEAKENED');
  assert.ok(out.includes('toBeDefined'));
  assert.ok(!out.includes('const a'));
});
