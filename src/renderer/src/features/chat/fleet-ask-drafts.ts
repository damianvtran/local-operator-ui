import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { useEffect, useState } from "react";
import { type StoreApi, createStore } from "zustand/vanilla";
import type { PendingAsk } from "../../../../shared/desktop-session-contract";
import type { AskDraft } from "./ask-queue";
import { FLEET_ASKS_QUERY_KEY } from "./fleet-asks";

export type FleetAskDraftCache = StoreApi<Record<string, AskDraft>>;

const unstampedKeys = new WeakMap<PendingAsk, string>();
let nextUnstampedKey = 0;

export function fleetAskDraftKey(ask: PendingAsk): string {
	// Short ask IDs are session-local and can be reused even within a session.
	// Legacy rows without a creation stamp may draft against this row object
	// only; never give them the reusable [session, ask_id] address.
	if (
		typeof ask.created_at === "number" &&
		Number.isFinite(ask.created_at) &&
		ask.created_at > 0
	) {
		return JSON.stringify([ask.session_id, ask.ask_id, ask.created_at]);
	}
	let key = unstampedKeys.get(ask);
	if (!key) {
		key = JSON.stringify([
			ask.session_id,
			ask.ask_id,
			`row:${++nextUnstampedKey}`, // i18n: ignore internal draft-cache identity for an unstamped row
		]);
		unstampedKeys.set(ask, key);
	}
	return key;
}

export function discardFleetAskDraft(cache: FleetAskDraftCache, key: string) {
	const current = cache.getState();
	if (!(key in current)) return;
	const next = { ...current };
	delete next[key];
	cache.setState(next, true);
}

/** The shell owns this cache so authoritative loss is observed even with the
 * drawer unmounted. Subscribe to its existing query; don't start a second poll. */
export function useFleetAskDraftCache(outerCache?: FleetAskDraftCache) {
	const [localCache] = useState(() =>
		createStore<Record<string, AskDraft>>(() => ({})),
	);
	const { client } = useOptionalQueryClient();
	useEffect(() => {
		if (outerCache) return;
		const prune = () => {
			const drafts = Object.entries(localCache.getState());
			if (drafts.length === 0) return;
			const rows = client.getQueryData<PendingAsk[]>(FLEET_ASKS_QUERY_KEY);
			// Unread/garbage-collected is not an authoritative empty list. A
			// remount can only seed a draft once a matching row is read again.
			if (rows === undefined) return;
			const answerable = new Set(
				rows.filter((row) => row.status === "open").map(fleetAskDraftKey),
			);
			const kept = drafts.filter(([key]) => answerable.has(key));
			if (kept.length !== drafts.length)
				localCache.setState(Object.fromEntries(kept), true);
		};
		prune();
		return client.getQueryCache().subscribe((event) => {
			if (
				event.type !== "updated" ||
				(event.action.type !== "success" && event.action.type !== "setState")
			)
				return;
			const key = event.query.queryKey;
			if (
				key.length === FLEET_ASKS_QUERY_KEY.length &&
				FLEET_ASKS_QUERY_KEY.every((part, index) => part === key[index])
			)
				prune();
		});
	}, [client, localCache, outerCache]);
	return outerCache ?? localCache;
}
