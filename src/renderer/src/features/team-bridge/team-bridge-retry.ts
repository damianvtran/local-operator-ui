/**
 * Shared transient-read classification, retry-after backoff and concurrency
 * limiter for Team Bridge reads that draw on the hub's shared
 * `conversation-reads` budget (120/min, shared with chat, inbox and badges).
 *
 * Kept free of React so hooks and node tests share the exact same predicates.
 */
import { isDesktopAbortError } from "@shared/api/local-operator/desktop-api";
import { isCancelledError } from "@tanstack/react-query";

/**
 * Read an own data `status` without invoking getters, coercion or `toJSON`.
 * Plain `Error` authority fences ("Team Bridge read authority changed", "Owner
 * audit authority changed"), schema `ZodError`s and validation errors have no
 * own `status` and therefore return `undefined` — never confused with the
 * `null` status that `DesktopControlError` reserves for transport failures.
 */
function ownStatus(error: unknown): number | null | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value = Object.getOwnPropertyDescriptor(error, "status")?.value;
	return typeof value === "number" || value === null ? value : undefined;
}

/** Aborts and TanStack cancellations are never retried and never transient. */
export function isCancelledOrAbortReadError(error: unknown): boolean {
	return isCancelledError(error) || isDesktopAbortError(error);
}

/**
 * Transient read failure: HTTP 429 (shared-budget rate limit), 5xx, or a
 * `status: null` transport failure (`DesktopControlError` when IPC rejected,
 * the backend was unreachable, or the request deadline passed). Auth and
 * permission refusals (401/403/409), missing routes/messages (404) and bad
 * requests (422) never classify as transient.
 */
export function isTransientReadFailure(error: unknown): boolean {
	if (isCancelledOrAbortReadError(error)) return false;
	const status = ownStatus(error);
	if (status === null) return true;
	return (
		status === 429 ||
		(typeof status === "number" &&
			Number.isInteger(status) &&
			status >= 500 &&
			status <= 599)
	);
}

/**
 * The wait the server asked for, in ms: `detail.retry_after_seconds` (also
 * checking the nested `detail.details` envelope some proxy refusals use) then
 * `retryAfterMs` (`detail.retry_after_ms` lifted by `desktopResult`).
 */
export function readRetryAfterMs(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const detail = (error as { detail?: unknown }).detail;
	const body =
		detail && typeof detail === "object"
			? (detail as {
					retry_after_seconds?: unknown;
					details?: { retry_after_seconds?: unknown } | null;
				})
			: null;
	const seconds =
		body?.retry_after_seconds ?? body?.details?.retry_after_seconds;
	if (typeof seconds === "number" && Number.isFinite(seconds))
		return seconds * 1_000;
	const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
	return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
		? retryAfterMs
		: undefined;
}

export const READ_RETRY_MIN_MS = 1_000;
export const READ_RETRY_MAX_MS = 30_000;

/**
 * Retry delay for TanStack's 1-based `failureCount`: honours the server's stated
 * wait clamped to 1s..30s (never hammering a 429 budget on a 0s hint, never
 * parking a pane for minutes on a large one), else 1s, 2s, 4s... capped at 30s.
 */
export function boundedReadRetryDelayMs(
	failureCount: number,
	error: unknown,
): number {
	const stated = readRetryAfterMs(error);
	if (stated !== undefined)
		return Math.min(READ_RETRY_MAX_MS, Math.max(READ_RETRY_MIN_MS, stated));
	const exponent = Math.min(Math.max(failureCount - 1, 0), 5);
	return Math.min(READ_RETRY_MAX_MS, READ_RETRY_MIN_MS * 2 ** exponent);
}

/**
 * Fair FIFO concurrency limiter. `active` is incremented synchronously inside
 * `pump` before a waiter is released, so no new caller can barge into a freed
 * slot ahead of queued work. Every caller releases in `finally` via `run`.
 */
export function createLookupLimiter(maxConcurrent: number) {
	let active = 0;
	const queue: Array<() => void> = [];
	const pump = () => {
		while (active < maxConcurrent && queue.length > 0) {
			active += 1;
			const resolve = queue.shift();
			resolve?.();
		}
	};
	return async function run<T>(task: () => Promise<T>): Promise<T> {
		await new Promise<void>((resolve) => {
			queue.push(resolve);
			pump();
		});
		try {
			return await task();
		} finally {
			active -= 1;
			pump();
		}
	};
}
