import { cn } from "@shared/lib/utils";
import {
	type MutableRefObject,
	type RefObject,
	useLayoutEffect,
	useRef,
} from "react";
import { composerTextBox } from "./credential-overlay";
import { QUOTE_CHIP_ROLE } from "./quote-chip";
import { type QuoteSpan, quotePaintPlan } from "./quote-composer";

/**
 * Switch off the mirror wash while `QuoteChipLayer` has an opaque chip over the
 * run so the main-thread-scrolled mirror never ghosts behind the compositor-
 * scrolled chip plane. Wrapped or clipped runs lose the attribute and fall back
 * cleanly to this wash.
 */
const CHIPPED_WASH_OFF =
	"data-[quote-chipped]:bg-transparent data-[quote-chipped]:bg-none data-[quote-chipped]:shadow-none";

export type QuoteOverlayProps = {
	/** Live composer buffer containing inline quote markers. */
	text: string;
	/** Resolved backed quote spans in `text`. */
	spans: readonly QuoteSpan[];
	/** Composer `<textarea>` whose box geometry and scroll this mirror follows. */
	fieldRef: RefObject<HTMLTextAreaElement | null>;
	/** Shared mirror ref measured by `QuoteChipLayer`. */
	mirrorRef?: MutableRefObject<HTMLDivElement | null>;
	isSmallView: boolean;
};

/**
 * Background mirror layer for inline quote markers in the composer.
 *
 * Mirrors `CredentialOverlay`: returns `null` when `spans.length === 0` so
 * ordinary plain typing pays zero DOM/observer cost, and stays synchronized to
 * the `<textarea>`'s exact width, height, and scroll offsets so `QuoteChipLayer`
 * can measure each `[data-quote-run]` accurately.
 */
export const QuoteOverlay = ({
	text,
	spans,
	fieldRef,
	mirrorRef,
	isSmallView,
}: QuoteOverlayProps) => {
	const ownRef = useRef<HTMLDivElement | null>(null);
	const overlayRef = mirrorRef ?? ownRef;
	const hasSpans = spans.length > 0;
	const plan = hasSpans ? quotePaintPlan(text, spans) : [];

	// Keep scroll + ResizeObserver stably attached while quote spans exist
	// rather than tearing down on every keystroke.
	useLayoutEffect(() => {
		if (!hasSpans) return;
		const field = fieldRef.current;
		const overlay = overlayRef.current;
		if (!field || !overlay) return;
		const sync = () => {
			overlay.style.width = `${field.clientWidth}px`;
			overlay.style.height = `${field.clientHeight}px`;
			overlay.scrollTop = field.scrollTop;
			overlay.scrollLeft = field.scrollLeft;
		};
		field.addEventListener("scroll", sync, { passive: true });
		const observer = new ResizeObserver(sync);
		observer.observe(field);
		return () => {
			field.removeEventListener("scroll", sync);
			observer.disconnect();
		};
	}, [fieldRef, overlayRef, hasSpans]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-sync whenever text or view rung changes while quote spans exist so clientWidth/scrollHeight stay in lockstep with the textarea.
	useLayoutEffect(() => {
		if (!hasSpans) return;
		const field = fieldRef.current;
		const overlay = overlayRef.current;
		if (!field || !overlay) return;
		overlay.style.width = `${field.clientWidth}px`;
		overlay.style.height = `${field.clientHeight}px`;
		overlay.scrollTop = field.scrollTop;
		overlay.scrollLeft = field.scrollLeft;
	}, [fieldRef, overlayRef, hasSpans, text, isSmallView]);

	if (!hasSpans) return null;

	return (
		<div
			ref={overlayRef}
			aria-hidden="true"
			className={cn(
				composerTextBox(isSmallView),
				"-z-10 pointer-events-none absolute inset-0 select-none overflow-hidden",
			)}
		>
			{plan.map((segment, index) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: positional paint plan mirrors the buffer byte-for-byte
					key={index}
					{...(segment.kind === "quote" ? { "data-quote-run": index } : {})}
					className={
						segment.kind === "quote"
							? cn("text-transparent", QUOTE_CHIP_ROLE, CHIPPED_WASH_OFF)
							: "text-transparent"
					}
				>
					{segment.text}
				</span>
			))}
		</div>
	);
};
