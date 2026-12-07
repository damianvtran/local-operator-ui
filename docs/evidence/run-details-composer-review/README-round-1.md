# Run-details composer — independent review receipt, round 1

- PR: damianvtran/local-operator-ui#2204 · Scope `83341789f6e..1f1fda279e8`
- Reviewer: reviewer (anthropic/claude-fable-5-1), read-only on the briefed worktree
- Comment: https://github.com/damianvtran/local-operator-ui/pull/2204#issuecomment-7299322119
- Contract: core `docs/SUBAGENT_COMPOSER.md` §3 / §5 / §7

## Backend used for real-path QA

Core worktree `~/local-operator/.worktrees/subagent-composer @ 134ef057701e`, `lop serve`
from its own `.venv` (editable; `/health.prefix` named that venv), isolated `HOME` and
`LOCAL_OPERATOR_CONFIG_DIR` under the session scratchpad, `--hosting test --model mock`,
bearer via `LOCAL_OPERATOR_DESKTOP_TOKEN`, started as a process-group leader and reaped
by exact PID (`kill -- -<pid>`; no orphans in `ps`). A real child was launched through a
QA-only `sitecustomize` shim (scratchpad, never in a repo) that adds a `[task:N]` marker
to the deterministic mock wire → a real `task` tool call with child prompt `[bash:60]`.
Session `f27b12fc5598`; child session `823615d323af`; job chain
`a67deb4ce766 → 7e1b2e6e32f9 → 156a66390d12 → a034531bbf34 → 5b67fab67f4d` (each
arrow is one `resume:true` ack with `outcome:resumed`).

## Outcome

CHANGES REQUESTED. Four MAJORs on the renderer side (operator rows render as
"Parent · Steered"; unclaimed Esc in the child box reaches the parent's interrupt;
no `model` on a resume so the settled-child picker only ever 409s; evidence manifest
`surfaces` 1822 vs 1825 → red CI Gate). Every wire body the hook emits was observed
working end to end against the live child (send/steer/queue/both, recall, pause,
set_model, status, resume with and without `model`, 404/409/401/422 refusals,
attachment_missing, image+file row, idempotent retry).

Targeted tests on head: 30/30 pass (12.5 s); `biome check` clean on the 9 changed
product files.
