/**
 * Reload-persistent dismissal state for interactive inline generative UI cards
 * (`actions` and `preferences`), keyed by conversation ID, card slot, and
 * payload fingerprint.
 *
 * WHY THIS EXISTS OUTSIDE `InlineUiProvider`:
 * `InlineUiProvider` holds an in-memory registry of live answer sheets, which
 * does not survive a provider remount or an app reload. Returning to a
 * conversation after dismissing a card with the `X` button therefore recreated
 * the sheet with `dismissed: undefined` and reported the card as unanswered
 * again.
 *
 * PRIVACY & STORAGE BOUNDARY:
 * Answer drafts (`values`, `promptDrafts`) stay strictly in memory and are
 * NEVER persisted here. Only `(conversationId, slot, 16-hex payload hash)` is
 * stored, so neither user input nor raw card prose ever lands in `localStorage`.
 * Keying by payload fingerprint also ensures a revised/corrected card emitted
 * at the same `(conversationId, slot)` never inherits an older dismissal.
 *
 * ISOLATION & RESILIENCE:
 * - `conversation` that is `null`, `undefined`, or `""` (Storybook fixtures,
 *   unattached panes) is a strict no-op and never reads or writes `localStorage`.
 * - Every `localStorage` access is guarded so blocked storage or
 *   `QuotaExceededError` fails gracefully while keeping dismissals in memory
 *   for the current renderer session.
 * - Outer and inner `Map` insertion order implements bounded LRU eviction.
 */

const STORAGE_KEY = "lo-inline-card-dismissals";
const MAX_CONVERSATIONS = 256;
const MAX_SLOTS_PER_CONVERSATION = 64;
const HEX_FINGERPRINT_RE = /^[0-9a-f]{16}$/;

type StoredPayload = {
	v: 1;
	byConversation: Record<string, Record<string, string>>;
};

let cache: Map<string, Map<string, string>> | null = null;
let boundWindow: Window | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Renderer `localStorage`, or `null` in SSR / denied-storage environments.
 * Never borrows Node's experimental ambient `localStorage` when `window` is
 * absent.
 */
function browserStorage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage;
	} catch {
		return null;
	}
}

function ensureStorageListener(): void {
	if (
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function" ||
		boundWindow === window
	)
		return;
	boundWindow = window;
	window.addEventListener("storage", (event) => {
		if (event.key === null || event.key === STORAGE_KEY) {
			cache = null;
		}
	});
}

function evictMapToLimit<K, V>(map: Map<K, V>, limit: number): void {
	while (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function parseStored(raw: unknown): Map<string, Map<string, string>> {
	const result = new Map<string, Map<string, string>>();
	if (typeof raw !== "string" || raw.length === 0) return result;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return result;
	}
	if (
		!isPlainObject(parsed) ||
		parsed.v !== 1 ||
		!isPlainObject(parsed.byConversation)
	)
		return result;

	for (const [conversationId, rawSlots] of Object.entries(
		parsed.byConversation,
	)) {
		if (conversationId.length === 0 || !isPlainObject(rawSlots)) continue;
		const slots = new Map<string, string>();
		for (const [slot, fingerprint] of Object.entries(rawSlots)) {
			if (
				slot.length > 0 &&
				typeof fingerprint === "string" &&
				HEX_FINGERPRINT_RE.test(fingerprint)
			) {
				slots.set(slot, fingerprint);
			}
		}
		evictMapToLimit(slots, MAX_SLOTS_PER_CONVERSATION);
		if (slots.size > 0) {
			result.set(conversationId, slots);
		}
	}
	evictMapToLimit(result, MAX_CONVERSATIONS);
	return result;
}

function ensureCache(): Map<string, Map<string, string>> {
	ensureStorageListener();
	if (cache !== null) return cache;
	let raw: string | null = null;
	try {
		raw = browserStorage()?.getItem(STORAGE_KEY) ?? null;
	} catch {
		raw = null;
	}
	cache = parseStored(raw);
	return cache;
}

function persist(store: Map<string, Map<string, string>>): void {
	const storage = browserStorage();
	if (!storage) return;
	try {
		if (store.size === 0) {
			storage.removeItem(STORAGE_KEY);
			return;
		}
		const byConversation: Record<
			string,
			Record<string, string>
		> = Object.create(null);
		for (const [conversationId, slots] of store) {
			if (slots.size === 0) continue;
			const record: Record<string, string> = Object.create(null);
			for (const [slot, fingerprint] of slots) {
				record[slot] = fingerprint;
			}
			byConversation[conversationId] = record;
		}
		const payload: StoredPayload = { v: 1, byConversation };
		storage.setItem(STORAGE_KEY, JSON.stringify(payload));
	} catch {
		/* Blocked storage or QuotaExceededError: keep the in-memory cache for this session. */
	}
}

/**
 * Compact, deterministic 16-hex-character fingerprint of a card payload.
 * Computes two orthogonal 32-bit FNV-1a hashes (forward and reverse over the
 * serialized payload) so raw card prose never enters `localStorage`.
 */
export function inlineCardFingerprint(card: unknown): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(card) ?? "";
	} catch {
		serialized = String(card);
	}
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < serialized.length; i += 1) {
		h1 = Math.imul(h1 ^ serialized.charCodeAt(i), 0x01000193);
		h2 = Math.imul(
			h2 ^ serialized.charCodeAt(serialized.length - 1 - i),
			0x01000193,
		);
	}
	return (
		(h1 >>> 0).toString(16).padStart(8, "0") +
		(h2 >>> 0).toString(16).padStart(8, "0")
	);
}

/** Whether `(conversation, slot)` has a persisted dismissal matching `card`. */
export function isInlineCardDismissed(
	conversation: string | null | undefined,
	slot: string | undefined,
	card: unknown,
): boolean {
	if (!conversation || !slot) return false;
	const slots = ensureCache().get(conversation);
	if (!slots) return false;
	return slots.get(slot) === inlineCardFingerprint(card);
}

/** Persist or clear a single inline card's dismissal state. */
export function writeInlineCardDismissed(
	conversation: string | null | undefined,
	slot: string | undefined,
	card: unknown,
	dismissed: boolean,
): void {
	if (!conversation || !slot) return;
	const store = ensureCache();
	if (dismissed) {
		const slots = store.get(conversation) ?? new Map<string, string>();
		const fingerprint = inlineCardFingerprint(card);
		slots.delete(slot);
		slots.set(slot, fingerprint);
		evictMapToLimit(slots, MAX_SLOTS_PER_CONVERSATION);
		store.delete(conversation);
		store.set(conversation, slots);
		evictMapToLimit(store, MAX_CONVERSATIONS);
		persist(store);
		return;
	}
	const slots = store.get(conversation);
	// Guard clearing by payload fingerprint so retiring an older card at
	// `(conversation, slot)` never erases a newer card's persisted dismissal
	// (e.g., written via cross-window sync).
	if (!slots || slots.get(slot) !== inlineCardFingerprint(card)) return;
	slots.delete(slot);
	store.delete(conversation);
	if (slots.size > 0) {
		store.set(conversation, slots);
	}
	persist(store);
}

/**
 * Persist dismissals for multiple inline cards in one conversation with a
 * single batched `localStorage.setItem` write.
 */
export function dismissInlineCards(
	conversation: string | null | undefined,
	items: readonly { slot: string; card: unknown }[],
): void {
	if (!conversation || items.length === 0) return;
	let wroteAny = false;
	const store = ensureCache();
	const slots = store.get(conversation) ?? new Map<string, string>();
	for (const item of items) {
		if (!item.slot) continue;
		const fingerprint = inlineCardFingerprint(item.card);
		slots.delete(item.slot);
		slots.set(item.slot, fingerprint);
		wroteAny = true;
	}
	if (!wroteAny) return;
	evictMapToLimit(slots, MAX_SLOTS_PER_CONVERSATION);
	store.delete(conversation);
	store.set(conversation, slots);
	evictMapToLimit(store, MAX_CONVERSATIONS);
	persist(store);
}

/** Forget every persisted dismissal for one conversation (e.g., on delete or 404). */
export function forgetInlineCardDismissals(
	conversation: string | null | undefined,
): void {
	if (!conversation) return;
	const store = ensureCache();
	if (!store.delete(conversation)) return;
	persist(store);
}

/** Drop the in-memory cache and remove the storage key. Test-only. */
export function __resetInlineCardDismissals(): void {
	cache = null;
	try {
		browserStorage()?.removeItem(STORAGE_KEY);
	} catch {
		/* Ignore blocked storage during test cleanup. */
	}
}
