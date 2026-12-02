import type { DesktopDisplayMode } from "../../../../../shared/desktop-session-contract";

export type PrewarmSessionStreamOptions = {
	remoteOwned?: boolean;
	displayMode?: DesktopDisplayMode;
	hideCrossSession?: boolean;
};

export type PrewarmSessionStreamFn = (
	sessionId: string,
	options?: PrewarmSessionStreamOptions,
) => void;

const UI_PREFERENCES_STORAGE_KEY = "ui-preferences-storage";

let prewarmFn: PrewarmSessionStreamFn | null = null;
let displayModeReader: (() => DesktopDisplayMode) | null = null;

/**
 * Register the transport's `prewarmSessionStream` implementation.
 *
 * Dependency inversion: `canonical-sessions-store.ts` is bundled by dozens of
 * node test suites whose `@shared/api/local-operator/desktop-api` fixtures
 * re-export only error classes and stub `desktopResult`. Keeping this relative
 * leaf seam lets `desktop-api.ts` register the real prewarmer on module load
 * without adding a new named export requirement to every store test stub.
 */
export function registerPrewarmSessionStream(
	fn: PrewarmSessionStreamFn | null,
): void {
	prewarmFn = fn;
}

/**
 * Invoke the registered stream prewarmer if present.
 *
 * Callers wrap this in `try / catch` because stream prewarming is a
 * best-effort latency optimisation and must never fail a send path.
 */
export function invokePrewarmSessionStream(
	sessionId: string,
	options?: PrewarmSessionStreamOptions,
): void {
	prewarmFn?.(sessionId, options);
}

/**
 * Register the live display-mode reader (`readCurrentTranscriptDisplayMode`)
 * without pulling `@shared/i18n` into the store's relative import graph.
 */
export function registerPrewarmDisplayModeReader(
	reader: (() => DesktopDisplayMode) | null,
): void {
	displayModeReader = reader;
}

/**
 * Read the current transcript display mode for condensed prewarm negotiation
 * parity without importing the UI preferences store or `@shared/i18n`.
 */
export function readPrewarmDisplayMode(): DesktopDisplayMode {
	if (displayModeReader !== null) return displayModeReader();
	try {
		const storage =
			typeof globalThis !== "undefined" ? globalThis.localStorage : undefined;
		const raw = storage?.getItem(UI_PREFERENCES_STORAGE_KEY);
		if (!raw) return "by-turn";
		const parsed = JSON.parse(raw) as {
			state?: { transcriptDisplayMode?: unknown };
		} | null;
		return parsed?.state?.transcriptDisplayMode === "by-response"
			? "by-response"
			: "by-turn";
	} catch {
		return "by-turn";
	}
}
