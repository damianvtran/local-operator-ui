# Independent i18n audit — hi — `ui.teamBridge.holdsApproveBatch`

- **Date:** 2026-12-28
- **Auditor:** i18n-auditor (session 5ea9eeb17cdf, model deepseek/deepseek-flash), independent of the i18n-translator run (job 38e016d94db7)
- **Worktree / head:** `~/local-operator-ui/.worktrees/team-bridge-approve-all` @ `e6368ca3b1062831a1b73c32cae6c3fbe9bf3052` (PR #2789, branch `feat/team-bridge-approve-all`); target file is uncommitted working-tree bytes, audited as on disk
- **Namespace:** `ui.teamBridge.holdsApproveBatch` (new; 7 keys vs English, all 7 audited)
- **Verdict:** PASSED — clean (0 BLOCKER, 0 MAJOR, 0 MINOR, 0 NIT)

## Inputs (SHA-256)

- en: `src/i18n/catalogues/en/ui.teamBridge.holdsApproveBatch.json` — `2cde7e712ae523f81afd6d7f843244858433108b15ceda48f5d504a7a0daade9`
- context: `src/i18n/catalogues/en/ui.teamBridge.holdsApproveBatch.context.json` — `ca1987ba69165fb3332399d04332cbe31f504673c50b74f064904c511c18e971`
- target (hi): `src/i18n/catalogues/hi/ui.teamBridge.holdsApproveBatch.json` — `5c7ea9c4742217c6b2481107b4a6be28ee567535cf78bf92057b76c80f4fab1e`
- glossary (local-operator `i18n/glossary.md`): `8953b08a9aab2366b0e3f63dc09ae969fc8918a6d38bccd9700d7d27ae9274a5`
- style guide (local-operator `i18n/style-guides/hi.md`): `82292dc8d13fcc93dc752457719264aed3cc20bb65ecfaba0f0e5a31f4cb40d5`
- sibling reference `en/ui.teamBridge.holdsBatch.json`: `f5a107049b5bcfa7ebd5d9c7cd844c28fa2a0806d362529ef6947a140b5a3613` (terminology comparison only)

## Values audited

| Key | hi |
|---|---|
| `ui.teamBridge.holdsApproveBatch.action` | "सभी स्वीकृत करें…" |
| `ui.teamBridge.holdsApproveBatch.confirm` | "सूची में दिए गए संदेश पहुँचाएँ (संख्या: {count})? सिर्फ़ नीचे दिए गए संदेश शामिल हैं, बाद में आने वाले संदेश नहीं। आपका एजेंट हर संदेश पढ़ेगा और उस पर काम कर सकता है। हर संदेश पहुँचाने का फ़ैसला इस डिवाइस पर दर्ज होता है और वापस नहीं लिया जा सकता।" |
| `ui.teamBridge.holdsApproveBatch.submit` | "सूची में दिए गए संदेश पहुँचाएँ ({count})" |
| `ui.teamBridge.holdsApproveBatch.progress` | "संदेशों पर कार्रवाई पूरी: {total} में से {done}।" |
| `ui.teamBridge.holdsApproveBatch.result` | "इस डिवाइस पर दर्ज फ़ैसले: {succeeded}। पुष्टि नहीं हुई: {failed}। जिन रिकॉर्ड की पुष्टि नहीं हुई है, वे इस सूची में बने रहते हैं। बाद में आने वाले संदेश शामिल नहीं हैं।" |
| `ui.teamBridge.holdsApproveBatch.retry` | "असफल संदेशों के लिए फिर से कोशिश करें…" |
| `ui.teamBridge.holdsApproveBatch.recorded` | "पहुँचाने का फ़ैसला इस डिवाइस पर दर्ज हो गया है।" |

## Mechanical checks (run on this worktree, 2026-12-28)

- `node scripts/i18n/generate.mjs --check`: ok — src/i18n/keys.gen.ts is byte-identical to a fresh generation
- `node scripts/i18n/context-parity.mjs`: ok — every English key is covered, apart from 122 allowed gap(s) in 4 namespace(s) (shrink-only; see i18n/context-allowance.json)
- `node scripts/i18n/check-duplicates.mjs`: ok — 2833 file(s) scanned, 0 duplicate key(s)
- `node scripts/i18n/check-coverage.mjs`: ok — 11 gated language(s) over 215 namespace(s); 0 allowed key(s) remain across 0 pair(s) (shrink-only; see i18n/coverage-allowance.json)
- `node scripts/i18n/check-strings.mjs`: ok — 2213 file(s) scanned, 0 literal(s) at or below the baseline; 13 literal(s) in the data shapes, all listed in i18n/literal-allowance.json (shrink-only)
- `node scripts/i18n/check-added-strings.mjs`: PASS: no newly added literal copy in 6 changed file(s) against ffe7f28584536e687b17d61f7d176092381ebf38
- Biome check on the 11 target + en + context JSON files: Checked 13 files in 24ms. No fixes applied.
- ICU parse + argument parity: ok (7 keys x 11 locales; @formatjs/icu-messageformat-parser names identical to en; no plural/select arms in this namespace)
- Key parity/JSON/placeholders: 7/7 keys present in each of the 11 target catalogues, 0 missing, 0 extra; valid JSON; tabs+trailing newline; placeholders {count}/{done}/{total}/{succeeded}/{failed} exact
- Bidi scan: 0 manual bidi/control chars (U+061C, U+200E, U+200F, U+202A-202E, U+2066-2069, U+2028, U+2029) in all 11 targets (ur and ar included)

## Linguistic review

- **Accuracy / polarity:** all 7 keys preserve the English meaning: Approve all opens the confirmation; confirm/submit/recorded describe the Deliver decision (never Dismiss/Discard); progress counts attempts; result distinguishes locally recorded from not-confirmed counts; new arrivals excluded; local recording never claims server acknowledgement or sender notification.
- **Terminology:** Deliver renders `पहुँचाएँ`, matching `ui.teamBridge.holds.deliver` (“पहुँचाएँ”) and all Deliver-family strings in `ui.teamBridge.holds`; Discard/Dismiss terms from sibling `ui.teamBridge.holdsBatch` do not leak into any value. Approve action uses `सभी स्वीकृत करें`, consistent with `ui.teamBridge.approvals.approve`.
- **Glossary / register / fit:** glossary §2 terms (agent, device, message, approvals) follow the hi style guide; register and punctuation match the locale guide; lengths are at or below the sibling `ui.teamBridge.holdsBatch` envelope with no `maxCells` declared in the context sidecar; no manual bidi characters or mirrored arrows in `ur`.
- **Findings:** none.

## Not executed

No rendered-frame, live-app or activation capture for this 7-key catalogue delta; verification is source-level and linguistic. No translation was edited by this auditor.
