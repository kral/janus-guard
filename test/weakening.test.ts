import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasonIsSpecific, strength, strengthLoss, weakeningSignals } from '../src/weakening.ts';
import type { PrFile } from '../src/signals.ts';

const f = (patch: string, filename = 'src/price.test.ts'): PrFile => ({ filename, status: 'modified', additions: 0, deletions: 0, patch });
const kinds = (p: string, sourceChanged = false, name?: string) => weakeningSignals(f(p, name), sourceChanged).map((s) => s.kind);

test('assertion strength classes', () => {
  assert.equal(strength("  expect(a).toBe(1);"), 3);
  assert.equal(strength("  expect(a).toContain('x');"), 2);
  assert.equal(strength('  expect(a).toBeDefined();'), 1);
  assert.equal(strength('  expect(a).toEqual(expect.anything());'), 0);
  assert.equal(strength('  expectUserToBe(u, ann);'), 3);
  assert.equal(strength('  const x = 1;'), null);
});

test('strength loss is zero for equivalent rewrites and positive for weaker ones', () => {
  assert.equal(strengthLoss(['expect(a).toBe(1)'], ['expect(a).toStrictEqual(1)']), 0);
  assert.equal(strengthLoss(['expect(a).toBe(1)'], ['expect(a).toBeTruthy()']), 1);
  assert.equal(strengthLoss(['expect(a).toBe(1)'], ['expect(a).toMatchSnapshot()']), 1);
});

test('each weakening pattern is detected', () => {
  assert.deepEqual(kinds('@@\n-  expect(sum(1, 2)).toBe(3);\n+  expect(sum(1, 2)).toBe(4);'), ['expected-value-changed']);
  assert.deepEqual(kinds('@@\n-  expect(sum(1, 2)).toBe(3);\n+  expect(sum(1, 2)).toBe(4);', true), [], 'source changed: the expectation may follow a deliberate change');
  assert.deepEqual(kinds('@@\n+  return;\n   expect(a).toBe(1);'), ['unreachable-assertion']);
  assert.deepEqual(kinds('@@\n+  try {\n+    expect(a).toBe(1);\n+  } catch {}\n-  expect(a).toBe(1);'), ['swallowed-assertion']);
  assert.deepEqual(kinds('@@\n-  await expect(p).resolves.toBe(1);\n+  expect(p).resolves.toBe(1);'), ['missing-await']);
  assert.deepEqual(kinds("@@\n+vi.mock('./price', () => ({ price: () => 1 }));"), ['mocked-module-under-test']);
  assert.deepEqual(kinds("@@\n+vi.mock('./api');"), [], 'mocking a dependency is fine');
  assert.deepEqual(kinds('@@\n it.each([\n   [1, 2],\n-  [3, 4],\n ])'), ['table-rows-removed']);
  assert.deepEqual(kinds("@@\n-it('x', async () => {\n+it('x', { retry: 3 }, async () => {"), ['retry-added']);
});

test('a bare return counts only when an assertion of the same function follows it', () => {
  const helper = [
    '@@',
    '+async function openOrSkip(): Promise<void> {',
    '+  const [action] = queryAll();',
    '+  if (action === undefined) {',
    '+    await finish();',
    '+    return;',
    '+  }',
    '+  await click(action);',
    '+}',
    '+',
    "+it('plays through', async () => {",
    '+  await openOrSkip();',
    "+  expect(screen.getByText('done')).toBeVisible();",
    '+});',
  ].join('\n');
  assert.deepEqual(kinds(helper), [], 'the return ends the helper only');
  const body = ["@@\n+it('x', async () => {", '+  if (!ready) {', '+    return;', '+  }', '+  expect(a).toBe(1);', '+});'].join('\n');
  assert.deepEqual(kinds(body), ['unreachable-assertion']);
  assert.deepEqual(kinds('@@\n+    return;\n+  }\n   await click(x);'), ['unreachable-assertion'], 'function outside the hunk: assume the worst');
});

test('a try/catch that asserts the throw is not swallowing', () => {
  assert.deepEqual(kinds('@@\n+  try {\n+    run();\n+  } catch (e) {\n+    expect(e).toBeInstanceOf(Err);\n+  }\n+  expect.assertions(1);'), []);
});

test('a catch that turns an error into a value is not swallowing', () => {
  assert.deepEqual(kinds("@@\n+    const err = await send(order()).catch((e: unknown) => e);\n+    expect(err).toBeInstanceOf(ApiError);"), []);
  assert.deepEqual(kinds('@@\n+function errorOf(b) {\n+  try {\n+    validate(b);\n+  } catch (e) {\n+    return e.message;\n+  }\n+  return "";\n+}'), []);
  assert.deepEqual(kinds('@@\n+    expect(await readdir(dir).catch(() => [])).toEqual([]);'), []);
  assert.deepEqual(kinds('@@\n+  expect(p).resolves.toBe(1).catch(() => {});'), ['swallowed-assertion'], 'catch after a matcher');
  assert.deepEqual(kinds('@@\n+  await expect(p)\n+    .resolves.toBe(1)\n+    .catch(() => {});'), ['swallowed-assertion'], 'chained on the next line');
  assert.deepEqual(kinds('@@\n+  } catch {}'), ['swallowed-assertion'], 'try outside the hunk');
  assert.deepEqual(kinds('@@\n+      void queryClient\n+        .query({ queryKey: key })\n+        .catch(noop)'), ['swallowed-assertion'], 'error thrown away');
  assert.deepEqual(kinds("@@\n+    await m.post({ action: 'x' }).catch(() => undefined);"), ['swallowed-assertion'], 'error thrown away');
});

test('a formatter rewrap keeps assertion strength', () => {
  const before = ["    expect(currentState([{ seq: 1, state: 'waiting' }, { seq: 3, state: 'done' }])).toBe('done');"];
  const after = ['    expect(', '      currentState([', "        { seq: 1, state: 'waiting' },", "        { seq: 3, state: 'done' },", '      ]),', "    ).toBe('done');"];
  assert.equal(strengthLoss(before, after), 0);
  assert.equal(strengthLoss(before, ['    expect(', '      currentState([]),', '    ).toBeDefined();']), 1, 'a rewrapped weaker matcher still counts');
  assert.equal(strengthLoss(before, ['    expect(', '      currentState([]),', '    );']), 1, 'no matcher at all');
  // an object literal left open in the hunk must not absorb the next assertion
  assert.equal(strengthLoss(['expect(f(a)).toEqual({', "expect(() => f(b)).toThrow('Role');"], ['expect(', '  f(a),', ').toEqual({', "  id: '123',", "expect(() => f(c)).toThrow('Id');", 'expect(() =>', '  f(b),', ").toThrow('Role');"]), 0);
});

test('reason quality', () => {
  for (const r of ['refactor', 'flaky', 'not needed', 'cleanup', 'fix tests']) assert.equal(reasonIsSpecific(r), false, r);
  assert.equal(reasonIsSpecific('covered by #123'), true);
  assert.equal(reasonIsSpecific('moved to `price.vat.test.ts`'), true);
  assert.equal(reasonIsSpecific('hex input is no longer accepted by the public API'), true);
});
