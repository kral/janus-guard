// Screen candidate repositories: React + Vitest present, share of agent PRs, top authors.
// Usage: GITHUB_TOKEN=... [REPOS=a/b,c/d] [DISCOVER_SCAN=100] npm run discover
import { mkdir, writeFile } from 'node:fs/promises';
import { GitHub } from './github.ts';
import { scanWindow, type ScanRecord } from './scan.ts';
import { loadConfig, pct, selectedRepos, writeJsonl } from './util.ts';

interface Contents {
  content?: string;
  encoding?: string;
}

async function stackOf(gh: GitHub, repo: string): Promise<{ react: boolean; vitest: boolean }> {
  try {
    const file = await gh.get<Contents>(`/repos/${repo}/contents/package.json`);
    const text = Buffer.from(file.content ?? '', 'base64').toString('utf8');
    return { react: /"react"\s*:/.test(text), vitest: /"vitest"\s*:/.test(text) };
  } catch {
    return { react: false, vitest: false };
  }
}

async function main(): Promise<void> {
  const config = await loadConfig();
  const repos = selectedRepos(config, 'candidates');
  const scanSize = Number(process.env.DISCOVER_SCAN ?? 100);
  const gh = new GitHub();
  const lines: string[] = [
    '# Discover',
    '',
    `Window ${config.window.since} – ${config.window.until}, last ${scanSize} merged PRs per repository.`,
    'Root package.json only: monorepos may declare React or Vitest in workspace packages (check manually when "no").',
    '',
    '| Repository | React | Vitest | Scanned | Agent | Likely agent | Agents seen |',
    '|---|---|---|---|---|---|---|',
  ];
  const all: ScanRecord[] = [];
  const authors = new Map<string, number>();

  for (const repo of repos) {
    console.log(`discover ${repo}`);
    const stack = await stackOf(gh, repo);
    const records = await scanWindow(gh, repo, config, scanSize);
    all.push(...records);
    const agent = records.filter((r) => r.group === 'agent');
    const likely = records.filter((r) => r.group === 'likely-agent');
    const byAgent = new Map<string, number>();
    for (const r of agent) byAgent.set(r.agent ?? 'other', (byAgent.get(r.agent ?? 'other') ?? 0) + 1);
    for (const r of records) authors.set(r.author, (authors.get(r.author) ?? 0) + 1);
    const n = records.length || 1;
    lines.push(
      `| ${repo} | ${stack.react ? 'yes' : 'no'} | ${stack.vitest ? 'yes' : 'no'} | ${records.length} | ${agent.length} (${pct(agent.length / n)}) | ${likely.length} | ${[...byAgent].map(([a, c]) => `${a} ${c}`).join(', ') || '–'} |`,
    );
  }

  const bots = [...authors].filter(([login]) => /\[bot\]$|bot$|agent/i.test(login)).sort((a, b) => b[1] - a[1]);
  lines.push('', '## Bot-like authors (check against `rules.agentBots` / `rules.dependencyBots`)', '');
  for (const [login, c] of bots.slice(0, 30)) lines.push(`- \`${login}\`: ${c}`);
  lines.push('', '## Evidence examples', '');
  for (const r of all.filter((r) => r.group !== 'human').slice(0, 40)) {
    lines.push(`- [${r.repo}#${r.number}](${r.url}) ${r.group}: ${r.evidence.join('; ')}`);
  }
  lines.push('', `GitHub requests: ${gh.requests}`);

  await mkdir('reports', { recursive: true });
  await writeFile('reports/discover.md', lines.join('\n') + '\n');
  await writeJsonl('data/discover-scan.jsonl', all);
  console.log(lines.join('\n'));
}

await main();
