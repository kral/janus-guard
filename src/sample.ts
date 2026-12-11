// Build the blinded annotation sheet from data/prs.jsonl.
// annotation/annotations.csv: one row per (PR, flag), no author/branch/group columns.
// annotation/key.csv: id -> group/agent mapping, not shown to annotators.
import { mkdir, writeFile } from 'node:fs/promises';
import type { PrRecord } from './collect.ts';
import { BLOCKING_CANDIDATES } from './signals.ts';
import { csvCell, loadConfig, readJsonl, rng, sample } from './util.ts';

const UNFLAGGED_PER_REPO = 10;
const DOUBLE_CODED_SHARE = 0.2;

async function main(): Promise<void> {
  const config = await loadConfig();
  const prs = await readJsonl<PrRecord>('data/prs.jsonl');
  const random = rng(config.seed);
  const ids = new Map<string, string>();
  for (const pr of sample(prs, prs.length, random)) {
    ids.set(`${pr.repo}#${pr.number}`, `P${String(ids.size + 1).padStart(4, '0')}`);
  }

  const flagged = prs.filter((p) => p.flags.some((f) => BLOCKING_CANDIDATES.includes(f)));
  const doubleCoded = new Set(sample(flagged, Math.ceil(flagged.length * DOUBLE_CODED_SHARE), random).map((p) => p.url));
  const unflagged: PrRecord[] = [];
  for (const repo of new Set(prs.map((p) => p.repo))) {
    const pool = prs.filter((p) => p.repo === repo && !flagged.includes(p));
    for (const p of sample(pool, UNFLAGGED_PER_REPO, random)) {
      unflagged.push(p);
      doubleCoded.add(p.url);
    }
  }

  const header = ['id', 'diff_url', 'flag', 'evidence', 'double_coded', 'label_a', 'label_b', 'label_final', 'notes'];
  const rows: string[][] = [];
  for (const pr of sample([...flagged, ...unflagged], flagged.length + unflagged.length, random)) {
    const id = ids.get(`${pr.repo}#${pr.number}`)!;
    const flags = pr.flags.filter((f) => BLOCKING_CANDIDATES.includes(f));
    const entries = flags.length > 0 ? flags.map((f) => [f, (pr.flagEvidence[f] ?? []).join(' | ')]) : [['NONE', 'no automated flag: record any missed weakening as missed:<FLAG>']];
    for (const [flag, ev] of entries) {
      rows.push([id, `${pr.url}/files`, flag, ev, doubleCoded.has(pr.url) ? 'yes' : 'no', '', '', '', '']);
    }
  }

  const key = [['id', 'repo', 'number', 'group', 'agent', 'evidence']];
  for (const pr of prs) {
    key.push([ids.get(`${pr.repo}#${pr.number}`)!, pr.repo, String(pr.number), pr.group, pr.agent ?? '', pr.evidence.join('; ')]);
  }

  await mkdir('annotation', { recursive: true });
  const toCsv = (table: string[][]) => table.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
  await writeFile('annotation/annotations.csv', toCsv([header, ...rows]));
  await writeFile('annotation/key.csv', toCsv(key));
  console.log(`${rows.length} annotation rows (${flagged.length} flagged PRs, ${unflagged.length} unflagged controls, ${doubleCoded.size} double-coded)`);
}

await main();
