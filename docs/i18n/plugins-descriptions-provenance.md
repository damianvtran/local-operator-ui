# Plugin directory summaries: translation provenance

On 2026-12-10, `i18n-translator` (session `bc294ef78fb7`, runtime-reported
model `openai/gpt-6.2-sol`, no reported fallback) translated the 15
`ui.plugins.descriptions` keys into the seven supported target locales in
one pass. The translations were authored directly, without a translation API
or machine-translation service. This is a translation record, not an audit.

The English input and its context were frozen in the worktree based on desktop
commit `2a3c929f649816835e63d32fee676d65a37b255b`. All catalogue paths in the
table are relative to `src/i18n/catalogues/`.

| Path | SHA-256 | Git blob |
| --- | --- | --- |
| `en/ui.plugins.descriptions.json` | `00156c7b717b83c5fa925cdb56048a5d20ae514c182ac94159837abaf79556b1` | `4fe141d3f0c8e985f6c22c2fb9e9d0b97b86a351` |
| `en/ui.plugins.descriptions.context.json` | `37c70a03eb8b29e8571037cbbd129521ae48e066cdc83ca466b65ee0faff281a` | `edaf7d514c5b5fe7ecbaba70584f64d2802ba848` |
| `es/ui.plugins.descriptions.json` | `28e238cc782f740588a128a73a6d7d3f7d250b23feb9e601b63ca0c6319d2f07` | `88ef9bb3f4aa9e331b0f2cecfc560dcfb1cb7864` |
| `fr/ui.plugins.descriptions.json` | `555f903d55d51d5dc3f3c894a33f7ba20723d0f8e490a0f7d7d2d8c0d1e5e612` | `9d98761e39711329eb382ae60d46eb7a0b0b7e23` |
| `hi/ui.plugins.descriptions.json` | `ed2383c79100c9b62c073f9e9c888ff6bd1e88c00f7eaba792398aea47b2bb0d` | `95aac71928fa91e8c7adb53f1dc8701383de2ce9` |
| `ru/ui.plugins.descriptions.json` | `beeee047f06a249798b1c01970f08012690d444ca1986308c60f3f110e772b77` | `223cb60e68f9fe3221a9a6543737901c5d5614f1` |
| `ur/ui.plugins.descriptions.json` | `f639bb2a85ba0b8769094877e889d4a7b78f67954cb3b968148fbbfc4dedbdd1` | `d2b622a722a6afaf7132d60bedd9bc21eef38031` |
| `vi/ui.plugins.descriptions.json` | `b094cb8f2097eb57d40a0dcec5d047c78150553ee4e42278c907bd20a56923d2` | `f6511b0316d4585879e26a344de2febe3a540c88` |
| `zh-CN/ui.plugins.descriptions.json` | `fb2f9e49bae7444ce1cdd2d3bd835a4438409b64c0230f8648089802ec1994cd` | `aa43237c6ccbc6d667cd6b1ad7357a2927b9ea1f` |

The glossary and each locale style guide came from core `local-operator`
commit `b42471d3935cb7e95d64428af27c32626665f4c0`, with those paths clean:
`i18n/glossary.md` and `i18n/style-guides/{es,fr,hi,ru,ur,vi,zh-CN}.md`.
Kept-English forge terminology follows the existing desktop code-review copy
where applicable. The six documentation-only rows describe the linked material,
not in-app activation; native Gmail and Outlook copy is outside this namespace.

Author-side checks confirmed exact key and brand-token parity and that all 120
source and target messages parse as ICU literals. In the eight clauses starting
with a Latin brand, the surrounding prose is LTR. All 15 Urdu messages start
with Urdu text so the summary's `dir="auto"` selects RTL; FriBidi confirmed
final punctuation and contiguous, correctly ordered Latin runs. There are no
manual bidi controls. Longest summaries measure 62/63/39/68/60/56/32 terminal
cells for es/fr/hi/ru/ur/vi/zh-CN respectively. The English context does not set
a hard width cap; these are text measurements, not native rendered-fit evidence.
