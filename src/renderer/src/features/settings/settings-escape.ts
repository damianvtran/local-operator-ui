/**
 * Escape closes the Settings dialog, but only when nothing nearer owns the press.
 *
 * WHY "NEARER THING WINS" IS THE WHOLE FEATURE. Settings is a surface full of
 * controls, and several of them answer Escape already: a combobox dismisses
 * its list, an input keeps the key, a shortcut recorder cancels its capture,
 * an inline confirm backs out of its question, an open provider panel
 * collapses. Closing the whole dialog on the SAME press would take the reader
 * out of Settings when they meant the nearer thing.
 *
 * WHY THIS IS A DOM PREDICATE, NOT A `defaultPrevented` CHECK. When Settings was
 * a route, a bubble-phase document listener read the press LAST and stood aside
 * whenever an owner had already called `preventDefault`. Inside a Radix dialog
 * the order inverts: Radix's Escape listener runs in the document CAPTURE
 * phase, before any field or recorder has seen the press, and calls
 * `onEscapeKeyDown` first. So nothing has claimed the press yet when we have to
 * decide, and the decision is made from where the press landed and what is
 * open in the dialog instead. `SettingsDialog` calls this from
 * `onEscapeKeyDown` and `preventDefault`s the dismissal when it returns true;
 * the owner's own (bubble-phase) handler then runs as it always did.
 *
 * HOW EACH OWNER IS RECOGNISED:
 *
 *  - `[data-shortcut-recorder]`: a recorder cancels its capture on Escape.
 *  - the settings search widget, tested BEFORE the generic text rule: while it
 *    has text or an open list it clears first; empty and closed, the press is
 *    the dialog's (so the keyboard road never dead-ends in the field).
 *  - a text entry (`input`/`textarea`/`select`/`contenteditable`): Escape means
 *    "undo what I am doing here" while a caret is in one. Not sliders, radios
 *    or checkboxes, which have no Escape behaviour of their own.
 *  - `[role="combobox"]` while `aria-expanded="true"`: an OPEN list owns the
 *    key; a closed one does not (after dismissing a select the trigger keeps
 *    focus, and an unconditional claim left the next Escape dead).
 *  - `[data-settings-escape-owner]`, for non-input owners (inline confirms, the
 *    provider grid's open panel, a playing sound preview). Matched on the
 *    press's target AND anywhere visible in the dialog, because some of those
 *    owners listen on the document and focus need not be inside them.
 *  - an overlay (`dialog`/`alertdialog`/`menu`/`listbox`) OTHER than the
 *    settings dialog itself. Every press inside Settings is inside a
 *    `role="dialog"` now, so treating any dialog as an owner (the route-era
 *    rule) would mean Escape never closes Settings.
 *  - any modifier: Shift/Ctrl/Alt/Cmd+Escape is a chord, not "close".
 *
 * Nested Radix layers (menus, selects, popovers, a confirm dialog) need no rule:
 * Radix only hands Escape to the highest layer, so the press never reaches the
 * settings dialog while one is open.
 */

/** The marker on the settings dialog's content element. */
export const SETTINGS_DIALOG_SELECTOR = "[data-settings-dialog]";

/** The opt-in marker for non-input Escape owners inside the dialog. */
export const SETTINGS_ESCAPE_OWNER_ATTR = "data-settings-escape-owner";
const ESCAPE_OWNER_SELECTOR = `[${SETTINGS_ESCAPE_OWNER_ATTR}]`;

/** Elements where Escape edits or dismisses rather than leaves. */
const EDITABLE_SELECTOR =
	'input, textarea, select, [contenteditable="true"], [contenteditable=""]';

/**
 * Input types that take a caret. A range, radio or checkbox is an `input` too,
 * but Escape means nothing to it, so it must not swallow the close.
 */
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

const RECORDER_SELECTOR = "[data-shortcut-recorder]";

const SETTINGS_SEARCH_SELECTOR = "[data-settings-search]";

const OWNER_LAYER_SELECTOR =
	'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

function closest(target: EventTarget | null, selector: string): Element | null {
	const element = target as Element | null;
	return typeof element?.closest === "function"
		? element.closest(selector)
		: null;
}

/** The search widget keeps Escape while it has text or an open result list. */
function settingsSearchOwnsEscape(root: Element): boolean {
	const combobox = root.querySelector('[role="combobox"]');
	if (combobox?.getAttribute("aria-expanded") === "true") return true;
	const field = root.querySelector("input");
	return (field as HTMLInputElement | null)?.value !== "";
}

/**
 * A marked owner that is actually on screen: inactive panels stay mounted
 * under `hidden`, and an owner left open in one of them must not hold the
 * close hostage on a panel the reader cannot see.
 */
function hasVisibleEscapeOwner(root: Element): boolean {
	for (const owner of root.querySelectorAll(ESCAPE_OWNER_SELECTOR)) {
		if (owner.closest("[hidden]") === null) return true;
	}
	return false;
}

export type EscapeLike = {
	key: string;
	ctrlKey?: boolean;
	metaKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
};

/** Escape with no modifier. A chord is never "close". */
export function isBareEscape(event: EscapeLike): boolean {
	if (event.key !== "Escape" && event.key !== "Esc") return false;
	return !(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey);
}

/**
 * True when something other than the dialog owns this Escape press, so the
 * dialog must stay open. `dialog` is the settings dialog's content element;
 * when omitted it is found from the press's target.
 */
export function settingsDialogEscapeIsClaimed(
	event: EscapeLike & { target: EventTarget | null },
	dialog?: Element | null,
): boolean {
	if (!isBareEscape(event)) return true;
	const target = event.target;
	if (closest(target, RECORDER_SELECTOR) !== null) return true;
	const search = closest(target, SETTINGS_SEARCH_SELECTOR);
	if (search !== null) return settingsSearchOwnsEscape(search);
	const editable = closest(target, EDITABLE_SELECTOR);
	if (editable !== null && isTextEntry(editable)) {
		// A combobox INPUT is handled by the expanded rule below: closed, the
		// press is the dialog's.
		if (editable.getAttribute("role") !== "combobox") return true;
	}
	const combobox = closest(target, '[role="combobox"]');
	if (combobox?.getAttribute("aria-expanded") === "true") return true;
	if (closest(target, ESCAPE_OWNER_SELECTOR) !== null) return true;
	const root = dialog ?? closest(target, SETTINGS_DIALOG_SELECTOR);
	if (root && hasVisibleEscapeOwner(root)) return true;
	const layer = closest(target, OWNER_LAYER_SELECTOR);
	return layer !== null && !layer.matches(SETTINGS_DIALOG_SELECTOR);
}

/**
 * True when a press landed on an overlay OTHER than the settings dialog (a
 * nested dialog, a menu, a listbox). The Cmd/Ctrl+F binding uses it: the
 * route-era `pressLandsOnOverlay` is true for every press inside the settings
 * dialog, which made the search shortcut dead once Settings became one.
 */
export function pressLandsOnForeignOverlay(
	target: EventTarget | null,
): boolean {
	const layer = closest(target, OWNER_LAYER_SELECTOR);
	return layer !== null && !layer.matches(SETTINGS_DIALOG_SELECTOR);
}
