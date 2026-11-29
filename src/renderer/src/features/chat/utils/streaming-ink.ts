import type { Element, Root, Text } from "hast";

export type InkBatch = {
	/** Source offset, relative to this Markdown block. */
	start: number;
	/** After a rewrite, only these committed source intervals can keep a span. */
	retained?: ReadonlyMap<number, number>;
	/** Block start in the message, so leaves share a source-ordered clock. */
	sourceStart: number;
	delivery: InkDelivery;
	/** Keep the committed boundary without fading on recovery or correction. */
	static?: true;
};

/*
 * HOW STREAMED TEXT ARRIVES (operator request, 2026-11-28, on v0.64.19: "the
 * streaming still doesn't feel quite smooth ... it should always emit and
 * accelerate to stream as quickly as possible, even if it requires streaming
 * chunks at a time, but we just want the additional chunks to be rendering
 * smoothly and slickly, and to start fading in with low latency").
 *
 * THE TRADE IS DELIBERATE. Every received character is in the DOM in the
 * commit its delta arrives in, at the fade's dim starting opacity, so the
 * screen never lags the stream (the old paced reveal held ~140 ms of backlog
 * for the whole stream after one burst; measured, see the PR). All of the
 * smoothness therefore has to come from the FADE, and a batch that fades as one
 * span reads as a hard-edged block when the batch is a 300-character burst.
 * So a batch longer than `INK_STAGGER_MIN_CHARS` is cut into word-aligned RUNS
 * (`inkRuns`) whose fades START `animation-delay` apart, left to right: a burst
 * becomes a fast wipe whose last start is capped at `INK_STAGGER_CAP_MS` after
 * delivery, however long the burst is. A small delta starts at once unless
 * the preceding sweep's tail hasn't started yet.
 *
 * WHY PER-RUN `animation-delay` AND NOT A MASK OR A CANVAS: an opacity
 * animation runs on the compositor, so the wipe stays smooth while the main
 * thread is busy parsing the next chunk; a gradient mask or `background-clip`
 * wipe repaints text every frame on the main thread, and a canvas would break
 * selection, find-in-page and the text the reader can copy. Opacity only: no
 * geometry changes, so nothing moves and the scroll anchor is untouched.
 *
 * The delay is held with `animation-fill-mode: backwards` (styles/index.css),
 * so a run waiting for its turn sits at the dim starting opacity instead of
 * popping in at full strength and then dipping.
 */

// The `.lo-stream-ink` animation duration (`--duration-ink`, styles/index.css;
// scripts/streaming-no-lag.test.mjs fails if they differ). ~200 ms is
// ~24 frames at 120 Hz and ~12 at 60 Hz: long enough to read as a ramp on
// either, short enough that the leading edge never trails a fast stream. CSS
// still owns playback and Reduce Motion; this horizon only compacts old DOM on
// a later append, never schedules a render at the end of an animation. Keep it
// equal to the CSS: shorter and a span still fading is merged into its
// neighbour (the fade is cut), longer only keeps a few extra spans alive.
export const INK_DURATION_MS = 200;
/** A delivery's last run starts within this many ms of its commit. */
export const INK_STAGGER_CAP_MS = 80;
/** Stagger per character of a modest batch: 160 chars reach the cap. */
export const INK_STAGGER_PER_CHAR_MS = 0.5;
/** A batch this short fades as one span: a token-sized delta has no wipe. */
export const INK_STAGGER_MIN_CHARS = 24;
/** Runs are at least this long (they end at the next word gap). */
export const INK_RUN_MIN_CHARS = 12;
/**
 * At most this many runs per batch, so a 5 KB paste does not mint hundreds of
 * compositor layers; the run length grows instead.
 */
export const INK_MAX_RUNS = 32;
/** How long after its commit the last run of a batch can still be fading. */
export const INK_SETTLE_MS = INK_DURATION_MS + INK_STAGGER_CAP_MS;

export type InkDelivery = {
	start: number;
	firstDelayMs: number;
	rate: number;
	/** Only committed layout effects publish the clock and its last run. */
	paintedAt?: number;
	lastDelayMs?: number;
};

/**
 * Use the pending front of the preceding delivery as the earliest fade start,
 * not as an extra delay added to this delivery's sweep. Another 80 ms for
 * every burst would queue dim ink indefinitely; spend only the remainder of
 * this delivery's own deadline. The same source clock spans Markdown leaves
 * and blocks, even when they don't share an AnimatedInk instance.
 */
export function inkDelivery(
	start: number,
	chars: number,
	waitMs: number,
): InkDelivery {
	const firstDelayMs = Math.min(INK_STAGGER_CAP_MS, Math.max(0, waitMs));
	return {
		start,
		firstDelayMs,
		rate:
			chars <= INK_STAGGER_MIN_CHARS
				? 0
				: Math.min(
						INK_STAGGER_PER_CHAR_MS,
						(INK_STAGGER_CAP_MS - firstDelayMs) / chars,
					),
	};
}

export type InkRun = { text: string; delayMs: number };

/** Freeze the split and clock at leaf mount so growing a word doesn't re-time it. */
export function inkPlan(
	totalChars: number,
	delivery: InkDelivery,
	start: number,
) {
	const { firstDelayMs, rate } = delivery;
	return {
		minRun:
			rate === 0 || totalChars <= INK_STAGGER_MIN_CHARS
				? 0
				: Math.max(INK_RUN_MIN_CHARS, Math.ceil(totalChars / INK_MAX_RUNS)),
		delayAt: (from: number) =>
			Math.min(
				// A reparse can expose a run that did not exist on first paint. It
				// inherits this clock but cannot extend the published frontier.
				delivery.paintedAt === undefined
					? INK_STAGGER_CAP_MS
					: (delivery.lastDelayMs ?? firstDelayMs),
				firstDelayMs +
					Math.round(Math.max(0, start + from - delivery.start) * rate),
			),
	};
}

type InkPlan = ReturnType<typeof inkPlan>;

/**
 * Whether a run may start at `i`: at the START of a whitespace run (never in
 * the middle of one, never inside a surrogate pair), or between two characters
 * of unspaced Han/kana prose, the same two cases `nextInkStart` uses for a
 * batch boundary. Without the second a Japanese or Chinese burst has no word
 * gaps and would fade as one block.
 */
function isRunCut(text: string, i: number): boolean {
	const code = text.charCodeAt(i);
	if (code >= 0xdc00 && code <= 0xdfff) return false;
	if (WORD_GAP.test(text[i])) return !WORD_GAP.test(text[i - 1]);
	const next = String.fromCodePoint(text.codePointAt(i) ?? 0);
	return (
		UNSPACED_PROSE.test(next) &&
		!GRAPHEME_TAIL.test(next) &&
		afterUnspacedProse(text, i)
	);
}

/**
 * Cut `text` into word-aligned runs, each with its fade-start delay. Cuts fall
 * only at whitespace (the whitespace opens the NEXT run, the same convention as
 * `nextInkStart`, so no cut can split a word, a surrogate pair or a combining
 * sequence) and the greedy left-to-right cut is APPEND-STABLE under a frozen
 * `plan`: text appended later only changes the last run, never an earlier
 * boundary, so a growing batch keeps its existing DOM.
 */
export function inkRuns(text: string, plan: InkPlan): InkRun[] {
	if (plan.minRun === 0) return [{ text, delayMs: plan.delayAt(0) }];
	const runs: InkRun[] = [];
	let from = 0;
	for (let i = plan.minRun; i < text.length; i++) {
		if (i - from < plan.minRun || !isRunCut(text, i)) continue;
		runs.push({ text: text.slice(from, i), delayMs: plan.delayAt(from) });
		from = i;
	}
	runs.push({ text: text.slice(from), delayMs: plan.delayAt(from) });
	return runs;
}

const WORD_GAP = /[ \t\n\r]/;
const GRAPHEME_TAIL = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u;
// Han/kana and their sentence separators can take a boundary without a space.
// Include the Common-script kana long-vowel marks explicitly, without widening
// the rule to unrelated Common characters. Both neighbors must still qualify.
const UNSPACED_PROSE =
	/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ーｰ、。！？]$/u;

function afterUnspacedProse(source: string, index: number) {
	const last = source.charCodeAt(index - 1);
	const start = last >= 0xdc00 && last <= 0xdfff ? index - 2 : index - 1;
	return UNSPACED_PROSE.test(source.slice(start, index));
}

/**
 * One entrance per committed batch, not per character/word. If a delta
 * continues a word, it extends its existing text node and can start ink at
 * the next word. Don't insert a span boundary that splits a shaped word or
 * grapheme (including a combining mark attached to a space).
 */
export function nextInkStart(source: string, from: number): number | null {
	let gap: number | null = null;
	for (let i = from; i < source.length; i++) {
		if (WORD_GAP.test(source[i])) {
			if (gap === null && !(source[i] === "\n" && source[i - 1] === "\r"))
				gap = i;
			continue;
		}
		const next = String.fromCodePoint(source.codePointAt(i) ?? 0);
		if (
			!GRAPHEME_TAIL.test(next) &&
			(gap !== null ||
				i === 0 ||
				WORD_GAP.test(source[i - 1]) ||
				(UNSPACED_PROSE.test(next) && afterUnspacedProse(source, i)))
		) {
			// Include newly exposed separating whitespace in the new span, so
			// React doesn't write even one character into the old selected node.
			return gap ?? i;
		}
		gap = null;
	}
	return null;
}

/** Keep boundaries in proven unchanged source, never a clock on a rewrite. */
export function retainInkPrefix(
	before: string,
	after: string,
	batches: readonly InkBatch[],
	committedPieces: (batch: InkBatch) => Iterable<readonly [number, number]>,
): readonly InkBatch[] {
	if (batches.length === 0) return batches;
	let prefix = 0;
	const length = Math.min(before.length, after.length);
	while (
		prefix < length &&
		before.charCodeAt(prefix) === after.charCodeAt(prefix)
	)
		prefix++;
	const retained: InkBatch[] = [];
	for (const batch of batches) {
		if (batch.start >= prefix) break;
		const pieces = new Map<number, number>();
		for (const [start, end] of committedPieces(batch)) {
			if (end <= prefix) pieces.set(start, end);
		}
		if (pieces.size > 0)
			retained.push({ ...batch, retained: pieces, static: true });
	}
	return retained;
}

type InkPiece = { text: string; start: number; batch?: InkBatch };
// Private to this renderer. Never serialize parser bookkeeping into the DOM.
export const STREAM_INK = Symbol("streamInk");
export type InkText = Element & { [STREAM_INK]: InkPiece[] };

const PROSE = /^(?:p|h[1-6]|li|em|strong|del|blockquote|td|th)$/;
const LITERAL = /^(?:a|pre|code|math|svg|button)$/;

function leafPieces(node: Text, source: string, batches: readonly InkBatch[]) {
	const start = node.position?.start.offset;
	const end = node.position?.end.offset;
	// Entity decoding, soft breaks and other transforms don't necessarily map
	// source offsets to visible UTF-16 offsets. Render them as-is rather than
	// guessing or mistaking Markdown syntax for newly visible text.
	if (
		start === undefined ||
		end === undefined ||
		end - start !== node.value.length ||
		!source.startsWith(node.value, start) ||
		node.value.trim() === ""
	) {
		return null;
	}
	const pieces: InkPiece[] = [];
	let cursor = start;
	// Skip older batches before this leaf (large list/table tails have many
	// leaves). Keep the immediate predecessor if it overlaps this text.
	let lower = 0;
	let upper = batches.length;
	while (lower < upper) {
		const mid = (lower + upper) >>> 1;
		if (batches[mid].start <= start) lower = mid + 1;
		else upper = mid;
	}
	let active = batches[lower - 1];
	const pushPiece = (end: number) => {
		// Do not cut a leaf at the correction boundary (it may split a word or
		// grapheme) or let a retired batch acquire differently parsed text later.
		const batch =
			active?.retained && active.retained.get(cursor) !== end
				? undefined
				: active;
		const text = source.slice(cursor, end);
		const previous = pieces[pieces.length - 1];
		// A rejected mapping must not leave adjacent text nodes: dropping that
		// batch on a later append would merge the nodes and collapse a selection.
		if (!batch && previous && !previous.batch) previous.text += text;
		else pieces.push({ text, start: cursor, batch });
		cursor = end;
	};
	for (let i = lower; i < batches.length; i++) {
		const batch = batches[i];
		if (batch.start >= end) break;
		if (batch.start > cursor) pushPiece(batch.start);
		active = batch;
	}
	pushPiece(end);
	return pieces;
}

/**
 * A render-only annotation, after the regular Markdown pipeline. The span
 * node is consumed by the React component map; only actual incoming pieces
 * get an inline DOM element. Keep the unanimated prefix as a stable text node
 * even when React adds its first animated sibling, so selecting it still works.
 */
export function markStreamingInk(
	tree: Root,
	source: string,
	batches: readonly InkBatch[],
) {
	const walk = (parent: Root | Element, prose: boolean) => {
		for (let i = 0; i < parent.children.length; i++) {
			const node = parent.children[i];
			if (node.type === "element" && !LITERAL.test(node.tagName)) {
				walk(node, PROSE.test(node.tagName));
			} else if (node.type === "text" && prose) {
				const pieces = leafPieces(node, source, batches);
				if (!pieces) continue;
				const leaf: InkText = {
					type: "element",
					tagName: "span",
					properties: {},
					children: [],
					[STREAM_INK]: pieces,
				};
				parent.children[i] = leaf;
			}
		}
	};
	walk(tree, false);
}
