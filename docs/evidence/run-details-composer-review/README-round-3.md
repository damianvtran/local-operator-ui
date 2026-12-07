# Run-details composer — independent review receipt, round 3 (delta, desktop)

- PR: damianvtran/local-operator-ui#2204 · Scope `4d85359388c..8a2c7ddd63a` (one commit:
  M1b end-anchored operator envelope, m5 post-resume effort apply, parity re-pin, four
  round-1/2 receipts)
- Reviewer: reviewer (anthropic/claude-fable-5-1), read-only on the briefed worktree
  `~/local-operator-ui/.worktrees/subagent-composer @ 8a2c7ddd63a`
- Retest set: M1b (+ m5). Everything else from round 2 is `retained (4d85359388c)`.

## Backend used for real-path QA

Core worktree `~/local-operator/.worktrees/subagent-composer @ 261fcc23d80e` (`lop serve
--port 18233` from its own `.venv`; `/health.prefix` named that venv, `install_kind:
editable`), isolated `HOME` + `LOCAL_OPERATOR_CONFIG_DIR` under the session scratchpad
(`config.yml`: `hosting: test`, `model_name: mock`, `tool_approval_mode: auto`), bearer via
`LOCAL_OPERATOR_DESKTOP_TOKEN`, process-group leader (pid 42970) reaped by exact PID with
its two standby runtimes; `ps`/`lsof :18233` clean afterwards. Real child via the QA-only
`sitecustomize` shim (scratchpad only) teaching the mock wire `[task:N]` → a real `task`
tool call with child prompt `[bash:N]`. Session `2b9dd6fc93b7`, child session
`eeed986ff09b`, jobs `4ef13cbd1704` → (`resume:true`) `b820a2d8cf93`.

## M1b — byte-level parity with `comms.extract_operator_message`

26 inputs built in Python from the core's own `format_operator_message` /
`OPERATOR_MESSAGE_INSTRUCTION`, serialised to JSON, fed to both the core function and the
head's esbuild-bundled `operatorEnvelopeBody`: **21 identical, 5 divergent**, all in two
pre-existing classes that this commit did not introduce:

1. Empty / whitespace-only body (`format_operator_message("")`, prefix + empty, header
   immediately followed by the close tag): core returns `""`, desktop returns `null`
   (`body || null`, unchanged since base). Reachable only by an attachment-only resume
   (composer admits `!text && attachments.length > 0`); TUI folds an empty "You" row,
   desktop keeps the raw envelope + attachment as a user row.
2. Trailing `\x1c`–`\x1f`: Python `str.strip()` removes them, JS `trim()` does not. Not
   producible by the core.

Every brief-listed case matched: resume-preamble + envelope, role preamble + resume +
envelope, bare envelope, prefix without close tag, child text mentioning the tag and
quoting the instruction, quoted instruction mid-text, lookalike instruction, two headers
(nested and sequential — first header wins, byte-identical bodies), close tag inside the
body, text after the close tag, CRLF header, instruction with a trailing space, leading /
trailing whitespace, NBSP, BOM, Unicode body.

## M1b — live resumed-child row

`GET …/children/eeed986ff09b/transcript` returned the launch row
`subagent-launch:b820a2d8cf93` with text `[resume context — …]\nContinue from there; do not
repeat completed steps or re-read the whole diff.\n<operator-message>\n<instruction>\n\nresume
please\n</operator-message>` and no `hub_receipt` marker. Through the head's reducer bundle:

- durable (`applyHistoryPage`): `{"kind":"custom","customType":"hub_message","identity":"You","actor":"operator","direction":"to_child","steer":true,"body":"resume please"}`
- live (`applyEvent message_start`): same record.
- base `4d85359388c` `receipt-row-model.ts` swapped in via an esbuild `onLoad` plugin, same
  rows: `{"kind":"user","text":"[resume context — the previous attempt ended…"}` — the
  round-2 defect reproduced, then gone on head.

## `hubFields` differential (base vs head, 17 rows)

Parent steer/ask/note envelopes (with and without markers, quoting the operator instruction
or a whole operator envelope in their body), a `subagent-message`, marker-less plain text,
text mentioning the tags, empty/non-string text, bare operator envelopes, prefix + open
envelope: **16 identical**; only "resumed launch row (prefix + envelope) with no marker
`body`" changed (`body` now `resume please`).

## m5 — post-resume effort apply

Hook-level tests pass (9/9), but the pane keys the reader on `row.id`
(`run-panel.tsx` `key={row.id}`) and `openChild` clears `cachedRow`, so a resumed ack
UNMOUNTS the hook instance that issued the send. A scratch probe mounting the real hook
under that keying (jsdom harness copied from `child-composer-host.test.mjs`):

- refused `set_model` (`409 child_not_live`): `host().input.sendError === undefined` on
  the mounted composer — the polite notice lands on the unmounted instance and is dropped.
- landed `set_model`: a `subagents.status` request IS issued after the apply resolves, but
  its `setStatus` targets the unmounted instance; the mounted strip keeps the new
  instance's mount-time read, which still races the apply.

No unhandled rejection (`.then().catch()` chain; `readStatus` swallows its own errors).
Severity MINOR (behaviour equals the pre-fix state; nothing regressed). Live backend copy
for that refusal: `subagent 'b820a2d8cf93' is not running; send with resume to pick it
back up`.

## Parity, receipts, tests, CI

- `node scripts/generate-condense-parity.mjs --check` → `current: 710 cases, sha256
  4ac70798f315…`; fixture diff vs `4d85359388c` is the `sourceHash` line only (pin-only).
- `docs/evidence/{run-details-composer-review,subagent-composer-design}`: markdown-only
  receipts, no absolute home paths; `scripts/check-evidence-structure.mjs` → holds.
- Diff-targeted tests on head: `transcript-reducer.test.mjs` 198/198, `child-composer-host.test.mjs` 9/9.
- CI: `workflow_dispatch` run 46602920781 on `headSha 8a2c7ddd63a` — CI Gate ✓ (lint,
  i18n, condense parity, evidence structure, types, release contracts, tree-wide guards),
  Bytecode Build Check ✓; macOS/QA/Music legs skipped (opt-in). PR `mergeable:
  CONFLICTING` / `DIRTY` against `origin/main` (parity fixture re-pinned by #2213) —
  converge at the merge gate.

Verdict: M1b fixed on the real path; m5 not effective in the real pane (MINOR, deferred);
no BLOCKER/MAJOR — APPROVED — TERMINAL.
