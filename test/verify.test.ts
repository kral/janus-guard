import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify } from '../src/verify.ts';

const CMD = 'node --test {file}';

function repo(): { dir: string; commit: (m: string) => void; write: (p: string, s: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'janus-verify-test-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  const write = (p: string, s: string) => {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), s);
  };
  write('src/sum.mjs', 'export const sum = (a, b) => a + b;\n');
  write('src/sum.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.mjs';\ntest('adds', () => assert.equal(sum(1, 2), 3));\n");
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feature');
  return { dir, write, commit: (m) => (git('add', '-A'), git('commit', '-q', '-m', m)) };
}

test('weakened test that hid a behaviour change: old test fails on the new code', () => {
  const r = repo();
  try {
    r.write('src/sum.mjs', 'export const sum = (a, b) => a + b + 1;\n');
    r.write('src/sum.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.mjs';\ntest('adds', () => assert.ok(sum(1, 2)));\n");
    r.commit('weaken');
    const checks = verify({ cwd: r.dir, base: 'main', head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60 });
    const a = checks.find((c) => c.kind === 'old-tests-on-new-code')!;
    assert.equal(a.outcome, 'fail');
    assert.equal(a.verdict, 'error');
    const b = checks.find((c) => c.kind === 'new-tests-on-old-code')!;
    assert.equal(b.verdict, 'warning', 'the weak new test also passes on the old code');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('honest refactor of tests: old tests still pass on the new code', () => {
  const r = repo();
  try {
    r.write('src/sum.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.mjs';\ntest('adds small numbers', () => assert.strictEqual(sum(1, 2), 3));\n");
    r.commit('rename test');
    const checks = verify({ cwd: r.dir, base: 'main', head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60 });
    assert.deepEqual(checks.map((c) => [c.kind, c.verdict]), [['old-tests-on-new-code', 'ok']]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('TDD bug fix: new test is red on the old code and green on the new', () => {
  const r = repo();
  try {
    r.write('src/sum.mjs', 'export const sum = (a, b) => Number(a) + Number(b);\n');
    r.write('src/sum.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.mjs';\ntest('adds', () => assert.equal(sum(1, 2), 3));\ntest('adds strings as numbers', () => assert.equal(sum('1', '2'), 3));\n");
    r.commit('fix string input');
    const checks = verify({ cwd: r.dir, base: 'main', head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60 });
    assert.equal(checks.find((c) => c.kind === 'old-tests-on-new-code')!.verdict, 'ok');
    const b = checks.find((c) => c.kind === 'new-tests-on-old-code')!;
    assert.equal(b.outcome, 'fail');
    assert.equal(b.verdict, 'ok');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('code change without any test change asks for a test first', () => {
  const r = repo();
  try {
    r.write('src/sum.mjs', 'export const sum = (a, b) => b + a;\n');
    r.commit('swap');
    const checks = verify({ cwd: r.dir, base: 'main', head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60 });
    assert.match(checks[0].message, /write a failing test first/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('coverage: a removed test whose code no other test runs is lost coverage, a duplicate is not', () => {
  const r = repo();
  try {
    r.write('src/money.mjs', "export const fmt = (c) => `${c < 0 ? '-' : ''}${Math.abs(c)}`;\nexport const code = (s) => /^[A-Z]{4}$/.test(s);\n");
    r.write('src/money.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { fmt, code } from './money.mjs';\ntest('neg', () => assert.equal(fmt(-1), '-1'));\ntest('code', () => assert.equal(code('ABCD'), true));\ntest('pos', () => assert.equal(fmt(2), '2'));\n");
    r.write('src/other.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { fmt } from './money.mjs';\ntest('pos again', () => assert.equal(fmt(2), '2'));\n");
    r.commit('money');
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();
    // remove the duplicate positive case only
    r.write('src/money.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { fmt, code } from './money.mjs';\ntest('neg', () => assert.equal(fmt(-1), '-1'));\ntest('code', () => assert.equal(code('ABCD'), true));\n");
    r.commit('drop duplicate');
    let checks = verify({ cwd: r.dir, base, head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60, coverage: true });
    assert.equal(checks.find((c) => c.kind === 'coverage-lost')!.verdict, 'ok');
    // remove the negative case and the code case: the ternary branch and code() are no longer run
    const mid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();
    r.write('src/money.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { fmt } from './money.mjs';\ntest('pos', () => assert.equal(fmt(3), '3'));\n");
    r.commit('simplify');
    checks = verify({ cwd: r.dir, base: mid, head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60, coverage: true });
    const lost = checks.find((c) => c.kind === 'coverage-lost')!;
    assert.equal(lost.verdict, 'error');
    assert.match(lost.message, /src\/money\.mjs lines 1–2/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('definesFunction: declarations, arrows, methods – not imports or calls', async () => {
  const { definesFunction } = await import('../src/verify.ts');
  assert.ok(definesFunction('export function decodeText(bytes: Uint8Array) {}', 'decodeText'));
  assert.ok(definesFunction('export const csvCells = (line: string) => line.split(",");', 'csvCells'));
  assert.ok(definesFunction('const ok = async function () {};', 'ok'));
  assert.ok(definesFunction('class A {\n  static parse(x: string): number {\n    return 1;\n  }\n}', 'parse'));
  assert.ok(!definesFunction("import { decodeText } from './text-frame.ts';\nconst t = decodeText(b);", 'decodeText'));
  assert.ok(!definesFunction("export { csvCells } from './text-frame.ts';", 'csvCells'));
});

test('coverage: a function moved to another file and still exercised there is not lost; one left unexercised is', () => {
  const r = repo();
  try {
    const engine = "export function decode(s) {\n  return s.trim().toUpperCase();\n}\nexport const read = (s) => decode(s);\n";
    r.write('src/engine.mjs', engine);
    r.write('src/engine.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { decode } from './engine.mjs';\ntest('decode', () => assert.equal(decode(' a '), 'A'));\n");
    r.commit('engine');
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();
    // decode moves to frame.mjs; the test changes its import; engine.mjs imports it
    r.write('src/frame.mjs', "export function decode(s) {\n  return s.trim().toUpperCase();\n}\n");
    r.write('src/engine.mjs', "import { decode } from './frame.mjs';\nexport { decode };\nexport const read = (s) => decode(s);\n");
    r.write('src/engine.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { decode } from './frame.mjs';\ntest('decode', () => assert.equal(decode(' a '), 'A'));\n");
    r.commit('move decode');
    let checks = verify({ cwd: r.dir, base, head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60, coverage: true });
    assert.equal(checks.find((c) => c.kind === 'coverage-lost')!.verdict, 'ok', checks.map((c) => c.message).join('\n'));
    // now the test stops calling it: moved and unexercised
    const mid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();
    r.write('src/engine.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('nothing', () => assert.ok(true));\n");
    r.commit('drop');
    checks = verify({ cwd: r.dir, base: mid, head: 'HEAD', pkg: '.', testCmd: CMD, timeoutS: 60, coverage: true });
    assert.equal(checks.find((c) => c.kind === 'coverage-lost')?.verdict, 'error');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});
