import { useCallback, useEffect, useReducer, useRef } from "react";
import {
	TEAM_BRIDGE_MAX_VAULT_ITEMS,
	type TeamBridgeVaultItemRef,
	VAULT_ID_RE,
	VAULT_ITEM_ID_RE,
	VAULT_PAYMENT_CARD_LAST4_RE,
	type VaultItemKind,
} from "../../../../../shared/team-bridge-contract";
import { cleanOptionalVaultName } from "./vault-pill-model";

/**
 * One vault item staged in the composer (RAM only — never persisted to
 * localStorage, never holds any secret value, username, PAN, or CVC).
 */
export type StagedVaultItem = {
	key: string;
	vault_id: string;
	item_id: string;
	name?: string | null;
	kind?: VaultItemKind;
	/** Non-secret 4-digit card suffix for `kind === "payment_card"` chips (D9). */
	last4?: string;
};

/**
 * Scope-bound snapshot captured before an async send. Calling `retire()` after
 * the send settles removes only those keys and ONLY if the hook is still on the
 * exact same conversation/account/tenant generation that initiated the send.
 */
export type VaultItemsSendReceipt = {
	keys: readonly string[];
	refs: TeamBridgeVaultItemRef[];
	retire: () => void;
};

export function vaultItemKey(vaultId: string, itemId: string): string {
	return `${vaultId}:${itemId}`;
}

/**
 * RAM-only staged Vault item state scoped to one conversation/account/tenant
 * (mirrors `useTeamBridgeFiles`). Switching conversations, accounts, or
 * tenants allocates a fresh `owner` generation synchronously during render,
 * and every mutator checks `live.current === owner && owner.active` so an
 * async send completion or stale callback from a previous conversation (even
 * across an A -> B -> A round-trip) can never mutate another conversation's
 * staged chips.
 */
export function useTeamBridgeVaultItems(args: {
	scopeKey: string;
	/** Losing share eligibility invalidates staged refs even if the room ID stays put. */
	enabled?: boolean;
	accountId?: string;
	tenantId?: string;
	conversationId?: string | null;
}) {
	const [, render] = useReducer((n: number) => n + 1, 0);
	const scope = JSON.stringify([
		args.scopeKey,
		args.enabled ?? true,
		args.accountId,
		args.tenantId,
		args.conversationId,
	]);
	const live = useRef({
		scope,
		active: true,
		items: [] as StagedVaultItem[],
	});
	if (live.current.scope !== scope) {
		live.current.active = false;
		live.current = {
			scope,
			active: true,
			items: [],
		};
	}
	const owner = live.current;
	useEffect(() => {
		owner.active = true;
		return () => {
			owner.active = false;
		};
	}, [owner]);

	const add = useCallback(
		(entry: {
			vault_id: string;
			item_id: string;
			name?: string | null;
			kind?: VaultItemKind;
			last4?: string | null;
		}): boolean => {
			if (args.enabled === false || live.current !== owner || !owner.active)
				return false;
			if (
				!VAULT_ID_RE.test(entry.vault_id) ||
				!VAULT_ITEM_ID_RE.test(entry.item_id)
			) {
				return false;
			}
			const key = vaultItemKey(entry.vault_id, entry.item_id);
			if (owner.items.some((existing) => existing.key === key)) {
				return false;
			}
			if (owner.items.length >= TEAM_BRIDGE_MAX_VAULT_ITEMS) {
				return false;
			}
			const cleanLast4 =
				typeof entry.last4 === "string" &&
				VAULT_PAYMENT_CARD_LAST4_RE.test(entry.last4)
					? entry.last4
					: undefined;
			owner.items = [
				...owner.items,
				{
					key,
					vault_id: entry.vault_id,
					item_id: entry.item_id,
					name: cleanOptionalVaultName(entry.name) ?? undefined,
					kind: entry.kind,
					...(cleanLast4 ? { last4: cleanLast4 } : {}),
				},
			];
			render();
			return true;
		},
		[args.enabled, owner],
	);

	const remove = useCallback(
		(key: string) => {
			if (live.current !== owner || !owner.active) return;
			const next = owner.items.filter((item) => item.key !== key);
			if (next.length !== owner.items.length) {
				owner.items = next;
				render();
			}
		},
		[owner],
	);

	const removeKeys = useCallback(
		(keys: readonly string[]) => {
			if (live.current !== owner || !owner.active || keys.length === 0) return;
			const drop = new Set(keys);
			const next = owner.items.filter((item) => !drop.has(item.key));
			if (next.length !== owner.items.length) {
				owner.items = next;
				render();
			}
		},
		[owner],
	);

	const clear = useCallback(() => {
		if (live.current !== owner || !owner.active) return;
		if (owner.items.length > 0) {
			owner.items = [];
			render();
		}
	}, [owner]);

	const toWireRefs = useCallback((): TeamBridgeVaultItemRef[] => {
		if (live.current !== owner || !owner.active) return [];
		return owner.items.map(({ vault_id, item_id }) => ({
			vault_id,
			item_id,
		}));
	}, [owner]);

	const captureSend = useCallback((): VaultItemsSendReceipt => {
		if (live.current !== owner || !owner.active) {
			return { keys: [], refs: [], retire: () => {} };
		}
		const keys = owner.items.map((item) => item.key);
		const refs = owner.items.map(({ vault_id, item_id }) => ({
			vault_id,
			item_id,
		}));
		return {
			keys,
			refs,
			retire: () => removeKeys(keys),
		};
	}, [owner, removeKeys]);

	return {
		// The picker must not stay open and apply an old selection to the new room.
		pickerKey: scope,
		isCurrent: () => live.current === owner && owner.active,
		items: owner.items,
		count: owner.items.length,
		atLimit: owner.items.length >= TEAM_BRIDGE_MAX_VAULT_ITEMS,
		has: (vaultId: string, itemId: string) =>
			owner.items.some((item) => item.key === vaultItemKey(vaultId, itemId)),
		add,
		remove,
		removeKeys,
		clear,
		toWireRefs,
		captureSend,
	};
}

export type TeamBridgeVaultItemsState = ReturnType<
	typeof useTeamBridgeVaultItems
>;
