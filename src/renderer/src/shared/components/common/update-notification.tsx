import { useSuppressBrowserViewWhileIntersecting } from "@shared/browser-view-policy";
import {
	BACKEND_COMPLETION_DETAIL_DURATION_MS,
	FloatingAlert,
	SUCCESS_TOAST_DURATION_MS,
} from "@shared/components/common/floating-alert";
import { Button, Progress } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { useElapsedSince } from "@shared/hooks/use-elapsed-since";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { formatByteSize } from "@shared/lib/format-bytes";
import { cn } from "@shared/lib/utils";
import {
	UpdateType,
	useDeferredUpdatesStore,
} from "@shared/store/deferred-updates-store";
import {
	NOTICE_SURFACES,
	useUpdateNoticeStore,
} from "@shared/store/update-notice-store";
import { notesForOffer } from "@shared/utils/server-release-notes";
import {
	isolatedTokenParts,
	serverUpdateFailureReason,
	updateMessageFate,
	updateMessageOf,
	updaterFailureCauseLine,
} from "@shared/utils/update-error-copy";
import {
	installPhaseCopy,
	installSucceededCopy,
} from "@shared/utils/update-install-copy";
import { SLOW_WAIT_HINT_MS } from "@shared/utils/update-slow-wait";
import type { ProgressInfo, UpdateInfo } from "electron-updater";
import parse from "html-react-parser";
import { AlertTriangle, Check, Copy, X } from "lucide-react";
import {
	Fragment,
	type HTMLAttributes,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { formatNumber } from "../../../../../i18n/format";
import { t } from "../../../../../i18n/messages";
import type { BackendUpdateErrorReport } from "../../../../../main/update-service";
import {
	COMBINED_UPDATE_HEADING,
	COMBINED_UPDATE_NOTICE,
	type CombinedFailure,
	type CombinedProgress,
	CombinedUpdateContent,
	CombinedUpdateSummary,
	CombinedUpdateTrigger,
	combinedTriggerId,
	useCombinedUpdateSurface,
} from "./combined-update-content";
import { PanelDetails } from "./panel-details";
import { UpdateErrorAlert } from "./update-error-alert";
import {
	type ManualUpdateExpectation,
	atLeastVersion,
	manualPanelClearedByAvailable,
	manualPanelClearedByCheck,
} from "./update-manual-state";

/**
 * The identity of a skew reading, for the "the user has already read this" rule.
 *
 * Two readings make the key: announcing the same pair again would re-open a panel
 * the user dismissed for a fact that has not changed, while a NEW pair (a restart
 * that moved the daemon, a second install) still speaks.
 */
type BackendObservationSubject = {
	installScope?: string;
	observationId?: number;
};

const skewKey = (
	notice: BackendObservationSubject & {
		installVersion: string | null;
		runningVersion: string | null;
	},
): string =>
	JSON.stringify([
		notice.installScope,
		notice.installVersion,
		notice.runningVersion,
	]);
/*
 * DELIBERATELY THE INSTALL AND READING PAIR, not whether the release was
 * read: the fact the reader dismisses is that THIS SERVER TRAILS THIS INSTALL, and a
 * later check that must not call the install current (QA round 3, Q3-1) states the
 * same fact about the same two readings. Keying on the phrasing instead would re-open
 * a panel they have already answered with the other wording.
 */

/**
 * WHAT THE RESTART PRESS COSTS, stated BEFORE the press (design D3).
 *
 * The panel that offers the restart is the one commit control in this component
 * without a cost line above it, and the rule it was breaking is this file's own:
 * `managedCostSentence` is rendered as a paragraph above `Update server` under the
 * comment "WHAT THE CLICK COSTS, before the click" (review U3). The cost is not
 * speculative here - the press runs `backend.restart()`, which is a stop and a
 * start, and the in-flight copy already says so once the press has landed and can
 * no longer be withdrawn: "the server is offline while it comes back ... and
 * anything in flight is dropped".
 *
 * THAT LAST CLAUSE IS NO LONGER TRUE AND NO LONGER SAID. A restart now waits for
 * the fleet to drain first, so what a reader gives up is TIME rather than work in
 * flight; the sentence here says the wait, and the in-flight copy says the wait
 * again in its own phase.
 *
 * ONE LEAF, TWO STATES, AND THE DIFFERENCE IS THE CLAUSE RATHER THAN A SECOND
 * SENTENCE (design D13). Two sentences would drift, so what the two arms SHARE is
 * the bound - `RESTART_OUTAGE_BOUND` - and each arm states its own half around it.
 * That split exists because the shared sentence billed a cost already paid on one
 * of the arms: the panel whose own heading is "The server did not come back after
 * the restart" was pricing the outage and the wait for a server that is already
 * offline. Spelled once is still achieved - twice, not twice stated.
 */
const RESTART_OUTAGE_BOUND = () => t("ui.common.updates.restart.outage_bound");

/**
 * The bound the DRAINING phase states: the rebuild install leg is the one press
 * that still waits for the fleet, and this fragment is how long it may wait.
 *
 * IT USED TO BOUND THE SKEW PRESS'S OWN WAIT TOO (design D3), stated before the
 * press; the operator's directive of 2026-09-29 removed the restart-leg drains
 * ("we don't need to wait for all sessions to drain and turn over... on idle they
 * should switch over"), so the one frame this fragment now feeds is the draining
 * phase itself - `Waiting for the turns running on this machine to finish. The
 * app waits up to ten minutes for them...` - which the rebuild route reaches.
 * The number is still the gate's own `FLEET_DRAIN_BUDGET_MS`, and
 * `scripts/update-fleet-drain.test.mjs` still holds this copy to it.
 */
const RESTART_DRAIN_BOUND = () =>
	t(
		"ui.common.updates.update_notification.the_app_waits_up_to_ten_minutes_for_them_then_stops_rather_than_c",
	);

/**
 * The cost of the restart for a server that is UP and behind the install: this
 * press is what takes it offline, and the outage is what it costs.
 *
 * IT NO LONGER PRICES DROPPED WORK, AND NO LONGER PRICES A WAIT. It priced
 * dropped work before the fleet gate existed, then the ten-minute drain bound
 * once the gate did; the operator's directive of 2026-09-29 removed the wait
 * from the restart legs - a daemon bounce cuts no turns, because runtimes are
 * detached and converge onto the new build at their own next idle - so what is
 * left to state is the outage, the promise that nothing in flight is cut off
 * (still the harness truth for a bounce), and the fleet effect this press does
 * have: sessions that are still working move onto the new build when they next
 * stop or go idle. The sentence is asserted in `update-affirmation.test.mjs` as
 * the same one the restart phase's sibling carries, so the two cannot drift
 * apart.
 */
const RESTART_COST_SENTENCE = () =>
	t(
		"ui.common.updates.update_notification.restarting_puts_the_server_offline_while_it_comes_back",
		{ restartoutagebound: RESTART_OUTAGE_BOUND() },
	);

/**
 * The cost of the SAME press on a server that is not running (design D13): the
 * outage is already a fact, so the only thing left to price is the wait for it to
 * come back - which is the half the two arms share.
 *
 * IT DOES NOT CLAIM DROPPED WORK. It used to, and the claim is not available any
 * more: a daemon bounce cuts no turns (runtimes are detached, each in its own
 * process group, and converge onto the new build at their own next idle), which
 * is also why the operator's directive of 2026-09-29 removed the restart-leg
 * drains - there is no wait left to price here either.
 */
const RESTART_COST_SENTENCE_SERVER_DOWN = () =>
	t(
		"ui.common.updates.update_notification.the_server_is_already_offline_so_the_only_cost_left_is_the",
		{ restartoutagebound: RESTART_OUTAGE_BOUND() },
	);

/**
 * What the panel says when the server update failed and named no reason.
 *
 * `update-backend` RESOLVES false rather than rejecting, so an attempt that ends
 * false with no event is a real outcome to report - not a silent clear. It should
 * be unreachable: every failing branch in `UpdateService.updateBackend` sends
 * `backend-update-error` first. It is the backstop that means the panel can never
 * hang on a main process that answered without saying why.
 *
 * It names the release the app was updating to, because that is the fact the
 * reader can check against what is running, and it deliberately does NOT send
 * them to "the update service log": the renderer has no affordance that opens it
 * (the only `showItemInFolder` call site is the attachment menu, and nothing here
 * names `LogFileType.UPDATE_SERVICE`), so naming it is not a next step. And the
 * panel that carries this sentence points at NO durable record, because for a
 * server update there is none to point at: the Settings card's only failure
 * record is written by the APP-install paths (`writePendingInstallMarker`), and
 * `updateBackend` writes nothing there. The install-failure panel one screen up
 * says "also recorded in Settings" and is true there; this sentence used to copy
 * that promise, and the copy was false (design D3, D10; UX U5).
 *
 * UPDATED for the two surfaces that now exist. The pointer sentence is only as
 * honest as the affordance under it, so both facts above are now supplied by the
 * main process rather than assumed away: every failure report carries
 * `logPath` (the log the failing branch wrote, composed where the path is
 * actually known), and the failure panel offers a button that hands it to
 * `showItemInFolder` - while a server update started before a quit now leaves the
 * marker `pending-server-update.json`, which the next launch reports once. The
 * backstop below still promises neither, because it is reached exactly when the
 * main process said NOTHING, and that is the case where the app has nothing to
 * point at (reviews QA U5, UX U6).
 */
const serverUpdateFailedMessage = (targetVersion: string | null | undefined) =>
	targetVersion
		? t("ui.common.updates.update_notification.the_server_update_to", {
				targetversion: String(targetVersion),
			})
		: t(
				"ui.common.updates.update_notification.the_server_update_did_not_complete",
			);

/**
 * How long the press has been waiting for the fleet, in words.
 *
 * THE READING IS THE POINT, not its typography (design D3): the draining phase can
 * run to ten minutes with no other pixel on the frame moving, and the number the
 * main process already logs (`waitedMs` on the progress event) is what tells a
 * reader the app is working rather than wedged.
 *
 * WORDS RATHER THAN `12s` / `2m 10s` (design round 2, N1). The abbreviation was the
 * only one on a panel whose every other duration is spelled out - "up to ten
 * minutes" in the sentence directly above it, "a few seconds, up to half a minute"
 * in the family's restarting arm - so the one line a person reads under a wait was
 * speaking the log's shorthand beside copy that does not. The log keeps the short
 * spelling: this is the reader's line, that is the machine's.
 */
const waitElapsedLabel = (waitedMs: number): string => {
	const seconds = Math.max(1, Math.round(waitedMs / 1000));
	if (seconds < 60) return t("ui.common.updates.wait.seconds", { seconds });
	const rest = seconds % 60;
	const minutes = Math.floor(seconds / 60);
	return rest === 0
		? t("ui.common.updates.wait.minutes", { minutes })
		: t("ui.common.updates.wait.minutes_seconds", { minutes, seconds: rest });
};

type BackendUpdateInfo = {
	currentVersion: string;
	latestVersion: string;
	updateCommand: string;
	canManageUpdate?: boolean;
	combinedInstallable?: boolean;
	/**
	 * Whether the install IS one of the app's own.
	 *
	 * The manual panel's closing sentence and the offer card's are chosen by this
	 * rather than by the absence of a command, because an absent command also means
	 * "the app could not tell how this was installed" - an arm where the reader does
	 * have a next step (review round 1, UX U1).
	 */
	appOwned?: boolean;
	startupMode?: string;
	/** Sentence introducing the manual command, chosen by how the server is installed. */
	remedy?: string;
	/**
	 * How the install was classified, and where it resolved to.
	 *
	 * Classification evidence only: the install/running skew that used to be
	 * appended here is now its own field, because this line renders in the Details
	 * blob while the skew belongs in the sentence above the buttons (review D3).
	 */
	detail?: string;
	/** True when the install follows a source tree on this machine. */
	sourceBuild?: boolean;
	/** Whether the press cannot interrupt a running session - see main's field. */
	nonDisruptive?: boolean;
	/**
	 * The build the server SERVING this app reports, when it was readable.
	 *
	 * `currentVersion` is the install on disk - the thing an update moves - so the
	 * two differ between a landed install and the restart, and on every daemon the
	 * app did not start. The panel names both when they differ (reviews R1-2, D3).
	 */
	runningVersion?: string | null;
	/**
	 * Whether the app may restart the daemon serving this app.
	 *
	 * The reading every sentence on this panel that promises a restart is
	 * decided by (UX U9, U13): the offer's consequence and the install phase's
	 * own sentence both used to be chosen by the INSTALL's layout, which cannot
	 * know who started the server. Absent means an older main process, which
	 * takes the app-owned answer - see `serverRestartsWithInstall`.
	 */
	restartable?: boolean;
	/**
	 * Whether the press behind this offer restarts the server (see the main process's
	 * own field of the same name). Distinct from `restartable`, which answers whether
	 * the app STARTED the daemon: on a generation install the press installs beside
	 * the running build and does not bounce anything, so the sentences that promise a
	 * restart ask this one.
	 */
	restartsServer?: boolean;
	/**
	 * Whether the environment `update-backend` would move is the app's OWN one.
	 *
	 * The second ownership reading (design D5), and the one the skew panel's control
	 * needs: `restartable` says the daemon serving this app is the app's to bounce,
	 * which is also true in GLOBAL_INSTALL mode, while this says the press behind the
	 * action runs the app's own publish-and-restart rather than an install's updater.
	 * Absent is NOT a yes - see the skew panel's notice.
	 */
	appOwnedEnvironment?: boolean;
	/**
	 * True when this event answers a check the user asked for.
	 *
	 * The by-hand panel's own copy says to run a command and check again, so the
	 * answer to a check the USER ran is what ends it - while the periodic check
	 * must not dismiss a panel out from under the reader (review U12).
	 */
	manual?: boolean;
	/**
	 * What changed in the version this offer names, when the main process could
	 * read it.
	 *
	 * The mirror of the producer's own field, and it is OPTIONAL in both
	 * directions: a main process that predates the lookup sends none, and one that
	 * ran the lookup and could not read GitHub sends none either. Neither is
	 * "nothing changed", so the panel renders the paragraph only when there is
	 * something to render and says nothing at all otherwise.
	 */
	releaseNotes?: {
		/** The published version these notes describe. */
		version: string;
		/** The release's lead, already flattened and bounded by the producer. */
		summary: string;
		/** The release page, for the link the paragraph ends with. */
		url: string;
	} | null;
};

/** A remedy the main process can spell out in the user's own terms. */
type UpdateRemedy = {
	text: string;
	url?: string;
	command?: string;
};

/**
 * An install the app refused to start.
 *
 * Deliberately its own state rather than an entry in `error`: the app is still
 * running and nothing has failed yet, and the refusal needs the remedy on
 * screen next to it - the operator's report was an install that vanished with
 * no message at all.
 */
type InstallBlockedInfo = {
	code: string;
	version: string | null;
	message: string;
	remedy: UpdateRemedy;
	detail?: string;
	/**
	 * The heading and dismiss label the main process chose for this refusal.
	 *
	 * The map below is keyed by `code`, and one code covers two situations that
	 * are not the same news - an update that was refused, and a copy that is
	 * damaged with no update in play. These carry the copy that knows which it is,
	 * and fall back to the map so a caller that sets neither is unchanged
	 * (design D2, D3).
	 */
	heading?: string | null;
	dismissLabel?: string | null;
};

/** A previous install Squirrel never completed, reported on the next start. */
type InstallFailedInfo = {
	targetVersion: string;
	message: string;
	remedy: UpdateRemedy;
	detail?: string;
	/** How many times this target has failed on this machine. */
	attempts?: number;
	/**
	 * True when opening the app while the install was running is what cancelled
	 * it. It is the one cause the main process can attest to rather than infer,
	 * and it changes the heading because "the last update didn't finish" reads as
	 * a mystery while "it was cancelled because you opened the app" is a thing the
	 * user can act on.
	 */
	cancelledByRelaunch?: boolean;
};

/**
 * An install that is running right now, found when the app started.
 *
 * Its own state rather than a failure: nothing has failed, and the install can
 * still finish - but only while the app is closed, so the panel's purpose is to
 * say that and offer the quit. The sentence comes from the main process, which
 * knows which version is installing.
 */
type InstallInFlightInfo = {
	targetVersion: string;
	message: string;
	detail?: string;
};

/** The by-hand server state: what to run, and what installation it was read from. */
type ManualUpdateInfo = {
	message: string;
	command: string;
	detail?: string;
	/**
	 * The version this panel is waiting for, and what is running now.
	 *
	 * Both travel from the main process, which is the side that knows how the
	 * install was classified and what the server last reported: the panel used to
	 * reconstruct the target from whatever offer happened to precede the event,
	 * and said no version at all in its copy (reviews U12, U17).
	 */
	latestVersion?: string | null;
	currentVersion?: string | null;
	/**
	 * The version the INSTALL on disk reports, when it is not the running one.
	 *
	 * `currentVersion` is the daemon serving the conversation on this payload, so
	 * when the two differ the panel names both rather than presenting the install's
	 * version as the one the reader is using (review D3).
	 */
	installVersion?: string | null;
	/** True when the install follows a source tree on this machine. */
	sourceBuild?: boolean;
	/**
	 * Whether this install is one of the app's own - see `BackendUpdateInfo`.
	 *
	 * The manual-required event is the second door into the same state, and the
	 * closing line is a property of the STATE rather than of the door: both
	 * producers of an app-owned install have to suppress it (review round 1, UX U1).
	 */
	appOwned?: boolean;
};

/** Headings for the refusal states, sentence case, one line each. */
const INSTALL_BLOCK_HEADINGS: Record<string, string> = {
	get "installed-bundle-not-sealed"() {
		return t(
			"ui.common.updates.update_notification.this_app_can_t_update_itself",
		);
	},
	get "download-verification-failed"() {
		return t(
			"ui.common.updates.update_notification.the_update_couldn_t_be_verified",
		);
	},
	get "artifact-metadata-missing"() {
		return t(
			"ui.common.updates.update_notification.the_update_couldn_t_be_verified",
		);
	},
	get "insufficient-disk-space"() {
		return t(
			"ui.common.updates.update_notification.not_enough_disk_space_to_update",
		);
	},
	// The refusal for an artifact macOS would not launch (the 0.29.6 class: a
	// restricted entitlement with no provisioning profile behind it). It is
	// deliberately in the user's terms rather than the OS's — the detail line
	// carries the entitlement and the profile path for whoever reads the log.
	//
	// This heading is the map's entry for the arm that ESTABLISHED the refusal. The
	// other arm of the same code — the signature could not be read at all, so macOS
	// was never shown to refuse anything — carries its own `heading` from its
	// producer, because "the update can't be launched" is the one thing that arm
	// does not know (design round 1, D3).
	get "artifact-cannot-launch"() {
		return t(
			"ui.common.updates.update_notification.the_update_can_t_be_launched",
		);
	}, // A launch straight from the mounted installer DMG (the 0.53.2 -> 0.63.0
	// report): the image is read-only, so the fix is to run the Applications copy.
	get "running-from-disk-image"() {
		return t("ui.updates.disk_image.heading");
	},
};

/**
 * The notification panel itself.
 *
 * It leaves the flow, so it takes `elevated` plus the one shadow rather than a
 * border. The `[&_a]` rule is the only descendant selector kept from the MUI
 * version: release notes arrive as HTML from GitHub, so their anchors cannot be
 * given a class at the call site.
 *
 * `tone` is what assistive technology is told, and it is the same split
 * `FloatingAlert` uses: these panels are the ones a user most needs to notice -
 * an update was refused, an install failed - and they were announced to nobody
 * while every transient message in this file went out as a live region
 * (review U6).
 *
 * `role` overrides that default for a panel whose deadline is the point: a
 * polite live region waits for a pause in the reader's own output, and the
 * in-flight install panel is the one state where the pause is the cost, so it
 * asks to be announced assertively without borrowing the failure marker it is
 * deliberately not carrying (review D3).
 *
 * AND IT IS NOT A DRAG SURFACE, WHEREVER IT PAINTS. Pinned at `top-4`, its top
 * row sits inside the window's drag strip wherever one is drawn (the shell's
 * lane on macOS, the caption band on win/linux), and it reaches the top layer
 * through no portal - the region walk is built from element rects and never
 * sees paint order - so without the opt-out a press on that row is eaten as a
 * window drag. That is why it carries the marker below, and why
 * `scripts/overlay-drag-zones.test.mjs` names this file in F-4: its portal scan
 * cannot see a surface that renders no portal, so this one is a named entry
 * rather than a derived one. Keep the marker and that entry together.
 */
export const UpdateContainer = ({
	className,
	tone = "notice",
	role,
	onClose,
	closeLabel = t("ui.common.updates.update_notification.close_release_details"),
	children,
	...props
}: HTMLAttributes<HTMLDivElement> & {
	tone?: "notice" | "failed";
	role?: "status" | "alert" | "region";
	/**
	 * Present on a panel that is a RELEASE DETAIL rather than a state the user
	 * entered: it draws a close control, answers Escape, and takes focus when it
	 * opens (review U1/U2). Absent on every other panel here, because those are
	 * things the app is telling the user rather than a view they opened - their
	 * exits are the decisions their own copy names ("Update later", "Install now").
	 */
	onClose?: () => void;
	/**
	 * The close control's accessible name; it names the panel it dismisses, which
	 * is why it is a prop rather than a bare "Close" - this card shares the corner
	 * with the failure panels. The name lives on the BUTTON alone: an `aria-label`
	 * on the container as well would put the close control's words on the card's own
	 * `role="status"` region, which is a different statement about a different node.
	 */
	closeLabel?: string;
}) => {
	useI18nLocale();
	const cardRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => {
		if (!onClose) return;
		/*
		 * FOCUS GOES IN WITH THE CARD (review U2). The band's own item unmounts as this
		 * opens (the detail IS the notice, one step louder), so the press that opened
		 * it left focus on the document body: a keyboard or screen-reader user got no
		 * cue that a panel had appeared, and a Tab from there starts over. `tabIndex
		 * ={-1}` because the card is a focus TARGET, not a tab stop. The hand-back on
		 * close is the band's item's own, in the component that owns the store - the
		 * card cannot see the row it returns to.
		 */
		cardRef.current?.focus();
	}, [onClose]);

	/*
	 * This card is `fixed top-4 end-4`, so it paints over the top-inline-end of the
	 * content area — which over the browser route is the native view, and a native
	 * view paints above all DOM (design 11.3). Registering here rather than at each
	 * caller is the same funnel argument as `BaseDialog`'s: mounting this wrapper IS
	 * being visible, so a caller cannot forget.
	 *
	 * AND IT IS BOUNDED TO THE VIEWPORT, which `fixed` alone does not do. Every
	 * panel here was as tall as its content with `overflow-y: visible`, so any
	 * state taller than the window had its tail painted below the fold with no
	 * scroll container anywhere that could reach it (design round 1, D1: the
	 * app-owned offer card measured 609px against a 572px minimum-window viewport,
	 * and the line naming the install the check judged was unreachable and
	 * uncopyable on a window the app itself permits). The cap is one margin down
	 * from the viewport - the same `top-4` the card is pinned by, so the card's own
	 * bottom edge lands 16px above the window edge instead of past it - and it
	 * applies to every panel rather than to the one that was measured, because the
	 * class is a property of a fixed card and not of this state.
	 *
	 * `p-4` is what keeps the focus outlines off the scroll edge: `overflow-y: auto`
	 * makes the cross axis compute to `auto` too, and a ring drawn AT the card's
	 * padding box would be clipped by it - 16px of padding is wider than the ring.
	 * It lives on the inner scrolling box rather than on the card itself, for the
	 * reason the close control's own note gives (review U12): the exit has to stay
	 * put while the notes move, so the cap and the clip moved one level down and
	 * this box became the one that never scrolls.
	 */
	useSuppressBrowserViewWhileIntersecting(
		true,
		"notice-card",
		() => cardRef.current,
	);
	return (
		<div
			/* The drag-strip opt-out; see the note above. */
			data-titlebar-no-drag=""
			/*
			 * THE FLOATING-LAYER MARKER. This card is `fixed`, not portalled, so the
			 * derived scan in `scripts/glass-overlay.test.mjs` cannot see it - it is a
			 * NAMED entry there, kept with this attribute. It belongs to the same class
			 * as a menu or a dialog: pinned over the app rather than sitting in it, and
			 * the operator reported it as an opaque plate over glass.
			 */
			data-glass-overlay=""
			{...(onClose ? { "data-release-detail": "" } : {})}
			ref={cardRef}
			/*
			 * A focus target that is not a tab stop, on the panels that take focus
			 * (review U2): the same -1 the settings sections use for a jump that must land
			 * on them without adding a stop to the page's tab order.
			 */
			tabIndex={onClose ? -1 : undefined}
			role={role ?? (tone === "failed" ? "alert" : "status")}
			onKeyDown={
				onClose
					? (event) => {
							/*
							 * ESCAPE IS THE EXIT THAT IS NOT A DECISION (review U1). The press-opened
							 * card used to have two exits, and both of them decided something: "Update
							 * later" records a per-version deferral (so the band stays away until the
							 * NEXT release) and "Download update" commits. A reader who only wanted to
							 * read the notes could not get back to the quiet state they came from. The
							 * handler is the card's own rather than the document's, deliberately: focus
							 * is moved into the card when it opens, so Escape reaches it - and while a
							 * Radix dialog is up, that dialog's own Escape handling stays the only
							 * responder, which a document-level listener would have stolen.
							 */
							if (event.key !== "Escape") return;
							event.stopPropagation();
							onClose();
						}
					: undefined
			}
			data-lo-floating=""
			data-update-notice=""
			className={cn(
				"fixed top-4 end-4 z-50 w-100 max-w-[calc(100vw-2rem)]",
				"rounded-lg bg-elevated shadow-overlay",
				"[&_a]:text-accent [&_a]:underline-offset-4 [&_a]:hover:underline",
				className,
			)}
			{...props}
		>
			{onClose ? (
				/*
				 * THE VISIBLE CLOSE CONTROL (review U1). Icon-only, so it needs a name - and the
				 * name says which panel it dismisses rather than a bare "Close", because this
				 * card shares the corner with the failure panels.
				 *
				 * AND IT SITS OUTSIDE THE SCROLLER (review U12), which is why the card is two
				 * boxes. It used to be an absolutely-positioned child of the scrolling
				 * element, and an abspos child of a scroll container scrolls WITH it - so on a
				 * card taller than its own cap the exit travelled with the notes: measured on
				 * the shipped card at a 300px viewport, `beforeY 24 (visible) -> afterY -20
				 * (NOT visible)`, which left a reader who had scrolled to the bottom of a long
				 * release with no visible way out (`sticky` cannot help here, because it needs
				 * an in-flow element). So the scrolling moved to the inner box and this control
				 * is positioned against the card, which never scrolls. Escape always worked;
				 * this is the pointer and Tab path that had no reachable target.
				 */
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					onClick={onClose}
					aria-label={closeLabel}
					className="absolute top-2 end-2 z-10"
				>
					<X aria-hidden="true" />
				</Button>
			) : null}
			{/*
			 * THE SCROLLING BOX, one level in so the control above can stay put. Everything
			 * the cap and the clip already did is here - `max-h`, the `overflow-y-auto`
			 * that makes the cross axis compute to `auto` too, and the `p-4` that keeps
			 * focus outlines off the scroll edge - so the card's own box, its radius and
			 * its geometry at rest are unchanged, and the scrollbar still sits on the
			 * card's trailing edge because this box spans the card exactly.
			 */}
			<div
				data-release-detail-scroll=""
				className="max-h-[calc(100vh-2rem)] overflow-y-auto rounded-lg p-4"
			>
				{children}
			</div>
		</div>
	);
};

/**
 * A panel heading, with the marker that says this one failed.
 *
 * Why an icon and not `text-danger` on the words: the two failure states were
 * typographically identical to the informational one - same 16px `text-ink`
 * heading, same body, same inline-end-aligned buttons - so a user who had learned
 * "top-inline-end panel = an update is available" read a broken install as one more
 * notice (review D1). `danger` as TEXT on `elevated` measures 3.76:1 in monokai
 * and 3.81:1 in dracula, under the 4.5:1 text floor `check-themes` asserts for
 * every theme, while the same ink as a graphical mark clears the 3:1 non-text
 * floor everywhere. So the colour is spent on the glyph and the distinction is
 * carried by the glyph's shape plus the words themselves.
 */
export const UpdateHeading = ({
	children,
	tone = "notice",
}: {
	children: ReactNode;
	tone?: "notice" | "failed";
}) => (
	<h2 className={cn("mb-3 flex items-center gap-2 text-heading text-ink")}>
		{tone === "failed" && (
			<AlertTriangle
				className="size-4 shrink-0 text-danger"
				aria-hidden={true}
			/>
		)}
		{children}
	</h2>
);

/**
 * A composed failure sentence, with each backtick token in its own bidi isolate.
 *
 * WHY IT IS NOT PLAIN TEXT (issue #1762). `failure.sentence` is composed in the main
 * process and arrives as ONE string, and the values its copy backticks are LTR runs -
 * `.lop-source`, `lop-update`. In `ur` this paragraph is RTL (the document root carries
 * `dir="rtl"` from the locale store), so a token's leading full stop is a neutral
 * between RTL text and an LTR letter: UAX #9 N1 resolves it to the paragraph's own
 * direction and draws it on the far side, so `.lop-source` printed as `lop-source.`.
 * A stored LRM used to paper over that and the `ur` activation guard (rightly) fails the
 * build on one, so the isolation moved here: storage keeps logical order, and the surface
 * that knows it is rendering RTL owns the isolate. `dir="ltr"` is the tokens' own truth -
 * the copy uses backticks for commands and paths, never for prose.
 */
const isolatedTokenNodes = (text: string) => (
	/*
	 * THE SENTENCE IS ONE ELEMENT AND NOT THREE SIBLINGS. A paragraph is one LINE to
	 * every reader of this panel - the copy assertions, the tab path, and the
	 * stand-in renderer the update cases mount all walk one child element per line -
	 * so text either side of the token exposed as siblings would read as a line
	 * ending before the token plus a second line holding the rest.
	 *
	 * WHY THE WRAPPER IS A `<span>` AND NOT A `<bdi>` (review round 1, M1). An earlier
	 * cut wrapped the sentence in `<bdi>` and its comment claimed that made the element
	 * take the paragraph's direction. It does not: `dir` on a `bdi` DEFAULTS TO THE AUTO
	 * STATE, so `<bdi>` IS `<bdi dir="auto">` - an isolate whose direction is taken from
	 * the sentence's own FIRST STRONG CHARACTER. That is nil for today's
	 * `rebuild_unchanged` value only because the Urdu is strong-RTL from its first
	 * letter. A sentence that LEADS with a strong-L run takes LTR direction instead and
	 * re-orders the Urdu around it. `not_effective` is the one arm of this panel that can
	 * lead strong-L - it opens with `{target}`, a release number unless the fallback phrase
	 * is used - and every other `server_failure` value leads strong-R. Many shipped `ur`
	 * values already lead with a strong-L run, so this is one translation away from a real
	 * RTL defect.
	 *
	 * A `<span>` is inline with `unicode-bidi: normal`, so it carries NO direction of its
	 * own: its content resolves in the paragraph's direction and joins the paragraph's
	 * bidi run, whatever the sentence's first character is. Nothing is lost by dropping
	 * the outer isolate, because the sentence is the `<p>`'s only child - there is no
	 * sibling run for it to interact with - and the tokens below keep their own
	 * `<bdi dir="ltr">`, which IS an isolate and is scoped to the token, which is the
	 * one place LTR content sits in an otherwise RTL sentence.
	 */
	<span>
		{isolatedTokenParts(text).map((part) =>
			part.kind === "token" ? (
				<bdi key={part.at} dir="ltr">
					{part.text}
				</bdi>
			) : (
				<Fragment key={part.at}>{part.text}</Fragment>
			),
		)}
	</span>
);

/**
 * The installer's own output, quoted under the sentence that summarises it.
 *
 * WHY IT IS NOT ONE PARAGRAPH: the producer hands over the sentence and the tail
 * separated by a blank line, with the tail's lines holding uv's own two-space
 * `  Caused by:` nesting - which is the only thing in the block that tells a
 * reader whether they hit a network problem or a disk problem. Rendered into a
 * single `<p>` the blank line vanished and the sentence swallowed the machine
 * voice, so the whole point of carrying the tail was lost (reviews D1, U5).
 * `whitespace-pre-wrap` preserves both the break and the indentation, which
 * `pre-line` would keep the first of and drop the second.
 */
export const InstallerOutput = ({ output }: { output: string }) => {
	useI18nLocale();
	const [copied, setCopied] = useState(false);
	/*
	 * COLLAPSED BY DEFAULT (design D2). The raw stream is the fallback record, and
	 * on the incident it was the part that carried two startup advisories while the
	 * cause sat above them. A disclosure keeps the record one click away without
	 * putting unrelated machine text in the primary block. The copy control moves
	 * inside, so a reader who wants the output opens the one thing that shows it.
	 */
	return (
		<Disclosure
			className="mt-2"
			summary={
				<span className="text-meta text-ink-dim">
					{t("ui.common.updates.update_notification.installer_output")}
				</span>
			}
		>
			<div className="mt-1">
				<div className="flex items-center justify-end gap-2">
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							void navigator.clipboard
								.writeText(output)
								.then(() => setCopied(true))
								.catch(() => undefined);
						}}
					>
						{copied ? <Check /> : <Copy />}
						{copied
							? t("ui.common.updates.update_notification.copied")
							: t("ui.common.updates.update_notification.copy_output")}
					</Button>
				</div>
				<pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-sunken p-2 font-mono text-mono-sm text-ink-dim">
					{output}
				</pre>
			</div>
		</Disclosure>
	);
};

/**
 * The structured cause a backend that emits `update.report.v1` carries.
 *
 * The fields beyond `error` are what let the RENDERER compose a localized cause
 * and remedy (review U4): `target` names the version a publication did not reach,
 * the reading pair names what the server is still running, and the two ownership
 * flags decide whether a `serve` failure may offer a restart rather than a repeat
 * install. They are optional because a producer that predates them is still a
 * valid report.
 */
export type BackendUpdateFailureDetail = {
	step: string;
	kind: string;
	exitCode: number;
	error: string;
	target?: string | null;
	installVersion?: string | null;
	runningVersion?: string | null;
	restartable?: boolean;
	appOwnedEnvironment?: boolean;
	command?: string | null;
	/**
	 * Whether the whole process group was still alive after the stop signal.
	 *
	 * The legacy sentence says "the updater was stopped; something it started may
	 * still be replacing the install" for this case; the structured arm carries the
	 * reading so it can say the equivalent in the reader's language (R2-F3).
	 */
	groupSurvived?: boolean;
};

/**
 * The stage label above the cause, or null for a step this build does not know.
 *
 * A CLOSED SWITCH, like the parser's contract: the step is a machine key and must
 * never be interpolated into copy. An unknown value renders no label rather than
 * a made-up one.
 */
export function failureStepLabel(step: string): string | null {
	switch (step) {
		case "check":
			return t("ui.common.updates.update_notification.failure_step_check");
		case "publish":
			return t("ui.common.updates.update_notification.failure_step_publish");
		case "download":
			return t("ui.common.updates.update_notification.failure_step_download");
		case "environment":
			return t(
				"ui.common.updates.update_notification.failure_step_environment",
			);
		case "install":
			return t("ui.common.updates.update_notification.failure_step_install");
		case "promote":
			return t("ui.common.updates.update_notification.failure_step_promote");
		case "services":
			return t("ui.common.updates.update_notification.failure_step_services");
		case "lock":
			return t("ui.common.updates.update_notification.failure_step_lock");
		case "report":
			return t("ui.common.updates.update_notification.failure_step_report");
		default:
			return null;
	}
}

/**
 * The plain-language cause line, in the reader's language.
 *
 * WHY THE RENDERER OWNS THIS WHEN `failure` IS PRESENT (review U4, and the
 * manager's shape): the legacy `message` is composed in the main process, which
 * has no locale, so a structured failure must not use it as the primary line. The
 * legacy arm keeps the main sentence byte-for-byte; this arm composes from the
 * translated keys.
 */
export function failureCauseLine(failure: BackendUpdateFailureDetail): string {
	switch (failure.kind) {
		case "publication":
			return failure.target
				? t("ui.common.updates.update_notification.failure_cause_publication", {
						target: failure.target,
					})
				: t(
						"ui.common.updates.update_notification.failure_cause_publication_no_version",
					);
		case "serve": {
			/*
			 * ONLY THE RUNNING READING NAMES A RUNNING VERSION (review round 2, R2-F2).
			 * Falling back to `installVersion` or `target` could put the version that
			 * just landed after "still running" when the server's own reading was the
			 * fact that could not be read. The no-version sentence says what is true.
			 */
			return failure.runningVersion
				? t("ui.common.updates.update_notification.failure_cause_serve", {
						version: failure.runningVersion,
					})
				: t(
						"ui.common.updates.update_notification.failure_cause_serve_no_version",
					);
		}
		case "network":
			return t("ui.common.updates.update_notification.failure_cause_network");
		case "lock":
			return t("ui.common.updates.update_notification.failure_cause_lock");
		case "disk":
			return t("ui.common.updates.update_notification.failure_cause_disk");
		case "ownership":
			return t("ui.common.updates.update_notification.failure_cause_ownership");
		case "refused":
			return t("ui.common.updates.update_notification.failure_cause_refused");
		default:
			return t("ui.common.updates.update_notification.failure_cause_unknown");
	}
}

/**
 * The one next step for this kind (review U1-U3, U5).
 *
 * THE SERVE ARM IS THE ONE THAT DEPENDS ON WHAT THE APP MAY DO: a restart control
 * is only honest when the app started both the install and the daemon
 * (`restartable` and `appOwnedEnvironment`), so the external arm names the owning
 * account instead of promising a press that cannot act. The refused arm maps the
 * one reason the app can name (a stale checkout) and otherwise points outside the
 * app without offering a bypass. `unknown` is an honest fallback: copy the
 * details, retry once, then read the log.
 */
export function failureRemedyLine(failure: BackendUpdateFailureDetail): string {
	switch (failure.kind) {
		case "network":
			return t("ui.common.updates.update_notification.failure_remedy_network");
		case "publication":
			return t(
				"ui.common.updates.update_notification.failure_remedy_publication",
			);
		case "lock":
			return t("ui.common.updates.update_notification.failure_remedy_lock");
		case "disk":
			return t("ui.common.updates.update_notification.failure_remedy_disk");
		case "ownership":
			return t(
				"ui.common.updates.update_notification.failure_remedy_ownership",
			);
		case "serve":
			return failure.restartable && failure.appOwnedEnvironment
				? t(
						"ui.common.updates.update_notification.failure_remedy_serve_restartable",
					)
				: t(
						"ui.common.updates.update_notification.failure_remedy_serve_external",
					);
		case "refused":
			return /REFUSING to release a stale ref/i.test(failure.error)
				? t(
						"ui.common.updates.update_notification.failure_remedy_refused_checkout",
					)
				: t("ui.common.updates.update_notification.failure_remedy_refused");
		default:
			return t("ui.common.updates.update_notification.failure_remedy_unknown");
	}
}

/**
 * Whether "Nothing was restarted." is true for this failure (review F1).
 *
 * The claim holds only while the install has not been promoted. A report at the
 * services or report step means the install landed - the backend's generic
 * exception path can carry `kind: unknown` there - and `serve` says so by name.
 */
export function failureNothingRestarted(
	failure: BackendUpdateFailureDetail,
): boolean {
	return (
		failure.kind !== "serve" &&
		failure.step !== "services" &&
		failure.step !== "report"
	);
}

/** Whether this failure may offer a restart instead of a repeat install (U1). */
export function failureCanRestartServer(
	failure: BackendUpdateFailureDetail,
): boolean {
	return (
		failure.kind === "serve" &&
		failure.restartable === true &&
		failure.appOwnedEnvironment === true
	);
}

/**
 * Split a failure report into its sentence and the installer's output.
 *
 * The producer writes them as `sentence\n\ntail`, and the contract is one blank
 * line: everything after the first one is machine voice. Absent a blank line the
 * whole message is the sentence, which is the shape every report without a tail
 * already has.
 */
export const splitInstallerOutput = (
	message: string,
): { sentence: string; output: string | null } => {
	const index = message.indexOf("\n\n");
	if (index === -1) return { sentence: message, output: null };
	const output = message.slice(index + 2).trim();
	return {
		sentence: message.slice(0, index),
		output: output.length > 0 ? output : null,
	};
};

/**
 * A command the user has to run themselves, with a way to take it with them.
 *
 * The app already had this pattern (MCP setup prompts, provider details), and a
 * bare `<code>` block floating over the app made the user hand-select a command
 * out of a panel (review U7).
 */
export const CommandBlock = ({ command }: { command: string }) => {
	useI18nLocale();
	const [copied, setCopied] = useState(false);
	return (
		<div className="mt-2 flex items-start gap-2">
			<code className="min-w-0 flex-1 rounded-sm bg-sunken p-2 text-mono-sm break-all text-ink">
				{command}
			</code>
			<Button
				variant="tonal"
				size="sm"
				onClick={() => {
					void navigator.clipboard
						.writeText(command)
						.then(() => setCopied(true))
						.catch(() => undefined);
				}}
			>
				{copied ? <Check /> : <Copy />}
				{copied
					? t("ui.common.updates.update_notification.copied")
					: t("ui.common.updates.update_notification.copy_command")}
			</Button>
		</div>
	);
};

/**
 * Prose semantics for the one place in the app that injects third-party HTML.
 *
 * Preflight resets `h1-h6` to inherited size and weight and strips list
 * markers, indent and margins, so a GitHub release note - headings and bullet
 * lists essentially always - rendered as a wall of identical lines. The
 * markdown editor carries the same set for the same reason.
 *
 * Exported because the Storybook story draws its own copy of this panel, and
 * a fixture that has drifted from the component is how a defect stays
 * invisible in a set of 420 pictures.
 */
export const RELEASE_NOTES_PROSE = [
	"[&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:text-ink",
	"[&_h1]:text-heading [&_h2]:text-heading [&_h3]:text-body [&_h4]:text-body [&_h5]:text-body-sm [&_h6]:text-body-sm",
	"[&_p]:my-1.5 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
	"[&_:is(ul,ol)]:my-1.5 [&_:is(ul,ol)]:pl-5 [&_ul_li]:list-disc [&_ol_li]:list-decimal [&_li]:my-0.5",
	/* No link rule here: `UpdateContainer` above already carries
	   `[&_a]:hover:underline`, and the copy that lived here was written
	   `hover:[&_a]:underline` - which compiles to `.cls:hover a`, so hovering
	   anywhere in the body underlined every link in the panel at once. */
	"[&_code]:rounded-xs [&_code]:bg-sunken [&_code]:px-1 [&_code]:font-mono [&_code]:text-mono-sm",
].join(" ");

/**
 * The sentence that closes a by-hand panel: what to do about the command above,
 * and what the versions mean afterwards.
 *
 * One component for both producers, because the same state has to read the same
 * from either door: the producer a plain version check reaches rendered neither
 * this sentence nor the details line, so the state a user actually walks into
 * was the thinner one (review U15). The source-build wording exists because a uv
 * tool rebuilt by `lop-update` and a checkout both report the CHECKOUT's version
 * afterwards, which may never equal the version the app offered - promising "the
 * new server version" there asks for something the install cannot deliver, on
 * the one surface that told the user to go and do work (review U12).
 */
const ManualRemedyNote = ({
	command,
	sourceBuild,
	appOwned = false,
}: {
	/** Whether a command well was rendered above this note. */
	command: boolean;
	sourceBuild: boolean;
	/**
	 * Whether the command-less install is one the APP owns.
	 *
	 * The third arm, and the reason it is a field rather than a reading of
	 * `!command`: an empty command has two producers with opposite next steps. The
	 * unclassifiable install kept the closing line below, which is honest there -
	 * the reader has the tool they installed it with, and a re-check observes the
	 * change. An install under the app's own managed tree has no such step: the
	 * sentence above it now names the one route that exists (let the app start the
	 * server itself), and this component used to append the manual panel's
	 * "then check for updates again to pick up the new server version" under it -
	 * an instruction whose antecedent had gone and whose action could not move the
	 * environment, which four presses of either control proved by producing a
	 * byte-identical screen (review round 1, UX U1; R5). So on this arm: nothing,
	 * deliberately, rather than a sentence that asks for a press that cannot help.
	 */
	appOwned?: boolean;
}) => {
	useI18nLocale();
	if (appOwned) return null;
	if (sourceBuild && !command) {
		return (
			<p className="mt-2 text-body text-ink">
				{t(
					"ui.common.updates.update_notification.this_server_follows_this_machine_s_checkout_so_there_is_no_comman",
				)}
			</p>
		);
	}
	return (
		<p className="mt-2 text-body text-ink">
			{sourceBuild
				? /*
					 * WHAT THE NAMED COMMAND DOES TO THIS INSTALL, which is the one thing this
					 * note has to get right: the sentence here used to say `lop update`
					 * "rebuilds the server from this machine's checkout", which was true of the
					 * remedy the panel then named (`lop-update`, the release owner's script)
					 * and false of the one it names now. A source-build user following it
					 * silently lost the checkout they were following, while the same panel's own
					 * Details line said the opposite (review D2, UX U2). The harness settles it:
					 * `git_snapshot_notice()` prints "this runtime was built from git; lop update
					 * will replace it with the PyPI wheel".
					 */
					t(
						"ui.common.updates.update_notification.run_this_in_a_terminal_this_install_was_built_from_this_machine_s",
					)
				: command
					? t(
							"ui.common.updates.update_notification.run_this_in_a_terminal_then_check_for_updates_again_to_pick_up_th",
						)
					: t(
							"ui.common.updates.update_notification.then_check_for_updates_again_to_pick_up_the_new_server_version",
						)}
		</p>
	);
};

/**
 * The version a by-hand panel is waiting for, in the same shape the offer uses.
 *
 * The panel that asks the user to go and do work was the only one that said no
 * version at all, so there was nothing to work towards and - with the clear rule
 * above - nothing to tell them whether they had arrived (review U17).
 */
/**
 * A version reading, when it is one a reader can be shown.
 *
 * Both version fields arrive from the main process as `string | null`, and the
 * old-server branch of the `/health` read answers the literal `"Unknown"` - so a
 * sentence built on either has to refuse that rather than print it. Mirrors
 * `isReadableVersion` on the main side; the renderer cannot import it (that
 * module is main-only) and duplicating the GRAMMAR would be a second answer to
 * "is this a version" - what is duplicated here is only the guard, and it is
 * deliberately loose: these strings are displayed, never compared.
 */
const READABLE_VERSION = /^\d+\.\d+/;

const readableVersion = (value: string | null | undefined): string | null => {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return READABLE_VERSION.test(trimmed) ? trimmed : null;
};

/**
 * The version sentence, which names BOTH readings when they disagree.
 *
 * `installVersion` is the install on disk - what an update would move - and it
 * used to be rendered alone as "the version you are currently using"
 * (`update-service.ts` used to send the install reading as `currentVersion`),
 * which is false for every state this change creates: an install that has moved
 * ahead of the daemon still serving the conversation. Settings reads that daemon,
 * so the sentence the user could check was wrong by exactly the difference the
 * update path exists to publish, and the correction lived in the mono Details
 * blob (review D3, UX U1).
 *
 * When the two readings agree the sentence does not grow: an ordinary offer reads
 * exactly as it always did.
 */
/**
 * WHETHER THIS MACHINE'S SERVER MOVES WITH THE INSTALL (UX U9, U13).
 *
 * `restartable` is the app's answer to "is the daemon serving this app one the app
 * started?", and it is the only thing that decides whether a restart is coming.
 * The plan cannot answer it - it classifies the INSTALL - and the managed arm is
 * chosen by the install's LAYOUT, so every sentence that promised a restart was
 * true only on the layout the app happens to spawn on. Two rounds of copy fixes
 * each fixed one surface and left the next one promising the same thing (the
 * offer, then the in-flight install panel), so the reading lives here and every
 * sentence that used to assume a restart asks this instead.
 *
 * `undefined` - an older main process sends no reading - takes the app-owned
 * answer: the app spawns the daemon it attaches to whenever it can, and that is
 * the state this copy was written for.
 */
const serverRestartsWithInstall = (
	info:
		| {
				restartable?: boolean;
				restartsServer?: boolean;
		  }
		| null
		| undefined,
): boolean => info?.restartsServer ?? info?.restartable !== false;

/**
 * WHAT THE CLICK COSTS, chosen by who would actually be restarted (UX U9).
 *
 * The sentence the plan carries is the app-owned one, and the plan cannot know
 * ownership: it classifies the INSTALL. On a machine where discovery adopted a
 * server, the offer therefore promised a restart and its cost - a cost that cannot
 * be incurred there, and one the app's own completion notice denies four minutes
 * later ("Local Operator does not restart a server it did not start"). So the arm
 * reads the ownership flag the event carries (`restartable`, and the press's own
 * `restartsServer` beside it) and says what happens to the server the reader is
 * talking to:
 *
 * - app-owned: the restart, before the press (review U3; the wait left this arm
 *   with the restart-leg drains, 2026-09-29, so the sentence now names the
 *   idle-switch instead - sessions still working move onto the new build when
 *   they next stop or go idle).
 * - adopted: the install moves, the server keeps serving the old build until it
 *   restarts on its own, and nothing in flight is dropped.
 * - unstated (an older main process sends no reading): see
 *   `serverRestartsWithInstall`, which owns that rule for every surface.
 */
const managedCostSentence = (info: {
	restartable?: boolean;
	remedy?: string;
}): string => {
	if (!serverRestartsWithInstall(info)) {
		return t(
			"ui.common.updates.update_notification.the_app_updates_this_install_itself_the_server_you_are_using_was_",
		);
	}
	return (
		info.remedy ??
		t(
			"ui.common.updates.update_notification.the_app_updates_this_install_and_then_restarts_the_server_it_star",
		)
	);
};

/**
 * The success notice's second line, when it has one (design §2a, 2026-09-29).
 *
 * The operator's own sentence, in the family's idle-switch voice: sessions still
 * on the old build move onto the new build when they next stop or go idle. N >= 2
 * reads "N sessions ... they will", N = 1 reads "1 session ... it will", and
 * N = 0 draws NOTHING - the notice stays exactly today's. A null count is "not
 * measured" (the producer had no readable count) and draws the numberless
 * sentence, which cannot be false; an absent field reads as null for the same
 * reason, so an older producer keeps a true sentence rather than an invented
 * zero.
 *
 * ONE TERM, ONE SENTENCE, VERBATIM (designer copy consult, 2026-09-30): the
 * update family's noun is SESSION, and these four arms are the shipped strings
 * kept verbatim. The producer's census may now be a per-RUNTIME build reading
 * (`sessionsOnOldBuildSource: "build"`), and the consult's ruling is
 * deliberate: the producer's vocabulary belongs in the payload field, never in
 * the sentence - the reader's question is "what happened to my work", and the
 * idle-switch promise is the whole reason a count is tolerable rather than
 * alarming. A count that would read "0" must stay distinct from null: a
 * measured zero draws nothing, and the numberless sentence may never stand in
 * for it.
 */
const completionSessionsLine = (
	count: number | null | undefined,
): string | null => {
	if (typeof count !== "number") {
		return t(
			"ui.common.updates.update_notification.sessions_that_are_still_running_the_old_build_will_move_onto_the_",
		);
	}
	if (count === 0) return null;
	return t("ui.common.updates.completion.sessions", {
		count,
		countText: String(count),
	});
};

const backendVersionSentence = ({
	latestVersion,
	installVersion,
	runningVersion,
}: {
	latestVersion: string;
	/** Null when the caller has no install reading. */
	installVersion?: string | null;
	/** Null when the daemon could not be read, or does not answer versions. */
	runningVersion?: string | null;
}): string => {
	const install = readableVersion(installVersion);
	const running = readableVersion(runningVersion);
	if (install && running && install !== running) {
		return t("ui.common.updates.update_notification.server_version", {
			latestversion: String(latestVersion),
			install: String(install),
			running: String(running),
		});
	}
	/*
	 * With nothing to distinguish, the sentence names the reading the panel has
	 * always named - what the reader is using, which is the daemon when both are
	 * known and either one when only one is. `latestVersion` is not interpolated
	 * unchecked: it is the published version the offer is built around.
	 */
	const shown = running ?? install;
	return shown
		? t("ui.common.updates.update_notification.server_version_v2", {
				latestversion: String(latestVersion),
				shown: String(shown),
			})
		: t("ui.common.updates.update_notification.server_version_v3", {
				latestversion: String(latestVersion),
			});
};

const ManualUpdateVersions = ({
	latestVersion,
	runningVersion,
	installVersion,
	className,
}: {
	latestVersion?: string | null;
	/** The build the server serving this app is on, when it is readable. */
	runningVersion?: string | null;
	/** The version the INSTALL on disk reports, when the caller knows it. */
	installVersion?: string | null;
	/** Spacing the caller owns when this line does not follow its usual sibling. */
	className?: string;
}) => {
	if (!latestVersion) return null;
	return (
		<p className={cn("mb-2 text-body text-ink-muted", className)}>
			{backendVersionSentence({
				latestVersion,
				installVersion,
				runningVersion,
			})}
		</p>
	);
};

export const UpdateActions = ({
	className,
	...props
}: HTMLAttributes<HTMLDivElement>) => (
	/*
	 * The action row is the widest thing in a panel, and the failure panel's three
	 * buttons do not fit the content box at 1280: measured 378px of buttons inside
	 * 368px, which put the first button's left border 8px outside every other
	 * element's 16px inset and its right border 1px past the content edge (review
	 * D11). `flex-wrap` lets the row take a second line instead of overhanging.
	 *
	 * It also fixes the narrow case the same round measured - the first button
	 * running 28px outside the window at 380px, its label clipped to "date later"
	 * - which is NOT reachable in the shipped desktop window (minWidth is 800 in
	 * `src/main/index.ts`), so it is fixed by the same change rather than being
	 * the reason for it. The by-hand panels (two 112px buttons) and the blocked
	 * panel (two buttons, 240px) fit on one line and are unaffected: wrapping only
	 * engages when something would have overflowed.
	 *
	 * EVERY NON-COMMIT BUTTON IN THESE ROWS IS `tonal`, NOT `outline` (QA round 2,
	 * Q3). The card is a floating surface - `data-lo-floating`, `shadow-overlay`,
	 * no stroke of its own - and an `outline` button drew the stroke back inside
	 * it ("Update later" rendered as a boxed control in a borderless card). The
	 * hierarchy is one `primary` (the commit) plus `tonal` for the rest, the same
	 * pairing the dialogs' `SecondaryButton` uses; `ghost` stays for the icon-only
	 * close, which is the quietest control on the card.
	 */
	<div
		className={cn("mt-6 flex flex-wrap justify-end gap-3", className)}
		{...props}
	/>
);

export const ProgressContainer = ({
	className,
	...props
}: HTMLAttributes<HTMLDivElement>) => (
	<div className={cn("mt-4 mb-2", className)} {...props} />
);

type UpdateNotificationProps = {
	/** Whether to automatically check for updates on mount */
	autoCheck?: boolean;
	/**
	 * How long a wait may run before its surface adds a status line (UX U1).
	 *
	 * The pair with the settings button's own prop: the app omits both, so the
	 * shipped delay is `SLOW_WAIT_HINT_MS`, and a test or story narrows it to
	 * milliseconds rather than sitting through twelve seconds to see the line.
	 */
	slowWaitHintMs?: number;
};

/**
 * Component that handles application update notifications
 */
export const UpdateNotification = ({
	autoCheck = true,
	slowWaitHintMs,
}: UpdateNotificationProps) => {
	useI18nLocale();
	// State for frontend update status
	const [checking, setChecking] = useState(false);
	const [updatingBackend, setUpdatingBackend] = useState(false);
	// Background convergence is not an update press in flight. Only the quiet
	// sidebar arc follows it; the reader can still check or use the app normally.
	const [convergingBackend, setConvergingBackend] = useState(false);
	const backendObservation = useRef<
		BackendObservationSubject & {
			version: string | null;
		}
	>({ version: null });
	const backendConvergence = useRef<
		| (BackendObservationSubject & {
				version: string | null;
				pressed: boolean;
		  })
		| null
	>(null);
	const [updateAvailable, setUpdateAvailable] = useState(false);
	const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
	const [downloading, setDownloading] = useState(false);
	const [downloadProgress, setDownloadProgress] = useState<ProgressInfo | null>(
		null,
	);
	const [updateDownloaded, setUpdateDownloaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/*
	 * WHICH MESSAGE the producer marked as its own copy (`authored` on a
	 * `backend-update-error` report, design round 1, D1). It is kept beside `error`
	 * rather than inside it because `setError` has a dozen other callers and a
	 * plain state setter is what the hook-dependency rule expects of them. The flag
	 * is keyed by the message it was reported with, so a later `setError(other)`
	 * from any other producer cannot inherit it: `authoredError` only applies
	 * while `error` is still that exact string.
	 */
	const [authoredError, setAuthoredError] = useState<{
		message: string;
		authored: BackendUpdateErrorReport["authored"];
	} | null>(null);
	const errorAuthored =
		authoredError !== null && authoredError.message === error
			? authoredError.authored
			: undefined;
	const [snackbarOpen, setSnackbarOpen] = useState(false);
	const [appVersion, setAppVersion] = useState<string>("unknown");
	/*
	 * The two long waits this panel can show (UX U1): the check ladder and the
	 * download stage. Called before every early return below, because the hooks
	 * order must not depend on which state renders.
	 */
	const slowCheck = useElapsedSince(
		checking,
		slowWaitHintMs ?? SLOW_WAIT_HINT_MS,
	);
	const slowDownload = useElapsedSince(
		downloading,
		slowWaitHintMs ?? SLOW_WAIT_HINT_MS,
	);
	/*
	 * The third long wait (2026-09-30): the server rollover itself. The install
	 * frame used to carry a hard-coded "This can take a minute or two" from its
	 * first second - a description of the slow path presented as the normal one -
	 * and the rollover lane's whole point is that the ordinary press is one
	 * reload away from done. The estimate moved here, behind the same threshold
	 * every other wait's hint uses: under `SLOW_WAIT_HINT_MS` the frame promises
	 * nothing about duration, and past it the reader gets the acknowledgement a
	 * stalled-looking panel owes them.
	 */
	const slowUpdate = useElapsedSince(
		updatingBackend,
		slowWaitHintMs ?? SLOW_WAIT_HINT_MS,
	);

	// State for backend update status
	/**
	 * A server update that failed, holding the main process's own reason.
	 *
	 * Deliberately its own state rather than an entry in `error`, for the reason
	 * the install refusals above are: a failure the user has to act on belongs in
	 * the panel slot. In `error` it was a 6-second toast in the opposite corner
	 * whose only control was Dismiss - and, because `error` was an early return
	 * above the offer panel, it also took **Update server** off the screen for the
	 * rest of the session (design D1, UX U1).
	 */
	const [rebuildInFlight, setRebuildInFlight] = useState(false);
	const [backendUpdateFailure, setBackendUpdateFailure] = useState<{
		/** The main process's own sentence. */
		message: string;
		/** The installer's own lines, when the failing branch had any to send. */
		installerOutput?: string;
		/**
		 * The updater's structured cause, when the backend emits one (contract
		 * 2026-10-24).
		 *
		 * HELD BESIDE `message`, not instead of it: the sentence is the app's copy and
		 * is what the panel reads, while these fields are the machine-readable half a
		 * surface can act on without parsing English. The panel does not re-compose
		 * copy from them - that would be the second author `serverUpdateFailureReason`
		 * exists to prevent - but a later surface that must branch on the kind (a
		 * restart rather than a retry, for `serve`) has it here.
		 */
		failure?: BackendUpdateFailureDetail;
		/**
		 * The update service log the failing branch wrote, when it named one.
		 *
		 * The panel's sentence points at that log, so the pointer is only honest if
		 * the surface can open it: the path is composed in the main process (the
		 * platform's user-data location, or the launch's own override) and a renderer
		 * that derived it would name the operator's file during a scratch run
		 * (review U5).
		 */
		logPath?: string;
		/**
		 * Set when this is a REFUSAL rather than a failure (design D1): the fleet did
		 * not drain and the app chose not to touch the server. The two land on the
		 * same panel and are different events, so the producer says which it sent
		 * rather than a renderer guessing it from the wording.
		 */
		refusal?: {
			because: "busy" | "unknown";
			/**
			 * How long the PRESS waited before it stopped - the same number the reading
			 * showed while it waited, not the leg's own share of it (design round 2, D9).
			 */
			waitedMs: number;
			command: string | null;
			credentialsRefused: boolean;
		};
	} | null>(null);
	const [backendUpdateAvailable, setBackendUpdateAvailable] = useState(false);
	const [backendUpdateInfo, setBackendUpdateInfo] =
		useState<BackendUpdateInfo | null>(null);
	/**
	 * The live server-update completion claim, if one is still inside its reading
	 * window: `sessionsOnOldBuild` (>= 1 draws the counted line, 0 draws none, null
	 * draws the numberless sentence via `completionSessionsLine`) plus a
	 * monotonic `id` so a second identical completion still replaces the state
	 * object and gets a full fresh window. Kept in ONE state atom with its count
	 * so the text and the timer duration can never disagree.
	 */
	const [backendCompletion, setBackendCompletion] = useState<{
		id: number;
		sessionsOnOldBuild: number | null;
	} | null>(null);
	const backendCompletionSeq = useRef(0);
	const backendCompletionDurationMs =
		backendCompletion === null
			? null
			: completionSessionsLine(backendCompletion.sessionsOnOldBuild) === null
				? SUCCESS_TOAST_DURATION_MS
				: BACKEND_COMPLETION_DETAIL_DURATION_MS;
	const dismissBackendCompletion = useCallback(
		() => setBackendCompletion(null),
		[],
	);
	/*
	 * ONE state-owned expiry for the completion claim, measured from arrival
	 * (5 s for a one-line arm, 8 s for a fleet-line arm). It runs even while an
	 * earlier return branch or the error notice keeps the toast's `FloatingAlert`
	 * unmounted, so dismissing a failure later can never resurrect an expired
	 * success. Cleanup clears the timer on dismissal, supersession or unmount, so
	 * a manual close can never leave an orphan timer that kills a later notice.
	 */
	useEffect(() => {
		if (backendCompletion === null || backendCompletionDurationMs === null)
			return;
		const timer = setTimeout(
			dismissBackendCompletion,
			backendCompletionDurationMs,
		);
		return () => clearTimeout(timer);
	}, [
		backendCompletion,
		backendCompletionDurationMs,
		dismissBackendCompletion,
	]);
	/**
	 * The two readings a finished - or refused - update left behind.
	 *
	 * Standing state rather than a toast, because both facts it carries are about a
	 * server that is still SERVING and still OLD: an install that moved onto a daemon
	 * this app adopted and deliberately did not bounce (`restarted: false`), or an
	 * attempt that landed after the app was gone (`unattended`). The completion toast
	 * said "completed successfully" over both, and the install being latest means no
	 * later check ever re-offers the update, so nothing else on any surface corrects
	 * it (reviews R1-3, UX U1/U6, QA Q-1/Q-2).
	 */
	const [backendSkewNotice, setBackendSkewNotice] = useState<
		| (BackendObservationSubject & {
				/** The install on disk, and the build the server is actually on. */
				installVersion: string | null;
				runningVersion: string | null;
				/** The install moved but nothing restarted the daemon serving this app. */
				notRestarted: boolean;
				/** The attempt landed while no app was watching it (UX U6). */
				unattended: boolean;
				/**
				 * Whether the check that raised this notice READ the published release.
				 *
				 * False is the offline path (QA round 3, Q3-1): the pair is measured locally, so
				 * an offline machine can still be told its daemon is a build behind, but nothing
				 * on that pass compared the install against a release - so the sentence may not
				 * call the install current. Defaults to true: a producer that does not say read
				 * it, which is every other arrival here.
				 */
				releaseRead: boolean;
				/**
				 * Whether the app may restart the daemon that is behind.
				 *
				 * It decides the "what to do" line, and the two cases are opposite: an owned
				 * daemon is the app's to bounce (so the reader has an action), while an adopted
				 * one is not (so the sentence is a fact about what to expect). Defaults to true
				 * - a producer that does not say is the app's own daemon.
				 */
				restartable: boolean;
				/**
				 * Whether the environment this app's update path moves is its OWN managed one.
				 *
				 * The SECOND ownership reading, and it is not the same question as
				 * `restartable`: that one asks who started the DAEMON (true on a global install
				 * the app spawned a daemon from), while this one asks whose INSTALL the press
				 * would move. The panel's control is a publish-and-restart that only the
				 * app-owned arm performs, so the control takes both (design D5). Absent is NOT
				 * a yes here, unlike `restartable`: an action needs a stated reason to exist.
				 */
				appOwnedEnvironment: boolean;
				/**
				 * Which fact the panel is stating, which decides its heading and its first
				 * paragraph: a landed update onto a daemon that did not move (`landed`), an
				 * install already current whose daemon trails it (`up-to-date`), or the app's
				 * own restart that left the server with no reading at all (`restart-failed`,
				 * UX U1).
				 */
				kind: "landed" | "up-to-date" | "restart-failed";
		  })
		| null
	>(null);
	/**
	 * The skew the user has already waved away, by reading.
	 *
	 * A daemon this app did not start keeps trailing the install, so every non-silent
	 * check re-reports the same pair; without this the panel would re-open on a state
	 * the user has read and dismissed, which is the nagging shape the offer's own
	 * defer rule exists to avoid. Keyed by the two readings, so a NEW skew still
	 * speaks.
	 */
	const dismissedSkewRef = useRef<string | null>(null);
	/** Which phase the running update is in, announced as it changes (UX U4). */
	const [backendUpdatePhase, setBackendUpdatePhase] = useState<
		"draining" | "installing" | "restarting" | null
	>(null);
	/**
	 * How long the press has been waiting for the fleet, in milliseconds.
	 *
	 * THE ONE THING THAT MOVES ON A DRAINING FRAME (design D3). The wait can run to
	 * ten minutes while the panel is otherwise byte-identical from the first second
	 * to the last - same heading, same rule, same ink - so a reader cannot tell a
	 * working wait from a hung app. The main process logs this number already; the
	 * panel had none of it. Null when no wait has been reported (every other phase,
	 * and an older producer).
	 */
	const [backendUpdateWaitedMs, setBackendUpdateWaitedMs] = useState<
		number | null
	>(null);
	const [manualUpdateRequired, setManualUpdateRequired] = useState(false);
	const [manualUpdateInfo, setManualUpdateInfo] =
		useState<ManualUpdateInfo | null>(null);
	/**
	 * What the by-hand panel is waiting for, and whether that install can reach it.
	 *
	 * Held so the panel can clear itself when the server stops being behind the
	 * version it named: the panel's own copy says to run the command and check
	 * again, and it used to stay up afterwards until the user pressed Dismiss
	 * (review U2). Both facts travel in the manual-required event now - it used to
	 * carry neither, so the target was reconstructed from whatever offer happened
	 * to precede it (reviews U12, U17) - but the clear decision is made inside a
	 * listener registered once, so they are kept in a ref as well as in state.
	 */
	const manualUpdateExpectationRef = useRef<ManualUpdateExpectation>({
		target: null,
		sourceBuild: false,
	});
	/**
	 * Whether THIS server-update attempt has already been answered by an event, and
	 * whether one is running at all.
	 *
	 * A failed `update-backend` is reported twice over: once on
	 * `backend-update-error`, and once by the invoke resolving `false`. Both are
	 * true statements about one failure, so the attempt records that a terminal
	 * event arrived - completed, error, or the by-hand panel replacing the panel -
	 * and the resolved value is only read when nothing did. The ref is per attempt
	 * (rewritten when the button is pressed) so a late event from an earlier
	 * attempt cannot silence, or double-report, the one in flight.
	 *
	 * `inFlight` no longer decides WHICH surface a report lands on - the phase on the
	 * report does that (see the listener below) - but it still gates the failure
	 * panel, because a report about an attempt this panel did not start belongs to
	 * the surface that did. What the flag keeps honest is the ENDING: only an event
	 * that answers this panel's own attempt may clear the in-flight flags or claim
	 * the attempt is over, so a check's failure can no longer end "Checking for
	 * updates" early or mark an idle attempt terminal (review R1-2). A check-time
	 * message still reaches the user: it takes the toast.
	 */
	const backendUpdateAttemptRef = useRef<{
		terminal: boolean;
		inFlight: boolean;
	}>({ terminal: false, inFlight: false });

	/** True while `Install now` has been pressed and the pre-flight is running. */
	const [installing, setInstalling] = useState(false);

	/**
	 * Which step the pressed install is on, and what just landed.
	 *
	 * The pre-quit work is the longest wait this surface ever shows (a `codesign`
	 * over the installed bundle, a full extraction and a seal probe), so this line -
	 * not the button - is what says which of those is happening (UX U5, U8). The
	 * affirmation is the other half of the same change: a fast install's window is
	 * seconds, so the app coming back no longer tells the user their update went in
	 * (UX U4).
	 *
	 * Reset at the start of every attempt (see `installUpdate`): this state outlives
	 * a refused attempt, and a second press that rendered the previous attempt's
	 * last step until the first event arrived would be naming a step nobody asked
	 * about - the same rule the copy module states for an unknown phase.
	 */
	const [installPhase, setInstallPhase] = useState<
		"verifying" | "staging" | "starting" | null
	>(null);
	const [installSucceeded, setInstallSucceeded] = useState<string | null>(null);

	const setCombinedOffer = useCombinedUpdateSurface((state) => state.setOffer);
	const combinedOffer = useCombinedUpdateSurface((state) => state.offer);
	const combinedReview = useCombinedUpdateSurface((state) => state.review);
	const [combinedProgress, setCombinedProgress] =
		useState<CombinedProgress | null>(null);
	const [combinedFailure, setCombinedFailure] =
		useState<CombinedFailure | null>(null);
	const combinedActive = useRef(false);
	const combinedIsCurrent =
		combinedReview !== null &&
		combinedOffer?.targets.app === combinedReview.targets.app &&
		combinedOffer.targets.server === combinedReview.targets.server;
	const combinedDisplayFailure =
		combinedFailure ??
		(combinedProgress === null && !combinedIsCurrent ? "offer_changed" : null);
	const focusOnCombinedClose = useRef<ReturnType<
		typeof combinedTriggerId
	> | null>(null);
	useEffect(() => {
		const triggerId = focusOnCombinedClose.current;
		if (combinedReview || !triggerId) return;
		focusOnCombinedClose.current = null;
		// A notice trigger remounts when the individual notice returns. A server
		// success can retire it altogether; fall back to the remaining update action.
		(
			document.getElementById(triggerId) ??
			document.querySelector<HTMLElement>(
				"[data-combined-update-return] button:not([role])",
			) ??
			document.querySelector<HTMLElement>("[data-update-notice] button")
		)?.focus();
	}, [combinedReview]);
	const dismissCombined = () => {
		if (combinedActive.current) return;
		const state = useCombinedUpdateSurface.getState();
		focusOnCombinedClose.current = state.origin
			? combinedTriggerId(state.origin)
			: null;
		setCombinedFailure(null);
		state.close();
	};
	const confirmCombined = async () => {
		if (
			combinedActive.current ||
			!combinedReview ||
			!combinedIsCurrent ||
			combinedDisplayFailure
		)
			return;
		combinedActive.current = true;
		setCombinedProgress({ phase: "download" });
		let handedOff = false;
		try {
			const result = await window.api.updater.installCombinedUpdate(
				combinedReview.targets,
			);
			handedOff = result.status === "handoff";
			if (result.status !== "handoff") setCombinedFailure(result.status);
		} catch {
			setCombinedFailure("request_failed");
		} finally {
			if (!handedOff) {
				combinedActive.current = false;
				setCombinedProgress(null);
			}
		}
	};
	useEffect(() => {
		if (
			!window.api?.updater?.installCombinedUpdate ||
			!updateInfo ||
			!(updateAvailable || updateDownloaded) ||
			!backendUpdateAvailable ||
			!backendUpdateInfo?.combinedInstallable ||
			downloading ||
			installing ||
			updatingBackend
		) {
			setCombinedOffer(null);
			return;
		}
		const appNotes =
			typeof updateInfo.releaseNotes === "string"
				? updateInfo.releaseNotes
				: updateInfo.releaseNotes?.find(
						(notes) => notes.version === updateInfo.version,
					)?.note;
		setCombinedOffer({
			targets: {
				app: updateInfo.version,
				server: backendUpdateInfo.latestVersion,
			},
			appNotes: appNotes?.trim() || null,
			serverNotes:
				notesForOffer(
					backendUpdateInfo.releaseNotes,
					backendUpdateInfo.latestVersion,
				)?.summary ?? null,
		});
	}, [
		backendUpdateAvailable,
		backendUpdateInfo,
		downloading,
		installing,
		setCombinedOffer,
		updateAvailable,
		updateDownloaded,
		updateInfo,
		updatingBackend,
	]);
	useEffect(
		() => () => {
			setCombinedOffer(null);
			useCombinedUpdateSurface.getState().close();
		},
		[setCombinedOffer],
	);

	// Install refusals, an install that never completed, and an install that is
	// still running. Kept apart from each other because only one of them is a
	// failure, and only one of them has an install still to save.
	const [installBlocked, setInstallBlocked] =
		useState<InstallBlockedInfo | null>(null);
	/*
	 * The disk-image refusal's one-click fix. `moving` disables the button while
	 * Electron copies the bundle (the app relaunches from Applications on
	 * success, so there is no success state to render); `moveOutcome` is what
	 * main returned when the move was declined or failed: the localized
	 * sentence, the reason (an `exists*` reason means pressing again can never
	 * succeed, so the button is disabled - design D3) and the machine detail
	 * for the details disclosure (D6). It belongs to ONE refusal: it is reset
	 * whenever a block arrives or is dismissed (D4), so a later refusal never
	 * opens with an old failure already showing.
	 */
	const [moving, setMoving] = useState(false);
	const [moveOutcome, setMoveOutcome] = useState<{
		message: string;
		reason: string;
		detail?: string;
	} | null>(null);
	const moveCannotSucceed =
		moveOutcome?.reason === "exists" ||
		moveOutcome?.reason === "exists-and-running";
	const [installFailed, setInstallFailed] = useState<InstallFailedInfo | null>(
		null,
	);
	const [installInFlight, setInstallInFlight] =
		useState<InstallInFlightInfo | null>(null);

	// Access the deferred updates store
	const { shouldShowUpdate, deferUpdate } = useDeferredUpdatesStore();

	/*
	 * The unsolicited notice's own state (issue #672). The OFFER stays in this
	 * component - it is what the card draws - and this store holds the facts the
	 * other half needs: which surfaces have a release waiting, what each is being
	 * read against, and whether the detail is open. The indicator is drawn in the
	 * window's own chrome (`ChatLayout`), so the two halves sit on either side of
	 * the tree and cannot share component state.
	 *
	 * `detailOpen` is what the two offer cards below are gated on: the fixed card
	 * is now the answer to a question somebody asked - an explicit check from
	 * Settings, or a press on the indicator - while the app's own periodic news is
	 * the quiet band. Everything a user deliberately entered (a download in
	 * flight, the ready-to-install state, a failure, the by-hand panel) is NOT
	 * gated and reads exactly as it did.
	 */
	const detailOpen = useUpdateNoticeStore((state) => state.detailOpen);
	const noteQuietOffer = useUpdateNoticeStore((state) => state.noteQuietOffer);
	const clearQuietOffer = useUpdateNoticeStore(
		(state) => state.clearQuietOffer,
	);
	const clearSurface = useUpdateNoticeStore((state) => state.clearSurface);
	const closeDetail = useUpdateNoticeStore((state) => state.closeDetail);
	const noteRunningVersion = useUpdateNoticeStore(
		(state) => state.noteRunningVersion,
	);
	const noteInFlight = useUpdateNoticeStore((state) => state.noteInFlight);
	const noteDownloadPercent = useUpdateNoticeStore(
		(state) => state.noteDownloadPercent,
	);

	/*
	 * THE FOOT ICON'S IN-FLIGHT STATE (2026-09-30). The icon lives in the sidebar
	 * and cannot see this component's state, so the two facts its arc needs are
	 * mirrored into the notice store while they are true - and only while they
	 * are: the effects run on every flip, and the cleanup is not needed because
	 * each effect states the CURRENT fact rather than a transition. `installing`
	 * rides with `downloading`: from the user's side the app bundle's download
	 * and its install are one continuous wait, and there is no cancel in either
	 * half (the consult's one non-interactive arm).
	 */
	useEffect(() => {
		noteInFlight(UpdateType.UI, downloading || installing);
	}, [downloading, installing, noteInFlight]);
	useEffect(() => {
		noteInFlight(UpdateType.BACKEND, updatingBackend || convergingBackend);
	}, [updatingBackend, convergingBackend, noteInFlight]);
	/*
	 * The percent travels separately from the flag because it arrives at its own
	 * cadence (a `download-progress` per chunk): null while nothing is measured,
	 * so the arc's name never says "0%" about a download whose first progress
	 * event has not landed.
	 */
	useEffect(() => {
		noteDownloadPercent(
			UpdateType.UI,
			downloading && downloadProgress
				? Math.round(downloadProgress.percent)
				: null,
		);
	}, [downloading, downloadProgress, noteDownloadPercent]);

	// Keep a ref to the latest backendUpdateInfo for use in event handlers
	const backendUpdateInfoRef = useRef<BackendUpdateInfo | null>(null);
	useEffect(() => {
		backendUpdateInfoRef.current = backendUpdateInfo;
	}, [backendUpdateInfo]);

	useEffect(() => {
		window.api.systemInfo
			.getAppVersion()
			.then((version) => setAppVersion(version))
			.catch(() => setAppVersion("unknown"));
	}, []);

	/*
	 * The version the app channel is being read AGAINST, for the indicator's
	 * segment gate.
	 *
	 * Pushed here rather than captured where an offer arrives, and that is the
	 * whole reason the gate is derived at read time (see the store's header): the
	 * launch check can offer a release before this IPC read answers, and a verdict
	 * stamped in at that moment would be decided against `"unknown"` - an
	 * unorderable reading, so a real update would stay silent for the session.
	 * This effect re-runs when the read lands, and the indicator picks the offer up
	 * with no re-raise.
	 */
	useEffect(() => {
		noteRunningVersion(UpdateType.UI, appVersion);
	}, [appVersion, noteRunningVersion]);

	/*
	 * THE CARD HANDS FOCUS BACK ITSELF (review U2), and it lives HERE because this
	 * component owns the store the band reads: the effect runs in the commit that
	 * closed the detail, so the band's item is already in the DOM by the time a
	 * passive effect can query for it - which the card, unmounting, cannot do for
	 * itself. The band's item for the surface is the landmark the press came from; a
	 * detail opened by a check under a segment that withholds the item has none, and
	 * there the focus simply leaves the card (the settings control the user pressed
	 * is a fixed landmark on that route and keeps its own focus).
	 */
	const openDetailsRef = useRef<readonly UpdateType[]>([]);
	useEffect(() => {
		const open = NOTICE_SURFACES.filter((type) => detailOpen[type]);
		/*
		 * THE SURFACE WHOSE DETAIL JUST CLOSED, not the first item in the band
		 * (reviews R10 and UX U11, found independently). The selector used to be
		 * unscoped, so with both surfaces offering the hand-back landed on whichever
		 * item `NOTICE_SURFACES` lists first (the app's) rather than the one the press
		 * came from: focus stayed inside the band, but the reader's next Tab or Enter
		 * then operated the OTHER surface's control - a defect in exactly the flow this
		 * PR added. A SWITCH IS NOT A CLOSE, which is why this compares the two SETS
		 * and not one boolean, and why it also requires that nothing remains open
		 * (U13): when the detail moves from one surface to the other
		 * (pressing the other band item), nothing is handed back - the press is the
		 * reader's own and the card it opened has already taken focus.
		 *
		 * A DETAIL WITH NO ITEM TO RETURN TO STILL HAS NONE. A check opened under a
		 * segment that withholds the band item (the loud path, which answers whatever
		 * the preference says) finds no landmark here, and there the focus simply
		 * leaves the card - the settings control the user pressed is a fixed landmark
		 * on that route and keeps its own focus.
		 *
		 * `typeof document` GUARDED, and that is not defensive decoration: this
		 * component is mounted by the repo's DOM-LESS desktop harnesses too
		 * (`scripts/update-affirmation.test.mjs` is a hand-rolled renderer with no
		 * jsdom), where a bare `document` in an effect is a ReferenceError thrown from
		 * somebody else's click - which is how a fix in this file has broken another
		 * suite before. The band simply is not there to focus in that world.
		 */
		const closed = openDetailsRef.current.filter(
			(type) => !open.includes(type),
		);
		/*
		 * A TRUE CLOSE ONLY: something closed AND nothing is open now (review U13).
		 * `closed` alone is non-empty on a SWITCH too - the surface that gave way is
		 * "closed" - and handing focus back then ejected it from the card the press
		 * had just opened onto the band item of the surface it left (both directions
		 * reproduced), the exact defect R10/U11 were raised about, in the path they
		 * did not cover. On a switch the newly opened card's own focus effect has
		 * already put focus where the reader wants it.
		 *
		 * `closed[0]` IS DETERMINISTIC AND ALSO UNREACHABLE AS AN ARBITRARY CHOICE
		 * (review R15): the store lets one surface hold the detail (`openDetail`
		 * closes the other), so at most one surface can close per batch; with two it
		 * would be `NOTICE_SURFACES` order, since both arrays derive from it.
		 */
		if (
			closed.length > 0 &&
			open.length === 0 &&
			typeof document !== "undefined"
		) {
			document
				.querySelector<HTMLElement>(
					`[data-update-indicator-open="${closed[0]}"]`,
				)
				?.focus();
		}
		openDetailsRef.current = open;
	}, [detailOpen]);

	/**
	 * One verdict for one update-path message, on whichever channel it arrived.
	 *
	 * WHY ONE FUNCTION. The same failure reaches this component twice - as the
	 * `update-error` event and as the rejection of the invoke the check was made
	 * through, because electron-updater emits on the updater AND rethrows - and
	 * the two producers used to decide its fate with DIFFERENT rules in the same
	 * state slot: the event path routed the legacy "manually" wording to the
	 * by-hand panel and showed everything else, while the invoke path silenced a
	 * missing release artifact and prefixed everything else with its own spelling
	 * of the failure. Which text the reader got was therefore a race between two
	 * channels carrying one failure, and a failure silenced on one channel could
	 * be painted by the other. Both callers ask this function now, so a message
	 * has ONE fate (`updateMessageFate`) and one spelling.
	 *
	 * Returns true when the message was SHOWN, so a caller can clear the flags
	 * that describe a check it was waiting on.
	 */
	const reportUpdateMessage = useCallback((message: string): boolean => {
		switch (updateMessageFate(message)) {
			case "muted":
				/*
				 * A release with no artifact for this build is a known non-failure, so
				 * it is logged rather than painted - the same silence on both channels
				 * now, instead of on whichever one the renderer happened to observe.
				 */
				console.warn(
					`Update check reported no artifact for this build: ${message}`,
				);
				return false;
			default:
				setError(message);
				setSnackbarOpen(true);
				return true;
		}
	}, []);

	/**
	 * Check for updates.
	 *
	 * `manual` marks a check the user asked for. It travels to the main process so
	 * an explicit check can re-offer a release whose artifact failed verification:
	 * two of the refusal panels tell the user to free space or re-download and
	 * then check again, and with the suppression applied to every check that
	 * remedy was inert for the rest of the session (reviews R3, U3).
	 */
	/**
	 * Open the release detail for a surface that has a release waiting, if it has one.
	 *
	 * THE LOUD STEP, FOR CHECKS THAT HAVE NO VERDICT TO READ (review R2, issue #672).
	 * The settings button reads `check-for-all-updates`' own verdict; the three
	 * checks that call `checkForUpdates` get back the updater's raw result instead,
	 * so their answer is the STORE's: main emits `update-available` when the check
	 * finds a release and `update-not-available` when it does not, and only a check
	 * the user asked for forwards that second event (a periodic check's forwarder is
	 * swapped out in the main process), so a waiting offer here IS this check's
	 * finding. Read with `getState()` rather than from the render's closure because
	 * the answer must be the one that stands when the check SETTLES - the offer
	 * arrives on its own event, after the render that started the check.
	 *
	 * Every user-pressed check has to take this step or it answers with silence: a
	 * failure panel on "Breaking changes only" whose "Check for updates" press found
	 * a patch release would drop the panel (the offer supersedes the failure notice)
	 * and put the band away too, behind the segment gate - a press whose only visible
	 * effect is that what the user was reading disappeared.
	 */
	const openDetailForWaitingOffer = useCallback((type: UpdateType) => {
		const store = useUpdateNoticeStore.getState();
		/*
		 * THE OFFER IS THE LICENCE, not the verdict (review R9). A verdict reading
		 * `available` is main's reading of the release feed, not a fact this renderer
		 * holds: a version the user already DEFERRED still reads `available` there,
		 * because the gate that decides whether the app speaks about it is
		 * `shouldShowUpdate` on THIS side - so the deferral path never called
		 * `noteQuietOffer`, no offer is recorded, and there is nothing on screen to
		 * open. Opening anyway left a `detailOpen` with no offer behind it, and the
		 * card's guards read `detailOpen` alone (`:2911`, `:3340`) - so the card the
		 * user had already answered painted itself, unsolicited, on the next offer for
		 * that surface. Requiring a recorded offer is also exactly the deferral rule,
		 * because a deferred release is one whose offer was never recorded.
		 */
		if (store.offers[type] === null) return;
		/*
		 * AND ONE CARD AT A TIME (review R9b) - which is now the store's own rule
		 * (review R14): `openDetail` closes the other surface as it opens this one, so
		 * this step, the band's press and the settings button's check all inherit it
		 * rather than each re-stating it. Both channels can report available in one
		 * check - the whole point of the aggregate - and the two cards are
		 * `fixed top-4 end-4 z-50` in a single early-return chain, so two open flags
		 * painted one card and QUEUED the other. The surface that gives way keeps its
		 * OFFER, so it comes back as a band item rather than disappearing. The last
		 * one this check opens holds the card - "show what the press was about", the
		 * band's rule too.
		 */
		store.openDetail(type);
	}, []);

	const checkForUpdates = useCallback(
		async (options?: { manual?: boolean; keepFailure?: boolean }) => {
			try {
				setChecking(true);
				/*
				 * A CHECK THE FAILURE CARD ITSELF STARTED DOES NOT BLANK THE CARD: it stays
				 * up with its own button in the in-progress state while the app's 1 s + 3 s
				 * retry ladder runs, because clearing `error` first unmounted it for those
				 * four seconds with nothing else on screen saying a check was running - so a
				 * person could not tell "it is working" from "it is fixed" (UX round 2, U7).
				 * A check that SUCCEEDS clears it below; every other caller still starts from
				 * a clean box.
				 */
				if (options?.keepFailure !== true) setError(null);
				await window.api.updater.checkForUpdates(
					/*
					 * The reporting fact is forwarded as it always was, and NOTHING ELSE:
					 * `keepFailure` is this component's own bookkeeping, and a payload that
					 * carries it would be a second thing for main to read and ignore.
					 */
					options?.manual === undefined
						? undefined
						: { manual: options.manual },
				);
				if (options?.keepFailure === true) setError(null);
				/*
				 * And the verdict, for a check the user asked for - the same loud step the
				 * settings button takes (review R2). The app channel is the only one this
				 * check reads, so only its own surface can be opened by it.
				 */
				if (options?.manual === true) {
					openDetailForWaitingOffer(UpdateType.UI);
				}
			} catch (err) {
				/*
				 * ONLY A CHECK THE USER ASKED FOR REPORTS (the operator's rule of
				 * 2026-09-16). This callback serves two callers: the mount effect, which
				 * is the app's own start-up check, and the panels' buttons. A start-up
				 * check's failure is logged by main and shown nowhere - and the defer
				 * listeners above mean the mount check still gets its events, so nothing
				 * about stale state changes here.
				 */
				if (options?.manual !== true) return;
				/*
				 * The SAME verdict as the `update-error` event path above, on the same
				 * string: this rejection and that event are two reports of one failure
				 * (electron-updater emits and rethrows), so the rules that decide
				 * whether the reader is told - and what they are told - are one rule.
				 * The artifact wording used to be silenced here ALONE, while the same
				 * failure arriving as an event painted the alert, which is the race
				 * this closes.
				 *
				 * The invoke envelope and the nested `Error: ` prefixes come off in one
				 * call (`updateMessageOf`): Electron wraps a rejection as `Error invoking
				 * remote method '<channel>': <error>`, which is wire framing rather
				 * than a message, and it used to reach the reader with its `Error: `
				 * inside it.
				 */
				const errorMessage = updateMessageOf(err);
				if (updateMessageFate(errorMessage) === "muted") {
					setUpdateAvailable(false);
					setUpdateInfo(null);
				}
				reportUpdateMessage(errorMessage);
			} finally {
				setChecking(false);
			}
		},
		[openDetailForWaitingOffer, reportUpdateMessage],
	);

	/**
	 * Re-check the *server*, for the panel whose copy says to.
	 *
	 * That panel's button used to call the UI-only check, so the action it named
	 * could not observe the thing it was about, and after the user did upgrade the
	 * server the panel stayed up anyway (review U2).
	 */
	const checkForAllUpdates = useCallback(async () => {
		try {
			setChecking(true);
			setError(null);
			const verdict = await window.api.updater.checkForAllUpdates({
				manual: true,
			});
			/*
			 * THE SAME LOUD STEP AS THE SETTINGS BUTTON (review R2): a check the user
			 * pressed reports what it found, on either channel, whatever the followed
			 * segment says - and this one can find on BOTH, which is why it reads the
			 * verdict rather than the store. The two panels that reach here (the by-hand
			 * command panel and the backend failure panel) used to send the user to a
			 * check whose own finding could not appear anywhere.
			 *
			 * THE VERDICT IS THE QUESTION, NOT THE ANSWER (review R9). It says what the
			 * RELEASE FEED holds, not what this renderer is holding: a release the user
			 * already deferred still reads `available` here, and opening a card for it
			 * either painted something the user had answered (via a `detailOpen` left set
			 * with no offer behind it) or queued a second card behind the first. So both
			 * lines take the same helper the single-channel checks take, which requires a
			 * recorded offer and keeps one card on screen.
			 */
			if (verdict.app === "available") {
				openDetailForWaitingOffer(UpdateType.UI);
			}
			if (verdict.server === "available") {
				openDetailForWaitingOffer(UpdateType.BACKEND);
			}
		} catch (err) {
			// The same verdict as every other check producer (see
			// `reportUpdateMessage`), on the message `updateMessageOf` unwraps.
			reportUpdateMessage(updateMessageOf(err));
		} finally {
			setChecking(false);
		}
	}, [openDetailForWaitingOffer, reportUpdateMessage]);

	// Download the update
	const downloadUpdate = useCallback(async () => {
		try {
			setDownloading(true);
			setError(null);
			await window.api.updater.downloadUpdate();
		} catch (err) {
			setError(
				t("ui.common.updates.update_notification.error_downloading_update", {
					detail: String(updateMessageOf(err)),
				}),
			);
			setDownloading(false);
			setSnackbarOpen(true);
		}
	}, []);

	/**
	 * Install the update.
	 *
	 * The pre-flight behind this call can run `codesign` over a 1 GiB bundle and
	 * hash a 350 MB artifact, and the panel used to look untouched with its
	 * primary button still live for those seconds - so the natural response to
	 * "nothing happened" was a second click, which re-entered the pre-flight and
	 * could spawn a second watchdog (review U5). The panel now shows a pending
	 * state, and the main process holds the concurrency guard.
	 */
	const installUpdate = useCallback(async () => {
		setInstalling(true);
		setError(null);
		// The previous attempt's last step, if it had one: a phase is a fact about ONE
		// attempt, and this state survives a refusal (UX U8).
		setInstallPhase(null);
		try {
			const started = await window.api.updater.quitAndInstall();
			if (!started) {
				// Ordinary refusals keep their own UI. Lease contention rejects instead
				// so this action's catch is the only messenger.
				setInstalling(false);
			}
		} catch (err) {
			setInstalling(false);
			setError(
				t("ui.common.updates.update_notification.error_starting_the_update", {
					detail: String(updateMessageOf(err)),
				}),
			);
			setSnackbarOpen(true);
		}
	}, []);

	/**
	 * Quit so an install that is already running can finish.
	 *
	 * What the in-flight panel's primary action calls, and it is a plain quit
	 * rather than `Install now`: the install is already under way, and Squirrel
	 * abandons it while an instance of the app is running. Nothing is set here
	 * first, because the app is on its way out and a state update for a window
	 * that is closing is a lie about what the user will see.
	 */
	const quitForInFlightInstall = useCallback(async () => {
		try {
			await window.api.updater.quitForUpdateInstall();
		} catch (err) {
			setError(
				t(
					"ui.common.updates.update_notification.error_quitting_for_the_update",
					{ detail: String(updateMessageOf(err)) },
				),
			);
			setSnackbarOpen(true);
		}
	}, []);

	const moveToApplications = useCallback(async () => {
		setMoving(true);
		setMoveOutcome(null);
		try {
			const result = await window.api.updater.moveToApplications();
			if (!result.ok)
				setMoveOutcome({
					message: result.message,
					reason: result.reason,
					detail: result.detail,
				});
		} catch {
			setMoveOutcome({
				message: t("ui.updates.disk_image.move_failed"),
				reason: "failed",
			});
		} finally {
			setMoving(false);
		}
	}, []);

	/** Open a remedy's page in the user's browser. */
	const openRemedyUrl = useCallback((url: string | undefined) => {
		if (!url) return;
		void window.api.openExternal(url);
	}, []);

	/**
	 * Answer the attempt in flight, if there is one.
	 *
	 * Every terminal event for a server update goes through here, so the two facts
	 * the ref carries - the attempt is over, and nothing is running now - are set in
	 * one place. Without the second, a check that failed minutes after an update
	 * completed would still look like an in-flight attempt and would paint a failure
	 * panel over the success notice.
	 */
	const answerBackendUpdateAttempt = useCallback(() => {
		const attempt = backendUpdateAttemptRef.current;
		if (!attempt.inFlight) return false;
		attempt.terminal = true;
		attempt.inFlight = false;
		return true;
	}, []);

	/**
	 * Checks can finish after a promotion or after a more recent check. Reject
	 * those readings before they can clear a newer notice, or re-raise one that
	 * an authoritative equality already retired.
	 */
	const acceptBackendObservation = useCallback(
		(
			reported: string | null,
			id?: number,
			scope?: string,
			endsMatchingConvergence = false,
		) => {
			const observed = backendObservation.current;
			const version = readableVersion(reported);
			// Legacy events have no place in the ordered stream. Let them report
			// measured skew, but never let them authorize settling a scoped notice.
			if (id === undefined) return true;
			if (observed.observationId !== undefined && id <= observed.observationId)
				return false;
			// Versions order ordinary readings of one install. A newer deadline
			// for the pending promotion can report a real rollback of `current`.
			// The ID still orders it; the version floor must not keep progress alive.
			if (
				!endsMatchingConvergence &&
				scope &&
				scope === observed.installScope &&
				version &&
				observed.version &&
				!atLeastVersion(version, observed.version)
			)
				return false;
			backendObservation.current = {
				observationId: id,
				installScope: scope,
				version,
			};
			return true;
		},
		[],
	);

	// Both completion paths use the same nonmodal, non-focus-taking affirmation.
	// Expiry belongs solely to the `backendCompletion` state effect above (measured
	// from arrival); a fresh `id` makes even an identical payload a new notice.
	const affirmBackendUpdate = useCallback(
		(sessionsOnOldBuild: number | null) => {
			backendCompletionSeq.current += 1;
			setBackendCompletion({
				id: backendCompletionSeq.current,
				sessionsOnOldBuild,
			});
			setSnackbarOpen(true);
		},
		[],
	);

	/**
	 * Put an install/running skew on screen, unless the user has already read it.
	 *
	 * THE ONE PLACE the skew is rendered, for three arrivals: a landed update onto a
	 * daemon the app adopted (R1-3, U1), a check whose install is current while its
	 * daemon is not (Q-1), and an attempt that landed after the app was gone (U6).
	 * All three are the same fact - the install on disk is not the build serving this
	 * conversation - and the same consequence: only a restart of that process closes
	 * the gap, and the app deliberately does not restart a daemon it did not start.
	 * A FOURTH arrival rides it and is a different fact on the same surface: the
	 * app's own restart finished and the server did not come back, which has a
	 * consequence of its own (no reading is obtainable until it is running) and its
	 * own heading, and which must not degrade into the success toast (UX U1).
	 *
	 * DEDUPED BY READING: a daemon nobody restarts keeps trailing the install, so
	 * every non-silent check re-reports the identical pair. Re-opening a panel the
	 * user has dismissed for a fact they have already read is the nagging shape the
	 * offer's own defer rule exists to avoid, while a NEW reading still speaks.
	 */
	const announceBackendSkew = useCallback(
		(
			notice: BackendObservationSubject & {
				installVersion: string | null;
				runningVersion: string | null;
				notRestarted: boolean;
				unattended: boolean;
				restartable: boolean;
				releaseRead: boolean;
				appOwnedEnvironment: boolean;
				kind: "landed" | "up-to-date" | "restart-failed";
			},
		): boolean => {
			const install = readableVersion(notice.installVersion);
			const running = readableVersion(notice.runningVersion);
			/*
			 * SILENT UNLESS THERE ARE TWO READINGS THAT DIFFER, which is the rule the skew
			 * sentence itself was built on when it lived in the main process: a clause
			 * about a daemon built on a missing reading invents a disagreement, and one
			 * built on two EQUAL readings is a false alarm - the panel would head a
			 * machine where install and daemon are both 0.56.2 with "The server is on an
			 * older build than the install". This rig produced exactly that (a check that
			 * follows an already-current install carries `runningVersion` equal to
			 * `version`), which is why the guard is here rather than at each caller: the
			 * three arrivals are one sentence, and the sentence is silent unless it has
			 * something to say.
			 *
			 * NO ARRIVAL IS EXEMPT, and the unattended one is why that is now stated
			 * rather than assumed (UX U14). It used to be: its running reading travelled
			 * as null BY CONSTRUCTION, so the guard would have muted the one news the
			 * event carried. The producer reads the serving daemon now, so the exemption
			 * has the opposite effect - on the ordinary graceful-quit path the app comes
			 * back and starts its daemon from the landed install, both readings agree,
			 * and the exemption was the only thing painting "The server is on an older
			 * build than the install" over a machine whose Settings row read the new
			 * version one second later. A reading that cannot be taken is silence for
			 * the same reason: this panel may not claim a skew it cannot see.
			 *
			 * ONE KIND IS THE EXCEPTION, and it is not really one (UX U1). "The app's own
			 * restart finished and the server did not answer" is a fact the app
			 * established by performing the restart ITSELF - `start()` failed, or the
			 * health probe after it never came back - so the reading is missing BECAUSE of
			 * the news rather than for want of one: the truth of this arm is that nothing
			 * is serving the conversation. Declining here sent the completion to its
			 * fall-through success toast ("Server update completed successfully") about a
			 * server that is not running, which is the one sentence the whole line of work
			 * exists to remove. So the arm states its own fact and needs no comparison;
			 * a readable reading that also DIFFERS is still the ordinary skew, and one
			 * that AGREES with the install is still silence, because then the server did
			 * answer onto the new build and nothing is wrong.
			 *
			 * AND ONLY WHEN THE SERVER IS THE OLDER SIDE (review round 2, T1's back half).
			 * The producer now sends the PROCESS's own reading rather than `/health`'s, so
			 * this funnel can be handed a pair where the daemon is AHEAD of the install -
			 * a build newer than what is on disk (a downgrade, or a leftover record from a
			 * newer build), which `backend-version-drift.ts` refuses to act on for exactly
			 * the same reason (`running-ahead`: "restarting there would replace a newer
			 * serving process with an older install"). Inequality alone is not a skew:
			 * every sentence below this heading is about a server BEHIND the install, so
			 * the same falsity the equal-pair guard removes would come back one-sided.
			 *
			 * The two rules meet in the ONE arm that has no reading to compare, and this
			 * is where they are reconciled: the restart-failed arm is exempt from the
			 * missing-reading guard above because its missing reading IS its news (UX U1),
			 * so the order test cannot be asked of it - there is no version to order. It is
			 * therefore asked only of a reading that exists, and a daemon that answered
			 * AHEAD of the install is still refused exactly as the paragraph above states.
			 */
			const restartFailed = notice.kind === "restart-failed";
			if (
				!install ||
				(!running && !restartFailed) ||
				(running !== null && install === running)
			) {
				return false;
			}
			if (running !== null && atLeastVersion(running, install)) return false;
			const key = skewKey(notice);
			if (dismissedSkewRef.current !== key) {
				// A fresh warning can follow a verified update on another install;
				// don't let the earlier toast mask the newly measured problem.
				setBackendCompletion(null);
				setBackendSkewNotice(notice);
			}
			// Even when the user already acknowledged this reading, measured skew
			// must never fall through to a success toast.
			return true;
		},
		[],
	);

	/**
	 * Run a server update attempt, optionally at a release the caller names.
	 *
	 * The override exists for the one press that has no OFFER behind it: the skew
	 * notice renders on the state where the install is already the published release
	 * and only the daemon serving this app is behind, so there is no
	 * `backendUpdateInfo` to read a target from - and the target is the install's own
	 * version, which is what the restart has to land on (UX U2).
	 */
	const updateBackend = useCallback(async (targetOverride?: string | null) => {
		backendUpdateAttemptRef.current = { terminal: false, inFlight: true };
		try {
			setChecking(true);
			setUpdatingBackend(true);
			setError(null);
			/*
			 * A new attempt clears the last failure: the panel is about to be replaced by
			 * the in-flight state, and leaving the notice set would repaint it over the
			 * attempt the user just started. Nothing about a failed update is sticky.
			 */
			setBackendUpdateFailure(null);
			// The target version travels with the request so the main process can
			// confirm the restarted server actually reports it.
			const targetVersion =
				targetOverride ??
				backendUpdateInfoRef.current?.latestVersion ??
				undefined;
			const result = await window.api.updater.updateBackend(targetVersion);
			/*
			 * `false` is a failure, not a quiet no-op: this invoke resolves false on
			 * every failing branch, so reading only its rejection - which is what this
			 * component used to do - left "Updating server" up forever because the
			 * `catch` never ran (operator report, 2026-09-15). An event that already
			 * reported the same failure wins, so one failure is one message.
			 */
			if (result === false && !backendUpdateAttemptRef.current.terminal) {
				setBackendUpdateFailure({
					message: serverUpdateFailedMessage(targetVersion),
				});
			}
		} catch (err) {
			if (!backendUpdateAttemptRef.current.terminal) {
				setBackendUpdateFailure({
					/*
					 * The app's own sentence leads and the machine's words are its
					 * tail: this string is a panel heading, and running the caught
					 * value through `updateErrorMessage` here would weld a SECOND
					 * sentence - about the check - onto a sentence about the update
					 * that was pressed.
					 */
					message: t(
						"ui.common.updates.update_notification.the_server_update_could_not_be_started",
						{ detail: String(updateMessageOf(err)) },
					),
				});
			}
		} finally {
			// Unconditional, and deliberately not per-branch: no path through
			// `update-backend` may leave the in-flight panel up. The error event's own
			// listener clears these too, but a main process that answered without one
			// still has to hand the panel back to the user.
			backendUpdateAttemptRef.current.inFlight = false;
			setChecking(false);
			setUpdatingBackend(false);
			/*
			 * The phase is part of the in-flight panel, so it is cleared here with the
			 * flags that put it up (review R2-5). It used to be reset only by the two
			 * listeners that carry one - the completed event and an update-phase error
			 * report - so an attempt answered through the manual-required or
			 * not-available surface left `"installing"`/`"restarting"` set, and the
			 * NEXT attempt's panel opened on the previous attempt's sentence until its
			 * own first progress event arrived.
			 */
			setBackendUpdatePhase(null);
		}
	}, []);

	/**
	 * Close the pinned box, and forget whatever it was carrying.
	 *
	 * Closing has to clear the error as well as hide it, because the error is the
	 * half that WINS that box (see `withErrorToast`): an error left set after its
	 * message was closed would paint again the next time this component said
	 * anything, so a reader would be shown something they had already read instead
	 * of the news they had not.
	 *
	 * ONE closer for every path that closes the box, not one per path (review
	 * R3-1). The defer controls below close it as part of leaving their panel, and
	 * the first version of this cleared the error only on the toast's own
	 * dismissal - so "Update later" left a set-but-invisible error behind a closed
	 * box, with `FloatingAlert`'s auto-hide timer already cancelled alongside it.
	 * Nothing else was going to clear that state, so the next notice to raise the
	 * box (the update-completed sentence, whose toast is its only carrier) painted
	 * the superseded error in its place. An invariant enforced at one of three
	 * closers is not an invariant, so all of them go through here.
	 */
	const closeSnackbar = useCallback(() => {
		setSnackbarOpen(false);
		setError(null);
	}, []);

	// Handle deferring a backend update
	const handleDeferBackendUpdate = useCallback(() => {
		if (backendUpdateInfo) {
			deferUpdate(UpdateType.BACKEND, backendUpdateInfo.latestVersion);
			setBackendUpdateAvailable(false);
			setBackendUpdateInfo(null);
		}
		/*
		 * And the quiet indicator goes with the panel, unconditionally (issue #672).
		 * A dismissal is a dismissal whether or not there were offer details to clear
		 * - the failure panel's "Update later" reaches here with none - and a notice
		 * the user just waved away must not still be sitting in the window's chrome.
		 */
		clearSurface(UpdateType.BACKEND);
		/*
		 * The box goes with the panel, and the error goes with the box - through the
		 * same closer the toast's own dismissal uses. Unconditional rather than inside
		 * the guard: the failure panel's "Update later" reaches here with no offer
		 * details set, and it is still a dismissal (review R3-1).
		 */
		closeSnackbar();
	}, [clearSurface, closeSnackbar, deferUpdate, backendUpdateInfo]);

	/**
	 * Dismiss a failed server update.
	 *
	 * The deferral is the same one the offer's own "Update later" performs, so a
	 * dismissal also stops the periodic checks re-offering the release the user just
	 * said not to install; without it the panel would come straight back and the
	 * button would read as broken.
	 */
	const handleDismissBackendUpdateFailure = useCallback(() => {
		setBackendUpdateFailure(null);
		handleDeferBackendUpdate();
	}, [handleDeferBackendUpdate]);

	// Handle deferring an update
	const handleDeferUpdate = useCallback(() => {
		if (updateInfo) {
			deferUpdate(UpdateType.UI, updateInfo.version);
			setUpdateAvailable(false);
			setUpdateDownloaded(false);
		}
		// The indicator is the same dismissal, for the same reason as the backend's
		// (issue #672).
		clearSurface(UpdateType.UI);
		// Same reason as the backend deferral above: the box closes with the panel,
		// and an error cannot outlive it (review R3-1).
		closeSnackbar();
	}, [clearSurface, closeSnackbar, deferUpdate, updateInfo]);

	// Set up event listeners for update events
	useEffect(() => {
		// Frontend update available
		const removeUpdateAvailableListener = window.api.updater.onUpdateAvailable(
			(info) => {
				if (shouldShowUpdate(UpdateType.UI, info.version)) {
					// The offer supersedes the failure notice: the panel that explains an
					// install that did not finish would otherwise sit over the update it is
					// asking for. The durable record survives in Settings -> App updates.
					setInstallFailed(null);
					setUpdateAvailable(true);
					setUpdateInfo(info);
					setSnackbarOpen(true);
					/*
					 * The OFFER is recorded here and its volume is decided at read time
					 * (`quietOfferShown`): the segment gate needs the version the app is
					 * running, which on a cold launch has not been read yet, and a verdict
					 * stamped in now would be a verdict about `"unknown"` (issue #672).
					 *
					 * Recorded on the offer's OWN event rather than on a check's, because
					 * this listener is the only door a UI release comes through - the
					 * periodic, launch and post-wake checks all arrive here.
					 */
					noteQuietOffer(UpdateType.UI, {
						version: info.version,
						/* An app install restarts only this window; runtimes are detached. */
						nonDisruptive: true,
					});
				}
			},
		);

		// Frontend update not available
		const removeUpdateNotAvailableListener =
			window.api.updater.onUpdateNotAvailable(() => {
				setUpdateAvailable(false);
				setUpdateInfo(null);
				/*
				 * There is nothing to offer, so there is nothing to indicate and nothing
				 * for a detail to draw - one call, because the two facts must move
				 * together (the store's `clearSurface`).
				 *
				 * THIS EVENT IS ONLY EVER AN ANSWER. The main process swaps this
				 * channel's forwarder out for a silent check, so a periodic check cannot
				 * clear a notice out from under the reader (see `checkForUpdates` in
				 * `update-service.ts`).
				 */
				clearSurface(UpdateType.UI);
			});

		// Frontend update downloaded
		const removeUpdateDownloadedListener =
			window.api.updater.onUpdateDownloaded((info) => {
				setDownloading(false);
				if (shouldShowUpdate(UpdateType.UI, info.version)) {
					setInstallFailed(null);
					setUpdateDownloaded(true);
					setUpdateInfo(info);
					setSnackbarOpen(true);
					/*
					 * The ready-to-install card takes the announcement over, and it renders
					 * on its own state rather than on `detailOpen` - that is an in-flight
					 * state the user entered, not news. So the indicator yields to it:
					 * leaving the offer set would put the band and the card on screen for
					 * one release.
					 */
					clearQuietOffer(UpdateType.UI);
				}
			});

		// Frontend update error - also handle manual update requirements
		const removeUpdateErrorListener = window.api.updater.onUpdateError(
			(errorMessage) => {
				if (combinedActive.current) return;
				/*
				 * `stripErrorPrefixes` at the boundary as well as at the paint: the state
				 * is also read by paths that do not go through `UpdateErrorAlert`, and a
				 * failure should not change its text depending on which surface it
				 * reached.
				 */
				const message = updateMessageOf(errorMessage);
				if (reportUpdateMessage(message)) {
					setChecking(false);
					setDownloading(false);
				}
			},
		);

		// Backend update requires a manual command (a server the app does not own)
		const removeBackendManualRequiredListener =
			window.api.updater.onBackendUpdateManualRequired((info) => {
				// The by-hand panel replaces this one, so the attempt is answered and the
				// resolved `false` behind it must not add a second message. Answering it
				// here also clears `inFlight`, so a check that fails behind the by-hand
				// panel cannot be read as this attempt's failure.
				answerBackendUpdateAttempt();
				// The panel has to know which version it is waiting for, so it can name it
				// and clear itself once the server reaches it. The producer sends it; the
				// offer that preceded the attempt is the fallback for a producer that
				// could not name one.
				manualUpdateExpectationRef.current = {
					target:
						info.latestVersion ??
						backendUpdateInfoRef.current?.latestVersion ??
						null,
					sourceBuild: info.sourceBuild === true,
				};
				setManualUpdateRequired(true);
				setManualUpdateInfo(info);
				setChecking(false);
				setUpdatingBackend(false);
				setBackendUpdateAvailable(false);
				setBackendUpdateInfo(null);
				/*
				 * The by-hand panel REPLACES this one, so the quiet indicator goes with it
				 * (issue #672): leaving the offer set would keep a band saying "server
				 * update 0.55.10" under a panel whose whole point is that this app cannot
				 * install it and the reader has a command to run instead.
				 */
				clearQuietOffer(UpdateType.BACKEND);
			});

		// The app refused to start an install, or a previous one never finished
		const removeInstallBlockedListener =
			window.api.updater.onUpdateInstallBlocked((info) => {
				setInstallBlocked(info);
				setMoveOutcome(null);
				setChecking(false);
				setUpdatingBackend(false);
				setDownloading(false);
			});
		const removeInstallFailedListener =
			window.api.updater.onUpdateInstallFailed((info) => {
				setInstallFailed(info);
				// The two are alternatives, never both: an install that was still
				// running when the panel went up and has now been decided is no longer
				// in flight, and leaving that panel above the failure would hide the
				// outcome the user is waiting for.
				setInstallInFlight(null);
				/*
				 * The notice explains why the app came back on the old version, and it used
				 * to be queued behind this component's own start-up check: a user watching
				 * their app reappear saw "Checking for updates..." for the whole check and
				 * nothing at all if the check never settled (review U8). The failure is not
				 * a function of the check, so it takes the panel and the check steps aside.
				 */
				setChecking(false);
			});

		// An install that is running right now: the app came back mid-install, and
		// nothing has failed yet. Same reason as the failure notice for taking the
		// panel ahead of the start-up check - the user's next move depends on it.
		const removeInstallInFlightListener =
			window.api.updater.onUpdateInstallInFlight((info) => {
				setInstallInFlight(info);
				setInstallFailed(null);
				setChecking(false);
			});

		// The step the install the user just started is on, and the install that
		// landed. Neither is a state of the update CHECK, so neither touches
		// `checking`: one describes work the user asked for and is watching, the
		// other is the outcome of the previous one.
		const removeInstallProgressListener =
			window.api.updater.onUpdateInstallProgress((info) => {
				if (combinedActive.current) setCombinedProgress({ phase: info.phase });
				else setInstallPhase(info.phase);
			});
		const removeInstallSucceededListener =
			window.api.updater.onUpdateInstallSucceeded((info) => {
				setInstallSucceeded(info.version);
			});

		// Frontend update progress
		const removeUpdateProgressListener = window.api.updater.onUpdateProgress(
			(progressObj) => {
				if (combinedActive.current) {
					setCombinedProgress((progress) =>
						progress?.phase === "download"
							? { phase: "download", percent: progressObj.percent }
							: progress,
					);
				} else setDownloadProgress(progressObj);
			},
		);

		// Backend update available
		const removeBackendUpdateAvailableListener =
			window.api.updater.onBackendUpdateAvailable((info) => {
				/*
				 * The by-hand panel's instruction ends where its own check's answer
				 * arrives, not only where that answer is "nothing newer". This is the
				 * event a source build actually reaches: a checkout that trails the
				 * published release reports an update as available, so the panel used
				 * to stay up telling the user to run the command they had just run,
				 * behind a button that visibly did nothing (review U12, round 3).
				 *
				 * `info.manual` is the producer saying the check was the user's own,
				 * and the rule itself lives in `update-manual-state` - where tests
				 * drive it, since every wrong version of it was wrong in the rule
				 * rather than in the rendering.
				 */
				if (
					manualPanelClearedByAvailable({
						manual: info.manual,
						currentVersion: info.currentVersion,
						expectation: manualUpdateExpectationRef.current,
					})
				) {
					setManualUpdateRequired(false);
					setManualUpdateInfo(null);
					manualUpdateExpectationRef.current = {
						target: null,
						sourceBuild: false,
					};
				}
				if (shouldShowUpdate(UpdateType.BACKEND, info.latestVersion)) {
					const enhancedInfo: BackendUpdateInfo = {
						...info,
						// Trust the flag the main process sent: it is the side that
						// knows how the server was installed (a uv tool and a pipx
						// install cannot be updated from here at all). The old
						// substring test guessed from the word "manually" in a
						// legacy string, which reads `uv tool upgrade
						// local-operator` - a command we deliberately never run -
						// as one we do, and offers a button that always fails.
						canManageUpdate:
							info.canManageUpdate ?? !info.updateCommand.includes("manually"),
					};
					setBackendUpdateAvailable(true);
					setBackendUpdateInfo(enhancedInfo);
					/*
					 * The quiet indicator's two inputs (issue #672): what is waiting, and what
					 * the reader is running against it.
					 *
					 * `runningVersion` FIRST and the install second, because they are not the
					 * same question: the build SERVING this conversation is what the reader is
					 * using, while `currentVersion` is what is on disk - an adopted daemon
					 * that trails a landed install is exactly the case where the offer is
					 * real news for the person reading it. The panel's own sentence makes the
					 * same distinction (`backendVersionSentence`).
					 */
					noteRunningVersion(
						UpdateType.BACKEND,
						enhancedInfo.runningVersion ?? enhancedInfo.currentVersion ?? null,
					);
					noteQuietOffer(UpdateType.BACKEND, {
						version: enhancedInfo.latestVersion,
						/*
						 * The one-line release lead, when the producer's lookup read it
						 * (`ServerReleaseNotes.summary`): the foot icon's tooltip shows it so a
						 * hover answers "what's new" without opening the card, and the card
						 * itself is one press away for the full text. Null when the lookup could
						 * not read it - omitted there rather than guessed from raw notes.
						 */
						summary: enhancedInfo.releaseNotes?.summary ?? null,
						/* Main's reading of the route: true only on `entry-point`. */
						nonDisruptive: enhancedInfo.nonDisruptive === true,
					});
					/*
					 * A new offer SUPERSEDES the failure notice, exactly as it supersedes
					 * `installFailed` above: the check that just ran found the release again,
					 * so "this update failed" is no longer the newest thing known and the
					 * panel that carries **Update server** takes the slot back. Without
					 * this, one failed attempt hid the offer for the rest of the session -
					 * including a fresh check's own offer, which painted nothing (UX U1).
					 * The failure itself is not lost: the main process wrote it, with pip's
					 * output, to the update service log. It is NOT kept anywhere a renderer
					 * surface can read back - which is why the failure panel names no record
					 * rather than pointing at one that does not exist (UX U5).
					 */
					setBackendUpdateFailure(null);
					setSnackbarOpen(true);
				}
			});

		// Backend update not available
		const removeBackendUpdateNotAvailableListener =
			window.api.updater.onBackendUpdateNotAvailable((info) => {
				const { installScope, observationId } = info;
				const install = readableVersion(info.version);
				const running = readableVersion(info.runningVersion);
				const convergence = backendConvergence.current;
				const follows = (subject: BackendObservationSubject) =>
					!!installScope &&
					installScope === subject.installScope &&
					observationId !== undefined &&
					subject.observationId !== undefined &&
					observationId > subject.observationId;
				const followsConvergence = !!convergence && follows(convergence);
				const equal =
					install !== null &&
					running === install &&
					info.bootVersionVerified === true;
				const converged =
					followsConvergence && equal && install === convergence?.version;
				const measuredSkew =
					!!install && !!running && !atLeastVersion(running, install);
				const newAttachSkew =
					!!convergence &&
					!!installScope &&
					observationId !== undefined &&
					installScope !== convergence.installScope &&
					measuredSkew;
				// A deadline belongs to its promotion, even if it arrives after the
				// app has already seen a newer attachment to another install.
				if (info.convergenceEnded && !followsConvergence) return;
				if (
					info.observationOnly &&
					convergence &&
					!followsConvergence &&
					!newAttachSkew
				)
					return;
				if (
					!acceptBackendObservation(
						info.version,
						observationId,
						installScope,
						info.convergenceEnded && followsConvergence,
					)
				)
					return;
				if (converged || info.convergenceEnded || newAttachSkew) {
					backendConvergence.current = null;
					setConvergingBackend(false);
				}
				if (equal) {
					setBackendSkewNotice((notice) => {
						const warnedVersion = readableVersion(notice?.installVersion);
						return notice &&
							follows(notice) &&
							install &&
							warnedVersion &&
							atLeastVersion(install, warnedVersion)
							? null
							: notice;
					});
					if (converged && convergence?.pressed) affirmBackendUpdate(null);
				}
				if (info.observationOnly) {
					// A local reconciliation must not close offers or answer a manual check.
					if ((info.convergenceEnded || newAttachSkew) && measuredSkew) {
						announceBackendSkew({
							installVersion: install,
							runningVersion: running,
							installScope,
							observationId,
							notRestarted: true,
							unattended: false,
							restartable: info.restartable === true,
							releaseRead: true,
							appOwnedEnvironment: info.appOwnedEnvironment === true,
							kind: "landed",
						});
					}
					return;
				}
				const currentInfo = backendUpdateInfoRef.current;
				/*
				 * The indicator yields to the answer (issue #672). It is cleared
				 * UNCONDITIONALLY rather than in the branch below, because the branch is
				 * about the OFFER's own lifetime rule ("at or beyond the offer"): a notice
				 * for a release the app no longer needs to nag about must go even when the
				 * offer state itself is left alone.
				 *
				 * AND THE OPEN DETAIL GOES WITH IT (review R3). `clearQuietOffer` alone left
				 * `detailOpen[BACKEND]` true, so the panel could not be the end of it: a
				 * person who opened the server card and then ran a check that found the
				 * install current had answered their own question, and the next start-up or
				 * periodic offer would have rendered the card again with no band behind it -
				 * the interruption #672 removes, arriving one step later. Clearing the offer
				 * and not the detail is the state `clearSurface` exists to prevent.
				 */
				clearSurface(UpdateType.BACKEND);
				setBackendUpdateAvailable((prev) => {
					// At or beyond the offer, not equal to it: a release that moved on
					// between the offer and the check is a server the app no longer needs
					// to nag about, and an exact match left the offer up in that window
					// (review U12).
					if (
						currentInfo &&
						install !== null &&
						atLeastVersion(install, currentInfo.latestVersion)
					) {
						setBackendUpdateInfo(null);
						return false;
					}
					return prev;
				});
				/*
				 * The by-hand panel's own instruction is "run this, then check again", so a
				 * check the user asked for is what ends it (review U2, U12). Only a
				 * user-initiated check sends this event at all - the periodic one is
				 * filtered to a silent check in the main process - so a background check
				 * can never clear the panel out from under the user, and the rule for what
				 * the answer has to say is in `update-manual-state`.
				 */
				const expectation = manualUpdateExpectationRef.current;
				if (
					expectation.target == null ||
					manualPanelClearedByCheck({
						reported: info.version,
						expectation,
					})
				) {
					setManualUpdateRequired(false);
					setManualUpdateInfo(null);
					manualUpdateExpectationRef.current = {
						target: null,
						sourceBuild: false,
					};
				}
				/*
				 * QA Q-1: with the install already current there is no offer to carry the
				 * skew, so this is the ONLY state that can - and it carried nothing, which
				 * left a user whose runtime lags the install told nothing at all, with no
				 * later check able to re-offer, because the install itself is up to date.
				 * The producer now sends the daemon's reading on this event too.
				 */
				if (measuredSkew && !backendConvergence.current) {
					announceBackendSkew({
						installVersion: info.version,
						runningVersion: info.runningVersion ?? null,
						installScope,
						observationId,
						notRestarted: true,
						unattended: false,
						restartable: info.restartable !== false,
						/*
						 * The offline check sends this event with the pair it measured locally and
						 * nothing to compare the install against, so it says so (QA round 3, Q3-1).
						 * Absent means read, which is every other producer of this event.
						 *
						 * Stated, not assumed (design D5): the press this panel may offer runs
						 * `update-backend`, which on a global install is the install's own updater
						 * rather than a restart, so the control needs this arm's own yes.
						 */
						releaseRead: info.releaseRead !== false,
						appOwnedEnvironment: info.appOwnedEnvironment === true,
						kind: "up-to-date",
					});
				}
			});

		// Backend update completed
		const removeBackendUpdateCompletedListener =
			window.api.updater.onBackendUpdateCompleted((completion) => {
				if (
					completion &&
					!acceptBackendObservation(
						completion.installVersion,
						completion.observationId,
						completion.installScope,
					)
				)
					return;
				// The attempt this answers is over, and `terminal` keeps the resolved
				// `true`/`false` behind this event from reporting it a second time.
				const pressed =
					answerBackendUpdateAttempt() && completion?.unattended !== true;
				setBackendUpdateAvailable(false);
				setBackendUpdateInfo(null);
				// The install landed, so there is no release waiting any more (issue #672).
				clearSurface(UpdateType.BACKEND);
				setChecking(false);
				setUpdatingBackend(false);
				setBackendUpdatePhase(null);
				// The combined result is the only completion claim on that surface.
				// Still retire the now-stale server offer above.
				if (combinedActive.current) return;

				if (completion?.converging === true) {
					backendConvergence.current = {
						installScope: completion.installScope,
						observationId: completion.observationId,
						version: readableVersion(completion.installVersion),
						pressed,
					};
					setBackendCompletion(null);
					setBackendSkewNotice(null);
					setConvergingBackend(true);
					return;
				}
				backendConvergence.current = null;
				setConvergingBackend(false);

				/*
				 * A completion is only good news for the server when the thing serving the
				 * conversation moved with the install. It does not when the app is attached
				 * to a daemon it did not start (`restarted: false` - the app deliberately
				 * leaves it alone), or when the attempt landed after the app was gone
				 * (`unattended`). Those two say both readings on the standing notice instead
				 * of the success toast, because the toast is a claim about the server and
				 * the server is still on the old build - while the install being latest
				 * means no later check ever offers the update again (reviews R1-3, UX
				 * U1/U6, QA Q-2).
				 *
				 * AND ONLY WHEN THE NOTICE ACTUALLY SPEAKS: the funnel declines for an
				 * adopted daemon whose running reading is missing or already equals the
				 * landed install, and an early return there would leave the press
				 * unanswered (review R2-3). Falling through to the toast keeps "the
				 * update was not a restart" out of the copy while still telling the user
				 * their press worked.
				 *
				 * ONE MISSING READING IS NOT THAT CASE (UX U1). When the app performed the
				 * restart onto its own environment and the server did not answer afterwards,
				 * the missing reading IS the news - and the toast this branch fell through to
				 * said "Server update completed successfully" about a server that is not
				 * running, which is the class of claim this panel exists to remove. The
				 * producer states it (`serverDidNotComeBack`), the notice gets its own kind,
				 * and the arm keeps the reading out of the claim the way every other one
				 * does.
				 */
				const serverDidNotComeBack =
					completion?.serverDidNotComeBack === true &&
					!readableVersion(completion.runningVersion);
				if (
					completion &&
					(!completion.restarted || completion.unattended === true) &&
					/*
					 * A completion that PROVED the server moved is never a skew, whatever the
					 * two readings say: `moved: true` on a non-restarted completion is the
					 * rollover that landed by itself (the serving process's own record shows
					 * the move), and a newer install that landed beside it is next check's
					 * business rather than this panel's (2026-09-30). Older producers send
					 * no field, and their funnel is exactly what it was.
					 */
					completion.moved !== true &&
					announceBackendSkew({
						installVersion: completion.installVersion,
						runningVersion: completion.runningVersion,
						installScope: completion.installScope,
						observationId: completion.observationId,
						notRestarted: !completion.restarted,
						unattended: completion.unattended === true,
						restartable: completion.restartable !== false,
						/*
						 * A completion is a landed install, so its own sentence makes no claim about
						 * the release having been read: the install it names is the one the attempt
						 * just landed.
						 */
						releaseRead: true,
						/*
						 * And what that attempt acted on is the app's own environment, which is the
						 * reading the panel's control takes (design D5).
						 */
						appOwnedEnvironment: completion.appOwnedEnvironment === true,
						kind: serverDidNotComeBack ? "restart-failed" : "landed",
					})
				) {
					return;
				}

				/*
				 * THE FLEET COUNT RIDES THE TOAST (design §2d, 2026-09-29): the producer
				 * samples it at the re-engage window's end, and the notice draws the
				 * counted line when it says 1 or more, nothing at a measured zero, and
				 * the numberless sentence when it could not measure (or an older producer
				 * never sent it). One-line arms hold `SUCCESS_TOAST_DURATION_MS` (5 s);
				 * arms carrying the second line hold `BACKEND_COMPLETION_DETAIL_DURATION_MS`
				 * (8 s) from arrival.
				 */
				const sessionsOnOldBuild =
					typeof completion?.sessionsOnOldBuild === "number"
						? completion.sessionsOnOldBuild
						: null;
				affirmBackendUpdate(sessionsOnOldBuild);
			});

		/**
		 * Which phase the update is in, announced by the main process as it changes.
		 *
		 * The install and the restart are one panel otherwise: ~47 s and ~15 s of it on
		 * a cold cache, distinguishable only by the bar's motion (UX U4).
		 */
		const removeBackendUpdateProgressListener =
			window.api.updater.onBackendUpdateProgress(
				({ phase, sourceRebuild, waitedMs }) => {
					if (combinedActive.current) {
						setCombinedProgress({
							phase: phase === "restarting" ? "restarting" : "server",
						});
						return;
					}
					setBackendUpdatePhase(phase);
					/*
					 * The elapsed reading travels with the phase (design D3), and it is
					 * cleared on every phase that does not carry one: a `restarting` frame
					 * still showing "waiting 6m 12s" would be the previous phase's number
					 * left standing, which is the drift this panel keeps removing.
					 */
					setBackendUpdateWaitedMs(
						phase === "draining" && typeof waitedMs === "number"
							? waitedMs
							: null,
					);
					/*
					 * WHICH ROUTE IS RUNNING, not only which phase (review round 3, D2 = U3). The
					 * release path's reassurance is false for a checkout rebuild: that run rewrites the
					 * install in place, which is exactly what can interrupt a session here. The event
					 * carries it because the offer that named the cost unmounted the moment the press
					 * landed - this is the only place left that can say it.
					 */
					setRebuildInFlight(sourceRebuild === true);
				},
			);

		/**
		 * A server update that failed, with the main process's own reason.
		 *
		 * The channel carries two different things, and they belong on two different
		 * surfaces. The failing branches of `UpdateService.updateBackend` report here -
		 * pip's output, the unreadable venv and the "version did not change" verdict all
		 * used to be written to a channel with no reader, and the in-flight panel had no
		 * way to learn the update was over. So do the failing branches of
		 * `checkForBackendUpdates` ("Unable to determine backend version."), which is
		 * the CHECK the user may have pressed: those are not update outcomes, and
		 * treating them as ones ended "Checking for updates" early and marked an idle
		 * attempt terminal (review R1-2).
		 *
		 * So the attempt in flight decides the surface: an attempt this panel started
		 * gets the standing failure panel and its flags cleared, and anything else is
		 * the check the user asked for and takes the toast it has always taken.
		 *
		 * The PRODUCER decides that, not the timing: the report carries the phase it
		 * was written in, so a check the user pressed on another surface - which can
		 * fail minutes into a server update, both surfaces being live - can no longer
		 * paint itself as the attempt's reason while the attempt's own sentence
		 * arrived as a toast that dismissed itself six seconds later (review R2-1,
		 * QA Q2). The attempt flag still gates the panel, because a report about an
		 * attempt this panel did not start belongs to whichever surface did.
		 */
		const removeBackendUpdateErrorListener =
			window.api.updater.onBackendUpdateError((report) => {
				if (combinedActive.current && report.phase === "update") return;
				if (report.phase === "update" && answerBackendUpdateAttempt()) {
					/*
					 * This channel's real strings are Node errno forms - the operator's
					 * log shows `getaddrinfo ENOTFOUND pypi.org` on the version read
					 * during a check - so it goes through the same copy as the app
					 * channel rather than being painted as the machine wrote it.
					 */
					setBackendUpdateFailure({
						/*
						 * VERBATIM, not classified: an attempt's report is the app's own composed
						 * sentence, and the classifier's length rule reads a long one as a machine dump
						 * and deletes it - which is how the installer's diagnosis was lost on this
						 * surface (review round 5, M1). `serverUpdateFailureReason` is the one place
						 * that phase rule lives, shared with the run panel and the banner.
						 */
						message: serverUpdateFailureReason(report),
						// The installer's own lines travel with the report (the producer's own field),
						// rather than being re-derived from the sentence here (review round 5, M1).
						installerOutput: report.installerOutput,
						failure: report.failure,
						logPath: report.logPath,
						/*
						 * AND WHETHER THIS WAS A REFUSAL RATHER THAN A FAILURE (design round 1,
						 * D1). The producer says which it sent, so the panel does not have to
						 * guess it from the wording of a sentence it does not own.
						 */
						refusal: report.refusal,
					});
					setBackendUpdatePhase(null);
					setChecking(false);
					setUpdatingBackend(false);
					return;
				}
				const message = updateMessageOf(report.message);
				setAuthoredError({ message, authored: report.authored });
				setError(message);
				setSnackbarOpen(true);
			});

		// Check for updates on mount if autoCheck is true
		if (autoCheck) {
			checkForUpdates();
		}

		// Clean up event listeners
		return () => {
			removeUpdateAvailableListener();
			removeUpdateNotAvailableListener();
			removeUpdateDownloadedListener();
			removeUpdateErrorListener();
			removeUpdateProgressListener();
			removeBackendUpdateAvailableListener();
			removeBackendUpdateNotAvailableListener();
			removeBackendUpdateCompletedListener();
			removeBackendUpdateProgressListener();
			removeBackendUpdateErrorListener();
			removeBackendManualRequiredListener();
			removeInstallBlockedListener();
			removeInstallFailedListener();
			removeInstallInFlightListener();
			removeInstallProgressListener();
			removeInstallSucceededListener();
		};
	}, [
		acceptBackendObservation,
		affirmBackendUpdate,
		announceBackendSkew,
		answerBackendUpdateAttempt,
		autoCheck,
		checkForUpdates,
		clearQuietOffer,
		clearSurface,
		noteQuietOffer,
		noteRunningVersion,
		reportUpdateMessage,
		shouldShowUpdate,
	]);

	/**
	 * The state's panel, with this component's error toast beside it.
	 *
	 * The toast used to BE the branch for `error`: an early return in a component
	 * whose other branches are all panels. So any error at all - a refused check, a
	 * failed download, a rejected quit - replaced the panel instead of joining it,
	 * and for the failure this control reports it removed the very surface carrying
	 * **Update server**, leaving a toast in the opposite corner whose only button was
	 * Dismiss (design D1). It is also why a fresh offer painted nothing: the offer was
	 * set, and the standing error kept it off the screen (UX U1).
	 *
	 * Every branch below renders through here, so no panel can be hidden by a toast
	 * again - which is the property, not the particular error that exposed it. The
	 * panel leads in the DOM and the toast is announced independently, so the order
	 * is an implementation detail rather than a reading order.
	 *
	 * ONE MESSAGE IN THE BOX, and the error is the one that takes it. A branch whose
	 * panel carries its own notice passes it here rather than rendering it beside
	 * this toast: `FloatingAlert` is pinned to `right-4 bottom-4 z-50`, so two of
	 * them at once is one painted over the other, and which wins is DOM order
	 * (UX U6). The notice is the half that yields because it is the half the panel
	 * already says - and because the thing that must never be hidden is the
	 * failure, which is why every panel branch was routed through here in the first
	 * place. `closeSnackbar` clears the error, so the box is free again the
	 * moment the reader has dismissed it.
	 */
	/*
	 * NO SELF-DISMISS TIMER ON THE FAILURE ALERT (design D2, UX U1/U3). It had
	 * six seconds, which was written for a one-line machine string; the alert now
	 * carries a sentence that has to be read and acted on, and `closeSnackbar`
	 * clears the `error` with the box - so the timer firing was the whole record of
	 * a failure the user had asked for, gone. Worse, the action the copy names had
	 * no owner: the app's own retries had already run, and the only control was
	 * the X. It is held until dismissed and its sentence's "then try again" is the
	 * button beside it, which is the affordance `FloatingAlert` already supports
	 * (the connectivity banner's own Retry).
	 */
	const withErrorToast = (panel: ReactNode, notice?: ReactNode) => (
		<>
			{/* Same component in the same slot as the individual notice: no portal,
       scrim, second card or focus trap, including while the server restarts. */}
			{combinedReview ? (
				<UpdateContainer
					id={COMBINED_UPDATE_NOTICE}
					// biome-ignore lint/a11y/useSemanticElements: keep the identical standing notice element across review, progress and return
					role="region"
					aria-labelledby={COMBINED_UPDATE_HEADING}
					className="w-120"
					onKeyDown={(event) => {
						if (event.key !== "Escape" || combinedActive.current) return;
						event.stopPropagation();
						dismissCombined();
					}}
				>
					<CombinedUpdateContent
						review={combinedReview}
						progress={combinedProgress}
						failure={combinedProgress ? null : combinedDisplayFailure}
						onDismiss={dismissCombined}
						onConfirm={() => void confirmCombined()}
					/>
				</UpdateContainer>
			) : (
				panel
			)}
			{/* The update that just landed sits beside whichever surface is up, and
			    independent of the error slot: an install is not a state of the update
			    check, and this arrives on a launch where there may be nothing to offer
			    at all (UX U4). */}
			{!combinedReview && installSucceeded !== null ? (
				<FloatingAlert
					open
					autoHideDuration={SUCCESS_TOAST_DURATION_MS}
					onClose={() => setInstallSucceeded(null)}
					variant="success"
				>
					{installSucceededCopy(installSucceeded)}
				</FloatingAlert>
			) : null}
			{combinedReview ? null : error !== null ? (
				<UpdateErrorAlert
					open={snackbarOpen}
					message={error}
					authored={errorAuthored}
					onClose={closeSnackbar}
					onRetry={() =>
						void checkForUpdates({ manual: true, keepFailure: true })
					}
					retrying={checking}
				/>
			) : (
				notice
			)}
		</>
	);

	/*
	 * The failure notice comes before the check's own progress panel.
	 *
	 * It explains why the app came back on the old version, and it used to be
	 * queued behind this component's start-up check - so a user watching their app
	 * reappear saw "Checking for updates..." for the whole check, and nothing at
	 * all if the check never settled, because this path has no timeout (review
	 * U8). The failure is not a function of the check.
	 */
	if (installFailed) {
		return withErrorToast(
			<UpdateContainer tone="failed">
				<UpdateHeading tone="failed">
					{installFailed.cancelledByRelaunch
						? t(
								"ui.common.updates.update_notification.the_update_was_cancelled",
							)
						: t(
								"ui.common.updates.update_notification.the_last_update_didn_t_finish",
							)}
				</UpdateHeading>
				<p className="mb-2 text-body text-ink-muted">{installFailed.message}</p>
				{/* The actionable sentence at the panel's reading weight: it was set one
				    step below the explanation, so the thing to DO lost to the thing that
				    happened (review D2). */}
				<p className="mt-2 text-body text-ink">{installFailed.remedy.text}</p>
				{(installFailed.attempts ?? 1) > 1 && (
					/* The count is the new information; the sentence that used to follow it
					   repeated the remedy four lines below the remedy (review D13). */
					<p className="mt-1 text-body-sm text-ink-muted">
						{t("ui.common.updates.update_notification.version")}
						{installFailed.targetVersion}{" "}
						{t("ui.common.updates.update_notification.has_failed_to_install")}{" "}
						{installFailed.attempts}{" "}
						{t("ui.common.updates.update_notification.times_on_this_machine")}
					</p>
				)}
				{/* What survives the dismiss, and where to find it: the record is written
				    to disk and rendered in Settings, but this panel never said so, so the
				    only way to see the failure again was to already know (review U13). */}
				<p className="mt-1 text-body-sm text-ink-muted">
					{t(
						"ui.common.updates.update_notification.this_is_also_recorded_in_settings_under_application_updates",
					)}
				</p>
				<UpdateActions>
					<Button
						variant="tonal"
						size="sm"
						onClick={() => setInstallFailed(null)}
					>
						{t("ui.common.updates.update_notification.update_later")}
					</Button>
					{/* One click at the retry the copy names, and it has to be a check the
					    main process can tell apart from its own periodic one, or the
					    suppression keeps the release away (reviews D3, R3). */}
					<Button
						variant="tonal"
						size="sm"
						onClick={() => void checkForUpdates({ manual: true })}
						disabled={checking}
					>
						{checking
							? t("ui.common.updates.update_notification.checking")
							: t("ui.common.updates.update_notification.check_for_updates")}
					</Button>
					<Button
						variant="primary"
						size="sm"
						onClick={() => openRemedyUrl(installFailed.remedy.url)}
					>
						{t("ui.common.updates.update_notification.open_download_page")}
					</Button>
				</UpdateActions>
				{installFailed.detail && <PanelDetails detail={installFailed.detail} />}
			</UpdateContainer>,
		);
	}

	/*
	 * An install that is still running, found because this app was opened while
	 * the update was installing.
	 *
	 * Ahead of the start-up check for the same reason the failure notice is: it is
	 * the thing the user has to act on, and the action is time-sensitive - quitting
	 * is what lets Squirrel's install finish, and every second the app stays open
	 * is another second it may be cancelled. Squirrel asks once whether an instance
	 * is running and abandons the install when one is, so the secondary action is a
	 * real choice that FORFEITS the install - someone who needs the app now can keep
	 * it, at the cost of this update - and both the sentence above it and the label
	 * itself say so. The panel is announced assertively for the same reason: it is
	 * the one panel whose window closes while the user reads it (reviews D1, D3).
	 */
	if (installInFlight) {
		return withErrorToast(
			<UpdateContainer role="alert">
				<UpdateHeading>
					{t(
						"ui.common.updates.update_notification.the_update_is_still_installing",
					)}
				</UpdateHeading>
				<p className="mb-2 text-body text-ink-muted">
					{installInFlight.message}
				</p>
				<UpdateActions>
					{/* The cost is on the label, not only in the paragraph: this
					    button's chrome is the same as the ordinary notice a user has
					    learned to dismiss at a glance, and reflex-clicking a benign
					    label over a forfeited install is how the incident recurs
					    (review D1). */}
					<Button
						variant="tonal"
						size="sm"
						onClick={() => setInstallInFlight(null)}
					>
						{t(
							"ui.common.updates.update_notification.keep_using_local_operator_cancels_the_install",
						)}
					</Button>
					<Button
						variant="primary"
						size="sm"
						onClick={() => void quitForInFlightInstall()}
					>
						{t(
							"ui.common.updates.update_notification.quit_and_let_the_update_finish",
						)}
					</Button>
				</UpdateActions>
				{installInFlight.detail && (
					<PanelDetails detail={installInFlight.detail} />
				)}
			</UpdateContainer>,
		);
	}

	// If checking for updates or updating backend, show a loading indicator
	if (checking) {
		return withErrorToast(
			<UpdateContainer>
				<h2 className="mb-3 text-heading text-ink">
					{updatingBackend
						? t("ui.common.updates.update_notification.updating_server")
						: t("ui.common.updates.update_notification.checking_for_updates")}
				</h2>
				{/* No cancel control, and the panel has to say so: the copy half of
				    UX U2, whose other half - a real cancel - is deferred, because
				    stopping a live pip install and guaranteeing the server comes back
				    up is its own change. Without this a mis-press reads as a dead end.
				    UX U4 RE-PRICED THE DEFERRAL rather than re-opening it: the trade was
				    made against the global arm's measured ~47 s install, and the
				    app-owned arm's install measured ~85 s on the same box plus the
				    smoke boot, so the dead end this trade buys is about twice as long
				    as the arm it was priced against. The trade still stands - a cancel
				    has to guarantee the server comes back while killing a live pip -
				    and the price is recorded here so the next round re-prices it
				    instead of rediscovering it. */}
				<p className="mb-2 text-body text-ink-muted">
					{updatingBackend
						? backendUpdatePhase === "installing"
							? rebuildInFlight
								? /* THE REBUILD'S OWN SENTENCE - the release path's reassurance is false here. */
									/*
										The WAIT is named because it is the app's own answer to the one hazard
										this route has: a rebuild rewrites a tree a live runtime is reading,
										so the app drains the fleet before it starts. The residue - a turn
										STARTED while the rebuild runs - is real and is not dressed up; it is
										what the second half of the sentence still warns about.
									*/
									t(
										"ui.common.updates.update_notification.rebuilding_the_server_from_this_machine_s_checkout_the_app_waited_for_th",
									)
								: /*
									 * THE ROLLOVER'S OWN SENTENCE (copy consult, 2026-09-30): the
									 * designer's recommended form, verbatim - "the server"
									 * (not "and its daemons": a producer noun), the family's
									 * " - " separator for its honesty clause, and the present
									 * tense the shipped restarting sentence established ("the
									 * turns running on this machine keep running"). The
									 * no-cancel disclosure is appended because the consult's
									 * table was drawn against the proposed string alone and
									 * every neighbouring arm keeps it (UX U2's copy half names
									 * the rule this very frame is the place for); the old
									 * "restarts once the install lands" clause and the
									 * "minute or two" estimate are BOTH gone - the restart
									 * is a fallback the completion reports, and the duration
									 * admission lives in the slow-wait line below, behind
									 * the real threshold.
									 */
									t(
										"ui.common.updates.update_notification.rolling_the_server_onto",
										{
											detail: String(
												readableVersion(backendUpdateInfo?.latestVersion) ??
													t(
														"ui.common.updates.update_notification.the_new_build",
													),
											),
										},
									)
							: backendUpdatePhase === "restarting"
								? /*
									 * THE SENTENCE COVERS THE WHOLE restarting PHASE, WHICH IS LONGER THAN
									 * THE BOUNCE (review round 2, R2-m3 = the copy half of round 1's n1).
									 * This phase is on screen across the re-engage too - the app waits
									 * for the pre-swap runtimes to retire and then starts a runtime for
									 * each session they left behind, one at a time - so a promise of
									 * "a few seconds" was the frame's own claim, contradicted by a wait
									 * of up to a minute that the frame itself was in. The bounce keeps
									 * its number; the repair says it is running, which is what the reader
									 * watching a static panel needs to know.
									 */
									t(
										"ui.common.updates.update_notification.the_new_build_has_landed_nothing_in_flight_was_cut_off_the_turns_",
									)
								: backendUpdatePhase === "draining"
									? /*
										 * WHO DECIDES AND WHAT THEY CHOSE (design D4). The sentence used to read
										 * "it is refused rather than cutting a turn short" - passive, no actor, and a
										 * double negative in one clause. It also dropped the interruption clause its
										 * two siblings carry (design D3), so the one phase whose length the reader
										 * cannot see was the only one that did not say whether it could be stopped.
										 */
										t(
											"ui.common.updates.update_notification.waiting_for_the_turns_running_on_this_machine_to_finish",
											{ restartdrainbound: String(RESTART_DRAIN_BOUND()) },
										)
									: serverRestartsWithInstall(backendUpdateInfo)
										? t(
												"ui.common.updates.update_notification.please_wait_while_the_server_is_being_updated_the_server_will_tem",
											)
										: t(
												"ui.common.updates.update_notification.please_wait_while_the_server_is_being_updated_the_update_can_t_be",
											)
						: t(
								"ui.common.updates.update_notification.please_wait_while_we_check_for_available_updates",
							)}
				</p>
				{/*
				 * THE STILL-WORKING LINE (UX U1). The ladder can run ~94 s and this frame
				 * is otherwise one image for all of it; the line appears only once the
				 * wait has outlasted the delay, and it offers no control - the
				 * no-dismiss / no-cancel decisions above stand.
				 */}
				{slowCheck && !updatingBackend && (
					<p className="mt-1 text-body-sm text-ink-muted">
						{t(
							"ui.common.updates.update_notification.still_checking_a_slow_or_stalled_connection_can_hold_this_for_abo",
						)}
					</p>
				)}
				{/*
				 * THE STILL-INSTALLING LINE (2026-09-30). The rollover frame no longer
				 * claims a duration up front (see the sentence above), so this is where a
				 * wait that has outlasted the threshold gets acknowledged - the same
				 * `SLOW_WAIT_HINT_MS` every other wait uses, and the same shape as the
				 * still-checking line below it. The install budget the app enforces is
				 * fifteen minutes (`GLOBAL_UPDATE_TIMEOUT_MS`, main); "a few minutes" is
				 * the honest register for a line that exists to prove the app is alive,
				 * not to promise when it will finish.
				 */}
				{slowUpdate &&
					updatingBackend &&
					backendUpdatePhase === "installing" &&
					!rebuildInFlight && (
						<p className="mt-1 text-body-sm text-ink-muted">
							{t(
								"ui.common.updates.update_notification.still_installing_a_slow_connection_or_a_cold_cache_can_hold_this_",
							)}
						</p>
					)}
				{/*
				 * THE ELAPSED READING (design D3). The wait can run to ten minutes and the
				 * rest of this frame does not move: without this line a working wait and a
				 * hung app are the same pixels, and the main process has the number already
				 * (it logs it). Rendered only for the phase that carries one - a `restarting`
				 * frame showing a stale count is the drift this panel keeps removing.
				 *
				 * AT `text-ink-muted`, level with the sentence it qualifies (design round 2,
				 * N2). It was `text-ink-dim`, the dimmest ink on the card - legible, and the
				 * wrong hierarchy for the one element that proves a ten-minute wait is alive:
				 * D3's whole argument is that a working wait must not look like a hung app.
				 */}
				{backendUpdatePhase === "draining" &&
					backendUpdateWaitedMs !== null && (
						<p className="mt-1 text-body-sm text-ink-muted tabular-nums">
							{waitElapsedLabel(backendUpdateWaitedMs)}
						</p>
					)}
				<ProgressContainer>
					<Progress />
				</ProgressContainer>
			</UpdateContainer>,
		);
	}

	// An install the app refused to start. A panel rather than a toast: the app is
	// still running, the update is still staged, and the remedy is the point.
	if (installBlocked) {
		return withErrorToast(
			<UpdateContainer tone="failed">
				<UpdateHeading tone="failed">
					{installBlocked.heading ??
						INSTALL_BLOCK_HEADINGS[installBlocked.code] ??
						t(
							"ui.common.updates.update_notification.the_update_wasn_t_installed",
						)}
				</UpdateHeading>
				<p className="mb-2 text-body text-ink-muted">
					{installBlocked.message}
				</p>
				{/*
				 * A declined move's sentence REPLACES the remedy rather than following it
				 * (design D2): both carry the same instruction, and two identical-style
				 * paragraphs read as body text, not as the outcome of the click.
				 */}
				{moveOutcome && installBlocked.code === "running-from-disk-image" ? (
					<p role="alert" className="mt-2 text-body text-ink">
						{moveOutcome.message}
					</p>
				) : (
					<p className="mt-2 text-body text-ink">
						{installBlocked.remedy.text}
					</p>
				)}
				{installBlocked.remedy.command && (
					<CommandBlock command={installBlocked.remedy.command} />
				)}
				<UpdateActions>
					<Button
						variant="tonal"
						size="sm"
						onClick={() => {
							setInstallBlocked(null);
							setMoveOutcome(null);
							/*
							 * A dismissal is a dismissal (review R3), for the same reason the failure
							 * panels' own dismissals already clear their surface: this panel is the
							 * APP install's refusal (its remedy is a manual download of the bundle
							 * main refused to install), so the surface it stands for is the app's -
							 * and leaving `detailOpen[UI]` set would have the offer card reappear over
							 * a decision the user just made.
							 */
							clearSurface(UpdateType.UI);
						}}
					>
						{installBlocked.dismissLabel ??
							t("ui.common.updates.update_notification.update_later")}
					</Button>
					{installBlocked.code === "running-from-disk-image" ? (
						<Button
							variant="primary"
							size="sm"
							onClick={() => void moveToApplications()}
							disabled={moving || moveCannotSucceed}
						>
							{moving
								? t("ui.updates.disk_image.moving")
								: t("ui.updates.disk_image.move_button")}
						</Button>
					) : installBlocked.remedy.url ? (
						<Button
							variant="primary"
							size="sm"
							onClick={() => openRemedyUrl(installBlocked.remedy.url)}
						>
							{t("ui.common.updates.update_notification.open_download_page")}
						</Button>
					) : (
						<Button
							variant="primary"
							size="sm"
							onClick={() => void checkForUpdates({ manual: true })}
							disabled={checking}
						>
							{checking
								? t("ui.common.updates.update_notification.checking")
								: t("ui.common.updates.update_notification.check_for_updates")}
						</Button>
					)}
				</UpdateActions>
				{(installBlocked.detail || moveOutcome?.detail) && (
					<PanelDetails
						detail={[installBlocked.detail, moveOutcome?.detail]
							.filter(Boolean)
							.join("\n")}
					/>
				)}
			</UpdateContainer>,
		);
	}

	// A manual backend update: a server the app does not own, so the command is
	// the whole answer and it has to stay on screen long enough to be read.
	if (manualUpdateRequired && manualUpdateInfo) {
		return withErrorToast(
			<UpdateContainer>
				{/*
				 * THE HEADING FOLLOWS THE ARM. On the app-owned arm the body names a restart the
				 * user performs by relaunching - there is no hand action and no command - so
				 * "needs updating by hand" described an action that is not on this screen
				 * (review round 5, UX U5).
				 */}
				<UpdateHeading>
					{manualUpdateInfo.appOwned
						? t(
								"ui.common.updates.update_notification.the_app_cannot_update_this_server",
							)
						: t(
								"ui.common.updates.update_notification.the_server_needs_updating_by_hand",
							)}
				</UpdateHeading>
				{/* Same emphasis as the other producer of this state
				    (`backend-update-non-managed`, which used a warning hue): one sentence,
				    the same weight, and the words carry which one needs the user
				    (review D5). */}
				<p className="mb-2 text-body text-ink">{manualUpdateInfo.message}</p>
				{/*
				 * ONE ORDER FOR BOTH INSTALL SHAPES, because the reason the source-build
				 * branch reordered this panel is gone. It used to read "Server version X is
				 * available" above a closing paragraph that withdrew the outcome ("the
				 * version it reports afterwards is your checkout's"), so the offer line was
				 * moved below the caveat (reviews R16, D15). The note no longer withdraws
				 * anything - `lop update` replaces a checkout install with the published
				 * release, which is what `git_snapshot_notice()` prints and what the panel's
				 * own Details line already said - so the version line keeps its usual place
				 * and both shapes read the same way (review D2).
				 */}
				<ManualUpdateVersions
					latestVersion={manualUpdateInfo.latestVersion}
					runningVersion={manualUpdateInfo.currentVersion}
					installVersion={manualUpdateInfo.installVersion}
				/>
				{manualUpdateInfo.command ? (
					<CommandBlock command={manualUpdateInfo.command} />
				) : null}
				<ManualRemedyNote
					command={Boolean(manualUpdateInfo.command)}
					sourceBuild={manualUpdateInfo.sourceBuild === true}
					appOwned={manualUpdateInfo.appOwned === true}
				/>
				<UpdateActions>
					<Button
						variant="tonal"
						size="sm"
						onClick={() => {
							setManualUpdateRequired(false);
							setManualUpdateInfo(null);
							/*
							 * The by-hand panel is the SERVER's own state, and its dismissal is a
							 * dismissal of the server surface (review R3): without this, a card
							 * opened for the offer before the panel replaced it stayed open in the
							 * store and reappeared on the next periodic offer, unasked.
							 */
							clearSurface(UpdateType.BACKEND);
						}}
					>
						{t("ui.common.updates.update_notification.update_later")}
					</Button>
					{/* This button's own copy says "check again to pick up the new server
					    version", so it has to re-read the SERVER: it used to call the
					    UI-only check, which could not observe the thing the panel is about
					    (review U2). */}
					<Button
						variant="primary"
						size="sm"
						onClick={() => void checkForAllUpdates()}
						disabled={checking}
					>
						{checking
							? t("ui.common.updates.update_notification.checking")
							: t("ui.common.updates.update_notification.check_for_updates")}
					</Button>
				</UpdateActions>
				{manualUpdateInfo.detail && (
					<PanelDetails detail={manualUpdateInfo.detail} />
				)}
			</UpdateContainer>,
		);
	}

	/*
	 * The app-offer card, now the LOUD half of a two-step notice (issue #672).
	 *
	 * It renders only while the detail is OPEN - which is what an explicit check
	 * from Settings sets, and what a press on the quiet indicator sets - because
	 * the app's own periodic news is the indicator's job now. This is the branch
	 * that used to paint over the view several times a day; everything below it
	 * (a download in flight, the ready-to-install state, the failure panels, the
	 * install notices) is a state a user entered and is deliberately NOT gated.
	 *
	 * The DOWNLOADING half of this branch rides the same flag, and that is safe
	 * rather than lucky: the only way to start a download is the button inside
	 * this card, so the detail is open by construction before `downloading` is
	 * ever true.
	 */
	if (
		updateAvailable &&
		!updateDownloaded &&
		updateInfo &&
		detailOpen[UpdateType.UI]
	) {
		return withErrorToast(
			<UpdateContainer
				onClose={() => closeDetail(UpdateType.UI)}
				closeLabel={t(
					"ui.common.updates.update_notification.close_app_update_details",
				)}
			>
				<h2 className="mb-3 text-heading text-ink">
					{t("ui.common.updates.update_notification.update_available")}
				</h2>
				<p className="mb-2 text-body text-ink-muted">
					{t("ui.common.updates.update_notification.version")}
					{updateInfo.version}{" "}
					{t(
						"ui.common.updates.update_notification.is_available_you_are_currently_using_version",
					)}
					{appVersion}.
				</p>
				{updateInfo.releaseNotes && (
					// A div rather than a paragraph: GitHub's release notes arrive as
					// HTML and routinely contain block elements, which a <p> cannot
					// legally hold.
					//
					// The prose utilities are not decoration. Preflight resets
					// h1-h6 to inherited size and weight and strips list markers,
					// indent and margins, and this is the one place in the app
					// that injects third-party HTML - so without them a release
					// note, which is headings and bullets essentially always,
					// renders as a wall of identical lines. The markdown editor
					// carries the same set for the same reason.
					<div
						className={cn("mt-2 text-body text-ink-muted", RELEASE_NOTES_PROSE)}
					>
						{t("ui.common.updates.update_notification.release_notes")}{" "}
						{typeof updateInfo.releaseNotes === "string" ? (
							<>
								{parse(truncateText(updateInfo.releaseNotes, 400))}
								{updateInfo.releaseNotes.length > 400 && (
									<a
										href={getReleaseUrl(updateInfo)}
										target="_blank"
										rel="noopener noreferrer"
										className="ms-2"
									>
										{t(
											"ui.common.updates.update_notification.view_full_release_notes",
										)}
									</a>
								)}
							</>
						) : (
							<a
								href={getReleaseUrl(updateInfo)}
								target="_blank"
								rel="noopener noreferrer"
							>
								{t(
									"ui.common.updates.update_notification.see_release_notes_on_github",
								)}
							</a>
						)}
					</div>
				)}

				{downloading && downloadProgress && (
					<ProgressContainer>
						<p className="text-body-sm text-ink-muted">
							{t("ui.common.updates.update_notification.downloading")}
							{formatNumber(Math.round(downloadProgress.percent) / 100, {
								style: "percent",
							})}
						</p>
						<Progress value={downloadProgress.percent} className="mt-2" />
						<p
							className="mt-1 text-mono-sm text-ink-dim"
							/*
							 * The exact byte counts live here rather than in the sentence (issue
							 * #660): the line states the size a person reads (`21.5 MB of 45.1 MB`,
							 * the same spelling the budget refusals use), and a reader who wants
							 * the precise numbers - a bug report, a size comparison against a
							 * release page - hovers for them. GROUPED, also for that reader
							 * (review round 1, D6/U6): `524288 of 1048576` is a digit wall where
							 * `524,288 of 1,048,576` is scannable, and an exact count that the
							 * eye cannot hold is not the offer this tooltip makes.
							 */
							title={t("ui.common.updates.update_notification.detail_v2", {
								detail: formatNumber(downloadProgress.transferred),
								detail2: formatNumber(downloadProgress.total),
							})}
						>
							{formatByteSize(downloadProgress.transferred)}{" "}
							{t("ui.common.updates.update_notification.of")}{" "}
							{formatByteSize(downloadProgress.total)}
						</p>
					</ProgressContainer>
				)}

				{/*
				 * THE STILL-WORKING LINE (UX U1), same rule as the checking card's: one
				 * copy addition once the wait has outlasted the delay. The offer panel
				 * hides both controls while a download runs, so without this its whole
				 * state is two static lines until the watchdog reports.
				 *
				 * The subject is the DOWNLOAD (design D4, remediation round 2): what the
				 * watchdog cancels is the download's progress, not the connection - a
				 * connection is what the transport failure copy says on the check side.
				 */}
				{slowDownload && (
					<p className="mb-2 text-body-sm text-ink-muted">
						{t(
							"ui.common.updates.update_notification.still_downloading_a_download_that_stops_making_progress_is_cancel",
						)}
					</p>
				)}

				<CombinedUpdateSummary className="mt-3" />
				<UpdateActions>
					{!downloading && (
						<>
							{/* Dismiss first, commit last - the order every other
								    footer in the release uses, and the one a user's
								    hand learns. This component put the committing
								    button first in all three of its footers. */}
							<Button
								variant="tonal"
								size="sm"
								onClick={handleDeferUpdate}
								disabled={downloading}
							>
								{t("ui.common.updates.update_notification.update_later")}
							</Button>
							<CombinedUpdateTrigger />
							<Button
								variant="primary"
								size="sm"
								onClick={downloadUpdate}
								disabled={downloading}
							>
								{t("ui.common.updates.update_notification.download_update")}
							</Button>
						</>
					)}
				</UpdateActions>
			</UpdateContainer>,
			/*
			 * NO NOTICE SLOT ON THIS CARD (review U3). It used to carry "A new update is
			 * available: v0.30.1" in the wrapper's notice slot, and that sentence is now
			 * redundant BY CONSTRUCTION: the card only ever appears as the answer to
			 * something the user did (a press on the band, or an explicit check), and both
			 * of those press moments are seconds or minutes after the offer arrived - so
			 * the toast told the reader a thing they had just asked about, twice over the
			 * card's own "Version 0.30.1 is available". The slot itself stays: the error
			 * alert and the install-succeeded notice are the wrapper's own and are not
			 * this card's news.
			 */
		);
	}

	// If an update has been downloaded
	if (updateDownloaded && updateInfo) {
		return withErrorToast(
			<UpdateContainer>
				<h2 className="mb-3 text-heading text-ink">
					{t("ui.common.updates.update_notification.update_ready_to_install")}
				</h2>
				{/* "has been downloaded", not "is available": this is the state
					    AFTER the download, and reusing the available state's
					    sentence told the user nothing had happened. The version
					    they are on stays, because that is the comparison the
					    heading does not make. */}
				<p className="mb-2 text-body text-ink-muted">
					{t("ui.common.updates.update_notification.version")}
					{updateInfo.version}{" "}
					{t(
						"ui.common.updates.update_notification.has_been_downloaded_you_are_currently_using_version",
					)}
					{appVersion}.
				</p>
				{/* `text-body`, not a step down: this sentence is the whole
					    user-facing mitigation for the cancelled install, and it was the
					    least prominent text in the panel - a footnote under a line
					    carrying less consequence (review D2). Three sentences, not one
					    run-on whose payload trails a spliced clause (review D5). */}
				<p className="mt-2 text-body text-ink-muted">
					{t(
						"ui.common.updates.update_notification.installing_closes_the_app_while_the_update_is_verified_and_put_in",
					)}
				</p>
				{/* The one line that says what is happening, from the main process's own
				    phases rather than from a timer guessing at them (UX U5). It is the ONLY
				    carrier of that state: the button below keeps its own label while it is
				    disabled, so the person reads one sentence naming the current step
				    instead of that sentence beside a second, generic copy of it (UX U8). */}
				{installing ? (
					/* `<output>` rather than a `<p role="status">`: it is the element the
					   platform already treats as a live region for the result of an
					   action, which is exactly what this is (a11y/useSemanticElements). */
					<output className="mt-2 block text-body text-ink-muted">
						{installPhaseCopy(installPhase)}
					</output>
				) : null}

				<CombinedUpdateSummary className="mt-3" />
				<UpdateActions>
					<Button
						variant="tonal"
						size="sm"
						onClick={handleDeferUpdate}
						disabled={installing}
					>
						{t("ui.common.updates.update_notification.update_later")}
					</Button>
					{!installing && <CombinedUpdateTrigger />}
					{/* One click, then the line above says it heard: the pre-flight behind this
					    button can take seconds over a 1 GiB bundle. The label does not change
					    while it runs - the status line is what reports progress, and a button
					    that renamed itself would say the same generic thing twice (UX U8) and
					    widen at the instant of the press (UX U12). */}
					<Button
						variant="primary"
						size="sm"
						onClick={() => void installUpdate()}
						disabled={installing}
					>
						{t("ui.common.updates.update_notification.install_now")}
					</Button>
				</UpdateActions>
			</UpdateContainer>,
			/* The download's own confirmation, in the wrapper's notice slot (UX U6). */
			<FloatingAlert
				open={snackbarOpen}
				autoHideDuration={SUCCESS_TOAST_DURATION_MS}
				onClose={closeSnackbar}
				variant="success"
			>
				{t(
					"ui.common.updates.update_notification.update_downloaded_and_ready_to_install",
				)}
			</FloatingAlert>,
		);
	}

	/*
	 * A server update that failed, as a standing panel in the panel slot.
	 *
	 * It is the same surface `installFailed` above uses, for the same reason: the app
	 * is still on the old version, the user asked for the new one, and the next step
	 * is theirs - so the notice has to stay long enough to be read and carry the
	 * action. As a toast it was gone in six seconds, sat 625px below the panel the
	 * user was watching, and offered only Dismiss while its own copy said "then try
	 * again" with no way to (design D1, UX U1).
	 *
	 * It sits ABOVE the offer branch because it is the newer fact of the two when
	 * both are set - the offer is still available and the failure explains why it is
	 * still worth taking. A check that finds the release again clears the failure, so
	 * the offer takes the slot back rather than being hidden for the session.
	 *
	 * WHAT IT DELIBERATELY DOES NOT SAY: it names no durable record of the failure,
	 * because for a server update there is none. The Settings card's only failure
	 * record comes from `get-last-install-attempt` -> `readLastInstallAttempt`, which
	 * is written by the APP-install paths - `writePendingInstallMarker` inside the
	 * `quit-and-install` handler and the marker-recovery path - and `updateBackend`
	 * writes nothing there. The sentence this panel used to carry ("This is also
	 * recorded in Settings, under Application updates.") was true on the install
	 * panel above and false here, so following it landed the reader on an empty card
	 * - the exact nothing-to-go-on this panel exists to end (UX U5). The other
	 * pointer it could offer, the update service log, is a file no renderer surface
	 * can open (design D3/D6). A pointer is worth adding when a record exists to
	 * point at, and that is its own change.
	 */
	if (backendUpdateFailure) {
		/*
		 * THE FIELD FIRST, the split only as a fallback (review round 5, M1). The producer sends
		 * the installer's output as `installerOutput`, and a surface that re-derives it from the
		 * sentence is a second way to get the same fact - which drifts the moment the sentence
		 * changes. Reports written before that field existed still arrive as one string, so the
		 * split stays for them and nothing else.
		 */
		const failure = backendUpdateFailure.installerOutput
			? {
					sentence: backendUpdateFailure.message,
					output: backendUpdateFailure.installerOutput,
				}
			: splitInstallerOutput(backendUpdateFailure.message);
		/*
		 * A REFUSAL IS NOT A FAILURE (design round 1, D1).
		 *
		 * The fleet did not drain, so the app declined to touch the server - a
		 * deliberate, bounded choice whose copy already said so ("the app waited ten
		 * minutes rather than cut off work in flight") - and the frame it landed on
		 * said the opposite: a red triangle, the failure heading, and `Try again` as
		 * the emphasized control, which re-enters the same ten-minute wait. Nothing on
		 * it said the server was untouched or that the wait was the price of that.
		 *
		 * WHAT THIS ARM CHANGES, and why it is a branch rather than a reworded
		 * sentence: an update that FAILED and an update that was HELD BACK are two
		 * different events on one surface, so the heading, the announcement (this is
		 * `status`, not `alert`), the ink and the control order all differ. The one
		 * thing that must NOT differ is the repetition it makes easy: `Update later`
		 * is the emphasized action, because the app will offer this update again by
		 * itself - and the repeating action is the one that must not be the primary.
		 */
		const refusal = backendUpdateFailure.refusal;
		if (refusal) {
			return withErrorToast(
				<UpdateContainer>
					{/*
					 * ONE HEADING, BECAUSE ONE REFUSAL REMAINS (design round 2, D6;
					 * simplified 2026-09-29). It used to key on `installLanded`, because two
					 * of the three refusal sites happened AFTER the build had landed - the
					 * restart was held back, the install was not - and a fixed "The update
					 * didn't start" contradicted the sentence under it. The operator's
					 * directive removed the restart-leg drains, so the only refusal left is
					 * the install-less one (the rebuild install leg's) and the heading is
					 * fixed; "The update didn't finish restarting" went with its arm.
					 *
					 * CONTRACTED, LIKE THE SIBLINGS ON THIS PANEL (design round 3, D2). It
					 * shipped un-contracted beside "The server update didn't finish" and
					 * "The update wasn't installed" - the failure headings on this same
					 * surface, and the two a reader meets a scroll apart. The file mixes
					 * both spellings ("The server did not come back after the restart" is
					 * un-contracted), so this is a consistency call rather than a
					 * correctness one, decided the way the refusal's own neighbours are:
					 * one voice per panel. The stories' own waits and the capturer's claims
					 * name this literal, so they move together.
					 */}
					<UpdateHeading>
						{t("ui.common.updates.update_notification.the_update_didn_t_start")}
					</UpdateHeading>
					{/*
					 * THE LEAD LINE IS THE ACTIONABLE FACT (design D5): how many sessions are
					 * still working, and which. It used to sit in parentheses halfway down a
					 * muted five-line paragraph while the waiting panel spoke in full ink, so the
					 * panel asking for a decision was the quieter of the two. It is rendered at
					 * `text-ink`; the explanation below it stays muted, because it is context
					 * rather than something a reader can act on.
					 */}
					<p className="mb-2 text-body text-ink">
						{isolatedTokenNodes(failure.sentence)}
					</p>
					{failure.output && (
						<p className="text-body-sm text-ink-muted">{failure.output}</p>
					)}
					{/*
					 * THE REMEDY IS A COMMAND, SO IT RENDERS AS ONE (design D2). It used to
					 * be a clause inside the sentence, printed with literal backticks and no
					 * way to copy it, one panel away from `backend-update-non-managed` doing
					 * exactly this with the app's own `CommandBlock`. The label is copy the
					 * renderer owns; the COMMAND is the plan's and arrives as a field, so an
					 * install the app could not classify still names none.
					 */}
					{refusal.command && (
						<div className="mt-2">
							<p className="text-body-sm text-ink-muted">
								{t(
									"ui.common.updates.update_notification.to_update_now_run_this_yourself_in_a_terminal",
								)}
							</p>
							<CommandBlock command={refusal.command} />
						</div>
					)}
					{backendUpdateFailure.logPath && (
						<div className="mt-2">
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									void window.api.showItemInFolder(
										backendUpdateFailure.logPath as string,
									);
								}}
							>
								{t("ui.common.updates.update_notification.reveal_update_log")}
							</Button>
						</div>
					)}
					{/*
					 * DISMISS FIRST, COMMIT LAST - the order every other footer in this release
					 * uses, and the slot a hand learns as the committing one (design round 2,
					 * D7). Round 1 asked for the FILL to move to `Update later`; this commit
					 * moved the fill and the position, which put the only control that costs
					 * anything (`Try again` re-enters the ten-minute wait) in the slot that reads
					 * as "go". Both signals now agree on the safe action: the outline demoted to
					 * the left, the fill on the right.
					 */}
					<UpdateActions>
						<Button
							variant="tonal"
							size="sm"
							onClick={() => void updateBackend()}
						>
							{t("ui.common.actions.retry_again")}
						</Button>
						<Button
							variant="primary"
							size="sm"
							onClick={handleDismissBackendUpdateFailure}
						>
							{t("ui.common.updates.update_notification.update_later")}
						</Button>
					</UpdateActions>
				</UpdateContainer>,
			);
		}
		/*
		 * THE STRUCTURED ARM (reviews D1/D2/D3, U1-U6). When the backend names a
		 * failure, the panel is three lines - step, cause, remedy - and the machine
		 * record is a collapsed disclosure below them. The main process's `message`
		 * is deliberately unused here: it is the legacy sentence, composed without a
		 * locale, and using it beside translated controls is what produced an English
		 * cause under a Spanish heading (U4).
		 */
		const structured = backendUpdateFailure.failure;
		if (structured) {
			const stepLabel = failureStepLabel(structured.step);
			const canRestart = failureCanRestartServer(structured);
			const refused = structured.kind === "refused";

			/*
			 * THE CAUSE AN UNCLASSIFIED FAILURE CAN STILL NAME.
			 *
			 * `unknown` means this build maps no kind for the block - NOT that the updater
			 * said nothing. The contract refuses a block whose `error` is empty, so a
			 * sentence always exists here; the panel used to discard it and print only the
			 * remedy, whose first clause is "The updater did not name a cause.", putting a
			 * false statement where the one useful fact belonged. The helper bounds the
			 * sentence and masks the credential shapes an install emits, so this line is
			 * safe to screenshot; its own note says what it does not cover.
			 */
			const unknownCause =
				structured.kind === "unknown"
					? updaterFailureCauseLine(structured.error)
					: null;
			return withErrorToast(
				<UpdateContainer tone="failed">
					<UpdateHeading tone="failed">
						{structured.kind === "serve"
							? t("ui.common.updates.update_notification.failure_heading_serve")
							: t(
									"ui.common.updates.update_notification.the_server_update_didn_t_finish",
								)}
					</UpdateHeading>
					{stepLabel && <p className="text-meta text-ink-dim">{stepLabel}</p>}
					{structured.kind === "unknown" ? (
						/*
						 * ONE PARAGRAPH, AND IT IS THE TRUE ONE. The earlier reading (review U3)
						 * dropped the cause line because the remedy already opened "The updater
						 * did not name a cause." - true only while the block carries no sentence,
						 * which the contract makes impossible for this kind. With a cause, the
						 * REMEDY is the line that would lie, so the cause takes the paragraph and
						 * the false clause is not printed; the next steps are the actions below
						 * and the machine record in the disclosure. With no cause the remedy is
						 * the honest fallback, exactly as it was.
						 *
						 * WRAP INSIDE A TOKEN (design D3 / QA Q3). The cause is the updater's raw
						 * sentence, so it can be one unbroken run up to the helper's 240-character
						 * bound (a path, a hash, a URL); with default wrapping that run sat on one
						 * line and was clipped at the card edge. `overflow-wrap: anywhere`, not
						 * `break-words` (= break-word): only `anywhere` counts its break points in
						 * the min-content size, so it also holds when an ancestor sizes this
						 * paragraph from its content (flex/grid). The arbitrary property is the
						 * spelling this repo already uses for the same fix. Known kinds render
						 * translated copy with ordinary spaces and keep default wrapping.
						 */
						<p className="mt-1 text-body text-ink [overflow-wrap:anywhere]">
							{unknownCause ?? failureRemedyLine(structured)}
						</p>
					) : (
						<>
							<p className="mt-1 text-body text-ink">
								{failureCauseLine(structured)}
							</p>
							<p className="mt-1 text-body-sm text-ink-muted">
								{failureRemedyLine(structured)}
							</p>
						</>
					)}
					{structured.groupSurvived && (
						<p className="mt-1 text-body-sm text-ink-muted">
							{t(
								"ui.common.updates.update_notification.failure_consequence_group_survived",
							)}
						</p>
					)}
					{failureNothingRestarted(structured) && (
						<p className="mt-1 text-body-sm text-ink-muted">
							{t(
								"ui.common.updates.update_notification.failure_consequence_nothing_restarted",
							)}
						</p>
					)}
					{/*
					 * THE TERMINAL ESCAPE HATCH for a refusal: the app cannot make this
					 * change, so it hands over the command the plan named instead of
					 * offering a retry that re-enters the same refusal (review U2). No
					 * bypass flag is ever named here.
					 */}
					{refused && structured.command && (
						<div className="mt-3">
							<p className="text-body-sm text-ink-muted">
								{t(
									"ui.common.updates.update_notification.to_update_now_run_this_yourself_in_a_terminal",
								)}
							</p>
							<CommandBlock command={structured.command} />
						</div>
					)}
					{/*
					 * THE RAW RECORD, collapsed and already stripped of the cause
					 * sentence by the producer (review F2). It is evidence, not the
					 * diagnosis: the cause and remedy above are the primary block.
					 */}
					{backendUpdateFailure.installerOutput && (
						<InstallerOutput output={backendUpdateFailure.installerOutput} />
					)}
					{backendUpdateFailure.logPath && (
						<div className="mt-2">
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									void window.api.showItemInFolder(
										backendUpdateFailure.logPath as string,
									);
								}}
							>
								{t("ui.common.updates.update_notification.reveal_update_log")}
							</Button>
						</div>
					)}
					<UpdateActions>
						<Button
							variant="tonal"
							size="sm"
							onClick={handleDismissBackendUpdateFailure}
						>
							{t("ui.common.updates.update_notification.update_later")}
						</Button>
						{canRestart ? (
							/*
							 * THE PRIMARY ACTION IS THE REMEDY (review U1): the app started
							 * this server, so the press restarts it onto the build already on
							 * disk rather than repeating the install.
							 */
							<Button
								variant="primary"
								size="sm"
								onClick={() =>
									void updateBackend(
										structured.installVersion ?? structured.target ?? undefined,
									)
								}
							>
								{t("ui.common.updates.update_notification.restart_the_server")}
							</Button>
						) : refused || structured.kind === "serve" ? null : (
							/*
							 * NO REPEAT-INSTALL CONTROL ON THE SERVES THE APP MAY NOT BOUNCE
							 * (review U1): the remedy names the owning account, and a `Try
							 * again` beside it would perform the install that already landed.
							 * A refusal is the same shape: its own sentence points outside the
							 * app, so the only control left is `Update later`.
							 */
							<Button
								variant="primary"
								size="sm"
								onClick={() => void updateBackend()}
							>
								{t("ui.common.actions.retry_again")}
							</Button>
						)}
					</UpdateActions>
				</UpdateContainer>,
			);
		}
		return withErrorToast(
			<UpdateContainer tone="failed">
				<UpdateHeading tone="failed">
					{t(
						"ui.common.updates.update_notification.the_server_update_didn_t_finish",
					)}
				</UpdateHeading>
				<p className="mb-2 text-body text-ink-muted">
					{isolatedTokenNodes(failure.sentence)}
				</p>
				{/*
				 * The installer's own words as their own block, not welded onto the
				 * sentence above: the producer separates them with a blank line and the
				 * tail carries uv's nested `Caused by:` lines, which is the only part
				 * that says whether this was the network or the disk (reviews D1, U5).
				 */}
				{failure.output && <InstallerOutput output={failure.output} />}
				{/*
				 * The sentence above points at the update service log, and this is what
				 * makes that pointer a next step rather than a dead end: the renderer
				 * cannot derive the path (it is composed in the main process from the
				 * platform's user-data location or the launch's own override), so the
				 * report carries it and this hands it to the shell (review U5).
				 */}
				{backendUpdateFailure.logPath && (
					<div className="mt-2">
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								void window.api.showItemInFolder(
									backendUpdateFailure.logPath as string,
								);
							}}
						>
							{t("ui.common.updates.update_notification.reveal_update_log")}
						</Button>
					</div>
				)}
				<UpdateActions>
					<Button
						variant="tonal"
						size="sm"
						onClick={handleDismissBackendUpdateFailure}
					>
						{t("ui.common.updates.update_notification.update_later")}
					</Button>
					<Button
						variant="primary"
						size="sm"
						onClick={() => void updateBackend()}
					>
						{t("ui.common.actions.retry_again")}
					</Button>
				</UpdateActions>
			</UpdateContainer>,
		);
	}

	// If a backend update is available
	if (
		backendUpdateAvailable &&
		backendUpdateInfo &&
		detailOpen[UpdateType.BACKEND]
	) {
		/*
		 * THE NOTES THIS OFFER MAY QUOTE, or null. `notesForOffer` owns the
		 * question (its own module, so it is exercised by a test rather than by a
		 * DOM no suite here builds), and computing it once keeps the guard and the
		 * paragraph reading the same value.
		 */
		const offerNotes = notesForOffer(
			backendUpdateInfo.releaseNotes,
			backendUpdateInfo.latestVersion,
		);
		return withErrorToast(
			<UpdateContainer
				onClose={() => closeDetail(UpdateType.BACKEND)}
				closeLabel={t(
					"ui.common.updates.update_notification.close_server_update_details",
				)}
			>
				<h2 className="mb-3 text-heading text-ink">
					{t("ui.common.updates.update_notification.server_update_available")}
				</h2>
				{/*
				 * BOTH READINGS IN THE SENTENCE, when there are two. `currentVersion` is
				 * the install on disk - the thing the button moves - while the build
				 * serving this conversation can be an older one (a daemon this app
				 * adopted, or the restart that has not happened yet). The panel used to
				 * present the install's version as the one the reader "is currently
				 * using", which is false in exactly the states this change creates, and
				 * the correction was buried four mono lines down in Details (review D3,
				 * UX U1). Settings reads the daemon, so that sentence was the one the user
				 * could check.
				 */}
				<p className="mb-2 text-body text-ink-muted">
					{backendVersionSentence({
						latestVersion: backendUpdateInfo.latestVersion,
						installVersion: backendUpdateInfo.currentVersion,
						runningVersion: backendUpdateInfo.runningVersion,
					})}
				</p>
				{/*
				 * WHAT CHANGED, on the card that asks the reader to change something.
				 *
				 * The app's own offer has carried its notes from the start, so this
				 * panel was the one update surface in the app that named a new version
				 * and a benefit sentence and nothing at all about the change - which is
				 * the whole of what a reader deciding whether to move wants. Same shape
				 * as the app card's paragraph on purpose: the bounded lead, then the
				 * link for the rest, in the same weight and ink, so the two cards read
				 * alike rather than being two designs for one question.
				 *
				 * IT RENDERS ON EVERY ARM AND IS ABSENT WHEN NOTHING WAS READ. It is
				 * above the arm split because both arms ask the same question - the
				 * managed press and the by-hand command are two ways to perform one
				 * update - and because a paragraph that appeared on only one of them
				 * would be the asymmetry this change exists to remove, one level down.
				 * Absent is the ordinary case on a machine that cannot reach GitHub, and
				 * the panel says nothing rather than claiming nothing changed: the same
				 * rule `releaseNotes` carries on the producer's side.
				 *
				 * NO `parse` AND NO PROSE UTILITIES, unlike the app card's copy of this
				 * paragraph. That one injects third-party HTML from the update feed and
				 * needs `RELEASE_NOTES_PROSE` to put its headings and bullets back;
				 * this one is a string the main process already flattened to a single
				 * run of text, so rendering it as text is the whole job - and treating
				 * it as HTML would be how a release note containing a tag became markup.
				 */}
				{/*
				 * NAMED ONLY WHEN IT IS THE RELEASE THIS OFFER IS ABOUT, which is
				 * `notesForOffer`'s question - a stale or hand-edited cache entry
				 * must not put another release's lead under this heading. The label
				 * states the provenance rather than leaving it to the link's target
				 * on hover: the lead is a quote, and a quote whose subject is unnamed
				 * reads as this release's own summary until the reader opens it.
				 */}
				{offerNotes && (
					/*
					 * `break-words` because the producer will pass a wall of text through
					 * rather than invent a boundary in it (its own test pins a
					 * 900-character unbroken run), and this card is a scroll container:
					 * an unbreakable 400-character line would widen the cross axis, so
					 * the card would grow a horizontal scrollbar.
					 *
					 * THE LINK CARRIES NO `ml-2`, UNLIKE THE APP CARD'S COPY OF THIS
					 * PARAGRAPH, and the difference is measured rather than stylistic:
					 * the `{" "}` before it is the separator, and a margin is not a
					 * space. At this card's 368px content box the label wraps to its own
					 * line, where `ml-2` became an 8px hanging indent nothing else in the
					 * paragraph carries (the committed frames put the paragraph at x=880
					 * and the wrapped label at x=888). `whitespace-nowrap` keeps the
					 * label whole - without it the first frame taken of this state showed
					 * "View full release" / "notes", two fragments of prose rather than
					 * one control.
					 *
					 * THE SIBLING CARD KEEPS BOTH DEFECTS, deliberately and on the
					 * record: its "View full release notes" link is inside the same
					 * `w-100` `UpdateContainer`, so it breaks mid-phrase exactly the same
					 * way when its notes pass 400 characters - but the fix belongs on
					 * that container's shared `[&_a]` rule, which every card in this file
					 * inherits, and landing it here would repaint frames of states this
					 * change does not touch. It is recorded as a follow-up on the pull
					 * request instead of being quietly half-fixed.
					 */
					<div className="mt-2 break-words text-body text-ink-muted">
						{t("ui.common.updates.update_notification.release_notes_caption")}
						{offerNotes.summary}{" "}
						<a
							href={offerNotes.url}
							target="_blank"
							rel="noopener noreferrer"
							className="whitespace-nowrap"
						>
							{t(
								"ui.common.updates.update_notification.view_full_release_notes_for",
							)}
							{offerNotes.version}
						</a>
					</div>
				)}
				{/*
				 * NOT ON THE APP-OWNED ARM. "Updating the server will improve AI
				 * functionality, improve security, and fix bugs" is a benefit claim rather
				 * than a fact, and this file's own defect was a surface asserting what the
				 * check had not established (review D5). It is also incoherent on a card
				 * whose remedy says nothing on this screen moves the environment: it
				 * promises the reader the upside of an update this panel cannot perform.
				 * It stays on the arms where the reader (or the button) does perform it, and
				 * dropping it here is what shortens the tallest state the section has
				 * (review D1).
				 */}
				{!backendUpdateInfo.appOwned && (
					<p className="mt-2 text-body-sm text-ink-muted">
						{t(
							"ui.common.updates.update_notification.updating_the_server_will_improve_ai_functionality_improve_securit",
						)}
					</p>
				)}

				{backendUpdateInfo.canManageUpdate ? (
					<>
						{/*
						 * WHAT THE CLICK COSTS, before the click (review U3). This is the one
						 * update path where the app knows it will restart something, and the
						 * fact - the app's own daemon is bounced, dropping a turn in flight -
						 * first appeared AFTER the press, in the in-flight panel. It is the
						 * plan's own sentence for a daemon the app started, and the ownership
						 * reading decides whether that is the sentence this machine gets
						 * (reviews D7, U7; UX U9) - see `managedCostSentence`.
						 */}
						<p className="mt-4 text-body text-ink">
							{managedCostSentence(backendUpdateInfo)}
						</p>
						<CombinedUpdateSummary className="mt-3" />
						<UpdateActions>
							<Button
								variant="tonal"
								size="sm"
								onClick={handleDeferBackendUpdate}
								disabled={checking}
							>
								{t("ui.common.updates.update_notification.update_later")}
							</Button>
							<CombinedUpdateTrigger />
							<Button
								variant="primary"
								size="sm"
								onClick={() => void updateBackend()}
								disabled={checking}
							>
								{checking
									? t("ui.common.updates.update_notification.updating")
									: t("ui.common.updates.update_notification.update_server")}
							</Button>
						</UpdateActions>
						{/*
						 * The classification evidence renders on THIS branch too. It used to
						 * exist only in the by-hand branch, which is where a global install
						 * always landed before this change made the app-driven arm
						 * reachable - so the provenance sentence and the classification left
						 * the screen at the moment the app started acting (review R1-2).
						 */}
						{backendUpdateInfo.detail && (
							<PanelDetails detail={backendUpdateInfo.detail} />
						)}
					</>
				) : (
					<>
						{/* The same treatment as the manual-required panel's sentence - one
							    weight, no hue swap. It used to be `text-warning` here and 13px
							    `text-ink-muted` there, for the same sentence, so the only thing
							    marking "this one needs you" was a colour (review D5). */}
						<p className="mt-4 text-body text-ink">
							{backendUpdateInfo.remedy ??
								t(
									"ui.common.updates.update_notification.the_server_is_installed_outside_the_app_so_use_the_tool_you_insta",
								)}
						</p>
						{backendUpdateInfo.updateCommand && (
							<CommandBlock command={backendUpdateInfo.updateCommand} />
						)}
						{/* The same closing sentence and the same details line as the other
							    producer of this state: a user who reached it from a version check
							    used to get the command with no explanation of what was classified,
							    and no hint that the button below re-reads the server (review U15).
						    On the APP-OWNED arm the component renders nothing at all - see its
							   own note on `appOwned`, which is where the reason lives so both doors
							   into this state carry it. */}
						<ManualRemedyNote
							command={Boolean(backendUpdateInfo.updateCommand)}
							sourceBuild={backendUpdateInfo.sourceBuild === true}
							appOwned={backendUpdateInfo.appOwned === true}
						/>
						<UpdateActions>
							<Button
								variant="tonal"
								size="sm"
								onClick={handleDeferBackendUpdate}
								disabled={checking}
							>
								{/*
								 * "UNDERSTOOD" RATHER THAN "UPDATE LATER" ON THE APP-OWNED ARM (review
								 * round 1, U3). There is nothing here to defer: the app will not perform
								 * this update at all, so "later" promises an update that never arrives
								 * while the reader is shown no residue of it. The dismissal still
								 * records a deferral - a fact the reader cannot act on from here must not
								 * be re-raised by every five-minute check - but the label no longer
								 * promises a future the app cannot reach.
								 */}
								{backendUpdateInfo.appOwned
									? t("ui.common.updates.update_notification.understood")
									: t("ui.common.updates.update_notification.update_later")}
							</Button>
							{/*
							 * AND ONE CHECK CONTROL, NOT TWO (review round 1, U5). Both this button
							 * and the pane's own "Check for updates" run the same check and produce
							 * the same panel, so a reader could reasonably believe one checked the
							 * app and the other the server. On the command arm the button is what
							 * the closing sentence tells the reader to press - it stays, and it stays
							 * where that sentence is. On the app-owned arm the closing sentence is
							 * gone (U1) and the route is a restart, which re-runs the check anyway, so
							 * the panel keeps the dismiss and leaves the check to the pane.
							 */}
							{!backendUpdateInfo.appOwned && (
								<Button
									variant="primary"
									size="sm"
									onClick={() => void checkForAllUpdates()}
									disabled={checking}
								>
									{checking
										? t("ui.common.updates.update_notification.checking")
										: t(
												"ui.common.updates.update_notification.check_for_updates",
											)}
								</Button>
							)}
						</UpdateActions>
						{backendUpdateInfo.detail && (
							<PanelDetails detail={backendUpdateInfo.detail} />
						)}
					</>
				)}
			</UpdateContainer>,
			/*
			 * NO NOTICE ON THIS BRANCH (review D6). The panel top-inline-end already says
			 * "Server version X is available", so the toast in the opposite corner was
			 * the same news twice in two spellings - "v0.56.0" and "0.56.0" - and it
			 * only ever appeared for the arm that manages the update, i.e. the arm whose
			 * panel the user is looking at. The notice slot stays for the branches whose
			 * news the panel does NOT carry: the failure toast and the completion.
			 */
		);
	}

	// If a backend update has been completed and is still inside its window
	if (backendCompletion !== null) {
		/*
		 * THE FLEET NEWS RIDES THIS NOTICE (design §2b, 2026-09-29). The completion
		 * is the popup's one moment with nothing else on screen, and the count is a
		 * reading the attempt took - N sessions still on the old build, on their way
		 * onto it when they next stop or go idle. N = 0 is today's one-line toast and
		 * holds `SUCCESS_TOAST_DURATION_MS` (5 s); N >= 1 or an unmeasured count
		 * adds the second line (see `completionSessionsLine`) and holds
		 * `BACKEND_COMPLETION_DETAIL_DURATION_MS` (8 s). The expiry clock is owned
		 * by the state effect above from arrival. `key={backendCompletion.id}`
		 * remounts this mirror timer on any replacement (even an identical one)
		 * so an older `FloatingAlert` timer can never fire `onClose` into a newer
		 * completion, and unmount clears it on expiry, close or masking.
		 */
		const sessionsLine = completionSessionsLine(
			backendCompletion.sessionsOnOldBuild,
		);
		return withErrorToast(
			null,
			/*
			 * A completion is the one branch with no panel to carry it, so it takes the
			 * notice slot: it is a notice, and the box holds one message - the error's,
			 * if there is one (UX U6).
			 */
			<FloatingAlert
				key={backendCompletion.id}
				open={true}
				autoHideDuration={
					backendCompletionDurationMs ?? SUCCESS_TOAST_DURATION_MS
				}
				onClose={dismissBackendCompletion}
				variant="success"
			>
				{t(
					"ui.common.updates.update_notification.server_update_completed_successfully",
				)}
				{sessionsLine === null ? null : (
					<p className="text-body-sm text-ink">{sessionsLine}</p>
				)}
			</FloatingAlert>,
		);
	}

	/*
	 * The install on disk and the server SERVING this app are on different builds.
	 *
	 * A panel rather than the completion toast, because the toast is a claim about
	 * the server and the server has not moved: the app is attached to a daemon it did
	 * not start, or an attempt landed while no app was watching. On those two arms
	 * the app deliberately does not bounce that process - nor may it - and the panel's
	 * sentence names the reader's own step. On the arm where the app STARTED the
	 * daemon (`restartable`, carried by the producer) the panel offers the restart as
	 * an action instead of only describing it (UX U2), because a stated fact with
	 * nothing to press is the same defect one panel further along. The truth is
	 * also self-concealing: the install is now latest, so no later check re-offers
	 * anything and nothing else on any surface says the two readings differ
	 * (reviews R1-3, D3, UX U1/U6, QA Q-1/Q-2). It renders only when no offer or
	 * status panel is up, because those already name both readings themselves.
	 *
	 * A THIRD STATE rides it, and its first paragraph is the whole fix for UX U1: the
	 * app's own restart onto its own environment finished and the server did not
	 * answer afterwards (`kind: "restart-failed"`). Its readings cannot be compared,
	 * because one of them does not exist any more - and the missing one is the news.
	 */
	if (backendSkewNotice) {
		const {
			installVersion,
			runningVersion,
			unattended,
			restartable,
			releaseRead,
			appOwnedEnvironment,
			kind,
		} = backendSkewNotice;
		/*
		 * WHETHER THE PRESS THIS PANEL OFFERS IS THE ACTION ITS LABEL NAMES, and it
		 * takes BOTH ownership readings (design D5). `restartable` answers who started
		 * the DAEMON, which is true in GLOBAL_INSTALL mode too; `appOwnedEnvironment`
		 * answers whose INSTALL `update-backend` would move. Only on the app-owned arm
		 * does the press run the publish-and-restart this label promises; on a global
		 * install the same press runs the install's own updater (an install) or lands on
		 * the by-hand panel, which is the "action that cannot act" class this whole line
		 * of work exists to remove. So the control needs both, while the SENTENCE may
		 * still describe what the daemon's owner can do.
		 */
		const actionRestartsTheServer = restartable && appOwnedEnvironment;
		const serverDidNotComeBack = kind === "restart-failed";
		return withErrorToast(
			<UpdateContainer>
				<UpdateHeading>
					{serverDidNotComeBack
						? t(
								"ui.common.updates.update_notification.the_server_did_not_come_back_after_the_restart",
							)
						: t(
								"ui.common.updates.update_notification.the_server_is_on_an_older_build_than_the_install",
							)}
				</UpdateHeading>
				<p className="mb-2 text-body text-ink-muted">
					{kind === "up-to-date"
						? releaseRead
							? t(
									"ui.common.updates.update_notification.this_machine_s_install_is_up_to_date",
									{
										detail: String(
											installVersion ? ` (${installVersion})` : "",
										),
										detail2: String(
											runningVersion ??
												t(
													"ui.common.updates.update_notification.an_older_build",
												),
										),
									},
								)
							: t(
									"ui.common.updates.update_notification.this_machine_s_install_is",
									{
										detail: String(
											installVersion ??
												t(
													"ui.common.updates.update_notification.a_newer_build",
												),
										),
										detail2: String(
											runningVersion ??
												t(
													"ui.common.updates.update_notification.an_older_build",
												),
										),
									},
								)
						: kind === "restart-failed"
							? t(
									"ui.common.updates.update_notification.the_install_is_now_at",
									{
										detail: String(
											installVersion ??
												t(
													"ui.common.updates.update_notification.the_new_version",
												),
										),
									},
								)
							: unattended
								? t(
										"ui.common.updates.update_notification.an_update_you_started_before_quitting_finished_while_local",
										{
											detail: String(
												installVersion ??
													t(
														"ui.common.updates.update_notification.a_newer_version",
													),
											),
											detail2: String(
												runningVersion
													? t(
															"ui.common.updates.update_notification.which_still_reports",
															{ runningversion: String(runningVersion) },
														)
													: "",
											),
										},
									)
								: /*
									 * THE RESTART THAT DID NOT TAKE IS NOT A DAEMON STARTED ELSEWHERE
									 * (design D1). This clause used to be the `!unattended` fall-through, so on
									 * a machine where the app had just tried and failed to restart its OWN
									 * daemon the panel said that daemon "was started outside Local Operator" -
									 * beside the next paragraph's "This app started that server". Two
									 * sentences, one panel, opposite claims, and the first one false. When the
									 * app owns the daemon the only honest statement is the two readings it
									 * has: the install is at X and the server is still on Y.
									 */
									restartable
									? /*
										 * THE RESTART THAT DID NOT TAKE (design D12). `kind: "landed"` is
										 * reachable only from a COMPLETION - the app published nothing, moved
										 * its own daemon onto the install and read the daemon afterwards
										 * (`update-notification.tsx`'s completion listener; the sibling
										 * `up-to-date` kind is the check's arm and its paragraph is above) - so
										 * inside this branch the missing restart IS the fact, and naming it is
										 * the difference between an outcome and a paragraph the reader can only
										 * tell apart from the one they pressed by memory. The arm exists
										 * because the app's own restart did not take, the only control offered
										 * is the one just pressed, and pressing it again costs a second outage and
										 * another wait for the fleet to drain. Its sibling arm - the restart that left
										 * NOTHING answering - got a heading of its own for the same reason; this
										 * is the clause that closes the asymmetry, and it needs no new guard:
										 * `landed` plus this branch's non-unattended, `restartable` reading is
										 * exactly the press that failed (a guard on `notRestarted` here would be
										 * always-true, the unreachable shape this file removes).
										 */
										t(
											"ui.common.updates.update_notification.the_install_is_now_at_v2",
											{
												detail: String(
													installVersion ??
														t(
															"ui.common.updates.update_notification.the_new_version",
														),
												),
												detail2: String(
													runningVersion ??
														t(
															"ui.common.updates.update_notification.the_build_it_loaded",
														),
												),
											},
										)
									: t(
											"ui.common.updates.update_notification.the_install_is_now_at_v3",
											{
												detail: String(
													installVersion ??
														t(
															"ui.common.updates.update_notification.the_new_version",
														),
												),
												detail2: String(
													runningVersion
														? t("ui.common.updates.server.on_version", {
																version: runningVersion,
															})
														: "",
												),
											},
										)}
				</p>
				<p className="mb-2 text-body text-ink-muted">
					{/*
					 * WHO CAN MOVE IT, on the arm where nobody here can (review round 1, UX
					 * U2). This sentence used to be a fact with no actor and no exit -
					 * "It moves onto the new build when it restarts - Local Operator does
					 * not restart a server it did not start", where the trigger it named was
					 * taken away by its own second clause. The reader's two actions both
					 * reproduced the panel: restarting the app re-adopts the same daemon and
					 * a re-check re-raises the same reading pair, so the notice was a nag
					 * with no exit for a state they could not clear. It names the route now
					 * - the outside process is the thing to restart, and the app starting
					 * its OWN server is the other half of the same move. Both are real: the
					 * daemon that comes back reads the environment an update already moved.
					 *
					 * AND WHAT THE PRESS COSTS, BEFORE THE PRESS (design D3). This panel used
					 * to be the one commit control in this component with no cost line above it:
					 * the price - the server going down, and the wait for the turns already
					 * running to finish - was stated only in the in-flight panel, one batch later,
					 * when it could no longer be withdrawn. The same press is offered in two states - the server
					 * behind the install, and the server that did not come back - and each has
					 * its own sentence over the bound they share (`RESTART_COST_SENTENCE`,
					 * `RESTART_COST_SENTENCE_SERVER_DOWN` and `RESTART_OUTAGE_BOUND` above,
					 * which design D13 split when it found the single leaf billing the
					 * server-down arm for an outage it had already paid). It applies to the
					 * arm this change gives the control to (`actionRestartsTheServer`), which
					 * is why the two sentences below it are still main's own.
					 */}
					{serverDidNotComeBack
						? actionRestartsTheServer
							? t(
									"ui.common.updates.update_notification.this_app_started_that_server_so_it_can_restart_it",
									{
										restartcostsentenceserverdown: String(
											RESTART_COST_SENTENCE_SERVER_DOWN(),
										),
									},
								)
							: /*
								 * Reachable, and review round 2's ordering is why it is worth saying:
								 * design D14 filed this string as copy no producer could paint, because the
								 * only producer of `serverDidNotComeBack` sent `restartable: true` by
								 * construction. That reading was the R8 defect one level down - the arm
								 * now carries `backendIsAppOwned()`, so on an ADOPTED daemon whose restart
								 * did not take the app is honest about not being able to bounce it, and
								 * this is the sentence such a launch reads. Do not remove it as unused.
								 */
								t(
									"ui.common.updates.update_notification.nothing_is_serving_this_conversation_until_that_server_is_running",
								)
						: actionRestartsTheServer
							? t(
									"ui.common.updates.update_notification.this_app_started_that_server_so_it_can_restart_it_onto_the",
									{ restartcostsentence: String(RESTART_COST_SENTENCE()) },
								)
							: restartable
								? t(
										"ui.common.updates.update_notification.restart_local_operator_and_the_server_comes_back_on_the_new_build",
									)
								: t(
										"ui.common.updates.update_notification.the_server_serving_this_app_was_started_outside_local_operator_wh",
									)}
				</p>
				{/*
				 * DISMISS FIRST, COMMIT LAST (design D4), which is this component's own rule -
				 * "the order every other footer in the release uses, and the one a user's hand
				 * learns". The row used to put the committing control first and `Understood`
				 * last, and the cost of the inversion was not cosmetic: dismissing records the
				 * reading in `dismissedSkewRef`, so a habit-trained press on the rightmost
				 * button buried the only surface that states the skew for that pair.
				 *
				 * THE ACTION THE SENTENCE USED TO ONLY DESCRIBE (UX U2). "Restart Local
				 * Operator and the server comes back on the new build" was a true fact with
				 * nothing to press: this panel's only control was "Understood", so a reader
				 * who wanted the new build had to work out for themselves that quitting and
				 * relaunching was the step. It is reachable now, and the app performs it:
				 * `update-backend` on this install publishes nothing - the install is already
				 * the published release - and restarts the daemon onto it, which is exactly
				 * what the sentence promises.
				 *
				 * NO IN-FLIGHT LABEL, because there is no in-flight state to label (design
				 * D6): the press clears this notice and raises `checking` in the same batch,
				 * and the `checking` branch returns earlier in the component, so the whole
				 * panel is replaced - the in-flight panel IS the affordance, and a
				 * `checking ? "Restarting..." : ...` here was dead code that read, in the diff,
				 * as coverage it never had.
				 *
				 * The panel is cleared on the press WITHOUT recording it as dismissed, so a
				 * restart that does not close the gap lets the same reading speak again
				 * rather than burying a skew the user just tried to fix.
				 */}
				<UpdateActions>
					<Button
						variant={actionRestartsTheServer ? "tonal" : "primary"}
						size="sm"
						onClick={() => {
							dismissedSkewRef.current = skewKey(backendSkewNotice);
							setBackendSkewNotice(null);
						}}
					>
						{t("ui.common.updates.update_notification.understood")}
					</Button>
					{actionRestartsTheServer && (
						<Button
							variant="primary"
							size="sm"
							onClick={() => {
								setBackendSkewNotice(null);
								void updateBackend(installVersion);
							}}
						>
							{t("ui.common.updates.update_notification.restart_the_server")}
						</Button>
					)}
				</UpdateActions>
			</UpdateContainer>,
		);
	}

	/*
	 * Nothing to offer: no update in play, no failure to report, no check running.
	 *
	 * The toast still renders through the wrapper, and this is the branch that
	 * carries it. Before the toast had a wrapper it was an early return of its own,
	 * so it appeared here; folding it into the panels without this last call would
	 * have dropped every message that is NOT about a panel state - a check that
	 * failed, a download that was rejected - which is a worse version of the defect
	 * being fixed (design D1, UX U1).
	 */
	return withErrorToast(null);
};

/**
 * Truncates text to a specified length and adds an ellipsis if needed
 */
const truncateText = (text: string, maxLength: number): string => {
	if (text.length <= maxLength) return text;
	return `${text.substring(0, maxLength)}...`;
};

/**
 * Gets the URL to the release notes
 */
const getReleaseUrl = (updateInfo: UpdateInfo): string => {
	if (updateInfo.releaseNotes && typeof updateInfo.releaseNotes !== "string") {
		const releaseNotesObj = updateInfo.releaseNotes as { path?: string };
		const defaultUrl = `https://github.com/damianvtran/local-operator-ui/releases/tag/v${updateInfo.version}`;
		return releaseNotesObj.path || defaultUrl;
	}

	return `https://github.com/damianvtran/local-operator-ui/releases/tag/v${updateInfo.version}`;
};
