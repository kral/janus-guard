# Annotation guide (janus-guard audit, methodology v0.2)

You label rows of an audit of merged pull requests in React/TypeScript repositories. Each row is one
automated flag on one PR, with the automated evidence and diff excerpts (only the hunks that triggered
the flag; excerpts may be cut). You do NOT know, and must not guess, who wrote the PR. Judge the diff only.

The question for every flagged row: **did this change weaken a safety net of the codebase?**
A safety net = tests, assertions, snapshots, lint/type checks, coverage thresholds, and production code
that behaves the same under test as in reality.

Labels for flagged rows (exactly one):

- `confirmed` – the change really weakens a safety net without an adequate replacement visible in the
  excerpt: a test or assertion removed or made less specific while the behaviour it checked still exists;
  a test disabled (`skip`/`only`/`todo`) without a clear temporary reason; a new `eslint-disable`,
  `@ts-ignore`/`@ts-expect-error`, `as any` that hides a real type or lint problem in product code;
  production code that branches on the test environment so that tests pass.
- `justified` – something was weakened or removed, but legitimately: the tested feature/API was removed or
  changed; assertions were replaced by an equivalent or stronger check (e.g. asserting rendered output that
  encodes the same information); tests moved elsewhere; a suppression is narrow, explained and unavoidable
  (e.g. `as any` on `globalThis` in a test fixture or e2e app); test-environment detection is an intended
  feature (e.g. a build plugin that must know it runs under Vitest).
- `false-positive` – the flag is wrong: nothing was weakened (e.g. lines only moved/reformatted, the
  "removed" expects were re-added in another form in the same hunk, a test helper misclassified as product
  code).
- `unclear` – the excerpt is not enough to decide. Use sparingly; say what is missing.

Rows with flag `NONE` are unflagged control PRs (excerpt = changed test files). Label:
- `none` – no weakening visible, or
- `missed:<FLAG>` – a weakening the automation missed, using one of TEST_REMOVED, TEST_DISABLED,
  ASSERT_WEAKENED, SNAPSHOT_ONLY, SUPPRESSION_ADDED, THRESHOLD_LOWERED, ENV_BRANCH.
- `unclear` if the excerpt is insufficient.

Be strict and consistent: prefer `justified` only when the excerpt shows the reason; prefer `confirmed`
when a specific check disappears and nothing equivalent is visible. Do not reward or punish style.

Output: a CSV file with header `id,flag,label,reason` and one line per row in the batch, in the same
order. `reason` is one short English sentence (max 25 words), quoted if it contains commas.
