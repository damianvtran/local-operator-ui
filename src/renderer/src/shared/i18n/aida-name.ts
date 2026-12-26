/**
 * Display-only native-script default persona name for `ar`/`ko`/`uk`.
 *
 * WHY THIS EXISTS (operator decision 2026-12-25). The packaged persona name
 * `Aida` is transliterated into native script in Arabic, Korean and Ukrainian
 * UI copy (`LOCALIZED_AIDA_DEFAULT_NAMES`); `pt` (native Infopédia audit) and
 * every Latin-script locale keep Latin `Aida`.
 *
 * DISPLAY ONLY — NEVER IDENTITY. Stored `aida.name`, `aida.status` identity
 * fields, session lookup/matching, `control(...)` args and route paths keep
 * reading the raw `name`. Pass this helper ONLY where a display string or a
 * `t()` `{name}` parameter is built. A user-customized name (`"Sarah"`,
 * `"민수"`, `"Aida Chen"`) always passes through unchanged.
 *
 * LOCALE SOURCE MIRRORS `t()`. When `locale` is omitted (or null/blank), the
 * helper reads `currentLocale()` — the exact store `t()` renders from — and
 * canonicalises through `resolveCatalogueLocale`, the exact catalogue tag
 * `t()` looks up (so a device tag like `ar-SA` or `uk-UA` before the backend
 * answers localizes `{name}` in step with the catalogue sentence). Hooks and
 * components that need to re-render on a live locale switch subscribe via
 * `useI18nLocale()` and pass its value (or render from `currentLocale()`).
 */

import { resolveCatalogueLocale } from "../../../../i18n/catalogue-locale";
import { currentLocale } from "../../../../i18n/locale";

export const LOCALIZED_AIDA_DEFAULT_NAMES: Readonly<Record<string, string>> = {
	ar: "آيدا",
	ko: "아이다",
	uk: "Аїда",
};

const DEFAULT_AIDA_NAME = "Aida";
const WHITESPACE_RUN = /\s+/g;

export function localizeAidaDefaultName(
	name: string | null | undefined,
	locale?: string | null,
): string {
	const raw = typeof name === "string" ? name : "";
	const normalized = raw.trim().replace(WHITESPACE_RUN, " ");
	if (normalized !== "" && normalized !== DEFAULT_AIDA_NAME) {
		return raw;
	}
	const tag = locale == null || locale.trim() === "" ? currentLocale() : locale;
	const base = resolveCatalogueLocale(tag).split("-")[0]?.toLowerCase() ?? "en";
	return LOCALIZED_AIDA_DEFAULT_NAMES[base] ?? DEFAULT_AIDA_NAME;
}
