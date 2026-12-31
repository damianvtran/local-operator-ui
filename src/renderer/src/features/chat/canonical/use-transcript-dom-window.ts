import {
	type RefObject,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type EntryDescriptor,
	type EntryMeasurement,
	buildHeightIndex,
	invalidateEntryMeasurements,
	seedEntryEstimates,
	windowSegments,
} from "./transcript-dom-window";
import type { ScrollLayoutCoordinator } from "./transcript-scroll-layout";

export type TranscriptMountAdapter = {
	requested: boolean;
	acquire: (id: string) => () => void;
	remeasure: (element: HTMLElement) => void;
};

/** Default slot count above which transcript DOM virtualization activates. */
export const TRANSCRIPT_DOM_WINDOW_MIN_SLOTS = 40;

/** Default vertical overscan in CSS pixels when virtualizing long transcripts. */
export const TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX = 600;

/** Max slots covered by a scoped text-selection lease before failing open. */
const MAX_SELECTION_LEASE_SLOTS = 64;

/**
 * Fixed allowlist of typography/spacing custom properties whose changes can
 * alter omitted entry heights. Avoids enumerating all ~400+ computed style
 * entries synchronously on every ancestor attribute mutation.
 */
const TYPOGRAPHY_REGIME_VARS = [
	"--spacing",
	"--font-sans",
	"--font-mono",
	"--text-body",
	"--text-body--line-height",
	"--text-body-sm",
	"--text-body-sm--line-height",
	"--text-meta",
	"--text-meta--line-height",
	"--text-meta-sm",
	"--text-meta-sm--line-height",
	"--text-mono",
	"--text-mono--line-height",
	"--text-mono-sm",
	"--text-mono-sm--line-height",
	"--text-heading",
	"--text-heading--line-height",
	"--text-heading--font-weight",
	"--text-heading--letter-spacing",
	"--text-title",
	"--text-title--line-height",
	"--text-title--font-weight",
	"--text-title--letter-spacing",
	"--text-display",
	"--text-display--line-height",
	"--text-display--font-weight",
	"--text-display--letter-spacing",
	"--lo-font-scale",
	"--lo-display-scale",
	"--lo-display-font",
] as const;

function lowerBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] < target) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Exact contiguous `[lo, hi)` viewport-plus-overscan slice mirrored from `windowSegments`. */
function viewportSliceRange(
	prefix: readonly number[],
	top: number,
	bottom: number,
	overscan: number,
): readonly [number, number] {
	const count = prefix.length - 1;
	if (count <= 0) return [0, 0];
	const low = top - overscan;
	const high = bottom + overscan;
	let lo = Math.max(0, lowerBound(prefix, low) - 1);
	let hi = Math.min(count, lowerBound(prefix, high));
	while (lo < hi && prefix[lo + 1] <= low) lo += 1;
	while (hi > lo && prefix[hi - 1] >= high) hi -= 1;
	return [lo, hi];
}

function prefixesEqual(a: readonly number[], b: readonly number[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function entryKeyForNode(node: Node | null | undefined): string | null {
	if (!node) return null;
	const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
	return (
		el?.closest<HTMLElement>("[data-lo-entry-key]")?.dataset.loEntryKey ?? null
	);
}

const EMPTY_VIEWPORT = {
	// A hidden pane also reads as all zeroes. Only an unmeasured generation
	// may borrow the outer window for its provisional tail.
	measured: false,
	top: 0,
	bottom: 0,
	width: 0,
	tailInset: null as number | null,
};

/** True when virtualization is explicitly forced on regardless of slot count. */
export function transcriptDomWindowForced(): boolean {
	try {
		return (
			window.localStorage.getItem("canonicalTranscriptDomWindow") === "on" ||
			import.meta.env?.VITE_CANONICAL_TRANSCRIPT_DOM_WINDOW === "1"
		);
	} catch {
		return import.meta.env?.VITE_CANONICAL_TRANSCRIPT_DOM_WINDOW === "1";
	}
}

/**
 * Resolved once per transcript mount; an explicit `"off"` always disables
 * virtualization (for tests/debugging). Otherwise virtualization is enabled by
 * default for transcripts above `TRANSCRIPT_DOM_WINDOW_MIN_SLOTS` (40 slots).
 */
export function transcriptDomWindowEnabled(slotCount?: number): boolean {
	try {
		const local = window.localStorage.getItem("canonicalTranscriptDomWindow");
		if (local === "off") return false;
		if (
			local === "on" ||
			import.meta.env?.VITE_CANONICAL_TRANSCRIPT_DOM_WINDOW === "1"
		) {
			return true;
		}
		return slotCount === undefined
			? true
			: slotCount > TRANSCRIPT_DOM_WINDOW_MIN_SLOTS;
	} catch {
		return slotCount === undefined
			? true
			: slotCount > TRANSCRIPT_DOM_WINDOW_MIN_SLOTS;
	}
}

/**
 * DOM scope follows the full entry partition. It never changes model scope,
 * hiddenRows or paging demand. Stateful descendants get disjoint DOM leases;
 * only a high-density corpus falls back to the full DOM. A lower mount count
 * is not worth silently resetting an editor, media player or tool disclosure.
 */
export function useTranscriptDomWindow({
	entries,
	regionRef,
	entriesRef,
	layout,
	sessionKey,
	requested,
	minSlots = TRANSCRIPT_DOM_WINDOW_MIN_SLOTS,
	contentPresent = true,
	modelReady,
	startAtTail = false,
	sentPrompt,
	restoreAnchor,
	slotElementsRef,
}: {
	entries: readonly EntryDescriptor[];
	regionRef: RefObject<HTMLElement | null>;
	entriesRef: RefObject<HTMLDivElement | null>;
	layout: ScrollLayoutCoordinator;
	sessionKey: string;
	requested: boolean;
	/** Optional lower slot threshold (e.g. short transcripts with huge char count). */
	minSlots?: number;
	contentPresent?: boolean;
	/** A cached, filtered-out or hydrating projection cannot retire an owner. */
	modelReady: boolean;
	/** Only use the reversed tail as the initial position for a pinned reader. */
	startAtTail?: boolean;
	/** The current local prompt sizes the column, even outside the viewport. */
	sentPrompt?: string | null;
	/** Pending only until the pane restores the exact row in its layout effect. */
	restoreAnchor?: { id: string; offsetPx: number } | null;
	slotElementsRef?: RefObject<ReadonlyMap<string, HTMLElement>>;
}) {
	const cache = useRef(new Map<string, EntryMeasurement>());
	const estimates = useRef(new Map<string, EntryMeasurement>());
	const navigation = useRef(new Map<symbol, string>());
	const editorPins = useRef(new Set<string>());
	const disclosurePins = useRef(new Set<string>());
	const pendingDisclosureSync = useRef(new Set<string>());
	const [revision, setRevision] = useState(0);
	const [viewport, setViewport] = useState(EMPTY_VIEWPORT);
	const viewportRef = useRef(viewport);
	const [interaction, setInteraction] = useState<string | null>(null);
	const [selection, setSelection] = useState(false);
	const [selectionKeys, setSelectionKeys] = useState<
		readonly [string, string] | null
	>(null);
	const [fault, setFault] = useState<string | null>(null);
	const faultRef = useRef(fault);
	faultRef.current = fault;
	const generation = useRef(sessionKey);
	const committedSession = useRef(sessionKey);
	const committedEntries = useRef(entries);
	const descriptorIndex = useMemo(() => {
		const map = new Map<
			string,
			{ descriptor: EntryDescriptor; index: number }
		>();
		for (let i = 0; i < entries.length; i += 1) {
			const descriptor = entries[i];
			map.set(descriptor.key, { descriptor, index: i });
		}
		return map;
	}, [entries]);
	const latest = useRef(descriptorIndex);
	latest.current = descriptorIndex;
	const prefixRef = useRef<readonly number[]>([0]);
	const prefixVersionRef = useRef(0);
	const mountedSliceRef = useRef<readonly [number, number]>([0, 0]);
	const offTailTailRef = useRef<EntryDescriptor | null>(null);
	const overscanRef = useRef(0);
	const enabledRef = useRef(false);
	const generationChanged = generation.current !== sessionKey;
	if (generationChanged) {
		generation.current = sessionKey;
		cache.current.clear();
		estimates.current.clear();
		navigation.current.clear();
		editorPins.current.clear();
		disclosurePins.current.clear();
		pendingDisclosureSync.current.clear();
		layout.cancel();
		faultRef.current = null;
		setFault(null);
		setInteraction(null);
		setSelection(false);
		setSelectionKeys(null);
		viewportRef.current = EMPTY_VIEWPORT;
		mountedSliceRef.current = [0, 0];
		prefixVersionRef.current += 1;
		setViewport(EMPTY_VIEWPORT);
	}
	const refresh = useCallback(
		(beginLayoutOnCommit = false, nativeKeyActive = false) => {
			const region = regionRef.current;
			const area = entriesRef.current;
			if (!region || !area) return;
			const box = area.getBoundingClientRect();
			const top =
				region.getBoundingClientRect().top + region.clientTop - box.top;
			const clientHeight = region.clientHeight;
			const bottom = top + clientHeight;
			// When pinned to the tail (`layout.following()`), keep the space below
			// the entries (foot, padding, send minimum), not the provisional height
			// of the history spacer above them.
			const previous = viewportRef.current;
			// A shrinking spacer can leave the send minimum temporarily based on
			// the old prompt offset. A viewport wholly below the entries is not a
			// usable sample: unmounting the prompt would strand that minimum, as
			// its observer needs the shell to measure the new offset.
			const tailInset =
				!layout.following() || layout.heldId() !== null
					? null
					: top >= box.height
						? previous.tailInset
						: bottom - box.height;
			const next = { measured: true, top, bottom, width: box.width, tailInset };
			if (
				previous.measured &&
				previous.top === next.top &&
				previous.bottom === next.bottom &&
				previous.width === next.width &&
				previous.tailInset === tailInset
			) {
				return;
			}
			const prevHeight = previous.bottom - previous.top;
			const sizeChanged =
				previous.width !== next.width ||
				Math.abs(prevHeight - clientHeight) > 0.5 ||
				prevHeight === 0;
			if (!sizeChanged && enabledRef.current) {
				// Avoid per-scroll-frame React re-renders while the mounted `[prevLo, prevHi)`
				// slice still comfortably covers the viewport (or is completely unchanged).
				const currentPrefix = prefixRef.current;
				const overscan = overscanRef.current;
				const [prevLo, prevHi] = mountedSliceRef.current;
				const lastIdx = currentPrefix.length - 1;
				const validSlice = prevLo < prevHi && prevHi <= lastIdx;
				// Replacing a spacer with rows can stop Chromium's native key
				// animation even at identical extent. Spend the existing contiguous
				// overscan first, including on departure from the reversed tail.
				// Don't advance `previous`: repeated keys must not outrun real rows.
				if (
					nativeKeyActive &&
					validSlice &&
					(prevLo === 0 || next.top >= currentPrefix[prevLo]) &&
					(prevHi === lastIdx || next.bottom <= currentPrefix[prevHi])
				)
					return;
				const sameTailMode =
					(previous.tailInset === null) === (tailInset === null);
				// Hysteresis deadband: when overscan is large (real panes, >= 400px),
				// keep the currently mounted window until the viewport approaches within
				// `recutMargin` of either mounted edge instead of re-cutting at every
				// single slot boundary. Small test overscans (< 400px) keep exact slicing.
				const recutMargin =
					overscan >= 400 ? Math.min(320, Math.floor(overscan * 0.35)) : 0;
				if (
					sameTailMode &&
					recutMargin > 0 &&
					validSlice &&
					(prevLo === 0 || next.top - recutMargin >= currentPrefix[prevLo]) &&
					(prevHi === lastIdx ||
						next.bottom + recutMargin <= currentPrefix[prevHi])
				) {
					if (tailInset !== null) {
						viewportRef.current = { ...previous, tailInset };
					}
					return;
				}
				const [nextLo, nextHi] = viewportSliceRange(
					currentPrefix,
					next.top,
					next.bottom,
					overscan,
				);
				if (sameTailMode && prevLo === nextLo && prevHi === nextHi) {
					// A wrap can consume part of the send minimum without moving
					// the slice. Keep the measured inset for the next projection.
					viewportRef.current = next;
					return;
				}
			}
			if (!sizeChanged && !enabledRef.current && beginLayoutOnCommit) {
				// Non-windowed scroll frames mount every entry regardless of `top`.
				return;
			}
			if (beginLayoutOnCommit) layout.begin();
			viewportRef.current = next;
			setViewport(next);
			return true;
		},
		[regionRef, entriesRef, layout],
	);
	const recordToEntry = useMemo(() => {
		const map = new Map<string, number>();
		entries.forEach((entry, index) => {
			for (const id of entry.recordIds) map.set(id, index);
			if (entry.summaryId) map.set(entry.summaryId, index);
		});
		return map;
	}, [entries]);
	// A closed summary exposes only its header, not every record it owns.
	// This matters for a prepend as well as a returning reader: an old
	// summary id can survive in recordIds but no longer have a DOM node.
	const exposedEntry = (id: string) => {
		const index = recordToEntry.get(id);
		if (index === undefined) return undefined;
		const entry = entries[index];
		return entry.omitted || (entry.collapsed && entry.summaryId !== id)
			? undefined
			: index;
	};
	// A page can extend the leading partial run, replacing its slot key.
	// In that case the next slot must actually advance: a re-key at the
	// same position plus a tail append isn't a prepend.
	const previous = committedEntries.current;
	let prepend = false;
	if (entries.length > previous.length && previous[0]) {
		const first = descriptorIndex.get(previous[0].key);
		prepend = first
			? first.index > 0
			: previous[1] !== undefined &&
				(descriptorIndex.get(previous[1].key)?.index ?? 0) > 1;
	}
	// Sample at render, not when history was requested: a subsequent gesture
	// may already have moved to another passage, even in the intrinsic pane.
	const mutation =
		contentPresent && committedSession.current === sessionKey
			? layout.captureMutation?.(
					prepend,
					(id) => exposedEntry(id) !== undefined,
				)
			: null;
	const passage =
		prepend && mutation ? recordToEntry.get(mutation.sample.id) : undefined;
	// Capture BEFORE projecting leases/ranges. Beginning only after projection
	// can choose a row the projection has just scheduled for unmount.
	if (requested) {
		if (!contentPresent) layout.cancel();
		else if (committedSession.current === sessionKey) layout.begin();
	}
	let held = requested ? layout.heldId() : null;
	const owner = held ? recordToEntry.get(held) : undefined;
	const entry = owner === undefined ? undefined : entries[owner];
	if (held && entry?.collapsed && entry.summaryId && held !== entry.summaryId) {
		layout.retarget(held, entry.summaryId);
		held = layout.heldId();
	}
	const missingLease = held !== null && (!entry || entry.omitted);
	const statePins = entries.flatMap((entry, index) =>
		entry.unsafe ||
		entry.active ||
		editorPins.current.has(entry.key) ||
		disclosurePins.current.has(entry.key)
			? [index]
			: [],
	);
	const densePins =
		statePins.length > 64 ||
		(entries.length > 20 && statePins.length > entries.length * 0.6);
	const reason = !requested
		? "disabled"
		: (fault ??
			(selection
				? "selection"
				: densePins
					? "pinned-state-density"
					: missingLease
						? "missing-anchor-entry"
						: null));
	// biome-ignore lint/correctness/useExhaustiveDependencies: `revision` is the explicit version counter bumped whenever `cache.current` or `estimates.current` changes.
	const projectedPrefix = useMemo(
		() =>
			requested
				? buildHeightIndex(
						seedEntryEstimates(
							entries,
							cache.current,
							estimates.current,
							viewport.width,
						),
						cache.current,
						viewport.width,
					)
				: [0],
		[requested, entries, viewport.width, revision, sessionKey],
	);
	// A terminal wrap can be committed without a second render. Reuse that
	// correction only for the exact same projection (including its width,
	// signatures and revision), never mutate an array published by React.
	const lastProjection = useRef<readonly number[] | null>(null);
	if (lastProjection.current !== projectedPrefix) {
		const changedValues = !prefixesEqual(prefixRef.current, projectedPrefix);
		lastProjection.current = projectedPrefix;
		prefixRef.current = projectedPrefix;
		if (changedValues) prefixVersionRef.current += 1;
	}
	const prefix = prefixRef.current;
	// Small/medium conversations stay intrinsic; estimates must not defeat mb-auto.
	const viewportHeight = viewport.bottom - viewport.top;
	// A new tail, including a short page growing past the window threshold,
	// used to mount every entry just to measure the scroller, then tear most
	// of them down before paint. The whole window bounds the pane from above;
	// use it only for the first projection. A returning reader can name a
	// precise slot; a missing anchor still starts at the reversed tail.
	const initialSlice =
		reason === null &&
		contentPresent &&
		(startAtTail || restoreAnchor != null) &&
		held === null &&
		!viewport.measured &&
		typeof window !== "undefined";
	const sliceHeight = initialSlice ? window.innerHeight : viewportHeight;
	const totalHeight = prefix[prefix.length - 1];
	const enabled =
		reason === null &&
		entries.length > minSlots &&
		sliceHeight > 0 &&
		totalHeight > sliceHeight * 3;
	// Unsafe local state is an exceptional disjoint lease, not a reason that
	// one picture or code answer disables the rest of a long conversation.
	const leases = [...statePins];
	// The send flight reads the tail before the viewport can reach a new
	// prompt. Lease only its shell, not the intervening history: an estimated
	// spacer cannot supply the prompt's offset for the 75% minimum.
	const prompt = sentPrompt ? exposedEntry(sentPrompt) : undefined;
	if (prompt !== undefined) leases.push(prompt);
	// Even a very tall or grouped slot can extend past its estimate. Lease
	// the precise owner.
	const restoreIndex =
		initialSlice && restoreAnchor ? exposedEntry(restoreAnchor.id) : undefined;
	const restoring = restoreIndex !== undefined;
	if (restoring) leases.push(restoreIndex);
	for (const id of [...navigation.current.values(), ...(held ? [held] : [])]) {
		const index = recordToEntry.get(id);
		if (index !== undefined) leases.push(index);
	}
	if (interaction) {
		const found = descriptorIndex.get(interaction);
		if (found !== undefined) leases.push(found.index);
	}
	if (selectionKeys !== null) {
		const a = descriptorIndex.get(selectionKeys[0])?.index;
		const b = descriptorIndex.get(selectionKeys[1])?.index;
		if (a !== undefined && b !== undefined) {
			const start = Math.min(a, b);
			const end = Math.max(a, b);
			for (let i = start; i <= end; i += 1) leases.push(i);
		}
	}
	const overscanPx =
		sliceHeight >= 300
			? Math.max(TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX, sliceHeight)
			: sliceHeight;
	overscanRef.current = overscanPx;
	enabledRef.current = enabled;
	const last = entries.at(-1);
	const liveTail =
		enabled &&
		!interaction &&
		!selection &&
		!selectionKeys &&
		navigation.current.size === 0 &&
		last?.active &&
		last.estimateType === "assistant" &&
		last.recordIds.length === 1 &&
		!last.unsafe &&
		!last.omitted &&
		!last.collapsed
			? last
			: null;
	const streamingTail = held === null ? liveTail : null;
	// Off the tail the pager keeps a standing reader hold (and every render's
	// transaction samples a visible row), so `held` is practically never null
	// there and `streamingTail` cannot describe that reader. A hold on another
	// row is leased and already defended by this render's own commit; only a
	// hold inside the growing answer itself keeps the full re-projection, as its
	// defended point moves with the very height being measured. Kept in a ref,
	// not an effect dependency, so at-tail effect scheduling is unchanged.
	offTailTailRef.current =
		liveTail &&
		(held === null || recordToEntry.get(held) !== entries.length - 1)
			? liveTail
			: null;
	// A width change or a first batch of measurements can replace the whole
	// estimated prefix. Mixing its new extent with the old absolute viewport
	// unmounts a live echo or DOM Range even if the next commit repairs the view.
	const { tailInset } = viewportRef.current;
	let bottom = viewport.bottom;
	if (passage !== undefined && mutation) {
		// An isolated id lease still leaves spacers across the viewport. Project
		// normal contiguous overscan around the surviving row on this first cut.
		bottom = prefix[passage] - mutation.sample.viewportOffset + sliceHeight;
	} else if (restoring && restoreAnchor) {
		// Only choose the surrounding slots here. The scroll write uses the
		// actual record's DOM rect, not the slot estimate (a slot may group rows).
		bottom = prefix[restoreIndex] - restoreAnchor.offsetPx + sliceHeight;
	} else if (initialSlice) bottom = totalHeight;
	else if (viewportHeight > 0 && held === null && tailInset !== null) {
		// A new text-length bucket is not evidence of a wrap. Project the
		// leased answer from its last box until this commit measures it.
		const prior = streamingTail && cache.current.get(streamingTail.key);
		const endpoint =
			prior?.kind !== undefined && prior.width === viewport.width
				? prefix[prefix.length - 2] + prior.height
				: totalHeight;
		bottom = endpoint + tailInset;
	}
	const top = bottom - sliceHeight;
	// Scroll comparisons need the bounds that actually produced this slice.
	viewportRef.current = initialSlice
		? viewport
		: { ...viewport, top, bottom, tailInset };
	mountedSliceRef.current = enabled
		? viewportSliceRange(prefix, top, bottom, overscanPx)
		: [0, entries.length];
	const pieces = enabled
		? windowSegments(prefix, top, bottom, overscanPx, leases)
		: entries.map((_, index) => ({ kind: "entry" as const, index }));
	const entriesKey = useMemo(
		() => (enabled ? entries.map((entry) => entry.key).join(",") : ""),
		[enabled, entries],
	);
	const { mountedKeys, mountedKeysKey } = useMemo(() => {
		const set = new Set<string>();
		let key = "";
		for (let i = 0; i < pieces.length; i += 1) {
			const piece = pieces[i];
			if (piece.kind !== "entry") continue;
			const entryKey = entries[piece.index].key;
			set.add(entryKey);
			key = key.length === 0 ? entryKey : `${key}\u0000${entryKey}`;
		}
		return { mountedKeys: set, mountedKeysKey: key };
	}, [pieces, entries]);
	const observerRef = useRef<ResizeObserver | null>(null);
	const observedNodesRef = useRef(new Set<HTMLElement>());
	const mountedKeysRef = useRef(mountedKeys);
	mountedKeysRef.current = mountedKeys;
	const syncObserved = useCallback(() => {
		const observer = observerRef.current;
		const area = entriesRef.current;
		if (!observer || !area) return;
		const nextObserved = new Set<HTMLElement>();
		const slotElements =
			slotElementsRef?.current && slotElementsRef.current.size > 0
				? slotElementsRef.current.values()
				: area.querySelectorAll<HTMLElement>("[data-lo-entry-key]");
		for (const element of slotElements) {
			if (
				element.isConnected &&
				mountedKeysRef.current.has(element.dataset.loEntryKey ?? "")
			) {
				nextObserved.add(element);
			}
		}
		const prevObserved = observedNodesRef.current;
		for (const element of prevObserved) {
			if (!nextObserved.has(element)) {
				observer.unobserve?.(element);
				prevObserved.delete(element);
			}
		}
		for (const element of nextObserved) {
			if (!prevObserved.has(element)) {
				observer.observe(element);
				prevObserved.add(element);
			}
		}
	}, [entriesRef, slotElementsRef]);
	const cueGeometry = useRef("");
	// React's layout phase cannot capture removed DOM; the transaction above
	// already sampled the old committed tree and included its exact lease.
	// Keep `layout.commit()` ungated so every render that called `layout.begin()`
	// balances 1:1 even when the 16-dep measurement effect below skips.
	useLayoutEffect(() => {
		committedSession.current = sessionKey;
		committedEntries.current = entries;
		if (!prepend || passage !== undefined) mutation?.commit();
		if (passage !== undefined) {
			// The old viewport state uses the pre-insertion prefix. Publish the
			// corrected coordinates even if the projection was already exact.
			viewportRef.current = EMPTY_VIEWPORT;
		}
		if (requested && contentPresent) {
			// A full fallback just committed. Only if this model no longer owns
			// the id AND the DOM confirms its absence may the pager forget it.
			// Re-project before paint even if no more tokens or input arrive.
			if (modelReady && missingLease && held && layout.retireMissing(held))
				setRevision((value) => value + 1);
			// A vanished row is a transient fail-open, not a session-long opt-out.
			const nextFault = layout.commit() ? null : "missing-held-node";
			if (faultRef.current !== nextFault) {
				faultRef.current = nextFault;
				setFault(nextFault);
			}
		}
	});

	useLayoutEffect(() => {
		const area = entriesRef.current;
		if (!area || !requested || !contentPresent) return;
		// When disabled by dense pins, wide selection, or a transient anchor fault,
		// skip layout measurement rather than forcing per-row `getBoundingClientRect`.
		if (reason !== null) {
			if (cueGeometry.current !== "") {
				cueGeometry.current = "";
				regionRef.current?.dispatchEvent(new Event("lo:transcript-layout"));
			}
			return;
		}
		const width = area.getBoundingClientRect().width;
		for (const key of cache.current.keys())
			if (!descriptorIndex.has(key)) cache.current.delete(key);
		for (const key of estimates.current.keys())
			if (!descriptorIndex.has(key)) estimates.current.delete(key);
		for (const key of disclosurePins.current)
			if (!descriptorIndex.has(key)) disclosurePins.current.delete(key);
		for (const key of pendingDisclosureSync.current)
			if (!descriptorIndex.has(key)) pendingDisclosureSync.current.delete(key);
		let changed = false;
		let tailEndpoint: number | null = null;
		// Reconcile any slot whose uncontrolled Disclosure trigger was clicked,
		// now that React has committed the updated `data-lo-uncontrolled-disclosure`
		// attribute (handles open, close-back-to-default, and selection guards with
		// zero DOM queries during ordinary streaming flushes).
		if (pendingDisclosureSync.current.size > 0) {
			for (const key of pendingDisclosureSync.current) {
				let slotEl = slotElementsRef?.current?.get(key) ?? null;
				if (!slotEl) {
					for (const candidate of area.querySelectorAll<HTMLElement>(
						"[data-lo-entry-key]",
					)) {
						if (candidate.dataset.loEntryKey === key) {
							slotEl = candidate;
							break;
						}
					}
				}
				if (!slotEl?.isConnected) continue;
				const hasToggled =
					slotEl.querySelector(
						'button[data-lo-uncontrolled-disclosure="toggled"]',
					) !== null;
				const pinned = disclosurePins.current.has(key);
				if (hasToggled && !pinned) {
					disclosurePins.current.add(key);
					changed = true;
				} else if (!hasToggled && pinned) {
					disclosurePins.current.delete(key);
					changed = true;
				}
			}
			pendingDisclosureSync.current.clear();
		}
		const slotElements =
			slotElementsRef?.current && slotElementsRef.current.size > 0
				? slotElementsRef.current.values()
				: area.querySelectorAll<HTMLElement>("[data-lo-entry-key]");
		for (const element of slotElements) {
			const found = descriptorIndex.get(element.dataset.loEntryKey ?? "");
			if (!found) continue;
			const { descriptor, index: entryIndex } = found;
			if (
				!element.isConnected ||
				(element.dataset.loEntrySignature !== undefined &&
					element.dataset.loEntrySignature !== descriptor.signature)
			)
				continue;
			const old = cache.current.get(descriptor.key);
			if (old?.signature === descriptor.signature && old.width === width)
				continue;
			const height = Math.max(0, element.getBoundingClientRect().height);
			// Skip 0-height readings from hidden / unlaid-out containers (width === 0)
			// so display:none snapshots never poison entry estimates.
			if (width <= 0 && height === 0) continue;
			const renderedHeight =
				entryIndex + 1 < prefix.length
					? prefix[entryIndex + 1] - prefix[entryIndex]
					: Number.NaN;
			const geometryChanged =
				old === undefined ||
				old.width !== width ||
				Math.abs(old.height - height) > 0.01 ||
				Math.abs(renderedHeight - height) > 0.01;
			if (old?.signature !== descriptor.signature || geometryChanged) {
				const kind =
					element.querySelector<HTMLElement>("[data-lo-transition-phase]")
						?.dataset.loTransitionPhase === "interpolating"
						? undefined
						: descriptor.estimateKind;
				cache.current.set(descriptor.key, {
					signature: descriptor.signature,
					width,
					height,
					kind,
					gap: descriptor.gapPx,
				});
				// Signature-only streaming deltas whose measured height did not change
				// (and already match `prefix`) update `cache` silently to prevent a
				// synchronous second render on every token flush.
				if (!geometryChanged) continue;
				// A streaming answer owns its slot unconditionally. When ONLY its
				// last endpoint grows, no spacer can depend on the new height.
				// Leave all other measurements, leases and activation changes on
				// the usual layout transaction; refresh still checks the real slice.
				if (
					!changed &&
					descriptor === streamingTail &&
					layout.following() &&
					old &&
					old.width === width &&
					width === viewport.width &&
					width > 0 &&
					old.kind !== undefined &&
					kind !== undefined &&
					height >= old.height &&
					prefix[entryIndex] + height > viewportHeight * 3
				)
					tailEndpoint = prefix[entryIndex] + height;
				// The same endpoint-only growth seen by a reader parked above the
				// tail. This commit's layout transaction has already defended the
				// reader's row, and the answer is an active (leased) last slot, so
				// no spacer can depend on its height: a revision would re-render an
				// identical slice and open a second anchor transaction per token
				// flush - the off-tail scroll jitter. `refresh(false)` below still
				// recuts if the viewport really left its slice.
				// "Parked" needs a resolved sample, not just `!layout.following()`: the
				// last viewport refresh must already have measured this reader off
				// the tail (`tailInset === null`). The first frame of a departure
				// still carries the tail's inset and keeps the full path until a
				// scroll frame has re-measured it.
				else if (
					!changed &&
					descriptor === offTailTailRef.current &&
					viewportRef.current.measured &&
					viewportRef.current.tailInset === null &&
					old &&
					old.width === width &&
					width === viewport.width &&
					width > 0 &&
					old.kind !== undefined &&
					kind !== undefined &&
					height >= old.height &&
					prefix[entryIndex] + height > viewportHeight * 3 &&
					regionRef.current !== null &&
					!layout.following()
				)
					tailEndpoint = prefix[entryIndex] + height;
				else changed = true;
			}
		}
		if (!changed && tailEndpoint !== null) {
			if (prefix[prefix.length - 1] !== tailEndpoint) {
				const measured = prefix.slice();
				measured[measured.length - 1] = tailEndpoint;
				prefixRef.current = measured;
				prefixVersionRef.current += 1;
			}
		}
		if (changed && requested) {
			layout.begin();
			setRevision((value) => value + 1);
		}
		// A shifted range will notify with its new mounted keys on commit.
		if (refresh(false) && !changed && tailEndpoint !== null) return;
		// Omit `viewport.top` so `lo:transcript-layout` fires only when mounted
		// keys, slot list, container dimensions, or measured heights actually move
		// (`useActiveCheckpoint` already observes scrolling directly). Use the
		// monotonic numeric `prefixVersionRef` instead of O(N) `prefix.join(",")`.
		const cueKey = enabled
			? `${entriesKey}:${mountedKeysKey}:${viewport.width}:${viewportHeight}:${prefixVersionRef.current}`
			: "";
		if (cueGeometry.current !== cueKey) {
			cueGeometry.current = cueKey;
			regionRef.current?.dispatchEvent(new Event("lo:transcript-layout"));
		}
	}, [
		requested,
		reason,
		contentPresent,
		descriptorIndex,
		entriesKey,
		streamingTail,
		enabled,
		mountedKeysKey,
		viewportHeight,
		viewport.width,
		prefix,
		layout,
		refresh,
		regionRef,
		entriesRef,
		slotElementsRef,
	]);

	useLayoutEffect(() => {
		if (!requested || !contentPresent) return;
		const region = regionRef.current;
		const area = entriesRef.current;
		if (!region || !area) return;
		const capturedGeneration = sessionKey;
		let resizeRaf = 0;
		let scrollRaf = 0;
		const scheduleResizeCommit = () => {
			if (resizeRaf !== 0) return;
			resizeRaf = requestAnimationFrame(() => {
				resizeRaf = 0;
				if (generation.current !== capturedGeneration) return;
				layout.begin();
				setRevision((value) => value + 1);
			});
		};
		let keyInFlight = false;
		const scheduleViewportRefresh = () => {
			if (scrollRaf !== 0) return;
			scrollRaf = requestAnimationFrame(() => {
				scrollRaf = 0;
				if (generation.current !== capturedGeneration) return;
				keyInFlight = layout.nativeKeyActive?.() ?? false;
				refresh(true, keyInFlight);
			});
		};
		// Read the pager's decision in the frame, after both listeners ran.
		// A stale scrollend during a repeat must not force a recut. If no end
		// arrives, the next scroll still checks coverage and current ownership.
		const scrollEnd = () => {
			if (keyInFlight) scheduleViewportRefresh();
		};
		// Single persistent ResizeObserver across window shifts; delta slot
		// observe/unobserve runs in `syncObserved` so scrolling never disconnects
		// and rebuilds the observer. Guard availability for minimal DOM hosts.
		const observer =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver((observations) => {
						if (generation.current !== capturedGeneration) return;
						let changed = false;
						let viewportResized = false;
						let areaWidth: number | null = null;
						for (const observation of observations) {
							const element = observation.target as HTMLElement;
							if (!element.isConnected) continue;
							if (element === region) {
								viewportResized = true;
								continue;
							}
							if (element === area) {
								// Ignore height-only streaming line wraps on `area`; only
								// width changes alter wrapping / viewport width.
								const inlineSize =
									observation.contentBoxSize?.[0]?.inlineSize ??
									area.getBoundingClientRect().width;
								if (Math.abs(inlineSize - viewportRef.current.width) > 0.5) {
									viewportResized = true;
								}
								continue;
							}
							const found = latest.current.get(
								element.dataset.loEntryKey ?? "",
							);
							if (!found) continue;
							const { descriptor } = found;
							if (
								element.dataset.loEntrySignature !== undefined &&
								element.dataset.loEntrySignature !== descriptor.signature
							)
								continue;
							if (areaWidth === null) {
								areaWidth = area.getBoundingClientRect().width;
							}
							const width = areaWidth;
							const height = Math.max(
								0,
								observation.borderBoxSize?.[0]?.blockSize ??
									element.getBoundingClientRect().height,
							);
							if (width <= 0 && height === 0) continue;
							const previous = cache.current.get(descriptor.key);
							if (
								previous?.signature === descriptor.signature &&
								previous.width === width &&
								Math.abs(previous.height - height) < 0.01
							)
								continue;
							cache.current.set(descriptor.key, {
								signature: descriptor.signature,
								width,
								height,
								kind:
									element.querySelector<HTMLElement>(
										"[data-lo-transition-phase]",
									)?.dataset.loTransitionPhase === "interpolating"
										? undefined
										: descriptor.estimateKind,
								gap: descriptor.gapPx,
							});
							changed = true;
						}
						if (viewportResized) {
							scheduleViewportRefresh();
						}
						if (changed) {
							scheduleResizeCommit();
						}
					})
				: null;
		if (observer) {
			observer.observe(region);
			observer.observe(area);
			observerRef.current = observer;
			observedNodesRef.current.clear();
			syncObserved();
		}
		// Coalesce scroll viewport updates onto requestAnimationFrame rather than
		// blocking passive scroll handlers with synchronous layout flushes.
		// `layout.begin()` runs inside `refresh` only when `setViewport` will
		// actually fire, preventing unbalanced open transactions on no-op scrolls.
		const scroll = scheduleViewportRefresh;
		const focus = () =>
			setInteraction(
				document.activeElement?.closest<HTMLElement>("[data-lo-entry-key]")
					?.dataset.loEntryKey ?? null,
			);
		const select = () => {
			const range = window.getSelection();
			const inside =
				Boolean(range?.toString()) &&
				Boolean(
					(range?.anchorNode && region.contains(range.anchorNode)) ||
						(range?.focusNode && region.contains(range.focusNode)),
				);
			if (!inside || !range) {
				setSelection((prev) => (prev ? false : prev));
				setSelectionKeys((prev) => (prev === null ? prev : null));
				return;
			}
			// Lease only the selected slots instead of un-virtualizing the whole
			// transcript when highlighting prose in a few rows; fail open only for
			// very wide or unowned selections (e.g. Select All).
			const anchorKey = entryKeyForNode(range.anchorNode);
			const focusKey = entryKeyForNode(range.focusNode);
			const anchorIdx =
				anchorKey !== null ? latest.current.get(anchorKey)?.index : undefined;
			const focusIdx =
				focusKey !== null ? latest.current.get(focusKey)?.index : undefined;
			if (
				anchorKey !== null &&
				focusKey !== null &&
				anchorIdx !== undefined &&
				focusIdx !== undefined &&
				Math.abs(anchorIdx - focusIdx) <= MAX_SELECTION_LEASE_SLOTS
			) {
				setSelection((prev) => (prev ? false : prev));
				setSelectionKeys((prev) =>
					prev && prev[0] === anchorKey && prev[1] === focusKey
						? prev
						: [anchorKey, focusKey],
				);
				return;
			}
			setSelectionKeys((prev) => (prev === null ? prev : null));
			setSelection((prev) => (prev ? prev : true));
		};
		const edit = (event: Event) => {
			const target = event.target as HTMLElement;
			const key = target.closest<HTMLElement>("[data-lo-entry-key]")?.dataset
				.loEntryKey;
			if (
				key &&
				target.matches("input, textarea, [contenteditable=true]") &&
				!editorPins.current.has(key)
			) {
				editorPins.current.add(key);
				setRevision((value) => value + 1);
			}
		};
		const onDisclosureClick = (event: Event) => {
			const target = event.target as Element | null;
			const trigger = target?.closest?.(
				"button[data-lo-uncontrolled-disclosure]",
			);
			if (!trigger) return;
			const slotEl = trigger.closest<HTMLElement>("[data-lo-entry-key]");
			const key = slotEl?.dataset.loEntryKey;
			if (!key || !slotEl) return;
			// Lease eagerly when toggling a default-state disclosure and reconcile in
			// the committed `useLayoutEffect` once React finishes applying the toggle.
			if (
				!disclosurePins.current.has(key) &&
				trigger.getAttribute("data-lo-uncontrolled-disclosure") === ""
			) {
				disclosurePins.current.add(key);
			}
			pendingDisclosureSync.current.add(key);
			setRevision((value) => value + 1);
		};
		region.addEventListener("scroll", scroll, { passive: true });
		region.addEventListener("scrollend", scrollEnd);
		region.addEventListener("focusin", focus);
		region.addEventListener("focusout", focus);
		document.addEventListener("selectionchange", select);
		region.addEventListener("input", edit);
		region.addEventListener("click", onDisclosureClick);
		return () => {
			if (resizeRaf !== 0) cancelAnimationFrame(resizeRaf);
			if (scrollRaf !== 0) cancelAnimationFrame(scrollRaf);
			observer?.disconnect();
			if (observer && observerRef.current === observer)
				observerRef.current = null;
			observedNodesRef.current.clear();
			region.removeEventListener("scroll", scroll);
			region.removeEventListener("scrollend", scrollEnd);
			region.removeEventListener("focusin", focus);
			region.removeEventListener("focusout", focus);
			document.removeEventListener("selectionchange", select);
			region.removeEventListener("input", edit);
			region.removeEventListener("click", onDisclosureClick);
		};
	}, [
		requested,
		regionRef,
		entriesRef,
		layout,
		refresh,
		contentPresent,
		sessionKey,
		syncObserved,
	]);

	// Maintain exact delta observations on the persistent ResizeObserver whenever
	// the mounted slot set changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `mountedKeysKey` tracks membership changes of `mountedKeys`.
	useLayoutEffect(() => {
		if (!requested || !contentPresent) return;
		syncObserved();
	}, [requested, contentPresent, sessionKey, mountedKeysKey, syncObserved]);

	useLayoutEffect(() => {
		if (!requested || !contentPresent) return;
		const area = entriesRef.current;
		if (!area || generation.current !== sessionKey) return;
		const invalidate = () => {
			layout.begin();
			invalidateEntryMeasurements(cache.current, estimates.current);
			setRevision((value) => value + 1);
		};
		const regime = () => {
			const style = window.getComputedStyle(area);
			const rootFontSize = window.getComputedStyle(
				document.documentElement,
			).fontSize;
			let out = `${style.font}|${style.fontSize}|${style.lineHeight}|${style.fontFamily}|${style.letterSpacing}|${rootFontSize}`;
			for (let i = 0; i < TYPOGRAPHY_REGIME_VARS.length; i += 1) {
				const name = TYPOGRAPHY_REGIME_VARS[i];
				out += `;${name}=${style.getPropertyValue(name)}`;
			}
			return out;
		};
		let previousRegime = regime();
		let regimeRaf = 0;
		const changedRegime = () => {
			if (regimeRaf !== 0) return;
			regimeRaf = requestAnimationFrame(() => {
				regimeRaf = 0;
				if (!area.isConnected || generation.current !== sessionKey) return;
				const next = regime();
				if (next !== previousRegime) {
					previousRegime = next;
					invalidate();
				}
			});
		};
		// Paint-only palette/mask changes must not resize omitted history. Font
		// loading is different: CSS names stay identical while glyph metrics change.
		document.fonts?.addEventListener("loadingdone", invalidate);
		const theme =
			typeof MutationObserver !== "undefined"
				? new MutationObserver(changedRegime)
				: null;
		if (theme) {
			for (
				let ancestor = area.parentElement;
				ancestor;
				ancestor = ancestor.parentElement
			)
				theme.observe(ancestor, {
					attributes: true,
					attributeFilter: [
						"class",
						"style",
						"data-theme",
						"data-font-scale",
						"data-font-family",
					],
				});
		}
		return () => {
			if (regimeRaf !== 0) cancelAnimationFrame(regimeRaf);
			document.fonts?.removeEventListener("loadingdone", invalidate);
			theme?.disconnect();
		};
	}, [requested, layout, contentPresent, entriesRef, sessionKey]);

	const remeasure = useCallback(
		(element: HTMLElement) => {
			if (!requested || !contentPresent || !element.isConnected) return;
			const key = element.dataset.loEntryKey;
			const found = key ? latest.current.get(key) : undefined;
			if (!found) return;
			const { descriptor } = found;
			const width =
				entriesRef.current?.getBoundingClientRect().width ??
				element.getBoundingClientRect().width;
			const height = Math.max(0, element.getBoundingClientRect().height);
			if (width <= 0 && height === 0) return;
			const previous = cache.current.get(descriptor.key);
			if (
				previous?.signature === descriptor.signature &&
				previous.width === width &&
				Math.abs(previous.height - height) < 0.01
			)
				return;
			// Portal handoffs can change flow height without changing the React
			// signature. Measure while the old slot is still connected; no lease
			// or pending flag can remain behind if it never remounts.
			cache.current.set(descriptor.key, {
				signature: descriptor.signature,
				width,
				height,
				kind:
					element.querySelector<HTMLElement>("[data-lo-transition-phase]")
						?.dataset.loTransitionPhase === "interpolating"
						? undefined
						: descriptor.estimateKind,
				gap: descriptor.gapPx,
			});
			layout.begin();
			setRevision((value) => value + 1);
		},
		[contentPresent, entriesRef, layout, requested],
	);

	const acquire = useCallback(
		(id: string) => {
			if (!requested) return layout.retainNavigation();
			const token = Symbol(id);
			const capturedGeneration = generation.current;
			navigation.current.set(token, id);
			const releaseNavigation = layout.retainNavigation();
			layout.begin();
			setRevision((value) => value + 1);
			return () => {
				releaseNavigation();
				if (generation.current !== capturedGeneration) return;
				layout.begin();
				navigation.current.delete(token);
				setRevision((value) => value + 1);
			};
		},
		[layout, requested],
	);
	return {
		requested,
		prefix,
		committedPrefix: prefixRef,
		pinned: statePins.length,
		promptIndex: prompt,
		pieces,
		enabled,
		reason: reason ?? (enabled ? "windowed" : "short-transcript"),
		revision,
		remeasure,
		acquire,
	};
}
