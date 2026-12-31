#!/usr/bin/env node
/**
 * Transparent `--import` preload that unrefs long-lived (>= 10 s) TanStack Query
 * background timers (`Removable.scheduleGc`, `QueryObserver.#updateStaleTimeout`,
 * and `QueryObserver.#updateRefetchInterval`) inside desktop test workers.
 *
 * WHY THIS EXISTS. `@tanstack/query-core` schedules a ref'd `setTimeout(..., 300_000)`
 * garbage-collection timer whenever `window` is defined (which JSDOM sets) and a
 * test constructs a `QueryClient` without `gcTime: Infinity` or leaves an async
 * query/mutation settling after `client.clear()`, plus ref'd stale timeouts and
 * `refetchInterval` timers on mounted observers. In a browser those timers are
 * background cache housekeeping that never block tab close; in Node.js they hold
 * an otherwise finished `node --test` worker process open for 5–10 minutes after
 * all tests have passed. On CI run 53047787426, 10 test files across 8 of 10
 * shards each stalled 300 s at process exit for this exact reason.
 *
 * WHY A `globalThis` TIMER WRAPPER INSTEAD OF PATCHING `node_modules`. Desktop
 * tests load `@tanstack/query-core` both externally (`packages: "external"`) and
 * inlined into ad-hoc `esbuild` bundles (ESM and CJS, modern and legacy builds,
 * and through JSDOM's `window.setTimeout` which delegates to `globalThis.setTimeout`).
 * Inspecting the callback only when `delay >= 10_000` catches every external and
 * bundled copy with zero production `src/` changes and zero overhead on short timers.
 *
 * SAFETY & BYPASS GUARANTEES.
 *  - Set `LO_DISABLE_QUERY_TIMER_UNREF=1` to stand down completely.
 *  - Timers are ONLY `.unref()`'d — never cancelled, skipped, or accelerated —
 *    so cache GC, stale transitions, and refetch intervals fire identically
 *    while any test is running.
 *  - Delays below `MIN_UNREF_DELAY_MS` (10 s) stay ref'd so unit tests that
 *    deliberately await short `gcTime` / `staleTime` / `refetchInterval` values
 *    (e.g. 20–500 ms) via cache subscriptions keep the event loop alive.
 *  - Non-TanStack long timers (such as the 60 s / 120 s watchdog-harness timers
 *    in the memory-guard and runner suites) are never matched and remain ref'd.
 *  - Preserves own symbol properties (e.g. `util.promisify.custom`) and stays
 *    compatible with `node:test`'s `mock.timers` (`enable` / `tick` / `reset`).
 */

export const DISABLE_ENV = "LO_DISABLE_QUERY_TIMER_UNREF";

/**
 * Only unref TanStack Query background timers at or above 10 seconds so short
 * unit tests that explicitly await `gcTime`/`staleTime`/`refetchInterval`
 * callbacks remain ref'd while production defaults (30 s–10 m) never stall exit.
 */
export const MIN_UNREF_DELAY_MS = 10_000;

const INSTALLED_SYMBOL = Symbol.for(
	"local-operator-ui.query-timer-unref-preload.installed",
);

/**
 * Identify `@tanstack/query-core`'s background `setTimeout` callbacks:
 *  - `Removable.scheduleGc`: `() => { this.optionalRemove(); }`
 *  - `QueryObserver.#updateStaleTimeout`: `() => { if (!...isStale) { this.updateResult(); } }`
 */
export function isTanStackBackgroundTimeout(fn) {
	if (typeof fn !== "function") return false;
	try {
		const src = Function.prototype.toString.call(fn);
		return (
			src.includes("optionalRemove") ||
			(src.includes("isStale") && src.includes("updateResult"))
		);
	} catch {
		return false;
	}
}

/**
 * Identify `@tanstack/query-core`'s background `setInterval` callback:
 *  - `QueryObserver.#updateRefetchInterval`: checks `refetchIntervalInBackground`
 */
export function isTanStackBackgroundInterval(fn) {
	if (typeof fn !== "function") return false;
	try {
		const src = Function.prototype.toString.call(fn);
		return src.includes("refetchIntervalInBackground");
	} catch {
		return false;
	}
}

function copyOwnSymbols(source, target) {
	for (const sym of Object.getOwnPropertySymbols(source)) {
		const desc = Object.getOwnPropertyDescriptor(source, sym);
		if (!desc) continue;
		try {
			Object.defineProperty(target, sym, desc);
		} catch {
			// Ignore non-configurable symbols if any runtime adds them.
		}
	}
}

function isLongDelay(delay) {
	const ms = Number(delay);
	return Number.isFinite(ms) && ms >= MIN_UNREF_DELAY_MS;
}

export function installQueryTimerUnref() {
	if (process.env[DISABLE_ENV] === "1") return false;
	if (globalThis[INSTALLED_SYMBOL]) return false;
	globalThis[INSTALLED_SYMBOL] = true;

	const origSetTimeout = globalThis.setTimeout;
	if (typeof origSetTimeout === "function") {
		const wrappedSetTimeout = function setTimeoutWithQueryTimerUnref(
			fn,
			delay,
			...rest
		) {
			const handle = origSetTimeout.call(this, fn, delay, ...rest);
			if (
				isLongDelay(delay) &&
				handle !== null &&
				typeof handle === "object" &&
				typeof handle.unref === "function" &&
				isTanStackBackgroundTimeout(fn)
			) {
				handle.unref();
			}
			return handle;
		};
		copyOwnSymbols(origSetTimeout, wrappedSetTimeout);
		globalThis.setTimeout = wrappedSetTimeout;
	}

	const origSetInterval = globalThis.setInterval;
	if (typeof origSetInterval === "function") {
		const wrappedSetInterval = function setIntervalWithQueryTimerUnref(
			fn,
			delay,
			...rest
		) {
			const handle = origSetInterval.call(this, fn, delay, ...rest);
			if (
				isLongDelay(delay) &&
				handle !== null &&
				typeof handle === "object" &&
				typeof handle.unref === "function" &&
				isTanStackBackgroundInterval(fn)
			) {
				handle.unref();
			}
			return handle;
		};
		copyOwnSymbols(origSetInterval, wrappedSetInterval);
		globalThis.setInterval = wrappedSetInterval;
	}

	return true;
}

installQueryTimerUnref();
