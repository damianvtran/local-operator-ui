/**
 * Pending authentication requests: how a password manager's or the platform's
 * passkey prompt can appear in a tab an AGENT drives WITHOUT pausing the agent.
 *
 * WHY THIS FILE REPLACES `passkey-custody.ts` (operator reports 2026-11-11,
 * 2026-11-17 and the round-5 review). Two failures, in opposite directions:
 *
 *   1. The measured one. `notification.html` is 1Password's GENERIC
 *      notification host: it renders the PASSIVE inline autofill card ("Sign
 *      in" / other logins) on any login form as well as the real passkey
 *      prompt. Treating every admission as "a person is needed" put several
 *      agent tabs on login pages into a WAITING row with nobody asked
 *      anything, and a hold that refused every agent action.
 *   2. The correction of that failure overshot. Refusing every provider
 *      document in an agent tab stopped a REAL 1Password passkey sign-in from
 *      completing where it started and told the user to open a human-owned tab
 *      instead (review R5 BLOCKER).
 *
 * WHAT A TAB IS NOW. Never held. An agent-owned tab keeps serving its agent:
 * query, read, snapshot, hit_test, styles, scroll, click and type all continue
 * while a passkey prompt is on screen, and no projection is raised for a
 * passive autofill card. Two independent, narrow scopes refuse the rest:
 *
 * 1. CEREMONY-KEYED (the request's lifecycle; `conflict`). Exactly three
 *    actions would destroy or hijack the request the person is answering:
 *
 *   - `close`    — the tab's document (and the in-flight `credentials.get()`)
 *                  disappears with it;
 *   - `navigate` — same, from the agent's side;
 *   - `prompt_document` — the provider's own prompt document is never an
 *                  agent's to read or drive, whatever the tab's state
 *                  (`actions/frames.ts` `assertNotExtensionFrame` is the third,
 *                  independent line; this is the typed form of the refusal).
 *
 * 2. PRESENCE-KEYED (the provider's pixels and focus; `quarantine`). While a
 *    provider frame is PRESENT in the tab — a passive card as much as a
 *    ceremony, because the card renders vault items too — the agent may not
 *    take the provider's pixels or drive the provider's UI by position:
 *
 *   - `capture` — screenshot, recording and the CDP capture commands; a
 *                 capture would hand the agent an image of vault UI
 *                 (architect option A, review S2/S3, superseding the earlier
 *                 "a whole-tab screenshot that includes the prompt is allowed"
 *                 decision, which leaked exactly that);
 *   - `input`   — a coordinate mouse/touch dispatch whose point falls inside a
 *                 provider frame's rect (review S1); outside it, input works;
 *   - `key`     — a targetless key while any provider frame holds focus (or
 *                 focus is unknowable): it would type into the vault UI
 *                 (review B4). While an inline autofill menu (`menu.html`) is
 *                 open, BOTH targeted and targetless `press` are refused
 *                 because 1Password forwards `ArrowDown`/`Enter` from the host
 *                 `<input>` to fill vault credentials. A targeted key aimed at
 *                 a page element still works when only `notification.html`,
 *                 `universal-sign-on.html`, or `modal.html` is present.
 *
 *    Presence is read from the frames themselves (`promptPresent` /
 *    `inlineMenuPresent`), NOT from whether a request is recorded: a passive
 *    card or inline autofill menu is no request yet is still vault UI. An
 *    unreadable answer counts as present (fail closed). None of this can
 *    happen before a person engages the tab, because nothing is admitted
 *    before that ("WHAT IS ADMITTED" below), so the agent's ordinary work on a
 *    login page it reached by itself sees no refusal at all.
 *
 * WHAT IS ADMITTED, and why the document alone cannot decide it. Only an
 * installed, enabled extension's measured documents, split into two classes:
 *   - `PASSKEY_PROMPT_DOCUMENTS` (1Password 8.12.44.33:
 *     `inline/notification/notification.html` and
 *     `inline/universal-sign-on/universal-sign-on.html`): admitted under
 *     tab-level engagement (`tab-engagement.ts` `has(tabId)`).
 *   - `INLINE_AUTOFILL_DOCUMENTS` (1Password 8.12.44.33:
 *     `inline/menu/menu.html` and `inline/modal/modal.html`): admitted ONLY
 *     after direct human page interaction (`hasPageInteraction(tabId)`) or
 *     explicit Take Over, and NEVER while an agent is actuating. They are
 *     strictly presence-only: quarantined while open, never a passkey ceremony
 *     request or WAITING row. Every other extension frame stays refused.
 *
 * The GENERIC host document cannot tell its passive card from its passkey
 * prompt: the URL hash is `type=notificationManager` for every kind. So the
 * lock is not on the document alone, it is on the PERSON: a provider document
 * loads in an agent tab only after a trusted click into that tab
 * (`tab-engagement.ts`, itself driven from app chrome rather than a page's own
 * focus or input events, which CDP can imitate). Before that engagement the
 * frame is refused outright — the agent can neither read nor drive provider UI
 * it never caused to exist. After it, the person has put that tab in front of
 * themselves and the prompt may load.
 *
 * A passive card is then a NON-EVENT: it loads, it is never projected, it
 * raises no notice, no WAITING row and no refusal. Only a CEREMONY — a document
 * only passkey completion uses (`universal-sign-on.html`), or a request
 * corroborated by the tab's own evidence — is recorded here, and only a
 * ceremony is projected as the one dismissible corner notice.
 *
 * HOW IT ENDS. On its own when the prompt is gone (no admitted frame alive and
 * no provider frame in the committed tree), when the tab's main document
 * commits, when the tab closes, or when the tab changes hands. `dismiss` only
 * hides the notice and its row: it never releases, reloads or cancels anything.
 * There is no "Return to agent" and no reload — dismissing a notice must not
 * cancel the sign-in it describes (review U1/D3).
 */

import type { PendingAuthRequestView } from "../../../shared/browser-passkey-notice";
import { WEBAUTHN_CHOOSER_TIMEOUT_MS } from "../../webauthn-timeout";
import { BrowserHostError } from "../errors";

/* The view the chrome paints is the SHARED wire type (`src/shared/
 * browser-passkey-notice.ts`), not a second copy: main and the renderer must
 * agree on this shape, and a local duplicate is how they stop agreeing. */
export type { PendingAuthRequestView };

/** Chrome Web Store id → the passkey prompt documents (path, query and hash
 * ignored) that may be admitted into an agent tab. Measured per provider from
 * the shipped bundle; add one only with the same evidence. */
export const PASSKEY_PROMPT_DOCUMENTS: ReadonlyMap<string, readonly string[]> =
	new Map([
		[
			"aeblfdkhhhdcdjpifhhbdiojplfjncoa", // 1Password (measured 8.12.44.33)
			[
				"/inline/notification/notification.html",
				"/inline/universal-sign-on/universal-sign-on.html",
			],
		],
	]);

/** Chrome Web Store id → the inline autofill documents (path, query and hash
 * ignored) that may be admitted into an agent tab ONLY after direct human page
 * interaction (or explicit takeover) and never while an agent is actuating.
 * Presence-only: they are quarantined while visible and NEVER create a passkey
 * ceremony request or WAITING row. Measured from 1Password 8.12.44.33. */
export const INLINE_AUTOFILL_DOCUMENTS: ReadonlyMap<string, readonly string[]> =
	new Map([
		[
			"aeblfdkhhhdcdjpifhhbdiojplfjncoa", // 1Password (measured 8.12.44.33)
			["/inline/menu/menu.html", "/inline/modal/modal.html"],
		],
	]);

/** The subset of `INLINE_AUTOFILL_DOCUMENTS` whose open menu accepts keyboard
 * shortcuts (`ArrowDown`/`Enter`) forwarded from the host `<input>` to trigger
 * vault autofill — requiring keyboard dispatch to pause for BOTH targeted and
 * targetless `press` while present. */
export const INLINE_MENU_DOCUMENTS: ReadonlyMap<string, readonly string[]> =
	new Map([
		[
			"aeblfdkhhhdcdjpifhhbdiojplfjncoa", // 1Password (measured 8.12.44.33)
			["/inline/menu/menu.html"],
		],
	]);

export type ProviderDocumentClass = "passkey" | "inline_autofill";

export interface ProviderDocumentInfo {
	providerId: string;
	docClass: ProviderDocumentClass;
	inlineMenu: boolean;
}

/** The subset of `PASSKEY_PROMPT_DOCUMENTS` that only a passkey ceremony uses,
 * so its admission alone means a person is being asked something
 * (`universal-sign-on.html` finishes 1Password's passkey sign-in). Every other
 * admitted document is the generic host and is never a request on its own. */
const CEREMONY_DOCUMENTS: ReadonlyMap<string, readonly string[]> = new Map([
	[
		"aeblfdkhhhdcdjpifhhbdiojplfjncoa",
		["/inline/universal-sign-on/universal-sign-on.html"],
	],
]);

/** The extension id of a frame URL that is a known passkey prompt document of
 * a provider, or null. Pure: whether that provider is INSTALLED is the caller's
 * question (`admit`). */
export function passkeyPromptProvider(url: string): string | null {
	const parsed = extensionUrl(url);
	if (!parsed) return null;
	const documents = PASSKEY_PROMPT_DOCUMENTS.get(parsed.hostname);
	if (!documents) return null;
	return documents.includes(parsed.pathname) ? parsed.hostname : null;
}

/** The extension id of a frame URL that is a known inline autofill document of
 * a provider (`menu.html` / `modal.html`), or null. Pure. */
export function inlineAutofillProvider(url: string): string | null {
	const parsed = extensionUrl(url);
	if (!parsed) return null;
	const documents = INLINE_AUTOFILL_DOCUMENTS.get(parsed.hostname);
	if (!documents) return null;
	return documents.includes(parsed.pathname) ? parsed.hostname : null;
}

/** Whether a frame URL is an inline autofill menu document (`menu.html`) whose
 * open state hijacks page-level Enter/ArrowDown keys to fill vault items. */
export function isInlineMenuDocument(url: string): boolean {
	const parsed = extensionUrl(url);
	if (!parsed) return false;
	const documents = INLINE_MENU_DOCUMENTS.get(parsed.hostname);
	return documents ? documents.includes(parsed.pathname) : false;
}

/** Classify any measured provider subframe document into its admission class,
 * or null for unknown/other extension documents (which stay refused). */
export function providerDocumentInfo(url: string): ProviderDocumentInfo | null {
	const passkeyId = passkeyPromptProvider(url);
	if (passkeyId) {
		return {
			providerId: passkeyId,
			docClass: "passkey",
			inlineMenu: false,
		};
	}
	const inlineId = inlineAutofillProvider(url);
	if (inlineId) {
		return {
			providerId: inlineId,
			docClass: "inline_autofill",
			inlineMenu: isInlineMenuDocument(url),
		};
	}
	return null;
}

/** Whether an admitted document is a ceremony on its own, or only the generic
 * host that needs corroboration; null when the URL is not an admitted document
 * at all. */
export function passkeyPromptKind(url: string): "quiet" | "ceremony" | null {
	if (!passkeyPromptProvider(url)) return null;
	const parsed = extensionUrl(url);
	if (!parsed) return null;
	return CEREMONY_DOCUMENTS.get(parsed.hostname)?.includes(parsed.pathname)
		? "ceremony"
		: "quiet";
}

function extensionUrl(url: string): URL | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	return parsed.protocol === "chrome-extension:" ? parsed : null;
}

/**
 * A frame admitted as a provider prompt, as `will-frame-navigate` hands it over
 * (Electron's `WebFrameMain`). Structural so this module stays free of
 * `electron`. Only liveness is read: the frame's URL is not committed yet at
 * admission time, which is exactly why it is tracked (review R3).
 */
export interface AdmittedFrame {
	isDestroyed(): boolean;
}

/** The actions that can destroy or hijack a live request. Anything not in this
 * union is never refused: that is the whole point of this module. */
export type ConflictingAction = "close" | "navigate" | "prompt_document";

/** The presence-keyed actions (`quarantine`): what a provider frame on screen
 * refuses whether or not it is a ceremony. */
export type QuarantinedAction = "capture" | "input" | "key";

interface PresentFrame {
	frame: AdmittedFrame;
	providerId: string;
	docClass: ProviderDocumentClass;
	inlineMenu: boolean;
}

/** Every admitted provider frame of one view, ceremony or not: the presence
 * `quarantine` keys on, and the passkey frames a later passkey signal
 * reclassifies (`corroborate`). */
interface Presence {
	tabId: number;
	providerId: string;
	frames: PresentFrame[];
}

interface Request extends PendingAuthRequestView {
	webContentsId: number;
	/** The Chrome Web Store id of the prompt's extension, or null for a request
	 * with no provider document (a native/host request). Never shown to the
	 * renderer: the notice names no provider, so the copy never claims which
	 * manager is asking. */
	providerId: string | null;
	/**
	 * Every provider frame admitted for this request. A frame admitted moments
	 * ago has not COMMITTED yet, so a walk of the committed frame tree
	 * (`hasProviderFrame`) cannot see it; were the request ended then, the
	 * prompt would commit into a tab the agent is driving with nothing pending.
	 * A frame that is still alive therefore counts as present, whatever its URL
	 * says (fail closed). One that 1Password removed after the user answered is
	 * destroyed and stops counting.
	 */
	frames: AdmittedFrame[];
	/**
	 * A native/host request (`beginNative`): it has no provider frame by
	 * construction, so frame liveness can never say it is over. Within its
	 * bounded maximum lifetime it ends when every tracked chooser request
	 * settles (`settleByRequestId`), the document it was started from is
	 * replaced (`committed`), the tab goes (`forget`), or its maximum lifetime
	 * elapses (`sweep`). Tracking ALL overlapping chooser `requestId`s on the
	 * view keeps one tab's single projection from being cleared by an older
	 * request's settle while a newer one is still open.
	 */
	native: boolean;
	/** Active chooser `requestId`s behind a native record (empty once all settled). */
	nativeRequestIds?: Set<string>;
}

/**
 * Maximum lifetime of ANY ceremony record in `AuthRequests`, measured from
 * `record.at` against the injected `now()`. Derived from `WebauthnChooser`'s
 * default `WEBAUTHN_CHOOSER_TIMEOUT_MS` (60 s budget) plus a 5 s settlement
 * grace so the two bounds cannot drift apart. Without an age bound, an aborted
 * native chooser or one surviving extension iframe held `close`, `navigate` and
 * session `closeOwnedSurface` open forever.
 */
export const AUTH_REQUEST_MAX_AGE_MS = WEBAUTHN_CHOOSER_TIMEOUT_MS + 5_000;

export interface AuthRequestOptions {
	/** A ceremony began. Called after the request is recorded, never before. */
	onBegin?: (view: PendingAuthRequestView) => void;
	/** A ceremony changed in place (its notice was dismissed). */
	onChange?: (view: PendingAuthRequestView) => void;
	/** A ceremony ended (prompt gone, tab closed or handed over). */
	onEnd?: (view: PendingAuthRequestView) => void;
	/**
	 * Whether this view's COMMITTED frame tree still holds a provider frame.
	 * Read by `sweep`; absent means "assume yes", so without it no request ends
	 * by itself (fail closed). Read by `promptPresent` too, where absent means
	 * "only the admitted frames count" (a host always wires it; a throw is the
	 * unreadable case and counts as present).
	 */
	hasProviderFrame?: (webContentsId: number) => boolean;
	/**
	 * Committed-tree liveness for CEREMONY `sweep` only, scoped to passkey-prompt
	 * documents of `providerId` (never inline autofill `menu.html`, never an
	 * unrelated extension's iframe, never a passive card). Falls back to
	 * `hasProviderFrame` when a test host omits it. Unlike presence quarantine,
	 * a throw here still loses to the maximum-age TTL so nothing strands a tab.
	 */
	hasCeremonyFrame?: (
		webContentsId: number,
		providerId: string | null,
	) => boolean;
	/**
	 * Native chooser `requestId`s still outstanding when a native record ends for
	 * a reason other than their own settle (TTL expiry, document commit, tab
	 * forget). The host cancels each in `WebauthnChooser` so Electron's
	 * `select-webauthn-account` callback settles exactly once and the page sees
	 * `NotAllowedError` rather than a dangling promise. Never called on the pure
	 * `settleByRequestId` path (those ids have already been removed).
	 */
	onSettleNative?: (requestIds: readonly string[]) => void;
	/** Maximum record age in ms (defaults to `AUTH_REQUEST_MAX_AGE_MS`). */
	maxAgeMs?: number;
	/**
	 * Whether this view's COMMITTED frame tree still holds an inline autofill
	 * menu frame (`menu.html`). Read by `inlineMenuPresent` as the committed-tree
	 * backstop alongside admitted frames; a throw fails closed to present.
	 */
	hasInlineMenuFrame?: (webContentsId: number) => boolean;
	/**
	 * Whether this view's COMMITTED frame tree still holds an inline autofill
	 * frame (`menu.html` / `modal.html`). Used for committed-tree lifecycle of
	 * frame-less `inline_autofill` placeholders so passive `notification.html`
	 * never keeps an inline placeholder alive.
	 */
	hasInlineAutofillFrame?: (webContentsId: number) => boolean;
	log?: (message: string) => void;
	now?: () => number;
}

/**
 * Per-tab ceremony state. Keyed by webContents id because the enforcement
 * points that must be cheapest (`CdpPool.sendTo`) only know the view, not the
 * tab; `tabId` answers the projections.
 */
export class AuthRequests {
	private readonly requests = new Map<number, Request>();
	private readonly presence = new Map<number, Presence>();
	/** Per view, bumped on EVERY admission. A capture that began before an
	 * admission and returns after it compares epochs and drops its image
	 * (review S2: a prompt admitted while `Page.captureScreenshot` is in flight
	 * is in the pixels, and the pre-check alone cannot see it). */
	private readonly epochs = new Map<number, number>();
	private sequence = 0;

	constructor(private readonly options: AuthRequestOptions = {}) {}

	/**
	 * Decide one provider-document navigation inside a tab. Returns true when
	 * the frame may load. A ceremony starts a request; a generic document
	 * (the passive autofill card) loads with NOTHING recorded, which is the fix
	 * for the reported bug: no notice, no WAITING row, no refusal, no pause.
	 *
	 * The CALLER decides whether to ask at all: only a tab a person has engaged
	 * (`tab-engagement.ts`) may admit. `isInstalled` must answer "installed,
	 * enabled and loaded" for the id: a document of an extension that is not
	 * running cannot be the prompt the user is waiting for.
	 */
	admit(request: {
		webContentsId: number;
		tabId: number;
		url: string;
		engaged: boolean;
		/** Direct human page interaction (or explicit takeover) on this tab:
		 * required for `inline_autofill` documents (`menu.html` / `modal.html`). */
		pageEngaged?: boolean;
		/** Whether an agent actuation or CDP input is currently in flight on this
		 * view; blocks `inline_autofill` admission so agent DOM focus can never
		 * summon `menu.html` / `modal.html`. */
		agentActuating?: boolean;
		isInstalled: (extensionId: string) => boolean;
		/** The navigating frame; absent means "unknown", which is tracked as a
		 * frame that never goes away until the main document changes (fail
		 * closed). */
		frame?: AdmittedFrame | null;
		/** The tab's own independent evidence of a passkey ceremony (a pending
		 * `select-webauthn-account` or passkey notice): it starts a request even
		 * from the generic host. */
		corroborated?: boolean;
	}): boolean {
		const info = providerDocumentInfo(request.url);
		if (!info) return false;
		if (info.docClass === "passkey") {
			// Engagement is the lock on the ambiguous document: an agent that opens a
			// tab or navigates to a login page admits nothing, so the passive card
			// never enters a tab nobody is looking at.
			//
			// THE ONE EXCEPTION is the ceremony a person already started here (review
			// U7/R12/Q6). 1Password finishes a passkey sign-in in a SECOND document
			// (`universal-sign-on.html`), and between the two an unlock or Touch ID
			// sheet owned by another process can take key focus; the window blurs and
			// engagement ends (`tab-engagement.ts`). Refusing the completion document
			// then strands both sides: the person cannot finish and the live request
			// keeps refusing the agent's close/navigate. So while THIS view still
			// holds live presence or a live request from the SAME provider — itself
			// only ever admitted under engagement — that provider's prompt documents
			// keep loading here. The latch is the presence itself: once it ends, a new
			// frame needs a fresh engagement again (no stale latch, review S4/B3).
			if (
				!request.engaged &&
				!this.ceremonyContinues(request.webContentsId, info.providerId)
			)
				return false;
		} else {
			// Inline autofill (`menu.html` / `modal.html`) requires direct human
			// page interaction (or a live inline session continuing after Touch ID /
			// unlock blur) AND no agent actuation in flight. Passive
			// `notification.html` NEVER satisfies `inlineContinues`.
			if (
				request.agentActuating === true ||
				(request.pageEngaged !== true &&
					!this.inlineContinues(request.webContentsId, info.providerId))
			)
				return false;
		}
		let installed = false;
		try {
			installed = request.isInstalled(info.providerId);
		} catch {
			installed = false; // fail closed: an unanswerable check refuses
		}
		if (!installed) return false;
		const frame: AdmittedFrame =
			request.frame ??
			this.placeholder(request.webContentsId, info.docClass, info.inlineMenu);
		const entry: PresentFrame = {
			frame,
			providerId: info.providerId,
			docClass: info.docClass,
			inlineMenu: info.inlineMenu,
		};
		// PRESENCE FIRST, for every admitted kind: both passive cards and inline
		// autofill menus render vault UI, so they are quarantined from capture,
		// positional input inside their rect, and (for `menu.html`) keyboard
		// dispatch, without ever holding the tab.
		this.epochs.set(
			request.webContentsId,
			(this.epochs.get(request.webContentsId) ?? 0) + 1,
		);
		const present = this.presence.get(request.webContentsId);
		if (present) {
			// Replace an existing entry for the same WebFrameMain handle so
			// in-place navigation (e.g. `menu.html` -> `notification.html`) never
			// leaves a stale `inlineMenu: true` classification behind.
			if (request.frame) {
				const existingIndex = present.frames.findIndex(
					(item) => item.frame === request.frame,
				);
				if (existingIndex !== -1) present.frames[existingIndex] = entry;
				else present.frames.push(entry);
			} else {
				present.frames.push(entry);
			}
		} else {
			this.presence.set(request.webContentsId, {
				tabId: request.tabId,
				providerId: info.providerId,
				frames: [entry],
			});
		}
		// Inline autofill is strictly presence-only: never open a ceremony
		// request, never emit `onBegin`, and never refuse `close`/`navigate`,
		// even if a passkey notice happened to be pending on the tab.
		if (info.docClass === "inline_autofill") return true;
		const ceremony =
			request.corroborated === true ||
			passkeyPromptKind(request.url) === "ceremony";
		if (!ceremony) return true; // passive card: nothing to record, no notice
		const existing = this.requests.get(request.webContentsId);
		if (existing) {
			if (!existing.frames.includes(frame)) existing.frames.push(frame);
			return true;
		}
		this.open(request.webContentsId, request.tabId, info.providerId, [frame]);
		return true;
	}

	/**
	 * The tab's own passkey signal arrived AFTER its generic host document was
	 * admitted (review B5). 1Password loads `notification.html` before the
	 * page's `credentials.get()` is observed, so the admission-time
	 * `corroborated` was false and the ceremony went unrecorded: no notice, and
	 * `close`/`navigate` were not refused while a person was answering it. Only
	 * still-present `passkey`-class frames become the ceremony now — an open
	 * inline autofill `menu.html` / `modal.html` is never promoted into a
	 * passkey request. Returns whether a request was opened; idempotent.
	 */
	corroborate(webContentsId: number): boolean {
		if (this.requests.has(webContentsId)) return false;
		const present = this.presence.get(webContentsId);
		if (!present) return false;
		const alive = present.frames.filter(
			(entry) => entry.docClass === "passkey" && isAlive(entry.frame),
		);
		if (alive.length === 0) return false;
		this.open(
			webContentsId,
			present.tabId,
			alive[0].providerId,
			alive.map((entry) => entry.frame),
		);
		return true;
	}

	/** Whether this view still holds a provider prompt from `providerId` that was
	 * admitted under a person's engagement: an admitted frame of that provider
	 * still alive, or a live provider request from it. Never a native request
	 * (it has no provider), never another view's state. */
	private ceremonyContinues(
		webContentsId: number,
		providerId: string,
	): boolean {
		try {
			const present = this.presence.get(webContentsId);
			if (
				present?.frames.some(
					(entry) =>
						entry.providerId === providerId && isVerifiedAlive(entry.frame),
				)
			)
				return true;
			const record = this.requests.get(webContentsId);
			return (
				record !== undefined &&
				!record.native &&
				record.providerId === providerId &&
				this.sweep(webContentsId) &&
				(record.frames.some(isVerifiedAlive) ||
					this.options.hasProviderFrame?.(webContentsId) === true)
			);
		} catch {
			// Unreadable: no latch. Fail closed means REFUSING the frame here, the
			// opposite direction from presence (which fails closed to "present").
			return false;
		}
	}

	/** Whether this view already holds a live `inline_autofill` frame from
	 * `providerId` (for example `menu.html` transitioning to `modal.html` across
	 * an unlock/Touch ID blur). Passive `notification.html` (`docClass ===
	 * "passkey"`) NEVER satisfies this check. Fails closed to false on throw. */
	private inlineContinues(webContentsId: number, providerId: string): boolean {
		try {
			const present = this.presence.get(webContentsId);
			if (!present) return false;
			return present.frames.some(
				(entry) =>
					entry.providerId === providerId &&
					entry.docClass === "inline_autofill" &&
					isVerifiedAlive(entry.frame),
			);
		} catch {
			return false;
		}
	}

	/**
	 * Stands in for a frame `will-frame-navigate` did not name (Electron types
	 * it `WebFrameMain | null`). Before the frame commits, the committed tree
	 * cannot see it, so it counts as alive (fail closed). Once the committed tree
	 * HAS shown a matching provider frame and then verifiably no longer does, it
	 * is gone (review U9: a placeholder used to live until the main document
	 * changed, keeping capture and input quarantined with no prompt on screen).
	 * An unreadable tree keeps it alive. A frame that never commits at all is
	 * dropped by the next main-document commit (`committed`).
	 */
	private placeholder(
		webContentsId: number,
		docClass: ProviderDocumentClass = "passkey",
		inlineMenu = false,
	): AdmittedFrame {
		let seenCommitted = false;
		const placeholder: AdmittedFrame & { [PLACEHOLDER]: true } = {
			[PLACEHOLDER]: true,
			isDestroyed: () => {
				const read = inlineMenu
					? (this.options.hasInlineMenuFrame ?? this.options.hasProviderFrame)
					: docClass === "inline_autofill"
						? (this.options.hasInlineAutofillFrame ??
							this.options.hasProviderFrame)
						: this.options.hasProviderFrame;
				if (!read) return false;
				let inTree: boolean;
				try {
					inTree = read(webContentsId);
				} catch {
					return false;
				}
				if (inTree) {
					seenCommitted = true;
					return false;
				}
				return seenCommitted;
			},
		};
		return placeholder;
	}

	private open(
		webContentsId: number,
		tabId: number,
		providerId: string,
		frames: AdmittedFrame[],
	): void {
		this.sequence += 1;
		const record: Request = {
			webContentsId,
			tabId,
			requestId: `auth-${tabId}-${this.sequence}`,
			at: (this.options.now ?? Date.now)(),
			kind: "ceremony",
			dismissed: false,
			providerId,
			frames,
			native: false,
		};
		this.requests.set(webContentsId, record);
		this.options.log?.(
			`[browser] tab ${tabId}: a passkey request from extension ${providerId} is live; the agent keeps working in this tab`,
		);
		this.project(() => this.options.onBegin?.(viewOf(record)), tabId);
	}

	/**
	 * Whether a provider frame is PRESENT in this view: an admitted frame still
	 * alive (including the placeholder of a frame admitted without a handle,
	 * which only a main-document commit removes) or a provider frame in the
	 * committed tree. Keyed on the frames, never on `requests` — a passive card
	 * is no request but is still vault UI (architect option A). An unreadable
	 * answer is "present" (fail closed).
	 */
	promptPresent(webContentsId: number): boolean {
		try {
			const present = this.presence.get(webContentsId);
			if (present) {
				present.frames = present.frames.filter((entry) => isAlive(entry.frame));
				if (present.frames.length > 0) return true;
				this.presence.delete(webContentsId);
			}
			return this.options.hasProviderFrame?.(webContentsId) ?? false;
		} catch {
			return true;
		}
	}

	/**
	 * Whether an inline autofill menu (`menu.html`) is PRESENT in this view: an
	 * admitted inline menu frame still alive, or one present in the committed
	 * frame tree (`hasInlineMenuFrame`). Fails closed to true on error so
	 * keyboard dispatch cannot trigger vault autofill if presence is unreadable.
	 */
	inlineMenuPresent(webContentsId: number): boolean {
		try {
			const present = this.presence.get(webContentsId);
			if (present) {
				present.frames = present.frames.filter((entry) => isAlive(entry.frame));
				if (present.frames.some((entry) => entry.inlineMenu)) return true;
				if (present.frames.length === 0) this.presence.delete(webContentsId);
			}
			return this.options.hasInlineMenuFrame?.(webContentsId) ?? false;
		} catch {
			return true;
		}
	}

	/** The admission epoch of this view (see `epochs`). */
	presenceEpoch(webContentsId: number): number {
		return this.epochs.get(webContentsId) ?? 0;
	}

	/**
	 * The presence-keyed refusal (`QuarantinedAction`), or null when no provider
	 * frame is present. Callers that can narrow further (input outside the
	 * frame's rect, a key aimed at a page element) do so BEFORE asking; this
	 * answers only "is vault UI on screen in this view".
	 */
	quarantine(
		webContentsId: number,
		action: QuarantinedAction,
	): BrowserHostError | null {
		if (!this.promptPresent(webContentsId)) return null;
		return authPromptRefusal(
			action,
			this.requests.get(webContentsId)?.requestId ?? null,
		);
	}

	/**
	 * Record a request that has no provider document of its own: a
	 * native/host WebAuthn request this tab's document started. Idempotent per
	 * `requestId`, so the two callers that can see the same request cannot
	 * project it twice.
	 */
	beginNative(request: {
		webContentsId: number;
		tabId: number;
		requestId: string;
		/**
		 * Whether a person engages this tab right now (`tab-engagement.ts`), the
		 * same check `NativePasskeyNotice.started` presents on. Required, so a
		 * caller must decide (review R8/U6/Q4): a page that calls
		 * `credentials.get()` by itself, or an agent clicking a passkey button,
		 * in a tab nobody is looking at is no request a PERSON is completing, so
		 * it records nothing, shows no notice and refuses no close/navigate. The
		 * host's own chooser still shows it, unchanged.
		 */
		engaged: boolean;
	}): PendingAuthRequestView | null {
		if (!request.engaged) return null;
		if (this.requests.has(request.webContentsId)) {
			// A stale/expired record is swept first so a genuinely new ceremony is
			// not refused behind a dead one.
			this.sweep(request.webContentsId);
		}
		const existing = this.requests.get(request.webContentsId);
		if (existing) {
			// Track an overlapping native request id on the live record so its own
			// chooser settle — not an older sibling's — ends the record. Idempotent
			// for the same `requestId` (`Set`), and never projects a second notice.
			if (existing.native && existing.nativeRequestIds) {
				existing.nativeRequestIds.add(request.requestId);
			}
			return null;
		}
		const record: Request = {
			webContentsId: request.webContentsId,
			tabId: request.tabId,
			requestId: request.requestId,
			at: (this.options.now ?? Date.now)(),
			kind: "ceremony",
			dismissed: false,
			providerId: null,
			frames: [],
			native: true,
			nativeRequestIds: new Set([request.requestId]),
		};
		this.requests.set(request.webContentsId, record);
		this.project(() => this.options.onBegin?.(viewOf(record)), request.tabId);
		return viewOf(record);
	}

	/**
	 * A request with no provider document of its own was answered, expired or
	 * cancelled by the host (`WebauthnChooser`'s `onSettled`). Ends only THAT
	 * request: another tab's, or a newer request on this tab, is untouched.
	 */
	settleByRequestId(requestId: string): boolean {
		for (const record of this.requests.values()) {
			if (record.native && record.nativeRequestIds) {
				if (!record.nativeRequestIds.has(requestId)) continue;
				record.nativeRequestIds.delete(requestId);
				if (record.nativeRequestIds.size === 0) {
					this.end(record, "the request was answered or expired");
				} else {
					if (record.requestId === requestId) {
						const next = record.nativeRequestIds.values().next().value;
						if (next !== undefined) record.requestId = next;
					}
					this.project(
						() => this.options.onChange?.(viewOf(record)),
						record.tabId,
					);
				}
				return true;
			}
			if (record.requestId !== requestId) continue;
			this.end(record, "the request was answered or expired");
			return true;
		}
		return false;
	}

	/**
	 * The person closed the notice (X or Esc). Hides the notice and its WAITING
	 * row and does NOTHING else: no release, no reload, no CDP — closing a
	 * notice must never cancel the sign-in it describes. A stale `requestId` (an
	 * earlier request's notice) is ignored.
	 */
	dismiss(tabId: number, requestId: string): boolean {
		const record = this.forTab(tabId);
		if (!record || record.requestId !== requestId || record.dismissed)
			return false;
		record.dismissed = true;
		this.project(() => this.options.onChange?.(viewOf(record)), tabId);
		return true;
	}

	/**
	 * End this view's request if its prompt is gone: no admitted frame alive and
	 * no provider frame in the committed tree. Returns whether a request is
	 * still live. Never reloads; an unreadable answer keeps the request (fail
	 * closed).
	 */
	sweep(webContentsId: number): boolean {
		const record = this.requests.get(webContentsId);
		if (!record) return false;
		// The age bound runs BEFORE any fail-closed liveness read: an unreadable
		// tree, a stuck native chooser or a non-destroyed orphaned frame may keep a
		// record inside its window, never past it.
		const now = (this.options.now ?? Date.now)();
		const maxAge = this.options.maxAgeMs ?? AUTH_REQUEST_MAX_AGE_MS;
		if (now - record.at >= maxAge) {
			this.end(record, "the request reached its maximum bounded lifetime");
			return false;
		}
		// A native request has no frame to watch; inside its age bound only its
		// own settle, document replacement or teardown ends it (review B6).
		if (record.native) return true;
		let present = true;
		try {
			present =
				record.frames.some(isAlive) ||
				(this.options.hasCeremonyFrame
					? this.options.hasCeremonyFrame(webContentsId, record.providerId)
					: (this.options.hasProviderFrame?.(webContentsId) ?? true));
		} catch {
			present = true;
		}
		if (present) return true;
		this.end(record, "the request finished or its prompt closed");
		return false;
	}

	/** `sweep` every request; the host's liveness interval. */
	sweepAll(): void {
		for (const webContentsId of [...this.requests.keys()])
			this.sweep(webContentsId);
	}

	/** Whether any request is live (the host keeps its liveness interval only
	 * then). */
	hasRequests(): boolean {
		return this.requests.size > 0;
	}

	/**
	 * The one refusal every interfering action answers, or null when nothing
	 * here is in the way. Scoped to (request, action, tab): an unrelated action
	 * on the same tab, and every other tab, is untouched.
	 *
	 * Sweeps first, so an agent's own action is what clears a request whose
	 * prompt has already gone ("stale projections clear on agent continuation").
	 */
	conflict(
		webContentsId: number,
		action: ConflictingAction,
	): BrowserHostError | null {
		if (!this.requests.has(webContentsId)) return null;
		if (!this.sweep(webContentsId)) return null;
		const record = this.requests.get(webContentsId);
		return record ? authRequestRefusal(record, action) : null;
	}

	/** The request on this tab, for the chrome projection. */
	viewForTab(tabId: number): PendingAuthRequestView | null {
		const record = this.forTab(tabId);
		return record ? viewOf(record) : null;
	}

	/**
	 * The PROVIDER-document request on this tab, or null — never a native one.
	 * A native request already has its notice (`NativePasskeyNotice`, keyed by
	 * the same request id); projecting it a second time from here gave one
	 * request two notice ids, so one X/Esc dismissed one and the card fell back
	 * to the other (review Q3). The notice slot reads this; the refusals and the
	 * host's `pendingAuthRequest` still read `viewForTab`.
	 */
	providerViewForTab(tabId: number): PendingAuthRequestView | null {
		const record = this.forTab(tabId);
		return record && !record.native ? viewOf(record) : null;
	}

	/**
	 * The main frame of this view committed a new document. Every frame of the
	 * old document is gone with it, including one admitted without a handle, so
	 * drop those placeholders and let `sweep` decide on what is left. A page
	 * navigation is also the ordinary way a site's own request ends.
	 */
	committed(webContentsId: number): void {
		const present = this.presence.get(webContentsId);
		if (present) {
			present.frames = present.frames.filter(
				(entry) => !isPlaceholder(entry.frame),
			);
			if (present.frames.length === 0) this.presence.delete(webContentsId);
		}
		const record = this.requests.get(webContentsId);
		if (!record) return;
		// The document a native request's promise lived in is gone.
		if (record.native) {
			this.end(record, "the document that started it was replaced");
			return;
		}
		record.frames = record.frames.filter((frame) => !isPlaceholder(frame));
		this.sweep(webContentsId);
	}

	/** The view is gone, or the tab changed hands: drop its request outright. */
	forget(webContentsId: number, why = "tab closed"): void {
		this.presence.delete(webContentsId);
		const record = this.requests.get(webContentsId);
		if (record) this.end(record, why);
	}

	private forTab(tabId: number): Request | undefined {
		for (const record of this.requests.values()) {
			if (record.tabId === tabId) return record;
		}
		return undefined;
	}

	private project(run: () => void, tabId: number): void {
		try {
			run();
		} catch (error) {
			// Projection only: the request's state is already updated, and a
			// presentation failure must never cancel the sign-in it describes.
			this.options.log?.(
				`[browser] tab ${tabId}: could not project the pending passkey request: ${String(error)}`,
			);
		}
	}

	private end(record: Request, why: string): void {
		const outstandingNative =
			record.native && record.nativeRequestIds
				? [...record.nativeRequestIds]
				: [];
		record.nativeRequestIds?.clear();
		if (this.requests.get(record.webContentsId) === record)
			this.requests.delete(record.webContentsId);
		this.options.log?.(
			`[browser] tab ${record.tabId}: the passkey request ended (${why})`,
		);
		this.project(() => this.options.onEnd?.(viewOf(record)), record.tabId);
		if (outstandingNative.length > 0 && this.options.onSettleNative) {
			try {
				this.options.onSettleNative(outstandingNative);
			} catch (error) {
				this.options.log?.(
					`[browser] tab ${record.tabId}: could not cancel settled passkey chooser requests: ${String(error)}`,
				);
			}
		}
	}
}

/** Marks a frame `will-frame-navigate` did not name (`AuthRequests.placeholder`),
 * so a main-document commit can drop exactly those. */
const PLACEHOLDER = Symbol("auth-request.placeholder");

function isPlaceholder(frame: AdmittedFrame): boolean {
	return (frame as { [PLACEHOLDER]?: true })[PLACEHOLDER] === true;
}

function isAlive(frame: AdmittedFrame): boolean {
	try {
		return !frame.isDestroyed();
	} catch {
		return true; // fail closed: an unreadable frame may still be there
	}
}

/** Strict liveness for admission-continuation latches: synthetic placeholders
 * (`frame: null`) and unreadable frames fail closed to FALSE (refuse
 * admission), opposite of quarantine presence. */
function isVerifiedAlive(frame: AdmittedFrame): boolean {
	if (isPlaceholder(frame)) return false;
	try {
		return !frame.isDestroyed();
	} catch {
		return false;
	}
}

function viewOf(record: Request): PendingAuthRequestView {
	return {
		requestId: record.requestId,
		tabId: record.tabId,
		at: record.at,
		kind: record.kind,
		dismissed: record.dismissed,
	};
}

/** The one typed refusal an interfering action answers. `auth_request_pending`
 * rather than a bare ownership refusal, because the tab is NOT the user's: the
 * agent keeps it and only this action is in the way. The message names the
 * action so the agent can choose the other one instead of retrying. */
export const AUTH_REQUEST_REFUSAL_REASON = "auth_request_pending";

const ACTION_LABEL: Record<ConflictingAction, string> = {
	close: "closing that tab",
	navigate: "navigating that tab away",
	prompt_document: "reading or driving the password manager's prompt",
};

const QUARANTINE_MESSAGE: Record<QuarantinedAction, string> = {
	capture:
		"capturing that tab would take a picture of the password manager's prompt that is open in it, so nothing was captured. query, read, snapshot, hit_test, styles, scroll and input outside the prompt all continue; screenshot and record_start work again once the prompt closes.",
	input:
		"that point is inside the password manager's prompt, which is not yours to drive, so nothing was dispatched. Input at any point outside the prompt, and selector-based click and type, still work.",
	key: "a key with no target would go to the password manager's prompt, which has focus, so nothing was pressed. Pass a selector or ref to press it on a page element instead.",
};

const UNMEASURED_INPUT_MESSAGE =
	"a password manager's prompt is open in that tab and its position could not be measured, so no point in the tab can be shown to be outside it and nothing was dispatched. Selector- or ref-targeted click and type still work; positional input works again once the prompt closes.";

const INLINE_MENU_KEY_MESSAGE =
	"an inline password-manager autofill menu is open in that tab, so keyboard dispatch is paused to avoid triggering vault autofill. read, query, snapshot, scroll, click outside the menu, goto and close all continue; press works again once the menu closes.";

/** The presence-keyed refusal (`AuthRequests.quarantine`). Same typed reason as
 * the ceremony refusal, with the `action` that was refused, so an agent can
 * pick the named alternative instead of retrying. `requestId` is null for a
 * passive card or inline autofill menu, which is no request. */
export function authPromptRefusal(
	action: QuarantinedAction,
	requestId: string | null,
	/** The prompt's rect could not be measured (review U9): the point was not
	 * shown to be inside it, so the copy must not say it was, nor promise that
	 * "outside the prompt" works when no outside could be computed either. */
	unmeasured = false,
	/** An inline autofill menu (`menu.html`) is open: keyboard dispatch is
	 * paused for both targeted and targetless `press` so host-input key
	 * forwarding cannot fill vault credentials. */
	inlineMenu = false,
): BrowserHostError {
	const message =
		action === "key" && inlineMenu
			? INLINE_MENU_KEY_MESSAGE
			: unmeasured && action === "input"
				? UNMEASURED_INPUT_MESSAGE
				: QUARANTINE_MESSAGE[action];
	return new BrowserHostError("owner_refused", message, {
		reason: AUTH_REQUEST_REFUSAL_REASON,
		action,
		requestId,
	});
}

export function authRequestRefusal(
	request: PendingAuthRequestView,
	action: ConflictingAction,
): BrowserHostError {
	return new BrowserHostError(
		"owner_refused",
		`${ACTION_LABEL[action]} would cancel a passkey request the user is completing in that tab. The tab is still yours: query, read, click, type and work in other tabs all continue, and this action works again when the request ends.`,
		{ reason: AUTH_REQUEST_REFUSAL_REASON, requestId: request.requestId },
	);
}
