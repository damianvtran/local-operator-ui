/**
 * Settings → Radient account → Radient Guard → "Let agents report mistaken blocks".
 *
 * THE ONE FIRST-PARTY SURFACE FOR THIS PURPOSE. An agent may report a confirmed
 * mistaken Guard block on its own, so the member's choice here is the only consent
 * the purpose has, and everything below exists to keep that choice honest:
 *
 * - UNCHECKED, ALWAYS. The checkbox is never preselected, never restored from a
 *   previous open and never ticked by anything but the member. Ticking it sends
 *   nothing; the separate "Allow agent reports" button is the single gesture that
 *   posts `accept`, so one stray click on a checkbox cannot grant an autonomous
 *   writer. There is no per-event prompt and no nag after a decline: a member who
 *   leaves the box unticked is never asked again by this component.
 * - THE WORDS THE SERVER RECORDS ARE SHOWN, VERBATIM. The localized choice text
 *   (`ui.guard.fp_choice_body`) is the reviewed copy the member reads in their own
 *   language; the host's English `disclosure` sits beside it unmodified because the
 *   digest the host binds the grant to is over THAT text. It is drawn as plain text
 *   (no markup, `lang="en"`, `dir="ltr"`), and never translated or reflowed into
 *   something the digest does not cover.
 * - FRESH OFFER PER OPEN. The controller asks the host for a new offer every time
 *   this section mounts and keeps it in component state only; an offer id is never
 *   cached, persisted or reused after a failed accept.
 * - FAIL CLOSED. "On" is drawn only when the host's own answer says `active`. An
 *   unreadable answer claims nothing in either direction; `unavailable` is a
 *   disabled row with a generic label and NO reason (the reason could name an
 *   identity, an entitlement or an organization policy).
 * - WITHDRAW IS SEPARATE AND IMMEDIATE. "Turn off agent reports" is its own button,
 *   not a state of the checkbox, takes no confirmation (it is the safe direction)
 *   and is not gated on a fresh offer or on Pause.
 *
 * The component is presentational so Storybook and the DOM suite can drive every
 * state; `GuardOrgWorkFalsePositive` wires it to the live hooks.
 */

import { Alert, Button, Checkbox, Label } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type FC,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import {
	type GuardWorkFalsePositive,
	type GuardWorkFalsePositiveDelivery,
	type GuardWorkFalsePositiveLimitsMode,
	guardWorkFalsePositiveOffer,
} from "../../../../shared/guard-work-scope";
import { useQueryClient } from "@tanstack/react-query";
import {
	guardKeys,
	useAcceptGuardWorkFalsePositive,
	useGuardWorkFalsePositive,
	useGuardWorkFalsePositiveLimitsMode,
	useGuardWorkFalsePositiveRoutes,
	useOfferGuardWorkFalsePositive,
	useWithdrawGuardWorkFalsePositive,
} from "./guard-hooks";
import { ORG_MARK } from "./guard-org-mark";
import { OrgText } from "./guard-org-text";

/** What the controller holds from ONE fresh `/offer`; never persisted, never reused. */
export type GuardFalsePositiveOffer = {
	offerId: string;
	disclosureDigest: string;
	disclosure: string;
};

/**
 * `unavailable`: the host's own `/offer` said it cannot offer right now (paused, or no
 * selected eligible team) while the local read still says `off`. The real state stays
 * drawn; there is no retry and no reason shown.
 */
export type GuardFalsePositiveOfferPhase =
	| "idle"
	| "loading"
	| "failed"
	| "unavailable";

export type GuardWorkFalsePositiveSectionProps = {
	orgName: string;
	/** The host's current answer, or `null` when it could not be read. */
	falsePositive: GuardWorkFalsePositive | null;
	/** Whether the first read is still in flight (nothing is drawn yet). */
	loading?: boolean;
	/** The one fresh offer for this open, when the state is `off`. */
	offer?: GuardFalsePositiveOffer | null;
	offerPhase?: GuardFalsePositiveOfferPhase;
	/** Whether this host admits authority-increasing Guard mutations (`status.can_answer`). */
	canAnswer?: boolean;
	accepting?: boolean;
	acceptFailed?: boolean;
	withdrawing?: boolean;
	withdrawFailed?: boolean;
	/** Message spoken by the section's single polite live region (action results only). */
	announcement?: string;
	/** Tick the box on first render (Storybook / tests only; the product never does). */
	onAccept: () => void;
	onWithdraw: () => void;
	onRetryOffer: () => void;
	onRetryRead: () => void;
};

/** One plain sentence per host delivery status; no reasons beyond the status itself. */
function deliveryText(delivery: GuardWorkFalsePositiveDelivery): string {
	const day = delivery.day;
	switch (delivery.status) {
		case "submitted":
			return t("ui.guard.fp_delivery_submitted", { day });
		case "already_submitted":
			return t("ui.guard.fp_delivery_already", { day });
		case "pending":
			return t("ui.guard.fp_delivery_pending", { day });
		case "delivery_unknown":
			return t("ui.guard.fp_delivery_unknown", { day });
		case "refused":
			return t("ui.guard.fp_delivery_refused", { day });
		case "expired":
			return t("ui.guard.fp_delivery_expired", { day });
		case "quota":
			return t("ui.guard.fp_delivery_quota", { day });
		case "failed":
			return t("ui.guard.fp_delivery_failed", { day });
	}
}

/**
 * Statuses where the member may need to act or look again are announced assertively
 * (`alert`); progress and plain outcomes are polite (`status`).
 */
function deliveryRole(
	status: GuardWorkFalsePositiveDelivery["status"],
): "alert" | "status" {
	return status === "failed" || status === "delivery_unknown"
		? "alert"
		: "status";
}

/** A receipt id: opaque host text, shown as-is in a copy-friendly, direction-neutral run. */
const ReceiptLine: FC<{ label: string; id: string; testId: string }> = ({
	label,
	id,
	testId,
}) => (
	<p className="break-words text-ink-dim text-meta" data-testid={testId}>
		<span>{label}</span>
		{": "}
		<bdi>
			<code className="select-all break-all font-mono">{id}</code>
		</bdi>
	</p>
);

/**
 * The timing and in-flight limitation, repeated beside privacy / Pause / Stop /
 * Finish controls. A bare sentence so every site draws the identical words; callers
 * decide WHEN it applies (only while the host says the purpose may be sending).
 */
export const GuardFalsePositiveLimits: FC<{
	mode: GuardWorkFalsePositiveLimitsMode;
	testId?: string;
	className?: string;
	id?: string;
}> = ({ mode, testId = "guard-fp-limits", className, id }) => {
	useI18nLocale();
	if (mode === "none") return null;
	return (
		<p
			id={id}
			className={cn("text-ink-dim text-meta", className)}
			data-testid={testId}
			data-fp-limits={mode}
		>
			{mode === "active"
				? t("ui.guard.fp_limits")
				: t("ui.guard.fp_limits_conditional")}
		</p>
	);
};

export const GuardWorkFalsePositiveSection: FC<
	GuardWorkFalsePositiveSectionProps
> = ({
	orgName,
	falsePositive,
	loading = false,
	offer = null,
	offerPhase = "idle",
	canAnswer = true,
	accepting = false,
	acceptFailed = false,
	withdrawing = false,
	withdrawFailed = false,
	announcement = "",
	onAccept,
	onWithdraw,
	onRetryOffer,
	onRetryRead,
}) => {
	useI18nLocale();
	const idPrefix = useId();
	const checkboxId = `${idPrefix}-fp-checkbox`;
	const bodyId = `${idPrefix}-fp-body`;
	const wordingId = `${idPrefix}-fp-wording`;

	// The tick belongs to ONE offer: a different (fresh) offer id reads as unchecked,
	// so a refetch, a failed accept or a remount can never carry a consent forward.
	const [checkedFor, setCheckedFor] = useState<string | null>(null);
	const checked = offer !== null && checkedFor === offer.offerId;
	const acceptLatch = useRef(false);
	const statusRef = useRef<HTMLParagraphElement | null>(null);
	const interactedRef = useRef(false);

	const state = falsePositive?.state ?? null;

	// A consumed offer (accepted, or replaced after a failure) re-arms the latch.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-arm exactly when the offer or in-flight flag changes.
	useEffect(() => {
		if (!accepting) acceptLatch.current = false;
	}, [accepting, offer]);

	// The pressed button unmounts as the state changes; hand focus to the status line
	// instead of letting it fall to <body>.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `state` is the trigger (the unmounting button changes with it), not a value the body reads.
	useEffect(() => {
		if (!interactedRef.current || accepting || withdrawing) return;
		interactedRef.current = false;
		statusRef.current?.focus();
	}, [state, accepting, withdrawing]);

	const handleAccept = useCallback(() => {
		if (!offer || !checked || !canAnswer || accepting) return;
		if (acceptLatch.current) return;
		acceptLatch.current = true;
		interactedRef.current = true;
		onAccept();
	}, [accepting, canAnswer, checked, offer, onAccept]);

	const handleWithdraw = () => {
		if (withdrawing) return;
		interactedRef.current = true;
		onWithdraw();
	};

	if (loading) return null;

	const liveRegion = (
		<output
			aria-live="polite"
			data-testid="guard-fp-live-region"
			className="sr-only"
		>
			{announcement}
		</output>
	);

	const frame = (children: ReactNode, dataState: string) => (
		<section
			aria-label={t("ui.guard.fp_title")}
			data-testid="guard-fp-section"
			data-fp-state={dataState}
			className="flex flex-col gap-2.5 rounded-sm border border-hairline bg-surface p-3"
		>
			{liveRegion}
			{children}
		</section>
	);

	const statusLine = (text: string, tone: "muted" | "ink" = "ink") => (
		<p
			ref={statusRef}
			tabIndex={-1}
			className={cn(
				"text-body-sm outline-none",
				tone === "ink" ? "text-ink" : "text-ink-muted",
			)}
			data-testid="guard-fp-status"
		>
			{text}
		</p>
	);

	const heading = (
		<h3
			className="font-medium text-ink text-body-sm"
			data-testid="guard-fp-title"
		>
			{t("ui.guard.fp_title")}
		</h3>
	);

	/*
	 * Receipt and last-report lines. Shown wherever the host returns them: an `off`
	 * state after a withdrawal can still carry BOTH the choice receipt and the last
	 * delivery, and hiding them there would hide what was already sent.
	 */
	const receiptBlock = falsePositive ? (
		<>
			{falsePositive.receipt_id ? (
				<ReceiptLine
					label={t("ui.guard.fp_receipt_label")}
					id={falsePositive.receipt_id}
					testId="guard-fp-receipt"
				/>
			) : null}
			{delivery ? (
				<div
					role={deliveryRole(delivery.status)}
					className="flex flex-col gap-0.5"
					data-testid="guard-fp-delivery"
					data-delivery-status={delivery.status}
				>
					<p
						className={cn(
							"break-words text-body-sm",
							deliveryRole(delivery.status) === "alert"
								? "text-ink"
								: "text-ink-muted",
						)}
					>
						{deliveryText(delivery)}
					</p>
					{delivery.receipt_id ? (
						<ReceiptLine
							label={t("ui.guard.fp_report_receipt_label")}
							id={delivery.receipt_id}
							testId="guard-fp-report-receipt"
						/>
					) : null}
				</div>
			) : null}
		</>
	) : null;
	const hasReceipts = Boolean(
		falsePositive?.receipt_id || falsePositive?.delivery,
	);

	/* ---------------- Unreadable: claim nothing, offer a re-read ---------------- */
	if (falsePositive === null) {
		return frame(
			<>
				{heading}
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
					{statusLine(t("ui.guard.fp_state_unreadable"), "muted")}
					<Button
						variant="secondary"
						size="sm"
						data-testid="guard-fp-retry-read"
						onClick={onRetryRead}
					>
						{t("ui.guard.work_button_retry")}
					</Button>
				</div>
			</>,
			"unreadable",
		);
	}

	/* ---------------- Unavailable: disabled row, no reason ---------------- */
	if (falsePositive.state === "unavailable") {
		return frame(
			<div className="flex items-start gap-1.5">
				<Checkbox
					id={checkboxId}
					hitArea="comfortable"
					checked={false}
					disabled
					aria-describedby={`${bodyId}-status`}
					data-testid="guard-fp-checkbox"
				/>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words pt-1.5">
					<Label
						htmlFor={checkboxId}
						className="font-medium text-body-sm text-ink-disabled"
					>
						{t("ui.guard.fp_title")}
					</Label>
					<p
						id={`${bodyId}-status`}
						ref={statusRef}
						tabIndex={-1}
						className="text-ink-muted text-meta outline-none"
						data-testid="guard-fp-status"
					>
						{t("ui.guard.fp_state_unavailable")}
					</p>
				</div>
			</div>,
			"unavailable",
		);
	}

	/* ---------------- Active / turning off ---------------- */
	if (
		falsePositive.state === "active" ||
		falsePositive.state === "withdrawal_pending"
	) {
		const pending = falsePositive.state === "withdrawal_pending";
		return frame(
			<>
				{heading}
				<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
						{statusLine(
							pending
								? t("ui.guard.fp_state_pending")
								: t("ui.guard.fp_state_active"),
						)}
						<p
							className="text-ink-dim text-meta"
							data-testid="guard-fp-context"
						>
							<OrgText
								text={t("ui.guard.fp_context", { org: ORG_MARK })}
								org={orgName}
							/>
						</p>
					</div>
					<Button
						variant="secondary"
						size="sm"
						disabled={withdrawing}
						data-testid="guard-fp-withdraw"
						onClick={handleWithdraw}
					>
						{withdrawing
							? t("ui.guard.screen_working")
							: t("ui.guard.fp_withdraw_button")}
					</Button>
				</div>
				{falsePositive.paused ? (
					<p className="text-ink-muted text-meta" data-testid="guard-fp-paused">
						{t("ui.guard.fp_paused_note")}
					</p>
				) : null}
				{receiptBlock}
				<GuardFalsePositiveLimits mode="active" />
				{withdrawFailed ? (
					<Alert
						variant="warning"
						role="alert"
						data-testid="guard-fp-withdraw-failed"
					>
						{t("ui.guard.fp_withdraw_failed")}
					</Alert>
				) : null}
			</>,
			pending ? "withdrawal_pending" : "active",
		);
	}

	/* ---------------- Granting: unresolved, neither on nor off ---------------- */
	if (falsePositive.state === "granting" && offer === null) {
		return frame(
			<>
				{heading}
				<Alert variant="warning" role="alert" data-testid="guard-fp-granting">
					{t("ui.guard.fp_accept_failed")}
				</Alert>
				{receiptBlock}
				<GuardFalsePositiveLimits mode="conditional" />
				<div className="flex flex-wrap items-center gap-2">
					{/* Explicit recovery only: a fresh /offer on the member's press, never a loop. */}
					<Button
						variant="secondary"
						size="sm"
						disabled={offerPhase === "loading" || !canAnswer}
						data-testid="guard-fp-retry-offer"
						onClick={onRetryOffer}
					>
						{t("ui.guard.work_button_retry")}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						disabled={withdrawing}
						data-testid="guard-fp-withdraw"
						onClick={handleWithdraw}
					>
						{withdrawing
							? t("ui.guard.screen_working")
							: t("ui.guard.fp_withdraw_button")}
					</Button>
				</div>
			</>,
			"granting",
		);
	}

	/* ---------------- Off: the unchecked choice ---------------- */
	const canTick = offer !== null && canAnswer && !accepting;
	const grantingWithOffer = falsePositive.state === "granting";
	return frame(
		<>
			{grantingWithOffer ? (
				<Alert variant="warning" role="alert" data-testid="guard-fp-granting">
					{t("ui.guard.fp_accept_failed")}
				</Alert>
			) : null}
			<div className="flex items-start gap-1.5">
				<Checkbox
					id={checkboxId}
					hitArea="comfortable"
					checked={checked}
					disabled={!canTick}
					aria-describedby={`${bodyId} ${wordingId}`}
					data-testid="guard-fp-checkbox"
					onCheckedChange={(next) => {
						if (!offer) return;
						setCheckedFor(next === true ? offer.offerId : null);
					}}
				/>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words pt-1.5">
					<Label
						htmlFor={checkboxId}
						className={cn(
							"font-medium text-body-sm",
							canTick ? "cursor-pointer text-ink" : "text-ink-disabled",
						)}
					>
						{t("ui.guard.fp_title")}
					</Label>
					<p
						ref={statusRef}
						tabIndex={-1}
						className="text-ink-muted text-meta outline-none"
						data-testid="guard-fp-status"
					>
						{t("ui.guard.fp_state_off")}
					</p>
				</div>
			</div>

			<p className="text-ink-dim text-meta" data-testid="guard-fp-context">
				<OrgText
					text={t("ui.guard.fp_context", { org: ORG_MARK })}
					org={orgName}
				/>
			</p>
			<p
				id={bodyId}
				className="break-words text-body-sm text-ink-muted"
				data-testid="guard-fp-body"
			>
				<OrgText
					text={t("ui.guard.fp_choice_body", { org: ORG_MARK })}
					org={orgName}
				/>
			</p>

			{offerPhase === "loading" ? (
				<output
					className="block text-ink-dim text-meta"
					data-testid="guard-fp-offer-loading"
				>
					{t("ui.guard.fp_offer_loading")}
				</output>
			) : null}
			{falsePositive.paused ? (
				<p className="text-ink-muted text-meta" data-testid="guard-fp-paused">
					{t("ui.guard.fp_paused_note")}
				</p>
			) : null}
			{offerPhase === "unavailable" ? (
				<p
					className="text-ink-muted text-meta"
					data-testid="guard-fp-offer-unavailable"
				>
					{t("ui.guard.fp_state_unavailable")}
				</p>
			) : null}
			{offerPhase === "failed" ? (
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
					<Alert
						variant="warning"
						role="alert"
						className="min-w-0 flex-1"
						data-testid="guard-fp-offer-failed"
					>
						{t("ui.guard.fp_offer_failed")}
					</Alert>
					<Button
						variant="secondary"
						size="sm"
						data-testid="guard-fp-retry-offer"
						onClick={onRetryOffer}
					>
						{t("ui.guard.work_button_retry")}
					</Button>
				</div>
			) : null}

			{offer ? (
				<div className="flex flex-col gap-1">
					<p className="font-medium text-ink-muted text-meta">
						{t("ui.guard.fp_disclosure_heading")}
					</p>
					{/*
					 * The host's own text, byte for byte: plain text node (never markup),
					 * fixed to English and LTR because it is digest-bound and untranslated.
					 */}
					<p
						id={wordingId}
						lang="en"
						dir="ltr"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: the verbatim wording can exceed the card; keyboard users must be able to scroll it (WCAG 2.1.1).
						tabIndex={0}
						className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-hairline bg-surface-sunken px-2 py-1.5 text-ink-muted text-meta"
						data-testid="guard-fp-disclosure"
					>
						{offer.disclosure}
					</p>
				</div>
			) : null}

			{acceptFailed ? (
				<Alert
					variant="warning"
					role="alert"
					data-testid="guard-fp-accept-failed"
				>
					{t("ui.guard.fp_accept_failed")}
				</Alert>
			) : null}

			{/* An off state after a withdrawal can still carry the receipt and last delivery. */}
			{receiptBlock}
			{hasReceipts ? <GuardFalsePositiveLimits mode="conditional" /> : null}

			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="primary"
					size="sm"
					disabled={!checked || !canTick}
					data-testid="guard-fp-confirm"
					onClick={handleAccept}
				>
					{accepting
						? t("ui.guard.screen_working")
						: t("ui.guard.fp_confirm_button")}
				</Button>
			</div>
		</>,
		grantingWithOffer ? "granting" : "off",
	);
};

/* ------------------------------------------------------------------ */
/* Live controller                                                     */
/* ------------------------------------------------------------------ */

/**
 * Wires the section to the host for one SHARING org. Renders nothing unless the
 * daemon advertises `features.guard_work_false_positive >= 1` (the whole control is
 * hidden, never drawn disabled, on a host without it).
 */
export const GuardOrgWorkFalsePositive: FC<{
	tenantId: string;
	orgName: string;
	canAnswer?: boolean;
}> = ({ tenantId, orgName, canAnswer = true }) => {
	const client = useQueryClient();
	const routes = useGuardWorkFalsePositiveRoutes();
	const read = useGuardWorkFalsePositive(tenantId, { enabled: routes });
	const offerMutation = useOfferGuardWorkFalsePositive();
	const acceptMutation = useAcceptGuardWorkFalsePositive();
	const withdrawMutation = useWithdrawGuardWorkFalsePositive();

	const [offer, setOffer] = useState<GuardFalsePositiveOffer | null>(null);
	const [offerPhase, setOfferPhase] =
		useState<GuardFalsePositiveOfferPhase>("idle");
	const [acceptFailed, setAcceptFailed] = useState(false);
	const [withdrawFailed, setWithdrawFailed] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	// Set after ANY accept that did not end in the host's own `active`: the host may
	// or may not have recorded the grant, so no new offer is made (and no "off" is
	// believed) until a fresh state read has succeeded after that attempt.
	const [awaitingFresh, setAwaitingFresh] = useState(false);
	const offerSeq = useRef(0);

	// A failed read discards whatever the cache still holds: stale state, receipts and
	// delivery lines must never be drawn as if the host had just said them.
	const current = read.isError ? null : (read.data ?? null);
	const state = current?.state ?? null;
	// A paused org is never offered: the host would answer `unavailable` anyway, and
	// asking is a futile call (and, on a failure, a retry loop). The real `off` stays drawn.
	const holdsOffer = state === "off" || state === "granting";
	const offerable =
		routes &&
		state === "off" &&
		canAnswer &&
		!awaitingFresh &&
		current?.paused !== true;

	const refreshState = useCallback(async () => {
		const result = await read.refetch();
		if (!result.isError && result.data) setAwaitingFresh(false);
	}, [read.refetch]);

	/**
	 * Ask the host for a FRESH offer. Every call supersedes the previous one (a late
	 * reply from an older request is dropped), and the result is held here only.
	 */
	const fetchOffer = useCallback(async () => {
		const seq = ++offerSeq.current;
		setOffer(null);
		setOfferPhase("loading");
		try {
			const reply = await offerMutation.mutateAsync(tenantId);
			if (seq !== offerSeq.current) return;
			const usable = guardWorkFalsePositiveOffer(reply);
			if (!usable) {
				if (reply?.state === "unavailable") {
					// The host cannot offer right now (e.g. no selected eligible team) even
					// though the local read says `off`: keep the real state, show the generic
					// line, and do not retry.
					setOfferPhase("unavailable");
					return;
				}
				if (reply && reply.state !== "off" && reply.state !== "granting") {
					// Another surface (or an unresolved grant) moved the state: draw what the
					// host just said, exactly, instead of a stale form.
					client.setQueryData(guardKeys.workFalsePositive(tenantId), reply);
					setOfferPhase("idle");
					return;
				}
				setOfferPhase("failed");
				return;
			}
			if (reply && reply.state === "granting") {
				client.setQueryData(guardKeys.workFalsePositive(tenantId), reply);
			}
			setOffer(usable);
			setOfferPhase("idle");
		} catch {
			if (seq !== offerSeq.current) return;
			setOfferPhase("failed");
		}
	}, [tenantId, offerMutation.mutateAsync, client]);

	// "Opened" = this section is on screen with the purpose off. One fresh offer per
	// open; leaving `off` (or unmounting) discards whatever was held.
	useEffect(() => {
		if (!holdsOffer) {
			offerSeq.current += 1;
			setOffer(null);
			setOfferPhase("idle");
			return;
		}
		// `granting` keeps an offer it was just handed but never fetches one on its own.
		if (!offerable) return;
		void fetchOffer();
		return () => {
			offerSeq.current += 1;
		};
	}, [offerable, holdsOffer, fetchOffer]);

	const handleAccept = () => {
		if (!offer) return;
		const consumed = offer;
		setAcceptFailed(false);
		setAnnouncement("");
		// The offer stays on screen while the host decides (so the member keeps reading
		// what they accepted) and is single-use from here: every non-`active` outcome
		// replaces it with a fresh `/offer`, and `active` discards it with the form.
		void acceptMutation
			.mutateAsync({
				tenantId,
				offerId: consumed.offerId,
				disclosureDigest: consumed.disclosureDigest,
			})
			.then((reply) => {
				// Fail closed: success is claimed only on the host's own `active`.
				if (reply?.state === "active") {
					setAnnouncement(t("ui.guard.fp_accepted_announced"));
					return;
				}
				setAcceptFailed(true);
				setAwaitingFresh(true);
				void refreshState();
			})
			.catch(() => {
				setAcceptFailed(true);
				setAwaitingFresh(true);
				void refreshState();
			});
	};

	const handleWithdraw = () => {
		setWithdrawFailed(false);
		setAnnouncement("");
		void withdrawMutation
			.mutateAsync(tenantId)
			.then((reply) => {
				if (reply?.state === "off") {
					setAnnouncement(t("ui.guard.fp_withdrawn_announced"));
				} else if (reply?.state === "withdrawal_pending") {
					setAnnouncement(t("ui.guard.fp_withdraw_pending_announced"));
				} else {
					setWithdrawFailed(true);
				}
			})
			.catch(() => {
				setWithdrawFailed(true);
				void read.refetch();
			});
	};

	if (!routes) return null;

	return (
		<GuardWorkFalsePositiveSection
			orgName={orgName}
			falsePositive={current}
			loading={read.isPending && read.fetchStatus !== "idle"}
			offer={offer}
			offerPhase={awaitingFresh ? "loading" : offerPhase}
			canAnswer={canAnswer}
			accepting={acceptMutation.isPending}
			acceptFailed={acceptFailed}
			withdrawing={withdrawMutation.isPending}
			withdrawFailed={withdrawFailed}
			announcement={announcement}
			onAccept={handleAccept}
			onWithdraw={handleWithdraw}
			onRetryOffer={() => void fetchOffer()}
			onRetryRead={() => void refreshState()}
		/>
	);
};

/**
 * The limitation sentence for a surface that has an org but no hook of its own (the
 * Stop sharing confirm). Renders nothing unless the host itself says the purpose may
 * be sending for this org.
 */
export const GuardFalsePositiveLimitsFor: FC<{
	tenantId: string;
	testId?: string;
	className?: string;
}> = ({ tenantId, testId, className }) => {
	const mode = useGuardWorkFalsePositiveLimitsMode(tenantId);
	return (
		<GuardFalsePositiveLimits
			mode={mode}
			testId={testId}
			className={className}
		/>
	);
};
