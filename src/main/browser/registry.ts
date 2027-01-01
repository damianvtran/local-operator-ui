import { randomBytes, randomUUID } from "node:crypto";
import { ArmedWindows } from "./actions/armed-window";
import type { DriveableView } from "./electron-types";
import { BrowserHostError } from "./errors";
import type {
	ConflictingAction,
	QuarantinedAction,
} from "./extensions/auth-request";
import {
	displayTitleFor,
	displayUrlFor,
	isInternalDocument,
	trackInternalPages,
} from "./internal-pages";
import type { PersistedTab } from "./session-store";
import type { SnapshotRef } from "./vendor/driver/ax-compact";

/**
 * The tab registry: the main process's one truth about what browser tabs exist.
 *
 * Design: docs/design/ui-browser-tab.md 6.2 (the registry), 6.3 (ownership and
 * hand-over), 6.4 (concurrency), 6.5 (caps), 7.3 (restore and stale handles).
 *
 * WHY one Map here and no parallel truth in the renderer: two actors address the
 * same tabs — the user through the chrome, an agent through the session leg — and
 * two registries that can disagree is how a tab gets closed twice, or a handle
 * keeps naming a tab that is gone. The renderer gets a projection over IPC and
 * sends intents; every decision is made here.
 *
 * WHY the token is `ui:<tabId>:<nonce>` and not the tabId: the tabId is a name,
 * the nonce is the capability. An agent that learns a tab's number by listing
 * tabs must not thereby be able to drive it (the extension makes the same
 * argument at `commands/nav.ts:169`, and the session redacts handles for exactly
 * this reason). A token with a wrong or stale nonce is refused, and that refusal
 * is what makes "handed to you" a real transfer rather than a courtesy.
 */

/** What a tab's owner is. A restored tab is always `user` (design 7.3). */
export type TabOwner = "user" | "agent";

/** A rectangle in CSS pixels, as the renderer measures its content area. */
export interface ContentRect {
	x: number;
	y: number;
	width: number;
	height: number;
	/** Corner clip radius in DIPs applied via `WebContentsView.setBorderRadius`
	 * while presented so the native view matches `--workspace-frame-radius`
	 * without a DOM padding moat. */
	borderRadius?: number;
}

/** The post-layout observation the fourth constructor callback receives.
 *
 * Deliberately COPIED (`contentRect` is a fresh object and the fields are
 * primitives): an observer must not be able to mutate the registry's live
 * rectangle, and a later pass must not rewrite a snapshot already delivered. */
export interface LayoutSnapshot {
	activeTabId: number | null;
	/** The active tab's own presentation bit after this pass. */
	presented: boolean;
	/** Browser chrome may be visible over an empty/start canvas without a page. */
	chromeVisible: boolean;
	contentRect: ContentRect | null;
	/** Monotone per registry, so a consumer can tell "another pass" from "a pass
	 * with the same values" without diffing objects. */
	revision: number;
}

export interface TabRecord {
	/** Host-minted, monotonic, stable for the tab's life. The `<n>` in the
	 * surface token; the only id either actor is shown. */
	tabId: number;
	view: DriveableView;
	owner: TabOwner;
	/** Which lop session owns it, when `owner === "agent"`. */
	sessionId: string | null;
	/**
	 * The conversation the tab was OPENED IN, which a hand-over does not move and a
	 * revocation restores (design §5.1 row 6 / open question 2(b); review round 1, Q2).
	 *
	 * WHY ITS OWN FIELD rather than reading `handedTo` before nulling it: `sessionId`
	 * is a SCOPING field — `tabsInScope`, the `tabs` listing's ownership check and
	 * `mayDrive` all read it — so a revocation that set it to null deleted the fact that
	 * the tab belongs to a conversation, and the user's tab left `This conversation`
	 * and reappeared under `No conversation` for no reason the user could see. The home
	 * is set once at `create` (the session id the host was created with, or null for the
	 * route and a draft, which have no conversation) and is never rewritten: a
	 * hand-over makes a tab an agent's without changing where it lives, so revoking it is
	 * a true inverse.
	 *
	 * A restored tab's home is null for the same reason its `sessionId` is (`restored`
	 * below): a tab that comes back from `session.json` is the user's full stop, and the
	 * file carries no conversation for it (design 7.3).
	 */
	homeSessionId: string | null;
	/** The capability. Null for a user tab that was never handed over, and null
	 * for EVERY restored tab (design 7.3: a nonce is never re-issued across a
	 * restart). */
	nonce: string | null;
	/** The session a user tab has been handed to (design 6.3), or null. */
	handedTo: string | null;
	/**
	 * The session whose page opened this tab by a link (`target=_blank`, a
	 * `noopener` window.open), or null. Set only for an AGENT-owned opener.
	 *
	 * WHY it is its own field and not `handedTo`: a hand-over forces
	 * `owner: "user"` creation, which activates the tab (an agent's tab must
	 * not — design 11.4), and `handedTo` also drives revocation. This tab was
	 * never the user's; the ownership ledger's `mayAdopt` reads this so the
	 * opening session can `open tab=<handle>` it. In memory only, like `nonce`.
	 */
	openedBy: string | null;
	/** The tab whose page opened this one, for the per-opener bound. Null for a
	 * tab nobody's link opened. */
	openedByTab: number | null;
	/**
	 * The owner this tab had BEFORE its first hand-over — "user" for a tab the
	 * user opened, "agent" for one an agent did — pinned at that moment and never
	 * rewritten by later re-hands; null while the tab has never been handed over.
	 *
	 * WHY IT HAS TO BE ITS OWN FIELD (review round 1, m-2): the quit-time capture
	 * decides which rows may be skipped as agent cruft at the restore boundary,
	 * and `handedTo` cannot answer "was this the user's tab?" — `handOver`
	 * supports re-handing an AGENT tab to another session (the cap does not
	 * change), so a predicate keyed on `handedTo !== null` would write an agent's
	 * tab as the user's and launder it past the sweep. This field is the
	 * pre-hand-over fact the capture keys on (`session-store.ts`);
	 * `revokeHandOver` clears it with the capability, so the next hand-over pins
	 * the owner again from whatever the tab is then.
	 */
	handedFrom: TabOwner | null;
	restored: boolean;
	/**
	 * The `session.json` row a restored tab was allocated from, kept until the tab
	 * has a history of its own.
	 *
	 * WHY the record carries it (review round 2, B2): a restored view has NO
	 * history until its page commits, so a capture taken in that window — the
	 * restore's own change notification, or a quit a second after launch — used to
	 * find nothing for that tab and write a session file without it. The tab was
	 * then dropped for good by the next write. `captureTabs` consults this row as
	 * the fallback for a tab whose live history is not restorable yet, so no
	 * capture can be a partial one. It is dropped with the record, and it holds
	 * URLs and page state only: nothing here is authority (design 7.3 — a restored
	 * tab has no nonce and never regains one).
	 */
	restoreRow?: PersistedTab;
	/**
	 * True while a restored tab sits on its initial `about:blank` view waiting
	 * for first presentation (or an explicit reload/history/hand-over) before
	 * calling `navigationHistory.restore()`. Keeping unpresented restored tabs
	 * dormant prevents closed-panel tabs from burning background CPU/GPU while
	 * keeping `backgroundThrottling: false` intact for live pages.
	 */
	restorePending?: boolean;
	/**
	 * True between triggering lazy hydration and the restored document's first
	 * `did-navigate` commit (or settlement/failure). Lets projections hold the
	 * saved URL/title/navigation flags across the provisional `about:blank` gap
	 * without flickering to "New tab".
	 */
	restoreHydrating?: boolean;
	createdAt: number;
	lastUsedAt: number;
	/** The navigation epoch refs are stamped with, and the current ref table for
	 * this tab. Per-TAB, not global: one tab's snapshot must never supply
	 * another tab's click target (the extension's `state.ts` keeps refs per
	 * surface for the same reason). */
	epoch: number;
	/** Same-document URL changes invalidate refs, not document-scoped consent. */
	documentEpoch: number;
	/** Mirrors what `applyLayout` last told the view. The capture path branches on
	 * this because Electron's `View` has no visibility getter to read back. */
	presented: boolean;
	refs: Record<string, TabRef>;
	/** Ownership-journal linkage for the `owner_*` methods, empty for a tab
	 * opened without an allocation. */
	allocationId: string;
	/** A close that could not complete is a retryable obligation, never proof
	 * the view is gone. */
	cleanupPending?: boolean;
	/**
	 * Set on a USER tab the host opened because the operator approved a site an
	 * agent asked for (`BrowserHost.respondToConsent`), and null everywhere else.
	 *
	 * WHY IT EXISTS: before this, Allow wrote a grant and nothing navigated, so an
	 * agent that asked the operator to "approve and sign in" left them with no page
	 * to sign in on. The host now opens the approved page in a tab the OPERATOR owns
	 * (so the agent cannot read credentials being typed, and opener popups such as
	 * an MSAL sign-in are not held as an agent tab's), and this marker is what lets
	 * the requesting session's next plain `open url=<same origin>` take that tab
	 * over where it stands instead of opening a second one (`actions/tabs.ts`).
	 *
	 * It is a PICKUP RIGHT, not a capability: the tab has no nonce while it is set,
	 * the session sees only a redacted handle, and the pickup still runs ordinary
	 * admission. In memory only (never persisted, like `nonce`), bounded by
	 * `expiresAt` (the access-result TTL), and cleared on pickup or hand-over.
	 */
	approvalPickup?: ApprovalPickup | null;
}

/** See `TabRecord.approvalPickup`. `requester` is the full `session:<id>`
 * identity that raised the request; `origin` is the exact origin approved. */
export interface ApprovalPickup {
	requester: string;
	origin: string;
	expiresAt: number;
}

/** A snapshot ref as this host stores it: the vendored `SnapshotRef` plus where
 * the node lives when it came from a frame's own AX tree. Extended HERE rather
 * than in `vendor/driver/ax-compact.ts`, which is hash-pinned to the extension's
 * copy (scripts/check-vendored.mjs); the ref NAME stays `e<n>`, so the wire and
 * the extension's contract are unchanged. Both fields optional: a ref without
 * them is a top-document ref, exactly as before. */
export interface TabRef extends SnapshotRef {
	/** The frame's target id when its document is out of process (ARCH-1). */
	frameId?: string;
	/** The frame document's origin, reported back as `frame_origin`. */
	frameOrigin?: string;
}

/** Signed 32-bit integer ceiling matching Electron's `WebContentsView.setBorderRadius`
 * and `Rectangle` bounds (`address-overlay.ts`). Values above this throw `TypeError`
 * inside Electron's native binding. */
export const DIP_INT32_MAX = 2 ** 31 - 1;

/** Hard ceiling on concurrently-driven AGENT tabs, mirroring the extension's
 * `MAX_SURFACES = 8` (`extension/src/state.ts:12`).
 *
 * The reasoning transfers unchanged: parallel sessions each open their own tab,
 * and nothing else bounds how many an agent fleet can open.
 *
 * User tabs have no cap of THIS kind — no number bounds how many the operator may
 * hold — but they are not "uncapped" either, which is what this comment used to
 * say while the popup route relied on it. The bound that exists is on the one path
 * where the operator is not the one asking: a page in their own tab may not spawn
 * link tabs without bound (`MAX_USER_LINK_TABS_PER_VIEW`, `popups.ts`) and may not
 * spawn them from a link tab at all. Design 6.5's "a user opening a dozen tabs is
 * their business" is about acts the USER takes; a page's loop is not one. */
export const MAX_AGENT_TABS = 8;

/** Background rendering must not depend on a foreground route's measurement.
 * The fleet cap and bounded viewport bound raster memory without activating views. */
export const BACKGROUND_VIEWPORT: ContentRect = {
	x: 0,
	y: 0,
	width: 1280,
	height: 720,
};

/** How many nonce characters a redacted handle shows. Enough to prefix-match
 * your own token against a listing entry, far too few to reconstruct the 32-hex
 * nonce (26 characters of entropy stay hidden). */
const REDACTED_NONCE_CHARS = 6;

/** The surface-token prefix this host owns. `ui:` is the design's choice
 * (10.5); `bridge:` belongs to the extension and `cmux` to the panel. */
export const SURFACE_PREFIX = "ui";

export interface ParsedSurface {
	tabId: number;
	nonce: string;
}

/**
 * Resolve the active entry index for a persisted tab row, falling back to the
 * last entry when `activeIndex` is absent or out of bounds (including synthetic
 * test rows that omit `activeIndex` in favor of `index`), or `-1` when empty.
 */
export function restoreEntryIndex(row: PersistedTab): number {
	if (!row.entries.length) return -1;
	if (
		typeof row.activeIndex === "number" &&
		Number.isInteger(row.activeIndex) &&
		row.activeIndex >= 0 &&
		row.activeIndex < row.entries.length
	) {
		return row.activeIndex;
	}
	return row.entries.length - 1;
}

/**
 * The saved navigation entry to project while a restored tab is still dormant
 * (`restorePending`) or hydrating before commit (`restoreHydrating`).
 */
export function deferredRestoreEntry(
	record: Pick<TabRecord, "restoreRow" | "restorePending" | "restoreHydrating">,
): PersistedTab["entries"][number] | null {
	if (
		!record.restoreRow ||
		(!record.restorePending && !record.restoreHydrating)
	) {
		return null;
	}
	const index = restoreEntryIndex(record.restoreRow);
	return index >= 0 ? (record.restoreRow.entries[index] ?? null) : null;
}

/**
 * The display URL for a tab across chrome projections, agent listings, and
 * user-initiated URL copies (`rememberClosed`, `duplicate`). Reads the deferred
 * restore entry while the view is dormant or still on provisional `about:blank`
 * during hydration; returns `""` once the view is destroyed.
 */
export function recordDisplayUrl(record: TabRecord): string {
	const contents = record.view.webContents;
	if (contents.isDestroyed()) return "";
	const live = displayUrlFor(contents);
	if (record.restorePending) {
		return deferredRestoreEntry(record)?.url ?? live;
	}
	if (record.restoreHydrating && (!live || live === "about:blank")) {
		return deferredRestoreEntry(record)?.url ?? live;
	}
	return live;
}

/**
 * The display title for a tab. While dormant or still untitled during lazy
 * hydration, projects the saved title (ignoring `"about:blank"`) or falls back
 * to the saved URL so the tab strip never degrades a dormant tab to `"New tab"`.
 */
export function recordDisplayTitle(record: TabRecord): string {
	const contents = record.view.webContents;
	if (contents.isDestroyed()) return "";
	const live = displayTitleFor(contents);
	if (
		record.restorePending ||
		(record.restoreHydrating && (!live || live === "about:blank"))
	) {
		const saved = deferredRestoreEntry(record);
		const savedTitle =
			saved?.title && saved.title !== "about:blank" ? saved.title : "";
		return savedTitle || saved?.url || live;
	}
	return live;
}

/** The surface token for a tab, or null for one that has no capability yet. */
export function surfaceToken(record: TabRecord): string | null {
	if (!record.nonce) return null;
	return `${SURFACE_PREFIX}:${record.tabId}:${record.nonce}`;
}

/** The surface-token grammar, anchored. Module scope: it is tested on every
 * command that carries a handle. */
const SURFACE_TOKEN = /^ui:(\d+):([A-Za-z0-9_-]+)$/;

export function parseSurface(token: unknown): ParsedSurface | null {
	if (typeof token !== "string") return null;
	// Anchored, and split on the FIRST two colons only: a nonce cannot contain
	// one, and a permissive match would let `ui:1:abc:def` name tab 1.
	const match = SURFACE_TOKEN.exec(token);
	if (!match) return null;
	const tabId = Number(match[1]);
	if (!Number.isSafeInteger(tabId)) return null;
	return { tabId, nonce: match[2] };
}

/** A display-safe form of a handle: `ui:<tabId>:<nonce[0..6]>…`.
 *
 * Every handle that leaves this host OTHER than the caller's own `open` response
 * uses this — the `tabs` listing, the `tab_limit` refusal, the ambiguous-close
 * refusal, `status`. The full token IS the drive capability, so listing it would
 * hand every session control of every tab. The redacted prefix still lets a
 * caller recognise its OWN tab by prefix-matching the token it was given. */
export function redactToken(token: string): string {
	const parsed = parseSurface(token);
	if (!parsed) return token;
	return `${SURFACE_PREFIX}:${parsed.tabId}:${parsed.nonce.slice(0, REDACTED_NONCE_CHARS)}…`;
}

/** Whether `fullToken` (a caller's own handle) names the tab a redacted listing
 * entry describes. The trailing ellipsis marks redaction; matching is a plain
 * prefix test on the un-ellipsised part. */
export function ownsRedacted(fullToken: string, redacted: string): boolean {
	if (!redacted.endsWith("…")) return fullToken === redacted;
	return fullToken.startsWith(redacted.slice(0, -1));
}

/** The bare session id behind an identity (`session:a` -> `a`), or "" for
 * anything that is not one. */
export function sessionIdOf(identity: string): string {
	return identity.startsWith("session:")
		? identity.slice("session:".length)
		: identity === "session:"
			? ""
			: identity;
}

/**
 * Whether `requester` (`session:<id>`) may ADOPT this tab with `open tab=`: the
 * session the user handed it to, or the session whose page opened it by a link.
 * An allocated tab is never adoptable (it already belongs to an allocation), and
 * a tab no session is attached to never is either. One predicate, shared by the
 * ownership hook in `index.ts` and the tests, so the rule cannot drift.
 */
export function sessionMayAdopt(
	record: Pick<TabRecord, "handedTo" | "openedBy" | "allocationId">,
	requester: string,
): boolean {
	const session = sessionIdOf(requester);
	if (!session || record.allocationId) return false;
	return record.handedTo === session || record.openedBy === session;
}

/** Mint a surface nonce. 16 random bytes hex-encoded: the same 32-character
 * shape and entropy the extension's nonces have, so a redacted handle leaks the
 * same 26 hidden characters either way. */
function mintNonce(): string {
	return randomBytes(16).toString("hex");
}

export interface CreateTabOptions {
	owner: TabOwner;
	sessionId?: string | null;
	/** A tab whose URL is restored from `session.json`. Restored tabs are always
	 * `user`-owned and never get a nonce, whatever they were before. */
	restored?: boolean;
	/** The row this tab is restored from, when it is one. See `TabRecord`. */
	restoreRow?: PersistedTab;
	/** Defer hydrating `restoreRow` until first presentation or explicit action. */
	restorePending?: boolean;
	allocationId?: string;
	/** A user tab becomes the active one unless this is `false` — a link opened
	 * in the background (or from a tab nobody is looking at) must not switch the
	 * tab the user is on. Agent tabs never activate, whatever this says. */
	activate?: boolean;
	/** See `TabRecord.openedBy`. */
	openedBy?: string | null;
	/** See `TabRecord.openedByTab`. */
	openedByTab?: number | null;
}

export class TabRegistry {
	private readonly tabs = new Map<number, TabRecord>();
	private nextTabId = 1;
	private activeTabId: number | null = null;
	private visible = true;
	/** WHY the view is hidden when it is: the renderer is painting one of the
	 * browser's OWN state pages (start page, load failure), not an overlay that
	 * covers the chrome band. Only shortcut ownership reads this. Presentation
	 * reads `visible` alone, so a state page never makes a native view
	 * "presented"; and every report overwrites it, so a reason cannot outlive the
	 * hide it described. */
	/** Why the view is hidden for the KEYBOARD: true only while the browser's own
	 * state page is the reason, cleared when an overlay also hides it. */
	private ownPageReason = false;
	/** The browser's own content state (start page, failure), independent of any
	 * overlay also hiding the view. Controls are refused on it. */
	private ownStateContent = false;
	private contentRect: ContentRect | null = null;
	// Until ordinary geometry takes over, this rectangle does not belong to a
	// successor tab (e.g. when the target closes before the renderer sees the ack).
	private handoffRectOwner: TabRecord | null = null;
	/** Not resize counters: a new selection or a revoked native owner is a new receipt. */
	beforeSelection?: () => void;
	selectionRevision = 0;
	presentationRevision = 0;
	private layoutOwner: TabRecord | null = null;
	private layoutChromeVisible = false;
	private layoutPageVisible = false;
	/** Tabs with a command in flight, keyed by tabId. See `lane`. */
	private readonly busy = new Set<number>();
	/** The protection window an agent's click or key press opens on a tab: what
	 * it armed (the per-hop gate) stays armed until an absolute deadline, whatever
	 * commands arrive (`actions/armed-window.ts`). Here because the registry is
	 * what knows a tab is gone. */
	readonly windows = new ArmedWindows();
	private readonly epochListeners: Array<
		(tabId: number, epoch: number) => void
	> = [];
	private readonly presentedListeners: Array<(tabId: number) => void> = [];
	private readonly removedListeners: Array<(tabId: number) => void> = [];
	/** Monotone count of layout passes, for an observer that needs identity, not
	 * just values (S1's address overlay). */
	private layoutRevision = 0;

	/**
	 * The fourth callback is a post-layout observer, optional and defaulted so
	 * every existing three-argument construction is unchanged.
	 *
	 * WHY IT EXISTS: a native child positioned over a page has to know that the
	 * presented tab, its presentation bit or the content rectangle moved. Polling
	 * the registry would read a rectangle that is already stale, and `onChanged`
	 * is deliberately NOT that signal (`setContentRect` does not call it). The
	 * snapshot is copied and delivered after every pass — including null and
	 * suppressed layouts — because "nothing is presented now" is exactly when a
	 * stale overlay must hide.
	 *
	 * WHY IT CANNOT FAIL THE LAYOUT: page geometry is the product's behaviour and
	 * an observer is infrastructure around it. A throwing observer is swallowed
	 * here (the controller logs its own failure) so one experimental child can
	 * never leave pages unlaid-out.
	 */
	constructor(
		private readonly viewFactory: (
			options: CreateTabOptions,
			tabId: number,
		) => DriveableView,
		private readonly onRemove: (tabId: number, webContentsId: number) => void,
		private readonly onChanged: () => void,
		private readonly onLayout: (snapshot: LayoutSnapshot) => void = () => {},
		// Native attachment follows the same presentation decision as visibility.
		// It is part of layout (not a best-effort observer): a hidden attached view
		// can steal native input on navigation even when its DOM is never shown.
		private readonly onPresentation: (
			view: DriveableView,
			presented: boolean,
		) => boolean = () => false,
		// Runs at the top of every layout pass, with the NEW state already set but
		// before any view is hidden or detached. The live composite bridge
		// (`composite-bridge.ts`) subscribes to the page's frames here so the
		// compositor has a sink before presentation is withdrawn; an observer that
		// ran after `onPresentation` would subscribe to an already-detached view.
		private readonly onBeforeLayout: () => void = () => {},
	) {}

	/** Pending passkey requests (`extensions/auth-request.ts`), installed by the
	 * host after construction. Null refuses nothing. */
	private authRequests: {
		conflict(webContentsId: number, action: ConflictingAction): Error | null;
		/** Presence-keyed (`AuthRequests.quarantine`); optional so a gate that
		 * predates it still installs, and absent means "nothing present". */
		quarantine?(webContentsId: number, action: QuarantinedAction): Error | null;
		promptPresent?(webContentsId: number): boolean;
		inlineMenuPresent?(webContentsId: number): boolean;
		presenceEpoch?(webContentsId: number): number;
	} | null = null;

	setAuthRequestGate(gate: TabRegistry["authRequests"]): void {
		this.authRequests = gate;
	}

	/** Told when the AGENT replaces a tab's main document (`actions/gate.ts`
	 * `navigateView`); the host ends the person's engagement of that tab there
	 * (`extensions/tab-engagement.ts`, review R11). */
	private agentNavigationListener: ((tabId: number) => void) | null = null;

	setAgentNavigationListener(listener: ((tabId: number) => void) | null): void {
		this.agentNavigationListener = listener;
	}

	/** The agent is about to load a new main document into this view. */
	agentNavigating(webContentsId: number): void {
		const record = this.byWebContents(webContentsId);
		if (record) this.agentNavigationListener?.(record.tabId);
	}

	/**
	 * Refuse only the actions that would cancel a passkey request pending in this
	 * tab (`extensions/auth-request.ts`). Everything else proceeds: the tab is
	 * still the agent's while a person answers a prompt in it.
	 */
	assertNoConflictingAuthRequest(
		webContentsId: number,
		action: ConflictingAction,
	): void {
		const conflict = this.authRequests?.conflict(webContentsId, action);
		if (conflict) throw conflict;
	}

	/**
	 * Refuse an action that would take a provider prompt's pixels or drive it
	 * (`QuarantinedAction`) while one is present in this view. Presence-keyed,
	 * not request-keyed: see `extensions/auth-request.ts` "PRESENCE-KEYED".
	 */
	assertNoAuthPrompt(webContentsId: number, action: QuarantinedAction): void {
		const refusal = this.authRequests?.quarantine?.(webContentsId, action);
		if (refusal) throw refusal;
	}

	/** Whether a provider prompt frame is present in this view (fail closed on
	 * an unreadable answer, inside the gate). */
	authPromptPresent(webContentsId: number): boolean {
		return this.authRequests?.promptPresent?.(webContentsId) ?? false;
	}

	/** Whether a password manager's inline autofill menu (`menu.html`) is
	 * present in this view (fail closed on an unreadable answer, inside the
	 * gate). */
	inlineMenuPresent(webContentsId: number): boolean {
		return this.authRequests?.inlineMenuPresent?.(webContentsId) ?? false;
	}

	/** The view's provider-frame admission epoch; a capture compares it across
	 * its own await to catch an admission that landed while it was in flight. */
	authPromptEpoch(webContentsId: number): number {
		return this.authRequests?.presenceEpoch?.(webContentsId) ?? 0;
	}

	/**
	 * Run a read that does NOT go through CDP (the isolated-world scripts of
	 * `read`, `query`, `copy` and the geometry probes) and drop its answer if a
	 * passkey hold began on the tab while it ran. `requireSurface` already refused
	 * a held tab at the start; this closes the window between that check and the
	 * answer, which is the one `cdp.ts` closes for CDP commands.
	 */
	// ---- pending passkey requests (extensions/auth-request.ts) ---------------

	// ---- creation, addressing, listing ---------------------------------------

	/**
	 * Create a tab. A user tab becomes active (the user asked for it); an AGENT
	 * tab does NOT — design 11.4 requires that an agent `open` must never switch
	 * the tab the user is looking at, which is the extension's
	 * `chrome.tabs.create({active: false})` equivalent.
	 */
	create(options: CreateTabOptions): TabRecord {
		if (options.owner === "agent") this.assertAgentCapacity();
		const tabId = this.nextTabId++;
		const restored = options.restored === true;
		const record: TabRecord = {
			tabId,
			view: this.viewFactory({ ...options, restored }, tabId),
			// Design 7.3: a restored tab is the user's, full stop. An agent does not
			// silently reclaim the tab it owned in a previous app run.
			owner: restored ? "user" : options.owner,
			sessionId: restored ? null : (options.sessionId ?? null),
			// The same value `sessionId` gets at creation, kept because a hand-over
			// overwrites `sessionId` and a revocation has to put the conversation back
			// (see the field's own note).
			homeSessionId: restored ? null : (options.sessionId ?? null),
			nonce: restored || options.owner === "user" ? null : mintNonce(),
			handedTo: null,
			openedBy: restored ? null : (options.openedBy ?? null),
			openedByTab: restored ? null : (options.openedByTab ?? null),
			handedFrom: null,
			restored,
			restoreRow: options.restoreRow,
			restorePending: options.restorePending === true,
			restoreHydrating: false,
			createdAt: Date.now(),
			lastUsedAt: Date.now(),
			epoch: 0,
			documentEpoch: 0,
			presented: false,
			refs: {},
			allocationId: options.allocationId ?? "",
			approvalPickup: null,
		};
		this.tabs.set(tabId, record);
		// Internal pages are shown only for commits main armed (internal-pages.ts).
		trackInternalPages(record.view.webContents);
		// Only a USER tab may become the active one, including when nothing is active
		// yet. The earlier `activeTabId === null` form activated whichever tab was
		// created first — on a session with no user tab that is the agent's own, so the
		// agent's background tab silently became the presented one and every other tab
		// kept zero layout. The layout pass below reads this to decide presentation.
		if (record.owner === "user" && options.activate !== false) {
			this.beforeSelection?.();
			this.activeTabId = tabId;
			this.selectionRevision += 1;
		}
		this.applyLayout();
		this.onChanged();
		return record;
	}

	/** The cap check, in one place because TWO routes make a tab agent-owned:
	 * `create({owner: "agent"})` and a hand-over, which changes the owner of a tab
	 * the user created. Checking only the first let hand-overs push the
	 * agent-owned count past the cap, after which the next `open` was refused with
	 * "already driving 8 agent tabs" for tabs the user had handed over — the cap
	 * reported by `status` and the cap enforced on `open` disagreeing (N3). */
	// Public so the approval pickup in `actions/tabs.ts` can refuse at the cap
	// BEFORE it runs admission: a `once` grant spent and then refused by the
	// hand-over's own cap check would be a grant the operator gave for nothing.
	assertAgentCapacity(): void {
		if (this.agentTabCount() < MAX_AGENT_TABS) return;
		throw new BrowserHostError(
			"tab_limit",
			`this host is already driving ${MAX_AGENT_TABS} agent tabs; close one first`,
			{ limit: MAX_AGENT_TABS },
		);
	}

	/** How many open tabs were spawned by a link on `tabId` — the per-opener
	 * bound's input (`routePopup`). */
	openedTabCount(tabId: number): number {
		let count = 0;
		for (const record of this.tabs.values())
			if (record.openedByTab === tabId) count += 1;
		return count;
	}

	/**
	 * The AGENT link tabs `openerTabId` spawned that nothing has taken over: no
	 * allocation, so no ownership scope will ever close them. They are the tabs that
	 * would leak (they count toward `MAX_AGENT_TABS`, and a later session sees only a
	 * redacted handle), so they die with their opener. A tab a scope DID adopt is the
	 * scope's to close, and a user's link tab stays, as in any browser.
	 */
	unadoptedLinkTabs(openerTabId: number): TabRecord[] {
		return this.list().filter(
			(record) =>
				record.openedByTab === openerTabId &&
				record.owner === "agent" &&
				!record.allocationId &&
				// A user's link tab that was handed to a session is that session's now
				// (`handOver` makes it agent-owned with an empty allocationId): closing
				// the opener must not close a tab the user chose to share.
				record.handedTo === null,
		);
	}

	/** Resolve a tab by its own id. */
	get(tabId: number): TabRecord | undefined {
		return this.tabs.get(tabId);
	}

	list(): TabRecord[] {
		return [...this.tabs.values()].sort((a, b) => a.tabId - b.tabId);
	}

	/**
	 * The live tab the host opened for `requester`'s approved request on `origin`,
	 * or null. One predicate for the three readers (the re-approval reuse, the
	 * `opened_tab` flag on `request_access`/`await_access`, and the `open` pickup)
	 * so they cannot disagree about whether a tab is waiting.
	 *
	 * Only a tab that is STILL THE USER'S counts: once the operator hands it to
	 * anyone (`handOver` clears the marker too) or it is gone, the pickup right is
	 * spent. The marker's TTL is checked here rather than swept, because a stale
	 * marker is inert once nothing reads it as live.
	 */
	approvalPickupTab(
		requester: string,
		origin: string,
		now: number,
	): TabRecord | null {
		for (const record of this.list()) {
			const pickup = record.approvalPickup;
			if (
				pickup &&
				pickup.requester === requester &&
				pickup.origin === origin &&
				now < pickup.expiresAt &&
				record.owner === "user" &&
				record.handedTo === null &&
				!record.view.webContents.isDestroyed()
			)
				return record;
		}
		return null;
	}

	/**
	 * The tab whose view owns this webContents id, if any.
	 *
	 * The passkey chooser needs it to name the page a request came from: Electron
	 * hands the initiating frame, `webContents.fromFrame` turns that into a
	 * webContents, and this is the mapping from there to a tab of THIS host — the
	 * frame may belong to no tab here at all, which is why the answer is optional
	 * rather than an error.
	 */
	byWebContentsId(webContentsId: number): TabRecord | undefined {
		return this.list().find((record) => {
			// Electron detaches a WebContentsView's webContents during native
			// destruction, before all extension callbacks have drained. Read it
			// once: a late adapter callback simply belongs to no live tab.
			const contents = record.view.webContents;
			return (
				contents && !contents.isDestroyed() && contents.id === webContentsId
			);
		});
	}

	/** The tab a webContents belongs to, or null.
	 *
	 * WHY THIS EXISTS: `will-download` is a SESSION-level handler (Electron's own
	 * split, see `profile.ts`), and the only thing it hands the handler that names a
	 * tab is the WebContents that started the download. Without this lookup the
	 * host could not tell an armed tab from an unarmed one, and every download would
	 * have to be refused — which is what it did before the file-transfer feature.
	 *
	 * A linear scan is deliberate: the set is bounded by the agent-tab cap plus the
	 * user's own tabs, it runs once per download, and a second index keyed by
	 * webContents id is one more thing that can go stale when a view dies. */
	byWebContents(webContentsId: number): TabRecord | null {
		if (!Number.isSafeInteger(webContentsId)) return null;
		for (const record of this.tabs.values()) {
			if (record.view.webContents.id === webContentsId) return record;
		}
		return null;
	}

	/** Whether the browser's chrome band is the presented UI and therefore owns
	 * the native shortcut keys (Cmd+L/T/R and the rest).
	 *
	 * NOT the same fact as "the native view is visible". The browser's own state
	 * pages - start page, load-failure panel - hide the view ON PURPOSE so their
	 * DOM can paint (design 11.3), and they are still the browser the user is
	 * looking at. Reading `visible` alone dropped every chord on those two states,
	 * and on main's side the press was not even consumed, so the app menu's Reload
	 * reloaded the whole window. Only an overlay hide, or an unmounted surface (no
	 * rect), takes the chords away. The native window floor in
	 * `browserChromeOwnsChord` is untouched: this says whose keys they are, never
	 * that the window is foreground. */
	get chromeVisible(): boolean {
		return this.contentRect !== null && (this.visible || this.ownPageReason);
	}

	get activeTab(): TabRecord | null {
		return this.activeTabId === null
			? null
			: (this.tabs.get(this.activeTabId) ?? null);
	}

	agentTabCount(): number {
		return this.list().filter((record) => record.owner === "agent").length;
	}

	count(): number {
		return this.tabs.size;
	}

	/**
	 * Resolve a surface token to a live tab, or refuse.
	 *
	 * This is the fail-closed gate every agent action goes through, and its
	 * refusals are the design's contract:
	 * - malformed token → `tab_closed` ("dropped the handle"): the session's
	 *   recovery is `open`, and inventing a different code for a typo would give
	 *   it nothing to act on;
	 * - unknown tab, or a nonce that does not match → `tab_closed`. A wrong nonce
	 *   is deliberately indistinguishable from a missing tab: saying "wrong
	 *   nonce" would confirm the tab exists, which is the one thing a guessed
	 *   handle must not learn;
	 * - a view whose webContents is already destroyed → the record is dropped
	 *   here and the same refusal is returned, so a handle that outlives its view
	 *   fails instead of driving something else.
	 */
	private requireLiveSurface(token: unknown): TabRecord {
		const parsed = parseSurface(token);
		if (!parsed) {
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab is gone; dropped the handle. Use 'open' with a URL to get a new tab",
				{ reason: "malformed_handle" },
			);
		}
		const record = this.tabs.get(parsed.tabId);
		if (!record || !record.nonce || record.nonce !== parsed.nonce) {
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab is gone; dropped the handle. Use 'open' with a URL to get a new tab",
				{ reason: "unknown_handle" },
			);
		}
		if (record.view.webContents.isDestroyed()) {
			this.forget(record.tabId);
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab is gone; dropped the handle. Use 'open' with a URL to get a new tab",
				{ reason: "view_destroyed" },
			);
		}
		return record;
	}

	/** Terminal cleanup must distinguish a drive refusal from a gone surface,
	 * without giving the caller a record or making the surface driveable.
	 *
	 * A live passkey request refuses the close too (`owner_refused`, so the
	 * caller's `owner_finish` stays `pending` and retries the same allocation).
	 * Before the auth-request quarantine this came from `requireSurface`'s
	 * custody refusal; that refusal is gone (agent tabs stay usable while a
	 * prompt is up), so without this check a session ending mid-sign-in would
	 * destroy the very request the user is answering — the one action the
	 * `close` dispatch in `actions/tabs.ts` already refuses. */
	closeOwnedSurface(token: string, beforeClose: () => void): boolean {
		let record: TabRecord;
		try {
			record = this.requireLiveSurface(token);
			this.assertSurfaceDriveable(record);
			this.assertNoConflictingAuthRequest(record.view.webContents.id, "close");
		} catch (error) {
			if (error instanceof BrowserHostError) {
				if (error.code === "tab_closed") return true;
				if (error.code === "owner_refused") return false;
			}
			throw error;
		}
		beforeClose();
		this.destroy(record.tabId);
		return true;
	}

	requireSurface(token: unknown): TabRecord {
		const record = this.requireLiveSurface(token);
		this.assertSurfaceDriveable(record);
		return record;
	}

	private assertSurfaceDriveable(record: TabRecord): void {
		// The browser's own pages (lop://extensions) are management UI painted by
		// the desktop renderer; an agent may neither read nor drive them, even on a
		// tab it was handed. Every agent page action resolves its tab here.
		// Same for an extension's own page in a tab (an onboarding/sign-in page
		// opened via chrome.tabs.create, review U1): it holds vault UI.
		const documentUrl = record.view.webContents.getURL();
		if (/^chrome-extension:/i.test(documentUrl)) {
			throw new BrowserHostError(
				"owner_refused",
				"that tab is showing a browser extension's own page, which agents cannot read or drive",
				{ reason: "extension_page" },
			);
		}
		if (isInternalDocument(documentUrl)) {
			throw new BrowserHostError(
				"owner_refused",
				"that tab is showing the browser's own Extensions page, which agents cannot read or drive",
				{ reason: "internal_page" },
			);
		}
		// NOTHING IS REFUSED HERE FOR A PASSKEY PROMPT (operator requirement,
		// 2026-11-23): the reported bug was an agent tab that stopped serving its
		// agent because a password manager's prompt — often its PASSIVE autofill card
		// — was on screen. The prompt document itself is still not an agent target
		// (`actions/frames.ts` `assertNotExtensionFrame`), and the three actions that
		// would DESTROY a live request are refused where they are dispatched
		// (`actions/tabs.ts` close, `actions/page.ts` navigation, `cdp.ts`).
	}

	/** Touch a tab driven by an agent, so `tabs` can order by recency. */
	touch(record: TabRecord): void {
		record.lastUsedAt = Date.now();
	}

	// ---- hand-over (design 6.3) ---------------------------------------------

	/**
	 * Hand a user tab to a session, minting its capability.
	 *
	 * The renderer never sees the nonce: this is the ONE place renderer authority
	 * becomes agent authority, and the nonce travels to the session through
	 * `tabs`, not back through the renderer.
	 */
	handOver(tabId: number, rawSessionId: string): void {
		const record = this.tabs.get(tabId);
		if (!record) throw new BrowserHostError("tab_closed", "that tab is gone"); // Stored BARE (`a`, not `session:a`), matching what `open` writes and what a
		// session's own identity reduces to. Normalising here rather than at each
		// comparison is what keeps `tabs`'s "handed to you" marker and the ownership
		// checks from disagreeing about the same session's name.
		const sessionId = sessionIdOf(rawSessionId);
		if (!sessionId) {
			throw new BrowserHostError(
				"internal",
				"handing a tab over needs a session to hand it to",
			);
		}
		// Only a hand-over that ADDS an agent-owned tab is capped: re-handing an
		// agent tab to another session does not change the count, and refusing it
		// would make the cap visible as "this host is already driving 8 agent tabs"
		// for the one action that does not add one.
		if (record.owner !== "agent") this.assertAgentCapacity();
		// Pin what the tab was BEFORE this first hand-over, for the restore
		// boundary's capture: a re-hand must not move it, so an agent's tab that is
		// handed on stays an agent's tab in the row it writes (round 1, m-2 — the
		// capture keys on this, not on `handedTo`).
		const departedDocumentEpoch = record.documentEpoch;
		if (record.handedFrom === null) record.handedFrom = record.owner;
		// Any hand-over spends an approval pickup: the tab now belongs to whichever
		// session it went to, and a later `open` by the original requester must not
		// find it as "waiting for you".
		record.approvalPickup = null;
		record.owner = "agent";
		// `sessionId` moves to the session that now drives the tab; `homeSessionId` does
		// NOT, and deliberately: a hand-over changes who may drive a tab, not the
		// conversation the user opened it in — which is what `revokeHandOver` restores
		// (review round 1, Q2).
		record.sessionId = sessionId;
		record.handedTo = sessionId;
		record.nonce = mintNonce();
		record.allocationId = "";
		this.bumpEpoch(record.tabId);
		this.ownerChanged?.(record, departedDocumentEpoch);
		this.onChanged();
	}

	/** Runs after authority and epoch change. The previous document epoch is
	 * captured before the bump so its listeners may start new work without that
	 * work being mistaken for a departing request. */
	ownerChanged:
		| ((record: TabRecord, departedDocumentEpoch: number) => void)
		| null = null;

	/** Revoke a hand-over: nulls the nonce, so the session's next action on that
	 * handle gets the ordinary `tab_closed` refusal, and puts the tab back in the
	 * conversation the user opened it in.
	 *
	 * THE ATTRIBUTION COMES BACK, NOT JUST THE OWNERSHIP (review round 1, Q2): the
	 * revocation used to null `sessionId` outright, which took the tab out of the
	 * conversation it was opened in (`tabsInScope` reads that field, and so does the
	 * conversation's own tab count) — so revoking a hand-over silently lost the
	 * conversation, and the design's §5.1 row 6 says a revoke is a true inverse. The
	 * ownership and the capability still go, and `mayDrive` still refuses without the
	 * nonce. A tab with no home (the route, a draft, a restored tab) still lands on
	 * `null`, which is the behaviour it always had. */
	revokeHandOver(tabId: number): void {
		const record = this.tabs.get(tabId);
		// Repeating a revoke on a user's tab doesn't end its document generation.
		if (!record || record.owner === "user") return;
		const departedDocumentEpoch = record.documentEpoch;
		record.nonce = null;
		record.owner = "user";
		record.sessionId = record.homeSessionId;
		record.handedTo = null;
		// The pinned pre-hand-over owner goes with the capability: the next
		// hand-over pins it again from whatever the tab is then.
		record.handedFrom = null;
		record.allocationId = "";
		this.bumpEpoch(record.tabId);
		this.ownerChanged?.(record, departedDocumentEpoch);
		this.onChanged();
	}

	/** Whether a session may drive this tab: its own agent tab, or one handed to
	 * it. Nothing else — a user tab with no hand-over has no nonce to present. */
	mayDrive(record: TabRecord, sessionId: string): boolean {
		return record.sessionId === sessionId && record.nonce !== null;
	}

	// ---- navigation epochs ---------------------------------------------------

	/**
	 * Bump a tab's navigation epoch and drop its refs.
	 *
	 * Called on every top-level navigation (agent `open`/`goto` AND the user
	 * typing a URL, per design 6.4). It is what makes concurrent interaction safe
	 * rather than merely untested: a ref taken before the navigation belongs to a
	 * document that no longer exists, and `resolveRef` refuses it with
	 * `element_not_found` instead of clicking whatever now occupies that
	 * position.
	 */
	bumpEpoch(tabId: number, newDocument = true): void {
		const record = this.tabs.get(tabId);
		if (!record) return;
		record.epoch += 1;
		if (newDocument) record.documentEpoch += 1;
		// The refs are deliberately KEPT, not cleared. Clearing them would also make
		// the old refs unusable, but it would do so by making them indistinguishable
		// from a ref that never existed — and the more useful refusal is the one that
		// says why: "the page navigated since that snapshot". The table is replaced
		// wholesale by the next snapshot, so keeping it costs one snapshot's worth of
		// bookkeeping.
		for (const listener of this.epochListeners) listener(tabId, record.epoch);
	}

	/** Observe epoch changes (the CDP driver uses one to re-arm per-navigation
	 * event capture without the registry knowing what CDP is). */
	onEpoch(listener: (tabId: number, epoch: number) => void): void {
		this.epochListeners.push(listener);
	}

	/** Observe when a tab is presented by `applyLayout`, after bounds, visibility,
	 * native attachment, and `onLayout` have all completed. Used by `BrowserHost`
	 * to lazily hydrate dormant restored tabs on first presentation. */
	onPresented(listener: (tabId: number) => void): void {
		this.presentedListeners.push(listener);
	}

	/** Observe when a tab is dropped from the registry (single close, batch close,
	 * or destroyed-view cleanup) so host-side per-tab maps cannot leak. */
	onTabRemoved(listener: (tabId: number) => void): void {
		this.removedListeners.push(listener);
	}

	// ---- per-tab command lane (design 6.4) -----------------------------------

	/**
	 * Run `fn` as the sole command on this tab, or refuse with `busy`.
	 *
	 * Serialised PER TAB, across sessions: the session side already serialises
	 * per session, but two sessions can target different tabs and one session can
	 * target one tab, so the host owns this queue. A second command on a busy tab
	 * is NOT quietly queued — it gets `busy` with the existing "retry this action
	 * once" copy, because a silent queue turns a 30 s budget into an unbounded
	 * wait and the agent has no way to tell the difference from a slow page.
	 */
	async lane<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
		if (this.busy.has(tabId)) {
			throw new BrowserHostError(
				"busy",
				"this browser tab is busy with another command; retry this action once",
				{ tab: tabId },
			);
		}
		this.busy.add(tabId);
		try {
			return await fn();
		} finally {
			this.busy.delete(tabId);
		}
	}

	/** Whether a command holds this tab's lane right now. A read for callers
	 * that must not act on a tab an agent is driving (the passkey-continue
	 * refresh, `passkey-continue-link.ts`) and that would rather skip than queue
	 * or be refused mid-way. */
	isBusy(tabId: number): boolean {
		return this.busy.has(tabId);
	}

	// ---- layout, visibility, activation --------------------------------------

	/** The renderer owns presentation geometry, not whether a background renderer
	 * has a viewport. Inactive views keep bounded default dimensions independently
	 * of this rectangle, so agent actions never require a route or focus change.
	 *
	 * A NULL rect still hides every view, and that is a correctness requirement
	 * rather than a tidy-up: the browser surface is a ROUTE, so navigating away
	 * unmounts the only thing that knows where the view belongs. Without this, the
	 * last rect would stay applied and the native view would go on painting over
	 * the chat route — the one failure mode that makes this feature look like a
	 * hijacked window. Visiting the route again reports a fresh rect and restores
	 * it. A null rect is also how the caller hides the view at teardown, so it must
	 * never be swallowed on the way here (see `use-browser-chrome`). */
	setContentRect(rect: ContentRect | null): void {
		this.handoffRectOwner = null;
		this.contentRect = rect;
		this.applyLayout();
	}

	/** One layout pass for both the validated record and its first real rect.
	 * Neither an old rect nor the previously selected tab may be presented by it. */
	presentHandoff(record: TabRecord, rect: ContentRect): boolean {
		if (this.tabs.get(record.tabId) !== record) return false;
		const previousId = this.activeTabId;
		this.activeTabId = record.tabId;
		this.handoffRectOwner = record;
		this.visible = true;
		this.ownPageReason = false;
		this.ownStateContent = false;
		this.contentRect = rect;
		let attached = false;
		try {
			attached = this.applyLayout(record);
		} finally {
			if (!attached) {
				this.activeTabId = previousId;
				this.setContentRect(null);
			}
		}
		return attached;
	}

	/** Only the guarded attachment can be rolled back; a later selection wins. */
	cancelHandoff(record: TabRecord, previousId: number | null): void {
		if (this.handoffRectOwner !== record) return;
		if (this.activeTabId === record.tabId)
			this.activeTabId =
				previousId !== null && this.tabs.has(previousId) ? previousId : null;
		this.setContentRect(null);
	}

	/** After acknowledgment the live surface resumes ordinary layout. */
	confirmHandoff(record: TabRecord): boolean {
		if (this.handoffRectOwner !== record || !record.presented) return false;
		this.handoffRectOwner = null;
		return true;
	}

	/** Full-window overlays hide the view (design 11.3): a native view paints
	 * above all DOM, so an overlay is invisible unless the view goes away.
	 *
	 * `ownPage` separates the two reasons a hide can have, because they mean
	 * opposite things for the KEYBOARD: an overlay (dialog, menu, picker) owns it,
	 * while the browser's own start page / failure panel does not - that surface is
	 * still the browser, and `chromeVisible` keeps its shortcuts. Normalised
	 * against `visible` so the invariant held is "a reason only exists while the
	 * view is hidden", never two facts that disagree. */
	setViewVisible(
		visible: boolean,
		ownPage = false,
		ownStatePage = ownPage,
	): void {
		this.visible = visible;
		this.ownPageReason = !visible && ownPage;
		this.ownStateContent = !visible && ownStatePage;
		this.applyLayout();
	}

	/**
	 * Whether an APP OVERLAY (menu, dialog, picker) is what hides this tab's view.
	 *
	 * The page is still the active, laid-out tab - our own chrome asked the view to
	 * stand down so a DOM panel could be seen - and the difference matters to
	 * `controlPage`: Find/Print/Reset zoom are chrome-initiated commands on the
	 * page, and "hidden so our menu is visible" must not read as "this tab is
	 * gone" (QA Q2-F1). A route teardown drops `contentRect` and an own-state page
	 * (start/failure) sets `ownStateContent`, so neither qualifies — and it stays
	 * set while an overlay hides the same page (QA Q3-1).
	 */
	hiddenByOverlay(tabId: number): boolean {
		const record = this.tabs.get(tabId);
		if (!record || record.tabId !== this.activeTabId) return false;
		return this.contentRect !== null && !this.visible && !this.ownStateContent;
	}

	/** A copy of the renderer-reported content rect, or null (route torn down). */
	get presentationContentRect(): ContentRect | null {
		const rect = this.contentRect;
		return rect
			? {
					x: rect.x,
					y: rect.y,
					width: rect.width,
					height: rect.height,
					...(rect.borderRadius !== undefined
						? { borderRadius: rect.borderRadius }
						: {}),
				}
			: null;
	}

	activate(tabId: number): void {
		if (!this.tabs.has(tabId)) return;
		this.beforeSelection?.();
		// Even reselecting this very row is a deliberate replacement of a pending Ask.
		this.selectionRevision += 1;
		if (this.handoffRectOwner) {
			this.handoffRectOwner = null;
			this.contentRect = null;
		}
		this.activeTabId = tabId;
		this.applyLayout();
		this.onChanged();
	}

	private applyLayout(expectedAttachment?: TabRecord): boolean {
		const active =
			this.activeTabId === null ? null : this.tabs.get(this.activeTabId);
		if (this.handoffRectOwner && this.handoffRectOwner !== active) {
			this.handoffRectOwner = null;
			this.contentRect = null;
		}
		const chromeVisible = this.chromeVisible;
		const pageVisible = this.visible && this.contentRect !== null;
		if (
			this.layoutOwner !== (active ?? null) ||
			this.layoutChromeVisible !== chromeVisible ||
			this.layoutPageVisible !== pageVisible
		) {
			this.presentationRevision += 1;
			this.layoutOwner = active ?? null;
			this.layoutChromeVisible = chromeVisible;
			this.layoutPageVisible = pageVisible;
		}
		let attached = false;
		try {
			this.onBeforeLayout();
		} catch {
			// Same rule as `onLayout`: an observer must never interrupt page layout.
		}
		for (const record of this.tabs.values()) {
			const isActive = record === active;
			record.presented = isActive && this.visible && this.contentRect !== null;
			record.view.setBounds(
				isActive && this.contentRect
					? {
							x: this.contentRect.x,
							y: this.contentRect.y,
							width: this.contentRect.width,
							height: this.contentRect.height,
						}
					: BACKGROUND_VIEWPORT,
			);
			const rawRadius =
				record.presented && this.contentRect
					? this.contentRect.borderRadius
					: 0;
			const radius =
				typeof rawRadius === "number" &&
				Number.isFinite(rawRadius) &&
				rawRadius > 0
					? Math.min(DIP_INT32_MAX, Math.round(rawRadius))
					: 0;
			record.view.setBorderRadius?.(radius);
			record.view.setVisible(record.presented);
			const nativeAttached = this.onPresentation(record.view, record.presented);
			if (record === expectedAttachment && record.presented)
				attached = nativeAttached === true;
		}
		this.layoutRevision += 1;
		const rect = this.contentRect;
		try {
			this.onLayout({
				activeTabId: this.activeTabId,
				presented: active?.presented === true,
				chromeVisible: this.chromeVisible,
				contentRect: rect
					? {
							x: rect.x,
							y: rect.y,
							width: rect.width,
							height: rect.height,
							...(rect.borderRadius !== undefined
								? { borderRadius: rect.borderRadius }
								: {}),
						}
					: null,
				revision: this.layoutRevision,
			});
		} catch {
			// An observer must never interrupt page layout. The controller logs its
			// own failures; this catch is the load-bearing last resort.
		}
		if (active?.presented) {
			for (const listener of this.presentedListeners) {
				try {
					listener(active.tabId);
				} catch {
					// Same rule as `onLayout`: a presentation observer must never
					// interrupt page layout.
				}
			}
		}
		return attached;
	}

	// ---- removal -------------------------------------------------------------

	/**
	 * Drop one tab's record WITHOUT notifying: the registry-local half of every removal.
	 *
	 * EXTRACTED FROM `forget` FOR `destroyMany` (design R5), and the split is what makes a
	 * batch one change rather than N: `destroyMany` drops every record first, then runs
	 * ONE `applyLayout()` and ONE `onChanged()`, and the notify-free half is the only way
	 * to do that without N full state builds, N IPC broadcasts and N `session.json`
	 * writes — which is what N sequential closes cost today (`host.closeTab` →
	 * `registry.destroy` → `onChanged` per tab).
	 */
	private drop(tabId: number): TabRecord | undefined {
		const record = this.tabs.get(tabId);
		if (!record) return undefined;
		this.tabs.delete(tabId);
		for (const listener of this.removedListeners) {
			try {
				listener(tabId);
			} catch {
				// A removal observer must never leave a closed tab partially dropped.
			}
		}
		// A closed tab has no page left to protect: its window ends now (the
		// releases tolerate a destroyed view).
		void this.windows.end(tabId);
		if (this.activeTabId === tabId) {
			this.beforeSelection?.();
			this.selectionRevision += 1;
			// The successor must be a USER tab, for the same reason `create` only ever
			// activates one (see above): `list().at(-1)` with no owner filter handed the
			// presented surface to an AGENT tab as soon as the user closed their own
			// active tab — active AND `presented`, laid out with the content rect — which
			// is exactly the state the rule on `create` names as the bug (review round 1,
			// R3). "Last" keeps the previous preference (most recently created) and the
			// filter narrows it to the tabs that may hold presentation at all; with no
			// user tab left nothing is presented and every agent tab stays a bounded
			// background view.
			this.activeTabId =
				this.list()
					.filter((candidate) => candidate.owner === "user")
					.at(-1)?.tabId ?? null;
		}
		return record;
	}

	/**
	 * Drop a tab and hand its webContents id to `onRemove`, which is where the
	 * debugger session, the log buffer and the child view are released.
	 *
	 * `forget` is the registry-local half PLUS the notification: `drop` above removes the
	 * record, and this runs the one `applyLayout()`/`onChanged()` pair every single-tab
	 * removal has always run. It is what `destroy` below and the fail-closed handle check
	 * use (where the caller has no cleanup work to do — the webContents is already
	 * destroyed), while `destroyMany` uses `drop` for the same reason one level down: it
	 * wants N removals under ONE notification rather than N of each.
	 *
	 * WHAT IT IS NOT, because this file is where a reader learns which removal path
	 * notifies and it used to say the opposite of `drop`'s note (review round 1, A8):
	 * `forget` is NOT the registry-local half — `drop` above is — and a caller that wants
	 * the removal without the notification wants `drop`.
	 */
	forget(tabId: number): TabRecord | undefined {
		const record = this.drop(tabId);
		if (!record) return undefined;
		this.applyLayout();
		this.onChanged();
		return record;
	}

	/**
	 * Close SEVERAL tabs as one change: the registry half of the renderer's bulk closes
	 * (design R5).
	 *
	 * WHY ONE INTENT RATHER THAN N `destroy` CALLS, in the order the design weighs it:
	 *
	 * 1. "Close all tabs in this conversation" cannot be expressed as a list without
	 *    racing. A list computed from a projection the renderer read up to seconds ago
	 *    misses a tab an agent opened in that conversation in the meantime, and the user
	 *    pressed something that said ALL. (The renderer resolves that mode HERE, at
	 *    execution time, for exactly this reason.)
	 * 2. N round trips are N full `chromeState()` builds, N IPC broadcasts and N
	 *    `session.json` writes, each of which re-renders the strip. A batch is one of
	 *    each.
	 * 3. `destroy` is synchronous and the chrome's closes do not take the per-tab lane
	 *    (`registry.lane` is the dispatcher's), so there is no interleaving to reason
	 *    about within one intent — and N separate intents are N separate windows in which
	 *    an agent can create a tab. One intent, one window, one decision.
	 *
	 * IDS THAT ARE ALREADY GONE ARE SKIPPED RATHER THAN REFUSED: the user's intent was
	 * that they be closed, and they are. Refusing the batch because one tab was closed
	 * twice — by a second press, or by an agent's own `close` — would leave the other
	 * tabs open, which is the one outcome nobody asked for.
	 *
	 * `onRemove` STILL RUNS PER RECORD and after the single notification, so the
	 * webContents/debugger/log release path stays the single one it has always been
	 * (design 11.1: with `WebContentsView`, nothing destroys the webContents for you).
	 */
	destroyMany(tabIds: readonly number[]): number {
		const removed: TabRecord[] = [];
		for (const tabId of tabIds) {
			const record = this.drop(tabId);
			if (record) removed.push(record);
		}
		if (removed.length === 0) return 0;
		this.applyLayout();
		this.onChanged();
		for (const record of removed) {
			this.onRemove(record.tabId, record.view.webContents.id);
		}
		return removed.length;
	}

	/** Destroy a tab: forget it, then release its resources. `onRemove` is
	 * called for every removal path so a tab can never be forgotten while its
	 * webContents, debugger session or log buffer leak (design 11.1: with
	 * `WebContentsView`, nothing destroys the webContents for you). */
	destroy(tabId: number): void {
		const record = this.forget(tabId);
		if (!record) return;
		this.onRemove(record.tabId, record.view.webContents.id);
	}

	/** Every tab, destroyed as one batch. Called on host stop, startup rollback,
	 * and app quit. Uses `destroyMany` so tearing down a presented active tab
	 * drops every tab first (`activeTabId = null` before the single
	 * `applyLayout()` pass) instead of transiently promoting and lazily
	 * hydrating a dormant restored tab right before destroying it. */
	destroyAll(): void {
		this.destroyMany([...this.tabs.keys()]);
	}

	/** A debug/diagnostic projection: what `status` and `tabs` report, and what
	 * the renderer's strip renders. */
	snapshot(): Array<{
		tabId: number;
		owner: TabOwner;
		sessionId: string | null;
		handedTo: string | null;
		restored: boolean;
		active: boolean;
		url: string;
		title: string;
		handle: string;
	}> {
		return this.list().map((record) => {
			const token = surfaceToken(record);
			return {
				tabId: record.tabId,
				owner: record.owner,
				sessionId: record.sessionId,
				handedTo: record.handedTo,
				restored: record.restored,
				active: record.tabId === this.activeTabId,
				// An internal page's document is `about:blank#lop-<nonce>:…`; its
				// display URL is what every reader (chrome, agent `tabs`) gets, and its
				// title is blank because Chromium falls back to the URL (nonce
				// included) for a titleless document. Chrome names it itself. Dormant
				// restored tabs project their saved entry until hydrated.
				url: recordDisplayUrl(record),
				title: recordDisplayTitle(record),
				handle: token ? redactToken(token) : `ui:${record.tabId}:no-handle`,
			};
		});
	}
}

/** A fresh allocation id for the ownership journal (design 10.5 / the
 * extension's `allocation_id`). Opaque to both sides. */
export function mintAllocationId(): string {
	return randomUUID();
}
