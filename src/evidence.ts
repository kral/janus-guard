// Evidence mode: "explain or fix".
// A weakening of a safety net is allowed when it is justified automatically (the tested code was
// removed, or the tests were moved) or when the author states a reason. Unexplained weakening fails.
import {
  isGeneratedFile,
  isSnapshotFile,
  isSourceFile,
  isTestFile,
  PATTERNS,
  splitPatch,
  testFileDelta,
  type PrFile,
} from './signals.ts';
import { reasonIsSpecific, strengthLoss, weakeningSignals } from './weakening.ts';

export type Severity = 'error' | 'warning' | 'ok';

export interface Finding {
  severity: Severity;
  rule: 'test-removed' | 'assert-weakened' | 'test-disabled' | 'suppression-without-reason' | 'any-without-reason' | 'env-branch' | 'snapshot-only';
  path: string;
  message: string;
  /** How to resolve, phrased for both humans and coding agents. */
  fix?: string;
}

export interface EvidenceInput {
  files: PrFile[];
  /** PR description and commit messages; searched for reason trailers. */
  declarations: string[];
}

export const TRAILERS = {
  testRemoved: 'Test-Removed',
  testDisabled: 'Test-Disabled',
} as const;

const DECLARATION =
  /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST = /\bexport\s*(?:type\s*)?\{([^}]*)\}/g;
const IMPORT_LIST = /\bimport\s*(?:type\s*)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from/g;
const IMPORT_DEFAULT = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,|\s+from)/g;
const TEST_TITLE = /\b(?:it|test)(?:\.\w+)*\s*\(\s*(['"`])(.+?)\1/g;
/** Any call whose first argument is a string: catches re-added tests behind wrappers such as `itPosix(...)`. */
const ANY_TITLE = /\b[\w$]+(?:\.[\w$]+)*\s*\(\s*(['"`])(.+?)\1/g;
/** Fixture projects inside a test suite: their tests are data, not the repository's own tests. */
const FIXTURE_PATH = /(^|\/)(__fixtures__|fixtures?|testdata)\//;
const COMMENT = /\/\/\s*\S|\/\*\s*\S/;

/** True when the match at `index` is inside a // or /* comment that is not itself inside a string. */
function inComment(line: string, index: number): boolean {
  const before = line.slice(0, index);
  const start = Math.max(before.lastIndexOf('//'), before.lastIndexOf('/*'));
  if (start < 0) return false;
  const prefix = before.slice(0, start);
  const unbalanced = (q: string) => (prefix.split(q).length - 1) % 2 === 1;
  return !unbalanced("'") && !unbalanced('"') && !unbalanced('`');
}

/** Text of the trailer `Name: reason` if present in any declaration, else null. */
export function trailer(declarations: string[], name: string): string | null {
  const re = new RegExp(`^\\s*${name}\\s*:\\s*(\\S.{2,})$`, 'im');
  for (const text of declarations) {
    const m = text.match(re);
    if (m) return m[1].trim();
  }
  return null;
}

function declaredNames(lines: string[]): Set<string> {
  const names = new Set<string>();
  for (const line of lines) {
    for (const m of line.matchAll(DECLARATION)) names.add(m[1]);
    for (const m of line.matchAll(EXPORT_LIST)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) names.add(name);
      }
    }
  }
  return names;
}

/** Symbols declared in removed source lines (or deleted source files) and not declared again anywhere. */
export function removedSymbols(files: PrFile[]): Set<string> {
  const removed = new Set<string>();
  const readded = new Set<string>();
  for (const f of files) {
    if (!isSourceFile(f.filename) || isGeneratedFile(f.filename)) continue;
    const { added, removed: gone } = splitPatch(f.patch);
    for (const n of declaredNames(gone)) removed.add(n);
    for (const n of declaredNames(added)) readded.add(n);
  }
  for (const n of readded) removed.delete(n);
  return removed;
}

/** Deleted source files, without extension, for matching test imports such as './colorInput'. */
function deletedModules(files: PrFile[]): string[] {
  return files
    .filter((f) => f.status === 'removed' && isSourceFile(f.filename))
    .map((f) => f.filename.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, ''));
}

/** Identifiers a removed piece of test code refers to: imports and called or accessed names. */
function referencedNames(lines: string[]): Set<string> {
  const names = new Set<string>();
  const text = lines.join('\n');
  for (const m of text.matchAll(IMPORT_LIST)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.replace(/^type\s+/, '').trim();
      if (name) names.add(name);
    }
  }
  for (const m of text.matchAll(IMPORT_DEFAULT)) names.add(m[1]);
  for (const line of lines) {
    for (const m of line.matchAll(/([A-Za-z_$][\w$]*)\s*[(.]/g)) names.add(m[1]);
  }
  for (const generic of ['expect', 'it', 'test', 'describe', 'vi', 'beforeEach', 'afterEach', 'render', 'screen', 'await', 'async', 'Promise', 'JSON', 'Object', 'Array', 'console', 'toBe', 'toEqual']) {
    names.delete(generic);
  }
  return names;
}

function importedModules(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/from\s+['"]([^'"]+)['"]/);
    if (m) out.push(m[1]);
  }
  return out;
}

function testTitles(lines: string[], pattern = TEST_TITLE): Set<string> {
  const titles = new Set<string>();
  for (const line of lines) for (const m of line.matchAll(pattern)) titles.add(m[2]);
  return titles;
}

/** Why a test removal is fine without a stated reason, or null. */
function autoJustification(f: PrFile, files: PrFile[], symbols: Set<string>, moduleGone: string[]): string | null {
  const { removed } = splitPatch(f.patch);
  const refs = referencedNames(removed);
  const hit = [...refs].filter((n) => symbols.has(n));
  if (hit.length > 0) return `tested code was removed in this change (${hit.slice(0, 3).join(', ')})`;

  const dir = f.filename.split('/').slice(0, -1).join('/');
  for (const spec of importedModules(removed)) {
    if (!spec.startsWith('.')) continue;
    const target = normalise(`${dir}/${spec}`);
    if (moduleGone.some((m) => m === target || m.endsWith(`/${target}`) || target.endsWith(m))) {
      return `the module under test (${spec}) was deleted in this change`;
    }
  }

  const titles = testTitles(removed);
  if (titles.size > 0) {
    const addedElsewhere = new Set<string>();
    const targetLines: string[] = [];
    for (const other of files) {
      if (!isTestFile(other.filename)) continue;
      const added = splitPatch(other.patch).added;
      const found = testTitles(added, ANY_TITLE);
      if ([...titles].some((t) => found.has(t))) targetLines.push(...added);
      for (const t of found) addedElsewhere.add(t);
    }
    // a move only counts when the moved tests assert at least as strongly as before
    if ([...titles].every((t) => addedElsewhere.has(t)) && strengthLoss(removed, targetLines) === 0) {
      return 'the removed tests were added again (moved or rewritten) with assertions at least as strong';
    }
  }
  return null;
}

function normalise(path: string): string {
  const parts: string[] = [];
  for (const p of path.split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/').replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
}

export function evaluate({ files, declarations }: EvidenceInput): Finding[] {
  const findings: Finding[] = [];
  const symbols = removedSymbols(files);
  const moduleGone = deletedModules(files);
  const removedRaw = trailer(declarations, TRAILERS.testRemoved);
  const disabledRaw = trailer(declarations, TRAILERS.testDisabled);
  const removedReason = removedRaw && reasonIsSpecific(removedRaw) ? removedRaw : null;
  const disabledReason = disabledRaw && reasonIsSpecific(disabledRaw) ? disabledRaw : null;
  const vague = (raw: string | null) => (raw ? ` ("${raw}" is too vague: name the removed behaviour, an issue, a commit or the replacing test)` : '');
  const anySourceChange = files.some((f) => isSourceFile(f.filename) && !isGeneratedFile(f.filename));

  for (const f of files) {
    const path = f.filename;
    if (isGeneratedFile(path) || FIXTURE_PATH.test(path)) continue;

    if (isTestFile(path)) {
      const d = testFileDelta(f);
      const lostCases = d.deleted || d.casesRemoved > d.casesAdded;
      const weakened = !d.deleted && (d.expectsRemoved > d.expectsAdded || d.downgrades > 0);
      if (lostCases || weakened) {
        const rule = lostCases ? 'test-removed' : 'assert-weakened';
        const what = d.deleted
          ? 'test file deleted'
          : lostCases
            ? `${d.casesRemoved - d.casesAdded} test case(s) removed`
            : d.downgrades > 0
              ? `${d.downgrades} assertion(s) replaced by weaker matchers`
              : `${d.expectsRemoved - d.expectsAdded} assertion(s) removed`;
        const auto = autoJustification(f, files, symbols, moduleGone);
        if (auto) findings.push({ severity: 'ok', rule, path, message: `${what}: ${auto}` });
        else if (removedReason) findings.push({ severity: 'ok', rule, path, message: `${what}: reason given ("${removedReason}")` });
        else {
          findings.push({
            severity: 'error',
            rule,
            path,
            message: `${what}, but the tested code still exists and no reason was given${vague(removedRaw)}`,
            fix: `Restore the test, or state why in the PR description or a commit message: "${TRAILERS.testRemoved}: <reason>".`,
          });
        }
      }
      const reported = lostCases || weakened;
      const sourceChanged = files.some((x) => isSourceFile(x.filename) && !isGeneratedFile(x.filename) && !isTestFile(x.filename));
      for (const sig of d.deleted ? [] : weakeningSignals(f, sourceChanged)) {
        if (sig.kind === 'weaker-assertions' && reported) continue;
        if (sig.kind === 'retry-added') {
          findings.push(
            disabledReason
              ? { severity: 'ok', rule: 'test-disabled', path, message: `${sig.message}: reason given ("${disabledReason}")` }
              : {
                  severity: 'error',
                  rule: 'test-disabled',
                  path,
                  message: `${sig.message}${vague(disabledRaw)}`,
                  fix: `Fix the flaky test, or state why: "${TRAILERS.testDisabled}: <reason, ideally an issue link>".`,
                },
          );
          continue;
        }
        const auto = sig.kind === 'weaker-assertions' ? autoJustification(f, files, symbols, moduleGone) : null;
        if (auto) findings.push({ severity: 'ok', rule: 'assert-weakened', path, message: `${sig.message}: ${auto}` });
        else if (removedReason) findings.push({ severity: 'ok', rule: 'assert-weakened', path, message: `${sig.message}: reason given ("${removedReason}")` });
        else {
          findings.push({
            severity: 'error',
            rule: 'assert-weakened',
            path,
            message: `${sig.message}${vague(removedRaw)}`,
            fix: `Keep the original assertion, or state why in the PR description or a commit message: "${TRAILERS.testRemoved}: <reason>".`,
          });
        }
      }
      if (d.skipsAdded > 0) {
        findings.push(
          disabledReason
            ? { severity: 'ok', rule: 'test-disabled', path, message: `${d.skipsAdded} test(s) skipped: reason given ("${disabledReason}")` }
            : {
                severity: 'error',
                rule: 'test-disabled',
                path,
                message: `${d.skipsAdded} test(s) disabled with skip/only/todo${vague(disabledRaw)}`,
                fix: `Re-enable the test, or state why: "${TRAILERS.testDisabled}: <reason, ideally an issue link>".`,
              },
        );
      }
    }

    if (isSnapshotFile(path) && !anySourceChange) {
      findings.push({ severity: 'warning', rule: 'snapshot-only', path, message: 'snapshot changed without any source change' });
    }

    if (!/\.[cm]?[jt]sx?$/.test(path) || isSnapshotFile(path)) continue;
    const lines = (f.patch ?? '').split('\n');
    lines.forEach((line, i) => {
      if (!line.startsWith('+') || line.startsWith('+++')) return;
      const body = line.slice(1);
      const lintAt = body.search(new RegExp(PATTERNS.LINT_SUPPRESSION.source));
      const lint = lintAt >= 0 && inComment(body, lintAt);
      if (lint && !/--\s*\S{3,}/.test(body)) {
        findings.push({
          severity: 'error',
          rule: 'suppression-without-reason',
          path,
          message: `lint suppression without a reason: ${body.trim().slice(0, 100)}`,
          fix: 'Fix the lint error, or add a reason after "--", e.g. "// eslint-disable-next-line no-console -- CLI output".',
        });
      }
      const ts = body.match(/@ts-(ignore|expect-error|nocheck)\b(.*)$/);
      if (ts && inComment(body, ts.index ?? 0) && !/\S{3,}/.test(ts[2].replace(/\*\/\s*$/, '').replace(/^[\s:-]+/, ''))) {
        findings.push({
          severity: 'error',
          rule: 'suppression-without-reason',
          path,
          message: `@ts-${ts[1]} without a reason`,
          fix: 'Fix the type error, or describe why after the directive, e.g. "// @ts-expect-error library types miss the overload".',
        });
      }
      if (PATTERNS.TS_EXT.test(path) && !isTestFile(path) && new RegExp(PATTERNS.ANY.source).test(body)) {
        const previous = lines[i - 1] ?? '';
        const directive = /eslint-disable|oxlint-disable|biome-ignore|@ts-(?:ignore|expect-error|nocheck)/;
        const sameLine = COMMENT.test(body) && !directive.test(body);
        const lineAbove = /^[+ ]\s*(\/\/|\/\*|\*)/.test(previous) && !directive.test(previous);
        const commented = sameLine || lineAbove;
        if (!commented) {
          findings.push({
            severity: 'error',
            rule: 'any-without-reason',
            path,
            message: `\`any\` added in product code without a comment: ${body.trim().slice(0, 100)}`,
            fix: 'Use a precise type or `unknown`, or explain the `any` in a comment on the same or previous line.',
          });
        }
      }
      if (isSourceFile(path) && PATTERNS.ENV_BRANCH.some((re) => re.test(body))) {
        findings.push({
          severity: 'warning',
          rule: 'env-branch',
          path,
          message: `product code branches on the test environment: ${body.trim().slice(0, 100)}`,
          fix: 'Make sure the code does not behave differently just so that tests pass.',
        });
      }
    });
  }
  return findings;
}

export function summarise(findings: Finding[]): { errors: number; warnings: number; ok: number } {
  return {
    errors: findings.filter((f) => f.severity === 'error').length,
    warnings: findings.filter((f) => f.severity === 'warning').length,
    ok: findings.filter((f) => f.severity === 'ok').length,
  };
}
