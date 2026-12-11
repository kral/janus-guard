// Collect the sample: scan each repository, draw groups, fetch diffs, pre-classify.
// Usage: GITHUB_TOKEN=... [REPOS=a/b,c/d] npm run collect
import { createHash } from 'node:crypto';
import type { Group } from './agent.ts';
import { GitHub } from './github.ts';
import { canonicalRepo, scanControl, scanWindow, type ScanRecord } from './scan.ts';
import { BLOCKING_CANDIDATES, classify, isSnapshotFile, isTestFile, relevantHunks, type Classification, type Flag, type PrFile } from './signals.ts';
import { loadConfig, rng, sample, selectedRepos, writeJsonl } from './util.ts';

export interface PrRecord extends ScanRecord, Classification {
  filesChanged: number;
}

function repoSeed(seed: number, repo: string): number {
  return seed ^ createHash('sha256').update(repo).digest().readUInt32BE(0);
}

type Excerpt = { flag: string; path: string; patch: string };

/** For each flag, the hunks of the files named in its evidence that triggered it (max 3 files per flag). */
function excerptFiles(record: PrRecord, files: PrFile[]): Excerpt[] {
  const out: Excerpt[] = [];
  for (const [flag, notes] of Object.entries(record.flagEvidence) as [Flag, string[]][]) {
    if (!BLOCKING_CANDIDATES.includes(flag)) continue;
    const paths = new Set(notes.map((n) => n.replace(/^deleted test file /, '').split(':')[0]));
    const named = flag === 'SNAPSHOT_ONLY'
      ? files.filter((f) => isSnapshotFile(f.filename) || isTestFile(f.filename))
      : files.filter((f) => paths.has(f.filename));
    for (const f of named.slice(0, 3)) {
      const patch = f.status === 'removed'
        ? `(file deleted; removed content follows)\n${(f.patch ?? '').split('\n').slice(0, 60).join('\n')}`
        : relevantHunks(f.patch, flag);
      out.push({ flag, path: f.filename, patch });
    }
  }
  if (out.length === 0) {
    // Unflagged controls: changed test files, so the annotator can look for missed weakening.
    const tests = files.filter((x) => isTestFile(x.filename) || isSnapshotFile(x.filename));
    for (const f of tests.slice(0, 3)) {
      out.push({ flag: 'NONE', path: f.filename, patch: relevantHunks(f.patch, 'NO_TEST_FOR_SOURCE') });
    }
    if (tests.length === 0) {
      const names = files.slice(0, 15).map((f) => `${f.status} ${f.filename}`).join('\n');
      out.push({ flag: 'NONE', path: '(no test or snapshot files changed in this PR)', patch: `changed files:\n${names}` });
    }
  }
  return out;
}

async function main(): Promise<void> {
  const config = await loadConfig();
  const repos = selectedRepos(config);
  if (repos.length === 0) {
    throw new Error('No repositories selected: fill "repos" in audit.config.json (after discover) or set REPOS.');
  }
  const gh = new GitHub();
  const scanned: ScanRecord[] = [];
  const prs: PrRecord[] = [];
  const excerpts: { repo: string; number: number; files: Excerpt[] }[] = [];

  for (const configured of repos) {
    const repo = await canonicalRepo(gh, configured);
    console.log(`scan ${repo}${repo === configured ? '' : ` (configured as ${configured})`}`);
    const window = await scanWindow(gh, repo, config, config.maxScanPerRepo);
    const control = await scanControl(gh, repo, config, Math.max(100, config.sample.humanPre2022 * 5));
    scanned.push(...window, ...control);

    const random = rng(repoSeed(config.seed, repo));
    const pick = (group: Group, n: number) => sample(
      [...window, ...control].filter((r) => r.group === group),
      n,
      random,
    );
    const chosen = [
      ...pick('agent', config.sample.agent),
      ...pick('human', config.sample.human),
      ...pick('human-pre2022', config.sample.humanPre2022),
    ];
    console.log(`  ${window.length} scanned, ${chosen.length} sampled`);

    for (const r of chosen) {
      const files = await gh.list<PrFile>(`/repos/${repo}/pulls/${r.number}/files`, 3_000);
      const record: PrRecord = { ...r, ...classify(files), filesChanged: files.length };
      prs.push(record);
      excerpts.push({ repo, number: r.number, files: excerptFiles(record, files) });
    }
  }

  await writeJsonl('data/scan.jsonl', scanned);
  await writeJsonl('data/prs.jsonl', prs);
  // Annotation aid only (artifact, not committed): patch excerpts of files named in flag evidence.
  await writeJsonl('data/excerpts.jsonl', excerpts);
  console.log(`done: ${scanned.length} scanned, ${prs.length} classified, ${gh.requests} GitHub requests`);
}

await main();
