import type { Meta, StoryObj } from "@storybook/react";
import { usePostHog } from "posthog-js/react";
import { Profiler, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { unified } from "unified";
import "../../../styles/index.css";
import { CanonicalTranscript } from "./canonical-transcript";
import type { TranscriptRecord, TranscriptState } from "./transcript-reducer";

/**
 * STREAMING REPLAY BENCH - an instrument, not a demo.
 *
 * WHY IT EXISTS. "Streaming feels janky" is a claim about frames, and a jsdom
 * test cannot see frames. This replays ONE deterministic synthetic stream
 * (seeded; bursty chunks over mixed prose / list / code / table, ~3k tokens)
 * through the REAL `CanonicalTranscript` in a real browser engine and reports
 * what the browser did while it ran. The same file is run against `origin/main`
 * (baseline) and against the change, interleaved, so a number is only ever
 * compared with one taken in the same minute on the same machine load.
 *
 * HOW TO RUN (Storybook, headless-friendly, no window of its own):
 *
 *     LOP_STORYBOOK_STREAMING_BENCH=1 node scripts/with-storybook.mjs -- <cmd>
 *
 * then open `iframe.html?id=chat-streaming-replay-bench--realtime&autorun=1`
 * in the harness `browser` tool (the tab must be VISIBLE: a hidden tab gets no
 * animation frames, and the product deliberately flushes a hidden document).
 * The report lands in `<pre data-lo-bench-report>` as JSON and
 * `data-lo-bench-done="1"` is set on it when the run ends.
 *
 * MODES (`?mode=` on the story URL, or the three exported stories):
 *  - realtime:  chunks are delivered on the recorded timeline, like a socket.
 *               Reports frame cadence, long tasks, LoAF script time, React
 *               commits and first-text / final-text latency.
 *  - fade:      same replay, but samples the COMPUTED opacity of every newly
 *               revealed `.lo-stream-ink` node on every animation frame. A fade
 *               is real only if the series is a ramp over many frames; a step
 *               (0 -> 1 in one frame) reads as "chunks just appear".
 *  - breakdown: each chunk is committed with `flushSync` and the main-thread
 *               cost is split into parse / rehype (unified's `parse` and
 *               `runSync`, wrapped here), the rest of React render, DOM commit
 *               and forced layout. Not a frame test: a cost attribution.
 *
 * WHAT IT DOES NOT CLAIM. Absolute numbers move with machine load (the report
 * carries `navigator.hardwareConcurrency` and the page's own long-task floor);
 * only same-session A/B ratios are evidence. It is not a hardware-GPU or
 * touch-scroll test.
 */

const TS = 1_760_000_000_000;
// Match the product's stable pager: changing its identity on every streaming
// commit re-runs the walk effect and charges its layout reads to the replay.
const noOlderPage = async () => false;

/** mulberry32: a fixed seed replays the identical stream on every run. */
const rng = (seed: number) => {
	let a = seed;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

const WORDS =
	"operator workspace invoice ledger parser stream receipt column folder window render account markdown channel balance summary review engine session transcript agent browser relay token commit".split(
		" ",
	);

function buildDocument(random: () => number, minChars: number) {
	const sentence = (n: number) =>
		`${Array.from({ length: n }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ")}.`;
	const para = () =>
		Array.from({ length: 3 + Math.floor(random() * 3) }, () =>
			sentence(8 + Math.floor(random() * 9)),
		).join(" ");
	const parts: string[] = [];
	let section = 0;
	let length = 0;
	while (length < minChars) {
		section += 1;
		const block = [
			`## Section ${section}: ${sentence(4)}`,
			para(),
			Array.from(
				{ length: 4 },
				() => `- **${sentence(2)}** ${sentence(9)}`,
			).join("\n"),
			`${para()} Use \`${WORDS[section % WORDS.length]}()\` with *care*.`,
			[
				"```ts",
				...Array.from(
					{ length: 8 },
					(_, i) =>
						`const v${i} = ${WORDS[Math.floor(random() * WORDS.length)]}(${i}); // ${sentence(4)}`,
				),
				"```",
			].join("\n"),
			[
				"| Month | Invoices | Total |",
				"|---|---|---|",
				...Array.from(
					{ length: 4 },
					(_, i) =>
						`| M${i + 1} | ${Math.floor(random() * 400)} | ${(random() * 9000).toFixed(2)} |`,
				),
			].join("\n"),
			para(),
		].join("\n\n");
		parts.push(block);
		length += block.length + 2;
	}
	return parts.join("\n\n");
}

type Chunk = { at: number; end: number };

/**
 * Bursty delivery: steady small deltas, ~8% bursts after a stall (a proxy
 * flushing a buffer), and a few zero-gap runs where several deltas land in one
 * task. Mean ~600 chars/s, i.e. a fast model. `speed` > 1 compresses time.
 */
function schedule(
	text: string,
	random: () => number,
	speed: number,
	steady = false,
) {
	const chunks: Chunk[] = [];
	let at = 0;
	let end = 0;
	while (end < text.length) {
		const roll = random();
		let size: number;
		let gap: number;
		// `steady`: the same stream without the proxy-flush bursts (all other
		// rolls unchanged, so the text and the small-delta timeline are the same).
		if (roll < 0.08 && !steady) {
			size = 150 + Math.floor(random() * 200);
			gap = 150 + random() * 100;
		} else if (roll < 0.2) {
			size = 4 + Math.floor(random() * 16);
			gap = random() * 2;
		} else {
			size = 4 + Math.floor(random() * 16);
			gap = 10 + random() * 20;
		}
		end = Math.min(text.length, end + size);
		at += gap / speed;
		chunks.push({ at, end });
	}
	return chunks;
}

const base = (id: string): Pick<TranscriptRecord, "id" | "ts"> => ({
	id,
	ts: TS,
});

function settledRecords(): TranscriptRecord[] {
	return Array.from({ length: 24 }, (_, i) => [
		{
			...base(`bench-u-${i}`),
			kind: "user" as const,
			text: `Question ${i}: summarise module ${i} for the review.`,
			images: [],
		},
		{
			...base(`bench-a-${i}`),
			kind: "assistant" as const,
			text: `Module ${i} is settled. It keeps **three** reads folded and a \`ledger()\` helper.\n\n- one\n- two`,
			streaming: false,
			complete: true,
			stopReason: null,
			error: false,
		},
	]).flat() as TranscriptRecord[];
}

const stateOf = (records: TranscriptRecord[]): TranscriptState => ({
	records,
	index: new Map(records.map((record, index) => [record.id, index])),
	generation: 1,
	compacting: false,
	compactingSince: 0,
	viewEpoch: 0,
	oldestId: null,
	oldestTs: 0,
	hasMore: false,
	argsByCall: new Map(),
});

const pct = (values: number[], p: number) => {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};
const r2 = (n: number) => Math.round(n * 100) / 100;

const ORIGIN_PREFIX = /\(?https?:\/\/[^/]+\//;

const isAlnum = (code: number) =>
	(code >= 48 && code <= 57) ||
	(code >= 65 && code <= 90) ||
	(code >= 97 && code <= 122);

/** Alphanumeric characters in rendered DOM text (see `visibleAt`). */
const countAlnum = (value: string) => {
	let n = 0;
	for (let i = 0; i < value.length; i++) if (isAlnum(value.charCodeAt(i))) n++;
	return n;
};

/**
 * `out[n]` = alphanumeric characters VISIBLE once the first `n` source
 * characters have been rendered. Markdown syntax is never alphanumeric, so the
 * count survives parsing; the only visible-vs-source difference in this stream
 * is a code fence's info string (` ```ts `), which is not rendered and so is not
 * counted. This is how the lag probe asks "is chunk k on screen yet" without
 * mapping source offsets through the Markdown parser.
 */
function visibleAlnumByOffset(text: string) {
	const out = new Uint32Array(text.length + 1);
	let count = 0;
	let lineStart = 0;
	let inInfo = false;
	let fenced = false;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (i === lineStart && text.startsWith("```", i)) {
			inInfo = !fenced;
			fenced = !fenced;
		}
		if (code === 10) {
			lineStart = i + 1;
			inInfo = false;
		}
		if (!inInfo && isAlnum(code)) count++;
		out[i + 1] = count;
	}
	return out;
}

/**
 * Cumulative time spent INSIDE geometry/style reads (getBoundingClientRect,
 * getClientRects, getComputedStyle, scrollHeight, ...) - the forced-layout bill.
 * React's Profiler `actualDuration` is render-phase only, so it cannot see this:
 * the first read after a DOM write runs style recalc + layout synchronously
 * inside the commit (`use-scroll-paging` reads `scrollHeight` on every
 * transcript commit). A commit that changed no DOM makes the same read nearly
 * free, which is why this, not render time, is where a reveal-rate cap shows.
 * Installed for the realtime mode only: the fade probe reads computed style
 * itself and would pollute it.
 */
function installReadTimer() {
	let total = 0;
	let count = 0;
	const undo: (() => void)[] = [];
	// Where the forced-layout bill is paid: cumulative ms and call count per API
	// name, and per call site (the first frame outside this file's wrappers) for
	// reads slower than 0.3 ms, which is what a real forced layout costs.
	const byName: Record<string, { n: number; ms: number }> = {};
	const bySite: Record<string, { n: number; ms: number }> = {};
	const record = (name: string, dt: number) => {
		total += dt;
		count += 1;
		byName[name] ??= { n: 0, ms: 0 };
		const entry = byName[name];
		entry.n += 1;
		entry.ms += dt;
		if (dt > 0.3) {
			const frames = (new Error().stack ?? "").split("\n").slice(3, 6);
			const site = frames
				.map((f) => f.trim().replace(ORIGIN_PREFIX, "("))
				.join(" < ");
			bySite[site] ??= { n: 0, ms: 0 };
			bySite[site].n += 1;
			bySite[site].ms += dt;
		}
	};
	const timed = <T,>(name: string, fn: (...a: unknown[]) => T) =>
		function (this: unknown, ...a: unknown[]): T {
			const t = performance.now();
			try {
				return fn.apply(this, a);
			} finally {
				record(name, performance.now() - t);
			}
		};
	for (const [owner, name] of [
		[Element.prototype, "getBoundingClientRect"],
		[Element.prototype, "getClientRects"],
		[Range.prototype, "getBoundingClientRect"],
		[window, "getComputedStyle"],
	] as const) {
		const holder = owner as unknown as Record<string, never>;
		const original = holder[name] as unknown as (...a: unknown[]) => unknown;
		holder[name] = timed(name, original) as never;
		undo.push(() => {
			holder[name] = original as never;
		});
	}
	for (const name of [
		"scrollHeight",
		"clientHeight",
		"offsetHeight",
		"offsetTop",
		"scrollTop",
	]) {
		const owner =
			name === "offsetHeight" || name === "offsetTop"
				? HTMLElement.prototype
				: Element.prototype;
		const d = Object.getOwnPropertyDescriptor(owner, name);
		if (!d?.get) continue;
		const get = d.get;
		Object.defineProperty(owner, name, {
			...d,
			get() {
				const t = performance.now();
				try {
					return get.call(this);
				} finally {
					record(name, performance.now() - t);
				}
			},
		});
		undo.push(() => Object.defineProperty(owner, name, d));
	}
	const top = (table: Record<string, { n: number; ms: number }>, k: number) =>
		Object.entries(table)
			.sort((x, y) => y[1].ms - x[1].ms)
			.slice(0, k)
			.map(([key, v]) => ({ key, n: v.n, ms: r2(v.ms) }));
	return {
		total: () => total,
		count: () => count,
		byName: () => top(byName, 6),
		bySite: () => top(bySite, 4),
		undo: () => {
			for (const fn of undo) fn();
		},
	};
}

type Mode = "realtime" | "fade" | "breakdown" | "still";

function Bench({ mode: initial }: { mode: Mode }) {
	const params = new URLSearchParams(window.location.search);
	const defaults = {
		mode: (params.get("mode") as Mode | null) ?? initial,
		speed: Number(params.get("speed") ?? 1),
		busy: Number(params.get("busy") ?? 0),
		steady: params.get("steady") === "1",
		// "raf" (default): frames reach React once per animation frame, like the
		// session store. "direct": one React update per chunk.
		store: params.get("store") === "direct" ? "direct" : "raf",
	};
	const analytics = usePostHog();
	useLayoutEffect(() => analytics?.opt_out_capturing(), [analytics]);
	const regionRef = useRef<HTMLDivElement>(null);
	const [records, setRecords] = useState<TranscriptRecord[]>(settledRecords);
	const [report, setReport] = useState("");
	const [done, setDone] = useState(false);
	const commits = useRef<{ t: number; ms: number }[]>([]);
	// Forced-layout attribution per commit (see the Profiler's onRender).
	const perCommit = useRef<{ mutated: number; layoutMs: number }[]>([]);
	const readTotal = useRef<(() => number) | null>(null);
	const lastReadTotal = useRef(0);
	const mutationWatch = useRef<MutationObserver | null>(null);

	const reportRef = useRef<HTMLPreElement>(null);
	const run = async (config: Partial<typeof defaults> = {}) => {
		const merged = { ...defaults, ...config };
		const { mode, speed, busy, steady } = merged;
		// `breakdown` commits each chunk with flushSync, which needs a direct update.
		const store = mode === "breakdown" ? "direct" : merged.store;
		const random = rng(Number(params.get("seed") ?? 20261127));
		const text = buildDocument(random, 11_500);
		const chunks = schedule(text, random, speed, steady);
		const prompt: TranscriptRecord = {
			...base("bench-prompt"),
			kind: "user",
			text: "Write the full review.",
			images: [],
		} as TranscriptRecord;
		const live = (n: number, streaming: boolean): TranscriptRecord =>
			({
				...base("bench-live"),
				kind: "assistant",
				text: text.slice(0, n),
				streaming,
				complete: !streaming,
				stopReason: null,
				error: false,
			}) as TranscriptRecord;
		const settled = settledRecords();
		flushSync(() => setRecords([...settled, prompt]));
		commits.current = [];
		await new Promise((r) => setTimeout(r, 400));

		// ---- instruments --------------------------------------------------
		const frames: number[] = [];
		let lastFrame = 0;
		let alive = true;
		// A slow-CPU SUBSTITUTE, not a throttle: the harness browser cannot apply
		// CDP CPU throttling, so `?busy=25` spins the main thread for 25 ms inside
		// every animation frame, which is what a CPU-bound frame looks like to the
		// work queued behind it (commits slip, frames stretch, timers are late).
		const tick = (t: number) => {
			if (lastFrame) frames.push(t - lastFrame);
			lastFrame = t;
			if (busy > 0) {
				const until = performance.now() + busy;
				while (performance.now() < until) {
					/* spin */
				}
			}
			if (alive) requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
		const longTasks: number[] = [];
		const loaf: { dur: number; script: number; blocking: number }[] = [];
		const observers: PerformanceObserver[] = [];
		const observe = (type: string, fn: (e: PerformanceEntry) => void) => {
			try {
				const o = new PerformanceObserver((l) => l.getEntries().forEach(fn));
				o.observe({ type, buffered: false });
				observers.push(o);
			} catch {
				/* unsupported entry type: reported as null below */
			}
		};
		observe("longtask", (e) => longTasks.push(e.duration));
		observe("long-animation-frame", (e) => {
			const entry = e as PerformanceEntry & {
				blockingDuration: number;
				scripts: { duration: number }[];
			};
			loaf.push({
				dur: e.duration,
				blocking: entry.blockingDuration,
				script: entry.scripts.reduce((s, x) => s + x.duration, 0),
			});
		});

		const region = regionRef.current;
		const liveText = () =>
			region?.querySelector("[data-lo-streaming]")?.textContent ?? "";
		const tail = text.slice(-30).replace(/\s+/g, " ").trim();
		let firstTextAt = 0;
		let finalVisibleAt = 0;
		let lastDeliveredAt = 0;
		let firstDeliveredAt = 0;
		const fade = new Map<Element, number[]>();
		const fadeDone: number[][] = [];
		const seen = new WeakSet<Element>();
		let seenCount = 0;
		// ---- display lag: receipt -> on screen --------------------------------
		// `visibleAt(i)`: the first animation frame whose DOM already holds every
		// alphanumeric character of chunk i (the probe runs at the START of a
		// frame, before paint, so that DOM is what that frame paints). Lag is that
		// frame's timestamp minus the `deliver()` call, so a text that is handed to
		// React and painted in the very next frame reads one display interval at
		// most; anything beyond is time WE hold the text (pacing, deferral).
		// `lagFrames` counts probe frames instead of ms so it is refresh-rate
		// independent: 1 = on screen in the next frame.
		const expected = visibleAlnumByOffset(text);
		const deliveredAt: number[] = [];
		const deliveredFrame: number[] = [];
		const visibleFrameAt: number[] = [];
		const lagMs: number[] = [];
		const lagFrames: number[] = [];
		const stepChars: number[] = [];
		let frameNo = 0;
		let nextPending = 0;
		let lastDom = 0;
		let domNow = 0;
		const domAtMiss: Record<number, number> = {};
		const probe = (now: number) => {
			frameNo += 1;
			domNow = countAlnum(liveText());
			// The last delta settles the row and `data-lo-streaming` goes with
			// it, so the live element can no longer be read. The settle paints the
			// whole text in that commit (an invariant the unit tests own), so the
			// frame after the last delivery sees everything.
			if (
				domNow === 0 &&
				deliveredAt.length === chunks.length &&
				region?.querySelector("[data-lo-streaming]") === null
			)
				domNow = expected[text.length];
			if (domNow > lastDom) stepChars.push(domNow - lastDom);
			lastDom = domNow;
			if (domNow > 0 && nextPending < deliveredAt.length)
				domAtMiss[nextPending] = domNow;
			while (
				nextPending < deliveredAt.length &&
				domNow >= expected[chunks[nextPending].end]
			) {
				lagMs.push(now - deliveredAt[nextPending]);
				lagFrames.push(frameNo - deliveredFrame[nextPending]);
				visibleFrameAt[nextPending] = now;
				nextPending += 1;
			}
			if (firstDeliveredAt && !firstTextAt && liveText().trim() !== "")
				firstTextAt = now;
			if (lastDeliveredAt && !finalVisibleAt) {
				const full = region?.textContent ?? "";
				if (full.replace(/\s+/g, " ").includes(tail)) finalVisibleAt = now;
			}
			if (mode === "fade" && region) {
				// A stride, not "the first 60": a staggered burst makes dozens of
				// spans at once and the first 60 would all be the first burst.
				for (const span of region.querySelectorAll(".lo-stream-ink")) {
					if (seen.has(span)) continue;
					seen.add(span);
					seenCount += 1;
					if (seenCount % 5 === 0 && fade.size + fadeDone.length < 150)
						fade.set(span, []);
				}
				for (const [span, series] of fade) {
					series.push(Number(getComputedStyle(span).opacity));
					if (series.length >= 40 || !span.isConnected) {
						fadeDone.push(series);
						fade.delete(span);
					}
				}
			}
			if (alive) requestAnimationFrame(probe);
		};
		requestAnimationFrame(probe);

		const start = performance.now();
		const parseMs: number[] = [];
		const runMs: number[] = [];
		let queued: { n: number; last: boolean } | null = null;
		let queuedFrame = 0;
		const deliver = (index: number) => {
			const n = chunks[index].end;
			const last = index === chunks.length - 1;
			firstDeliveredAt ||= performance.now();
			if (last) lastDeliveredAt = performance.now();
			deliveredAt.push(performance.now());
			deliveredFrame.push(frameNo);
			if (store === "direct") {
				setRecords([...settled, prompt, live(n, !last)]);
				return;
			}
			// THE REAL PATH. `use-canonical-session` queues every frame it receives
			// and flushes the queue once per animation frame (`pending.current.push`
			// then `requestAnimationFrame(flush)`), so the transcript sees at most
			// ONE state change per frame however many deltas arrived in it, and that
			// change is applied inside the rAF callback (React commits it right
			// after, outside the frame's paint). Delivering every chunk straight into
			// React, as `?store=direct` does, commits (and forces layout) once per
			// delta, which is a cost the product does not pay.
			queued = { n, last };
			if (!queuedFrame)
				queuedFrame = requestAnimationFrame(() => {
					queuedFrame = 0;
					if (!queued) return;
					const { n: upTo, last: isLast } = queued;
					queued = null;
					setRecords([...settled, prompt, live(upTo, !isLast)]);
				});
		};

		if (mode === "breakdown") {
			// Wrap the unified processor stages react-markdown runs inside render.
			const proto = Object.getPrototypeOf(unified()) as {
				parse: (...a: unknown[]) => unknown;
				runSync: (...a: unknown[]) => unknown;
			};
			const parse = proto.parse;
			const runSync = proto.runSync;
			let p = 0;
			let q = 0;
			proto.parse = function (this: unknown, ...a: unknown[]) {
				const t = performance.now();
				try {
					return parse.apply(this, a);
				} finally {
					p += performance.now() - t;
				}
			};
			proto.runSync = function (this: unknown, ...a: unknown[]) {
				const t = performance.now();
				try {
					return runSync.apply(this, a);
				} finally {
					q += performance.now() - t;
				}
			};
			// Layout is forced by the FIRST geometry/style read after a DOM write, so
			// time inside these reads is the layout/style-recalc bill of the commit
			// (scroll-follow, measurement effects), separable from the DOM writes.
			let reads = 0;
			const restore: (() => void)[] = [];
			const timed = <T,>(fn: (...a: unknown[]) => T) =>
				function (this: unknown, ...a: unknown[]): T {
					const t = performance.now();
					try {
						return fn.apply(this, a);
					} finally {
						reads += performance.now() - t;
					}
				};
			for (const [proto2, name] of [
				[Element.prototype, "getBoundingClientRect"],
				[Element.prototype, "getClientRects"],
				[Range.prototype, "getBoundingClientRect"],
				[window, "getComputedStyle"],
			] as const) {
				const holder = proto2 as unknown as Record<string, never>;
				const original = holder[name] as unknown as (
					...a: unknown[]
				) => unknown;
				holder[name] = timed(original) as never;
				restore.push(() => {
					holder[name] = original as never;
				});
			}
			for (const name of [
				"scrollHeight",
				"clientHeight",
				"offsetHeight",
				"offsetTop",
				"scrollTop",
			]) {
				const owner =
					name === "offsetHeight" || name === "offsetTop"
						? HTMLElement.prototype
						: Element.prototype;
				const d = Object.getOwnPropertyDescriptor(owner, name);
				if (!d?.get) continue;
				const get = d.get;
				Object.defineProperty(owner, name, {
					...d,
					get() {
						const t = performance.now();
						try {
							return get.call(this);
						} finally {
							reads += performance.now() - t;
						}
					},
				});
				restore.push(() => Object.defineProperty(owner, name, d));
			}
			const flush: number[] = [];
			const render: number[] = [];
			const layout: number[] = [];
			const layoutInCommit: number[] = [];
			for (let i = 0; i < chunks.length; i++) {
				p = 0;
				q = 0;
				reads = 0;
				commits.current = [];
				const t0 = performance.now();
				flushSync(() => deliver(i));
				const t1 = performance.now();
				region?.getBoundingClientRect();
				void region?.scrollHeight;
				const t2 = performance.now();
				flush.push(t1 - t0);
				layoutInCommit.push(reads);
				layout.push(t2 - t1);
				render.push(commits.current.reduce((s, c) => s + c.ms, 0));
				parseMs.push(p);
				runMs.push(q);
				// Let rAF-driven reveal / pacing work run between deltas.
				if (i % 8 === 7) await new Promise((r) => setTimeout(r, 0));
			}
			proto.parse = parse;
			proto.runSync = runSync;
			for (const undo of restore) undo();
			alive = false;
			for (const o of observers) o.disconnect();
			const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
			const n = chunks.length;
			setReport(
				JSON.stringify({
					mode,
					chunks: n,
					chars: text.length,
					perDeltaMs: {
						commitTotal: {
							mean: r2(sum(flush) / n),
							p95: r2(pct(flush, 0.95)),
						},
						parse: { mean: r2(sum(parseMs) / n), p95: r2(pct(parseMs, 0.95)) },
						rehypeRunSync: {
							mean: r2(sum(runMs) / n),
							p95: r2(pct(runMs, 0.95)),
						},
						reactRenderOther: {
							mean: r2((sum(render) - sum(parseMs) - sum(runMs)) / n),
						},
						layoutAndStyleReadsInCommit: {
							mean: r2(sum(layoutInCommit) / n),
							p95: r2(pct(layoutInCommit, 0.95)),
						},
						domWritesAndEffectsOther: {
							mean: r2((sum(flush) - sum(render) - sum(layoutInCommit)) / n),
						},
						forcedLayout: {
							mean: r2(sum(layout) / n),
							p95: r2(pct(layout, 0.95)),
						},
					},
					over16ms: flush.filter((x) => x + 0 > 16.7).length,
					hardwareConcurrency: navigator.hardwareConcurrency,
				}),
			);
			setDone(true);
			return;
		}

		if (mode === "still") {
			// A deterministic FRAME of the end-of-burst moment, for before/after
			// screenshots. Replays up to the first big burst, lets the stream settle,
			// delivers the burst, waits `?t=` ms (default 50), then PAUSES every
			// running animation where it is. Whatever the product does to the burst
			// - paces it in JS, staggers its fades - is frozen at the same wall-clock
			// offset from arrival, so two builds can be compared by eye.
			const hold = Number(params.get("t") ?? 50);
			// The first big burst that is PROSE: a burst that lands in a code fence or
			// a table is not inked (literals paint as they are), so it would show
			// nothing of the fade this frame exists to compare.
			let burst = chunks.findIndex((c, i) => {
				if (i <= 30 || c.end - chunks[i - 1].end < 250) return false;
				const slice = text.slice(chunks[i - 1].end - 40, c.end + 40);
				return !(slice.includes("`") || slice.includes("|"));
			});
			if (burst < 0) burst = Math.floor(chunks.length / 2);
			for (let i = 0; i < burst; i++) {
				const wait = start + chunks[i].at - performance.now();
				if (wait > 1) await new Promise((r) => setTimeout(r, wait));
				deliver(i);
			}
			await new Promise((r) => setTimeout(r, 900));
			deliver(burst);
			const deliveredBurstAt = performance.now();
			await new Promise((r) => setTimeout(r, hold));
			const running = document.getAnimations();
			for (const a of running) a.pause();
			alive = false;
			for (const o of observers) o.disconnect();
			const burstChars = chunks[burst].end - chunks[burst - 1].end;
			setReport(
				JSON.stringify({
					mode,
					burstChunk: burst,
					burstChars,
					heldMs: r2(performance.now() - deliveredBurstAt),
					pausedAnimations: running.length,
					visibleAlnum: countAlnum(liveText()),
					expectedAlnum: expected[chunks[burst].end],
				}),
			);
			setDone(true);
			return;
		}

		const readTimer = mode === "realtime" ? installReadTimer() : null;
		if (readTimer && region) {
			readTotal.current = readTimer.total;
			lastReadTotal.current = 0;
			perCommit.current = [];
			mutationWatch.current = new MutationObserver(() => {});
			mutationWatch.current.observe(region, {
				childList: true,
				characterData: true,
				subtree: true,
				attributes: false,
			});
		}
		for (let i = 0; i < chunks.length; i++) {
			const wait = start + chunks[i].at - performance.now();
			if (wait > 1) await new Promise((r) => setTimeout(r, wait));
			deliver(i);
		}
		// Let the reveal drain and the row settle before measuring the end.
		await new Promise((r) => setTimeout(r, 1500));
		const end = performance.now();
		alive = false;
		for (const o of observers) o.disconnect();
		readTimer?.undo();

		const durations = commits.current.map((c) => c.ms);
		const seconds = (end - start) / 1000;
		const ramps = fadeDone.map((series) => {
			const seen = series.filter((v) => v > 0.001 && v < 0.999);
			let monotonic = true;
			for (let i = 1; i < series.length; i++)
				if (series[i] + 1e-6 < series[i - 1]) monotonic = false;
			return {
				first: r2(series[0]),
				partialFrames: seen.length,
				monotonic,
			};
		});
		setReport(
			JSON.stringify({
				mode,
				chunks: chunks.length,
				chars: text.length,
				replaySeconds: r2(chunks[chunks.length - 1].at / 1000),
				hardwareConcurrency: navigator.hardwareConcurrency,
				busyPerFrameMs: busy,
				store,
				// receipt -> on screen. See `visibleAt` above. `unseen` is chunks never
				// matched by the DOM count (a probe/Markdown disagreement, not lag).
				displayLag: {
					chunks: lagMs.length,
					unseen: chunks.length - lagMs.length,
					ms: {
						p50: r2(pct(lagMs, 0.5)),
						p95: r2(pct(lagMs, 0.95)),
						max: r2(Math.max(0, ...lagMs)),
					},
					frames: {
						p50: pct(lagFrames, 0.5),
						p95: pct(lagFrames, 0.95),
						max: Math.max(0, ...lagFrames),
					},
					// Visible characters added per painted frame: the size of the
					// 'chunks' a reader sees. Frames that painted nothing are excluded.
					// Lag split by the size of the delta: the steady token stream
					// (small) and the proxy-flush bursts (>= 150 chars) are different
					// questions, and a pooled percentile hides which one a change fixed.
					bySize: (() => {
						const group = (pick: (size: number) => boolean) => {
							const sel = lagMs.filter((_, i) =>
								pick(chunks[i].end - (chunks[i - 1]?.end ?? 0)),
							);
							return {
								n: sel.length,
								p50: r2(pct(sel, 0.5)),
								p95: r2(pct(sel, 0.95)),
								max: r2(Math.max(0, ...sel)),
							};
						};
						return {
							small: group((n) => n < 72),
							burst: group((n) => n >= 150),
						};
					})(),
					sampleSeries: lagMs
						.slice(120, 150)
						.map((ms, i) => [
							chunks[120 + i].end - chunks[119 + i].end,
							r2(deliveredAt[120 + i] - deliveredAt[119 + i]),
							r2(ms),
						]),
					charsPerPaintStep: {
						steps: stepChars.length,
						p50: pct(stepChars, 0.5),
						p95: pct(stepChars, 0.95),
						max: Math.max(0, ...stepChars),
					},
					// deliver() -> the first React commit at or after it.
					receiptToCommitMs: (() => {
						const out: number[] = [];
						let c = 0;
						const times = commits.current.map((x) => x.t);
						for (const at of deliveredAt) {
							while (c < times.length && times[c] < at) c++;
							if (c < times.length) out.push(times[c] - at);
						}
						return {
							p50: r2(pct(out, 0.5)),
							p95: r2(pct(out, 0.95)),
							max: r2(Math.max(0, ...out)),
						};
					})(),
					firstUnseen:
						nextPending < chunks.length
							? {
									index: nextPending,
									sourceTail: text
										.slice(
											chunks[nextPending - 1]?.end ?? 0,
											chunks[nextPending].end,
										)
										.slice(-80),
									expected: expected[chunks[nextPending].end],
									dom: domAtMiss[nextPending] ?? null,
								}
							: null,
					finalDomVisible: domNow,
					finalExpected: expected[text.length],
				},
				frames: {
					count: frames.length,
					p50: r2(pct(frames, 0.5)),
					p95: r2(pct(frames, 0.95)),
					max: r2(Math.max(0, ...frames)),
					over20: frames.filter((f) => f > 20).length,
					over33: frames.filter((f) => f > 33).length,
				},
				longTasksOver50: {
					count: longTasks.length,
					totalMs: r2(longTasks.reduce((s, x) => s + x, 0)),
				},
				// A frame under 50 ms produces NO entry, so "supported, count 0" and
				// "unsupported" are different facts and are reported as such.
				loaf: PerformanceObserver.supportedEntryTypes.includes(
					"long-animation-frame",
				)
					? {
							count: loaf.length,
							scriptMs: r2(loaf.reduce((s, x) => s + x.script, 0)),
							blockingMs: r2(loaf.reduce((s, x) => s + x.blocking, 0)),
							maxMs: r2(Math.max(0, ...loaf.map((x) => x.dur))),
						}
					: null,
				// Forced layout/style time inside geometry reads (see installReadTimer).
				layoutReads: readTimer
					? {
							count: readTimer.count(),
							totalMs: r2(readTimer.total()),
							// Commits that wrote text/nodes vs commits that wrote nothing, and
							// what the forced layout cost in each kind.
							perCommit: (() => {
								const wrote = perCommit.current.filter((c) => c.mutated > 0);
								const idle = perCommit.current.filter((c) => c.mutated === 0);
								const sum = (a: { layoutMs: number }[]) =>
									a.reduce((t, c) => t + c.layoutMs, 0);
								return {
									writing: {
										n: wrote.length,
										layoutMs: r2(sum(wrote)),
										perCommitMs: r2(sum(wrote) / Math.max(1, wrote.length)),
									},
									idle: {
										n: idle.length,
										layoutMs: r2(sum(idle)),
									},
								};
							})(),
							byName: readTimer.byName(),
							bySite: readTimer.bySite(),
							perSecondMs: r2(readTimer.total() / seconds),
						}
					: undefined,
				react: {
					commits: commits.current.length,
					commitsPerSec: r2(commits.current.length / seconds),
					commitMsMedian: r2(pct(durations, 0.5)),
					commitMsP95: r2(pct(durations, 0.95)),
					commitMsMax: r2(Math.max(0, ...durations)),
					commitMsTotal: r2(durations.reduce((s, x) => s + x, 0)),
				},
				firstTextLatencyMs: firstTextAt
					? r2(firstTextAt - firstDeliveredAt)
					: null,
				finalVisibleLagMs: finalVisibleAt
					? r2(finalVisibleAt - lastDeliveredAt)
					: null,
				fade:
					mode === "fade"
						? {
								tracked: ramps.length,
								medianPartialFrames: pct(
									ramps.map((r) => r.partialFrames),
									0.5,
								),
								// There used to be a `shareWithVisibleRamp` (spans with >= 6
								// partial frames) here. It did not move between the base and
								// the paced build (0.53 vs 0.53): the spans that never ramp are
								// mostly settled text that compaction re-created at opacity 1,
								// so the share measures re-parenting, not whether a fade is
								// visible. `first opacity` and `medianPartialFrames` are the
								// fade evidence; do not reintroduce the share as proof.
								minPartialFrames: Math.min(
									...ramps.map((r) => r.partialFrames),
								),
								maxPartialFrames: Math.max(
									...ramps.map((r) => r.partialFrames),
								),
								allMonotonic: ramps.every((r) => r.monotonic),
								firstSampleOpacityMedian: pct(
									ramps.map((r) => r.first),
									0.5,
								),
								sample: fadeDone[Math.floor(fadeDone.length / 2)]?.map(r2),
							}
						: undefined,
			}),
		);
		setDone(true);
	};

	/**
	 * `?battery=realtime:1:0,realtime:3:0,fade:1:0,realtime:1:25` (mode:speed:busy)
	 * runs the configurations back to back in ONE page load and reports a JSON
	 * array, because the harness browser tool has no eval verb and one
	 * navigate-wait-read round trip per configuration is where the time went. The
	 * runs share a page, so each one starts from the same reset state `run`
	 * already establishes (settled rows + prompt, commit log cleared) and a
	 * 600 ms rest separates them so one run's tail animations cannot bleed in.
	 */
	const battery = async (spec: string) => {
		const all: unknown[] = [];
		for (const item of spec.split(",")) {
			const [m, sp, bz, st, sto] = item.split(":");
			await run({
				mode: m as Mode,
				speed: Number(sp ?? 1),
				busy: Number(bz ?? 0),
				steady: st === "steady",
				store: sto === "direct" ? ("direct" as const) : ("raf" as const),
			});
			await new Promise((r) => setTimeout(r, 100));
			all.push({
				config: item,
				...JSON.parse(reportRef.current?.textContent || "{}"),
			});
			await new Promise((r) => setTimeout(r, 600));
		}
		setReport(JSON.stringify(all));
		setDone(true);
	};

	// Autorun is the contract with the browser tool, which has no eval verb.
	// biome-ignore lint/correctness/useExhaustiveDependencies: run once
	useLayoutEffect(() => {
		// A macrotask, not a direct call: `run` begins with `flushSync`, which React
		// refuses (and warns about) inside a lifecycle method.
		if (params.get("autorun") === "1") {
			const spec = params.get("battery");
			const id = window.setTimeout(
				() => void (spec ? battery(spec) : run()),
				0,
			);
			return () => window.clearTimeout(id);
		}
	}, []);

	return (
		<div className="p-4">
			<button type="button" onClick={() => void run()}>
				Run {defaults.mode}
			</button>
			<div className="flex flex-col" style={{ width: 1024, height: 560 }}>
				<Profiler
					id="bench-transcript"
					onRender={(_id, _phase, actual) => {
						commits.current.push({ t: performance.now(), ms: actual });
						// Per-commit attribution: did this commit mutate the DOM, and how
						// much forced layout did the commit's own reads pay? (The
						// observer's queue is drained here so the count is synchronous.)
						const readsNow = readTotal.current?.() ?? 0;
						const mutated = mutationWatch.current?.takeRecords().length ?? 0;
						perCommit.current.push({
							mutated,
							layoutMs: readsNow - lastReadTotal.current,
						});
						lastReadTotal.current = readsNow;
					}}
				>
					<CanonicalTranscript
						transcript={stateOf(records)}
						gate={null}
						waiting={false}
						starting={false}
						startingAfterId={null}
						loadingOlder={false}
						onLoadOlder={noOlderPage}
						containerRef={regionRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
						workingLine={{
							activity: { kind: "text", text: "Writing the review" },
							phase: "thinking",
							clock: false,
						}}
					/>
				</Profiler>
			</div>
			<pre
				ref={reportRef}
				data-lo-bench-report
				data-lo-bench-done={done ? "1" : undefined}
				className="mt-4 whitespace-pre-wrap text-code-sm"
			>
				{report}
			</pre>
		</div>
	);
}

const meta: Meta = {
	title: "Chat/Streaming replay bench",
	parameters: { layout: "fullscreen" },
};
export default meta;
type Story = StoryObj;
export const Realtime: Story = { render: () => <Bench mode="realtime" /> };
export const Fade: Story = { render: () => <Bench mode="fade" /> };
export const Breakdown: Story = { render: () => <Bench mode="breakdown" /> };
