import { cn } from "@shared/lib/utils";
import {
	type MutableRefObject,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { QuoteChip } from "./quote-chip";
import {
	QUOTE_DRAG_MIME,
	type QuoteSpan,
	quotePaintPlan,
} from "./quote-composer";

/** Minimum visible strip (px) required before a chip and its `x` control render. */
const CHIP_MIN_VISIBLE_STRIP_PX = 6;

/** CSS custom property carrying scrollable range to `lo-quote-chips-scroll`. */
const SCROLL_RANGE_VAR = "--lo-quote-scroll-range";

/** Attribute written on mirror runs currently covered by an opaque chip. */
export const QUOTE_CHIPPED_ATTR = "data-quote-chipped";

type QuoteChipBox = {
	planIndex: number;
	left: number;
	top: number;
	width: number;
	height: number;
};

const sameBoxes = (
	a: readonly QuoteChipBox[],
	b: readonly QuoteChipBox[],
): boolean =>
	a.length === b.length &&
	a.every((box, i) => {
		const other = b[i];
		return (
			other !== undefined &&
			box.planIndex === other.planIndex &&
			box.left === other.left &&
			box.top === other.top &&
			box.width === other.width &&
			box.height === other.height
		);
	});

/**
 * Union all client rects of an inline run iff they lie on a single visual line
 * (within 2px top/bottom tolerance). Bidi text (e.g. Urdu inside an LTR quote
 * marker) splits one unwrapped visual line into multiple `getClientRects()`
 * fragments; unioning them keeps the chip painted, while truly multi-line
 * wrapped runs return `null` and fall back to the mirror's wash.
 */
function measureSingleLineRun(run: HTMLElement): {
	left: number;
	right: number;
	top: number;
	bottom: number;
	width: number;
	height: number;
} | null {
	const rects = run.getClientRects();
	if (rects.length === 0) return null;
	const first = rects[0];
	let minLeft = first.left;
	let maxRight = first.right;
	let minTop = first.top;
	let maxBottom = first.bottom;
	for (let i = 1; i < rects.length; i += 1) {
		const r = rects[i];
		if (
			Math.abs(r.top - first.top) >= 2 ||
			Math.abs(r.bottom - first.bottom) >= 2
		) {
			return null;
		}
		if (r.left < minLeft) minLeft = r.left;
		if (r.right > maxRight) maxRight = r.right;
		if (r.top < minTop) minTop = r.top;
		if (r.bottom > maxBottom) maxBottom = r.bottom;
	}
	return {
		left: minLeft,
		right: maxRight,
		top: minTop,
		bottom: maxBottom,
		width: maxRight - minLeft,
		height: maxBottom - minTop,
	};
}

export type QuoteChipLayerProps = {
	text: string;
	spans: readonly QuoteSpan[];
	mirrorRef: MutableRefObject<HTMLDivElement | null>;
	fieldRef: RefObject<HTMLTextAreaElement | null>;
	/** Active textarea selection so chips spanned by a selection highlight. */
	fieldSelection: { start: number; end: number };
	/** True while the textarea itself holds focus (clears selection outline on Tab/blur). */
	fieldFocused: boolean;
	/** True while the user is dragging a text selection inside the textarea. */
	selectingInField: boolean;
	isInputDisabled: boolean;
	onClear: ((span: QuoteSpan) => void) | null;
	onSelectCaret: (offset: number) => void;
	onSelectSpan: (span: QuoteSpan) => void;
	onDragStartQuote: (span: QuoteSpan) => void;
	onDragEndQuote: () => void;
	onControlUnmounted?: () => void;
	small?: boolean;
};

/**
 * Interactive opaque quote chip overlay aligned to `QuoteOverlay`'s mirror.
 *
 * Mirrors `CredentialChipLayer`'s compositor-driven scroll plane
 * (`overflow-clip` + `--lo-quote-scroll-range`), adding hover tooltips,
 * click-edge caret placement, double-click atomic selection, and native HTML5
 * drag-to-reposition across the `<textarea>`.
 */
export const QuoteChipLayer = ({
	text,
	spans,
	mirrorRef,
	fieldRef,
	fieldSelection,
	fieldFocused,
	selectingInField,
	isInputDisabled,
	onClear,
	onSelectCaret,
	onSelectSpan,
	onDragStartQuote,
	onDragEndQuote,
	onControlUnmounted,
	small = false,
}: QuoteChipLayerProps) => {
	const hasSpans = spans.length > 0;
	const plan = hasSpans ? quotePaintPlan(text, spans) : [];
	const [boxes, setBoxes] = useState<QuoteChipBox[]>([]);
	const [isDraggingQuote, setIsDraggingQuote] = useState(false);
	const dragRafRef = useRef<number | null>(null);
	const planeRef = useRef<HTMLDivElement | null>(null);
	const syncPlaneRef = useRef<(() => void) | null>(null);
	const heldControlRef = useRef<HTMLElement | null>(null);

	useEffect(
		() => () => {
			if (dragRafRef.current !== null) {
				cancelAnimationFrame(dragRafRef.current);
				dragRafRef.current = null;
			}
		},
		[],
	);

	// Return keyboard focus to the textarea if clipping unmounts a focused chip button.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `boxes` is the commit trigger that drops a clipped control.
	useLayoutEffect(() => {
		const held = heldControlRef.current;
		if (held === null) return;
		if (held.isConnected) return;
		heldControlRef.current = null;
		onControlUnmounted?.();
	}, [boxes, onControlUnmounted]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever text, spans, or compact view rung changes.
	useLayoutEffect(() => {
		if (!hasSpans) {
			setBoxes((prev) => (prev.length === 0 ? prev : []));
			return;
		}
		const mirror = mirrorRef.current;
		const field = fieldRef.current;
		if (!mirror || !field) {
			setBoxes((prev) => (prev.length === 0 ? prev : []));
			return;
		}
		const measure = () => {
			const frame = mirror.getBoundingClientRect();
			const rawLineHeight = Number.parseFloat(
				getComputedStyle(field).lineHeight,
			);
			const held = document.activeElement;
			heldControlRef.current =
				held instanceof HTMLElement &&
				held.closest("[data-quote-chips]") !== null
					? held
					: null;
			const next: QuoteChipBox[] = [];
			for (const run of mirror.querySelectorAll<HTMLElement>(
				"[data-quote-run]",
			)) {
				const rect = measureSingleLineRun(run);
				if (rect === null) continue;
				const visibleStrip =
					Math.min(rect.bottom, frame.bottom) - Math.max(rect.top, frame.top);
				if (
					rect.right < frame.left ||
					rect.left > frame.right ||
					visibleStrip < CHIP_MIN_VISIBLE_STRIP_PX
				) {
					continue;
				}
				// Expand vertical coverage slightly inside the field's line box so tall
				// fallback descenders (e.g. Urdu/Arabic) and Chromium's `::selection`
				// highlight band are fully covered beneath the chip while preserving a
				// clean gap between consecutive wrapped lines.
				const lineHeight =
					Number.isFinite(rawLineHeight) && rawLineHeight > 0
						? rawLineHeight
						: rect.height + 5;
				const expandedHeight = Math.min(rect.height + 5, lineHeight - 0.5);
				const extraTop = Math.max(0, (expandedHeight - rect.height) / 2);
				const rawTop =
					mirror.offsetTop + rect.top - frame.top + mirror.scrollTop;
				next.push({
					planIndex: Number(run.dataset.quoteRun),
					left: mirror.offsetLeft + rect.left - frame.left + mirror.scrollLeft,
					top: Math.max(0, rawTop - extraTop),
					width: rect.width,
					height: expandedHeight,
				});
			}
			setBoxes((prev) => (sameBoxes(prev, next) ? prev : next));
		};
		const syncPlane = () => {
			const plane = planeRef.current;
			if (!plane) return;
			plane.style.setProperty(
				SCROLL_RANGE_VAR,
				`${Math.max(0, field.scrollHeight - field.clientHeight)}px`,
			);
			plane.style.translate = `${-field.scrollLeft}px ${-field.scrollTop}px`;
		};
		const onScroll = () => {
			syncPlane();
			measure();
		};
		syncPlaneRef.current = syncPlane;
		measure();
		syncPlane();
		field.addEventListener("scroll", onScroll);
		const observer = new ResizeObserver(onScroll);
		observer.observe(field);
		const rootObserver =
			typeof MutationObserver !== "undefined"
				? new MutationObserver(onScroll)
				: null;
		rootObserver?.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-font-family", "data-font-scale"],
		});
		document.fonts?.addEventListener?.("loadingdone", onScroll);
		return () => {
			field.removeEventListener("scroll", onScroll);
			observer.disconnect();
			rootObserver?.disconnect();
			document.fonts?.removeEventListener?.("loadingdone", onScroll);
			syncPlaneRef.current = null;
		};
	}, [fieldRef, mirrorRef, hasSpans, text, spans, small]);

	// Prime the plane on the commit that mounts it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `boxes` is the mount/update trigger for the plane.
	useLayoutEffect(() => {
		syncPlaneRef.current?.();
	}, [boxes]);

	// Hide mirror wash beneath runs currently covered by an opaque chip.
	useLayoutEffect(() => {
		const mirror = mirrorRef.current;
		if (!mirror) return;
		const chipped = new Set(boxes.map((box) => box.planIndex));
		for (const run of mirror.querySelectorAll<HTMLElement>(
			"[data-quote-run]",
		)) {
			if (chipped.has(Number(run.dataset.quoteRun))) {
				run.setAttribute(QUOTE_CHIPPED_ATTR, "");
			} else {
				run.removeAttribute(QUOTE_CHIPPED_ATTR);
			}
		}
	});
	useLayoutEffect(
		() => () => {
			for (const run of mirrorRef.current?.querySelectorAll(
				`[${QUOTE_CHIPPED_ATTR}]`,
			) ?? []) {
				run.removeAttribute(QUOTE_CHIPPED_ATTR);
			}
		},
		[mirrorRef],
	);

	if (boxes.length === 0) return null;

	const interactive = !selectingInField && !isDraggingQuote;

	return (
		<div
			data-quote-chip-clip=""
			className="pointer-events-none absolute inset-0 overflow-clip"
		>
			<div
				ref={planeRef}
				data-quote-chips=""
				className="pointer-events-none absolute inset-0 will-change-[translate]"
			>
				{boxes.map((box) => {
					const segment = plan[box.planIndex];
					if (!segment || segment.kind !== "quote") return null;
					const { span } = segment;
					const selected =
						fieldFocused &&
						fieldSelection.start !== fieldSelection.end &&
						fieldSelection.start <= span.start &&
						fieldSelection.end >= span.end;
					return (
						<QuoteChip
							key={`${span.reply.id}:${span.start}`}
							mode="composer"
							snippet={span.snippet}
							fullText={span.reply.text}
							small={small}
							selected={selected}
							onClear={onClear === null ? null : () => onClear(span)}
							draggable={!isInputDisabled}
							onDragStart={(event) => {
								if (isInputDisabled) {
									event.preventDefault();
									return;
								}
								event.dataTransfer.effectAllowed = "move";
								event.dataTransfer.setData("text/plain", span.marker);
								event.dataTransfer.setData(
									QUOTE_DRAG_MIME,
									JSON.stringify({
										start: span.start,
										end: span.end,
										marker: span.marker,
										reply: span.reply,
									}),
								);
								onDragStartQuote(span);
								// Wait one animation frame so Chromium captures the chip's
								// drag ghost before turning pointer-events off across chips
								// to expose the textarea's native drop caret.
								if (dragRafRef.current !== null) {
									cancelAnimationFrame(dragRafRef.current);
								}
								dragRafRef.current = requestAnimationFrame(() => {
									dragRafRef.current = null;
									setIsDraggingQuote(true);
								});
							}}
							onDragEnd={() => {
								if (dragRafRef.current !== null) {
									cancelAnimationFrame(dragRafRef.current);
									dragRafRef.current = null;
								}
								setIsDraggingQuote(false);
								onDragEndQuote();
							}}
							onClick={(event) => {
								if (event.detail >= 2) {
									onSelectSpan(span);
									return;
								}
								const rect = event.currentTarget.getBoundingClientRect();
								const midpoint = rect.left + rect.width / 2;
								onSelectCaret(event.clientX < midpoint ? span.start : span.end);
							}}
							onDoubleClick={() => {
								onSelectSpan(span);
							}}
							className={cn(
								"absolute",
								interactive
									? isInputDisabled
										? "pointer-events-auto cursor-default"
										: "pointer-events-auto cursor-grab active:cursor-grabbing"
									: "pointer-events-none",
							)}
							style={{
								left: box.left,
								top: box.top,
								width: box.width,
								height: box.height,
							}}
						/>
					);
				})}
			</div>
		</div>
	);
};
