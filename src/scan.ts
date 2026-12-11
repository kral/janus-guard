// Scan merged PRs of one repository and assign each to a group (agent / human / ...).
import { detectAgent, type AgentVerdict } from './agent.ts';
import type { GhCommit, GhPull, GitHub } from './github.ts';
import type { AuditConfig } from './util.ts';

export interface ScanRecord {
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string;
  headRef: string;
  mergedAt: string;
  group: AgentVerdict['group'];
  agent: string | null;
  evidence: string[];
}

const DAY = 86_400_000;

/** Canonical owner/name: renamed repositories redirect in the REST API but not in search. */
export async function canonicalRepo(gh: GitHub, repo: string): Promise<string> {
  const info = await gh.get<{ full_name: string }>(`/repos/${repo}`);
  return info.full_name;
}

/** Merged PRs in the configured window, newest first, each classified by agent evidence. */
export async function scanWindow(gh: GitHub, repo: string, config: AuditConfig, maxScan: number): Promise<ScanRecord[]> {
  const since = config.window.since;
  const until = config.window.until;
  // PRs are listed by creation date; stop well before the window so long-lived PRs merged in it are included.
  const stopBefore = new Date(Date.parse(since) - 90 * DAY).toISOString();
  const records: ScanRecord[] = [];
  for await (const p of gh.iterate<GhPull>(`/repos/${repo}/pulls?state=closed&sort=created&direction=desc`)) {
    if (records.length >= maxScan || p.created_at < stopBefore) break;
    if (!p.merged_at || p.merged_at < since || p.merged_at > `${until}T23:59:59Z`) continue;
    const commits = await gh.list<GhCommit>(`/repos/${repo}/pulls/${p.number}/commits`, 250);
    const verdict = detectAgent(
      {
        authorLogin: p.user?.login ?? '',
        headRef: p.head.ref,
        body: p.body ?? '',
        mergedAt: p.merged_at,
        commitMessages: commits.map((c) => c.commit.message),
        commitAuthorEmails: commits.map((c) => c.commit.author?.email ?? '').filter(Boolean),
      },
      config.rules,
      config.controlBefore,
    );
    records.push({
      repo,
      number: p.number,
      url: p.html_url,
      title: p.title,
      author: p.user?.login ?? '',
      headRef: p.head.ref,
      mergedAt: p.merged_at,
      group: verdict.group,
      agent: verdict.agent,
      evidence: verdict.evidence,
    });
  }
  return records;
}

interface SearchItem {
  number: number;
  title: string;
  html_url: string;
  user: { login: string } | null;
  pull_request?: { merged_at: string | null };
  closed_at: string | null;
}

/** Merged PRs before the control date (human control group), via the search API. */
export async function scanControl(gh: GitHub, repo: string, config: AuditConfig, max: number): Promise<ScanRecord[]> {
  const items = await gh.search<SearchItem>(`repo:${repo} is:pr is:merged merged:<${config.controlBefore}`, max);
  return items
    .filter((i) => !config.rules.dependencyBots.some((b) => b.toLowerCase() === (i.user?.login ?? '').toLowerCase()))
    .map((i) => ({
      repo,
      number: i.number,
      url: i.html_url,
      title: i.title,
      author: i.user?.login ?? '',
      headRef: '',
      mergedAt: i.pull_request?.merged_at ?? i.closed_at ?? '',
      group: 'human-pre2022' as const,
      agent: null,
      evidence: [],
    }));
}
