import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectAgent, type PrIdentity } from '../src/agent.ts';
import { cohenKappa, parseCsv, rng, sample, wilson } from '../src/util.ts';

const config = JSON.parse(readFileSync(new URL('../audit.config.json', import.meta.url), 'utf8'));
const base: PrIdentity = {
  authorLogin: 'alice',
  headRef: 'fix-button',
  body: '',
  mergedAt: '2026-05-01T10:00:00Z',
  commitMessages: ['fix: button'],
  commitAuthorEmails: ['alice@example.com'],
};
const detect = (pr: Partial<PrIdentity>) => detectAgent({ ...base, ...pr }, config.rules, config.controlBefore);

test('plain human PR', () => {
  assert.equal(detect({}).group, 'human');
});

test('Claude Code trailer is strong evidence', () => {
  const v = detect({ commitMessages: ['fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>'] });
  assert.equal(v.group, 'agent');
  assert.equal(v.agent, 'claude');
});

test('agent bot author is strong evidence', () => {
  const v = detect({ authorLogin: 'Copilot' });
  assert.equal(v.group, 'agent');
  assert.equal(v.agent, 'copilot');
});

test('Cursor agent commit email is strong evidence', () => {
  assert.equal(detect({ commitAuthorEmails: ['cursoragent@cursor.com'] }).group, 'agent');
});

test('branch prefix alone is only likely-agent', () => {
  const v = detect({ headRef: 'codex/fix-flaky-test' });
  assert.equal(v.group, 'likely-agent');
  assert.equal(v.agent, 'codex');
});

test('body footer is strong evidence', () => {
  assert.equal(detect({ body: 'Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)' }).group, 'agent');
});

test('dependency bots are excluded', () => {
  assert.equal(detect({ authorLogin: 'dependabot[bot]' }).group, 'dependency-bot');
});

test('PRs merged before the control date are human-pre2022 regardless of branch name', () => {
  assert.equal(detect({ mergedAt: '2021-03-01T00:00:00Z', headRef: 'copilot/x' }).group, 'human-pre2022');
});

test('human co-author trailer is not an agent', () => {
  assert.equal(detect({ commitMessages: ['x\n\nCo-authored-by: Claudia Novak <claudia@example.com>'] }).group, 'human');
});

test('util: seeded sample is reproducible', () => {
  const a = sample([1, 2, 3, 4, 5, 6], 3, rng(42));
  const b = sample([1, 2, 3, 4, 5, 6], 3, rng(42));
  assert.deepEqual(a, b);
});

test('util: wilson interval and kappa', () => {
  const [lo, hi] = wilson(5, 100);
  assert.ok(lo > 0.02 && lo < 0.03 && hi > 0.11 && hi < 0.12);
  assert.equal(cohenKappa([[true, true], [false, false]]), 1);
});

test('util: csv round trip with quotes and commas', () => {
  assert.deepEqual(parseCsv('a,b\n"x, ""y""",z\n'), [['a', 'b'], ['x, "y"', 'z']]);
});
