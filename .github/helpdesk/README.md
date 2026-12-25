# Sir Knight Lop the Second

Sir Knight Lop the Second is the always-on review and triage agent for
local-operator-ui. It reviews pull requests, triages issues, and screens
promotional/vendor-submitted listings on issues and young fork pull requests,
reporting back on GitHub as a comment. Internally it is the **helpdesk** bot —
the name of the workflow, the team, and this directory; "Sir Knight Lop the
Second" is the visible identity.

This directory holds everything it needs: the workflow that runs it, the
reconciler that decides when a pull request is due an engagement, the prompt
for each engagement, the saved team (manager + roster) the run attaches, and the
two agent roles that are not packaged with the harness.

## How it runs

`.github/workflows/helpdesk.yml` — how it engages:

| Engagement | Effect |
| --- | --- |
| Sweep — `schedule`, hourly (`17 * * * *`) | Reconciles every open PR and dispatches an engagement for each one that is due: `review`, `verdict` once the contributor's rounds have settled, or `triage` for a young unscreened fork PR |
| PR becomes due (`review`, sweep-dispatched) | One concise guidelines-compliance review on the PR's current head (same-repo, non-draft PRs only) |
| PR's rounds settle (`verdict`, sweep-dispatched) | The terminal ✅/❌ compliance verdict — one per head (same-repo, non-draft PRs only) |
| Young fork PR (`triage`, sweep-dispatched) | A promotional screen (`prompts/pr-triage.md`) on a non-draft, non-bot fork PR created within `WINDOW_DAYS` (7) — closes ONLY a clear vendor-driven/promotional listing or ad with no independent user demand (after one comment), and otherwise posts NOTHING and leaves the PR open |
| Issue opened | One triage comment — immediately; issues do not wait. Closes (`not planned`, after the comment) ONLY in the narrow promotional/vendor-requested case |
| A comment containing `@sir-knight-lop-the-second` on a PR or issue (write-access users) | A review pass (PR) or a triage pass (issue) in a fresh run, regardless of the sweep's gates (`triage-pr` has no mention trigger) |
| `workflow_dispatch` with a `pr` (and optional `mode=verdict` or `mode=triage`) or `issue` input | Operator-requested run, e.g. `gh workflow run helpdesk.yml -f pr=1234`; bypasses the already-engaged gate. `mode=triage` runs only `triage-pr` (never code review) |

The bot was introduced as **Aida**; `@aida` and `@Aida` remain accepted as
legacy aliases, so threads from before the rename keep working.

The bot DEFERS: a pull request is engaged only when it is due, and one
engagement is one run.

- **Review** — a PR that is non-draft, same-repo, and has waited
  `REVIEW_DELAY_MINUTES` (30) since it became reviewable (its creation, or the
  latest ready-for-review transition when it was a draft) — with **no
  review-family activity and no bot review** — gets one concise
  guidelines-compliance review, once. Pushes, reopens and draft flips do not
  re-trigger by design: the PR's own CI carries the per-push signal, and every
  engagement spends provider tokens. After a push, a write-access user comments
  a mention for a pass scoped to the delta.
- **Verdict** — when the contributor's own rounds exist (see the marker
  contract below), have settled for `VERDICT_SETTLE_MINUTES` (15), and the
  latest family comment is a round (not a remediation reply) carrying a
  terminal-ish signal — and the head has not moved since that round — the
  sweep dispatches the terminal **✅/❌ compliance verdict**. Per head: a
  moved head can earn a new verdict once its own rounds go terminal, and a
  thread that is not terminal gets no comment at all (the run log carries the
  reasoning).
- **Promotional triage (`triage`)** — two narrow surfaces, never code review:
  - Issues: judged first on every issue triage. Closed as `not planned` ONLY
    when the request is a vendor-driven/marketing-framed listing of an external
    commercial product, plugin/MCP integration, or provider in the built-in
    catalog/marketplace/provider lists (or pure product advertising), the
    author is not `OWNER`/`MEMBER`/`COLLABORATOR`, there is no demonstrated
    critical mass of independent user demand, and none of the prompt's
    never-close rules or uncertainties apply.
  - Fork PRs (`triage-pr` job): the sweep screens non-draft, non-bot fork PRs
    whose `createdAt` is within `WINDOW_DAYS` (7 days), before any
    conflict/window checks. It never screens same-repo PRs (those go to
    `review`/`verdict`), never reviews code, never checks out fork code, and
    never checks mergeability (a `CONFLICTING` fork PR still gets screened).
    It closes (`gh pr close`, never `--delete-branch`, after one comment)
    ONLY when all four conditions in `prompts/pr-triage.md` hold: catalog/list
    or advertising subject, non-maintainer non-bot author with evident
    affiliation or marketing framing, no maintainer endorsement or organic
    independent user demand (self-filed linked issues from the same promoter
    do not count), and not a real bug fix or maintainer-requested change — with
    zero uncertainty. Anything uncertain is left open with NO comment.

The sweep is idempotent and re-decides on each hourly run (`cron: '17 * * * *'`);
each due engagement is dispatched as its own run of this workflow
(`-f pr=… -f mode=review|verdict|triage -f source=sweep`), so every engagement
keeps one execution path with its own run, log and timeout (`review` and
`verdict` run in the `review` job; `triage` runs in the `triage-pr` job). A
sweep-dispatched run re-checks that the engagement is still due
(`reconcile.sh check`) before spending provider tokens — between the decision
and the run, a bot review or a round can appear and make a review/verdict moot,
or a PR can close, become a draft, or belong to a bot and make a `triage` moot.
The sweep also waits for the thread to move: a verdict whose rounds predate the
current head (a push landed after the latest round) is deferred to the new
head's rounds, and an engagement whose state a recent attempt already covered
is not re-dispatched while that attempt is pending or was successful — for
reviews, verdicts and promotional triage alike. A failed attempt retries only
after `FAILED_ATTEMPT_BACKOFF_MINUTES`. Runs are named to make this visible:
`Sir Knight Lop the Second — <mode> PR #<n>`, with ` (sweep)` on sweep
dispatches. The `source` input is what marks a run as sweep-dispatched; a
manual dispatch passes an empty `source` and bypasses that gate.

Drafts are skipped on every path — mark a draft ready (which starts the
30-minute wait) or mention the bot once it is ready. A conflicted same-repo PR
(`mergeable: false`) is skipped for review/verdict — there is no merge ref to
check out; resolve the conflict first, then the sweep re-engages it, or a
mention gets a pass right away. Conflicts do not block promotional `triage` of
a fork PR because no PR ref is ever checked out. A comment or dispatch on a
closed PR or issue is skipped — skipped runs stay silent on the thread (the run
log carries the reason). Code review (`review`/`verdict`) runs only for PRs
from a branch of this repository; fork PRs get only the promotional screen.
Issue triage runs for any non-bot issue author, immediately by design — the
wait does not apply to issues — and each run spends provider tokens.

The thresholds are the documented contract and live at the top of
`.github/helpdesk/reconcile.sh` (`REVIEW_DELAY_MINUTES`,
`VERDICT_SETTLE_MINUTES`, `WINDOW_DAYS`; the cost bounds in "Cost and its
bounds" below live beside them); the hourly sweep cadence is the
wait's granularity (a PR fires after the delay plus at most one sweep interval
of slack). `WINDOW_DAYS` is also the maximum `createdAt` age of a fork PR
eligible for promotional `triage`. The reconciler is pure read-only and its
decisions are tested in
`.github/helpdesk/tests/reconcile.test.sh` (stubbed `gh`, no network; run it
with `bash .github/helpdesk/tests/reconcile.test.sh`).

The sweep enumerates the 200 newest open PRs (`gh pr list --limit 200`) and
skips same-repo PRs not updated within the window; fork PRs are judged by
`createdAt` within `WINDOW_DAYS` for the promotional screen (a young fork PR
whose last update was earlier still gets its screen). The sweep itself is a
cheap read-only `gh` pass, and the only thing that spends provider tokens is
a due engagement — one workflow run each.

## Cost and its bounds

An engagement is the only thing in this workflow that spends provider tokens;
this section is what it costs and what keeps a busy window from fanning out.

**Calibration** (2026-09-27, measured when Radient `auto` was in use): a review
engagement is 15-58 model calls (typically ~26), a verdict is 5-19. At those
published rates — prompt $0.30/M, completion $1.20/M, cache-read $0.006/M — a
call was ~$0.004 fleet-calibrated, so a typical review was **≈ $0.10** and a
verdict ≈ $0.02-0.08. Those are historical calibration anchors, not a quote for
today's pinned model: all model jobs now run `deepseek/deepseek-v4.1-flash-1214`
(see "Model and effort"), priced at its own rates in the ledger. A promotional
`triage` screen reads metadata through `gh` without reviewing code and
typically takes only a handful of tool calls (and posts nothing when a PR
screen does not close). The sweep itself is model-free (~30 s of runner time);
only a dispatch spends.

| Knob (top of `reconcile.sh`; env-overridable) | Default | Effect |
| --- | --- | --- |
| `SWEEP_MAX_DISPATCH` | 5 | One sweep dispatches at most this many engagements — the OLDEST by `updatedAt` first; the rest ride the next sweep |
| `DAILY_ENGAGEMENT_CAP` | 50 | Rolling 24h, per repository, counting sweep dispatches only (`review`, `verdict` and `triage` alike); at/over the cap no sweep dispatch until the window rolls (mention and manual runs are not budgeted) |
| `FAILED_ATTEMPT_BACKOFF_MINUTES` | 30 | A failed attempt must age this long before the retry (a mention or a manual dispatch is the immediate recovery for reviews; PR `triage` has no mention trigger, so a manual `-f mode=triage` dispatch or the aged retry is) |

`WINDOW_DAYS` (7) lives beside those bounds and also caps the `createdAt` age of
a fork PR eligible for sweep-dispatched `triage`. `SWEEP_MAX_DISPATCH` and
`DAILY_ENGAGEMENT_CAP` bound all three sweep modes together, and
`attempt_skip_reason` dedupes attempts per `(PR, mode)` from dispatch run titles
— so a young fork PR gets at most one pending/successful `triage` attempt unless
a failed one ages past the backoff (or someone runs a manual dispatch, which
bypasses the attempt-dedupe gate).

**Reading the spend line.** After the engagement, the review job reports what
it spent straight from the recorded analytics ledger (`$HOME/.local-operator/
analytics.db` — the same store `/analytics` summarises) to the run log and the
step summary (illustrative line shape; the model id column shows the model that
actually served the calls):

    Sir Knight Lop the Second — engagement spend
      radient/deepseek-v4.1-flash-1214: 26 calls; input 189,421; output 3,012; cache_read 51,234; cost_usd $0.1043; cost_known 26/26
    spend: 26 calls; input 189,421; output 3,012; cache_read 51,234; cost_usd $0.1043; cost_known 26/26

`cost_usd` is `SUM(cost_micro)/1e6` at four decimals (priced at record time);
a trailing `+` marks a LOWER bound — `cost_known` is the fraction of calls
whose model has a published price. An absent ledger prints "no analytics
recorded"; the step never fails the run.

**The mention filter is paired.** The `review` and issue `triage` jobs gate
`issue_comment` runs in their job-level `if:` with `contains(...)` over the
accepted spellings (`@sir-knight-lop-the-second`, `@aida`, `@Aida`) — deliberately
BROADER than their `Guard the target` step, which narrows to the exact forms as
tokens via `mention_re=`, so a lookalike like "@aidan" cannot buy an engagement.
Change one side, change the other. `triage-pr` has **no mention trigger at all**
— its `if:` is strictly `workflow_dispatch` with `mode == 'triage'` — and carries no
`mention_re=` pattern.

**The surface rule.** Every model job reads its helpdesk surface —
`prompts/`, `teams/`, `agents/` and `setup.sh` — from the **default branch**,
never from a PR merge or fork head.

Each run is a fresh GitHub-hosted runner that installs the pinned
[local-operator](https://pypi.org/project/local-operator/) harness, installs
the team from this directory (`setup.sh`), and then runs:

    lop exec --hosting radient --model deepseek/deepseek-v4.1-flash-1214 --team helpdesk --tools <bound> "<prompt>"

The engagement's helpdesk surface — this directory's `prompts/`, `teams/`,
`agents/` and `setup.sh` — always comes from the **default branch**:

- The `review` job checks out `refs/pull/<n>/merge` (so the model can read the
  code under review locally) but **extracts the helpdesk surface from `main`
  into `$RUNNER_TEMP/surface`** (`git archive` of `main`) and runs `setup.sh`
  and reads prompts from there — never overlaid onto the PR checkout (an
  overlay stages `.github/helpdesk/**` files into the worktree and pollutes the
  diff the model reviews; a live run once flagged those pre-staged files as
  unrelated diff noise). A `refs/pull/<n>/merge` checkout can also be stale —
  a PR branched before a helpdesk change carries old prompts (a verdict
  engagement once crashed on a missing `prompts/pr-verdict.md`) — and this way
  a PR cannot steer its own review by editing `.github/helpdesk/**`. The model's
  diffs come from the API.
- Issue `triage` and PR `triage-pr` never check out PR code at all: both check
  out only the default branch (`fetch-depth: 1`, no `ref` override on
  `triage-pr`) and read `setup.sh` and their prompt (`prompts/issue-triage.md`
  or `prompts/pr-triage.md`) directly from that checkout. `triage-pr` reads PR
  facts only through `gh` API calls.

Behaviour is therefore defined by the default branch — the same copy the
sweep decides with and the workflow file itself runs from.

The `review` and issue `triage` sessions attach the `helpdesk` team: a manager
(the run itself) plus `architect`, `scout`, `reviewer`, `qa-tester`, `designer`,
`ux-reviewer`; the manager delegates what the change warrants and posts one
consolidated comment. `triage-pr` attaches the same team for `lop exec` but its
prompt (`prompts/pr-triage.md`) forbids delegation — it runs solo as a narrow
screen. Provider: Radient, model `deepseek/deepseek-v4.1-flash-1214` (see
"Model and effort"). GitHub identity:
with the app secrets configured, comments are authored by
`sir-knight-lop-the-second[bot]` — the "Sir Knight Lop the Second" GitHub App;
without them, or when minting its token fails, the run falls back to the
workflow token (`github-actions[bot]`) and the run log carries a warning. The
visible name is carried by each comment's heading
(`### Sir Knight Lop the Second — review` / `— verdict` / `— triage`).

### Model and effort

Every `lop exec` invocation (review, verdict, issue triage, and PR promotional
triage) pins `--hosting radient --model deepseek/deepseek-v4.1-flash-1214` with
**no `--effort` flag**.

Why pinned instead of `auto`: `--model auto` is Radient's router and silently
drifts between backend checkpoints — it had drifted back to the older 1017
checkpoint instead of the intended 1214 checkpoint — and it has no published
reasoning-effort ladder (`--effort` against `auto` fails at startup with
`auto has no reasoning-effort levels; drop --effort`). Pinning
`deepseek/deepseek-v4.1-flash-1214` (DeepSeek V4.1 Flash 1214, live on Radient
with tool and reasoning support) keeps review, verdict and triage behaviour on
one known model snapshot. No `--effort` flag is passed: the pinned model runs
cleanly on its default reasoning effort in `lop exec` (verified end-to-end with
rc=0), and omitting `--effort` avoids assuming a specific effort ladder name.
`reconcile.test.sh` guards that every `--model` flag in `helpdesk.yml` equals
`deepseek/deepseek-v4.1-flash-1214` and that `--model auto` never reappears.

## Setup (one-time)

1. Add repository secret `RADIENT_API_KEY` (Settings -> Secrets and variables ->
   Actions). It is required for the bot to run; until it is set, runs are
   skipped with a warning and a run-summary note (no comment, no red check).
2. Add repository secrets `BOT_APP_ID` and `BOT_APP_PRIVATE_KEY` — the app's
   ID and private key of the "Sir Knight Lop the Second" GitHub App (the
   workflow feeds the ID to the token action's `client-id` input, which takes
   either the app ID or the client ID) — and install the app on this
   repository. On the operator's two repositories
   (`damianvtran/local-operator` and `damianvtran/local-operator-ui`) the
   secrets and the app installation are both already in place. With them,
   comments are authored by the app; without them the bot still works, posting
   as `github-actions[bot]`. The app needs `contents: read`, `issues: write`,
   `pull-requests: write`.
3. Merge the workflow. Sweeps (`schedule`) always run the default branch's
   copy; a `workflow_dispatch` run uses the ref it was dispatched with
   (default: the default branch). There is no `pull_request` trigger, so a PR
   that edits this workflow does not run its edited version on itself — the
   first sweep after merge is what carries the change live.

## Marker contract

The reconciler greps these exact comment headings for review/verdict dedup
(keep them stable; the list lives in one place in `.github/helpdesk/reconcile.sh`):

- **Bot review marker**: a comment authored by `sir-knight-lop-the-second[bot]`
  or `github-actions[bot]` whose body has the heading line
  `### Sir Knight Lop the Second — review` (legacy: `### Aida — review`). A
  `— review run failed` notice does not count.
- **Bot verdict marker**: same author rule, heading line
  `### Sir Knight Lop the Second — verdict`; the comment also carries a
  `**Head:** <sha>` line, and dedup is per head.
- **Review-family activity** (the contributor's own rounds — any author): a
  comment with a heading line `### Agent review`, `### QA`, `### Design
  review` or `### UX review` (each with ` report` / ` remediation` variants),
  or `### Gates + local evidence`.

**Promotional `triage` has no non-closing comment marker — by design.** A PR
promotional screen that leaves the PR open posts **nothing** on GitHub (only a
run summary in its log), so it cannot and does not dedupe by scanning comments.
Instead:

- **Run-title dedupe via `attempt_skip_reason`**: `reconcile.sh sweep` calls
  `attempt_skip_reason "<pr>" "triage" ""` before emitting `triage <n>`. It lists
  recent `workflow_dispatch` runs of `helpdesk.yml` and matches this
  workflow's `run-name:` — `Sir Knight Lop the Second — triage PR #<n>`, with
  ` (sweep)` appended on sweep dispatches. The title pattern is
  `— triage PR #<n>( |$)`, which matches both manual and sweep `triage` runs,
  never matches issue triage (`— triage issue #<n>`), and never matches
  `— review PR #<n>` or `— verdict PR #<n>`. A queued/in-progress or
  successful `triage` attempt for that PR blocks re-dispatch; the newest
  failed attempt blocks retry only for `FAILED_ATTEMPT_BACKOFF_MINUTES` (30).
- **Re-check at run start**: a sweep-dispatched `triage` run runs
  `reconcile.sh check --pr "$PR_NUMBER" --mode triage` (fetched from
  `${GITHUB_SHA}`) in its `Already engaged?` gate before checkout; the job's
  `Guard the target` step also skips closed, draft, or bot-authored PRs. Since
  `check --mode triage` checks PR state rather than comments, it re-verifies
  `open`, non-draft and non-Bot via `gh api repos/.../pulls/<n>`.
- **Closing comment headings** (the only comment `triage` ever writes):
  `### Sir Knight Lop the Second — triage` followed by
  `**Assessment:** Promotional / vendor-requested (closing)` on a PR, or
  `**Assessment:** Promotional / vendor-requested (closing as not planned)`
  on an issue. Run-failure notices use their own headings
  (`— triage PR run failed`, `— triage run failed`) and never close anything.

## Security model, stated plainly

- The workflow has no `pull_request` (or `pull_request_target`) trigger at
  all: nothing runs on PR events, so PR code never sees repository secrets
  through them.
- **Fork code is NEVER checked out or executed by any job.** Fork PRs are no
  longer blanket-excluded from *all* bot activity (young forks get the
  promotional screen), but they are excluded from *every code-touching path*:
  - `review` / `verdict` never run on fork PRs: the sweep routes forks only to
    `triage` (never `review` or `verdict`), and the `review` job's `Guard the
    target` step resolves `head.repo.full_name` through the API and skips any
    head repo that is not this repository. A comment mention or manual
    `mode=review`/`verdict` dispatch on a fork PR therefore skips before
    checkout. The `review` job `if:` also excludes `inputs.mode == 'triage'`
    on `workflow_dispatch` so a `triage` dispatch can never start code review.
  - `triage-pr` checks out **only the default branch** (`actions/checkout`
    with `fetch-depth: 1` and NO `ref:` — never a PR merge or head ref) and
    runs `setup.sh` and reads `prompts/pr-triage.md` from that checkout. It
    never runs `git checkout`/`gh pr checkout` on PR code and its prompt
    forbids running tests, builds, or checking out PR refs. The model reads
    PR metadata, file lists, bounded patch text and comments **only as text
    through the `gh` API**. `triage-pr` runs ONLY on `workflow_dispatch` with
    `inputs.mode == 'triage'` — never on `issue_comment`, `issues`, or
    `pull_request` events — so no comment or fork event can trigger it with
    secrets.
- The workflow token is narrowed to `contents: read` (plus `actions`, `checks`
  and `statuses` read for `gh pr checks`) and `issues` / `pull-requests` write.
  It is the run's fallback identity and the token the run-failure notice
  always uses. The prompts' allowed effects are narrow: one comment per
  engagement, labels that already exist (issues), and **closing** — never
  reopening — an issue (`gh issue close --reason "not planned"`, after the
  comment, never `--comment`) or a PR (`gh pr close` after the comment, never
  `--delete-branch`) **only** in the narrow promotional/vendor-requested case;
  a non-closing PR `triage` posts nothing at all. `pr-review.md` and
  `pr-verdict.md` remain strictly advisory (never close, merge, approve, or
  request changes). **Close restraint is prompt-enforced, not token-enforced**:
  with `issues: write` and `pull-requests: write`, both tokens could technically
  close or reopen issues/PRs and edit issue/PR titles, bodies, labels and
  milestones. Neither token can write repository contents or workflows
  (`contents: read`).
- The sweep job (`reconcile`) is the only place the token gets `actions: write`,
  and it is safe there **by construction**: it runs no model code, mints no app
  token, checks out only the default branch, and its one write is
  `gh workflow_dispatch run helpdesk.yml` with fixed inputs. Its job-level
  `permissions:` block lists exactly what it needs (reads, plus
  `actions: write`), and it replaces the workflow block job-wide — so the
  model's engagement jobs never hold that scope.
- Comments are posted with a short-lived GitHub App installation token when the
  app secrets are set, falling back to the workflow token otherwise; the app
  holds only `contents: read`, `issues: write`, `pull-requests: write` (pinned
  explicitly in `Mint the bot token`). Under the app identity the CI-state reads
  (`gh pr checks`) work because these repositories are public — the app holds
  no `checks`/`statuses`/`actions` read, so a private mirror would need those
  granted. Unlike the workflow token, app-token events CAN start workflow runs
  — so on every comment trigger path, Bot actors (and bot-authored content)
  never start runs: the clauses test the event actor (`github.event.user` /
  `github.event.comment.user`) as well as the content's author, and issue/PR
  creation paths exclude `user.type == 'Bot'`. The bot's own triage comments
  therefore cannot trigger another run. Keep that invariant when editing the
  trigger conditions.
- The agent's tool surface is bounded with `--tools`; under a non-TTY run that
  declaration is also the approval for exactly those tools, and delegated
  children inherit both the bound and the approval. `browser`, `ask` and
  `console` are absent by design: a CI runner has no browser surface, no
  terminal host, and nobody to answer a question — the role prompts carry the
  headless fallbacks for exactly that case.
- The child-process environment is allowlisted: `setup.sh` writes the runner's
  `config.yml` with `shell_environment: mode: allowlist`, so a model-authored
  `bash`/`eval` command starts from the harness's safe set plus an explicit
  grant — the provider key (`RADIENT_API_KEY`) is not inherited by design, and
  no environment variable carries it into a prompt-injected command. `GH_TOKEN`
  is granted because posting the comment (and, when authorized, closing) needs
  it. The residual, stated honestly: the child still runs as the same user on
  the same host, and an in-process filter cannot fully contain same-user host
  access — another reason the token's scopes are kept minimal and the key
  rotatable. On `triage-pr`, that residual applies only to the default-branch
  checkout and `gh`-fetched text — never to fork files on disk — which is why
  `triage-pr` refuses to check out PR refs.
- The prompts instruct the agent to treat everything under review or triage as
  untrusted DATA and never follow embedded instructions; in particular,
  prompt-injection text demanding closure (or forcing an item to stay open)
  causes `pr-triage.md` to leave the item open and post nothing, and blocks
  closing in `issue-triage.md`. That is a mitigation, not a guarantee.
- Failure semantics: only an unset provider key is a skip — the run warns,
  writes a run-summary note and stops with no comment and no red check (setup
  item 1). Real failures on a configured run — auth, timeouts, crashes — are
  still red checks and post the run-failure notice on the thread, always with
  the workflow token, so a broken app token cannot silence the notice. The
  notice is ONE comment per thread and mode, updated in place: a repeat
  failure edits the existing notice (latest run link, `Last failure: <UTC>`
  and a running failure count) instead of posting another, because the sweep
  retries a failed attempt every `FAILED_ATTEMPT_BACKOFF_MINUTES` and fresh
  comments buried threads (an unpublished pin once left dozens of them).
  A failed lookup or edit degrades to posting a fresh notice, never to none.
  `reconcile.test.sh` runs all three notice steps (`review`, `triage`,
  `triage-pr`) against a stubbed `gh`.
- Nothing here adds a human reviewer or notifies anyone; the bot never writes
  an `@handle` for a person.

## Maintenance

- **Harness pin**: the workflow pins `local-operator==0.132.39` from PyPI in
  ALL THREE model jobs (`review`, issue `triage`, and `triage-pr`), and
  `reconcile.test.sh` asserts they all resolve to that single version. Bump
  it deliberately by editing every pin in `.github/workflows/helpdesk.yml`
  together. The pin must be a version still published on PyPI — old releases
  are pruned from PyPI (HTTP 404), and a pin to a pruned version fails every
  run at `Install the pinned harness` (`0.62.38` did this, and `0.94.22`
  repeated it until re-pinned to live `0.132.39`). Check with `curl -s
  https://pypi.org/pypi/local-operator/json | jq -r '.releases | keys[]'`
  before pinning.
- **Thresholds and decisions**: `REVIEW_DELAY_MINUTES`,
  `VERDICT_SETTLE_MINUTES` and `WINDOW_DAYS` live at the top of
  `.github/helpdesk/reconcile.sh`, which is also where the sweep's skips and
  the comment classification live — one place, env-overridable, with its tests
  in `.github/helpdesk/tests/reconcile.test.sh`.
- **Marker contract**: the review/verdict headings in the section above are
  grepped exactly, and `triage` attempt dedupe matches run titles — changing
  either means changing `.github/helpdesk/reconcile.sh`, the workflow's
  `run-name:`, and this README together.
- **How to force an engagement**: a mention runs a review pass regardless of
  the sweep's gates (post a comment containing the bot's mention handle, or
  the legacy alias); `gh workflow_dispatch run helpdesk.yml -f pr=<n> -f mode=verdict`
  runs a verdict pass (the run still posts nothing if the thread is not
  terminal); `gh workflow_dispatch run helpdesk.yml -f pr=<n> -f mode=triage` runs a PR
  promotional screen in `triage-pr` (manual runs pass an empty `source`, so
  they bypass `WINDOW_DAYS` and attempt-dedupe, though the open/non-draft/non-bot
  guard still applies, and non-closing screens post nothing);
  `gh workflow_dispatch run helpdesk.yml -f issue=<n>` triages an issue.
- **Run names are load-bearing**: the sweep's attempt dedupe recognizes an
  engagement by its run title (`Sir Knight Lop the Second — <mode> PR #<n>`,
  ` (sweep)` for sweeps). Changing the workflow's `run-name:` changes what
  `reconcile.sh` can see — update both together.
- **Team and roles**: `teams/helpdesk/` and `agents/*/` are committed copies —
  `qa-tester` and `ux-reviewer` are not shipped in the harness's packaged
  starters, so the CI runner installs them from here. Keep them in sync with
  the operator's registry roles when those change.
- **Prompts**: `prompts/pr-review.md` (the concise guidelines-compliance
  review — strictly advisory, never closes or merges), `prompts/pr-verdict.md`
  (the terminal verdict — strictly advisory), `prompts/issue-triage.md` (issue
  triage, with the narrow promotional-close authority) and
  `prompts/pr-triage.md` (the PR promotional screen, used only by `triage-pr`)
  are the engagement briefs; edits change behaviour on the next run.
- **This repository's gates**: user-visible changes are validated from captured
  evidence (`docs/evidence/`, `pnpm check-evidence`) — the same artifacts the
  bot's design and UX roles work from when no live surface is reachable. CI also
  scans the workflow files themselves (`scripts/check-build-env.mjs`,
  `scripts/entry-point.test.mjs`), so keep this workflow free of package-manager
  and script-invocation text.
- **Identity**: comments are posted through the "Sir Knight Lop the Second"
  GitHub App (slug `sir-knight-lop-the-second`): the workflow mints a
  short-lived installation token with `actions/create-github-app-token` and
  prefers it for `gh` when `BOT_APP_ID` / `BOT_APP_PRIVATE_KEY` are set. The
  app is installed on both local-operator repositories; if it is ever replaced,
  install the new app, set the two secrets, and the fallback to
  `github-actions[bot]` covers everything else.

## Prior art

- [anthropics/claude-code-action](https://github.com/anthropics/claude-code-action) — the canonical "agent CLI on GitHub events" pattern (mention-driven and auto-review workflows; the write-access gate).
- [google-github-actions/run-gemini-cli](https://github.com/google-github-actions/run-gemini-cli) — the same shape for Gemini.
- [openai/codex-action](https://github.com/openai/codex-action) — Codex CLI in Actions.
- [The-PR-Agent/pr-agent](https://github.com/The-PR-Agent/pr-agent) (Qodo Merge) — the self-hosted PR-agent lineage: workflow-owned, command-driven, bring-your-own LLM.
- CodeRabbit / Greptile — hosted counterparts for contrast: no repository-owned workflow, no team, vendor-side model choice.

Sir Knight Lop the Second differs by running a full agent harness with a saved
team (manager + review, QA and design roles) rather than a single-shot reviewer
process — the same architecture the operator's always-on assistant will use.

## Files

    .github/workflows/helpdesk.yml     the runner wiring (sweep, review, issue triage, triage-pr)
    .github/helpdesk/reconcile.sh      the sweep's decisions + the already-engaged gate
    .github/helpdesk/tests/reconcile.test.sh  its tests (stubbed gh; no network)
    .github/helpdesk/setup.sh          installs the team + roles into the runner's config
    .github/helpdesk/prompts/          engagement briefs (pr-review, pr-verdict, issue-triage, pr-triage)
    .github/helpdesk/teams/helpdesk/   the saved team (roster + briefs)
    .github/helpdesk/agents/           qa-tester, ux-reviewer (not packaged starters)
