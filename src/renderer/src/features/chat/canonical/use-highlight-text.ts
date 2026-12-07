/**
 * The reader's highlight of one turn, as text, for the controls that act on it.
 *
 * WHY TEXT RATHER THAN THE BOOLEAN THE QUOTE CONTROL USED TO STORE: the
 * highlight is now also what the selection's Speak control renders its state
 * against - the store key is `sel:<scope>:<fnv1a(text)>`, so the control needs
 * the words, not just their existence. The two rules the boolean protected
 * still hold under the string: an EQUAL highlight maps to an equal string, so
 * React's own `Object.is` check bails the re-render a scroll would otherwise
 * cause (scrolling fires no `selectionchange`; only a moved, extended, cleared
 * or replaced highlight changes the text), and the state is still local to the
 * toolkit, so the row's markdown never re-renders through a selection.
 *
 * The mount-time read is not ceremony: this pane is windowed, so a row can
 * mount under a highlight that already exists.
 *
 * Both endpoints are tested against the toolkit by `quoteSelectionIn` (see its
 * own comment for why a drag that reaches the control is refused); a highlight
 * that BEGINS elsewhere answers `null` here, which is what keeps one control
 * per highlight a property of the DOM rather than of an agreement.
 */

import { useCallback, useEffect, useState } from "react";
import { quoteSelectionIn } from "./quote-model";

type HighlightRegistration = {
	read: () => void;
};

type HighlightDocRegistry = {
	// Multiple hooks (e.g. QuoteToolkit + LinkToolkit) can observe the same turn
	// element concurrently, so store a Set per HTMLElement.
	entries: Map<HTMLElement, Set<HighlightRegistration>>;
	active: Set<HighlightRegistration>;
	onSelectionChange: () => void;
};

/**
 * One shared `selectionchange` listener per `Document` across all mounted
 * `useHighlightText` callers (ref-counted 0 -> 1 / 1 -> 0).
 */
const highlightRegistries = new WeakMap<Document, HighlightDocRegistry>();

function addHighlightEntriesForNode(
	node: Node | null | undefined,
	entries: Map<HTMLElement, Set<HighlightRegistration>>,
	targets: Set<HighlightRegistration>,
): void {
	if (!node) return;
	let el: HTMLElement | null =
		node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
	while (el !== null) {
		const bucket = entries.get(el);
		if (bucket) {
			for (const entry of bucket) targets.add(entry);
		}
		el = el.parentElement;
	}
}

function getOrCreateHighlightRegistry(doc: Document): HighlightDocRegistry {
	const existing = highlightRegistries.get(doc);
	if (existing) return existing;
	const entries = new Map<HTMLElement, Set<HighlightRegistration>>();
	const active = new Set<HighlightRegistration>();
	const onSelectionChange = () => {
		const targets = new Set<HighlightRegistration>(active);
		let selection: Selection | null = null;
		try {
			selection =
				doc.defaultView?.getSelection?.() ??
				(typeof window !== "undefined" ? window.getSelection() : null);
		} catch {
			selection = null;
		}
		if (selection) {
			addHighlightEntriesForNode(selection.anchorNode, entries, targets);
			if (selection.focusNode !== selection.anchorNode) {
				addHighlightEntriesForNode(selection.focusNode, entries, targets);
			}
			if (selection.rangeCount > 0) {
				const range = selection.getRangeAt(0);
				if (range?.startContainer) {
					addHighlightEntriesForNode(range.startContainer, entries, targets);
					if (range.startContainer.nodeType === 1) {
						addHighlightEntriesForNode(
							range.startContainer.childNodes[range.startOffset],
							entries,
							targets,
						);
					}
				}
				if (
					range?.endContainer &&
					range.endContainer !== range.startContainer
				) {
					addHighlightEntriesForNode(range.endContainer, entries, targets);
				}
			}
		}
		for (const entry of targets) {
			entry.read();
		}
	};
	doc.addEventListener("selectionchange", onSelectionChange);
	const registry: HighlightDocRegistry = {
		entries,
		active,
		onSelectionChange,
	};
	highlightRegistries.set(doc, registry);
	return registry;
}

export type HighlightText = {
	/** The turn's part of the reader's highlight, trimmed, or `null`. */
	text: string | null;
	/**
	 * Take the state down without moving the DOM selection. Escape's
	 * belt-and-braces in `quote-toolkit.tsx`: `removeAllRanges()` fires
	 * `selectionchange` and would take the gate down on its own, but this is
	 * what makes the dismissal hold whatever the engine does with the event.
	 */
	clear: () => void;
};

export function useHighlightText(turnRef: {
	readonly current: HTMLElement | null;
}): HighlightText {
	const [text, setText] = useState<string | null>(null);
	useEffect(() => {
		const turn = turnRef.current;
		if (!turn) {
			setText(null);
			return;
		}
		const doc = turn.ownerDocument;
		const registry = getOrCreateHighlightRegistry(doc);
		const registration: HighlightRegistration = {
			read: () => {
				const next = quoteSelectionIn(turnRef.current)?.text ?? null;
				if (next !== null) registry.active.add(registration);
				else registry.active.delete(registration);
				setText(next);
			},
		};
		let bucket = registry.entries.get(turn);
		if (!bucket) {
			bucket = new Set();
			registry.entries.set(turn, bucket);
		}
		bucket.add(registration);
		registration.read();
		return () => {
			registry.active.delete(registration);
			const currentBucket = registry.entries.get(turn);
			if (currentBucket) {
				currentBucket.delete(registration);
				if (currentBucket.size === 0) registry.entries.delete(turn);
			}
			if (registry.entries.size === 0) {
				doc.removeEventListener("selectionchange", registry.onSelectionChange);
				highlightRegistries.delete(doc);
			}
		};
	}, [turnRef]);
	const clear = useCallback(() => setText(null), []);
	return { text, clear };
}
