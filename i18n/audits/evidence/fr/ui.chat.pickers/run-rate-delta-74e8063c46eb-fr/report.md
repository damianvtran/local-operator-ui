# Independent fr delta audit — ui.chat.pickers spend run-rate keys

- Reviewer: i18n-auditor, session 74e8063c46eb, instance `74e8063c46eb-rr-fr`, model `openrouter/moonshotai/kimi-k3.2-flash`; independent of the translator (`i18n-translator` session `0a784929258b`, model `openrouter/moonshotai/kimi-k3.2-flash` — independence by distinct agent and fresh session context, not model). Never self-audit; auditor did not author or edit any translation.
- Repository: `damianvtran/local-operator-ui`; branch `feat/spend-run-rates`; PR #2723; audited head `c62531ffcb7b96c7637e789259495aeeeb230f93` (translation commit `c62531ffcb7b96c7637e789259495aeeeb230f93`), base `392a4882407c72aaa1781f4bd062ba56a954d23d`.
- Scope: the nine added keys of `ui.chat.pickers` only (`ui.chat.pickers.usage_view.*`, suffixes `daily_run_rate, monthly_run_rate, run_rate_per_day_amount, run_rate_per_month_amount, key_spend, your_spend, spend_run_rates, run_rate_key_hint, run_rate_account_hint`). The other 782 pre-existing keys in `src/i18n/catalogues/fr/ui.chat.pickers.json` were verified byte-identical to base `392a4882407c72aaa1781f4bd062ba56a954d23d` and were not re-audited.
- Sources read: on-disk English source and context sidecar (`role`, `tone`, `note`, `placeholders`) at `c62531ffcb7b96c7637e789259495aeeeb230f93`; target catalogue; core `i18n/glossary.md` and `i18n/style-guides/fr.md` (core checkout commit `622e783b35861492c94a3468cd84caa03e05342f`, hashes in `mechanical.json`); core `local_operator/i18n/catalogues/<locale>/providers.openrouter.json` for `providers.openrouter.usage.key_spend`; UI call sites `usage-view.tsx` (`spendRunRate` footer `aria-label`/`title`/labels) and `usage-view-model.ts` (`radient:key-spend`, `radient:user-spend`, `spendRunRateView`).

## Verdict: clean-with-findings (0 blocker, 0 major, 2 minor, 0 nit)

Status `passed` (zero BLOCKER, zero MAJOR; `result` = `clean-with-findings`). Findings recorded explicitly below and in the receipt's `findings` array.

- **MINOR FR-RR-01** (`ui.chat.pickers.usage_view.run_rate_key_hint`): French past participle of 'estimer' has no accent on its initial e: capitalized sentence-initial form is 'Estimé', never 'Éstimé'. In the shipped fr corpus 'Éstimé' occurs only in these two new strings, while 'estimé'/'estimée'/'estimés' appear in pre-existing copy. Meaning, vous register and punctuation are unaffected, hence MINOR rather than MAJOR. Current: `Éstimé à partir des dépenses récentes sur cette clé API.` Proposed: `Estimé à partir des dépenses récentes sur cette clé API.` Disposition: reported for translator/coder follow-up; not edited by independent auditor (non-blocking MINOR).
- **MINOR FR-RR-02** (`ui.chat.pickers.usage_view.run_rate_account_hint`): Same spelling typo 'Éstimé' -> 'Estimé' (stray acute accent on initial capital E of 'estimé'). Rest of sentence is faithful and idiomatic: 'utilisation récente' matches glossary usage -> utilisation, lowercase 'votre' follows vous register, U+2019 apostrophe in 'l’organisation' per fr guide, scope contrast (own recent usage, not total org spend) preserved. Current: `Éstimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation.` Proposed: `Estimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation.` Disposition: reported for translator/coder follow-up; not edited by independent auditor (non-blocking MINOR).

### Linguistic and terminology assessment

Rythme de dépense quotidien/mensuel agrees in gender with 'rythme'; Rythmes de dépense estimés plural agreement correct and aria-only. Units /jour and /mois match shipped ui.teamBridge.vault (/jour, /mois). Dépense de la clé matches OpenRouter key_spend verbatim and Votre dépense parallels it. clé API matches 23 shipped fr strings; no : ; ! ? so U+202F not required; U+2019 apostrophe correct. Only defect: 'Éstimé' spelling typo on both hint strings (2 MINOR).

Per-key values read and judged (en -> target):

- `daily_run_rate`: `Daily run rate` → `Rythme de dépense quotidien`
- `monthly_run_rate`: `Monthly run rate` → `Rythme de dépense mensuel`
- `run_rate_per_day_amount`: `{amount}/day` → `{amount}/jour`
- `run_rate_per_month_amount`: `{amount}/mo` → `{amount}/mois`
- `key_spend`: `Key spend` → `Dépense de la clé`
- `your_spend`: `Your spend` → `Votre dépense`
- `spend_run_rates`: `Estimated spend run rates` → `Rythmes de dépense estimés`
- `run_rate_key_hint`: `Estimated from recent spend on this API key.` → `Éstimé à partir des dépenses récentes sur cette clé API.`
- `run_rate_account_hint`: `Estimated from your own recent usage, not total organization spend.` → `Éstimé à partir de votre propre utilisation récente, et non de la dépense totale de l’organisation.`

### Context, terminology and fit cross-checks

- `key_spend` (`Dépense de la clé`) equals core `providers.openrouter.usage.key_spend` verbatim; core English is `"Key spend"`, and `radient:key-spend` renders on the provider card beside OpenRouter's own key-spend row, so verbatim reuse is consistent.
- `spend_run_rates` is the `<section aria-label>` of the run-rate footer and `run_rate_key_hint` / `run_rate_account_hint` are its `title` hover tooltips (`scope === "key"` vs `"account"`); neither tooltip string is concatenated with another string at runtime.
- `dailyText` and `monthlyText` render right-aligned beside the daily/monthly labels via `t("...run_rate_per_day_amount", { amount: withUnit(dailyUsd, "usd") })` (formatted USD such as `12.34 USD`).

## Mechanical evidence (real executions)

- Placeholder & ICU: all 9 target values parsed with `@formatjs/icu-messageformat-parser` (repo parser dependency; `scripts/i18n/icu-ast.mjs` does not exist in this checkout); argument sets equal English (`amount` only on `run_rate_per_day_amount` and `run_rate_per_month_amount`).
- NFC normalised; no manual bidi/isolation/ALM/zero-width characters and no ASCII straight apostrophes; `coverage-allowance.json` unchanged vs base `392a4882407c72aaa1781f4bd062ba56a954d23d` (diff empty).
- Gates (full real stdout/stderr/exit codes embedded in `mechanical.json` under `command_outputs`):
  - `node scripts/i18n/generate.mjs --check` → exit 0: /Users/damian/local-operator-ui/.worktrees/spend-run-rates/src/i18n/keys.gen.ts is byte-identical to a fresh generation.
  - `node scripts/i18n/check-duplicates.mjs` → exit 0: check-duplicates: ok — 2783 file(s) scanned, 0 duplicate key(s)
  - `node scripts/i18n/check-strings.mjs` → exit 0: check-strings.mjs: ok — 2199 file(s) scanned, 0 literal(s) at or below the baseline; 13 literal(s) in the data shapes, all listed in i18n/literal-allowance.json (shrink-only)
  - `node scripts/i18n/context-parity.mjs` → exit 0: context-parity: ok — every English key is covered, apart from 122 allowed gap(s) in 4 namespace(s) (shrink-only; see i18n/context-allowance.json).
  - `node scripts/i18n/check-coverage.mjs` → exit 0: coverage-check: ok — 11 gated language(s) over 212 namespace(s); 0 allowed key(s) remain across 0 pair(s) (shrink-only; see i18n/coverage-allowance.json).
  - `node scripts/i18n/check-coverage.mjs --allowance-base 392a4882407c72aaa1781f4bd062ba56a954d23d` → exit 0
  - `node scripts/run-desktop-tests.mjs scripts/i18n/locale-parity.test.mjs scripts/i18n/bidi-isolation.test.mjs scripts/i18n/runtime.test.mjs scripts/usage-view.test.mjs` → exit 0 (181 passed, 0 failed)
  - `node scripts/i18n/ledger-check.mjs` (before audit) → exit 1: expected 22 pending/no-auditor findings on these 11 rows, 0 stale hashes across 2332 entries (full stderr in `mechanical.json`).
- Post-assembly `ledger-check.mjs` and `check-coverage.mjs` outputs are recorded verbatim in companion `verification.json` in this evidence directory (written after ledger assembly, outside hash references so no circular hash).

## Designer visual-fit handoff notes

No `maxCells`/`maxChars` budget is declared for these 9 keys. The footer rows use `flex items-baseline justify-between gap-3` inside provider cards; row labels sit in a `<span class="text-body-sm">` beside a right-aligned mono amount span. For visual fit review, see label lengths in `mechanical.json` (`custom_per_key_checks.keys.*.chars`) versus English (`daily_run_rate` en 14, `monthly_run_rate` en 16, `key_spend` en 9, `your_spend` en 10 characters). Highlight locales with materially longer labels (`fr`, `vi`, `pt`, `es`, `ru`) for wrap/crowding inspection in the designer pass.

## Limits

No rendered-frame or live-app screenshot was taken by this i18n auditor; verification is source-level, mechanical and linguistic plus `fribidi` logical-order checks for RTL.
