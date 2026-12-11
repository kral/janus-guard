// Find small and medium public React/TypeScript projects that merge pull requests written by AI agents.
//
// Large, disciplined projects already have quality gates; the audit's open question is the long tail.
// 1. Search merged PRs with agent markers (Claude Code footer, Copilot coding agent, Cursor, Devin, Codex)
//    month by month in the audit window, restricted to TypeScript repositories.
// 2. Keep repositories with enough agent PRs, fetch metadata, drop forks, archived and inactive ones.
// 3. Check the root package.json for React and Vitest/Jest.
// 4. Classify size (stars) and owner (individual, company, community organisation – heuristic).
//
// Env: FIND_MIN_AGENT_PRS (default 3), FIND_MAX_STARS (default 20000), FIND_PAGES (search pages per
// query and month, default 3). Output: data/find.jsonl, reports/find.md.
import { mkdir, writeFile } from 'node:fs/promises';
import { GitHub } from './github.ts';
import { loadConfig, writeJsonl } from './util.ts';
import { ownerOf, sizeOf, type Org, type Repo, type Size } from './find-classify.ts';

interface SearchItem {
  repository_url: string;
  user: { login: string } | null;
}
interface Contents {
  content?: string;
}

const MARKERS: [string, string][] = [
  ['claude', '"Generated with Claude Code"'],
  ['copilot', 'author:app/copilot-swe-agent'],
  ['cursor', '"cursor.com/agents"'],
  ['devin', 'author:app/devin-ai-integration'],
  ['codex', '"chatgpt.com/codex"'],
];

function months(since: string, until: string): string[] {
  const out: string[] = [];
  const d = new Date(`${since.slice(0, 7)}-01T00:00:00Z`);
  const end = Date.parse(until);
  while (d.getTime() <= end) {
    const start = d.toISOString().slice(0, 10);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const last = new Date(d.getTime() - 86400_000).toISOString().slice(0, 10);
    out.push(`${start}..${last}`);
  }
  return out;
}

const pause = () => new Promise((r) => setTimeout(r, 2_100));

const config = await loadConfig();
const gh = new GitHub();
const minPrs = Number(process.env.FIND_MIN_AGENT_PRS || 3);
const maxStars = Number(process.env.FIND_MAX_STARS || 20000);
const pages = Number(process.env.FIND_PAGES || 3);

// 1. agent PRs per repository
const hits = new Map<string, { total: number; agents: Map<string, number> }>();
for (const range of months(config.window.since, config.window.until)) {
  for (const [agent, marker] of MARKERS) {
    const q = `${marker} is:pr is:merged language:TypeScript merged:${range}`;
    let items: SearchItem[] = [];
    const before = gh.requests;
    try {
      // finished months never change and come from the cache; the current month is searched again each day
      const open = Date.parse(range.split('..')[1]) >= Date.now() - 2 * 86400_000;
      items = await gh.search<SearchItem>(q, pages * 100, open ? new Date().toISOString().slice(0, 10) : '');
    } catch (e) {
      console.warn(`search failed: ${q}: ${(e as Error).message.slice(0, 120)}`);
    }
    for (const it of items) {
      const repo = it.repository_url.replace('https://api.github.com/repos/', '');
      const h = hits.get(repo) ?? { total: 0, agents: new Map() };
      h.total++;
      h.agents.set(agent, (h.agents.get(agent) ?? 0) + 1);
      hits.set(repo, h);
    }
    console.log(`${range} ${agent}: ${items.length}`);
    if (gh.requests > before) await pause();
  }
}

// 2.–4. metadata, stack, owner
const rows = [];
const orgs = new Map<string, Org | null>();
const sinceActive = Date.now() - 60 * 86400_000;
for (const [name, h] of [...hits].sort((a, b) => b[1].total - a[1].total)) {
  if (h.total < minPrs) continue;
  let repo: Repo;
  try {
    repo = await gh.get<Repo>(`/repos/${name}`);
  } catch {
    continue;
  }
  if (repo.fork || repo.archived || Date.parse(repo.pushed_at) < sinceActive || repo.stargazers_count > maxStars) continue;
  let pkg: Record<string, Record<string, string> | undefined> = {};
  try {
    const c = await gh.get<Contents>(`/repos/${repo.full_name}/contents/package.json?ref=${repo.default_branch}`);
    pkg = JSON.parse(Buffer.from(c.content ?? '', 'base64').toString('utf8'));
  } catch {
    continue; // no root package.json
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const text = JSON.stringify(pkg);
  const react = 'react' in deps || /"react"|next|@remix-run|react-dom/.test(text);
  const runner = 'vitest' in deps ? 'vitest' : 'jest' in deps ? 'jest' : /vitest/.test(text) ? 'vitest' : /jest/.test(text) ? 'jest' : null;
  if (!react || !runner) continue;
  let org: Org | null = null;
  if (repo.owner.type === 'Organization') {
    if (!orgs.has(repo.owner.login)) {
      try {
        orgs.set(repo.owner.login, await gh.get<Org>(`/orgs/${repo.owner.login}`));
      } catch {
        orgs.set(repo.owner.login, null);
      }
    }
    org = orgs.get(repo.owner.login) ?? null;
  }
  const owner = ownerOf(repo, org);
  rows.push({
    repo: repo.full_name,
    url: repo.html_url,
    stars: repo.stargazers_count,
    size: sizeOf(repo.stargazers_count),
    owner: owner.owner,
    ownerWhy: owner.why,
    agentPrs: h.total,
    agents: Object.fromEntries(h.agents),
    runner,
    description: (repo.description ?? '').slice(0, 100),
  });
}

await mkdir('data', { recursive: true });
await mkdir('reports', { recursive: true });
await writeJsonl('data/find.jsonl', rows);
const out = [
  '# Small and medium React/TS projects with agent PRs',
  '',
  `Window ${config.window.since}..${config.window.until}; at least ${minPrs} merged agent PRs found by search markers (a lower bound). Owner type is a heuristic.`,
  '',
];
for (const size of ['small', 'medium', 'large'] as Size[]) {
  const r = rows.filter((x) => x.size === size);
  out.push(`## ${size} (${r.length})`, '', '| repository | stars | owner | agent PRs | agents | tests |', '|---|---|---|---|---|---|');
  for (const x of r.slice(0, 60)) {
    out.push(`| ${x.repo} | ${x.stars} | ${x.owner} | ${x.agentPrs} | ${Object.entries(x.agents).map(([a, n]) => `${a} ${n}`).join(', ')} | ${x.runner} |`);
  }
  out.push('');
}
const byOwner = new Map<string, number>();
for (const x of rows) byOwner.set(`${x.size}/${x.owner}`, (byOwner.get(`${x.size}/${x.owner}`) ?? 0) + 1);
out.push('## Counts by size and owner', '', ...[...byOwner].sort().map(([k, n]) => `- ${k}: ${n}`), '');
await writeFile('reports/find.md', out.join('\n'));
console.log(`done: ${hits.size} repositories with agent PRs, ${rows.length} React/TS with tests, ${gh.requests} API requests`);
