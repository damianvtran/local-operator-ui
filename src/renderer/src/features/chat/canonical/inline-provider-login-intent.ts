import { create } from "zustand";
import type { ModelProviderLoginResolution } from "./inline-provider-login-census";
import type { McpPluginLoginResolution } from "./inline-provider-login-model";

export type ProviderLoginIntentInput =
	| {
			kind: "model_provider";
			id: string;
			action: "sign_in";
			methodId: string;
			identity: string;
	  }
	| {
			kind: "mcp_plugin";
			id: string;
			action: "login" | "reauth";
			serverName: string;
			identity: string;
	  }
	| {
			kind: "mcp_plugin";
			id: string;
			action: "install";
			identity: string;
	  };

export type ProviderLoginIntent = ProviderLoginIntentInput & { nonce: number };
export type ModelProviderLoginIntent = Extract<
	ProviderLoginIntentInput,
	{ kind: "model_provider" }
> & { nonce: number };
export type McpPluginLoginIntent = Extract<
	ProviderLoginIntentInput,
	{ kind: "mcp_plugin" }
> & { nonce: number };
export type ProviderLoginResolution =
	| ModelProviderLoginResolution
	| McpPluginLoginResolution;

/** Derive an intent from trusted current rows; wire payloads never supply an action. */
export function providerLoginIntentInput(
	resolution: ProviderLoginResolution,
): ProviderLoginIntentInput | null {
	if (resolution.fallback || !resolution.identity || !resolution.action) {
		return null;
	}
	if (resolution.kind === "model_provider") {
		return resolution.action.kind === "sign_in" && resolution.action.methodId
			? {
					kind: resolution.kind,
					id: resolution.id,
					action: "sign_in",
					methodId: resolution.action.methodId,
					identity: resolution.identity,
				}
			: null;
	}
	if (resolution.action.kind === "settings") return null;
	return resolution.action.kind === "install"
		? {
				kind: resolution.kind,
				id: resolution.id,
				action: "install",
				identity: resolution.identity,
			}
		: resolution.action.serverName
			? {
					kind: resolution.kind,
					id: resolution.id,
					action: resolution.action.kind,
					serverName: resolution.action.serverName,
					identity: resolution.identity,
				}
			: null;
}

const intentKey = (intent: ProviderLoginIntentInput): string =>
	JSON.stringify([
		intent.kind,
		intent.id,
		intent.action,
		intent.identity,
		"methodId" in intent ? intent.methodId : null,
		"serverName" in intent ? intent.serverName : null,
	]);

type IntentStore = {
	current: ProviderLoginIntent | null;
	stage: (input: ProviderLoginIntentInput) => {
		intent: ProviderLoginIntent;
		created: boolean;
	};
	consume: (nonce: number) => boolean;
	clear: () => void;
};

let nonce = 0;

/**
 * Memory-only, consume-once handoff to the existing Settings controllers.
 * No intent survives reload, history replay, or a Settings close/panel change.
 */
export const useProviderLoginIntentStore = create<IntentStore>()(
	(set, get) => ({
		current: null,
		stage: (input) => {
			const current = get().current;
			// Only a pending identical intent deduplicates; consume/clear permits a fresh retry.
			if (current && intentKey(current) === intentKey(input)) {
				return { intent: current, created: false };
			}
			nonce += 1;
			const intent = { ...input, nonce } as ProviderLoginIntent;
			set({ current: intent });
			return { intent, created: true };
		},
		consume: (expected) => {
			if (get().current?.nonce !== expected) return false;
			set({ current: null });
			return true;
		},
		clear: () => set({ current: null }),
	}),
);

export const stageProviderLoginIntent = (input: ProviderLoginIntentInput) =>
	useProviderLoginIntentStore.getState().stage(input);

export const clearProviderLoginIntent = () =>
	useProviderLoginIntentStore.getState().clear();

/**
 * Consume only when the controller's fresh resolution still exactly matches the
 * click. Stale rows are consumed and rejected; a second consumer gets nothing.
 */
export function consumeCurrentProviderLoginIntent(
	intent: ProviderLoginIntent,
	resolution: ProviderLoginResolution,
): ProviderLoginIntentInput | null {
	const current = providerLoginIntentInput(resolution);
	const consumed = useProviderLoginIntentStore.getState().consume(intent.nonce);
	if (!consumed || !current || intentKey(current) !== intentKey(intent)) {
		return null;
	}
	return current;
}
