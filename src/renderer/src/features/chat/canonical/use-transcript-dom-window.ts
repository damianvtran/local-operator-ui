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
};

/** Default slot count above which transcript DOM virtualization activates. */
export const TRANSCRIPT_DOM_WINDOW_MIN_SLOTS = 40;

/** Default vertical overscan in CSS pixels when virtualizing long transcripts. */
export const TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX = 600;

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
	contentPresent = true,
	slotElementsRef,
}: {
	entries: readonly EntryDescriptor[];
	regionRef: RefObject<HTMLElement | null>;
	entriesRef: RefObject<HTMLDivElement | null>;
	layout: ScrollLayoutCoordinator;
	sessionKey: string;
	requested: boolean;
	contentPresent?: boolean;
	slotElementsRef?: RefObject<ReadonlyMap<string, HTMLElement>>;
}) {
	const cache = useRef(new Map<string, EntryMeasurement>());
	const estimates = useRef(new Map<string, EntryMeasurement>());
	const navigation = useRef(new Map<symbol, string>());
	const editorPins = useRef(new Set<string>());
	const [revision, setRevision] = useState(0);
	const [viewport, setViewport] = useState({ top: 0, bottom: 0, width: 0 });
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const [interaction, setInteraction] = useState<string | null>(null);
	const [selection, setSelection] = useState(false);
	const [fault, setFault] = useState<string | null>(null);
	const faultRef = useRef(fault);
	faultRef.current = fault;
	const generation = useRef(sessionKey);
	const committedSession = useRef(sessionKey);
	const descriptors = useMemo(
		() => new Map(entries.map((entry) => [entry.key, entry])),
		[entries],
	);
	const latest = useRef(descriptors);
	latest.current = descriptors;
	const generationChanged = generation.current !== sessionKey;
	if (generationChanged) {
		generation.current = sessionKey;
		cache.current.clear();
		estimates.current.clear();
		navigation.current.clear();
		editorPins.current.clear();
		layout.cancel();
		faultRef.current = null;
		setFault(null);
		setInteraction(null);
		setSelection(false);
		const emptyViewport = { top: 0, bottom: 0, width: 0 };
		viewportRef.current = emptyViewport;
		setViewport(emptyViewport);
	}
	const refresh = useCallback(() => {
		const region = regionRef.current;
		const area = entriesRef.current;
		if (!region || !area) return;
		const box = area.getBoundingClientRect();
		const top = region.getBoundingClientRect().top + region.clientTop - box.top;
		const next = { top, bottom: top + region.clientHeight, width: box.width };
		const previous = viewportRef.current;
		if (
			previous.top === next.top &&
			previous.bottom === next.bottom &&
			previous.width === next.width
		) {
			return;
		}
		viewportRef.current = next;
		setViewport(next);
	}, [regionRef, entriesRef]);
	const recordToEntry = useMemo(() => {
		const map = new Map<string, number>();
		entries.forEach((entry, index) => {
			for (const id of entry.recordIds) map.set(id, index);
		});
		return map;
	}, [entries]);
	// Capture BEFORE projecting leases/ranges. Beginning only after projection
	// can choose a row the projection has just scheduled for unmount.
	if (requested) {
		if (!contentPresent) layout.cancel();
		else if (committedSession.current === sessionKey) layout.begin();
	}
	let held = requested ? layout.heldId() : null;
	const owner = held ? recordToEntry.get(held) : undefined;
	if (
		owner !== undefined &&
		entries[owner].collapsed &&
		held !== entries[owner].recordIds[0]
	) {
		layout.retarget(held as string, entries[owner].recordIds[0]);
		held = layout.heldId();
	}
	const missingLease = held !== null && !recordToEntry.has(held);
	const statePins = entries.flatMap((entry, index) =>
		entry.unsafe || entry.active || editorPins.current.has(entry.key)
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
	const prefix = useMemo(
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
	// Small/medium conversations stay intrinsic; estimates must not defeat mb-auto.
	const viewportHeight = viewport.bottom - viewport.top;
	const enabled =
		reason === null &&
		entries.length > TRANSCRIPT_DOM_WINDOW_MIN_SLOTS &&
		viewportHeight > 0 &&
		prefix[prefix.length - 1] > viewportHeight * 3;
	// Unsafe local state is an exceptional disjoint lease, not a reason that
	// one picture or code answer disables the rest of a long conversation.
	const leases = [...statePins];
	for (const id of [...navigation.current.values(), ...(held ? [held] : [])]) {
		const index = recordToEntry.get(id);
		if (index !== undefined) leases.push(index);
	}
	if (interaction) {
		const index = entries.findIndex((entry) => entry.key === interaction);
		if (index >= 0) leases.push(index);
	}
	const overscanPx =
		viewportHeight >= 300
			? Math.max(TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX, viewportHeight)
			: viewportHeight;
	const pieces = enabled
		? windowSegments(prefix, viewport.top, viewport.bottom, overscanPx, leases)
		: entries.map((_, index) => ({ kind: "entry" as const, index }));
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
		if (requested && contentPresent) {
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
		const width = area.getBoundingClientRect().width;
		const keys = new Set(entries.map((entry) => entry.key));
		for (const key of cache.current.keys())
			if (!keys.has(key)) cache.current.delete(key);
		for (const key of estimates.current.keys())
			if (!keys.has(key)) estimates.current.delete(key);
		let changed = false;
		const slotElements =
			slotElementsRef?.current && slotElementsRef.current.size > 0
				? slotElementsRef.current.values()
				: area.querySelectorAll<HTMLElement>("[data-lo-entry-key]");
		for (const element of slotElements) {
			const descriptor = descriptors.get(element.dataset.loEntryKey ?? "");
			if (
				!descriptor ||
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
			if (
				old?.signature !== descriptor.signature ||
				old.width !== width ||
				Math.abs(old.height - height) > 0.01
			) {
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
				changed = true;
			}
		}
		if (changed && requested) {
			layout.begin();
			setRevision((value) => value + 1);
		}
		refresh();
		const cueKey = enabled
			? `${entries.map((entry) => entry.key).join(",")}:${mountedKeysKey}:${viewport.top}:${viewport.width}:${viewport.bottom - viewport.top}:${prefix.join(",")}`
			: "";
		if (cueGeometry.current !== cueKey) {
			cueGeometry.current = cueKey;
			regionRef.current?.dispatchEvent(new Event("lo:transcript-layout"));
		}
	}, [
		requested,
		contentPresent,
		entries,
		descriptors,
		enabled,
		mountedKeysKey,
		viewport.top,
		viewport.bottom,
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
		// Single persistent ResizeObserver across window shifts; delta slot
		// observe/unobserve runs in `syncObserved` so scrolling never disconnects
		// and rebuilds the observer. Guard availability for minimal DOM hosts.
		const observer =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver((observations) => {
						if (generation.current !== capturedGeneration) return;
						let changed = false;
						const width = area.getBoundingClientRect().width;
						for (const observation of observations) {
							const element = observation.target as HTMLElement;
							if (!element.isConnected) continue;
							const descriptor = latest.current.get(
								element.dataset.loEntryKey ?? "",
							);
							if (
								!descriptor ||
								!element.isConnected ||
								(element.dataset.loEntrySignature !== undefined &&
									element.dataset.loEntrySignature !== descriptor.signature)
							)
								continue;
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
		const scroll = () => {
			if (scrollRaf !== 0) return;
			scrollRaf = requestAnimationFrame(() => {
				scrollRaf = 0;
				if (generation.current !== capturedGeneration) return;
				layout.begin();
				refresh();
			});
		};
		const focus = () =>
			setInteraction(
				document.activeElement?.closest<HTMLElement>("[data-lo-entry-key]")
					?.dataset.loEntryKey ?? null,
			);
		const select = () => {
			const range = window.getSelection();
			setSelection(
				Boolean(range?.toString()) &&
					Boolean(
						(range?.anchorNode && region.contains(range.anchorNode)) ||
							(range?.focusNode && region.contains(range.focusNode)),
					),
			);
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
		region.addEventListener("scroll", scroll, { passive: true });
		region.addEventListener("focusin", focus);
		region.addEventListener("focusout", focus);
		document.addEventListener("selectionchange", select);
		region.addEventListener("input", edit);
		return () => {
			if (resizeRaf !== 0) cancelAnimationFrame(resizeRaf);
			if (scrollRaf !== 0) cancelAnimationFrame(scrollRaf);
			observer?.disconnect();
			if (observer && observerRef.current === observer)
				observerRef.current = null;
			observedNodesRef.current.clear();
			region.removeEventListener("scroll", scroll);
			region.removeEventListener("focusin", focus);
			region.removeEventListener("focusout", focus);
			document.removeEventListener("selectionchange", select);
			region.removeEventListener("input", edit);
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
			const typography = Array.from({ length: style.length }, (_, index) =>
				style.item(index),
			).filter(
				(name) =>
					name.startsWith("--font-") ||
					name.startsWith("--text-") ||
					name.startsWith("--lo-display-") ||
					name === "--spacing",
			);
			return `${style.font}:${window.getComputedStyle(document.documentElement).fontSize}:${typography.map((name) => `${name}=${style.getPropertyValue(name)}`).join(";")}`;
		};
		let previousRegime = regime();
		const changedRegime = () => {
			const next = regime();
			if (next !== previousRegime) {
				previousRegime = next;
				invalidate();
			}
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
					attributeFilter: ["class", "style", "data-theme"],
				});
		}
		return () => {
			document.fonts?.removeEventListener("loadingdone", invalidate);
			theme?.disconnect();
		};
	}, [requested, layout, contentPresent, entriesRef, sessionKey]);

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
		pinned: statePins.length,
		pieces,
		enabled,
		reason: reason ?? (enabled ? "windowed" : "short-transcript"),
		revision,
		acquire,
	};
}
