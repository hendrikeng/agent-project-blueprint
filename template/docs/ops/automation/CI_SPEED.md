# CI Speed

Status: canonical
Owner: {{DOC_OWNER}}
Last Updated: {{LAST_UPDATED_ISO_DATE}}
Source of Truth: This document.

Target: a PR result in less than 2 minutes at the median and less than 3 minutes at p95.
Cost rule: the billed minutes per run must not increase. Get faster by doing less work, not by paying for larger machines.
Use the standard runner size. Do not use larger runners.
The defaults below keep each part of a job inside a budget. Each budget is a `timeout-minutes` value. A slower job fails.

| Part | Default | Budget |
| --- | --- | --- |
| Wait | GitHub's standard runner (`ubuntu-latest`), or the label in `CI_RUNNER`. Jobs that deploy or release always use `ubuntu-latest`. `concurrency` with `cancel-in-progress`. | Less than 10 seconds |
| Setup | Blobless clone (`filter: blob:none`), not a shallow clone. `.github/actions/setup` restores `node_modules`. `ci-cache.yml` seeds the cache on `dev` and `main`, and a weekly run keeps the cache of the default branch. | Less than 30 seconds |
| Install and scripts | pnpm installs packages with `minimumReleaseAge`, `strictPeerDependencies`, and `engineStrict` in `pnpm-workspace.yaml`. Workflows run scripts with `node --run`. | Part of setup |
| Format and lint | oxlint, and `bun fmt` or oxfmt. Python: Ruff. | Less than 5 seconds |
| Typecheck | `bun check`, or `tsc` from TypeScript 7. `vue-tsc` for `.vue` files. | Less than 5 seconds |
| Tests | Vitest with `isolate: false` and random order. Build the application once for each test process and reuse it across test files. Split shards by recorded test duration. Python: pytest with pytest-xdist and pytest-randomly. | Less than 60 seconds for each shard |

Each job pays its own setup and a rounded billed minute. Thus short gates share a job, and only long gates get their own job.
Lint and typecheck run in `Fast Gate`. The build and the unit tests run in parallel jobs: `Project build` and `Project unit-tests`.
`Fast Gate` sets `PROJECT_GATES_IN_JOBS`, so it does not run these two gates again. Full Gate requires both jobs for code scopes.
Move migration checks and the tests of other applications out of the slowest job only if the billed minutes do not increase.

## Runner Choice

Each job that does not deploy or release runs on `${{ vars.CI_RUNNER || 'ubuntu-latest' }}`. Without the variable, this is GitHub's standard machine, which works in every repository.
To use another provider, the owner sets the repository variable `CI_RUNNER`:

1. Make sure that the provider is installed for the account that owns the repository.
2. Set `CI_RUNNER` to exactly one label of that provider. A list of labels does not work. Select a machine with 2 vCPUs, because the time budgets assume this size.
3. After each change of the variable, start one run and make sure that it gets a machine within a minute. If it does not, cancel the run and delete the variable. A job with a wrong label waits up to 24 hours and then ends as cancelled.

A job that deploys or releases always runs on `ubuntu-latest`, for example the job in `release-tag.yml`. Do not use `CI_RUNNER` in such a job.
These jobs publish, or they can read deployment secrets, so a change of the variable must not move them to another provider.
If you add a deployment job, give it the fixed label too.
The jobs in `pr-draft.yml` and `ci-full-label.yml` follow `CI_RUNNER` and get a GitHub token with write access, so the owner must trust the provider of that label with this token.

Private repositories have a limited number of free minutes on GitHub's machines.
If hosted CI cannot run, for example because these minutes are used up, the local full gate replaces it. See [Daily Workflow](LITE_QUICKSTART.md).
The local gate does not replace a check that ran and failed.

## Weekly Cache Run

GitHub removes a cache that no run reads for 7 days. Thus `ci-cache.yml` also runs once a week, on Monday at 04:23 UTC.
The run reads the cache of the default branch. If GitHub removed that cache, the run installs the dependencies and saves the cache again.

GitHub starts a schedule only on the default branch, but all branches can read the cache of that branch.
Thus pull requests into `dev` get a cache whether `dev` or `main` is the default branch.
If `main` is the default branch and the lockfile on `dev` is different, a pull request into `dev` can get the older cache from `main`. The install then adds the missing packages.
The next push to `dev` that changes the dependencies saves an exact cache for `dev` again.

## Runtime And Tools

New projects use Node 26, the active LTS line. The setup action installs Corepack on Node 26, because Node 25 and later do not include it.

Bun is a good first candidate for format, typecheck, and install, but it is not required. Measure each of the three alone, and keep the current tool where Bun loses a check or saves no time.
Run tests on the same runtime as production.

## Affected Tests

On PRs outside `main`, `Project unit-tests` runs the `affectedCommand` of the `unit-tests` gate, for example `pnpm test --changed origin/dev`.
The `ci:full` label, PRs into `main`, and merge groups run the full suite.
If the PR ran only affected tests, Full Gate fails until the `ci:full` run passes. Thus the full suite runs before a change gets to `dev`.
If the test runner cannot select tests, set `affectedCommand` to the unit test command. Then every PR run is a full run.
After you add selection, hide a real change from the selection on purpose, and make sure that CI fails.

The pre-push hook runs format, lint, and typecheck on the changed files. See [Daily Workflow](LITE_QUICKSTART.md).

## Slow Local Full Gate

If the database tests take most of the time of `verify:full`, first measure five parts separately: the server start, the schema, the seed data, the test body, and the reset between tests. Then select the setup that removes the largest part:

- If the schema takes less than about one second for each database, do not add a template database. Share the seed data that tests repeat, and run the test files on separate databases.
- If the schema takes longer, and the tests need commits or their own schema, copy a migrated template database for each shard or file. The harness creates the copies, and the test role keeps its restricted rights. A copy does not include database settings (`ALTER DATABASE ... SET`) or grants on the database itself, so apply them again.
- If tests change roles or other state of the whole server, give each of these tests its own server. Start it from a copy of a prepared data folder. Stop the prepared server before you copy its folder.
- Tests of migrations always run the real migrations.

When you run the tests as shards at the same time on one machine, prevent these traps:

1. Give each shard its own database.
2. Use `-c fsync=off` only on a throwaway server, never on a server that holds data to keep. Do not use it for tests of locks, commit timing, or durability. With `fsync` on and several shards, one `DROP DATABASE` took up to 38 seconds, so test hooks reached their time limit. Use one shard on such a server.
3. Make the run fail if a test file did not run exactly once.
4. Stop at the number of shards where the longest test file sets the time. More shards then save nothing.
5. Drop the databases and stop the throwaway servers at the end, also after a failure or a signal.

On one project, 3 shards took 642 seconds. The same tests took 1,580 seconds without shards (measured on 2026-12-22).
The `test-audit` skill of the agent toolkit has the full recipe in `references/database-tests.md`.

With `isolate: false`, a library can also leave state in the shared worker. For example, Storybook brings its own copy of `user-event`, and its document listeners broke typing in later test files.
A failing order can pass when you replay its seed, because the seed does not fix which files share a worker. To find the cause, run the suspected files in order with one worker.

## Starter Configuration

Starter configuration for a TypeScript project that uses Bun for format and typecheck:

- `.oxlintrc.json`: `{ "categories": { "correctness": "error", "suspicious": "error", "perf": "error" } }`. Turn on more rules when the project is clean.
  Some ESLint `recommended` rules are not in these categories. Turn them on by name, for example `no-regex-spaces`, `no-useless-assignment`, and `preserve-caught-error`.
- `package.json` scripts: `"lint": "oxlint --deny-warnings"`, `"format": "bun fmt"`, `"typecheck": "bun check"`, `"test": "vitest run"`.
- `bunfig.toml` with a `[fmt]` section, for example from `bun fmt --init`. The changed-file check then uses `bun fmt`.
  CI installs Bun only when `bunfig.toml` exists. Keep the file also if you use only `bun check`.
- `bun test` runs the tests on Bun. Use it only if production also runs on Bun, and measure it against Vitest before you switch.
- `vitest.config.ts`: `test: { isolate: false, sequence: { shuffle: true }, testTimeout: 45000 }`. Write the cleanup rules from `AGENTS.md` into each test file.

If `vue-tsc` or a framework cannot use `bun check` or TypeScript 7 yet, keep its checker. Record the measured reason in `docs/governance/project-gates.json`.
Before you replace a tool, run the old tool and the new tool side by side. List each finding that the new tool does not find.

Starter configuration for a Python project: `uv sync --frozen` installs, `ruff format --check` and `ruff check` lint, and `pytest -n auto -p randomly` tests.
The harness changed-file check finds Ruff through `ruff.toml`, `.ruff.toml`, or `[tool.ruff]` in `pyproject.toml`.

## Measurements

Measured on the blueprint (83 `.mjs` files, checked as JavaScript) on 2026-11-21:

- Typecheck: `tsc` 5.9.3 took 1.9 to 3.2 seconds (54 errors). TypeScript 7.0.2 took 0.25 to 0.71 seconds. `bun check` (Bun 1.4.5) took 0.08 seconds.
  `bun check` and TypeScript 7 reported the same 52 errors. The 2 extra `tsc` 5.9 errors are inference differences for JavaScript.
- Format: `bun fmt --check` took 0.03 to 0.04 seconds. `oxfmt --check` took 0.08 to 0.33 seconds.
  On 91 files that oxfmt formatted, `bun fmt` changed 1 file: it joins one method chain to fewer lines.

## Kept Tools

These tools stay because the replacement loses a capability or saves no time. Measured on 2026-11-21.

- pnpm stays the package manager. Bun 1.4.5 installs conflicting peer dependencies without an error, does not check `engines`, and has no documented strict release-age setting.
  With a `node_modules` cache keyed on the lockfile, Bun saves about 0 seconds in CI.
- Workflows and harness scripts use `node --run`. It started a script in 87 ms. `npm run` took 220 ms. `bun run` took 67 ms, but CI then needs a Bun setup step.
- `vue-tsc` stays for `.vue` files. TypeScript 7 cannot check them.
- ESLint with the Vue plugin stays for `.vue` templates. oxlint has no Vue template rules. The changed-file check runs both linters when both are configured.
- An ESLint configuration can drop type-aware rules when `PRE_PUSH_FAST=1`. In fast mode, the pre-push hook turns off unused-directive reports, so the directives of the dropped rules do not block the push. See [Daily Workflow](LITE_QUICKSTART.md).
- Vitest uses jsdom by default. On one Vue project, happy-dom took 234 seconds against 170 seconds for jsdom and failed 216 tests. Measure before you switch.
