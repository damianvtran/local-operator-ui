/**
 * The passive Guard entries: one quiet row per pending consent prompt, and the
 * dialog a person opens from one.
 *
 * WHERE THIS LIVES, AND WHY NOT THE MESH TRAY. The desktop's approvals plane
 * (`GET /v1/desktop/approvals`) is one list, but its only on-screen reader is the
 * Mesh tray, and the Mesh row exists only for a device that belongs to a mesh
 * network. A Guard consent is a Team member's privacy choice and has nothing to do
 * with the mesh, so tying it to that tray would hide it from exactly the members
 * it is for. The entry therefore sits in Settings → Radient account (the account
 * surface that owns the rest of Guard) and the rail announces it with a count on
 * the Settings gear. The Mesh tray never draws it (`useMeshApprovals` drops guard
 * rows), so a prompt is never answerable from a surface that is about devices.
 *
 * NEVER A GENERIC APPROVE. This component builds no request itself: the Share
 * request comes from `guardShareRequest` and is sent only by the dialog's Share
 * button; Decline is `approvals.deny`. Nothing here reads an auto-approval mode,
 * the chat approval flow or a "approve all" action, so none of them can answer.
 *
 * NO FOCUS MOVES ON ARRIVAL. A prompt appearing changes the list this renders and
 * nothing else. The dialog opens only from the Review button's own click handler.
 *
 * WHAT AN ANSWER CAME TO IS READ FROM THE HOST (security review U1 r1):
 * - S-1: a typed accept answers `200 {signed, applied}`; only both-ok is "Sharing".
 *   A signed accept the host could not SEND stays on screen in `not_applied` with the
 *   host's sentence and a "Try again" that re-applies the signed card (never a second
 *   signature), and keeps a row in the list so closing the dialog does not lose it;
 * - S-4: when an answer fails, the host's record is re-read BEFORE the failure is
 *   worded: "nothing changed" is said only when the card is still waiting; if the
 *   re-read fails too the dialog says it could not confirm, not that nothing changed;
 * - S-5: one answer in flight at a time (a ref, because `disabled` only lands after
 *   a re-render and two clicks in one tick would both send);
 * - S-6: a card whose window has ended sends nothing and says the request changed.
 *
 * FOCUS (UX U2): the dialog is unmounted when it closes, so Radix has nothing to return
 * focus to once the card has left the list. The opener is remembered and focus goes
 * back to it; when it is gone, to the Guard heading (`data-guard-heading`).
 */

import { useSettingsDialogStore } from "@features/settings/settings-dialog-store";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@shared/components/ui";
import {
	radientAuthoritySnapshot,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useQueryClient } from "@tanstack/react-query";
import { Shield } from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	type GuardAnswerOutcome,
	guardCardExpired,
	sanitizeOrgName,
} from "../../../../shared/guard-consent";
import { meshApprovalKeys } from "../mesh/mesh-approvals";
import {
	GuardConsentDialog,
	type GuardDialogPhase,
	type GuardUnsent,
} from "./guard-consent-dialog";
import {
	guardKeys,
	isGuardNoticeCurrent,
	useGuardAnswer,
	useGuardNoticeContext,
	useGuardPrompts,
	useGuardStatus,
} from "./guard-hooks";
import { ORG_MARK } from "./guard-org-mark";
import { OrgText } from "./guard-org-text";
import {
	type GuardOffer,
	type GuardPromptView,
	type GuardTerminalOffer,
	guardApplyRequest,
	guardTerminalOffers,
	guardWaitingViews,
	isPendingGuardOffer,
} from "./guard-prompt-model";

/**
 * S-5 / NIT-3: the approvals this window has an answer in flight for. It is
 * MODULE-level and keyed by approval id, not a ref on the component, because the
 * component can unmount mid-answer (leave Settings, come back) while the request
 * is still running on the host; a per-instance latch would let the returning
 * instance send a second Share for the same card. It is a plain Set written
 * synchronously (React state lands a render late, so two clicks in one tick would
 * both pass a `disabled` check) and is cleared from the mutation's own promise,
 * never from a `mutate()` callback: those are dropped when the observer unmounts,
 * which would leave the latch set for good and make the card un-answerable.
 */
const answersInFlight = new Set<string>();

/** Where focus goes when the control that opened a dialog is gone (UX U2). */
export const GUARD_HEADING_SELECTOR = '[data-guard-heading="true"]';

/**
 * One passive row. Presentational: the Storybook state and the live list share it.
 * `summary` replaces the prompt sentences for a card that is already SIGNED but not
 * sent, where "Share Guard stats with Acme?" would ask a question already answered.
 */
export const GuardPromptEntry: FC<{
	view: GuardOffer;
	onReview: (opener: HTMLElement) => void;
	summary?: { title: string; line: string };
}> = ({ view, onReview, summary }) => {
	useI18nLocale();
	const headingId = useId();
	const contextId = useId();
	return (
		<section
			aria-labelledby={headingId}
			data-testid="guard-entry"
			// D7: wrap, so at a narrow width the Review button drops below the text
			// instead of squeezing it into a ~120 px column.
			className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-sm border border-hairline bg-surface p-3"
		>
			<Shield
				className="mt-0.5 size-4 shrink-0 text-ink-muted"
				aria-hidden="true"
			/>
			<div className="flex min-w-40 flex-1 flex-col gap-0.5 break-words">
				<p id={headingId} className="text-body-sm text-ink">
					{summary ? (
						summary.title
					) : (
						<OrgText text={view.title} org={view.org} />
					)}
				</p>
				<p id={contextId} className="text-meta text-ink-muted">
					{summary ? (
						summary.line
					) : (
						<OrgText text={view.reasonLine} org={view.org} />
					)}
				</p>
			</div>
			<Button
				variant="secondary"
				size="sm"
				data-testid="guard-review"
				aria-describedby={
					view.approvalId === null || view.optional
						? `${headingId} ${contextId}`
						: undefined
				}
				onClick={(event) => onReview(event.currentTarget)}
			>
				{t("ui.guard.entry_review")}
			</Button>
		</section>
	);
};

type Session = {
	view: GuardPromptView;
	phase: GuardDialogPhase;
	/** Only a notice handoff is bound to the initiating account and exact offers. */
	noticeScope?: string;
	/** Marked with `ORG_MARK` where the org goes (drawn through `<OrgText>`). */
	notice?: string;
	/** Present in `not_applied`: the host's account of why the grant was not sent. */
	unsent?: GuardUnsent;
	/** A retry of the signed card is in flight. */
	retrying?: boolean;
};

/** A signed accept the host could not send, kept so closing the dialog does not lose it. */
type UnsentCard = { view: GuardPromptView; unsent: GuardUnsent };

/** "Answered on <surface>" wording for the surface the host named. */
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

// A base answer, even for the same workspace, says nothing about these
// choices. A replacement needs an explicit Review, not the previous card's
// keyboard focus. Also fence a poll that withdraws signing on the same row.
function sameOptionalCard(
	shown: GuardPromptView,
	live: GuardPromptView | undefined,
) {
	if (
		!shown.optional ||
		!live?.optional ||
		live.optional !== shown.optional ||
		live.locale !== shown.locale ||
		live.tenant !== shown.tenant ||
		live.org !== shown.org ||
		live.expiresAt.some((expiry, i) => expiry !== shown.expiresAt[i])
	)
		return false;
	const a = shown.shareRequest;
	const b = live.shareRequest;
	if (!a || !b) return a === b;
	return (
		a.op === "approvals.approveOperation" &&
		b.op === a.op &&
		a.requestDigest === b.requestDigest &&
		a.disclosureDigest === b.disclosureDigest
	);
}

/** No approval id means no signing path. The only control closes the summary. */
function TerminalReview({
	view,
	close,
}: { view: GuardTerminalOffer; close: () => void }) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent
				showClose={false}
				className="max-h-[calc(100dvh-2rem)] max-w-[min(32rem,calc(100vw-2rem))] [overflow-wrap:anywhere] max-sm:p-4"
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					(event.currentTarget as HTMLElement)
						.querySelector<HTMLButtonElement>("button")
						?.focus();
				}}
			>
				<DialogHeader className="shrink-0">
					<DialogTitle>{t("ui.guard.screen_title")}</DialogTitle>
				</DialogHeader>
				<div
					className="min-h-0 space-y-3 overflow-y-auto text-body-sm text-ink"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable disclosure must be keyboard reachable
					tabIndex={0}
				>
					<DialogDescription>
						<OrgText text={view.reasonLine} org={view.org} />
					</DialogDescription>
					<p>{t("ui.guard.prompt_would_send")}</p>
					<ul className="list-disc space-y-1 ps-5">
						{view.scopeLines.map((line) => (
							<li key={line.scope}>{line.text}</li>
						))}
					</ul>
					<p>{t("ui.guardRequest.terminal_review")}</p>
				</div>
				<DialogFooter className="shrink-0">
					<Button variant="tonal" onClick={close}>
						{t("ui.guard.screen_close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export const GuardPromptEntries: FC = () => {
	// A late answer, retry or review must never land in the next member's UI,
	// even if a new credential resolves to the same account and tenant.
	const { accountId, token } = useObservedRadientAuthority();
	return accountId ? <AccountEntries key={token} authority={token} /> : null;
};

const AccountEntries: FC<{ authority: string }> = ({ authority }) => {
	useI18nLocale();
	const client = useQueryClient();
	const prompts = useGuardPrompts();
	// Localized views also change when the language changes without a new poll.
	const rows = guardWaitingViews(prompts.data ?? []);
	const { enabled, scope, offers } = useGuardNoticeContext(rows);
	const status = useGuardStatus({
		scope,
		active: enabled && !!scope && prompts.isSuccess,
		refreshOnMount: true,
	});
	const answer = useGuardAnswer();
	const computer = sanitizeOrgName(status.data?.this_computer ?? "");
	const verified =
		enabled &&
		scope &&
		prompts.isSuccess &&
		status.isSuccess &&
		status.isFetchedAfterMount
			? status.data
			: null;
	const views = rows.filter((view) => isPendingGuardOffer(view, verified));
	const terminalOffers = guardTerminalOffers(verified);
	const [terminal, setTerminal] = useState<GuardTerminalOffer | null>(null);
	const [session, setSession] = useState<Session | null>(null);
	// This intent is consumed once, only after the lazy mount's own read. A
	// cached success, late poll or different account must never open a dialog.
	const intent = useRef(useSettingsDialogStore.getState().request?.guardReview);
	useEffect(() => {
		const target = intent.current;
		if (!target) return;
		if (!enabled || !scope || target.scope !== scope || !prompts.isSuccess) {
			intent.current = undefined;
			return;
		}
		if (!status.isFetchedAfterMount) return;
		intent.current = undefined;
		const view = [...offers, ...terminalOffers].find(
			(item) =>
				item.approvalId === target.approvalId && item.tenant === target.tenant,
		);
		if (!view || !isGuardNoticeCurrent(client, scope, view)) {
			document.querySelector<HTMLElement>(GUARD_HEADING_SELECTOR)?.focus();
			return;
		}
		if (view.approvalId === null) {
			if (view.proof === target.terminalProof) setTerminal(view);
		} else setSession({ view, phase: "idle", noticeScope: scope });
	}, [
		client,
		enabled,
		scope,
		offers,
		terminalOffers,
		prompts.isSuccess,
		status.isFetchedAfterMount,
	]);
	const [unsentCards, setUnsentCards] = useState<UnsentCard[]>([]);
	/** The control that opened the dialog, and whether a close is awaiting focus. */
	const opener = useRef<HTMLElement | null>(null);
	const restoreFocus = useRef(false);
	// A dialog may leave while its status query stays mounted in the shell.
	// Dismissal must retire the user's intent, not cancel that shared query.
	const verification = useRef<symbol | null>(null);
	const dialogOpen = !!session || !!terminal;
	useLayoutEffect(() => {
		// Until the modal mounts it cannot receive Escape itself. Once open,
		// leave dismissal and the working-state lock to the dialog.
		const dismiss = (event: KeyboardEvent) => {
			if (event.key === "Escape") verification.current = null;
		};
		if (!dialogOpen) document.addEventListener("keydown", dismiss, true);
		return () => {
			document.removeEventListener("keydown", dismiss, true);
			verification.current = null;
		};
	}, [dialogOpen]);
	const closeSession = useCallback(() => {
		verification.current = null;
		restoreFocus.current = true;
		setSession(null);
		setTerminal(null);
	}, []);

	// Suppress a withdrawn handoff in this render, before reconciliation can
	// return focus. A successful cache hit can still be denied by the mount
	// refetch. Once answered, losing the pending row is the expected outcome.
	const actionable =
		session?.phase === "idle" ||
		session?.phase === "failed" ||
		session?.phase === "unconfirmed";
	const lost =
		actionable &&
		session.phase !== "unconfirmed" &&
		(!enabled ||
			!prompts.isSuccess ||
			!status.isSuccess ||
			!isPendingGuardOffer(session.view, verified) ||
			!views.some(
				(view) =>
					view.approvalId === session.view.approvalId &&
					JSON.stringify(view.shareRequest) ===
						JSON.stringify(session.view.shareRequest),
			));
	const withdrawn =
		actionable &&
		session.noticeScope !== undefined &&
		(!enabled ||
			session.noticeScope !== scope ||
			!prompts.isSuccess ||
			!status.isSuccess ||
			!isPendingGuardOffer(session.view, status.data));

	/*
	 * A CARD ANOTHER SURFACE SETTLED WHILE THIS DIALOG WAS OPEN closes with
	 * "Answered on <surface>"; a NEWER prompt for the same org replaces it with
	 * "<Org> changed this request" (RFC §5.2.3, the terminal's screen_prompt_changed).
	 * Only an idle, failed or unconfirmed dialog is reconciled: while an answer is in
	 * flight or its outcome is on screen, the row leaving the list is the answer's own
	 * effect. `unconfirmed` joins them so a later successful re-read can say what became
	 * of the answer instead of leaving "could not confirm" up for good (r3 N-1).
	 */
	useEffect(() => {
		if (!actionable) return;
		if (withdrawn) {
			// A replacement must get its own Review, never this dialog's focus.
			closeSession();
			return;
		}
		if (!prompts.isSuccess || !enabled || status.isError) {
			if (session.phase !== "unconfirmed") closeSession();
			return;
		}
		if (!status.isFetchedAfterMount) return;
		if (
			lost &&
			rows.some((row) => row.approvalId === session.view.approvalId)
		) {
			closeSession();
			return;
		}
		const live = views.find((v) => v.approvalId === session.view.approvalId);
		if (
			(session.view.optional || live?.optional) &&
			!sameOptionalCard(session.view, live)
		) {
			closeSession();
			return;
		}
		if (live) {
			// The list came back and the card is still waiting: nothing was answered,
			// so the S-4 rule ("nothing changed" only when the card is still waiting)
			// now holds and the unknown outcome is no longer unknown (r3 N-1).
			if (session.phase === "unconfirmed")
				setSession({ ...session, phase: "failed" });
			return;
		}
		const next = views.find(
			(v) => !v.optional && v.tenant === session.view.tenant,
		);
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
		// Nothing names the surface: close quietly rather than word a guess.
		if (!via) {
			closeSession();
			return;
		}
		setSession({ ...session, phase: "answered_elsewhere", notice: via });
	}, [
		actionable,
		closeSession,
		withdrawn,
		lost,
		enabled,
		rows,
		views,
		prompts.isSuccess,
		session,
		status.isError,
		status.isFetchedAfterMount,
		status.data,
	]);

	/*
	 * A SIGNED CARD IS DONE WITH ONCE THE ORG SHOWS AS SHARING (the retry worked, or
	 * another surface applied it): its "not sent" row has nothing left to say.
	 * This applies ONLY to base consent. The base is already sharing when an
	 * optional signature fails to send; it cannot confirm either optional grant.
	 */
	useEffect(() => {
		const sharing = new Set(
			(status.data?.orgs ?? [])
				.filter((o) => o.state === "sharing")
				.map((o) => o.tenant),
		);
		const confirmed = (card: UnsentCard) =>
			!card.view.optional && sharing.has(card.view.tenant);
		setUnsentCards((cards) =>
			cards.some(confirmed) ? cards.filter((c) => !confirmed(c)) : cards,
		);
	}, [status.data]);

	useEffect(
		() => () => {
			// A credential change unmounts this entire subtree, including the opener.
			if (dialogOpen && radientAuthoritySnapshot(client) !== authority)
				document.querySelector<HTMLElement>(GUARD_HEADING_SELECTOR)?.focus();
		},
		[authority, client, dialogOpen],
	);

	const moveFocusAfterClose = useCallback(() => {
		if (!restoreFocus.current) return;
		restoreFocus.current = false;
		const target = opener.current?.isConnected
			? opener.current
			: document.querySelector<HTMLElement>(GUARD_HEADING_SELECTOR);
		opener.current = null;
		target?.focus();
	}, []);

	// Radix's own return-focus (onCloseFocus) can lose the race with the unmount; this
	// effect is the deterministic half and both paths are idempotent.
	useEffect(() => {
		if (!session && !terminal) moveFocusAfterClose();
	}, [session, terminal, moveFocusAfterClose]);
	const showTerminal =
		terminal &&
		isPendingGuardOffer(terminal, verified) &&
		terminalOffers.some(
			(view) =>
				view.tenant === terminal.tenant && view.proof === terminal.proof,
		);
	useEffect(() => {
		if (terminal && !showTerminal) closeSession();
	}, [terminal, showTerminal, closeSession]);

	// A fresh offer for the same workspace and choice supersedes the old signed
	// card. Retire it from state, not just the rendered list: once the replacement
	// is answered it too disappears from the poll. Neither an empty poll nor a
	// sibling choice says anything about whether a retry is still possible.
	if (prompts.isSuccess && unsentCards.length) {
		const remaining = unsentCards.filter(
			({ view }) =>
				!view.optional ||
				!views.some(
					(live) =>
						live.tenant === view.tenant &&
						live.optional === view.optional &&
						live.approvalId !== view.approvalId,
				),
		);
		if (remaining.length !== unsentCards.length) setUnsentCards(remaining);
	}

	// An unsent card whose list row came back (the host re-queued it) is one row, not two.
	const unsentOnly = unsentCards.filter(
		(card) => !views.some((v) => v.approvalId === card.view.approvalId),
	);
	if (!views.length && !terminalOffers.length && !unsentOnly.length && !session)
		return null;

	/**
	 * Re-read the host's record BEFORE wording a failure (S-4). A refused or timed-out
	 * answer says nothing about whether the host signed first, so the list and status
	 * are read again: still waiting -> "nothing changed" is true (`failed`); gone ->
	 * the reconcile effect words what happened; the re-read itself failing -> the
	 * outcome is unknown and the dialog says it could not confirm.
	 */
	const confirmAfterFailure = async (current: Session) => {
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

	/** Send one answer under the in-flight latch; `done`/`failed` run on settle. */
	const send = (
		approvalId: string,
		request: GuardPromptView["declineRequest"],
		onDone: (outcome: GuardAnswerOutcome) => void,
		onFailed: () => void,
	) => {
		answersInFlight.add(approvalId);
		// N-3: a synchronous throw from mutateAsync (not a rejected promise) would
		// otherwise leave the latch set for good and the card un-answerable.
		let pending: Promise<GuardAnswerOutcome>;
		try {
			pending = answer.mutateAsync(request);
		} catch {
			answersInFlight.delete(approvalId);
			onFailed();
			return;
		}
		pending.then(
			(outcome) => {
				answersInFlight.delete(approvalId);
				onDone(outcome);
			},
			() => {
				answersInFlight.delete(approvalId);
				onFailed();
			},
		);
	};

	const unsentOf = (
		outcome: Extract<GuardAnswerOutcome, { kind: "not_applied" }>,
	): GuardUnsent => ({
		reason: outcome.reason,
		remedy: outcome.remedy,
		retryable: outcome.retryable,
	});

	// The host retires expired approvals, but a poll can be up to one interval
	// behind. Neither an optional skip nor a retry should answer a retired card.
	const expired = (current: Session) => {
		if (!guardCardExpired(current.view.expiresAt, Date.now())) return false;
		setSession({ ...current, phase: "expired" });
		void client.invalidateQueries({ queryKey: meshApprovalKeys.approvals });
		return true;
	};

	// A superseded refetch otherwise resolves to the observer's previous
	// success. Neither that cache hit nor a different scope can verify a click.
	const verify = async (view: GuardOffer) => {
		if (!scope || verification.current) return false;
		const attempt = Symbol();
		verification.current = attempt;
		try {
			const fresh = await status.refetch({ throwOnError: true });
			return (
				verification.current === attempt &&
				fresh.isSuccess &&
				isGuardNoticeCurrent(client, scope, view, fresh.data)
			);
		} catch {
			return false;
		} finally {
			if (verification.current === attempt) verification.current = null;
		}
	};

	const settle = async (
		phase: GuardDialogPhase,
		request: GuardPromptView["declineRequest"],
	) => {
		if (!session || answersInFlight.has(session.view.approvalId)) return;
		const current = session;
		if (expired(current)) return;
		if (!scope || !isGuardNoticeCurrent(client, scope, current.view)) {
			closeSession();
			return;
		}
		// Fence both decisions across IPC, not just the previous render. Take
		// the same synchronous latch before awaiting so double clicks coalesce.
		answersInFlight.add(current.view.approvalId);
		setSession({ ...current, phase: "working" });
		let confirmed: boolean;
		try {
			confirmed = await verify(current.view);
		} finally {
			answersInFlight.delete(current.view.approvalId);
		}
		if (!confirmed || !isGuardNoticeCurrent(client, scope, current.view)) {
			closeSession();
			return;
		}
		if (expired(current)) return;
		if (current.view.optional) {
			const live = views.find((v) => v.approvalId === current.view.approvalId);
			if (
				!sameOptionalCard(current.view, live) ||
				(phase === "shared" && !prompts.isSuccess)
			) {
				closeSession();
				return;
			}
		}
		send(
			current.view.approvalId,
			request,
			(outcome) => {
				if (outcome.kind === "done") {
					setSession({ ...current, phase });
				} else if (outcome.kind === "not_applied") {
					const unsent = unsentOf(outcome);
					setUnsentCards((cards) => [
						...cards.filter(
							(c) => c.view.approvalId !== current.view.approvalId,
						),
						{ view: current.view, unsent },
					]);
					setSession({ ...current, phase: "not_applied", unsent });
				} else {
					// A 200 this build cannot read is not a grant.
					void confirmAfterFailure(current);
				}
			},
			() => void confirmAfterFailure(current),
		);
	};

	/** Re-apply a signed card: the host's own retry, which never signs again. */
	const retry = () => {
		if (
			!session ||
			radientAuthoritySnapshot(client) !== authority ||
			session.phase !== "not_applied" ||
			answersInFlight.has(session.view.approvalId)
		)
			return;
		if (session.view.optional && expired(session)) {
			setUnsentCards((cards) =>
				cards.filter((c) => c.view.approvalId !== session.view.approvalId),
			);
			return;
		}
		const request = guardApplyRequest(session.view);
		if (!request) return;
		const current = session;
		const approvalId = current.view.approvalId;
		setSession({ ...current, retrying: true });
		/*
		 * Apply a result to the dialog only while it is still the one for this card:
		 * the person can press Close during a retry, and a late result must not
		 * reopen a dialog they dismissed (security r2 S-8). The row list below is
		 * updated either way.
		 */
		const ifStillOpen = (next: Session) =>
			setSession((open) =>
				open && open.view.approvalId === approvalId ? next : open,
			);
		const setUnsent = (unsent: GuardUnsent) => {
			setUnsentCards((cards) =>
				cards.map((c) =>
					c.view.approvalId === approvalId ? { ...c, unsent } : c,
				),
			);
			ifStillOpen({ ...current, retrying: false, unsent });
		};
		// Nothing readable came back (r3 M-2): the retry may or may not have landed, so
		// the host's earlier sentence cannot be repeated as fact. Say so, keep Try again.
		const unconfirmed = () =>
			setUnsent({
				...(current.unsent ?? { reason: "", remedy: "", retryable: true }),
				unconfirmed: true,
			});
		send(
			approvalId,
			request,
			(outcome) => {
				if (outcome.kind === "done") {
					setUnsentCards((cards) =>
						cards.filter((c) => c.view.approvalId !== approvalId),
					);
					ifStillOpen({ view: current.view, phase: "shared" });
				} else if (outcome.kind === "not_applied") {
					setUnsent(unsentOf(outcome));
				} else {
					unconfirmed();
				}
			},
			unconfirmed,
		);
	};

	const open = async (view: GuardOffer, from: HTMLElement) => {
		if (dialogOpen || !scope || !isGuardNoticeCurrent(client, scope, view))
			return;
		if (!(await verify(view)) || !isGuardNoticeCurrent(client, scope, view))
			return;
		opener.current = from;
		if (view.approvalId === null) setTerminal(view);
		else setSession({ view, phase: "idle" });
	};
	const openUnsent = (view: GuardPromptView, from: HTMLElement) => {
		if (radientAuthoritySnapshot(client) !== authority) return;
		verification.current = null;
		opener.current = from;
		const unsent = unsentCards.find(
			(c) => c.view.approvalId === view.approvalId,
		);
		setSession(
			unsent && !views.some((v) => v.approvalId === view.approvalId)
				? {
						view,
						phase: "not_applied",
						unsent: unsent.unsent,
						// N-2: a retry started before this row was closed is still running;
						// Try again must say so instead of pressing into the latch silently.
						retrying: answersInFlight.has(view.approvalId),
					}
				: { view, phase: "idle" },
		);
	};

	return (
		<div className="flex flex-col gap-3" data-testid="guard-entries">
			{[...views, ...terminalOffers].map((view) => (
				<GuardPromptEntry
					key={
						view.approvalId === null
							? JSON.stringify([view.tenant, view.proof])
							: view.approvalId
					}
					view={view}
					onReview={(from) => open(view, from)}
				/>
			))}
			{unsentOnly.map((card) => (
				<GuardPromptEntry
					key={card.view.approvalId}
					view={card.view}
					summary={{
						title: card.view.optional
							? card.view.title
							: t("ui.guard.screen_title"),
						line:
							card.unsent.unconfirmed || !card.unsent.reason
								? t("ui.guard.screen_unconfirmed")
								: card.unsent.reason,
					}}
					onReview={(from) => openUnsent(card.view, from)}
				/>
			))}
			{terminal && showTerminal ? (
				<TerminalReview view={terminal} close={closeSession} />
			) : null}
			{session && !withdrawn && !lost ? (
				<GuardConsentDialog
					view={session.view}
					computer={computer}
					open
					phase={session.phase}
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
					onRetry={
						// Leave an open refusal readable, but never reapply a retired choice.
						session.phase === "not_applied" &&
						(!session.view.optional ||
							unsentCards.some(
								(c) => c.view.approvalId === session.view.approvalId,
							)) &&
						guardApplyRequest(session.view)
							? retry
							: undefined
					}
					onCloseFocus={moveFocusAfterClose}
					onShare={() => {
						const request = session.view.shareRequest;
						// No Share request means the host did not offer one: send nothing.
						if (!request) return;
						settle("shared", request);
					}}
					onDecline={() => settle("declined", session.view.declineRequest)}
					onLater={closeSession}
					onDone={closeSession}
				/>
			) : null}
		</div>
	);
};
