/**
 * Which tab a PERSON is engaging right now: the two-tier lock that decides
 * when a password manager's prompt or inline autofill document may load inside
 * an agent-owned tab (`auth-request.ts` "WHAT IS ADMITTED").
 *
 * TWO TIERS, because tab selection and page interaction have different trust
 * semantics:
 *
 *   1. TAB-LEVEL ENGAGEMENT (`tabId`, read via `has(tabId)`): gates passkey
 *      prompts (`notification.html`, `universal-sign-on.html`, native WebAuthn
 *      chooser). Set by a trusted chrome tab selection (`selected`) OR by
 *      direct human page interaction (`pagePressed`, `windowFocused` /
 *      `pageReleased`, `pageKeyPressed`).
 *   2. DIRECT PAGE INTERACTION (`pageTabId`, read via `hasPageInteraction(tabId)`):
 *      gates inline autofill UI (`menu.html`, `modal.html`). Set ONLY by real
 *      human pointer or keyboard input on the active, presented page — NEVER by
 *      `selected()` alone (canvas sync in `right-canvas.tsx` and tab-strip
 *      watching must not let an agent's own focus summon `menu.html`). Cleared
 *      whenever the agent actuates on that tab (`agentActed`), while keeping
 *      `tabId` intact so an ongoing passkey ceremony is unaffected.
 *
 * A LIVE SIGNAL, NOT A LATCH (review S4/B3). Both tiers are cleared on
 * `windowBlurred`, tab switch (`activated`), app renderer focus (`clearAll`),
 * agent navigation (`clear`), and tab close/handover (`clear`).
 *
 * FOCUS-ACQUIRING CLICK RACE: When the window is unfocused and the person
 * clicks directly into an `<input>`, Blink focuses the `<input>` on `mouseDown`
 * and 1Password can inject `menu.html` BEFORE `mouseUp` arrives. Recording
 * `awaitingFocusedRelease` on an unfocused primary `pagePressed` and promoting
 * it on `windowFocused(activePresentedTabId)` (and idempotently at
 * `will-frame-navigate` if the window is already focused) admits the menu on
 * the first click without trusting synthetic or off-screen input.
 *
 * WHY BOTH EDGES NEED `synthetic`. Electron's `before-mouse-event` and
 * `before-input-event` fire in the page's input path for DevTools CDP input
 * too (measured on Electron 45.1.0), so a trusted DOM event does not
 * distinguish human from agent. Only main knows when CDP input is in flight.
 */
export interface PagePress {
	/** An agent's CDP input command was in flight for this view. */
	synthetic: boolean;
	/** Only the primary button can complete a focus-acquiring click. */
	primary: boolean;
	windowFocused: boolean;
	/** The tab is the one the window shows. */
	active: boolean;
	/** Whether the tab's native view is presented on screen (defaults to true). */
	presented?: boolean;
}

export interface PageKey {
	/** An agent's CDP keyboard command was in flight for this view. */
	synthetic: boolean;
	windowFocused: boolean;
	/** The tab is the one the window shows. */
	active: boolean;
	/** Whether the tab's native view is presented on screen (defaults to true). */
	presented?: boolean;
}

/** Maximum window between an unfocused primary mouseDown and the resulting OS
 * window focus / mouseUp before a pending focus-acquiring press expires. */
export const FOCUS_CLICK_TTL_MS = 1_000;

export class TabEngagement {
	private tabId: number | null = null;
	private pageTabId: number | null = null;
	private awaitingFocusedRelease: { tabId: number; at: number } | null = null;

	constructor(private readonly now: () => number = Date.now) {}

	selected(tabId: number, trusted: boolean, windowFocused: boolean): void {
		if (!trusted || !windowFocused) return;
		this.awaitingFocusedRelease = null;
		this.tabId = tabId;
		// Selecting a different tab drops any prior tab's page interaction, and
		// tab-strip selection itself NEVER grants direct page interaction.
		if (this.pageTabId !== tabId) this.pageTabId = null;
	}

	pagePressed(tabId: number, press: PagePress): void {
		this.pagePointerLeft(tabId); // a new press supersedes an unfinished one
		if (press.synthetic || !press.active || press.presented === false) return;
		if (press.windowFocused) {
			this.tabId = tabId;
			this.pageTabId = tabId;
		} else if (press.primary) {
			this.awaitingFocusedRelease = { tabId, at: this.now() };
		}
	}

	/** Promote a pending focus-acquiring primary press once the window is focused
	 * and the same tab is active and presented (before mouseUp arrives).
	 * Unconditionally consumes any pending focus-click so a mismatched or stale
	 * press can never survive a window-focus transition. */
	windowFocused(activePresentedTabId: number | null): void {
		const pending = this.awaitingFocusedRelease;
		this.awaitingFocusedRelease = null;
		if (pending === null || activePresentedTabId === null) return;
		const elapsed = this.now() - pending.at;
		if (
			pending.tabId === activePresentedTabId &&
			elapsed >= 0 &&
			elapsed <= FOCUS_CLICK_TTL_MS
		) {
			this.tabId = activePresentedTabId;
			this.pageTabId = activePresentedTabId;
		}
	}

	pageReleased(tabId: number, release: PagePress): void {
		const pending = this.awaitingFocusedRelease;
		if (pending?.tabId !== tabId) return;
		// Consume even an invalid or expired release: a trailing input edge cannot
		// re-use this press, nor can a release alone grant engagement.
		this.awaitingFocusedRelease = null;
		const elapsed = this.now() - pending.at;
		if (
			elapsed >= 0 &&
			elapsed <= FOCUS_CLICK_TTL_MS &&
			release.primary &&
			!release.synthetic &&
			release.windowFocused &&
			release.active &&
			release.presented !== false
		) {
			this.tabId = tabId;
			this.pageTabId = tabId;
		}
	}

	pageKeyPressed(tabId: number, key: PageKey): void {
		if (
			!key.synthetic &&
			key.windowFocused &&
			key.active &&
			key.presented !== false
		) {
			this.awaitingFocusedRelease = null;
			this.tabId = tabId;
			this.pageTabId = tabId;
		}
	}

	/** An agent is about to actuate on this tab: revoke direct human page
	 * interaction (and any pending focus-acquiring press) so the agent's own
	 * DOM focus cannot inherit a stale human click to summon `menu.html`. Keeps
	 * tab-level `tabId` intact so an active passkey ceremony is undisturbed. */
	agentActed(tabId: number): void {
		if (this.pageTabId === tabId) this.pageTabId = null;
		this.pagePointerLeft(tabId);
	}

	/** Release outside the page may never reach its native input observer. */
	pagePointerLeft(tabId: number): void {
		if (this.awaitingFocusedRelease?.tabId === tabId)
			this.awaitingFocusedRelease = null;
	}

	activated(tabId: number | null, presented = true): void {
		if (!presented) {
			this.clearAll();
			return;
		}
		if (this.tabId !== tabId) this.tabId = null;
		if (this.pageTabId !== tabId) this.pageTabId = null;
		if (this.awaitingFocusedRelease?.tabId !== tabId)
			this.awaitingFocusedRelease = null;
	}

	/** The person left the app: engagement is not carried across the absence. */
	windowBlurred(): void {
		this.clearAll();
	}

	clear(tabId: number): void {
		if (this.tabId === tabId) this.tabId = null;
		if (this.pageTabId === tabId) this.pageTabId = null;
		this.pagePointerLeft(tabId);
	}

	clearAll(): void {
		this.tabId = null;
		this.pageTabId = null;
		this.awaitingFocusedRelease = null;
	}

	has(tabId: number): boolean {
		return this.tabId === tabId;
	}

	hasPageInteraction(tabId: number): boolean {
		return this.pageTabId === tabId;
	}
}
