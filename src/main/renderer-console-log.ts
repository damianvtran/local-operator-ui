/**
 * Coalesces bursts of repeated renderer warnings/errors before they reach the
 * durable `backend-service.log` file.
 *
 * WHY. `src/main/index.ts` forwards renderer `console-message` warnings and
 * errors to `backend-service.log` so shipped builds retain diagnostics without
 * DevTools open. A renderer loop (such as a 120 Hz `ResizeObserver` error
 * storm) otherwise writes thousands of identical lines per minute, saturating
 * disk I/O and rolling the 10 MB log file over before earlier context can be
 * inspected.
 *
 * HOW. The first occurrence of every distinct `(severity, message)` logs
 * immediately with zero delay. Identical repeats inside `windowMs` are counted
 * in memory (up to a bounded key set so alternating A/B storms are also caught)
 * and emitted as a single `(repeated N more times)` summary when the window
 * closes or the window disposes. When messages stop repeating, zero timers
 * remain armed.
 */

export const RENDERER_CONSOLE_BURST_WINDOW_MS = 5_000;
export const RENDERER_CONSOLE_MAX_TRACKED_KEYS = 16;

export type RendererConsoleTimerHandle = ReturnType<typeof setTimeout>;

export interface RendererConsoleForwarderOptions {
	write: (level: number, line: string) => void;
	windowMs?: number;
	maxTrackedKeys?: number;
	now?: () => number;
	setTimer?: (fn: () => void, delayMs: number) => RendererConsoleTimerHandle;
	clearTimer?: (handle: RendererConsoleTimerHandle) => void;
}

export interface RendererConsoleForwarder {
	forward: (level: string | number | undefined, message: string) => void;
	flush: () => void;
	dispose: () => void;
}

/**
 * Normalize Electron `console-message` levels across Electron 45+ object
 * events (`"debug" | "info" | "warning" | "error"`) and legacy numeric levels
 * (`0..3`).
 */
export function normalizeRendererConsoleLevel(
	level: string | number | undefined,
): number {
	if (typeof level === "number") return Number.isFinite(level) ? level : 0;
	if (typeof level !== "string") return 0;
	switch (level.toLowerCase()) {
		case "error":
		case "3":
			return 3;
		case "warning":
		case "warn":
		case "2":
			return 2;
		case "info":
		case "1":
			return 1;
		default:
			return 0;
	}
}

type BurstEntry = {
	severity: 2 | 3;
	message: string;
	suppressed: number;
	startedAt: number;
};

function formatRepeatSummary(message: string, suppressed: number): string {
	const unit = suppressed === 1 ? "time" : "times";
	return `[renderer] ${message} (repeated ${suppressed} more ${unit})`;
}

export function createRendererConsoleForwarder(
	options: RendererConsoleForwarderOptions,
): RendererConsoleForwarder {
	const windowMs = Math.max(
		1,
		options.windowMs ?? RENDERER_CONSOLE_BURST_WINDOW_MS,
	);
	const maxTrackedKeys = Math.max(
		1,
		options.maxTrackedKeys ?? RENDERER_CONSOLE_MAX_TRACKED_KEYS,
	);
	const now = options.now ?? (() => Date.now());
	const setTimer =
		options.setTimer ?? ((fn, delayMs) => setTimeout(fn, delayMs));
	const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

	const entries = new Map<string, BurstEntry>();
	let flushTimer: RendererConsoleTimerHandle | null = null;
	let flushDeadline = Number.POSITIVE_INFINITY;
	let disposed = false;

	const cancelTimer = () => {
		if (flushTimer !== null) {
			clearTimer(flushTimer);
			flushTimer = null;
			flushDeadline = Number.POSITIVE_INFINITY;
		}
	};

	const emitSummary = (entry: BurstEntry) => {
		if (entry.suppressed <= 0) return;
		const count = entry.suppressed;
		entry.suppressed = 0;
		options.write(entry.severity, formatRepeatSummary(entry.message, count));
	};

	const scheduleNextSweep = (currentTime: number) => {
		if (disposed) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const entry of entries.values()) {
			if (entry.suppressed > 0) {
				const deadline = entry.startedAt + windowMs;
				if (deadline < earliest) earliest = deadline;
			}
		}
		if (!Number.isFinite(earliest)) {
			cancelTimer();
			return;
		}
		if (flushTimer !== null && flushDeadline <= earliest) return;
		cancelTimer();
		flushDeadline = earliest;
		const delay = Math.max(1, earliest - currentTime);
		const handle = setTimer(() => {
			flushTimer = null;
			flushDeadline = Number.POSITIVE_INFINITY;
			sweepExpired(now());
		}, delay);
		if (typeof handle === "object" && handle !== null && "unref" in handle) {
			(handle as { unref?: () => void }).unref?.();
		}
		flushTimer = handle;
	};

	const sweepExpired = (currentTime: number) => {
		for (const [key, entry] of entries) {
			if (currentTime - entry.startedAt < windowMs) continue;
			if (entry.suppressed > 0) {
				emitSummary(entry);
				entry.startedAt = currentTime;
			} else {
				entries.delete(key);
			}
		}
		scheduleNextSweep(currentTime);
	};

	const forward = (rawLevel: string | number | undefined, message: string) => {
		const level = normalizeRendererConsoleLevel(rawLevel);
		if (disposed || level < 2) return;
		const severity: 2 | 3 = level >= 3 ? 3 : 2;
		const key = `${severity}\u0000${message}`;
		const currentTime = now();

		const existing = entries.get(key);
		if (existing !== undefined) {
			// Refresh insertion order for bounded LRU eviction.
			entries.delete(key);
			entries.set(key, existing);
			if (currentTime - existing.startedAt < windowMs) {
				existing.suppressed += 1;
				scheduleNextSweep(currentTime);
				return;
			}
			// Window elapsed before timer tick ran: flush any prior repeats, then
			// start a clean window.
			if (existing.suppressed > 0) {
				emitSummary(existing);
				existing.startedAt = currentTime;
				// This arrival starts the new window as the next suppressed count so a
				// steady burst stays bounded to one line per window without doubling.
				existing.suppressed = 1;
				scheduleNextSweep(currentTime);
				return;
			}
			existing.startedAt = currentTime;
			options.write(severity, `[renderer] ${message}`);
			return;
		}

		// Evict expired quiet entries first; if still at capacity, flush and evict
		// the oldest entry so memory stays strictly O(maxTrackedKeys).
		if (entries.size >= maxTrackedKeys) {
			for (const [oldKey, oldEntry] of entries) {
				if (
					oldEntry.suppressed === 0 &&
					currentTime - oldEntry.startedAt >= windowMs
				) {
					entries.delete(oldKey);
				}
			}
		}
		if (entries.size >= maxTrackedKeys) {
			const oldest = entries.entries().next().value;
			if (oldest !== undefined) {
				const [oldestKey, oldestEntry] = oldest;
				emitSummary(oldestEntry);
				entries.delete(oldestKey);
				scheduleNextSweep(currentTime);
			}
		}

		entries.set(key, {
			severity,
			message,
			suppressed: 0,
			startedAt: currentTime,
		});
		options.write(severity, `[renderer] ${message}`);
	};

	const flush = () => {
		cancelTimer();
		const currentTime = now();
		for (const entry of entries.values()) {
			if (entry.suppressed > 0) {
				emitSummary(entry);
				entry.startedAt = currentTime;
			}
		}
	};

	const dispose = () => {
		if (disposed) return;
		flush();
		disposed = true;
		entries.clear();
	};

	return { forward, flush, dispose };
}
