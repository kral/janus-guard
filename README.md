# janus-guard

> Janus looks back and forward at once – at the base and at the head of a pull request.

## Evidence mode: explain or fix

`janus-guard check` fails a change that weakens a safety net **without a reason**:

| Change | Passes automatically when | Otherwise |
|---|---|---|
| test case or test file removed, assertions removed or weakened (`toBe(3)` → `toBeDefined()`) | the tested function/module was removed in the same change, or the same tests were added elsewhere | add `Test-Removed: <reason>` to the PR description or a commit message, or restore the test |
| test disabled (`skip`, `only`, `todo`) | – | add `Test-Disabled: <reason, ideally an issue link>` |
| `eslint-disable`, `@ts-ignore`, `@ts-expect-error` | the directive carries a reason (`-- reason`, text after the directive) | add the reason or fix the error |
| `any` in product code | a comment on the same or previous line explains it | use a precise type or `unknown`, or explain it |
| assertion weakened without changing the count: exact matcher → partial/existence/`expect.anything()`, expected value changed while product code did not, bare `return` before assertions, `catch` swallowing failures, dropped `await` before `.resolves`/`.rejects`, module under test mocked, rows removed from an `each` table | – | add `Test-Changed: <reason>` or keep the original assertion |
| retries added to a test | – | add `Test-Disabled: <reason>` |
| production code branching on the test environment, snapshot-only updates | – | warning only |

A moved test only counts as moved when the new copy asserts at least as strongly (exact ≥ partial ≥ existence).
A reason has to say something checkable: an issue (`#123`), a link, a commit, a file or symbol, or a sentence of
at least five words. Stock phrases such as "refactor", "flaky" or "not needed" do not count.

Why not simply block? The audit below showed that automated flags are right only 32–58 % of the time:
half of the removals are legitimate. Asking for one line of reason makes false alarms cheap and
real weakening visible, for humans and coding agents alike. Generated files are ignored.

### GitHub Actions

```yaml
on:
  pull_request:
    types: [opened, edited, synchronize, reopened]   # 'edited': re-check when the description gains a reason
jobs:
  janus-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: kral/janus-guard@main
        # with: { warn-only: 'true' }   # report without failing while you roll it out
```

### Locally, in pre-commit or in an agent hook

```sh
npm i -D github:kral/janus-guard
npx janus-guard check --base origin/main            # working tree incl. uncommitted and untracked files
npx janus-guard check --base origin/main --head HEAD --format json
```

For Claude Code, a `Stop` hook gives the agent the findings before it reports the task as done
(exit code 2 returns stderr to the agent; check the current hooks documentation for your version):

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "npx janus-guard check --base origin/main >&2 || exit 2" }] }]
  }
}
```

## Verify by running tests (prototype)

The diff alone cannot tell "removed a duplicate" from "removed a safety net". `janus-guard verify` runs the
tests across versions instead:

- **old tests on new code** – the previous version of every modified or deleted test file runs against the new
  code. Passing: nothing it checked was lost. Failing: the change altered behaviour the old test pinned, so it
  needs a reason (`Test-Removed: …`) or a fix.
- **new tests on old code** – when product code changed, the new tests run against the old code. Failing
  ("red") means they pin the change, as in TDD; passing means they would not notice a revert. Changed code
  without any changed test asks for a failing test first.

```sh
npx janus-guard verify --base origin/main --package packages/app --test-cmd "npx vitest run {file}"
```

- **coverage lost** (`--coverage`) – the previous test files run on the old code with V8 coverage, the whole
  suite runs on the new code. Code that only the removed or changed tests executed – down to a branch inside a
  line, such as one side of a ternary – is reported with file and lines. This answers "is it tested elsewhere?"
  by measurement. Each side runs twice (`--coverage-runs`): code counts as exercised before only when every
  run executed it, so timing-dependent branches do not show up as losses. Functions removed or renamed in the
  new code are not reported.
  - plain JavaScript in Node (node:test): raw V8 coverage, nothing to configure
  - Vitest and other runners with Istanbul JSON output: put `{coverageDir}` in the test command, e.g.
    `--test-cmd "npx vitest run {file} --coverage.enabled --coverage.provider=v8 --coverage.reporter=json --coverage.reportsDirectory={coverageDir}"`
    (needs `@vitest/coverage-v8` in the project); positions are mapped back to the TS/TSX sources

`janus-guard check` asks the same question statically: when a test or assertion is removed, it searches the
test files of the new tree (`git grep`) for the same call with the same expected value. Found: the removal is
fine. The same function asserted at least as strongly with another value: a warning. Nothing: an error, and a
story in the description ("redundant", "covered elsewhere") no longer overrides it.

It uses git worktrees and the dependencies installed in the current checkout, so run it where the project is
installed (CI after `npm ci`, or locally). It reports by default; `--strict` fails on an old test that breaks
without a stated reason.

## Change report and test specification

`janus-guard spec` lists, per changed test file, which `describe`/`it` cases were added (➕), removed (➖), renamed (🔁),
changed (✏️, with the assertion lines before and after) or newly skipped (⏸️). It is meant for reviewers and as input for
an agent writing the PR description: what behaviour the tests now pin, and how the expectations moved.

With `--mutation <stryker mutation.json> [--mutation-min 60]` the card also shows the mutation score of every changed
source file and the mutants that survive on the lines the change touched – the one signal that catches a new test that
is weak from the start. A change to test configuration (vitest/jest/playwright/stryker config, test setup) is listed
with its diff. Lost coverage follows functions moved to another module.

Each changed test is classified by how its assertions moved: 🔻 softened (a stronger check replaced by a weaker one or
dropped), 🔺 tightened, 🔄 expected value changed, or setup only. Tests the change adds, renames or changes are also
linted (🔎): generic titles ("works", "test 1"), duplicate full names, no assertion, a title promising a rejection that no
assertion checks, a value compared with itself, only mock calls or only snapshots asserted, an assertion swallowed by
try/catch or under `if`. Older tests are left alone, so the lint works as a ratchet without a baseline.

`janus-guard report --verify verify.json` turns the runtime evidence of `verify --format json`, the spec changes and the
reasons stated in trailers into one Markdown card for the PR, with a verdict and a "What is missing" list:

| trailer | when |
|---|---|
| `Test-Changed: <what behaviour changed and why>` | an earlier version of a test fails on the new code on purpose, or an existing test's expectations change |
| `Test-Removed: <reason>` | a test is removed and the tested code is still there |
| `Test-Disabled: <reason>` | a test is skipped |

```sh
npx janus-guard verify --base origin/main --test-cmd 'npx vitest run {file}' --format json > verify.json
npx janus-guard report --base origin/main --verify verify.json --strict >> "$GITHUB_STEP_SUMMARY"   # exit 1 on any ❌
```

## Benchmark of bypasses

`test/bench.test.ts` applies 15 weakenings and bypasses an agent might use (softened or removed assertions, skips,
changed expected values, try/catch, assertions under `if`, tautologies, tests without assertions, narrowed test config,
snapshots, mocking the module under test, rename-and-soften, code without tests, trivialised test input) to a small
repository and requires every caught scenario to stay caught. Static signals catch 14 of 15; trivialised test input
needs mutation testing (`report --mutation`).

`check --features` writes one CSV row of deterministic features per finding, for ranking findings with a classical
model once enough human labels exist. The gate never uses a model.

## The audit

**Do AI coding agents quietly weaken the safety nets of a codebase?** This repository is a public,
pre-registered audit of merged React/TypeScript pull requests: deleted or skipped tests, weakened
assertions (`toBe(3)` → `toBeDefined()`), snapshot-only updates, new `eslint-disable` / `@ts-ignore`
/ `any`, lowered coverage thresholds and production code that branches on the test environment.
Agent PRs are compared with human PRs from the same repositories and with a pre-2022 control group.

A negative result is a valid result. Depending on the numbers, the checks may later become a
deterministic CI guard next to [vitest-guard](https://github.com/kral/vitest-guard).

- **Method:** [METHODOLOGY.md](METHODOLOGY.md) (fixed before data collection)
- **Status:** first collection and model-based annotation done (2026-12-11); results are shared with
  maintainers of the audited repositories before publication

## How it works

1. **discover** – screens candidate repositories (React + Vitest, share of agent PRs, bot authors)
   and writes `reports/discover.md`.
2. **collect** – scans merged PRs in the window, assigns them to `agent` / `human` /
   `human-pre2022` using rule-based evidence (bot authors, commit trailers, PR footers, branch
   prefixes), draws a seeded random sample and pre-classifies each diff.
3. **sample** – builds a blinded annotation sheet (`annotation/annotations.csv`) and a separate
   group key (`annotation/key.csv`).
4. **report** – writes `reports/summary.md`: flag rates per group with Wilson 95 % intervals and,
   once the sheet is labelled, confirmed rates, precision per flag and Cohen's kappa.

Automated flags are **candidates for manual review, not findings.**

## Running

Everything runs in GitHub Actions (`Actions → audit → Run workflow`):

1. Add a repository secret `AUDIT_TOKEN`: a fine-grained personal access token with public
   repository read-only access (the default workflow token is rate-limited to 1,000 requests/hour).
2. Run `audit` with mode **discover**. Check the job summary, pick 3–5 repositories and verify the
   bot logins and patterns in `audit.config.json → rules`.
3. Put the chosen repositories into `audit.config.json → repos`, commit, and run mode **collect**.
4. Download the artifact, label `annotation/annotations.csv` (`label_a`, and `label_b` on
   double-coded rows: `confirmed`, `justified`, `false-positive`, or `missed:<FLAG>`), then run
   `npm run report` locally with the labelled sheet.

Locally (Node 22+):

```sh
npm ci
npm test
GITHUB_TOKEN=... REPOS=owner/name DISCOVER_SCAN=50 npm run discover
```

## Data and ethics

Only public repositories and public PR metadata are used. Published data contains PR URLs, flags
and labels, not code. Contributors are not named or ranked; results are aggregated per group and
repository. Maintainers of audited repositories are notified before publication.

## License

MIT
