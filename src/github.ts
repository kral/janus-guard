// Minimal GitHub REST client: native fetch, paging, rate-limit waits, on-disk cache.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const API = 'https://api.github.com';
const CACHE_DIR = process.env.AUDIT_CACHE_DIR ?? '.cache/github';

export interface GhPull {
  number: number;
  title: string;
  html_url: string;
  body: string | null;
  user: { login: string; type: string } | null;
  head: { ref: string };
  merged_at: string | null;
  created_at: string;
}

export interface GhCommit {
  commit: { message: string; author: { email: string | null } | null };
  author: { login: string } | null;
}

export class GitHub {
  requests = 0;
  private readonly token: string;
  constructor(token = process.env.GITHUB_TOKEN ?? '') {
    this.token = token;
  }

  private async cached<T>(url: string, load: () => Promise<T>): Promise<T> {
    const key = createHash('sha256').update(url).digest('hex').slice(0, 32);
    const file = join(CACHE_DIR, `${key}.json`);
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T;
    } catch {
      const value = await load();
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(file, JSON.stringify(value));
      return value;
    }
  }

  async get<T>(path: string): Promise<T> {
    const url = path.startsWith('http') ? path : `${API}${path}`;
    return this.cached(url, async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        this.requests++;
        const res = await fetch(url, {
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'janus-guard',
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          },
        });
        if (res.ok) return (await res.json()) as T;
        const remaining = res.headers.get('x-ratelimit-remaining');
        if (res.status === 403 || res.status === 429) {
          const reset = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
          const retryAfter = Number(res.headers.get('retry-after') ?? 0) * 1000;
          const wait = Math.max(retryAfter, remaining === '0' ? reset - Date.now() : 0, 5_000 * 2 ** attempt);
          console.warn(`rate limited on ${url}, waiting ${Math.round(wait / 1000)} s`);
          await new Promise((r) => setTimeout(r, Math.min(wait, 3_600_000)));
          continue;
        }
        if (res.status >= 500) {
          await new Promise((r) => setTimeout(r, 2_000 * 2 ** attempt));
          continue;
        }
        throw new Error(`GitHub ${res.status} for ${url}: ${(await res.text()).slice(0, 300)}`);
      }
      throw new Error(`GitHub request failed after retries: ${url}`);
    });
  }

  /** Lazily iterate a paged list endpoint (per_page=100). */
  async *iterate<T>(path: string): AsyncGenerator<T> {
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; ; page++) {
      const items = await this.get<T[]>(`${path}${sep}per_page=100&page=${page}`);
      yield* items;
      if (items.length < 100) return;
    }
  }

  /** Fetch up to maxItems from a paged list endpoint (per_page=100). */
  async list<T>(path: string, maxItems: number, stop?: (item: T) => boolean): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; out.length < maxItems; page++) {
      const items = await this.get<T[]>(`${path}${sep}per_page=100&page=${page}`);
      for (const item of items) {
        if (stop?.(item)) return out;
        out.push(item);
        if (out.length >= maxItems) break;
      }
      if (items.length < 100) break;
    }
    return out;
  }

  /** `cacheTag` becomes part of the cached URL: pass a date for result sets that can still grow. */
  async search<T>(query: string, maxItems: number, cacheTag = ''): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; out.length < maxItems && page <= 10; page++) {
      const res = await this.get<{ items: T[] }>(
        `/search/issues?q=${encodeURIComponent(query)}&sort=created&order=desc&per_page=100&page=${page}${cacheTag ? `&t=${cacheTag}` : ''}`,
      );
      out.push(...res.items);
      if (res.items.length < 100) break;
      await new Promise((r) => setTimeout(r, 2_500)); // search API: 30 requests per minute
    }
    return out.slice(0, maxItems);
  }
}
