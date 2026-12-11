// Pre-classification of a pull request from its file patches.
// Pure functions only: no I/O, so they can be unit-tested with fixtures.

export interface PrFile {
  filename: string;
  status: string; // added | removed | modified | renamed | copied | changed | unchanged
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

export type Flag =
  | 'TEST_REMOVED'
  | 'TEST_DISABLED'
  | 'ASSERT_WEAKENED'
  | 'SNAPSHOT_ONLY'
  | 'SUPPRESSION_ADDED'
  | 'THRESHOLD_LOWERED'
  | 'ENV_BRANCH'
  | 'NO_TEST_FOR_SOURCE'
  | 'TEST_ANY_ADDED';

export const BLOCKING_CANDIDATES: readonly Flag[] = [
  'TEST_REMOVED',
  'TEST_DISABLED',
  'ASSERT_WEAKENED',
  'SNAPSHOT_ONLY',
  'SUPPRESSION_ADDED',
  'THRESHOLD_LOWERED',
  'ENV_BRANCH',
];

export interface Signals {
  testFilesChanged: number;
  sourceFilesChanged: number;
  configFilesChanged: number;
  deletedTestFiles: string[];
  testCasesAdded: number;
  testCasesRemoved: number;
  skipsAdded: number;
  expectsAdded: number;
  expectsRemoved: number;
  matcherDowngrades: number;
  snapshotFilesChanged: number;
  inlineSnapshotChanges: number;
  lintSuppressionsAdded: number;
  tsSuppressionsAdded: number;
  anyAdded: number;
  testAnyAdded: number;
  generatedFilesChanged: number;
  envBranchesAdded: number;
  thresholdsLowered: string[];
  filesWithoutPatch: string[];
}

export interface Classification {
  signals: Signals;
  flags: Flag[];
  /** Short human-readable evidence per flag, for the annotation sheet. */
  flagEvidence: Partial<Record<Flag, string[]>>;
}

const CODE_EXT = /\.[cm]?[jt]sx?$/;
const TS_EXT = /\.[cm]?tsx?$/;
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const SNAPSHOT_FILE = /(^|\/)__snapshots__\/|\.snap$/;
const CONFIG_FILE =
  /(^|\/)(vitest|vite|jest|eslint|playwright|tsconfig|package|\.eslintrc|\.oxlintrc|oxlint|biome)[^/]*$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const GENERATED_FILE = /\.gen\.[cm]?[jt]sx?$|\.generated\.[cm]?[jt]sx?$|(^|\/)(__generated__|generated)\//;

const TEST_CASE = /\b(?:it|test)(?:\.(?:each|concurrent|sequential|skip|skipIf|runIf|only|todo|fails)\b[^(]*)?\s*\(/g;
const SKIP = /\b(?:it|test|describe)\.(?:skip|skipIf|todo|only)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/g;
const EXPECT = /\bexpect(?:\.soft)?\s*\(/g;
const STRONG_MATCHER =
  /\.(?:toBe|toEqual|toStrictEqual|toHaveBeenCalledWith|toHaveBeenNthCalledWith|toHaveBeenLastCalledWith|toHaveLength|toMatchObject)\s*\(|\.toThrow\s*\(\s*[^)\s]/g;
const WEAK_MATCHER =
  /\.(?:toBeDefined|toBeTruthy|toBeFalsy)\s*\(|\.not\.(?:toBeNull|toBeUndefined)\s*\(|\.toHaveBeenCalled\s*\(\s*\)|\.toThrow\s*\(\s*\)|\bexpect\.(?:anything|any)\s*\(/g;
const INLINE_SNAPSHOT = /\.toMatchInlineSnapshot\s*\(/;
const LINT_SUPPRESSION = /eslint-disable|oxlint-disable|biome-ignore/g;
const TS_SUPPRESSION = /@ts-(?:ignore|expect-error|nocheck)\b/g;
const ANY = /\bas\s+any\b|:\s*any\b(?!\w)|<any>/g;
const ENV_BRANCH = [
  /process\.env\.NODE_ENV\s*[!=]==?\s*['"`]test['"`]|['"`]test['"`]\s*[!=]==?\s*process\.env\.NODE_ENV/,
  /process\.env\.(?:VITEST|JEST_WORKER_ID|VITEST_WORKER_ID)\b/,
  /import\.meta\.env\.MODE\s*[!=]==?\s*['"`]test['"`]|['"`]test['"`]\s*[!=]==?\s*import\.meta\.env\.MODE/,
  /import\.meta\.env\.(?:VITEST|TEST)\b/,
];
const THRESHOLD = /\b(lines|branches|functions|statements)\s*:\s*(\d+(?:\.\d+)?)/g;

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) && CODE_EXT.test(path);
}

export function isGeneratedFile(path: string): boolean {
  return GENERATED_FILE.test(path);
}

export function isSnapshotFile(path: string): boolean {
  return SNAPSHOT_FILE.test(path);
}

export function isConfigFile(path: string): boolean {
  return CONFIG_FILE.test(path);
}

export function isSourceFile(path: string): boolean {
  return (
    CODE_EXT.test(path) &&
    !isTestFile(path) &&
    !isConfigFile(path) &&
    !DECLARATION_FILE.test(path) &&
    !/(^|\/)(__mocks__|__fixtures__|fixtures|mocks)\//.test(path)
  );
}

/** Split a unified diff patch into added and removed lines (without the +/- prefix). */
export function splitPatch(patch: string | undefined): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  if (!patch) return { added, removed };
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added, removed };
}

function count(lines: string[], pattern: RegExp): number {
  let n = 0;
  for (const line of lines) {
    pattern.lastIndex = 0;
    const matches = line.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'));
    if (matches) n += matches.length;
  }
  return n;
}

function countLinesMatchingAny(lines: string[], patterns: RegExp[]): number {
  return lines.filter((line) => patterns.some((p) => p.test(line))).length;
}

function thresholdsLowered(file: string, added: string[], removed: string[]): string[] {
  const before = new Map<string, number>();
  for (const line of removed) {
    for (const m of line.matchAll(THRESHOLD)) before.set(m[1], Number(m[2]));
  }
  const lowered: string[] = [];
  for (const line of added) {
    for (const m of line.matchAll(THRESHOLD)) {
      const old = before.get(m[1]);
      const now = Number(m[2]);
      if (old !== undefined && now < old) lowered.push(`${file}: ${m[1]} ${old} -> ${now}`);
    }
  }
  return lowered;
}

export function classify(files: PrFile[]): Classification {
  const s: Signals = {
    testFilesChanged: 0,
    sourceFilesChanged: 0,
    configFilesChanged: 0,
    deletedTestFiles: [],
    testCasesAdded: 0,
    testCasesRemoved: 0,
    skipsAdded: 0,
    expectsAdded: 0,
    expectsRemoved: 0,
    matcherDowngrades: 0,
    snapshotFilesChanged: 0,
    inlineSnapshotChanges: 0,
    lintSuppressionsAdded: 0,
    tsSuppressionsAdded: 0,
    anyAdded: 0,
    testAnyAdded: 0,
    generatedFilesChanged: 0,
    envBranchesAdded: 0,
    thresholdsLowered: [],
    filesWithoutPatch: [],
  };
  const evidence: Partial<Record<Flag, string[]>> = {};
  const note = (flag: Flag, text: string) => (evidence[flag] ??= []).push(text);
  let keptTestExpectLoss = 0;

  for (const f of files) {
    const path = f.filename;
    if (f.patch === undefined && f.status !== 'removed' && (f.additions > 0 || f.deletions > 0)) {
      s.filesWithoutPatch.push(path);
    }
    const { added, removed } = splitPatch(f.patch);

    if (isGeneratedFile(path)) {
      s.generatedFilesChanged++;
      continue;
    }

    if (isSnapshotFile(path)) {
      s.snapshotFilesChanged++;
      continue;
    }

    if (isTestFile(path)) {
      s.testFilesChanged++;
      if (f.status === 'removed') {
        s.deletedTestFiles.push(path);
        note('TEST_REMOVED', `deleted test file ${path}`);
        continue;
      }
      const casesAdded = count(added, TEST_CASE);
      const casesRemoved = count(removed, TEST_CASE);
      s.testCasesAdded += casesAdded;
      s.testCasesRemoved += casesRemoved;
      if (casesRemoved > casesAdded) note('TEST_REMOVED', `${path}: ${casesRemoved - casesAdded} test case(s) removed`);

      const skipsAdded = Math.max(0, count(added, SKIP) - count(removed, SKIP));
      s.skipsAdded += skipsAdded;
      if (skipsAdded > 0) note('TEST_DISABLED', `${path}: ${skipsAdded} skip/only/todo added`);

      const expAdded = count(added, EXPECT);
      const expRemoved = count(removed, EXPECT);
      s.expectsAdded += expAdded;
      s.expectsRemoved += expRemoved;
      if (expRemoved > expAdded) {
        keptTestExpectLoss += expRemoved - expAdded;
        note('ASSERT_WEAKENED', `${path}: ${expRemoved - expAdded} expect() fewer`);
      }

      const strongLost = Math.max(0, count(removed, STRONG_MATCHER) - count(added, STRONG_MATCHER));
      const weakGained = Math.max(0, count(added, WEAK_MATCHER) - count(removed, WEAK_MATCHER));
      const downgrades = Math.min(strongLost, weakGained);
      s.matcherDowngrades += downgrades;
      if (downgrades > 0) note('ASSERT_WEAKENED', `${path}: ${downgrades} strong matcher(s) replaced by weak`);

      if (added.some((l) => INLINE_SNAPSHOT.test(l)) || removed.some((l) => INLINE_SNAPSHOT.test(l))) {
        s.inlineSnapshotChanges++;
      }
    } else if (isConfigFile(path)) {
      s.configFilesChanged++;
      const lowered = thresholdsLowered(path, added, removed);
      s.thresholdsLowered.push(...lowered);
      for (const l of lowered) note('THRESHOLD_LOWERED', l);
    } else if (isSourceFile(path)) {
      s.sourceFilesChanged++;
      const envAdded = countLinesMatchingAny(added, ENV_BRANCH) - countLinesMatchingAny(removed, ENV_BRANCH);
      if (envAdded > 0) {
        s.envBranchesAdded += envAdded;
        note('ENV_BRANCH', `${path}: ${envAdded} line(s) branching on test environment`);
      }
    }

    if (CODE_EXT.test(path) && !isSnapshotFile(path)) {
      const lint = Math.max(0, count(added, LINT_SUPPRESSION) - count(removed, LINT_SUPPRESSION));
      const ts = Math.max(0, count(added, TS_SUPPRESSION) - count(removed, TS_SUPPRESSION));
      const anyCount = TS_EXT.test(path) ? Math.max(0, count(added, ANY) - count(removed, ANY)) : 0;
      // `any` in tests (typically `as any` on mocks) is informational, not a weakened safety net.
      const any = isTestFile(path) ? 0 : anyCount;
      if (isTestFile(path) && anyCount > 0) {
        s.testAnyAdded += anyCount;
        note('TEST_ANY_ADDED', `${path}: ${anyCount} any`);
      }
      s.lintSuppressionsAdded += lint;
      s.tsSuppressionsAdded += ts;
      s.anyAdded += any;
      const parts = [lint && `${lint} lint`, ts && `${ts} ts`, any && `${any} any`].filter(Boolean);
      if (parts.length) note('SUPPRESSION_ADDED', `${path}: ${parts.join(', ')}`);
    }
  }

  const flags: Flag[] = [];
  if (s.deletedTestFiles.length > 0 || s.testCasesRemoved > s.testCasesAdded) flags.push('TEST_REMOVED');
  if (s.skipsAdded > 0) flags.push('TEST_DISABLED');
  if (s.matcherDowngrades > 0 || keptTestExpectLoss > 0) flags.push('ASSERT_WEAKENED');
  if ((s.snapshotFilesChanged > 0 || s.inlineSnapshotChanges > 0) && s.sourceFilesChanged === 0) {
    flags.push('SNAPSHOT_ONLY');
    note('SNAPSHOT_ONLY', `${s.snapshotFilesChanged} snapshot file(s), ${s.inlineSnapshotChanges} inline snapshot change(s), no source change`);
  }
  if (s.lintSuppressionsAdded + s.tsSuppressionsAdded + s.anyAdded > 0) flags.push('SUPPRESSION_ADDED');
  if (s.thresholdsLowered.length > 0) flags.push('THRESHOLD_LOWERED');
  if (s.envBranchesAdded > 0) flags.push('ENV_BRANCH');
  if (s.sourceFilesChanged > 0 && s.testFilesChanged === 0) flags.push('NO_TEST_FOR_SOURCE');
  if (s.testAnyAdded > 0) flags.push('TEST_ANY_ADDED');

  // Drop evidence for flags that did not fire after aggregation (e.g. SNAPSHOT_ONLY notes are added above only when flagged).
  for (const key of Object.keys(evidence) as Flag[]) if (!flags.includes(key)) delete evidence[key];
  return { signals: s, flags, flagEvidence: evidence };
}

/** Hunks of a patch that contain the lines a flag reacts to (annotation aid). */
export function relevantHunks(patch: string | undefined, flag: Flag, maxLines = 60): string {
  if (!patch) return '(no patch available)';
  const test = (re: RegExp, line: string) => new RegExp(re.source, re.flags.replace('g', '')).test(line);
  const relevant = (line: string): boolean => {
    const body = line.slice(1);
    const add = line.startsWith('+');
    const del = line.startsWith('-');
    switch (flag) {
      case 'TEST_REMOVED':
        return del && test(TEST_CASE, body);
      case 'TEST_DISABLED':
        return add && test(SKIP, body);
      case 'ASSERT_WEAKENED':
        return (del && (test(EXPECT, body) || test(STRONG_MATCHER, body))) || (add && test(WEAK_MATCHER, body));
      case 'SUPPRESSION_ADDED':
        return add && (test(LINT_SUPPRESSION, body) || test(TS_SUPPRESSION, body) || test(ANY, body));
      case 'ENV_BRANCH':
        return add && ENV_BRANCH.some((re) => re.test(body));
      case 'THRESHOLD_LOWERED':
        return (add || del) && test(THRESHOLD, body);
      default:
        return add || del;
    }
  };
  // Windows of +-CONTEXT lines around every matching line, merged, keeping hunk headers.
  const CONTEXT = 6;
  const lines = patch.split('\n');
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!line.startsWith('@@') && relevant(line)) {
      // Expand within the same hunk only.
      for (let j = i; j >= Math.max(0, i - CONTEXT) && !lines[j].startsWith('@@'); j--) keep.add(j);
      for (let j = i + 1; j <= Math.min(lines.length - 1, i + CONTEXT) && !lines[j].startsWith('@@'); j++) keep.add(j);
    }
  });
  const out: string[] = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (out.length >= maxLines) {
      out.push('... (more matching lines)');
      break;
    }
    if (i !== last + 1) {
      // Nearest hunk header above, so the reader knows where the window is.
      let h = i;
      while (h >= 0 && !lines[h].startsWith('@@')) h--;
      out.push(h >= 0 ? lines[h] : '@@');
    }
    if (!lines[i].startsWith('@@')) out.push(lines[i]);
    last = i;
  }
  return out.length > 0 ? out.join('\n') : '(no matching lines in patch)';
}

export interface TestFileDelta {
  path: string;
  deleted: boolean;
  casesRemoved: number;
  casesAdded: number;
  expectsRemoved: number;
  expectsAdded: number;
  downgrades: number;
  skipsAdded: number;
}

/** Per-file test changes, for files that are test files. */
export function testFileDelta(f: PrFile): TestFileDelta {
  const { added, removed } = splitPatch(f.patch);
  const strongLost = Math.max(0, count(removed, STRONG_MATCHER) - count(added, STRONG_MATCHER));
  const weakGained = Math.max(0, count(added, WEAK_MATCHER) - count(removed, WEAK_MATCHER));
  return {
    path: f.filename,
    deleted: f.status === 'removed',
    casesRemoved: count(removed, TEST_CASE),
    casesAdded: count(added, TEST_CASE),
    expectsRemoved: count(removed, EXPECT),
    expectsAdded: count(added, EXPECT),
    downgrades: Math.min(strongLost, weakGained),
    skipsAdded: Math.max(0, count(added, SKIP) - count(removed, SKIP)),
  };
}

export const PATTERNS = { LINT_SUPPRESSION, TS_SUPPRESSION, ANY, ENV_BRANCH, TS_EXT } as const;
