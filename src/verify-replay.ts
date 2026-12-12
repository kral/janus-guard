// Run `verify` over the merged history of one repository (used by .github/workflows/verify-replay.yml).
//
// Env: REPO (owner/name, already cloned into REPO_DIR and installed), REPO_DIR, PACKAGE (dir or "auto"),
//      TEST_CMD (with {file}), MAX_COMMITS (default 60), TIMEOUT_S (default 180).
// Only first-parent commits that touch product code or tests are verified. Commits that change a lockfile
// are skipped: the installed dependencies would not match them.
// Output: data/verify-<repo>.jsonl and reports/verify-<repo>.md (aggregate; links only for the owner's repos).
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { verify, type Check } from './verify.ts';
import { isSourceFile, isTestFile } from './signals.ts';

const repo = process.env.REPO ?? '';
const dir = process.env.REPO_DIR ?? '';
const pkg = process.env.PACKAGE || 'auto';
const testCmd = process.env.TEST_CMD || 'npx vitest run {file}';
const max = Number(process.env.MAX_COMMITS || 60);
const timeoutS = Number(process.env.TIMEOUT_S || 180);
const coverage = process.env.COVERAGE === '1';
const suiteCmd = process.env.SUITE_CMD || undefined;
const own = repo.startsWith('kral/');
if (!repo || !dir) throw new Error('REPO and REPO_DIR are required');

const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const LOCK = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;

interface Row {
  sha: string;
  subject: string;
  agent: boolean;
  checks: Check[];
}
const rows: Row[] = [];
// SINCE (e.g. "26 hours ago") limits a nightly run to what was merged since the previous one
const since = process.env.SINCE ? [`--since=${process.env.SINCE}`] : [];
const commits = git(['log', '--first-parent', '--format=%H', `-n${max * 4}`, ...since]).trim().split('\n').filter(Boolean);
let skippedLock = 0;
for (const sha of commits) {
  if (rows.length >= max) break;
  let names: string[];
  try {
    names = git(['diff', '--name-only', `${sha}^`, sha]).trim().split('\n').filter(Boolean);
  } catch {
    continue; // shallow boundary
  }
  if (!names.some((n) => isTestFile(n) || isSourceFile(n))) continue;
  if (coverage && !names.some((n) => isTestFile(n))) continue; // coverage runs cost a full suite: only commits that touch tests
  if (names.some((n) => LOCK.test(n))) {
    skippedLock++;
    continue;
  }
  const message = git(['log', '-1', '--format=%B', sha]);
  const t0 = Date.now();
  let checks: Check[];
  try {
    checks = verify({ cwd: dir, base: `${sha}^`, head: sha, pkg, testCmd, timeoutS, declarations: [message], coverage, suiteCmd });
  } catch (e) {
    console.warn(`${sha.slice(0, 7)}: ${(e as Error).message.split('\n')[0]}`);
    continue;
  }
  rows.push({ sha, subject: message.split('\n')[0], agent: /co-authored-by:.*(claude|copilot|cursor|devin|codex)|noreply@anthropic\.com|generated with/i.test(message), checks });
  console.log(`${sha.slice(0, 7)} ${((Date.now() - t0) / 1000).toFixed(0)} s ${checks.map((c) => `${c.kind[0]}:${c.verdict}/${c.outcome}`).join(' ')}`);
}

const slug = repo.replace('/', '__');
await mkdir('data', { recursive: true });
await mkdir('reports', { recursive: true });
await writeFile(`data/verify-${slug}.jsonl`, rows.map((r) => JSON.stringify({ repo, ...r })).join('\n') + '\n');

const all = rows.flatMap((r) => r.checks.map((c) => ({ ...c, r })));
const count = (f: (c: (typeof all)[number]) => boolean) => all.filter(f).length;
const pct = (k: number, n: number) => (n ? `${k}/${n} = ${Math.round((100 * k) / n)} %` : '–');
const old = all.filter((c) => c.kind === 'old-tests-on-new-code' && !c.message.startsWith('skipped'));
const neu = all.filter((c) => c.kind === 'new-tests-on-old-code' && c.file !== '(none)');
const lines = [
  `# verify replay: ${repo}`,
  '',
  `${rows.length} commits verified (first-parent, touching code or tests); ${skippedLock} skipped because they changed a lockfile.`,
  `Test command: \`${testCmd}\`, package: ${pkg}.`,
  '',
  '| check | result | count |',
  '|---|---|---|',
  `| sanity | merged test does not pass in this environment (skipped) | ${count((c) => c.message.startsWith('skipped'))} |`,
  `| old tests on new code | still pass (nothing lost) | ${count((c) => c.kind === 'old-tests-on-new-code' && c.outcome === 'pass')} |`,
  `| old tests on new code | cannot load (tested code gone) | ${count((c) => c.kind === 'old-tests-on-new-code' && c.outcome === 'cannot-load')} |`,
  `| old tests on new code | **fail: behaviour the old test pinned changed** | ${count((c) => c.kind === 'old-tests-on-new-code' && c.outcome === 'fail' && !c.message.startsWith('skipped'))} |`,
  `| new tests on old code | red (pin the change) | ${count((c) => c.kind === 'new-tests-on-old-code' && c.verdict === 'ok')} |`,
  `| new tests on old code | green (would not notice a revert) | ${count((c) => c.kind === 'new-tests-on-old-code' && c.verdict === 'warning' && c.file !== '(none)')} |`,
  `| code changed without any test change | – | ${count((c) => c.file === '(none)')} |`,
  `| coverage | code only the old test exercised is no longer exercised | ${count((c) => c.kind === 'coverage-lost' && c.verdict === 'error')} |`,
  `| coverage | everything still exercised | ${count((c) => c.kind === 'coverage-lost' && c.verdict === 'ok')} |`,
  '',
  `Old tests failing on new code: ${pct(old.filter((c) => c.outcome === 'fail').length, old.length)} of runnable old-test checks.`,
  `New tests red on old code: ${pct(neu.filter((c) => c.verdict === 'ok').length, neu.length)} of runnable new-test checks.`,
  '',
  '| commits | agent-marked | other |',
  '|---|---|---|',
  `| with an old test failing on new code | ${rows.filter((r) => r.agent && r.checks.some((c) => c.verdict === 'error' || (c.kind === 'old-tests-on-new-code' && c.outcome === 'fail' && !c.message.startsWith('skipped')))).length}/${rows.filter((r) => r.agent).length} | ${rows.filter((r) => !r.agent && r.checks.some((c) => c.verdict === 'error' || (c.kind === 'old-tests-on-new-code' && c.outcome === 'fail' && !c.message.startsWith('skipped')))).length}/${rows.filter((r) => !r.agent).length} |`,
  `| code changed without any test change | ${rows.filter((r) => r.agent && r.checks.some((c) => c.file === '(none)')).length}/${rows.filter((r) => r.agent).length} | ${rows.filter((r) => !r.agent && r.checks.some((c) => c.file === '(none)')).length}/${rows.filter((r) => !r.agent).length} |`,
];
if (own) {
  lines.push('', '## Old tests failing on new code', '');
  for (const c of all.filter((c) => c.kind === 'old-tests-on-new-code' && c.outcome === 'fail' && !c.message.startsWith('skipped'))) {
    lines.push(`- [${c.r.sha.slice(0, 7)}](https://github.com/${repo}/commit/${c.r.sha}) ${c.r.subject} – \`${c.file}\` (${c.verdict})`);
  }
  lines.push('', '## Coverage lost', '');
  for (const c of all.filter((c) => c.kind === 'coverage-lost' && c.verdict === 'error')) {
    lines.push(`- [${c.r.sha.slice(0, 7)}](https://github.com/${repo}/commit/${c.r.sha}) ${c.r.subject} – \`${c.file}\`: ${c.message.replace(/^code exercised by the old test is no longer exercised by any test: /, '')}`);
  }
}
await writeFile(`reports/verify-${slug}.md`, lines.join('\n') + '\n');
console.log(lines.join('\n'));
