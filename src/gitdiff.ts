// Build PrFile[] from a local git diff, so the same rules run in CI, pre-commit and agent hooks.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { PrFile } from './signals.ts';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/** Parse the output of `git diff -M` into one PrFile per changed file. */
export function parseGitDiff(diff: string): PrFile[] {
  const files: PrFile[] = [];
  const blocks = diff.split(/^diff --git /m).slice(1);
  for (const block of blocks) {
    const lines = block.split('\n');
    const header = lines[0].match(/^a\/(.+?) b\/(.+)$/);
    let filename = header?.[2] ?? '';
    let previous: string | undefined;
    let status = 'modified';
    let i = 1;
    for (; i < lines.length && !lines[i].startsWith('@@'); i++) {
      const l = lines[i];
      if (l.startsWith('new file mode')) status = 'added';
      else if (l.startsWith('deleted file mode')) status = 'removed';
      else if (l.startsWith('rename from ')) {
        previous = l.slice('rename from '.length);
        status = 'renamed';
      } else if (l.startsWith('rename to ')) filename = l.slice('rename to '.length);
      else if (l.startsWith('+++ b/')) filename = l.slice('+++ b/'.length);
      else if (l.startsWith('--- a/') && status === 'removed') filename = l.slice('--- a/'.length);
    }
    const body = lines.slice(i).join('\n').replace(/\n$/, '');
    const additions = body.split('\n').filter((l) => l.startsWith('+')).length;
    const deletions = body.split('\n').filter((l) => l.startsWith('-')).length;
    files.push({
      filename,
      status,
      additions,
      deletions,
      ...(body ? { patch: body } : {}),
      ...(previous ? { previous_filename: previous } : {}),
    });
  }
  return files;
}

export interface DiffScope {
  cwd: string;
  base: string;
  /** A commit, or null for the working tree (staged, unstaged and untracked files). */
  head: string | null;
}

export function mergeBase({ cwd, base, head }: DiffScope): string {
  return git(['merge-base', base, head ?? 'HEAD'], cwd).trim();
}

export function changedFiles(scope: DiffScope): PrFile[] {
  const from = mergeBase(scope);
  const args = ['diff', '-M', '-U3', '--no-color', '--no-ext-diff', from];
  if (scope.head) args.push(scope.head);
  const files = parseGitDiff(git(args, scope.cwd));
  if (!scope.head) {
    // Untracked files are part of the working tree an agent is about to commit.
    const untracked = git(['ls-files', '--others', '--exclude-standard'], scope.cwd).split('\n').filter(Boolean);
    for (const path of untracked) {
      let text: string;
      try {
        text = readFileSync(`${scope.cwd}/${path}`, 'utf8');
      } catch {
        continue;
      }
      const lines = text.replace(/\n$/, '').split('\n');
      files.push({
        filename: path,
        status: 'added',
        additions: lines.length,
        deletions: 0,
        patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`,
      });
    }
  }
  return files;
}

export function commitMessages(scope: DiffScope): string[] {
  const from = mergeBase(scope);
  const out = git(['log', '--format=%B%x00', `${from}..${scope.head ?? 'HEAD'}`], scope.cwd);
  return out.split('\0').map((m) => m.trim()).filter(Boolean);
}

/** PR description from the GitHub Actions event payload, if running on a pull_request event. */
export function pullRequestBody(): string | null {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return null;
  try {
    const event = JSON.parse(readFileSync(path, 'utf8')) as { pull_request?: { body?: string | null } };
    return event.pull_request?.body ?? null;
  } catch {
    return null;
  }
}
