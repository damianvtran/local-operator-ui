import { pressLandsOnOverlay } from "../keyboard-scopes";
import { modalIsOpen } from "./transcript-focus";

const DIGIT = /^\d$/;
const GROUP = "[data-inline-choices]";
const CHOICE = "[data-inline-digit]:enabled";
const SCROLLER = "[data-lo-canonical-transcript]";

export function choiceDigit(index: number) {
	return "1234567890"[index];
}

// A digit is a local shortcut, not a global hotkey. In particular, React portals
// can bubble through a transcript without belonging to its focus scope.
function ownsFocus(
	root: HTMLElement,
	focus: Element | null,
): focus is HTMLElement {
	return (
		focus instanceof HTMLElement &&
		focus.closest(SCROLLER) === root &&
		!focus.isContentEditable &&
		!pressLandsOnOverlay(focus) &&
		!focus.closest(
			'[inert], [hidden], [aria-hidden="true"], [contenteditable], textarea, select, input:not([type="radio"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"], [data-lo-question-dock], [data-lo-ask-bar], [data-lo-ask-surfaces], [data-inline-ask], [data-approval-escape], [data-lo-ask-pinned]',
		)
	);
}

function activeGroup(root: HTMLElement, hover: Element | null) {
	const focus = root.ownerDocument.activeElement;
	if (!ownsFocus(root, focus)) return null;
	const { top, bottom } = root.getBoundingClientRect();
	if (bottom <= top) return null;
	const center = (top + bottom) / 2;
	let nearest: HTMLElement | null = null;
	let distance = Number.POSITIVE_INFINITY;
	for (const group of root.querySelectorAll<HTMLElement>(GROUP)) {
		if (
			group.closest(SCROLLER) !== root ||
			group.closest('[hidden], [inert], [aria-hidden="true"]') ||
			!group.querySelector(CHOICE)
		)
			continue;
		const rect = group.getBoundingClientRect();
		if (rect.bottom <= top || rect.top >= bottom || !rect.height) continue;
		if (group.contains(focus) && focus.matches(`${CHOICE}:focus-visible`)) {
			// A wrapped group may straddle the viewport while the focused row
			// has already left it. A radio's visible surface is its label.
			const control = (focus.closest("label") ?? focus).getBoundingClientRect();
			if (control.bottom > top && control.top < bottom) return group;
		}
		const score =
			group === hover ? -1 : Math.abs((rect.top + rect.bottom) / 2 - center);
		if (score < distance) {
			nearest = group;
			distance = score;
		}
	}
	return nearest;
}

// The transcript can be very long. Move the one marker and its accessible
// shortcuts locally; pointer/scroll activity must never invalidate a React row.
function mark(group: HTMLElement | null, active: boolean) {
	if (!group) return;
	group.toggleAttribute("data-inline-active", active);
	for (const choice of group.querySelectorAll<HTMLElement>(
		"[data-inline-digit]",
	)) {
		const digit = choice.dataset.inlineDigit;
		if (active && digit && choice.matches(CHOICE)) {
			choice.setAttribute("aria-keyshortcuts", digit);
		} else choice.removeAttribute("aria-keyshortcuts");
	}
}

export function bindInlineReplyFocus(root: HTMLElement) {
	let hover: Element | null = null;
	let active: HTMLElement | null = null;
	let frame = 0;
	const refresh = () => {
		const next = activeGroup(root, hover);
		if (next !== active) {
			mark(active, false);
			mark(next, true);
			active = next;
		}
		return next;
	};
	const schedule = () => {
		if (frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			refresh();
		});
	};
	const reset = () => {
		hover = null;
		schedule();
	};
	const move = (event: PointerEvent) => {
		if (event.pointerType === "touch" || !(event.target instanceof Element))
			return;
		const group = event.target.closest(GROUP);
		if (group === hover) return;
		hover = group;
		schedule();
	};
	const keydown = (event: KeyboardEvent) => {
		if (
			event.defaultPrevented ||
			event.isComposing ||
			event.keyCode === 229 ||
			event.repeat ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			!DIGIT.test(event.key) ||
			event.target !== root.ownerDocument.activeElement ||
			modalIsOpen(root.ownerDocument)
		)
			return;
		// Recheck geometry synchronously: a scroll or virtual remount may have
		// moved the marker since the last animation frame. Use the real control's
		// click path, including native radio behavior and composer admission.
		const target = refresh()?.querySelector<HTMLElement>(
			`[data-inline-digit="${event.key}"]:enabled`,
		);
		if (!target) return;
		event.preventDefault();
		target.click();
	};
	root.addEventListener("focusin", schedule);
	root.addEventListener("focusout", reset);
	root.addEventListener("pointermove", move);
	root.addEventListener("pointerleave", reset);
	root.addEventListener("scroll", reset);
	root.addEventListener("keydown", keydown);
	// A virtual row or disabled group can change in place at equal height.
	const mutations = new MutationObserver((changes) => {
		if (
			root.contains(root.ownerDocument.activeElement) &&
			(!active?.isConnected ||
				changes.some((change) => change.type === "attributes"))
		)
			schedule();
	});
	mutations.observe(root, {
		subtree: true,
		childList: true,
		attributeFilter: ["data-inline-choices", "data-inline-digit"],
	});
	const resize = new ResizeObserver(schedule);
	resize.observe(root);
	const content = root.querySelector("[data-lo-transcript-content]");
	if (content) resize.observe(content);
	schedule();
	return () => {
		root.removeEventListener("focusin", schedule);
		root.removeEventListener("focusout", reset);
		root.removeEventListener("pointermove", move);
		root.removeEventListener("pointerleave", reset);
		root.removeEventListener("scroll", reset);
		root.removeEventListener("keydown", keydown);
		mutations.disconnect();
		resize.disconnect();
		cancelAnimationFrame(frame);
		mark(active, false);
	};
}
