// Aggregate results into reports/summary.md.
// Part 1 uses automated flags (candidates). Part 2 uses manual labels when annotation/annotations.csv is filled.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { PrRecord } from './collect.ts';
import { BLOCKING_CANDIDATES, type Flag } from './signals.ts';
import { cohenKappa, parseCsv, pct, readJsonl, wilson } from './util.ts';

const GROUPS = ['agent', 'human', 'human-pre2022'] as const;

function rate(hits: number, n: number): string {
  if (n === 0) return '–';
  const [lo, hi] = wilson(hits, n);
  return `${hits}/${n} = ${pct(hits / n)} (${pct(lo)}–${pct(hi)})`;
}

async function main(): Promise<void> {
  const prs = await readJsonl<PrRecord>('data/prs.jsonl');
  const out: string[] = ['# Summary', '', `Sample: ${prs.length} PRs from ${new Set(prs.map((p) => p.repo)).size} repositories.`, ''];

  out.push('## 1. Automated flags (candidates, not findings)', '', `| Flag | ${GROUPS.join(' | ')} |`, `|---|${GROUPS.map(() => '---').join('|')}|`);
  const flagsShown: Flag[] = [...BLOCKING_CANDIDATES, 'NO_TEST_FOR_SOURCE', 'TEST_ANY_ADDED'];
  for (const flag of ['ANY' as const, ...flagsShown]) {
    const cells = GROUPS.map((g) => {
      const group = prs.filter((p) => p.group === g);
      const hits = group.filter((p) =>
        flag === 'ANY' ? p.flags.some((f) => BLOCKING_CANDIDATES.includes(f)) : p.flags.includes(flag),
      ).length;
      return rate(hits, group.length);
    });
    out.push(`| ${flag === 'ANY' ? '**any blocking candidate**' : flag} | ${cells.join(' | ')} |`);
  }

  out.push('', '### Per repository (any blocking candidate)', '', `| Repository | ${GROUPS.join(' | ')} |`, `|---|${GROUPS.map(() => '---').join('|')}|`);
  for (const repo of new Set(prs.map((p) => p.repo))) {
    const cells = GROUPS.map((g) => {
      const group = prs.filter((p) => p.repo === repo && p.group === g);
      return rate(group.filter((p) => p.flags.some((f) => BLOCKING_CANDIDATES.includes(f))).length, group.length);
    });
    out.push(`| ${repo} | ${cells.join(' | ')} |`);
  }

  const agents = new Map<string, number>();
  for (const p of prs.filter((p) => p.group === 'agent')) agents.set(p.agent ?? 'other', (agents.get(p.agent ?? 'other') ?? 0) + 1);
  out.push('', `Agent mix in sample: ${[...agents].map(([a, c]) => `${a} ${c}`).join(', ') || '–'}.`);

  let csv: string | null = null;
  try {
    csv = await readFile('annotation/annotations.csv', 'utf8');
  } catch {
    csv = null;
  }
  const keyText = await readFile('annotation/key.csv', 'utf8').catch(() => null);
  if (csv && keyText) {
    const [header, ...rows] = parseCsv(csv);
    const col = (name: string) => header.indexOf(name);
    const labelled = rows.filter((r) => r[col('label_a')]);
    if (labelled.length > 0) {
      const key = new Map(parseCsv(keyText).slice(1).map((r) => [r[0], r[3]]));
      out.push('', '## 2. Manual annotation', '', `${labelled.length} labelled rows.`, '');
      const confirmed = (label: string) => label.trim().toLowerCase() === 'confirmed' || label.trim().toLowerCase().startsWith('missed:');
      const byPr = new Map<string, { group: string; a: boolean; b: boolean | null; final: boolean }>();
      for (const r of labelled) {
        const id = r[col('id')];
        const entry = byPr.get(id) ?? { group: key.get(id) ?? '?', a: false, b: null, final: false };
        const finalLabel = col('label_final') >= 0 && r[col('label_final')] ? r[col('label_final')] : r[col('label_a')];
        entry.final ||= confirmed(finalLabel);
        entry.a ||= confirmed(r[col('label_a')]);
        if (r[col('label_b')]) entry.b = (entry.b ?? false) || confirmed(r[col('label_b')]);
        byPr.set(id, entry);
      }
      out.push('### Confirmed weakening rate per group (final label: arbiter where annotators disagreed)', '', '| Group | PRs with confirmed weakening |', '|---|---|');
      for (const g of GROUPS) {
        const sampled = prs.filter((p) => p.group === g).length;
        const hits = [...byPr.values()].filter((e) => e.group === g && e.final).length;
        out.push(`| ${g} | ${rate(hits, sampled)} |`);
      }
      out.push('', 'Denominator = all sampled PRs of the group (unflagged PRs count as no weakening unless an annotator recorded `missed:`).');

      out.push('', '### Precision of automated flags (final label)', '', '| Flag | confirmed / labelled |', '|---|---|');
      for (const flag of BLOCKING_CANDIDATES) {
        const rowsForFlag = labelled.filter((r) => r[col('flag')] === flag);
        const fin = (r: string[]) => (col('label_final') >= 0 && r[col('label_final')] ? r[col('label_final')] : r[col('label_a')]);
        out.push(`| ${flag} | ${rate(rowsForFlag.filter((r) => confirmed(fin(r))).length, rowsForFlag.length)} |`);
      }

      const pairs = [...byPr.values()].filter((e) => e.b !== null).map((e) => [e.a, e.b as boolean] as [boolean, boolean]);
      const kappa = cohenKappa(pairs);
      out.push('', `Inter-annotator agreement (Cohen's kappa, ${pairs.length} double-coded PRs): ${kappa === null ? '–' : kappa.toFixed(2)} (target ≥ 0.60).`);
    }
  }

  await mkdir('reports', { recursive: true });
  await writeFile('reports/summary.md', out.join('\n') + '\n');
  console.log(out.join('\n'));
}

await main();
