import type { SignInDeps } from "@features/providers/sign-in-flow";
import { useSignInSession } from "@features/providers/sign-in-sessions";
import { pollAuthOperation } from "@shared/api/local-operator/auth-operation";
import {
	type AuthOperation,
	desktopResult,
	openAuthorization,
} from "@shared/api/local-operator/desktop-api";
import { desktopKeys } from "@shared/api/local-operator/desktop-hooks";
import { NOTICE_BAND } from "@shared/components/common/notice-band";
import { Alert, Button } from "@shared/components/ui";
import { rereadVerdictAfterSignIn } from "@shared/hooks/use-radient-session-issue";
import { commissionAccountRead } from "@shared/hooks/use-radient-user-query";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { type FC, useEffect, useRef, useState } from "react";
import {
	type AgentMessagesStatus,
	agentMessagesTransferSigninRequired,
} from "../../../../../shared/agent-messages-contract";
import { agentMessagesModel } from "../../agent-messages/use-agent-messages";
import { teamBridgeKeys } from "../team-bridge-keys";
import {
	TRANSFER_SIGNIN_PROVIDER,
	type TransferSigninAttempt,
	type TransferSigninView,
	transferSigninView,
} from "./transfer-signin-model";

/** The sign-in side effects, minus what the banner adds itself. */
export type TransferSigninDeps = Omit<SignInDeps, "onChange" | "onSucceeded">;

/**
 * The real transport: the same five calls the providers panel makes for any
 * browser sign-in (`provider-detail.tsx`). Main opens the operation's CURRENT
 * url and never takes one from the renderer, so this cannot become a general
 * link opener.
 */
const desktopTransferSigninDeps = (): TransferSigninDeps => ({
	start: (provider) =>
		desktopResult<AuthOperation>({ op: "auth.start", provider }),
	read: (id) => desktopResult<AuthOperation>({ op: "auth.status", id }),
	cancel: (id) => desktopResult({ op: "auth.cancel", id }),
	open: (id, reopen) => openAuthorization(id, reopen),
	poll: pollAuthOperation,
});

/**
 * What a completed Radient sign-in changes for the rest of the app.
 *
 * The sign-in rewrites the Radient credential, and `provider-detail.tsx` is
 * explicit that EVERY surface completing a Radient sign-in must commission the
 * account read (and drop the provider/catalogue reads and the login verdict),
 * or the sidebar foot keeps whatever the old credential recorded. This banner
 * is such a surface, so it does the same four things - nothing more.
 */
function refreshAfterRadientSignIn(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: desktopKeys.providers });
	void queryClient.invalidateQueries({ queryKey: desktopKeys.catalogue });
	void commissionAccountRead(queryClient);
	void rereadVerdictAfterSignIn(queryClient);
}

export type TransferSigninBannerViewProps = {
	view: Exclude<TransferSigninView, { kind: "hidden" }>;
	onSignIn: () => void;
	onCancel: () => void;
	onReopen: () => void;
};

/**
 * The band. Pure, so every state a story or test names can be rendered.
 *
 * WHY A QUIET INFO BAND WITH NO DISMISS. This is a one-time setup step the
 * member needs before credentials can move between teammates' agents, not an
 * announcement: it goes away by itself the moment the runtime reports a
 * transfer key, and a dismiss would only hide the one way to get there. Info,
 * not warning - nothing is broken; Team Bridge works, credential transfers on
 * this computer are simply not set up yet.
 *
 * THE PRIMARY CONTROL'S NODE IS KEPT IN EVERY STATE (the live-updates band's
 * rule, UX round 1 U4 there). Swapping it for a status word on the member's own
 * press dropped focus to `body`; the label changes instead, both labels share
 * one grid cell so the width never jumps, and `aria-disabled` (not `disabled`,
 * which blurs) keeps it inert while a sign-in runs.
 *
 * NOTHING HERE MENTIONS OR OPENS GUARD. The sign-in is the ordinary Radient
 * browser sign-in; Guard stays an explicit opt-in elsewhere.
 *
 * `data-team-bridge-transfer-signin` carries the state for the QA harness and
 * the evidence rig, so they key on state rather than on translated copy.
 */
export const TransferSigninBannerView: FC<TransferSigninBannerViewProps> = ({
	view,
	onSignIn,
	onCancel,
	onReopen,
}) => {
	useI18nLocale();
	const busy = view.kind === "signing_in" || view.kind === "finishing";
	const detail =
		view.kind === "signing_in"
			? view.openFailed
				? t("ui.common.account.sign_in_page_failed")
				: t("ui.teamBridge.vault.transfer_signin.browser_step")
			: view.kind === "idle" && view.notCleared
				? t("ui.teamBridge.vault.transfer_signin.not_cleared")
				: view.kind === "idle"
					? view.failure
					: null;
	const primaryLabels = [
		["idle", t("ui.teamBridge.vault.transfer_signin.sign_in")],
		["signing_in", t("ui.teamBridge.vault.transfer_signin.signing_in")],
		["finishing", t("ui.teamBridge.vault.transfer_signin.finishing")],
	] as const;
	return (
		/*
		 * The gutter is the Team Bridge reading column's (`px-4`, the composer's
		 * inset), the same wrapper the default-on banner wears in this slot, so
		 * two notices stacked here share one edge.
		 */
		<div
			className="shrink-0 px-4 py-1"
			data-team-bridge-transfer-signin={view.kind}
		>
			<section aria-label={t("ui.teamBridge.vault.transfer_signin.label")}>
				<Alert
					variant="info"
					icon={<KeyRound className="size-4" aria-hidden={true} />}
					className={cn(NOTICE_BAND, "border-transparent")}
				>
					<div className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
						{/*
						 * A 200px basis drops the actions under the sentence before the
						 * sentence collapses in a narrow column or a long locale - the
						 * floor the live-updates band measured (design round 1, D2).
						 */}
						<div className="flex min-w-0 flex-1 basis-[200px] flex-col gap-0.5">
							<p className="text-body-sm text-ink">
								{t("ui.teamBridge.vault.transfer_signin.body")}
							</p>
							{/* Always mounted so a state change is announced, not just painted. */}
							<p
								className="text-body-sm text-ink-muted empty:hidden"
								aria-live="polite"
								data-team-bridge-transfer-signin-detail=""
							>
								{detail}
							</p>
						</div>
						<span className="ms-auto flex min-h-7 shrink-0 flex-wrap items-center gap-2">
							{view.kind === "signing_in" && view.openFailed && (
								<Button
									variant="secondary"
									size="sm"
									onClick={onReopen}
									data-team-bridge-transfer-signin-action="reopen"
								>
									{t("ui.providers.provider_detail.open_sign_in_page")}
								</Button>
							)}
							{view.kind === "signing_in" && (
								<Button
									variant="ghost"
									size="sm"
									onClick={onCancel}
									data-team-bridge-transfer-signin-action="cancel"
								>
									{t("ui.common.actions.cancel")}
								</Button>
							)}
							<Button
								variant="primary"
								size="sm"
								aria-disabled={busy || undefined}
								// Disabled changes colour, never opacity: the `disabled:` pair the
								// primary variant uses, keyed on the attribute this node carries.
								className="aria-disabled:pointer-events-none aria-disabled:bg-sunken aria-disabled:text-ink-disabled"
								onClick={busy ? undefined : onSignIn}
								data-team-bridge-transfer-signin-action="sign_in"
							>
								<span className="grid">
									{primaryLabels.map(([kind, label]) => (
										<span
											key={kind}
											className={cn(
												"col-start-1 row-start-1",
												kind !== view.kind && "invisible",
											)}
											aria-hidden={kind !== view.kind}
										>
											{label}
										</span>
									))}
								</span>
							</Button>
						</span>
					</div>
				</Alert>
			</section>
		</div>
	);
};

/**
 * The live banner: one shared Radient sign-in session, and a status re-read
 * after it succeeds so the band goes away on the runtime's word, not ours.
 */
const TransferSigninBannerLive: FC<{
	deps: () => TransferSigninDeps;
}> = ({ deps }) => {
	const queryClient = useQueryClient();
	const [attempt, setAttempt] = useState<TransferSigninAttempt>(null);
	/*
	 * THE SAME SESSION THE PROVIDERS PANEL USES, keyed by provider id. A Radient
	 * sign-in started in Settings shows here as running, and one started here
	 * survives this page unmounting (the session pauses, never discards), so the
	 * member can never end up with two browser flows fighting for the one
	 * loopback port.
	 */
	const { flow, state } = useSignInSession(TRANSFER_SIGNIN_PROVIDER, () => ({
		...deps(),
		onSucceeded: () => refreshAfterRadientSignIn(queryClient),
	}));
	const succeededId =
		state.phase === "settled" && state.operation?.state === "succeeded"
			? state.operation.id
			: null;
	/*
	 * THE STATUS RE-READ, once per successful operation this banner started.
	 * The runtime publishes the transfer key inside the sign-in itself, so the
	 * next status read says `ready` and the gate above unmounts the band. The
	 * re-read is an invalidation of the page's own status query (it refetches
	 * the active one), plus the shared model's, so Settings agrees on its next
	 * boundary. When it answers and the band is still here, the runtime did NOT
	 * get a key from that sign-in, and the view says so rather than offering the
	 * same button as if nothing happened.
	 */
	const reread = useRef<string | null>(null);
	useEffect(() => {
		if (attempt === null || succeededId === null) return;
		if (reread.current === succeededId) return;
		reread.current = succeededId;
		agentMessagesModel.invalidateStatus();
		void queryClient
			.invalidateQueries({ queryKey: teamBridgeKeys.status })
			.finally(() => {
				setAttempt((current) =>
					current === null ? current : { checkedOperation: succeededId },
				);
			});
	}, [attempt, succeededId, queryClient]);
	const view = transferSigninView({ required: true, flow: state, attempt });
	if (view.kind === "hidden") return null;
	return (
		<TransferSigninBannerView
			view={view}
			onSignIn={() => {
				// Read the live phase: two presses in one tick must not start twice.
				const live = flow.getState();
				if (live.phase === "starting" || live.phase === "active") return;
				reread.current = null;
				setAttempt({ checkedOperation: null });
				void flow.start(TRANSFER_SIGNIN_PROVIDER);
			}}
			onCancel={() => void flow.cancel()}
			onReopen={() => void flow.reopen()}
		/>
	);
};

/**
 * The Team Bridge page's credential-transfer sign-in notice.
 *
 * Draws only when the status read says `transfer.state === "signin_required"`
 * (see `agentMessagesTransferSigninRequired`); an older runtime, `ready` and
 * `unavailable` draw nothing. The gate sits OUTSIDE the live half so a member
 * with nothing to be told never attaches to the Radient sign-in session at all.
 */
export const TeamBridgeTransferSigninBanner: FC<{
	status: AgentMessagesStatus | null | undefined;
	/** Test/story seam; the app uses the real desktop transport. */
	deps?: () => TransferSigninDeps;
}> = ({ status, deps = desktopTransferSigninDeps }) => {
	if (!agentMessagesTransferSigninRequired(status)) return null;
	return <TransferSigninBannerLive deps={deps} />;
};
