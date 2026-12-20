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
import { radientAuthorityEpoch } from "@shared/hooks/radient-account-authority";
import { rereadVerdictAfterSignIn } from "@shared/hooks/use-radient-session-issue";
import { commissionAccountRead } from "@shared/hooks/use-radient-user-query";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type QueryClient,
	matchQuery,
	notifyManager,
	useQueryClient,
} from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { type FC, useCallback, useSyncExternalStore } from "react";
import {
	type AgentMessagesStatus,
	agentMessagesTransferSigninRequired,
} from "../../../../../shared/agent-messages-contract";
import { agentMessagesModel } from "../../agent-messages/use-agent-messages";
import { teamBridgeKeys } from "../team-bridge-keys";
import {
	TRANSFER_SIGNIN_PROVIDER,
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
 * or the sidebar foot keeps whatever the old credential recorded. The shared
 * account transition also refreshes Team Bridge, even if Settings attached last.
 */
function refreshAfterRadientSignIn(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: desktopKeys.providers });
	void queryClient.invalidateQueries({ queryKey: desktopKeys.catalogue });
	agentMessagesModel.invalidateStatus();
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
					className={cn(NOTICE_BAND, "items-start border-transparent")}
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
						<span className="ms-auto flex min-h-7 max-w-full flex-wrap items-center gap-2 self-center">
							{view.kind === "signing_in" && view.openFailed && (
								<Button
									variant="primary"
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
								variant={busy ? "ghost" : "primary"}
								size="sm"
								aria-disabled={busy || undefined}
								// This label is the progress message, not disabled chrome. Keep
								// it readable and reserve the accent for the available action.
								className="aria-disabled:pointer-events-none aria-disabled:bg-sunken aria-disabled:text-ink-muted"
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
 * The page remounts on every authority change, including A → pending → A.
 * Keep only the latest press, never the operation body. Its receipt belongs
 * to the original account and only the immediately succeeding write epoch.
 */
type Attempt = { accountId: string; epoch: number; operationId?: string };
const attempts = new WeakMap<QueryClient, Attempt>();

const TransferSigninBannerLive: FC<{
	accountId: string;
	deps: () => TransferSigninDeps;
}> = ({ accountId, deps }) => {
	const queryClient = useQueryClient();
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
	// An inactive invalidation resolves before any read. Observe the answer
	// itself: an identical signin_required result can retain its data reference,
	// and ready can land before the page's next render of the status prop.
	const subscribe = useCallback(
		(listener: () => void) => {
			// Match useIsFetching's scheduler: observer attachment itself can
			// emit cache events while the next owned page is rendering.
			const changed = notifyManager.batchCalls(listener);
			const filter = {
				queryKey: teamBridgeKeys.statusFor(accountId),
				exact: true,
			};
			return queryClient.getQueryCache().subscribe((event) => {
				if (
					(event.type === "updated" || event.type === "removed") &&
					matchQuery(filter, event.query)
				)
					changed();
			});
		},
		[queryClient, accountId],
	);
	const snapshot = () =>
		queryClient.getQueryState<AgentMessagesStatus>(
			teamBridgeKeys.statusFor(accountId),
		);
	const status = useSyncExternalStore(subscribe, snapshot, snapshot);
	const attempt = attempts.get(queryClient);
	const succeeded = state.operation?.state === "succeeded";
	const checking = succeeded && status?.isInvalidated === true;
	const view = transferSigninView({
		required:
			(!status || agentMessagesTransferSigninRequired(status.data)) &&
			!(checking && status?.status === "error"),
		flow: state,
		attemptedHere:
			attempt?.accountId === accountId &&
			attempt.operationId === state.operation?.id &&
			attempt.epoch + (succeeded ? 1 : 0) ===
				radientAuthorityEpoch(queryClient),
		checking,
	});
	if (view.kind === "hidden") return null;
	return (
		<TransferSigninBannerView
			view={view}
			onSignIn={() => {
				// Read the live phase: two presses in one tick must not start twice.
				const live = flow.getState();
				if (
					live !== state ||
					live.phase === "starting" ||
					live.phase === "active"
				)
					return;
				const press: Attempt = {
					accountId,
					epoch: radientAuthorityEpoch(queryClient),
				};
				attempts.set(queryClient, press);
				void flow.start(TRANSFER_SIGNIN_PROVIDER).then(() => {
					press.operationId = flow.getState().operation?.id;
				});
			}}
			onCancel={() => {
				attempts.delete(queryClient);
				void flow.cancel();
			}}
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
	if (!status?.account_id || !agentMessagesTransferSigninRequired(status))
		return null;
	return <TransferSigninBannerLive accountId={status.account_id} deps={deps} />;
};
