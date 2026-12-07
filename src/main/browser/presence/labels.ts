import { type MessageKey, currentLocale, translateRaw } from "../../../i18n";
import type { PresenceSegment } from "../actions/page-programs/presence";
import type { PresenceLabel, PresenceSnapshot } from "./state";

/**
 * The overlay's host-authored words, resolved in MAIN and handed to the page as
 * data.
 *
 * WHY HERE: the page program can import nothing and must never hold a catalogue,
 * and the interface language has one owner (the backend's `language` setting, as
 * the i18n core tracks it). So main renders each string for the current locale
 * on every push; a language change is picked up by the next one.
 *
 * `translateRaw`, not `t`: this text leaves the UI as data, and the bidi
 * isolates `t` wraps parameters in for RTL locales would travel into the page as
 * invisible characters. The page sets the label's direction itself.
 */

/** Stand-ins for the two values the PAGE fills in (the elapsed time ticks there,
 * once a second, without a round trip). Private-use code points, so they cannot
 * collide with a translation. */
const INTENT_SLOT = "\ue000";
const DURATION_SLOT = "\ue001";
const SLOTS = /([\ue000\ue001])/;

function segments(rendered: string): PresenceSegment[] {
	return rendered
		.split(SLOTS)
		.filter((part) => part !== "")
		.map((part) =>
			part === INTENT_SLOT
				? { v: "intent" as const }
				: part === DURATION_SLOT
					? { v: "duration" as const }
					: { t: part },
		);
}

function labelKey(label: PresenceLabel): MessageKey {
	return `ui.browser.presence.${label.key}`;
}

export interface PresenceTexts {
	locale: string;
	label: string;
	labelId: string;
	thinking: string;
	thinkingElapsed: PresenceSegment[];
	workingElapsed: PresenceSegment[];
	intentElapsed: PresenceSegment[];
}

export function presenceTexts(snapshot: PresenceSnapshot): PresenceTexts {
	const locale = currentLocale();
	const label = snapshot.label
		? translateRaw(
				labelKey(snapshot.label),
				snapshot.label.params ?? {},
				locale,
			)
		: "";
	const key = (name: MessageKey): MessageKey => name;
	return {
		locale,
		label,
		// The model's sentence is one "key" however it is worded: a new intent is
		// a new label and gets the swap, a ticking duration does not.
		labelId: snapshot.intent
			? `intent:${snapshot.intent}`
			: (snapshot.label?.key ?? ""),
		thinking: translateRaw(key("ui.browser.presence.thinking"), {}, locale),
		thinkingElapsed: segments(
			translateRaw(
				key("ui.browser.presence.thinking_elapsed"),
				{ duration: DURATION_SLOT },
				locale,
			),
		),
		workingElapsed: segments(
			translateRaw(
				key("ui.browser.presence.working_elapsed"),
				{ duration: DURATION_SLOT },
				locale,
			),
		),
		intentElapsed: segments(
			translateRaw(
				key("ui.browser.presence.intent_elapsed"),
				{ intent: INTENT_SLOT, duration: DURATION_SLOT },
				locale,
			),
		),
	};
}
