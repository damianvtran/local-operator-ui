# Round-4 independent delta i18n audit — fr

- Audit ID: `006a365a91d6-r4-fr`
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

Locale-specific check: Vouvoiement is consistent (`Vous`, `Réessayez`, `votre`); `requêtes`, `crédits`, `abonnement` are standard; the typographic apostrophe in `n’avez` is NFC; `Elle se réinitialise dans 59 minutes` is idiomatic.

| Key (short) | Current target | Assessment |
|---|---|---|
| `quota` | Vous avez peut-être atteint une limite de votre compte. Réessayez plus tard. | Meaning, caution and no-blame register preserved; no unsupported reset/billing claim. |
| `rate_limit` | Trop de requêtes pour le moment. Réessayez plus tard. | Meaning and gentle next step preserved; distinction from quota is clear. |
| `subscription_limit` | Vous avez atteint la limite de votre abonnement. | Definite subscription-limit meaning preserved without a reset claim; matches revised context. |
| `subscription_limit_reset` | Vous avez atteint la limite de votre abonnement. Elle se réinitialise {time}. | Definite limit plus structured `{time}` reset clause; placeholder parity and grammar verified in runtime renders. |
| `out_of_credits` | Vous n’avez plus de crédits sur votre compte {brand}. | Depleted credit/balance meaning preserved; `{brand}` intact and not translated. |

### Runtime reset renders

Derived with Node built-in `Intl.RelativeTimeFormat(locale).format(value, unit)` and substituted into the current target string:

| Sample | Intl `{time}` value | Rendered sentence |
|---|---|---|
| 30 second | `dans 30 secondes` | Vous avez atteint la limite de votre abonnement. Elle se réinitialise dans 30 secondes. |
| 59 minute | `dans 59 minutes` | Vous avez atteint la limite de votre abonnement. Elle se réinitialise dans 59 minutes. |
| 2 hour | `dans 2 heures` | Vous avez atteint la limite de votre abonnement. Elle se réinitialise dans 2 heures. |
| 3 day | `dans 3 jours` | Vous avez atteint la limite de votre abonnement. Elle se réinitialise dans 3 jours. |

## Mechanical and provenance verification

- `pnpm check-i18n`: PASS (generate --check, check-duplicates, check-strings, ledger-check, context-parity, check-added-strings, check-coverage).
- Key completeness: 643/643 keys; 0 missing, 0 extra; 5/5 scoped keys present; 643 context entries.
- Placeholder parity: all five scoped keys carry exactly the English placeholders (`{time}`, `{brand}`); all values NFC; zero manual bidi controls.
- Current target SHA-256: `83997f4d821dfc8b607c985269370409e955df93d0d60dcd37202a0e6855a5a9` (unchanged from r3 `83997f4d821dfc8b607c985269370409e955df93d0d60dcd37202a0e6855a5a9`).
- Current English catalogue SHA-256: `567897707c7e3bcf02bf0d34c283f25f8f798996f17d58edd0b820827c51a6cc` (unchanged from r3).
- Current context SHA-256: `e9dda148e7a2788010c6ddade237ba63a95f90777625f13ea5da781681b486d1` (r3 context `33cf363734e4b014263fbc230505cb12ae27c1e0a6105dd32fb7ab77741cd0a0`).
- Guides: core `damianvtran/local-operator` clean at `b42471d3935cb7e95d64428af27c32626665f4c0`; glossary `0eb34437a8c3d6f564f278ef957a603b1d9f51bb07d5ddae5ea8f37deba962f8`; locale style `ae1519ab7617d19aa826918d607de1d018595094166edbc18aa58f6a8f0a4226`; languages `7fd056b916fc3d56ddf36991a09b29864ea0b0f825d938aead1ed165926f8d63`.
- Ledger row: prior r3 auditor retained and new r4 auditor added by `scripts/i18n/ledger-assemble.mjs`; receipt immutably binds this record, report and verification manifest.

## Independence and limits

Did not author or edit product translations, code, English source, or context. Performed independent reasoning and current-byte/runtime verification; wrote only new audit evidence. Different agent and session from the translator; no MT service used.

Limits: no Storybook/browser/native rendered-fit or font/geometry check was performed (the sidecars declare no width/maxCells/maxChars budget); no full local suite was run; no new translation was authored; no MT service was used. This delta covers only the five provider-limit keys, not the other 638 keys in `ui.chat.canonical`.

Receipt: `i18n/receipts/006a365a91d6-r4-fr.json`. This report and `verification.json` are hashed by `record.json`; the record hash and both companion hashes are bound by the immutable receipt.
