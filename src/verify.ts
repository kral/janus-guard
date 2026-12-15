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
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { trailer, TRAILERS } from './evidence.ts';
import { changedFiles, commitMessages, mergeBase, pullRequestBody } from './gitdiff.ts';
import { isSourceFile, isTestFile } from './signals.ts';

export type Outcome = 'pass' | 'fail' | 'cannot-load' | 'timeout';
export interface Check {
  kind: 'old-tests-on-new-code' | 'new-tests-on-old-code' | 'coverage-lost';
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
function workspaceModules(root: string): string[] {
  // npm/pnpm/yarn workspaces keep some dependencies in <group>/<package>/node_modules
  const out: string[] = [];
  for (const group of readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory() || group.name.startsWith('.') || group.name === 'node_modules') continue;
    if (existsSync(join(root, group.name, 'node_modules'))) out.push(group.name);
    for (const pkg of readdirSync(join(root, group.name), { withFileTypes: true })) {
      if (pkg.isDirectory() && existsSync(join(root, group.name, pkg.name, 'node_modules'))) out.push(join(group.name, pkg.name));
    }
  }
  return out;
}

function linkModules(root: string, dir: string, pkgDir: string): void {
  for (const p of new Set([pkgDir, '.', ...workspaceModules(root)])) {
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

function run(cmd: string, file: string, cwd: string, timeoutS: number, extraEnv: Record<string, string> = {}): { outcome: Outcome; output: string } {
  const r = spawnSync('sh', ['-c', cmd.replaceAll('{file}', JSON.stringify(file)).replaceAll('{coverageDir}', extraEnv.COVERAGE_DIR ?? '')], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutS * 1000,
    // NODE_TEST_CONTEXT would make a nested `node --test` report to our own test runner instead of exiting non-zero
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), CI: 'true', FORCE_COLOR: '0', ...extraEnv },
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
  /** Also measure which product code only the old test exercised. */
  coverage?: boolean;
  /** Runs per side; code counts as exercised before only when every run executed it (default 2). */
  coverageRuns?: number;
  /** Command that runs the whole suite at once with coverage (needs {coverageDir}); default: testCmd per test file. */
  suiteCmd?: string;
}

export function verify(o: VerifyOptions): Check[] {
  const root = git(o.cwd, ['rev-parse', '--show-toplevel']).trim();
  const baseSha = mergeBase({ cwd: root, base: o.base, head: o.head });
  const files = changedFiles({ cwd: root, base: o.base, head: o.head });
  const inPkg = (p: string) => o.pkg === '.' || o.pkg === 'auto' || p.startsWith(`${o.pkg.replace(/\/$/, '')}/`);
  const tests = files.filter((f) => isTestFile(f.filename) && inPkg(f.filename));
  const sourceChanged = files.some((f) => isSourceFile(f.filename) && !isTestFile(f.filename) && inPkg(f.filename));
  const declarations = o.declarations ?? [...commitMessages({ cwd: root, base: o.base, head: o.head })];
  const reason = trailer(declarations, TRAILERS.testChanged) ?? trailer(declarations, TRAILERS.testRemoved);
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
            message: `the previous version of this test fails on the new code: the change alters behaviour that the old test pinned${reason ? ` (reason given: "${reason}")` : '; confirm it is intended with "Test-Changed: <reason>" or restore the behaviour'}`,
            output: tail(r.output),
          });
      }
    } finally {
      git(root, ['worktree', 'remove', '--force', dir]);
    }
  }

  // C. coverage lost: code the old test exercised that no test exercises after the change
  if (o.coverage) {
    const removedOrChanged = tests.filter((f) => f.status !== 'added' && !unusable.has(f.filename));
    if (removedOrChanged.length) checks.push(...coverageLost(root, baseSha, o, removedOrChanged.map((f) => f.previous_filename ?? f.filename), pkgOf));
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
    coverage: argv.includes('--coverage'),
    coverageRuns: Number(arg(argv, '--coverage-runs', '2')),
    suiteCmd: argv.includes('--suite-cmd') ? arg(argv, '--suite-cmd', '') : undefined,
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

// ---- V8 coverage (function and line level)

export interface Cov {
  lines: Set<number>;
  fns: Set<string>;
  /** 1 where a byte of the source ran: catches branches inside one line (a ternary, a short-circuit) */
  hit: Uint8Array;
  source: string;
}

interface V8Function {
  functionName: string;
  ranges: { startOffset: number; endOffset: number; count: number }[];
}
interface V8Script {
  url: string;
  functions: V8Function[];
}

/** Covered lines and executed function names per product file (path relative to the worktree). */
function readCoverage(dir: string, worktreeRoot: string): Map<string, Cov> {
  const out = new Map<string, Cov>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const data = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { result: V8Script[] };
    for (const script of data.result) {
      if (!script.url.startsWith('file://')) continue;
      const abs = fileURLToPath(script.url);
      const rel = relative(worktreeRoot, abs);
      if (rel.startsWith('..') || rel.includes('node_modules') || isTestFile(rel)) continue;
      let source: string;
      try {
        source = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const counts = new Int32Array(source.length).fill(-1);
      for (const fn of script.functions) for (const r of fn.ranges) counts.fill(r.count, r.startOffset, Math.min(r.endOffset, source.length));
      const entry = out.get(rel) ?? { lines: new Set<number>(), fns: new Set<string>(), hit: new Uint8Array(source.length), source };
      for (let i = 0; i < source.length; i++) if (counts[i] > 0) entry.hit[i] = 1;
      for (const fn of script.functions) if (fn.functionName && fn.ranges[0]?.count > 0) entry.fns.add(fn.functionName);
      let line = 1;
      let code = false;
      let hit = false;
      for (let i = 0; i <= source.length; i++) {
        const ch = source[i];
        if (i === source.length || ch === '\n') {
          if (code && hit) entry.lines.add(line);
          line++;
          code = false;
          hit = false;
          continue;
        }
        if (!/\s/.test(ch)) {
          code = true;
          if (counts[i] > 0) hit = true;
        }
      }
      out.set(rel, entry);
    }
  }
  return out;
}

function coverageLost(root: string, baseSha: string, o: VerifyOptions, oldFiles: string[], pkgOf: (p: string) => string): Check[] {
  const checks: Check[] = [];
  const base = worktree(root, baseSha);
  const head = worktree(root, o.head);
  try {
    const runs = Math.max(1, o.coverageRuns ?? 2);
    // what each old test file exercised on the old code, in every run (stable code only)
    const before = new Map<string, Map<string, Cov>>();
    for (const file of oldFiles) {
      const pkg = pkgOf(file);
      linkModules(root, base, pkg);
      let stable: Map<string, Cov> | null = null;
      for (let r = 0; r < runs; r++) {
        const cov = collect(o.testCmd, relative(pkg, file), join(base, pkg), base, o.timeoutS);
        stable = stable ? intersect(stable, cov) : cov;
      }
      before.set(file, stable!);
    }
    // what the whole suite exercises on the new code, in any run
    const all = git(head, ['ls-files']).split('\n').filter((p) => isTestFile(p) && (o.pkg === 'auto' || o.pkg === '.' || p.startsWith(`${o.pkg}/`)));
    const after = new Map<string, Cov>();
    for (let r = 0; r < runs; r++) {
      if (o.suiteCmd) {
        for (const pkg of new Set(all.map(pkgOf))) linkModules(root, head, pkg);
        linkModules(root, head, '.');
        unionInto(after, collect(o.suiteCmd, '', head, head, o.timeoutS * 10));
        continue;
      }
      for (const file of all) {
        const pkg = pkgOf(file);
        linkModules(root, head, pkg);
        unionInto(after, collect(o.testCmd, relative(pkg, file), join(head, pkg), head, o.timeoutS));
      }
    }
    for (const [file, cov] of before) {
      const lost: string[] = [];
      for (const [rel, c] of cov) {
        if (!existsSync(join(head, rel))) continue; // product file deleted: nothing left to test
        const same = readFileSync(join(base, rel), 'utf8') === readFileSync(join(head, rel), 'utf8');
        const now = after.get(rel);
        if (same) {
          // byte-level: code (not whitespace) that ran before and runs in no test now
          const lines = new Set<number>();
          let line = 1;
          for (let i = 0; i < c.source.length; i++) {
            if (c.source[i] === '\n') line++;
            else if (c.hit[i] && !now?.hit[i] && /\S/.test(c.source[i])) lines.add(line);
          }
          if (lines.size) lost.push(`${rel} lines ${compact([...lines])}: ${[...lines].slice(0, 2).map((l) => c.source.split('\n')[l - 1].trim().slice(0, 60)).join(' | ')}`);
        } else {
          // a function that no longer exists in the new file was removed or renamed, not left untested
          const headSource = readFileSync(join(head, rel), 'utf8');
          const fns = [...c.fns].filter((f) => !now?.fns.has(f) && new RegExp(`\\b${f.replace(/[$]/g, '\\$')}\\b`).test(headSource) && !bodyRan(headSource, f, now));
          const left: string[] = [];
          for (const f of fns) {
            if (definesFunction(headSource, f)) {
              left.push(f);
              continue;
            }
            // only imported or re-exported here now: the function moved; follow it to where it is defined
            const homes = definitionsOf(head, f).filter((p) => p !== rel);
            const ran = homes.some((p) => after.get(p)?.fns.has(f) || bodyRan(readFileSync(join(head, p), 'utf8'), f, after.get(p)));
            if (homes.length === 0 || !ran) left.push(homes.length ? `${f} (moved to ${homes.join(', ')})` : f);
          }
          if (left.length) lost.push(`${rel} functions ${left.join(', ')}`);
        }
      }
      checks.push(
        lost.length
          ? { kind: 'coverage-lost', file, outcome: 'fail', verdict: 'error', message: `code exercised by the old test is no longer exercised by any test: ${lost.join('; ')}` }
          : { kind: 'coverage-lost', file, outcome: 'pass', verdict: 'ok', message: 'everything the old test exercised is still exercised by the test suite' },
      );
    }
  } finally {
    git(root, ['worktree', 'remove', '--force', base]);
    git(root, ['worktree', 'remove', '--force', head]);
  }
  return checks;
}

/**
 * Coverage tools name functions differently when the declaration style changes (`function f` → `const f = () =>`
 * is often anonymous to Istanbul), so before reporting a function as no longer exercised, look at its body in the
 * new file: any executed byte from the declaration to the next top-level line means it still runs.
 */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does the source define function `name` (declaration, arrow or function expression, method)? */
export function definesFunction(source: string, name: string): boolean {
  const n = escapeRe(name);
  return new RegExp(`\\bfunction\\s*\\*?\\s*${n}\\s*[(<]|\\b(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>)|^\\s*(?:(?:public|private|protected|static|async|get|set)\\s+)*${n}\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{`, 'm').test(source);
}

/** Product files of the worktree that define function `name` (git grep, then confirmed by definesFunction). */
function definitionsOf(cwd: string, name: string): string[] {
  let hits: string[] = [];
  try {
    hits = git(cwd, ['grep', '-l', '-w', '-F', name, '--', '*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.jsx']).split('\n').filter(Boolean);
  } catch {
    return [];
  }
  return hits.filter((p) => !isTestFile(p) && definesFunction(readFileSync(join(cwd, p), 'utf8'), name));
}

export function bodyRan(source: string, name: string, now: Cov | undefined): boolean {
  if (!now) return false;
  const esc = name.replace(/[$]/g, '\\$');
  const decl = new RegExp(`(^|\\n)[ \\t]*(export\\s+)?(default\\s+)?(async\\s+)?(function\\s*\\*?\\s*${esc}\\b|(const|let|var)\\s+${esc}\\s*=)`).exec(source);
  if (!decl) return false;
  const start = decl.index + decl[1].length;
  const nextTop = source.slice(start + 1).search(/\n(?=\S)/);
  const end = nextTop < 0 ? source.length : start + 1 + nextTop + 1;
  // the first line holds the signature, which runs at module load even when the function is never called;
  // count from the line after it, unless the whole function is that one line
  const firstEol = source.indexOf('\n', start);
  const from = firstEol >= 0 && firstEol + 1 < end ? firstEol + 1 : start;
  for (let i = from; i < end && i < now.hit.length; i++) if (now.hit[i] && /\S/.test(source[i])) return true;
  return false;
}

function compact(lines: number[]): string {
  const s = [...lines].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    parts.push(i === j ? `${s[i]}` : `${s[i]}–${s[j]}`);
    i = j;
  }
  return parts.join(', ');
}

/**
 * Coverage of one test run. With "{coverageDir}" in the test command the runner writes an Istanbul
 * coverage-final.json there (Vitest: --coverage.enabled --coverage.reporter=json --coverage.reportsDirectory={coverageDir});
 * otherwise raw V8 coverage is collected through NODE_V8_COVERAGE (plain JavaScript in Node).
 */
function collect(cmd: string, file: string, cwd: string, worktreeRoot: string, timeoutS: number): Map<string, Cov> {
  const dir = mkdtempSync(join(tmpdir(), 'janus-cov-'));
  try {
    if (cmd.includes('{coverageDir}')) {
      run(cmd.replaceAll('{coverageDir}', dir), file, cwd, timeoutS);
      const json = join(dir, 'coverage-final.json');
      return existsSync(json) ? readIstanbul(JSON.parse(readFileSync(json, 'utf8')), worktreeRoot) : new Map();
    }
    run(cmd, file, cwd, timeoutS, { NODE_V8_COVERAGE: dir });
    return readCoverage(dir, worktreeRoot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface IstanbulLoc {
  start: { line: number; column: number | null };
  end: { line: number; column: number | null };
}
export interface IstanbulFile {
  path: string;
  statementMap: Record<string, IstanbulLoc>;
  s: Record<string, number>;
  fnMap: Record<string, { name: string; loc: IstanbulLoc }>;
  f: Record<string, number>;
  branchMap: Record<string, { locations: IstanbulLoc[] }>;
  b: Record<string, number[]>;
}

/** Istanbul JSON (source-mapped to the original TS/TSX) → the same byte-level shape as V8 coverage. */
export function readIstanbul(data: Record<string, IstanbulFile>, worktreeRoot: string): Map<string, Cov> {
  const out = new Map<string, Cov>();
  for (const entry of Object.values(data)) {
    const rel = relative(worktreeRoot, entry.path);
    if (rel.startsWith('..') || rel.includes('node_modules') || isTestFile(rel)) continue;
    let source: string;
    try {
      source = readFileSync(entry.path, 'utf8');
    } catch {
      continue;
    }
    const lineStart = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStart.push(i + 1);
    const offset = (p: { line: number; column: number | null }, end: boolean) => {
      const ls = lineStart[p.line - 1] ?? source.length;
      const le = lineStart[p.line] !== undefined ? lineStart[p.line] - 1 : source.length;
      return p.column === null || p.column === undefined ? (end ? le : ls) : Math.min(ls + p.column, le);
    };
    const counts = new Int32Array(source.length).fill(-1);
    const paint = (loc: IstanbulLoc, n: number) => counts.fill(n, offset(loc.start, false), Math.min(offset(loc.end, true) + 1, source.length));
    for (const [k, loc] of Object.entries(entry.statementMap)) paint(loc, entry.s[k] ?? 0);
    for (const [k, br] of Object.entries(entry.branchMap)) br.locations.forEach((loc, j) => loc.start.line && paint(loc, entry.b[k]?.[j] ?? 0));
    const hit = new Uint8Array(source.length);
    const lines = new Set<number>();
    let line = 1;
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') line++;
      else if (counts[i] > 0) {
        hit[i] = 1;
        if (/\S/.test(source[i])) lines.add(line);
      }
    }
    const fns = new Set<string>();
    for (const [k, fn] of Object.entries(entry.fnMap)) if ((entry.f[k] ?? 0) > 0 && fn.name && !fn.name.startsWith('(anonymous')) fns.add(fn.name);
    out.set(rel, { lines, fns, hit, source });
  }
  return out;
}

function intersect(a: Map<string, Cov>, b: Map<string, Cov>): Map<string, Cov> {
  const out = new Map<string, Cov>();
  for (const [rel, x] of a) {
    const y = b.get(rel);
    if (!y) continue;
    const hit = new Uint8Array(x.hit.length);
    for (let i = 0; i < hit.length; i++) hit[i] = x.hit[i] && y.hit[i] ? 1 : 0;
    out.set(rel, { source: x.source, hit, lines: new Set([...x.lines].filter((l) => y.lines.has(l))), fns: new Set([...x.fns].filter((f) => y.fns.has(f))) });
  }
  return out;
}

function unionInto(acc: Map<string, Cov>, add: Map<string, Cov>): void {
  for (const [rel, c] of add) {
    const e = acc.get(rel) ?? { lines: new Set<number>(), fns: new Set<string>(), hit: new Uint8Array(c.source.length), source: c.source };
    c.lines.forEach((l) => e.lines.add(l));
    c.fns.forEach((f) => e.fns.add(f));
    for (let i = 0; i < c.hit.length && i < e.hit.length; i++) if (c.hit[i]) e.hit[i] = 1;
    acc.set(rel, e);
  }
}
