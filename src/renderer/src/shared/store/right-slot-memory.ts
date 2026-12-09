/**
 * The right slot's per-conversation memory (issue #894), simplified around the
 * Unified Right Canvas (`redesign-spec.md` §4.1).
 *
 * Each conversation remembers whether its Right Canvas was open (its ordered
 * tabs and active tab live per conversation in `canvas-store.ts`):
 * - an entry is a `[key, "canvas"]` pair, newest LAST (LRU capped at 64);
 * - a CLOSED pane is the ABSENCE of an entry;
 * - `draft:` entries live in memory only (dropped on persist and hydrate);
 * - legacy entries from pre-unification builds (`"browser"`, `"console"`,
 *   `"code"`) normalize to `"canvas"` on hydration while retired `"run"`
 *   entries drop cleanly (Overview Card now owns run activity).
 */

/** The single durable occupant of the right slot. */
export type MemoryPane = "canvas";

/** Legacy pane spellings accepted on migration / hydration. */
const LEGACY_CANVAS_PANES: ReadonlySet<string> = new Set([
	"canvas",
	"browser",
	"console",
	"code",
]);

/** One remembered occupant: the conversation's key and the unified canvas marker. */
export type RightSlotMemoryEntry = readonly [string, MemoryPane];

/** The memory list, newest last. */
export type RightSlotMemory = ReadonlyArray<RightSlotMemoryEntry>;

/** Maximum conversations remembered in persisted preferences. */
export const RIGHT_SLOT_MEMORY_CAP = 64;

/** The single durable pane in precedence order. */
export const MEMORY_PANES: ReadonlyArray<MemoryPane> = ["canvas"];

/** Legacy flag names inspected by pre-v3/v8 migrations. */
export const LEGACY_MEMORY_FLAGS: ReadonlyArray<readonly [string, string]> = [
	["canvas", "isCanvasOpen"],
	["run", "isRunPanelOpen"],
	["browser", "isBrowserPaneOpen"],
	["console", "isConsolePaneOpen"],
	["code", "isCodeReviewPaneOpen"],
];

/** Whether a value is a current remembered pane (`"canvas"`). */
export function isMemoryPane(value: unknown): value is MemoryPane {
	return value === "canvas";
}

/**
 * Normalize a persisted pane name (including pre-unification `"browser"`,
 * `"console"`, `"code"`) into `"canvas"`, or `null` if retired/invalid.
 */
export function normalizeMemoryPane(value: unknown): MemoryPane | null {
	if (typeof value !== "string") return null;
	return LEGACY_CANVAS_PANES.has(value) ? "canvas" : null;
}

/** Whether a key names an ephemeral draft rather than a durable session. */
export function isDraftMemoryKey(key: string): boolean {
	return key.startsWith("draft:");
}

/** The pane a conversation remembers, or undefined when closed/absent. */
export function memoryRead(
	memory: RightSlotMemory,
	key: string,
): MemoryPane | undefined {
	for (let index = memory.length - 1; index >= 0; index -= 1) {
		const entry = memory[index];
		if (entry[0] === key) return entry[1];
	}
	return undefined;
}

/** Cap the list, dropping oldest entries from the front. */
function withCap(memory: RightSlotMemory): RightSlotMemory {
	return memory.length > RIGHT_SLOT_MEMORY_CAP
		? memory.slice(memory.length - RIGHT_SLOT_MEMORY_CAP)
		: memory;
}

/** Record that `key` has the right canvas open, moving it to the newest end. */
export function memoryPut(
	memory: RightSlotMemory,
	key: string,
	pane: MemoryPane = "canvas",
): RightSlotMemory {
	return withCap([
		...memory.filter(([entryKey]) => entryKey !== key),
		[key, pane],
	]);
}

/** Drop a conversation's entry when it matches `pane`. */
export function memoryRemove(
	memory: RightSlotMemory,
	key: string,
	pane: MemoryPane = "canvas",
): RightSlotMemory {
	if (memoryRead(memory, key) !== pane) return memory;
	return memory.filter(([entryKey]) => entryKey !== key);
}

/** Drop a conversation's entry unconditionally (explicit user dismissal). */
export function memoryDismiss(
	memory: RightSlotMemory,
	key: string,
): RightSlotMemory {
	if (memoryRead(memory, key) === undefined) return memory;
	return memory.filter(([entryKey]) => entryKey !== key);
}

/** Carry a draft's remembered open state across draft admission (`draft:*` → sessionId). */
export function memoryCarry(
	memory: RightSlotMemory,
	from: string,
	to: string,
): RightSlotMemory {
	const pane = memoryRead(memory, from);
	if (pane === undefined) return memory;
	return withCap([
		...memory.filter(([key]) => key !== from && key !== to),
		[to, pane],
	]);
}

/** The single durable flag projected from a conversation's right-slot memory. */
export type RightSlotFlagProjection = {
	isRightCanvasOpen: boolean;
};

const NO_PANE_OPEN: RightSlotFlagProjection = Object.freeze({
	isRightCanvasOpen: false,
});

/**
 * Project the bound conversation's memory onto `isRightCanvasOpen`.
 *
 * Returns `false` while the shell-mounted Fleet AskDrawer borrows the right
 * slot or when unbound / on a route with no conversation.
 */
export function memoryProject(
	memory: RightSlotMemory,
	key: string | null | undefined,
	askDrawerOpen: boolean,
): RightSlotFlagProjection {
	if (askDrawerOpen || typeof key !== "string") return NO_PANE_OPEN;
	return memoryRead(memory, key) === "canvas"
		? { isRightCanvasOpen: true }
		: NO_PANE_OPEN;
}

/**
 * Hydrate-side sanitizer for persisted `rightSlotMemory`.
 *
 * Normalizes legacy `"browser" | "console" | "code"` entries to `"canvas"`,
 * drops retired `"run"` entries and `draft:` keys, dedupes last-wins, and caps
 * at `RIGHT_SLOT_MEMORY_CAP`.
 */
export function memorySanitize(raw: unknown): RightSlotMemory {
	if (!Array.isArray(raw)) return [];
	const deduped = new Map<string, MemoryPane>();
	for (const entry of raw) {
		if (!Array.isArray(entry) || entry.length !== 2) continue;
		const [key, pane] = entry as [unknown, unknown];
		if (typeof key !== "string" || key === "") continue;
		if (isDraftMemoryKey(key)) continue;
		const normalized = normalizeMemoryPane(pane);
		if (normalized === null) continue;
		deduped.delete(key);
		deduped.set(key, normalized);
	}
	return withCap([...deduped.entries()]);
}

/** Keys whose memory should be pruned when conversations are deleted or archived. */
export function memoryPruneKeys(input: {
	forgotten: Readonly<Record<string, unknown>>;
	archiveFacts: Readonly<
		Record<string, { archived?: boolean; answered?: boolean } | undefined>
	>;
}): ReadonlySet<string> {
	const keys = new Set<string>(Object.keys(input.forgotten));
	for (const [id, fact] of Object.entries(input.archiveFacts)) {
		if (fact?.archived === true && fact.answered === true) keys.add(id);
	}
	return keys;
}

/** The flag a durable pane claims. */
export function memoryPaneFlag(_pane: MemoryPane): string {
	return "isRightCanvasOpen";
}
