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
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { type FC, useEffect, useRef } from "react";
import {
	useMeshMembership,
	useMeshSessions,
	useMeshPeers as usePeers,
} from "./mesh-store";
import { toCatalogueRow } from "./mesh-types";

export const PeersCatalogueSync: FC<{ enabled: boolean }> = ({
	enabled: meshEnabled,
}) => {
	const membership = useMeshMembership(meshEnabled);
	const peers = usePeers(meshEnabled && membership === "member", {
		stamp: () => useCanonicalSessionsStore.getState().beginAnswer(),
	});
	// The federated list also ranks the LOCAL catalogue. Give the first local
	// page the lane to itself; a failed head must release it too. Never pause
	// the interval for routine refreshes or gate the Mesh tab's own request.
	const starting = useCanonicalSessionsStore(
		(state) => state.head.at === 0 && state.loading,
	);
	const enabled = meshEnabled && !starting;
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
