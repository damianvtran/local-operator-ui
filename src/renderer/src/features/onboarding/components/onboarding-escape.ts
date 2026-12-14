/**
 * Escape-key guard for the full-window onboarding stage (`OnboardingStage`).
 *
 * Mirrors `settings-escape.ts` so pressing Escape closes nearer controls first
 * (an open provider panel, an active OAuth sign-in well, a text field, an open
 * select/combobox, or a nested overlay) and never accidentally dismisses setup
 * during the intro, handoff, or an in-flight Continue/Meet Aida request.
 */

import {
	type EscapeLike,
	SETTINGS_ESCAPE_OWNER_ATTR,
	isBareEscape,
} from "@features/settings/settings-escape";
import type { StagePhase } from "./onboarding-intro";

const ONBOARDING_STAGE_SELECTOR = "[data-lo-onboarding-stage]";
const ESCAPE_OWNER_SELECTOR = `[${SETTINGS_ESCAPE_OWNER_ATTR}]`;
const EDITABLE_SELECTOR =
	'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
const OWNER_LAYER_SELECTOR =
	'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const TEXT_INPUT_TYPES = new Set([
	"",
	"text",
	"search",
	"email",
	"url",
	"tel",
	"password",
	"number",
]);

function isTextEntry(element: Element): boolean {
	const tag = element.tagName.toLowerCase();
	if (tag === "textarea" || tag === "select") return true;
	if (element.hasAttribute("contenteditable")) return true;
	if (tag !== "input") return false;
	const type = (element.getAttribute("type") ?? "").toLowerCase();
	return TEXT_INPUT_TYPES.has(type);
}

function closest(target: EventTarget | null, selector: string): Element | null {
	const element = target as Element | null;
	return typeof element?.closest === "function"
		? element.closest(selector)
		: null;
}

function hasVisibleEscapeOwner(root: Element): boolean {
	for (const owner of root.querySelectorAll(ESCAPE_OWNER_SELECTOR)) {
		if (owner.closest("[hidden]") === null) return true;
	}
	return false;
}

/**
 * True when Escape must NOT dismiss the onboarding stage because the intro,
 * handoff, an in-flight action, or a nearer interactive owner claims the key.
 */
export function onboardingEscapeIsClaimed(input: {
	event: EscapeLike & { target: EventTarget | null };
	phase: StagePhase;
	busy?: boolean;
	stage?: Element | null;
}): boolean {
	if (input.phase === "intro" || input.phase === "handoff") return true;
	if (input.busy === true) return true;
	if (!isBareEscape(input.event)) return true;

	const target = input.event.target;
	const editable = closest(target, EDITABLE_SELECTOR);
	if (editable !== null && isTextEntry(editable)) {
		if (editable.getAttribute("role") !== "combobox") return true;
	}
	const combobox = closest(target, '[role="combobox"]');
	if (combobox?.getAttribute("aria-expanded") === "true") return true;
	if (closest(target, ESCAPE_OWNER_SELECTOR) !== null) return true;

	const root = input.stage ?? closest(target, ONBOARDING_STAGE_SELECTOR);
	if (root && hasVisibleEscapeOwner(root)) return true;

	const layer = closest(target, OWNER_LAYER_SELECTOR);
	return layer !== null && !layer.matches(ONBOARDING_STAGE_SELECTOR);
}
