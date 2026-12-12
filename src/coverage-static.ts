// "Is the removed behaviour tested elsewhere?" – a static answer from the repository at the new commit.
//
// From the removed (or weakened) test lines we take the assertions: the call under test inside expect(...)
// and the expected value. Then we search the test files of the new tree for the same call with the same
// expected value (strong), or for a call of the same function at all (weak). No code is executed.
import { execFileSync } from 'node:child_process';
import { strength } from './weakening.ts';

export interface Assertion {
  line: string;
  callee: string; // function or method name called inside expect(...)
  call: string; // normalised text of the call
  matcher: string;
  expected: string; // normalised expected value
}

export interface CoverageHit {
  strength: 'strong' | 'weak';
  file: string;
  line: number;
  text: string;
}

export type CoverageLookup = (removedTestLines: string[], testFile: string) => { strong: CoverageHit[]; weak: CoverageHit[]; assertions: number };

const EXPECT_LINE = /expect\s*\(\s*(?:await\s+)?([A-Za-z_$][\w$.]*)\s*\((.*?)\)\s*\)\s*\.(?:resolves\.|rejects\.)?(?:not\.)?(\w+)\s*\((.*)\)\s*;?\s*$/;
const ASSERT_LINE = /assert(?:\.\w+)?\s*\(\s*(?:await\s+)?([A-Za-z_$][\w$.]*)\s*\((.*?)\)\s*,\s*(.*)\)\s*;?\s*$/;
const norm = (s: string) => s.replace(/\s+/g, '').replace(/["'`]/g, "'").replace(/,\)/g, ')').replace(/;$/, '');
const TEST_GLOBS = ['*.test.*', '*.spec.*', '*__tests__*'];
const GENERIC = new Set(['expect', 'assert', 'render', 'screen', 'JSON.stringify', 'JSON.parse', 'Object.keys', 'String', 'Number', 'Boolean']);

export function assertionsOf(lines: string[]): Assertion[] {
  const out: Assertion[] = [];
  for (const raw of lines) {
    const l = raw.replace(/^[+-]/, '').trim();
    let m = l.match(EXPECT_LINE);
    if (m) {
      const callee = m[1].split('.').pop()!;
      if (!GENERIC.has(m[1])) out.push({ line: l, callee, call: norm(`${m[1]}(${m[2]})`), matcher: m[3], expected: norm(m[4]) });
      continue;
    }
    m = l.match(ASSERT_LINE);
    if (m && !GENERIC.has(m[1])) out.push({ line: l, callee: m[1].split('.').pop()!, call: norm(`${m[1]}(${m[2]})`), matcher: 'assert', expected: norm(m[3]) });
  }
  return out;
}

/** Lookup over `git grep` at `ref` in `cwd`; the file itself counts too (other tests in it may remain). */
export function gitCoverageLookup(cwd: string, ref: string): CoverageLookup {
  const cache = new Map<string, { file: string; line: number; text: string }[]>();
  const grep = (word: string) => {
    if (!cache.has(word)) {
      let out = '';
      try {
        out = execFileSync('git', ['grep', '-n', '-w', '-F', word, ...(ref ? [ref] : []), '--', ...TEST_GLOBS], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      } catch {
        out = ''; // no match
      }
      cache.set(
        word,
        out
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const parts = l.split(':');
            if (ref) parts.shift(); // "<ref>:" prefix
            const [file, line, ...rest] = parts;
            return { file, line: Number(line), text: rest.join(':') };
          }),
      );
    }
    return cache.get(word)!;
  };
  return (removed) => {
    const assertions = assertionsOf(removed);
    const strong: CoverageHit[] = [];
    const weak: CoverageHit[] = [];
    for (const a of assertions) {
      const hits = grep(a.callee);
      const same = hits.filter((h) => {
        const b = assertionsOf([h.text])[0];
        return b && b.call === a.call && b.expected === a.expected;
      });
      if (same.length) strong.push({ strength: 'strong', ...same[0] });
      else {
        // the same function asserted at least as strongly (a weaker rewrite of the removed line does not count)
        const need = strength(a.line) ?? 0;
        const h = hits.find((x) => /expect|assert/.test(x.text) && (strength(x.text) ?? 0) >= need);
        if (h) weak.push({ strength: 'weak', ...h });
      }
    }
    return { strong, weak, assertions: assertions.length };
  };
}

/** Summary used by the evidence rules: every removed assertion has a strong twin → covered. */
export function coverageVerdict(r: ReturnType<CoverageLookup>): { covered: 'yes' | 'partly' | 'no' | 'unknown'; where?: CoverageHit } {
  if (r.assertions === 0) return { covered: 'unknown' };
  if (r.strong.length === r.assertions) return { covered: 'yes', where: r.strong[0] };
  if (r.strong.length + r.weak.length > 0) return { covered: 'partly', where: r.strong[0] ?? r.weak[0] };
  return { covered: 'no' };
}
