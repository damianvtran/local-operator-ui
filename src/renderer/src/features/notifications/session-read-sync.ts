/**
 * Session-level notification read convergence on desktop.
 *
 * WHY THIS EXISTS. Mobile's Inbox badge and sidebar attention marks read
 * `notifications.db`, not `attention.db`. Before this module, desktop only
 * marked notify rows read when an individual `<FlagLine>` sat in the viewport
 * after a fresh input edge (`in-view-read.ts`), so simply viewing a conversation
 * left its non-ask notify rows unread on the phone. Viewing a conversation in a
 * visible, focused window for a continuous dwell now marks that session's
 * already-observed unread, non-dismissed, non-ask rows read with exact
 * `{id, revision}` tokens through `useNotificationsWrite`
 * (`op: "notifications.read"`, `verb: "read"`), which updates the shared caches
 * and lets the host's push worker broadcast the cross-device invalidation.
 *
 * WHAT THIS NEVER DOES (R10 / ATTENTION.md boundaries).
 * - Never `all` or `sessionId`+`throughSeq` sweeps, never `unread`, never
 *   `dismiss`, never `ask:` or `source === "ask"` rows. Only `{ items }` tokens:
 *   no `receipt`/`throughSeq` on the target, so the PATCH body is only `ids`.
 * - Never relaxes `notifications.seen` or `attention.db` completion acks:
 *   `anchor_id` is not required here (a token read needs only id + revision),
 *   while `useCompletionView` and `FlagLine`'s input-edge reader stay unchanged.
 * - Never loops on refetches, `skipped: "already"`, or `stale_revision`, and
 *   never retries a network failure on a timer. A resolved write records the
 *   attempted revision per id; a newer revision or a new id is required for
 *   another attempt. A rejected write enters a cooldown and then waits for a
 *   fresh focus/visibility re-entry (or fresh session entry / new tokens).
 *
 * Pure and DOM-free so `scripts/notifications-session-read-sync.test.mjs` can
 * drive clock, timers, foreground and item updates deterministically.
 */
import type {
	DesktopNotificationItem,
	DesktopNotificationToken,
} from "../../../../shared/desktop-control-contract";

/** Continuous foreground dwell before observed unread rows are marked read. */
export const SESSION_READ_SYNC_DWELL_MS = 1_000;
/** Quiet period after a failed write before any re-entry may retry. */
export const SESSION_READ_SYNC_FAILURE_COOLDOWN_MS = 30_000;
/** `notificationsTarget.items` schema ceiling (`desktop-contract.ts`). */
export const SESSION_READ_SYNC_BATCH_MAX = 500;

/*
 * `notificationId` in `desktop-contract.ts` admits `n_<base32>` for notify rows
 * and `ask:...` for asks. Keeping only canonical notify ids means one odd row
 * id can never fail schema validation for a whole 500-token batch. Token shape
 * `{ id, revision }` is identical to `notifications-api.ts`'s `tokensOf` output.
 */
const NOTIFY_ITEM_ID_PATTERN = /^n_[a-z2-7]{4,32}$/;

const tokenKey = (token: { id: string; revision: number }): string =>
	`${token.id}@${token.revision}`;

/**
 * The exact observed `{id, revision}` tokens eligible for a session read write:
 * unread, undismissed, non-ask `notify` rows owned by `sessionId` only. Deduped
 * by id (highest revision wins) and sorted by id so rerenders, refetches and
 * list reordering produce the same tokens and batches.
 */
export function selectSessionUnreadTokens(
	items: readonly DesktopNotificationItem[] | undefined,
	sessionId: string | null,
): DesktopNotificationToken[] {
	if (!sessionId || !items) return [];
	const byId = new Map<string, DesktopNotificationToken>();
	for (const item of items) {
		if (
			item.source !== "notify" ||
			item.id.startsWith("ask:") ||
			!NOTIFY_ITEM_ID_PATTERN.test(item.id) ||
			item.session?.id !== sessionId ||
			item.read ||
			item.dismissed ||
			!Number.isInteger(item.revision) ||
			item.revision < 1
		)
			continue;
		const previous = byId.get(item.id);
		if (!previous || item.revision > previous.revision)
			byId.set(item.id, { id: item.id, revision: item.revision });
	}
	return [...byId.values()].sort((a, b) =>
		a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
}

/** Order-independent signature of a sorted token batch. */
export function sessionReadTokensSignature(
	tokens: readonly DesktopNotificationToken[],
): string {
	return tokens.map(tokenKey).join(",");
}

export type SessionReadSyncInput = {
	sessionId: string | null;
	enabled: boolean;
	/** False while the session's notification query is still loading. */
	loaded: boolean;
	items: readonly DesktopNotificationItem[] | undefined;
};

export type SessionReadSyncOptions = {
	post: (tokens: DesktopNotificationToken[]) => Promise<unknown>;
	now?: () => number;
	setTimer?: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
	dwellMs?: number;
	failureCooldownMs?: number;
	batchMax?: number;
};

/**
 * Drives dwell, foreground gating, attempt dedupe and failure cooldown for one
 * mounted `FlagLinesProvider` (one conversation view). Call `update` after
 * renders and `setForeground` on `visibilitychange` / `focus` / `blur`.
 */
export function createSessionReadSync(options: SessionReadSyncOptions) {
	const post = options.post;
	const now = options.now ?? (() => Date.now());
	const setTimerImpl =
		options.setTimer ??
		((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
	const clearTimerImpl =
		options.clearTimer ??
		((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
	const dwellMs = options.dwellMs ?? SESSION_READ_SYNC_DWELL_MS;
	const failureCooldownMs =
		options.failureCooldownMs ?? SESSION_READ_SYNC_FAILURE_COOLDOWN_MS;
	const batchMax = Math.max(
		1,
		Math.min(
			SESSION_READ_SYNC_BATCH_MAX,
			Math.floor(options.batchMax ?? SESSION_READ_SYNC_BATCH_MAX),
		),
	);

	let disposed = false;
	let foregroundState = false;
	let sessionId: string | null = null;
	let eligible = false;
	let tokens: DesktopNotificationToken[] = [];
	/** Highest revision per id the server has already answered for. */
	let attempted = new Map<string, number>();
	let inFlight = false;
	let generation = 0;
	let dwellSinceMs: number | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	let focusEpoch = 0;
	let failureCooldownUntilMs = 0;
	let failedAtFocusEpoch = -1;
	let failedTokenKeys = new Set<string>();

	const stopDwell = () => {
		if (timer !== null) {
			clearTimerImpl(timer);
			timer = null;
		}
		dwellSinceMs = null;
	};

	const computeDue = (nowMs: number): DesktopNotificationToken[] => {
		if (nowMs < failureCooldownUntilMs) return [];
		return tokens.filter((token) => {
			const done = attempted.get(token.id);
			if (done !== undefined && done >= token.revision) return false;
			if (
				focusEpoch <= failedAtFocusEpoch &&
				failedTokenKeys.has(tokenKey(token))
			)
				return false;
			return true;
		});
	};

	const flush = async (): Promise<void> => {
		if (disposed || !foregroundState || !eligible || inFlight) {
			schedule();
			return;
		}
		const due = computeDue(now());
		if (due.length === 0) {
			schedule();
			return;
		}
		const batches: DesktopNotificationToken[][] = [];
		for (let index = 0; index < due.length; index += batchMax)
			batches.push(due.slice(index, index + batchMax));
		inFlight = true;
		const flushGeneration = generation;
		try {
			for (let index = 0; index < batches.length; index += 1) {
				if (disposed || flushGeneration !== generation) return;
				const batch = batches[index];
				try {
					// Only `{id, revision}` tokens leave this module: never `all`,
					// `sessionId`/`throughSeq` sweeps or `receipt` reconciliation.
					await post(
						batch.map((token) => ({ id: token.id, revision: token.revision })),
					);
				} catch {
					if (flushGeneration === generation) {
						failureCooldownUntilMs = now() + failureCooldownMs;
						failedAtFocusEpoch = focusEpoch;
						failedTokenKeys = new Set(
							batches.slice(index).flat().map(tokenKey),
						);
					}
					return;
				}
				if (flushGeneration !== generation) return;
				for (const token of batch) {
					const previous = attempted.get(token.id);
					if (previous === undefined || token.revision > previous)
						attempted.set(token.id, token.revision);
				}
			}
		} finally {
			if (flushGeneration === generation) {
				inFlight = false;
				schedule();
			}
		}
	};

	function schedule(): void {
		if (disposed) return;
		const due =
			!inFlight && foregroundState && eligible ? computeDue(now()) : [];
		if (due.length === 0) {
			stopDwell();
			return;
		}
		// A running dwell belongs to the current continuous foreground visit:
		// rerenders and refetches with a new array identity must not restart it.
		if (dwellSinceMs !== null) return;
		dwellSinceMs = now();
		timer = setTimerImpl(() => {
			timer = null;
			if (disposed) return;
			const firedAt = now();
			const since = dwellSinceMs ?? firedAt;
			const shortBy = dwellMs - (firedAt - since);
			// Host timers can wake a millisecond early (see `in-view-read.ts`): sleep
			// the remainder instead of dropping the dwell or shortening it.
			if (shortBy > 0) {
				timer = setTimerImpl(() => {
					timer = null;
					if (disposed) return;
					dwellSinceMs = null;
					void flush();
				}, shortBy);
				return;
			}
			dwellSinceMs = null;
			void flush();
		}, dwellMs);
	}

	return {
		update(input: SessionReadSyncInput): void {
			if (disposed) return;
			if (input.sessionId !== sessionId) {
				sessionId = input.sessionId;
				generation += 1;
				inFlight = false;
				attempted = new Map();
				failureCooldownUntilMs = 0;
				failedAtFocusEpoch = -1;
				failedTokenKeys = new Set();
				stopDwell();
			}
			eligible = input.enabled && Boolean(input.sessionId) && input.loaded;
			tokens =
				eligible && input.sessionId
					? selectSessionUnreadTokens(input.items, input.sessionId)
					: [];
			schedule();
		},
		setForeground(next: boolean): void {
			if (disposed || next === foregroundState) return;
			foregroundState = next;
			if (next) {
				focusEpoch += 1;
				/*
				 * A focus return INSIDE the failure cooldown does not bank a retry
				 * for later: the reader has to re-enter once the cooldown has
				 * actually elapsed (or fresh ids/revisions must arrive).
				 */
				if (now() < failureCooldownUntilMs) failedAtFocusEpoch = focusEpoch;
			} else {
				stopDwell();
			}
			schedule();
		},
		dispose(): void {
			disposed = true;
			stopDwell();
		},
	};
}
