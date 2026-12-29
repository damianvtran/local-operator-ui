import { useEffect } from "react";
import { create } from "zustand";
import type { MiniViewPlatform } from "../../../../shared/mini-view";
import type { RecordingShortcutState } from "../../../../shared/recording-shortcut";
import {
	DEFAULT_START_RECORDING_VALUE,
	canonicalRecordingChord,
	recordingConflictVariants,
	recordingShortcutLabel,
} from "../../../../shared/recording-shortcut";
import { rendererPlatform } from "../../mini-view/renderer-platform";

/*
 * The bridge lives on `window.api` (preload `api.recordingShortcut`). It was
 * read from `window.electron` until now, which the preload never populates, so
 * in the built app `get`/`onChange` never ran: the state stayed on its default,
 * `markPending` did nothing and the claim table was never published to main.
 */
const bridge = () => window.api?.recordingShortcut;

type RecordingShortcutBridge = NonNullable<ReturnType<typeof bridge>>;

type SharedRecordingShortcutSubscription = {
	refCount: number;
	active: boolean;
	receivedLiveUpdate: boolean;
	unsubscribe: () => void;
};

/**
 * Ref-counted IPC subscriptions keyed by `window.api.recordingShortcut` object
 * identity.
 *
 * Preload exposes one bridge object per document, so every mounted composer,
 * dictation control, and shortcut row shares ONE `recording-shortcut:change`
 * listener and ONE initial `get()` call instead of adding N raw listeners
 * (which exceeded Node's 10-listener threshold). Keying by bridge identity
 * keeps tests that swap `window.api.recordingShortcut` fully isolated.
 */
const activeSubscriptions = new Map<
	RecordingShortcutBridge,
	SharedRecordingShortcutSubscription
>();
let activeBridge: RecordingShortcutBridge | null = null;

function retainRecordingShortcutSubscription(
	api: RecordingShortcutBridge,
): () => void {
	if (activeBridge !== null && activeBridge !== api) {
		useRecordingShortcutStore.getState().setState(null);
	}
	activeBridge = api;

	let sub = activeSubscriptions.get(api);
	if (!sub) {
		const created: SharedRecordingShortcutSubscription = {
			refCount: 0,
			active: true,
			receivedLiveUpdate: false,
			unsubscribe: () => {},
		};
		// Register onChange before calling get() so no update emitted between the
		// two is lost, and a late get() response cannot overwrite a newer push.
		const unsubscribe = api.onChange((fresh) => {
			if (!created.active || activeBridge !== api) return;
			created.receivedLiveUpdate = true;
			useRecordingShortcutStore.getState().setState(fresh);
		});
		created.unsubscribe =
			typeof unsubscribe === "function" ? unsubscribe : () => {};
		activeSubscriptions.set(api, created);
		sub = created;

		void api.get().then(
			(fresh) => {
				if (
					created.active &&
					!created.receivedLiveUpdate &&
					activeBridge === api
				) {
					useRecordingShortcutStore.getState().setState(fresh);
				}
			},
			() => {
				// Ignore transient IPC teardown errors while unmounting or closing.
			},
		);
	}

	sub.refCount += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		sub.refCount -= 1;
		if (sub.refCount > 0) return;
		sub.active = false;
		if (activeSubscriptions.get(api) === sub) {
			activeSubscriptions.delete(api);
		}
		sub.unsubscribe();
	};
}

/** Non-persisted projection of main's cache, shared by main and mini documents. */
export const useRecordingShortcutStore = create<{
	state: RecordingShortcutState | null;
	setState: (state: RecordingShortcutState | null) => void;
}>((set) => ({
	state: null,
	setState: (state) => set({ state }),
}));

export function useRecordingShortcutState(): RecordingShortcutState {
	const state = useRecordingShortcutStore((store) => store.state);
	useEffect(() => {
		const api = bridge();
		if (!api) return;
		return retainRecordingShortcutSubscription(api);
	}, []);
	// Storybook and DOM hosts have no preload. Keep the backend-compatible
	// default visible there rather than inventing a second settings read.
	return (
		state ?? {
			value: DEFAULT_START_RECORDING_VALUE,
			canonical: canonicalRecordingChord(DEFAULT_START_RECORDING_VALUE),
		}
	);
}

export function recordingExternalClaims(
	state: RecordingShortcutState,
	label: string,
): Map<string, string> {
	const claims = new Map<string, string>();
	for (const chord of [state.canonical, state.pending]) {
		if (!chord) continue;
		for (const variant of recordingConflictVariants(
			chord,
			rendererPlatform(),
		)) {
			claims.set(variant, label);
		}
	}
	return claims;
}

export function useRecordingShortcutLabel(
	platform: MiniViewPlatform,
	enabled = true,
): string | null {
	const state = useRecordingShortcutState();
	// A cleared binding is no door: the label is null, exactly like a
	// shadowed or disabled one. `cleared` implies `canonical === null` by
	// construction in main (the sentinel sets canonical to null), so the
	// canonical check alone covers both.
	if (!enabled || state.shadowedBy || state.canonical === null) return null;
	return recordingShortcutLabel(state.value, platform);
}
