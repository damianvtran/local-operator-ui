/**
 * @file radient-session-issue.tsx
 * @description
 * The callout that tells the operator their Radient sign-in is dead, with the
 * one action that starts it again.
 *
 * ## Why this is a callout and not a notice
 *
 * The composer band's other non-transient blocks (`heldNotice`,
 * `refusedNotice`, `abandonNotice`) are sentences: they report a state and the
 * remedy is something the user already knows how to do. This one carries an
 * ACTION, and an action is what the callout primitive exists for - it is the
 * same primitive the connectivity banner uses, which is the other place in this
 * app where a broken dependency is stated with its remedy beside it.
 *
 * ## Why it is silent in the two ways it can be
 *
 * `hidden` covers both "the backend says the login is fine" and "the backend
 * cannot say", because those have the same answer for this surface and only one
 * of them is a fact about the login. `unknown` is the backend's own word for a
 * verdict it could not reach, and it must never render as a nag: sending an
 * offline machine to a sign-in it does not need is the misdirection the whole
 * change exists to remove.
 *
 * ## Copy
 *
 * Every sentence about a FAILED or FINISHED operation is the backend's own
 * (`AuthOperation.message`), rendered verbatim: it is authored where the state
 * is decided, and a paraphrase here would be a second definition of the same
 * event. The sentences this file owns are the four the backend cannot write -
 * what the issue means, what the connector does once a sign-in completes, the
 * pointer for the state this surface deliberately cannot finish, and the
 * pointer for a refusal it cannot clear either - plus the `not-cleared` pair,
 * for a sign-in that completed without healing the login.
 *
 * ## No terminal advice, ever
 *
 * This surface used to end with "If signing in does not clear this, run
 * `lop login radient` in a terminal." (hard-coded English, too). It is gone on
 * the operator's rule that a desktop user is never sent to a terminal, and on
 * measurement: in the reproduced case (2026-11-06) the tunnel stayed pinned to a
 * dead credential row, which neither the in-app sign-in nor that command
 * replaced, so the line was a dead end dressed as a fallback. When a sign-in
 * started here completes and the verdict still says `login_required`, the
 * callout says that in its own `not-cleared` state: one ordered next step (sign
 * in once more), then the Radient console to check the account. Settings is
 * deliberately NOT named (design round 1, D1): its Radient panel offers the very
 * sign-in that just failed, so pointing there was a loop on another screen.
 *
 * ## One action, and where the other one goes
 *
 * The Radient sign-in is offered HERE and nowhere else in this surface: the
 * account section in Settings (PR #409) owns the account row's own copy, and
 * two sign-in buttons for one flow is how a user comes to press the one whose
 * state they cannot see. The Cancel offered while a flow is in flight is not a
 * second sign-in: it releases the single loopback port the backend's flow holds
 * (`DesktopAuth.start` refuses a concurrent one with 409).
 */

import { ORG_MARK } from "@features/guard/guard-org-mark";
import { OrgText } from "@features/guard/guard-org-text";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
} from "@shared/components/ui";
import type {
	RadientOrgMfaReason,
	RadientRefusal,
	RadientSessionIssue,
} from "@shared/hooks/use-radient-session-issue";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	RADIENT_CONSOLE_URL,
	consoleUrl,
	openConsolePage,
} from "@shared/utils/radient-account-copy";
import { ArrowUpRight } from "lucide-react";
import { type FC, type ReactNode, useEffect, useRef } from "react";
import { CHAT_MEASURE } from "../chat-measure";
import { shouldRestoreComposerFocus } from "./composer-focus";

export type RadientSessionIssueCalloutProps = {
	/** What to say, or `hidden`. */
	issue: RadientSessionIssue;
	/** Start a Radient sign-in. */
	onSignIn: () => void;
	/** Cancel the sign-in this surface started. */
	onCancel: () => void;
	/** Clear a settled refusal this surface cannot act on. */
	onDismiss: () => void;
	/**
	 * Session-scoped "Not now" handler for non-tunnel sessions (`!hasTunnel`).
	 * Omitted or ignored when a tunnel connector is configured on this machine.
	 */
	onSnooze?: () => void;
	/** Whether the composer band is in its narrow-window layout. */
	isSmallView?: boolean;
	/**
	 * Puts focus back in the composer when a control of this block unmounts under it.
	 *
	 * A PROPERTY of the parent rather than a query from here, for
	 * `ComposerStatusRow`'s reason: the textarea is `message-input.tsx`'s own ref,
	 * and reaching for it by selector from a block that component renders would be
	 * a second way to name one element. Optional so a story or a test that renders
	 * the callout alone is not forced to invent a focus target.
	 */
	onFocusComposer?: () => void;
};

/** Localized alert title for an org-MFA dead-grant reason. */
export function radientOrgMfaTitle(reason: RadientOrgMfaReason): string {
	return reason === "mfa_reauth_required"
		? t("ui.chat.radient_session.title.mfa_reauth_required")
		: t("ui.chat.radient_session.title.mfa_enrollment_required");
}

/**
 * Localized alert prose for an org-MFA dead-grant reason, isolating any
 * sanitized `orgName` in `<bdi>` via `OrgText` so untrusted admin-chosen org
 * names cannot disturb RTL/LTR sentence flow or ICU formatting.
 */
export function radientOrgMfaProse(
	reason: RadientOrgMfaReason,
	orgName: string | null,
): ReactNode {
	if (reason === "mfa_reauth_required") {
		if (orgName) {
			return (
				<OrgText
					text={t("ui.chat.radient_session.prose.mfa_reauth_required", {
						org_name: ORG_MARK,
					})}
					org={orgName}
				/>
			);
		}
		return t("ui.chat.radient_session.prose.mfa_reauth_required_generic");
	}
	if (orgName) {
		return (
			<OrgText
				text={t("ui.chat.radient_session.prose.mfa_enrollment_required", {
					org_name: ORG_MARK,
				})}
				org={orgName}
			/>
		);
	}
	return t("ui.chat.radient_session.prose.mfa_enrollment_required_generic");
}

/**
 * The issue's own sentence, per state.
 *
 * Kept as one function rather than four JSX branches so the two states that
 * differ only in tone cannot drift into saying different things about the same
 * situation.
 */
function issueProse(issue: RadientSessionIssue): ReactNode {
	switch (issue.kind) {
		case "needs-sign-in":
			if (issue.reason) {
				return radientOrgMfaProse(issue.reason, issue.orgName);
			}
			/*
			 * TWO CLAUSES THIS SENTENCE USED TO CARRY, REMOVED ON MEASUREMENT
			 * (design round 1's D3/D4, agent review round 1's MIN-3).
			 *
			 * "and remote access to this machine" promised a restoration the
			 * sign-in does not unconditionally deliver: a sign-in can leave the
			 * connector parked, which is exactly the case the `not-cleared` state
			 * exists for. "the connector restarts on its own once the sign-in
			 * completes" moved to the in-flight sentence, where it is the next
			 * thing that will happen rather than a second prediction - the state
			 * the user is deciding in now names the step the click takes.
			 *
			 * Naming the browser is what the pre-click state was missing: the
			 * consent step lives at console.radienthq.com and the click cannot
			 * remove it, so the user met the real shape of the interaction only
			 * after pressing. It is also what makes this sentence shorter at the
			 * app's narrowest window, where the block was 44% of the pane.
			 */
			return t("ui.chat.radient_session.prose.needs_sign_in");
		case "signing-in":
			/*
			 * Split by `hasTunnel`: non-tunnel users never see "connector" jargon,
			 * and both variants name the 10-minute browser callback window (raised
			 * from 5 minutes in Slice S4 so first-time MFA enrollment fits in one
			 * pass).
			 */
			return issue.hasTunnel
				? t("ui.chat.radient_session.prose.signing_in")
				: t("ui.chat.radient_session.prose.signing_in_no_tunnel");
		case "input-required":
			return t("ui.chat.radient_session.prose.input_required", {
				message: issue.message,
			});
		case "not-cleared":
			return t("ui.chat.radient_session.prose.not_cleared");
		case "settled":
			return issue.message;
		default:
			return null;
	}
}

/**
 * Where a refusal the surface cannot clear actually has to be cleared.
 *
 * Only `sign-in-active` has an answer, and it is the one the sentence beside it
 * lacks: the backend says "finish or cancel it first" about a flow this surface
 * can neither see nor release, and Settings, under Providers, is the section
 * that started it and does offer Cancel (UX round 1, N2). `no-browser-flow`
 * answers `null` deliberately - its sentence already says what is wrong,
 * nothing on this machine can change it, and a pointer with nowhere to point
 * would be the same class of invented instruction this surface exists to
 * remove.
 */
function refusalPointer(refusal: RadientRefusal | undefined): string | null {
	if (refusal === "sign-in-active") {
		/*
		 * THE POINTER NAMES THE PLACE, NOT THE VERB (UX round 2, N6).
		 *
		 * The sentence above it is the backend's own and ends "Finish or cancel it
		 * first."; this line used to answer that with the same instruction again
		 * ("Finish or cancel it in Settings, under Providers."), so the two
		 * adjacent lines read as one instruction said twice. The place is the part
		 * the backend cannot know, so it is the whole of what this sentence says.
		 */
		return t("ui.chat.radient_session.pointer.sign_in_active");
	}
	return null;
}

export const RadientSessionIssueCallout: FC<
	RadientSessionIssueCalloutProps
> = ({
	issue,
	onSignIn,
	onCancel,
	onDismiss,
	onSnooze,
	isSmallView = false,
	onFocusComposer,
}) => {
	useI18nLocale();
	const calloutRef = useRef<HTMLDivElement>(null);
	const previouslyFocused = useRef<HTMLElement | null>(null);

	/*
	 * THE BLOCK HANDS THE COMPOSER ITS FOCUS BACK, reusing the row's predicate and
	 * closing the same hazard (UX round 2, U7).
	 *
	 * Every transition this block has REPLACES the control that was pressed: the
	 * action becomes Cancel, Cancel becomes the action, Dismiss becomes the
	 * action, and a completed sign-in removes the block outright. Chromium answers
	 * a removed focused node by dropping focus to `<body>` - measured on all four
	 * - which leaves an operator working by keyboard at the top of the app again,
	 * 35 Tab stops from the control that replaced the one they pressed. The block
	 * sits ABOVE the box (`docs/composer-status-tabs.md` § 2.1), so the cheap
	 * `Shift+Tab` route only exists in one direction.
	 *
	 * The COMPOSER is the target in all four, not the block's next control, and
	 * that is a decision rather than a default:
	 *
	 * - from the box the replaced control is ONE `Shift+Tab` away in every state,
	 *   because the block is the box's immediate predecessor in DOM order;
	 * - focusing the next control would put Enter on `Cancel` the instant after
	 *   the user started a sign-in (a key repeat cancels the flow they just
	 *   asked for) and, after a dismissal, on the action that was just refused;
	 * - the composer is where their draft is, and it is this family's own idiom
	 *   (`ComposerStatusRow` returns focus the same way when its chip unmounts -
	 *   through `shouldRestoreComposerFocus` above, which is imported rather than
	 *   restated so one predicate decides this for both blocks).
	 *
	 * THE FOCUS IS RECORDED ON THE FOCUS EVENT, NOT AT RENDER TIME, and that is the
	 * one place this differs from the row. The row reads `document.activeElement`
	 * after every render, which is enough when the unmount is driven by polled data
	 * (a render happens while the chip still holds focus, then a later one removes
	 * it). This block's own press is the tighter case and has NO render in between:
	 * the user tabs onto the action, presses Enter, and the state change that
	 * removes the button IS the next commit - so a render-time read would find
	 * `previouslyFocused` still null and hand nothing back. The focus event fires
	 * before any of that (React's `onFocus` reaches it through `focusin`), so the
	 * node is recorded while it still exists.
	 *
	 * What stays the same as the row: the target is only ever a node that held
	 * focus INSIDE this block, so a press that never took focus (on macOS a mouse
	 * click focuses nothing, so the caret stays in the textarea) moves nothing, and
	 * a transition that leaves focus on another control of the block is not
	 * disturbed.
	 */
	useEffect(() => {
		const active = document.activeElement;
		const focusedInBlock =
			active instanceof HTMLElement &&
			calloutRef.current?.contains(active) === true
				? active
				: null;
		if (
			shouldRestoreComposerFocus(
				previouslyFocused.current,
				focusedInBlock !== null,
			)
		)
			onFocusComposer?.();
		previouslyFocused.current = focusedInBlock;
	});

	if (issue.kind === "hidden") return null;

	/*
	 * The band's own horizontal inset, not the alert's `p-3`.
	 *
	 * The composer band is read as one unit with the box, which is why every
	 * block in it shares the box contents' `px-4` / `px-2` step - measured on an
	 * earlier round as a 13px ragged edge between a block at `px-1` and the text
	 * it points at. A callout whose border sits on a different edge than the
	 * sentence under it reads as unrelated chrome, and this block's whole job is
	 * to be read. `cn` routes through `tailwind-merge`, so this wins over the
	 * variant's own padding rather than fighting it.
	 */
	const frame = cn(CHAT_MEASURE, isSmallView ? "px-2 py-2" : "px-4 py-2");

	const signingIn = issue.kind === "signing-in";
	/*
	 * A FAILED attempt, a browser CANCEL, and a REFUSAL are three different
	 * severities (UX round 1's N1 + Slice S4b):
	 * - a browser-side cancel (`state === "cancelled"`, e.g. `?error=access_denied`)
	 *   is an intentional user choice, so it takes calm `neutral` treatment while
	 *   keeping the retry button;
	 * - a refusal this surface cannot clear (`409`/`422`) takes `warning`;
	 * - a failed or expired attempt takes `danger`.
	 */
	const cancelled = issue.kind === "settled" && issue.cancelled === true;
	const failed = issue.kind === "settled" && issue.canRetry && !cancelled;
	const refusing = issue.kind === "settled" && !issue.canRetry;
	/*
	 * `not-cleared` keeps the sign-in: the re-read that decided it is bounded, so
	 * a heal slower than it is cleared by trying again, and the retry costs the
	 * user nothing the console link would not.
	 */
	const notCleared = issue.kind === "not-cleared";
	const actionable =
		issue.kind === "needs-sign-in" || failed || cancelled || notCleared;
	/*
	 * The console page the backend names (`tunnel_remedy.url`), through the same
	 * scheme guard every console button uses - the URL arrives in a payload the
	 * renderer does not author, and the shell hands it to the OS.
	 */
	const consoleTarget = notCleared
		? consoleUrl(issue.remedy?.url, RADIENT_CONSOLE_URL)
		: null;
	const cancellable = signingIn || issue.kind === "input-required";
	const pointer =
		issue.kind === "settled" ? refusalPointer(issue.refusal) : null;
	/*
	 * Non-tunnel users (`!hasTunnel`) can dismiss the composer callout for the
	 * rest of this session via "Not now" (returning focus to the composer while
	 * keeping Settings -> Providers reachable). Tunnel-configured machines keep
	 * the standing reminder with no "Not now" escape hatch.
	 */
	const canSnooze =
		onSnooze !== undefined &&
		((issue.kind === "needs-sign-in" && !issue.hasTunnel) ||
			(issue.kind === "not-cleared" && !issue.hasTunnel) ||
			(issue.kind === "settled" &&
				issue.canRetry &&
				issue.hasTunnel === false));
	/*
	 * THE ROW IS RENDERED ONLY WHEN IT HAS SOMETHING IN IT (agent review round
	 * 1's NIT-2). It used to render unconditionally with `min-h-6`, so the one
	 * state that offers no control at all - a refusal this surface cannot clear,
	 * before it had a dismissal - reserved 24px under the sentence for nothing.
	 */
	// `consoleTarget` is set only in `not-cleared`, which `actionable` already
	// covers - there is no console-only state (agent review round 1, n-1).
	const hasActions = actionable || cancellable || refusing || canSnooze;
	const issueReason =
		issue.kind === "needs-sign-in" || issue.kind === "not-cleared"
			? (issue.reason ?? undefined)
			: undefined;

	return (
		<Alert
			ref={calloutRef}
			onFocus={(event) => {
				/*
				 * The record the effect above reads. `onFocus` is React's `focusin`, so
				 * it bubbles: any control in this block lands here, including the ones
				 * that mount after this handler was attached.
				 */
				previouslyFocused.current = event.target as HTMLElement;
			}}
			variant={
				signingIn
					? "info"
					: cancelled
						? "neutral"
						: failed
							? "danger"
							: "warning"
			}
			/*
			 * The kind as an attribute, in the shape this repository's other
			 * surfaces use (`data-lo-composer-band`), so a driver scene can read
			 * which state is on screen without matching prose. The copy is not a
			 * contract a scene should key on.
			 */
			data-lo-radient-issue={issue.kind}
			data-lo-radient-reason={issueReason}
			/*
			 * `not-cleared` is the one state this block enters AS THE RESULT of the
			 * user's own action (their sign-in finished), so it is announced - `Alert`
			 * sets no role by design and asks such callers to pass one (design round
			 * 1, D3). `status`, polite, not `alert`: it reports an outcome, it is not
			 * an interruption. Every other kind stays silent, as before.
			 */
			role={notCleared ? "status" : undefined}
			className={frame}
			icon={signingIn ? <Spinner size="sm" /> : undefined}
		>
			{issue.kind === "needs-sign-in" && (
				<AlertTitle>
					{issue.reason
						? radientOrgMfaTitle(issue.reason)
						: t("ui.chat.radient_session.title.needs_sign_in")}
				</AlertTitle>
			)}
			{signingIn && (
				<AlertTitle>{t("ui.chat.radient_session.title.signing_in")}</AlertTitle>
			)}
			{issue.kind === "input-required" && (
				<AlertTitle>
					{t("ui.chat.radient_session.title.input_required")}
				</AlertTitle>
			)}
			{notCleared && (
				<AlertTitle>
					{t("ui.chat.radient_session.title.not_cleared")}
				</AlertTitle>
			)}
			<AlertDescription className="break-words [overflow-wrap:anywhere]">
				{issueProse(issue)}
			</AlertDescription>
			{pointer ? (
				<AlertDescription
					className={cn("break-words [overflow-wrap:anywhere] text-ink-muted")}
				>
					{pointer}
				</AlertDescription>
			) : null}
			{hasActions ? (
				<div className={cn("flex min-h-6 flex-wrap items-center gap-3")}>
					{actionable && (
						<Button
							type="button"
							variant="link"
							size="sm"
							// `underline` at rest, matching the composer alert's own actions:
							// `link` underlines only on hover and active, so without this the
							// affordance is carried by colour alone, which is not one.
							className={cn("cursor-pointer text-body-sm underline")}
							onClick={onSignIn}
						>
							{/*
							 * "Sign in again" after a sign-in that did not take (design round 1,
							 * D2): the first attempt's label, repeated, reads as "do the same
							 * thing and expect a different result". The providers panel's key
							 * is reused - the same action, the same words, already translated.
							 */}
							{notCleared
								? t("ui.providers.provider_detail.sign_in_again")
								: t("ui.chat.radient_session.action.sign_in")}
						</Button>
					)}
					{consoleTarget !== null && (
						<Button
							type="button"
							variant="link"
							size="sm"
							className={cn("cursor-pointer text-body-sm underline")}
							onClick={() => openConsolePage(consoleTarget)}
						>
							{t("ui.chat.radient_session.action.open_console")}
							{/*
							 * The "leaves the app" glyph in a compact register, as
							 * `wake-conversation-row.tsx` uses it (design round 1, D5): this
							 * opens the system browser. Hidden from assistive tech - the
							 * label already names the destination.
							 */}
							<ArrowUpRight aria-hidden={true} />
						</Button>
					)}
					{cancellable && (
						<Button
							type="button"
							variant="link"
							size="sm"
							className={cn("cursor-pointer text-body-sm underline")}
							onClick={onCancel}
						>
							{t("ui.common.actions.cancel")}
						</Button>
					)}
					{canSnooze && (
						<Button
							type="button"
							variant="linkQuiet"
							size="sm"
							className={cn("cursor-pointer text-body-sm underline")}
							onClick={() => {
								previouslyFocused.current = null;
								onSnooze();
								onFocusComposer?.();
							}}
						>
							{t("ui.chat.radient_session.action.not_now")}
						</Button>
					)}
					{refusing && (
						/*
						 * The exit that is not "press again" (agent review round 1, M-1).
						 * A refusal keeps no retry because pressing cannot change it, and
						 * nothing else cleared the phase - so this state was a standing
						 * sentence with no control at all, reachable from Settings, which
						 * starts the same flow. Dismissing drops the operation's memory and
						 * leaves what the backend says about the login, which is where the
						 * operator's next move belongs.
						 */
						<Button
							type="button"
							variant="link"
							size="sm"
							className={cn("cursor-pointer text-body-sm underline")}
							onClick={onDismiss}
						>
							{t("ui.common.actions.dismiss")}
						</Button>
					)}
				</div>
			) : null}
		</Alert>
	);
};
