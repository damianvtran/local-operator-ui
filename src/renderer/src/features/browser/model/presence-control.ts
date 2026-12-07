import type { MessageKey } from "@shared/i18n";

/**
 * What the address row's presence control shows for each host state, as plain
 * data so the component, its stories and its test read one table.
 *
 * The host publishes two enums per agent-drivable tab (`chromeState().tabs[]
 * .presence`): what the agent is doing, coarsely, and who has control. This
 * maps them to the four rows of the design ruling (DESIGN-RULINGS 5.3).
 */

export type PresenceActivity = "acting" | "waiting" | "thinking" | "idle";
export type PresenceControl = "agent" | "user";

export interface TabPresenceView {
	activity: PresenceActivity;
	control: PresenceControl;
}

/** Every status string the control can show. All of them are laid out in one
 * grid cell, so the slot is as wide as the widest and a state change never
 * reflows the address field. */
export const PRESENCE_STATUS_KEYS = [
	"ui.browser.presence.bar.agent_working",
	"ui.browser.presence.bar.agent_waiting",
	"ui.browser.presence.bar.agent_idle",
	"ui.browser.presence.bar.you_have_control",
] as const satisfies readonly MessageKey[];

export type PresenceStatusKey = (typeof PRESENCE_STATUS_KEYS)[number];

export function presenceStatusKey(
	presence: TabPresenceView,
): PresenceStatusKey {
	if (presence.control === "user")
		return "ui.browser.presence.bar.you_have_control";
	if (presence.activity === "waiting")
		return "ui.browser.presence.bar.agent_waiting";
	// Idle is a state worth saying, and Take over stays available in it: pausing
	// BEFORE the agent's next action is the sign-in case.
	if (presence.activity === "idle") return "ui.browser.presence.bar.agent_idle";
	return "ui.browser.presence.bar.agent_working";
}

/**
 * How much of the control fits at a row width (DESIGN-RULINGS 5.4).
 *
 * THE ADDRESS FIELD COMES FIRST: the thresholds are set so the field keeps at
 * least 320 px whenever the status words show and at least 160 px whenever the
 * labelled button shows, in the LONGEST shipped locale. Measured in the built
 * app (design review round 1, D3): the row's fixed chrome is 212 px, the whole
 * control is 331.3 px in English and up to 396.6 px (ru), and the labelled
 * button alone is 118.3 px in English and up to 170.8 px (vi). So
 *
 *   full   >= 932  (932 - 212 - 396.6 = 323 px of field in ru)
 *   button >= 544  (544 - 212 - 170.8 = 161 px of field in vi)
 *
 * The first values, 720 and 420, were estimates from string lengths and
 * starved the field: at a 720 px row it had 176.7 px where one pixel narrower
 * it had 388.7, and at 420 it had 89.7 px, less than at 300. A new locale or a
 * longer string means re-measuring, not trusting these.
 *
 * 300 is the width at which Approvals already folds into the page menu.
 */
export type PresenceFold = "full" | "button" | "icon" | "menu";

export const PRESENCE_FOLD_FULL_PX = 932;
export const PRESENCE_FOLD_BUTTON_PX = 544;
export const PRESENCE_FOLD_ICON_PX = 300;

export function presenceFold(rowWidth: number): PresenceFold {
	// 0 is "not measured yet": render the full control rather than flashing the
	// folded one for a frame.
	if (!(rowWidth > 0) || rowWidth >= PRESENCE_FOLD_FULL_PX) return "full";
	if (rowWidth >= PRESENCE_FOLD_BUTTON_PX) return "button";
	if (rowWidth >= PRESENCE_FOLD_ICON_PX) return "icon";
	return "menu";
}

/** A status string is shown for at least this long before it is replaced: the
 * hold state can last well under a second, and a word that flickers past is
 * worse than one that arrives late. The same 400 ms grace `<IntentShimmer>`
 * uses. */
export const PRESENCE_STATUS_DWELL_MS = 400;
