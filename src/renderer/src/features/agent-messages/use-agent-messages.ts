import { membershipKeys } from "@features/agent-hub/hooks/use-memberships-query";
import { planEntitlesOrgFeatures } from "@features/agent-hub/org-access";
import { guardKeys } from "@features/guard/guard-hooks";
import { teamBridgeKeys } from "@features/team-bridge/team-bridge-keys";
import { agentMessagesApi } from "@shared/api/local-operator/agent-messages-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import type { MembershipsResult } from "@shared/api/radient/types";
import {
	radientAuthoritySnapshot,
	radientUserKeys,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import { useRadientUserQuery } from "@shared/hooks/use-radient-user-query";
import { useAgentMessagesOnboardingStore } from "@shared/store/agent-messages-onboarding-store";
import { useUserStore } from "@shared/store/user-store";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AgentMessagesModel } from "./agent-messages-model";
import { agentMessagesRefusal } from "./agent-messages-refusal";

// One app-owned instance: later settings callers use checkAgentMessagesSurface,
// not another query with a polling/retry policy that could multiply traffic.
export const agentMessagesModel = new AgentMessagesModel({
	...agentMessagesApi,
	markSeen: (accountId, tenantId) =>
		useAgentMessagesOnboardingStore.getState().markSeen(accountId, tenantId),
	describe: agentMessagesRefusal,
});
export const checkAgentMessagesSurface = () =>
	agentMessagesModel.check("surface_open");

// Only observe successful, owner-checked responses already made by the app.
// No membership request, focus polling or consent write originates here.
function watchTeamActivation(
	client: QueryClient,
	accountId: string,
	authority: string,
) {
	const cache = client.getQueryCache();
	const userKey = radientUserKeys.user();
	const memberKey = membershipKeys.account(accountId);
	return cache.subscribe((event) => {
		if (event.type !== "updated" || event.action.type !== "success") return;
		if (
			event.query !== cache.find({ queryKey: userKey }) &&
			event.query !== cache.find({ queryKey: memberKey })
		)
			return;
		if (radientAuthoritySnapshot(client) !== authority) return;
		const rows = (event.query.state.data as Partial<MembershipsResult> | null)
			?.memberships;
		if (!Array.isArray(rows)) return;
		const teams = new Set(
			rows
				.filter(
					(row) =>
						row?.tenant_id &&
						row.status === "active" &&
						row.plan &&
						planEntitlesOrgFeatures(row.plan.status),
				)
				.map((row) => row.tenant_id),
		);
		if (!agentMessagesModel.observeTeams(accountId, teams)) return;
		// The Bridge page and no-key Guard notice have separate read caches.
		void client.invalidateQueries({
			queryKey: teamBridgeKeys.statusFor(accountId),
		});
		void client.invalidateQueries({ queryKey: guardKeys.status });
	});
}

export function useAgentMessages() {
	const client = useQueryClient();
	const { accountId: owner, token } = useObservedRadientAuthority();
	const capabilities = useDesktopCapabilities();
	const { user, accountRead } = useRadientUserQuery();
	const isSigningOut = useUserStore((state) => state.isSigningOut);
	const enabled = desktopFeatureEnabled(capabilities.data, "team_bridge", 1);
	const accountId =
		enabled &&
		accountRead === "ready" &&
		!isSigningOut &&
		owner === user?.account.id
			? (user?.account.id ?? null)
			: null;
	const observedAccount = useRef(false);
	const snapshot = useSyncExternalStore(
		agentMessagesModel.subscribe,
		agentMessagesModel.getSnapshot,
		/*
		 * React requires a server snapshot when SettingsPage is rendered with
		 * react-dom/server (the settings account-gate suite). The model starts
		 * from its stable empty snapshot and no effect runs on the server, so
		 * the current snapshot is the only state the server can observe; the
		 * browser path is unchanged.
		 */
		agentMessagesModel.getSnapshot,
	);

	useEffect(() => {
		agentMessagesModel.setAccount(accountId, accountId ? token : null);
		if (!accountId) {
			if (accountRead === "signed-out") observedAccount.current = true;
			return;
		}
		const boundary = observedAccount.current ? "sign_in" : "app_start";
		observedAccount.current = true;
		void agentMessagesModel.check(boundary);
		return watchTeamActivation(client, accountId, token);
	}, [accountId, accountRead, client, token]);

	useEffect(() => {
		if (!accountId) return;
		// Window focus is an EVENT, never a timer. The shared model and harness
		// both apply the five-minute floor, including rapid focus/surface repeats.
		const focus = () => {
			void agentMessagesModel.check("window_focus");
		};
		window.addEventListener("focus", focus);
		return () => window.removeEventListener("focus", focus);
	}, [accountId]);

	return {
		accountId,
		snapshot: agentMessagesModel.snapshotFor(
			accountId ? token : null,
			snapshot,
		),
		model: agentMessagesModel,
	};
}
