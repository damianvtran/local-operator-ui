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
	KEY_BATCH_CODEPOINTS,
	buildKeyBatches,
	normalizeTypeText,
} from "../vendor/driver/rich-text-keys";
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
 * `type` has TWO target classes with different contracts:
 * - `<input>` / `<textarea>` on default `mode=""` (and `mode="replace"`) keeps
 *   the fill contract UNCHANGED: focus and select existing content, then
 *   `Input.insertText`, then READ THE VALUE BACK and compare (`via:
 *   "insert_text"`); if the read-back disagrees (a framework-controlled or
 *   masked field), write through the node's own prototype `value` setter and
 *   dispatch `input`/`change`, then read back AGAIN after a fixed settle
 *   (`via: "value_setter"`). A field that does not keep it is refused, never
 *   reported typed (`holdsTypedText` is the comparison on both read-backs).
 *   `mode="insert"` on an input/textarea instead inserts at the caret with real
 *   key events (`via: "keys"`).
 * - A contenteditable editing host NEVER goes through `Input.insertText` after
 *   a select-all command and NEVER goes through `textContent` assignment or a
 *   value setter. Both of those flatten or wipe block structure and desynchronise
 *   ProseMirror's document model from the DOM (the Medium "cannot save your
 *   story" failure). Instead `type` focuses the editing host, leaves a selection
 *   already inside it untouched (or collapses the caret to the end of the host
 *   when selection is outside), and types `params.text` at the caret as trusted
 *   per-code-point `Input.dispatchKeyEvent` `keyDown`/`keyUp` pairs built by the
 *   shared, vendored `rich-text-keys` tables, pipelined in code-point batches of
 *   `KEY_BATCH_CODEPOINTS` so `beforeinput`, Enter block splitting, smart-quote
 *   handling and editor keymaps all run natively (`via: "keys"`).
 *   `mode="replace"` on a contenteditable host first sends a trusted select-all
 *   chord (`Meta+A` on macOS, `Control+A` elsewhere) plus `Backspace` — keyboard
 *   events only, never a DOM write — before typing.
 *   The keys loop checks `budget_s` (default 20 s, clamped to [1, 22] so the call
 *   finishes well inside `COMMAND_TIMEOUTS_S.type` = 25 s) BEFORE each code-point
 *   batch and stops only at a batch boundary, returning `chars_typed` (code
 *   points of normalized `params.text` dispatched in THIS wire call) and
 *   `complete` (`chars_typed` equals total normalized code points). It never
 *   fails on an editor's formatting/smart-quote read-back differences, and its
 *   `value` is a bounded tail (last <=500 code points), never an unbounded
 *   document dump. It refuses BEFORE sending anything when the target is not an
 *   editing host/editable control (returning `null` so iframe descent and the
 *   `element_not_found` refusal still run) or cannot retain focus.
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

/** Focus the target and place the caret WITHOUT ever selecting all in a rich
 * editor, returning `{ status, kind }` so `type` picks its mechanism in ONE page
 * round-trip.
 *
 * - `<input>`/`<textarea>`: `EDITABLE_CHECK`'s control selector excludes
 *   checkbox/button/file/etc., so non-text inputs still answer `not_editable`.
 *   On `mode` `""`/`"replace"` (fill) it calls `this.select()` so
 *   `Input.insertText` replaces the value; on `"insert"`/`"paste"` it NEVER
 *   selects — it keeps an existing selection when already focused and otherwise
 *   places a collapsed caret at the end of `value` via `setSelectionRange`.
 * - contenteditable editing host: `CONTENTEDITABLE_CHECK` refuses interactive
 *   descendants (`<button>`, `<a>`) inside a host. After focusing (and refusing
 *   redirected focus via `activeElement`), a selection whose BOTH endpoints lie
 *   inside `this` is left COMPLETELY UNTOUCHED; otherwise a DOM Range collapses
 *   to the end of `this`'s content. Never an exec command, never a select-all
 *   command, never a DOM text write.
 * `this.focus({ preventScroll: true })` is element focus inside the page, not
 * window activation (`focusFn.call` also stays clear of window-raise scanners). */
const FOCUS_CARET_FUNCTION = `function (mode) {
  const isInput = typeof this.matches === 'function' && this.matches('input, textarea') && this.matches(${JSON.stringify(EDITABLE_SELECTOR)});
  const isCe = ${CONTENTEDITABLE_CHECK};
  if (!isInput && !isCe) return { status: 'not_editable', kind: 'none' };
   const kind = isCe ? 'contenteditable' : 'input';
  const root = typeof this.getRootNode === 'function' ? this.getRootNode() : this.ownerDocument;
  const activeNow = () => (root && root.activeElement !== undefined ? root.activeElement : this.ownerDocument && this.ownerDocument.activeElement);
  const wasFocused = activeNow() === this;
  const doc = this.ownerDocument;
  const readSel = () => (root && typeof root.getSelection === 'function' && root.getSelection()) || (doc && typeof doc.getSelection === 'function' ? doc.getSelection() : null);
  const within = (node) => {
    for (let cur = node; cur; cur = cur.parentNode || cur.host || null) {
      if (cur === this) return true;
    }
    return false;
  };
  const rangeInside = (sel) => {
    if (!sel || sel.rangeCount === 0) return false;
    const r = sel.getRangeAt(0);
    return within(r.startContainer) && within(r.endContainer);
  };
  // Selection BEFORE focus: Chrome and jsdom both place a fresh default caret
  // at position 0 of an unfocused contenteditable when element focus arrives
  // even when the document selection was elsewhere. Only preserve a selection
  // that already belonged to this host (or a host that already held focus),
  // so an outside selection collapses to END of host rather than start.
  const selBefore = kind === 'contenteditable' ? readSel() : null;
  const insideBeforeFocus = rangeInside(selBefore);
  const focusFn = this.focus;
  if (typeof focusFn === 'function') focusFn.call(this, { preventScroll: true });
  if (activeNow() !== this) return { status: 'not_focused', kind };
  if (kind === 'input') {
    if (mode === '' || mode === 'replace') {
      if (typeof this.select === 'function') this.select();
    } else if (!wasFocused && typeof this.setSelectionRange === 'function') {
      const len = String(this.value || '').length;
      try { this.setSelectionRange(len, len); } catch (_e) {}
    }
  } else if (doc && typeof doc.createRange === 'function') {
    const sel = readSel();
    const keep = (insideBeforeFocus || wasFocused) && rangeInside(sel);
    if (!keep && sel) {
      const range = doc.createRange();
      range.selectNodeContents(this);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
  return { status: 'ready', kind };
}`;

/** Set an `<input>`/`<textarea>` value through its prototype's own setter, then
 * announce it. This is the mechanism a framework-controlled form field listens
 * for, and it is NEVER allowed to touch a contenteditable host: it returns
 * `null` (and writes NOTHING) for any node that is not a text input or textarea,
 * including a contenteditable editing host, its interactive descendants, an
 * `<iframe>`, a `<div>` or a `<button>`. (Writing `textContent` on a rich editor
 * is the exact defect this split removed — see the file header.) The chain is
 * walked rather than only the immediate prototype so a custom element extending
 * `HTMLInputElement` still finds the inherited setter. */
const SET_VALUE_FUNCTION = `function (text) {
  if (!(typeof this.matches === 'function' && this.matches('input, textarea') && this.matches(${JSON.stringify(EDITABLE_SELECTOR)}))) return null;
  let setter = null;
  for (let proto = Object.getPrototypeOf(this); proto && !setter; proto = Object.getPrototypeOf(proto)) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') setter = descriptor.set;
  }
  if (!setter) return null;
  const focusFn = this.focus;
  if (typeof focusFn === 'function') focusFn.call(this, { preventScroll: true });
  if (!(typeof this.matches === 'function' && this.matches('input, textarea') && this.matches(${JSON.stringify(EDITABLE_SELECTOR)}))) return null;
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

/** Last <=500 code points of a control's value or an editing host's text, sliced
 * IN THE PAGE so a huge editor document never crosses CDP into the host log or
 * bridge frame. Password input values are never returned. */
const READ_VALUE_TAIL_FUNCTION = `function () {
  if (this.type === 'password') return '';
  const raw = ('value' in this && typeof this.value === 'string') ? this.value : String(this.textContent || '');
  const cps = Array.from(raw);
  return cps.length <= 500 ? raw : cps.slice(cps.length - 500).join('');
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
	const settling = watchAction(contents, ctx.settleTiming);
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
				const windowCapMs = ctx.settleTiming?.capMs ?? SETTLE_CAP_MS;
				ctx.windows?.extend(record.tabId, windowCapMs);
				if (armableTarget) {
					limitHostClipboardArm(contents.id, windowCapMs);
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
	const settling = watchAction(contents, ctx.settleTiming);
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
		ctx.windows?.extend(record.tabId, ctx.settleTiming?.capMs ?? SETTLE_CAP_MS);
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

const TYPE_MODES: ReadonlySet<string> = new Set(["", "insert", "replace"]);
/** Default, floor and ceiling for one wire `type` call's keys budget (seconds).
 * `COMMAND_TIMEOUTS_S.type` is 25 s: a 22 s ceiling leaves >2.5 s for focus,
 * in-flight batch drain and read-back before the Python client's timer fires. */
const DEFAULT_BUDGET_S = 20;
const MIN_BUDGET_S = 1;
const MAX_BUDGET_S = 22;

function typeBudgetMs(params: Record<string, unknown>): number {
	const requested = numberParam(params, "budget_s");
	const seconds =
		requested !== undefined
			? Math.min(MAX_BUDGET_S, Math.max(MIN_BUDGET_S, requested))
			: DEFAULT_BUDGET_S;
	return seconds * 1000;
}

function typeModeOf(params: Record<string, unknown>): string {
	if (params.mode === undefined || params.mode === "") return "";
	if (typeof params.mode === "string" && TYPE_MODES.has(params.mode)) {
		return params.mode;
	}
	throw new BrowserHostError(
		"internal",
		'unsupported type mode: expected "", "insert", or "replace"',
		{
			reason: "invalid_arguments",
			param: "mode",
			mode:
				typeof params.mode === "string"
					? params.mode.slice(0, 40)
					: typeof params.mode,
		},
	);
}

export async function type(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	// Validate caller-supplied mode BEFORE resolving, focusing or touching the page.
	const mode = typeModeOf(params);
	const budgetMs = typeBudgetMs(params);
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;
	const target = targetOf(params);
	const node = await resolveNode(ctx, record, target);
	const text = typeof params.text === "string" ? params.text : "";
	await approach(ctx, record, params, node);

	// The focus/selection in typeInto can itself run page event handlers.
	ctx.presence?.markActuation(record, params);
	const typed = await typeInto(
		ctx,
		record,
		contents,
		node,
		text,
		target,
		mode,
		budgetMs,
	);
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
			mode,
			budgetMs,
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
 * Focus and place the caret, then:
 * - on `<input>`/`<textarea>` with `mode` `""`/`"replace"`: `Input.insertText` and
 *   READ BACK, falling back to the prototype value setter (and re-reading after
 *   `SETTLE_BEFORE_REREAD_MS`) when `holdsTypedText` disagrees;
 * - on a contenteditable editing host (any mode) or input/textarea `mode="insert"`:
 *   trusted per-code-point `Input.dispatchKeyEvent` batches at the caret, bounded
 *   by `budgetMs` at batch boundaries and reporting `chars_typed` / `complete`.
 * Every command runs in the node's own session. `null` means the node is not an
 * editable target at all and is the only outcome that sends `type` on to the
 * iframe descent or its final refusal.
 */
async function typeInto(
	ctx: BrowserActionContext,
	record: TabRecord,
	contents: DriveableView["webContents"],
	node: ResolvedNode,
	text: string,
	target: string,
	mode: string,
	budgetMs: number,
): Promise<Record<string, unknown> | null> {
	// Trusted input stalls on an unfocused view unless focus emulation is active.
	// Acquire it transiently for this frame session (and for the WHOLE keys loop)
	// so the tab does not lie to `document.hasFocus()` at rest.
	const runWithFocus = <T>(fn: () => Promise<T>): Promise<T> =>
		ctx.cdp.withFocusEmulation
			? ctx.cdp.withFocusEmulation(contents, fn, {
					sessionId: node.sessionId,
					skipIfFocused: true,
				})
			: fn();

	// One focus-emulation window for focus + (when input fill) insertText so the
	// <input>/<textarea> command sequence stays identical to pre-feature `type`
	// (pinned by `frames 1`). SET_VALUE_FUNCTION and its independent read-back
	// run OUTSIDE the window exactly as before (`frames 4b`).
	const focusOutcome = await runWithFocus(async () => {
		const focus = await sendIn<{
			result?: { value?: { status?: string; kind?: string } };
		}>(ctx, contents, node.sessionId, "Runtime.callFunctionOn", {
			objectId: node.objectId,
			functionDeclaration: FOCUS_CARET_FUNCTION,
			arguments: [{ value: mode }],
			returnByValue: true,
		});
		const info = focus?.result?.value;
		if (info?.status !== "ready") return info ?? { status: "not_focused" };
		if (info.kind === "input" && mode !== "insert") {
			// Verify synchronously right before `Input.insertText` that no extension
			// prompt frame holds focus (or has unreadable focus).
			assertFocusedFrameNotAuthPrompt(ctx, record);
			await sendIn(ctx, contents, node.sessionId, "Input.insertText", { text });
			return { status: "input_inserted", kind: info.kind };
		}
		return info;
	});
	if (focusOutcome?.status === "not_editable") return null;
	if (
		focusOutcome?.status !== "input_inserted" &&
		focusOutcome?.status !== "ready"
	) {
		throw new BrowserHostError(
			"element_not_found",
			"the editable target could not retain focus, so nothing was typed",
		);
	}

	// `<input>`/`<textarea>` default (`mode=""`) and `mode="replace"`: unchanged
	// fill contract — `Input.insertText` then prototype value-setter fallback,
	// read back independently. SET_VALUE_FUNCTION has NO contenteditable branch.
	if (focusOutcome.status === "input_inserted") {
		const readBack = await conversationReadBack(ctx, node, contents);
		if (holdsTypedText(readBack, text)) {
			return { value: readBack, via: "insert_text" };
		}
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
		// `setValue` is the write's echo; re-ask the page after the settle
		// window so a next-tick or next-frame revert is already visible.
		await sleep(SETTLE_BEFORE_REREAD_MS);
		const settled = await conversationReadBack(ctx, node, contents);
		if (holdsTypedText(settled, text)) {
			return {
				value: settled,
				via: "value_setter",
				insert_text_readback: readBack,
			};
		}
		throw new BrowserHostError(
			"element_not_found",
			`${target} took the value-setter write but does not hold the text (read back ${quoteReadBack(settled)}), so nothing was reported typed`,
		);
	}

	// Keys path: contenteditable editing host (any mode) and input/textarea
	// `mode="insert"`. Per-code-point trusted key events in pipelined batches.
	return await runWithFocus(async () => {
		const startMs = Date.now();
		if (mode === "replace" && focusOutcome.kind === "contenteditable") {
			// Trusted select-all + Backspace BEFORE any typing, inside focus
			// emulation, with the auth-prompt guard synchronous right before send.
			assertKeyNotIntoAuthPrompt(ctx, record);
			await dispatchKeyEvents(
				ctx,
				contents,
				node.sessionId,
				keyboardReplaceEvents(),
			);
		}
		const batches = buildKeyBatches(
			normalizeTypeText(text),
			KEY_BATCH_CODEPOINTS,
		);
		const totalCodePoints = batches.reduce(
			(sum, batch) => sum + batch.codePoints,
			0,
		);
		let charsTyped = 0;
		let focusLost = false;
		let interruptedAuthPrompt = false;
		for (const batch of batches) {
			// Budget is checked BEFORE a batch, never mid-code-point and never
			// mid-batch. `charsTyped > 0` guarantees a non-empty call types at
			// least one batch, so Python's slice-continuation loop can never
			// spin on a zero-progress `complete: false` reply.
			if (charsTyped > 0 && Date.now() - startMs >= budgetMs) break;
			// Focus retention is checked BEFORE every batch so a page timer or
			// user click moving activeElement elsewhere stops typing within one
			// batch (<= KEY_BATCH_CODEPOINTS stray characters) and NEVER refocuses.
			// After this `await`, the auth-prompt guard and dispatch have zero
			// awaits between them.
			if (!(await hasTargetFocus(ctx, contents, node))) {
				focusLost = true;
				break;
			}
			try {
				// Synchronous, with ZERO awaits between this guard and this
				// batch's Input.dispatchKeyEvent sends below.
				assertKeyNotIntoAuthPrompt(ctx, record);
			} catch (error) {
				// Option A (cross-repo parity with PR #6023 builtin.py): partial
				// progress is returned as a normal keys result carrying exact
				// `chars_typed` rather than a bridge error whose details could be
				// dropped and re-sent on retry. Only rethrow when nothing typed yet.
				if (error instanceof BrowserHostError && charsTyped > 0) {
					interruptedAuthPrompt = true;
					break;
				}
				throw error;
			}
			await dispatchKeyEvents(ctx, contents, node.sessionId, batch.events);
			charsTyped += batch.codePoints;
		}
		const value = await readBackTail(ctx, node, contents);
		return {
			via: "keys",
			chars_typed: charsTyped,
			complete:
				charsTyped === totalCodePoints && !focusLost && !interruptedAuthPrompt,
			chars_total: totalCodePoints,
			value,
			...(focusLost ? { focus_lost: true } : {}),
			...(interruptedAuthPrompt ? { interrupted: "auth_prompt" } : {}),
		};
	});
}

/** Issue CDP `Input.dispatchKeyEvent` commands as ONE pipelined wave on the
 * node's session: Chromium processes commands per session in arrival order, so
 * firing them together keeps key order exact while avoiding 100 serial RTTs. */
async function dispatchKeyEvents(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	sessionId: string | undefined,
	events: Array<Record<string, unknown>>,
): Promise<void> {
	await Promise.all(
		events.map((event) =>
			sendIn(ctx, contents, sessionId, "Input.dispatchKeyEvent", event),
		),
	);
}

/** Focus probe for the keys loop: returns a plain boolean read of the element's
 * active-element containment, never focusing or mutating selection. */
const HAS_TARGET_FOCUS_FUNCTION = `function () {
  const root = typeof this.getRootNode === 'function' ? this.getRootNode() : this.ownerDocument;
  const active = (root && root.activeElement) || (this.ownerDocument && this.ownerDocument.activeElement);
  return active === this;
}`;

async function hasTargetFocus(
	ctx: BrowserActionContext,
	contents: DriveableView["webContents"],
	node: ResolvedNode,
): Promise<boolean> {
	const out = await sendIn<{ result?: { value?: unknown } }>(
		ctx,
		contents,
		node.sessionId,
		"Runtime.callFunctionOn",
		{
			objectId: node.objectId,
			functionDeclaration: HAS_TARGET_FOCUS_FUNCTION,
			returnByValue: true,
		},
	);
	// Explicit `false` is a measured focus loss; undefined/non-boolean fallbacks
	// from minimal test doubles do not override the synchronous auth-prompt gate.
	return out?.result?.value !== false;
}

/** Select-all chord + Backspace as pure keyboard events (never a DOM write or
 * exec command), for `mode="replace"` on a contenteditable host.
 * `commands: ["selectAll"]` is REQUIRED on keyDown: on macOS Chromium's synthetic
 * keyDown with `key:"a"` + Meta modifiers alone does NOT trigger native selectAll
 * outside a JS Mod-a keymap (verified in Electron 45 — plain contenteditable
 * otherwise deleted only one character on Backspace and interleaved new text).
 * `keyUp` never carries `commands`. */
function keyboardReplaceEvents(): Array<Record<string, unknown>> {
	const isMac = process.platform === "darwin";
	const modifiers = isMac ? 4 : 2;
	const backspaceNative = isMac ? 51 : 8;
	return [
		{
			type: "keyDown",
			key: "a",
			code: "KeyA",
			windowsVirtualKeyCode: 65,
			...(isMac ? { nativeVirtualKeyCode: 0 } : {}),
			modifiers,
			commands: ["selectAll"],
		},
		{
			type: "keyUp",
			key: "a",
			code: "KeyA",
			windowsVirtualKeyCode: 65,
			...(isMac ? { nativeVirtualKeyCode: 0 } : {}),
			modifiers,
		},
		{
			type: "keyDown",
			key: "Backspace",
			code: "Backspace",
			windowsVirtualKeyCode: 8,
			nativeVirtualKeyCode: backspaceNative,
			modifiers: 0,
		},
		{
			type: "keyUp",
			key: "Backspace",
			code: "Backspace",
			windowsVirtualKeyCode: 8,
			nativeVirtualKeyCode: backspaceNative,
			modifiers: 0,
		},
	];
}

/** Fixed `Meta+V` / `Control+V` paste chord (`commands: ["paste"]`), never built
 * from caller strings — routed through `dispatchKeyEvents` so `press` is not
 * the only raw-key site outside one audited funnel. */
function pasteKeyEvents(): [Record<string, unknown>, Record<string, unknown>] {
	const isMac = process.platform === "darwin";
	const base = {
		key: "v",
		code: "KeyV",
		windowsVirtualKeyCode: 86,
		...(isMac ? { nativeVirtualKeyCode: 9 } : {}),
		modifiers: isMac ? 4 : 2,
	};
	return [
		{ ...base, type: "keyDown", commands: ["paste"] },
		{ ...base, type: "keyUp" },
	];
}

async function readBackTail(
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
			functionDeclaration: READ_VALUE_TAIL_FUNCTION,
			returnByValue: true,
		},
	);
	return String(out?.result?.value ?? "");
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

/* ---- paste: trusted OS-clipboard paste with honest read-back verdict ------- */

type ElectronClipboardModule = typeof import("electron");
type ClipboardApi = Pick<
	ElectronClipboardModule,
	"clipboard" | "ClipboardItem"
>;
type ClipboardItemInstance = Electron.ClipboardItem;

interface ClipboardSnapshot {
	items: ClipboardItemInstance[];
	/** True only when every prior clipboard item and MIME payload was captured
	 * within the size bound and can be written back unchanged. */
	lossless: boolean;
}

/** Skip snapshotting pathological multi-hundred-MB binary clipboards into main
 * memory. If exceeded, text is still restored and `clipboard_restored` reports
 * `false` honestly rather than claiming a lossless restore. */
const MAX_CLIPBOARD_SNAPSHOT_BYTES = 32 * 1024 * 1024;

function loadClipboardApi(): ClipboardApi {
	// Lazy CommonJS require, matching `page.ts` `copy`: packaged main executes V8
	// bytecode via vm.Script without a dynamic-import callback, and a top-level
	// value import of electron would break node-only host test bundles.
	const { clipboard, ClipboardItem } =
		require("electron") as ElectronClipboardModule;
	return { clipboard, ClipboardItem };
}

async function readClipboardSnapshot(
	api: ClipboardApi,
): Promise<ClipboardSnapshot> {
	try {
		const prior = await api.clipboard.read();
		const items: ClipboardItemInstance[] = [];
		let totalBytes = 0;
		let plainText = "";
		let lossless = true;
		for (const entry of prior) {
			const values: Record<string, string | Blob | Electron.ClipboardBookmark> =
				{};
			for (const mime of entry.types) {
				const value = await entry.getType(mime);
				if (
					value &&
					typeof value === "object" &&
					"size" in value &&
					typeof (value as Blob).size === "number"
				) {
					totalBytes += (value as Blob).size;
					if (totalBytes > MAX_CLIPBOARD_SNAPSHOT_BYTES) {
						lossless = false;
						break;
					}
				}
				if (mime === "text/plain") {
					// Electron 45 `getType('text/plain')` returns a Blob, not a string.
					const captured = await readClipboardValueText(value);
					if (captured || !plainText) plainText = captured;
				}
				values[mime] = value as string | Blob | Electron.ClipboardBookmark;
			}
			if (!lossless) break;
			items.push(new api.ClipboardItem(values));
		}
		if (!lossless) {
			// Never restore a PARTIAL subset of prior items (that would drop formats
			// silently). Restore prior plain text at best and report non-lossless.
			if (!plainText) {
				try {
					plainText = await api.clipboard.readText();
				} catch {
					plainText = "";
				}
			}
			return {
				items: plainText
					? [new api.ClipboardItem({ "text/plain": plainText })]
					: [],
				lossless: false,
			};
		}
		return { items, lossless: true };
	} catch {
		return { items: [], lossless: false };
	}
}

/** Read plain text from a ClipboardItem.getType result (Electron 45 returns a
 * Blob; tests or older paths may return a string). */
async function readClipboardValueText(value: unknown): Promise<string> {
	if (typeof value === "string") return value;
	if (value && typeof (value as Blob).text === "function") {
		try {
			return await (value as Blob).text();
		} catch {
			return "";
		}
	}
	return "";
}

/** Current OS clipboard plain text, or null when unreadable. */
async function readCurrentPlainText(api: ClipboardApi): Promise<string | null> {
	try {
		return await api.clipboard.readText();
	} catch {
		try {
			for (const item of await api.clipboard.read()) {
				if (item.types.includes("text/plain")) {
					return readClipboardValueText(await item.getType("text/plain"));
				}
			}
		} catch {
			/* fall through to null */
		}
		return null;
	}
}

async function writePastePayload(
	api: ClipboardApi,
	text: string,
	html: string,
): Promise<void> {
	if (html) {
		await api.clipboard.write([
			new api.ClipboardItem({
				"text/plain": text,
				"text/html": html,
			}),
		]);
	} else {
		await api.clipboard.writeText(text);
	}
}

/** Restore the prior clipboard contents ONLY when the current OS clipboard
 * still holds the payload `paste` wrote (`expectedPlainText`). If the user or
 * another app copied in between, never overwrite their newer clipboard — skip
 * restore and report `false` (checked before `clear()` too). Never throws. */
async function restoreClipboard(
	api: ClipboardApi,
	snapshot: ClipboardSnapshot,
	expectedPlainText: string,
): Promise<boolean> {
	try {
		const currentPlain = await readCurrentPlainText(api);
		if (currentPlain === null || currentPlain !== expectedPlainText) {
			return false;
		}
		if (snapshot.items.length === 0) {
			api.clipboard.clear();
			return snapshot.lossless;
		}
		await api.clipboard.write(snapshot.items);
		return snapshot.lossless;
	} catch {
		return false;
	}
}

/** Fixed page functions for honest paste verification. A capture-phase `paste`
 * listener is armed ONLY for the duration of one paste and removed in `finally`
 * on the page (and again from the host if dispatch throws), so no permanent page
 * listener survives. All comparison runs IN THE PAGE on folded (non-whitespace)
 * characters because a contenteditable's `textContent` joins `<p>` blocks with
 * no newline (`"Line A" + "Line B"` vs `"Line A\n\nLine B"`). */
const ARM_PASTE_PROBE_FUNCTION = `function () {
  const sym = Symbol.for('lop.paste.probe');
  const prior = this[sym];
  if (prior) {
    this.removeEventListener('paste', prior.listener, true);
    try { delete this[sym]; } catch (_e) {}
  }
  const raw = (this.type !== 'password' && 'value' in this && typeof this.value === 'string') ? this.value : String(this.textContent || '');
  const state = {
    count: 0,
    trustedCount: 0,
    plainChars: 0,
    htmlChars: 0,
    defaultPrevented: false,
    beforeFull: raw,
  };
  const listener = (ev) => {
    state.count += 1;
    if (ev.isTrusted) state.trustedCount += 1;
    const dt = ev.clipboardData;
    if (dt) {
      state.plainChars = Math.max(state.plainChars, (dt.getData('text/plain') || '').length);
      state.htmlChars = Math.max(state.htmlChars, (dt.getData('text/html') || '').length);
    }
    queueMicrotask(() => { if (ev.defaultPrevented) state.defaultPrevented = true; });
  };
  this.addEventListener('paste', listener, true);
  Object.defineProperty(this, Symbol.for('lop.paste.probe'), { value: { state, listener }, configurable: true, writable: true });
  return true;
}`;

const CLEANUP_PASTE_PROBE_FUNCTION = `function () {
  const sym = Symbol.for('lop.paste.probe');
  const held = this[sym];
  if (held) {
    this.removeEventListener('paste', held.listener, true);
    try { delete this[sym]; } catch (_e) {}
  }
  return true;
}`;

interface PasteProbeRead {
	value?: string;
	count?: number;
	trustedCount?: number;
	plainChars?: number;
	htmlChars?: number;
	defaultPrevented?: boolean;
	expectedFoldLen?: number;
	insertedExpected?: boolean;
	unchanged?: boolean;
}

const READ_PASTE_PROBE_FUNCTION = `function (plain, html) {
  const sym = Symbol.for('lop.paste.probe');
  const held = this[sym];
  const s = held ? held.state : { count: 0, trustedCount: 0, plainChars: 0, htmlChars: 0, defaultPrevented: false, beforeFull: '' };
  if (held) {
    this.removeEventListener('paste', held.listener, true);
    try { delete this[sym]; } catch (_e) {}
  }
  const fold = (t) => String(t || '').replace(/\\s+/g, '');
  const afterRaw = (this.type !== 'password' && 'value' in this && typeof this.value === 'string') ? this.value : String(this.textContent || '');
  const expPlainFold = fold(String(plain || ''));
  let htmlPlainText = '';
  if (html) {
    try {
      const doc = this.ownerDocument || document;
      const tmp = doc.createElement('div');
      tmp.innerHTML = String(html);
      htmlPlainText = tmp.textContent || '';
    } catch (_e) {}
  }
  const expHtmlFold = fold(htmlPlainText);
  const expFold = expPlainFold.length > 0 ? expPlainFold : expHtmlFold;
  const afterFold = fold(afterRaw);
  const beforeFold = fold(s.beforeFull);
  const countOcc = (hay, needle) => {
    if (!needle) return 0;
    let n = 0, idx = 0;
    while ((idx = hay.indexOf(needle, idx)) !== -1) { n += 1; idx += needle.length; }
    return n;
  };
  // Positive insertion evidence: expected content (plain OR html text — editors
  // such as ProseMirror prefer text/html over text/plain when both are given)
  // must appear MORE OFTEN than before, never satisfied by pre-existing text.
  // Unrelated text from a clipboard race growing read-back does NOT count.
  const changed = afterRaw !== s.beforeFull;
  const plainInserted = expPlainFold.length > 0 && countOcc(afterFold, expPlainFold) > countOcc(beforeFold, expPlainFold);
  const htmlInserted = expHtmlFold.length > 0 && countOcc(afterFold, expHtmlFold) > countOcc(beforeFold, expHtmlFold);
  const insertedExpected = (plainInserted || htmlInserted) ||
    (expPlainFold.length === 0 && expHtmlFold.length === 0 && changed);
  const cps = Array.from(afterRaw);
  const value = cps.length <= 500 ? afterRaw : cps.slice(cps.length - 500).join('');
  return {
    value,
    count: s.count,
    trustedCount: s.trustedCount,
    plainChars: s.plainChars,
    htmlChars: s.htmlChars,
    defaultPrevented: s.defaultPrevented,
    expectedFoldLen: expFold.length,
    insertedExpected,
    unchanged: afterRaw === s.beforeFull,
  };
}`;

/** Approach B: synthetic `ClipboardEvent("paste")` carrying a real `DataTransfer`
 * on the resolved target itself (not focus-dependent, never trusted).
 * `text/plain` is always provided when non-empty; `text/html` ONLY when `html`
 * is non-empty so editors' plain-text newline splitting runs on plain pastes. */
const DISPATCH_PASTE_EVENT_FUNCTION = `function (plain, html) {
  if (!(${EDITABLE_CHECK})) {
    return { editable: false, handled: false, value: '' };
  }
  const fold = (t) => String(t || '').replace(/\\s+/g, '');
  const beforeRaw = (this.type !== 'password' && 'value' in this && typeof this.value === 'string') ? this.value : String(this.textContent || '');
  const dt = new DataTransfer();
  if (plain || !html) dt.setData('text/plain', plain || '');
  if (html) dt.setData('text/html', html);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
  if (ev.clipboardData !== dt) {
    try { Object.defineProperty(ev, 'clipboardData', { value: dt, configurable: true }); } catch (_e) {}
  }
  const notPrevented = this.dispatchEvent(ev);
  const defaultPrevented = !notPrevented || ev.defaultPrevented;
  const afterRaw = (this.type !== 'password' && 'value' in this && typeof this.value === 'string') ? this.value : String(this.textContent || '');
  const expPlainFold = fold(String(plain || ''));
  let htmlPlainText = '';
  if (html) {
    try {
      const doc = this.ownerDocument || document;
      const tmp = doc.createElement('div');
      tmp.innerHTML = String(html);
      htmlPlainText = tmp.textContent || '';
    } catch (_e) {}
  }
  const expHtmlFold = fold(htmlPlainText);
  const afterFold = fold(afterRaw);
  const beforeFold = fold(beforeRaw);
  const countOcc = (hay, needle) => {
    if (!needle) return 0;
    let n = 0, idx = 0;
    while ((idx = hay.indexOf(needle, idx)) !== -1) { n += 1; idx += needle.length; }
    return n;
  };
  const changed = afterRaw !== beforeRaw;
  // Accept occurrence growth of either plain or HTML text representation (page
  // handlers commonly insert text/html when text/plain is only a fallback),
  // while still requiring real growth over pre-existing text.
  const plainInserted = expPlainFold.length > 0 && countOcc(afterFold, expPlainFold) > countOcc(beforeFold, expPlainFold);
  const htmlInserted = expHtmlFold.length > 0 && countOcc(afterFold, expHtmlFold) > countOcc(beforeFold, expHtmlFold);
  const insertedExpected = (plainInserted || htmlInserted) ||
    (expPlainFold.length === 0 && expHtmlFold.length === 0 && changed);
  const cps = Array.from(afterRaw);
  const value = cps.length <= 500 ? afterRaw : cps.slice(cps.length - 500).join('');
  return {
    editable: true,
    // Handled requires BOTH a real read-back change AND positive evidence that
    // THIS payload landed (never merely defaultPrevented, pre-existing text
    // matching the pasted string, or unrelated growth in the target).
    handled: changed && insertedExpected,
    value,
  };
}`;

/**
 * `paste`: put `params.text` (and optional `params.html`) into an editable
 * target (`selector`/`ref`) using the OS clipboard and the trusted native paste
 * command (`Input.dispatchKeyEvent` with `commands: ["paste"]`), never
 * `textContent` writes and never `press` (which refuses multi-char input).
 *
 * Result is ALWAYS a normal bridge result for an editable target — including
 * when the page ignores or refuses paste (`handled: false`) — so Python renders
 * an actionable refusal without bridge error decoding; `secret_ref` is never
 * read here (Python refuses it locally). Typed `BrowserHostError` refusals still
 * apply BEFORE any clipboard write for a missing/non-editable target
 * (`element_not_found`, with iframe descent like `type`) or an auth-prompt
 * guard, and `clipboard_write_failed` if the OS clipboard refuses our write.
 *
 * Clipboard safety: prior clipboard items are snapshotted with `clipboard.read()`
 * before our write and restored in `finally` after dispatch and read-back
 * resolve (the native paste default action runs synchronously during `keyDown`,
 * verified in scripts/browser-rich-text-proof.mjs) ONLY IF the OS clipboard still
 * holds our written payload when `restoreClipboard` runs — an intervening user
 * or app clipboard write is NEVER overwritten (`clipboard_restored: false`).
 * `clipboard_restored` is true only when a lossless restore succeeded. `trusted` is true ONLY when `via` is
 * `"paste"` and a trusted `paste` event with non-empty `clipboardData` actually
 * fired. Fallback to Approach B (`via: "paste_event"`, `trusted: false`, DataTransfer)
 * runs ONLY when Approach A verifiably inserted NOTHING (`unchanged`), so a
 * paste can never be applied twice.
 */
export async function paste(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const record = ctx.registry.requireSurface(params.tab);
	const contents = record.view.webContents;
	const target = targetOf(params);
	const text = normalizeTypeText(
		typeof params.text === "string" ? params.text : "",
	);
	const html = typeof params.html === "string" ? params.html : "";
	const node = await resolveNode(ctx, record, target);
	await approach(ctx, record, params, node);

	ctx.presence?.markActuation(record, params);
	const pasted = await pasteInto(
		ctx,
		record,
		contents,
		node,
		text,
		html,
		target,
		params,
	);
	if (pasted) {
		ctx.registry.touch(record);
		return {
			...pasted,
			...frameFields(node),
			...resolvedFields(node),
			...pageOf(record.view),
		};
	}

	// Same iframe descent as `type`: `pasteInto` returned null BEFORE touching the
	// clipboard, so descending cannot strand a modified clipboard.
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
		const pastedInFrame = await pasteInto(
			ctx,
			record,
			contents,
			inner,
			text,
			html,
			target,
			params,
		);
		if (pastedInFrame) {
			ctx.registry.touch(record);
			return {
				...pastedInFrame,
				...frameFields(inner),
				...pageOf(record.view),
			};
		}
	}
	throw new BrowserHostError(
		"element_not_found",
		`${target} is not an editable field, so nothing was pasted${frame ? "; it is an iframe and its document holds no editable field either" : `; if the field lives inside an iframe, address it as <iframe-selector> ${FRAME_HOP} <selector>`}`,
	);
}

async function pasteInto(
	ctx: BrowserActionContext,
	record: TabRecord,
	contents: DriveableView["webContents"],
	node: ResolvedNode,
	text: string,
	html: string,
	target: string,
	params: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const runWithFocus = <T>(fn: () => Promise<T>): Promise<T> =>
		ctx.cdp.withFocusEmulation
			? ctx.cdp.withFocusEmulation(contents, fn, {
					sessionId: node.sessionId,
					skipIfFocused: true,
				})
			: fn();
	const callTarget = async <T>(
		functionDeclaration: string,
		args: unknown[] = [],
	): Promise<T | undefined> => {
		const out = await sendIn<{ result?: { value?: T } }>(
			ctx,
			contents,
			node.sessionId,
			"Runtime.callFunctionOn",
			{
				objectId: node.objectId,
				functionDeclaration,
				...(args.length ? { arguments: args.map((value) => ({ value })) } : {}),
				returnByValue: true,
			},
		);
		return out?.result?.value;
	};

	// Non-editable / redirected focus refused BEFORE clipboard is even read.
	const initialFocus = await runWithFocus(() =>
		callTarget<{ status?: string }>(FOCUS_CARET_FUNCTION, ["paste"]),
	);
	if (initialFocus?.status === "not_editable") return null;
	if (initialFocus?.status !== "ready") {
		throw new BrowserHostError(
			"element_not_found",
			"the editable target could not retain focus, so nothing was pasted",
		);
	}
	// Refuse an open inline autofill menu or a focused extension prompt frame
	// BEFORE reading or writing the clipboard at all (we re-check synchronously
	// right before key dispatch below as well, for TOCTOU).
	assertKeyNotIntoAuthPrompt(ctx, record);

	const api = loadClipboardApi();
	const snapshot = await readClipboardSnapshot(api);
	let clipboardRestored = false;
	let wroteClipboard = false;
	let outcome: Record<string, unknown> = {};
	try {
		outcome = await runWithFocus(async () => {
			// Focus/caret AND probe arm run BEFORE the OS clipboard write so
			// the window where our payload sits on the pasteboard is as short
			// as possible (no CDP round-trips between write and key dispatch).
			const refocus = await callTarget<{ status?: string }>(
				FOCUS_CARET_FUNCTION,
				["paste"],
			);
			if (refocus?.status === "not_editable") {
				throw new BrowserHostError(
					"element_not_found",
					`${target} is no longer editable, so nothing was pasted`,
				);
			}
			if (refocus?.status !== "ready") {
				throw new BrowserHostError(
					"element_not_found",
					"the editable target could not retain focus, so nothing was pasted",
				);
			}
			await callTarget<boolean>(ARM_PASTE_PROBE_FUNCTION);
			try {
				try {
					await writePastePayload(api, text, html);
					wroteClipboard = true;
				} catch (error) {
					throw new BrowserHostError(
						"clipboard_write_failed",
						`paste could not write to the OS clipboard: ${error instanceof Error ? error.message : String(error)}`,
						{ reason: "clipboard_write_failed" },
					);
				}

				// Verify the OS clipboard still holds OUR payload right before
				// dispatching paste keys. If an external copy raced in, never
				// paste foreign clipboard text: re-write ours once, and if it
				// still differs abort cleanly with handled:false (outer finally
				// also skips clobbering the external copy on restore).
				let currentPlain = await readCurrentPlainText(api);
				if (currentPlain !== text) {
					await writePastePayload(api, text, html);
					wroteClipboard = true;
					currentPlain = await readCurrentPlainText(api);
				}
				if (currentPlain !== text) {
					return {
						via: "paste",
						trusted: false,
						handled: false,
						clipboard_interrupted: true,
						value: await readBackTail(ctx, node, contents),
					};
				}

				const [down, up] = pasteKeyEvents();
				ctx.presence?.markActuation(record, params);
				// Synchronous guard with ZERO awaits (or any other calls) before
				// Input.dispatchKeyEvent.
				assertKeyNotIntoAuthPrompt(ctx, record);
				await dispatchKeyEvents(ctx, contents, node.sessionId, [down]);
				await dispatchKeyEvents(ctx, contents, node.sessionId, [up]);

				const probe = await callTarget<PasteProbeRead>(
					READ_PASTE_PROBE_FUNCTION,
					[text, html],
				);
				const hasClipboardData =
					(probe?.plainChars ?? 0) > 0 || (probe?.htmlChars ?? 0) > 0;
				const trustedRan = (probe?.trustedCount ?? 0) > 0 && hasClipboardData;
				// handled:true ONLY on positive insertion evidence in a changed
				// target — never pre-existing text matching params.text on a
				// preventDefault page, never unrelated growth from a clipboard
				// race, and never when the page prevented default with no change.
				const handledA = Boolean(
					trustedRan &&
						probe &&
						!probe.unchanged &&
						probe.insertedExpected === true,
				);
				if (!probe || probe.unchanged !== true) {
					return {
						via: "paste",
						trusted: trustedRan,
						handled: handledA,
						value: probe?.value ?? "",
					};
				}

				// Approach A verifiably inserted NOTHING (`unchanged`), so trying B
				// cannot double-insert. B needs no OS clipboard and no focus.
				const fallback = await callTarget<{
					handled?: boolean;
					value?: string;
				}>(DISPATCH_PASTE_EVENT_FUNCTION, [text, html]);
				return {
					via: "paste_event",
					trusted: false,
					handled: fallback?.handled === true,
					value: String(fallback?.value ?? ""),
				};
			} finally {
				await callTarget<boolean>(CLEANUP_PASTE_PROBE_FUNCTION).catch(
					() => undefined,
				);
			}
		});
	} finally {
		if (wroteClipboard) {
			clipboardRestored = await restoreClipboard(api, snapshot, text);
		} else {
			clipboardRestored = true;
		}
	}
	return { ...outcome, clipboard_restored: clipboardRestored };
}
