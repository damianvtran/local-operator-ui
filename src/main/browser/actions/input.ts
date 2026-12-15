import {
	FILE_CHOOSER_INTERCEPT_HOLD_MS,
	type FileChooserInterceptLease,
} from "../cdp";
import type { DriveableView } from "../electron-types";
import { BrowserHostError } from "../errors";
import { sleep } from "../policy/adapter";
import type { TabRecord } from "../registry";
import {
	locatorSuggestions,
	parseLocator,
	resolveLocator,
} from "../vendor/driver/ax-locator";
import {
	type LoadEnd,
	SETTLE_CAP_MS,
	type SettleOutcome,
	describeSettle,
	watchAction,
} from "./action-settle";
import {
	assertFocusedFrameNotAuthPrompt,
	assertKeyNotIntoAuthPrompt,
	assertPointOutsideAuthPrompt,
} from "./auth-prompt-input";
import {
	armHostClipboardWrite,
	clearHostClipboardArm,
	limitHostClipboardArm,
} from "./clipboard-shim";
import { type BrowserActionContext, numberParam, stringParam } from "./context";
import {
	CONTENTEDITABLE_SELECTOR,
	EDITABLE_SELECTOR,
	FRAME_HOP,
	type FrameScope,
	MAX_FRAMES_SEARCHED,
	assertFrameNotDenied,
	candidatePath,
	childRoot,
	editableInFrame,
	enterFrame,
	isFrameDetached,
	isNotAFrame,
	parseFrameHops,
	resolveHops,
	searchFrames,
	sendIn,
} from "./frames";
import { pageOf } from "./gate";
import { hitAt } from "./geometry";
import { nodeIdForSelector, readAccessibilityTree } from "./page";
import { approach } from "./presence-steps";
import { describeRefusedKey, parsePressChord } from "./press-chord";

/**
 * The interaction actions: `click`, `type`, and trusted `press`.
 * Design: docs/design/ui-browser-tab.md 4 (`click`, `type` rows), 6.4.
 *
 * THE CONSTRAINT THAT SHAPES EVERY LINE HERE: an agent tab is intentionally NOT
 * the active tab, and the extension's real-Chrome testing showed that Chromium
 * drops synthetic compositor input on a view that is not visible (the press never
 * reached the page, no handler fired). So `click` is dispatched ON THE RESOLVED
 * NODE through our own debugger session: a full pointer/mouse event sequence at the
 * element, which fires handlers and default actions (link navigation, form
 * submit) without the tab ever becoming visible, and therefore without touching
 * the operator's focus. That path is shipped and is kept.
 *
 * WHAT WAS MEASURED ON THIS APP (scripts/browser-hover-press-proof.mjs --ladder,
 * under `headless` and `inactive`): the premise does not hold for THESE views.
 * They are detached from the window (`view-presentation.ts`) yet sized and
 * composited, and report `visibilityState: "visible"`; a real
 * `Input.dispatchMouseEvent` mouseMoved and `Input.dispatchKeyEvent` reach the
 * page, with focus emulation on (`cdp.ts` now acquires it transiently via
 * `withFocusEmulation` instead of leaving it enabled at attach) and off alike.
 * So `hover` and `press` use the real input, which `:hover` and Chromium's native
 * key defaults require, and neither activates the window or the tab. Delivery on a
 * different Electron/Chromium build is a claim to re-measure with that ladder, and
 * a failure must never be "fixed" by activating the operator's window.
 *
 * `press` deliberately has no DOM-event fallback: keyboard focus traversal and
 * activation must be Chromium defaults, not an imitation scripted in the page.
 *
 * `type` is the one action where the design and the extension differ, and this
 * file follows the design while keeping the extension's fallback:
 * - primary: focus the node, select its existing content (the cmux
 *   fill-vs-type lesson: replace, don't append), then `Input.insertText`, then
 *   READ THE VALUE BACK and compare;
 * - fallback: if the read-back does not contain what was inserted — a
 *   framework-controlled field that ignores `insertText`, a masked input, a
 *   rich editor — set the value through the node's own prototype value setter and
 *   dispatch `input`/`change`, which is the mechanism the extension proved on
 *   these very fields — then READ THE VALUE BACK AGAIN, in a separate command.
 *   The setter function's own return is the write's echo (`this.value` read in
 *   the same breath as the assignment), and a framework-controlled field can take
 *   a setter write and revert it on the very next tick; so the fallback is only
 *   reported as landed when the page, asked afresh, holds the text. A field that
 *   does not keep it is refused, never reported typed. "Holds the text" is
 *   `holdsTypedText` below, shared by both read-backs. The afresh read waits a
 *   short, fixed window first (`SETTLE_BEFORE_REREAD_MS`); a revert later than
 *   that window cannot be seen by any read-back taken at `type` time.
 * The result reports which path landed, so "why is this field sometimes empty"
 * has an answer instead of a guess.
 */

/** Fixed, non-interpolated DOM activation for background tabs. Synthetic mouse
 * dispatch has no native mousedown focus default, so emulate that default BEFORE
 * click handlers run; a trailing focus would undo an application's destination.
 * This is not trusted compositor input or a full pointer compatibility emulator. */
export const CLICK_FUNCTION = `function () {
  const r = this.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
  const doc = this.ownerDocument;
  const root = this.getRootNode();
  const roots = root === doc ? [doc] : [doc, root];
  let focusChanged = false, cancelled = false;
  // Comparing only final activeElement misses intentional blur or focus-away-
  // and-back. Observe the target's own tree as well as its document (shadow
  // retargeting), never a cross-origin parent document. Listeners live only for
  // this synchronous down phase and are removed even if a handler detaches us.
  const changed = () => { focusChanged = true; };
  const release = () => {
    for (const tree of roots) {
      tree.removeEventListener('focusin', changed, true);
      tree.removeEventListener('focusout', changed, true);
    }
  };
  for (const tree of roots) {
    tree.addEventListener('focusin', changed, true);
    tree.addEventListener('focusout', changed, true);
  }
  try {
    for (const type of ['pointerover','pointerenter','pointerdown','mousedown','pointerup','mouseup','click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      const accepted = this.dispatchEvent(new Ctor(type, opts));
      if ((type === 'pointerdown' || type === 'mousedown') && !accepted) cancelled = true;
      if (type === 'mousedown') {
        release();
        // Native focus respects disabled/nonfocusable targets. Also retain the
        // inert ancestor boundary across shadow hosts; never force tabindex or
        // remove a disabled/inert attribute to make a click appear successful.
        let inert = false;
        for (let node = this; node; node = node.parentElement || node.getRootNode().host) {
          if (node.hasAttribute('inert')) { inert = true; break; }
        }
        const focusFn = this.focus;
        // Element focus inside the page is NOT window activation. Keep the local
        // binding required by the window-focus guard, without widening that guard.
        // The resolver already scrolled the target; do not undo handler scrolling.
        if (!cancelled && !focusChanged && !inert && this.isConnected && typeof focusFn === 'function') {
          focusFn.call(this, { preventScroll: true });
        }
      }
    }
  } finally {
    release();
  }
}`;

/** True only for the editing HOST the agent may type at, not an interactive or
 * void descendant that merely inherits `isContentEditable` from one: without
 * the host requirement, typing at a button or link inside a contenteditable
 * rewrote that descendant's textContent and fired `input` before refusing. */
const CONTENTEDITABLE_CHECK = `(this.isContentEditable === true &&
    typeof this.matches === 'function' && this.matches(${JSON.stringify(CONTENTEDITABLE_SELECTOR)}))`;

/** Share the frame descent's field policy, but use the DOM's computed
 * contenteditable state (an attribute alone may be overridden or inherited),
 * narrowed to an editing host as CONTENTEDITABLE_CHECK explains.
 * Rechecked by the setter: page handlers may change editability after focus. */
const EDITABLE_CHECK = `${CONTENTEDITABLE_CHECK} ||
    (typeof this.matches === 'function' && this.matches('input, textarea') && this.matches(${JSON.stringify(EDITABLE_SELECTOR)}))`;

/** The focus+select used before `Input.insertText`, for the same reason as the
 * comment above. */
const FOCUS_AND_SELECT_FUNCTION = `function () {
  if (!(${EDITABLE_CHECK})) return 'not_editable';
  const focusFn = this.focus;
  if (typeof focusFn === 'function') focusFn.call(this);
  // The node's own root covers both frame documents and shadow trees. Never
  // send targetless text when focus stayed elsewhere or a handler redirected it.
  if (this.getRootNode().activeElement !== this) return 'not_focused';
  if (typeof this.select === 'function') {
    this.select();
  } else if (${CONTENTEDITABLE_CHECK} && typeof this.ownerDocument.execCommand === 'function') {
    this.ownerDocument.execCommand('selectAll');
  }
  return this.getRootNode().activeElement === this ? 'ready' : 'not_focused';
}`;

/** Set the value through the prototype's own setter, then announce it. This is
 * the mechanism a framework-controlled field actually listens for.
 *
 * Returns `null` — and writes NOTHING — when the node is not an editable text
 * target: an `<iframe>`, a `<div>`, a button, or an interactive descendant of
 * a contenteditable host (the editing host itself is the only contenteditable
 * target). The old `else this.value = text` planted an expando on such a node and
 * then read that same expando back as "the value", so `type` aimed at a
 * cross-origin payment frame reported success while nothing was typed. The
 * chain is walked rather than only the immediate prototype so a custom element
 * extending `HTMLInputElement` still finds the inherited setter. */
const SET_VALUE_FUNCTION = `function (text) {
  if (!(${EDITABLE_CHECK})) return null;
  if (${CONTENTEDITABLE_CHECK}) {
    const focusFn = this.focus;
    if (typeof focusFn === 'function') focusFn.call(this);
    if (!(${EDITABLE_CHECK})) return null;
    this.textContent = text;
    this.dispatchEvent(new Event('input', { bubbles: true }));
    return this.textContent;
  }
  let setter = null;
  for (let proto = Object.getPrototypeOf(this); proto && !setter; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') setter = descriptor.set;
  }
  if (!setter) return null;
  const focusFn = this.focus;
  if (typeof focusFn === 'function') focusFn.call(this);
  if (!(${EDITABLE_CHECK})) return null;
  setter.call(this, text);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return this.value;
}`;

/** Read the node's current textual value, whatever kind of control it is. */
const READ_VALUE_FUNCTION = `function () {
  if ('value' in this && this.value !== undefined) return String(this.value);
  if (this.isContentEditable) return String(this.textContent || '');
  return String(this.textContent || '');
}`;

/** A snapshot ref: `e` followed by its sequence number. Hoisted to module scope
 * because the linter's top-level-regex rule is right here: this one is tested on
 * every click and every type. */
const SNAPSHOT_REF = /^e\d+$/;

export interface ResolvedNode {
	nodeId: number;
	objectId: string;
	/** How the target was named, when the caller should be told what the host
	 * actually resolved (locators only: a ref and a CSS selector already name
	 * the element to the caller, and their result copy is pinned). */
	resolvedBy?: "locator";
	role?: string;
	name?: string;
	matched?: number;
	/** The child session the node lives in; absent for the page's own session
	 * (which includes a same-site frame's in-process document). */
	sessionId?: string;
	/** Set when the node is inside ANY frame, in or out of process. */
	frame?: FrameScope;
}

/** How a resolution may touch the page beyond naming the node. */
export interface ResolveOptions {
	/**
	 * Scroll the node (and the frame chain holding it) into view before resolving.
	 * Default `true`: `click` and `type` act on what is on screen, so they need the
	 * element brought into the viewport.
	 *
	 * `upload` passes `false`. `DOM.scrollIntoViewIfNeeded` is a LAYOUT step, and
	 * Chromium refuses it for a node with no layout object — answering `Node does not
	 * have a layout object`, which surfaces as `internal` — and a file input hidden
	 * with `display:none` (the React/Slack/GitHub pattern: a button calls
	 * `input.click()`) has exactly none. `DOM.setFileInputFiles` needs only the node,
	 * never its geometry, so the upload path must not depend on layout at all. Every
	 * other part of the resolution — the epoch rule, locator and ref lookup, frame
	 * hops, denial checks and `element_not_found` diagnostics — is unchanged.
	 */
	scroll?: boolean;
}

/** Results carry the frame's origin whenever the target is not in the top
 * document: approval is per top-level origin, so the agent and the transcript
 * must see when the text went to a third-party frame (ARCH-1, consent). */
function resolvedFields(node: ResolvedNode): Record<string, unknown> {
	return node.resolvedBy === "locator"
		? {
				resolved: {
					by: "locator",
					role: node.role ?? "",
					name: node.name ?? "",
					matched: node.matched ?? 1,
				},
			}
		: {};
}

function frameFields(node: ResolvedNode): Record<string, unknown> {
	return node.frame ? { frame_origin: node.frame.origin ?? "" } : {};
}

/**
 * Resolve a `ref` (from a snapshot) or a CSS `selector` to a live node.
 *
 * The REF path is where the epoch rule bites: a ref whose epoch is not the tab's
 * current one names a node in a document that no longer exists, and the honest
 * answer is `element_not_found` — never "click whatever is there now". The
 * `DOM.getDocument` call on the ref path is not decoration: Chromium rejects
 * `DOM.pushNodesByBackendIdsToFrontend` with "Document needs to be requested
 * first" on a session that has not asked for the document, and the selector path
 * below only gets it for free because it queries the document itself.
 *
 * FRAMES (ARCH-1): a ref with a `frameId` routes to that frame's session; a
 * selector with `>>>` hops frames explicitly; a selector the top document misses
 * is searched for in frames and taken only on a UNIQUE match. A selector the top
 * document matches takes exactly the path it always took — the same commands, on
 * the same session, in the same order — so no working call changes behaviour.
 *
 * EXPORTED, because `upload` needs the same ref/selector resolution and a second
 * implementation of the epoch rule is exactly how one of them stops enforcing it.
 * `download` reaches a click through `click` below for the same reason.
 */
export async function resolveNode(
	ctx: BrowserActionContext,
	record: TabRecord,
	target: string,
	options: ResolveOptions = {},
): Promise<ResolvedNode> {
	const scroll = options.scroll !== false;
	const view = record.view;
	const contents = view.webContents;

	const ref = SNAPSHOT_REF.test(target) ? record.refs[target] : undefined;
	if (ref) {
		if (ref.epoch !== record.epoch) {
			throw new BrowserHostError(
				"element_not_found",
				"the page navigated since that snapshot; take a new snapshot and retry",
			);
		}
		if (ref.frameId) return resolveFrameRef(ctx, contents, target, ref, scroll);
		await ctx.cdp.send(contents, "DOM.getDocument", { depth: 0 });
		const pushed = await ctx.cdp.send<{ nodeIds?: number[] }>(
			contents,
			"DOM.pushNodesByBackendIdsToFrontend",
			{ backendNodeIds: [ref.backendNodeId] },
		);
		const pushedId = pushed?.nodeIds?.[0];
		if (pushedId === undefined) {
			throw new BrowserHostError("element_not_found", "snapshot ref is stale");
		}
		return finishTop(ctx, contents, target, scroll, pushedId, ref.frameOrigin);
	}

	// Accessibility locators are resolved BEFORE the CSS path: `role=`,
	// `label=` and `text=` are not valid CSS, so parsing first cannot shadow a
	// selector, and the framework-generated-id case never reaches
	// `DOM.querySelector` at all.
	//
	// TOP DOCUMENT ONLY, and that is a MEASURED property rather than a promise
	// (agent review round 1, R1-1). `Accessibility.getFullAXTree` on the page's
	// session returns the ROOT frame's tree: driven against the built app on
	// 2026-10-23 over `iframe#pay-frame` (same site, port 8766) holding a button
	// named "Pay now", `click text="Pay now"` answered `element_not_found` while
	// `snapshot` showed the frame's contents through its own sessions. So a
	// locator cannot land in a frame, cannot bypass `assertFrameNotDenied`, and
	// cannot mis-report `frame_origin`. A caller that needs a frame keeps the
	// explicit `>>>` hop syntax, which the CSS path below serves.
	const locator = parseLocator(target);
	if (locator) {
		const nodes = await readAccessibilityTree(ctx, contents);
		const hit = resolveLocator(nodes, locator);
		if (!hit) {
			// The measured loop: nine CSS guesses, each a whole tool call, each
			// answering only "element not found". Candidates turn one wrong guess
			// into one correction.
			throw new BrowserHostError(
				"element_not_found",
				`no element matches ${target}`,
				{ candidates: locatorSuggestions(nodes, target), matched: 0 },
			);
		}
		await ctx.cdp.send(contents, "DOM.getDocument", { depth: 0 });
		const pushed = await ctx.cdp.send<{ nodeIds?: number[] }>(
			contents,
			"DOM.pushNodesByBackendIdsToFrontend",
			{ backendNodeIds: [hit.backendNodeId] },
		);
		const nodeId = pushed?.nodeIds?.[0];
		if (nodeId === undefined) {
			throw new BrowserHostError(
				"element_not_found",
				`${target} is no longer in the document`,
			);
		}
		const resolved = await finishTop(ctx, contents, target, scroll, nodeId);
		return {
			...resolved,
			resolvedBy: "locator",
			role: hit.role,
			name: hit.name,
			matched: hit.matched,
		};
	}

	const hops = parseFrameHops(target);
	if (hops) {
		const hit = await resolveHops(ctx, contents, hops);
		return finishInFrame(ctx, contents, target, scroll, hit.scope, hit.nodeId);
	}

	let nodeId: number;
	try {
		nodeId = await nodeIdForSelector(ctx, view, target);
	} catch (error) {
		if (!(error instanceof BrowserHostError) || !TOP_MISS.test(error.message)) {
			throw error;
		}
		const { matches, walk } = await searchFrames(ctx, contents, target);
		if (matches.length === 0) {
			if (!walk.truncated && walk.skipped === 0 && walk.denied === 0)
				throw error;
			throw new BrowserHostError(
				"element_not_found",
				`selector ${target} matched nothing in the page itself or the frames searched (${walkNote(walk)}); address the frame explicitly as <iframe-selector> ${FRAME_HOP} <selector>`,
			);
		}
		// One hit is only UNIQUE if every frame was looked at: under the cap, or with
		// a frame that could not be entered, it is a guess (review round 1, m2).
		if (matches.length === 1 && (walk.truncated || walk.skipped > 0)) {
			const candidate = candidatePath(matches[0].scope, target);
			throw new BrowserHostError(
				"element_not_found",
				`selector ${target} matched nothing in the page itself and one element in the frames searched, but not every frame was searched (${walkNote(walk)}), so nothing was done; if this is the one, name it: ${candidate}`,
				{ candidates: [candidate] },
			);
		}
		if (matches.length > 1) {
			const candidates = matches.map((match) =>
				candidatePath(match.scope, target),
			);
			throw new BrowserHostError(
				"element_not_found",
				`selector ${target} matched nothing in the page itself and ${matches.length} elements inside its frames, so nothing was done; name one: ${candidates.join(", ")}`,
				{ candidates },
			);
		}
		return finishInFrame(
			ctx,
			contents,
			target,
			scroll,
			matches[0].scope,
			matches[0].nodeId,
		);
	}
	return finishTop(ctx, contents, target, scroll, nodeId);
}

/** Why a frame search was not exhaustive, in the refusal's words. */
function walkNote(walk: {
	truncated: boolean;
	skipped: number;
	denied: number;
}): string {
	const notes: string[] = [];
	if (walk.truncated) notes.push(`stopped at ${MAX_FRAMES_SEARCHED} frames`);
	if (walk.skipped > 0)
		notes.push(`${walk.skipped} frame(s) could not be entered`);
	if (walk.denied > 0)
		notes.push(
			`${walk.denied} frame(s) from an origin the user denied were not searched`,
		);
	return notes.join("; ") || "every frame searched";
}

/** `nodeIdForSelector`'s miss, which is the one refusal a frame search may turn
 * into a hit. Module scope: the linter's top-level-regex rule. */
const TOP_MISS = /^selector .* matched nothing$/s;

/** The page-session tail of a resolution: exactly the two commands it always
 * sent. `frameOrigin` is set only for a ref into a same-process frame. */
async function finishTop(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	target: string,
	scroll: boolean,
	nodeId: number,
	frameOrigin?: string,
): Promise<ResolvedNode> {
	if (frameOrigin !== undefined)
		assertFrameNotDenied(ctx, { origin: frameOrigin });
	// Skipped for `upload` (see `ResolveOptions.scroll`): the scroll is the one
	// layout-dependent command on this path, and it throws for a `display:none` node.
	if (scroll) {
		await ctx.cdp.send(contents, "DOM.scrollIntoViewIfNeeded", { nodeId });
	}
	const resolved = await ctx.cdp.send<{ object?: { objectId?: string } }>(
		contents,
		"DOM.resolveNode",
		{ nodeId },
	);
	const objectId = resolved?.object?.objectId;
	if (!objectId) {
		throw new BrowserHostError(
			"element_not_found",
			`could not resolve ${target}`,
		);
	}
	if (frameOrigin === undefined) return { nodeId, objectId };
	return {
		nodeId,
		objectId,
		frame: { rootNodeId: 0, origin: frameOrigin, hops: [], path: [] },
	};
}

/** The frame tail: bring the frame chain into view in each parent's session,
 * then the node in its own, and resolve it there. */
async function finishInFrame(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	target: string,
	scroll: boolean,
	scope: FrameScope,
	nodeId: number,
): Promise<ResolvedNode> {
	// Before ANY command in the frame: a denied origin is neither scrolled, resolved
	// nor touched (review round 1, M1).
	assertFrameNotDenied(ctx, scope);
	if (scroll) {
		for (const hop of scope.hops) {
			await sendIn(ctx, contents, hop.sessionId, "DOM.scrollIntoViewIfNeeded", {
				nodeId: hop.nodeId,
			}).catch(() => undefined);
		}
		await sendIn(ctx, contents, scope.sessionId, "DOM.scrollIntoViewIfNeeded", {
			nodeId,
		}).catch(() => undefined);
	}
	const resolved = await sendIn<{ object?: { objectId?: string } }>(
		ctx,
		contents,
		scope.sessionId,
		"DOM.resolveNode",
		{ nodeId },
	);
	const objectId = resolved?.object?.objectId;
	if (!objectId) {
		throw new BrowserHostError(
			"element_not_found",
			`could not resolve ${target}`,
		);
	}
	return { nodeId, objectId, sessionId: scope.sessionId, frame: scope };
}

/** A ref from a frame's own AX tree: its backend id is only meaningful in that
 * frame's session, so it is pushed there. A frame that has gone since the
 * snapshot is the same stale-ref answer as a node that has. */
async function resolveFrameRef(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	target: string,
	ref: TabRecord["refs"][string],
	scroll: boolean,
): Promise<ResolvedNode> {
	// Refused before attaching when the snapshot already named a denied origin;
	// checked again below against the document actually there now.
	assertFrameNotDenied(ctx, { origin: ref.frameOrigin });
	let rooted: Awaited<ReturnType<typeof childRoot>>;
	try {
		rooted = await childRoot(ctx, contents, String(ref.frameId));
	} catch (error) {
		if (isFrameDetached(error)) {
			throw new BrowserHostError("element_not_found", "snapshot ref is stale");
		}
		throw error;
	}
	// The LIVE document's origin, not only the snapshot's: the frame may have
	// navigated to a denied origin since the ref was taken.
	assertFrameNotDenied(ctx, { origin: rooted.origin });
	// Bring the frame's <iframe> element into view in the page first, as the
	// selector paths do through their hops (review round 1, n1; ARCH-1 §7). Best
	// effort: the owner of a frame nested in another out-of-process frame lives in
	// THAT frame's session, where the page session's lookup fails harmlessly.
	if (scroll) {
		await ctx.cdp
			.send<{ backendNodeId?: number }>(contents, "DOM.getFrameOwner", {
				frameId: ref.frameId,
			})
			.then((owner) =>
				owner?.backendNodeId
					? ctx.cdp.send(contents, "DOM.scrollIntoViewIfNeeded", {
							backendNodeId: owner.backendNodeId,
						})
					: undefined,
			)
			.catch(() => undefined);
	}
	const pushed = await ctx.cdp.send<{ nodeIds?: number[] }>(
		contents,
		"DOM.pushNodesByBackendIdsToFrontend",
		{ backendNodeIds: [ref.backendNodeId] },
		{ sessionId: rooted.sessionId },
	);
	const nodeId = pushed?.nodeIds?.[0];
	if (!nodeId) {
		throw new BrowserHostError("element_not_found", "snapshot ref is stale");
	}
	return finishInFrame(
		ctx,
		contents,
		target,
		scroll,
		{
			sessionId: rooted.sessionId,
			frameTargetId: ref.frameId,
			frameId: ref.frameId,
			rootNodeId: rooted.rootNodeId,
			origin: ref.frameOrigin ?? rooted.origin,
			hops: [],
			path: [],
		},
		nodeId,
	);
}

function targetOf(params: Record<string, unknown>): string {
	const ref = stringParam(params, "ref");
	const selector = stringParam(params, "selector");
	const target = ref || selector;
	if (!target) {
		throw new BrowserHostError(
			"element_not_found",
			"a selector or a snapshot ref is required",
		);
	}
	return target;
}

export async function click(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;
	const before = pageOf(record.view).url;
	const node = await resolveNode(ctx, record, targetOf(params));
	// Show where the click is going, then make sure no person is mid-gesture.
	// Before the listener and the clipboard arm below, so a refusal here leaves
	// nothing to undo.
	await approach(ctx, record, params, node);

	// A click is page-initiated and asynchronous, so the navigation it may start
	// is watched for rather than assumed. Armed BEFORE the dispatch: a synchronous
	// `pushState` and the click's own fetch are seen before the dispatch call even
	// returns (`action-settle.ts` carries the measurement and the rules).
	const settling = watchAction(contents);
	let outcome: SettleOutcome | null = null;
	let load: LoadEnd = "none";
	let committed = false;
	let dispatched = false;
	/*
	 * ARM THE PAGE'S CLIPBOARD WRITE FOR THIS CLICK, before the dispatch.
	 *
	 * Passing `userGesture: true` on the main-frame CDP dispatch supplies native
	 * transient user activation so Copy buttons trigger Chromium's
	 * `clipboard-sanitized-write` request without any main-world JS shim. The
	 * host-side single-use arm lives in main memory (`actions/clipboard-shim.ts`,
	 * monotonic `performance.now()` clock), so there is nothing in the page to
	 * read, freeze or forge; it is single-use and capped at the click's settle
	 * window (1200 ms) right after dispatch, or cleared at once if dispatch fails.
	 */
	// Main frame only: `profile.ts` admits `clipboard-sanitized-write` only for
	// `isMainFrame`, and a child frame (in-process or OOPIF) must never borrow
	// an agent click's clipboard arm or `userGesture: true` activation.
	const armableTarget =
		node.sessionId === undefined && node.frame === undefined;
	if (armableTarget) armHostClipboardWrite(contents.id);
	const runWithFocus = <T>(fn: () => Promise<T>): Promise<T> =>
		ctx.cdp.withFocusEmulation
			? ctx.cdp.withFocusEmulation(contents, fn, {
					sessionId: node.sessionId,
					skipIfFocused: true,
				})
			: fn();
	try {
		outcome = await runWithFocus(async () => {
			// Passing `userGesture: true` on main-frame clicks lets Chromium grant
			// transient user activation so Copy buttons trigger
			// `clipboard-sanitized-write` natively. Acquire file-chooser interception
			// BEFORE dispatch and fail closed (`userGesture: false`) if interception
			// cannot be enabled; child frames never receive `userGesture: true`.
			const fileChooserIntercept: FileChooserInterceptLease = armableTarget
				? ctx.cdp.acquireFileChooserIntercept
					? await ctx.cdp.acquireFileChooserIntercept(contents)
					: await fallbackAcquireFileChooserIntercept(ctx, contents)
				: { ok: false, release: () => undefined };
			const grantUserGesture = armableTarget && fileChooserIntercept.ok;
			try {
				// In a frame the click runs in the frame's own session: the function reads
				// `getBoundingClientRect` and dispatches in-page, so its coordinates are
				// already frame-local and need no translation (ARCH-1).
				ctx.presence?.burst(record);
				ctx.presence?.markActuation(record, params);
				await sendIn(ctx, contents, node.sessionId, "Runtime.callFunctionOn", {
					objectId: node.objectId,
					functionDeclaration: CLICK_FUNCTION,
					userGesture: grantUserGesture,
					returnByValue: true,
				});
				dispatched = true;
				// THE PROTECTION WINDOW OPENS HERE, at the dispatch, and is a fact about
				// the tab from now on (`armed-window.ts`): the per-hop gate around this
				// command stays armed until 1200 ms from this instant whatever is sent
				// next and whether or not this click goes on to succeed, and the
				// clipboard arm expires at the same instant by the host's own clock.
				// 1200 ms is how long both were held when the click slept that long.
				ctx.windows?.extend(record.tabId, SETTLE_CAP_MS);
				if (armableTarget) {
					limitHostClipboardArm(contents.id, SETTLE_CAP_MS);
					// Dropped early by what ends the window early (Take over, the tab
					// closing); at the deadline it has already expired.
					ctx.windows?.onEnd(record.tabId, "clipboard-arm", () =>
						clearHostClipboardArm(contents.id),
					);
				}
				// The answer, unlike the window, waits only until the page has reacted
				// and gone still, or started to leave. The pointer's click burst is not
				// tied to it either — it is timed in the page (`presence.ts`).
				return await settling.wait();
			} finally {
				// Keep file-chooser interception armed across Chromium's 5 s transient
				// user activation lifetime after a `userGesture: true` dispatch so a
				// deferred `setTimeout(() => fileInput.click(), ...)` cannot pop an OS
				// dialog. Disarm immediately when dispatch never ran.
				fileChooserIntercept.release(
					dispatched && grantUserGesture ? FILE_CHOOSER_INTERCEPT_HOLD_MS : 0,
				);
			}
		});
		// Let a started navigation finish loading so the reported url/title
		// describe the page that actually arrived rather than the one being left.
		if (outcome.reason === "navigation") load = await settling.loaded(10_000);
		committed = settling.committed();
	} finally {
		// A click that never reached the page justified nothing: cleared now.
		if (armableTarget && !dispatched) clearHostClipboardArm(contents.id);
		settling.dispose();
	}
	ctx.log(describeSettle("click", record.tabId, outcome, load));
	ctx.registry.touch(record);
	const after = pageOf(record.view);
	return {
		// The tab LEFT (a commit, or a URL that moved), or is still leaving at
		// the load ceiling. A navigation that started and ended without a
		// commit — a 204, a download — took the tab nowhere (review M2).
		navigated: committed || load === "timeout" || after.url !== before,
		...frameFields(node),
		...resolvedFields(node),
		...after,
	};
}

/** Fallback for bare mock `CdpPool` test doubles that do not implement
 * `acquireFileChooserIntercept`. Still fails closed and disarms on error. */
async function fallbackAcquireFileChooserIntercept(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
): Promise<FileChooserInterceptLease> {
	try {
		await ctx.cdp.send(contents, "Page.setInterceptFileChooserDialog", {
			enabled: true,
			cancel: true,
		});
	} catch {
		void ctx.cdp
			.send(contents, "Page.setInterceptFileChooserDialog", { enabled: false })
			.catch(() => undefined);
		return { ok: false, release: () => undefined };
	}
	let released = false;
	return {
		ok: true,
		release: () => {
			if (released) return;
			released = true;
			void ctx.cdp
				.send(contents, "Page.setInterceptFileChooserDialog", {
					enabled: false,
				})
				.catch(() => undefined);
		},
	};
}

/** The page function `press` runs on its optional `selector` target: focus it
 * and report whether it kept focus. UNLIKE `type`'s FOCUS_AND_SELECT_FUNCTION it
 * does not require an editable: the point of `press` + `selector` is a keyboard
 * shortcut handled by a focusable non-editable element (a `tabindex` list item
 * listening for `e`). `preventScroll` because the resolver already scrolled it. */
const FOCUS_FUNCTION = `function () {
  const focusFn = this.focus;
  if (typeof focusFn === 'function') focusFn.call(this, { preventScroll: true });
  return this.getRootNode().activeElement === this;
}`;

/**
 * `press`: ONE key chord to the page's focused element (or to `selector`, focused
 * first). The grammar and its closed tables live in `press-chord.ts`; everything
 * this function sends to Chromium is read out of those tables, never from the
 * request. Design: docs/design/ui-browser-tab.md 4 (`press`).
 *
 * MEASURED (scripts/browser-hover-press-proof.mjs --ladder, ladder rows E, F, H):
 * a raw `Input.dispatchKeyEvent` DOES reach the page's `keydown` listener on an
 * agent view that is not the presented tab, for a plain character on a focused
 * non-editable element and for Control+K, with `Emulation.setFocusEmulationEnabled`
 * on (which `cdp.ts` previously turned on at attach and now applies transiently
 * via `withFocusEmulation`) and with it switched off again in a foreign session. The file header's "Chromium drops synthetic key input on a
 * non-visible view" is therefore not what this app's agent views do: they are
 * detached from the window (`view-presentation.ts`) but still sized and
 * composited, and the page reports `visibilityState: "visible"`.
 */
export async function press(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	// Parsed before ANY page work: a refused chord must have touched nothing.
	const chord = parsePressChord(params.key);
	if (!chord) {
		throw new BrowserHostError(
			"unsupported_key",
			`unsupported key: ${describeRefusedKey(params.key)}`,
			{
				key:
					typeof params.key === "string"
						? describeRefusedKey(params.key)
						: (params.key ?? null),
			},
		);
	}
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;
	const event = {
		key: chord.key,
		code: chord.code,
		windowsVirtualKeyCode: chord.windowsVirtualKeyCode,
		modifiers: chord.modifiers,
	};
	// The host's owned-tab lane and per-hop origin gate wrap this operation just
	// like click/type. Never focus/show the view or choose a caller-supplied target.
	const before = pageOf(record.view).url;
	// Armed before the key for the reason `click` gives.
	const settling = watchAction(contents);
	try {
		// ELEMENT focus inside the page, never window activation: it is what lets a
		// shortcut aimed at one element land on it, and it is the same call `click`
		// makes. A target that will not hold focus is refused before any key is
		// sent, since the key would otherwise go to whatever else held focus.
		const target =
			stringParam(params, "ref") || stringParam(params, "selector");
		// Refuse before resolving or focusing any target if an inline autofill menu
		// is open (or a targetless key would land in a focused prompt), so we avoid
		// focus churn and keyboard-driven vault autofill.
		assertKeyNotIntoAuthPrompt(ctx, record, { targeted: Boolean(target) });
		let node: ResolvedNode | null = null;
		if (target) {
			node = await resolveNode(ctx, record, target);
			if (node.sessionId) {
				throw new BrowserHostError(
					"element_not_found",
					`${target} is inside a cross-origin frame, which press cannot focus; click it, then press without a selector`,
				);
			}
			await approach(ctx, record, params, node);
			ctx.presence?.markActuation(record, params);
			const focus = await sendIn<{ result?: { value?: unknown } }>(
				ctx,
				contents,
				node.sessionId,
				"Runtime.callFunctionOn",
				{
					objectId: node.objectId,
					functionDeclaration: FOCUS_FUNCTION,
					returnByValue: true,
				},
			);
			if (focus?.result?.value !== true) {
				throw new BrowserHostError(
					"element_not_found",
					`${target} cannot take focus (it is not focusable, e.g. a non-interactive element with no tabindex), so nothing was pressed`,
				);
			}
		}
		if (!target) {
			// A key with no target goes wherever focus is, so that is where the
			// pointer goes too (or it stays put when focus has no box). This is
			// the one dispatch a person can redirect - by focusing something else
			// in the instant after this check - which is why the auth-prompt check
			// is repeated synchronously immediately before dispatch below.
			const focused = (await ctx.presence?.focusPoint(record)) ?? null;
			await approach(ctx, record, params, focused);
		}
		// Recheck immediately before Input.dispatchKeyEvent with zero awaits in
		// between, WITHOUT `targeted: true`, so `webContents.focusedFrame` is
		// ALWAYS verified non-extension and readable right before dispatch — closing
		// both the inline-menu TOCTOU race and any modal/notification focus-trap or
		// mid-command human click race.
		assertKeyNotIntoAuthPrompt(ctx, record);
		let keyDownFailed = true;
		try {
			ctx.presence?.markActuation(record, params);
			await ctx.cdp.send(contents, "Input.dispatchKeyEvent", {
				...event,
				type: "keyDown",
				// Only a character press with no Control/Meta/Alt held carries text (the
				// chord parser decides); a shortcut with `text` would also fire
				// `keypress` and type into an editable.
				...(chord.text !== undefined
					? { text: chord.text, unmodifiedText: chord.unmodifiedText }
					: {}),
			});
			keyDownFailed = false;
		} finally {
			// Release even when dispatch fails, so the atomic chord cannot leave a
			// modifier behind. A lost debugger keeps its original typed error.
			const release = ctx.cdp.send(contents, "Input.dispatchKeyEvent", {
				...event,
				type: "keyUp",
			});
			if (keyDownFailed) await release.catch(() => undefined);
			else await release;
		}
		// Enter can submit or follow a link asynchronously, so the key gets the
		// same wait as a click and the host does not disarm its per-hop gate
		// immediately after keyUp. The same constants: a key's navigation starts
		// at most 7 ms after the dispatch (n=27), inside the click's floor.
		// The gate keeps the window the key always had (see `click`).
		ctx.windows?.extend(record.tabId, SETTLE_CAP_MS);
		const outcome = await settling.wait();
		const load =
			outcome.reason === "navigation" ? await settling.loaded(10_000) : "none";
		ctx.log(describeSettle("press", record.tabId, outcome, load));
		ctx.registry.touch(record);
		const after = pageOf(record.view);
		return {
			key: chord.canonical,
			// As in `click`: left, or still leaving at the ceiling.
			navigated:
				settling.committed() || load === "timeout" || after.url !== before,
			...(node ? { ...frameFields(node), ...resolvedFields(node) } : {}),
			...after,
		};
	} finally {
		settling.dispose();
	}
}

/** Where the pointer goes for a selector target: the centre of its box, from the
 * page itself after the resolver has scrolled it into view. `null` for an element
 * with no box (`display:none`, detached, zero-sized): nothing to point at. */
const CENTER_FUNCTION = `function () {
  const r = this.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}`;

/** Whether the topmost element at (x, y) is in the `:hover` state: the honest
 * verdict `hover` reports, so a pointer move the page ignored is not reported as a
 * hover. Numbers only are interpolated, so no caller text reaches the page. */
function hoveredAt(x: number, y: number): string {
	return `(() => { const el = document.elementFromPoint(${x}, ${y}); return !!el && el.matches(':hover'); })()`;
}

/** Quiet time after the pointer move for the page to apply `:hover` styles and run
 * its `mouseenter`/`mouseover` handlers before the hit stack is read. */
const HOVER_SETTLE_MS = 150;

/**
 * `hover`: move the pointer to a target and leave it there, so `:hover` styles and
 * JS hover handlers (a row action revealed on hover, a menu opened on
 * `mouseenter`) take effect and become visible to the next `snapshot`/`click`.
 *
 * Result: `x`, `y`, `hit` (the `hit_test` result, `{count, elements}`, topmost
 * first) and `hovered`. `hovered` is ADVISORY and optional for a caller: it is the
 * host's own `:hover` verdict at the point, an additional signal and not part of
 * the minimal contract a harness may rely on (an older host never sends it).
 *
 * Params: `tab`, and EITHER `selector` (CSS, snapshot ref or a11y locator,
 * resolved exactly as `click` resolves it; scrolled into view first, never
 * activating the tab) OR both `x` and `y` (viewport pixels). Naming both, or only
 * one coordinate, or neither, is refused with `internal` + `data.reason:
 * "invalid_arguments"` BEFORE any page work (no `invalid_arguments` code exists in
 * the closed `ERROR_CODES`, and an unknown code is dropped by a released session,
 * so the reason rides `data` on a code the wire has).
 *
 * MECHANISM, chosen by measurement (scripts/browser-hover-press-proof.mjs
 * --ladder, rows A-D, G) rather than inferred from the file header: a real
 * `Input.dispatchMouseEvent` `mouseMoved` on this app's unpresented agent view
 * sets the genuine `:hover` state AND fires `pointerenter`, `mouseenter`,
 * `mousemove` (and `mouseleave` on the element it leaves), where the two
 * alternatives the brief listed each deliver half: `CSS.forcePseudoState` applies
 * the style but fires NO event (row C), and dispatching synthetic pointer/mouse
 * events fires handlers but sets NO `:hover` (row D). A real move is also the only
 * one of the three that is stateful the way a hover is — it leaves the previous
 * element, so a menu on the old row closes. The header's premise that Chromium
 * drops compositor input on a non-visible view does not hold for these views: they
 * are detached from the window yet sized and composited, and report
 * `visibilityState: "visible"`. It also held with focus emulation switched off in
 * the foreign session (row G), so it does not depend on `cdp.ts`'s attach.
 *
 * The move is a single `mouseMoved` with no buttons: it cannot press, drag or
 * click, and no caller-controlled CDP field is passed. Not in NAVIGATION_ACTIONS:
 * it cannot start a navigation of its own, so the per-hop gate has nothing to
 * decide (see that set's comment); the entry and result document authorization
 * in `authorizedPerform` still apply.
 */
export async function hover(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const target = stringParam(params, "ref") || stringParam(params, "selector");
	const px = numberParam(params, "x");
	const py = numberParam(params, "y");
	const refuse = (message: string, param: string): never => {
		throw new BrowserHostError("internal", message, {
			reason: "invalid_arguments",
			param,
		});
	};
	if (target && (params.x !== undefined || params.y !== undefined)) {
		refuse(
			"hover takes a selector OR x and y, not both; nothing was moved",
			"selector",
		);
	}
	if (!target && (px === undefined || py === undefined)) {
		refuse(
			"hover needs a selector, or both numeric x and y (viewport pixels); nothing was moved",
			params.x === undefined && params.y === undefined ? "selector" : "x,y",
		);
	}
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;

	let x = px as number;
	let y = py as number;
	let node: ResolvedNode | null = null;
	if (target) {
		// `resolveNode` scrolls the element into view with `DOM.scrollIntoViewIfNeeded`
		// on the page's own session: layout, not window activation.
		node = await resolveNode(ctx, record, target);
		if (node.frame) {
			// A frame-local rect is not a top-level viewport point; the move below is
			// in top-level coordinates. x/y reaches into a frame by position.
			throw new BrowserHostError(
				"element_not_found",
				`${target} is inside a frame; hover it by position with x and y (take them from hit_test)`,
			);
		}
		const centre = await sendIn<{ result?: { value?: unknown } }>(
			ctx,
			contents,
			node.sessionId,
			"Runtime.callFunctionOn",
			{
				objectId: node.objectId,
				functionDeclaration: CENTER_FUNCTION,
				returnByValue: true,
			},
		);
		const point = centre?.result?.value as { x?: number; y?: number } | null;
		if (!point || typeof point.x !== "number" || typeof point.y !== "number") {
			throw new BrowserHostError(
				"element_not_found",
				`${target} has no box to point at (display:none, detached or zero-sized), so the pointer was not moved`,
			);
		}
		x = Math.round(point.x * 100) / 100;
		y = Math.round(point.y * 100) / 100;
	}

	// A point inside a password manager's prompt is not the agent's to move to
	// (review S1); measured now, per dispatch, and only while one is present.
	await assertPointOutsideAuthPrompt(ctx, record, x, y);
	await approach(ctx, record, params, { x, y });
	ctx.presence?.markActuation(record, params);
	await ctx.cdp.send(contents, "Input.dispatchMouseEvent", {
		type: "mouseMoved",
		x,
		y,
		button: "none",
		buttons: 0,
		pointerType: "mouse",
	});
	await sleep(HOVER_SETTLE_MS);

	const stack = await hitAt(record, x, y);
	if (stack === null || stack === undefined) {
		throw new BrowserHostError(
			"element_not_found",
			`no element at point (${x}, ${y}); the pointer was moved there but nothing is under it`,
		);
	}
	const hovered = await sendIn<{ result?: { value?: unknown } }>(
		ctx,
		contents,
		undefined,
		"Runtime.evaluate",
		{ expression: hoveredAt(x, y), returnByValue: true },
	);
	ctx.registry.touch(record);
	return {
		x,
		y,
		hit: stack,
		hovered: hovered?.result?.value === true,
		...(node ? { ...frameFields(node), ...resolvedFields(node) } : {}),
		...pageOf(record.view),
	};
}

export async function type(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;
	const target = targetOf(params);
	const node = await resolveNode(ctx, record, target);
	const text = typeof params.text === "string" ? params.text : "";
	await approach(ctx, record, params, node);

	// The focus/selection in typeInto can itself run page event handlers.
	ctx.presence?.markActuation(record, params);
	const typed = await typeInto(ctx, record, contents, node, text, target);
	if (typed) {
		ctx.registry.touch(record);
		return {
			...typed,
			...frameFields(node),
			...resolvedFields(node),
			...pageOf(record.view),
		};
	}
	// Nothing on this node can hold typed text. If it is an iframe ELEMENT, the
	// field the agent means is inside it: descend to the focused editable or the
	// ONLY editable there, and type into THAT in the frame's own session, with the
	// same read-back. Asked only here, on the refusal branch, so a call that
	// lands on a top-document field sends exactly the commands it always sent.
	const frame = await iframeScopeOf(ctx, contents, node);
	if (frame) {
		assertFrameNotDenied(ctx, frame);
		const field = await editableInFrame(ctx, contents, frame, target);
		const inner: ResolvedNode = {
			nodeId: field.nodeId,
			objectId: field.objectId,
			sessionId: frame.sessionId,
			frame,
		};
		const typedInFrame = await typeInto(
			ctx,
			record,
			contents,
			inner,
			text,
			target,
		);
		if (typedInFrame) {
			ctx.registry.touch(record);
			return {
				...typedInFrame,
				...frameFields(inner),
				...pageOf(record.view),
			};
		}
	}
	// No honest value to report. `element_not_found` because the protocol has no
	// closer code and an invented one is silently dropped by the session (see
	// `ERROR_CODES`); the message names the real cause.
	throw new BrowserHostError(
		"element_not_found",
		`${target} is not an editable field, so nothing was typed${frame ? "; it is an iframe and its document holds no field that took the text either" : `; if the field lives inside an iframe, it cannot be targeted from the top document; address it as <iframe-selector> ${FRAME_HOP} <selector>`}`,
	);
}

/** What `holdsTypedText` ignores: everything that is not a letter or a digit in
 * any script. Module scope because it is applied on every `type`. */
const NON_ALPHANUMERIC = /[^\p{L}\p{N}]+/gu;

function foldForComparison(value: string): string {
	return value.normalize("NFKC").toLowerCase().replace(NON_ALPHANUMERIC, "");
}

/**
 * Whether a field's read-back shows that the typed text landed. ONE predicate for
 * both the `insertText` read-back and the value-setter fallback's independent
 * re-read, so the two cannot disagree about what "landed" means.
 *
 * "Landed" means the field holds the typed CONTENT, not that its value is a
 * superstring of the input byte for byte. Masks and normalisers rewrite how text
 * is spelled - a card field groups `4242424242424242` as `4242 4242 4242 4242`,
 * one field uppercases, one trims, a browser stores a CRLF as LF - and each of
 * those fields really holds what was typed; refusing them as "does not hold the
 * text" would be false and would break typing that worked before #871. So both
 * sides are folded (NFKC, lower case, letters and digits only) before comparing.
 *
 * What it deliberately does NOT forgive is lost or replaced content: a field that
 * is empty, unchanged, reverted, or that dropped characters (a digits-only mask
 * turning `abc123` into `123`) does not contain the folded text and is refused.
 *
 * Text with no letter or digit in it (empty, whitespace, `---`) folds to nothing,
 * which would match any field, so it is compared raw instead.
 *
 * ACCEPTED RESIDUALS, named so nobody reads `ok` as "the field changed":
 * - The fold ignores case, spacing, punctuation and combining marks (that is what
 *   lets masks and normalisers land). So a controlled field that reverts the
 *   setter write not to `''` but to a PREVIOUS value that is fold-equal to the new
 *   text (`John Smith` -> `john-smith`) is still reported typed. The reply's
 *   `value` is the field's real content, so a caller can see it did not change.
 * - The same applies to a field that already holds the text: typing `42` into a
 *   field holding `4242` passes the substring test, as it did before the fold.
 */
function holdsTypedText(readBack: string, text: string): boolean {
	const folded = foldForComparison(text);
	if (folded === "") return readBack.includes(text);
	return foldForComparison(readBack).includes(folded);
}

/**
 * How long the fallback waits between its setter write and the independent
 * re-read. A framework-controlled field commonly reverts a write on the next task
 * or after a frame or two (a controlled-input sync, `requestAnimationFrame`), and
 * an immediate re-read is just another round trip that can arrive first.
 *
 * Bounded and fixed because every `type` that reaches the fallback pays it. The
 * honest limit: a revert later than this window (a debounced validation, an async
 * re-render, a network-backed check) cannot be seen by ANY read-back taken while
 * `type` is running; this narrows the gap, it does not close it.
 */
const SETTLE_BEFORE_REREAD_MS = 100;

/** The longest read-back quoted in a refusal, so a huge field cannot flood the
 * caller's context with whatever the page chooses to hold. */
const MAX_QUOTED_READBACK = 80;

function quoteReadBack(value: string): string {
	if (value.length <= MAX_QUOTED_READBACK) return `'${value}'`;
	return `'${value.slice(0, MAX_QUOTED_READBACK)}…' (${value.length} chars)`;
}

/**
 * Focus, select, `insertText`, READ BACK — and the value-setter fallback when the
 * read-back disagrees. Every command runs in the node's own session, so a frame
 * field is read back from the frame itself: nothing is reported typed that the
 * frame's document does not hold. The fallback's success is likewise a read-back
 * from the page, taken after the setter returns, never the write's own echo: a
 * setter write that does not stick throws instead of being reported. `null` means
 * the node is not a writable text editor (or has no setter) and is the only
 * outcome that sends `type` on to the iframe descent or its final refusal.
 */
async function typeInto(
	ctx: BrowserActionContext,
	record: TabRecord,
	contents: DriveableView["webContents"],
	node: ResolvedNode,
	text: string,
	target: string,
): Promise<Record<string, unknown> | null> {
	// `Input.insertText` (and contenteditable `execCommand('selectAll')`) stalls
	// on an unfocused view unless focus emulation is active. Acquire it
	// transiently for this frame session only so the tab does not lie to
	// `document.hasFocus()` at rest.
	const runWithFocus = <T>(fn: () => Promise<T>): Promise<T> =>
		ctx.cdp.withFocusEmulation
			? ctx.cdp.withFocusEmulation(contents, fn, {
					sessionId: node.sessionId,
					skipIfFocused: true,
				})
			: fn();
	const focusOutcome = await runWithFocus(async () => {
		const focus = await sendIn<{ result?: { value?: unknown } }>(
			ctx,
			contents,
			node.sessionId,
			"Runtime.callFunctionOn",
			{
				objectId: node.objectId,
				functionDeclaration: FOCUS_AND_SELECT_FUNCTION,
				returnByValue: true,
			},
		);
		if (focus?.result?.value === "not_editable") return "not_editable";
		if (focus?.result?.value !== "ready") return "not_focused";
		// Verify synchronously right before `Input.insertText` that no extension
		// prompt frame holds focus (or has unreadable focus), so targeted `type`
		// can never land inside vault UI while still working on page inputs.
		assertFocusedFrameNotAuthPrompt(ctx, record);
		await sendIn(ctx, contents, node.sessionId, "Input.insertText", { text });
		return "inserted";
	});
	if (focusOutcome === "not_editable") return null;
	if (focusOutcome !== "inserted") {
		throw new BrowserHostError(
			"element_not_found",
			"the editable target could not retain focus, so nothing was typed",
		);
	}
	const readBack = await conversationReadBack(ctx, node, contents);

	if (holdsTypedText(readBack, text)) {
		return { value: readBack, via: "insert_text" };
	}
	// The read-back disagreed, so the field did not take what `insertText` sent.
	// Fall back to driving the node's own value setter — the mechanism the
	// extension proved on framework-controlled fields — and report which path
	// landed rather than pretending the first one worked.
	const set = await sendIn<{ result?: { value?: unknown } }>(
		ctx,
		contents,
		node.sessionId,
		"Runtime.callFunctionOn",
		{
			objectId: node.objectId,
			functionDeclaration: SET_VALUE_FUNCTION,
			arguments: [{ value: text }],
			returnByValue: true,
		},
	);
	const setValue = set?.result?.value;
	if (setValue === null) return null;
	// `setValue` is the setter's own echo of what it just wrote, so it proves
	// nothing about whether the field kept it. Ask the page again, independently,
	// in the node's own session (a frame field verifies inside its frame), after
	// the settle window so a next-tick or next-frame revert is already visible.
	await sleep(SETTLE_BEFORE_REREAD_MS);
	const settled = await conversationReadBack(ctx, node, contents);
	if (holdsTypedText(settled, text)) {
		return {
			value: settled,
			via: "value_setter",
			insert_text_readback: readBack,
		};
	}
	// `element_not_found` because the protocol has no closer code (see the final
	// refusal in `type`); the message names the real cause. Distinct from `null`:
	// this node CAN hold text, it just did not keep this text.
	throw new BrowserHostError(
		"element_not_found",
		`${target} took the value-setter write but does not hold the text (read back ${quoteReadBack(settled)}), so nothing was reported typed`,
	);
}

/** The frame an iframe ELEMENT hosts, or `null` when the node is not one. */
async function iframeScopeOf(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	node: ResolvedNode,
): Promise<FrameScope | null> {
	const parent: FrameScope = node.frame ?? {
		rootNodeId: 0,
		hops: [],
		path: [],
	};
	try {
		return await enterFrame(ctx, contents, parent, node.nodeId);
	} catch (error) {
		if (isNotAFrame(error)) {
			return null;
		}
		throw error;
	}
}

async function conversationReadBack(
	ctx: BrowserActionContext,
	node: ResolvedNode,
	contents: DriveableView["webContents"],
): Promise<string> {
	const out = await sendIn<{ result?: { value?: unknown } }>(
		ctx,
		contents,
		node.sessionId,
		"Runtime.callFunctionOn",
		{
			objectId: node.objectId,
			functionDeclaration: READ_VALUE_FUNCTION,
			returnByValue: true,
		},
	);
	return String(out?.result?.value ?? "");
}
