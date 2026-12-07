# Run-details composer — independent review receipt, round 2 (desktop)

- PR: damianvtran/local-operator-ui#2204 · Scope `1f1fda279e8..4d85359388c`
  (remediation `8afc7b980ff` → rebased `be2746ca667`, i18n audit `9d235df8293`,
  parity re-pin `4d85359388c`; rebase onto `origin/main` @ `30582cd039c`)
- Reviewer: reviewer (anthropic/claude-fable-5-1), read-only on the briefed worktree
  `~/local-operator-ui/.worktrees/subagent-composer @ 4d85359388c`
- Retest set: M1 M2 M3 M4 + D1–D4, plus the rebase overlap
  (`turn-collapse-model.ts` `groupSplitterOf`, `turn-segments.ts`) and the
  `condense.parity.json` re-pin.

## Backend used for real-path QA

Core worktree `~/local-operator/.worktrees/subagent-composer @ 261fcc23d80e`
(`lop serve --port 18231` from its own `.venv`; `/health.prefix` named that venv,
`install_kind: editable`), isolated `HOME` + `LOCAL_OPERATOR_CONFIG_DIR` under the
session scratchpad (`config.yml` with `hosting: test` / `model_name: mock`, because a
desktop-spawned runtime reads config, not the serve flags), bearer via
`LOCAL_OPERATOR_DESKTOP_TOKEN`, process-group leader reaped by exact PID; the
spawned session runtime (pid 47004) reaped by PID afterwards, `ps` clean. A real child
via the QA-only `sitecustomize` shim (scratchpad, never in a repo) that teaches the
mock wire `[task:N]` → a real `task` tool call with child prompt `[bash:N]`; the
`task` and `bash` approval gates were answered through `POST …/answers`.
Session `ef659c940964`; child session `e665331620b2`; jobs `79735672fca1` →
(`resume:true, model:"test/mock"`) `70f84dd0f1d0`.

## Outcome

- M2, M3, M4, D1–D4, m1, m3, n2: FIXED (code path + regression tests + live bodies).
- M1: FIXED for the marker-stamped rows (live reducer on the core's rows →
  `identity "You"`, `trigger user`, `receiptFamilyOf null`, not hidden by
  `collapsePlan`), but the **operator-RESUMED launch row is NOT FIXED on the real
  path**: the core writes it as `[resume context — …]\nContinue from there; …\n<operator-message>…</operator-message>`
  (`harness/subagent.py:2674` prepends; core `comms.extract_operator_message`
  matches at the END of the row for exactly this reason — core review round 1,
  M5), while the desktop's `operatorEnvelopeBody` (`receipt-row-model.ts:104-107`)
  is a `startsWith("<operator-message>")` prefix match. Fed the live row through
  the head's reducer bundle: `{"kind":"user","text":"[resume context — the previous
  attempt ended: the child stop…"}` — a raw user bubble carrying the XML envelope
  and the model-facing instruction. The regression test (`transcript-reducer.test.mjs:8209`)
  uses a bare envelope the core never produces for a resume.
- Rebase overlap: both predicates present in `groupSplitterOf`; main's F1 test
  (compaction splits quiet groups) and the M1 pin test both pass; a mixed fixture
  (compaction + live operator row) splits into 2 segments with the operator row visible.
- Parity re-pin: `git diff 9d235df8293..4d85359388c` = 3 lines (`sourceHash` ×2,
  `sha256`); `node scripts/generate-condense-parity.mjs --check` → "current: 710 cases".
- Targeted tests on head: 550 pass / 0 fail (10 files, 33 s). CI on `4d85359388c`:
  CI Gate pass, Bytecode Build Check pass (run 46593145433).

Verdict: one MAJOR remains (M1b, the resumed launch row); everything else clean.
