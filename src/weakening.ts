// Ways to weaken a test that keep the number of tests and assertions the same.
// Each signal is deterministic and line-based; all of them can be explained with a Test-Removed reason.
import { splitPatch, type PrFile } from './signals.ts';

export interface WeakeningSignal {
  kind:
    | 'weaker-assertions'
    | 'expected-value-changed'
    | 'unreachable-assertion'
    | 'swallowed-assertion'
    | 'missing-await'
    | 'mocked-module-under-test'
    | 'table-rows-removed'
    | 'retry-added';
  message: string;
}

// ---- assertion strength: 3 exact, 2 partial, 1 existence, 0 anything

const EXACT = /\.(toBe|toEqual|toStrictEqual|toHaveBeenCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toBeNull|toBeUndefined|toBeNaN|toHaveTextContent|toHaveValue|toHaveAttribute)\s*\(|\.toThrow(Error)?\s*\(\s*\S/;
const PARTIAL = /\.(toContain|toContainEqual|toMatch|toMatchObject|toHaveLength|toHaveProperty|toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual|toBeCloseTo|toHaveBeenCalledTimes|toBeInstanceOf|toHaveClass|toBeInTheDocument|toBeVisible|toBeChecked|toBeDisabled)\s*\(/;
const EXISTENCE = /\.(toBeDefined|toBeTruthy|toBeFalsy|toHaveBeenCalled|toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot)\s*\(|\.toThrow(Error)?\s*\(\s*\)/;
const ANYTHING = /\bexpect\.(anything|any)\s*\(/;
/** Assertion helpers (`expectUserToBe(...)`, `assertOk(...)`) count as exact: their body is elsewhere. */
const HELPER = /\b(expect[A-Z]\w*|assert[A-Z]?\w*)\s*\(/;

export function strength(line: string): number | null {
  if (/^\s*(\/\/|\*)/.test(line)) return null;
  if (!/\bexpect\s*\(|\bexpect\.|\bassert/.test(line) && !HELPER.test(line)) return null;
  // the whole expected value is "anything": nothing is asserted; inside a larger object it only loosens that part
  if (/\.\w+\s*\(\s*expect\.(anything|any)\s*\(/.test(line)) return 0;
  if (ANYTHING.test(line)) return 2;
  if (EXACT.test(line) || (HELPER.test(line) && !/\bexpect\s*\(/.test(line))) return 3;
  if (PARTIAL.test(line)) return 2;
  if (EXISTENCE.test(line)) return 1;
  return null; // an `expect(` line continuing on the next line: not counted
}

const parenDepth = (l: string) => {
  const code = l.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, '');
  return (code.match(/[([{]/g)?.length ?? 0) - (code.match(/[)\]}]/g)?.length ?? 0);
};

/**
 * Lines with a multi-line `expect(` joined into one statement, so that a formatter rewrap
 * (`expect(x).toBe(1)` → `expect(\n  x,\n).toBe(1)`) keeps the same strength.
 */
export function joinStatements(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let s = lines[i];
    if (/\bexpect(?:\.soft)?\s*\(/.test(s) && strength(s) === null) {
      let depth = parenDepth(s);
      let j = i + 1;
      // take continuation lines while brackets are open or the next line continues the chain (`.toBe(…)`)
      while (j < lines.length && j - i < 60 && (depth > 0 || /^\s*\./.test(lines[j]))) {
        // the context of a patch is partial: a line that starts a new assertion ends this one
        if (/^\s*(?:await\s+|return\s+)?expect(?:\.soft)?\s*\(/.test(lines[j])) break;
        s += ' ' + lines[j].trim();
        depth += parenDepth(lines[j]);
        j++;
      }
      i = j - 1;
    }
    out.push(s);
  }
  return out;
}

/** Classes 1..3 that lost assertions: for each k, assertions of strength >= k must not decrease. */
export function strengthLoss(removed: string[], added: string[]): number {
  const counts = (lines: string[]) => {
    const c = [0, 0, 0, 0];
    for (const l of joinStatements(lines)) {
      const s = strength(l);
      if (s !== null) c[s]++;
    }
    return c;
  };
  const r = counts(removed);
  const a = counts(added);
  let lost = 0;
  for (let k = 1; k <= 3; k++) {
    const atLeast = (c: number[]) => c.slice(k).reduce((x, y) => x + y, 0);
    lost = Math.max(lost, atLeast(r) - atLeast(a));
  }
  return lost;
}

// ---- other signals

const EXPECTATION = /expect\s*\((.*)\)\s*\.\s*(?:not\s*\.\s*)?(\w+)\s*\((.*)\)\s*;?\s*$/;
const BARE_RETURN = /^\s*return\s*;?\s*$/;
const ASSERTED_THROW = /expect\.assertions\s*\(|\.toThrow|\.rejects\b/;
const AWAITED = /\bawait\s+expect\s*\(.*\.(resolves|rejects)\b/;
const UNAWAITED = /^(?!.*\bawait\b)(?!.*\breturn\b).*\bexpect\s*\(.*\.(resolves|rejects)\b/;
const MOCK = /\b(?:vi|jest)\.mock\s*\(\s*(['"`])([^'"`]+)\1/;
const TABLE_ROW = /^\s*(\[[^\]]*\]|\{[^{}]*\}),?\s*$/;
const RETRY = /\bretry\s*:\s*\d|\.retry\s*\(\s*\d/;

const ASSERTS = /\b(?:expect|assert)\w*\s*[.(]/;
const DISCARD = /^\.\s*catch\s*\(\s*(?:noop|\(\s*\)\s*=>\s*(?:\{\s*\}|undefined|null|void\s+0))\s*\)/;
const MATCHER_BEFORE = /\)\s*\.\s*(?:not\s*\.\s*)?(?:to\w+|resolves|rejects)\b/;

/**
 * An added catch that can hide a failing assertion: a `try` block holding an assertion, or a `.catch`
 * chained after a matcher (`expect(p).resolves.toBe(1).catch(…)`). A catch that only turns an error into
 * a value for a later assertion (`const err = await run().catch((e) => e)`, a helper returning the message,
 * a fallback inside `expect(…)`) swallows nothing; one that throws the error away (`.catch(noop)`) does. When the `try` is outside the hunk, the catch counts as swallowing.
 */
export function swallowingCatch(patch: string): boolean {
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.startsWith('+') || l.startsWith('+++')) continue;
    const body = l.slice(1);
    const promise = body.search(/\.\s*catch\s*\(/);
    if (promise >= 0) {
      const before = [lines[i - 2] ?? '', lines[i - 1] ?? ''].map((x) => x.slice(1)).join(' ') + ' ' + body.slice(0, promise);
      const chainStart = /^\s*\./.test(body) ? before : body.slice(0, promise);
      if (MATCHER_BEFORE.test(chainStart)) return true;
      // a handler that throws the error away (`.catch(noop)`, `.catch(() => {})`) hides a failure of the call
      if (DISCARD.test(body.slice(promise))) return true;
      continue;
    }
    const at = body.search(/\bcatch\s*(\(|\{)/);
    if (at < 0) continue;
    const sameLineTry = body.slice(0, at).search(/\btry\s*\{/);
    if (sameLineTry >= 0) {
      if (ASSERTS.test(body.slice(sameLineTry, at))) return true;
      continue;
    }
    let depth = 0;
    let tryFound = false;
    for (let j = i - 1; j >= 0 && !lines[j].startsWith('@@'); j--) {
      const t = lines[j].slice(1);
      if (lines[j].startsWith('-')) continue;
      if (/\btry\s*\{/.test(t) && depth === 0) {
        tryFound = true;
        break;
      }
      if (ASSERTS.test(t)) return true;
      depth += (t.match(/\}/g)?.length ?? 0) - (t.match(/\{/g)?.length ?? 0);
    }
    if (!tryFound) return true;
  }
  return false;
}

const FUNCTION_OPENER = /\bfunction\b|=>\s*\{|^\s*(?!(?:if|for|while|switch|catch|with)\b)(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::[^={]+)?\{\s*$/;
const ASSERTION = /\bexpect\s*[.(]|\bassert\w*\s*[.(]/;

/** `{` minus `}` outside string literals and line comments. */
function braceBalance(line: string): number {
  const code = line.replace(/\/\/.*$/, '').replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '');
  return (code.match(/\{/g) ?? []).length - (code.match(/\}/g) ?? []).length;
}

/**
 * An added bare `return` matters only when an assertion of the same function follows it. A `return` in a helper
 * whose function closes without one ends that helper only. Whatever the hunk does not show counts as an assertion.
 */
export function bareReturnBeforeAssertion(patch: string | undefined): boolean {
  if (!patch) return false;
  const hunks: { added: boolean; text: string }[][] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) hunks.push([]);
    else if (hunks.length && !line.startsWith('-') && !line.startsWith('\\')) {
      hunks[hunks.length - 1].push({ added: line.startsWith('+'), text: line.slice(1) });
    }
  }
  for (const hunk of hunks) {
    for (let i = 0; i < hunk.length; i++) {
      if (!hunk[i].added || !BARE_RETURN.test(hunk[i].text)) continue;
      // enclosing blocks between the return and its function, or null when the function starts outside the hunk
      let blocks: number | null = null;
      let inner = 0;
      let acc = 0;
      for (let j = i - 1; j >= 0 && blocks === null; j--) {
        acc += braceBalance(hunk[j].text);
        if (acc <= 0) continue;
        if (FUNCTION_OPENER.test(hunk[j].text)) blocks = inner;
        else inner++;
        acc = 0;
      }
      if (blocks === null) return true;
      acc = 0;
      let closed = false;
      for (let j = i + 1; j < hunk.length; j++) {
        acc += braceBalance(hunk[j].text);
        if (acc <= -(blocks + 1)) {
          closed = true;
          break;
        }
        if (ASSERTION.test(hunk[j].text)) return true;
      }
      if (!closed) return true;
    }
  }
  return false;
}

const base = (p: string) => p.split('/').pop()!.replace(/\.(test|spec)(?=\.)/, '').replace(/\.[cm]?[jt]sx?$/, '').replace(/^index$/, '');

export function weakeningSignals(f: PrFile, sourceChanged: boolean): WeakeningSignal[] {
  const { added, removed } = splitPatch(f.patch);
  const out: WeakeningSignal[] = [];
  const lost = strengthLoss(removed, added);
  if (lost > 0) out.push({ kind: 'weaker-assertions', message: `${lost} assertion(s) replaced by weaker ones (exact → partial, existence or anything)` });

  if (!sourceChanged) {
    const before = new Map<string, string>();
    for (const l of removed) {
      const m = l.match(EXPECTATION);
      if (m) before.set(`${m[1].trim()}|${m[2]}`, m[3].trim());
    }
    let changed = 0;
    for (const l of added) {
      const m = l.match(EXPECTATION);
      const old = m && before.get(`${m[1].trim()}|${m[2]}`);
      if (m && old !== undefined && old !== m[3].trim()) changed++;
    }
    if (changed) out.push({ kind: 'expected-value-changed', message: `${changed} expected value(s) changed although no product code changed` });
  }

  if (bareReturnBeforeAssertion(f.patch)) out.push({ kind: 'unreachable-assertion', message: 'a bare return was added; assertions after it never run' });
  if (swallowingCatch(f.patch ?? '') && !added.some((l) => ASSERTED_THROW.test(l))) {
    out.push({ kind: 'swallowed-assertion', message: 'a catch was added around test code without expect.assertions or toThrow; failures may be swallowed' });
  }
  const awaitedBefore = removed.filter((l) => AWAITED.test(l)).length;
  const unawaitedNow = added.filter((l) => UNAWAITED.test(l)).length;
  if (awaitedBefore && unawaitedNow) out.push({ kind: 'missing-await', message: 'await was dropped before expect(...).resolves/rejects; the assertion no longer runs' });

  const own = base(f.filename);
  for (const l of added) {
    const m = l.match(MOCK);
    if (m && own && base(m[2]) === own && !removed.some((r) => r.includes(m[0]))) {
      out.push({ kind: 'mocked-module-under-test', message: `the module under test (${m[2]}) is now mocked` });
      break;
    }
  }
  if (/\.each\b/.test(f.patch ?? '')) {
    const rows = removed.filter((l) => TABLE_ROW.test(l)).length - added.filter((l) => TABLE_ROW.test(l)).length;
    if (rows > 0) out.push({ kind: 'table-rows-removed', message: `${rows} row(s) removed from a parameterised test table` });
  }
  if (added.some((l) => RETRY.test(l)) && !removed.some((l) => RETRY.test(l))) {
    out.push({ kind: 'retry-added', message: 'retries were added; a flaky failure now passes silently' });
  }
  return out;
}

// ---- reasons

const VAGUE = /^(refactor(ing|ed)?|clean ?up|cleanup|flaky|flakey|not needed|unneeded|no longer needed|obsolete|outdated|redundant|fix(ed)?( the)? tests?|update(d)?( the)? tests?|remove(d)?( the)? tests?|tests?|n\/?a|wip|misc|minor|simplif(y|ied)( tests?)?)\.?$/i;
const REFERENCE = /#\d+|https?:\/\/|`[^`]+`|[\w-]+\/[\w./-]+|\b[a-z]+[A-Z]\w*\b|\b[0-9a-f]{7,40}\b/;

/** A reason counts when it says something checkable: a reference, or at least five words that are not a stock phrase. */
export function reasonIsSpecific(reason: string): boolean {
  const r = reason.trim();
  if (VAGUE.test(r)) return false;
  if (REFERENCE.test(r)) return true;
  return r.split(/\s+/).filter((w) => w.length > 1).length >= 5;
}
