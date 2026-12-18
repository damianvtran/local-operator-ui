# Round-2 i18n audit — hi

- Audit ID: `35b02750e190-r3-hi`
- Auditor: `i18n-auditor` / `openrouter/mistralai/mistral-5-flash` / session `35b02750e190`
- Translator: `i18n-translator` / `openrouter/mistralai/mistral-5-flash` / session `d7b20ab25770`
- Current head: `e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Full current scope: `66799726e916ed2cda35f51531d4dc3b9fe195d2..e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Focused remediation scope: `0c55132e92c2223a26b699000b86c8da502c907d..e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Verdict: **clean** — 0 BLOCKER, 0 MAJOR, 0 MINOR, 0 NIT
- Artifact revision: r3 replaces an uncommitted r2 draft only to remove an extra blank line at EOF; no product bytes or committed history changed.

## Independence and method

Did not author or edit product translations, code, English source, or context. Performed independent reasoning and current-byte/runtime verification; wrote only new audit evidence. Different agent and session from the translator; no MT service used.

Focused wave-2 semantic and real-runtime review of the remediated key and direct reset/runtime regressions. The other four values are retained only after value-level byte comparison.

Current Node/esbuild execution imported src/i18n/format.ts and src/i18n/messages.ts, registered the current catalogue, and called formatRelativeTime()+messages.translate() for all five values and four reset cases (9 renders for this locale; 18 across ru/hi).

The current range-diff is patch-identical: `dcde4335b4=34337adf7f`, `eb81a69df6=0c55132e92`, and `cc30fa8655=e5bd9a4af7`. The current English/context hashes are `567897707c7e3bcf02bf0d34c283f25f8f798996f17d58edd0b820827c51a6cc` and `33cf363734e4b014263fbc230505cb12ae27c1e0a6105dd32fb7ab77741cd0a0`; the current target hash is `ce2260590cd984c953e60ec3c0ab8d6c7b93a93ff519ab64ac4f4ac37add9e9d`.

## Current scoped values and dispositions

- `ui.chat.canonical.notice.quota` — retained_byte_identical_non_delta_key
  - English: You may have reached an account limit. Try again later.
  - Current: हो सकता है कि आपके खाते की सीमा पूरी हो गई हो। बाद में फिर से कोशिश करें।
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.rate_limit` — retained_byte_identical_non_delta_key
  - English: Too many requests right now. Try again later.
  - Current: अभी बहुत ज़्यादा अनुरोध आ रहे हैं। बाद में फिर से कोशिश करें।
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.subscription_limit` — retained_byte_identical_non_delta_key
  - English: Your subscription limit has been reached.
  - Current: आपके सब्सक्रिप्शन की सीमा पूरी हो गई है।
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.subscription_limit_reset` — remediated_round_2_verified
  - English: Your subscription limit has been reached. It resets {time}.
  - Current: आपके सब्सक्रिप्शन की सीमा पूरी हो गई है। यह सीमा {time} रीसेट हो जाएगी।
  - Same as round 1: false; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.out_of_credits` — retained_byte_identical_non_delta_key
  - English: You've run out of credits on your {brand} account.
  - Current: आपके {brand} खाते में क्रेडिट खत्म हो गए हैं।
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0

## Verification and limits

- Current JSON/key parity: 643 target keys, 643 English keys, 0 missing, 0 extra; all five scoped keys present.
- Changed keys from the focused parent: `["ui.chat.canonical.notice.subscription_limit_reset"]`.
- Pre-assembly generator, duplicate, string, context, coverage, added-copy, and whitespace checks passed; exact counts are in `record.json` and the immutable receipt.
- No Storybook/browser/native/rendered-fit or font/geometry check was performed. The five sidecars declare no width/maxCells/maxChars budget.
- Ledger-dependent gates are subsequent to this immutable evidence and are not claimed here. The final manager report records their actual results.
- Baseline ledger SHA-256 before assembly: `3d1e76296193346f128a7dd35b8da01570f0108d6579fdd15e4663f4f9fe3d13`; spoken-summary rows captured: 14; set SHA-256: `a2b744512b3e2fc42c334e50f30aa1d0f95b5076b166b8cfef8753ed58fe7489`. Post-assembly equality must be verified before approval.

Receipt path: `i18n/receipts/35b02750e190-r3-hi.json`. This report and `verification.json` are hashed by `record.json` and the receipt; the receipt hash is bound by the repository ledger assembler.
