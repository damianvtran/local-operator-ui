import { clearHostClipboardArm } from "./actions/clipboard-shim";
import { stopNetworkCapture } from "./actions/network";
import { abortRecording } from "./actions/recording";
import { BrowserHostError } from "./errors";
import {
	hasLogCapture,
	routeDebuggerEvent,
	startLogCapture,
	stopLogCapture,
} from "./log-capture";
import { WEB_CONTENTS_DEADLINE_MS } from "./policy/adapter";
import {
	CDP_ATTACH_DEADLINE_MS,
	CDP_DEADLINE_MS,
	deadline,
} from "./vendor/driver/deadline";

/**
 * The CDP driver: one `webContents.debugger` attachment per driven view.
 * Design: docs/design/ui-browser-tab.md 4 (the capability matrix), 12.1 (the
 * substitution table), 11.5.
 *
 * WHY the debugger rather than the app's own APIs: the design's matrix assigns
 * every action to CDP for a reason in each row, and the two load-bearing ones are
 * - `read` uses `executeJavaScriptInIsolatedWorld`, not `executeJavaScript`: the
 *   main world would let a page observe and interfere with the agent's reads,
 *   and the isolated world is the closest Electron equivalent of the extension's
 *   `ISOLATED` world injection;
 * - `screenshot` uses `Page.captureScreenshot`, not `capturePage`: `capturePage`
 *   has visibility-forcing semantics ("the page is considered visible when its
 *   browser window is hidden and the capturer count is non-zero"), which would
 *   make a hidden-tab capture change what the page renders. CDP capture sidesteps
 *   the question entirely and returns the same base64 shape Python already
 *   validates with `PNG_MAGIC`.
 *
 * THE THREE FAILURE SHAPES THIS MODULE OWNS, all copied from the extension's
 * `cdp.ts` because the semantics differ but the traps do not:
 *
 * 1. DevTools attaching to a driven view DETACHES our session (Electron's
 *    documented behaviour), where the extension's equivalent REFUSES the attach.
 *    So the conflict arrives asynchronously, as a `detach` event, and every
 *    later command must fail with `debugger_conflict` rather than a mystery
 *    stall on a session that no longer exists.
 * 2. A second `attach` on a view we already hold throws "Another debugger is
 *    already attached", which is indistinguishable by string from a foreign
 *    attachment. The resolution is the extension's: probe with a real CDP
 *    command; if it answers, the surviving attachment is ours and we adopt it
 *    silently.
 * 3. A view that closed under us must fail the action as `tab_closed` (the
 *    handle is gone) rather than as an internal error, because the session's
 *    recovery differs: `tab_closed` means "re-open".
 */

/** The subset of Electron's `Debugger` this module uses. Structural, so the
 * driver is testable without a real Chromium. */
export interface DebuggerLike {
	attach(protocolVersion?: string): void;
	detach(): void;
	isAttached(): boolean;
	/** `sessionId` addresses a flattened child session (an out-of-process
	 * iframe). Electron's own signature (electron.d.ts `sendCommand(method,
	 * commandParams?, sessionId?)`); the pool passes it ONLY for a frame. */
	sendCommand(
		method: string,
		commandParams?: Record<string, unknown>,
		sessionId?: string,
	): Promise<unknown>;
	/** `sessionId` is `""` for the page's own session and the child's id for an
	 * event from an attached frame (measured on Electron 44, ARCH-1). */
	on(
		event: "message",
		listener: (
			event: unknown,
			method: string,
			params?: object,
			sessionId?: string,
		) => void,
	): void;
	on(event: "detach", listener: (event: unknown, reason: string) => void): void;
	removeListener?(event: string, listener: (...args: never[]) => void): void;
}

/** The subset of `WebContents` this module uses. */
export interface CdpContents {
	id: number;
	debugger: DebuggerLike;
	isDestroyed(): boolean;
	isFocused?(): boolean;
	getURL(): string;
	loadURL(url: string): Promise<void>;
}

/** The debugger event handlers for ONE attachment.
 *
 * Held on the record rather than left anonymous in `attach()` because
 * `Debugger` is the SAME object across a detach/re-attach cycle (the design's
 * 10.6 DevTools case, which this PR's own evidence transcript contains): a
 * second `attach()` that registered a second pair without removing the first
 * left both live, so `logs` returned every console line twice and every
 * `CdpPool.subscribe` consumer — the origin gate's `Fetch.requestPaused`
 * handler included — was invoked once per stale listener (R2). */
interface AttachmentListeners {
	message: (
		event: unknown,
		method: string,
		params?: object,
		sessionId?: string,
	) => void;
	detach: (event: unknown, reason: string) => void;
}

interface Attachment {
	contents: CdpContents;
	/** Set when Electron detached us (DevTools took the target). `null` while the
	 * attachment is ours and live. */
	detachedReason: string | null;
	/** The pair registered on this view's debugger, removed before the record is
	 * replaced or dropped so the count never grows. */
	listeners: AttachmentListeners;
}

const PROTOCOL_VERSION = "1.3";

/** Chromium's refusal when a debugger is already attached to the target. Electron
 * surfaces it as an exception whose message contains one of these; matched
 * because that is the only signal the API gives. */
const ALREADY_ATTACHED = /another debugger|already attached/i;

/** Chromium's answer to a command on a child session that no longer exists: the
 * frame navigated to a new process, was removed, or the page's own session went
 * (measured: "No target available" after a top detach). Matched by string for
 * the same reason as `ALREADY_ATTACHED`. */
const STALE_SESSION =
	/no session|session with given id|no target|target closed/i;

/** The `data.reason` a frame command carries when its session went stale. The
 * frame resolver re-attaches ONCE on it (frames.ts); anything else surfaces it. */
export const FRAME_DETACHED = "frame_detached";

export interface CdpSendOptions {
	deadlineMs?: number;
	/** A child frame's flattened session (`attachFrame`). Absent for the page's
	 * own session, which keeps the two-argument `sendCommand` form. */
	sessionId?: string;
}

export interface CdpPoolOptions {
	/** Called for anything worth putting in the app log. */
	log?: (message: string) => void;
	/** Native focus check for a view, so `withFocusEmulation` can skip toggling
	 * emulation on a tab the user is already focused in. */
	isFocused?: (webContentsId: number) => boolean;
	/** Whether the view is currently live in the background under an active
	 * liveness lease or idle grace window. When omitted, treated as `false` so
	 * the default standalone transient `[true, false]` focus toggle contract is
	 * unchanged. */
	isBackgroundLive?: (webContentsId: number) => boolean;
	/** Called after `attach()` arms background focus emulation on a live
	 * background view (host uses it to run a one-shot wake frame pulse if needed). */
	onBackgroundFocusArmed?: (webContentsId: number) => Promise<void> | void;
	/** Called after a `withFocusEmulation` call ends while the view is
	 * background-live (host uses it to poke non-throttling after input). */
	onUnpresentedActionEnd?: (webContentsId: number) => void;
}

/**
 * The pending-passkey-request gate, as the pool sees it
 * (`extensions/auth-request.ts` has the why). Structural so the pool does not
 * import that module, and set after construction because the request state is
 * wired up later in the host's start.
 */
export interface CdpAuthRequestGate {
	conflict(
		webContentsId: number,
		action: "navigate" | "close" | "prompt_document",
	): Error | null;
	/** Presence-keyed: a provider frame is on screen in this view. Optional so
	 * a ceremony-only gate still installs; absent refuses no capture. */
	quarantine?(
		webContentsId: number,
		action: "capture" | "input" | "key",
	): Error | null;
}

/**
 * The commands a live passkey REQUEST refuses (ceremony-keyed): the ones that
 * REPLACE the document the ceremony is pending in. `credentials.get()` is a
 * document-scoped promise, so navigating the main frame away cancels the very
 * request the person is answering in that tab — the one interfering action an
 * agent can take that is not already covered by the registry's `navigate`
 * refusal (this is the BACKSTOP for a path that reaches the pool without going
 * through it).
 */
const AUTH_INTERFERING_METHODS: ReadonlySet<string> = new Set([
	"Page.navigate",
	"Page.reload",
	"Page.navigateToHistoryEntry",
]);

/**
 * The commands a PRESENT provider frame refuses (presence-keyed; architect
 * option A, review S2/S3). Each one produces pixels of the composited surface,
 * provider frame included, that the agent would then hold: a passive autofill
 * card renders vault items as much as a passkey prompt does. The `screenshot`
 * and `record_start` actions refuse first with their own typed answer; this is
 * the BACKSTOP for any path that reaches the pool without them (the HQ
 * engine's screencast restart and tail frame, a future action).
 *
 * `IO.read` is here because the only stream this host reads is a recording's
 * (`actions/recording.ts`); a recording is discarded the moment a prompt frame
 * is admitted, so refusing the read while one is present costs nothing and
 * closes the window between admission and that discard.
 *
 * Before a person engages the tab no provider frame is admitted, so none of
 * this refuses anything on a login page the agent reached by itself.
 */
const AUTH_CAPTURE_METHODS: ReadonlySet<string> = new Set([
	"Page.captureScreenshot",
	"Page.startScreencast",
	"Page.startScreenRecording",
	"Page.captureSnapshot",
	"IO.read",
]);

/**
 * The pool of debugger attachments, keyed by webContents id.
 *
 * One instance per host (not module-global state): the registry's tabs and these
 * attachments must be creatable and destroyable together, and a module-level map
 * is how a test or a second host instance inherits a stale attachment.
 */
/** The pool's own event to `subscribe` handlers after a `Page.disable` it sent.
 * Not a CDP event: Chromium says nothing when the screencast it ends goes quiet. */
export const PAGE_DISABLED_EVENT = "LocalOperator.pageDisabled";

/**
 * How long file-chooser interception stays armed after a `click` with
 * `userGesture: true` finishes: Chromium grants a 5 s transient user activation
 * window, so holding interception for 5.5 s prevents a deferred
 * `setTimeout(() => fileInput.click(), ...)` from popping an OS dialog while
 * still disarming cleanly once activation expires (or earlier on navigation,
 * human click, takeover, or detach).
 */
export const FILE_CHOOSER_INTERCEPT_HOLD_MS = 5_500;

export interface FileChooserInterceptLease {
	ok: boolean;
	release: (holdMs?: number) => void;
}

interface FileChooserInterceptState {
	contents: CdpContents;
	attachment: Attachment;
	activeCount: number;
	ownsPageDisable: boolean;
	timer: ReturnType<typeof setTimeout> | null;
}

export class CdpPool {
	private readonly attachments = new Map<number, Attachment>();
	private readonly keyDispatches = new Map<number, number>();

	/** CDP key events can enter the page's native input pipeline. Don't treat
	 * them as an operator's shortcut while the command is in flight. */
	isDispatchingKey(webContentsId: number): boolean {
		return this.keyDispatches.has(webContentsId);
	}

	private readonly inputDispatches = new Map<number, number>();

	/** Any CDP `Input.*` command of this host is in flight for the view. The
	 * page's native input events (`before-mouse-event`, `before-input-event`)
	 * fire for those too, so this is how the host tells an agent's press from a
	 * person's (`extensions/tab-engagement.ts`). Chromium runs those callbacks
	 * before the command answers, so the window covers them. */
	isDispatchingInput(webContentsId: number): boolean {
		return this.inputDispatches.has(webContentsId);
	}

	private trackKeyDispatch<T>(
		id: number,
		method: string,
		send: () => Promise<T>,
	): Promise<T> {
		if (!method.startsWith("Input.")) return send();
		const counters =
			method === "Input.dispatchKeyEvent"
				? [this.keyDispatches, this.inputDispatches]
				: [this.inputDispatches];
		for (const counter of counters) counter.set(id, (counter.get(id) ?? 0) + 1);
		const release = () => {
			for (const counter of counters) {
				const count = counter.get(id) ?? 0;
				if (count <= 1) counter.delete(id);
				else counter.set(id, count - 1);
			}
		};
		try {
			return send().finally(release);
		} catch (error) {
			release();
			throw error;
		}
	}
	/** Per-view CDP event subscribers, by webContents id. See `subscribe`. */
	private readonly subscribers = new Map<
		number,
		Set<(method: string, params: Record<string, unknown>) => void>
	>();

	/**
	 * Child-frame sessions, by webContents id then frameId (an out-of-process
	 * iframe's frameId IS its targetId — measured, ARCH-1). Attached on demand and
	 * cached rather than auto-attached: a standing `Target.setAutoAttach` attaches
	 * to every ad frame on every driven page and, with `waitForDebuggerOnStart`,
	 * can hang a page whose resume is missed. Dropped on `detachedFromTarget`, on
	 * a stale-session error, and with the page's own attachment — a child session
	 * never outlives its parent.
	 */
	private readonly frames = new Map<number, Map<string, string>>();

	/** Attaches in flight, by `<webContentsId>:<frameId>`, shared by concurrent
	 * callers (see `attachFrame`). */
	private readonly frameAttaches = new Map<string, Promise<string>>();

	/** Monotonic per-view attach generation, bumped on `forget`, `detach`, and
	 * `detachPreservingLogs` so an in-flight `performAttach` superseded across
	 * any `await` aborts cleanly without leaving CDP attached or wiping logs. */
	private readonly attachGeneration = new Map<number, number>();

	/** Page-level attaches in flight, by webContents id, so concurrent callers
	 * share one debugger attach instead of racing `ALREADY_ATTACHED`. Tagged
	 * with `gen` so a detach invalidates the shared entry for newer callers. */
	private readonly attaching = new Map<
		number,
		{ gen: number; promise: Promise<void> }
	>();

	/** Ref-counted transient focus emulation, keyed by `<webContentsId>:<sessionId>`. */
	private readonly focusEmulation = new Map<
		string,
		{ count: number; enabling: Promise<void> }
	>();

	/** Count of in-flight `Emulation.setFocusEmulationEnabled({ enabled: false })`
	 * teardowns per view so `isEmulatingFocus` stays true until disable settles. */
	private readonly focusEmulationClearing = new Map<number, number>();

	/** Views whose focus emulation was deliberately left ON because they are
	 * unpresented (`webContentsId` set: focus emulation applies to the page target).
	 * Sending `enabled: false` to a hidden/unpresented view permanently freezes its
	 * rAF on Electron 45.1.0 (measured); `reconcileFocusEmulation` clears it when
	 * the view is presented again. Keyed per webContents (not per frame session)
	 * because `reconcileFocusEmulation` sends the root disable and clears all
	 * per-session ref-count entries for the view together. */
	private readonly focusEmulationLeftOn = new Set<number>();

	/** Unpresented views attached through this pool that currently hold
	 * `Emulation.setFocusEmulationEnabled({ enabled: true })` for background liveness.
	 * WHY: on hidden+detached views (`setVisible(false)` + detached), `setBackgroundThrottling(false)`
	 * alone does NOT stop Chromium from freezing rAF on `history.pushState` — and once rAF
	 * freezes, neither `setBackgroundThrottling(false)` nor a later `enabled: true` revives it
	 * (measured on Electron 45.1.0). Holding focus emulation ON while unpresented keeps rAF
	 * at ~120/s and lets CSS transitions complete (`transitionend`), and is reconciled to
	 * `enabled: false` on presentation or debugger teardown. Never causes new debugger
	 * attachments: it only runs on views `CdpPool` has ALREADY attached. */
	private readonly backgroundFocusEmulation = new Set<number>();

	/** Attachments whose page-level `Page` CDP domain is currently enabled. */
	private readonly pageEnabledAttachments = new WeakSet<Attachment>();

	/** Per-view ref-counted / timed `Page.setInterceptFileChooserDialog` state. */
	private readonly fileChooserIntercepts = new Map<
		number,
		FileChooserInterceptState
	>();

	/** Monotonic per-view generation for file-chooser intercept invalidation. */
	private readonly fileChooserGeneration = new Map<number, number>();

	private generationOf(webContentsId: number): number {
		return this.attachGeneration.get(webContentsId) ?? 0;
	}

	private bumpGeneration(webContentsId: number): number {
		const next = this.generationOf(webContentsId) + 1;
		this.attachGeneration.set(webContentsId, next);
		this.attaching.delete(webContentsId);
		return next;
	}

	private fileChooserGenOf(webContentsId: number): number {
		return this.fileChooserGeneration.get(webContentsId) ?? 0;
	}

	private bumpFileChooserGen(webContentsId: number): number {
		const next = this.fileChooserGenOf(webContentsId) + 1;
		this.fileChooserGeneration.set(webContentsId, next);
		return next;
	}

	/** Whether transient focus emulation is currently active (or disabling) on
	 * this view on its page session or any child frame session. */
	isEmulatingFocus(webContentsId: number): boolean {
		if ((this.focusEmulationClearing.get(webContentsId) ?? 0) > 0) return true;
		const prefix = `${webContentsId}:`;
		for (const key of this.focusEmulation.keys()) {
			if (key.startsWith(prefix)) return true;
		}
		return false;
	}

	/** Whether file-chooser interception is currently active or held on this view. */
	isFileChooserInterceptActive(webContentsId: number): boolean {
		return this.fileChooserIntercepts.has(webContentsId);
	}

	private authRequests: CdpAuthRequestGate | null = null;

	constructor(private readonly options: CdpPoolOptions = {}) {}

	/** Install the pending-passkey-request gate (see `CdpAuthRequestGate`). */
	setAuthRequestGate(gate: CdpAuthRequestGate | null): void {
		this.authRequests = gate;
	}

	/**
	 * Observe this view's CDP events for as long as the returned function has not
	 * been called.
	 *
	 * Needed because the driver has exactly ONE event source (`debugger`'s
	 * `message`) and two things want to read it: the log ring buffer, which wants
	 * everything for the tab's whole life, and a per-navigation gate, which wants
	 * `Fetch.requestPaused` only while an agent navigation is in flight. A second
	 * `on('message')` registration per use would leak listeners on a view that is
	 * driven for hours; this is a set that is emptied by the caller.
	 */
	subscribe(
		webContentsId: number,
		handler: (method: string, params: Record<string, unknown>) => void,
	): () => void {
		let listeners = this.subscribers.get(webContentsId);
		if (!listeners) {
			listeners = new Set();
			this.subscribers.set(webContentsId, listeners);
		}
		listeners.add(handler);
		return () => {
			listeners.delete(handler);
			if (listeners.size === 0) this.subscribers.delete(webContentsId);
		};
	}

	private routeEvent(
		webContentsId: number,
		method: string,
		params: Record<string, unknown>,
	): void {
		// Events keep flowing while a passkey request is pending: the agent's own
		// console and network captures are ordinary work it may keep doing
		// (operator requirement, 2026-11-23). The only read this module guards is
		// the provider's own prompt document, which is never an agent target
		// (`actions/frames.ts`).
		routeDebuggerEvent(webContentsId, method, params);
		for (const listener of [...(this.subscribers.get(webContentsId) ?? [])]) {
			listener(method, params);
		}
	}

	/**
	 * The identity of this view's LIVE attachment, or null when it has none.
	 *
	 * For a caller that leaves debugger state armed across commands (the origin
	 * gate's `Fetch.enable`, `actions/gate.ts`): that state belongs to one
	 * debugger session and is gone when the session is, so "is the thing I armed
	 * still armed" is "is this the same token". Opaque on purpose: compare it,
	 * nothing else.
	 */
	attachmentToken(webContentsId: number): object | null {
		const attachment = this.attachments.get(webContentsId);
		return attachment && attachment.detachedReason === null ? attachment : null;
	}

	/** Whether this view currently has a live attachment. */
	isAttached(webContentsId: number): boolean {
		const attachment = this.attachments.get(webContentsId);
		return !!attachment && attachment.detachedReason === null;
	}

	/** Whether this view has an attachment record (live or DevTools-detached).
	 * Used by `host.ts` to auto-attach unattached tabs (e.g. after handover or
	 * `takeOver` -> `resumeAgent`) without masking a DevTools `debugger_conflict`. */
	hasAttachment(webContentsId: number): boolean {
		return this.attachments.has(webContentsId);
	}

	/**
	 * Attach to a view, or adopt the attachment we already hold.
	 *
	 * Enables ONLY `Log` on the way in:
	 * - `Runtime.enable` is intentionally omitted because it causes V8/Blink to
	 *   eagerly format objects/errors passed to `console.*` (triggering
	 *   `Error.prepareStackTrace` / custom `.stack` traps that challenge scripts
	 *   use to detect DevTools). Console messages and uncaught exceptions are
	 *   captured via Electron's native `console-message` event instead.
	 * - `Emulation.setFocusEmulationEnabled` is intentionally NOT left enabled
	 *   permanently; actions that require focus on an unfocused view (`type`,
	 *   `click`, sized recording frame settle) acquire it transiently via
	 *   `withFocusEmulation`.
	 */
	async attach(contents: CdpContents): Promise<void> {
		if (contents.isDestroyed()) {
			throw new BrowserHostError("tab_closed", "that browser tab is gone");
		}
		const existing = this.attachments.get(contents.id);
		if (existing && existing.detachedReason === null) {
			const armed = await this.applyUnpresentedFocusEmulation(contents, false);
			if (armed) await this.options.onBackgroundFocusArmed?.(contents.id);
			return;
		}
		const gen = this.generationOf(contents.id);
		const inFlight = this.attaching.get(contents.id);
		if (inFlight && inFlight.gen === gen) return inFlight.promise;
		const work = this.performAttach(contents, gen).finally(() => {
			if (this.attaching.get(contents.id)?.promise === work) {
				this.attaching.delete(contents.id);
			}
		});
		this.attaching.set(contents.id, { gen, promise: work });
		return work;
	}

	private async performAttach(
		contents: CdpContents,
		gen: number,
	): Promise<void> {
		const superseded = (): boolean =>
			this.generationOf(contents.id) !== gen || contents.isDestroyed();
		const hasNewerAttach = (): boolean => {
			const active = this.attaching.get(contents.id);
			return (
				this.attachments.has(contents.id) ||
				(active !== undefined && active.gen !== gen)
			);
		};
		const abortSuperseded = (): never => {
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab was detached while attaching",
				{ reason: "detached_during_attach" },
			);
		};

		if (contents.isDestroyed()) {
			throw new BrowserHostError("tab_closed", "that browser tab is gone");
		}
		const existing = this.attachments.get(contents.id);
		if (existing && existing.detachedReason === null) return;
		// A detached record is being replaced: its listeners are still registered on
		// this same `Debugger`, so they go first (see `AttachmentListeners`).
		if (existing) this.releaseListeners(existing);
		this.frames.delete(contents.id);
		this.clearFocusEmulation(contents.id);

		// Give the view a document BEFORE attaching.
		//
		// Measured, not assumed: Chromium does not create a renderer process for a
		// fresh `WebContents` until it navigates, and CDP commands to a target with no
		// renderer never get a reply — `Log.enable` on a brand-new view times out
		// until the load happens. So a view that has never navigated is not drivable,
		// and `about:blank` is the pre-navigation document the design already specifies
		// for `open` (`commands/nav.ts:179` does the same in the extension). `getURL()`
		// is empty exactly until the first navigation.
		if (!contents.getURL()) {
			await deadline(
				contents.loadURL("about:blank"),
				WEB_CONTENTS_DEADLINE_MS,
				"loadURL(about:blank)",
			);
			if (superseded()) abortSuperseded();
		}

		let attachedHere = false;
		try {
			contents.debugger.attach(PROTOCOL_VERSION);
			attachedHere = true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!ALREADY_ATTACHED.test(message)) {
				throw new BrowserHostError(
					"internal",
					`could not attach to the page: ${message}`,
				);
			}
			// Someone is attached. Probe: only OUR surviving attachment answers a
			// trivial command, and adopting it is what makes a re-driven view work
			// after a detach/attach cycle instead of reporting a conflict that does
			// not exist.
			const ours = await this.probeOwnAttachment(contents);
			if (superseded()) {
				// If a detach superseded us while probing our own surviving attachment,
				// release the underlying debugger unless a newer attach owns it.
				if (ours && !hasNewerAttach()) {
					await this.detachRawDebugger(contents);
				}
				abortSuperseded();
			}
			if (!ours) {
				throw new BrowserHostError(
					"debugger_conflict",
					"DevTools is attached to the driven tab; close it and retry",
				);
			}
		}

		if (superseded()) {
			if (attachedHere && !hasNewerAttach()) {
				await this.detachRawDebugger(contents);
			}
			abortSuperseded();
		}

		const messageListener: AttachmentListeners["message"] = (
			_event,
			method,
			params,
			sessionId,
		) => {
			// A child frame's events never reach the log buffer or a subscriber: the
			// navigation gate continues `Fetch.requestPaused` by frameId on the PAGE
			// session (an OOPIF's document request still pauses there — measured), and
			// a child event reaching it would be answered on the wrong session.
			if (sessionId) return;
			if (method === "Target.detachedFromTarget") {
				this.dropFrameSession(
					contents.id,
					String((params as { sessionId?: unknown })?.sessionId ?? ""),
				);
			}
			this.routeEvent(
				contents.id,
				method,
				(params ?? {}) as Record<string, unknown>,
			);
		};
		const detachListener: AttachmentListeners["detach"] = (_event, reason) => {
			if (this.attachments.get(contents.id) !== attachment) return;
			// Deliberately does NOT delete the attachment: the entry is what lets a
			// later command explain itself ("DevTools took the target") instead of
			// reporting a generic stall. It is removed by `detach`/`forget`.
			attachment.detachedReason = reason || "detached";
			// Child sessions die with the page's (measured: "No target available").
			this.frames.delete(contents.id);
			this.clearFocusEmulation(contents.id);
			this.dropFileChooserState(contents.id);
			// The detach EVENT is the one boundary where the tab survives: DevTools has
			// taken it, so a later `record_stop` can still be answered with why its
			// clip is gone (D7's tombstone).
			this.dropCaptures(contents.id, reason || "detached");
			this.options.log?.(
				`[browser] debugger detached from view ${contents.id}: ${reason}`,
			);
		};
		const attachment: Attachment = {
			contents,
			detachedReason: null,
			listeners: { message: messageListener, detach: detachListener },
		};
		this.attachments.set(contents.id, attachment);
		contents.debugger.on("message", messageListener);
		contents.debugger.on("detach", detachListener);

		if (!hasLogCapture(contents.id)) startLogCapture(contents.id);
		try {
			await this.sendTo(contents, "Log.enable", {}, CDP_DEADLINE_MS);
		} catch (error) {
			// Only drop the attachment and log ring when THIS attachment is still
			// current. If `detachPreservingLogs` or a newer attach superseded us
			// while `Log.enable` was in flight, leave the preserved log ring (and
			// any newer attachment) untouched.
			if (
				this.attachments.get(contents.id) === attachment &&
				this.generationOf(contents.id) === gen
			) {
				this.forget(contents.id);
				throw error;
			}
			if (this.attachments.get(contents.id) === attachment) {
				this.releaseListeners(attachment);
				this.attachments.delete(contents.id);
				this.frames.delete(contents.id);
				this.clearFocusEmulation(contents.id);
			}
			if (!hasNewerAttach()) {
				await this.detachRawDebugger(contents);
			}
			abortSuperseded();
		}

		if (superseded()) {
			if (this.attachments.get(contents.id) === attachment) {
				this.releaseListeners(attachment);
				this.attachments.delete(contents.id);
				this.frames.delete(contents.id);
				this.clearFocusEmulation(contents.id);
			}
			if (!hasNewerAttach()) {
				await this.detachRawDebugger(contents);
			}
			abortSuperseded();
		}

		// Arm background focus emulation BEFORE `attach()` resolves: `goto` awaits
		// `attach()` right before `loadURL`, so the new document's timers/SPAs start
		// with rAF unthrottled instead of racing a post-load enable.
		const armed = await this.applyUnpresentedFocusEmulation(contents, true);
		if (armed) await this.options.onBackgroundFocusArmed?.(contents.id);
	}

	/**
	 * Run `fn` with `Emulation.setFocusEmulationEnabled({ enabled: true })`
	 * ref-counted per `(webContentsId, sessionId)` and restored to `false` in
	 * `finally`.
	 *
	 * WHY REF-COUNTED AND TRANSIENT ON PRESENTED OR QUIESCED VIEWS: `Input.insertText`,
	 * unfocused clipboard writes during `click`, and `requestAnimationFrame` frame
	 * settling on hidden views require the page to believe it has focus, whereas
	 * leaving focus emulation on a presented tab makes it lie to `document.hasFocus()`
	 * at rest. BACKGROUND-LIVE EXCEPTION: on actively leased/grace-window background
	 * tabs (`isBackgroundLive?.(id) === true`), toggling `enabled: false` mid-window
	 * freezes hidden rAF on Electron 45.1.0 (measured), so focus emulation stays on
	 * until `reconcileFocusEmulation` (presentation) or `suspendBackgroundFocusEmulation`
	 * (idle quiesce / eligibility loss) clears it. Swallows cleanup errors
	 * (`tab_closed`, `debugger_conflict`, stale frame) so teardown never masks the
	 * primary result or error.
	 */
	async withFocusEmulation<T>(
		contents: CdpContents,
		fn: () => Promise<T>,
		options: { sessionId?: string; skipIfFocused?: boolean } = {},
	): Promise<T> {
		if (options.skipIfFocused && !options.sessionId) {
			const focused =
				this.options.isFocused?.(contents.id) ??
				contents.isFocused?.() ??
				false;
			if (focused) return fn();
		}
		const key = `${contents.id}:${options.sessionId ?? ""}`;
		const sendOptions = options.sessionId
			? { sessionId: options.sessionId }
			: {};
		let entry = this.focusEmulation.get(key);
		if (entry) {
			entry.count += 1;
			try {
				await entry.enabling;
			} catch (error) {
				entry.count -= 1;
				if (entry.count <= 0 && this.focusEmulation.get(key) === entry) {
					this.focusEmulation.delete(key);
				}
				throw error;
			}
		} else {
			const enabling = this.send(
				contents,
				"Emulation.setFocusEmulationEnabled",
				{ enabled: true },
				sendOptions,
			).then(() => undefined);
			entry = { count: 1, enabling };
			this.focusEmulation.set(key, entry);
			try {
				await enabling;
			} catch (error) {
				entry.count -= 1;
				if (entry.count <= 0 && this.focusEmulation.get(key) === entry) {
					this.focusEmulation.delete(key);
				}
				throw error;
			}
		}
		try {
			try {
				return await fn();
			} finally {
				if (this.focusEmulation.get(key) === entry) {
					entry.count -= 1;
					if (entry.count <= 0) {
						this.focusEmulation.delete(key);
						if (!contents.isDestroyed() && this.isAttached(contents.id)) {
							if (this.options.isBackgroundLive?.(contents.id) === true) {
								this.focusEmulationLeftOn.add(contents.id);
							} else {
								this.focusEmulationClearing.set(
									contents.id,
									(this.focusEmulationClearing.get(contents.id) ?? 0) + 1,
								);
								try {
									await this.send(
										contents,
										"Emulation.setFocusEmulationEnabled",
										{ enabled: false },
										sendOptions,
									).catch(() => undefined);
								} finally {
									const left =
										(this.focusEmulationClearing.get(contents.id) ?? 1) - 1;
									if (left <= 0)
										this.focusEmulationClearing.delete(contents.id);
									else this.focusEmulationClearing.set(contents.id, left);
								}
							}
						}
					}
				}
			}
		} finally {
			if (this.options.isBackgroundLive?.(contents.id) === true) {
				this.options.onUnpresentedActionEnd?.(contents.id);
			}
		}
	}

	/**
	 * Reconciles background focus emulation with presentation state:
	 * - Presented: disables left-on / background focus emulation so foreground
	 *   tabs never lie to `document.hasFocus()` at rest.
	 * - Unpresented: arms focus emulation only when `isBackgroundLive` is true;
	 *   otherwise disables it cleanly.
	 */
	reconcileFocusEmulation(contents: CdpContents, presented: boolean): void {
		if (presented) {
			this.disableBackgroundFocusEmulation(contents);
			return;
		}
		if (contents.isDestroyed()) return;
		if (this.options.isBackgroundLive?.(contents.id) === true) {
			void this.applyUnpresentedFocusEmulation(contents, false);
		} else {
			this.disableBackgroundFocusEmulation(contents);
		}
	}

	/** Re-arms background focus emulation when a quiesced background tab wakes
	 * for a new lease. Returns true iff attached and focus emulation is active. */
	wakeBackgroundFocusEmulation(contents: CdpContents): Promise<boolean> {
		return this.applyUnpresentedFocusEmulation(contents, true);
	}

	/** Suspends background focus emulation when a background tab quiesces or
	 * loses background liveness eligibility. */
	suspendBackgroundFocusEmulation(contents: CdpContents): void {
		this.disableBackgroundFocusEmulation(contents);
	}

	/** Re-asserts background focus emulation after a committed navigation, where
	 * Chromium resets per-document emulation overrides on the renderer. Strictly
	 * gated on `isBackgroundLive === true`. */
	refreshUnpresentedFocusEmulation(contents: CdpContents): void {
		void this.applyUnpresentedFocusEmulation(contents, true);
	}

	private disableBackgroundFocusEmulation(contents: CdpContents): void {
		const hadLeftOn = this.focusEmulationLeftOn.delete(contents.id);
		const hadBackground = this.backgroundFocusEmulation.delete(contents.id);
		// Defer only while a root-session `withFocusEmulation` is actively held:
		// once `isBackgroundLive` is false, its own `finally` sends root
		// `enabled: false`. Never defer for an earlier in-flight teardown
		// (`focusEmulationClearing`) or a child-frame `{ sessionId }` hold, which
		// would skip sending the trailing root `enabled: false` after a rapid
		// `quiesce -> wake -> present` or while only a child frame holds focus.
		if (
			(!hadLeftOn && !hadBackground) ||
			this.focusEmulation.has(`${contents.id}:`)
		) {
			return;
		}
		if (contents.isDestroyed() || !this.isAttached(contents.id)) {
			return;
		}
		this.focusEmulationClearing.set(
			contents.id,
			(this.focusEmulationClearing.get(contents.id) ?? 0) + 1,
		);
		const clearOp = this.send(
			contents,
			"Emulation.setFocusEmulationEnabled",
			{ enabled: false },
			{},
		)
			.catch(() => undefined)
			.finally(() => {
				const left = (this.focusEmulationClearing.get(contents.id) ?? 1) - 1;
				if (left <= 0) this.focusEmulationClearing.delete(contents.id);
				else this.focusEmulationClearing.set(contents.id, left);
			});
		void clearOp;
	}

	private async applyUnpresentedFocusEmulation(
		contents: CdpContents,
		force: boolean,
	): Promise<boolean> {
		if (
			this.options.isBackgroundLive?.(contents.id) !== true ||
			contents.isDestroyed() ||
			!this.isAttached(contents.id)
		) {
			return false;
		}
		if (!force && this.backgroundFocusEmulation.has(contents.id)) {
			return true;
		}
		const gen = this.generationOf(contents.id);
		this.backgroundFocusEmulation.add(contents.id);
		try {
			await this.send(
				contents,
				"Emulation.setFocusEmulationEnabled",
				{ enabled: true },
				{},
			);
		} catch {
			if (this.generationOf(contents.id) === gen) {
				this.backgroundFocusEmulation.delete(contents.id);
			}
			return false;
		}
		if (
			this.generationOf(contents.id) !== gen ||
			contents.isDestroyed() ||
			!this.isAttached(contents.id)
		) {
			return false;
		}
		// Mid-flight race guard: if the tab ceased to be background-live while
		// `enabled: true` was in flight, immediately tear it back down.
		if (this.options.isBackgroundLive?.(contents.id) !== true) {
			if (this.backgroundFocusEmulation.has(contents.id)) {
				this.disableBackgroundFocusEmulation(contents);
			}
			return false;
		}
		return true;
	}

	private clearFocusEmulation(webContentsId: number, sessionId?: string): void {
		if (sessionId !== undefined) {
			this.focusEmulation.delete(`${webContentsId}:${sessionId}`);
			return;
		}
		this.focusEmulationLeftOn.delete(webContentsId);
		this.backgroundFocusEmulation.delete(webContentsId);
		this.focusEmulationClearing.delete(webContentsId);
		const prefix = `${webContentsId}:`;
		for (const key of [...this.focusEmulation.keys()]) {
			if (key.startsWith(prefix)) this.focusEmulation.delete(key);
		}
	}

	/**
	 * Acquire ref-counted / timed `Page.setInterceptFileChooserDialog` protection
	 * for a main-frame `click` that intends to pass `userGesture: true`.
	 *
	 * MEASURED ON ELECTRON 45.1.0 / CHROMIUM 156:
	 * - `Page.setInterceptFileChooserDialog({ enabled: true, cancel: true })`
	 *   only intercepts & cancels `<input type="file">` dialogs while the `Page`
	 *   domain is enabled (`Page.enable`). Sending `Page.disable` (which
	 *   `withOriginGate` does at 1200 ms) silently stops interception!
	 * - Therefore, this helper ensures `Page` is enabled (reusing the gate's
	 *   enable when already active) and `CdpPool.send` defers any page-level
	 *   `Page.disable` until this intercept disarms.
	 * - Fail-closed on error or timeout: returns `ok: false` (so `click` passes
	 *   `userGesture: false`) AND sends best-effort `{ enabled: false }` so a
	 *   timed-out enable never leaves human file pickers stuck disabled.
	 */
	async acquireFileChooserIntercept(
		contents: CdpContents,
	): Promise<FileChooserInterceptLease> {
		const noopLease: FileChooserInterceptLease = {
			ok: false,
			release: () => undefined,
		};
		const attachment = this.attachments.get(contents.id);
		if (
			contents.isDestroyed() ||
			!attachment ||
			attachment.detachedReason !== null
		) {
			return noopLease;
		}
		const existing = this.fileChooserIntercepts.get(contents.id);
		if (existing && existing.attachment === attachment) {
			if (existing.timer) {
				clearTimeout(existing.timer);
				existing.timer = null;
			}
			existing.activeCount += 1;
			return {
				ok: true,
				release: this.makeFileChooserRelease(contents.id, existing),
			};
		}

		const attachGen = this.generationOf(contents.id);
		const fcGen = this.fileChooserGenOf(contents.id);
		const stillSame = (): boolean =>
			!contents.isDestroyed() &&
			this.attachments.get(contents.id) === attachment &&
			attachment.detachedReason === null &&
			this.generationOf(contents.id) === attachGen &&
			this.fileChooserGenOf(contents.id) === fcGen;

		let enabledPageHere = false;
		const cleanupFailedEnable = (): void => {
			if (
				contents.isDestroyed() ||
				this.attachments.get(contents.id) !== attachment ||
				attachment.detachedReason !== null ||
				this.fileChooserIntercepts.has(contents.id)
			) {
				return;
			}
			void this.send(contents, "Page.setInterceptFileChooserDialog", {
				enabled: false,
			})
				.catch(() => undefined)
				.finally(() => {
					if (
						enabledPageHere &&
						!this.fileChooserIntercepts.has(contents.id) &&
						this.attachments.get(contents.id) === attachment &&
						attachment.detachedReason === null &&
						!contents.isDestroyed()
					) {
						void this.send(contents, "Page.disable", {}).catch(() => undefined);
					}
				});
		};

		try {
			if (!this.pageEnabledAttachments.has(attachment)) {
				await this.send(contents, "Page.enable", {});
				enabledPageHere = true;
			}
			if (!stillSame()) {
				if (
					enabledPageHere &&
					!this.fileChooserIntercepts.has(contents.id) &&
					this.attachments.get(contents.id) === attachment &&
					attachment.detachedReason === null &&
					!contents.isDestroyed()
				) {
					void this.send(contents, "Page.disable", {}).catch(() => undefined);
				}
				return noopLease;
			}
			await this.send(contents, "Page.setInterceptFileChooserDialog", {
				enabled: true,
				cancel: true,
			});
		} catch {
			// A timeout may have fired after Chromium already applied `{ enabled: true }`.
			// Always attempt best-effort disarm so human file pickers stay usable.
			cleanupFailedEnable();
			return noopLease;
		}

		if (!stillSame()) {
			cleanupFailedEnable();
			return noopLease;
		}

		const concurrent = this.fileChooserIntercepts.get(contents.id);
		if (concurrent && concurrent.attachment === attachment) {
			if (enabledPageHere) concurrent.ownsPageDisable = true;
			if (concurrent.timer) {
				clearTimeout(concurrent.timer);
				concurrent.timer = null;
			}
			concurrent.activeCount += 1;
			return {
				ok: true,
				release: this.makeFileChooserRelease(contents.id, concurrent),
			};
		}

		const state: FileChooserInterceptState = {
			contents,
			attachment,
			activeCount: 1,
			ownsPageDisable: enabledPageHere,
			timer: null,
		};
		this.fileChooserIntercepts.set(contents.id, state);
		return {
			ok: true,
			release: this.makeFileChooserRelease(contents.id, state),
		};
	}

	private makeFileChooserRelease(
		webContentsId: number,
		state: FileChooserInterceptState,
	): (holdMs?: number) => void {
		let released = false;
		return (holdMs = 0) => {
			if (released) return;
			released = true;
			if (this.fileChooserIntercepts.get(webContentsId) !== state) return;
			state.activeCount = Math.max(0, state.activeCount - 1);
			if (state.activeCount > 0) return;
			if (Number.isFinite(holdMs) && holdMs > 0) {
				if (state.timer) clearTimeout(state.timer);
				state.timer = setTimeout(() => {
					state.timer = null;
					void this.disarmFileChooserIntercept(webContentsId, state);
				}, holdMs);
				state.timer.unref?.();
				return;
			}
			void this.disarmFileChooserIntercept(webContentsId, state);
		};
	}

	private async disarmFileChooserIntercept(
		webContentsId: number,
		expected?: FileChooserInterceptState,
	): Promise<void> {
		const state = this.fileChooserIntercepts.get(webContentsId);
		if (!state || (expected && state !== expected)) return;
		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		this.fileChooserIntercepts.delete(webContentsId);
		if (
			state.contents.isDestroyed() ||
			this.attachments.get(webContentsId) !== state.attachment ||
			state.attachment.detachedReason !== null
		) {
			return;
		}
		await this.send(state.contents, "Page.setInterceptFileChooserDialog", {
			enabled: false,
		}).catch(() => undefined);
		if (
			state.ownsPageDisable &&
			!this.fileChooserIntercepts.has(webContentsId) &&
			this.attachments.get(webContentsId) === state.attachment &&
			state.attachment.detachedReason === null &&
			!state.contents.isDestroyed()
		) {
			await this.send(state.contents, "Page.disable", {}).catch(
				() => undefined,
			);
		}
	}

	/** Immediately cancel & disarm any active or timed file-chooser intercept on
	 * `webContentsId` (called on main-frame navigation). */
	clearFileChooserIntercept(webContentsId: number): void {
		this.bumpFileChooserGen(webContentsId);
		void this.disarmFileChooserIntercept(webContentsId);
	}

	/** Immediately disarm any lingering post-click file-chooser intercept when a
	 * real human clicks into the tab so their own `<input type="file">` picker
	 * is never blocked by an expiring agent timer. */
	releaseFileChooserInterceptNow(webContentsId: number): void {
		this.clearFileChooserIntercept(webContentsId);
	}

	/** Drop file-chooser intercept bookkeeping when the debugger session itself
	 * is detaching or gone (no CDP traffic needed). */
	private dropFileChooserState(webContentsId: number): void {
		this.bumpFileChooserGen(webContentsId);
		const state = this.fileChooserIntercepts.get(webContentsId);
		if (!state) return;
		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		this.fileChooserIntercepts.delete(webContentsId);
	}

	/** A bounded, catch-all probe: a view that does not answer is one we cannot
	 * drive, so `false` (⇒ a real conflict) is the answer this exists to give. */
	private async probeOwnAttachment(contents: CdpContents): Promise<boolean> {
		try {
			await deadline(
				contents.debugger.sendCommand("Runtime.evaluate", { expression: "1" }),
				CDP_ATTACH_DEADLINE_MS,
				`Runtime.evaluate probe on view ${contents.id}`,
			);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Send one CDP command on a view, with the ordinary ceiling.
	 *
	 * The refusals are the interesting part: a destroyed view is `tab_closed` (the
	 * session's recovery is `open`) and a view that was never attached is
	 * `tab_closed` too — an action that skipped `attach` is a bug in this host, and
	 * reporting it as anything the agent could act on would be a lie.
	 */
	async send<T = unknown>(
		contents: CdpContents,
		method: string,
		params: Record<string, unknown> = {},
		options: CdpSendOptions = {},
	): Promise<T> {
		if (contents.isDestroyed()) {
			this.forget(contents.id);
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab is gone; dropped the handle. Use 'open' with a URL to get a new tab",
			);
		}
		const liveAttachment = this.attachments.get(contents.id);
		// While file-chooser interception holds the page's `Page` domain open
		// across a click's 5 s transient activation window, defer any page-level
		// `Page.disable` (such as `withOriginGate`'s at 1200 ms) until interception
		// disarms — measured on Electron 45.1.0, `Page.disable` silently stops
		// `Page.setInterceptFileChooserDialog` from intercepting.
		if (method === "Page.disable" && !options.sessionId) {
			const intercept = this.fileChooserIntercepts.get(contents.id);
			if (
				intercept &&
				liveAttachment &&
				intercept.attachment === liveAttachment &&
				liveAttachment.detachedReason === null
			) {
				intercept.ownsPageDisable = true;
				return {} as T;
			}
		}
		const sent = this.sendTo<T>(
			contents,
			method,
			params,
			options.deadlineMs ?? CDP_DEADLINE_MS,
			options.sessionId,
		);
		if (method === "Page.enable" && !options.sessionId) {
			return sent.then((value) => {
				if (
					liveAttachment &&
					this.attachments.get(contents.id) === liveAttachment
				) {
					this.pageEnabledAttachments.add(liveAttachment);
				}
				return value;
			});
		}
		if (method !== "Page.disable" || options.sessionId) return sent;
		// DISABLING `Page` ENDS A RUNNING SCREENCAST, and enabling it again does not
		// restart one (measured on Electron 45, QA round 1 Q1: a `Page.disable` mid
		// clip froze a `quality:"high"` recording at that instant while the clip kept
		// its wall-clock length). The origin gate sends exactly that after every
		// click, type, press and goto. A subscriber that owns a screencast cannot see
		// the stop on the wire, so the pool says so, once the command has been
		// attempted (a timed-out disable may still have landed).
		const announce = (): void => {
			if (liveAttachment) this.pageEnabledAttachments.delete(liveAttachment);
			for (const listener of [...(this.subscribers.get(contents.id) ?? [])]) {
				try {
					listener(PAGE_DISABLED_EVENT, {});
				} catch {
					// A subscriber's fault is not the disable's outcome.
				}
			}
		};
		return sent.then(
			(value) => {
				announce();
				return value;
			},
			(error: unknown) => {
				announce();
				throw error;
			},
		);
	}

	/**
	 * The flattened session for one child frame, attached on first use.
	 *
	 * Attached from the PAGE session even for a grandchild (measured: the top
	 * session reaches any frame target by id). Focus emulation is NOT enabled on
	 * attach: actions that need it on a child session acquire it transiently via
	 * `withFocusEmulation(..., { sessionId })`. `Fetch` is NEVER enabled on a
	 * child: a pause nobody continues would hang the frame.
	 */
	async attachFrame(contents: CdpContents, frameId: string): Promise<string> {
		const cached = this.frames.get(contents.id)?.get(frameId);
		if (cached) return cached;
		// Concurrent callers for the same frame share ONE attach: two independent
		// attaches would both open a session and only the last would be cached,
		// leaking the other for the life of the page (review round 1, m3).
		const key = `${contents.id}:${frameId}`;
		const pending = this.frameAttaches.get(key);
		if (pending) return pending;
		const attaching = this.openFrameSession(contents, frameId).finally(() => {
			this.frameAttaches.delete(key);
		});
		this.frameAttaches.set(key, attaching);
		return attaching;
	}

	private async openFrameSession(
		contents: CdpContents,
		frameId: string,
	): Promise<string> {
		let attached: { sessionId?: string } | undefined;
		try {
			attached = await this.send<{ sessionId?: string }>(
				contents,
				"Target.attachToTarget",
				{ targetId: frameId, flatten: true },
			);
		} catch (error) {
			// A conflict or a closed tab keeps its own typed answer; Chromium's own
			// "No target with given id" means the frame went between the DOM read
			// and the attach, which is the frame's state, not a host fault.
			if (error instanceof BrowserHostError) throw error;
			throw new BrowserHostError(
				"element_not_found",
				"that frame is gone or still loading; take a new snapshot and retry",
				{ reason: FRAME_DETACHED },
			);
		}
		const sessionId = attached?.sessionId;
		if (!sessionId) {
			throw new BrowserHostError(
				"element_not_found",
				"that frame could not be attached to; take a new snapshot and retry",
				{ reason: FRAME_DETACHED },
			);
		}
		let sessions = this.frames.get(contents.id);
		if (!sessions) {
			sessions = new Map();
			this.frames.set(contents.id, sessions);
		}
		sessions.set(frameId, sessionId);
		return sessionId;
	}

	private dropFrameSession(webContentsId: number, sessionId: string): void {
		const sessions = this.frames.get(webContentsId);
		if (!sessions || !sessionId) return;
		this.clearFocusEmulation(webContentsId, sessionId);
		for (const [frameId, cached] of sessions) {
			if (cached === sessionId) sessions.delete(frameId);
		}
	}

	private async sendTo<T>(
		contents: CdpContents,
		method: string,
		params: Record<string, unknown>,
		deadlineMs: number,
		sessionId?: string,
	): Promise<T> {
		// THE SECOND CHOKE POINT for a provider prompt (the first is the registry):
		// every command any action sends lands here, so an action that skipped the
		// registry still cannot cancel a request pending in this document, nor
		// take a picture of a provider frame present in it. Reads and input pass:
		// the agent keeps the tab (operator requirement, 2026-11-23); positional
		// input and targetless keys are narrowed at their own call sites, which
		// can measure the frame's rect and focus (`actions/input.ts`).
		if (this.authRequests && AUTH_INTERFERING_METHODS.has(method)) {
			const conflict = this.authRequests.conflict(contents.id, "navigate");
			if (conflict) throw conflict;
		}
		if (this.authRequests?.quarantine && AUTH_CAPTURE_METHODS.has(method)) {
			const refusal = this.authRequests.quarantine(contents.id, "capture");
			if (refusal) throw refusal;
		}
		return this.dispatch<T>(contents, method, params, deadlineMs, sessionId);
	}

	private async dispatch<T>(
		contents: CdpContents,
		method: string,
		params: Record<string, unknown>,
		deadlineMs: number,
		sessionId?: string,
	): Promise<T> {
		const attachment = this.attachments.get(contents.id);
		if (!attachment) {
			throw new BrowserHostError(
				"tab_closed",
				"that browser tab is not being driven; use 'open' to start a new tab",
				{ reason: "not_attached" },
			);
		}
		if (attachment.detachedReason !== null) {
			throw new BrowserHostError(
				"debugger_conflict",
				"DevTools is attached to the driven tab; close it and retry",
				{ reason: attachment.detachedReason },
			);
		}
		if (!sessionId) {
			return deadline(
				this.trackKeyDispatch(
					contents.id,
					method,
					() => contents.debugger.sendCommand(method, params) as Promise<T>,
				),
				deadlineMs,
				method,
			);
		}
		try {
			return await deadline(
				this.trackKeyDispatch(
					contents.id,
					method,
					() =>
						contents.debugger.sendCommand(
							method,
							params,
							sessionId,
						) as Promise<T>,
				),
				deadlineMs,
				method,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!STALE_SESSION.test(message)) throw error;
			this.dropFrameSession(contents.id, sessionId);
			throw new BrowserHostError(
				"element_not_found",
				"that frame navigated or closed while it was being driven; retry",
				{ reason: FRAME_DETACHED },
			);
		}
	}

	/** Remove this attachment's debugger listeners. Called before the record is
	 * replaced by a re-`attach` and before it is dropped, so a view is never left
	 * with a pair nobody owns — a stale one would deliver every event once per
	 * attach cycle to `routeEvent` (and so to every subscriber). */
	private releaseListeners(attachment: Attachment): void {
		// `removeListener` is optional in `DebuggerLike` only because a test double
		// need not implement it; the real `Debugger` (an EventEmitter) always does.
		attachment.contents.debugger.removeListener?.(
			"message",
			attachment.listeners.message,
		);
		attachment.contents.debugger.removeListener?.(
			"detach",
			attachment.listeners.detach,
		);
	}

	/**
	 * End every capture this view owns, at one debugger boundary.
	 *
	 * WHY ONE HELPER. The network buffer and a recording die at the same four
	 * boundaries (`forget`, `detach`, the detach EVENT, and `close` through
	 * `detach`), and each was hand-listed at each site. That is how a fourth capture
	 * drifts: one boundary is missed, and a stale subscription or a running encoder
	 * outlives the attachment that fed it.
	 *
	 * THE LOG RING IS THE EXCEPTION, and it is deliberate: the detach EVENT is a
	 * DevTools hand-over of a view that stays open, and `logs` is defined as
	 * "everything since the surface opened" — so the ring must survive it, which is
	 * exactly what the re-attach case in `browser-host.test.mjs` asserts. `forget`
	 * and `detach` end the view's drive and drop it. The detach event passes the
	 * reason, which is what turns a recording's abort into the tombstone a later
	 * `record_stop` reads.
	 */
	private dropCaptures(webContentsId: number, detachedReason?: string): void {
		if (detachedReason === undefined) stopLogCapture(webContentsId);
		clearHostClipboardArm(webContentsId);
		stopNetworkCapture(webContentsId);
		abortRecording(webContentsId, detachedReason ?? "detached", {
			tombstone: detachedReason !== undefined,
			// `forget`/`detach` end the handle, so an uncollected result dies with it;
			// the detach EVENT (or takeover detach) hands a live tab over and must
			// leave it alone.
			clearSettled: detachedReason === undefined,
		});
	}

	/** Drop the attachment record and its log buffer, without talking to the view.
	 * Used when the view is already gone. */
	forget(webContentsId: number): void {
		this.bumpGeneration(webContentsId);
		this.dropFileChooserState(webContentsId);
		const attachment = this.attachments.get(webContentsId);
		if (attachment) this.releaseListeners(attachment);
		this.attachments.delete(webContentsId);
		this.subscribers.delete(webContentsId);
		this.frames.delete(webContentsId);
		this.clearFocusEmulation(webContentsId);
		this.dropCaptures(webContentsId);
	}

	/** Detach cleanly: release the debugger session and the log buffer. */
	async detach(webContentsId: number): Promise<void> {
		this.bumpGeneration(webContentsId);
		this.dropFileChooserState(webContentsId);
		const attachment = this.attachments.get(webContentsId);
		if (attachment) this.releaseListeners(attachment);
		this.attachments.delete(webContentsId);
		this.subscribers.delete(webContentsId);
		this.frames.delete(webContentsId);
		this.clearFocusEmulation(webContentsId);
		this.dropCaptures(webContentsId);
		await this.releaseDebugger(webContentsId, attachment);
	}

	/**
	 * Detach the debugger session cleanly while PRESERVING the `log-capture`
	 * ring buffer (and its unreported error counts).
	 *
	 * Used on `takeOver`: while a human has claimed an agent tab to interact
	 * with a site or security check, no CDP debugger session stays attached,
	 * yet `logs` and `console_errors` continue to reflect the tab's history and
	 * native `console-message` events keep feeding the ring. Any active
	 * recording is aborted with a tombstone so `record_stop` reports cleanly.
	 */
	async detachPreservingLogs(
		webContentsId: number,
		reason = "user_takeover",
	): Promise<void> {
		this.bumpGeneration(webContentsId);
		this.dropFileChooserState(webContentsId);
		const attachment = this.attachments.get(webContentsId);
		if (attachment) this.releaseListeners(attachment);
		this.attachments.delete(webContentsId);
		this.subscribers.delete(webContentsId);
		this.frames.delete(webContentsId);
		this.clearFocusEmulation(webContentsId);
		this.dropCaptures(webContentsId, reason);
		await this.releaseDebugger(webContentsId, attachment);
	}

	private async detachRawDebugger(contents: CdpContents): Promise<void> {
		try {
			if (!contents.isDestroyed() && contents.debugger.isAttached()) {
				await deadline(
					Promise.resolve(contents.debugger.detach()),
					CDP_ATTACH_DEADLINE_MS,
					`debugger detach on view ${contents.id}`,
				);
			}
		} catch {
			// Idempotent: a view that closed already achieved the same thing.
		}
	}

	private async releaseDebugger(
		webContentsId: number,
		attachment: Attachment | undefined,
	): Promise<void> {
		if (!attachment) return;
		try {
			if (attachment.contents.debugger.isAttached()) {
				await deadline(
					Promise.resolve(attachment.contents.debugger.detach()),
					CDP_ATTACH_DEADLINE_MS,
					`debugger detach on view ${webContentsId}`,
				);
			}
		} catch {
			// Idempotent by design: a view that closed already achieved the same
			// thing, and a detach that cannot complete must not park a close.
		}
	}

	/** Detach everything (including any attaches in flight). Called on host stop and on app quit. */
	async close(): Promise<void> {
		const ids = new Set<number>([
			...this.attachments.keys(),
			...this.attaching.keys(),
			...this.fileChooserIntercepts.keys(),
		]);
		for (const id of ids) await this.detach(id);
	}
}
