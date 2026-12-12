import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/cli.ts';

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'janus-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
  writeFileSync(join(dir, 'src/sum.test.ts'), "import { sum } from './sum';\ntest('sum', () => {\n  expect(sum(1, 2)).toBe(3);\n});\n");
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', 'feature');
  return dir;
}

const commit = (dir: string, message: string) => {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
};

test('cli: weakened assertion in a commit fails, trailer in a later commit explains it', () => {
  const dir = repo();
  try {
    writeFileSync(join(dir, 'src/sum.test.ts'), "import { sum } from './sum';\ntest('sum', () => {\n  expect(sum(1, 2)).toBeDefined();\n});\n");
    commit(dir, 'tweak test');
    const failing = run(['check', '--base', 'main', '--head', 'HEAD', '--format', 'text'], dir);
    assert.equal(failing.code, 1);
    assert.match(failing.output, /assert-weakened/);

    writeFileSync(join(dir, 'README.md'), 'x\n');
    commit(dir, 'docs\n\nTest-Removed: sum now returns a lazy value, exact value is checked in e2e');
    const passing = run(['check', '--base', 'main', '--head', 'HEAD', '--format', 'text'], dir);
    assert.equal(passing.code, 0, passing.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: working tree mode sees uncommitted and untracked changes', () => {
  const dir = repo();
  try {
    writeFileSync(join(dir, 'src/extra.ts'), 'export const f = (x: any) => x;\n');
    const result = run(['check', '--base', 'main', '--worktree', '--format', 'json', '--lint', 'error'], dir);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.output).findings[0].rule, 'any-without-reason');
    assert.equal(run(['check', '--base', 'main', '--worktree', '--warn-only', '--lint', 'error'], dir).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: deleting a function together with its test passes', () => {
  const dir = repo();
  try {
    rmSync(join(dir, 'src/sum.ts'));
    rmSync(join(dir, 'src/sum.test.ts'));
    commit(dir, 'remove sum');
    assert.equal(run(['check', '--base', 'main', '--head', 'HEAD'], dir).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: usage errors exit 2', () => {
  assert.equal(run(['nope']).code, 2);
});
