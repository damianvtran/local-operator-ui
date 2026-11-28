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
function schedule(text: string, random: () => number, speed: number) {
	const chunks: Chunk[] = [];
	let at = 0;
	let end = 0;
	while (end < text.length) {
		const roll = random();
		let size: number;
		let gap: number;
		if (roll < 0.08) {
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
	const timed = <T,>(fn: (...a: unknown[]) => T) =>
		function (this: unknown, ...a: unknown[]): T {
			const t = performance.now();
			try {
				return fn.apply(this, a);
			} finally {
				total += performance.now() - t;
				count += 1;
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
		holder[name] = timed(original) as never;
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
					total += performance.now() - t;
					count += 1;
				}
			},
		});
		undo.push(() => Object.defineProperty(owner, name, d));
	}
	return {
		total: () => total,
		count: () => count,
		undo: () => {
			for (const fn of undo) fn();
		},
	};
}

type Mode = "realtime" | "fade" | "breakdown";

function Bench({ mode: initial }: { mode: Mode }) {
	const params = new URLSearchParams(window.location.search);
	const mode = (params.get("mode") as Mode | null) ?? initial;
	const speed = Number(params.get("speed") ?? 1);
	const analytics = usePostHog();
	useLayoutEffect(() => analytics?.opt_out_capturing(), [analytics]);
	const regionRef = useRef<HTMLDivElement>(null);
	const [records, setRecords] = useState<TranscriptRecord[]>(settledRecords);
	const [report, setReport] = useState("");
	const [done, setDone] = useState(false);
	const commits = useRef<{ t: number; ms: number }[]>([]);

	const run = async () => {
		const random = rng(Number(params.get("seed") ?? 20261127));
		const text = buildDocument(random, 11_500);
		const chunks = schedule(text, random, speed);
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
		const tick = (t: number) => {
			if (lastFrame) frames.push(t - lastFrame);
			lastFrame = t;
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
		const probe = (now: number) => {
			if (firstDeliveredAt && !firstTextAt && liveText().trim() !== "")
				firstTextAt = now;
			if (lastDeliveredAt && !finalVisibleAt) {
				const full = region?.textContent ?? "";
				if (full.replace(/\s+/g, " ").includes(tail)) finalVisibleAt = now;
			}
			if (mode === "fade" && region) {
				for (const span of region.querySelectorAll(".lo-stream-ink")) {
					if (!fade.has(span) && fade.size + fadeDone.length < 60)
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
		const deliver = (index: number) => {
			const n = chunks[index].end;
			const last = index === chunks.length - 1;
			firstDeliveredAt ||= performance.now();
			if (last) lastDeliveredAt = performance.now();
			setRecords([...settled, prompt, live(n, !last)]);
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

		const readTimer = mode === "realtime" ? installReadTimer() : null;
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

	// Autorun is the contract with the browser tool, which has no eval verb.
	// biome-ignore lint/correctness/useExhaustiveDependencies: run once
	useLayoutEffect(() => {
		// A macrotask, not a direct call: `run` begins with `flushSync`, which React
		// refuses (and warns about) inside a lifecycle method.
		if (params.get("autorun") === "1") {
			const id = window.setTimeout(() => void run(), 0);
			return () => window.clearTimeout(id);
		}
	}, []);

	return (
		<div className="p-4">
			<button type="button" onClick={() => void run()}>
				Run {mode}
			</button>
			<div className="flex flex-col" style={{ width: 1024, height: 560 }}>
				<Profiler
					id="bench-transcript"
					onRender={(_id, _phase, actual) => {
						commits.current.push({ t: performance.now(), ms: actual });
					}}
				>
					<CanonicalTranscript
						transcript={stateOf(records)}
						gate={null}
						waiting={false}
						starting={false}
						startingAfterId={null}
						loadingOlder={false}
						onLoadOlder={async () => false}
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
