/**
 * Module-level coordinator for uncontrolled inline pill hover cards
 * (`CodeRequestPill`, `CodeRequestRowHoverCard`, `SessionMentionPill`) so
 * opening any card via pointer or keyboard focus immediately closes any
 * sibling open card — even across PR/MR pills and session mention pills —
 * preventing two hover cards from coexisting on screen.
 */

export type PillOpenedListener = (openedId: number) => void;

let nextPillId = 1;
const activePillListeners = new Set<PillOpenedListener>();

export function allocateInlinePillId(): number {
	return nextPillId++;
}

export function notifyInlinePillOpened(openedId: number): void {
	for (const listener of activePillListeners) {
		listener(openedId);
	}
}

export function subscribeInlinePillOpened(
	listener: PillOpenedListener,
): () => void {
	activePillListeners.add(listener);
	return () => {
		activePillListeners.delete(listener);
	};
}
