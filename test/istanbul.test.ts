import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readIstanbul } from '../src/verify.ts';

test('istanbul coverage: branches inside a line and function names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'janus-ist-'));
  try {
    const path = join(dir, 'src', 'money.ts');
    mkdirSync(join(dir, 'src'));
    writeFileSync(path, "export function fmt(c: number) {\n  return c < 0 ? 'neg' : 'pos';\n}\n");
    const loc = (l1: number, c1: number, l2: number, c2: number) => ({ start: { line: l1, column: c1 }, end: { line: l2, column: c2 } });
    const cov = readIstanbul(
      {
        [path]: {
          path,
          statementMap: { '0': loc(2, 2, 2, 31) },
          s: { '0': 1 },
          fnMap: { '0': { name: 'fmt', loc: loc(1, 0, 3, 1) } },
          f: { '0': 1 },
          branchMap: { '0': { locations: [loc(2, 17, 2, 22), loc(2, 25, 2, 30)] } },
          b: { '0': [0, 1] },
        },
      },
      dir,
    ).get('src/money.ts')!;
    assert.deepEqual([...cov.fns], ['fmt']);
    const src = cov.source;
    assert.equal(cov.hit[src.indexOf("'neg'")], 0, 'the untaken branch is not covered');
    assert.equal(cov.hit[src.indexOf("'pos'")], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a function counts as exercised when its body ran, whatever the coverage tool called it', async () => {
  const { bodyRan } = await import('../src/verify.ts');
  const source = 'export const read = (s: string) =>\n  s.trim();\nexport const other = 1;\n';
  const hit = new Uint8Array(source.length);
  const cov = { lines: new Set<number>(), fns: new Set<string>(), hit, source };
  assert.equal(bodyRan(source, 'read', cov), false);
  hit[source.indexOf('s.trim')] = 1;
  assert.equal(bodyRan(source, 'read', cov), true);
});
