/**
 * In-session Radient Guard C4 work-only scope bar and live controller.
 *
 * PRESENTATIONAL + LIVE SPLIT. `GuardSessionWorkBar` renders every state purely
 * from props (fresh unshared, active eligible, keep-private confirm, private,
 * checking, queued, read-only shared, read-only not shared) so Storybook and
 * DOM tests can verify every transition without a backend.
 * `useGuardSessionWorkControl` wires the bar to the live desktop hooks and
 * degrades cleanly to `{ bar: null, readOnly: false }` when the host predates
 * work-scope routes (404), for non-Team accounts, or for temporary sessions.
 *
 * COPY & PRIVACY INVARIANTS (C4 Addendum §4, Designer D1–D9)
 * - Default on a fresh session is "Unshared session"; binding is an explicit
 *   choice ("Start work for <Org>" -> pick one selected team).
 * - "Keep private" asks once with the irreversible hint ("Applies to this
 *   session; you can't undo it. Pending activity is discarded.") with initial
 *   focus on Cancel.
 * - "Finish work session" acts once WITHOUT a confirmation pop-up, protected by
 *   a synchronous double-click latch, and seals the session read-only.
 * - Shared outcome copy always says "Usage data shared with <Org>" (never
 *   "Session shared").
 * - "Continue in new session" opens a fresh unshared session with no carried
 *   history.
 */

import {
	Alert,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronDown, Lock, Shield } from "lucide-react";
import {
	type FC,
	Fragment,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type EligibleWorkOrg,
	type GuardSessionScope,
	eligibleWorkOrgs,
	isGuardSessionReadOnly,
} from "../../../../shared/guard-work-scope";
import {
	useBindGuardSession,
	useFinishGuardSession,
	useGuardRoutes,
	useGuardSessionScope,
	useGuardStatus,
	useGuardWorkScopes,
	useMarkGuardSessionPrivate,
} from "./guard-hooks";
import { ORG_MARK, plainOrgText } from "./guard-org-mark";
import { OrgText } from "./guard-org-text";

export type GuardSessionWorkBarProps = {
	/** Current session work-scope status, or `null` for a fresh/unbound draft. */
	session: GuardSessionScope | null;
	/** Eligible sharing orgs + selected teams for starting a fresh work session. */
	eligibleOrgs?: readonly EligibleWorkOrg[];
	/** Whether the current session has no turns yet (fresh start). */
	isFreshSession?: boolean;
	/** Temporary sessions never share and hide all work-session controls. */
	isTemporary?: boolean;
	/** Whether this host admits authority-increasing Guard mutations (`status.can_answer`). */
	canAnswer?: boolean;
	binding?: boolean;
	markingPrivate?: boolean;
	finishing?: boolean;
	bindFailed?: boolean;
	actionFailed?: boolean;
	/** Open the Keep private confirmation dialog initially (for Storybook / tests). */
	initialKeepPrivateOpen?: boolean;
	/** Single polite live-region announcement text. */
	announcement?: string;
	onBind: (tenantId: string, teamId: string) => void;
	onMarkPrivate: () => void;
	onFinish: () => void;
	onContinueInNewSession: () => void;
};

/**
 * Compute the calm status line and whether the bar should render at all.
 * Exported for unit testing without mounting the full chat pane.
 */
export function guardSessionBarMode(
	session: GuardSessionScope | null,
	eligibleOrgs: readonly EligibleWorkOrg[],
	isFreshSession: boolean,
	isTemporary: boolean,
	finishing: boolean,
):
	| "hidden"
	| "fresh_unshared"
	| "active_eligible"
	| "private"
	| "checking"
	| "queued"
	| "readonly_shared"
	| "readonly_not_shared" {
	if (isTemporary || session?.temporary) return "hidden";
	// Private takes precedence over checking/queued/sealed so marking a
	// checking or queued session private transitions cleanly to the calm
	// private state (even when already sealed read-only).
	if (session?.private || session?.share_state === "private") return "private";
	if (finishing || session?.share_state === "checking") return "checking";
	if (session?.share_state === "queued") return "queued";
	if (session?.share_state === "shared") return "readonly_shared";
	if (session?.share_state === "not_shared") return "readonly_not_shared";
	if (session?.sealed) return "readonly_not_shared";
	if (session?.bound || session?.share_state === "eligible") {
		return "active_eligible";
	}
	if (isFreshSession && eligibleOrgs.length > 0) return "fresh_unshared";
	return "hidden";
}

export const GuardSessionWorkBar: FC<GuardSessionWorkBarProps> = ({
	session,
	eligibleOrgs = [],
	isFreshSession = false,
	isTemporary = false,
	canAnswer = true,
	binding = false,
	markingPrivate = false,
	finishing = false,
	bindFailed = false,
	actionFailed = false,
	initialKeepPrivateOpen = false,
	announcement = "",
	onBind,
	onMarkPrivate,
	onFinish,
	onContinueInNewSession,
}) => {
	useI18nLocale();
	const [keepPrivateOpen, setKeepPrivateOpen] = useState(
		initialKeepPrivateOpen,
	);
	const barRef = useRef<HTMLDivElement | null>(null);
	const keepPrivateOpenerRef = useRef<HTMLButtonElement | null>(null);
	const cancelPrivateRef = useRef<HTMLButtonElement | null>(null);
	const confirmedPrivateRef = useRef(false);
	const modeInteractionRef = useRef(false);
	const finishLatchRef = useRef(false);

	// Reset double-click latch whenever finishing clears or session changes.
	useEffect(() => {
		if (!finishing) finishLatchRef.current = false;
	}, [finishing]);

	const mode = guardSessionBarMode(
		session,
		eligibleOrgs,
		isFreshSession,
		isTemporary,
		finishing,
	);

	// Keep focus inside the bar when a user-triggered Finish or Keep private
	// transition unmounts the clicked button so focus never drops to <body>.
	const prevModeRef = useRef(mode);
	useEffect(() => {
		if (prevModeRef.current === mode) return;
		prevModeRef.current = mode;
		if (modeInteractionRef.current && !keepPrivateOpen) {
			modeInteractionRef.current = false;
			barRef.current?.focus();
		}
	}, [keepPrivateOpen, mode]);

	if (mode === "hidden") return null;

	const orgName = session?.org_name ?? session?.tenant_id ?? "";
	const teamName = session?.team_name ?? session?.team_id ?? "";
	const canKeepPrivate =
		mode === "active_eligible" || mode === "checking" || mode === "queued";
	const isPostFinishKeepPrivate = mode === "checking" || mode === "queued";

	const handleFinishOnce = () => {
		if (!canAnswer || finishLatchRef.current || finishing || markingPrivate) {
			return;
		}
		finishLatchRef.current = true;
		modeInteractionRef.current = true;
		onFinish();
	};

	const liveRegion = (
		<output
			aria-live="polite"
			data-testid="guard-session-live-region"
			className="sr-only"
		>
			{announcement}
		</output>
	);

	const keepPrivateDialog = canKeepPrivate ? (
		<Dialog
			open={keepPrivateOpen}
			onOpenChange={(next) => {
				if (!next && !markingPrivate) setKeepPrivateOpen(false);
			}}
		>
			<DialogContent
				data-testid="guard-session-keep-private-dialog"
				className="max-h-[calc(100dvh-2rem)] max-w-[min(26rem,calc(100vw-2rem))]"
				showClose={false}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					cancelPrivateRef.current?.focus();
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (
						!confirmedPrivateRef.current &&
						keepPrivateOpenerRef.current?.isConnected &&
						!keepPrivateOpenerRef.current.disabled
					) {
						keepPrivateOpenerRef.current.focus();
					} else {
						barRef.current?.focus();
					}
					confirmedPrivateRef.current = false;
				}}
			>
				<DialogHeader className="shrink-0">
					<DialogTitle>{t("ui.guard.session_keep_private_title")}</DialogTitle>
					<DialogDescription>
						{isPostFinishKeepPrivate
							? t("ui.guard.session_keep_private_post_finish_hint")
							: t("ui.guard.session_keep_private_hint")}
					</DialogDescription>
				</DialogHeader>
				<DialogFooter className="shrink-0">
					<Button
						ref={cancelPrivateRef}
						variant="secondary"
						disabled={markingPrivate}
						data-testid="guard-session-keep-private-cancel"
						onClick={() => setKeepPrivateOpen(false)}
					>
						{t("ui.guard.button_cancel")}
					</Button>
					<Button
						variant="primary"
						disabled={markingPrivate}
						data-testid="guard-session-keep-private-confirm"
						onClick={() => {
							confirmedPrivateRef.current = true;
							modeInteractionRef.current = true;
							setKeepPrivateOpen(false);
							onMarkPrivate();
						}}
					>
						{markingPrivate
							? t("ui.guard.screen_working")
							: t("ui.guard.session_button_keep_private")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	) : null;

	/* ------------------------------------------ 1. Fresh unshared session */
	if (mode === "fresh_unshared") {
		const singleOrg = eligibleOrgs.length === 1 ? eligibleOrgs[0] : null;
		return (
			<div
				ref={barRef}
				tabIndex={-1}
				data-testid="guard-session-work-bar"
				data-work-mode="fresh_unshared"
				className="flex flex-col gap-1.5 outline-none"
			>
				{liveRegion}
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-sm border border-hairline bg-surface px-3 py-1.5">
					<div className="flex min-w-0 items-center gap-2 text-ink-dim text-meta">
						<Shield
							className="size-3.5 shrink-0 text-ink-dim"
							aria-hidden="true"
						/>
						<span data-testid="guard-session-status">
							{t("ui.guard.session_unshared")}
						</span>
					</div>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								variant="ghost"
								size="sm"
								disabled={binding || !canAnswer}
								data-testid="guard-session-start-work-trigger"
								className="h-7 gap-1 px-2 text-ink-muted text-meta"
							>
								{binding ? (
									t("ui.guard.screen_working")
								) : singleOrg ? (
									<OrgText
										text={t("ui.guard.session_start_work_org", {
											org: ORG_MARK,
										})}
										org={singleOrg.orgName}
									/>
								) : (
									t("ui.guard.session_start_work_generic")
								)}
								<ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent
							align="end"
							aria-label={t("ui.guard.session_choose_team_aria")}
							data-testid="guard-session-team-menu"
						>
							{eligibleOrgs.map((org, orgIndex) => (
								<Fragment key={org.tenantId}>
									{orgIndex > 0 ? <DropdownMenuSeparator /> : null}
									<DropdownMenuGroup>
										<DropdownMenuLabel>
											<bdi>{org.orgName}</bdi>
										</DropdownMenuLabel>
										{org.teams.map((team) => (
											<DropdownMenuItem
												key={`${org.tenantId}:${team.id}`}
												data-testid={`guard-session-bind-${org.tenantId}-${team.id}`}
												onSelect={() => onBind(org.tenantId, team.id)}
											>
												<bdi>{team.name}</bdi>
											</DropdownMenuItem>
										))}
									</DropdownMenuGroup>
								</Fragment>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
				{bindFailed ? (
					<Alert
						variant="warning"
						role="alert"
						data-testid="guard-session-bind-failed"
					>
						{t("ui.guard.session_bind_failed")}
					</Alert>
				) : null}
			</div>
		);
	}

	/* ------------------------------------------ 2. Private session */
	if (mode === "private") {
		return (
			<div
				ref={barRef}
				tabIndex={-1}
				data-testid="guard-session-work-bar"
				data-work-mode="private"
				className="flex flex-col gap-1.5 outline-none"
			>
				{liveRegion}
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-sm border border-hairline bg-surface px-3 py-1.5 text-ink-dim text-meta">
					<div className="flex min-w-48 flex-1 items-start gap-2 break-words">
						<Lock
							className="mt-0.5 size-3.5 shrink-0 text-ink-dim"
							aria-hidden="true"
						/>
						<span data-testid="guard-session-status">
							{t("ui.guard.session_private_status")}
						</span>
					</div>
					{session?.sealed ? (
						<Button
							variant="secondary"
							size="sm"
							data-testid="guard-session-continue-new"
							onClick={onContinueInNewSession}
						>
							{t("ui.guard.session_continue_new")}
						</Button>
					) : null}
				</div>
			</div>
		);
	}

	/* ------------------------------------------ 3. Active bound work session */
	if (mode === "active_eligible") {
		return (
			<div
				ref={barRef}
				tabIndex={-1}
				data-testid="guard-session-work-bar"
				data-work-mode="active_eligible"
				className="flex flex-col gap-1.5 outline-none"
			>
				{liveRegion}
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-sm border border-hairline bg-surface px-3 py-2">
					<div className="flex min-w-48 flex-1 items-start gap-2">
						<Shield
							className="mt-0.5 size-3.5 shrink-0 text-ink-muted"
							aria-hidden="true"
						/>
						<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
							{orgName || teamName ? (
								<p className="text-body-sm text-ink">
									{orgName ? (
										<bdi data-testid="guard-session-org">{orgName}</bdi>
									) : null}
									{orgName && teamName ? (
										<span aria-hidden="true" className="text-ink-dim">
											{" · "}
										</span>
									) : null}
									{teamName ? (
										<bdi
											className="text-ink-muted"
											data-testid="guard-session-team"
										>
											{teamName}
										</bdi>
									) : null}
								</p>
							) : null}
							<p
								className="text-ink-muted text-meta"
								data-testid="guard-session-status"
							>
								{t("ui.guard.session_eligible")}
							</p>
						</div>
					</div>
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						<Button
							ref={keepPrivateOpenerRef}
							variant="ghost"
							size="sm"
							disabled={markingPrivate}
							data-testid="guard-session-keep-private"
							onClick={() => setKeepPrivateOpen(true)}
						>
							{t("ui.guard.session_button_keep_private")}
						</Button>
						<Button
							variant="secondary"
							size="sm"
							disabled={markingPrivate || finishing || !canAnswer}
							data-testid="guard-session-finish"
							onClick={handleFinishOnce}
						>
							{t("ui.guard.session_button_finish")}
						</Button>
					</div>
				</div>

				{actionFailed ? (
					<Alert
						variant="warning"
						role="alert"
						data-testid="guard-session-action-failed"
					>
						{t("ui.guard.session_action_failed")}
					</Alert>
				) : null}

				{keepPrivateDialog}
			</div>
		);
	}

	/* ------------------------------------------ 4. Checking / Queued / Read-only banner */
	const showContinue =
		mode === "readonly_shared" ||
		mode === "readonly_not_shared" ||
		(mode === "queued" && session?.sealed === true);
	const showPostFinishKeepPrivate = mode === "checking" || mode === "queued";

	let statusNode: ReactNode;
	if (mode === "checking") {
		statusNode = t("ui.guard.session_checking");
	} else if (mode === "queued") {
		statusNode = session?.sealed
			? t("ui.guard.session_readonly_queued")
			: t("ui.guard.session_queued");
	} else if (mode === "readonly_shared" && orgName) {
		statusNode = (
			<OrgText
				text={t("ui.guard.session_readonly_shared", { org: ORG_MARK })}
				org={orgName}
			/>
		);
	} else {
		statusNode = t("ui.guard.session_readonly_not_shared");
	}

	return (
		<div
			ref={barRef}
			tabIndex={-1}
			data-testid="guard-session-work-bar"
			data-work-mode={mode}
			className="flex flex-col gap-1.5 outline-none"
		>
			{liveRegion}
			<div
				className={cn(
					"flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-sm border border-hairline bg-surface px-3 py-2.5",
				)}
			>
				<div className="flex min-w-48 flex-1 items-start gap-2 break-words text-body-sm text-ink">
					<Shield
						className="mt-0.5 size-4 shrink-0 text-ink-muted"
						aria-hidden="true"
					/>
					<span data-testid="guard-session-status">{statusNode}</span>
				</div>
				{showPostFinishKeepPrivate || showContinue ? (
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						{showPostFinishKeepPrivate ? (
							<Button
								ref={keepPrivateOpenerRef}
								variant="ghost"
								size="sm"
								disabled={markingPrivate}
								data-testid="guard-session-keep-private"
								onClick={() => setKeepPrivateOpen(true)}
							>
								{t("ui.guard.session_button_keep_private")}
							</Button>
						) : null}
						{showContinue ? (
							<Button
								variant="secondary"
								size="sm"
								data-testid="guard-session-continue-new"
								onClick={onContinueInNewSession}
							>
								{t("ui.guard.session_continue_new")}
							</Button>
						) : null}
					</div>
				) : null}
			</div>
			{actionFailed ? (
				<Alert
					variant="warning"
					role="alert"
					data-testid="guard-session-action-failed"
				>
					{t("ui.guard.session_action_failed")}
				</Alert>
			) : null}
			{keepPrivateDialog}
		</div>
	);
};

/* -------------------------------------------------- Live chat controller */

export type GuardSessionWorkControlResult = {
	bar: ReactNode;
	/** True when this session is sealed read-only and the composer must be withheld. */
	readOnly: boolean;
};

export function useGuardSessionWorkControl({
	sessionId,
	isFreshSession,
	isTemporary,
	onCreateWorkSession,
	onOpenWorkSession,
	onContinueInNewSession,
}: {
	sessionId?: string;
	isFreshSession: boolean;
	isTemporary: boolean;
	/** Called when binding from a draft without an existing `sessionId`. */
	onCreateWorkSession?: () => Promise<string | null>;
	/** Navigates to the newly created & bound work session after bind succeeds. */
	onOpenWorkSession?: (sessionId: string) => void;
	/** Opens a fresh unshared session without carrying history. */
	onContinueInNewSession: () => void;
}): GuardSessionWorkControlResult {
	const routes = useGuardRoutes();
	const status = useGuardStatus({ poll: false });
	const hasOrgs = routes && status.data?.mode === "orgs";
	const canAnswer = status.data?.can_answer === true;
	const orgs = status.data?.orgs ?? [];

	const scopesByTenant = useGuardWorkScopes(orgs, {
		enabled: hasOrgs && canAnswer && isFreshSession && !isTemporary,
	});
	const sessionScope = useGuardSessionScope(sessionId, {
		enabled: hasOrgs && !isTemporary,
	});

	const bindMutation = useBindGuardSession();
	const privateMutation = useMarkGuardSessionPrivate();
	const finishMutation = useFinishGuardSession();

	const [bindingDraft, setBindingDraft] = useState(false);
	const [bindFailed, setBindFailed] = useState(false);
	const [actionFailed, setActionFailed] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const lastAnnouncedState = useRef<string | null>(null);

	// Reset local error/announcement flags when switching conversations.
	// biome-ignore lint/correctness/useExhaustiveDependencies: sessionId intentionally resets per-session local flags.
	useEffect(() => {
		setBindFailed(false);
		setActionFailed(false);
		setAnnouncement("");
		lastAnnouncedState.current = null;
	}, [sessionId]);

	// Announce asynchronous transitions (e.g. checking -> queued -> shared / not_shared).
	useEffect(() => {
		const scope = sessionScope.data;
		if (!scope) return;
		const key = `${scope.session_id}:${scope.share_state}:${scope.sealed}`;
		if (lastAnnouncedState.current === null) {
			lastAnnouncedState.current = key;
			return;
		}
		if (lastAnnouncedState.current === key) return;
		lastAnnouncedState.current = key;
		if (scope.share_state === "checking") {
			setAnnouncement(t("ui.guard.session_checking"));
		} else if (scope.share_state === "queued") {
			setAnnouncement(t("ui.guard.session_queued"));
		} else if (scope.share_state === "shared" && scope.org_name) {
			setAnnouncement(
				plainOrgText(
					t("ui.guard.session_readonly_shared", { org: ORG_MARK }),
					scope.org_name,
				),
			);
		} else if (scope.share_state === "not_shared") {
			setAnnouncement(t("ui.guard.session_readonly_not_shared"));
		} else if (scope.private || scope.share_state === "private") {
			setAnnouncement(t("ui.guard.session_private_status"));
		}
	}, [sessionScope.data]);

	const eligible = useMemo(
		() => (canAnswer ? eligibleWorkOrgs(orgs, scopesByTenant) : []),
		[canAnswer, orgs, scopesByTenant],
	);

	const handleBind = useCallback(
		(tenantId: string, teamId: string) => {
			if (!canAnswer || bindingDraft || bindMutation.isPending) return;
			setBindFailed(false);
			setActionFailed(false);
			void (async () => {
				try {
					let targetSessionId = sessionId;
					let createdFromDraft = false;
					if (!targetSessionId) {
						if (!onCreateWorkSession) {
							setBindFailed(true);
							return;
						}
						setBindingDraft(true);
						const created = await onCreateWorkSession();
						if (!created) {
							setBindFailed(true);
							return;
						}
						targetSessionId = created;
						createdFromDraft = true;
					}
					await bindMutation.mutateAsync({
						sessionId: targetSessionId,
						tenantId,
						teamId,
					});
					setAnnouncement(t("ui.guard.session_eligible"));
					if (createdFromDraft) {
						onOpenWorkSession?.(targetSessionId);
					}
				} catch {
					setBindFailed(true);
				} finally {
					setBindingDraft(false);
				}
			})();
		},
		[
			bindingDraft,
			bindMutation,
			canAnswer,
			onCreateWorkSession,
			onOpenWorkSession,
			sessionId,
		],
	);

	const handleMarkPrivate = useCallback(() => {
		if (!sessionId || privateMutation.isPending) return;
		setActionFailed(false);
		void privateMutation
			.mutateAsync(sessionId)
			.then(() => {
				setAnnouncement(t("ui.guard.session_private_status"));
			})
			.catch(() => {
				setActionFailed(true);
			});
	}, [privateMutation, sessionId]);

	const handleFinish = useCallback(() => {
		if (!canAnswer || !sessionId || finishMutation.isPending) return;
		setActionFailed(false);
		setAnnouncement(t("ui.guard.session_checking"));
		void finishMutation.mutateAsync(sessionId).catch(() => {
			setActionFailed(true);
		});
	}, [canAnswer, finishMutation, sessionId]);

	const readOnly =
		hasOrgs &&
		!isTemporary &&
		(finishMutation.isPending || isGuardSessionReadOnly(sessionScope.data));

	if (!hasOrgs || isTemporary) {
		return { bar: null, readOnly: false };
	}

	const mode = guardSessionBarMode(
		sessionScope.data ?? null,
		eligible,
		isFreshSession,
		isTemporary,
		finishMutation.isPending,
	);
	if (mode === "hidden") {
		return { bar: null, readOnly: false };
	}

	return {
		readOnly,
		bar: (
			<GuardSessionWorkBar
				session={sessionScope.data ?? null}
				eligibleOrgs={eligible}
				isFreshSession={isFreshSession}
				isTemporary={isTemporary}
				canAnswer={canAnswer}
				binding={bindingDraft || bindMutation.isPending}
				markingPrivate={privateMutation.isPending}
				finishing={finishMutation.isPending}
				bindFailed={bindFailed}
				actionFailed={actionFailed}
				announcement={announcement}
				onBind={handleBind}
				onMarkPrivate={handleMarkPrivate}
				onFinish={handleFinish}
				onContinueInNewSession={onContinueInNewSession}
			/>
		),
	};
}
