import {
	BackendStartupPanel,
	startupPanelPhase,
} from "@shared/components/common/backend-startup-panel";
import { NOTICE_BAND } from "@shared/components/common/notice-band";
import { Alert, Button } from "@shared/components/ui";
import { useConnectivityStatus } from "@shared/hooks/use-connectivity-status";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type OfflineConfirmation,
	noOfflineConfirmation,
	observeConnectivityReading,
} from "@shared/utils/offline-confirmation";
import { Loader2, X } from "lucide-react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ChatStatusDisplay } from "../chat-status";
import { chatStatusDisplay, chatStatusKey } from "../chat-status";
import { setChatStatusStripPresent } from "../chat-status-presence";

/**
 * THE CHAT PANE'S ONE CONNECTION SURFACE (chat redesign §F2, design round 1 D3).
 *
 * It replaces the two bands that used to mount in the shell root - a connectivity
 * band and a compatibility band stacked ABOVE the window, over the sidebar rail
 * and under the traffic lights, each stating its own version of a lost daemon.
 * §F2's contract, and what each part of this file is for:
 *
 * - INSIDE the conversation pane and under the top row, so it can never span the
 *   sidebar or sit above the window controls;
 * - ONE message per root cause, chosen by `chat-status.ts` (the table is a module
 *   so it can be tested without rendering this);
 * - ONE Retry, the same word everywhere, calling the app's existing
 *   `window.api.backend.reconnect()` - the same IPC both bands' Retry already
 *   called - and reporting its outcome IN the strip rather than silently doing
 *   nothing, which was U7's report ("clicked Retry, nothing changed, no spinner");
 * - dismissible to a 24px pill that re-expands, keyed on the state the reader
 *   dismissed so a new root cause is never muted by an old press;
 * - ONE live region: `role=alert` for the two states that interrupt a send,
 *   `role=status` for the two that leave a working app.
 *
 * ONE BAND GRAMMAR, SHARED WITH THE COMPATIBILITY BANNER (design note § 3). Both
 * surfaces draw `Alert` wearing `NOTICE_BAND`, so a stack of the two reads as one
 * family rather than two systems: same inset rounded band, same 24px gutter, same
 * 14px mark, and at most one `primary` remedy per band. Severity is then carried
 * by hue, glyph and copy ONLY - never by a different shape - and each severity
 * has exactly one glyph, the `Alert` system's own (danger `CircleAlert`, warning
 * `TriangleAlert`; the old `AlertTriangle`-for-danger / `WifiOff`-for-everything
 * vocabulary drew the operator's red band and amber band with the same triangle).
 *
 * PRESENTATION IS SPLIT FROM THE READINGS, for one reason and it is the same
 * reason the two bands this replaces were stories: four of the states this
 * surface exists for (unreachable, a refused credential, a degraded server, a
 * dismissed strip) are conditions of a running daemon, so a frame cannot arrange
 * them through the hook. `ChatStatusStripView` takes them as props, which makes
 * each state a Storybook story the rig can photograph (§N).
 */

export type ChatStatusStripViewProps = {
	display: ChatStatusDisplay | null;
	dismissedKey: string | null;
	onDismiss: (key: string) => void;
	onShow: () => void;
	retrying?: boolean;
	outcome?: string | null;
	onRetry?: () => void;
};

export const ChatStatusStripView = ({
	display,
	dismissedKey,
	onDismiss,
	onShow,
	retrying = false,
	outcome = null,
	onRetry,
}: ChatStatusStripViewProps) => {
	useI18nLocale();
	const key = chatStatusKey(display);
	const collapsed =
		display !== null &&
		key !== null &&
		dismissedKey === key &&
		display.kind !== "updating";

	/*
	 * The strip is the pane's own live region, so Escape while it holds focus
	 * dismisses it - §F2's ladder puts the strip below menus and the question card -
	 * and this listener is scoped to the strip's own subtree rather than to the
	 * window, so it can never take Escape from a running turn.
	 */
	const onKeyDown = useCallback(
		(event: React.KeyboardEvent) => {
			// `updating` has no dismissal: it stays until the update genuinely completes.
			if (event.key !== "Escape" || !key || display?.kind === "updating")
				return;
			event.stopPropagation();
			onDismiss(key);
		},
		[key, onDismiss, display?.kind],
	);

	if (!display) return null;

	if (collapsed) {
		return (
			<div className={cn("flex items-center px-6 py-1")} data-lo-status-pill="">
				<button
					type="button"
					onClick={onShow}
					className={cn(
						// Keep a readable ground even over a full-strength image.
						"flex h-6 items-center gap-1.5 rounded-sm bg-canvas px-2",
						"text-meta text-ink-muted hover:text-ink",
						"focus-visible:outline-2 focus-visible:outline-accent",
					)}
					/*
					 * THE PILL ANNOUNCES WHAT THE STRIP WAS SAYING, NOT THE PRE-RETRY HALF OF IT
					 * (UX round 1's U12). The name carried `display.title` alone, so a reader who
					 * dismissed a strip whose second line was Retry's own outcome heard a sentence
					 * that had been superseded on screen by the press before it was dismissed -
					 * the outcome is the NEWEST fact about the same root cause, and it is the half
					 * that answers "did that button do anything". Both lines are in the name now,
					 * in the order the strip draws them, so collapsing cannot lose one.
					 */
					aria-label={t("ui.chat.status.pill_aria", {
						title: display.title,
						hasOutcome: outcome ? "yes" : "no",
						outcome: outcome ?? "",
					})}
				>
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 rounded-full",
							display.dot === "danger"
								? "bg-danger"
								: display.dot === "info"
									? "bg-info"
									: "bg-warning",
						)}
					/>
					{display.kind === "internet-offline"
						? t("ui.chat.page_chrome.status_strip.offline")
						: t("ui.chat.page_chrome.status_strip.connection")}
				</button>
			</div>
		);
	}

	return (
		/*
		 * `px-6` puts the strip on the column's own gutter rather than on the pane's
		 * edge: it is a block of the conversation, and the conversation's measure
		 * starts 24px in. `py-1` is the 4px tier - the strip is a line of text with an
		 * action, not a card, and the two-line case (message plus Retry's outcome) is
		 * what the second line is for.
		 *
		 * THE BAND IS `Alert` WEARING `NOTICE_BAND` (design note § 3): the same
		 * primitive, gutter, radius, padding and 14px mark the compatibility banner
		 * draws, so the two bands of one incident differ by hue and glyph only. The
		 * variant is the display's own wash (the model field keeps its name - the
		 * data pins on `.wash` stay), and the strip's ONE live region role rides the
		 * same root rather than a child.
		 */
		<div
			className={cn("shrink-0 px-6 py-1")}
			data-lo-status-strip=""
			onKeyDown={onKeyDown}
		>
			<Alert
				variant={
					display.wash === "danger-wash"
						? "danger"
						: display.wash === "info-wash"
							? "info"
							: "warning"
				}
				className={NOTICE_BAND}
				role={display.role}
			>
				<div className="flex w-full min-w-0 items-center gap-2">
					<span className="min-w-0 flex-1 text-body-sm text-ink">
						{display.title}
						{display.detail ? (
							<span className="block text-meta text-ink-muted">
								{display.detail}
							</span>
						) : null}
						{outcome && !retrying ? (
							<span className="block text-meta text-ink-muted">{outcome}</span>
						) : null}
					</span>
					{display.busy ? (
						/*
						 * Progress, not an action: the condition clears by itself. The
						 * spinner sits in an `h-7` slot - the 28px of the `size="sm"`
						 * Button every other row carries - so the band keeps the same
						 * 46px height when the strip moves between this row and a failure
						 * row (design round 1, D1: it measured 37.5px, an 8.5px jump).
						 */
						<span
							data-lo-status-busy-slot=""
							className="flex h-7 shrink-0 items-center"
						>
							<Loader2
								aria-hidden="true"
								data-lo-status-busy=""
								className="size-4 animate-spin text-info"
							/>
						</span>
					) : null}
					{display.action === "retry" && (
						<span className="flex shrink-0 items-center gap-2">
							<Button
								variant="primary"
								size="sm"
								type="button"
								onClick={onRetry}
								disabled={retrying}
							>
								{retrying ? (
									<Loader2 aria-hidden="true" className="animate-spin" />
								) : null}
								{retrying
									? t("ui.chat.page_chrome.status_strip.retrying")
									: (display.actionLabel ??
										t("ui.chat.page_chrome.status_strip.retry"))}
							</Button>
							<button
								type="button"
								onClick={() => key && onDismiss(key)}
								className={cn(
									"flex size-6 items-center justify-center rounded-sm",
									"text-ink-muted hover:text-ink",
									"focus-visible:outline-2 focus-visible:outline-accent",
								)}
								aria-label={t("ui.chat.status_strip.dismiss")}
							>
								<X aria-hidden="true" className="size-3.5" />
							</button>
						</span>
					)}
				</div>
			</Alert>
		</div>
	);
};

/**
 * The container: the app's readings in, the presentation out.
 *
 * It owns the three things that need the running app - the connectivity hook, the
 * confirmation of an offline reading, and the Retry that calls the app's own
 * reconnect IPC - and nothing about how the strip looks.
 */
export const ChatStatusStrip = () => {
	/*
	 * The sentences in `display` resolve through `t()` inside the memo below, so
	 * the locale is a DEPENDENCY of that memo and not only a re-render trigger:
	 * without it a language switch would leave the old sentence on screen until
	 * the connection changed.
	 */
	const locale = useI18nLocale();
	const { connectivityIssue, serverSnapshot, refetchServerStatus } =
		useConnectivityStatus();

	/*
	 * The internet reading is CONFIRMED before it paints, through the app's own
	 * debounce helper. A single `navigator.onLine === false` sample is a routine
	 * event on a laptop that just woke up, and a strip that appears and vanishes
	 * with it is noise; `observeConnectivityReading` is the rule the old banner
	 * used, so the new surface cannot be more trigger-happy than the one it
	 * replaces.
	 */
	const [internetOffline, setInternetOffline] = useState(false);
	const confirmationRef = useRef<OfflineConfirmation>(noOfflineConfirmation());

	useEffect(() => {
		const advance = () =>
			setInternetOffline(
				observeConnectivityReading(confirmationRef.current, {
					isOnline: navigator.onLine,
					at: Date.now(),
				}).report,
			);
		advance();
		window.addEventListener("offline", advance);
		window.addEventListener("online", advance);
		return () => {
			window.removeEventListener("offline", advance);
			window.removeEventListener("online", advance);
		};
	}, []);

	/*
	 * The hook types the reading as a plain string; the vocabulary is
	 * `backend-status.ts`'s two causes, so it is narrowed HERE rather than at every
	 * read, and an unrecognised value draws nothing rather than being coerced into
	 * one of the two.
	 */
	const cause =
		connectivityIssue === "server_offline" ||
		connectivityIssue === "internet_offline"
			? connectivityIssue
			: null;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `locale` IS read - by `t()` inside the builder, which the linter cannot follow. Without it a language switch leaves the old sentence on screen until the connection changes.
	const display = useMemo(
		() =>
			chatStatusDisplay({
				connectivityIssue: cause,
				server: serverSnapshot,
				internetOffline,
			}),
		[cause, serverSnapshot, internetOffline, locale],
	);

	/*
	 * THE STRIP ANNOUNCES ITS OWN PRESENCE (agent review round 2, R11). The
	 * sidebar's stand-down needs "is the strip on screen", not "would the strip
	 * have something to say": the copy condition is true on every route while the
	 * strip is mounted only in the conversation pane, and a sidebar keyed to the
	 * copy condition alone went silent on /settings with no second voice. The
	 * dismissed-to-pill state still counts - the pill still states the state
	 * (§F2) - so presence is `display !== null` and not "expanded". Cleared on
	 * unmount: a strip that is gone owns nothing.
	 */
	/*
	 * This app's own server starting or failed to start is stated by the
	 * start-up band instead (`backend-startup-panel.tsx`): its cause, Restart
	 * and Copy diagnostics, in place of this strip's generic "stopped" line -
	 * one voice for one fact. It still counts as the strip speaking, so the
	 * app-level gate and the sidebar stand down while it is on screen.
	 */
	const startupPhase = startupPanelPhase(serverSnapshot);
	// `updating` is the strip's own row 0 and must never be replaced by the startup
	// panel mid-reload (an in-flight reload can carry startup phase while main's
	// update window is open). The window alone decides `updating` ownership.
	const showingStartup = startupPhase !== null && display?.kind !== "updating";
	const speaking = display !== null || showingStartup;
	// Layout effect, not passive effect: subscribers (sidebar, compatibility
	// banner, startup gate) stand down BEFORE paint, so no frame can show both
	// this strip's updating row and a second banner that thinks it is absent.
	useLayoutEffect(() => {
		setChatStatusStripPresent(speaking);
		return () => setChatStatusStripPresent(false);
	}, [speaking]);

	/*
	 * DISMISSAL IS KEYED, not boolean. The reader dismissed a STATE; when the state
	 * changes - a different root cause, or the same one with a different path into
	 * it - the strip is owed to them again. See `chatStatusKey`.
	 */
	const [dismissedKey, setDismissedKey] = useState<string | null>(null);

	const [retrying, setRetrying] = useState(false);
	const [outcome, setOutcome] = useState<string | null>(null);
	/*
	 * THE OUTCOME BELONGS TO THE STATE IT WAS REPORTED AGAINST, and it is dropped with
	 * it (UX round 1's U5, and the stale-caption half of U12). `retry` sets this on
	 * every return, including the one where the app came back - and nothing ever cleared
	 * it - so a state the reader reached LATER inherited a sentence about an earlier
	 * condition and drew it under a root cause it does not describe, which is §F2's "two
	 * root causes at once" reached by staleness rather than by composition. The press
	 * records the key it was made against and the sentence is retired when the key moves:
	 * the same key means the same FACT (kind plus cause — U5 moved the key onto it, so a
	 * re-spelling of main's prose no longer counts as a change), so a retry that
	 * changed nothing keeps its answer, and a retry that changed the fact loses a
	 * sentence that is no longer about anything on screen.
	 */
	const outcomeKeyRef = useRef<string | null>(null);
	const key = chatStatusKey(display);
	useEffect(() => {
		if (outcome === null) return;
		if (outcomeKeyRef.current === key) return;
		outcomeKeyRef.current = null;
		setOutcome(null);
	}, [key, outcome]);
	const retry = useCallback(async () => {
		setRetrying(true);
		setOutcome(null);
		outcomeKeyRef.current = key;
		try {
			await window.api?.backend?.reconnect?.();
		} finally {
			setRetrying(false);
			/*
			 * ITS OUTCOME IS IN THE STRIP (U7: "clicked Retry, nothing changed, no
			 * spinner"). What this can honestly claim is bounded by what the app knows
			 * when the call returns: the strip's own state is re-read by the hook, so a
			 * successful reconnect clears the strip by itself, and reaching this line
			 * means the reason the reader pressed the button was still there a moment
			 * later. So the sentence names the state rather than a countdown nobody
			 * measured.
			 *
			 * HOW LONG THE SPINNER MAY HONESTLY SPIN, because it is now longer: one
			 * recovery attempt spends up to three `/health` samples - `2 + 0.15 + 2.5 +
			 * 0.15 + 2.5 = 7.3 s` (`daemon-status.ts`) - and then possibly a discovery
			 * sweep, and a press that lands while an attempt is already running waits for
			 * THAT attempt rather than starting a second one (`recoverFromDetachment`
			 * joins it). So the honest bound is one attempt, not the ~2 s a single sample
			 * cost when this was written (design review round 1, D3). No copy change: the
			 * sentence still names a state, and a bound in the copy would be the countdown
			 * this comment rejects.
			 *
			 * AND IT SPEAKS THE BAND'S OWN VOCABULARY (UX round 1's U2): a refusal's
			 * answer used to be the reachability sentence, which the refused band's own
			 * detail line had just refuted ("A daemon is running at …, but it refused
			 * this app's credential … The daemon is running." over "Still unreachable.").
			 * The server IS running and the credential is what fails, so the refusal's
			 * outcome says exactly that. The key is the fact, so choosing on it keeps
			 * this in step with the state the press was made against.
			 */
			setOutcome(
				key?.startsWith("credential-refused")
					? t("ui.chat.page_chrome.status_strip.outcome_refused")
					: t("ui.chat.page_chrome.status_strip.outcome_unreachable"),
			);
			void refetchServerStatus();
		}
	}, [key, refetchServerStatus]);

	if (showingStartup && serverSnapshot) {
		return <BackendStartupPanel snapshot={serverSnapshot} />;
	}

	return (
		<ChatStatusStripView
			display={display}
			dismissedKey={dismissedKey}
			onDismiss={setDismissedKey}
			onShow={() => setDismissedKey(null)}
			retrying={retrying}
			outcome={outcome}
			onRetry={() => void retry()}
		/>
	);
};
