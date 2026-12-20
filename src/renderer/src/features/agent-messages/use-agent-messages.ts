import { membershipKeys } from "@features/agent-hub/hooks/use-memberships-query";
import { planEntitlesOrgFeatures } from "@features/agent-hub/org-access";
import { guardKeys } from "@features/guard/guard-hooks";
import { teamBridgeKeys } from "@features/team-bridge/team-bridge-keys";
import { agentMessagesApi } from "@shared/api/local-operator/agent-messages-api";
import type { DesktopCapabilities } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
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
import type { AgentMessagesStatus } from "../../../../shared/agent-messages-contract";
import {
	AgentMessagesModel,
	isNegativeTeamStatus,
} from "./agent-messages-model";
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

// Invalidation alone can join the very first in-flight read and retain its
// stale answer. Let Bridge finish first so a throttle still owns its retry.
async function refreshTeamReads(
	client: QueryClient,
	accountId: string,
	authority: string,
) {
	const queryKey = teamBridgeKeys.statusFor(accountId);
	const bridge = client.getQueryCache().find<AgentMessagesStatus>({ queryKey });
	// An initial local Guard read has no result to protect. Drop that in-flight
	// observation before invalidating; a later refetch already replaces it.
	void client.cancelQueries({
		queryKey: guardKeys.status,
		predicate: (query) =>
			query.state.status === "pending" &&
			query.state.fetchStatus === "fetching",
	});
	void client.invalidateQueries({ queryKey: guardKeys.status });
	if (bridge?.state.fetchStatus === "fetching")
		await bridge.promise?.catch(() => undefined);
	if (radientAuthoritySnapshot(client) !== authority) return;
	const state = client.getQueryState<AgentMessagesStatus>(queryKey);
	if (state?.status === "success" && isNegativeTeamStatus(state.data))
		void client.invalidateQueries({ queryKey });
}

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
	// Capabilities is global. A read started before a login transition does
	// not belong to the newly mounted observer, even for the same account.
	let currentRead = false;
	return cache.subscribe((event) => {
		if (
			event.type !== "updated" ||
			(event.action.type !== "success" && event.action.type !== "fetch")
		)
			return;
		if (event.query === cache.find({ queryKey: desktopKeys.capabilities })) {
			if (event.action.type === "fetch") {
				currentRead = radientAuthoritySnapshot(client) === authority;
				return;
			}
			const caps = event.query.state.data as DesktopCapabilities | null;
			const revision = caps?.team_setup_revision;
			if (
				!currentRead ||
				radientAuthoritySnapshot(client) !== authority ||
				caps?.desktop_contract !== 1 ||
				caps.desktop_auth !== "bearer" ||
				!desktopFeatureEnabled(caps, "team_bridge", 1) ||
				typeof revision !== "string" ||
				!revision.trim() ||
				!agentMessagesModel.observeSetupRevision(accountId, revision)
			)
				return;
			void refreshTeamReads(client, accountId, authority);
			return;
		}
		if (event.action.type !== "success") return;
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
		void refreshTeamReads(client, accountId, authority);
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
