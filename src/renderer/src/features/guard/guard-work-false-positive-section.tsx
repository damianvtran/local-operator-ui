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
import { useObservedRadientAuthority } from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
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
	const checkboxId = useId();
	const bodyId = useId();
	const wordingId = useId();

	// The tick belongs to ONE offer: a different (fresh) offer id reads as unchecked,
	// so a refetch, a failed accept or a remount can never carry a consent forward.
	const [checkedFor, setCheckedFor] = useState<GuardFalsePositiveOffer | null>(
		null,
	);
	const checked = offer !== null && checkedFor === offer;
	const canTick = Boolean(
		offer && canAnswer && !falsePositive?.paused && !accepting && !withdrawing,
	);
	const acceptLatch = useRef(false);
	const statusRef = useRef<HTMLElement | null>(null);
	const setStatusEl = useCallback((el: HTMLElement | null) => {
		statusRef.current = el;
	}, []);
	const interactedRef = useRef(false);

	const state = falsePositive?.state ?? null;
	const hasOffer = offer !== null;

	// A consumed offer (accepted, or replaced after a failure) re-arms the latch.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-arm exactly when the offer or in-flight flag changes.
	useEffect(() => {
		if (!accepting) acceptLatch.current = false;
	}, [accepting, offer]);

	// The pressed button unmounts as the state changes; hand focus to the status/alert
	// element instead of letting it fall to <body>. While `accepting` is in flight,
	// focus the neutral working line immediately and keep the interaction armed so
	// focus moves again to the settled state once the fresh read lands.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `state` and `hasOffer` are triggers (the unmounting button changes with them), not values the body reads.
	useEffect(() => {
		if (!interactedRef.current || withdrawing || offerPhase === "loading")
			return;
		if (accepting) {
			statusRef.current?.focus();
			return;
		}
		interactedRef.current = false;
		statusRef.current?.focus();
	}, [state, hasOffer, accepting, withdrawing, offerPhase]);

	const handleAccept = useCallback(() => {
		if (!checked || !canTick) return;
		if (acceptLatch.current) return;
		acceptLatch.current = true;
		setCheckedFor(null);
		interactedRef.current = true;
		onAccept();
	}, [canTick, checked, onAccept]);

	const handleWithdraw = () => {
		if (withdrawing) return;
		interactedRef.current = true;
		onWithdraw();
	};

	const handleRetryOffer = () => {
		if (offerPhase === "loading") return;
		interactedRef.current = true;
		onRetryOffer();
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
			{!accepting &&
			(state === "active" ||
				state === "withdrawal_pending" ||
				state === "granting") &&
			withdrawFailed ? (
				<Alert
					variant="warning"
					role="alert"
					data-testid="guard-fp-withdraw-failed"
				>
					{t("ui.guard.fp_withdraw_failed")}
				</Alert>
			) : null}
		</section>
	);

	const statusLine = (text: string, tone: "muted" | "ink" = "ink") => (
		<p
			ref={setStatusEl}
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
	const delivery = falsePositive?.delivery;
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

	/* ---------------- Accepting: neutral working state until fresh read settles ---------------- */
	if (accepting) {
		return frame(
			<>
				{heading}
				<output
					ref={setStatusEl}
					aria-live="polite"
					tabIndex={-1}
					className="block text-body-sm text-ink-muted outline-none"
					data-testid="guard-fp-status"
				>
					{t("ui.guard.screen_working")}
				</output>
				{receiptBlock}
			</>,
			"accepting",
		);
	}

	const withdrawButton = (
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
						ref={setStatusEl}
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
					<div className="flex min-w-48 flex-1 flex-col gap-0.5 break-words">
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
					{withdrawButton}
				</div>
				{falsePositive.paused ? (
					<p className="text-ink-muted text-meta" data-testid="guard-fp-paused">
						{t("ui.guard.fp_paused_note")}
					</p>
				) : null}
				{receiptBlock}
				<GuardFalsePositiveLimits mode="active" />
			</>,
			pending ? "withdrawal_pending" : "active",
		);
	}

	/* ---------------- Granting: unresolved, neither on nor off ---------------- */
	if (falsePositive.state === "granting" && offer === null) {
		return frame(
			<>
				{heading}
				<Alert
					ref={setStatusEl}
					tabIndex={-1}
					variant="warning"
					role="alert"
					className="outline-none"
					data-testid="guard-fp-granting"
				>
					{t("ui.guard.fp_accept_failed")}
				</Alert>
				{falsePositive.paused ? (
					<p className="text-ink-muted text-meta" data-testid="guard-fp-paused">
						{t("ui.guard.fp_paused_note")}
					</p>
				) : null}
				{offerPhase === "loading" ? (
					<output
						aria-live="polite"
						className="block text-ink-dim text-meta"
						data-testid="guard-fp-offer-loading"
					>
						{t("ui.guard.fp_offer_loading")}
					</output>
				) : null}
				{offerPhase === "unavailable" ? (
					<output
						aria-live="polite"
						className="block text-ink-muted text-meta"
						data-testid="guard-fp-offer-unavailable"
					>
						{t("ui.guard.fp_state_unavailable")}
					</output>
				) : null}
				{offerPhase === "failed" ? (
					<Alert
						variant="warning"
						role="alert"
						data-testid="guard-fp-offer-failed"
					>
						{t("ui.guard.fp_offer_failed")}
					</Alert>
				) : null}
				{receiptBlock}
				<GuardFalsePositiveLimits mode="conditional" />
				<div className="flex flex-wrap items-center gap-2">
					{/* Explicit recovery only: a fresh /offer on the member's press, never a loop. */}
					<Button
						variant="secondary"
						size="sm"
						disabled={
							offerPhase === "loading" ||
							!canAnswer ||
							falsePositive.paused ||
							withdrawing
						}
						data-testid="guard-fp-retry-offer"
						onClick={handleRetryOffer}
					>
						{offerPhase === "loading"
							? t("ui.guard.screen_working")
							: t("ui.guard.work_button_retry")}
					</Button>
					{withdrawButton}
				</div>
			</>,
			"granting",
		);
	}

	/* ---------------- Off: the unchecked choice ---------------- */

	const grantingWithOffer = falsePositive.state === "granting";
	return frame(
		<>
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
						setCheckedFor(next === true ? offer : null);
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
						ref={setStatusEl}
						tabIndex={-1}
						className="text-ink-muted text-meta outline-none"
						role={grantingWithOffer ? "alert" : undefined}
						data-testid="guard-fp-status"
					>
						{grantingWithOffer
							? t("ui.guard.fp_accept_failed")
							: t("ui.guard.fp_state_off")}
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
					aria-live="polite"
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
				<output
					aria-live="polite"
					className="block text-ink-muted text-meta"
					data-testid="guard-fp-offer-unavailable"
				>
					{t("ui.guard.fp_state_unavailable")}
				</output>
			) : null}
			{offerPhase === "failed" ? (
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
					<Alert
						variant="warning"
						role="alert"
						className="min-w-48 flex-1"
						data-testid="guard-fp-offer-failed"
					>
						{t("ui.guard.fp_offer_failed")}
					</Alert>
					<Button
						variant="secondary"
						size="sm"
						data-testid="guard-fp-retry-offer"
						onClick={handleRetryOffer}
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

			{acceptFailed && !grantingWithOffer ? (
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
			{hasReceipts || grantingWithOffer ? (
				<GuardFalsePositiveLimits mode="conditional" />
			) : null}

			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="primary"
					size="sm"
					disabled={!checked || !canTick}
					data-testid="guard-fp-confirm"
					onClick={handleAccept}
				>
					{t("ui.guard.fp_confirm_button")}
				</Button>
				{grantingWithOffer ? withdrawButton : null}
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
type ChoiceProps = {
	tenantId: string;
	orgName: string;
	accountId?: string;
	policyGen?: number;
	workPaused?: boolean;
	canAnswer?: boolean;
};

// Unmount the local gesture (including any pending offer) on identity,
// capability, or selection changes, even when the next member belongs to the
// same org. Gating `routes` here also guarantees `MemberChoice` mounts fresh
// once capabilities settle so `refetchOnMount: "always"` fires even against a
// parent-warmed cache.
export const GuardOrgWorkFalsePositive: FC<ChoiceProps> = (props) => {
	const routes = useGuardWorkFalsePositiveRoutes();
	const observedAccountId = useObservedRadientAuthority().accountId;
	const accountId = props.accountId || observedAccountId || "";
	if (!routes) return null;
	return (
		<MemberChoice
			key={JSON.stringify([accountId, props.tenantId, props.policyGen])}
			{...props}
			accountId={accountId}
		/>
	);
};

const MemberChoice: FC<ChoiceProps> = ({
	tenantId,
	orgName,
	accountId = "",
	canAnswer = true,
	workPaused = false,
}) => {
	const client = useQueryClient();
	const read = useGuardWorkFalsePositive(tenantId, {
		enabled: true,
		accountId,
	});
	const offerMutation = useOfferGuardWorkFalsePositive();
	const acceptMutation = useAcceptGuardWorkFalsePositive(accountId);
	const withdrawMutation = useWithdrawGuardWorkFalsePositive(accountId);

	const [offer, setOffer] = useState<
		(GuardFalsePositiveOffer & { state: "off" | "granting" }) | null
	>(null);
	const [offerPhase, setOfferPhase] =
		useState<GuardFalsePositiveOfferPhase>("idle");
	const [acceptFailed, setAcceptFailed] = useState(false);
	const [withdrawFailed, setWithdrawFailed] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const [awaitingFresh, setAwaitingFresh] = useState(false);
	const offerSeq = useRef(0);
	const acceptingRef = useRef(false);
	const withdrawingRef = useRef(false);
	const usedOffers = useRef(new Set<string>());
	const current =
		read.isError || !read.isFetchedAfterMount ? null : (read.data ?? null);
	const state = current?.state;
	const mayOffer =
		canAnswer &&
		!workPaused &&
		!current?.paused &&
		!awaitingFresh &&
		!withdrawMutation.isPending &&
		(state === "off" || state === "granting");
	const visibleOffer = mayOffer && offer?.state === state ? offer : null;

	// Clear stale opposite-direction failure banners once the host confirms the
	// reconciled state (e.g., via refetch, Recovery retry, or background poll).
	useEffect(() => {
		if (state === "active") setAcceptFailed(false);
		if (state === "off") setWithdrawFailed(false);
	}, [state]);

	// Only an explicit Retry may reconcile an unresolved grant. A local GET is
	// authoritative for the existing choice; /offer can still be unavailable
	// (e.g. no eligible teams) without erasing the choice or its receipts.
	const fetchOffer = useCallback(async () => {
		if (!mayOffer || (state !== "off" && state !== "granting")) return;
		const seq = ++offerSeq.current;
		setOffer(null);
		setOfferPhase("loading");
		try {
			const reply = await offerMutation.mutateAsync(tenantId);
			if (seq !== offerSeq.current) return;
			if (reply?.state === "unavailable") {
				setOfferPhase("unavailable");
				return;
			}
			if (reply && (reply.state !== state || reply.paused)) {
				// Do not cache the grant material. A state change starts a new
				// ceremony rather than carrying the previous tick across it.
				client.setQueryData(guardKeys.workChoice(tenantId, accountId), {
					...reply,
					offer_id: null,
					disclosure_digest: null,
					disclosure: null,
				});
				if (reply.state === "active") {
					setAcceptFailed(false);
					setAnnouncement(t("ui.guard.fp_accepted_announced"));
				}
				setOfferPhase("idle");
				return;
			}
			const usable = guardWorkFalsePositiveOffer(reply);
			if (!usable || usedOffers.current.has(usable.offerId)) {
				setOfferPhase("failed");
				return;
			}
			usedOffers.current.add(usable.offerId);
			setOffer({ ...usable, state });
			setOfferPhase("idle");
		} catch {
			if (seq === offerSeq.current) setOfferPhase("failed");
		}
	}, [tenantId, accountId, state, mayOffer, offerMutation.mutateAsync, client]);

	useEffect(() => {
		setOffer(null);
		setOfferPhase("idle");
		if (mayOffer && state === "off") void fetchOffer();
		return () => {
			// Includes a late explicit granting retry, not just automatic opens.
			offerSeq.current += 1;
		};
	}, [mayOffer, state, fetchOffer]);

	const handleAccept = async () => {
		if (!visibleOffer || acceptingRef.current) return;
		acceptingRef.current = true;
		offerSeq.current += 1;
		setOffer(null);
		setAwaitingFresh(true);
		setAcceptFailed(false);
		setWithdrawFailed(false);
		setAnnouncement("");
		try {
			const reply = await acceptMutation.mutateAsync({
				tenantId,
				offerId: visibleOffer.offerId,
				disclosureDigest: visibleOffer.disclosureDigest,
			});
			if (reply?.state !== "active") setAcceptFailed(true);
		} catch {
			setAcceptFailed(true);
		} finally {
			// A lost response is not a refusal. Stay in the neutral working state
			// until the fresh GET settles; a failed read renders the unreadable row.
			const fresh = await read.refetch();
			if (!fresh.isError && fresh.data?.state === "active") {
				setAcceptFailed(false);
				setAnnouncement(t("ui.guard.fp_accepted_announced"));
			}
			setAwaitingFresh(false);
			acceptingRef.current = false;
		}
	};

	const handleWithdraw = () => {
		if (withdrawingRef.current) return;
		withdrawingRef.current = true;
		offerSeq.current += 1;
		setOffer(null);
		setAcceptFailed(false);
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
			})
			.finally(() => {
				withdrawingRef.current = false;
			});
	};

	return (
		<GuardWorkFalsePositiveSection
			orgName={orgName}
			falsePositive={current}
			loading={
				read.fetchStatus !== "idle" &&
				(read.isPending || !read.isFetchedAfterMount)
			}
			offer={visibleOffer}
			offerPhase={offerPhase}
			canAnswer={mayOffer}
			accepting={awaitingFresh || acceptMutation.isPending}
			acceptFailed={acceptFailed}
			withdrawing={withdrawMutation.isPending}
			withdrawFailed={withdrawFailed}
			announcement={current ? announcement : ""}
			onAccept={handleAccept}
			onWithdraw={handleWithdraw}
			onRetryOffer={() => void fetchOffer()}
			onRetryRead={() => void read.refetch()}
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
	accountId?: string;
	testId?: string;
	className?: string;
}> = ({ tenantId, accountId, testId, className }) => {
	const mode = useGuardWorkFalsePositiveLimitsMode(tenantId, { accountId });
	return (
		<GuardFalsePositiveLimits
			mode={mode}
			testId={testId}
			className={className}
		/>
	);
};
