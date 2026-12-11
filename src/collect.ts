// Collect the sample: scan each repository, draw groups, fetch diffs, pre-classify.
// Usage: GITHUB_TOKEN=... [REPOS=a/b,c/d] npm run collect
import { createHash } from 'node:crypto';
import type { Group } from './agent.ts';
import { GitHub } from './github.ts';
import { canonicalRepo, scanControl, scanWindow, type ScanRecord } from './scan.ts';
import { classify, isSnapshotFile, isTestFile, type Classification, type PrFile } from './signals.ts';
import { loadConfig, rng, sample, selectedRepos, writeJsonl } from './util.ts';

export interface PrRecord extends ScanRecord, Classification {
  filesChanged: number;
}

function repoSeed(seed: number, repo: string): number {
  return seed ^ createHash('sha256').update(repo).digest().readUInt32BE(0);
}

const EXCERPT_LINES = 80;

/** Patches of files named in flag evidence, or of changed test files when nothing was flagged. */
function excerptFiles(record: PrRecord, files: PrFile[]): { path: string; patch: string }[] {
  const named = new Set(
    Object.values(record.flagEvidence)
      .flat()
      .map((e) => (e ?? '').split(':')[0]),
  );
  const chosen = files.filter((f) => named.has(f.filename));
  const pool = chosen.length > 0 ? chosen : files.filter((f) => isTestFile(f.filename) || isSnapshotFile(f.filename));
  return pool.slice(0, 4).map((f) => {
    const lines = (f.patch ?? `(no patch, status ${f.status})`).split('\n');
    const cut = lines.length > EXCERPT_LINES ? [...lines.slice(0, EXCERPT_LINES), `... (${lines.length - EXCERPT_LINES} more lines)`] : lines;
    return { path: f.filename, patch: cut.join('\n') };
  });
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
  const excerpts: { repo: string; number: number; files: { path: string; patch: string }[] }[] = [];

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
