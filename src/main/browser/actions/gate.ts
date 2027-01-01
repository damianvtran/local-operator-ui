import type { DriveableView } from "../electron-types";
import { BrowserHostError } from "../errors";
import { displayTitleFor, displayUrlFor } from "../internal-pages";
import { permittedScheme, settleNavigation } from "../settle";
import type { BrowserActionContext } from "./context";

/**
 * The per-hop origin gate for an agent-initiated navigation, and the navigation
 * itself. Design: docs/design/ui-browser-tab.md 6.1, 9.2, 12.1 (`Fetch.enable` /
 * `Fetch.requestPaused` / `Fetch.failRequest`, ported from the extension's
 * `withOriginGate`).
 *
 * WHY a per-hop gate and not just a check at command entry: a navigation is not
 * one request. `open https://approved.example` can be redirected — by the site,
 * by an SSO chain, by a link shortener — to an origin the user never approved,
 * and a host that only checks the URL it was handed has delegated the agent's
 * reach to whatever the first response says. Chromium pauses every Document-stage
 * request for us while the gate is installed, so each hop is decided on its own.
 *
 * WHY it is armed only AROUND an agent navigation and disarmed after: the user's
 * own browsing must not be gated by this. The gate is a property of an agent
 * command, not a standing policy on the tab — the extension makes the same choice
 * for the same reason (a human clicking a link needs no approval flow).
 *
 * WHY the gate is scoped to the MAIN frame, and what it cost to learn: CDP's
 * `Document` resource type covers SUBFRAME documents, not only navigation hops.
 * Measured on Electron 44.3.0 / Chromium 152, two loopback origins, the app's own
 * gate shape armed with `patterns: [{ resourceType: "Document" }]` and only A
 * approved:
 *
 *   PAUSED type=Document frameId=<main>      CONTINUE http://127.0.0.1:<A>/top.html
 *   PAUSED type=Document frameId=<subframe>  REFUSE   http://127.0.0.1:<B>/frame.html
 *
 * So for the whole time an agent navigation was in flight, every cross-origin
 * iframe document was failed with `BlockedByClient`: Cloudflare's Turnstile
 * widget (`challenges.cloudflare.com`), SSO frames, embedded logins, payment
 * frames. That is the real cause of "the captcha never passes" — the human's
 * click lands on a widget whose own document was refused before it ever ran, and
 * it also worsened the same pages the approval system exists to make reachable.
 *
 * The security property is unchanged: a MAIN-frame document is still decided hop
 * by hop, including every hop of a redirect chain, because the main frame's own
 * id is what the paused request is compared against.
 *
 * The refusal is the code the session already knows: `origin_not_allowed`. A
 * refused hop fails that request with `BlockedByClient`, which makes the
 * navigation itself fail — so the caller reads a typed refusal naming the origin
 * rather than a page it did not ask for.
 */

export interface OriginGateResult {
	/** Origins refused during the gated operation, in hop order. */
	blocked: string[];
}

/**
 * The main frame's CDP frame id, or null when it cannot be read, plus whether
 * this read enabled the `Page` domain.
 *
 * `Page.getFrameTree` is the only in-band way to learn which frame is the top
 * one, and the id it returns is STABLE across a cross-origin main-frame
 * navigation — measured, because the fix depends on it: the same id
 * (`31E4C824…`) came back before the load, on the top-level document's own
 * paused request, and again on a cross-origin navigation of that frame.
 *
 * WHY `Page.enable` FIRST: `getFrameTree` answers for a target that has a
 * document, and the app's every path calls `cdp.attach` immediately before the
 * gate arms — and `attach` itself loads `about:blank` when a view has never
 * navigated (see `cdp.ts`), so a gate that runs has something to read. The
 * measurement that makes this non-optional: on a target with no document at
 * all, `Page.enable` never answers (90 s, no reply).
 *
 * WHY THE CALLER IS TOLD WHETHER IT ENABLED THE DOMAIN: nothing else consumes
 * `Page` — `log-capture.ts` routes only `Runtime` and `Log` — so leaving it on
 * costs event volume for the rest of an agent tab's life, and the always-attached
 * debugger domain is one of the untested discriminators for the Cloudflare stall
 * (`docs/design/browser-challenges-and-passkeys.md` § 2.2(b)). An experiment that
 * measures "the debugger attachment" has to know whether `Page` was part of it,
 * so the gate disables what it enabled rather than leaving that to inference.
 *
 * A null answer is NOT an error to surface: the caller falls back to deciding
 * every paused Document, which is the stricter rule and the behaviour this gate
 * had before frame discrimination existed.
 */
export interface MainFrameRead {
	mainFrameId: string | null;
	/** True when `Page` may be enabled because of THIS read, and therefore owes a
	 * `Page.disable`. Set as soon as the enable resolves rather than at the end of
	 * the read: `Page.enable` is what turned the domain on, so a `getFrameTree`
	 * that fails afterwards must still report the debt (agent review round 2, R3).
	 * False for a read whose enable never resolved — including one whose reply
	 * never came inside the send's bound, where the domain's state is unknown and
	 * the disable is therefore sent anyway (it is idempotent). */
	pageEnabled: boolean;
}

async function resolveMainFrameId(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
): Promise<MainFrameRead> {
	let pageEnabled = false;
	try {
		await ctx.cdp.send(contents, "Page.enable", {});
		pageEnabled = true;
		const tree = await ctx.cdp.send<{
			frameTree?: { frame?: { id?: unknown } };
		}>(contents, "Page.getFrameTree", {});
		const id = tree?.frameTree?.frame?.id;
		return {
			mainFrameId: typeof id === "string" && id ? id : null,
			pageEnabled,
		};
	} catch {
		return { mainFrameId: null, pageEnabled };
	}
}

/** One command's stake in a tab's gate: its own decision closure, and the hops
 * that closure refused (what turns the command's failure into a typed refusal). */
interface GateHolder {
	requester: string;
	approved: (url: URL) => boolean;
	/** Origins refused for this holder, in hop order. */
	blocked: string[];
	seen: Set<string>;
}

/**
 * Passed by a caller whose gate may OUTLIVE its answer (`click`, `type`,
 * `press`): while the tab's protection window is open and no command holds the
 * gate, that caller's closure goes on deciding hops, and a hop it refuses puts
 * the tab back with `restore`.
 */
export interface GateTail {
	/** Load `url` (the page the refused hop was leaving) back into the tab. */
	restore(url: string): void;
}

interface Tail extends GateHolder {
	restore: (url: string) => void;
	/** One restore per tail: a page that hops again as soon as it is reloaded
	 * must not turn the window into a reload loop. */
	restored: boolean;
}

/**
 * The gate of ONE tab: armed once, shared by every command that wants it while
 * it is armed, disarmed once.
 *
 * WHY ONE LONG-LIVED GATE AND NOT ONE PER COMMAND. A gate per command means a
 * `Fetch.disable` at the end of each and a `Page.enable` → `getFrameTree` →
 * `Fetch.enable` at the start of the next, with nothing armed in between. While
 * commands held the tab for 1200 ms that gap could not be reached. Once `click`
 * answered early it could: review round 1 measured 8-12 ms with no gate between
 * two back-to-back clicks, and 21 of 100 page hops timed into it were fetched
 * from an unapproved origin (M1). So a command arriving at an armed gate JOINS
 * it — an in-memory `holders.add`, no CDP traffic at all — and there is no
 * instant at which `Fetch` is off between the first arm and the last release.
 *
 * WHO DECIDES A PAUSED HOP:
 *   - the commands in flight (`holders`), each by its own closure; every one of
 *     them must admit it. More than one is rare (`open` takes no lane), and on
 *     the per-command gates two subscribers raced to answer the same request,
 *     so "all must admit" is the strict end of what already happened;
 *   - with no command in flight, the `tail` — the closure of the last
 *     `click`/`type`/`press` to leave — for as long as the tab's protection
 *     window is open (`armed-window.ts`), by the clock and not by a timer;
 *   - otherwise nobody: the hop continues. The gate is then on its way down.
 *
 * `session` is the debugger attachment the gate was armed on. `Fetch` state and
 * the subscription die with that attachment (DevTools taking the tab, a
 * re-attach), so a gate whose attachment is gone is discarded rather than
 * joined: joining it would be trusting a `Fetch.enable` nobody holds any more.
 */
interface TabGate {
	mainFrameId: string | null;
	pageEnabled: boolean;
	session: unknown;
	unsubscribe: () => void;
	holders: Set<GateHolder>;
	tail: Tail | null;
	/** Requests whose frame could not be attributed to the main frame, counted so
	 * the log can say the strict fallback actually ran rather than leaving a reader
	 * to infer it. */
	unattributed: number;
	/** Resolves when `Fetch` is enabled; rejects when arming failed. */
	ready: Promise<void>;
	disarming: Promise<void> | null;
	/** Disarmed, or discarded with its attachment: its handler answers nothing. */
	dead: boolean;
}

/** Keyed on the `webContents` object, so a gate cannot outlive its view. */
const gates = new WeakMap<object, TabGate>();

/** The key the gate's release is registered under in the tab's window. */
const GATE_RELEASE = "origin-gate";

type GatedContents = DriveableView["webContents"];

function sessionOf(
	ctx: BrowserActionContext,
	contents: GatedContents,
): unknown {
	// Optional-called: a test's fake pool has one attachment for its whole life.
	return ctx.cdp.attachmentToken?.(contents.id);
}

function tabIdOf(
	ctx: BrowserActionContext,
	contents: GatedContents,
): number | undefined {
	// Optional-called because a test context's registry does not always model it.
	return ctx.registry.byWebContents?.(contents.id)?.tabId;
}

/** The tail, if the tab's window is still open BY THE CLOCK. A window whose
 * timer is late, or whose `Fetch.disable` is still queued behind a slow read,
 * gates nothing: the deadline is exact (review round 1, m2). */
function liveTail(
	ctx: BrowserActionContext,
	contents: GatedContents,
	gate: TabGate,
): Tail | null {
	if (!gate.tail) return null;
	const tabId = tabIdOf(ctx, contents);
	return tabId !== undefined && ctx.windows?.open(tabId) ? gate.tail : null;
}

function onRequestPaused(
	ctx: BrowserActionContext,
	contents: GatedContents,
	gate: TabGate,
	params: Record<string, unknown>,
): void {
	const requestId =
		typeof params.requestId === "string" ? params.requestId : "";
	if (!requestId) return;
	const proceed = (): void => {
		void ctx.cdp
			.send(contents, "Fetch.continueRequest", { requestId })
			.catch(() => {});
	};
	const frameId = typeof params.frameId === "string" ? params.frameId : "";
	/*
	 * A paused document that is NOT the main frame is not a navigation hop: it is
	 * a subframe's own document (a captcha widget, an SSO frame, an embedded
	 * login, an ad), and the agent's approval of the top-level origin says nothing
	 * about it — grounding every page the agent can load on a rule about iframes
	 * is what broke the widget in the first place. The frame ATTRIBUTION is what
	 * decides this, never the URL: a subframe on the approved origin is continued
	 * for the same reason a subframe elsewhere is.
	 *
	 * An EMPTY frame id with a readable frame tree is the unattributed case and
	 * keeps the strict decision, because a request this gate cannot place is not
	 * evidence that it is a subframe; the count below is reported so the fallback
	 * is visible if it ever runs.
	 */
	if (gate.mainFrameId !== null && frameId && frameId !== gate.mainFrameId) {
		proceed();
		return;
	}
	const tail = gate.holders.size === 0 ? liveTail(ctx, contents, gate) : null;
	const deciders: GateHolder[] = tail ? [tail] : [...gate.holders];
	if (deciders.length === 0) {
		proceed();
		return;
	}
	if (gate.mainFrameId !== null && !frameId) gate.unattributed += 1;
	const rawUrl =
		typeof params.request === "object" && params.request !== null
			? (params.request as { url?: unknown }).url
			: undefined;
	let url: URL | null = null;
	try {
		url = rawUrl === undefined ? null : new URL(String(rawUrl));
	} catch {
		url = null;
	}
	// A request whose URL we cannot parse is not a Document we should fetch.
	const permitted = url !== null && permittedScheme(url);
	const refusing = deciders.filter(
		(decider) => !permitted || !decider.approved(url as URL),
	);
	if (refusing.length === 0) {
		proceed();
		return;
	}
	const origin = permitted
		? (url as URL).origin
		: String(rawUrl ?? "unparseable");
	for (const decider of refusing) {
		if (decider.seen.has(origin)) continue;
		decider.seen.add(origin);
		decider.blocked.push(origin);
		ctx.log(
			`[browser] refused a navigation hop for ${decider.requester}: ${origin} is not approved`,
		);
	}
	// The page the hop is leaving, read BEFORE the refusal can replace it.
	const leaving = contents.getURL();
	void ctx.cdp
		.send(contents, "Fetch.failRequest", {
			requestId,
			errorReason: "BlockedByClient",
		})
		.catch(() => {});
	/*
	 * A HOP REFUSED IN THE TAIL IS PUT BACK, as a hop refused inside a command is.
	 * Chromium answers `BlockedByClient` by committing its error page AT the
	 * refused URL. Inside a command the result-side check sees that and reloads
	 * the page the command entered on (`authorizedPerform`); in the tail no
	 * command is left to do it, and without this the person was left looking at
	 * an error page where `main` showed them the page they were on (review round
	 * 1, m1: 16 of 16). It is the same remedy — a plain load of a URL this same
	 * closure admits, which the gate then decides like any other hop — started
	 * in the turn the hop was refused, so the error page is superseded rather
	 * than shown.
	 */
	if (tail && !tail.restored && leaving && leaving !== String(rawUrl)) {
		let back: URL | null = null;
		try {
			back = new URL(leaving);
		} catch {
			back = null;
		}
		if (back && permittedScheme(back) && tail.approved(back)) {
			tail.restored = true;
			tail.restore(leaving);
		}
	}
}

/** Arm a tab's gate from nothing, with `holder` already on it. */
function arm(
	ctx: BrowserActionContext,
	contents: GatedContents,
	holder: GateHolder,
): TabGate {
	const gate: TabGate = {
		mainFrameId: null,
		pageEnabled: false,
		session: undefined,
		unsubscribe: () => undefined,
		holders: new Set([holder]),
		tail: null,
		unattributed: 0,
		ready: Promise.resolve(),
		disarming: null,
		dead: false,
	};
	gates.set(contents, gate);
	gate.ready = (async () => {
		const frameTree = await resolveMainFrameId(ctx, contents);
		gate.mainFrameId = frameTree.mainFrameId;
		gate.pageEnabled = frameTree.pageEnabled;
		if (gate.mainFrameId === null) {
			ctx.log(
				`[browser] could not read the frame tree for ${holder.requester}; this navigation is gated on every Document request, which may refuse cross-origin frames the page needs${
					// The domain's state travels with the fallback because it is not
					// inferable from the failure: an enable that resolved and a read that
					// did not left `Page` armed, an enable that never resolved did not
					// (agent review round 2, R3).
					frameTree.pageEnabled ? " (the Page domain may still be enabled)" : ""
				}`,
			);
		}
		gate.unsubscribe = ctx.cdp.subscribe(contents.id, (method, params) => {
			if (method !== "Fetch.requestPaused" || gate.dead) return;
			onRequestPaused(ctx, contents, gate, params);
		});
		await ctx.cdp.send(contents, "Fetch.enable", {
			patterns: [{ resourceType: "Document", requestStage: "Request" }],
		});
		gate.session = sessionOf(ctx, contents);
	})();
	return gate;
}

/** Disarm: the subscription, `Fetch`, and the `Page` domain the arm enabled. */
function disarm(
	ctx: BrowserActionContext,
	contents: GatedContents,
	gate: TabGate,
): Promise<void> {
	if (gate.disarming) return gate.disarming;
	gate.disarming = (async () => {
		// THE HANDLER STAYS SUBSCRIBED UNTIL `Fetch` IS REALLY OFF. With no tail and
		// no holder it continues every paused hop, so a navigation that pauses
		// while the `Fetch.disable` below is still on its way (it can queue behind
		// a slow command on the same attachment) is let through at once instead
		// of hanging unanswered until the disable lands.
		gate.tail = null;
		if (gate.unattributed > 0) {
			ctx.log(
				`[browser] ${gate.unattributed} paused document request(s) on view ${contents.id} carried no frame id; they were gated as navigation hops`,
			);
		}
		try {
			await ctx.cdp.send(contents, "Fetch.disable", {});
		} catch {
			// A view that closed mid-navigation needs no cleanup, and a failed
			// disable must not replace the operation's own outcome.
		}
		// Only what the arm enabled: `Page` is otherwise left exactly as the gate
		// found it, so nothing else in the host inherits a debugger domain it did not
		// ask for (finding 5).
		gate.dead = true;
		gate.unsubscribe();
		if (gate.pageEnabled) {
			try {
				await ctx.cdp.send(contents, "Page.disable", {});
			} catch {
				// Same rule as above.
			}
		}
		if (gates.get(contents) === gate) gates.delete(contents);
	})();
	return gate.disarming;
}

/** Put `holder` on the tab's gate: join the armed one, or arm one. */
async function acquire(
	ctx: BrowserActionContext,
	contents: GatedContents,
	holder: GateHolder,
): Promise<TabGate> {
	for (;;) {
		const existing = gates.get(contents);
		if (!existing) break;
		if (existing.disarming) {
			// Past its window and on its way down: wait, then arm afresh.
			await existing.disarming;
			continue;
		}
		// On the gate BEFORE anything is awaited, so there is no turn in which the
		// tail has stopped deciding and this command has not started.
		existing.holders.add(holder);
		try {
			await existing.ready;
		} catch {
			// The arm this would have joined failed; its owner discarded it.
			existing.holders.delete(holder);
			continue;
		}
		if (existing.dead || existing.disarming) {
			existing.holders.delete(holder);
			continue;
		}
		if (sessionOf(ctx, contents) !== existing.session) {
			// Its attachment is gone, and `Fetch` with it. Nothing to send: the
			// session that would have received a `Fetch.disable` no longer exists.
			existing.holders.delete(holder);
			existing.dead = true;
			existing.unsubscribe();
			if (gates.get(contents) === existing) gates.delete(contents);
			continue;
		}
		return existing;
	}
	const gate = arm(ctx, contents, holder);
	try {
		await gate.ready;
	} catch (error) {
		gate.holders.delete(holder);
		await disarm(ctx, contents, gate);
		throw error;
	}
	return gate;
}

/**
 * `holder`'s command is over. The gate comes down with it UNLESS the tab's
 * protection window is still open, in which case it stays armed — deciding by
 * the tail — until the window's own end disarms it.
 */
async function release(
	ctx: BrowserActionContext,
	contents: GatedContents,
	gate: TabGate,
	holder: GateHolder,
	tail: GateTail | undefined,
): Promise<void> {
	gate.holders.delete(holder);
	if (gate.dead) return;
	const tabId = tabIdOf(ctx, contents);
	const open = tabId !== undefined && ctx.windows?.open(tabId) === true;
	if (open && tail) {
		// A FRESH tail per command: the closure is the one that was just deciding,
		// and its refusals are no longer any command's to report.
		gate.tail = {
			requester: holder.requester,
			approved: holder.approved,
			blocked: [],
			seen: new Set(),
			restore: tail.restore,
			restored: false,
		};
	}
	if (
		open &&
		gate.tail &&
		ctx.windows?.onEnd(tabId as number, GATE_RELEASE, async () => {
			gate.tail = null;
			// A command still in flight keeps its own gate, as it always did.
			if (gate.holders.size === 0) await disarm(ctx, contents, gate);
		})
	)
		return;
	gate.tail = null;
	if (gate.holders.size === 0) await disarm(ctx, contents, gate);
}

/**
 * Run `operation` with the Document-stage gate armed.
 *
 * `approved` answers whether a URL may proceed. It is the caller's closure over
 * the approval store, the requester and any one-shot grant consumed at command
 * entry, so the gate holds no policy of its own and the "decided once at entry"
 * rule (the extension's round-1 M1) is not accidentally re-litigated per hop.
 *
 * THE GATE CAN OUTLIVE THE OPERATION. `click` and `press` answer as soon as the
 * page has settled, but a page that navigates on a timer after the click must
 * still be decided hop by hop BEFORE the fetch for as long as it always was:
 * 1200 ms from the dispatch. The action opens that window on its tab
 * (`armed-window.ts`), and a caller that passes `tail` leaves this gate armed
 * for the rest of it, whatever other commands come and go.
 */
export async function withOriginGate<T>(
	ctx: BrowserActionContext,
	view: DriveableView,
	requester: string,
	approved: (url: URL) => boolean,
	operation: () => Promise<T>,
	tail?: GateTail,
	// Optional out-array observing this holder's refused origins. `navigateView`
	// passes one so an `open`/`goto` never reports success over a hop its gate
	// refused, while `click`/`press` keep `withOriginGate`'s error-only relabelling.
	blockedHops?: string[],
): Promise<T> {
	const contents = view.webContents;
	const holder: GateHolder = {
		requester,
		approved,
		blocked: blockedHops ?? [],
		seen: new Set(),
	};
	const gate = await acquire(ctx, contents, holder);
	try {
		return await operation();
	} catch (error) {
		// A hop we refused explains the failure better than the navigation error it
		// caused, so it wins the response the caller reads.
		if (holder.blocked.length) {
			throw new BrowserHostError(
				"origin_not_allowed",
				`the user has not approved ${holder.blocked[0]} for agent access`,
				{ origin: holder.blocked[0], blocked: holder.blocked.slice() },
			);
		}
		throw error;
	} finally {
		await release(ctx, contents, gate, holder, tail);
	}
}

/**
 * Navigate a view and wait for the page that actually arrives.
 *
 * `loadURL` starts the navigation; the settle reports where it ended up, so a
 * redirect, a login wall or a consent interstitial shows in the result rather
 * than hiding behind what the agent asked for. The settle is armed BEFORE the
 * load, because a navigation can finish before `loadURL`'s promise resolves and
 * a listener attached afterwards would wait forever.
 *
 * THE SETTLE OWNS THE OUTCOME, and the load's promise is deliberately NOT given
 * a ceiling of its own. Awaiting `loadURL` first (inside a 35 s deadline, 5 s
 * more than the 30 s budget both sides publish) is what made the typed
 * `nav_timeout` unreachable: Electron's `loadURL` promise resolves when the
 * frame stops being busy and NEVER resolves for a server that accepts the
 * connection and then answers nothing, so on exactly the hung-page input the
 * deadline always won and the model read a generic
 * `internal` + `data.stalled` with no remedy (QA round 1, Q1). With the settle
 * as the authority, a hung page ends at its own `timeoutMs` — which is
 * `COMMAND_TIMEOUTS_S.goto`, the number the session client already budgets for
 * plus its own 5 s slack — with the typed code `settle.ts` and the design's
 * failure table both promise.
 */
export async function navigateView(
	ctx: BrowserActionContext,
	view: DriveableView,
	url: URL,
	requester: string,
	approved: (candidate: URL) => boolean,
	timeoutMs = 30_000,
	onDispatch?: () => void,
): Promise<{ url: string; title: string }> {
	// The ONE agent navigation choke point (`open` on a handed-over tab and
	// `goto` both come through here). A live passkey request is a
	// document-scoped promise in the document this would replace, so replacing it
	// is the interfering action: refused, typed, and only for the tab that hosts
	// the request. Read-and-input actions never reach this check.
	ctx.registry.assertNoConflictingAuthRequest(view.webContents.id, "navigate");
	const contents = view.webContents;
	const refusedHops: string[] = [];
	return withOriginGate(
		ctx,
		view,
		requester,
		approved,
		async () => {
			// AGAIN, immediately before the load (review B7): `withOriginGate` awaits
			// its gate setup, and a ceremony admitted in that window would otherwise
			// be replaced by the `loadURL` below. Nothing is awaited between this
			// check and the load, so the check and the act are one turn.
			ctx.registry.assertNoConflictingAuthRequest(contents.id, "navigate");
			// The agent, not the person, chose what this tab shows next: a click
			// into the old page is no engagement of the new one (review R11), so a
			// provider prompt on the agent's next login page needs a fresh press.
			ctx.registry.agentNavigating(contents.id);
			// Armed BEFORE dispatch, with `loadURL` started inside `settleNavigation`
			// after its listeners attach: a page's own redirect supersedes `loadURL`
			// with `ERR_ABORTED (-3)` while the successor page is still loading, and
			// treating that rejection as fatal is what used to close a tab that had
			// already reached its sign-in challenge. True net failures, stops with
			// no successor, `preventDefault` denials and timeouts still reject.
			onDispatch?.();
			await settleNavigation(
				contents,
				() => contents.loadURL(url.href),
				timeoutMs,
			);
			// A hop THIS navigation's gate refused must not be reported as a landed
			// page even when Chromium's error page or a later hop resolved the wait.
			if (refusedHops.length) {
				throw new BrowserHostError(
					"origin_not_allowed",
					`the user has not approved ${refusedHops[0]} for agent access`,
					{ origin: refusedHops[0], blocked: refusedHops.slice() },
				);
			}
			return { url: contents.getURL(), title: contents.getTitle() };
		},
		undefined,
		refusedHops,
	);
}

/** The page the view is showing right now. Always reported from the view, never
 * from what was requested: a redirect, an interstitial or a login wall must show
 * up in the result (the tool's `_page_line` rule). */
export function pageOf(view: DriveableView): { url: string; title: string } {
	return {
		// QA Q5: never the raw document URL — an internal page's carries main's nonce.
		url: displayUrlFor(view.webContents),
		title: displayTitleFor(view.webContents),
	};
}
