# Round-2 i18n audit — vi

- Audit ID: `35b02750e190-r3-vi`
- Auditor: `i18n-auditor` / `openrouter/mistralai/mistral-5-flash` / session `35b02750e190`
- Translator: `i18n-translator` / `openrouter/mistralai/mistral-5-flash` / session `d7b20ab25770`
- Current head: `e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Full current scope: `66799726e916ed2cda35f51531d4dc3b9fe195d2..e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Focused remediation scope: `0c55132e92c2223a26b699000b86c8da502c907d..e5bd9a4af78c813b5d889a20dd9813fabedc118c`
- Verdict: **clean** — 0 BLOCKER, 0 MAJOR, 0 MINOR, 0 NIT
- Artifact revision: r3 replaces an uncommitted r2 draft only to remove an extra blank line at EOF; no product bytes or committed history changed.

## Independence and method

Did not author or edit product translations, code, English source, or context. Performed independent reasoning and current-byte/runtime verification; wrote only new audit evidence. Different agent and session from the translator; no MT service used.

No new semantic review in wave 2. The round-1 clean verdict is retained only because the English, context, and target bytes are identical to the round-1 audit and both rebase range-diffs are patch-identical.

Round-1 real formatRelativeTime()+messages.translate() evidence retained by exact byte identity; no unrelated wave-2 rerender or semantic re-review.

The current range-diff is patch-identical: `dcde4335b4=34337adf7f`, `eb81a69df6=0c55132e92`, and `cc30fa8655=e5bd9a4af7`. The current English/context hashes are `567897707c7e3bcf02bf0d34c283f25f8f798996f17d58edd0b820827c51a6cc` and `33cf363734e4b014263fbc230505cb12ae27c1e0a6105dd32fb7ab77741cd0a0`; the current target hash is `abd4ce30c94d687c7624d0c8f53255f408c99423e7aadc01cc20f76e87b2b89f`.

## Current scoped values and dispositions

- `ui.chat.canonical.notice.quota` — retained_clean_round_1_byte_identical
  - English: You may have reached an account limit. Try again later.
  - Current: Có thể bạn đã đạt giới hạn tài khoản. Thử lại sau.
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.rate_limit` — retained_clean_round_1_byte_identical
  - English: Too many requests right now. Try again later.
  - Current: Hiện có quá nhiều yêu cầu. Thử lại sau.
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.subscription_limit` — retained_clean_round_1_byte_identical
  - English: Your subscription limit has been reached.
  - Current: Bạn đã hết hạn mức của gói đăng ký.
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.subscription_limit_reset` — retained_clean_round_1_byte_identical
  - English: Your subscription limit has been reached. It resets {time}.
  - Current: Bạn đã hết hạn mức của gói đăng ký. Hạn mức sẽ được đặt lại {time}.
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0
- `ui.chat.canonical.notice.out_of_credits` — retained_clean_round_1_byte_identical
  - English: You've run out of credits on your {brand} account.
  - Current: Bạn đã hết tín dụng trong tài khoản {brand}.
  - Same as round 1: true; placeholder parity: true; NFC: true; manual bidi controls: 0

## Verification and limits

- Current JSON/key parity: 643 target keys, 643 English keys, 0 missing, 0 extra; all five scoped keys present.
- Changed keys from the focused parent: `[]`.
- Pre-assembly generator, duplicate, string, context, coverage, added-copy, and whitespace checks passed; exact counts are in `record.json` and the immutable receipt.
- No Storybook/browser/native/rendered-fit or font/geometry check was performed. The five sidecars declare no width/maxCells/maxChars budget.
- Ledger-dependent gates are subsequent to this immutable evidence and are not claimed here. The final manager report records their actual results.
- Baseline ledger SHA-256 before assembly: `3d1e76296193346f128a7dd35b8da01570f0108d6579fdd15e4663f4f9fe3d13`; spoken-summary rows captured: 14; set SHA-256: `a2b744512b3e2fc42c334e50f30aa1d0f95b5076b166b8cfef8753ed58fe7489`. Post-assembly equality must be verified before approval.

Receipt path: `i18n/receipts/35b02750e190-r3-vi.json`. This report and `verification.json` are hashed by `record.json` and the receipt; the receipt hash is bound by the repository ledger assembler.
