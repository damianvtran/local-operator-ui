/**
 * The renderer's end of the machine-wide desktop feed.
 *
 * Four jobs, and the first three have the same shape: each one REPLACES A TIMER
 * rather than adding one.
 *
 * 1. **The unseen mark arrives on the event.** Each `attention` frame is merged
 *    into its catalogue row through the store's revision-guarded merge, so the
 *    mark appears when the completion happens instead of up to 5 s later.
 * 2. **The catalogue refreshes on an invalidation.** A `catalogue` frame bumps a
 *    revision the sidebar watches; that revision replaces the 5 s
 *    `sessions.list` timer, whose per-row cost is a transcript-tail preview scan
 *    that grows with the store. The revision is EXPOSED rather than acted on
 *    here, because the sidebar owns `fetchSessions` and the 30 s safety poll that
 *    backs the event up.
 * 3. **The row's status arrives on the event.** Each `session_status` frame
 *    carries the backend's derived `{code, label}` and the revision it was
 *    published under, so a gate answer or a completed turn paints its row
 *    instead of waiting up to the safety poll for a whole catalogue read. The
 *    frame is applied IN PLACE and leaves one value for two writers to disagree
 *    about, which is what the guard in the store's list merge settles.
 * 4. **The authoring lists refresh on an invalidation that replaces NOTHING.**
 *    `profiles.list`/`teams.list` have no poll to replace - `staleTime: 10_000`
 *    is a freshness window refetched on mount and on window focus, not a
 *    cadence - so the `authoring` frame is the only event-driven refresh those
 *    two lists will ever have. It exists because the writer is usually an AGENT:
 *    a team or profile created over there happens with no click in this window
 *    and nothing for the renderer to invalidate a cache from, which is the
 *    reported defect this frame removes.
 *
 * CAPABILITY-GATED BOTH WAYS, and the gate is deliberately about what this app
 * can DO, not only what the backend advertises: `features.desktop_feed` absent
 * (an older backend) OR no `window.api.desktop.feed` (browser development, where
 * there is no relay and no native delivery) means the hook reports `available:
 * false` and the sidebar keeps the poll it has today. An old renderer against a
 * new backend is equally untouched — it never calls this.
 *
 * The disconnected state is surfaced rather than swallowed. A dead socket after
 * a sleep/wake is indistinguishable from a quiet machine unless somebody says
 * so, and the failure it hides is invisible: no banner, no mark, no reconnect.
 * The line the sidebar renders from this is the cheapest honest answer.
 */

import { intentReceipts } from "@features/chat/intent-receipt";
import {
	applyAuthorizeFrame,
	clearAuthorizeNotices,
} from "@features/team-bridge/team-bridge-approvals-model";
import { emitCrossingFeedEvent } from "@features/team-bridge/team-bridge-crossing-model";
import { applyAgentAvatarFrame } from "@shared/agent-avatar/agent-avatar";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { hostPublishRecord } from "@shared/lib/host-publish-record";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useEffect, useRef, useState } from "react";
import type {
	DesktopFeedFrame,
	SessionStatusFrameCounts,
} from "../../../../shared/desktop-session-contract";

export type DesktopFeedConnection = {
	/** The backend advertises the feed AND this build can consume it. */
	available: boolean;
	/** The feed socket is live. Meaningless (and reported false) when unavailable. */
	connected: boolean;
	/**
	 * Whether the transport has REPORTED a state at all, ever.
	 *
	 * WHY THIS IS NOT `connected`'s job (round 1, Q3). `connected` starts `false` and
	 * the first `watchState` callback arrives a few milliseconds after mount, so a
	 * banner gated on `!connected` alone drew "Not connected to the backend" for one
	 * frame on every launch - a statement about a connection the app had not yet
	 * asked about, and about the last known state before there is one. A reader
	 * cannot act on it and the next paint contradicts it. `reported` is the fact that
	 * distinguishes "not connected" from "not asked yet".
	 */
	reported: boolean;
	/**
	 * The backend's catalogue revision as of the last `catalogue` frame, or null
	 * before the first one. A sidebar effect keyed on this refetches once per
	 * invalidation.
	 */
	catalogueRevision: number | null;
	/**
	 * Every edge that can move a row's TIME, counted. A sidebar effect keyed on
	 * this refetches once per edge, exactly as it does for `catalogueRevision` -
	 * and it exists because that frame is not promised for every edge.
	 *
	 * WHY THE BINS NEED THEIR OWN TRIGGER (2026-09-28, the operator's report). A
	 * row's bin and its relative label read the transcript's activity clock
	 * (`updated_at`), and a completed turn advances that clock on disk - but the
	 * client only learns the new value from a LIST read. The backend publishes a
	 * `catalogue` invalidation when a completion moves the row's ORDER KEY, and
	 * that covers the common case; it cannot fire for a completion that moves no
	 * key (a session already in its completion band, with the busy band missed),
	 * and there the row sat in its old bin until the 30 s safety poll - measured
	 * live: 26.3 s after the completion, on the installed runtime. So the two
	 * events that ARE always published for a finished turn - the row's
	 * `session_status` transition and its `attention` mark - also re-read the
	 * catalogue, coalesced into the same request the catalogue frames take.
	 *
	 * A COUNTER rather than a revision because the frames carry none for this
	 * edge: any change re-runs the effect, and two edges in one frame are one
	 * refetch either way (the store's coalescer is the second half of that rule).
	 */
	activityRevision: number;
	/**
	 * The backend's AUTHORING revision as of the last `authoring` frame, or null
	 * before the first one.
	 *
	 * Null is also the answer an older backend gives forever, which is what keeps
	 * this capability-free: a consumer guards on `null` and a frame that never
	 * arrives changes nothing. Consumed by the authoring queries themselves rather
	 * than by the sidebar - see the fourth job above.
	 */
	authoringRevision: number | null;
	/**
	 * Advances only when an already-established feed reconnects. The first open
	 * is not an invalidation: mount already fetched the current authoring lists.
	 */
	authoringReconnectRevision: number;
	/**
	 * The last `code_requests` frame's session and revision, or null before the
	 * first one - which is also the answer an older backend gives forever, so a
	 * consumer guards on null and a frame that never arrives changes nothing.
	 *
	 * EXPOSED rather than acted on here, exactly as `authoringRevision` is: the
	 * frame says ONE SESSION's ledger moved, and what that invalidates is that
	 * session's query key, which belongs to its owner (the code-review hooks).
	 * Handed the pair verbatim - the session id travels because the ledger is per
	 * conversation and a frame without it could not say whose list to re-read -
	 * and the CONSUMER drops a frame for a session it is not showing.
	 */
	codeRequestsRevision: { sessionId: string; revision: number } | null;
	/**
	 * The voice slot as the last `voice` frame stated it (`docs/design/
	 * session-voice.md`), or `undefined` before the first one - which is also what
	 * a backend without `features.voice` gives forever. `null` is a real value:
	 * voice is off everywhere. Exposed rather than acted on, like the revisions
	 * above: the voice controller owns what the slot means.
	 */
	voiceActive: { session_id: string; enabled_at: number } | null | undefined;
	/**
	 * The last `config` frame, or null before the first one - which is also the
	 * answer an older backend gives forever, so a consumer guards on null and a
	 * frame that never arrives changes nothing.
	 *
	 * EXPOSED rather than acted on, exactly as `catalogueRevision` and its
	 * siblings are: what a config change invalidates belongs to the modules that
	 * own those query keys (the i18n store's writer is the language consumer).
	 * The pair carries the frame's own identity - `epoch` and `seq` - so the
	 * consumer can dedupe a re-delivered frame, and `changedKeys` so it can ask
	 * its own question ("did language move?") of a frame that may name several
	 * keys.
	 */
	configChange: {
		changedKeys: string[];
		/** The resolved tag, on every config frame (see the contract). */
		language: string;
		epoch: string;
		seq: number;
	} | null;
};

/**
 * The last `notifications` frame, held at MODULE scope.
 *
 * WHY NOT A FIELD ON `useDesktopFeed`'s ANSWER, like `codeRequestsRevision`.
 * Every `useDesktopFeed()` call opens its own IPC subscription and reads
 * `window` during render. The reel's consumers (the rail's count badge, the
 * page, the drawer tab, the transcript's flag lines) are many and are mounted
 * in places that must not grow either: the collapsed strip is pinned to exactly
 * ONE subscription (`aida-rail-marks.test.mjs`), and the transcript is
 * server-rendered by its paint tests, where `window` does not exist. So the
 * frame rides the subscriptions that already exist - the app-level locale sync
 * and the rail's keeper/list are always mounted - and a consumer reads it
 * through `useSyncExternalStore`, which opens nothing and has a server snapshot.
 * Its other kind of consumer wants the EDGE and no value at all: the dock/tray
 * claim's owner (`use-queued-ask-attention.ts`) subscribes imperatively and
 * re-reads the asks index, rendering nothing.
 *
 * ONE RECORD PER FRAME, NOT PER SUBSCRIBER. Each existing subscription receives
 * the same frame, so publication is deduplicated on the frame's identity
 * (`epoch` + `seq`: the feed's sequence restarts per process, and its epoch is
 * fresh per process). Identity, not `payload.revision`: an ask-queue change can
 * arrive with an unchanged store revision and must still invalidate (R1/Q1).
 */
export type NotificationsFrame = {
	/** `${epoch}:${seq}` - the frame's identity, unique across restarts. */
	key: string;
	revision: number;
	unreadCount: number;
	/** Badge-silent `priority="low"` unread count; defaults to 0 on older cores. */
	lowUnreadCount: number;
	waitingCount: number;
	waitingUnreadCount: number;
};

let latestNotificationsFrame: NotificationsFrame | null = null;
/** The last `agent.avatar.changed` frame applied (see its branch below). */
let lastAvatarFrameKey: string | null = null;
const notificationsFrameListeners = new Set<() => void>();

function publishNotificationsFrame(
	frame: Extract<DesktopFeedFrame, { type: "notifications" }>,
): void {
	const key = `${frame.epoch}:${frame.seq}`;
	// IPC dispatches one event to every listener before the next event, so the
	// latest key is enough to collapse N subscribers' deliveries into one.
	if (latestNotificationsFrame?.key === key) return;
	latestNotificationsFrame = {
		key,
		revision: frame.payload.revision,
		unreadCount: frame.payload.unread_count,
		lowUnreadCount:
			typeof frame.payload.low_unread_count === "number"
				? Math.max(0, frame.payload.low_unread_count)
				: 0,
		waitingCount: frame.payload.waiting_count,
		waitingUnreadCount: frame.payload.waiting_unread_count,
	};
	for (const listener of notificationsFrameListeners) listener();
}

/** The `useSyncExternalStore` triple for the record above. */
export const notificationsFrameRecord = {
	subscribe(listener: () => void): () => void {
		notificationsFrameListeners.add(listener);
		return () => {
			notificationsFrameListeners.delete(listener);
		};
	},
	snapshot: (): NotificationsFrame | null => latestNotificationsFrame,
	/* A server render has received no frame, by construction. */
	serverSnapshot: (): NotificationsFrame | null => null,
};

/**
 * One `session_status` transition, as the transport saw it.
 *
 * WHY THIS IS A RECORD AND NOT A FIELD ON `useDesktopFeed`'s ANSWER. Its reader
 * (`use-queued-ask-attention.ts`, mounted in the app shell) acts on the edge
 * itself - invalidate one query - and needs no render of its own; a field would
 * paint that shell once per status frame, for a fact it only forwards. Module
 * scope also opens no second IPC subscription: every mounted `useDesktopFeed()`
 * publishes the same frame and the key collapses the deliveries.
 */
export type SessionStatusTransition = {
	/** `${epoch}:${seq}` - the frame's identity, unique across restarts. */
	key: string;
	sessionId: string;
	/** The backend's derived code AFTER this frame. */
	code: string;
};

let latestSessionStatusTransition: SessionStatusTransition | null = null;
const sessionStatusTransitionListeners = new Set<
	(transition: SessionStatusTransition) => void
>();

function publishSessionStatusTransition(
	frame: Extract<DesktopFeedFrame, { type: "session_status" }>,
): void {
	const key = `${frame.epoch}:${frame.seq}`;
	if (latestSessionStatusTransition?.key === key) return;
	latestSessionStatusTransition = {
		key,
		sessionId: frame.session_id,
		code: frame.payload.code,
	};
	const transition = latestSessionStatusTransition;
	for (const listener of sessionStatusTransitionListeners) listener(transition);
}

/**
 * The record of `session_status` transitions, subscribed IMPERATIVELY.
 *
 * Imperatively rather than through `useSyncExternalStore` because its only
 * reader wants the edge, not a value: it invalidates a query inside the
 * listener and renders nothing.
 */
export const sessionStatusTransitions = {
	subscribe(
		listener: (transition: SessionStatusTransition) => void,
	): () => void {
		sessionStatusTransitionListeners.add(listener);
		return () => {
			sessionStatusTransitionListeners.delete(listener);
		};
	},
};

type NativeDesktopFeed = NonNullable<
	NonNullable<
		NonNullable<NonNullable<typeof globalThis.window>["api"]>["desktop"]
	>["feed"]
>;

type DesktopFeedKey = keyof DesktopFeedConnection;

export type UseDesktopFeedOptions = {
	/**
	 * Optional subset of fields this consumer observes. When supplied, updates
	 * to unpicked fields do not call `setState` on this hook instance.
	 */
	pick?: readonly DesktopFeedKey[];
	/**
	 * When `false`, this caller does not participate in the shared feed
	 * subscription (no refcount bump, no store reset, no re-renders).
	 */
	enabled?: boolean;
};

type FeedSnapshotState = Omit<DesktopFeedConnection, "available">;

type FeedSubscriber = {
	pick: ReadonlySet<DesktopFeedKey> | null;
	setConnected: (v: boolean) => void;
	setReported: (v: boolean) => void;
	setCatalogueRevision: (v: number | null) => void;
	setActivityRevision: (v: number) => void;
	setAuthoringRevision: (v: number | null) => void;
	setAuthoringReconnectRevision: (v: number) => void;
	setCodeRequestsRevision: (
		v: { sessionId: string; revision: number } | null,
	) => void;
	setVoiceActive: (
		v: { session_id: string; enabled_at: number } | null | undefined,
	) => void;
	setConfigChange: (v: DesktopFeedConnection["configChange"]) => void;
};

const EMPTY_FEED_STATE: FeedSnapshotState = {
	connected: false,
	reported: false,
	catalogueRevision: null,
	activityRevision: 0,
	authoringRevision: null,
	authoringReconnectRevision: 0,
	codeRequestsRevision: null,
	voiceActive: undefined,
	configChange: null,
};

// Module-level ref-counted singleton binding: one `native.subscribe` and one
// `native.watchState` per window across all mounted `useDesktopFeed` callers,
// automatically reset when `window.api.desktop.feed` changes between tests.
let boundNative: NativeDesktopFeed | null = null;
let offNativeState: (() => void) | null = null;
let offNativeFrames: (() => void) | null = null;
let singletonWasConnected = false;
let singletonHasConnected = false;
let singletonState: FeedSnapshotState = { ...EMPTY_FEED_STATE };
const feedSubscribers = new Set<FeedSubscriber>();

function wantsKey(sub: FeedSubscriber, key: DesktopFeedKey): boolean {
	return sub.pick === null || sub.pick.has(key);
}

function detachNativeFeed(resetAll: boolean): void {
	offNativeFrames?.();
	offNativeFrames = null;
	offNativeState?.();
	offNativeState = null;
	singletonWasConnected = false;
	singletonHasConnected = false;
	// Clear the entire snapshot when the last subscriber unmounts (not only when
	// `native` swaps) so a later remount on the same feed starts clean instead of
	// replaying stale edge frames like `configChange` before local-write guards run.
	singletonState = { ...EMPTY_FEED_STATE };
	if (resetAll) {
		feedSubscribers.clear();
		boundNative = null;
	}
}

function ensureNativeFeedAttached(native: NativeDesktopFeed): void {
	if (boundNative !== native) {
		detachNativeFeed(true);
		boundNative = native;
	}
	if (offNativeFrames && offNativeState) return;
	const applyAttention = useCanonicalSessionsStore.getState().applyAttention;
	const applySessionStatus =
		useCanonicalSessionsStore.getState().applySessionStatus;
	offNativeState = native.watchState(({ connected: nextConnected }) => {
		let reconnected = false;
		if (nextConnected) {
			if (singletonHasConnected && !singletonWasConnected) {
				// A reconnect starts from a backend baseline rather than replaying
				// changes during the outage. Invalidate once even when its revision
				// did not advance because there were no feed subscribers.
				singletonState.authoringReconnectRevision += 1;
				reconnected = true;
			}
			singletonHasConnected = true;
		}
		/*
		 * A DROPPED CONNECTION WIPES WHAT WAS LEARNED ABOUT THE HOST: the daemon
		 * may be replaced before it returns, and the renderer is not reloaded
		 * when that happens. Wiped on the drop rather than on the return so an
		 * outage never leaves a lock the record cannot vouch for.
		 */
		if (!nextConnected) hostPublishRecord.reset();
		/*
		 * The prompt notice is live-only: a frame lost in the outage could be the
		 * one that closes it, so a dropped feed clears every standing notice
		 * rather than leave one up for a prompt that has already ended.
		 */
		if (!nextConnected) clearAuthorizeNotices();
		singletonWasConnected = nextConnected;
		singletonState.reported = true;
		singletonState.connected = nextConnected;
		for (const sub of feedSubscribers) {
			if (reconnected && wantsKey(sub, "authoringReconnectRevision")) {
				sub.setAuthoringReconnectRevision(
					singletonState.authoringReconnectRevision,
				);
			}
			if (wantsKey(sub, "reported")) sub.setReported(true);
			if (wantsKey(sub, "connected")) sub.setConnected(nextConnected);
		}
	});
	offNativeFrames = native.subscribe((frame: DesktopFeedFrame) => {
		/* Every feed frame names the process that produced it (applied ONCE per frame). */
		hostPublishRecord.observeProcess(frame.epoch);
		if (frame.type === "attention") {
			applyAttention(frame.session_id, frame.payload);
			/*
			 * A STANDING or NEW completion mark is one of the two edges that always
			 * accompanies a finished turn, so it re-reads the catalogue (see
			 * `activityRevision`). `unseen === false` - a receipt being CLEARED - is
			 * deliberately not one: an acknowledgement writes no transcript byte, so
			 * no row's time moved and there is nothing to re-read.
			 */
			if (frame.payload.unseen === true) {
				singletonState.activityRevision += 1;
				const next = singletonState.activityRevision;
				for (const sub of feedSubscribers) {
					if (wantsKey(sub, "activityRevision")) sub.setActivityRevision(next);
				}
			}
			return;
		}
		/*
		 * The row's status, pushed instead of re-read. Projected onto its two
		 * fields (`code`, `label`) so wire `revision` is never stamped onto
		 * `row.status`. Dispatched once per frame across all mounted hooks.
		 */
		if (frame.type === "session_status") {
			applySessionStatus(
				frame.session_id,
				{ code: frame.payload.code, label: frame.payload.label },
				frame.payload.revision,
				frame.epoch,
				statusFrameCounts(frame.payload),
			);
			publishSessionStatusTransition(frame);
			singletonState.activityRevision += 1;
			const next = singletonState.activityRevision;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "activityRevision")) sub.setActivityRevision(next);
			}
			return;
		}
		if (frame.type === "catalogue") {
			const next = frame.payload.revision;
			singletonState.catalogueRevision = next;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "catalogueRevision")) sub.setCatalogueRevision(next);
			}
			return;
		}
		if (frame.type === "settings_intent") {
			useCanonicalSessionsStore
				.getState()
				.applySettingsIntentFrame(
					frame.session_id,
					frame.payload.kind,
					frame.payload.intent,
				);
			// The pick/answer timing receipt confirms here when this frame is the
			// applied echo of a tracked model/effort pick (single-shot, silent).
			intentReceipts.noteSettingsFrame(
				frame.session_id,
				frame.payload.kind,
				frame.payload.intent,
			);
			return;
		}
		if (frame.type === "answer_intent") {
			// Terminal state of one durable answer intent: the answer receipt's
			// honest confirmation (state `applied`, join id = the intent id).
			// Nothing else in the renderer reads this frame yet.
			intentReceipts.observeAnswerIntentFrame(
				frame.session_id,
				frame.payload.intent,
			);
			return;
		}
		if (frame.type === "authoring") {
			const next = frame.payload.revision;
			singletonState.authoringRevision = next;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "authoringRevision")) sub.setAuthoringRevision(next);
			}
		}
		if (frame.type === "code_requests") {
			const next = {
				sessionId: frame.session_id,
				revision: frame.payload.revision,
			};
			singletonState.codeRequestsRevision = next;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "codeRequestsRevision"))
					sub.setCodeRequestsRevision(next);
			}
			return;
		}
		if (frame.type === "notifications") {
			publishNotificationsFrame(frame);
			return;
		}
		if (frame.type === "agent.avatar.changed") {
			const key = `${frame.epoch}:${frame.seq}`;
			if (lastAvatarFrameKey !== key) {
				lastAvatarFrameKey = key;
				applyAgentAvatarFrame(frame.payload);
			}
			return;
		}
		if (frame.type === "team_bridge_authorize") {
			applyAuthorizeFrame(frame.payload, `${frame.epoch}:${frame.seq}`);
			return;
		}
		if (frame.type === "team_bridge_crossing") {
			const events = frame.payload?.events;
			let dispatched = false;
			if (Array.isArray(events)) {
				for (const eventName of events) {
					if (
						eventName === "crossing_request_changed" ||
						eventName === "crossing_approval_changed"
					) {
						emitCrossingFeedEvent(eventName);
						dispatched = true;
					}
				}
			}
			// Unknown or empty event list still refreshes both Crossing domains so
			// future daemon event names never silently stall badges or Approvals.
			if (!dispatched) {
				emitCrossingFeedEvent("crossing_request_changed");
				emitCrossingFeedEvent("crossing_approval_changed");
			}
			return;
		}
		if (
			frame.type === "crossing_request_changed" ||
			frame.type === "crossing_approval_changed"
		) {
			emitCrossingFeedEvent(frame.type, frame.payload);
			return;
		}
		if (frame.type === "voice") {
			const next = frame.payload.active ?? null;
			singletonState.voiceActive = next;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "voiceActive")) sub.setVoiceActive(next);
			}
			return;
		}
		if (frame.type === "config") {
			const next = {
				changedKeys: frame.payload.changed_keys,
				language: frame.payload.language,
				epoch: frame.epoch,
				seq: frame.seq,
			};
			singletonState.configChange = next;
			for (const sub of feedSubscribers) {
				if (wantsKey(sub, "configChange")) sub.setConfigChange(next);
			}
		}
	});
}

function readInitialFeedState(
	native: NativeDesktopFeed | undefined,
): FeedSnapshotState {
	// Shallow-copy level state for late mounts without replaying already-delivered
	// edge frames (`configChange`) emitted before this hook subscribed.
	return native && native === boundNative
		? { ...singletonState, configChange: null }
		: EMPTY_FEED_STATE;
}

export function useDesktopFeed(
	options?: UseDesktopFeedOptions,
): DesktopFeedConnection {
	const enabled = options?.enabled !== false;
	const capabilities = useDesktopCapabilities();
	/*
	 * `globalThis.window` rather than `window`: this hook is rendered by suites
	 * that paint the page with `react-dom/server`, where no `window` exists and a
	 * bare reference throws `ReferenceError: window is not defined` before the
	 * markup is produced.
	 */
	const native = globalThis.window?.api?.desktop?.feed;
	const available =
		desktopFeatureEnabled(capabilities.data, "desktop_feed") && Boolean(native);
	const initial = readInitialFeedState(native);
	const [connected, setConnected] = useState(() => initial.connected);
	const [reported, setReported] = useState(() => initial.reported);
	const [catalogueRevision, setCatalogueRevision] = useState<number | null>(
		() => initial.catalogueRevision,
	);
	const [activityRevision, setActivityRevision] = useState(
		() => initial.activityRevision,
	);
	const [authoringRevision, setAuthoringRevision] = useState<number | null>(
		() => initial.authoringRevision,
	);
	const [authoringReconnectRevision, setAuthoringReconnectRevision] = useState(
		() => initial.authoringReconnectRevision,
	);
	const [codeRequestsRevision, setCodeRequestsRevision] = useState<{
		sessionId: string;
		revision: number;
	} | null>(() => initial.codeRequestsRevision);
	const [voiceActive, setVoiceActive] = useState<
		{ session_id: string; enabled_at: number } | null | undefined
	>(() => initial.voiceActive);
	const [configChange, setConfigChange] = useState<
		DesktopFeedConnection["configChange"]
	>(() => initial.configChange);

	// Track `pick` via ref so inline arrays at call sites do not tear down and
	// re-register the subscriber on every render. Also uses only `useState`,
	// `useRef`, and `useEffect` to stay compatible with minimal React hook stubs
	// in `scripts/session-status-feed.test.mjs`.
	const pickListRef = useRef<readonly DesktopFeedKey[] | undefined>(undefined);
	const pickSetRef = useRef<ReadonlySet<DesktopFeedKey> | null>(null);
	const nextPick = options?.pick;
	if (nextPick !== pickListRef.current) {
		pickListRef.current = nextPick;
		pickSetRef.current = nextPick ? new Set(nextPick) : null;
	}
	const subscriberRef = useRef<FeedSubscriber | null>(null);
	if (subscriberRef.current) {
		subscriberRef.current.pick = pickSetRef.current;
	}

	const renderedStateRef = useRef<FeedSnapshotState>(initial);
	renderedStateRef.current = {
		connected,
		reported,
		catalogueRevision,
		activityRevision,
		authoringRevision,
		authoringReconnectRevision,
		codeRequestsRevision,
		voiceActive,
		configChange,
	};
	const wasDisabledRef = useRef(false);
	useEffect(() => {
		if (!enabled) {
			wasDisabledRef.current = true;
			return;
		}
		const wasDisabled = wasDisabledRef.current;
		wasDisabledRef.current = false;
		if (!available || !native) {
			// The gate closing must also clear the state it published: a backend
			// that loses the capability (a downgrade under a running app) must not
			// leave the sidebar rendering a connection it no longer has.
			setConnected(false);
			setReported(false);
			/* The runtime may have changed under us (see `host-publish-record.ts`). */
			hostPublishRecord.reset();
			return;
		}
		if (boundNative !== native) {
			detachNativeFeed(true);
			// Assign before registering `sub` so `ensureNativeFeedAttached` does not
			// treat `boundNative === null` as a second backend swap and wipe `sub`.
			boundNative = native;
		}
		const sub: FeedSubscriber = {
			pick: pickSetRef.current,
			setConnected,
			setReported,
			setCatalogueRevision,
			setActivityRevision,
			setAuthoringRevision,
			setAuthoringReconnectRevision,
			setCodeRequestsRevision,
			setVoiceActive,
			setConfigChange,
		};
		subscriberRef.current = sub;
		feedSubscribers.add(sub);
		const alreadyAttached = Boolean(offNativeFrames && offNativeState);
		ensureNativeFeedAttached(native);
		// Sync late-mounting or re-enabled subscribers whenever current singleton
		// level state differs (`!Object.is`) from this hook's last rendered values,
		// so transitions back to `false` / `null` / baseline never leave stale UI
		// while unchanged mounts skip spurious `set*` calls (including minimal hook
		// stubs in `session-status-feed.test.mjs`). `configChange` stays excluded so
		// already-delivered edge frames do not replay.
		if (alreadyAttached || wasDisabled) {
			const rendered = renderedStateRef.current;
			if (
				wantsKey(sub, "connected") &&
				!Object.is(rendered.connected, singletonState.connected)
			) {
				setConnected(singletonState.connected);
			}
			if (
				wantsKey(sub, "reported") &&
				!Object.is(rendered.reported, singletonState.reported)
			) {
				setReported(singletonState.reported);
			}
			if (
				wantsKey(sub, "catalogueRevision") &&
				!Object.is(rendered.catalogueRevision, singletonState.catalogueRevision)
			) {
				setCatalogueRevision(singletonState.catalogueRevision);
			}
			if (
				wantsKey(sub, "activityRevision") &&
				!Object.is(rendered.activityRevision, singletonState.activityRevision)
			) {
				setActivityRevision(singletonState.activityRevision);
			}
			if (
				wantsKey(sub, "authoringRevision") &&
				!Object.is(rendered.authoringRevision, singletonState.authoringRevision)
			) {
				setAuthoringRevision(singletonState.authoringRevision);
			}
			if (
				wantsKey(sub, "authoringReconnectRevision") &&
				!Object.is(
					rendered.authoringReconnectRevision,
					singletonState.authoringReconnectRevision,
				)
			) {
				setAuthoringReconnectRevision(
					singletonState.authoringReconnectRevision,
				);
			}
			if (
				wantsKey(sub, "codeRequestsRevision") &&
				!Object.is(
					rendered.codeRequestsRevision,
					singletonState.codeRequestsRevision,
				)
			) {
				setCodeRequestsRevision(singletonState.codeRequestsRevision);
			}
			if (
				wantsKey(sub, "voiceActive") &&
				!Object.is(rendered.voiceActive, singletonState.voiceActive)
			) {
				setVoiceActive(singletonState.voiceActive);
			}
		}
		return () => {
			if (subscriberRef.current === sub) subscriberRef.current = null;
			feedSubscribers.delete(sub);
			if (feedSubscribers.size === 0 && boundNative === native) {
				detachNativeFeed(false);
			}
		};
	}, [enabled, available, native]);

	return {
		available,
		connected: available && connected,
		reported: available && reported,
		catalogueRevision,
		activityRevision,
		authoringRevision,
		authoringReconnectRevision,
		codeRequestsRevision,
		configChange,
		voiceActive,
	};
}

/**
 * The background-work counts a `session_status` frame carries, projected onto
 * exactly the row's field names - or `undefined` for an older backend's frame,
 * which carries only the derived pair and must leave the row's counts alone.
 *
 * Projected key by key for the same reason the status pair is: the store
 * spreads what it is given onto the row, and the payload's `code`/`label`/
 * `revision` are not row fields. A key is copied only when the wire sent it, so
 * an absent count stays "as the list last said" rather than becoming `undefined`.
 */
export function statusFrameCounts(
	payload: SessionStatusFrameCounts,
): SessionStatusFrameCounts | undefined {
	if (typeof payload.background_work !== "boolean") return undefined;
	const counts: SessionStatusFrameCounts = {
		background_work: payload.background_work,
	};
	for (const key of [
		"subagents_running",
		"subagents_queued",
		"jobs_running",
		"waiting_on",
	] as const) {
		if (key in payload) counts[key] = payload[key] ?? null;
	}
	return counts;
}
