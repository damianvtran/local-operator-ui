# Round-4 independent delta i18n audit — ur

- Audit ID: `006a365a91d6-r4-ur`
- Auditor: `i18n-auditor` / `openrouter/deepseek/deepseek-v4.1-flash-1214` / session `006a365a91d6`
- Translator (from ledger/r3 immutable metadata): `i18n-translator` / `openrouter/mistralai/mistral-5-flash` / session `d7b20ab25770`
- Reviewed head: `fbec257a0235d3146b387377742cbaa5060adf1e`
- Full PR scope: `a0c297cbeb34b37f73152beca06563e8fa348f18..fbec257a0235d3146b387377742cbaa5060adf1e`
- Delta since r3 audit: `4034bfd446..fbec257a0235d3146b387377742cbaa5060adf1e` (context-only i18n change)
- Verdict: **clean** — 0 BLOCKER, 0 MAJOR, 0 MINOR, 0 NIT

## Why r4 is required

The r3 receipts and evidence remain valid immutable history, but they bind the previous English context hash `33cf363734e4b014263fbc230505cb12ae27c1e0a6105dd32fb7ab77741cd0a0`. The round-2 remediation commit `fa92b4ceaa0f7fb69bf7a9816e74770d9b5a5730` revised two English context sidecar entries in `src/i18n/catalogues/en/ui.chat.canonical.context.json`; the current context hash is `e9dda148e7a2788010c6ddade237ba63a95f90777625f13ea5da781681b486d1`. The English catalogue and all seven target catalogues are byte-identical since the r3 audit commit, so no target translation changed. `pnpm check-i18n` passes because `ledger-check` verifies catalogue source/target hashes and receipt identity, not the context sidecar hash. Refreshing provenance with new immutable r4 receipts (rather than editing r3) is therefore required. The five provider-limit target strings were re-audited against the revised context and source below.

## Revised context and target review

- `ui.chat.canonical.notice.subscription_limit`: now limited to valid cached subscription evidence whose finite reset was strictly after observation but is past at render; only the reset clause is omitted, and missing, malformed, or ambiguous evidence must use the neutral fallback. The target sentence makes the definite subscription-limit claim with no reset clause or unsupported billing claim. Correct.
- `ui.chat.canonical.notice.subscription_limit_reset`: now limited to valid cached evidence whose reset remains future at render, with the reset clause coming from structured evidence and never from diagnostic prose or an account fetch. The target keeps `{time}` as the only dynamic element and makes no claim about the reset source. Actual Intl output is grammatical in every sample. Correct.

Locale-specific check: Formal `آپ` and the Urdu full stop `۔` are consistent; `سبسکرپشن`, `کریڈٹس`, `درخواستیں` are natural; embedded `{time}` plus `59 منٹ میں` reads in correct RTL order; no manual bidi controls or arrows; `دوبارہ بحال ہو جائے گی` is precise.

| Key (short) | Current target | Assessment |
|---|---|---|
| `quota` | ہو سکتا ہے کہ آپ کے اکاؤنٹ کی حد پوری ہو گئی ہو۔ بعد میں دوبارہ کوشش کریں۔ | Meaning, caution and no-blame register preserved; no unsupported reset/billing claim. |
| `rate_limit` | اس وقت بہت زیادہ درخواستیں آ رہی ہیں۔ بعد میں دوبارہ کوشش کریں۔ | Meaning and gentle next step preserved; distinction from quota is clear. |
| `subscription_limit` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ | Definite subscription-limit meaning preserved without a reset claim; matches revised context. |
| `subscription_limit_reset` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ یہ حد {time} دوبارہ بحال ہو جائے گی۔ | Definite limit plus structured `{time}` reset clause; placeholder parity and grammar verified in runtime renders. |
| `out_of_credits` | آپ کے {brand} اکاؤنٹ کے کریڈٹس ختم ہو گئے ہیں۔ | Depleted credit/balance meaning preserved; `{brand}` intact and not translated. |

### Runtime reset renders

Derived with Node built-in `Intl.RelativeTimeFormat(locale).format(value, unit)` and substituted into the current target string:

| Sample | Intl `{time}` value | Rendered sentence |
|---|---|---|
| 30 second | `30 سیکنڈ میں` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ یہ حد 30 سیکنڈ میں دوبارہ بحال ہو جائے گی۔ |
| 59 minute | `59 منٹ میں` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ یہ حد 59 منٹ میں دوبارہ بحال ہو جائے گی۔ |
| 2 hour | `2 گھنٹے میں` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ یہ حد 2 گھنٹے میں دوبارہ بحال ہو جائے گی۔ |
| 3 day | `3 دنوں میں` | آپ کی سبسکرپشن کی حد پوری ہو گئی ہے۔ یہ حد 3 دنوں میں دوبارہ بحال ہو جائے گی۔ |

RTL: Urdu sentence punctuation uses `۔`; embedded `{time}` and localized numerals read correctly; zero manual bidi control characters and no mirrored arrows.

## Mechanical and provenance verification

- `pnpm check-i18n`: PASS (generate --check, check-duplicates, check-strings, ledger-check, context-parity, check-added-strings, check-coverage).
- Key completeness: 643/643 keys; 0 missing, 0 extra; 5/5 scoped keys present; 643 context entries.
- Placeholder parity: all five scoped keys carry exactly the English placeholders (`{time}`, `{brand}`); all values NFC; zero manual bidi controls.
- Current target SHA-256: `46343c65da4209ecaa58f959546d0ecba7eacf4f7a99b9a2b6fd64792d9ade94` (unchanged from r3 `46343c65da4209ecaa58f959546d0ecba7eacf4f7a99b9a2b6fd64792d9ade94`).
- Current English catalogue SHA-256: `567897707c7e3bcf02bf0d34c283f25f8f798996f17d58edd0b820827c51a6cc` (unchanged from r3).
- Current context SHA-256: `e9dda148e7a2788010c6ddade237ba63a95f90777625f13ea5da781681b486d1` (r3 context `33cf363734e4b014263fbc230505cb12ae27c1e0a6105dd32fb7ab77741cd0a0`).
- Guides: core `damianvtran/local-operator` clean at `b42471d3935cb7e95d64428af27c32626665f4c0`; glossary `0eb34437a8c3d6f564f278ef957a603b1d9f51bb07d5ddae5ea8f37deba962f8`; locale style `c0eecf7f7b5e89956b7de9ab7a9eb647ff1a7ef701ccf2a7f0264d5eea15ca60`; languages `7fd056b916fc3d56ddf36991a09b29864ea0b0f825d938aead1ed165926f8d63`.
- Ledger row: prior r3 auditor retained and new r4 auditor added by `scripts/i18n/ledger-assemble.mjs`; receipt immutably binds this record, report and verification manifest.

## Independence and limits

Did not author or edit product translations, code, English source, or context. Performed independent reasoning and current-byte/runtime verification; wrote only new audit evidence. Different agent and session from the translator; no MT service used.

Limits: no Storybook/browser/native rendered-fit or font/geometry check was performed (the sidecars declare no width/maxCells/maxChars budget); no full local suite was run; no new translation was authored; no MT service was used. This delta covers only the five provider-limit keys, not the other 638 keys in `ui.chat.canonical`.

Receipt: `i18n/receipts/006a365a91d6-r4-ur.json`. This report and `verification.json` are hashed by `record.json`; the record hash and both companion hashes are bound by the immutable receipt.
