/**
 * The hover toolbar over a link in the canvas's WYSIWYG markdown editor.
 *
 * WHAT IT IS. The same strip the canonical transcript raises over a link -
 * `FloatingToolbar` chrome, the labels, icons and per-state matrix from
 * `link-actions.ts` - minus Quote and Speak, which are transcript actions with
 * nothing to stage them into here. A URL gets Copy link + Open in browser, a
 * local file gets Copy path + Open in canvas (when a pane has a viewer for it) +
 * Open in default app + Open folder, a missing path says why instead of
 * offering a press that would do nothing, and `other` raises nothing at all.
 *
 * NOTHING IS WRITTEN INTO THE EDITOR'S DOM. The contentEditable root is an undo
 * scope (`data-undo-scope`), and its undo manager counts ANY attribute mutation
 * in the subtree as a content change - so the anchor is classified at
 * interaction time from its raw `href` attribute, exactly as the click handler
 * does, and the strip is a sibling of the editor rather than a mark on it. The
 * subject is the anchor ELEMENT itself (not an href, not an index): two links
 * can name the same path, and the probe's liveness is the resolved path's, not
 * the spelling's.
 *
 * WHY THE PLACEMENT IS READ FROM THE SAME PRIMITIVE AS THE TRANSCRIPT'S LINK
 * TOOLBAR. `placeQuoteControl` owns above-by-default, the below flip, the clamp
 * to the scroll viewport and the hide when the link's line scrolls out; it is a
 * pure function of boxes, so the canvas gets the same geometry without a second
 * copy of the rules, and the suite can stub the boxes the way the transcript's
 * does.
 *
 * THE POINTER MAY CROSS THE GAP to the strip without dismissing it: the strip is
 * placed 8px clear of the anchor, and the element under the pointer in that gap
 * is the editor's own root, not the anchor and not the toolbar. The corridor is
 * a function of where the pointer IS (the anchor's and the strip's boxes, each
 * inflated by the clearance plus a couple of pixels of rounding) rather than a
 * timer, so it cannot keep the strip over the prose around the link.
 *
 * A LIVE HIGHLIGHT WINS. The editor already has its own selection strip
 * (`selection-bubble-toolbar.tsx`) for selected text; raising a link strip over
 * the same words would be two toolbars for one gesture, so a non-collapsed
 * selection hides this one and suppresses the pointer's dwell until it collapses.
 *
 * THE KEYBOARD REACHES IT TOO (round 1, design D2). The editor's root is its one
 * tab stop and its anchors are not focusable, so the link under the caret is
 * found from the selection, not from a focus target: `Shift+F10` and the
 * ContextMenu key raise the strip and focus its first button, and `Tab` does the
 * same when the caret is inside a link - except inside a list item, where the
 * editor's own Tab rule (indent) wins. There is no trap: Tab off the last button
 * walks out of the strip, `Shift+Tab` off the first returns to the editor root,
 * and Escape closes the strip and hands focus back to the editor root. A strip
 * that holds focus is the keyboard's: pointer movement neither dismisses it nor
 * swaps its subject, and clearing a subject a focused strip holds hands focus to
 * the editor root rather than unmounting the focused button to `<body>`.
 */

import {
	QUOTE_CONTROL_GAP,
	placeQuoteControl,
} from "@features/chat/canonical/quote-anchor";
import { FloatingToolbar } from "@shared/components/common/floating-toolbar";
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	AppWindow,
	Check,
	Copy,
	ExternalLink,
	File as FileIcon,
	FolderOpen,
	PanelRightOpen,
	Pencil,
} from "lucide-react";
import type { FC, ReactNode, RefObject } from "react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { resolveCanvasHref } from "../../../utils/canvas-link-target";
import type { CanvasPane } from "../../../utils/canvas-pane";
import {
	HOVER_DWELL_MS,
	LINK_TOOLBAR_ATTR,
	type LinkActionId,
	canvasActionFor,
	hasHighlight,
	linkToolbarModel,
	probeStateFor,
	probeTarget,
} from "../../../utils/link-actions";
import {
	copyTarget,
	openLocalTarget,
	openTarget,
	revealLocalTarget,
} from "../../../utils/link-open";
import { opensInCanvas } from "../../../utils/open-in-canvas";

/** The same rounding margin the transcript's corridor adds on top of the gap. */
const CORRIDOR_MARGIN_PX = 2;

/**
 * The block boxes a link can sit in, for the mid-row placement rule.
 *
 * A link can begin anywhere in a block, so the placement needs the block's own
 * top: the transcript passes its row element to `placeQuoteControl` and flips a
 * link that is not on the row's first line BELOW itself (round 1, design D2, UX
 * U6). The canvas has no row element - every block in the document is one - so
 * the nearest block ancestor plays that part, falling back to the editor root.
 */
const LINK_ROW_SELECTOR =
	"p,li,h1,h2,h3,h4,h5,h6,blockquote,td,th,dt,dd,pre,figcaption";

/** The strip's own marker, as a selector. */
const LINK_TOOLBAR_SELECTOR = `[${LINK_TOOLBAR_ATTR}]`;

/** The actions a canvas link strip can carry: the model's minus Quote. */
type StripActionId = Exclude<LinkActionId, "quote">;

/** The strip's offset inside the editor's relative container, in the container's coordinates. */
type StripPlacement = {
	top: number;
	left: number;
	placement: "above" | "below";
};

export type CanvasLinkToolbarProps = {
	/** The contentEditable root: its anchors are the subjects, and pointer events bubble here. */
	editorRef: RefObject<HTMLElement>;
	/** The `relative` container the strip is positioned in; the editor is its child. */
	containerRef: RefObject<HTMLElement>;
	/** The editor's scroll viewport: the strip is clamped inside it. */
	scrollerRef: RefObject<HTMLElement>;
	/** The document's own path, the root a relative href resolves against. */
	documentPath: string | undefined;
	/** The canvas this editor is hosted in - the one surface a press can open a document into. */
	pane: CanvasPane;
	/**
	 * An Edit press: the editor puts the selection on this anchor's text and opens
	 * the link dialog pre-filled from it, so the anchor can be rewritten in place.
	 */
	onEditLink: (anchor: Element) => void;
};

export const CanvasLinkToolbar: FC<CanvasLinkToolbarProps> = ({
	editorRef,
	containerRef,
	scrollerRef,
	documentPath,
	pane,
	onEditLink,
}) => {
	useI18nLocale();
	const [subject, setSubject] = useState<Element | null>(null);
	/*
	 * The published subject, for the callbacks that read it between renders (the
	 * corridor, the placement measure and the Escape listener) without being
	 * rebuilt on every state change.
	 */
	const subjectRef = useRef<Element | null>(null);
	subjectRef.current = subject;
	const [placement, setPlacement] = useState<StripPlacement | null>(null);
	const stripRef = useRef<HTMLDivElement>(null);
	/*
	 * "Copied" belongs to the link it was pressed on AND to that visit: it remembers
	 * which anchor it copied, so pointing at a second link already shows that link's
	 * own unpressed state, and publishing a subject clears it - without that reset,
	 * hovering A, copying it, hovering B and coming back to A would greet the
	 * reader with "Copied" and no press behind it (the transcript's toolkit resets
	 * on a new target too, `link-toolkit.tsx`).
	 */
	const [copiedSubject, setCopiedSubject] = useState<Element | null>(null);
	const copied = subject !== null && copiedSubject === subject;
	/*
	 * THE ONE PLACE THE SUBJECT IS PUBLISHED, so the copied state cannot outlive
	 * the visit it was made in: every show and every clear goes through here.
	 */
	const publishSubject = useCallback((next: Element | null) => {
		setSubject((previous) => (previous === next ? previous : next));
		setCopiedSubject((previous) => (previous === null ? previous : null));
	}, []);
	/*
	 * A re-render trigger for a probe answer landing. The answer itself is read
	 * from `link-actions`'s cache during render rather than copied into local
	 * state: the cache is the one session-wide record of what the disk said, and
	 * a copy here would paint the previous link's matrix for a frame after the
	 * subject changed.
	 */
	const [, setProbeTick] = useState(0);

	/*
	 * Classification happens HERE, at interaction time, from the anchor's RAW
	 * `href` attribute - never its `.href` property (Chromium resolves that
	 * against the renderer's base URL), and never a mark written into the undo
	 * scope.
	 */
	const href = subject?.getAttribute("href") ?? null;
	const target = subject ? resolveCanvasHref(href, documentPath) : null;
	const probeKey = target && target.kind === "file" ? target.target : null;
	const probe = probeKey === null ? null : (probeStateFor(probeKey) ?? null);
	const kind = target?.kind ?? "other";
	/*
	 * `kind === "file"` is part of the question, not a repetition of it: a URL
	 * like `https://example.com/paper.pdf` has a viewer by extension and would
	 * otherwise ask for the canvas mark on a button whose label is Open in
	 * browser (the same guard the transcript's strip carries).
	 */
	const canOpenInCanvas =
		kind === "file" && target !== null && opensInCanvas(pane, target.target);
	const canvasAction =
		target !== null &&
		canvasActionFor({
			target: target.target,
			isDirectory: probe?.exists === true && !probe.isFile,
			probe,
			canOpenInCanvas,
		});
	const model =
		target && target.kind !== "other"
			? linkToolbarModel({
					kind: target.kind,
					target: target.target,
					probe,
					// The canvas editor has nothing to stage a quote into; the strip's
					// other actions are the whole offer.
					quotable: false,
					canOpenInCanvas,
					omitQuote: true,
				})
			: null;

	/*
	 * THE MATRIX AS A PRIMITIVE, for the placement effect's dependency list: the
	 * ids and the reason note are what change the strip's own width, and the model
	 * object itself is rebuilt on every render (round 1, design D4).
	 */
	const modelKey = model
		? `${model.actions.map((entry) => entry.id).join("|")}|${model.note ?? ""}`
		: "";

	/*
	 * LIVENESS IS ASKED FOR THE RESOLVED PATH, through the same cache and
	 * `window.api.probeFiles` bridge the transcript uses. No bridge at all
	 * (Storybook, browser development) leaves the answer unknown, which the model
	 * reads optimistically - the full matrix rather than a guess that a path the
	 * reader can see does not exist.
	 */
	useEffect(() => {
		if (probeKey === null || !subject) return;
		if (probeStateFor(probeKey) !== undefined) return;
		let live = true;
		void probeTarget(probeKey, window.api?.probeFiles).then(() => {
			if (live) setProbeTick((tick) => tick + 1);
		});
		return () => {
			live = false;
		};
	}, [probeKey, subject]);

	/*
	 * THE POINTER'S SUBJECT AND ITS DWELL.
	 *
	 * `HOVER_DWELL_MS` is the transcript's own constant: short enough to read as
	 * the pointer arriving, long enough that a sweep across a paragraph of paths
	 * raises nothing. Arriving at a link waits; leaving one (or moving to prose)
	 * clears at once, so the strip a reader sees always belongs to the link the
	 * pointer has stopped on. One strip at a time is a property of this single
	 * instance rather than of several links agreeing with each other.
	 */
	const dwellRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const hoveredRef = useRef<Element | null>(null);
	/*
	 * A keyboard raise asks for focus as well as a subject; the request is
	 * honoured once the strip is on screen (see the layout effect below), because
	 * a strip that has not been placed yet is `invisible` and cannot take focus.
	 */
	const pendingFocusRef = useRef(false);
	/* The current placement, for the listeners without re-subscribing on it. */
	const placementRef = useRef<StripPlacement | null>(null);
	placementRef.current = placement;

	const clearDwell = useCallback(() => {
		if (dwellRef.current !== null) {
			clearTimeout(dwellRef.current);
			dwellRef.current = null;
		}
	}, []);

	/*
	 * CLEARING THE SUBJECT HANDS FOCUS BACK TO THE EDITOR FIRST when the strip is
	 * holding it: the strip unmounts on the next render, and a focused button
	 * that unmounts drops focus on `<body>` - out of the document the reader was
	 * editing (round 1, design D2). The editor root is the editor's one tab stop
	 * (its anchors are not focusable), so that is where focus goes.
	 */
	const clearSubject = useCallback(() => {
		pendingFocusRef.current = false;
		const active = document.activeElement;
		if (active && stripRef.current?.contains(active)) {
			editorRef.current?.focus();
		}
		publishSubject(null);
	}, [editorRef, publishSubject]);

	/* Dismiss for the strip's own handlers: the dwell and the hover request go too. */
	const dismiss = useCallback(() => {
		clearDwell();
		hoveredRef.current = null;
		clearSubject();
	}, [clearDwell, clearSubject]);

	useEffect(() => {
		const container = containerRef.current;
		const editor = editorRef.current;
		if (!container || !editor) return;
		/*
		 * The link a node is in: an anchor inside the editor whose raw href the
		 * resolver can act on. `other` is not a subject, so hovering a `mailto:`
		 * link raises nothing and hides a strip that was up for a neighbour.
		 */
		const linkOf = (node: Node | null): Element | null => {
			const element =
				node instanceof Element ? node : (node?.parentElement ?? null);
			const anchor = element?.closest("a[href]") ?? null;
			if (!anchor || !editor.contains(anchor)) return null;
			const resolved = resolveCanvasHref(
				anchor.getAttribute("href"),
				documentPath,
			);
			return resolved && resolved.kind !== "other" ? anchor : null;
		};
		const linkAt = (eventTarget: EventTarget | null): Element | null =>
			eventTarget instanceof Node ? linkOf(eventTarget) : null;
		/*
		 * A key event's target is the focused element, but a listener on the
		 * document also sees events dispatched ON the document itself - which is
		 * not an Element and has no `closest`.
		 */
		const closestTo = (
			eventTarget: EventTarget | null,
			selector: string,
		): Element | null =>
			eventTarget instanceof Element ? eventTarget.closest(selector) : null;
		/*
		 * THE LINK UNDER THE CARET. The editor's root is its one tab stop, so the
		 * keyboard's keys arrive with the root as their target and the SELECTION
		 * is what says where the reader is; both ends of the range have to sit in
		 * the same anchor, so a selection that merely starts in a link is not a
		 * link the reader is on.
		 */
		const caretLink = (): Element | null => {
			const selection = window.getSelection();
			if (!selection || selection.rangeCount === 0) return null;
			const range = selection.getRangeAt(0);
			const start = linkOf(range.startContainer);
			return start !== null && linkOf(range.endContainer) === start
				? start
				: null;
		};
		const stripHasFocus = (): boolean => {
			const active = document.activeElement;
			return active !== null && stripRef.current?.contains(active) === true;
		};
		const stripButtons = (): HTMLButtonElement[] =>
			Array.from(
				stripRef.current?.querySelectorAll<HTMLButtonElement>(
					"button:not([disabled])",
				) ?? [],
			);
		const revealAfterDwell = (link: Element | null) => {
			clearDwell();
			hoveredRef.current = link;
			if (!link) {
				clearSubject();
				return;
			}
			/* The editor's own selection strip owns a live highlight. */
			if (hasHighlight()) return;
			if (subjectRef.current === link) return;
			dwellRef.current = setTimeout(() => {
				dwellRef.current = null;
				if (hoveredRef.current !== link || hasHighlight()) return;
				publishSubject(link);
			}, HOVER_DWELL_MS);
		};
		/*
		 * THE KEYBOARD'S OWN RAISE. It skips the dwell and the highlight hold:
		 * the reader asked for this link's actions on purpose, and a strip that
		 * answered a key by waiting 120ms would feel like a missed keypress.
		 */
		const raiseForKeyboard = (link: Element) => {
			clearDwell();
			hoveredRef.current = link;
			if (subjectRef.current === link && placementRef.current) {
				const [first] = stripButtons();
				if (first) {
					first.focus();
					return;
				}
			}
			pendingFocusRef.current = true;
			publishSubject(link);
		};
		const onTheWayToStrip = (x: number, y: number): boolean => {
			const anchor = subjectRef.current;
			if (!anchor || !editor.contains(anchor)) return false;
			const strip = container.querySelector(LINK_TOOLBAR_SELECTOR);
			const by = QUOTE_CONTROL_GAP + CORRIDOR_MARGIN_PX;
			for (const element of [anchor, strip]) {
				if (!element) continue;
				const box = element.getBoundingClientRect();
				/* jsdom has no layout: a 0x0 box would hold a subject on a 0,0 pointer. */
				if (box.width <= 0 || box.height <= 0) continue;
				if (
					x >= box.left - by &&
					x <= box.right + by &&
					y >= box.top - by &&
					y <= box.bottom + by
				) {
					return true;
				}
			}
			return false;
		};
		const onPointerOver = (event: PointerEvent) => {
			/*
			 * A strip that holds the keyboard's focus belongs to the keyboard: the
			 * pointer wandering past must not swap its subject under the focused
			 * button (round 1, design D2).
			 */
			if (stripHasFocus()) return;
			const eventTarget = event.target as Element | null;
			/* The pointer on the strip is still the reader pointing at the link. */
			if (closestTo(event.target, LINK_TOOLBAR_SELECTOR)) return;
			const link = linkAt(eventTarget);
			/* The gap between the anchor and its strip is on the way to a button. */
			if (!link && onTheWayToStrip(event.clientX, event.clientY)) return;
			revealAfterDwell(link);
		};
		const onPointerOut = (event: PointerEvent) => {
			if (stripHasFocus()) return;
			const related = event.relatedTarget as Node | null;
			if (related && container.contains(related)) return;
			/*
			 * LEAVING THE WINDOW (`relatedTarget` null) IS NOT ON THE WAY TO THE
			 * STRIP: the pointer is over nothing at all, and the corridor - which
			 * tests the anchor's own box too - would read the link it just left as
			 * still being on it, leaving the strip up until the pointer returned
			 * (round 1, NIT 2).
			 */
			if (related !== null && onTheWayToStrip(event.clientX, event.clientY)) {
				return;
			}
			revealAfterDwell(null);
		};
		/*
		 * FOCUS LEAVING THE STRIP DISMISSES IT. The keyboard tabbed into it, so the
		 * subject is the keyboard's until the reader walks away (Tab past the last
		 * button) or acts (Escape, a press). A `relatedTarget` still inside the
		 * strip is just the next button - not leaving.
		 */
		const onFocusOut = (event: FocusEvent) => {
			const strip = stripRef.current;
			const target = event.target as Node | null;
			if (!strip || !target || !strip.contains(target)) return;
			const related = event.relatedTarget as Node | null;
			if (related && strip.contains(related)) return;
			clearSubject();
		};
		/*
		 * A NON-COLLAPSED SELECTION HIDES THE STRIP. The editor's own selection
		 * strip takes over from selected text, and a hover strip offering Copy
		 * over a growing drag would sit on the one surface that repaints while the
		 * reader drags.
		 */
		const onSelectionChange = () => {
			if (!hasHighlight()) return;
			clearDwell();
			clearSubject();
		};
		/*
		 * THE KEYBOARD'S KEYS, on the container because both the editor's root and
		 * the strip are inside it.
		 *
		 * Inside the strip, `Shift+Tab` off the FIRST button returns to the editor
		 * root: left to the browser it would walk backwards into the document
		 * behind the editor, since the strip is rendered after the editable root.
		 * A forward Tab off the LAST button is left to the browser on purpose - the
		 * strip is the last control in the editor's wrapper, so the default walks
		 * out of the editor's controls instead of trapping the keyboard in it.
		 *
		 * On the editor, `Shift+F10` and the ContextMenu key raise the link under
		 * the caret and focus its first button, and `Tab` does the same when the
		 * caret is inside a link - EXCEPT in a list item, where the editor's own Tab
		 * rule (indent, `wysiwyg-markdown-editor.tsx`) wins, so a link inside a
		 * list keeps indenting.
		 */
		const onContainerKeyDown = (event: KeyboardEvent) => {
			const target = event.target as Element | null;
			if (closestTo(event.target, LINK_TOOLBAR_SELECTOR)) {
				if (event.key === "Tab" && event.shiftKey) {
					const [first] = stripButtons();
					if (first && first === target) {
						event.preventDefault();
						editor.focus();
					}
				}
				return;
			}
			if (event.key === "Tab") {
				if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
					return;
				}
				const link = caretLink();
				if (!link || link.closest("li")) return;
				event.preventDefault();
				raiseForKeyboard(link);
				return;
			}
			const asked =
				event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
			if (!asked) return;
			const link = caretLink();
			if (!link) return;
			event.preventDefault();
			raiseForKeyboard(link);
		};
		/*
		 * ESCAPE DISMISSES THE STRIP, on the document because the pointer moved
		 * nothing but the cursor: focus is wherever the reader left it - usually
		 * inside the editor or on the body - and neither is inside the strip. A
		 * strip that HAS focus answers Escape itself (its own `onKeyDown`), so
		 * this listener leaves keys whose target is inside the strip alone.
		 */
		const onDocumentKeyDown = (event: KeyboardEvent) => {
			if (closestTo(event.target, LINK_TOOLBAR_SELECTOR)) return;
			if (event.key !== "Escape" || subjectRef.current === null) return;
			clearDwell();
			clearSubject();
		};
		container.addEventListener("pointerover", onPointerOver);
		container.addEventListener("pointerout", onPointerOut);
		container.addEventListener("focusout", onFocusOut);
		container.addEventListener("keydown", onContainerKeyDown);
		document.addEventListener("selectionchange", onSelectionChange);
		document.addEventListener("keydown", onDocumentKeyDown);
		return () => {
			clearDwell();
			container.removeEventListener("pointerover", onPointerOver);
			container.removeEventListener("pointerout", onPointerOut);
			container.removeEventListener("focusout", onFocusOut);
			container.removeEventListener("keydown", onContainerKeyDown);
			document.removeEventListener("selectionchange", onSelectionChange);
			document.removeEventListener("keydown", onDocumentKeyDown);
		};
	}, [
		containerRef,
		editorRef,
		documentPath,
		clearDwell,
		clearSubject,
		publishSubject,
	]);

	/*
	 * WHERE THE STRIP SITS: above the link, flipped below when there is no room or
	 * when the link is not on its block's first line, clamped to the editor's
	 * scroll viewport (intersected with the window), hidden when the link's line
	 * has left it. `placeQuoteControl` owns all four rules (see
	 * `quote-anchor.ts`); this only converts its viewport coordinates into the
	 * editor's relative container, which is the strip's own origin.
	 */
	const measure = useCallback(() => {
		const editor = editorRef.current;
		const container = containerRef.current;
		const strip = stripRef.current;
		const anchor = subjectRef.current;
		if (!editor || !container || !strip) {
			setPlacement((previous) => (previous === null ? previous : null));
			return;
		}
		/*
		 * THE ANCHOR CAN BE DETACHED. An external change to the file repaints the
		 * editor's body from `content`, replacing every node under the root while
		 * the strip is still up: the subject would point at an anchor that no
		 * longer exists, and the strip would stay mounted (invisible) with the old
		 * link's label until the next pointer move (round 1, NIT 1). Dropping the
		 * subject here is what closes it.
		 */
		if (anchor && !anchor.isConnected) {
			clearSubject();
			setPlacement((previous) => (previous === null ? previous : null));
			return;
		}
		if (!anchor || !editor.contains(anchor)) {
			setPlacement((previous) => (previous === null ? previous : null));
			return;
		}
		const containerRect = container.getBoundingClientRect();
		const scrollerRect = (
			scrollerRef.current ?? container
		).getBoundingClientRect();
		const lines = Array.from(anchor.getClientRects(), (rect) => ({
			top: rect.top,
			left: rect.left,
			right: rect.right,
			bottom: rect.bottom,
		}));
		/*
		 * THE BLOCK THE LINK IS IN, for the transcript's mid-row rule (round 1,
		 * design D1): a link that does not begin on its block's first line is placed
		 * BELOW itself, because 8px above it would cover the line of prose before
		 * it - the same rule `placeQuoteControl` holds for the transcript's rows,
		 * and the reason `belowWhenOffFirstLine` exists there.
		 */
		const row = anchor.closest(LINK_ROW_SELECTOR) ?? editor;
		const rowRect = row.getBoundingClientRect();
		const placed = placeQuoteControl({
			lines,
			container: {
				top: scrollerRect.top,
				left: scrollerRect.left,
				right: scrollerRect.right,
				bottom: scrollerRect.bottom,
			},
			viewport: {
				top: 0,
				left: 0,
				right: window.innerWidth,
				bottom: window.innerHeight,
			},
			// Measured from the strip itself: its width comes from the buttons the
			// matrix offered, so a hard-coded pair would be a second definition of it.
			size: { width: strip.offsetWidth, height: strip.offsetHeight },
			row: {
				top: rowRect.top,
				left: rowRect.left,
				right: rowRect.right,
				bottom: rowRect.bottom,
			},
			belowWhenOffFirstLine: true,
		});
		const next: StripPlacement | null = placed
			? {
					top: placed.top - containerRect.top,
					left: placed.left - containerRect.left,
					placement: placed.placement,
				}
			: null;
		setPlacement((previous) =>
			previous === next ||
			(previous &&
				next &&
				previous.top === next.top &&
				previous.left === next.left &&
				previous.placement === next.placement)
				? previous
				: next,
		);
	}, [containerRef, editorRef, scrollerRef, clearSubject]);

	useLayoutEffect(() => {
		if (!subject) {
			setPlacement((previous) => (previous === null ? previous : null));
			return;
		}
		// Re-measure when the matrix changes the strip's own width (a probe answer
		// landing, the "Copied" label). The key is a primitive: `model` is a fresh
		// object every render, and listing it here tore down and re-subscribed the
		// scroll listener, the resize listener and both ResizeObservers on every
		// render (round 1, design D4).
		void modelKey;
		measure();
		let frame = 0;
		const schedule = () => {
			if (frame) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				measure();
			});
		};
		document.addEventListener("scroll", schedule, true);
		window.addEventListener("resize", schedule);
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(schedule);
		const scroller = scrollerRef.current;
		if (observer) {
			if (scroller) observer.observe(scroller);
			if (editorRef.current) observer.observe(editorRef.current);
		}
		return () => {
			if (frame) cancelAnimationFrame(frame);
			document.removeEventListener("scroll", schedule, true);
			window.removeEventListener("resize", schedule);
			observer?.disconnect();
		};
	}, [subject, modelKey, measure, editorRef, scrollerRef]);

	/*
	 * KEYBOARD RAISE FOCUSES THE FIRST BUTTON, once the strip is on screen: a
	 * strip that has no placement yet carries `invisible`, which is out of the tab
	 * order and cannot take focus, so the request waits for the measure that
	 * placed it. A raise whose link is scrolled out of the viewport never gets a
	 * placement and therefore never steals focus.
	 */
	useLayoutEffect(() => {
		if (!pendingFocusRef.current || !subject || !placement) return;
		pendingFocusRef.current = false;
		stripRef.current
			?.querySelector<HTMLButtonElement>("button:not([disabled])")
			?.focus();
	}, [subject, placement]);

	if (!model || !target) return null;

	const handleCopy = async () => {
		if (await copyTarget(target.target)) setCopiedSubject(subject);
	};

	/*
	 * The canvas first when the app can show this path, the OS after it - the
	 * same order, refusal and cache drop as the transcript's strip, so a press
	 * that failed re-derives the matrix instead of repeating a stale answer.
	 */
	const handleOpen = async () => {
		if (target.kind === "url") {
			await openTarget(target.kind, target.target);
			return;
		}
		if (canvasAction && (await pane.openInCanvas(target.target))) return;
		if (!(await openTarget(target.kind, target.target))) {
			setProbeTick((tick) => tick + 1);
		}
	};
	const handleOpenDefaultApp = async () => {
		if (!(await openLocalTarget(target.target))) {
			setProbeTick((tick) => tick + 1);
		}
	};
	const handleOpenFolder = async () => {
		if (!(await revealLocalTarget(target.target))) {
			setProbeTick((tick) => tick + 1);
		}
	};
	/*
	 * EDIT LINK (round 1, design D3). A click on a link opens it now, so the
	 * pointer no longer drops the caret inside one and there is no other visible
	 * way to edit a destination. The strip - and only this strip, the transcript
	 * has no editable document under it - leads with this press: the editor takes
	 * the selection over the anchor's text and opens the link dialog on its raw
	 * `href`. The dismiss comes first so the editor, not the unmounting button,
	 * holds focus when the dialog opens.
	 */
	const editLabel = t("ui.chat.canonical.link_actions.edit_link");
	const handleEdit = () => {
		const anchor = subjectRef.current;
		if (!anchor) return;
		dismiss();
		onEditLink(anchor);
	};

	const icons: Record<StripActionId, ReactNode> = {
		copy: copied ? <Check /> : <Copy />,
		// The mark follows the label: the canvas panel when the press opens the
		// document here, the browser's own window for a URL, a file for the OS.
		open: canvasAction ? (
			<PanelRightOpen />
		) : kind === "url" ? (
			<ExternalLink />
		) : (
			<FileIcon />
		),
		"open-default": <AppWindow />,
		"open-folder": <FolderOpen />,
	};
	const presses: Record<StripActionId, () => void> = {
		copy: () => {
			void handleCopy();
		},
		open: () => {
			void handleOpen();
		},
		"open-default": () => {
			void handleOpenDefaultApp();
		},
		"open-folder": () => {
			void handleOpenFolder();
		},
	};

	return (
		<FloatingToolbar
			{...{ [LINK_TOOLBAR_ATTR]: "" }}
			ref={stripRef}
			label={model.label}
			className={cn("absolute z-20", !placement && "invisible")}
			style={
				placement ? { top: placement.top, left: placement.left } : undefined
			}
			/*
			 * ESCAPE INSIDE THE STRIP closes it and hands focus back to the editor
			 * root, the editor's one tab stop (its anchors are not focusable).
			 * `preventDefault` first: the app has its own Escape and the strip was
			 * the thing the reader was in. A pointer press never takes focus into
			 * the strip at all - `FloatingToolbar` cancels `mousedown` - so the
			 * strip a mouse raised is dismissed by pointer-out as before, and the
			 * focus this hands back is the keyboard's.
			 */
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.preventDefault();
				dismiss();
				editorRef.current?.focus();
			}}
		>
			{/*
			 * The canvas's own leading affordance, rendered beside the model's matrix
			 * rather than inside it: how to EDIT a link is a property of this surface
			 * (a document whose text can be rewritten), not of the target. The
			 * transcript's strip, which shares `linkToolbarModel`, keeps its matrix
			 * byte-identical.
			 */}
			<Tooltip
				content={editLabel}
				side={placement?.placement === "below" ? "bottom" : "top"}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={editLabel}
					className="text-ink-dim hover:bg-accent-wash hover:text-accent"
					onClick={handleEdit}
				>
					<Pencil />
				</Button>
			</Tooltip>
			{model.actions.map((action) => {
				// `omitQuote` makes this unreachable; the guard is the type narrowing.
				if (action.id === "quote") return null;
				const id: StripActionId = action.id;
				return (
					<Tooltip
						key={id}
						content={
							id === "copy" && copied
								? t("ui.common.actions.copied")
								: action.label
						}
						side={placement?.placement === "below" ? "bottom" : "top"}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={
								id === "copy" && copied
									? t("ui.common.actions.copied")
									: action.label
							}
							className="text-ink-dim hover:bg-accent-wash hover:text-accent"
							onClick={presses[id]}
						>
							{icons[id]}
						</Button>
					</Tooltip>
				);
			})}
			{/*
			 * The reason, when there is one, in the strip rather than behind a
			 * disabled button: the reader is told the path names nothing (or is too
			 * large for the canvas), truncated to keep the strip a strip, with the
			 * whole sentence as its title.
			 */}
			{model.note && (
				<span
					className="max-w-56 truncate ps-1 text-ink-dim text-meta"
					title={model.noteTitle ?? model.note}
				>
					{model.note}
				</span>
			)}
		</FloatingToolbar>
	);
};
