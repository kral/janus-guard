// Change-quality report for a PR: one Markdown card that puts the runtime evidence (verify), the test specification
// diff (spec) and the reasons stated in trailers side by side, and lists what is missing.
//
//   janus-guard report [--base <ref>] [--head <ref>] [--verify <verify.json>] [--pr-body-file <file>]
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { reasonIsSpecific } from './weakening.ts';
import { trailer, TRAILERS } from './evidence.ts';
import { commitMessages, pullRequestBody } from './gitdiff.ts';
import { specChanges, specMarkdown, TEST_FILE, type SpecDiff } from './spec.ts';
import type { Check } from './verify.ts';

export interface ReportInput {
  specs: SpecDiff[];
  /** verify checks, or null when verify did not run */
  checks: Check[] | null;
  declarations: string[];
  /** changed files of the PR (all, not only tests) */
  files: string[];
  /** changed lines of test configuration files (vitest/jest/playwright/stryker config, test setup), per file */
  configChanges?: { file: string; lines: string[] }[];
  /** mutation testing of the changed source files (Stryker JSON report), when it ran */
  mutation?: MutationInput | null;
}

export interface MutationInput {
  /** per changed source file: score and the mutants that survived on lines this change touched */
  files: { file: string; score: number | null; killed: number; missed: number; survivedOnChanged: { line: number; mutator: string; replacement: string }[] }[];
  min: number | null;
}

interface StrykerMutant {
  status: string;
  mutatorName: string;
  replacement?: string;
  location: { start: { line: number } };
}

/** Score per changed file and the surviving mutants on changed lines, from a Stryker mutation.json. Pure. */
export function mutationOf(report: { files: Record<string, { mutants: StrykerMutant[] }> }, changedLines: Map<string, Set<number>>, min: number | null): MutationInput {
  const files = [...changedLines.keys()]
    .filter((f) => report.files[f])
    .map((file) => {
      const mutants = report.files[file].mutants;
      const killed = mutants.filter((m) => m.status === 'Killed' || m.status === 'Timeout').length;
      const missedM = mutants.filter((m) => m.status === 'Survived' || m.status === 'NoCoverage');
      const lines = changedLines.get(file)!;
      return {
        file,
        killed,
        missed: missedM.length,
        score: killed + missedM.length ? Math.round((killed / (killed + missedM.length)) * 1000) / 10 : null,
        survivedOnChanged: missedM
          .filter((m) => lines.has(m.location.start.line))
          .map((m) => ({ line: m.location.start.line, mutator: m.mutatorName, replacement: (m.replacement ?? '').replace(/\s+/g, ' ').slice(0, 60) })),
      };
    });
  return { files, min };
}

/** Files that decide which tests run and how strictly: a change here can switch tests off without touching them. */
export const TEST_CONFIG = /(^|\/)((vitest|vite|jest|playwright|stryker|karma|mocha|ava|c8|nyc)\.(config|workspace)[^/]*|\.mocharc[^/]*|\.nycrc[^/]*|\.c8rc[^/]*|[^/]*setup[^/]*\.(test|spec)?\.?[cm]?[jt]s|vitest\.setup[^/]*)$/i;

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const NOT_CODE = /(^|\/)(docs?|\.github|scripts?|tools?)\/|\.config\.[cm]?[jt]s$|\.d\.ts$|(^|\/)(e2e|fixtures?|__fixtures__|__mocks__)\//;

export interface Reasons {
  removed: string | null;
  changed: string | null;
  disabled: string | null;
  /** given but too vague to count */
  vague: string[];
}

export function reasonsOf(declarations: string[]): Reasons {
  const vague: string[] = [];
  const get = (name: string) => {
    const raw = trailer(declarations, name);
    if (raw && !reasonIsSpecific(raw)) vague.push(`${name}: ${raw}`);
    return raw && reasonIsSpecific(raw) ? raw : null;
  };
  return { removed: get(TRAILERS.testRemoved), changed: get(TRAILERS.testChanged), disabled: get(TRAILERS.testDisabled), vague };
}

type Level = 'ok' | 'warn' | 'error';
const ICON: Record<Level, string> = { ok: '✅', warn: '⚠️', error: '❌' };

interface Row {
  signal: string;
  level: Level;
  result: string;
}

/** Rows of the card and the list of missing things, from the inputs. Pure, for tests. */
export function assess(input: ReportInput): { rows: Row[]; missing: { level: Level; text: string }[]; reasons: Reasons } {
  const reasons = reasonsOf(input.declarations);
  const rows: Row[] = [];
  const missing: { level: Level; text: string }[] = [];
  const sum = (k: 'added' | 'removed' | 'changed' | 'skipped') => input.specs.reduce((s, d) => s + d[k].length, 0);
  const renamed = input.specs.reduce((s, d) => s + d.renamed.length, 0);

  if (input.checks) {
    const old = input.checks.filter((c) => c.kind === 'old-tests-on-new-code');
    const failing = old.filter((c) => c.outcome === 'fail');
    const unexplained = failing.filter((c) => c.verdict === 'error');
    const level: Level = unexplained.length ? 'error' : failing.length ? 'warn' : 'ok';
    rows.push({
      signal: 'Old tests on the new code',
      level,
      result: old.length ? `${old.length - failing.length} pass · ${failing.length} fail${failing.length ? (unexplained.length ? ' without a stated reason' : ` (intended: "${reasons.changed ?? reasons.removed}")`) : ''}` : 'no earlier test touched',
    });
    for (const c of unexplained) missing.push({ level: 'error', text: `\`${c.file}\`: the previous version fails on the new code – state the intended change with \`${TRAILERS.testChanged}: <what changed and why>\`, or restore the behaviour` });

    const neu = input.checks.filter((c) => c.kind === 'new-tests-on-old-code');
    const green = neu.filter((c) => c.outcome === 'pass');
    rows.push({ signal: 'New tests on the old code', level: green.length ? 'warn' : 'ok', result: neu.length ? `${neu.length - green.length} red (pin the change) · ${green.length} green` : 'no new or changed test' });
    for (const c of green) missing.push({ level: 'warn', text: `\`${c.file}\`: passes on the old code too, so it would not notice if the change were reverted` });

    const lost = input.checks.filter((c) => c.kind === 'coverage-lost' && c.verdict !== 'ok');
    if (input.checks.some((c) => c.kind === 'coverage-lost')) {
      rows.push({ signal: 'Coverage', level: lost.length ? 'warn' : 'ok', result: lost.length ? `${lost.length} file(s) lost exercised code` : 'nothing lost' });
      for (const c of lost) missing.push({ level: 'warn', text: `\`${c.file}\`: ${c.message}` });
    }
  } else {
    rows.push({ signal: 'Runtime evidence (verify)', level: 'warn', result: 'did not run' });
  }

  const removed = sum('removed');
  rows.push({
    signal: 'Tests removed',
    level: removed && !reasons.removed ? 'warn' : 'ok',
    result: removed ? `${removed}${reasons.removed ? ` · reason: "${reasons.removed}"` : ` · no \`${TRAILERS.testRemoved}\``}` : 'none',
  });
  if (removed && !reasons.removed) missing.push({ level: 'warn', text: `${removed} test(s) removed without \`${TRAILERS.testRemoved}: <reason>\` (fine if the tested code went away too – janus-guard check judges that)` });

  const changed = sum('changed');
  rows.push({
    signal: 'Tests changed',
    level: changed && !reasons.changed ? 'warn' : 'ok',
    result: changed ? `${changed}${reasons.changed ? ` · reason: "${reasons.changed}"` : ` · no \`${TRAILERS.testChanged}\``}` : 'none',
  });
  if (changed && !reasons.changed) missing.push({ level: 'warn', text: `${changed} existing test(s) changed without \`${TRAILERS.testChanged}: <reason>\` – say what behaviour changed` });

  const skipped = sum('skipped');
  rows.push({ signal: 'Tests newly skipped', level: skipped && !reasons.disabled ? 'error' : 'ok', result: skipped ? `${skipped}${reasons.disabled ? ` · reason: "${reasons.disabled}"` : ` · no \`${TRAILERS.testDisabled}\``}` : 'none' });
  if (skipped && !reasons.disabled) missing.push({ level: 'error', text: `${skipped} test(s) newly skipped without \`${TRAILERS.testDisabled}: <reason>\`` });

  rows.push({ signal: 'Tests added / renamed', level: 'ok', result: `${sum('added')} / ${renamed}` });

  const softened = input.specs.flatMap((d) => d.changed.filter((_, i) => d.assertionChanges[i]?.direction === 'softened').map((p) => `\`${d.file}\` › ${p.join(' › ')}`));
  if (changed) {
    const dirs = input.specs.flatMap((d) => d.assertionChanges.map((c) => c.direction));
    const n = (k: string) => dirs.filter((x) => x === k).length;
    rows.push({
      signal: 'How changed tests moved',
      level: softened.length ? (reasons.changed ? 'warn' : 'error') : 'ok',
      result: `🔻 ${n('softened')} softened · 🔺 ${n('tightened')} tightened · 🔄 ${n('value')} value · ${n('setup')} setup only`,
    });
  }
  for (const t of softened)
    missing.push({ level: reasons.changed ? 'warn' : 'error', text: `${t}: assertions softened (a stronger check replaced by a weaker one or dropped)${reasons.changed ? ' – check the stated reason covers it' : ` – restore it or explain with \`${TRAILERS.testChanged}:\``}` });

  const lint = input.specs.flatMap((d) => d.lint.map((f) => ({ ...f, file: d.file })));
  if (lint.length) {
    rows.push({ signal: 'Test names and assertions', level: 'warn', result: `${lint.length} finding(s) on touched tests` });
    for (const f of lint) missing.push({ level: 'warn', text: `\`${f.file}\` › ${f.path.join(' › ')}: ${f.message}` });
  }

  const code = input.files.filter((f) => SOURCE.test(f) && !TEST_FILE.test(f) && !NOT_CODE.test(f));
  const testsTouched = input.files.some((f) => TEST_FILE.test(f));
  if (code.length && !testsTouched) {
    rows.push({ signal: 'Code without test change', level: 'warn', result: `${code.length} file(s)` });
    missing.push({ level: 'warn', text: `code changed (${code.slice(0, 5).map((f) => `\`${f}\``).join(', ')}${code.length > 5 ? ' …' : ''}) but no test did – add a test that pins the change, or say why none is needed` });
  }
  const mut = input.mutation;
  if (mut && mut.files.length) {
    const low = mut.files.filter((f) => mut.min !== null && f.score !== null && f.score < mut.min);
    const onChanged = mut.files.reduce((t, f) => t + f.survivedOnChanged.length, 0);
    rows.push({
      signal: 'Mutation testing of changed code',
      level: low.length ? 'error' : onChanged ? 'warn' : 'ok',
      result: `${mut.files.map((f) => `${f.file.split('/').pop()} ${f.score ?? '–'} %`).join(' · ')}${mut.min !== null ? ` (min ${mut.min} %)` : ''} · ${onChanged} survived on changed lines`,
    });
    for (const f of low) missing.push({ level: 'error', text: `\`${f.file}\`: mutation score ${f.score} % < ${mut.min} % – ${f.missed} code changes no test notices; add tests that check the results` });
    for (const f of mut.files)
      for (const m of f.survivedOnChanged.slice(0, 5))
        missing.push({ level: 'warn', text: `\`${f.file}:${m.line}\` – ${m.mutator}${m.replacement ? ` \`${m.replacement.replace(/`/g, "'")}\`` : ''} survives: no test notices this change to the new code` });
  }

  const config = input.configChanges ?? [];
  if (config.length) {
    rows.push({ signal: 'Test configuration', level: 'warn', result: `${config.length} file(s) changed` });
    for (const c of config) missing.push({ level: 'warn', text: `\`${c.file}\` changed – check that no tests, files or thresholds were switched off (include/exclude, timeouts, coverage, retries)` });
  }
  for (const v of reasons.vague) missing.push({ level: 'warn', text: `too vague to count: "${v}" – name the behaviour, an issue or the replacing test` });

  return { rows, missing, reasons };
}

export function reportMarkdown(input: ReportInput): string {
  return report(input).markdown;
}

/** Markdown card and the number of ❌ items (for --strict). */
export function report(input: ReportInput): { markdown: string; errors: number } {
  const { rows, missing, reasons } = assess(input);
  const errors = missing.filter((m) => m.level === 'error').length;
  const warns = missing.filter((m) => m.level === 'warn').length;
  const verdict = errors ? `${ICON.error} ${errors} to explain or fix${warns ? `, ${warns} to look at` : ''}` : warns ? `${ICON.warn} ${warns} to look at` : `${ICON.ok} nothing missing`;
  const stated = [
    reasons.changed && `> **${TRAILERS.testChanged}:** ${reasons.changed}`,
    reasons.removed && `> **${TRAILERS.testRemoved}:** ${reasons.removed}`,
    reasons.disabled && `> **${TRAILERS.testDisabled}:** ${reasons.disabled}`,
  ].filter(Boolean) as string[];
  const markdown = [
    '## Change quality (janus-guard)',
    '',
    `**${verdict}**`,
    '',
    '| | Signal | Result |',
    '|---|---|---|',
    ...rows.map((r) => `| ${ICON[r.level]} | ${r.signal} | ${r.result.replace(/\|/g, '\\|')} |`),
    '',
    ...(missing.length ? ['### What is missing', '', ...missing.map((m) => `- ${ICON[m.level]} ${m.text}`), ''] : []),
    ...(stated.length ? ['### Stated reasons', '', ...stated.flatMap((s) => [s, '']), ''] : []),
    ...((input.configChanges ?? []).length
      ? ['### Test configuration changes', '', ...(input.configChanges ?? []).flatMap((c) => [`\`${c.file}\``, '', '```diff', ...c.lines.slice(0, 15), ...(c.lines.length > 15 ? ['…'] : []), '```', ''])]
      : []),
    specMarkdown(input.specs, '### Test specification changes'),
    '<sub>Green verify means the tested behaviour was not lost and new tests pin the change – not that the code does what was asked.</sub>',
    '',
  ].join('\n');
  return { markdown, errors };
}

function arg(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] ?? null : null;
}

export function runReport(argv: string[], cwd = process.cwd()): { markdown: string; errors: number } {
  const base = arg(argv, '--base') ?? 'origin/main';
  const head = arg(argv, '--head') ?? 'HEAD';
  const verifyPath = arg(argv, '--verify');
  const bodyFile = arg(argv, '--pr-body-file');
  const mutationPath = arg(argv, '--mutation');
  const mutationMin = arg(argv, '--mutation-min');
  let checks: Check[] | null = null;
  if (verifyPath) {
    try {
      checks = JSON.parse(readFileSync(verifyPath, 'utf8')) as Check[];
    } catch {
      checks = null;
    }
  }
  const body = bodyFile ? readFileSync(bodyFile, 'utf8') : pullRequestBody();
  const declarations = [...commitMessages({ cwd, base, head }), ...(body ? [body] : [])];
  const mb = execFileSync('git', ['merge-base', base, head], { cwd, encoding: 'utf8' }).trim();
  const files = execFileSync('git', ['diff', '--name-only', `${mb}..${head}`], { cwd, encoding: 'utf8' }).split('\n').filter(Boolean);
  const configChanges = files
    .filter((f) => TEST_CONFIG.test(f))
    .map((file) => ({
      file,
      lines: execFileSync('git', ['diff', '-U0', `${mb}..${head}`, '--', file], { cwd, encoding: 'utf8' })
        .split('\n')
        .filter((l) => /^[-+](?![-+]{2})/.test(l)),
    }));
  let mutation: MutationInput | null = null;
  if (mutationPath) {
    try {
      const changedLines = new Map<string, Set<number>>();
      for (const f of files.filter((x) => SOURCE.test(x) && !TEST_FILE.test(x))) {
        const lines = new Set<number>();
        const diff = execFileSync('git', ['diff', '-U0', `${mb}..${head}`, '--', f], { cwd, encoding: 'utf8' });
        for (const m of diff.matchAll(/^@@ [^+]*\+(\d+)(?:,(\d+))? @@/gm)) {
          const start = Number(m[1]);
          const count = m[2] === undefined ? 1 : Number(m[2]);
          for (let l = start; l < start + count; l++) lines.add(l);
        }
        changedLines.set(f, lines);
      }
      mutation = mutationOf(JSON.parse(readFileSync(mutationPath, 'utf8')), changedLines, mutationMin ? Number(mutationMin) : null);
    } catch {
      mutation = null;
    }
  }
  return report({ specs: specChanges(cwd, base, head), checks, declarations, files, configChanges, mutation });
}
