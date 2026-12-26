# Independent fr re-audit — ui.chat.pickers run-rate hint orthography remediation

- Reviewer: i18n-auditor, session `641015b900fc`, instance `641015b900fc-rr2-fr`, model `openrouter/moonshotai/kimi-k3.2-flash`; independent of the remediation translator (separate `i18n-translator` agent that authored commit `fe842dad6a8d5dfdfc290fcbb51d70723f6035f5`, and independent of round-1 auditor session `74e8063c46eb` — independence by distinct agent and fresh session context, not model). Auditor did not author or edit any translation.
- Repository: `damianvtran/local-operator-ui`; branch `feat/spend-run-rates`; PR #2723; audited head `fe842dad6a8d5dfdfc290fcbb51d70723f6035f5` (`fe842dad6a8d5dfdfc290fcbb51d70723f6035f5`, remediation commit `fe842dad6a8d5dfdfc290fcbb51d70723f6035f5`), delta base `38654ab9741d5721efd08c9476d9b37647868ccd` (remote tip before the unpushed remediation commit; original PR nine-key delta base `392a4882407c72aaa1781f4bd062ba56a954d23d`, original translation commit `c62531ffcb7b96c7637e789259495aeeeb230f93`).
- Scope: Re-audit of 2 corrected fr run_rate_*_hint values (delta from 74e8063c46eb-rr-fr) (`ui.chat.pickers.usage_view.run_rate_key_hint` and `ui.chat.pickers.usage_view.run_rate_account_hint` only). The other 789 keys in `src/i18n/catalogues/fr/ui.chat.pickers.json` were verified byte-identical to `38654ab9741d5721efd08c9476d9b37647868ccd` and were not re-audited. In `i18n/ledger.json` (`38654ab9741d5721efd08c9476d9b37647868ccd..HEAD`), only the `fr`/`ui.chat.pickers` row changed (`target_sha256` updated, `74e8063c46eb-rr-fr` moved to `superseded`, `auditors: []`, `status: "pending"`); all other 2,331 entries were verified byte-identical.
- Sources read: on-disk English source and context sidecar (`role`, `tone`, `note`) (`96a6bd7d2763…`, `c1d0f0746ead…`); target catalogue (`6d33a220ae93bd008b618e4ea2ac3bc3a44ac4d6dfd6c8b5c3db5b9e55331760`); core `i18n/glossary.md` and `i18n/style-guides/fr.md` in `local-operator` (core checkout commit `9cf3b8990b5552eee7f7c3a4737e12deb3cd0c42`, hashes in `mechanical.json`); prior receipt `i18n/receipts/74e8063c46eb-rr-fr.json` at `38654ab9741d5721efd08c9476d9b37647868ccd`.

## Verdict: clean (0 blocker, 0 major, 0 minor, 0 nit)

Status `passed` (`result` = `clean`; `findings: []` explicit empty array). Both round-1 MINOR orthography findings (`FR-RR-01`, `FR-RR-02`) are resolved; no new findings.

### Resolution of prior round-1 findings (`74e8063c46eb-rr-fr`)

- **FR-RR-01 (MINOR, orthography) — RESOLVED**: `ui.chat.pickers.usage_view.run_rate_key_hint` changed from `Éstimé à partir des dépenses récentes sur cette clé API.` to `Estimé à partir des dépenses récentes sur cette clé API.`. Only the initial character changed (`U+00C9` `É` → `U+0045` `E`; `old[1:] == new[1:]`). Matches the round-1 receipt's `proposed` value verbatim.
- **FR-RR-02 (MINOR, orthography) — RESOLVED**: `ui.chat.pickers.usage_view.run_rate_account_hint` changed from `Éstimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation.` to `Estimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation.`. Only the initial character changed (`U+00C9` → `U+0045`); the curly apostrophe `’` (`U+2019`) in `l’organisation` is preserved byte-for-byte. Matches the round-1 receipt's `proposed` value verbatim.

### Linguistic and terminology assessment

- *Estimé* is the correct capitalized sentence-initial masculine past participle of *estimer*: the infinitive stem *estim-* carries no accent on the initial *e*; the accent belongs only on the final *-é*. Using a past-participle fragment for a concise tooltip/status matches the fr style guide ("statuses are past participles", sentence case). `Éstimé` no longer occurs anywhere in `src/i18n/catalogues/fr/`.
- `run_rate_key_hint`: English `"Estimated from recent spend on this API key."` → `"Estimé à partir des dépenses récentes sur cette clé API."` Faithful, natural, idiomatic French; `API` kept English per the kept-English technical list; `clé API` matches shipped fr corpus usage. No omission or polarity change; matches the context note ("daily and monthly estimates come from recent spend on the one API key shown, not the whole organization").
- `run_rate_account_hint`: English `"Estimated from your own recent usage, not total organization spend."` → `"Estimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation."` Faithful and idiomatic; `utilisation` follows glossary `usage → utilisation`; lowercase `votre` follows the binding `vous` register; `et non de …` cleanly parallels `à partir de …` without dropping the negation/contrast (own recent usage, NOT total organization spend). Typographic apostrophe U+2019 in `l’organisation` preserved.
- Neither string contains `: ; ! ?` (so U+202F is not required), backticks, or ICU placeholders. Both are `title` hover tooltips on the spend run-rate footer (`scope === "key"` vs `"account"`); neither declares `maxCells`/`maxChars` in the context sidecar, and length did not increase (0 net characters added by the fix).

### Mechanical evidence (real executions)

- Delta integrity (`38654ab9741d5721efd08c9476d9b37647868ccd..HEAD`): exactly 2 values changed in `src/i18n/catalogues/fr/ui.chat.pickers.json` (`run_rate_key_hint`, `run_rate_account_hint`), 0 added/removed keys, 791/791 key-set parity with English, 789/789 other values byte-identical. In `i18n/ledger.json`, only row index 280 (`fr`/`ui.chat.pickers`) differs; the other 2,331 entries are byte-identical.
- Placeholder & ICU: both target values and both English values parsed with `@formatjs/icu-messageformat-parser` (real `node -e` run recorded in `mechanical.json` `command_outputs.icu_parse`); 0 arguments on all four values, argument sets equal.
- NFC normalised; no bidi/isolation/zero-width characters; no ASCII straight apostrophes; `i18n/coverage-allowance.json` unchanged vs `38654ab9741d5721efd08c9476d9b37647868ccd` (diff exit 0, empty stdout).
- Pre-assembly gates (full real stdout/stderr/exit codes/durations embedded in `mechanical.json` under `command_outputs`):
  - `node scripts/i18n/generate.mjs --check` → exit 0: /Users/damian/local-operator-ui/.worktrees/spend-run-rates/src/i18n/keys.gen.ts is byte-identical to a fresh generation.
  - `node scripts/i18n/check-coverage.mjs` → exit 0: coverage-check: ok — 11 gated language(s) over 212 namespace(s); 0 allowed key(s) remain across 0 pair(s) (shrink-only; see i18n/coverage-allowance.json).
  - `node scripts/i18n/check-duplicates.mjs` → exit 0: check-duplicates: ok — 2783 file(s) scanned, 0 duplicate key(s)
  - `node scripts/i18n/check-strings.mjs` → exit 0: check-strings.mjs: ok — 2199 file(s) scanned, 0 literal(s) at or below the baseline; 13 literal(s) in the data shapes, all listed in i18n/literal-allowance.json (shrink-only)
  - `node scripts/i18n/context-parity.mjs` → exit 0: context-parity: ok — every English key is covered, apart from 122 allowed gap(s) in 4 namespace(s) (shrink-only; see i18n/context-allowance.json).
  - `node scripts/run-desktop-tests.mjs scripts/i18n/locale-parity.test.mjs` → exit 0 (69 passed, 0 failed)
  - `node scripts/i18n/ledger-check.mjs` (before assembly) → exit 1 (expected: only `fr/ui.chat.pickers` pending + no auditor recorded on the re-audit row; 0 stale hashes, 0 other failing rows).
- Post-assembly `ledger-assemble.mjs` and all six required gates (`ledger-check.mjs`, `check-coverage.mjs`, `check-duplicates.mjs`, `check-strings.mjs`, `context-parity.mjs`, `run-desktop-tests.mjs scripts/i18n/locale-parity.test.mjs`) are recorded verbatim in companion `verification.json` in this evidence directory (written after ledger assembly, outside hash references so no circular hash).

## Limits

No rendered-frame or live-app screenshot was taken for this two-string hover-tooltip spelling re-audit; verification is source-level (ICU AST parse, placeholder parity, NFC, character/bidi scan) and linguistic plus real mechanical i18n gates. String lengths are unchanged from round 1 (only an accent on the first character was removed).
