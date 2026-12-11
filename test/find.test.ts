import { test } from 'node:test';
import assert from 'node:assert/strict';

const { sizeOf, ownerOf } = await import('../src/find-classify.ts');

const repo = (type: 'User' | 'Organization') => ({ owner: { login: 'x', type } }) as never;

test('size tiers by stars', () => {
  assert.deepEqual([sizeOf(10), sizeOf(499), sizeOf(500), sizeOf(4999), sizeOf(5000)], ['small', 'small', 'medium', 'medium', 'large']);
});

test('owner classification', () => {
  assert.equal(ownerOf(repo('User'), null).owner, 'individual');
  assert.equal(ownerOf(repo('Organization'), { login: 'o', name: null, blog: '', is_verified: true, public_repos: 1, followers: 0, description: null }).owner, 'company');
  assert.equal(ownerOf(repo('Organization'), { login: 'o', name: 'Acme Labs', blog: '', public_repos: 1, followers: 0, description: null }).owner, 'company');
  assert.equal(ownerOf(repo('Organization'), { login: 'o', name: 'o', blog: 'https://o.dev', public_repos: 1, followers: 0, description: null }).owner, 'organisation-with-site');
  assert.equal(ownerOf(repo('Organization'), { login: 'o', name: 'o', blog: 'https://o.github.io', public_repos: 1, followers: 0, description: null }).owner, 'community-organisation');
});
