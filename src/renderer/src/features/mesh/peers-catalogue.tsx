/**
 * The sidebar's half of the federated read: ONE ambient observer over the
 * peers-inclusive catalogue, and the write that lands its remote rows in the
 * canonical sessions store.
 *
 * WHY AN AMBIENT MOUNT AND NOT A SIDEBAR EFFECT. The sidebar's own catalogue
 * poll must never carry `include_peers` (it runs on a seconds-long timer and the
 * federated listing dials every peer's relay under a 12 s budget - the
 * constraint `chat-device-slot.tsx` states), so the remote rows need a read of
 * their own, and a read of their own needs ONE home that runs whether or not
 * any particular surface is mounted. This component is that home: it renders
 * null, it is mounted once in the app's shell (`app.tsx`), and it is the only
 * observer of `useMeshSessions` that asks for an interval - the Mesh tab reads
 * the same cache entry with `poll: false` and rides this one (its own `Recheck`
 * refetches the entry through the shared key), so the app issues ONE federated
 * read per 30 s window rather than one per surface.
 *
 * THE GATES, both of them, because either alone is wrong. `enabled` is the
 * caller's capability answer (`features.peers`): a daemon that cannot serve the
 * federated list issues nothing at all. MEMBERSHIP is the second fact - the key
 * is advertised on every install, "including a machine in no network" - so the
 * read runs only while `useMeshMembership` says `member`, and a device in no
 * network short-circuits to no call. Membership is the rail's one-shot read of
 * the networks catalogue (one per window, `poll: false`, deliberately: that
 * listing dials peers too); a network joined WHILE the window is up is noticed
 * when any mesh surface refetches that entry - the tab's mount, the device
 * control's `Check again` - and this sync then starts on its own.
 *
 * WHAT IT WRITES, precisely: `settlePeerCatalogue`, the store action whose own
 * docstring carries the merge, settlement and pruning rules. This component
 * owns only the seam - when an answer lands, it is handed to the store with the
 * ANSWER'S OWN REQUEST SEQUENCE, stamped at request start inside the query
 * function (`useMeshSessions`' `stamp` parameter; this mount supplies the
 * canonical store's `beginAnswer`, and the Mesh tab's own recheck supplies the
 * same one). The effect therefore runs once per ANSWER rather than once per
 * row-set: the payload carries the sequence, so even a deep-equal refetch is a
 * new answer - and an answer whose rows changed nothing settles to the state
 * it found, because the rows keep their references (React Query's structural
 * sharing) and the store writes no session row for them.
 */
import {
	selectInitialCataloguePending,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { type FC, useEffect, useRef, useState } from "react";
import {
	useMeshMembership,
	useMeshSessions,
	useMeshPeers as usePeers,
} from "./mesh-store";
import { toCatalogueRow } from "./mesh-types";

/**
 * Bounded fallback window before ambient mesh sync releases the startup gate
 * if no `ChatSidebar` ever mounts to begin the local head read (e.g. a
 * standalone non-chat route).
 */
export const PEERS_CATALOGUE_STARTUP_SAFETY_MS = 5_000;

export type PeersCatalogueSyncProps = {
	enabled: boolean;
	/**
	 * Hold ambient mesh reads until the first local `sessions.list` head settles
	 * (`selectInitialCataloguePending`). Pass `false` on older backends without
	 * `session_catalogue` v2 so they never wait for a local read that cannot run.
	 */
	waitForLocalCatalogue?: boolean;
	/** Test/override hook for the standalone-route safety-valve timeout. */
	startupSafetyMs?: number;
};

/** Pure startup-gate predicate for `PeersCatalogueSync`. */
export function shouldWaitForLocalCatalogue(options: {
	waitForLocalCatalogue: boolean;
	initialPending: boolean;
	safetyExpired: boolean;
}): boolean {
	return (
		options.waitForLocalCatalogue &&
		options.initialPending &&
		!options.safetyExpired
	);
}

export const PeersCatalogueSync: FC<PeersCatalogueSyncProps> = ({
	enabled: meshEnabled,
	waitForLocalCatalogue = true,
	startupSafetyMs = PEERS_CATALOGUE_STARTUP_SAFETY_MS,
}) => {
	// Yield all three ambient mesh reads (networks, peers, federated sessions)
	// until the first local `GET /v1/desktop/sessions` head settles or fails,
	// including on Frame 1 before `ChatSidebar` flips `loading = true`. Routine
	// later refreshes (`head.at > 0`) never pause ambient mesh polling, and the
	// Mesh tab / device-control observers keep their own independent `poll: false`
	// queries.
	const initialPending = useCanonicalSessionsStore(
		selectInitialCataloguePending,
	);
	const loading = useCanonicalSessionsStore((state) => state.loading);
	const [safetyExpired, setSafetyExpired] = useState(false);

	// Bounded safety valve: active ONLY while the gate is waiting and nothing
	// has started loading the local catalogue yet. Cleared as soon as `loading`
	// starts, `initialPending` settles, or the component unmounts.
	useEffect(() => {
		if (!meshEnabled || !waitForLocalCatalogue || !initialPending || loading) {
			return;
		}
		if (safetyExpired) return;
		const timer = window.setTimeout(() => {
			setSafetyExpired(true);
		}, startupSafetyMs);
		return () => window.clearTimeout(timer);
	}, [
		meshEnabled,
		waitForLocalCatalogue,
		initialPending,
		loading,
		safetyExpired,
		startupSafetyMs,
	]);

	useEffect(() => {
		if (!initialPending && safetyExpired) {
			setSafetyExpired(false);
		}
	}, [initialPending, safetyExpired]);

	const waitingForLocal = shouldWaitForLocalCatalogue({
		waitForLocalCatalogue,
		initialPending,
		safetyExpired,
	});
	const enabled = meshEnabled && !waitingForLocal;
	const membership = useMeshMembership(enabled);
	const peers = usePeers(enabled && membership === "member", {
		stamp: () => useCanonicalSessionsStore.getState().beginAnswer(),
	});
	const read = useMeshSessions(enabled && membership === "member", {
		poll: true,
		stamp: () => useCanonicalSessionsStore.getState().beginAnswer(),
	});
	const settle = useCanonicalSessionsStore(
		(state) => state.settlePeerCatalogue,
	);
	const consumedSessions = useRef(0);
	const consumedPeers = useRef(0);
	useEffect(() => {
		if (!read.data || read.data.requestedAt <= consumedSessions.current) return;
		consumedSessions.current = read.data.requestedAt;
		settle(read.data.rows.map(toCatalogueRow), read.data.requestedAt);
	}, [read.data, settle]);
	useEffect(() => {
		if (!peers.data || peers.data.requestedAt <= consumedPeers.current) return;
		consumedPeers.current = peers.data.requestedAt;
		const deviceFacts = Object.fromEntries(
			peers.data.peers.map((peer) => [
				peer.device_id,
				{
					reachable: peer.reachable,
					last_seen_at: peer.last_seen_at,
					reason: peer.unreachable_reason,
					session_count: peer.session_count,
					redial_state: peer.redial?.state ?? null,
					at: peers.data.requestedAt,
				},
			]),
		);
		// A peer snapshot has its own lifetime. Never replay a cached sessions page
		// just because device reachability changed after a delete or a move.
		settle([], 0, deviceFacts, peers.data.requestedAt);
	}, [peers.data, settle]);
	return null;
};
