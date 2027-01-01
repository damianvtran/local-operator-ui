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

/**
 * The negotiation flags a prewarmed stream was opened with, structural so this
 * leaf module needs no import from `desktop-api.ts` (which registers it).
 */
export type PrewarmedSnapshotNegotiation = {
	inlineUi: boolean;
	inlineUiProviderLogin: boolean;
	openFrame: boolean;
	journalOrder: boolean;
	peerJournalSource: boolean;
	condensed: boolean;
	displayMode: DesktopDisplayMode;
	hideCrossSession: boolean;
};

/**
 * The snapshot frame a prewarm already holds for a conversation, read WITHOUT
 * consuming the prewarm (`peekPrewarmedSnapshot`, registered by `desktop-api.ts`).
 *
 * `data` is the raw `DesktopStreamEvent.data` JSON of the snapshot frame, so the
 * caller parses it on its own path (`JSON.parse`); the rest is what the adopter
 * needs to prove the prewarm WILL be adopted before it seeds state from it -
 * the record's own negotiation and request cursor.
 */
export type PrewarmedSnapshotPeek = {
	data: string;
	negotiation: PrewarmedSnapshotNegotiation;
	epoch?: string;
	afterSeq?: number;
	deltaResume?: boolean;
};

export type PrewarmedSnapshotReader = (
	sessionId: string,
) => PrewarmedSnapshotPeek | null;

let snapshotReader: PrewarmedSnapshotReader | null = null;

/** Register `desktop-api.ts`'s snapshot peek for the prewarm slot. */
export function registerPrewarmedSnapshotReader(
	reader: PrewarmedSnapshotReader | null,
): void {
	snapshotReader = reader;
}

/**
 * Read the snapshot a held prewarm already buffered for `sessionId`, or `null`.
 *
 * A leaf seam like `invokePrewarmSessionStream`: node test suites that stub
 * `@shared/api/local-operator/desktop-api` never register a reader, so every
 * such bundle gets `null` (no snapshot to seed from) instead of a missing
 * export. Never throws.
 */
export function peekPrewarmedSnapshot(
	sessionId: string,
): PrewarmedSnapshotPeek | null {
	if (!sessionId || snapshotReader === null) return null;
	try {
		return snapshotReader(sessionId);
	} catch {
		return null;
	}
}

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
