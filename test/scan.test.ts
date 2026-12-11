import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHub } from '../src/github.ts';
import { scanWindow } from '../src/scan.ts';

const config = JSON.parse(readFileSync(new URL('../audit.config.json', import.meta.url), 'utf8'));

const pull = (number: number, created: string, merged: string | null, login = 'alice', ref = 'feature') => ({
  number,
  title: `PR ${number}`,
  html_url: `https://github.com/o/r/pull/${number}`,
  body: '',
  user: { login, type: 'User' },
  head: { ref },
  merged_at: merged,
  created_at: created,
});

test('scanWindow keeps merged PRs in the window, stops at the creation cut-off, classifies agents', async () => {
  const pulls = [
    pull(5, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', 'Copilot', 'copilot/fix'),
    pull(4, '2026-09-01T00:00:00Z', null), // closed, not merged
    pull(3, '2026-08-01T00:00:00Z', '2026-12-05T00:00:00Z'), // merged after window
    pull(2, '2025-07-01T00:00:00Z', '2025-07-02T00:00:00Z'),
    pull(1, '2024-01-01T00:00:00Z', '2025-06-10T00:00:00Z'), // created before cut-off: scan stops
  ];
  const fake = {
    async *iterate() {
      yield* pulls;
    },
    async list(path: string) {
      return path.includes('/pulls/2/') ? [{ commit: { message: 'x\n\nCo-Authored-By: Claude <noreply@anthropic.com>', author: { email: 'a@b.c' } }, author: null }] : [];
    },
  } as unknown as GitHub;

  const records = await scanWindow(fake, 'o/r', config, 10);
  assert.deepEqual(records.map((r) => [r.number, r.group, r.agent]), [
    [5, 'agent', 'copilot'],
    [2, 'agent', 'claude'],
  ]);
});

test('GitHub client pages, sends the token and caches responses', async () => {
  process.env.AUDIT_CACHE_DIR = await mkdtemp(join(tmpdir(), 'gh-cache-'));
  const { GitHub: Client } = await import(`../src/github.ts?cache=${Date.now()}`);
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer t0ken');
    const page = Number(new URL(url).searchParams.get('page'));
    const items = page === 1 ? Array.from({ length: 100 }, (_, i) => i) : [100, 101];
    return new Response(JSON.stringify(items), { status: 200 });
  }) as typeof fetch;
  try {
    const gh = new Client('t0ken');
    assert.equal((await gh.list('/x', 1000)).length, 102);
    assert.equal((await gh.list('/x', 1000)).length, 102); // second run from cache
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});
