/**
 * Consolidated pure read model and keyboard arbitration for pending approval
 * cards (`QuestionDock`).
 *
 * DOM-free at import time so unit suites can test every approval family
 * (ordinary tools, profile proposals, bridge-latched gates, person-only gates,
 * plain-text gates), queue cursor stability, and external keyboard routing
 * without mounting React.
 */

import type { PendingDesktopGate } from "../../../../shared/desktop-session-contract";
import { COMPOSER_ASK_DIGIT_HOLD_ATTR } from "./ask-digit-hold";
import { modalIsOpen } from "./canonical/transcript-focus";
import { pressLandsOnOverlay } from "./keyboard-scopes";
import {
	type ProfileProposalCard,
	parseProfileProposalCard,
} from "./profile-proposal-ask";

export { COMPOSER_ASK_DIGIT_HOLD_ATTR };

/**
 * Fallback set of inherently person-only approval titles for older cores that
 * predate `PendingDesktopGate.person_only`. These actions never auto-approve
 * under session/global Auto mode, so the card suppresses policy-escape controls
 * and bridge-latched auto notes.
 */
export const LEGACY_PERSON_ONLY_GATES = new Set<string>([
	"account profile save",
	"community post",
	"credential delete",
	"google workspace data access",
	"guard consent",
	"vault share",
	"plugin outbound send confirmation",
]);

/**
 * Fallback set of approval titles whose `detail` is literal plain text on older
 * cores that predate `PendingDesktopGate.plain_text_detail`. Rendering them as
 * Markdown could reinterpret underscores, brackets, or identifiers.
 */
export const LEGACY_PLAIN_TEXT_GATES = new Set<string>([
	"credential delete",
	"vault share",
	"community post",
	"google workspace data access",
	"plugin outbound send confirmation",
	"music reference upload",
]);

/**
 * Whether an approval gate is latched by Team Bridge taint (`bridge_latched`
 * or `approval_suspended: "bridge"`). Absent or false reads as unlatched.
 */
export const approvalGateIsBridgeLatched = (gate: {
	bridge_latched?: boolean;
	approval_suspended?: string;
}): boolean =>
	gate.bridge_latched === true || gate.approval_suspended === "bridge";

/** Whether an approval gate is inherently person-only (wire flag or legacy title). */
export const isPersonOnlyApprovalGate = (
	gate: Pick<PendingDesktopGate, "kind" | "title" | "person_only">,
): boolean =>
	gate.kind === "approval" &&
	(gate.person_only === true || LEGACY_PERSON_ONLY_GATES.has(gate.title));

/** Whether an approval gate's detail must render as literal plain text. */
export const isPlainTextApprovalGate = (
	gate: Pick<PendingDesktopGate, "kind" | "title" | "plain_text_detail">,
): boolean =>
	gate.kind === "approval" &&
	(gate.plain_text_detail === true || LEGACY_PLAIN_TEXT_GATES.has(gate.title));

/**
 * Lift the Team Bridge warning notice out of `detail` when present so the card
 * renders it in its own warning slot and structured cards (such as profile
 * proposals) still parse line 1 cleanly.
 *
 * - Newer cores stamp `gate.bridge_notice`: strip that exact prefix line when
 *   `detail` starts with it.
 * - Older cores omit `bridge_notice` and prepend the notice as line 0 of
 *   `detail`: for `account profile save`, split line 0 only when the full
 *   `detail` does not parse as a proposal card while the remaining lines do,
 *   keeping multiline tool descriptions safe from mis-splitting.
 */
export function splitApprovalBridgeNotice(
	gate: Pick<
		PendingDesktopGate,
		| "title"
		| "detail"
		| "bridge_notice"
		| "bridge_latched"
		| "approval_suspended"
	>,
): { bridgeNotice: string | null; detailBody: string } {
	const detail = gate.detail ?? "";
	if (typeof gate.bridge_notice === "string" && gate.bridge_notice.length > 0) {
		if (detail.startsWith(`${gate.bridge_notice}\n`)) {
			return {
				bridgeNotice: gate.bridge_notice,
				detailBody: detail.slice(gate.bridge_notice.length + 1),
			};
		}
		if (detail === gate.bridge_notice) {
			return { bridgeNotice: gate.bridge_notice, detailBody: "" };
		}
		return { bridgeNotice: gate.bridge_notice, detailBody: detail };
	}
	if (approvalGateIsBridgeLatched(gate)) {
		const nl = detail.indexOf("\n");
		if (nl > 0) {
			const firstLine = detail.slice(0, nl);
			const rest = detail.slice(nl + 1);
			if (
				gate.title === "account profile save" &&
				!parseProfileProposalCard(detail) &&
				parseProfileProposalCard(rest)
			) {
				return { bridgeNotice: firstLine, detailBody: rest };
			}
		}
	}
	return { bridgeNotice: null, detailBody: detail };
}

export type ApprovalCardView = {
	isApproval: boolean;
	personOnly: boolean;
	latched: boolean;
	plainText: boolean;
	bridgeNotice: string | null;
	proposal: ProfileProposalCard | null;
	/** Ask title rendered separately above `detail` on legacy blocking ask cards. */
	askTitle: string | null;
	/** Pinned headline (proposal line 1 verbatim, approval title, or null for legacy ask). */
	headline: string | null;
	/** Scrollable body content (plain text or Markdown depending on `plainText`). */
	body: string;
	/** Show policy-escape region (`ApprovalEscape` or `ApprovalLatchedNote`). False for person-only gates. */
	showPolicyEscape: boolean;
	/** Show `ApprovalLatchedNote` inside the policy-escape region when latched. */
	showBridgeLatchedNote: boolean;
	/** Single-line preview clamped to 96 characters for the collapsed approval strip. */
	minimizedPreview: string;
};

const MINIMIZED_PREVIEW_MAX = 96;

function clampSingleLine(text: string): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= MINIMIZED_PREVIEW_MAX) return single;
	return `${single.slice(0, MINIMIZED_PREVIEW_MAX - 1)}…`;
}

/**
 * Derive one consolidated render model for any blocking gate (all approval
 * families plus legacy blocking asks).
 */
export function approvalCardView(gate: PendingDesktopGate): ApprovalCardView {
	const isApproval = gate.kind === "approval";
	const personOnly = isPersonOnlyApprovalGate(gate);
	const latched = isApproval && approvalGateIsBridgeLatched(gate);
	const plainText = isPlainTextApprovalGate(gate);
	const { bridgeNotice, detailBody } = isApproval
		? splitApprovalBridgeNotice(gate)
		: { bridgeNotice: null, detailBody: gate.detail };

	const fromDetail = plainText ? null : parseProfileProposalCard(detailBody);
	const proposal =
		fromDetail ?? (plainText ? null : parseProfileProposalCard(gate.title));
	const proposalRest = proposal
		? proposal.body.split("\n").slice(1).join("\n").trim()
		: "";
	const headline = proposal
		? (proposal.body.split("\n")[0] ?? "")
		: isApproval
			? gate.title
			: null;
	const askTitle =
		gate.kind === "ask" && !proposal && detailBody ? gate.title : null;
	const body = proposal
		? [
				fromDetail && gate.kind === "ask" ? gate.title : "",
				proposalRest,
				fromDetail ? "" : detailBody,
			]
				.filter(Boolean)
				.join("\n\n")
		: isApproval || detailBody
			? detailBody
			: gate.title;

	const showPolicyEscape = isApproval && !personOnly;
	const showBridgeLatchedNote = showPolicyEscape && latched;
	const minimizedPreview = clampSingleLine(
		headline || body || gate.title || "",
	);

	return {
		isApproval,
		personOnly,
		latched,
		plainText,
		bridgeNotice,
		proposal,
		askTitle,
		headline,
		body,
		showPolicyEscape,
		showBridgeLatchedNote,
		minimizedPreview,
	};
}

export type ApprovalCursor = {
	index: number;
	requestId: string | null;
};

/**
 * Pin the reader's current approval card by `request_id` across queue refreshes
 * so an earlier approval settling elsewhere does not jump the card under their
 * eyes; when the pinned `request_id` disappears, clamp `index` cleanly into
 * `[0, gates.length - 1]`.
 */
export function resolveApprovalIndex(
	gates: readonly Pick<PendingDesktopGate, "request_id">[],
	cursor: ApprovalCursor,
): number {
	if (gates.length === 0) return 0;
	if (cursor.requestId !== null) {
		const pinned = gates.findIndex(
			(gate) => gate.request_id === cursor.requestId,
		);
		if (pinned >= 0) return pinned;
	}
	return Math.max(0, Math.min(cursor.index, gates.length - 1));
}

/* -------------------------------------------------------------------------- */
/* Shared external-key scope helpers (shared with `ask-bar-model.ts`)         */
/* -------------------------------------------------------------------------- */

const EDITABLE_ROLE_SELECTOR =
	'[role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';
const EDITABLE_ROLES = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"spinbutton",
]);

export const OTHER_ASK_SURFACE_SELECTOR =
	"[data-lo-ask-bar], [data-lo-question-dock], [data-ask-drawer]";
export const RIGHT_SLOT_PANE_SELECTOR =
	'[data-side-session], [data-canvas-shortcuts], [data-ask-drawer], [data-tour-tag="canvas-dock"]';

/**
 * Whether a keyboard event's target is an editable form control, rich editor,
 * ARIA editable widget, or embedded frame where card navigation/selection
 * shortcuts (`1-9`, arrows, `Enter`) must stand down so typing is never hijacked.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
	if (!target || typeof target !== "object") return false;
	const el = target as {
		tagName?: string;
		isContentEditable?: boolean;
		getAttribute?: (name: string) => string | null;
		closest?: (selector: string) => Element | null;
	};
	const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
	if (
		tag === "INPUT" ||
		tag === "TEXTAREA" ||
		tag === "SELECT" ||
		tag === "IFRAME" ||
		tag === "WEBVIEW"
	) {
		return true;
	}
	if (el.isContentEditable === true) return true;
	const ce = el.getAttribute?.("contenteditable")?.toLowerCase();
	if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
	const role = el.getAttribute?.("role")?.toLowerCase();
	if (role && EDITABLE_ROLES.has(role)) return true;
	if (typeof el.closest === "function") {
		// Check the nearest `[contenteditable]` ancestor rather than skipping over
		// an inner `contenteditable="false"` island inside an editable host.
		const nearestEditable = el.closest("[contenteditable]");
		if (nearestEditable) {
			const hostCe = nearestEditable
				.getAttribute("contenteditable")
				?.toLowerCase();
			if (hostCe !== "false") return true;
		}
		if (el.closest(EDITABLE_ROLE_SELECTOR) !== null) return true;
	}
	return false;
}

export type ExternalDigitKeyEvent = Pick<
	KeyboardEvent,
	| "key"
	| "defaultPrevented"
	| "isComposing"
	| "keyCode"
	| "metaKey"
	| "ctrlKey"
	| "altKey"
	| "shiftKey"
	| "repeat"
	| "target"
>;

export function resolveExternalKeyTarget(
	event: Pick<ExternalDigitKeyEvent, "target">,
	ownerDoc: Document,
): Element | null {
	const rawTarget = event.target;
	return rawTarget !== null &&
		typeof rawTarget === "object" &&
		typeof (rawTarget as { closest?: unknown }).closest === "function"
		? (rawTarget as Element)
		: ownerDoc.activeElement;
}

export function isOverlayBlockingExternalKey(
	ownerDoc: Document,
	target: Element | null,
): boolean {
	return Boolean(
		modalIsOpen(ownerDoc) ||
			ownerDoc.querySelector("[data-command-palette]") !== null ||
			ownerDoc.querySelector('[role="menu"][data-state="open"]') !== null ||
			pressLandsOnOverlay(target) ||
			target?.closest("[data-radix-popper-content-wrapper]"),
	);
}

/**
 * Multi-pane isolation: side-conversation cards respond only to events inside
 * their own `[data-side-session]` pane or their paired composer; primary chat
 * cards stay out of right-slot panes.
 */
export function targetInSamePaneScope(
	root: HTMLElement,
	target: Element | null,
	pairedComposer: HTMLTextAreaElement | null,
): boolean {
	const sidePane = root.closest("[data-side-session]");
	if (sidePane !== null) {
		return (
			target !== null &&
			(sidePane.contains(target) ||
				(pairedComposer !== null && target === pairedComposer))
		);
	}
	return !target?.closest(RIGHT_SLOT_PANE_SELECTOR);
}

/**
 * On an editable target, external card shortcuts may fire ONLY when the target
 * is this pane's strictly empty paired composer with no active composition hold
 * (`COMPOSER_ASK_DIGIT_HOLD_ATTR`) and no expanded completion popup.
 */
export function editableTargetAllowsExternalShortcut(
	target: Element | null,
	pairedComposer: HTMLTextAreaElement | null,
): boolean {
	if (pairedComposer === null || target !== pairedComposer) return false;
	if (pairedComposer.value.length > 0) return false;
	if (pairedComposer.hasAttribute(COMPOSER_ASK_DIGIT_HOLD_ATTR)) return false;
	if (pairedComposer.getAttribute("aria-expanded") === "true") return false;
	return true;
}

/**
 * Whether an expanded, visible blocking `QuestionDock` exists in the same pane
 * scope as `root`. Used by `askBarClaimsExternalDigitKey` so a blocking
 * approval/gate card takes precedence over non-blocking `AskBar` even while the
 * dock's options are momentarily disabled (sending, post-2xx/pre-SSE settle wait,
 * held refusal, or secret gate). Minimizing the dock switches its attribute to
 * `"collapsed"` so `AskBar` reclaims external digits, and presses inside
 * `AskBar` itself continue to work via React `onKeyDown`.
 */
export function hasLiveExpandedQuestionDockInPane(
	root: HTMLElement,
	ownerDoc: Document,
): boolean {
	const sidePane = root.closest("[data-side-session]");
	const scope: ParentNode = sidePane ?? ownerDoc;
	if (typeof scope.querySelectorAll !== "function") return false;
	const docks = scope.querySelectorAll<HTMLElement>(
		'[data-lo-question-dock="expanded"]',
	);
	for (const dock of docks) {
		if (sidePane === null && dock.closest(RIGHT_SLOT_PANE_SELECTOR) !== null) {
			continue;
		}
		if (dock.closest('[hidden], [inert], [aria-hidden="true"]') !== null) {
			continue;
		}
		return true;
	}
	return false;
}

export type ApprovalCardExternalKeyInput = {
	event: ExternalDigitKeyEvent;
	root: HTMLElement | null;
	pairedComposer: HTMLTextAreaElement | null;
	doc?: Document;
	optionCount: number;
	isPaging: boolean;
};

const APPROVAL_OPTION_DIGIT = /^[1-9]$/;

/**
 * Pure predicate deciding whether a window-level bubble-phase `keydown` event
 * should be claimed by an expanded `QuestionDock` approval/gate card (`root`).
 *
 * - Claims bare `"1"`..`String(Math.min(optionCount, 9))` (for approvals: `"1"`
 *   and `"2"` only) and, when `isPaging` (`N > 1 && !sending`), `"ArrowLeft"` and
 *   `"ArrowRight"`.
 * - Rejects `defaultPrevented`, IME composition, modifiers, and `event.repeat`
 *   (holding `1` must never cascade through queued approvals).
 * - Rejects disconnected/collapsed/hidden/inert docks, open overlays/modals/
 *   menus/poppers, events inside this card (owned by React `onKeyDown`) or any
 *   other ask/dock/drawer surface, and events from another pane.
 * - On editable targets, claims only on the strictly empty paired composer with
 *   no hold attribute and no expanded popup; on non-editable targets, claims
 *   even if the unfocused paired composer holds a draft.
 */
export function approvalCardClaimsExternalKey({
	event,
	root,
	pairedComposer,
	doc,
	optionCount,
	isPaging,
}: ApprovalCardExternalKeyInput): boolean {
	if (
		event.defaultPrevented ||
		event.isComposing ||
		event.keyCode === 229 ||
		event.metaKey ||
		event.ctrlKey ||
		event.altKey ||
		event.shiftKey ||
		event.repeat
	) {
		return false;
	}

	const maxDigit = Math.min(optionCount, 9);
	const isClaimedDigit =
		maxDigit > 0 &&
		APPROVAL_OPTION_DIGIT.test(event.key) &&
		Number(event.key) <= maxDigit;
	const isClaimedPage =
		isPaging && (event.key === "ArrowLeft" || event.key === "ArrowRight");
	if (!isClaimedDigit && !isClaimedPage) return false;

	if (
		!root ||
		!root.isConnected ||
		root.getAttribute("data-lo-question-dock") !== "expanded" ||
		root.closest('[hidden], [inert], [aria-hidden="true"]') !== null
	) {
		return false;
	}

	const ownerDoc = doc ?? root.ownerDocument;
	if (!ownerDoc) return false;

	const target = resolveExternalKeyTarget(event, ownerDoc);
	if (isOverlayBlockingExternalKey(ownerDoc, target)) return false;

	// Presses inside this card are owned exclusively by its React `onKeyDown`.
	if (target?.closest("[data-lo-question-dock]") === root) return false;
	if (target?.closest(OTHER_ASK_SURFACE_SELECTOR)) return false;

	if (!targetInSamePaneScope(root, target, pairedComposer)) return false;

	if (isEditableEventTarget(target)) {
		return editableTargetAllowsExternalShortcut(target, pairedComposer);
	}

	return true;
}
