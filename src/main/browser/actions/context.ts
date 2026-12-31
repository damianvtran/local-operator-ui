import type { ApprovalStore } from "../approvals";
import type { CdpPool } from "../cdp";
import type { DownloadArmer } from "../downloads";
import type { OwnershipLedger } from "../ownership";
import type { TabRecord, TabRegistry } from "../registry";
import type { BackgroundLiveness } from "../view-presentation";
import type { ActionSettleTiming } from "./action-settle";
import type { ArmedWindows } from "./armed-window";
import type { RecordingEncoderService } from "./recording-hq";

/** A viewport point in top-level CSS pixels. */
export interface ActionPoint {
	x: number;
	y: number;
}

/**
 * What an action may tell the agent presence overlay (`presence/controller.ts`),
 * and the one thing it may ask of it: whether a person is using the tab.
 *
 * The sequence an acting verb follows is resolve -> `point` -> `moveTo` ->
 * `arrive` -> `recheck` -> (`burst`) -> its existing dispatch; `presence-steps.ts`
 * wraps the first four. Everything but `recheck` and a `moveTo` interrupted by a
 * takeover is decoration and never throws.
 */
export interface ActionPresence {
	/** The centre of a resolved node, or null when it has none to show: a node
	 * in a cross-origin frame's own session, or one with no layout. Null is not
	 * an error — the action proceeds with the label alone. */
	point(
		record: TabRecord,
		node: { objectId: string; sessionId?: string },
	): Promise<ActionPoint | null>;
	/** The centre of whatever holds focus, for a key press with no target. */
	focusPoint(record: TabRecord): Promise<ActionPoint | null>;
	/** Glide there. Waits for the glide only while someone can see it; throws
	 * `busy` / `user_takeover` if a person takes over meanwhile. */
	moveTo(record: TabRecord, point: ActionPoint): Promise<void>;
	/** The pointer is at the action: wear the action's own glyph. */
	arrive(record: TabRecord): void;
	/** The second quiet check, immediately before dispatch. Holds while a person
	 * is mid-gesture and throws `busy` / `human_active` when the command's budget
	 * is spent. `params` identifies the command (its budget is shared with the
	 * check made before the tab lane). */
	recheck(record: TabRecord, params: Record<string, unknown>): Promise<void>;
	/** Observe the first page dispatch, not admission, a glide or a read. */
	markActuation(record: TabRecord, params: Record<string, unknown>): void;
	/** A composed action's dispatch has settled, before it starts waiting. */
	finishActuation(params: Record<string, unknown>): void;
	/** One click is about to land. Never awaited, never delays the dispatch. */
	burst(record: TabRecord): void;
	/** Run a capture with the overlay hidden. */
	withHidden<T>(record: TabRecord, fn: () => Promise<T>): Promise<T>;
}

/**
 * What every action is given, and the two identity helpers they all use.
 *
 * The context is a plain object rather than a class so an action is a function
 * over explicit dependencies: the pieces it needs are visible in its signature,
 * and a test can hand it a registry built on fake views (see
 * `scripts/browser-host.test.mjs`) without touching Electron.
 */
export interface BrowserActionContext {
	readonly registry: TabRegistry;
	readonly cdp: CdpPool;
	readonly approvals: ApprovalStore;
	readonly ownership: OwnershipLedger;
	/** The per-tab download arming state and the `will-download` decision behind
	 * it (design §8). A member of the context rather than of the registry because
	 * the capture owns an Electron `DownloadItem`'s lifecycle, which is knowledge
	 * the registry deliberately does not have. */
	readonly downloads: DownloadArmer;
	/** The hidden H.264 encoder window behind `record_start {quality: "high"}`
	 * (`recording-encoder-host.ts`). Optional: a host or test built without it
	 * answers `high` with `record_quality_unavailable` and records `standard`
	 * exactly as before. */
	readonly recordingEncoder?: RecordingEncoderService;
	/** Reset operator page chrome (find-in-page, zoom) on a tab about to pass to
	 * an agent: the app's own hand-over runs this BEFORE every capability
	 * transfer, and the approval pickup in `tabs.ts` is one too. Optional so a test
	 * context without page controls keeps working. */
	readonly prepareAgent?: (record: TabRecord) => void;
	/** The agent presence overlay and the human/agent arbiter. Optional so a test
	 * context, and any host built without it, runs every action exactly as it
	 * did before the overlay existed. */
	readonly presence?: ActionPresence;
	/** The protection window a `click`/`press` opens on its tab: the per-hop gate
	 * stays armed until an absolute deadline, whatever commands arrive
	 * (`armed-window.ts`). Optional so a test context, and any host built without
	 * it, disarms when the action returns, exactly as before the answer could
	 * come early. */
	readonly windows?: ArmedWindows;
	/** Lease-based background throttling & focus-emulation liveness controller
	 * (`view-presentation.ts`). Optional so test contexts without a keeper run
	 * unchanged. */
	readonly liveness?: BackgroundLiveness;
	/** Optional settle-timing override (defaults to `ACTION_SETTLE_TIMING` in
	 * production; unit tests pass zero-delay timing so non-timing click/press
	 * cases do not sleep 1200 ms each). */
	readonly settleTiming?: ActionSettleTiming;
	/** Put a line in the app's log. Never model-facing. */
	readonly log: (message: string) => void;
	/** Ask the chrome surface to re-render (tabs changed, a prompt moved). */
	readonly onChanged: () => void;
	/** Host facts that `status` publishes: resolved lazily because the profile and
	 * the app version are only knowable once the session exists. */
	readonly facts: () => HostFacts;
}

/** What `status` reports about the host itself. */
export interface HostFacts {
	proto: number;
	appVersion: string;
	/** The resolved `ses.getStoragePath()`, or "" for an in-memory session. */
	profileDir: string;
	profilePersistent: boolean;
	userAgent: string;
	/** Whether the `domain` approval scope can be evaluated (design 12.2's PSL
	 * dependency). Reported rather than inferred so its absence is explainable. */
	domainScope: boolean;
}

/**
 * The identity an action attributes a request to.
 *
 * The session supplies `requester` as `session:<id>` (`_browser_identity_params`).
 * A value that is absent or not in that shape is NOT trusted as an identity —
 * admission then falls back to the request id, which only the caller holds — so a
 * caller cannot invent another session's identity by passing its label. This is
 * the extension's `sessionRequester` rule, and it is what makes a one-shot grant
 * unspendable by anyone else.
 */
export function requesterOf(
	params: Record<string, unknown>,
	requestId: string,
): string {
	const supplied =
		typeof params.requester === "string" ? params.requester.trim() : "";
	return supplied.startsWith("session:") ? supplied : requestId;
}

/** The bare session id behind a requester, for ownership bookkeeping. */
export function sessionIdOf(requester: string): string {
	return requester.startsWith("session:")
		? requester.slice("session:".length)
		: "";
}

/** A bounded, trimmed string param, or "". */
export function stringParam(
	params: Record<string, unknown>,
	key: string,
): string {
	const value = params[key];
	return typeof value === "string" ? value.trim() : "";
}

/** A finite number param, or undefined. */
export function numberParam(
	params: Record<string, unknown>,
	key: string,
): number | undefined {
	const value = params[key];
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}
