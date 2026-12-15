#!/usr/bin/env node
// janus-guard check: explain or fix weakened safety nets in a change.
//
//   janus-guard spec   [--base <ref>] [--head <ref>]   describe/it changes as Markdown (for reviewers and agents)
//   janus-guard report [--base <ref>] [--head <ref>] [--verify <verify.json>] [--pr-body-file <file>] [--strict]
//                      [--mutation <stryker mutation.json> [--mutation-min <percent>]]
//                      one change-quality card: verify evidence, spec changes, stated reasons, what is missing
//
//   janus-guard check [--base <ref>] [--head <ref> | --worktree] [--pr-body-file <file>]
//                     [--format text|json|github] [--warn-only] [--features]   (--features: CSV of finding features for ranking)
//
// Defaults: --base origin/main (falls back to main); in CI --head HEAD, elsewhere the working tree.
// Exit code 1 when an unexplained weakening is found (unless --warn-only), 2 on usage errors.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { evaluate, summarise, TRAILERS, type Finding } from './evidence.ts';
import { changedFiles, commitMessages, pullRequestBody } from './gitdiff.ts';
import { runVerify } from './verify.ts';
import { runReport } from './report.ts';
import { featuresCsv } from './features.ts';
import { specChanges, specMarkdown } from './spec.ts';
import { gitCoverageLookup } from './coverage-static.ts';

interface Options {
  base: string;
  head: string | null;
  prBody: string | null;
  format: 'text' | 'json' | 'github';
  warnOnly: boolean;
  lint: 'error' | 'warning' | 'off';
  cwd: string;
}

function refExists(ref: string, cwd: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function parseArgs(argv: string[], cwd = process.cwd()): Options {
  const [command, ...rest] = argv;
  if (command !== 'check') throw new Error('usage: janus-guard check [--base <ref>] [--head <ref> | --worktree] [--pr-body-file <file>] [--format text|json|github] [--warn-only] [--lint error|warning|off]');
  const opts: Options = {
    base: '',
    head: process.env.CI ? 'HEAD' : null,
    prBody: null,
    format: process.env.GITHUB_ACTIONS ? 'github' : 'text',
    warnOnly: false,
    lint: 'warning',
    cwd,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      const v = rest[++i];
      if (!v) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--base') opts.base = value();
    else if (arg === '--head') opts.head = value();
    else if (arg === '--worktree') opts.head = null;
    else if (arg === '--pr-body-file') opts.prBody = readFileSync(value(), 'utf8');
    else if (arg === '--format') {
      const f = value();
      if (f !== 'text' && f !== 'json' && f !== 'github') throw new Error(`unknown format ${f}`);
      opts.format = f;
    } else if (arg === '--warn-only') opts.warnOnly = true;
    else if (arg === '--features') continue; // handled after evaluation
    else if (arg === '--lint') {
      const l = value();
      if (l !== 'error' && l !== 'warning' && l !== 'off') throw new Error(`--lint takes error, warning or off`);
      opts.lint = l;
    }
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.base) opts.base = refExists('origin/main', cwd) ? 'origin/main' : 'main';
  return opts;
}

function render(findings: Finding[], format: Options['format']): string {
  const { errors, warnings, ok } = summarise(findings);
  if (format === 'json') return JSON.stringify({ errors, warnings, ok, findings }, null, 2);
  const order: Record<Finding['severity'], number> = { error: 0, warning: 1, ok: 2 };
  const sorted = [...findings].sort((a, b) => order[a.severity] - order[b.severity]);
  const lines: string[] = [];
  for (const f of sorted) {
    if (format === 'github' && f.severity !== 'ok') {
      const level = f.severity === 'error' ? 'error' : 'warning';
      lines.push(`::${level} file=${f.path},title=janus-guard ${f.rule}::${f.message}${f.fix ? ` – ${f.fix}` : ''}`);
      continue;
    }
    const mark = f.severity === 'error' ? '✖' : f.severity === 'warning' ? '!' : '✓';
    lines.push(`${mark} ${f.rule}  ${f.path}\n    ${f.message}${f.fix ? `\n    → ${f.fix}` : ''}`);
  }
  lines.push(
    errors > 0
      ? `janus-guard: ${errors} unexplained weakening(s) of tests or checks. Fix them or explain them (${TRAILERS.testRemoved}: / ${TRAILERS.testDisabled}: trailers, reasons in suppression comments).`
      : `janus-guard: no unexplained weakening (${ok} explained, ${warnings} warning(s)).`,
  );
  return lines.join('\n');
}

export function run(argv: string[], cwd = process.cwd()): { code: number; output: string } {
  if (argv[0] === 'spec' || argv[0] === 'report') {
    try {
      const get = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
      const base = get('--base', refExists('origin/main', cwd) ? 'origin/main' : 'main');
      const head = get('--head', 'HEAD');
      if (argv[0] === 'spec') return { code: 0, output: specMarkdown(specChanges(cwd, base, head)) };
      const r = runReport([...argv.slice(1), '--base', base, '--head', head], cwd);
      return { code: argv.includes('--strict') && r.errors > 0 ? 1 : 0, output: r.markdown };
    } catch (e) {
      return { code: 2, output: (e as Error).message };
    }
  }
  if (argv[0] === 'verify') {
    try {
      return runVerify(argv.slice(1), cwd);
    } catch (e) {
      return { code: 2, output: (e as Error).message };
    }
  }
  let opts: Options;
  try {
    opts = parseArgs(argv, cwd);
  } catch (e) {
    return { code: 2, output: (e as Error).message };
  }
  const scope = { cwd: opts.cwd, base: opts.base, head: opts.head };
  const declarations = [...commitMessages(scope)];
  const body = opts.prBody ?? pullRequestBody();
  if (body) declarations.push(body);
  const files = changedFiles(scope);
  const findings = evaluate({ files, declarations, lint: opts.lint, coverage: gitCoverageLookup(opts.cwd, opts.head ?? '') });
  if (argv.includes('--features')) return { code: 0, output: featuresCsv(findings.filter((f) => f.severity !== 'ok'), files, declarations) };
  const { errors } = summarise(findings);
  return { code: errors > 0 && !opts.warnOnly ? 1 : 0, output: render(findings, opts.format) };
}

if (process.argv[1] && /cli\.[jt]s$/.test(process.argv[1])) {
  const { code, output } = run(process.argv.slice(2));
  console.log(output);
  process.exitCode = code;
}
