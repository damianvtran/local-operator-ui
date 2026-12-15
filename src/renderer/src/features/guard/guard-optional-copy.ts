/**
 * These are two independent, reviewed disclosures, not new entries in the
 * base scope list. Only a v2 card whose exact route parsed can reach this copy.
 */
import { currentLocale, t } from "@shared/i18n";
import { resolveCatalogueLocale } from "../../../../i18n/catalogue-locale";
import { bundledCatalogues } from "../../../../i18n/keys.gen";
import type { GuardOptionalItem } from "../../../../shared/guard-consent";
import { ORG_MARK } from "./guard-org-mark";

const ENGLISH = /^en(?:$|[-_])/i;

const SAFETY = {
	title: "ui.guard.optional_safety_title",
	summary: "ui.guard.optional_safety_summary",
	details: "ui.guard.optional_safety_details",
	yesLabel: "ui.guard.optional_safety_accept",
	noLabel: "ui.guard.optional_safety_decline",
	saved: "ui.guard.optional_safety_saved",
	skipped: "ui.guard.optional_safety_skipped",
} as const;
const AI = {
	title: "ui.guard.optional_ai_title",
	summary: "ui.guard.optional_ai_summary",
	details: "ui.guard.optional_ai_details",
	yesLabel: "ui.guard.optional_ai_accept",
	noLabel: "ui.guard.optional_ai_decline",
	saved: "ui.guard.optional_ai_saved",
	skipped: "ui.guard.optional_ai_skipped",
} as const;

// These are immutable identifiers, not provider text from the wire. ICU isolates
// Latin arguments (including the version and FP8) in a right-to-left sentence.
const ROUTE = {
	model: "DeepSeek V4.1 Flash 1214",
	gateway: "OpenRouter",
	provider: "InferenceNet",
	precision: "FP8",
};

export function optionalGuardCopy(item: GuardOptionalItem) {
	const locale = currentLocale();
	const catalogue = resolveCatalogueLocale(locale);
	const bundle = bundledCatalogues[catalogue];
	const keys = item === "advisory_processor" ? AI : SAFETY;
	// Normal per-key English fallback is not consent evidence. Never show an
	// optional action in lieu of the approved translation, even for a single
	// missing caveat behind a collapsed disclosure.
	if (
		(catalogue === "en" && !ENGLISH.test(locale)) ||
		![
			...Object.values(keys),
			"ui.guard.optional_context",
			"ui.guard.optional_details",
			"ui.guard.optional_stop_title",
			"ui.guard.optional_stop",
			"ui.guard.button_decide_later",
		].every((key) => bundle?.[key]?.trim())
	)
		return null;
	const copy = {
		title: t(keys.title),
		reasonLine: t("ui.guard.optional_context", { org: ORG_MARK }),
		summary:
			item === "advisory_processor" ? t(AI.summary, ROUTE) : t(SAFETY.summary),
		detailsLabel: t("ui.guard.optional_details"),
		details: t(keys.details),
		stopLabel: t("ui.guard.optional_stop_title"),
		stop: t("ui.guard.optional_stop"),
		noLabel: t(keys.noLabel),
		yesLabel: t(keys.yesLabel),
		saved: t(keys.saved),
		skipped: t(keys.skipped),
	};
	// Formatting can fail even when the key exists. In particular, do not let
	// a missing workspace or recipient survive as a generic-looking question.
	if (
		Object.values(copy).some(
			(value) => !value.trim() || value.startsWith("ui.guard."),
		) ||
		!copy.reasonLine.includes(ORG_MARK) ||
		(item === "advisory_processor" &&
			!Object.values(ROUTE).every((name) => copy.summary.includes(name)))
	)
		return null;
	return { ...copy, optional: item, locale };
}
