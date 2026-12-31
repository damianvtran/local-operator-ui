import { createHash, randomUUID } from "node:crypto";
import { t } from "../../i18n";
import type {
	AddressHistoryRequest,
	AddressHistoryResponse,
} from "../../shared/browser-address-history";
import { isExtensionId } from "../../shared/browser-extensions";
import {
	type BrowserHandoffRequest,
	type BrowserHandoffReservation,
	type BrowserPresentationIdentity,
	browserHandoffOrigin,
	parseBrowserHandoff,
} from "../../shared/browser-handoff";
import type { MediaPermissionView } from "../../shared/browser-media-permission";
import type {
	PasskeyNoticeView,
	PendingAuthRequestView,
} from "../../shared/browser-passkey-notice";
import type {
	HumanTabAction,
	HumanTabActionOutcome,
} from "../../shared/browser-tab-action";
import { parseInternalUrl } from "../../shared/internal-pages";
import { localWebUrl } from "../../shared/local-host";
import type { ArmedWindows } from "./actions/armed-window";
import type {
	ActionPresence,
	BrowserActionContext,
	HostFacts,
} from "./actions/context";
import { requesterOf, sessionIdOf, stringParam } from "./actions/context";
import * as downloadActions from "./actions/download";
import { withOriginGate } from "./actions/gate";
import * as geometryActions from "./actions/geometry";
import * as inputActions from "./actions/input";
import * as networkActions from "./actions/network";
import * as pageActions from "./actions/page";
import { PRESENCE_PAGE_SOURCE } from "./actions/page-programs.gen";
import * as queryActions from "./actions/query";
import * as recordingActions from "./actions/recording";
import * as selectActions from "./actions/select";
import * as setvalueActions from "./actions/setvalue";
import * as tabActions from "./actions/tabs";
import * as uploadActions from "./actions/upload";
import { collectAddressHistory, mergeAddressHistory } from "./address-history";
import type { ConsentDecision } from "./approvals";
import { ChromeTabOrder } from "./chrome-tab-order";
import { BrowserHostError } from "./errors";
import {
	type BrowserHistoryStore,
	createBrowserHistoryStore,
} from "./history-store";
import {
	armInternalNavigation,
	displayTitleFor,
	displayUrlFor,
	internalDocumentUrl,
	internalPageOf,
} from "./internal-pages";
import {
	logsLevelAdmitsErrors,
	startLogCapture,
	takeConsoleErrorCounts,
} from "./log-capture";
import { type OpenedChildKind, OpenedTabsLedger } from "./opened-tabs";
import { PageControls, type PageZoomCommand } from "./page-controls";
import { PasskeyContinueLinks } from "./passkey-continue-link";
import { createActionPresence } from "./presence/action-presence";
import { type ArbiterClock, HumanArbiter, actuates } from "./presence/arbiter";
import { PresenceController } from "./presence/controller";
import { presenceTexts } from "./presence/labels";
import { PRESENCE_PAGE_CONFIG } from "./presence/page-config";
import { COMMAND_TIMEOUTS_S, type Method, PROTO_VERSION } from "./protocol";
import type { ContentRect, TabRecord } from "./registry";
import { redactToken, surfaceToken } from "./registry";
import type { PersistedTab } from "./session-store";
import { permittedScheme } from "./settle";
import { TabAudioTracker } from "./tab-audio";
import { TabFaviconStore } from "./tab-favicon";
import type { UserAttentionEntry } from "./user-attention";
import { ACCESS_RESULT_TTL_MS } from "./vendor/driver/access-queue";
import { SCRIPTING_DEADLINE_MS, deadline } from "./vendor/driver/deadline";
import { safeHttpUrl } from "./vendor/driver/origin-policy";

const DUPLICATABLE_WEB_URL = /^https?:\/\//i;

/**
 * The command dispatcher, and the operations the app's own chrome uses.
 * Design: docs/design/ui-browser-tab.md 4 (the method matrix), 6.4 (per-tab
 * serialisation), 10.5 (the ownership lane), 11.2 (layout authority).
 *
 * The dispatcher is deliberately thin: it decides what may run concurrently, what
 * the ownership gate applies to, and which action a method names. Every decision
 * with a rule behind it lives in the action, the registry or the approval store.
 *
 * THE ORDER OF THE TWO GATES, which is not arbitrary:
 * 1. the per-tab lane (`busy` rather than a silent queue), because a second
 *    command arriving on a tab must be refused before it does any work at all;
 * 2. the ownership lane, inside the tab lane, because `owner_finish` closing a
 *    tab must not overtake that same owner's in-flight `goto`.
 */

/**
 * The actions whose result describes the CURRENT document, and therefore must be
 * authorized against it — on entry and again on the result (see
 * `authorizedPerform`, and `NAVIGATION_ACTIONS` for the one thing the two
 * families of action answer differently). Narrower than `TAB_SCOPED`: `close` and
 * `retitle` address a tab but say nothing about its document.
 */
const DOCUMENT_SCOPED: ReadonlySet<string> = new Set([
	"read",
	// The structured reads (`styles`, `hit_test`, `ancestors`) describe the
	// CURRENT document exactly as `read` does, so a result that raced a
	// navigation it did not cause must be discarded the same way.
	"styles",
	"hit_test",
	"ancestors",
	"snapshot",
	// `query` is a read of the CURRENT document's DOM (CSS in, descriptors out),
	// so it is authorized on entry and again on the result exactly as `read` is:
	// an answer that raced a navigation it did not cause must be discarded, not
	// reported as the new page's (agent review round 2 on the query slice — the
	// action was missing from BOTH sets).
	"query",
	// `copy` reads an element's text out of the CURRENT document and puts it on the
	// user's clipboard, which is the strongest reason in this set to hold it to the
	// entry document: an answer that raced an autonomous navigation would mean the
	// clipboard now holds text from a document the agent was never approved for,
	// and the receipt would describe it as the approved page's. It is NOT a
	// NAVIGATING_ACTION — copying drives no click and fetches nothing — so the
	// per-hop Document gate stays off, exactly as it does for `read`.
	"screenshot",
	"click",
	"type",
	"press",
	// `paste` writes text into an editing host on the CURRENT document and
	// reports its read-back, exactly like `type`.
	"paste",
	// `hover` dispatches page events at the CURRENT document and reports its hit
	// stack, so it is authorized on entry and on the result exactly like `click`.
	"hover",
	"select",
	// `setvalue` writes into a control on the CURRENT document and reports the
	// value it read back from it, so it is authorized on entry and on the result
	// exactly as `select` is: an answer that raced a navigation it did not cause
	// must be discarded, never reported as the new page's.
	"setvalue",
	"scroll",
	"logs",
	"copy",
	// `download` names a control on the CURRENT document (the link or button that
	// starts the file) and `upload` names a file input on it, so both are authorized
	// against that document on entry and again on the result. BOTH are in the
	// NAVIGATING_ACTIONS set below — each reaches its own control by driving the page,
	// and an auto-submitting form turns an attach into a navigation — and NEITHER is
	// in NAVIGATION_ACTIONS (the per-hop gate stays off for both); the set comments
	// say why, and the pair is what replaced the single post-hoc check the round-1
	// review refused (M2).
	"download",
	"upload",
	// `record_start` captures PIXELS of the current document, which is the same
	// class of data `screenshot` gates, so it is authorized against that document
	// on entry and again on the result (D8). `record_stop` reveals nothing new —
	// it ends a capture the current document already authorized and writes bytes
	// whose destination was approved at start — so it is deliberately NOT in this
	// set. NEITHER is a NAVIGATING_ACTION: a recording does not drive the page.
	"record_start",
]);

/**
 * The actions whose own work may legitimately change the document the tab is
 * showing, and so the only ones whose epoch change is ADOPTED instead of read as a
 * race with a navigation they did not cause.
 *
 * `click` follows a link or submits a form and `type` can submit one; `download`
 * reaches its click by calling the action directly (`actions/download.ts`), so it
 * can land the tab somewhere new exactly as `click` can. Leaving it out was a real
 * defect (review round 1, M2): its epoch change fell into the non-navigating
 * branch, which refuses the answer with `reason: "changed"` — so the call was
 * refused with NO ORIGIN NAMED and the tab was left sitting on the document it
 * reached, fetched with the user's cookies.
 *
 * `upload` IS THE SAME CASE ON THE SIBLING VERB, and it is the round-2 review's
 * R2-1: attaching files fires the input's `change` handler, and a form that
 * submits itself from that handler — the standard "pick a file and it uploads"
 * shape, and the shape PR A's QA measured failing with Chromium's raw `-32000` —
 * navigates in the same tick. It was left in `DOCUMENT_SCOPED` alone, so an
 * upload that navigated got `reason: "changed"`, no origin named, and no restore,
 * which is exactly the control round 1 refused for `download` ("a control that
 * protects the model's report and not the user's browser"). Membership here is
 * what makes the reached document judged by `documentAllowed` instead: an
 * APPROVED landing passes and an UNAPPROVED one refuses WITH the origin named and
 * the landing reverted.
 *
 * NEITHER IS IN `NAVIGATION_ACTIONS` BELOW, and the reason is the same for both:
 * the per-hop gate decides DOCUMENT-stage requests, and it would refuse the
 * cross-origin URL a download is routinely fetched from (a signed S3 or CDN link)
 * and fail the page's own subresource loads under an upload for no consent gain.
 * See that set's own comment.
 */
const NAVIGATING_ACTIONS: ReadonlySet<string> = new Set([
	"click",
	"type",
	"press",
	"paste",
	// `hover` cannot navigate by ITSELF, but the page's own `mouseenter`/`mouseover`
	// handler can (menus and router links do exactly that), and measured against the
	// built app (scripts/browser-hover-press-proof.mjs, `/navhover`) a hover whose
	// handler sent the tab to an unapproved origin was refused with `origin_not_allowed`
	// while the tab STAYED on the unapproved page. Membership here is what restores it
	// to the entry document (and adopts an approved landing instead of reporting
	// `changed`). It is deliberately NOT in NAVIGATION_ACTIONS: no per-hop `Fetch`
	// gate, for the reason that set's comment gives.
	"hover",
	// A select change handler can navigate just like hover: adopt/authorize the
	// landing on success OR throw, and restore if unapproved. No native popup,
	// no agent-initiated document request to intercept with Fetch.
	"select",
	// A `setvalue` change handler can navigate exactly like a select change: an
	// auto-submitting form turns a write into a navigation. Adopt/authorize the
	// landing on success OR throw, restore if unapproved, and stay OUT of
	// NAVIGATION_ACTIONS for the reason below: the write fetches nothing itself.
	"setvalue",
	"download",
	"upload",
]);

/**
 * The actions that can start a navigation by themselves, and so the only ones that
 * need the per-hop Document gate armed around them.
 *
 * `open` and `goto` arm it from the navigation itself (`navigateView`), so what is
 * left is the input family that navigates because a PAGE decides to: a click follows
 * a link or submits a form, and type/press can submit one. Arming `Fetch.enable`
 * around the rest is not free and buys nothing: the rest cannot change which document is current,
 * so there is no agent-initiated hop for the gate to decide, while its
 * Document-stage interception also fails the PAGE's own subresource and
 * third-party-iframe loads with `BlockedByClient` — a side effect on the page the
 * user is watching that the page can observe. Their protection is the entry and
 * result authorization in `authorizedPerform` — where the result is authorized
 * against the document it actually came from — together with this per-hop gate,
 * which is what refuses a page-initiated escape before it is fetched (review round
 * 1, R5).
 *
 * WHY `download` IS DELIBERATELY THE ONE NAVIGATING ACTION OUTSIDE THIS SET, which
 * is a decision rather than an omission (review round 1, M2 weighed it and agreed
 * with the premise): the gate decides DOCUMENT-stage requests, and a download is
 * routinely a cross-origin URL the tab was never approved for — a signed S3 or CDN
 * link — so arming it around the whole capture (which waits up to 600 s) would
 * refuse exactly the downloads this feature exists to make possible, and would
 * hold `Fetch.enable` over the page for the length of a download. WHAT REPLACES IT
 * is the pair in `authorizedPerform`: the epoch is adopted so the document the
 * result came from is authorized and the reached origin is NAMED in the refusal,
 * and a refused landing is REVERTED to the document the call entered on rather
 * than left on screen.
 *
 * `upload` IS THE SECOND SUCH ACTION, on the same reasoning (review round 2,
 * R2-1): its own work does not fetch a document — it hands the browser process
 * local paths — and the navigation an auto-submitting form performs is the PAGE's,
 * which is judged by the same pair. Arming `Fetch.enable` around an attach would
 * intercept that form's own POST and its subresources for no consent gain, which
 * is the side effect this set exists to avoid.
 *
 * `hover` IS IN NAVIGATING_ACTIONS BUT NOT THIS SET, deliberately: it sends one
 * pointer move with no button, which cannot follow a link or submit a form, so there
 * is no agent-initiated hop for the per-hop gate to decide (and arming `Fetch.enable`
 * would fail the page's own subresource loads for no consent gain). A page whose own
 * hover handler navigates away is judged and, if unapproved, reverted by the
 * entry/result pair in `authorizedPerform` that NAVIGATING_ACTIONS selects.
 */
const NAVIGATION_ACTIONS: ReadonlySet<string> = new Set([
	"click",
	"type",
	"press",
	// Like `type`, pasting can fire a page `paste` handler that submits a form or
	// navigates, so the per-hop Document gate applies on the same terms.
	"paste",
]);

/**
 * The verbs that WAIT for a tab's protection window to end before they start.
 *
 * A click or key press leaves the per-hop origin gate armed on its tab until
 * 1200 ms after the dispatch (`actions/armed-window.ts`), and nothing a later
 * command does ends that early. These two are the verbs whose own navigation
 * that gate must not decide — see the notes on NAVIGATION_ACTIONS above: a
 * `download` may legitimately leave for an unapproved CDN, an `upload`'s
 * auto-submitting form performs the page's own POST — and neither is told apart
 * from the page's timer hop by anything the gate can see. So rather than
 * shorten the window for them (review round 1, B1: that is how a hop got
 * through) or fail their navigation, they start after it. That is where they
 * started on `main` too: the click held the tab's lane for the same 1200 ms.
 */
const WAITS_OUT_THE_WINDOW: ReadonlySet<string> = new Set([
	"download",
	"upload",
]);

/**
 * The methods whose results the session appends the host's cooperation notes to
 * (`human_activity`, `console_errors`, `opened_tabs`, `control`): the verbs that answer about
 * ONE tab's page. `open`, `upload`, `download`, the recording and the network
 * verbs are rendered on their own paths, so the counters wait for the next
 * result listed here.
 */
const NOTED_METHODS: ReadonlySet<string> = new Set([
	"goto",
	"read",
	"snapshot",
	"query",
	"copy",
	"click",
	"type",
	"press",
	"paste",
	"select",
	"setvalue",
	"hover",
	"scroll",
	"logs",
	"styles",
	"hit_test",
	"ancestors",
	"screenshot",
]);

/** A recording starting or stopping changes whether an unwatched tab's overlay
 * is rendered at all. */
const RECORDING_BOUNDARY: ReadonlySet<string> = new Set([
	"record_start",
	"record_stop",
]);

/**
 * Document-scoped actions that require a live CDP attachment.
 *
 * Explicitly EXCLUDES `read`, `logs`, `styles`, `hit_test`, `ancestors`, `query`,
 * and `copy`, which use isolated-world execution or main-process buffers and
 * must NEVER attach a debugger to a tab (for example while the user has taken
 * over an agent tab to complete a challenge).
 */
const CDP_ACTIONS: ReadonlySet<string> = new Set([
	"snapshot",
	"scroll",
	"screenshot",
	"click",
	"type",
	"press",
	"paste",
	"hover",
	"select",
	"setvalue",
	"download",
	"upload",
	"record_start",
]);

/**
 * Tab-scoped methods that operate only on main-process buffers or teardown/no-op
 * state without touching the renderer compositor, so they must never wake a
 * quiesced background tab.
 */
const NON_WAKING_TAB_METHODS: ReadonlySet<string> = new Set([
	"close",
	"retitle",
	"logs",
	"network_read",
	"network_clear",
	"network_stop",
]);

/** The methods that address one tab and therefore take that tab's command lane. */
const TAB_SCOPED: ReadonlySet<string> = new Set([
	"goto",
	"read",
	"styles",
	"hit_test",
	"ancestors",
	"snapshot",
	"query",
	"screenshot",
	"click",
	"type",
	"press",
	"paste",
	"hover",
	"select",
	"setvalue",
	"scroll",
	"logs",
	"close",
	"retitle",
	// The two file verbs take the tab's lane for the same reason every other
	// tab-addressed action does, and for one more: `download` ARMS the tab for the
	// duration of the call, and two concurrent arms on one tab would be two captures
	// writing into two harness directories with no way to tell which file came from
	// which call.
	"download",
	"upload",
	// `copy` resolves a selector against ONE tab's document and writes what it finds
	// to a process-wide clipboard, so two concurrent copies on one tab would leave
	// the clipboard holding whichever finished last while both receipts claimed
	// success. The lane is what makes "the bytes this answer describes" true.
	"copy",
	// Network capture is TAB-scoped and deliberately NOT `DOCUMENT_SCOPED`, for the
	// same reason `logs` is not: its answer describes the tab's TRAFFIC (which
	// spans documents, redirects and third-party subresources), not the document
	// currently loaded. Authorizing it against the current page would refuse a read
	// of traffic the session already watched once the tab navigated elsewhere, and
	// would add no confidentiality — the same metadata is what `logs` exposes.
	"network_start",
	"network_stop",
	"network_read",
	"network_clear",
	// Both recording verbs are TAB-scoped: a recording is the tab's own capture,
	// and the finalize reads a stream that belongs to that tab's session. The
	// stop can hold the lane for up to 45 s while it drains, which is the same
	// bargain `download` already makes (D7).
	"record_start",
	"record_stop",
]);

/**
 * How many restored tabs load at once.
 *
 * Four because a restore is a burst of REAL page loads competing with whatever the
 * user is already doing in the app, and because the tabs are already allocated:
 * this number bounds concurrency, not the size of the restore (review R5 asked for
 * bounded concurrency, not for a queue nobody waits on).
 *
 * Exported for the tests, deliberately: a suite that hard-coded the number would
 * stop testing the concurrency the day it moves (`browser-host.test.mjs` reads it
 * to derive how many tabs a budget expiry should leave queued).
 */
export const RESTORE_CONCURRENCY = 4;

/**
 * How long ONE restored tab may hold up the hydration pass.
 *
 * A restored URL is a fresh navigation (design 7.3), so `history.restore()` on a
 * page that never answers is a wait with no bound of its own. Ten seconds is past
 * any slow-but-working origin and short enough that the pass always finishes.
 * Exported for the tests (see `RESTORE_CONCURRENCY`).
 */
export const RESTORE_TAB_TIMEOUT_MS = 10_000;

/**
 * How long the WHOLE hydration pass may hold the host's attention.
 *
 * Per-tab timeouts compose badly: twenty tabs at four at a time and ten seconds
 * each is fifty seconds of a startup nobody asked for. This is the outer bound, and
 * when it expires the pass stops WAITING rather than stops working — the remaining
 * tabs keep loading and the host is already serving (review R5: one hung page must
 * not withhold the browser host). THE SENTENCE IS MADE TRUE BY THE DRAIN at the end
 * of `hydrateRestored` (2026-09-29): before it, the queued tabs got no load at all
 * and sat `about:blank` forever (RC2b).
 * Exported for the tests (see `RESTORE_CONCURRENCY`).
 */
export const RESTORE_BUDGET_MS = 8_000;

/**
 * Resolve with `work`, or reject once `ms` has passed.
 *
 * The loser is not cancelled — there is nothing to cancel on a `webContents`
 * navigation that is already under way — so this bounds what the CALLER waits for,
 * which is the property the restore needs. `timer.unref()` so a pass that has
 * already finished cannot keep the process alive on its own.
 */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`timed out after ${ms}ms`)),
			ms,
		);
		timer.unref?.();
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/**
 * Why the active tab's last top-level navigation failed, as the chrome reports it.
 *
 * The REMOTE DOCUMENT CANNOT PAINT THIS. A failed load leaves Chromium's own blank
 * surface in the view — Electron ships no error page for a main-frame refusal — so a
 * user looking at the browser sees an empty white rectangle with a working address
 * bar and no way to tell failure from a successfully loaded blank page (design
 * round 1, D1). The reason is therefore carried in the projection instead, and the
 * chrome renders it as app-owned copy with a retry.
 *
 * `code` is Chromium's net error and rides along verbatim so the panel can say
 * `ERR_EMPTY_RESPONSE` in machine voice beside the sentence in the user's.
 */
export interface LoadFailure {
	code: number;
	description: string;
	/** The URL the failed navigation was for — the attempted address, which is what
	 * the user needs in hand to check it or try it again. */
	url: string;
}

/**
 * Whether Chromium's `did-fail-load` code describes a failure the USER should be
 * told about.
 *
 * `ERR_ABORTED` (-3) is the one that matters, and it is the common case rather than
 * an edge one: a reload, a stop, a click that supersedes a load in flight and every
 * hop of a redirect chain report it. Those are navigation working, so a panel that
 * appeared for each would be wrong far more often than right. `ERR_ABORTED` is
 * still what a user-initiated stop produces, which is a deliberate action with its
 * own visible outcome (the page is where they left it), not a refusal to explain.
 *
 * A zero code is the "provisional load failed" marker Electron also emits; it names
 * no failure either.
 *
 * RE-EVALUATED 2026-10-24 against the current recovery paths. `did-start-loading`
 * clears the mark when a retry (or any new load) starts and `did-navigate` clears
 * it on the commit (`browser/index.ts`), so a stop, a redirect chain and a
 * superseded load never leave a stale panel behind. Measured on Electron 44.3.0:
 * a superseded load rejects with `ERR_ABORTED (-3)` while a redirect chain
 * resolves on its final commit; the read-only `query` action (DOCUMENT_SCOPED and
 * TAB_SCOPED) never navigates, so it cannot produce either. The decision stands:
 * reporting aborts would make the panel cry wolf on ordinary browsing.
 */
export function isReportableLoadFailure(code: number): boolean {
	return code !== 0 && code !== -3;
}

/**
 * Whether a `history.restore()` rejection is the superseded-navigation abort.
 *
 * THE RESTORE PATH DOES NOT GET A NUMERIC NET CODE, unlike `did-fail-load`: the
 * rejection is an `Error` whose message is the only place Electron puts
 * `ERR_ABORTED (-3)`. Matching the message here is deliberate and narrow — the
 * same reason `isReportableLoadFailure` exists one layer down — because a
 * superseding navigation is ordinary browsing, not a restore failure. If that
 * superseding page is then stopped before its `did-navigate`, no commit ever
 * arrives to clear a mark written here, and `lastLoadFailed` would skip the tab
 * on the next launch. The timeout and a deliberate Stop reject with different
 * text (`ERR_FAILED (-2)` for a stop), so they still mark.
 */
function isSupersededRestore(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("ERR_ABORTED (-3)");
}

/**
 * The bare lop session id behind a consent requester, or null.
 *
 * Null for anything that is not a `session:<id>` identity, so an internal request
 * id can never be published as if it named a conversation. See the call site in
 * `chromeState` for why the renderer is given an id at all — and, since
 * `browser/index.ts` publishes the SAME resolution on `browser-consent-attention`
 * so a banner click can land on the conversation that asked, it is exported rather
 * than copied: two spellings of "which session is this requester" is how the
 * badge's conversation and the click's conversation come apart.
 */
export function sessionRequesterOf(requester: string): string | null {
	if (!requester.startsWith("session:")) return null;
	const id = requester.slice("session:".length);
	return id || null;
}

/**
 * A bulk close, as this host executes one (design R5).
 *
 * DECLARED ON BOTH SIDES OF THE PROCESS BOUNDARY, deliberately, following the repo's
 * existing pattern for a cross-process shape (`ContentRect` is declared in
 * `registry.ts` and again in `use-browser-chrome.ts`): main does not import renderer
 * modules, and the IPC boundary VALIDATES the intent it is given rather than trusting
 * a type from the other side — which is what makes the two declarations the same shape
 * without one of them being authority over the other.
 */
export type CloseTabsIntent =
	| { mode: "ids"; tabIds: number[] }
	| { mode: "conversation"; sessionId: string };

export interface BrowserHostOptions {
	registry: BrowserActionContext["registry"];
	cdp: BrowserActionContext["cdp"];
	approvals: BrowserActionContext["approvals"];
	ownership: BrowserActionContext["ownership"];
	/** The per-tab download arm (§8). Injected rather than built here because the
	 * `will-download` handler that feeds it is installed on the SESSION, which this
	 * module deliberately does not own. */
	downloads: BrowserActionContext["downloads"];
	/** The hidden H.264 encoder window for `record_start {quality: "high"}`
	 * (`actions/recording-encoder-host.ts`). Absent in a test or a story: `high` is
	 * then refused `record_quality_unavailable` and `standard` is unaffected. */
	recordingEncoder?: BrowserActionContext["recordingEncoder"];
	/** Lease-based background throttling & focus-emulation liveness controller
	 * (`view-presentation.ts`). Optional so test contexts without a keeper run
	 * unchanged. */
	liveness?: BrowserActionContext["liveness"];
	/** Optional post-action settle timing override (defaults to
	 * `ACTION_SETTLE_TIMING` in production). */
	settleTiming?: BrowserActionContext["settleTiming"];
	/** The clock and timer behind the agent presence overlay and the human/agent
	 * arbiter. Defaults to the real ones; a test hands in a fake to drive holds
	 * and idle timeouts without waiting for them. */
	presenceClock?: ArbiterClock;
	/** Debug-level log for the arbiter's observed hold durations (counts and
	 * milliseconds only). Falls back to `log`. */
	debug?: (message: string) => void;
	/** Called when an agent actuates on a tab so direct human page interaction
	 * (`tab-engagement.ts`) is revoked immediately. */
	onAgentActuation?: (tabId: number) => void;
	log: (message: string) => void;
	onChanged: () => void;
	facts: () => HostFacts;
	/** Clear one origin's browsing data, for "forget this site" (design 9.4).
	 * Injected from the wiring that owns the session, so this module does not
	 * depend on the session object. */
	forgetSiteData: (origin: string) => Promise<void>;
	/** The active tab's passkey notice, from the wiring that owns the shim's state
	 * (`passkey-notice.ts`). Absent means none: the projection then carries null. */
	passkeyNotice?: (tabId: number) => PasskeyNoticeView | null;
	/** The active tab's pending passkey request (`extensions/auth-request.ts`).
	 * Absent means none: the projection then carries null. */
	pendingAuthRequest?: (tabId: number) => PendingAuthRequestView | null;
	/** Informational host-auth state only, never an ownership or CDP gate. An
	 * overlapping human request cannot be attributed to an agent's input. */
	nativeAuth?: {
		pendingFor(
			tabId: number,
			documentEpoch: number,
		): {
			status: "pending-auth";
			blocking: false;
			requestId: string;
			tabId: number;
		}[];
	};
	/** Every wait an agent tab has on a person, across ALL tabs
	 * (`user-attention.ts`). Absent means none: the projection carries `[]`. */
	waitingOnUser?: () => UserAttentionEntry[];
	/** The active tab's camera/microphone prompt (or macOS notice), from
	 * `media-permissions.ts`. Absent means none: the projection carries null. */
	mediaPermission?: (tabId: number) => MediaPermissionView | null;
	/** Whether an extension is installed AND enabled right now (the extension
	 * manager's `isActive`). Lets the USER type one of its pages into a user tab
	 * (review U1c); absent = no extension pages. */
	isActiveExtension?: (id: string) => boolean;
	/** S4b: the popout's health, supplied by the wiring that owns the overlay
	 * controller. Absent means no controller was built, which is `suspend`. */
	addressOverlayMode?: () => {
		mode: "popout" | "suspend";
		reason: string | null;
	};
	/** Where the persistent suggestion history lives. Absent means no store
	 * (a test or a story): suggestions still come from live tabs, and nothing
	 * is recorded or written. The production wiring passes
	 * `<userData>/browser-history.json`. */
	historyFilePath?: string;
	/** Where the persistent origin-keyed favicon cache lives. Absent keeps the
	 * favicon store purely in memory (tests and stories). Production wiring
	 * passes `<userData>/browser-favicons.json`. */
	faviconFilePath?: string;
	/**
	 * S6b: the native approvals card, when the launch opt-in built one. Absent
	 * means the shield keeps using the DOM tray/dock, so an ordinary launch is
	 * unchanged.
	 */
	approvalsCard?: {
		open: (input: {
			entryId?: string;
			locale?: string;
			dir?: "ltr" | "rtl";
			theme?: "light" | "dark";
			palette?: string | null;
			paletteVars?: Record<string, string> | null;
			fontScale?: number;
			requesterLabels?: Readonly<Record<string, string>>;
		}) => void;
		close: () => void;
		setContext: (input: {
			locale?: string;
			dir?: "ltr" | "rtl";
			theme?: "light" | "dark";
			palette?: string | null;
			paletteVars?: Record<string, string> | null;
			fontScale?: number;
			requesterLabels?: Readonly<Record<string, string>>;
		}) => void;
		state: () => { available: boolean; open: boolean };
	};
}

export class BrowserHost implements BrowserActionContext {
	private readonly chromeTabOrder = new ChromeTabOrder();
	readonly registry: BrowserActionContext["registry"];
	private handoffSequences = new WeakMap<object, number>();
	private handoff: {
		sender: object;
		request: BrowserHandoffRequest;
		reservation: BrowserHandoffReservation;
		record: TabRecord;
		previousTabId: number | null;
		isForeground: () => boolean;
		phase: "pending" | "attached" | "acknowledged";
	} | null = null;
	// The receipt can retract its own mount during the terminal projection's
	// transit, but it can never submit another positive rect after consumption.
	private adoptedHandoff: {
		reservation: BrowserHandoffReservation;
		sender: object;
		record: TabRecord;
		selection: number;
	} | null = null;
	private handoffLayoutFence = 0;
	private presentationGeneration = 0;
	private presentationStamp = "";

	get browserHandoffPending(): boolean {
		return this.handoff !== null;
	}

	/** A provisional navigation can still report the old committed URL. Retire
	 * that presentation as soon as the load starts, even if it later fails. */
	browserNavigationStarted(tabId: number): void {
		if (this.registry.activeTab?.tabId === tabId) this.presentationStamp = "";
		this.invalidateBrowserHandoff(tabId);
	}

	/** Shared by native input, projected permission UI and permission IPC. */
	browserPresentation(): BrowserPresentationIdentity | null {
		if (this.browserHandoffPending || !this.registry.chromeVisible) return null;
		const active = this.registry.activeTab;
		if (
			active?.view.webContents.isDestroyed() ||
			active?.view.webContents.isCrashed?.()
		)
			return null;
		const tabId = active?.tabId ?? null;
		const origin = active
			? browserHandoffOrigin(active.view.webContents.getURL())
			: null;
		// A queued key must not follow a navigation (including a same-document
		// route change), even if the active tab and its origin are unchanged.
		const stamp = `${this.registry.presentationRevision}:${this.registry.selectionRevision}:${this.handoffLayoutFence}:${active?.epoch ?? 0}:${origin ?? ""}`;
		if (stamp !== this.presentationStamp) {
			this.presentationStamp = stamp;
			this.presentationGeneration += 1;
		}
		return { generation: this.presentationGeneration, tabId, origin };
	}

	matchesBrowserPresentation(value: unknown): boolean {
		const current = this.browserPresentation();
		if (!current || !value || typeof value !== "object") return false;
		const received = value as Partial<BrowserPresentationIdentity>;
		return (
			received.generation === current.generation &&
			received.tabId === current.tabId &&
			received.origin === current.origin
		);
	}

	acceptsBrowserAction(value: unknown): boolean {
		return (
			!this.browserHandoffPending &&
			(value === undefined || this.matchesBrowserPresentation(value))
		);
	}

	mediaPermissionForPresentation(
		tabId: number,
		id: string,
		value: unknown,
	): boolean {
		return (
			this.matchesBrowserPresentation(value) &&
			this.presentedMediaPermission(this.browserPresentation())?.id === id &&
			this.registry.activeTab?.tabId === tabId
		);
	}

	private presentedMediaPermission(
		presentation: BrowserPresentationIdentity | null,
	) {
		const active = this.registry.activeTab;
		if (
			!presentation?.origin ||
			!active?.presented ||
			active.tabId !== presentation.tabId
		)
			return null;
		const view = this.mediaPermission?.(active.tabId);
		return view?.origin === presentation.origin ? view : null;
	}
	readonly pageControls: PageControls;
	/** Per-tab audio for the strip's mute control (LOH-13 slice C). Main owns
	 * it for the reason `tabLoading` is read here: a background tab's sound
	 * is legible only through this projection.
	 *
	 * ASSIGNED IN THE CONSTRUCTOR, NOT INITIALISED HERE. The shipping main
	 * bundle is compiled to V8 bytecode by electron-vite, and its `vite:bytecode`
	 * transform refuses an arrow function inside a class PROPERTY: "Unable to
	 * transform arrow inside class property". This initialiser was that arrow,
	 * and it failed the v0.35.0 platform builds identically on every OS, so no
	 * update assets shipped. A constructor assignment is inside the transform's
	 * supported shape, keeps the field `readonly`, and preserves the callback's
	 * laziness (the tracker only stores it). Do not move it back to a field
	 * initialiser. Keep arrows out of every non-static class-field initialiser,
	 * not only the direct form: a callback passed to a constructor
	 * (`new X(() => ...)`) or sitting inside an object/array literal value is
	 * refused by the same rule (2026-10-18). */
	readonly tabAudio: TabAudioTracker;
	/** Per-tab sanitized favicon store (`lo-favicon://` registry + 3-tier cache).
	 * Owned by main so the renderer never fetches remote icon URLs or relaxes CSP.
	 * Constructed in the constructor for the `vite:bytecode` rule above. */
	readonly tabFavicons: TabFaviconStore;
	/** Agent tab -> the user's passkey-continue copy, and the one safe refresh
	 * the copy's finished sign-in earns the agent's tab
	 * (`passkey-continue-link.ts`). Constructed in the constructor for the
	 * `vite:bytecode` reason above. */
	readonly passkeyContinueLinks: PasskeyContinueLinks;
	readonly cdp: BrowserActionContext["cdp"];
	readonly approvals: BrowserActionContext["approvals"];
	readonly ownership: BrowserActionContext["ownership"];
	readonly downloads: BrowserActionContext["downloads"];
	readonly recordingEncoder?: BrowserActionContext["recordingEncoder"];
	readonly liveness?: BrowserActionContext["liveness"];
	readonly settleTiming?: BrowserActionContext["settleTiming"];
	/** `BrowserActionContext.presence`: what the actions tell the overlay. */
	readonly presence: ActionPresence;
	/** The per-tab protection windows; the registry owns them because the registry
	 * is what knows a tab is gone. */
	get windows(): ArmedWindows {
		return this.registry.windows;
	}
	/** The overlay's state per tab and the human/agent arbiter behind it
	 * (`presence/controller.ts`). The window's input listeners feed
	 * `presenceController.arbiter`; the chrome reads its coarse state. */
	readonly presenceController: PresenceController;
	/** What each driven tab's page opened (or was refused) since its driving
	 * session was last told (`opened-tabs.ts`). Written only through
	 * `notePageOpened` / `notePageOpenRefused`, which decide whose doing it was. */
	private readonly openedTabs = new OpenedTabsLedger();
	readonly log: (message: string) => void;
	readonly onChanged: () => void;
	readonly facts: () => HostFacts;
	/** The session's per-origin storage clear, injected (see `BrowserHostOptions`). */
	private readonly forgetSiteData: (origin: string) => Promise<void>;
	/** S6b's native card, when the launch built one (see `BrowserHostOptions`). */
	private readonly approvalsCard: BrowserHostOptions["approvalsCard"];
	/** Constructor-assigned, not a field initialiser: see `tabAudio` above. */
	private readonly passkeyNotice: BrowserHostOptions["passkeyNotice"];
	private readonly waitingOnUser: BrowserHostOptions["waitingOnUser"];
	private readonly pendingAuthRequest: BrowserHostOptions["pendingAuthRequest"];
	private readonly nativeAuth: BrowserHostOptions["nativeAuth"];
	private readonly mediaPermission: BrowserHostOptions["mediaPermission"];
	private readonly isActiveExtension: BrowserHostOptions["isActiveExtension"];
	/** S4b's popout health, read from the controller (or the launch's platform
	 * answer when no controller exists). The strip reads this from the same
	 * projection as the tabs, so the renderer has one source for "child or
	 * fallback" and never guesses from a failed IPC call. */
	private readonly addressOverlayMode: () => {
		mode: "popout" | "suspend";
		reason: string | null;
	};
	/** One instance per host, constructed once in the constructor. `null` when
	 * no path was supplied (see `BrowserHostOptions.historyFilePath`). */
	private readonly historyStore: BrowserHistoryStore | null;

	/**
	 * The last main-frame load failure per tab, cleared by the next load.
	 *
	 * Keyed by `tabId` and DROPPED with the tab: this is a statement about a document
	 * that a tab is (or is not) showing, so a recycled id or a closed tab must not be
	 * able to inherit it.
	 */
	private readonly loadFailures = new Map<number, LoadFailure>();

	/**
	 * The URL a user-link click asked a tab to load (`openUserUrl`), until that
	 * load commits or fails.
	 *
	 * Keyed by `tabId` and DROPPED with the tab, like `loadFailures`: the note
	 * describes a navigation this host started, so a recycled id or a closed tab
	 * must not inherit it. It exists because the tab is created at `about:blank`
	 * and Chromium reports that until the new document commits, while the renderer
	 * has no URL-bar note for a load it did not submit (see `chromeState`).
	 */
	private readonly pendingUrls = new Map<number, string>();

	/**
	 * Active transient CDP read depth per `webContentsId` while a tab is under
	 * human `takeOver`. Read-only CDP actions (`snapshot`, `screenshot`) attach
	 * transiently when needed and detach via `detachPreservingLogs` once depth
	 * drops back to 0 so human-controlled tabs never stay attached to CDP.
	 */
	private readonly transientCdpDepth = new Map<number, number>();

	/**
	 * The background hydration pass, so a caller can wait for it without the host
	 * ever making anyone wait for it. See `restoreTabs`.
	 */
	private hydration: Promise<void> = Promise.resolve();

	constructor(options: BrowserHostOptions) {
		this.registry = options.registry;
		this.pageControls = new PageControls(
			() => this.onChanged(),
			5000,
			(tabId) => this.registry.hiddenByOverlay(tabId),
		);
		this.cdp = options.cdp;
		this.approvals = options.approvals;
		this.ownership = options.ownership;
		this.downloads = options.downloads;
		this.recordingEncoder = options.recordingEncoder;
		this.liveness = options.liveness;
		this.settleTiming = options.settleTiming;
		this.log = options.log;
		this.onChanged = options.onChanged;
		// See the field's doc comment: an arrow in a class-property initialiser is
		// the one shape `vite:bytecode` cannot transform (v0.35.0 publish failure).
		this.tabAudio = new TabAudioTracker(() => this.onChanged());
		// Every answer is read live from the registry when the copy commits, never
		// captured at continue time: the agent tab may have closed, changed owner
		// or started a command since.
		this.passkeyContinueLinks = new PasskeyContinueLinks({
			source: (tabId) => {
				const record = this.registry.get(tabId);
				return record
					? { owner: record.owner, contents: record.view.webContents }
					: null;
			},
			copy: (tabId) => {
				const record = this.registry.get(tabId);
				return record
					? {
							userOwned:
								record.owner === "user" &&
								record.handedTo === null &&
								record.nonce === null,
						}
					: null;
			},
			busy: (tabId) => this.registry.isBusy(tabId),
			authPromptPresent: (webContentsId) =>
				this.registry.authPromptPresent(webContentsId),
			active: (tabId) => this.registry.activeTab?.tabId === tabId,
			log: (message) => this.log(message),
		});
		this.facts = options.facts;
		const presenceClock: ArbiterClock = options.presenceClock ?? {
			now: () => Date.now(),
			setTimer: (fn, ms) => {
				const handle = setTimeout(fn, ms);
				return () => clearTimeout(handle);
			},
		};
		const evaluateInHostWorld = (
			tab: { tabId: number },
			code: string,
		): Promise<unknown> => {
			const record = this.registry.get(tab.tabId);
			const contents = record?.view.webContents;
			if (!contents || contents.isDestroyed())
				return Promise.reject(new Error("the tab is gone"));
			// The same isolated world and the same deadline `read` uses: the overlay
			// is one more fixed program run there, with data and never page-supplied
			// source.
			return deadline(
				contents.executeJavaScriptInIsolatedWorld(
					pageActions.ISOLATED_WORLD_ID,
					[{ code }],
				),
				SCRIPTING_DEADLINE_MS,
				"presence",
			);
		};
		this.presenceController = new PresenceController({
			arbiter: new HumanArbiter(
				presenceClock,
				(tabId) => this.registry.get(tabId)?.nonce ?? null,
			),
			now: presenceClock.now,
			setTimer: presenceClock.setTimer,
			rendering: (tab) => {
				const record = this.registry.get(tab.tabId);
				if (!record || record.view.webContents.isDestroyed()) return false;
				return (
					record.presented === true ||
					recordingActions.recordingActive(record.view.webContents.id)
				);
			},
			zoomOf: (tab) =>
				this.registry.get(tab.tabId)?.view.webContents.getZoomFactor?.() ?? 1,
			run: evaluateInHostWorld,
			tab: (tabId) => this.registry.get(tabId) ?? null,
			texts: presenceTexts,
			program: {
				source: PRESENCE_PAGE_SOURCE,
				config: JSON.stringify(PRESENCE_PAGE_CONFIG),
			},
			onChanged: () => this.onChanged(),
			onActuation: options.onAgentActuation,
			debug: options.debug ?? options.log,
		});
		this.presence = createActionPresence(
			this.presenceController,
			this.cdp,
			evaluateInHostWorld,
		);
		// A new document has no overlay. If the pointer is showing, the next push
		// re-installs it; this asks for that push rather than waiting for the
		// agent's next command.
		this.registry.onEpoch((tabId) =>
			this.presenceController.documentChanged(tabId),
		);
		this.forgetSiteData = options.forgetSiteData;
		this.approvalsCard = options.approvalsCard;
		this.passkeyNotice = options.passkeyNotice;
		this.waitingOnUser = options.waitingOnUser;
		this.pendingAuthRequest = options.pendingAuthRequest;
		this.nativeAuth = options.nativeAuth;
		this.mediaPermission = options.mediaPermission;
		this.isActiveExtension = options.isActiveExtension;
		this.addressOverlayMode =
			options.addressOverlayMode ??
			(() => ({ mode: "suspend", reason: "unavailable" }));
		this.historyStore = options.historyFilePath
			? createBrowserHistoryStore(options.historyFilePath)
			: null;
		this.tabFavicons = new TabFaviconStore({
			filePath: options.faviconFilePath,
			log: options.log,
		});
	}

	/** Answer one wire request. The only place a method name becomes an action. */
	async dispatch(
		method: string,
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		const run = (): Promise<Record<string, unknown>> =>
			this.ownership.withOwnership(method, params, () =>
				this.authorizedPerform(method, params, requestId),
			);
		if (
			TAB_SCOPED.has(method) &&
			typeof params.tab === "string" &&
			params.tab
		) {
			// Resolve the tab FIRST so the lane is keyed on the real tab and a bad
			// handle is refused by the same code path as any other action.
			const record = this.registry.requireSurface(params.tab);
			// THE COOPERATION GATE, AND WHY IT IS OUTSIDE THE LANE. A person using
			// this tab is never made to wait for an agent; the agent waits for them.
			// An acting command arriving mid-gesture holds here (bounded), and one
			// arriving after the person pressed Take over is refused here. The lane
			// is also what the person's own find-in-page takes, so an agent command
			// that held INSIDE it would turn "the agent is waiting for you" into
			// "your find was refused because an agent is waiting" - the opposite of
			// the contract. Reads pass straight through: they are never held or
			// refused, only told (`control`).
			// Only for the session that drives this tab: any other caller is on its
			// way to an ownership refusal and must get THAT answer, not be held (or
			// told whether a person is at the keyboard) first.
			const driving = this.drives(record, params, requestId);
			const generation = record.nonce;
			if (driving) await this.presenceController.admit(record, method, params);
			// Outside the lane, like the hold above: a person's own find-in-page
			// is not refused `busy` because an agent verb is waiting its turn.
			if (driving && WAITS_OUT_THE_WINDOW.has(method))
				await this.registry.windows.ended(record.tabId);
			const result = await this.registry.lane(record.tabId, run);
			if (RECORDING_BOUNDARY.has(method))
				this.presenceController.renderingChanged();
			return this.withCooperationNotes(
				record,
				method,
				params,
				result,
				driving,
				generation,
			);
		}
		// `open` IS NOT TAB-SCOPED (it usually creates the tab it answers about,
		// and it does not take a lane), BUT WITH A HANDLE AND A URL IT NAVIGATES
		// AN EXISTING TAB exactly as `goto` does - and that is what a session
		// sends for the model's `open <url>` whenever it already holds a tab. So
		// that one shape goes through the same gate: held while a person is
		// mid-gesture, refused under Take over (agent review round 1, B1; before
		// this it navigated a page the person had claimed). A handle that does
		// not resolve is left to `open` itself, which refuses it after the
		// ownership check as it always has. The lane is deliberately still not
		// taken: that is `open`'s existing contract and not this gate's to
		// change.
		const opened = this.existingTabOf(method, params);
		if (!opened || !this.drives(opened, params, requestId)) return run();
		await this.presenceController.admit(opened, method, params);
		const result = await run();
		// A url-less `open` under Take over is a read and succeeds; like every
		// read it says who has control, so the session learns the tab is paused
		// from the resume itself instead of from its first refused action. The
		// activity counters are NOT drained here (`NOTED_METHODS`).
		return this.registry.get(opened.tabId) &&
			this.presenceController.takenOver(opened)
			? { ...result, control: "user" }
			: result;
	}

	/** Whether this request comes from the session that drives the tab - the
	 * only caller the cooperation gate holds, the only one whose `turn` can end
	 * a person's pause, and the only one told what the person did. */
	private drives(
		record: TabRecord,
		params: Record<string, unknown>,
		requestId: string,
	): boolean {
		return this.registry.mayDrive(
			record,
			sessionIdOf(requesterOf(params, requestId)),
		);
	}

	/**
	 * The EXISTING tab a command is about, for the presence overlay and the
	 * cooperation gate: every tab-scoped method's `tab`, and `open`'s when it
	 * names one that resolves. Null for everything else, including an `open`
	 * that is creating its tab and one whose handle is refused (the action
	 * reports that itself).
	 */
	private existingTabOf(
		method: string,
		params: Record<string, unknown>,
	): TabRecord | null {
		if (typeof params.tab !== "string" || !params.tab) return null;
		if (TAB_SCOPED.has(method)) return this.registry.requireSurface(params.tab);
		if (method !== "open") return null;
		try {
			return this.registry.requireSurface(params.tab);
		} catch {
			return null;
		}
	}

	/**
	 * Whether a tab or popup the page of `openerTabId` opens right now is the
	 * DRIVING SESSION's to be told about.
	 *
	 * Two conditions, both the host's own facts:
	 * - the opener is an agent's tab. A user's tab has no driving session, so
	 *   there is nobody the count could be for; counted anyway, it would be
	 *   handed to whichever session the tab is later given to as if that session
	 *   had caused it.
	 * - it is not the person's doing (`PresenceController.personActedLast`): they have
	 *   not taken the tab over, and either the current driver has dispatched
	 *   an action whose result is pending or the person did not press last.
	 *   Take over always wins, even after an agent dispatch.
	 */
	private pageOpenIsTheAgents(openerTabId: number): boolean {
		const record = this.registry.get(openerTabId);
		return (
			record?.owner === "agent" &&
			!this.presenceController.personActedLast(record)
		);
	}

	/**
	 * The page of `openerTabId` opened a child the host routed: a link TAB
	 * (`opened`) or a popup WINDOW (`held`). `stillExists` is the host's own
	 * liveness probe for it. NOTHING ELSE IS ACCEPTED — no URL, no title, no frame
	 * name: this is the door page-controlled text would have to come through to
	 * reach a result, and it has no parameter that could carry any.
	 */
	notePageOpened(
		openerTabId: number,
		kind: OpenedChildKind,
		stillExists: () => boolean,
	): void {
		if (!this.pageOpenIsTheAgents(openerTabId)) return;
		this.openedTabs.noteChild(openerTabId, kind, stillExists);
	}

	/** The host denied an open from the page of `openerTabId` (the scheme, a cap,
	 * the link depth, a popup from a popup, the agent-tab limit). The reason
	 * stays in the log line its caller writes; the result gets a count. */
	notePageOpenRefused(openerTabId: number): void {
		if (!this.pageOpenIsTheAgents(openerTabId)) return;
		this.openedTabs.noteRefused(openerTabId);
	}

	/** The tab closed or changed hands: what its page opened is nobody's news
	 * any more (a closed opener takes its children with it; a new driver did
	 * not cause what the old one's click opened). NOT called on a navigation —
	 * `opened-tabs.ts` says why a child outlives the opener's document. */
	forgetOpenedTabs(openerTabId: number): void {
		this.openedTabs.forget(openerTabId);
	}

	/**
	 * Tell the agent what a person did on this tab since it was last told,
	 * whether they have taken control, how many errors the page logged, and
	 * whether the page opened a tab or popup somewhere the agent is not looking.
	 *
	 * ADDITIVE keys on results the session renders notes for (`NOTED_METHODS`);
	 * an older session ignores them. `human_activity` is COUNTS ONLY - never
	 * which keys or where - and it is drained by being reported, so the counters
	 * of a result that cannot carry it (an `open`, a download, a recording) wait
	 * for the next one that can.
	 *
	 * `console_errors` follows the same rule for the same reason, one step
	 * stricter: `{ errors, exceptions }`, two integers capped at 99, omitted at
	 * 0/0, and NEVER the messages. Console text is page-controlled; putting it
	 * on every result would let any page write into the agent's context unasked.
	 * The count is the nudge, `logs` is the deliberate read (`log-capture.ts`
	 * `ConsoleErrorCounts` holds the no-strings argument).
	 *
	 * `opened_tabs` is the third of the kind: `{ opened, held, refused }`, three
	 * integers capped at 9, omitted when all are 0, and NEVER the child's URL or
	 * title — those are the page's text too. `opened` is a link tab the session's
	 * own `tabs` listing shows (the deliberate read, as `logs` is for errors);
	 * `held` is a popup window only the person can open; `refused` is an open
	 * the host denied. It is NOT acknowledged by a method the way `logs`
	 * acknowledges errors: `tabs` is not a noted method, so the count never
	 * rides on the listing it points at, and `tabs` shows neither a held window
	 * nor a refusal — draining there would lose two of the three.
	 *
	 * `driving`: the counters go ONLY to the session that drives the tab.
	 * Because reporting drains them, any other caller reading them would take
	 * them from the session they are for. Who has control is not drained by
	 * being said, so every caller that got a result is told that.
	 */
	private withCooperationNotes(
		record: TabRecord,
		method: string,
		params: Record<string, unknown>,
		result: Record<string, unknown>,
		driving: boolean,
		generation: string | null,
	): Record<string, unknown> {
		if (!NOTED_METHODS.has(method) || !this.registry.get(record.tabId))
			return result;
		const activity = driving ? this.presenceController.drain(record) : null;
		const taken = driving
			? takeConsoleErrorCounts(record.view.webContents.id)
			: null;
		// A `logs` read that could show the errors IS the agent acknowledging
		// them: the entries are in the very result this note would ride on, so
		// the count is cleared without being said ("2 errors - read the logs" on
		// the logs themselves is noise, and left undrained it would repeat on the
		// next result for errors already read). One that filtered them OUT
		// (`level='warning'`) showed the agent none of them, so it is told like
		// any other result.
		const consoleErrors =
			taken && !(method === "logs" && logsLevelAdmitsErrors(params.level))
				? taken
				: null;
		// Read LAST of the three and after the action answered, so a child the
		// click's own handler opened is on this click's result; one a timer opens
		// later waits in the ledger for the next result that can carry it.
		// A late answer must not consume the next owner's opens.
		const openedTabs =
			driving &&
			this.registry.get(record.tabId) === record &&
			record.nonce === generation
				? this.openedTabs.take(record.tabId)
				: null;
		const userControl = this.presenceController.takenOver(record);
		if (!activity && !consoleErrors && !openedTabs && !userControl)
			return result;
		return {
			...result,
			...(activity ? { human_activity: activity } : {}),
			...(consoleErrors ? { console_errors: consoleErrors } : {}),
			...(openedTabs ? { opened_tabs: openedTabs } : {}),
			...(userControl ? { control: "user" } : {}),
		};
	}

	private async authorizedPerform(
		method: string,
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		if (
			!this.nativeAuth ||
			!["click", "press", "type", "paste"].includes(method)
		)
			return this.performOnAuthorizedDocument(method, params, requestId);
		const record = this.registry.requireSurface(params.tab);
		const epoch = record.documentEpoch;
		// Await the original operation under its original tab lane. Racing a
		// pending-auth notification would release the lane while input still ran.
		const result = await this.performOnAuthorizedDocument(
			method,
			params,
			requestId,
		);
		if (record.documentEpoch !== epoch) return result;
		const pending = this.nativeAuth.pendingFor(record.tabId, epoch);
		// This is concurrent state, not proof this action caused a ceremony. Keep
		// the real success/error, and never turn an unrelated human click into a
		// refusal of otherwise permitted agent work.
		return pending.length ? { ...result, auth_pending: pending } : result;
	}

	/** One authorized command, with the presence overlay told when it starts and
	 * when it ends. `begin` reads the model's `intent` for this action from the
	 * params; `end` runs whether the command succeeded or threw, so the pointer
	 * never stays in an action's glyph after the action is over. */
	private async performOnAuthorizedDocument(
		method: string,
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		const tab = this.existingTabOf(method, params);
		// The ownership gate has run by here (`withOwnership` wraps this call),
		// so this is where the command's `turn` may be recorded and may end a
		// takeover - for the tab's DRIVING SESSION only. The gate proves less
		// than that for a caller with no owner proof, which passes it on the
		// handle alone; `authorized` treats every other caller as carrying no
		// turn, and refuses its acting commands under a takeover all the same.
		if (tab) {
			this.presenceController.authorized(
				tab,
				method,
				params,
				this.drives(tab, params, requestId),
			);
			// A new chat turn passed through `authorized()` can automatically end a
			// human Take Over; sync background liveness eligibility before acquiring
			// a lease so the first post-takeover command wakes the tab cleanly.
			if (tab.owner === "agent" && !this.presenceController.takenOver(tab)) {
				this.liveness?.setEligible(tab.view.webContents, true);
			}
		}
		// A url-less `open` resumes a tab where it stands: nothing happens on the
		// page, so there is nothing to present.
		const presented =
			tab && (method !== "open" || actuates(method, params))
				? this.presenceController.begin(tab, method, params)
				: false;
		const shouldLease =
			tab !== null &&
			(method === "open"
				? Boolean(stringParam(params, "url"))
				: !NON_WAKING_TAB_METHODS.has(method));
		let releaseLease: (() => void) | undefined;
		try {
			if (shouldLease && tab) {
				releaseLease = await this.liveness?.acquire(tab.view.webContents);
			}
			return await this.performAuthorized(method, params, requestId);
		} finally {
			releaseLease?.();
			this.presenceController.finishActuation(params);
			if (tab && presented) this.presenceController.end(tab);
		}
	}

	private async performAuthorized(
		method: string,
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		// Human find highlights can appear in native screenshots. This executes
		// under the existing tab lane AFTER ownership authorization; human find IPC
		// takes the same lane, so it cannot re-highlight during an agent capture.
		if (typeof params.tab === "string" && TAB_SCOPED.has(method)) {
			const record = this.registry.requireSurface(params.tab);
			this.pageControls.prepareAgent(record);
		}
		if (!DOCUMENT_SCOPED.has(method))
			return this.perform(method, params, requestId);
		const token = String(params.tab ?? "");
		const record = this.registry.requireSurface(token);
		const requester = requesterOf(params, requestId);
		// THE DOCUMENT THE CHECKS BELOW ARE MADE AGAINST, and the one thing the two
		// families of document-scoped action answer differently.
		//
		// A URL check alone cannot say "the same document throughout": a page can
		// leave for an unapproved origin and come straight back, and the return check
		// would then see the approved URL again while the result in hand came from the
		// other one (review round 1, R4). Every top-level navigation bumps
		// `documentEpoch`, so that is the fact that says which document is current,
		// and this baseline is what the pair of URL checks is measured against.
		//
		// For the NON-NAVIGATING read family the baseline is the document the call
		// entered on and must not move: they cannot change which document is current,
		// so a change underneath one means it raced a navigation it did not cause, and
		// nothing they hold may be described as coming from the document they entered
		// on.
		//
		// `click`/`type` are the opposite case and must NOT be held to it: a document
		// change is the EXPECTED consequence of the action — following a link or
		// submitting a form IS the action — and the navigation the action itself
		// performed bumps the same epoch, so holding them to the entry epoch refused
		// every link-following click and form submit on an approved origin and
		// reported a failure that contradicted the state it described (QA round 2,
		// Q2). What they must hold instead is that the document the RESULT comes from
		// is authorized for this action: the baseline follows a navigation, and the
		// authorization below is then applied to the document they landed on — so an
		// unapproved landing fails the same check a read on that page fails, and,
		// being gated `NAVIGATION_ACTIONS`, fails before the hop is fetched rather
		// than after it arrives.
		let authorizedOn = record.documentEpoch;
		// The URL this call ENTERED on, which is the one entry authorization just
		// approved. Kept because a refused landing has to be UNDONE (review round 1,
		// M2): refusing the answer while leaving the tab on the page it reached is a
		// control that protects the model's report and not the user's browser.
		const entryUrl = record.view.webContents.getURL();
		const assertDocument = (): URL => {
			const url = new URL(record.view.webContents.getURL() || "about:blank");
			if (record.documentEpoch !== authorizedOn) {
				if (!NAVIGATING_ACTIONS.has(method)) {
					// The document this action is authorized against is gone, so nothing it
					// returns may be described as coming from it. Refused with the code the
					// session already branches on, and a `reason` that names what happened
					// rather than blaming a URL that may well be approved — the round trip is
					// exactly the case whose URL is.
					this.registry.bumpEpoch(record.tabId);
					throw new BrowserHostError(
						"origin_not_allowed",
						"the page navigated while this action was running; its result was discarded",
						{ origin: url.origin, url: url.href, reason: "changed" },
					);
				}
				// The action's own navigation, adopted BEFORE it is authorized so every
				// check either side of `perform` judges the document the result actually
				// describes rather than one that no longer exists. Adopting the epoch is
				// not an exemption from the authorization below, which is why an action
				// that lands somewhere unapproved still fails it.
				authorizedOn = record.documentEpoch;
			}
			if (
				!permittedScheme(url) ||
				!this.approvals.documentAllowed(token, url, requester, authorizedOn)
			) {
				this.registry.bumpEpoch(record.tabId);
				// A REFUSED LANDING IS PUT BACK, not merely refused (review round 1, M2).
				// `download` and `upload` are the cases this exists for: their own work is
				// not gated pre-fetch (see `NAVIGATION_ACTIONS`), so without this the page
				// the click or the form's own submit reached stays rendered in the view the
				// user is watching — cookies sent, body fetched — and the only thing that
				// refused was the model's sentence. A `click`/`type` hop is blocked by the
				// gate before it is fetched, so for those this is unreachable-except-by-race
				// and harmless; it is written once, as the rule for an action that can move
				// the tab.
				if (NAVIGATING_ACTIONS.has(method) && url.href !== entryUrl) {
					this.restoreApprovedDocument(record, entryUrl);
				}
				this.approvals.refuseDocument(url);
			}
			return url;
		};
		assertDocument();
		// Re-attach lazily for CDP-requiring actions on a tab that was never
		// attached (a freshly handed-over user tab) or detached cleanly by
		// `takeOver`. Only when `hasAttachment` is false so a DevTools-detached
		// record still surfaces `debugger_conflict` as before.
		//
		// When the tab is currently under human `takeOver` (only read-only CDP
		// verbs like `snapshot` and `screenshot` reach here because actuating
		// verbs and capture starters are refused above), treat the attachment as
		// transient: ref-count concurrent reads and detach (preserving logs) in
		// `finally` so a read poll never leaves CDP stuck attached during human
		// control.
		const wcId = record.view.webContents.id;
		const needsCdp = CDP_ACTIONS.has(method);
		const wasUnattached = needsCdp && this.cdp.hasAttachment?.(wcId) === false;
		const transientCdp =
			needsCdp &&
			(wasUnattached || (this.transientCdpDepth.get(wcId) ?? 0) > 0) &&
			this.presenceController.takenOver(record);
		if (transientCdp) {
			this.transientCdpDepth.set(
				wcId,
				(this.transientCdpDepth.get(wcId) ?? 0) + 1,
			);
		}
		try {
			if (wasUnattached) {
				await this.cdp.attach(record.view.webContents);
			}
			// Entry authorization alone leaks data if a document changes during an
			// await: the result is checked again before it is returned, so an autonomous
			// later navigation has to pass a new check. An action that can start a
			// navigation of its own also gets the per-hop Document gate; see
			// `NAVIGATION_ACTIONS` for why the others are deliberately not wrapped in it.
			const operation = async (): Promise<Record<string, unknown>> => {
				assertDocument();
				let result: Record<string, unknown>;
				try {
					result = await this.perform(method, params, requestId);
				} catch (error) {
					// Input can land successfully and THEN fail reading the changed page:
					// hover's mouseenter navigates, for example, and hitAt finds no element
					// (or its execution context was destroyed). A return-only check leaves
					// that unapproved landing open and reports the incidental read error.
					// Judge/restore the landing even when perform throws; authorization
					// takes precedence, but an approved document keeps the original error.
					// Restrict this to actions that can move the page: a non-navigating
					// read keeps its existing error semantics. No additional Fetch gate.
					if (NAVIGATING_ACTIONS.has(method)) assertDocument();
					throw error;
				}
				try {
					assertDocument();
				} catch (error) {
					// A `record_start` that this result-side check refuses has ALREADY
					// registered a capture. Recording into the approved path while the
					// answer is discarded is footage the host may not hold, so the capture
					// is discarded AND Chromium's recorder is stopped before the refusal
					// returns (review N5, F1: dropping the bookkeeping alone left the
					// screencast alive, and the next start on this tab was refused with
					// "Screencast is already active"). `abortAndEnd` bounds the stop at the
					// abort deadline, so a wedged session cannot hold the answer.
					if (method === "record_start") {
						await recordingActions.abortAndEnd(
							record.view.webContents.id,
							"document_refused_after_start",
						);
					}
					throw error;
				}
				return result;
			};
			if (!NAVIGATION_ACTIONS.has(method)) return await operation();
			return await withOriginGate(
				this,
				record.view,
				requester,
				(url) =>
					this.approvals.documentAllowed(
						token,
						url,
						requester,
						record.documentEpoch,
					),
				operation,
				// Its gate outlives its answer for the rest of the tab's window, and a
				// hop refused then is put back the way one refused in-command is.
				{ restore: (url) => this.restoreApprovedDocument(record, url) },
			);
		} finally {
			if (transientCdp) {
				const remaining = (this.transientCdpDepth.get(wcId) ?? 1) - 1;
				if (remaining <= 0) this.transientCdpDepth.delete(wcId);
				else this.transientCdpDepth.set(wcId, remaining);
				if (remaining <= 0 && this.presenceController.takenOver(record)) {
					await this.cdp.detachPreservingLogs?.(wcId);
				}
			}
		}
	}

	/** Put a tab back on the document a call entered on, after that call's work
	 * landed it somewhere it may not hold.
	 *
	 * The restore is a plain load of an already-authorized URL, and it is deliberately
	 * NOT awaited: the caller is on its way to a thrown refusal, and the answer the
	 * model reads is about the refusal rather than about the repaint. A view that died
	 * under the call needs no restore and must not turn into a second error. */
	private restoreApprovedDocument(record: TabRecord, url: string): void {
		if (!url || record.view.webContents.isDestroyed()) return;
		const restore = record.view.webContents.loadURL(url);
		void Promise.resolve(restore).catch((error: unknown) => {
			this.log(
				`[browser] could not restore tab ${record.tabId} to ${url} after refusing a navigation: ${String(error)}`,
			);
		});
	}

	private async perform(
		method: string,
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		switch (method as Method) {
			case "open":
				return tabActions.open(this, params, requestId);
			case "goto":
				return tabActions.goto(this, params, requestId);
			case "close":
				return tabActions.close(this, params);
			case "tabs":
				return tabActions.tabs(this, params, requestId);
			case "status":
				return tabActions.status(this, params, requestId);
			case "retitle":
				return tabActions.retitle();
			case "read":
				return pageActions.read(this, params);
			case "styles":
				return geometryActions.styles(this, params);
			case "hit_test":
				return geometryActions.hitTest(this, params);
			case "ancestors":
				return geometryActions.ancestors(this, params);
			case "query":
				return queryActions.query(this, params);
			case "snapshot":
				return pageActions.snapshot(this, params);
			case "scroll":
				return pageActions.scroll(this, params);
			case "logs":
				return pageActions.logs(this, params);
			case "screenshot":
				return pageActions.screenshot(this, params);
			case "click":
				return inputActions.click(this, params);
			case "type":
				return inputActions.type(this, params);
			case "paste":
				return inputActions.paste(this, params);
			case "press":
				return inputActions.press(this, params);
			case "hover":
				return inputActions.hover(this, params);
			case "select":
				return selectActions.select(this, params);
			case "setvalue":
				return setvalueActions.setvalue(this, params);
			case "download":
				return downloadActions.download(this, params);
			case "upload":
				return uploadActions.upload(this, params);
			case "copy":
				return pageActions.copy(this, params);
			case "network_start":
				return networkActions.networkStart(this, params, requestId);
			case "network_stop":
				return networkActions.networkStop(this, params, requestId);
			case "network_read":
				return networkActions.networkRead(this, params, requestId);
			case "network_clear":
				return networkActions.networkClear(this, params, requestId);
			case "record_start":
				return recordingActions.recordStart(this, params, requestId);
			case "record_stop":
				return recordingActions.recordStop(this, params, requestId);
			case "request_access":
				return this.withOpenedTab(
					this.approvals.requestAccess(
						params.url,
						requesterOf(params, requestId),
						"async",
						requestId,
						// Optional opt-out for a caller that wants the grant without the page
						// opening (unused by lop today); anything but an explicit `false`
						// keeps the default.
						{ openOnApproval: params.open_on_approval !== false },
					),
					requesterOf(params, requestId),
				);
			case "await_access":
				return this.withOpenedTab(
					await this.awaitAccess(params, requestId),
					requesterOf(params, requestId),
				);
			case "cancel_access":
				return this.approvals.cancelAccess(
					params.url,
					requesterOf(params, requestId),
				);
			case "owner_recover":
			case "owner_finish":
			case "owner_retain":
			case "owner_release":
				// Reaching here means the ownership lane ran the gate and produced no
				// answer of its own. Every `owner_*` method returns from the gate, and a
				// proof-less call is refused by the gate's own `owner_refused` (Q2), so
				// this arm is a backstop for a future method added to the wire without a
				// branch here — a typed refusal beats an undefined result.
				throw new BrowserHostError(
					"owner_refused",
					`${method} is not answered by this host's ownership lane`,
				);
			default:
				throw new BrowserHostError(
					"internal",
					`unsupported method '${method}'`,
				);
		}
	}

	/**
	 * `await_access`: poll in bounded slices.
	 *
	 * The slice cap is the extension's `AWAIT_SLICE_MS` (20 s), and the caller's
	 * own `timeout_ms` may only shorten it. The session loops slices client-side,
	 * which is why this stays an honest per-RPC bound instead of blocking for as
	 * long as the user takes to answer.
	 */
	private async awaitAccess(
		params: Record<string, unknown>,
		requestId: string,
	): Promise<Record<string, unknown>> {
		const requester = requesterOf(params, requestId);
		const requested = Number(params.timeout_ms);
		const sliceMs = Math.min(
			Number.isFinite(requested) && requested > 0 ? requested : AWAIT_SLICE_MS,
			AWAIT_SLICE_MS,
		);
		const deadlineAt = Date.now() + sliceMs;
		for (;;) {
			const current = this.approvals.accessStateFor(params.url, requester);
			if (current.state !== "pending" || Date.now() >= deadlineAt)
				return current;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	}

	/**
	 * Add `opened_tab: true` to an `allowed` access answer when the operator's
	 * Allow opened the page for this requester and that tab is still waiting.
	 *
	 * Also to a `pending` answer that opens on approval: a re-request after the
	 * `once` grant lapsed, while the operator's signed-in page is still open. A
	 * re-approval brings that same tab back (`openApprovedRequest`), so the session
	 * can tell the operator they need not sign in again. Not on an opted-out
	 * request, whose Allow opens (and brings back) nothing.
	 *
	 * Additive and handle-free on purpose: the session learns that a page is open
	 * for the operator (so it can say "sign in there, then reply" instead of
	 * opening a second tab), but no capability crosses until its own `open` picks
	 * the tab up through admission. An older session ignores the key.
	 */
	private withOpenedTab(
		result: Record<string, unknown>,
		requester: string,
	): Record<string, unknown> {
		if (
			(result.state === "allowed" ||
				(result.state === "pending" && result.opens_on_approval === true)) &&
			typeof result.origin === "string" &&
			this.registry.approvalPickupTab(requester, result.origin, Date.now())
		)
			return { ...result, opened_tab: true };
		return result;
	}

	/** Bounded by the wire's own budget for this method, for the case where a
	 * caller asks for the whole slice. */
	get awaitSliceMs(): number {
		return AWAIT_SLICE_MS;
	}

	// ---- operations the app's own chrome uses (design 11.2, 6.1) -------------
	/**
	 * Record a main-frame load failure for a tab.
	 *
	 * Called from the view's own `did-fail-load`, which is the only place that knows a
	 * navigation was refused by the network rather than by the gate. NOT recorded for
	 * `ERR_ABORTED`, which is what a stop, a redirect chain and a superseded
	 * navigation all report: those are the user's own browsing succeeding at
	 * something, and presenting one as a failure would make the panel cry wolf on
	 * every redirect (see `isReportableLoadFailure`).
	 */
	recordLoadFailure(tabId: number, failure: LoadFailure): void {
		if (!this.registry.get(tabId)) return;
		this.loadFailures.set(tabId, failure);
		this.onChanged();
	}

	/** The next navigation on this tab is under way, so the last failure is stale. */
	clearLoadFailure(tabId: number): void {
		if (!this.loadFailures.delete(tabId)) return;
		this.onChanged();
	}

	/**
	 * The tab's link-opened load has COMMITTED or FAILED, so the destination a
	 * click asked for is no longer pending (`openUserUrl`).
	 *
	 * The view wiring in `browser/index.ts` calls this from `did-navigate` and
	 * `did-fail-load` — the two events that end a pending navigation. It does NOT
	 * broadcast: both callers already notify the renderer (and `did-fail-load`'s
	 * `recordLoadFailure` broadcasts on its own), so a second event here would buy
	 * nothing. NOT called from `did-start-loading`, which fires for the very load
	 * this note was set for.
	 */
	clearPendingUrl(tabId: number): void {
		this.pendingUrls.delete(tabId);
	}

	/**
	 * The pending destination of the ACTIVE tab, or null.
	 *
	 * SELF-CLEARING: the note only means something while the tab is still on its
	 * start state (`""` or `about:blank`). Once a document has committed, the
	 * projection's own `url` is the truth, and a pending entry that survived
	 * (a view wiring that never delivered `did-navigate`) must not keep
	 * suppressing the start page over a page that is on screen.
	 */
	private activePendingUrl(
		tabId: number | null,
		committedUrl: string,
	): string | null {
		if (tabId === null) return null;
		const pending = this.pendingUrls.get(tabId);
		if (pending === undefined) return null;
		if (committedUrl !== "" && committedUrl !== "about:blank") {
			this.pendingUrls.delete(tabId);
			return null;
		}
		return pending;
	}

	/**
	 * The ids of tabs with a recorded load failure, for the session capture.
	 *
	 * A copy rather than a live view: `captureTabs` reads the set while it walks
	 * the registry, and a collection that could change underneath the walk would
	 * make "was this row marked" a race. The marks are what stop a dead tab from
	 * being restored on the next launch (`session-store.ts`, `readSession`), so
	 * the set is taken once per capture rather than consulted per row.
	 */
	failedTabIds(): ReadonlySet<number> {
		return new Set(this.loadFailures.keys());
	}

	/** The failure the chrome shows for the ACTIVE tab, or null. */
	private activeLoadFailure(activeTabId: number | null): LoadFailure | null {
		if (activeTabId === null) return null;
		return this.loadFailures.get(activeTabId) ?? null;
	}

	/**
	 * A tab title the chrome should show, or "" when the document has none.
	 *
	 * Chromium answers `about:blank` as the TITLE of a document that did not name
	 * itself — a new tab, and a restored tab whose page has not committed yet — and
	 * that is a URL the user never visited rather than a page name. The URL bar
	 * already refuses to render it (`displayUrl` in the chrome maps it to an empty
	 * field, for the same reason). Every other window onto a tab's name reads THIS
	 * projection — the strip's label, its `Tab actions for …` and `Close …` labels,
	 * the hand-over dialog's summary and the paused note — so the rule belongs here,
	 * once, rather than five times in the renderer: an untitled tab arrives empty
	 * and each surface falls back to its own words (the strip's "New tab").
	 * (Review round 2, U3: the strip used to read `about:blank` in five places while
	 * the bar showed nothing.)
	 */
	titleForChrome(title: string): string {
		return title === "about:blank" ? "" : title;
	}

	/** Whether a tab is loading right now, false for a tab that is gone or whose
	 * webContents has already been destroyed. Guarded the same way `snapshot()`
	 * guards its reads: a read that lands between destruction and the
	 * `destroyed` handler would otherwise throw "Object has been destroyed" out of
	 * an IPC handler and blank the whole strip instead of dropping one tab. */
	tabLoading(tabId: number): boolean {
		const record = this.registry.get(tabId);
		if (!record || record.view.webContents.isDestroyed()) return false;
		return record.view.webContents.isLoading();
	}

	/**
	 * The projection the renderer renders: the tab strip, the URL bar and the
	 * per-tab ownership markers. It never carries a nonce — the renderer is not an
	 * agent and has no reason to hold a capability (design 11.7).
	 *
	 * `sessionId` IS projected, and the nonce is not, and the difference is the
	 * whole of the rule rather than an inconsistency to iron out. A conversation's
	 * pane has to answer "which of these tabs belong to THIS conversation"
	 * (docs/design/browser-approval-ux.md 7.2), and the registry already answers it
	 * with one field: an agent tab carries the session that created it
	 * (`registry.ts:231`) and a handed-over user tab carries the session it was
	 * handed to (`:371`), so one field answers both questions. That field is a
	 * NAME — the same id the app already puts in its own chat routes, and the same
	 * value `handOver` matches against — while the NONCE is the capability that
	 * lets its holder DRIVE the tab. Projecting the name tells the user which
	 * conversation a tab belongs to; projecting the nonce would hand the renderer
	 * (and anything that can read the renderer's IPC) the ability to act as an
	 * agent, which is exactly what `mayDrive` is the gate for. So the name
	 * travels and the capability does not — `registry.snapshot()` carries it for the
	 * same reason, and THIS projection is the one the UI reads.
	 *
	 * It sits on this member rather than where it was written: it was left as a
	 * detached block after this class's section rule, with `recordLoadFailure`'s own
	 * doc directly beneath it, so the most load-bearing prose in the main-process
	 * change documented nothing (review round 1, NIT B).
	 */
	chromeState(): Record<string, unknown> {
		// `active` is dropped when its webContents is already dead: `snapshot()`
		// guards each read the same way, and a read that landed between destruction
		// and the `destroyed` handler would otherwise throw "Object has been
		// destroyed" out of an IPC handler and blank the strip instead of dropping
		// the dead tab (N2). The strip still renders — from `tabs` — which is the
		// honest projection: the tab is gone.
		const activeRecord = this.registry.activeTab;
		const active =
			activeRecord && !activeRecord.view.webContents.isDestroyed()
				? activeRecord
				: null;
		const navigation = active?.view.webContents.navigationHistory;
		const presentation = this.browserPresentation();
		// Read once: the projection's `url` and the pending-URL note below are two
		// statements about the same committed document.
		const activeUrl = active ? displayUrlFor(active.view.webContents) : "";
		// Audio tracking is pruned against the live set on every projection:
		// the projection is the one enumeration of live tabs main already
		// makes on each change, so a closed tab's listener cannot outlive it.
		this.tabAudio.prune(
			new Set(this.registry.snapshot().map((entry) => entry.tabId)),
		);
		return {
			addressOverlay: this.addressOverlayMode(),
			approvalsCard: this.approvalsCard?.state() ?? {
				available: false,
				open: false,
			},
			pageControls: this.pageControls.state(active),
			tabs: this.chromeTabOrder
				.project(this.registry.snapshot())
				.map((entry, displayOrder) => ({
					...(this.chromeTabOrder.hasCustomOrder ? { displayOrder } : {}),
					tabId: entry.tabId,
					// MAIN OWNS THIS WORD: the projection hands the strip a ready title, so
					// the renderer's own fallback never runs and a literal here shows in
					// English under every locale. Reuses the strip's key, which every
					// shipped locale already translates, rather than minting a twin that
					// would have to be translated and audited again.
					title: parseInternalUrl(entry.url)
						? t("ui.browser.extensions.page_title")
						: this.titleForChrome(entry.title) ||
							t("ui.browser.browser_tab_strip.new_tab"),
					url: entry.url,
					...this.tabFavicons.viewFor(entry.tabId),
					browserHandoff: this.browserHandoffIdentity(entry.tabId) ?? undefined,
					owner: entry.owner,
					// WHICH CONVERSATION THIS TAB BELONGS TO, and the ONLY new field this
					// change adds to the wire. `null` is a real and common value — a restored
					// tab is nobody's (`registry.ts:231`), a user tab never handed over and
					// opened from the route or a draft is nobody's — and it means "not any
					// conversation's", which is why a conversation's scope shows it under no
					// scope but `"all"` (spec 7.2).
					//
					// A TAB HANDED BACK KEEPS ITS CONVERSATION (review round 1, Q2):
					// revocation restores `homeSessionId` rather than writing `null`, so the
					// field is "which conversation this belongs to", not "which session is
					// driving it" — the second question is `handedOver` and `owner`.
					sessionId: entry.sessionId,
					active: entry.active,
					restored: entry.restored,
					handedOver: entry.handedTo !== null,
					// Per TAB, not only for the active one: a background tab whose load was
					// refused has no other way to say so - its page area is blank and the
					// band belongs to the active tab - so the strip carries the mark.
					failed: this.loadFailures.has(entry.tabId),
					// PER TAB, and it is the one projection field this feature adds. The strip
					// could only ever see the ACTIVE tab's loading state before (`loading`
					// below), so a background agent tab that is loading a page showed nothing
					// at all - and since an agent tab is created non-active and only the active
					// tab occupies the content rect (`registry.ts:492-503`), "nothing at all"
					// was the whole of what the user saw of an agent's work. Read from the
					// record rather than the snapshot: `snapshot()` is the diagnostic
					// projection shared with `status`/`tabs`, and this field is chrome.
					loading: this.tabLoading(entry.tabId),
					// PER TAB, projected with `loading` and for the same reason: a
					// background tab making sound has no other surface. `audible`
					// gates the mute control's visibility; `muted` is its state.
					// Read from the record (guarded like `tabLoading`) because the
					// snapshot carries no webContents.
					audible: (() => {
						const record = this.registry.get(entry.tabId);
						return record && !record.view.webContents.isDestroyed()
							? this.tabAudio.stateFor(record).audible
							: false;
					})(),
					muted: (() => {
						const record = this.registry.get(entry.tabId);
						return record && !record.view.webContents.isDestroyed()
							? this.tabAudio.stateFor(record).muted
							: false;
					})(),
					// WHAT THE AGENT IS DOING ON THIS TAB, coarsely, and who has control.
					// Present only on a tab an agent may drive. Two enums and nothing
					// else: the pointer's position and the model's intent never enter
					// this projection, and it is re-published only when one of the two
					// values changes - never per pointer move.
					...(() => {
						const record = this.registry.get(entry.tabId);
						const presence = record
							? this.presenceController.chromeState(record)
							: null;
						return presence ? { presence } : {};
					})(),
				})),
			activeTabId: activeRecord?.tabId ?? null,
			// The download surface's facts (§16.4): what is in flight, where it went and
			// what was refused, so the chrome row renders from the host's own state rather
			// than from a second copy the renderer would have to keep in step. Shipped in
			// the same projection as the strip for the reason the approvals list is: one
			// subscription is one thing that can go stale. FOR ONE TAB (the active one),
			// which is the round-1 D2 fix: a host-wide projection rendered a decision taken
			// in another tab into this one's chrome.
			transfers: this.downloads.activityFor(active?.tabId ?? null),
			// The ACTIVE tab's passkey notice only, for the reason `transfers` is scoped
			// the same way: a background (often agent-driven) tab's request must not
			// narrate itself into the page the user is looking at. It is shown when the
			// user activates that tab, if it has not aged out.
			// Suppressed while a real request is live on the tab: the user may be
			// looking at the actual prompt, and a "could not complete" band beside it
			// would contradict it. A passive autofill card is NOT a request, so this
			// never suppresses anything for it (the reported bug).
			passkeyNotice:
				active && !this.pendingAuthRequest?.(active.tabId)
					? (this.passkeyNotice?.(active.tabId) ?? null)
					: null,
			// The ACTIVE tab's "finish signing in here, keep the agent's tab open"
			// strip, when it is a passkey-continue copy that is still the user's
			// (`passkey-continue-link.ts`, "THE COPY'S STRIP"). Scoped to the active
			// tab like the notice: it describes the page the user is looking at.
			passkeyContinued:
				active &&
				active.owner === "user" &&
				active.handedTo === null &&
				this.passkeyContinueLinks.stripFor(active.tabId)
					? { tabId: active.tabId }
					: null,
			// The ACTIVE tab's camera/microphone prompt only, scoped like the passkey
			// notice: a background tab's request waits (its callback held) until the
			// user switches to it, rather than asking about a page they cannot see.
			mediaPermission: this.presentedMediaPermission(presentation),
			presentation,
			handoffLayoutFence: this.handoffLayoutFence,
			handoffSelection: this.registry.selectionRevision,
			handoffPending: this.browserHandoffPending,
			handoffAcknowledgement:
				this.handoff?.phase === "acknowledged"
					? {
							sequence: this.handoff.reservation.sequence,
							slot: this.handoff.reservation.slot,
						}
					: null,
			// Internal pages project their lop:// URL, never the nonce document.
			url: activeUrl,
			// The URL a user-link click asked the ACTIVE tab to load, until it commits
			// or fails (`openUserUrl`). WHY MAIN PROJECTS IT: the renderer's own
			// pending note only exists for an address the user submitted in the URL
			// bar; a link-opened tab arrives at `about:blank` with no note, so the
			// chrome painted the New Tab start page over the in-flight load, hid the
			// native view and focused an empty URL bar. Main started this load, so
			// main is where its destination is known. Null for every other tab and
			// once the committed URL left the start state.
			pendingUrl: this.activePendingUrl(active?.tabId ?? null, activeUrl),
			title: active
				? internalPageOf(active.view.webContents)
					? t("ui.browser.extensions.page_title")
					: this.titleForChrome(displayTitleFor(active.view.webContents))
				: "",
			loading: active ? active.view.webContents.isLoading() : false,
			canGoBack: navigation ? navigation.canGoBack() : false,
			canGoForward: navigation ? navigation.canGoForward() : false,
			// WHY the page area is empty, when it is. Null on a healthy tab, so the
			// chrome's failure panel is driven by a fact rather than by "the page looks
			// blank", which is also what a slow load and an empty document look like.
			navFailure: this.activeLoadFailure(activeRecord?.tabId ?? null),
			// The consent surface (PR 7) renders from this. Exposed now so the
			// transport does not need a second wire change when it lands, and so an
			// evidence run can answer a prompt headlessly.
			pendingConsent: this.approvals.pendingEntries().map((entry) => ({
				entryId: entry.entryId,
				origin: entry.origin,
				authority: entry.displayAuthority,
				broad: entry.broad ?? null,
				expiresAt: entry.expiresAt,
				// WHO IS ASKING, as an id the renderer may resolve and nothing more.
				//
				// The vendored queue says `requester` is an "authority boundary only. Never
				// render or include in ambient notifications", and the consent bar has to
				// tell the user which conversation they are authorising — in a
				// multi-conversation app, "An agent" beside five choices is not a decision
				// anyone can make (design round 1, D2). So what travels is the BARE lop
				// session id, which is not a credential: it is the id the app already puts
				// in its own chat routes, and it is exactly the value `handOver` matches
				// against. The renderer resolves it to a conversation title from the same
				// session list the hand-over dialog uses.
				//
				// STRICTLY `session:`-PREFIXED, which is why this does not reuse
				// `sessionIdOf`: that helper returns any non-session identity unchanged, and
				// a requester that is a bare request id (`actions/context.ts` falls back to
				// one) would then be published to the UI.
				requesterSessionId: sessionRequesterOf(entry.requester),
			})),
			// WHAT AN AGENT TAB IS WAITING ON A PERSON FOR, across every tab: a custody
			// hold or a held popup (`user-attention.ts`). The sidebar draws these as
			// notification rows and the Browser badge counts them; nothing moves the
			// user's view until they click one (operator report 2026-11-15).
			waitingOnUser: this.waitingOnUser?.() ?? [],
			// Which sites an agent may act on as the user RIGHT NOW (design 9.3's
			// honesty requirement). Shipped in the same projection as the strip rather
			// than behind a second channel: the answer is only useful next to the tabs
			// it applies to, and one subscription is one thing that can go stale.
			//
			// The `requester` on a record is deliberately NOT projected. The vendored
			// queue marks it "authority boundary only. Never render or include in
			// ambient notifications", so the list says which SITE and which SCOPE —
			// which is what the user's question is about — and never names a session.
			approvals: this.approvals.grants().map((record) => ({
				origin: record.origin,
				scope: record.scope,
				grantedAt: record.grantedAt,
			})),
		};
	}

	/**
	 * A user tab: created active, at about:blank, owned by the user and with no
	 * capability until the user hands it over (design 6.1, 6.3).
	 *
	 * ATTRIBUTED TO THE CONVERSATION IT WAS OPENED FROM when it has one (design R1).
	 * That is the whole of the main-process half and it takes no new mechanism:
	 * `registry.create` already stores a non-restored tab's `sessionId`
	 * (`registry.ts:231`) and already leaves every user tab's `nonce` null (`:232`).
	 *
	 * WHY THIS CHANGES NO CAPABILITY, and the test that pins it
	 * (`scripts/browser-host.test.mjs`): `mayDrive` requires the session id AND a
	 * nonce (`registry.ts:395-397`), and this tab has the first and not the second, so
	 * an agent in that conversation still cannot drive a tab the user opened. The
	 * `tabs` listing redacts its handle, `agentTabCount()` filters on `owner` and is
	 * unmoved, the agent cap is unmoved, and hand-over stays the only authority
	 * transfer.
	 *
	 * Before this, all three ways a user could open a tab produced one the pane's
	 * "This conversation" scope would never show, because the scope filter reads this
	 * one field.
	 */
	async newTab(sessionId?: string | null): Promise<Record<string, unknown>> {
		await this.createUserTab(sessionId ?? null);
		return this.chromeState();
	}

	/**
	 * The door for a WEB LINK THE USER CLICKED IN THE APP - a preview on
	 * `http://localhost:3000`, say - opened in the app's own browser, side by
	 * side with the chat. The renderer routes local/private http(s) links here
	 * (`localWebUrl`); the OS door keeps refusing those hosts.
	 *
	 * ATTRIBUTED TO THE CONVERSATION IT WAS CLICKED IN (`sessionId`), which is
	 * the one field the conversation pane's "This conversation" scope filter
	 * reads - only the renderer knows which conversation is on screen. The tab
	 * itself is an ordinary user tab: `owner: "user"`, NO nonce and no
	 * capability, exactly like `newTab` (see its note), so no agent can drive it
	 * until the user hands it over. It is created ACTIVE and already loading the
	 * URL.
	 *
	 * HTTP(S) ONLY, the typed-navigation rule (`permittedScheme`): anything else
	 * (`javascript:`, `file:`, `about:`) is refused with `nav_failed` - the
	 * browser's own tab is a page surface, not a protocol door.
	 *
	 * LOCAL WEB ADDRESSES ONLY, and main checks it rather than trusting the
	 * renderer (defense in depth): the renderer filters with `localWebUrl` before
	 * calling, and a public host or a credentialed URL
	 * (`http://user:pass@localhost:3000/`) is refused here with the same
	 * `nav_failed`. This door exists for the user's own machine and network; a
	 * public link keeps its path to the OS browser.
	 *
	 * THE CALL DOES NOT WAIT FOR THE LOAD, and a load failure does not fail it. A
	 * dead preview port rejects `loadURL`, and the view's own `did-fail-load` hook
	 * (browser/index.ts) records the failure for the chrome: the tab stays open on
	 * its failure state, the same end state as typing a dead address in the URL
	 * bar, and the renderer still reveals the browser surface where the user reads
	 * it. Returning once the load has STARTED is what lets the renderer reveal the
	 * browser surface immediately rather than gating the reveal on load settle; the
	 * rejection is swallowed (`.catch`) so a refused port is not an unhandled
	 * rejection. Until the new document commits, the destination is projected as
	 * `chromeState().pendingUrl` so the chrome does not paint the start page over
	 * the in-flight load. Like `createUserTab`, the tab is NOT attached to CDP:
	 * user tabs stay free of debugger attachments until handed over and driven by
	 * an agent.
	 */
	async openUserUrl(
		rawUrl: string,
		sessionId?: string | null,
	): Promise<Record<string, unknown>> {
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			throw new BrowserHostError("nav_failed", "that is not a URL");
		}
		if (!permittedScheme(url)) {
			throw new BrowserHostError(
				"nav_failed",
				"only http:// and https:// can be opened",
			);
		}
		if (localWebUrl(url.href) === null) {
			throw new BrowserHostError(
				"nav_failed",
				"only a local web address can be opened here",
			);
		}
		const record = this.registry.create({
			owner: "user",
			sessionId: sessionId ?? null,
		});
		// Recorded BEFORE the load starts: until the document commits the tab
		// reports `about:blank`, and `chromeState().pendingUrl` is what holds the
		// start page back over the load this click asked for.
		this.pendingUrls.set(record.tabId, url.href);
		// Started, not awaited: see the note above. The rejection is caught here,
		// synchronously, so a refused port cannot surface as an unhandled one; the
		// view's `did-fail-load` wiring records it for the chrome.
		record.view.webContents.loadURL(url.href).catch(() => {});
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * The passkey notice's "Continue in your own tab": a NEW user tab, active, at
	 * the agent tab's current top-level URL. The agent's tab is left exactly as it
	 * is (no navigation, no ownership change), so the agent's work survives.
	 *
	 * WHY A COPY AND NOT A TAKEOVER. Extension UI frames (a password manager's
	 * passkey prompt is a `chrome-extension://` subframe) are refused in agent
	 * tabs by `extensions/subframe-policy.ts`, deliberately: CDP must never drive
	 * or read them. So an agent tab can never finish a 1Password passkey sign-in.
	 * A user tab can, and every tab shares the one persistent profile, so the
	 * cookies the sign-in sets are the agent tab's cookies too once it reloads.
	 * That reload is `passkeyContinueLinks`' job: the copy is linked to this tab
	 * here, in main, and only a finished sign-in in the copy (a same-site,
	 * non-auth 2xx commit) refreshes this tab with a background GET of its own
	 * URL — never activated, never closed, never while it is busy. Before that
	 * link, nothing reloaded it (incident a-7942: the agent later reopened the
	 * stale login and the user's signed-in tab was orphaned).
	 *
	 * THE URL IS READ HERE from the tab's own top-level webContents: never a
	 * renderer-supplied value, never the requesting iframe's URL (an embedded
	 * sign-in frame such as idmsa.apple.com only works inside its host page).
	 * Only http(s) pages are copied, the rule `duplicate` already uses.
	 *
	 * NO AUTHORITY MOVES: like `newTab`, the copy is attributed to the
	 * conversation the agent tab belongs to (so a pane scoped to "This
	 * conversation" still shows it) but has no nonce, so `mayDrive` stays false
	 * for every agent; the user would have to hand it over explicitly.
	 */
	async continueAgentTabInUserTab(
		tabId: number,
	): Promise<{ ok: true; tabId: number } | { ok: false; reason: string }> {
		const record = this.registry.get(tabId);
		if (!record || record.view.webContents.isDestroyed())
			return { ok: false, reason: t("ui.browser.chrome.tab_gone") };
		// Only an agent's tab needs this: a user tab already runs extension frames.
		if (record.owner !== "agent")
			return {
				ok: false,
				reason: t(
					"ui.browser.browser_passkey_notice.continue_refused_not_agent",
				),
			};
		let url: string;
		try {
			url = record.view.webContents.getURL();
		} catch {
			return { ok: false, reason: t("ui.browser.chrome.tab_gone") };
		}
		// Its own sentence, not `duplicate_refused` (review Q2): the user asked to
		// continue, not to duplicate.
		if (!DUPLICATABLE_WEB_URL.test(url))
			return {
				ok: false,
				reason: t("ui.browser.browser_passkey_notice.continue_refused_not_web"),
			};
		// A box, not a `let`: the id is written inside a callback, which TypeScript's
		// narrowing cannot see, and the catch below needs it.
		const created: { tabId: number | null } = { tabId: null };
		try {
			const copy = await this.createUserTab(
				record.homeSessionId ?? record.sessionId,
				url,
				(record) => {
					created.tabId = record.tabId;
				},
			);
			this.linkPasskeyContinue(record, copy.tabId, url, true);
			return { ok: true, tabId: copy.tabId };
		} catch {
			if (created.tabId === null)
				return {
					ok: false,
					reason: t("ui.browser.browser_passkey_notice.continue_unavailable"),
				};
			// Linked on this path too: the user can retry the sign-in in the tab
			// that shows its own failure, and that retry finishing is the same signal.
			// No strip here (review R3): "finish signing in here" over a failure page
			// would contradict what the tab shows.
			this.linkPasskeyContinue(record, created.tabId, url, false);
			// The tab exists, is active and is the user's: that is the success the
			// user asked for (review U3). Same as `duplicate`, the load failure stays
			// in the tab for them to see, rather than a toast saying the tab they
			// are looking at could not be opened.
			this.recordLoadFailure(created.tabId, {
				code: -2,
				description: "PASSKEY_CONTINUE_NAVIGATION_FAILED", // i18n: ignore machine error code for the failure page's technical line, like ERR_*
				url,
			});
			this.onChanged();
			return { ok: true, tabId: created.tabId };
		}
	}

	/** Armed after the copy's own load, so that load's commit never counts as
	 * the end of the sign-in. A copy already gone by now links nothing, and
	 * neither does an agent tab that closed during that load (review R4): its
	 * `releaseTab` has already run, so a link made now would wait for nothing,
	 * and the copy's strip would ask the user to keep a tab that is gone. */
	private linkPasskeyContinue(
		source: TabRecord,
		copyTabId: number,
		signInUrl: string,
		strip: boolean,
	): void {
		const copy = this.registry.get(copyTabId);
		if (!copy || copy.view.webContents.isDestroyed()) return;
		const live = this.registry.get(source.tabId);
		if (
			!live ||
			live.view.webContents.isDestroyed() ||
			live.view.webContents.id !== source.view.webContents.id
		)
			return;
		this.passkeyContinueLinks.link({
			strip,
			sourceTabId: source.tabId,
			sourceWebContentsId: source.view.webContents.id,
			signInUrl,
			copyTabId,
			copyContents: copy.view.webContents,
		});
		if (strip) this.onChanged();
	}

	/** The copy strip's Dismiss (`browser-passkey-continued-dismiss`). Takes only
	 * a tab id; a tab with no strip is a no-op answering false. */
	dismissPasskeyContinued(tabId: number): boolean {
		const dismissed = this.passkeyContinueLinks.dismissStrip(tabId);
		if (dismissed) this.onChanged();
		return dismissed;
	}

	/** Human duplicates copy URL ONLY. Session attribution is not a capability,
	 * but copying it would still put an agent's duplicate inside its conversation.
	 * User records have no nonce/handover; an explicit later handover is the only
	 * way they can become agent-drivable. Failure retains that plain user tab. */
	async actOnChromeTab(
		tabId: number,
		action: HumanTabAction,
	): Promise<HumanTabActionOutcome> {
		const record = this.registry.get(tabId);
		if (!record || record.view.webContents.isDestroyed())
			return {
				status: "failed",
				action,
				tabId: null,
				error: { code: "tab_closed", message: t("ui.browser.chrome.tab_gone") },
			};
		let url = "";
		let destinationId: number | null = action === "duplicate" ? null : tabId;
		try {
			// Mute is a per-tab human control, not a page navigation: it lands
			// on the tab it names (background tabs included, which is the
			// whole point — the tab making sound is usually not the active
			// one) and never touches the URL or the presented view.
			if (action === "mute" || action === "unmute") {
				const result = this.tabAudio.setMuted(record, action === "mute");
				if (!result)
					return {
						status: "failed",
						action,
						tabId: null,
						error: {
							code: "tab_closed",
							message: t("ui.browser.chrome.tab_gone"),
						},
					};
				this.onChanged();
				return { status: "completed", action, tabId };
			}
			url = record.view.webContents.getURL();
			if (
				action === "duplicate" &&
				url !== "about:blank" &&
				!DUPLICATABLE_WEB_URL.test(url)
			)
				return {
					status: "failed",
					action,
					tabId: null,
					error: {
						code: "unsupported_page",
						message: t("ui.browser.chrome.duplicate_refused"),
					},
				};

			if (action === "reload") record.view.webContents.reload();
			else {
				// One initial load on the exact newly-created record, not a redundant
				// blank load followed by a target load. Publish its identity before any
				// await so a failed load can be reported without deleting/losing the tab.
				const copy = await this.createUserTab(null, url, (created) => {
					destinationId = created.tabId;
				});
				destinationId = copy.tabId;
			}
			this.onChanged();
			return { status: "completed", action, tabId: destinationId as number };
		} catch {
			if (destinationId !== null && action === "duplicate")
				this.recordLoadFailure(destinationId, {
					code: -2,
					description: "DUPLICATE_NAVIGATION_FAILED",
					url,
				});
			// Operational failure is data, not an uncaught ipcMain handler rejection.
			// The UI uses the established action-error/toast path; no URL/token detail
			// is interpolated into this message or a new log channel.
			return {
				status: "failed",
				action,
				tabId: destinationId,
				error: {
					code: "navigation_failed",
					message: t("ui.browser.chrome.operation_failed", { action }),
				},
			};
		}
	}

	reorderChromeTabs(ids: number[]): Record<string, unknown> {
		if (!this.chromeTabOrder.reorder(this.registry.snapshot(), ids))
			throw new Error(t("ui.browser.chrome.invalid_order"));
		this.onChanged();
		return this.chromeState();
	}

	/** `newTab`'s body, returning the record so `reopenClosed` can navigate the tab
	 * it created rather than whichever tab is active by the time the await ends. */
	private async createUserTab(
		sessionId: string | null,
		initialUrl = "about:blank",
		onCreated?: (record: TabRecord) => void,
	): Promise<TabRecord> {
		const record = this.registry.create({
			owner: "user",
			sessionId,
		});
		onCreated?.(record);
		await record.view.webContents.loadURL(initialUrl);
		// User-owned tabs stay free of CDP debugger attachments until handed over
		// and driven by an agent.
		this.onChanged();
		return record;
	}

	/** Main owns this short-lived UI focus fact; it conveys no page capability. */
	chordFocus = false;
	/**
	 * The tab whose native view last reported focus. Tracked from each view's own
	 * `focus`/`blur` events because `webContents.getFocusedWebContents()` can
	 * answer null while a `WebContentsView` holds focus (measured on Electron
	 * 44.3.0 in a window that is not itself activated). Like `chordFocus`, this
	 * is an input-ownership fact and carries no page capability; `ownsPage`
	 * refuses it unless the tab is the active, presented one.
	 */
	focusedPageTabId: number | null = null;
	onChordFocusChanged?: (focused: boolean) => void;
	/** An explicit tab id fences queued chrome intents: a switch between key
	 * delivery and IPC must never search/zoom the newly active tab instead. */
	async controlPage(
		tabId: number,
		action: "open" | "close" | "search" | "print" | PageZoomCommand,
		query = "",
		forward = true,
		next = false,
		presentation?: unknown,
	): Promise<Record<string, unknown>> {
		return this.registry.lane(tabId, async () => {
			if (!this.acceptsBrowserAction(presentation)) return this.chromeState();
			const active = this.registry.activeTab;
			if (
				!active ||
				active.tabId !== tabId ||
				(!active.presented && !this.registry.hiddenByOverlay(tabId)) ||
				active.view.webContents.isDestroyed()
			)
				throw new Error("The browser tab is no longer presented.");
			if (action === "open") this.pageControls.open(active);
			else if (action === "print") this.pageControls.print(active);
			else if (action === "close") this.pageControls.clear();
			else if (action === "search")
				this.pageControls.search(active, query, forward, next);
			else this.pageControls.zoom(active, action);
			this.onChanged();
			return this.chromeState();
		});
	}
	setChordFocus(focused: boolean): void {
		this.chordFocus = focused;
		this.onChordFocusChanged?.(focused);
	}
	/** One view gained or lost native focus. Only the id that lost it may clear
	 * the fact: a departing view's blur must not erase a successor's focus. */
	setPageFocused(tabId: number, focused: boolean): void {
		if (focused) this.focusedPageTabId = tabId;
		else if (this.focusedPageTabId === tabId) this.focusedPageTabId = null;
	}
	/** The window's own renderer gained focus (the user clicked chrome/chat). */
	clearPageFocus(): void {
		this.focusedPageTabId = null;
	}
	/** Only user URLs survive a close, never a capability, page state or nonce.
	 * Conversation attribution is retained only to find the appropriate scope. */
	private closedUserTabs: Array<{ url: string; sessionId: string | null }> = [];
	private rememberClosed(tabId: number): void {
		const record = this.registry.get(tabId);
		if (!record || record.owner !== "user" || record.handedTo !== null) return;
		const url = record.view.webContents.getURL();
		try {
			if (!permittedScheme(new URL(url))) return;
		} catch {
			return;
		}
		this.closedUserTabs.push({ url, sessionId: record.homeSessionId });
		if (this.closedUserTabs.length > 10) this.closedUserTabs.shift();
	}
	clearChordState(): void {
		this.pageControls.clear();
		this.setChordFocus(false);
		this.clearPageFocus();
		this.closedUserTabs = [];
	}
	/**
	 * Forget remembered closes. Called when the user clears browsing data or forgets
	 * a site, because a closed tab's URL can carry a one-time token or name a page
	 * the user just asked this app to erase: Cmd+Shift+T must not resurrect it
	 * (review R3). `origin` filters to one site; omitted forgets every entry. Clearing
	 * only cookies or only the cache leaves the stack alone: neither erases what the
	 * user visited, and a logged-out reopen simply lands on the site's own login.
	 */
	forgetClosedTabs(origin?: string): void {
		this.closedUserTabs = origin
			? this.closedUserTabs.filter((entry) => {
					try {
						return new URL(entry.url).origin !== origin;
					} catch {
						return false;
					}
				})
			: [];
	}
	async reopenClosed(
		sessionId: string | null,
	): Promise<Record<string, unknown>> {
		// An all-tabs surface may reopen the newest user close; a conversation
		// cannot pull another conversation's URL into its scoped strip.
		const index = this.closedUserTabs.findLastIndex(
			(entry) => sessionId === null || entry.sessionId === sessionId,
		);
		if (index < 0) return this.chromeState();
		// TAKEN BEFORE ANY AWAIT (review R4). Two quick reopens, or a close landing
		// during the awaits below, would otherwise splice by a stale index and drop
		// the wrong entry or reopen the same one twice. Once taken, the entry is the
		// caller's: a navigation that then fails leaves the tab on its failure page,
		// exactly as a typed URL would, instead of a blank tab plus an entry that
		// makes every further Cmd+Shift+T add another blank tab.
		const [entry] = this.closedUserTabs.splice(index, 1);
		const record = await this.createUserTab(sessionId ?? entry.sessionId);
		// The record this call created, never `registry.activeTab`: a tab the user
		// clicked during the await must not be the one navigated.
		await record.view.webContents.loadURL(entry.url);
		this.onChanged();
		return this.chromeState();
	}
	closeTab(tabId: number): Record<string, unknown> {
		if (this.registry.activeTab?.tabId === tabId)
			this.invalidateBrowserHandoff();
		else this.invalidateBrowserHandoff(tabId);
		this.rememberClosed(tabId);
		this.dropReceipt(tabId);
		this.loadFailures.delete(tabId);
		this.pendingUrls.delete(tabId);
		this.registry.destroy(tabId);
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * Close several tabs as ONE intent (design R5): resolve it, close them, notify once.
	 *
	 * TWO MODES RATHER THAN ONE LIST, and the difference is the race the design names:
	 *
	 * - `ids` is positional — "these tabs, the ones I could see" — and main closes
	 *   exactly those, skipping any that are already gone. A tab an agent opened after the
	 *   press is not in the list and survives, which the strip then shows honestly.
	 * - `conversation` is resolved HERE, at execution time, against the live registry. A
	 *   list computed from a projection the renderer read seconds ago (the band stays open
	 *   while the user reads it) would miss a tab an agent opened in that conversation in
	 *   the meantime — and the user pressed something that said ALL.
	 *
	 * ONE `onChanged()` EITHER WAY, which is the whole point of `registry.destroyMany`: N
	 * closes are N full `chromeState()` builds, N IPC broadcasts, N renderer re-reads and
	 * N `session.json` writes.
	 */
	closeTabs(intent: CloseTabsIntent): Record<string, unknown> {
		const tabIds =
			intent.mode === "ids"
				? intent.tabIds
				: this.registry
						.list()
						.filter((record) => record.sessionId === intent.sessionId)
						.map((record) => record.tabId);
		if (
			this.handoff &&
			tabIds.some(
				(id) =>
					id === this.handoff?.record.tabId ||
					id === this.registry.activeTab?.tabId,
			)
		)
			this.invalidateBrowserHandoff();
		for (const tabId of tabIds) {
			this.rememberClosed(tabId);
			// Per tab, before the batch drops them: a pending receipt and a last load
			// failure are keyed by tab id, and both are stale the moment the tab is gone.
			this.dropReceipt(tabId);
			this.loadFailures.delete(tabId);
			this.pendingUrls.delete(tabId);
		}
		/*
		 * NO SECOND NOTIFICATION HERE, and the removal of one is the whole claim: the
		 * registry's own `onChanged` IS this host's (`index.ts:312` passes the same
		 * function `BrowserHost` takes as `onChanged`), so `destroyMany` already sent the
		 * ONE `browser-state-changed` this intent owes the renderer. Calling it again here
		 * — which `closeTab` above does, and which is two broadcasts for one user action —
		 * measured as two events for a four-tab batch in `browser-chrome-proof.mjs`, and
		 * the count is the evidence the design's §6.4 asks for: N full `chromeState()`
		 * builds, N broadcasts and N `session.json` writes are exactly what this intent
		 * exists to replace. The state is still returned fresh, which is what the caller
		 * reads; nothing was removed means nothing changed, and nothing is sent.
		 */
		this.registry.destroyMany(tabIds);
		return this.chromeState();
	}

	/**
	 * Re-create the tabs a previous run recorded (design 7).
	 *
	 * THE THREE RULES THIS ENFORCES, each of which has a section behind it:
	 *
	 * 1. **A restored tab is the user's, with a FRESH tabId and NO nonce** (7.3).
	 *    That is `registry.create({owner: "user", restored: true})`, and it is why
	 *    a session holding `ui:<oldTabId>:<oldNonce>` gets the ordinary `tab_closed`
	 *    on its next action instead of silently reclaiming a tab whose authority
	 *    came off a file in `userData`. No special-case code exists for that
	 *    recovery, which is the point: the handle rule already produces it.
	 * 2. **`navigationHistory.restore()` runs before anything navigates** (7.1):
	 *    Electron documents it as "recommended to call this API before any
	 *    navigation entries are created, so ideally before you call `loadURL()`".
	 *    Restored tabs are user-owned and stay unattached to CDP until explicitly
	 *    handed over and driven by an agent (`cdp.attach()` runs lazily on the
	 *    first CDP action, after the restored document is already committed).
	 * 3. **Restoring does not steal the active tab** (11.4): the recorded active
	 *    tab is activated once, at the end, so a background tab's restore cannot
	 *    take the user's place.
	 *
	 * A restore that fails is logged and left as it is: the tab keeps whatever
	 * Chromium managed to load, which is a blank tab rather than a broken one, and
	 * blocking startup on a page that will not load is exactly what 7.2 forbids.
	 *
	 * TWO PHASES, because they have different clocks (review round 1, R5).
	 *
	 * 1. **Allocate, synchronously.** Every view, every tab id and the active tab are
	 *    settled before this method returns, off a list `readSession` has already
	 *    validated and bounded (`MAX_RESTORED_TABS`). So the strip is correct on the
	 *    first paint and the host can serve — an agent's `open`, the chrome's `state`
	 *    read — while the pages are still loading.
	 * 2. **Hydrate, in the background.** `history.restore()` per tab, four at a
	 *    time, each with its own timeout, all under one overall budget (no eager
	 *    `cdp.attach()`, since restored tabs are user-owned). A page that never
	 *    answers delays nothing outside its own tab, and the pass never withholds
	 *    a host that is already usable.
	 *
	 * WHY NOT `Promise.all` AND `await`, which is what this was: it created one view
	 * per entry with no concurrency bound and awaited every one of them before RPC
	 * started, so a file with 256 valid rows produced 256 views and one hung page
	 * withheld the browser host entirely. The `catch` around it bounded nothing at
	 * all about the pending case.
	 *
	 * Allocating synchronously is also what keeps rule 3 true: the active tab is
	 * set from the recorded flag before any page has loaded, rather than when the
	 * last tab happens to finish — which was a tab activation arriving after the
	 * user had already started working, taking their place for no reason they
	 * could see.
	 */
	restoreTabs(tabs: PersistedTab[]): Record<string, unknown> {
		if (!tabs.length) {
			// A first run: one blank tab, as before. It is still a real navigation, so it
			// rides the same background pass rather than blocking the host on `about:blank`.
			this.hydration = this.newTab().then(() => undefined);
			return this.chromeState();
		}
		// Phase 1: allocate. `restored: true` is what makes the owner `user` and the
		// nonce null, in the registry, for every restored tab regardless of what the
		// file said. The recorded row travels WITH the record (`restoreRow`) because
		// the change capture below runs before any page has committed: without it that
		// capture is empty by construction and overwrites the very file this restore
		// is reading (review round 2, B2 — see `captureTabs`).
		const created = tabs.map((recorded) => ({
			tabId: this.registry.create({
				owner: "user",
				restored: true,
				restoreRow: recorded,
			}).tabId,
			recorded,
		}));
		// Seed restored tabs from the persistent origin favicon cache before the
		// first chrome projection so known sites paint icons on Frame 1.
		for (const entry of created) {
			const activeUrl =
				entry.recorded.entries[entry.recorded.activeIndex]?.url ?? "";
			if (activeUrl) {
				this.tabFavicons.seedFromOriginCache(entry.tabId, activeUrl);
			}
		}
		const wanted =
			created.find((entry) => entry.recorded.active)?.tabId ??
			created.at(-1)?.tabId;
		if (wanted !== undefined) this.registry.activate(wanted);
		this.onChanged();
		// Phase 2: hydrate, unawaited. The registry's records stay in `created` order,
		// which is the file's order, so the strip does not shuffle as pages land.
		this.hydration = this.hydrateRestored(created);
		return this.chromeState();
	}

	/** Wait for the background hydration pass. For tests and the proof run, which
	 * want the tabs to have finished loading; nothing on a user's path calls it. */
	whenRestored(): Promise<void> {
		return this.hydration;
	}

	/**
	 * Start ONE restored tab's load, without waiting for it.
	 *
	 * The one spelling of "how a restored tab gets its page back", shared by
	 * `hydrateOne` (which awaits the promise under the per-tab timeout) and the
	 * budget drain at the end of the pass (which only STARTS it). `null` when the
	 * tab or its view is already gone — the user can close a tab while the pass is
	 * still running, and the drain iterates a queue collected across awaits.
	 */
	private startRestore(
		tabId: number,
		recorded: PersistedTab,
	): Promise<void> | null {
		const record = this.registry.get(tabId);
		if (!record) return null;
		const contents = record.view.webContents;
		if (contents.isDestroyed()) return null;
		const history = contents.navigationHistory;
		const entry = recorded.entries[recorded.activeIndex];
		return history?.restore
			? history.restore({
					entries: recorded.entries,
					index: recorded.activeIndex,
				})
			: // The honest degradation (see `NavigationHistoryLike`): a view with no
				// history API still gets put back on the page it was showing, without
				// its stack and its page state.
				entry
				? contents.loadURL(entry.url)
				: Promise.resolve();
	}

	/**
	 * Apply each restored tab's navigation history, bounded.
	 *
	 * `Promise.allSettled` rather than `Promise.all`: the two steps below already turn
	 * a failure into a log line, and a rejection here would be an unhandled rejection
	 * on a promise only a test awaits.
	 *
	 * THE BUDGET STOPS THE PASS WAITING, NEVER THE WORK (2026-09-29, RC2b). When the
	 * deadline expires the workers stop TAKING tabs, and whatever is still queued is
	 * drained below: each remaining tab's load is STARTED, unawaited, so nothing is
	 * left `about:blank` forever. Before the drain, the deadline check ran AFTER the
	 * shift and silently dropped the tab it had just taken, and every other queued
	 * tab got no load at all while the log claimed "they keep loading in the
	 * background" (the field: up to 14 blank tabs from one launch). The constants
	 * above are deliberately unchanged — one hung page must not withhold the host,
	 * so what changed is only what happens AFTER the budget, not the budget.
	 */
	private async hydrateRestored(
		created: Array<{ tabId: number; recorded: PersistedTab }>,
	): Promise<void> {
		const deadline = Date.now() + RESTORE_BUDGET_MS;
		const queue = [...created];
		let reported = false;
		const worker = async (): Promise<void> => {
			for (;;) {
				if (Date.now() >= deadline) {
					// Said once per pass, not once per worker: four copies of one line says
					// nothing the first does not, and this log is read by a support session.
					// The check runs BEFORE the shift, so the count is exactly the set the
					// drain below will start — no tab is taken and dropped on the floor.
					if (queue.length > 0 && !reported) {
						reported = true;
						this.log(
							`[browser] the ${RESTORE_BUDGET_MS}ms restore budget expired with ${queue.length} tab(s) still queued; they start loading in the background`,
						);
					}
					return;
				}
				const next = queue.shift();
				if (!next) return;
				await this.hydrateOne(next.tabId, next.recorded);
			}
		};
		await Promise.allSettled(
			Array.from(
				{ length: Math.min(RESTORE_CONCURRENCY, created.length) },
				worker,
			),
		);
		// THE DRAIN. Every load the budget left queued gets STARTED here and none of
		// it is awaited: a straggler loads or fails visibly (a refusal reaches the
		// ordinary `did-fail-load` wiring) instead of sitting blank, and a failure to
		// even start is a log line rather than an unhandled rejection.
		//
		// THE BOUNDED WAIT IS PART OF THE DRAIN (round-1: m-1 = Q-1 = U1 = D3). It
		// used to start the load and never look at it again, so a drained server that
		// accepts and never answers spun forever OUTSIDE `Close N failed tabs` - one
		// launch left a spinner tail only later launches would clear. The same step
		// the awaited wave runs (`restoreUnderTimeout`) is started here unawaited, so
		// a drained quiet death earns the same Failed mark within
		// `RESTORE_TAB_TIMEOUT_MS` of its start: one launch, one honest close set.
		for (const next of queue) {
			void this.restoreUnderTimeout(next.tabId, next.recorded).catch(
				(error: unknown) => {
					this.log(
						`[browser] could not start the restore of tab ${next.tabId}: ${String(error)}`,
					);
				},
			);
		}
	}

	/**
	 * The bounded half of ONE restore: start the load, wait
	 * `RESTORE_TAB_TIMEOUT_MS`, and record a no-commit death as a load failure.
	 *
	 * Shared by the awaited first wave (`hydrateOne`) and the post-budget drain,
	 * because the failure mode does not care whether anyone awaits it: a server
	 * that accepts and never answers produces no `did-fail-load` and no commit,
	 * so THIS timer is the only thing that can turn it into the strip's Failed
	 * chip and the counted close. The drain ran a private half of this step until
	 * round 1 (m-1 = Q-1 = U1 = D3), which is how stragglers spun outside the
	 * close set.
	 *
	 * WHETHER THIS HYDRATION'S NAVIGATION COMMITTED A DOCUMENT, read from the
	 * event rather than from a property, because neither of the two obvious
	 * reads answers the question: `getURL()` already reports the TARGET url
	 * while the restore is still pending, and `history.restore()`'s promise does
	 * not settle until the load FINISHES, so it is still pending for a page that
	 * committed seconds ago (both measured on Electron 44, 2026-09-29).
	 * `did-navigate` is the commit, and it is what tells "the page came back but
	 * is still fetching something" apart from "nothing ever arrived" — only the
	 * second one is a failure to record (see the catch below).
	 */
	private async restoreUnderTimeout(
		tabId: number,
		recorded: PersistedTab,
	): Promise<void> {
		const record = this.registry.get(tabId);
		if (!record) return;
		const contents = record.view.webContents;
		let committed = false;
		const onCommitted = (): void => {
			committed = true;
		};
		contents.on("did-navigate", onCommitted);
		try {
			const started = this.startRestore(tabId, recorded);
			if (started) await withTimeout(started, RESTORE_TAB_TIMEOUT_MS);
		} catch (error) {
			this.log(`[browser] could not restore tab ${tabId}: ${String(error)}`);
			// THE QUIET DEATH (2026-09-29, RC2a): a hydration that never committed a
			// page is the failure mode the view's own `did-fail-load` can NEVER report —
			// a server that accepts the connection and never answers times out here
			// with no network error at all — so it is recorded as a load failure rather
			// than left as a blank tab the user cannot see, cannot close in bulk, and
			// never stops being restored. The mark draws the strip's Failed chip and
			// feeds the counted close; `failedTabIds` writes `lastLoadFailed` on the
			// next capture, and `readSession` then skips the row. A page that DOES
			// eventually commit past the timeout clears the mark through the ordinary
			// wiring (`did-start-loading`/`did-navigate` call `clearLoadFailure`,
			// `browser/index.ts`), so the panel is never a verdict on a tab that came
			// back.
			//
			// IT DOES NOT OVERWRITE A REFUSAL ALREADY ON RECORD: when the view's own
			// `did-fail-load` fired for this navigation it recorded the SPECIFIC code
			// (`ERR_CONNECTION_REFUSED` and friends) whose description the panel maps
			// to a sentence the user can act on, and this fallback exists only for the
			// failures that path cannot see.
			//
			// AN ABORT IS EXEMPTED HERE TOO. The earlier reading — that a
			// supersede always commits before this catch runs, so the commit
			// guard covers it — was too strong: on Electron 44.3.0 a restore
			// superseded mid-flight rejects `ERR_ABORTED (-3)` at 928ms while
			// the superseding page's `did-navigate` did not arrive until 4960ms
			// (and fast runs showed 611ms vs 678ms). If that superseding load is
			// then stopped, no `did-navigate` ever arrives, so a mark written here
			// would survive and `lastLoadFailed` would skip the tab next launch.
			// The rejection is the ordinary supersede, not a restore failure; the
			// timeout and a deliberate Stop still carry different text and mark.
			if (
				!committed &&
				!isSupersededRestore(error) &&
				!this.loadFailures.has(tabId) &&
				this.registry.get(tabId) &&
				!contents.isDestroyed()
			) {
				const entry = recorded.entries[recorded.activeIndex];
				// `ERR_FAILED` is Chromium's generic refusal and the parenthetical is
				// the part a bug report needs: the panel shows the description verbatim
				// in machine voice (`browser-load-failure.tsx`), and its sentence for
				// this key is the timeout's (the dominant cause here).
				this.recordLoadFailure(tabId, {
					code: -2,
					description: "ERR_FAILED (restore)",
					url: entry?.url ?? contents.getURL(),
				});
				this.log(
					`[browser] tab ${tabId} is marked as failed: the restore did not commit a page`,
				);
			}
		} finally {
			if (!contents.isDestroyed()) {
				contents.removeListener("did-navigate", onCommitted);
			}
		}
	}

	/** One tab's half of the pass: restore its history stack. Restored tabs are
	 * user-owned and stay unattached to CDP until handed over and driven. */
	private async hydrateOne(
		tabId: number,
		recorded: PersistedTab,
	): Promise<void> {
		// The user can close a restored tab while its page is still loading, and the
		// `destroyed` path may already have taken it: a hydration step that ran anyway
		// would drive a released `webContents`.
		const record = this.registry.get(tabId);
		if (!record) return;
		await this.restoreUnderTimeout(tabId, recorded);
	}

	private browserHandoffIdentity(tabId: number) {
		const record = this.registry.get(tabId);
		if (!record?.sessionId) return null;
		const token = surfaceToken(record);
		if (
			!token ||
			record.owner !== "agent" ||
			(record.homeSessionId !== record.sessionId &&
				record.handedTo !== record.sessionId)
		)
			return null;
		const contents = record.view.webContents;
		// Only a committed top-level page is eligible. The URL during a pending
		// navigation may still be the previous site, before a redirect commits.
		if (
			contents.isDestroyed() ||
			contents.isCrashed?.() ||
			contents.isLoadingMainFrame() ||
			this.loadFailures.has(tabId)
		)
			return null;
		const origin = browserHandoffOrigin(contents.getURL());
		if (!origin) return null;
		// A proof of allocation for chrome only. Unlike the nonce this digest
		// cannot drive the tab, and it changes even when a fresh host reuses an id.
		return {
			origin,
			key: createHash("sha256").update(token, "utf8").digest("hex"),
		};
	}

	beginBrowserHandoff(
		sender: object,
		value: unknown,
		isForeground: () => boolean,
	): BrowserHandoffReservation | null {
		if (!value || typeof value !== "object") return null;
		const request = value as BrowserHandoffRequest;
		const {
			sequence,
			slot,
			sessionId,
			expectedSelection,
			automatic,
			expiresAt,
		} = request;
		const target = parseBrowserHandoff(request.proof);
		if (
			!Number.isSafeInteger(sequence) ||
			sequence <= (this.handoffSequences.get(sender) ?? 0) ||
			(slot !== "route" && slot !== "canvas") ||
			typeof sessionId !== "string" ||
			!sessionId ||
			typeof automatic !== "boolean" ||
			(automatic && (slot !== "canvas" || !isForeground())) ||
			request.expectedFence !== this.handoffLayoutFence ||
			(expiresAt !== undefined &&
				(!Number.isFinite(expiresAt) || expiresAt <= Date.now())) ||
			expectedSelection !== this.registry.selectionRevision ||
			!target
		)
			return null;
		this.handoffSequences.set(sender, sequence);
		const record = this.registry.get(target.tabId);
		const current = this.browserHandoffIdentity(target.tabId);
		if (
			record?.sessionId !== sessionId ||
			current?.key !== target.key ||
			current.origin !== target.origin
		)
			return null;

		this.invalidateBrowserHandoff();
		this.adoptedHandoff = null;
		const reservation = { sequence, slot, nonce: randomUUID() };
		const previousTabId = this.registry.activeTab?.tabId ?? null;
		// Revoke both input owners and detach the old native page BEFORE returning
		// a reservation the renderer can publish. No window or page focus call here.
		this.handoffLayoutFence += 1;
		this.setChordFocus(false);
		this.clearPageFocus();
		this.registry.setContentRect(null);
		this.handoff = {
			sender,
			request,
			reservation,
			record,
			previousTabId,
			isForeground,
			phase: "pending",
		};
		this.onChanged();
		return reservation;
	}

	private liveBrowserHandoff(sender: object, value: unknown) {
		const pending = this.handoff;
		if (
			!pending ||
			pending.sender !== sender ||
			!value ||
			typeof value !== "object"
		)
			return null;
		const token = value as Partial<BrowserHandoffReservation>;
		const { sequence, slot, nonce } = pending.reservation;
		if (
			token.sequence !== sequence ||
			token.slot !== slot ||
			token.nonce !== nonce
		)
			return null;
		const { request, record } = pending;
		const current = this.browserHandoffIdentity(record.tabId);
		if (
			this.registry.selectionRevision !== request.expectedSelection ||
			this.registry.get(record.tabId) !== record ||
			record.sessionId !== request.sessionId ||
			current?.key !== request.proof.key ||
			current.origin !== request.proof.origin ||
			(request.automatic && !pending.isForeground()) ||
			(request.expiresAt !== undefined && request.expiresAt <= Date.now())
		) {
			this.invalidateBrowserHandoff();
			return null;
		}
		return pending;
	}

	presentBrowserHandoff(
		sender: object,
		reservation: unknown,
		rect: ContentRect | null,
	): boolean {
		const pending = this.liveBrowserHandoff(sender, reservation);
		if (
			pending?.phase !== "pending" ||
			!rect ||
			rect.width < 1 ||
			rect.height < 1
		)
			return false;
		if (!this.registry.presentHandoff(pending.record, rect)) {
			this.invalidateBrowserHandoff();
			return false;
		}
		pending.phase = "attached";
		return true;
	}

	confirmBrowserHandoff(sender: object, reservation: unknown): boolean {
		const pending = this.liveBrowserHandoff(sender, reservation);
		if (pending?.phase !== "attached" || !pending.record.presented)
			return false;
		// Retractable until the receiving surface takes over with the post-ack
		// layout fence. A cancel can race the reply even after this handler ran.
		pending.phase = "acknowledged";
		this.handoffLayoutFence += 1;
		this.onChanged();
		return true;
	}

	cancelBrowserHandoff(
		sender: object,
		sequence: unknown,
		slot: unknown,
		expectedFence: unknown,
	): void {
		if (
			typeof sequence !== "number" ||
			!Number.isSafeInteger(sequence) ||
			sequence <= 0 ||
			(slot !== "canvas" && slot !== "route")
		)
			return;
		const pending = this.handoff;
		if (
			pending?.sender === sender &&
			pending.reservation.sequence === sequence &&
			pending.reservation.slot === slot &&
			pending.request.expectedFence === expectedFence
		) {
			this.invalidateBrowserHandoff();
		} else if (expectedFence === this.handoffLayoutFence) {
			// Cancellation can precede begin. An old renderer, however, must not
			// retire tickets in the new document's sequence domain after reload.
			this.handoffSequences.set(
				sender,
				Math.max(sequence, this.handoffSequences.get(sender) ?? 0),
			);
		}
	}

	invalidateBrowserHandoff(tabId?: number): void {
		const pending = this.handoff;
		if (!pending || (tabId !== undefined && tabId !== pending.record.tabId))
			return;
		this.handoff = null;
		this.handoffLayoutFence += 1;
		this.setChordFocus(false);
		this.clearPageFocus();
		this.registry.cancelHandoff(pending.record, pending.previousTabId);
		this.onChanged();
	}

	resetBrowserPresentation(): void {
		this.invalidateBrowserHandoff();
		this.handoffSequences = new WeakMap();
		this.adoptedHandoff = null;
		this.handoffLayoutFence += 1;
		this.setChordFocus(false);
		this.clearPageFocus();
		this.registry.setContentRect(null);
	}

	acceptsBrowserLayout(fence: unknown): boolean {
		return (
			(!this.handoff || this.handoff.phase === "acknowledged") &&
			(fence === this.handoffLayoutFence ||
				(fence === undefined && this.handoffLayoutFence === 0))
		);
	}

	private selectTab(tabId: number): void {
		if (this.registry.get(tabId)) this.invalidateBrowserHandoff();
		this.registry.activate(tabId);
		this.onChanged();
	}

	activateTab(tabId: number): Record<string, unknown> {
		this.selectTab(tabId);
		return this.chromeState();
	}

	/**
	 * Local address suggestions for the field the user is editing.
	 *
	 * THE EXPECTED TAB IS A GUARD, not a hint: a response about tab A rendered
	 * over tab B is how a stale completion navigates a tab the user is no longer
	 * looking at. Main answers the read only when the request still names the
	 * active tab; the renderer separately discards responses whose `activeTabId`
	 * no longer matches, which covers the race between this check and the reply
	 * landing.
	 *
	 * RANKING MOVED HERE with the persistent store: the renderer used to rank a
	 * snapshot of every stack, which cannot scale to a 5000-entry history either
	 * in memory or across IPC. Main now asks the store for its top matches, puts
	 * them ahead of the live-tab rows (`mergeAddressHistory`), and bounds the
	 * answer by `request.limit`. The renderer still derives display text, the
	 * target URL and the inline suffix, because those depend on exactly what the
	 * user typed.
	 */
	addressHistory(request: AddressHistoryRequest): AddressHistoryResponse {
		const activeTabId = this.registry.activeTab?.tabId ?? null;
		if (activeTabId !== request.expectedTabId) {
			throw new BrowserHostError(
				"nav_failed",
				"the active tab changed before suggestions were read",
			);
		}
		const live = collectAddressHistory(
			this.registry.list().map((record) => ({
				tabId: record.tabId,
				sessionId: record.sessionId,
				webContents: record.view.webContents,
				restoreRow: record.restoreRow ?? null,
			})),
			activeTabId,
		);
		const historyMatches =
			this.historyStore?.suggest(request.query, request.limit) ?? [];
		return {
			requestId: request.requestId,
			activeTabId: live.activeTabId,
			entries: mergeAddressHistory(
				live.entries,
				historyMatches,
				request.query,
				request.limit,
			),
		};
	}

	/**
	 * Record one committed top-level navigation.
	 *
	 * Called from the per-view wiring in `index.ts`, which is the only place that
	 * sees the event for every tab. A non-HTTP(S) URL is dropped by the store, so
	 * `about:blank`, `chrome://` and a refused scheme never enter the document.
	 * The title is filled in by `recordHistoryTitle` when Chromium announces it;
	 * recording the visit first is deliberate, because the commit is the fact and
	 * the title is a later, optional update.
	 */
	recordHistoryVisit(url: string): void {
		this.historyStore?.record(url, "");
	}

	/** Update the stored title for a URL that is already in the history. Never
	 * increments a visit: `page-title-updated` fires for a page that has already
	 * been counted, sometimes several times. */
	recordHistoryTitle(url: string, title: string): void {
		this.historyStore?.updateTitle(url, title);
	}

	/** Write any debounced history change now (quit, and the host's own stop). */
	flushHistory(): void {
		this.historyStore?.flush();
	}

	/** "Clear everything" also forgets the suggestion history (`profile.ts` is
	 * the path that calls this, so cookies/cache alone cannot reach it). */
	clearHistory(): void {
		this.historyStore?.clear();
	}

	/** "Forget this site" drops that origin's rows; other origins stay. */
	clearOriginHistory(origin: string): void {
		this.historyStore?.clearOrigin(origin);
	}

	/** Write any debounced favicon disk cache change now (quit and host stop). */
	flushFavicons(): void {
		this.tabFavicons.flush();
	}

	/** "Clear everything" also forgets all cached favicons (memory + disk). */
	clearFavicons(): void {
		if (this.tabFavicons.clear()) {
			this.onChanged();
		}
	}

	/** "Forget this site" drops that origin's cached favicons; others stay. */
	clearOriginFavicons(origin: string): void {
		if (this.tabFavicons.clearOrigin(origin)) {
			this.onChanged();
		}
	}

	/**
	 * A URL the USER typed goes through here, and it is deliberately different from
	 * an agent navigation in one way and identical in another (design 6.1):
	 *
	 * - no origin gate, and no consent prompt: the user typing their own URL IS the
	 *   consent. An origin can therefore be reachable by the user and refused to the
	 *   agent, which is the intended direction of the gate and something the consent
	 *   copy must say in words rather than leave the user to infer.
	 * - the same scheme rule: non-`http(s)` input is refused, because allowing
	 *   `file:` or `javascript:` here would hand a page (or a paste) a way to reach
	 *   the local filesystem through the app's own URL bar.
	 */
	async navigateActive(
		rawUrl: string,
		expectedTabId?: number,
	): Promise<Record<string, unknown>> {
		const record = this.registry.activeTab;
		if (!record)
			throw new BrowserHostError("tab_closed", "no browser tab is open");
		// ADDITIVE AND OPTIONAL: the URL bar always supplies the tab its draft belongs
		// to, so a commit that raced a tab switch is refused instead of loading the
		// new active tab with the old tab's address. Agent/legacy callers omit it.
		if (expectedTabId !== undefined && record.tabId !== expectedTabId) {
			throw new BrowserHostError(
				"nav_failed",
				"the active tab changed before the address was submitted",
			);
		}
		// The browser's own pages (lop://extensions). Reached ONLY from here — the
		// desktop renderer's sender-checked navigate — never from the agent RPC
		// (`goto`/`open` keep the http(s)-only rule) or from web content
		// (renderer-initiated about: navigations are refused in index.ts). See
		// internal-pages.ts for why this is a history entry and not a protocol.
		const internal = parseInternalUrl(rawUrl);
		if (internal) {
			if (record.owner !== "user")
				throw new BrowserHostError(
					"owner_refused",
					"the browser's own pages open only in your own tabs",
				);
			const contents = record.view.webContents;
			const current = internalPageOf(contents);
			const navigation = contents.navigationHistory;
			const index = navigation?.getActiveIndex?.() ?? -1;
			const previous =
				index > 0 ? navigation?.getEntryAtIndex?.(index - 1)?.url : undefined;
			// U11: details → list when the entry behind this one IS the list is
			// a history Back, as Chrome's own "back" affordance would be — no
			// stack growth, Forward returns to the details, and the toolbar's
			// focus restore lands on the card the user came from.
			if (
				navigation &&
				current?.id &&
				!internal.id &&
				previous === internalDocumentUrl(internal)
			) {
				armInternalNavigation(contents);
				navigation.goBack();
				return this.chromeState();
			}
			// Armed immediately before main's own load: only this commit may show
			// the page (internal-pages.ts, QA Q5).
			armInternalNavigation(contents);
			await contents.loadURL(internalDocumentUrl(internal));
			this.onChanged();
			return this.chromeState();
		}
		// U1c: a USER may type a page of an installed+enabled extension (its
		// welcome/sign-in page), as in Chrome. Agents cannot: they never reach
		// this method, and registry.requireSurface refuses extension documents.
		// Parsed here rather than via extensions/adapter.ts, which would pull the
		// electron-chrome-extensions runtime into every host import.
		let extensionId: string | null = null;
		try {
			const parsed = new URL(rawUrl.trim());
			if (
				parsed.protocol === "chrome-extension:" &&
				isExtensionId(parsed.hostname)
			)
				extensionId = parsed.hostname;
		} catch {
			/* Not a URL: the web-address path below reports it. */
		}
		if (extensionId) {
			if (record.owner !== "user" || !this.isActiveExtension?.(extensionId))
				throw new BrowserHostError(
					"nav_failed",
					"only pages of an installed, turned-on extension can open here",
				);
			await record.view.webContents.loadURL(new URL(rawUrl).href);
			this.onChanged();
			return this.chromeState();
		}
		let url: URL;
		try {
			url = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
		} catch {
			throw new BrowserHostError("nav_failed", "that is not a URL");
		}
		if (!permittedScheme(url)) {
			throw new BrowserHostError(
				"nav_failed",
				"only http:// and https:// can be opened",
			);
		}
		await record.view.webContents.loadURL(url.href);
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * Home (LOH-13 slice A): return the ACTIVE tab to the browser's start
	 * state. The start state is `about:blank` — what `createUserTab` opens a
	 * new tab on and what the URL bar renders as an empty bar — so Home is a
	 * load of that one allowed `about:` URL, not a navigation to an origin.
	 * It deliberately bypasses `navigateActive`'s http(s)-only rule: that rule
	 * guards typed/agent-reachable origins, and `about:blank` reaches no
	 * origin at all (the same exception `refusesNavigation` makes in
	 * `index.ts`). No consent is involved, for the same reason a typed URL
	 * needs none: this is the user's own press.
	 */
	async goHomeActive(): Promise<Record<string, unknown>> {
		const record = this.registry.activeTab;
		if (!record)
			throw new BrowserHostError("tab_closed", "no browser tab is open");
		await record.view.webContents.loadURL("about:blank");
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * Open a link the user right-clicked in a NEW user tab (LOH-13 slice A,
	 * page context menu). Human-only by construction: it is reached from the
	 * native context menu in `index.ts`, never from IPC or the agent RPC, and
	 * the tab it creates is a plain user tab (no nonce, no handover), so an
	 * agent still cannot drive it without an explicit hand-over. The scheme
	 * rule is the typed-navigation rule (`permittedScheme`): only http(s)
	 * links open, so a `file:`/`javascript:` link cannot ride this path onto
	 * the local filesystem.
	 */
	async openLinkInNewTab(rawUrl: string): Promise<Record<string, unknown>> {
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			throw new BrowserHostError("nav_failed", "that is not a URL");
		}
		if (!permittedScheme(url)) {
			throw new BrowserHostError(
				"nav_failed",
				"only http:// and https:// can be opened",
			);
		}
		await this.createUserTab(null, url.href);
		return this.chromeState();
	}

	reloadActive(hard = false): Record<string, unknown> {
		const contents = this.registry.activeTab?.view.webContents;
		// Falls back to a plain reload rather than doing nothing: a hard reload that
		// silently vanishes is worse than one that keeps the cache (review R10).
		// The user's own reload keeps an internal page shown (its commit is armed).
		if (contents && internalPageOf(contents)) armInternalNavigation(contents);
		if (hard && contents?.reloadIgnoringCache) contents.reloadIgnoringCache();
		else contents?.reload();
		return this.chromeState();
	}

	stopActive(): Record<string, unknown> {
		this.registry.activeTab?.view.webContents.stop();
		return this.chromeState();
	}

	historyActive(direction: "back" | "forward"): Record<string, unknown> {
		const contents = this.registry.activeTab?.view.webContents;
		const navigation = contents?.navigationHistory;
		if (contents && navigation) {
			// The user's own Back/Forward: the one traversal allowed to show an
			// internal page again (a page's history.back() is not — QA Q6).
			const able =
				direction === "back"
					? navigation.canGoBack()
					: navigation.canGoForward();
			if (able) armInternalNavigation(contents);
			if (direction === "back") navigation.goBack();
			else navigation.goForward();
		}
		return this.chromeState();
	}

	/** Layout authority is the renderer's (design 11.2): it measures the content
	 * area and reports it, and main applies it to the active tab only. */
	setContentRect(
		rect: ContentRect | null,
		fence?: unknown,
		takeover?: unknown,
		sender?: object,
	): Record<string, unknown> {
		if (!this.acceptsBrowserLayout(fence)) return this.chromeState();
		const pending = this.handoff;
		// A plain rectangle from a displaced surface cannot be the final ack.
		// Only the surface that consumed the matching native reservation may
		// return to the normal geometry lane.
		if (pending && (!sender || !this.liveBrowserHandoff(sender, takeover)))
			return this.chromeState();
		if (pending) {
			if (!rect || !this.registry.confirmHandoff(pending.record)) {
				this.invalidateBrowserHandoff();
				return this.chromeState();
			}
			this.adoptedHandoff = {
				reservation: pending.reservation,
				sender: pending.sender,
				record: pending.record,
				selection: this.registry.selectionRevision,
			};
			this.handoff = null;
		} else if (takeover !== undefined) {
			const adopted = this.adoptedHandoff;
			const ticket = takeover as Partial<BrowserHandoffReservation> | null;
			if (
				rect ||
				!adopted ||
				adopted.sender !== sender ||
				adopted.record !== this.registry.activeTab ||
				adopted.selection !== this.registry.selectionRevision ||
				ticket?.nonce !== adopted.reservation.nonce ||
				ticket.sequence !== adopted.reservation.sequence ||
				ticket.slot !== adopted.reservation.slot
			)
				return this.chromeState();
			this.adoptedHandoff = null;
		}
		const revision = this.registry.presentationRevision;
		this.registry.setContentRect(rect);
		if (pending || revision !== this.registry.presentationRevision)
			this.onChanged();
		// A hidden surface is no longer the accelerator's owner; a view can keep a
		// stale focus fact while it is not presented.
		if (rect === null) this.clearPageFocus();
		return this.chromeState();
	}

	/** Full-window overlays hide the view: a native view paints above all DOM, so
	 * an overlay is invisible unless the view goes away (design 11.3).
	 *
	 * `ownPage` is the RENDERER'S REASON for the hide, and the only fact that lets
	 * main tell the browser's own state pages (start page, load failure - hidden so
	 * their DOM can paint) from an overlay covering them. Shortcut ownership keys
	 * on it; presentation does not. See `TabRegistry.chromeVisible`. */
	setViewVisible(
		visible: boolean,
		ownPage = false,
		ownStatePage = ownPage,
		fence?: unknown,
	): Record<string, unknown> {
		if (!this.acceptsBrowserLayout(fence)) return this.chromeState();
		const revision = this.registry.presentationRevision;
		this.registry.setViewVisible(visible, ownPage, ownStatePage);
		if (revision !== this.registry.presentationRevision) this.onChanged();
		// Suppressed by an overlay: the page must not keep the native key owner.
		// True for a state page too - there is no presented page either way.
		if (!visible) this.clearPageFocus();
		return this.chromeState();
	}

	/** `BrowserActionContext.prepareAgent`: the action-side hand-over (the approval
	 * pickup) runs the same preparation `handOver` below does. */
	prepareAgent(record: TabRecord): void {
		this.pageControls.prepareAgent(record);
	}

	/** Hand a user tab to a session, minting the capability. The RENDERER never
	 * sees the nonce: it travels to the session through `tabs`, which is what keeps
	 * this the one authority transfer rather than an exposure (design 6.3, 11.7). */
	handOver(tabId: number, sessionId: string): Record<string, unknown> {
		const record = this.registry.get(tabId);
		if (record) this.pageControls.prepareAgent(record);
		// The hand-over re-mints the nonce, so the token the receipt is keyed on
		// stops existing here; dropping it now keeps the map bounded by LIVE tabs
		// rather than by every token a tab has ever had.
		this.dropReceipt(tabId);
		this.registry.handOver(tabId, sessionId);
		if (record) {
			this.liveness?.setEligible(
				record.view.webContents,
				record.owner === "agent",
			);
			startLogCapture(record.view.webContents.id);
		}
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * A person pressed Take over on an agent-drivable tab: the agent stops ACTING
	 * on it until they resume (or speak to the agent again), and can still read
	 * it. This is a pause on actuation, held in memory; it changes nothing about
	 * who owns the tab - `owner`, `sessionId`, the nonce and the ledger are not
	 * touched, and revoking a hand-over stays the only way to remove an agent's
	 * authority. Refused for a tab no agent may drive, where it would mean
	 * nothing.
	 */
	takeOver(tabId: number): Record<string, unknown> {
		const record = this.registry.get(tabId);
		if (!record || !this.presenceController.takeOver(record))
			throw new Error("Only a tab an agent is using can be taken over.");
		// THE PERSON IS SOVEREIGN IN A TAB THEY CLAIMED. An agent's click leaves
		// the per-hop gate armed for 1200 ms, and that gate does not know who is
		// navigating: left armed, it would refuse the person's own link click to
		// an origin the AGENT was never approved for (review round 1, m3: 3 of 3
		// at ~500 ms). Taking over ends the window now. An agent command already
		// in flight keeps its own gate until it returns, as it always did.
		void this.registry.windows.end(tabId);
		// Immediately quiesce background liveness before detaching CDP so a
		// human-taken-over tab never stays unthrottled in the background.
		this.liveness?.setEligible(record.view.webContents, false);
		// Detach the CDP debugger while preserving the log ring so no debugger
		// session stays attached while the person interacts with a page or
		// security verification; `resumeAgent` + subsequent CDP actions re-attach.
		void this.cdp.detachPreservingLogs?.(record.view.webContents.id);
		this.onChanged();
		return this.chromeState();
	}

	/** The person handed the tab back to the agent. Nothing is drawn until the
	 * agent's next command. */
	resumeAgent(tabId: number): Record<string, unknown> {
		const record = this.registry.get(tabId);
		if (!record || !this.presenceController.resume(record))
			throw new Error("Only a tab an agent is using can be resumed.");
		this.liveness?.setEligible(
			record.view.webContents,
			record.owner === "agent",
		);
		this.onChanged();
		return this.chromeState();
	}

	revokeHandOver(tabId: number): Record<string, unknown> {
		const record = this.registry.get(tabId);
		this.dropReceipt(tabId);
		this.registry.revokeHandOver(tabId);
		// Returning ownership to the user also quiesces background liveness and
		// releases the CDP attachment and log capture so the user tab behaves
		// identically to a normal user tab.
		if (record) {
			this.liveness?.setEligible(record.view.webContents, false);
			void this.cdp.detach(record.view.webContents.id);
		}
		this.onChanged();
		return this.chromeState();
	}

	/**
	 * Forget whatever document receipt this tab's handle was granted.
	 *
	 * A receipt is bounded by the life of its TOKEN, so every path that ends a
	 * token has to drop it or the store grows for the life of the app. Three paths
	 * end one: an ownership `close`, the chrome's close button, and a webContents
	 * that dies on its own; the two nonce re-mints (hand-over and its revocation)
	 * orphan one the same way. A stale receipt is inert — a new token can never
	 * match it — which is why this is hygiene rather than a leak of authority
	 * (review round 1, N1), and it runs BEFORE the token changes so the entry it
	 * drops is the one that was live.
	 */
	dropReceipt(tabId: number): void {
		const record = this.registry.get(tabId);
		const token = record ? surfaceToken(record) : null;
		if (token) this.approvals.forgetDocument(token);
	}

	/** Answer a pending consent prompt. Reached only from the renderer IPC, whose
	 * handler checks the sender first. */
	respondToConsent(
		entryId: string,
		decision: ConsentDecision,
	): Record<string, unknown> {
		// Read BEFORE `respond`: answering removes the entry, and its requested URL
		// with it. Both consent surfaces (the native approvals card and the chrome
		// band's IPC) end here, which is why the auto-open lives here and not in
		// either of them.
		const entry = this.approvals
			.pendingEntries()
			.find((candidate) => candidate.entryId === entryId);
		const requestedUrl = this.approvals.requestedUrl(entryId);
		const result = this.approvals.respond(entryId, decision);
		// Deny, an expired entry (`respond` throws) and a cancelled or superseded
		// one (not pending, so `respond` throws) never reach this line.
		if (result.state === "allowed" && entry && requestedUrl)
			this.openApprovedRequest(entry.requester, entry.origin, requestedUrl);
		this.onChanged();
		return { ...result, ...this.chromeState() };
	}

	/**
	 * After an Allow, open the page the agent asked for in a NEW USER tab, so the
	 * operator can sign in (or do whatever the agent asked) and the agent's next
	 * plain `open` continues in that same tab (`actions/tabs.ts`, the approval
	 * pickup). The operator's request this answers: "if approved, the flow
	 * continues and the tab opens ... and get back to the agent in one go".
	 *
	 * Constraints, each load-bearing:
	 * - A USER tab, not an agent tab or the requester's held tab: sign-in popups
	 *   from an agent tab are held (`user-attention.ts`), link tabs from it never
	 *   activate, the agent could read the page while credentials are typed, and an
	 *   agent tab would cost a `MAX_AGENT_TABS` slot before anyone picked it up.
	 * - A plain user navigation, NOT `admit`: a `once` grant is not spent here;
	 *   the agent's pickup spends it, exactly once.
	 * - Only the approved origin is ever loaded (the stored URL must be on
	 *   `entry.origin`), and only for a `session:*` requester, since only a session
	 *   can pick the tab up.
	 * - Revealing it is the registry's ordinary user-tab activation. No window
	 *   show/focus: the consent card is only shown while the browser pane is, so the
	 *   page lands where the operator is already looking.
	 * - It NEVER throws: an Allow that already wrote its grant must not come back to
	 *   the card as an error. Failures are logged without the URL (it may carry
	 *   tokens in its query).
	 */
	private openApprovedRequest(
		requester: string,
		origin: string,
		rawUrl: string,
	): void {
		// The error's CODE only, never its message: Electron's `loadURL` rejection
		// embeds the URL it was loading, which is exactly what `[URL omitted]` keeps
		// out of the log.
		let created: TabRecord | null = null;
		const fail = (error: unknown) => {
			const code =
				error && typeof error === "object" && "code" in error
					? String((error as { code: unknown }).code)
					: error instanceof Error
						? error.name
						: "unknown";
			// `loadURL` rejects with ERR_ABORTED when the page replaces its own first
			// navigation (an SPA or identity-provider redirect before load). The tab
			// is open and still marked, so this is not a failure to report; only the
			// strip refresh `createUserTab` skipped is owed (review round 1, R3).
			if (
				code === "ERR_ABORTED" &&
				created &&
				this.registry.approvalPickupTab(requester, origin, Date.now()) ===
					created
			) {
				this.onChanged();
				return;
			}
			this.log(
				`[browser] could not open the approved page on ${origin} for ${requester} [URL omitted]: ${code}`,
			);
		};
		try {
			if (!requester.startsWith("session:")) return;
			const url = safeHttpUrl(rawUrl);
			if (url.origin !== origin) return;
			const now = Date.now();
			const pickup = {
				requester,
				origin,
				expiresAt: now + ACCESS_RESULT_TTL_MS,
			};
			// A re-approval (the `once` grant lapsed while the operator was still
			// signing in, so the agent asked again) brings back the tab that is already
			// waiting rather than opening a second copy of the same sign-in.
			const existing = this.registry.approvalPickupTab(requester, origin, now);
			if (existing) {
				existing.approvalPickup = pickup;
				this.registry.activate(existing.tabId);
				return;
			}
			this.createUserTab(sessionIdOf(requester), url.href, (record) => {
				// Marked synchronously at creation, before the first await, so a pickup
				// or an `await_access` that races the page load already sees it.
				created = record;
				record.approvalPickup = pickup;
			}).catch(fail);
		} catch (error) {
			fail(error);
		}
	}

	/**
	 * Open the native approvals card from the shield (S6b).
	 *
	 * The renderer passes the locale and direction it resolved: main has no
	 * catalogue, and the card is a second document whose `lang`/`dir` must follow
	 * the app rather than the device tag (UX U2). The theme is the evidence
	 * palette today; S6b's product path keeps the dark default it was reviewed in.
	 */
	openApprovalsCard(input: unknown): Record<string, unknown> {
		const request =
			input && typeof input === "object"
				? (input as Record<string, unknown>)
				: {};
		const locale =
			typeof request.locale === "string" ? request.locale : undefined;
		const dir =
			request.dir === "rtl" || request.dir === "ltr" ? request.dir : undefined;
		const theme =
			request.theme === "light" || request.theme === "dark"
				? request.theme
				: undefined;
		const palette =
			request.palette === null
				? null
				: typeof request.palette === "string"
					? request.palette
					: undefined;
		/* The composed values travel with the name; the controller validates them
		   (`sanitizePaletteVars`), so anything malformed arrives as null. */
		const paletteVars =
			request.paletteVars && typeof request.paletteVars === "object"
				? (request.paletteVars as Record<string, string>)
				: null;
		const fontScale =
			typeof request.fontScale === "number" &&
			Number.isFinite(request.fontScale)
				? request.fontScale
				: undefined;
		// An invalid named recall is not permission to show a different request.
		if (request.entryId !== undefined && typeof request.entryId !== "string") {
			return { ...this.chromeState() };
		}
		this.approvalsCard?.open({
			...(request.entryId === undefined ? {} : { entryId: request.entryId }),
			locale,
			dir,
			theme,
			...(palette === undefined ? {} : { palette, paletteVars }),
			fontScale,
		});
		// The renderer discards the returned projection for the shield toggle
		// (M2); the push is what makes aria-expanded and the button's selected
		// style follow main. `onChanged` also re-renders a route that mounted
		// after the card opened (U1).
		this.onChanged();
		return { ...this.chromeState() };
	}

	/** Close the native card without deciding (shield's second click / Escape). */
	closeApprovalsCard(): Record<string, unknown> {
		this.approvalsCard?.close();
		this.onChanged();
		return { ...this.chromeState() };
	}

	/** The renderer's resolved locale/theme, pushed on mount and on change (U5). */
	setApprovalsCardContext(input: unknown): void {
		const request =
			input && typeof input === "object"
				? (input as Record<string, unknown>)
				: {};
		const labels =
			request.requesterLabels &&
			typeof request.requesterLabels === "object" &&
			!Array.isArray(request.requesterLabels)
				? (request.requesterLabels as Record<string, string>)
				: undefined;
		this.approvalsCard?.setContext({
			locale: typeof request.locale === "string" ? request.locale : undefined,
			dir:
				request.dir === "rtl" || request.dir === "ltr"
					? request.dir
					: undefined,
			theme:
				request.theme === "light" || request.theme === "dark"
					? request.theme
					: undefined,
			...(request.palette === null
				? { palette: null, paletteVars: null }
				: typeof request.palette === "string"
					? {
							palette: request.palette,
							paletteVars:
								request.paletteVars && typeof request.paletteVars === "object"
									? (request.paletteVars as Record<string, string>)
									: null,
						}
					: {}),
			...(labels ? { requesterLabels: labels } : {}),
			...(typeof request.fontScale === "number" &&
			Number.isFinite(request.fontScale)
				? { fontScale: request.fontScale }
				: {}),
		});
	}

	/** Revoke one origin's approvals (design 9.4). Separate from closing a tab and
	 * separate from clearing cookies: "stop this agent" and "forget this site" are
	 * different intentions. */
	revokeApproval(origin: string): Record<string, unknown> {
		const removed = this.approvals.revokeOrigin(origin);
		this.onChanged();
		return { removed, origin, ...this.chromeState() };
	}

	/** Revoke every site approval. Does not log the user out (design 9.4). */
	revokeAllApprovals(): Record<string, unknown> {
		const removed = this.approvals.revokeAll();
		this.onChanged();
		return { removed, ...this.chromeState() };
	}

	/**
	 * "Forget this site" (design 9.4): withdraw the approval AND clear what this
	 * app stored for that origin.
	 *
	 * Two effects in one affordance because they are one intention — the user
	 * wanting the site gone from this app — while being explicit that they are two
	 * mechanisms with two consequences: the revoke does not log them out, and the
	 * storage clear does not restore a deny state. The confirmation in the chrome
	 * says both rather than leaving the user to discover the second half.
	 */
	async forgetSite(rawOrigin: string): Promise<Record<string, unknown>> {
		const origin = safeHttpUrl(rawOrigin).origin;
		const removed = this.approvals.revokeOrigin(origin);
		await this.forgetSiteData(origin);
		this.forgetClosedTabs(origin);
		this.log(`[browser] forgot ${origin}: ${removed} approval(s) revoked`);
		this.onChanged();
		return { origin, removed, ...this.chromeState() };
	}

	/** The registry's handles, for a diagnostic or the `tabs` listing. */
	handleFor(record: TabRecord): string {
		const token = surfaceToken(record);
		return token ? redactToken(token) : `ui:${record.tabId}:no-handle`;
	}
}

/** The extension's `AWAIT_SLICE_MS`, mirrored so the two hosts bound a poll the
 * same way. */
export const AWAIT_SLICE_MS = 20_000;

/** How long a single command may run before the wire's own budget is exceeded,
 * used by `index.ts` to log a slow command rather than by the dispatcher to kill
 * one: the session's client timeout is the authority on that, and a host-side
 * kill would race it. */
export function budgetFor(method: string): number | undefined {
	return COMMAND_TIMEOUTS_S[method as Method];
}

export { PROTO_VERSION };
