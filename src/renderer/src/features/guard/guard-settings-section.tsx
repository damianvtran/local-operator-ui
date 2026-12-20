/**
 * The live Guard section: the status, prompt and non-Team reads wired into the
 * presentational `GuardSettingsView` (kept apart so Storybook and the DOM tests
 * can drive every state without a backend, an account or a router).
 */

import { useMembershipsQuery } from "@features/agent-hub/hooks/use-memberships-query";
import { RemoteSignIn } from "@features/remote-compute/remote-sign-in";
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { useRadientAuth } from "@shared/hooks";
import type { RadientSignInOutcome } from "@shared/hooks/use-radient-session-issue";
import { t } from "@shared/i18n";
import { type FC, useCallback, useRef, useState } from "react";
import type { GuardRevokeResult } from "../../../../shared/guard-status";
import { isGuardOrgSharing } from "../../../../shared/guard-work-scope";
import { isOrgMfaRefusalCode } from "../../../../shared/radient-org-mfa";
import {
	useGuardNonTeamCard,
	useGuardNoticeContext,
	useGuardPrompts,
	useGuardRevoke,
	useGuardRoutes,
	useGuardShareAgain,
	useGuardStatus,
} from "./guard-hooks";
import { GuardPromptEntries } from "./guard-prompt-entries";
import { guardWaitingViews, isPendingGuardOffer } from "./guard-prompt-model";
import { GuardSettingsView, guardViewerRole } from "./guard-settings-view";
import { GuardFalsePositiveLimitsFor } from "./guard-work-false-positive-section";
import { GuardOrgWorkSessions } from "./guard-work-sessions-card";

/**
 * The live section. Draws NOTHING for a host that predates `features.guard` and
 * has no consent card waiting (nobody there has anything Guard to see), nothing for
 * a non-Team member (or while that role is still unknown), and the
 * calm "Guard can't read its settings on this computer" line when the host
 * advertises Guard but its read failed or its store is unreadable - never an
 * error toast, and never a claim about what was shared.
 */
export const GuardSettingsSection: FC = () => {
	const { user } = useRadientAuth();
	const account = user?.radientUser?.account;
	// The profile survives a commissioned re-read, unlike observed authority.
	// Key only the lifetime of local feedback and mutations to it, never access.
	return account?.id ? (
		<GuardAccountSettings
			key={account.id}
			accountId={account.id}
			tenantId={account.tenant_id}
		/>
	) : null;
};

const GuardAccountSettings: FC<{ accountId: string; tenantId: string }> = ({
	accountId,
	tenantId,
}) => {
	const routes = useGuardRoutes();
	const prompts = useGuardPrompts({ poll: false });
	const views = guardWaitingViews(prompts.data ?? []);
	const { scope, accountId: observed } = useGuardNoticeContext(views);
	const status = useGuardStatus({ poll: false, scope, active: !!observed });
	const revoke = useGuardRevoke();
	const shareAgain = useGuardShareAgain();
	const waiting =
		scope && status.isSuccess
			? views.filter((view) => isPendingGuardOffer(view, status.data)).length
			: 0;
	const nonTeam = routes && status.data?.mode === "non_team";
	const memberships = useMembershipsQuery({ enabled: nonTeam === true });
	// While the membership read is in flight the role is UNKNOWN: the section draws
	// nothing until it settles (design D2), so a member never sees an empty "Radient
	// Guard" heading and an owner never sees one that then jumps when the card loads.
	// A FAILED read still answers the owner variant (see `guardViewerRole`).
	const roleKnown = !(nonTeam === true && memberships.isPending);
	const viewerRole = guardViewerRole(
		memberships.data?.memberships.find((m) => m.tenant_id === tenantId)?.role,
	);
	// The one network-reaching read of the family: made only while the card shows.
	const card = useGuardNonTeamCard(
		nonTeam === true && roleKnown && viewerRole !== "member",
	);
	const [failed, setFailed] = useState<{
		tenant: string;
		message: string | null;
		needsSignIn: boolean;
	} | null>(null);
	const [signingIn, setSigningIn] = useState(false);
	const [signInFeedback, setSignInFeedback] = useState<string | null>(null);
	const [revoked, setRevoked] = useState<GuardRevokeResult | null>(null);
	const signInCancelRef = useRef<(() => void) | null>(null);

	const handleStartSignIn = useCallback(() => {
		setSignInFeedback(null);
		setSigningIn(true);
	}, []);

	const handleCancelSignIn = useCallback(() => {
		signInCancelRef.current?.();
	}, []);

	const handleSignInSettled = useCallback((outcome?: RadientSignInOutcome) => {
		setSigningIn(false);
		if (outcome?.kind === "succeeded" && outcome.healed) {
			setFailed(null);
			setSignInFeedback(null);
			return;
		}
		if (outcome?.kind === "succeeded") {
			setSignInFeedback(t("ui.chat.radient_session.prose.not_cleared"));
			return;
		}
		if (outcome?.kind === "cancelled") {
			setSignInFeedback(outcome.source === "browser" ? outcome.message : null);
			return;
		}
		if (outcome?.kind === "failed") {
			setSignInFeedback(outcome.message);
		}
	}, []);

	const recordFailure = (tenant: string, error: unknown) => {
		setSignInFeedback(null);
		if (
			error instanceof DesktopControlError &&
			isOrgMfaRefusalCode(error.code)
		) {
			setFailed({
				tenant,
				message: error.message.trim() || null,
				needsSignIn: true,
			});
			return;
		}
		setFailed({ tenant, message: null, needsSignIn: false });
	};

	// Successful sign-in temporarily clears authority before its verdict settles.
	// Keep the headless controller first even when the view is hidden: mounting
	// it again would start a second login without another press.
	const controller = signingIn ? (
		<RemoteSignIn cancelRef={signInCancelRef} onSettled={handleSignInSettled} />
	) : null;
	if (!observed || observed !== accountId || (!routes && waiting === 0))
		return controller;
	// A non-Team MEMBER has nothing Guard to see or do (the card is the owner's and
	// admin's call to action), and a non-Team account has no consent card to wait on.
	if (
		nonTeam === true &&
		waiting === 0 &&
		(!roleKnown || viewerRole === "member")
	)
		return controller;

	const load = !routes
		? "unavailable"
		: status.isPending
			? "loading"
			: status.isError || !status.data
				? "unavailable"
				: "ready";
	const busyTenant = revoke.isPending
		? (revoke.variables ?? null)
		: shareAgain.isPending
			? (shareAgain.variables ?? null)
			: null;
	return (
		<>
			{controller}
			<GuardSettingsView
				load={load}
				status={status.data ?? null}
				role={viewerRole}
				nonTeamCard={card.data ?? null}
				nonTeamLoading={card.isPending && card.fetchStatus !== "idle"}
				busyTenant={busyTenant}
				failedTenant={failed?.tenant ?? null}
				failedMessage={failed?.message ?? null}
				failedNeedsSignIn={failed?.needsSignIn ?? false}
				signingIn={signingIn}
				signInFeedback={signInFeedback}
				onSignIn={failed?.needsSignIn ? handleStartSignIn : undefined}
				onCancelSignIn={signingIn ? handleCancelSignIn : undefined}
				revoked={revoked}
				prompts={<GuardPromptEntries />}
				renderWorkSessions={(org) =>
					isGuardOrgSharing(org) ? (
						<GuardOrgWorkSessions
							accountId={accountId}
							org={org}
							canAnswer={status.data?.can_answer === true}
						/>
					) : null
				}
				renderRevokeNote={(org) => (
					<GuardFalsePositiveLimitsFor
						tenantId={org.tenant}
						accountId={accountId}
						testId="guard-revoke-fp-limits"
						className="text-body-sm text-ink-muted"
					/>
				)}
				onRevoke={(tenant) => {
					setFailed(null);
					setSignInFeedback(null);
					setRevoked(null);
					revoke.mutate(tenant, {
						onSuccess: (result) => setRevoked(result),
						onError: (error) => recordFailure(tenant, error),
					});
				}}
				onShareAgain={(tenant) => {
					setFailed(null);
					setSignInFeedback(null);
					setRevoked(null);
					shareAgain.mutate(tenant, {
						onError: (error) => recordFailure(tenant, error),
					});
				}}
			/>
		</>
	);
};
