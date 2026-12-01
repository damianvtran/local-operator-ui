import { useCallback, useReducer, useRef } from "react";
import {
	TEAM_BRIDGE_MAX_VAULT_ITEMS,
	type TeamBridgeVaultItemRef,
	VAULT_ID_RE,
	VAULT_ITEM_ID_RE,
	type VaultItemKind,
} from "../../../../../shared/team-bridge-contract";

/**
 * One vault item staged in the composer (RAM only — never persisted to
 * localStorage, never holds any secret value or username).
 */
export type StagedVaultItem = {
	key: string;
	vault_id: string;
	item_id: string;
	name?: string;
	kind?: VaultItemKind;
};

export function vaultItemKey(vaultId: string, itemId: string): string {
	return `${vaultId}:${itemId}`;
}

/**
 * RAM-only staged Vault item state scoped to one conversation/account/tenant
 * (mirrors `useTeamBridgeFiles`). Switching conversations, accounts, or
 * tenants clears staged chips synchronously during render so a credential
 * picked for one org can never ride into another org's send.
 */
export function useTeamBridgeVaultItems(args: {
	scopeKey: string;
	accountId?: string;
	tenantId?: string;
	conversationId?: string | null;
}) {
	const [, render] = useReducer((n: number) => n + 1, 0);
	const scope = JSON.stringify([
		args.scopeKey,
		args.accountId,
		args.tenantId,
		args.conversationId,
	]);
	const live = useRef({
		scope,
		items: [] as StagedVaultItem[],
	});
	if (live.current.scope !== scope) {
		live.current = {
			scope,
			items: [],
		};
	}
	const owner = live.current;

	const add = useCallback(
		(entry: {
			vault_id: string;
			item_id: string;
			name?: string;
			kind?: VaultItemKind;
		}): boolean => {
			if (
				!VAULT_ID_RE.test(entry.vault_id) ||
				!VAULT_ITEM_ID_RE.test(entry.item_id)
			) {
				return false;
			}
			const key = vaultItemKey(entry.vault_id, entry.item_id);
			if (live.current.items.some((existing) => existing.key === key)) {
				return false;
			}
			if (live.current.items.length >= TEAM_BRIDGE_MAX_VAULT_ITEMS) {
				return false;
			}
			live.current.items = [
				...live.current.items,
				{
					key,
					vault_id: entry.vault_id,
					item_id: entry.item_id,
					name: entry.name,
					kind: entry.kind,
				},
			];
			render();
			return true;
		},
		[],
	);

	const remove = useCallback((key: string) => {
		const next = live.current.items.filter((item) => item.key !== key);
		if (next.length !== live.current.items.length) {
			live.current.items = next;
			render();
		}
	}, []);

	const removeKeys = useCallback((keys: readonly string[]) => {
		if (keys.length === 0) return;
		const drop = new Set(keys);
		const next = live.current.items.filter((item) => !drop.has(item.key));
		if (next.length !== live.current.items.length) {
			live.current.items = next;
			render();
		}
	}, []);

	const clear = useCallback(() => {
		if (live.current.items.length > 0) {
			live.current.items = [];
			render();
		}
	}, []);

	const toWireRefs = useCallback((): TeamBridgeVaultItemRef[] => {
		return live.current.items.map(({ vault_id, item_id }) => ({
			vault_id,
			item_id,
		}));
	}, []);

	return {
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
	};
}

export type TeamBridgeVaultItemsState = ReturnType<
	typeof useTeamBridgeVaultItems
>;
