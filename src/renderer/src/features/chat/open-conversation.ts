import {
	discardHoverPrewarmedStream,
	discardPrewarmedStream,
	prewarmSessionStream,
	prewarmedSessionStreamId,
} from "@shared/api/local-operator/desktop-api";
import { recordedStreamCapabilityFlags } from "@shared/api/local-operator/desktop-stream-capabilities";
import { probePrewarmedSnapshot } from "@shared/api/local-operator/stream-prewarm-seam";
import { deliveredPrewarmedSnapshotProof } from "@shared/hooks/prewarmed-snapshot-seed";
import {
	type OpenSessionLiveProof,
	type SidebarCallout,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	readCompatiblePaint,
	readPaintCursor,
	requestedHistoryProjection,
} from "@shared/store/paint-cache";
import { getCurrentPath } from "@shared/utils/path-utils";
import type { NavigateFunction } from "react-router-dom";
import {
	HIDE_CROSS_SESSION_KEY,
	readDisplaySeed,
} from "./canonical/display-settings";
import { type OpenEntrance, openTrace, watchSendable } from "./open-trace";
import { readCurrentTranscriptDisplayMode } from "./transcript-display-mode";

/**
 * A SWITCH'S URL IS WRITTEN HERE, WITH ITS COMMIT.
 *
 * WHAT "A SWITCH" MEANS, AND WHAT IS OUTSIDE IT. This owns the URL write of the
 * three entrances that MOVE THE VIEW ONTO A CONVERSATION: the sidebar's rows, the
 * command palette's conversation rows and the `/chat` slash rebind. It is not
 * every URL that names a chat - `chat-page.tsx`'s send path re-points the URL once
 * a draft's session has materialised, and the Schedules and Projects rows write
 * `/chat/<session id>` for somewhere the user is being SENT TO. The palette is on
 * THIS side of the split rather than that one: its conversation rows are
 * `{ type: "session" }` targets that call this rule, so the palette builds no
 * `/chat/<id>` URL of its own. Those are URL-first: they write the route and let the
 * effect open it, so none of them can defer a write behind a read and none carries
 * the defect this file exists for. What is checked by `session-switch.test.mjs` is
 * not "no other file writes a chat URL" - it is that no `/chat/<id>` write in the
 * renderer is a switch the arms have not met, with every site listed and its reason
 * given.
 *
 * THE AGENT ENTRANCES ARE NOT AMONG THEM ANY MORE (issues #844/#849), and this
 * paragraph used to name them: `app.tsx`'s create-agent landing, the agents
 * sidebar's "Chat with agent", the legacy agents page's Chat button, the agent-hub
 * download landing and the palette's agent row all wrote `/chat/<agent id>`. That
 * route has no non-session fallback (the store's `sessionByAgent` map had a reader
 * and no writer), so each of them read as a broken legacy link. They stage a DRAFT
 * now - `stageDraft({ kind, name })` then `/chat` - which is not a switch onto an
 * existing conversation and so is deliberately not a caller of this rule.
 *
 * WHY THE URL MOVES WITH THE COMMIT AND NOT BEHIND THE GUARD READ. `openSession`
 * commits `activeSessionId` in the caller's own frame and validates behind that
 * commit, so by the time the read answers the view has already moved. Writing
 * `/chat/<id>` only on the read's `true` therefore leaves this window's OWN
 * address bar naming the conversation the user just LEFT for the whole round
 * trip - and `ChatPage`'s route-to-store effect reconciles the store TO the
 * route, which is right for a route that arrives from outside (a deep link,
 * Back, a legacy agent link) and wrong for a route this window is still in the
 * middle of writing. The effect re-opened the left conversation as a switch
 * NEWER than the user's own click, so the view went back to the conversation
 * they had left, and the click they made was refused its URL write
 * (`openSession` reports false for it once the reconcile has bumped the
 * generation). Reproduced deterministically by
 * `scripts/session-switch-latency.mjs --race-write` (the second click dispatched
 * at the first one's URL write) and `--race-palette` (the same window reached
 * from the command palette): both end on the FIRST-clicked conversation without
 * this function.
 *
 * WHY ALL THREE ENTRANCES SHARE THIS FILE. The sidebar row, the command palette
 * and the `/chat` slash rebind are three fingers on one switch, and the defect is
 * the DEFERRAL rather than any one finger: fixed in one place and left in the
 * others, the race moves to whichever entrance still defers. One rule, one place.
 *
 * WHAT IT DOES WITH A REFUSED READ. `openSession` rolls the store back to the
 * conversation the user came from, and the URL is put back with it in the same
 * turn, so a failure cannot leave the address bar on a chat nobody is in. The
 * restore reads the rollback target off the STORE rather than remembering the
 * previous id, which makes it idempotent under a superseded read and stops it
 * clobbering a newer click's URL. It is a `replace`: the failed target is not a
 * history entry the user can walk back into.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not cancel the superseded read:
 * `sessions.get` is a request/response op with no abort channel, so a read the
 * user has moved past is abandoned by the store's own navigation guard rather
 * than cancelled - and the stream subscription for the left conversation IS
 * disposed (`use-canonical-session`), which is the part of "clicking one
 * conversation cancels loading for others" the transport can honour. Nothing
 * here adds a second notion of "current": the truth about which switch is current
 * lives in the store, and this function owns only the URL half of it.
 */
/**
 * Starts the conversation-open trace (`open-trace.ts`) for a switch to
 * `sessionId`, and its store-observed `sendable` stage.
 *
 * Observation only: it reads the store and never writes it. A press on the row
 * the view is already on starts nothing, mirroring `openSession`'s own no-op
 * arm - nothing loads, so there is nothing to time, and a trace there would
 * only end as a timeout. Shared by `openConversation` and the native entrance
 * (`app.tsx`), which switches through `setActiveSession` rather than here.
 */
export function beginOpenTrace(
	sessionId: string,
	entrance: OpenEntrance,
): number | null {
	const state = useCanonicalSessionsStore.getState();
	if (state.activeSessionId === sessionId && !state.activeDraftKey) return null;
	const traceId = openTrace.begin(sessionId, entrance);
	watchSendable(
		openTrace,
		traceId,
		() => useCanonicalSessionsStore.getState(),
		useCanonicalSessionsStore.subscribe,
	);
	return traceId;
}

/**
 * THE PREWARM DIES WITH THE SWITCH THAT ASKED FOR IT.
 *
 * `openConversation` asks for the target's stream before React renders. If the
 * navigation then goes somewhere else - the user leaves chat for Settings, a
 * refused open restores the conversation they came from, a later route wins -
 * nothing will ever subscribe to that connection and it would sit open until the
 * prewarm's own TTL (agent review round 1, NIT 1: one stream held for a minute
 * after the click that abandoned it).
 *
 * So the route is watched, for as long as the app runs: one listener pair, armed
 * by the first switch that prewarms, whose body is two reads and - almost always -
 * a `null`. It is safe by construction rather than by a flag on the prewarm:
 * `discardPrewarmedStream` closes only the prewarm for the id it is handed, and an
 * adopted prewarm is already gone, so a late event cannot touch a newer click's
 * connection. Non-DOM hosts (the node test suites, the mini view) have no router
 * to watch and return here.
 */
let watchingPrewarmRoute = false;
function watchPrewarmAbandonment(): void {
	if (watchingPrewarmRoute) return;
	if (typeof window === "undefined") return;
	if (typeof window.addEventListener !== "function") return;
	watchingPrewarmRoute = true;
	const check = () => {
		const target = prewarmedSessionStreamId();
		if (!target) return;
		// Whole-segment match: a session id is one segment of `/chat/<id>`, and a
		// substring test against the whole path could match a prefix of another.
		if (getCurrentPath().split("/").includes(target)) return;
		discardPrewarmedStream(target);
	};
	window.addEventListener("hashchange", check);
	window.addEventListener("popstate", check);
}

export function openConversation(
	navigate: NavigateFunction,
	sessionId: string,
	/**
	 * Which entrance asked, for the open trace only. Optional so the many
	 * callers keep their shape; the sidebar names itself because it is the
	 * entrance the latency report is about.
	 */
	entrance: OpenEntrance = "open",
	validationTicket?: object,
	replyToken?: string,
	callout?: SidebarCallout,
): Promise<boolean> {
	// Any explicit navigation to a conversation (including Cloud rows or the
	// already-active row) supersedes any pending sidebar hover dwell timer.
	cancelPendingHoverPrewarm();
	// Cloud conversations stream from Radient Cloud, not the local desktop stream
	// plane: a desktop prewarm for them would open a connection nothing adopts.
	// Resolve this before the trace block so the trace's pinned click -> request ->
	// prewarm sequence stays intact; the guard itself sits outside `try` below.
	const stForCloud = useCanonicalSessionsStore.getState();
	const rowForCloud = stForCloud.sessions.find(
		(r) => r.session_id === sessionId,
	);
	const isCloudTarget =
		sessionId.startsWith("cloud:") ||
		rowForCloud?.locality === "cloud" ||
		rowForCloud?.host_kind === "radient_cloud";
	// Before the store write, so the trace's zero is the click.
	const traceId = beginOpenTrace(sessionId, entrance);
	if (traceId !== null) {
		/*
		 * THE REQUEST LEAVES HERE - in the click's own task, before the store write
		 * and before React renders anything.
		 *
		 * The pane opens its own subscription from a passive effect, and that flush
		 * is queued behind whatever else the renderer is doing. Measured on the
		 * operator's app (2026-11-08, 21 switches): the click's React commit landed
		 * 38-400 ms after the click, and the subscription request 209-16,584 ms
		 * after it, while the daemon answered in 190-400 ms whenever it arrived -
		 * the switch spent its seconds with nothing in flight. Asking here takes the
		 * request off that queue; the pane adopts the connection when it commits
		 * (`subscribeDesktopStream`), and paints nothing itself.
		 *
		 * The `request` stage is noted from HERE as a FALLBACK, so the trace line
		 * reports when the desktop plane was actually asked rather than when the
		 * subscription was finally built. It is a fallback because the ask can be
		 * REFUSED - the pane then opens its own connection and stamps the real
		 * `request`, replacing this one (agent review round 1, MAJOR 1: stamping here
		 * unconditionally reported `request=0` on switches where nothing left at the
		 * click). When the pane adopts, this stamp is the honest number and it stands.
		 *
		 * The prewarm is GUARDED. It is an optimisation, and an optimisation that can
		 * throw must not be able to eat the click: without this the throw would take
		 * the store write and the `navigate` with it, leaving the user on the
		 * conversation they pressed away from (agent review round 1, MINOR 3).
		 */
		openTrace.note(sessionId, "request", traceId, { fallback: true });
		/*
		 * THIS conversation's placement, not the departed pane's declaration:
		 * the complete-contract flag is per-conversation, and inheriting it asked
		 * for a local target's stream under a peer's declaration (agent review
		 * round 1, MINOR 1).
		 */
		if (!isCloudTarget) {
			try {
				prewarmSessionStream(sessionId, {
					...buildPrewarmOptions(sessionId, "click"),
				});
				watchPrewarmAbandonment();
			} catch {
				// The click proceeds: no prewarm simply means the pane asks for itself.
			}
		}
	}
	const store = useCanonicalSessionsStore.getState();
	const pending = store.openSession(
		sessionId,
		validationTicket,
		replyToken,
		callout,
		prewarmedSnapshotLiveProof(sessionId),
	);
	const written = `/chat/${sessionId}`;
	navigate(written);
	void pending.then((ok) => {
		if (ok) return;
		/*
		 * ONLY WHILE THIS CALL'S OWN WRITE IS STILL THE ROUTE.
		 *
		 * The refusal can arrive after the user has moved on WITHOUT this switch being
		 * the thing that was superseded. `openSession` reports `false` for any newer
		 * intent, and staging a draft is one: `stageDraft` bumps the same
		 * `navigationGeneration` counter (`canonical-sessions-store.ts`) that a switch
		 * does while leaving `activeSessionId` alone, so a restore derived from
		 * `activeSessionId` writes `/chat/<the session the user LEFT>` over the user's
		 * `/chat` - and `ChatPage`'s route-to-store effect then reads that stale route
		 * as an instruction and re-opens it, clearing the draft. Measured: click a row,
		 * press New chat while its `sessions.get` is in flight (the window is the whole
		 * read - 25-32 s on the machine in the report), and the user's New chat is
		 * silently undone. The same restore pulls a user out of Settings when a read
		 * for a deleted session finally answers.
		 *
		 * So the bound is "is my own write still the URL", read from the URL rather
		 * than from the router (`getCurrentPath` reads the hash `navigate` writes
		 * synchronously; the router's `useLocation` mirror lags it by a render, which is
		 * the lag this whole file is about). If anything moved - a newer switch, a
		 * staged draft, a route out of chat entirely - the failure is not this call's to
		 * report and the route is not this call's to repair.
		 */
		if (getCurrentPath() !== written) return;
		const state = useCanonicalSessionsStore.getState();
		/*
		 * A staged draft is the view here, so `/chat` is where the user is, however the
		 * route came to name a session (`stage()` writes `/chat` with the draft in the
		 * same gesture; a caller that stages without writing would otherwise get the
		 * session URL). The draft key is read from the store, which owns it.
		 */
		if (state.activeDraftKey) {
			navigate("/chat", { replace: true });
			return;
		}
		const restored = state.activeSessionId;
		navigate(restored ? `/chat/${restored}` : "/chat", { replace: true });
	});
	return pending;
}

/**
 * EVIDENCE THAT `sessionId`'S SNAPSHOT IS ALREADY IN THIS RENDERER, for
 * `openSession`'s skip-validation arm (`OpenSessionLiveProof`).
 *
 * WHAT IT PROVES. The stream prewarm's record for this exact session - the
 * click slot, or a hover slot the click's prewarm call has just promoted - is
 * alive and unclaimed AND already holds a delivered snapshot frame for this
 * session (`probePrewarmedSnapshot`), and that frame is the one the pane will
 * seed its first commit from: it parses as a valid snapshot naming this exact
 * session (outer and inner id) and passes the seed builder's pre-fold content
 * checks (`deliveredPrewarmedSnapshotProof`) - so the rows are present in the
 * same render that unblocks the composer. The parse is cached, so the mount's
 * seed read reuses it instead of parsing twice.
 *
 * WHAT IT DOES NOT PROVE - every one of these returns `undefined` and leaves
 * today's behaviour (the validation window, closed by the pane's own stream
 * report) in place: no prewarm record (unknown/expired/never-opened), a record
 * for another session, an ended or already-adopted record, a delta-resume
 * record, a buffer with state-bearing frames before the snapshot, a record
 * whose snapshot has not arrived yet, a frame that fails identity/shape, or a
 * snapshot the seed builder cannot seed from (no frontend/history, missing
 * cursor, empty page). Any throw is treated the same way: uncertainty never
 * skips the window.
 */
function prewarmedSnapshotLiveProof(
	sessionId: string,
): OpenSessionLiveProof | undefined {
	try {
		const probe = probePrewarmedSnapshot(sessionId);
		if (!probe.ok) return undefined;
		if (deliveredPrewarmedSnapshotProof(sessionId, probe.peek.data) === null)
			return undefined;
		return { source: "prewarmed-snapshot", sessionId };
	} catch {
		return undefined;
	}
}

function buildPrewarmOptions(sessionId: string, slot: "click" | "hover") {
	const before = useCanonicalSessionsStore.getState();
	const remoteOwned = remoteOwnedId(
		before.sessions,
		before.placementFacts,
		sessionId,
	);
	const displayMode = readCurrentTranscriptDisplayMode();
	const hideCrossSession = readDisplaySeed()[HIDE_CROSS_SESSION_KEY] === true;
	const capabilities = recordedStreamCapabilityFlags();
	const projection = requestedHistoryProjection({
		openFrame: capabilities?.openFrame,
		condensed: capabilities?.condensedHistory === true && !remoteOwned,
		displayMode,
		hideCrossSession,
	});
	return {
		remoteOwned,
		displayMode,
		hideCrossSession,
		...readPaintCursor(readCompatiblePaint(sessionId, projection)),
		slot,
	};
}

/**
 * Dwell before a sidebar row hover opens a speculative `/events` prewarm
 * stream.
 *
 * WHY 45 MS. A single animation frame (~16 ms) fired speculative streams for
 * every intermediate row during ordinary pointer sweeps across the sidebar,
 * creating bursts of aborted `/events` streams (`switch(499)`) and cold facade
 * builds that competed with the actually clicked conversation. A 45 ms dwell
 * filters transient pass-throughs while still prewarming ahead of deliberate
 * hovers (typically 120-300 ms before click); `pointerdown` still calls
 * `prewarmConversationNow` immediately with zero dwell.
 */
export const HOVER_PREWARM_DWELL_MS = 45;

/**
 * The pending hover-dwell prewarm, at most one (a pointer hovers one row):
 * `scheduleHoverPrewarm` arms it, `cancelHoverPrewarm` (or a new target, or
 * `pointerdown`/click's own prewarm) cancels it before it can open anything.
 */
let pendingHoverPrewarm: { sessionId: string; cancel: () => void } | null =
	null;

function cancelPendingHoverPrewarm(sessionId?: string): void {
	if (pendingHoverPrewarm === null) return;
	if (sessionId !== undefined && pendingHoverPrewarm.sessionId !== sessionId)
		return;
	pendingHoverPrewarm.cancel();
	pendingHoverPrewarm = null;
}

/** Immediately start a speculative hover-slot prewarm on primary `pointerdown`. */
export function prewarmConversationNow(sessionId: string): void {
	if (!sessionId) return;
	// Primary pointerdown on ANY row supersedes any pending hover dwell timer
	// (including a timer armed on another row the pointer just left).
	cancelPendingHoverPrewarm();
	if (useCanonicalSessionsStore.getState().activeSessionId === sessionId)
		return;
	try {
		if (!sessionId.startsWith("cloud:"))
			prewarmSessionStream(sessionId, buildPrewarmOptions(sessionId, "hover"));
	} catch {
		// Speculative prewarm failures are silent; the click path opens normally.
	}
}

/**
 * Start a speculative hover-slot prewarm for a sidebar session item after a
 * short `HOVER_PREWARM_DWELL_MS` (45 ms) dwell.
 *
 * Transient pointer pass-throughs across sidebar rows cancel on `pointerleave`
 * (or on entering the next row) before the timer fires and never hit the
 * backend, while deliberate hovers still open a hover-slot stream ahead of
 * `pointerdown`/`click`. Primary `pointerdown` calls `prewarmConversationNow`
 * immediately without waiting for the dwell timer.
 *
 * A record already held for this session is reused by `prewarmSessionStream`
 * (cursor-identical re-entry just refreshes its LRU position), so repeated
 * `pointerenter` events cost nothing.
 */
export function scheduleHoverPrewarm(sessionId: string): void {
	if (!sessionId) return;
	if (useCanonicalSessionsStore.getState().activeSessionId === sessionId)
		return;
	if (pendingHoverPrewarm?.sessionId === sessionId) return;
	cancelPendingHoverPrewarm();
	const id = setTimeout(() => {
		pendingHoverPrewarm = null;
		prewarmConversationNow(sessionId);
	}, HOVER_PREWARM_DWELL_MS);
	pendingHoverPrewarm = {
		sessionId,
		cancel: () => clearTimeout(id),
	};
}

/** Cancel any pending hover prewarm and release any unclaimed hover stream. */
export function cancelHoverPrewarm(sessionId: string): void {
	if (!sessionId) return;
	cancelPendingHoverPrewarm(sessionId);
	discardHoverPrewarmedStream(sessionId);
}
