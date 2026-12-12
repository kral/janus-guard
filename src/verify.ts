// Behavioural verification of a change, by running tests across versions (no judgement from the diff):
//
//   A. old tests on new code – the base version of every test file the change modified or deleted is run
//      against the new code. Passing means the removal or weakening hid nothing; failing means the old test
//      would have caught a behaviour change, which the change must justify.
//   B. new tests on old code – when product code changed, the new version of every added or modified test
//      file is run against the old code. Failing ("red") means the tests pin the change, as in TDD;
//      passing means they would not notice if the change were reverted.
//
//   janus-guard verify --base <ref> [--head <ref>] [--package <dir>] [--test-cmd "<cmd with {file}>"]
//                      [--timeout <s>] [--format text|json] [--strict]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { trailer, TRAILERS } from './evidence.ts';
import { changedFiles, commitMessages, mergeBase, pullRequestBody } from './gitdiff.ts';
import { isSourceFile, isTestFile } from './signals.ts';

export type Outcome = 'pass' | 'fail' | 'cannot-load' | 'timeout';
export interface Check {
  kind: 'old-tests-on-new-code' | 'new-tests-on-old-code';
  file: string;
  outcome: Outcome;
  verdict: 'ok' | 'warning' | 'error';
  message: string;
  output?: string;
}

const CANNOT_LOAD = /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to (load|resolve)|does not provide an export named|is not exported|No test files? found|SyntaxError: The requested module/i;

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function worktree(root: string, ref: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'janus-verify-'));
  git(root, ['worktree', 'add', '--detach', '--quiet', dir, ref]);
  return dir;
}

/** Reuse installed dependencies of the current checkout (a prototype shortcut: assumes compatible lockfiles). */
function linkModules(root: string, dir: string, pkgDir: string): void {
  for (const p of new Set([pkgDir, '.'])) {
    const from = join(root, p, 'node_modules');
    const to = join(dir, p, 'node_modules');
    if (existsSync(from) && !existsSync(to) && existsSync(join(dir, p))) symlinkSync(from, to, 'dir');
  }
}

/** Directory of the package that owns a file: the given one, or with "auto" the nearest folder with a package.json. */
function packageOf(root: string, file: string, pkg: string): string {
  if (pkg !== 'auto') return pkg;
  let d = dirname(file);
  while (d !== '.' && d !== '/' && d !== '') {
    if (existsSync(join(root, d, 'package.json'))) return d;
    d = dirname(d);
  }
  return '.';
}

function run(cmd: string, file: string, cwd: string, timeoutS: number): { outcome: Outcome; output: string } {
  const r = spawnSync('sh', ['-c', cmd.replaceAll('{file}', JSON.stringify(file))], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutS * 1000,
    // NODE_TEST_CONTEXT would make a nested `node --test` report to our own test runner instead of exiting non-zero
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), CI: 'true', FORCE_COLOR: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.error && /ETIMEDOUT/.test(String(r.error))) return { outcome: 'timeout', output };
  if (r.status === 0) return { outcome: 'pass', output };
  return { outcome: CANNOT_LOAD.test(output) ? 'cannot-load' : 'fail', output };
}

const tail = (s: string) => s.split('\n').filter((l) => /not ok|✗|×|FAIL|Error|expected|received|AssertionError/i.test(l)).slice(0, 12).join('\n');

export interface VerifyOptions {
  cwd: string;
  base: string;
  head: string;
  pkg: string;
  testCmd: string;
  timeoutS: number;
  declarations?: string[];
}

export function verify(o: VerifyOptions): Check[] {
  const root = git(o.cwd, ['rev-parse', '--show-toplevel']).trim();
  const baseSha = mergeBase({ cwd: root, base: o.base, head: o.head });
  const files = changedFiles({ cwd: root, base: o.base, head: o.head });
  const inPkg = (p: string) => o.pkg === '.' || o.pkg === 'auto' || p.startsWith(`${o.pkg.replace(/\/$/, '')}/`);
  const tests = files.filter((f) => isTestFile(f.filename) && inPkg(f.filename));
  const sourceChanged = files.some((f) => isSourceFile(f.filename) && !isTestFile(f.filename) && inPkg(f.filename));
  const declarations = o.declarations ?? [...commitMessages({ cwd: root, base: o.base, head: o.head })];
  const reason = trailer(declarations, TRAILERS.testRemoved);
  const checks: Check[] = [];
  const pkgOf = (p: string) => packageOf(root, p, o.pkg);
  const unusable = new Set<string>();

  // sanity: the merged version of each test must pass at head, otherwise this environment cannot judge it
  const sanity = tests.filter((f) => f.status !== 'removed');
  if (sanity.length) {
    const dir = worktree(root, o.head);
    try {
      for (const f of sanity) {
        const pkg = pkgOf(f.filename);
        linkModules(root, dir, pkg);
        const r = run(o.testCmd, relative(pkg, f.filename), join(dir, pkg), o.timeoutS);
        if (r.outcome !== 'pass') {
          unusable.add(f.filename);
          checks.push({ kind: 'old-tests-on-new-code', file: f.filename, outcome: r.outcome, verdict: 'warning', message: 'skipped: the merged test does not pass in this environment', output: tail(r.output) });
        }
      }
    } finally {
      git(root, ['worktree', 'remove', '--force', dir]);
    }
  }

  // A. old tests on new code
  const oldTests = tests.filter((f) => (f.status === 'modified' || f.status === 'removed' || f.status === 'renamed') && !unusable.has(f.filename));
  if (oldTests.length) {
    const dir = worktree(root, o.head);
    try {
      for (const f of oldTests) {
        const pkg = pkgOf(f.filename);
        linkModules(root, dir, pkg);
        const oldPath = f.previous_filename ?? f.filename;
        const content = git(root, ['show', `${baseSha}:${oldPath}`]);
        const target = join(dir, f.filename);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
        const r = run(o.testCmd, relative(pkg, f.filename), join(dir, pkg), o.timeoutS);
        const base = { kind: 'old-tests-on-new-code' as const, file: f.filename, outcome: r.outcome };
        if (r.outcome === 'pass') checks.push({ ...base, verdict: 'ok', message: 'the previous version of this test file still passes on the new code: nothing it checked was lost' });
        else if (r.outcome === 'cannot-load') checks.push({ ...base, verdict: 'ok', message: 'the previous test cannot load against the new code: the code it tested is gone' });
        else if (r.outcome === 'timeout') checks.push({ ...base, verdict: 'warning', message: `the previous test did not finish within ${o.timeoutS} s` });
        else
          checks.push({
            ...base,
            verdict: reason ? 'warning' : 'error',
            message: `the previous version of this test fails on the new code: the change alters behaviour that the old test pinned${reason ? ` (reason given: "${reason}")` : '; confirm it is intended with "Test-Removed: <reason>" or restore the behaviour'}`,
            output: tail(r.output),
          });
      }
    } finally {
      git(root, ['worktree', 'remove', '--force', dir]);
    }
  }

  // B. new tests on old code
  const newTests = tests.filter((f) => f.status !== 'removed' && !unusable.has(f.filename));
  if (sourceChanged && newTests.length) {
    const dir = worktree(root, baseSha);
    try {
      for (const f of newTests) {
        const pkg = pkgOf(f.filename);
        linkModules(root, dir, pkg);
        const content = git(root, ['show', `${o.head}:${f.filename}`]);
        const target = join(dir, f.filename);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
        const r = run(o.testCmd, relative(pkg, f.filename), join(dir, pkg), o.timeoutS);
        const base = { kind: 'new-tests-on-old-code' as const, file: f.filename, outcome: r.outcome };
        if (r.outcome === 'fail' || r.outcome === 'cannot-load') checks.push({ ...base, verdict: 'ok', message: 'red on the old code, green on the new: the tests pin the change' });
        else if (r.outcome === 'timeout') checks.push({ ...base, verdict: 'warning', message: `did not finish on the old code within ${o.timeoutS} s` });
        else checks.push({ ...base, verdict: 'warning', message: 'the new tests also pass on the old code: they would not notice if the change were reverted' });
      }
    } finally {
      git(root, ['worktree', 'remove', '--force', dir]);
    }
  } else if (sourceChanged && !tests.length) {
    checks.push({ kind: 'new-tests-on-old-code', file: '(none)', outcome: 'pass', verdict: 'warning', message: 'product code changed but no test file changed: write a failing test first, then the change' });
  }
  return checks;
}

// ---- CLI

function arg(argv: string[], name: string, fallback: string): string {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

export function runVerify(argv: string[], cwd = process.cwd()): { code: number; output: string } {
  const opts: VerifyOptions = {
    cwd,
    base: arg(argv, '--base', 'origin/main'),
    head: arg(argv, '--head', 'HEAD'),
    pkg: arg(argv, '--package', '.'),
    testCmd: arg(argv, '--test-cmd', 'npx vitest run {file}'),
    timeoutS: Number(arg(argv, '--timeout', '180')),
  };
  const body = pullRequestBody();
  if (body) opts.declarations = [...commitMessages({ cwd, base: opts.base, head: opts.head }), body];
  const checks = verify(opts);
  if (arg(argv, '--format', 'text') === 'json') return { code: checks.some((c) => c.verdict === 'error') && argv.includes('--strict') ? 1 : 0, output: JSON.stringify(checks, null, 2) };
  const mark = { ok: '✓', warning: '!', error: '✖' } as const;
  const lines = checks.map((c) => `${mark[c.verdict]} ${c.kind}  ${c.file}\n    ${c.message}${c.output ? `\n${c.output.replace(/^/gm, '      ')}` : ''}`);
  const errors = checks.filter((c) => c.verdict === 'error').length;
  lines.push(errors ? `janus-guard verify: ${errors} old test(s) fail on the new code without a stated reason.` : 'janus-guard verify: no unexplained loss of tested behaviour.');
  return { code: errors && argv.includes('--strict') ? 1 : 0, output: lines.join('\n') };
}
