/**
 * Proactive, non-focus-stealing global Radient Guard notification popup
 * (RFC §5.2.3 safe) mounted once in the top-level authenticated app shell.
 *
 * TWO RESPONSIBILITIES:
 * 1. On-demand Guard check (`POST /v1/desktop/guard/check`) on app mount and
 *    window focus (throttled to at most once per 60s, ONLY when `features.guard`
 *    is enabled and `status.mode` is neither `"non_team"` nor `"unavailable"`).
 *    Silently ignores 404/405/501 on older daemons and latches off for the rest
 *    of the session so older hosts are never spammed.
 * 2. Floating notification card for pending `guard_consent` requests AND pending
 *    `guard_work_scope` (agent-proposed settings) cards.
 *
 * SAFETY & DESIGN INVARIANTS
 * - NEVER steals keyboard focus when appearing or updating: rendered as a
 *   non-modal `<section role="region">` with zero `autoFocus` and zero `.focus()`
 *   calls, so the chat composer keeps its caret.
 * - Untrusted org/team/agent/summary text is sanitized at parse time and
 *   isolated inside `<bdi>` (`OrgText` / `GuardScopeProposalDetails`).
 * - Equal-weight tonal action buttons (no primary fill bias on Share/Approve,
 *   and zero bordered `secondary`/`outline` buttons inside a floating surface
 *   per `floating-surface-no-border.test.mjs` O-9b).
 * - Dismissing ("Later" / ×) hides the floating popup for this session only —
 *   NEVER sends `approvals.deny` — while keeping the pending request in
 *   Settings → Radient account → Radient Guard and keeping the Settings gear badge.
 */

import { useSettingsDialogStore } from "@features/settings/settings-dialog-store";
import { Alert, Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useQueryClient } from "@tanstack/react-query";
import { Shield, X } from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	GUARD_DEBOUNCE_MS,
	type GuardAnswerOutcome,
	guardCardExpired,
} from "../../../../shared/guard-consent";
import type { GuardWorkScopePatch } from "../../../../shared/guard-work-scope";
import { meshApprovalKeys } from "../mesh/mesh-approvals";
import {
	GuardConsentDialog,
	type GuardDialogPhase,
	type GuardUnsent,
} from "./guard-consent-dialog";
import {
	guardKeys,
	useCheckGuard,
	useGuardAnswer,
	useGuardPrompts,
	useGuardRoutes,
	useGuardStatus,
	useGuardWorkScope,
	useSaveGuardWorkScope,
} from "./guard-hooks";
import { ORG_MARK } from "./guard-org-mark";
import { OrgText } from "./guard-org-text";
import {
	type GuardPromptView,
	type GuardWorkScopeProposalView,
	guardAnswersInFlight,
	guardApplyRequest,
	guardWaitingViews,
	guardWaitingWorkScopeViews,
	guardWorkScopeApplyRequest,
} from "./guard-prompt-model";
import { GuardScopeProposalDetails } from "./guard-scope-proposal-details";

/** Minimum interval between automatic `POST /v1/desktop/guard/check` calls. */
export const GUARD_CHECK_THROTTLE_MS = 60_000;

const FLOATING_CARD_CLASSES =
	"fixed right-4 bottom-4 z-50 flex max-h-[calc(100vh-2rem)] w-[min(400px,calc(100vw-2rem))] flex-col gap-3 rounded-lg bg-elevated p-4 shadow-overlay";

export type GuardConsentPopupCardProps = {
	view: GuardPromptView;
	busy?: boolean;
	error?: string | null;
	onReview: (opener: HTMLElement) => void;
	onDecline: () => void;
	onDismiss: () => void;
	/** Injected clock for deterministic debounce testing. */
	now?: () => number;
};

/** Presentational floating card for a pending `guard_consent` prompt. */
export const GuardConsentPopupCard: FC<GuardConsentPopupCardProps> = ({
	view,
	busy = false,
	error = null,
	onReview,
	onDecline,
	onDismiss,
	now = Date.now,
}) => {
	useI18nLocale();
	const mountedAt = useRef(now());
	const approvalId = view.approvalId;
	// biome-ignore lint/correctness/useExhaustiveDependencies: approvalId re-arms the click debounce when a different card takes the slot.
	useEffect(() => {
		mountedAt.current = now();
	}, [approvalId, now]);

	const tooSoon = () => now() - mountedAt.current < GUARD_DEBOUNCE_MS;

	return (
		<section
			aria-label={t("ui.guard.popup_region_aria")}
			data-testid="guard-request-popup"
			data-popup-kind="guard_consent"
			data-approval-id={view.approvalId}
			data-glass-overlay=""
			data-lo-floating=""
			className={FLOATING_CARD_CLASSES}
		>
			<header className="flex shrink-0 items-start justify-between gap-2">
				<div className="flex min-w-0 items-start gap-2">
					<Shield
						className="mt-0.5 size-4 shrink-0 text-ink-muted"
						aria-hidden="true"
					/>
					<h2 className="font-medium text-body-sm text-ink">
						{t("ui.guard.popup_consent_title")}
					</h2>
				</div>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="-mt-1 -me-1 size-7 shrink-0 text-ink-muted"
					disabled={busy}
					aria-label={t("ui.guard.popup_dismiss_aria")}
					data-testid="guard-popup-dismiss"
					onClick={onDismiss}
				>
					<X className="size-4" aria-hidden="true" />
				</Button>
			</header>

			<div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
				<p
					className="break-words text-body-sm text-ink-muted"
					data-testid="guard-popup-body"
				>
					<OrgText
						text={
							view.widening
								? t("ui.guard.popup_consent_widening_body", { org: ORG_MARK })
								: t("ui.guard.popup_consent_body", { org: ORG_MARK })
						}
						org={view.org}
					/>
				</p>
				{error ? (
					<Alert variant="warning" role="alert" data-testid="guard-popup-error">
						<bdi>{error}</bdi>
					</Alert>
				) : null}
			</div>

			<div
				className="flex shrink-0 flex-wrap items-center justify-end gap-2"
				data-testid="guard-popup-actions"
			>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={busy}
					data-testid="guard-popup-later"
					onClick={onDismiss}
				>
					{t("ui.guard.popup_button_later")}
				</Button>
				<Button
					type="button"
					variant="tonal"
					size="sm"
					disabled={busy}
					data-testid="guard-popup-decline"
					onClick={() => {
						if (tooSoon()) return;
						onDecline();
					}}
				>
					{busy
						? t("ui.guard.screen_working")
						: t("ui.guard.popup_button_decline")}
				</Button>
				<Button
					type="button"
					variant="tonal"
					size="sm"
					disabled={busy}
					data-testid="guard-popup-review"
					onClick={(event) => onReview(event.currentTarget)}
				>
					{t("ui.guard.popup_button_review_approve")}
				</Button>
			</div>
		</section>
	);
};

export type GuardScopeProposalPopupCardProps = {
	proposal: GuardWorkScopeProposalView;
	busy?: boolean;
	error?: string | null;
	retryable?: boolean;
	onApprove: () => void;
	onDecline: () => void;
	onRetry?: () => void;
	onDismiss: () => void;
	/** Injected clock for deterministic debounce testing. */
	now?: () => number;
};

/** Presentational floating card for a pending agent-proposed `guard_work_scope` card. */
export const GuardScopeProposalPopupCard: FC<
	GuardScopeProposalPopupCardProps
> = ({
	proposal,
	busy = false,
	error = null,
	retryable = false,
	onApprove,
	onDecline,
	onRetry,
	onDismiss,
	now = Date.now,
}) => {
	useI18nLocale();
	const mountedAt = useRef(now());
	const approvalId = proposal.approvalId;
	// biome-ignore lint/correctness/useExhaustiveDependencies: approvalId re-arms the click debounce when a different card takes the slot.
	useEffect(() => {
		mountedAt.current = now();
	}, [approvalId, now]);

	const tooSoon = () => now() - mountedAt.current < GUARD_DEBOUNCE_MS;

	return (
		<section
			aria-label={t("ui.guard.popup_region_aria")}
			data-testid="guard-request-popup"
			data-popup-kind="guard_work_scope"
			data-approval-id={proposal.approvalId}
			data-glass-overlay=""
			data-lo-floating=""
			className={FLOATING_CARD_CLASSES}
		>
			<header className="flex shrink-0 items-start justify-between gap-2">
				<div className="flex min-w-0 items-start gap-2">
					<Shield
						className="mt-0.5 size-4 shrink-0 text-ink-muted"
						aria-hidden="true"
					/>
					<h2 className="min-w-0 break-words font-medium text-body-sm text-ink">
						<OrgText
							text={t("ui.guard.popup_scope_title", { org: ORG_MARK })}
							org={proposal.org}
						/>
					</h2>
				</div>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="-mt-1 -me-1 size-7 shrink-0 text-ink-muted"
					disabled={busy}
					aria-label={t("ui.guard.popup_dismiss_aria")}
					data-testid="guard-scope-popup-dismiss"
					onClick={onDismiss}
				>
					<X className="size-4" aria-hidden="true" />
				</Button>
			</header>

			<div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
				<p className="break-words text-body-sm text-ink-muted">
					<OrgText
						text={t("ui.guard.popup_scope_description", { org: ORG_MARK })}
						org={proposal.org}
					/>
				</p>
				<GuardScopeProposalDetails proposal={proposal} />
				{error ? (
					<Alert
						variant="warning"
						role="alert"
						data-testid="guard-scope-popup-error"
					>
						<bdi>{error}</bdi>
					</Alert>
				) : null}
			</div>

			<div
				className="flex shrink-0 flex-wrap items-center justify-end gap-2"
				data-testid="guard-scope-popup-actions"
			>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={busy}
					data-testid="guard-scope-popup-later"
					onClick={onDismiss}
				>
					{t("ui.guard.popup_button_later")}
				</Button>
				<Button
					type="button"
					variant="tonal"
					size="sm"
					disabled={busy}
					data-testid="guard-scope-popup-decline"
					onClick={() => {
						if (tooSoon()) return;
						onDecline();
					}}
				>
					{t("ui.guard.popup_button_decline")}
				</Button>
				{retryable && onRetry ? (
					<Button
						type="button"
						variant="tonal"
						size="sm"
						disabled={busy}
						data-testid="guard-scope-popup-retry"
						onClick={onRetry}
					>
						{t("ui.common.actions.retry_again")}
					</Button>
				) : proposal.approveRequest ? (
					<Button
						type="button"
						variant="tonal"
						size="sm"
						disabled={busy}
						data-testid="guard-scope-popup-approve"
						onClick={() => {
							if (tooSoon()) return;
							onApprove();
						}}
					>
						{busy
							? t("ui.guard.screen_working")
							: t("ui.guard.popup_scope_button_approve")}
					</Button>
				) : null}
			</div>
		</section>
	);
};

type DialogSession = {
	view: GuardPromptView;
	phase: GuardDialogPhase;
	notice?: string;
	unsent?: GuardUnsent;
	retrying?: boolean;
	pendingScopeDraft?: GuardWorkScopePatch | null;
	scopeSaveFailed?: boolean;
};

type CardStatus = {
	busy?: boolean;
	error?: string | null;
	retryable?: boolean;
};

function surfaceName(via: string): string {
	switch (via) {
		case "tui":
			return t("ui.guard.surface_tui");
		case "desktop":
			return t("ui.guard.surface_desktop");
		case "mobile":
			return t("ui.guard.surface_mobile");
		default:
			return via;
	}
}

export type GuardRequestNotifierProps = {
	/** Hide the floating card while another full-screen flow (e.g. onboarding) owns the window. */
	blocked?: boolean;
	/** Injected clock for deterministic throttle & debounce tests. */
	now?: () => number;
	/** Override automatic check throttle (ms) in tests. */
	checkThrottleMs?: number;
};

/**
 * Live shell host for proactive Guard checks and floating Guard popups.
 * Renders nothing when no pending Guard card exists or when dismissed.
 */
export const GuardRequestNotifier: FC<GuardRequestNotifierProps> = ({
	blocked = false,
	now = Date.now,
	checkThrottleMs = GUARD_CHECK_THROTTLE_MS,
}) => {
	useI18nLocale();
	const client = useQueryClient();
	const routes = useGuardRoutes();
	const settingsOpen = useSettingsDialogStore((state) => state.open);
	const status = useGuardStatus();
	const prompts = useGuardPrompts();
	const answer = useGuardAnswer();
	const checkGuard = useCheckGuard();
	const saveWorkScope = useSaveGuardWorkScope();

	const consentViews = useMemo(
		() => guardWaitingViews(prompts.data ?? []),
		[prompts.data],
	);
	const scopeViews = useMemo(
		() => guardWaitingWorkScopeViews(prompts.data ?? []),
		[prompts.data],
	);

	const [dismissedIds, setDismissedIds] = useState<Set<string>>(
		() => new Set(),
	);
	const [session, setSession] = useState<DialogSession | null>(null);
	const [cardStatus, setCardStatus] = useState<Record<string, CardStatus>>({});
	const openerRef = useRef<HTMLElement | null>(null);

	const sessionWorkScope = useGuardWorkScope(session?.view.tenant, {
		enabled: Boolean(session && !session.view.widening),
	});

	// Automatic on-demand check on mount + window focus (throttled, non-Team safe).
	const checkEligible =
		routes &&
		status.data !== undefined &&
		status.data !== null &&
		status.data.mode !== "non_team" &&
		status.data.mode !== "unavailable";
	const lastCheckAtRef = useRef<number | null>(null);
	const checkInFlightRef = useRef(false);
	const checkUnsupportedRef = useRef(false);
	const checkMutateRef = useRef(checkGuard.mutateAsync);
	checkMutateRef.current = checkGuard.mutateAsync;

	const triggerCheck = useCallback(() => {
		if (
			!checkEligible ||
			checkUnsupportedRef.current ||
			checkInFlightRef.current
		)
			return;
		const currentNow = now();
		if (
			lastCheckAtRef.current !== null &&
			currentNow - lastCheckAtRef.current < checkThrottleMs
		)
			return;
		lastCheckAtRef.current = currentNow;
		checkInFlightRef.current = true;
		void checkMutateRef
			.current()
			.then((result) => {
				if (!result.supported) {
					checkUnsupportedRef.current = true;
				}
			})
			.catch(() => {
				// Silent fail: background check must never raise error toasts or move focus.
			})
			.finally(() => {
				checkInFlightRef.current = false;
			});
	}, [checkEligible, checkThrottleMs, now]);

	useEffect(() => {
		if (!checkEligible) return;
		triggerCheck();
		const onFocus = () => triggerCheck();
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [checkEligible, triggerCheck]);

	// Reconcile an open GuardConsentDialog if another surface settles or replaces it.
	useEffect(() => {
		if (
			!session ||
			(session.phase !== "idle" &&
				session.phase !== "failed" &&
				session.phase !== "unconfirmed")
		)
			return;
		if (!prompts.isSuccess) return;
		if (consentViews.some((v) => v.approvalId === session.view.approvalId)) {
			if (session.phase === "unconfirmed") {
				setSession({ ...session, phase: "failed" });
			}
			return;
		}
		const next = consentViews.find((v) => v.tenant === session.view.tenant);
		if (next) {
			setSession({
				view: next,
				phase: "idle",
				notice: t("ui.guard.screen_prompt_changed", { org: ORG_MARK }),
			});
			return;
		}
		const via =
			status.data?.orgs.find((o) => o.tenant === session.view.tenant)
				?.answered_via ?? "";
		if (!via) {
			setSession(null);
			return;
		}
		setSession({ ...session, phase: "answered_elsewhere", notice: via });
	}, [consentViews, prompts.isSuccess, session, status.data]);

	const sendAnswer = (
		approvalId: string,
		request: GuardPromptView["declineRequest"],
		onDone: (outcome: GuardAnswerOutcome) => void,
		onFailed: () => void,
	) => {
		guardAnswersInFlight.add(approvalId);
		let pending: Promise<GuardAnswerOutcome>;
		try {
			pending = answer.mutateAsync(request);
		} catch {
			guardAnswersInFlight.delete(approvalId);
			onFailed();
			return;
		}
		pending.then(
			(outcome) => {
				guardAnswersInFlight.delete(approvalId);
				onDone(outcome);
			},
			() => {
				guardAnswersInFlight.delete(approvalId);
				onFailed();
			},
		);
	};

	const confirmAfterFailure = async (current: DialogSession) => {
		await Promise.allSettled([
			client.refetchQueries({ queryKey: meshApprovalKeys.approvals }),
			client.refetchQueries({ queryKey: guardKeys.status }),
		]);
		const reread = client.getQueryState(meshApprovalKeys.approvals);
		setSession({
			...current,
			phase: reread?.status === "success" ? "failed" : "unconfirmed",
		});
	};

	const finalizeShared = async (
		current: DialogSession,
		scopeDraft: GuardWorkScopePatch | null | undefined,
		stillOpenOnly: boolean,
	) => {
		let scopeSaveFailed = false;
		if (scopeDraft) {
			try {
				await saveWorkScope.mutateAsync({
					tenantId: current.view.tenant,
					...scopeDraft,
				});
			} catch {
				scopeSaveFailed = true;
			}
		}
		const next: DialogSession = {
			...current,
			phase: "shared",
			retrying: false,
			pendingScopeDraft: null,
			scopeSaveFailed,
		};
		if (stillOpenOnly) {
			setSession((open) =>
				open && open.view.approvalId === current.view.approvalId ? next : open,
			);
		} else {
			setSession(next);
		}
	};

	const settleDialog = (
		phase: GuardDialogPhase,
		request: GuardPromptView["declineRequest"],
		scopeDraft?: GuardWorkScopePatch | null,
	) => {
		if (!session || guardAnswersInFlight.has(session.view.approvalId)) return;
		const current: DialogSession = {
			...session,
			pendingScopeDraft: phase === "shared" ? (scopeDraft ?? null) : null,
		};
		setSession({ ...current, phase: "working" });
		sendAnswer(
			current.view.approvalId,
			request,
			(outcome) => {
				if (outcome.kind === "done") {
					if (phase === "shared") {
						void finalizeShared(current, scopeDraft, false);
					} else {
						setSession({ ...current, phase, scopeSaveFailed: false });
					}
				} else if (outcome.kind === "not_applied") {
					setSession({
						...current,
						phase: "not_applied",
						unsent: {
							reason: outcome.reason,
							remedy: outcome.remedy,
							retryable: outcome.retryable,
						},
					});
				} else {
					void confirmAfterFailure(current);
				}
			},
			() => void confirmAfterFailure(current),
		);
	};

	const retryDialog = () => {
		if (
			!session ||
			session.phase !== "not_applied" ||
			guardAnswersInFlight.has(session.view.approvalId)
		)
			return;
		const request = guardApplyRequest(session.view);
		if (!request) return;
		const current = session;
		const approvalId = current.view.approvalId;
		setSession({ ...current, retrying: true });
		const ifStillOpen = (next: DialogSession) =>
			setSession((open) =>
				open && open.view.approvalId === approvalId ? next : open,
			);
		const setUnsent = (unsent: GuardUnsent) => {
			ifStillOpen({ ...current, retrying: false, unsent });
		};
		const unconfirmed = () =>
			setUnsent({
				...(current.unsent ?? { reason: "", remedy: "", retryable: true }),
				unconfirmed: true,
			});
		sendAnswer(
			approvalId,
			request,
			(outcome) => {
				if (outcome.kind === "done") {
					void finalizeShared(current, current.pendingScopeDraft, true);
				} else if (outcome.kind === "not_applied") {
					setUnsent({
						reason: outcome.reason,
						remedy: outcome.remedy,
						retryable: outcome.retryable,
					});
				} else {
					unconfirmed();
				}
			},
			unconfirmed,
		);
	};

	const dismissId = (approvalId: string) => {
		setDismissedIds((prev) => {
			const next = new Set(prev);
			next.add(approvalId);
			return next;
		});
	};

	const declineConsentPopup = (view: GuardPromptView) => {
		const approvalId = view.approvalId;
		if (guardAnswersInFlight.has(approvalId)) return;
		setCardStatus((prev) => ({ ...prev, [approvalId]: { busy: true } }));
		sendAnswer(
			approvalId,
			view.declineRequest,
			(outcome) => {
				if (outcome.kind === "done") {
					setCardStatus((prev) => {
						const next = { ...prev };
						delete next[approvalId];
						return next;
					});
				} else {
					setCardStatus((prev) => ({
						...prev,
						[approvalId]: {
							busy: false,
							error: t("ui.guard.screen_unconfirmed"),
						},
					}));
				}
			},
			() => {
				setCardStatus((prev) => ({
					...prev,
					[approvalId]: { busy: false, error: t("ui.guard.screen_failed") },
				}));
			},
		);
	};

	const answerScopePopup = (
		proposal: GuardWorkScopeProposalView,
		mode: "approve" | "decline" | "retry",
	) => {
		const approvalId = proposal.approvalId;
		if (guardAnswersInFlight.has(approvalId)) return;
		const request =
			mode === "decline"
				? proposal.declineRequest
				: mode === "retry"
					? guardWorkScopeApplyRequest(proposal)
					: proposal.approveRequest;
		if (!request) return;
		if (mode === "approve" && guardCardExpired(proposal.expiresAt, now())) {
			setCardStatus((prev) => ({
				...prev,
				[approvalId]: {
					busy: false,
					error: t("ui.guard.screen_unconfirmed"),
					retryable: false,
				},
			}));
			void client.invalidateQueries({ queryKey: meshApprovalKeys.approvals });
			return;
		}
		setCardStatus((prev) => ({ ...prev, [approvalId]: { busy: true } }));
		sendAnswer(
			approvalId,
			request,
			(outcome) => {
				if (outcome.kind === "done") {
					setCardStatus((prev) => {
						const next = { ...prev };
						delete next[approvalId];
						return next;
					});
				} else if (outcome.kind === "not_applied") {
					setCardStatus((prev) => ({
						...prev,
						[approvalId]: {
							busy: false,
							error: outcome.reason || t("ui.guard.screen_unconfirmed"),
							retryable: outcome.retryable,
						},
					}));
				} else {
					setCardStatus((prev) => ({
						...prev,
						[approvalId]: {
							busy: false,
							error: t("ui.guard.screen_unconfirmed"),
							retryable: false,
						},
					}));
				}
			},
			() => {
				setCardStatus((prev) => ({
					...prev,
					[approvalId]: {
						busy: false,
						error: t("ui.guard.screen_failed"),
						retryable: false,
					},
				}));
			},
		);
	};

	const activeConsent = consentViews.find(
		(view) => !dismissedIds.has(view.approvalId),
	);
	const activeScope = scopeViews.find(
		(proposal) => !dismissedIds.has(proposal.approvalId),
	);
	const showFloating = !blocked && !settingsOpen && session === null;

	return (
		<>
			{showFloating && activeConsent ? (
				<GuardConsentPopupCard
					view={activeConsent}
					busy={cardStatus[activeConsent.approvalId]?.busy}
					error={cardStatus[activeConsent.approvalId]?.error}
					now={now}
					onReview={(opener) => {
						openerRef.current = opener;
						setSession({ view: activeConsent, phase: "idle" });
					}}
					onDecline={() => declineConsentPopup(activeConsent)}
					onDismiss={() => dismissId(activeConsent.approvalId)}
				/>
			) : showFloating && activeScope ? (
				<GuardScopeProposalPopupCard
					proposal={activeScope}
					busy={cardStatus[activeScope.approvalId]?.busy}
					error={cardStatus[activeScope.approvalId]?.error}
					retryable={cardStatus[activeScope.approvalId]?.retryable}
					now={now}
					onApprove={() => answerScopePopup(activeScope, "approve")}
					onDecline={() => answerScopePopup(activeScope, "decline")}
					onRetry={() => answerScopePopup(activeScope, "retry")}
					onDismiss={() => dismissId(activeScope.approvalId)}
				/>
			) : null}

			{session ? (
				<GuardConsentDialog
					view={session.view}
					open
					phase={session.phase}
					initialWorkScope={
						session.view.widening ? null : (sessionWorkScope.data ?? null)
					}
					scopeSaveFailed={session.scopeSaveFailed}
					answeredOn={
						session.phase === "answered_elsewhere"
							? surfaceName(session.notice ?? "")
							: undefined
					}
					notice={
						session.phase === "answered_elsewhere" ? undefined : session.notice
					}
					unsent={session.unsent}
					retrying={session.retrying}
					onRetry={retryDialog}
					now={now}
					onCloseFocus={() => {
						if (openerRef.current?.isConnected) {
							openerRef.current.focus();
						}
						openerRef.current = null;
					}}
					onShare={(scopeDraft) => {
						const request = session.view.shareRequest;
						if (!request) return;
						if (guardCardExpired(session.view.expiresAt, now())) {
							setSession({ ...session, phase: "expired" });
							void client.invalidateQueries({
								queryKey: meshApprovalKeys.approvals,
							});
							return;
						}
						settleDialog("shared", request, scopeDraft);
					}}
					onDecline={() =>
						settleDialog("declined", session.view.declineRequest)
					}
					onLater={() => setSession(null)}
					onDone={() => setSession(null)}
				/>
			) : null}
		</>
	);
};
