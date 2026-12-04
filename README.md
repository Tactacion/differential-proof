# differential-proof

AI coding agents attach a video or screenshots to their pull request as proof that the change works, and teams merge on that proof instead of reading the diff. But the proof is made by the same agent that wrote the code, so it can show something that already worked before the PR. `diffproof` replays the proof on the base branch and on the PR, from the same starting state, and a required GitHub check passes only if the proof **fails on base and passes on the PR**.

A proof is a short JSON browser script that ends in an assertion. The CLI checks out both commits as git worktrees, starts the app from each one in turn, replays the proof in Chromium through Playwright a few times per side, and turns the two sets of results into a verdict.

![Overview: one proof is validated, replayed against the app started from the base worktree and then the PR worktree, and the two sets of runs become one verdict](docs/figures/overview.svg)

*Figure 1 - one `diffproof run`. The proof is validated once, then replayed against the app started from each worktree, base first. `src/verdict.js` is the only place a verdict is decided.*

The demo repo `Tactacion/diffproof-demo` has two PRs that show both outcomes (as recorded in the earlier README and in `CLAUDE.md`, not re-checked for this write-up):

- [PR #2 - fake fix, **blocked**](https://github.com/Tactacion/diffproof-demo/pull/2) - the agent's proof also passes on `main` ("Vacuous proof"), and its before/after GIFs look identical
- [PR #4 - real agent fix, **both checks green**](https://github.com/Tactacion/diffproof-demo/pull/4) - a Replicas agent fixed [issue #3](https://github.com/Tactacion/diffproof-demo/issues/3) and wrote its own proof, the check replayed it (PROVEN), and an independent verifier's proof written from the issue alone came back PROVEN too

## Setup & Run

Needs Node 18+ and git (see Requirements for a note on the Playwright version).

```bash
npm install
npx playwright install chromium ffmpeg
npm test
npm run demo -- --video
```

`npm test` runs the 30 unit tests in `test/` (proof format, verdict logic, diff coverage - no browser needed). `npm run demo` builds `.demo-repo/` and runs the three scenarios listed under Example. Results and the before/after videos land in `.diffproof/<timestamp>/`.

These commands come from `package.json`, `demo/run-demo.sh` and the earlier README. They were not re-run for this write-up.

### On your own repo

1. Write a proof (format below and in `docs/SPEC.md`, or the `/write-proof` skill in Claude Code) and check it with `node bin/diffproof.js validate proofs/my-fix.json`.
2. Run:

```bash
node bin/diffproof.js run --repo ../my-app --base main --head my-branch \
  --proof proofs/my-fix.json --setup "npm ci" --start "npm run dev" --video
```

Your app must listen on `$PORT` (4100 unless `--port` says otherwise). Exit code is 0 when the check passes, 1 when it fails, 2 for usage errors. `node bin/diffproof.js --help` lists every flag. The ones that matter most:

- `--setup "<cmd>"` - runs once in each checkout before the app starts (e.g. `npm ci`)
- `--reset "<cmd>"` - runs before every proof run, to restore the same data (re-seed a DB, clear files)
- `--runs <n>` - runs per side (default 3), to catch flakiness
- `--allow-external` - lets the page reach other hosts (blocked by default)
- `--json` - prints the full result as JSON instead of the summary

### As a Replicas automation

The live checks run as [Replicas](https://replicas.dev) automations triggered on `pull_request.opened` and `pull_request.synchronize`. The agent finds the proof in the PR (a JSON file under `.proofs/`, or a fenced block tagged `diffproof` in the description), runs `diffproof` with `--report-check`, and `diffproof` reports the GitHub check itself - the agent never decides the verdict. The prompts for both automations (Differential Proof, and the M5 Independent Proof verifier that writes its own proof from the issue alone) are in [`docs/automation-prompt.md`](docs/automation-prompt.md). A warm hook that preinstalls the checker is in [`docs/PLAN.md`](docs/PLAN.md) (M1).

## How It Works

`bin/diffproof.js run` does this, in order:

1. reads and validates the proof (`src/proof.js`), then fills in the defaults (`kind: bugfix`, `start_path: /`)
2. resolves `--base` and `--head` to commits and stops if both are the same commit
3. checks both out as detached git worktrees in a temp directory (`src/proc.js`)
4. for each side, base first, on the same port: runs `--setup`, starts the app with `--start` and `PORT` set, waits until `--ready-path` answers with any HTTP status (up to 180 s), then replays the proof `--runs` times, each in a fresh browser context, with `--reset` before every run
5. stops the app (SIGTERM to its process group, SIGKILL after 5 s) and moves on to the next side
6. hands both sides' runs to `decide()` in `src/verdict.js`, writes `result.json` and `summary.md`, and reports the check if `--report-check` is set

Every run starts from the same browser state (`src/runner.js`). The clock starts at `2026-01-01T09:00:00Z` (time still moves), `Math.random` is replaced by a seeded mulberry32 generator (seed 42 unless `--seed` says otherwise), the viewport is 1280x800 with `en-US`, UTC and reduced motion, and requests to any host other than the app are aborted. A run ends as a pass, an `assertion` failure (an `expect_*` step failed), `unreplayable` (a non-assertion step could not run, e.g. the button does not exist yet) or `infra` (the app or browser broke).

### Verdicts

![Verdict matrix: the check passes only for PROVEN, PROVEN (weak) and, for refactor proofs, PRESERVED. Every other pair of base and PR outcomes fails it.](docs/figures/how-it-works.svg)

*Figure 2 - what `decide()` in `src/verdict.js` returns for each pair of side outcomes. Only the three blue cells pass the check. INCONCLUSIVE (in grey) fails it too, so a broken or flaky run sends the PR to a human instead of letting it through.*

PROVEN (weak) means base could not even run one of the steps, so the proof shows the new UI exists, not that it behaves correctly. For a `bugfix` proof the summary adds a warning about that. `summary.md` is the markdown the check shows: the verdict, a base/PR table of outcomes, the reasons, the first error on each side and the diff coverage line.

### Diff coverage

On the PR side's first run, Playwright's JS coverage records which source ranges ran. `src/coverage.js` takes the added lines from `git diff --unified=0 base...head` and looks for them, by content, in the executed text (inline scripts generated by server code carry page URLs, not file paths). The result is `touchedChangedCode: yes | no | unknown` in `result.json` and in the summary. It is a signal next to the verdict and never changes it.

### Proof format

From `demo/proofs/invoices-export.json`:

```json
{
  "name": "Invoices export shows a ready file",
  "claim": "Clicking Export on the Invoices page now produces invoices.csv",
  "kind": "bugfix",
  "start_path": "/invoices",
  "steps": [
    { "action": "click", "target": { "role": "button", "name": "Export" } },
    { "action": "expect_text", "target": { "role": "status" }, "text": "Export ready: invoices.csv" }
  ]
}
```

- `kind` - `bugfix` (default), `feature` or `refactor` - a refactor proof should pass on both sides
- actions - `goto`, `click`, `fill`, `press`, `select`, `check`, plus the assertions `expect_visible`, `expect_hidden`, `expect_text`, `expect_url`, `expect_count`
- targets - exactly one of `role` (with optional `name`), `label`, `text`, `testId`, `placeholder`, plus optional `exact` and `nth`
- at least one assertion, and the last step must be one (a recording with no assertion cannot fail)
- at most 100 steps, and `goto` paths start with `/` so the proof stays on the app
- element refs like `[ref=42]` are rejected - they reset on navigation and do not transfer between machines

## Example

`demo/make-demo-repo.sh` builds a small dependency-free Node app with two pages, Reports and Invoices, each with an Export button. On `main` the Invoices button calls `exportInvoices()`, which is never defined, so the click throws and nothing shows. `demo/run-demo.sh` then runs three scenarios on port 4321, 2 runs per side:

| PR branch | Proof | Expected verdict | Why |
| --- | --- | --- | --- |
| `fix-invoice-export` | `invoices-export.json` | PROVEN | the fix defines `exportInvoices()`, so the status text only appears on the PR |
| `fake-fix` | `reports-export.json` | VACUOUS | the proof clicks Export on Reports, which already works on `main` |
| `fake-fix` | `invoices-export.json` | HEAD_FAILS | `fake-fix` calls `window.invoiceExporter`, which does not exist, so the click still throws |

The expected verdicts are the ones `demo/run-demo.sh` prints next to each scenario. `CLAUDE.md` records `touchedChangedCode` as yes, no and yes for the three.

## What's In The Repo

- `bin/diffproof.js` - the CLI (`validate`, `run`)
- `bin/verdict-log.js` - collects the Differential and Independent Proof check results across a repo's PRs as JSONL, with whether each PR was merged, closed or reverted (M6 in `docs/PLAN.md`)
- `src/proof.js` - proof format and validator
- `src/runner.js` - replays one proof in a fresh Playwright browser context with the determinism controls
- `src/proc.js` - git worktrees, starting and stopping the app, shell hooks
- `src/verdict.js` - pure verdict logic, no I/O
- `src/coverage.js` - maps JS coverage and the diff to `touchedChangedCode`
- `test/` - 30 `node:test` cases for the proof format, verdicts and coverage
- `demo/` - demo app generator, the two demo proofs, the demo runner
- `docs/SPEC.md` - design, proof format, verdict table
- `docs/PLAN.md` - milestones from local demo to a required check on Replicas
- `docs/REPLICAS.md` - what is confirmed about Replicas, with sources and open questions
- `docs/automation-prompt.md` - prompts for the two Replicas automations
- `CLAUDE.md`, `.claude/` - project notes, two skills (`/diffproof`, `/write-proof`) and a `proof-skeptic` agent for Claude Code

### Working on this with Claude Code

Open this folder in a terminal and run `claude`. It reads `CLAUDE.md` automatically. Useful starts:

- "Run M0 from docs/PLAN.md and tell me if all three verdicts match."
- "/write-proof the Export button on Invoices does nothing"
- "Start M4 from docs/PLAN.md. Write the tests first."

## Optimizations Implemented (marked in code with opt: comments)

- `bin/verdict-log.js` - the `/revert/i` test on the default-branch log runs once before the PR loop instead of once per merged PR - the log does not change between PRs (one scan instead of up to 200)

## Optimizations Worth Doing Next (not done here)

- `src/coverage.js` `subtractIntervals()` rebuilds the whole covered list for every count-0 hole, O(holes x ranges) per script. Both lists are sorted after `mergeIntervals()`, so one two-pointer sweep would do it in O(holes + ranges), which matters for large bundles with thousands of functions. Not done because the touching and nested range cases need `test/coverage.test.js` re-run, and nothing was run here.
- `src/coverage.js` `touchedChangedCode()` checks every added line against every executed text with `includes`, O(lines x executed text). Splitting the executed text into trimmed lines in a `Set` would make each lookup O(1). The catch is that the match changes from substring to whole line, so a changed line that a coverage range cuts in the middle would stop counting.
- `bin/diffproof.js` `cmdRun()` runs base and head one after the other, each with its own setup, app start and runs, so wall time is about twice one side. Running both sides at once on two ports would roughly halve it. The catch is shared state (a DB, files) touched by both apps at once, which `CLAUDE.md` rules out until that is solved.
- `bin/verdict-log.js` `main()` makes one `gh api .../check-runs` call per PR, one at a time, for up to 200 PRs. One GraphQL query, or a small pool of async `execFile` calls, would cut that to a handful of round trips. The catch is GitHub rate limits and a different response shape, and rows have to stay in PR order.

## Issues & Special Notes

- `--setup`, `--start` and `--reset` run through `bash -c` inside temporary worktrees in the OS temp directory, which are deleted afterwards unless `--keep-worktrees` is set
- base and head share one port (4100 by default) and run one after the other, so anything the app writes outside its worktree (a DB, files elsewhere on disk) carries over to the PR side unless `--reset` restores it
- requests to any host other than the app are aborted unless `--allow-external` is set, so an app that loads fonts or scripts from a CDN will see those fail
- `crypto.getRandomValues`, `crypto.randomUUID`, server-side clocks and server-side randomness are not controlled - they show up as flaky runs, which become INCONCLUSIVE
- INCONCLUSIVE fails the check on purpose (`src/verdict.js`) - a required check should not pass while nobody knows the answer
- `--video` needs Playwright's ffmpeg - without it the run is retried without video and a warning is added to the result
- diff coverage is Chromium-only, comes from the PR side's first run, and only counts added lines of 10+ characters that contain a letter (`no` is expected for server-only changes)
- if the `replicas automation check` call behind `--report-check` fails, `diffproof` prints a warning and the exit code still follows the verdict

## Requirements

- Node 18+ (`engines` in `package.json`) and git. The lockfile pins `playwright` 1.64.1, whose own `engines` field asks for Node 20+
- `playwright` is the only npm dependency. Chromium and ffmpeg come from `npx playwright install chromium ffmpeg` (ffmpeg only matters for `--video`)
- bash - the demo scripts and the `--setup` / `--start` / `--reset` hooks run through it
- the `replicas` CLI for `--report-check`, and the `gh` CLI (logged in) for `bin/verdict-log.js`
- `.env.example` lists `REPLICAS_API_KEY`. Nothing in `src/` or `bin/` reads it

A CLI checker with a local three-scenario demo and 30 unit tests. `CLAUDE.md` marks milestones M0 to M5 in `docs/PLAN.md` as done, and M6 (`bin/verdict-log.js`) needs verdict data collected over time before it can answer its question.
