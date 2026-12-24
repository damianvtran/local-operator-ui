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
};

export const CanvasLinkToolbar: FC<CanvasLinkToolbarProps> = ({
	editorRef,
	containerRef,
	scrollerRef,
	documentPath,
	pane,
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
	 * "Copied" is a property of the PRESS, not of the strip: it remembers which
	 * anchor it copied, so pointing at a second link (a new subject) already
	 * shows that link's own unpressed state without an effect resetting a flag.
	 */
	const [copiedSubject, setCopiedSubject] = useState<Element | null>(null);
	const copied = subject !== null && copiedSubject === subject;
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

	useEffect(() => {
		const container = containerRef.current;
		const editor = editorRef.current;
		if (!container || !editor) return;
		const clearDwell = () => {
			if (dwellRef.current !== null) {
				clearTimeout(dwellRef.current);
				dwellRef.current = null;
			}
		};
		const clearSubject = () => {
			setSubject((previous) => (previous === null ? previous : null));
		};
		/*
		 * The link an event is about: an anchor inside the editor whose raw href
		 * the resolver can act on. `other` is not a subject, so hovering a
		 * `mailto:` link raises nothing and hides a strip that was up for a
		 * neighbour.
		 */
		const linkAt = (eventTarget: EventTarget | null): Element | null => {
			const element = eventTarget instanceof Element ? eventTarget : null;
			const anchor = element?.closest("a[href]") ?? null;
			if (!anchor || !editor.contains(anchor)) return null;
			const resolved = resolveCanvasHref(
				anchor.getAttribute("href"),
				documentPath,
			);
			return resolved && resolved.kind !== "other" ? anchor : null;
		};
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
				setSubject((previous) => (previous === link ? previous : link));
			}, HOVER_DWELL_MS);
		};
		const onTheWayToStrip = (x: number, y: number): boolean => {
			const anchor = subjectRef.current;
			if (!anchor || !editor.contains(anchor)) return false;
			const strip = container.querySelector(`[${LINK_TOOLBAR_ATTR}]`);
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
			const eventTarget = event.target as Element | null;
			/* The pointer on the strip is still the reader pointing at the link. */
			if (eventTarget?.closest(`[${LINK_TOOLBAR_ATTR}]`)) return;
			const link = linkAt(eventTarget);
			/* The gap between the anchor and its strip is on the way to a button. */
			if (!link && onTheWayToStrip(event.clientX, event.clientY)) return;
			revealAfterDwell(link);
		};
		const onPointerOut = (event: PointerEvent) => {
			const related = event.relatedTarget as Node | null;
			if (related && container.contains(related)) return;
			if (onTheWayToStrip(event.clientX, event.clientY)) return;
			revealAfterDwell(null);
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
		 * ESCAPE DISMISSES THE STRIP, on the document because the pointer moved
		 * nothing but the cursor: focus is wherever the reader left it - usually
		 * inside the editor or on the body - and neither is inside the strip.
		 */
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || subjectRef.current === null) return;
			clearDwell();
			clearSubject();
		};
		container.addEventListener("pointerover", onPointerOver);
		container.addEventListener("pointerout", onPointerOut);
		document.addEventListener("selectionchange", onSelectionChange);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			clearDwell();
			container.removeEventListener("pointerover", onPointerOver);
			container.removeEventListener("pointerout", onPointerOut);
			document.removeEventListener("selectionchange", onSelectionChange);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [containerRef, editorRef, documentPath]);

	/*
	 * WHERE THE STRIP SITS: above the link, flipped below when there is no room,
	 * clamped to the editor's scroll viewport (intersected with the window),
	 * hidden when the link's line has left it. `placeQuoteControl` owns all four
	 * rules (see `quote-anchor.ts`); this only converts its viewport coordinates
	 * into the editor's relative container, which is the strip's own origin.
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
	}, [containerRef, editorRef, scrollerRef]);

	useLayoutEffect(() => {
		if (!subject) {
			setPlacement((previous) => (previous === null ? previous : null));
			return;
		}
		// Re-measure when the matrix changes the strip's own width (a probe answer
		// landing, the "Copied" label).
		void model;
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
	}, [subject, model, measure, editorRef, scrollerRef]);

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
		>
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
