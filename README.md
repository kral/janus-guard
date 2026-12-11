# janus-guard

> Janus looks back and forward at once – at the base and at the head of a pull request.

**Do AI coding agents quietly weaken the safety nets of a codebase?** This repository is a public,
pre-registered audit of merged React/TypeScript pull requests: deleted or skipped tests, weakened
assertions (`toBe(3)` → `toBeDefined()`), snapshot-only updates, new `eslint-disable` / `@ts-ignore`
/ `any`, lowered coverage thresholds and production code that branches on the test environment.
Agent PRs are compared with human PRs from the same repositories and with a pre-2022 control group.

A negative result is a valid result. Depending on the numbers, the checks may later become a
deterministic CI guard next to [vitest-guard](https://github.com/kral/vitest-guard).

- **Method:** [METHODOLOGY.md](METHODOLOGY.md) (fixed before data collection)
- **Status:** v0.1 – tooling ready, no data collected yet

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
