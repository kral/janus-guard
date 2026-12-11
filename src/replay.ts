// Replay evidence mode over the merged history of public repositories (read-only, nothing is posted).
//
// For each repository: shallow-clone the default branch back to the audit window, walk first-parent
// commits (one per merged pull request on squash-merge repositories), run the same `evaluate` as
// `janus-guard check` with the commit message and, when the commit names a pull request "(#123)",
// that pull request's description as declarations. Agent detection uses the same rules as the audit.
//
// Env: REPOS (comma list, else config candidates), REPLAY_MAX (commits per repo, default 300),
// REPLAY_SINCE (default config window.since), GITHUB_TOKEN (optional, for PR descriptions).
// Output: data/replay.jsonl, reports/replay.md. Per-PR rows stay in the artifact; the report is aggregate.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectAgent, type Group } from './agent.ts';
import { evaluate, summarise, type Finding } from './evidence.ts';
import { changedFiles } from './gitdiff.ts';
import { GitHub, type GhPull } from './github.ts';
import { loadConfig, pct, selectedRepos, wilson, writeJsonl } from './util.ts';
import { canonicalRepo } from './scan.ts';

interface ReplayRow {
  repo: string;
  sha: string;
  pr: number | null;
  url: string | null;
  date: string;
  group: Group;
  agent: string | null;
  errors: number;
  warnings: number;
  explained: number;
  rules: string[];
  findings: Finding[];
}

// Results of merged changes do not change; they are stored per commit and reused until the rules change.
const RESULTS_DIR = process.env.REPLAY_CACHE_DIR ?? '.cache/replay';
const RULES_VERSION = createHash('sha256')
  .update(await Promise.all(['evidence.ts', 'signals.ts', 'gitdiff.ts', 'agent.ts'].map((f) => readFile(new URL(f, import.meta.url), 'utf8'))).then((t) => t.join('\0')))
  .update(JSON.stringify((await loadConfig()).rules))
  .digest('hex')
  .slice(0, 16);
let reused = 0;

async function stored(repo: string, sha: string): Promise<ReplayRow | null | undefined> {
  try {
    const v = JSON.parse(await readFile(join(RESULTS_DIR, repo.replace('/', '__'), `${sha}.json`), 'utf8'));
    return v.version === RULES_VERSION ? (v.row as ReplayRow | null) : undefined;
  } catch {
    return undefined;
  }
}

async function store(repo: string, sha: string, row: ReplayRow | null): Promise<void> {
  const dir = join(RESULTS_DIR, repo.replace('/', '__'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sha}.json`), JSON.stringify({ version: RULES_VERSION, row }));
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

async function replayRepo(gh: GitHub, repo: string, since: string, max: number, config: Awaited<ReturnType<typeof loadConfig>>): Promise<ReplayRow[]> {
  const dir = join(tmpdir(), `replay-${repo.replace('/', '__')}`);
  await rm(dir, { recursive: true, force: true });
  const margin = new Date(Date.parse(since) - 30 * 86400_000).toISOString().slice(0, 10);
  execFileSync('git', ['clone', '-q', '--single-branch', `--shallow-since=${margin}`, `https://github.com/${repo}.git`, dir], { stdio: 'inherit' });
  const log = git(dir, ['log', '--first-parent', `--since=${since}`, '--format=%H%x1f%cI%x1f%ae%x1f%B%x1e']).split('\x1e');
  const rows: ReplayRow[] = [];
  for (const entry of log.slice(0, max)) {
    const [sha, date, email, message] = entry.replace(/^\n/, '').split('\x1f');
    if (!sha || !message) continue;
    const known = await stored(repo, sha);
    if (known !== undefined) {
      reused++;
      if (known) {
        rows.push(known);
        await savePatch(gh, dir, known);
      }
      continue;
    }
    try {
      git(dir, ['rev-parse', '--verify', '--quiet', `${sha}^`]);
    } catch {
      continue; // shallow boundary
    }
    const prNumber = Number(message.match(/\(#(\d+)\)\s*$/m)?.[1] ?? NaN);
    let pull: GhPull | null = null;
    if (Number.isFinite(prNumber) && process.env.GITHUB_TOKEN) {
      try {
        pull = await gh.get<GhPull>(`/repos/${repo}/pulls/${prNumber}`);
      } catch {
        pull = null;
      }
    }
    const verdict = detectAgent(
      {
        authorLogin: pull?.user?.login ?? '',
        headRef: pull?.head.ref ?? '',
        body: pull?.body ?? '',
        mergedAt: date,
        commitMessages: [message],
        commitAuthorEmails: [email],
      },
      config.rules,
      config.controlBefore,
    );
    if (verdict.group === 'dependency-bot') {
      await store(repo, sha, null);
      continue;
    }
    let findings: Finding[];
    try {
      findings = evaluate({
        files: changedFiles({ cwd: dir, base: `${sha}^`, head: sha }),
        declarations: [message, pull?.body ?? ''].filter(Boolean),
      });
    } catch (e) {
      console.warn(`${repo} ${sha.slice(0, 7)}: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    const s = summarise(findings);
    const row: ReplayRow = {
      repo,
      sha,
      pr: Number.isFinite(prNumber) ? prNumber : null,
      url: Number.isFinite(prNumber) ? `https://github.com/${repo}/pull/${prNumber}` : `https://github.com/${repo}/commit/${sha}`,
      date,
      group: verdict.group,
      agent: verdict.agent,
      errors: s.errors,
      warnings: s.warnings,
      explained: s.ok,
      rules: [...new Set(findings.filter((f) => f.severity === 'error').map((f) => f.rule))],
      findings: findings.filter((f) => f.severity !== 'ok' || f.rule.startsWith('test')),
    };
    await store(repo, sha, row);
    rows.push(row);
    await savePatch(gh, dir, row);
  }
  await rm(dir, { recursive: true, force: true });
  return rows;
}

/** Full diffs of changes with test findings, for the private test polygon (kept in the artifact only). */
async function savePatch(gh: GitHub, dir: string, row: ReplayRow): Promise<void> {
  if (!row.findings.some((f) => f.rule.startsWith('test') || f.rule === 'assert-weakened') && row.errors === 0) return;
  const out = join('data', 'patches', row.repo.replace('/', '__'));
  await mkdir(out, { recursive: true });
  const patch = git(dir, ['diff', '-M', '-U3', '--no-color', '--no-ext-diff', `${row.sha}^`, row.sha]);
  const message = git(dir, ['log', '-1', '--format=%B', row.sha]);
  let body = '';
  if (row.pr && process.env.GITHUB_TOKEN) {
    try {
      body = (await gh.get<GhPull>(`/repos/${row.repo}/pulls/${row.pr}`)).body ?? '';
    } catch {
      body = '';
    }
  }
  await writeFile(join(out, `${row.sha}.patch`), patch);
  await writeFile(join(out, `${row.sha}.json`), JSON.stringify({ repo: row.repo, sha: row.sha, pr: row.pr, url: row.url, group: row.group, agent: row.agent, declarations: [message, body].filter(Boolean) }));
}

function rate(rows: ReplayRow[]): string {
  const hit = rows.filter((r) => r.errors > 0).length;
  const [lo, hi] = wilson(hit, rows.length);
  return rows.length ? `${hit}/${rows.length} = ${pct(hit / rows.length)} (${pct(lo)}–${pct(hi)})` : '–';
}

function report(rows: ReplayRow[], repos: string[]): string {
  const groups: Group[] = ['agent', 'likely-agent', 'human'];
  const out: string[] = ['# Evidence-mode replay', '', 'Share of merged changes that `janus-guard check` would ask to fix or explain. Aggregates only; per-change rows are in data/replay.jsonl.', ''];
  out.push('| repository | changes | would warn | agent | human |', '|---|---|---|---|---|');
  for (const repo of repos) {
    const r = rows.filter((x) => x.repo === repo);
    out.push(`| ${repo} | ${r.length} | ${rate(r)} | ${rate(r.filter((x) => x.group === 'agent'))} | ${rate(r.filter((x) => x.group === 'human'))} |`);
  }
  out.push('', '## All repositories by group', '', '| group | would warn |', '|---|---|');
  for (const g of groups) out.push(`| ${g} | ${rate(rows.filter((x) => x.group === g))} |`);
  out.push('', '## Rules behind the warnings', '', '| rule | changes |', '|---|---|');
  const counts = new Map<string, number>();
  for (const r of rows) for (const rule of r.rules) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  for (const [rule, n] of [...counts].sort((a, b) => b[1] - a[1])) out.push(`| ${rule} | ${n} |`);
  const explained = rows.filter((r) => r.explained > 0 && r.errors === 0).length;
  out.push('', `Changes where a removal was justified automatically or by a stated reason and nothing else was flagged: ${explained}.`);
  return out.join('\n') + '\n';
}

const config = await loadConfig();
const repos = selectedRepos(config, 'candidates');
const since = process.env.REPLAY_SINCE || config.window.since;
const max = Number(process.env.REPLAY_MAX || 300);
const gh = new GitHub();
const rows: ReplayRow[] = [];
const names: string[] = [];
for (const name of repos) {
  const repo = process.env.GITHUB_TOKEN ? await canonicalRepo(gh, name) : name;
  names.push(repo);
  console.log(`replay ${repo}`);
  try {
    rows.push(...(await replayRepo(gh, repo, since, max, config)));
  } catch (e) {
    console.warn(`${repo}: ${(e as Error).message.split('\n')[0]}`);
  }
}
await mkdir('data', { recursive: true });
await mkdir('reports', { recursive: true });
await writeJsonl('data/replay.jsonl', rows);
await writeFile('reports/replay.md', report(rows, names));
console.log(`done: ${rows.length} changes (${reused} reused from earlier runs, rules ${RULES_VERSION}), ${gh.requests} API requests`);
