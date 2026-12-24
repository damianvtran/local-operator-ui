# Independent Simplified Chinese delta audit — ui.updates.service rollback keys

- Reviewer: i18n-auditor, session 765a8b321a4a, instance 765a8b321a4a-rb-zh-CN, model deepseek/deepseek-flash; independent of the translator (i18n-translator session d1759236f599).
- Repository: damianvtran/local-operator-ui; branch `fix/windows-server-update`; PR #2671; head `abf0318f9deaca3f31b686fbe90c902e59a47a92` (translation commit), base `071e447fc62c8580888db705587514dbcbab8bae`.
- Scope: the two changed keys of `ui.updates.service` only — `ui.updates.service.rollback.restored.message` and `ui.updates.service.rollback.failed.message` (2 keys); the other 39 keys are unchanged context and were not re-audited.
- Sources: on-disk English source and context sidecar at `abf0318f9deaca3f31b686fbe90c902e59a47a92`; target catalogue; core glossary and `zh-CN` style guide.

## Verdict: clean (0 blocker, 0 major, 0 minor, 0 nit)

- `ui.updates.service.rollback.restored.message` — `服务器更新至{target}未完成` mirrors shipped `server_failure.not_effective`; `后端未能以新版本重新启动` renders `did not come back on the new version`; `已恢复{version}并重启了服务器` is exact. No space between Chinese and Latin runs, full-width punctuation, no stray 。. Fallbacks compose: `服务器更新至新版本未完成`, `已恢复此前的版本`.
- `ui.updates.service.rollback.failed.message` — `此前的版本未能恢复` reuses `installed_fallback` (`此前的版本`) and renders the restore failure; 请 heads the first next-step clause exactly once (`请查看更新服务日志，然后重启LocalOperator。`), per the zh-CN guide; `更新服务日志` matches `install_not_found`.
- Both `{target}` and `{version}` placeholders are preserved exactly where the English uses them; punctuation contracts (`:` / `;`) are preserved and the tone is calm and factual with no blame or exclamation.

## Mechanical evidence

- Placeholder/AST parity: both keys parse with @formatjs/icu-messageformat-parser; argument sets match English (`restored`: target, version; `failed`: target).
- NFC normalised; no manual bidi/isolation/zero-width controls in either value.
- Gates: `generate.mjs --check`, `check-coverage.mjs`, `check-duplicates.mjs`, `context-parity.mjs`, `check-strings.mjs` all ok; shared outputs recorded in `mechanical.json`.
- No rendered-frame/live-app capture was taken for this two-key delta; the audit is source-level and linguistic.
