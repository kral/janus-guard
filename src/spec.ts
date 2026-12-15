// Test specification of a change: the describe/it titles of every changed test file before and after, diffed into
// added, removed, renamed, changed (same title, different body) and newly skipped tests. The Markdown it renders is
// meant for people reviewing a PR and as input for an agent writing the PR description.
//
//   janus-guard spec [--base <ref>] [--head <ref>]      (Markdown on stdout)
import { execFileSync } from 'node:child_process';
import { strength, strengthLoss } from './weakening.ts';

export interface SpecEntry {
  /** describe chain plus own title */
  path: string[];
  kind: 'describe' | 'test';
  /** skip, only, todo, skipIf, runIf, fails, each … (first modifier after the name) */
  modifier: string | null;
  /** call text with whitespace collapsed, for change detection */
  body: string;
  /** assertion lines of the call (expect/assert), trimmed, for showing how expectations changed */
  assertions: string[];
}

const CALLEE = /^(describe|suite|it|test|bench)\b/;
const IDENT = /[A-Za-z0-9_$]/;

/** Index just past a string, template or comment starting at i, or i when none starts there. */
function skipNonCode(src: string, i: number): number {
  const c = src[i];
  if (c === '/' && src[i + 1] === '/') {
    const end = src.indexOf('\n', i);
    return end < 0 ? src.length : end;
  }
  if (c === '/' && src[i + 1] === '*') {
    const end = src.indexOf('*/', i + 2);
    return end < 0 ? src.length : end + 2;
  }
  if (c === '"' || c === "'" || c === '`') {
    let j = i + 1;
    while (j < src.length && src[j] !== c) {
      if (src[j] === '\\') j++;
      else if (c === '`' && src[j] === '$' && src[j + 1] === '{') j = matching(src, j + 1);
      j++;
    }
    return j + 1;
  }
  return i;
}

/** Index of the bracket closing the one at `open`. */
function matching(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const skipped = skipNonCode(src, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    const c = src[i];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return src.length - 1;
}

/** Literal title at i (string or template without expressions kept verbatim), or null. */
function titleAt(src: string, i: number): string | null {
  while (/\s/.test(src[i] ?? '')) i++;
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  return src.slice(i + 1, skipNonCode(src, i) - 1);
}

/** Whole assertion statements (expect(…).matcher(…) chains, assert…(…)) with whitespace collapsed. */
export function assertionsIn(code: string): string[] {
  const out: string[] = [];
  const start = /(?<![\w$.])(expect(?:\.\w+)?|assert(?:\.\w+)*)\s*\(/g;
  for (let m = start.exec(code); m; m = start.exec(code)) {
    let j = matching(code, m.index + m[0].length - 1) + 1;
    for (;;) {
      const chain = /^\s*\.\s*[A-Za-z_$][\w$]*/.exec(code.slice(j));
      if (!chain) break;
      j += chain[0].length;
      const ws = /^\s*/.exec(code.slice(j))![0].length;
      if (code[j + ws] === '(') j = matching(code, j + ws) + 1;
    }
    out.push(code.slice(m.index, j).replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/,?\s+\)/g, ')').replace(/\{\s+/g, '{ ').replace(/,\s*([}\]])/g, ' $1').replace(/\[\s+/g, '[').replace(/\s+\]/g, ']').trim() + ';');
    start.lastIndex = j;
  }
  return out;
}

/** describe/it/test calls with a literal title, nested by position. */
export function parseSpec(src: string): SpecEntry[] {
  const calls: { start: number; end: number; name: string; modifier: string | null; title: string }[] = [];
  for (let i = 0; i < src.length; i++) {
    const skipped = skipNonCode(src, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    if (IDENT.test(src[i - 1] ?? '') || src[i - 1] === '.') continue;
    const m = CALLEE.exec(src.slice(i, i + 8));
    if (!m) continue;
    let j = i + m[1].length;
    let modifier: string | null = null;
    // modifiers: .skip / .only / .each(table) / .skipIf(cond) …, possibly chained
    while (src[j] === '.') {
      const mod = /^\.([A-Za-z]+)/.exec(src.slice(j));
      if (!mod) break;
      modifier ??= mod[1];
      j += mod[0].length;
      if (src[j] === '(' && /^(each|skipIf|runIf|for)$/.test(mod[1])) j = matching(src, j) + 1;
      else if (src[j] === '`' && mod[1] === 'each') j = skipNonCode(src, j);
    }
    if (src[j] !== '(') continue;
    const title = titleAt(src, j + 1);
    if (title === null) continue;
    const end = matching(src, j);
    calls.push({ start: i, end, name: m[1], modifier, title });
    i = j;
  }
  return calls.map((c) => {
    const parents = calls.filter((p) => p !== c && p.start < c.start && p.end >= c.end && (p.name === 'describe' || p.name === 'suite'));
    return {
      path: [...parents.map((p) => p.title), c.title],
      kind: c.name === 'describe' || c.name === 'suite' ? 'describe' : 'test',
      modifier: c.modifier,
      body: src.slice(c.start, c.end + 1).replace(/\s+/g, ' '),
      assertions: assertionsIn(src.slice(c.start, c.end + 1)),
    };
  });
}

/** softened: an assertion class lost; tightened: stronger or more assertions; value: same strength, other expected
 *  values; setup: assertions unchanged, only the arrangement around them */
export type Direction = 'softened' | 'tightened' | 'value' | 'setup';

export interface LintFinding {
  path: string[];
  rule: 'generic-title' | 'duplicate-title' | 'no-assertion' | 'title-says-rejects' | 'tautology' | 'mock-only' | 'snapshot-only' | 'swallowed' | 'conditional';
  message: string;
}

export function direction(removed: string[], added: string[]): Direction {
  if (removed.length === 0 && added.length === 0) return 'setup';
  if (strengthLoss(removed, added) > 0) return 'softened';
  const sum = (ls: string[]) => ls.reduce((t, l) => t + (strength(l) ?? 0), 0);
  if (added.length > removed.length || sum(added) > sum(removed)) return 'tightened';
  return 'value';
}

const GENERIC = /^(?:(?:it |should |test(?:s|uje)? ?)?(?:works?|funguje|správně|spravne|ok|basic|základní|zakladni|happy path|test|todo|wip|case|případ|pripad)\s*\d*|\d+|[\W_]*)$/i;
const NEGATIVE = /\b(?:throws?|rejects?|vyhodí|vyhodi|odmítne|odmitne|odmítá|odmita|nepřijme|neprijme|zamítne|zamitne)\b/i;
const NEGATIVE_CHECK = /toThrow|validat|toContain|toMatch|rejects|\.not\.|toBe\(false\)|toBeFalsy|toBeNull|toBeUndefined|toHaveLength\(0\)|error|Error|warning|varov|invalid|false|null/;
const HAS_ASSERTION = /\b(?:expect|assert)\w*\s*[.(]|\b(?:check|verify|should)[A-Z]\w*\s*\(|\bt\.(?:is|deepEqual|throws)/;

const TAUTOLOGY = /expect\((true|false|null|undefined|-?\d+(?:\.\d+)?|'[^']*'|"[^"]*")\)\.(?:toBe|toEqual|toStrictEqual)\(\1\)/;
const SAME_SIDES = /expect\(([\w$.]+)\)\.(?:toBe|toEqual|toStrictEqual)\(\1\)/;
const MOCK_CALL = /\.(?:not\.)?(?:toHaveBeenCalled\w*|toBeCalled\w*|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toHaveReturned\w*)\(/;
const SNAPSHOT = /\.toMatch(?:Inline|File)?Snapshot\(/;

/** A new or changed test that cannot fail for the reason its title claims: nothing earlier to compare it with. */
function weakTest(e: SpecEntry): LintFinding[] {
  const out: LintFinding[] = [];
  const a = e.assertions;
  if (a.some((x) => TAUTOLOGY.test(x) || SAME_SIDES.test(x))) out.push({ path: e.path, rule: 'tautology', message: 'an assertion compares a value with itself – it cannot fail' });
  if (a.length > 0 && a.every((x) => MOCK_CALL.test(x)))
    out.push({ path: e.path, rule: 'mock-only', message: 'only checks that mocks were called, not what the code produced' });
  if (a.length > 0 && a.every((x) => SNAPSHOT.test(x)))
    out.push({ path: e.path, rule: 'snapshot-only', message: 'only snapshots: it accepts whatever was recorded – assert the values that matter' });
  const tc = /\btry\s*\{([\s\S]*?)\}\s*catch\s*(?:\([^)]*\))?\s*\{([\s\S]*?)\}/.exec(e.body);
  if (tc && /\b(?:expect|assert)\b/.test(tc[1]) && !/\b(?:throw|expect|assert|fail)\b/.test(tc[2]) && !/expect\.(?:assertions|hasAssertions)/.test(e.body))
    out.push({ path: e.path, rule: 'swallowed', message: 'an assertion inside try/catch whose catch neither rethrows nor asserts – a failure is swallowed' });
  if (/\bif\s*\([^)]*\)\s*\{?[^{}]*\b(?:expect|assert)\b/.test(e.body) && !/\bit\.each|test\.each/.test(e.body))
    out.push({ path: e.path, rule: 'conditional', message: 'an assertion under if: when the condition is false nothing is checked' });
  return out;
}

function lintEntry(e: SpecEntry, dupes: Set<string>): LintFinding[] {
  const out: LintFinding[] = [];
  const title = e.path[e.path.length - 1].trim();
  const templated = e.modifier === 'each' || e.modifier === 'for' || /%[sdifjoO#%]|\$\w/.test(title);
  if (!templated && GENERIC.test(title))
    out.push({ path: e.path, rule: 'generic-title', message: 'title does not say what behaviour is expected – write it as a sentence about the outcome' });
  if (dupes.has(key(e.path))) out.push({ path: e.path, rule: 'duplicate-title', message: 'another test in this file has the same full name' });
  if (e.modifier !== 'todo' && !HAS_ASSERTION.test(e.body))
    out.push({ path: e.path, rule: 'no-assertion', message: 'no expect/assert: the test passes whatever the code does' });
  else if (NEGATIVE.test(title) && e.assertions.length > 0 && !e.assertions.some((a) => NEGATIVE_CHECK.test(a)))
    out.push({ path: e.path, rule: 'title-says-rejects', message: 'title promises a rejection or error, but no assertion checks one' });
  out.push(...weakTest(e));
  return out;
}

export interface SpecDiff {
  file: string;
  status: 'added' | 'deleted' | 'modified';
  added: string[][];
  removed: string[][];
  renamed: { from: string[]; to: string[] }[];
  changed: string[][];
  /** per changed test (same order as changed): assertion statements only before / only after, and the direction */
  assertionChanges: { removed: string[]; added: string[]; direction: Direction }[];
  /** findings on tests this change adds, renames or changes (older tests are left alone: a ratchet without a baseline) */
  lint: LintFinding[];
  skipped: string[][];
  unchanged: number;
}

const key = (p: string[]) => p.join(' › ');

/** Diff of the tests (not describe blocks) of one file. */
export function diffSpec(file: string, before: SpecEntry[] | null, after: SpecEntry[] | null): SpecDiff {
  const tests = (s: SpecEntry[] | null) => new Map((s ?? []).filter((e) => e.kind === 'test').map((e) => [key(e.path), e]));
  const a = tests(before);
  const b = tests(after);
  const removed = [...a.values()].filter((e) => !b.has(key(e.path)));
  const added = [...b.values()].filter((e) => !a.has(key(e.path)));
  const renamed: SpecDiff['renamed'] = [];
  for (const r of removed.slice()) {
    // the same body under another title (titles inside the body differ, so compare without the title literal)
    const bare = (e: SpecEntry) => e.body.replace(e.path[e.path.length - 1], '');
    const twin = added.find((n) => bare(n) === bare(r));
    if (!twin) continue;
    renamed.push({ from: r.path, to: twin.path });
    removed.splice(removed.indexOf(r), 1);
    added.splice(added.indexOf(twin), 1);
  }
  const both = [...b.values()].filter((e) => a.has(key(e.path)));
  const skippedNow = (e: SpecEntry) => e.modifier !== null && /^(skip|todo|skipIf|runIf|fails)$/.test(e.modifier);
  const changed = both.filter((e) => e.body !== a.get(key(e.path))!.body && !skippedNow(e));
  const assertionChanges = changed.map((e) => {
    const old = a.get(key(e.path))!.assertions;
    const removedA = old.filter((l) => !e.assertions.includes(l));
    const addedA = e.assertions.filter((l) => !old.includes(l));
    return { removed: removedA, added: addedA, direction: direction(removedA, addedA) };
  });
  const seen = new Map<string, number>();
  for (const e of (after ?? []).filter((x) => x.kind === 'test')) seen.set(key(e.path), (seen.get(key(e.path)) ?? 0) + 1);
  const dupes = new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
  const touched = new Set([...added, ...changed].map((e) => key(e.path)).concat(renamed.map((r) => key(r.to))));
  const lint = (after ?? []).filter((x) => x.kind === 'test').filter((e) => touched.has(key(e.path)) || dupes.has(key(e.path))).flatMap((e) => lintEntry(e, dupes));
  return {
    file,
    status: before === null ? 'added' : after === null ? 'deleted' : 'modified',
    added: added.map((e) => e.path),
    removed: removed.map((e) => e.path),
    renamed,
    changed: changed.map((e) => e.path),
    assertionChanges,
    lint,
    skipped: both.filter((e) => skippedNow(e) && !skippedNow(a.get(key(e.path))!)).map((e) => e.path),
    unchanged: both.filter((e) => e.body === a.get(key(e.path))!.body).length,
  };
}

export const TEST_FILE = /(^|\/)(__tests__\/.*|[^/]*\.(test|spec))\.[cm]?[jt]sx?$/;

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function show(cwd: string, ref: string, file: string): string | null {
  try {
    return execFileSync('git', ['show', `${ref}:${file}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** Spec diffs of all test files changed between the merge base of base and head, and head. */
export function specChanges(cwd: string, base: string, head: string): SpecDiff[] {
  const mb = git(cwd, ['merge-base', base, head]).trim();
  const files = git(cwd, ['diff', '--name-only', '--no-renames', `${mb}..${head}`]).split('\n').filter((f) => TEST_FILE.test(f));
  return files.map((f) => {
    const before = show(cwd, mb, f);
    const after = show(cwd, head, f);
    return diffSpec(f, before === null ? null : parseSpec(before), after === null ? null : parseSpec(after));
  });
}

export const DIRECTION_LABEL: Record<Direction, string> = {
  softened: '🔻 softened',
  tightened: '🔺 tightened',
  value: '🔄 expected value changed',
  setup: 'setup only',
};

const item = (p: string[]) => `\`${key(p).replace(/`/g, "'")}\``;

/** Markdown of the spec changes: per file, added/removed/renamed/changed/skipped tests. */
export function specMarkdown(diffs: SpecDiff[], heading = '## Test specification changes'): string {
  const relevant = diffs.filter((d) => d.added.length + d.removed.length + d.renamed.length + d.changed.length + d.skipped.length + d.lint.length > 0);
  const lines = [heading, ''];
  if (relevant.length === 0) return [...lines, 'No test was added, removed, renamed or changed.', ''].join('\n');
  const total = (k: 'added' | 'removed' | 'changed' | 'skipped') => relevant.reduce((s, d) => s + d[k].length, 0);
  lines.push(
    `${total('added')} added · ${total('removed')} removed · ${relevant.reduce((s, d) => s + d.renamed.length, 0)} renamed · ${total('changed')} changed · ${total('skipped')} newly skipped`,
    '',
  );
  for (const d of relevant) {
    lines.push(`### \`${d.file}\`${d.status === 'modified' ? '' : ` (${d.status === 'added' ? 'new file' : 'file deleted'})`}`, '');
    for (const p of d.added) lines.push(`- ➕ ${item(p)}`);
    for (const p of d.removed) lines.push(`- ➖ ${item(p)}`);
    for (const r of d.renamed) lines.push(`- 🔁 ${item(r.from)} → ${item(r.to)}`);
    d.changed.forEach((p, i) => {
      const { removed, added, direction: dir } = d.assertionChanges[i] ?? { removed: [], added: [], direction: 'setup' as Direction };
      lines.push(`- ✏️ ${item(p)} – ${DIRECTION_LABEL[dir]}`);
      const cut = (l: string) => (l.length > 160 ? `${l.slice(0, 157)}…` : l);
      const shown = [...removed.slice(0, 4).map((l) => `- ${cut(l)}`), ...added.slice(0, 4).map((l) => `+ ${cut(l)}`)];
      if (shown.length) lines.push('', '  ```diff', ...shown.map((l) => `  ${l}`), '  ```', '');
    });
    for (const p of d.skipped) lines.push(`- ⏸️ ${item(p)}`);
    for (const f of d.lint) lines.push(`- 🔎 ${item(f.path)}: ${f.message}`);
    lines.push('');
  }
  return lines.join('\n');
}
