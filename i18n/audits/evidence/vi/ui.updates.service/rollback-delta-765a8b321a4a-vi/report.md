# Independent Vietnamese delta audit — ui.updates.service rollback keys

- Reviewer: i18n-auditor, session 765a8b321a4a, instance 765a8b321a4a-rb-vi, model deepseek/deepseek-flash; independent of the translator (i18n-translator session d1759236f599).
- Repository: damianvtran/local-operator-ui; branch `fix/windows-server-update`; PR #2671; head `abf0318f9deaca3f31b686fbe90c902e59a47a92` (translation commit), base `071e447fc62c8580888db705587514dbcbab8bae`.
- Scope: the two changed keys of `ui.updates.service` only — `ui.updates.service.rollback.restored.message` and `ui.updates.service.rollback.failed.message` (2 keys); the other 39 keys are unchanged context and were not re-audited.
- Sources: on-disk English source and context sidecar at `abf0318f9deaca3f31b686fbe90c902e59a47a92`; target catalogue; core glossary and `vi` style guide.

## Verdict: clean (0 blocker, 0 major, 0 minor, 0 nit)

- `ui.updates.service.rollback.restored.message` — `Bản cập nhật máy chủ lên {target} không hoàn tất` mirrors shipped `server_failure.not_effective`; `backend` matches existing vi update-service copy; `không khởi động lại với phiên bản mới` conveys `did not come back on the new version`; the second sentence is exact; the pronoun `bạn` is dropped per the vi guide. Fallbacks compose: `lên bản phát hành mới`, `khôi phục phiên bản trước đó`.
- `ui.updates.service.rollback.failed.message` — `Không khôi phục được phiên bản trước đó` is exact and reuses the installed-fallback wording `phiên bản trước đó`; `xem nhật ký dịch vụ cập nhật` reuses `install_not_found`; `rồi khởi động lại Local Operator` renders `then restart`; no space before punctuation.
- Both `{target}` and `{version}` placeholders are preserved exactly where the English uses them; punctuation contracts (`:` / `;`) are preserved and the tone is calm and factual with no blame or exclamation.

## Mechanical evidence

- Placeholder/AST parity: both keys parse with @formatjs/icu-messageformat-parser; argument sets match English (`restored`: target, version; `failed`: target).
- NFC normalised; no manual bidi/isolation/zero-width controls in either value.
- Gates: `generate.mjs --check`, `check-coverage.mjs`, `check-duplicates.mjs`, `context-parity.mjs`, `check-strings.mjs` all ok; shared outputs recorded in `mechanical.json`.
- No rendered-frame/live-app capture was taken for this two-key delta; the audit is source-level and linguistic.
