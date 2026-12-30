import {
	backendSettingsQueryOptions,
	getSettingsSnapshotEpoch,
	nextSettingsEpoch,
	stampSettingsSnapshot,
} from "@shared/api/local-operator/backend-settings-query";
import {
	type BackendSettings,
	type DesktopCapabilities,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopKeys,
} from "@shared/api/local-operator/desktop-hooks";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import {
	DEFAULT_VOICE_LOCK_CONFIG,
	type VoiceLockConfig,
	evaluateTranscriptionVoiceLock,
	voiceLockConfigFromSettings,
} from "@shared/lib/voice-lock-dictation";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { isClearedShortcut } from "../../../../shared/recording-shortcut";

export { evaluateTranscriptionVoiceLock };
export type { VoiceLockConfig };

/**
 * Priority levels for speech-to-text handlers
 * Higher numbers have higher priority
 */
export enum SpeechToTextPriority {
	MESSAGE_INPUT = 1,
	INLINE_EDIT = 2,
}

/**
 * ONE RESOLUTION POINT FOR THE PUSH-TO-TALK BINDING, consuming the registry
 * row (`keymap.push_to_talk`, local-operator's bare-modifier hold family) - the
 * seam this module reserved when the binding was a hard-coded platform pair.
 *
 * The row stores one of six tokens (`alt|meta|ctrl` x `left|right`, `-hold`);
 * the renderer READS the persisted value once per handler registration through
 * the desktop transport and maps token -> `{code, label}` here. Nothing else
 * in this module reads the binding, so the keydown path asks this one
 * synchronous function at key time and a second listener never has to be kept
 * in step.
 *
 * CODES. `alt` is the command-position modifier - Alt on macOS, Meta elsewhere
 * - which is why the registry's default token (`alt-right-hold`) keeps
 * today's binding on every platform: `AltRight`/"Right-Option" on macOS,
 * `MetaRight`/"Right-Command" elsewhere. `meta` and `ctrl` map to their own
 * codes everywhere; on non-mac platforms `alt` and `meta` therefore name the
 * same physical modifier (the registry keeps them distinct tokens, and this
 * seam reports the aliasing rather than inventing a third key).
 *
 * LABELS follow the token, one source: the registry's own per-platform scheme
 * (`alt` -> Option/Command, `meta` -> Command/Win/Super, `ctrl` -> Control),
 * so whoever changes the stored value changes what both tooltips teach. The
 * label here is the key NAME because both tooltips compose "or hold ${label}"
 * - the registry's settings surface is what appends " (hold)".
 *
 * A MAIN-PROCESS CHORD COULD NOT CARRY THIS BINDING ANYWAY: a bare modifier
 * held down is not expressible as an Electron accelerator, and a
 * `before-input-event` chord cannot be driven headlessly - which is why the
 * binding lives here, in the renderer's own keydown/keyup pair.
 */
/**
 * The channels main sends on INSTEAD of delivering a palette chord's key
 * (`PALETTE_DOOR_CHANNELS` in `src/main/palette-door.ts`; the renderer cannot
 * import main, and `palette-main-door` pins the spelling on both sides).
 */
const PALETTE_DOOR_CHANNELS = [
	"toggle-command-palette",
	"toggle-command-palette-commands",
] as const;
const MAC_PLATFORM = /Mac|iPhone|iPad/;
export type PlatformFamily = "darwin" | "win32" | "other";
export type PushToTalkBinding = { code: string; label: string };

/**
 * The registry's modifier names, per platform - the same table its own
 * `display_key` renders from (one scheme, two surfaces).
 */
const MODIFIER_LABELS: Record<PlatformFamily, Record<string, string>> = {
	darwin: { alt: "Option", meta: "Command", ctrl: "Control" },
	win32: { alt: "Command", meta: "Win", ctrl: "Control" },
	other: { alt: "Command", meta: "Super", ctrl: "Control" },
};

/** Read per call, never cached: the tests drive every family from one process. */
export const platformFamily = (): PlatformFamily => {
	const platform =
		typeof navigator === "undefined" ? "" : (navigator.platform ?? "");
	if (MAC_PLATFORM.test(platform)) return "darwin";
	return /Win/i.test(platform) ? "win32" : "other";
};

const codeForToken = (
	modifier: string,
	side: string,
	family: PlatformFamily,
): string => {
	const base =
		modifier === "alt"
			? family === "darwin"
				? "Alt"
				: "Meta"
			: modifier === "meta"
				? "Meta"
				: "Control";
	return `${base}${side === "left" ? "Left" : "Right"}`;
};

/**
 * One stored value -> this surface's binding, or `null` when it is not one of
 * the six tokens (`null` = "no resolution", the caller falls back). Case and
 * whitespace are normalised the way the registry normalises on write; an
 * unknown or invalid value is a FALLBACK, never an error - both tooltips call
 * this on the render path, so it cannot throw.
 *
 * Exported for the resolution test; production reads go through
 * `resolvePushToTalkBinding`.
 */
export const pushToTalkBindingForToken = (
	raw: unknown,
): PushToTalkBinding | null => {
	if (typeof raw !== "string") return null;
	const parts = /^(alt|meta|ctrl)-(left|right)-hold$/.exec(
		raw.trim().toLowerCase(),
	);
	if (!parts) return null;
	const family = platformFamily();
	const [, modifier, side] = parts;
	return {
		code: codeForToken(modifier, side, family),
		label: `${side === "left" ? "Left" : "Right"}-${MODIFIER_LABELS[family][modifier]}`,
	};
};

/**
 * The stored token a bare-modifier press names, or `null` when no token can
 * name that key on this platform. The inverse of `codeForToken`, kept beside it
 * so the Settings capture box and the hold matcher cannot learn the aliasing
 * separately.
 *
 * `Control*` is `ctrl` everywhere. `Alt*` is `alt` on macOS only: off macOS no
 * token resolves to an Alt code, because `alt` there IS the Meta key. `Meta*`
 * is `meta` on macOS (Command) and `alt` elsewhere. Off macOS `alt-*` and
 * `meta-*` name one physical key, and the registry's own labels call the
 * `alt-*` spelling "Command" (the default `alt-right-hold` reads
 * "Right-Command" there), so saving the same spelling keeps the Left key
 * reading "Left-Command" beside it rather than "Left-Super" beside "Right-Command".
 * A token another writer stored as `meta-*` still resolves to the same key, so
 * callers comparing a press with a stored value compare `.code`, not tokens.
 *
 * Takes `event.code`, never `event.key`: the six tokens are side-specific and
 * `key` cannot tell Left from Right.
 */
export const pushToTalkTokenForCode = (
	code: string,
	family: PlatformFamily = platformFamily(),
): string | null => {
	const parts = /^(Alt|Meta|Control)(Left|Right)$/.exec(code);
	if (!parts) return null;
	const side = parts[2].toLowerCase();
	if (parts[1] === "Control") return `ctrl-${side}-hold`;
	if (parts[1] === "Alt") {
		return family === "darwin" ? `alt-${side}-hold` : null;
	}
	return `${family === "darwin" ? "meta" : "alt"}-${side}-hold`;
};

const platformDefaultBinding = (): PushToTalkBinding =>
	pushToTalkBindingForToken("alt-right-hold") as PushToTalkBinding;

/**
 * `null` means nothing has been resolved yet (cold start): the platform
 * default applies. A stored cleared sentinel resolves to `null` here — no
 * door. An invalid/unknown value is NOT a resolution at all: it falls back
 * to the platform default exactly as a missing row does. The cleared state
 * is kept apart so it can never be mistaken for invalid (which would
 * silently re-bind the default).
 */
let resolvedPushToTalk: PushToTalkBinding | null | undefined = undefined;

/**
 * High-water mark on the shared monotonic settings epoch (`desktop-hooks.ts`).
 *
 * Bumped by every direct write (`setPushToTalkBinding`), direct refresh
 * (`refreshPushToTalkBinding`), and applied `desktopKeys.settings` snapshot.
 * Any cached or in-flight `settings.list` read whose request-start epoch is not
 * strictly greater than `bindingEpoch` is ignored, preventing stale snapshots
 * from overwriting newer writes or refreshes on mount / conversation switch.
 */
let bindingEpoch = 0;

/**
 * Live Voice Lock config resolved from the daemon settings registry beside
 * `keymap.push_to_talk`, with its own epoch high-water mark so Settings writes
 * apply immediately on the next dictation take without a stale cached or
 * in-flight read reverting them.
 */
let resolvedVoiceLockConfig: VoiceLockConfig = { ...DEFAULT_VOICE_LOCK_CONFIG };
let voiceLockEpoch = 0;
let voiceLockConfigHydrated = false;

/** Read the current cached Voice Lock dictation config. */
export const getVoiceLockConfig = (): VoiceLockConfig =>
	resolvedVoiceLockConfig;

/** Whether the Voice Lock config has been hydrated from daemon settings or a local write. */
export const hasHydratedVoiceLockConfig = (): boolean =>
	voiceLockConfigHydrated;

/** Apply a freshly persisted Voice Lock config update immediately. */
export const setVoiceLockConfig = (
	update: Partial<VoiceLockConfig>,
): VoiceLockConfig => {
	voiceLockEpoch = nextSettingsEpoch();
	voiceLockConfigHydrated = true;
	resolvedVoiceLockConfig = {
		...resolvedVoiceLockConfig,
		...update,
	};
	return resolvedVoiceLockConfig;
};

/**
 * Reset the cached Voice Lock config to its unhydrated cold-start default.
 * Test seam only — production callers rely on `refreshPushToTalkBinding`.
 */
export const resetVoiceLockConfigForTest = (): void => {
	voiceLockEpoch = nextSettingsEpoch();
	voiceLockConfigHydrated = false;
	resolvedVoiceLockConfig = { ...DEFAULT_VOICE_LOCK_CONFIG };
};

/**
 * The live binding: `null` when the row is explicitly cleared (no door);
 * otherwise the last resolved binding, or the platform default. TypeScript
 * sees the `| null` so every consumer must handle the cleared door, never
 * reading `.label` off a cleared binding.
 */
export const resolvePushToTalkBinding = (): PushToTalkBinding | null => {
	if (resolvedPushToTalk === null) return null;
	return resolvedPushToTalk ?? platformDefaultBinding();
};

function applyPushToTalkValue(raw: unknown): void {
	if (isClearedShortcut(raw)) {
		resolvedPushToTalk = null;
		return;
	}
	const binding = pushToTalkBindingForToken(raw);
	// An invalid/unknown value is not a resolution: it falls back to the
	// platform default, exactly as a missing row or a dead transport does.
	// The fallback is recorded as the default binding (not left as the
	// previous binding): an invalid read must not keep serving a binding
	// that is no longer what the row says. Cleared stays distinct: it is
	// resolved above, never a fallback.
	resolvedPushToTalk = binding ?? platformDefaultBinding();
}

/**
 * Apply a value the caller just PERSISTED, so the very next keydown matches it.
 *
 * The Settings capture box calls this after its save lands: without it a changed
 * binding would only take effect at the next `register()` (a composer remount),
 * because the module reads the row once per registration and has no settings
 * listener. An unknown or invalid value falls back to the platform default, as
 * a read does.
 */
export const setPushToTalkBinding = (raw: unknown): void => {
	bindingEpoch = nextSettingsEpoch();
	applyPushToTalkValue(raw);
};

let pushToTalkRefresh: Promise<void> | null = null;
/** A refresh asked for while one was in flight: it must run AFTER that one. */
let pushToTalkRefreshAgain = false;

/**
 * Read the persisted `keymap.push_to_talk` row and re-resolve.
 *
 * Single-flight (concurrent asks share one transport call) and called from
 * `register()` - the moment a surface that will use the binding comes up. A
 * refresh that FAILS leaves the last resolution in place: an unreachable
 * settings plane tells us nothing new, and silently reverting a user's custom
 * binding because one read missed is worse than serving the last known value.
 * There is deliberately no settings listener here (no new listener on any
 * settings channel); a caller that changes the row calls `setPushToTalkBinding`
 * with what it saved, and a document that did not make the change (the Quick
 * send window) calls this when it is shown.
 *
 * AN ASK THAT ARRIVES MID-FLIGHT IS NOT SATISFIED BY THAT FLIGHT: its read may
 * have left before the change this ask was made to pick up (a summon right
 * after a save in the other window), so the ask is answered by one more read
 * once the current one settles. Any number of mid-flight asks share that one.
 */
function applySpeechSettingsSnapshot(
	settings: BackendSettings | undefined,
	readEpoch: number,
): void {
	const rows = Array.isArray(settings?.settings) ? settings.settings : null;
	if (!rows) return;
	const row = rows.find((setting) => setting.key === "keymap.push_to_talk");
	if (readEpoch > bindingEpoch) {
		bindingEpoch = readEpoch;
		applyPushToTalkValue(row?.value);
	}
	if (readEpoch > voiceLockEpoch) {
		voiceLockEpoch = readEpoch;
		resolvedVoiceLockConfig = voiceLockConfigFromSettings(rows);
		voiceLockConfigHydrated = true;
	}
}

export const refreshPushToTalkBinding = async (): Promise<void> => {
	if (pushToTalkRefresh) {
		pushToTalkRefreshAgain = true;
		return pushToTalkRefresh;
	}
	pushToTalkRefresh = (async () => {
		try {
			do {
				pushToTalkRefreshAgain = false;
				const readEpoch = nextSettingsEpoch();
				try {
					const settings = await desktopResult<BackendSettings>({
						op: "settings.list",
					});
					applySpeechSettingsSnapshot(settings, readEpoch);
				} catch {
					/* Keep the last resolution (see the doc above). */
				}
			} while (pushToTalkRefreshAgain);
		} finally {
			pushToTalkRefresh = null;
		}
	})();
	return pushToTalkRefresh;
};

/*
 * WHICH COMPONENTS CURRENTLY OWN A RECORDING, as a plain module fact.
 *
 * The Escape ladder's rung 4 ("Esc during a recording cancels the recording and
 * never the turn") has to be answerable by the interrupt hook, which lives in
 * the page ABOVE the surfaces that record and cannot see their state. Reading
 * it from `defaultPrevented` was the first shape and it is order-dependent: the
 * interrupt's listener is registered before the composer's, so on the trusted
 * key path it reads the flag BEFORE the composer's own claim runs, queues its
 * microtask, and the turn dies with the recording (UX round 1, U1 - reproduced
 * 7/7). A presence the predicate can read directly removes the race instead of
 * tightening it.
 *
 * Deliberately a Set of ids rather than a flag: two recorders cannot outlive
 * their unmounts, each id's cleanup drops only its own seat, and the reader is
 * a function called at KEY TIME (not a value captured at subscribe time), so no
 * re-render is needed for the answer to be current.
 */
const activeDictation = new Set<string>();

export const setDictationActive = (id: string, active: boolean): void => {
	if (active) activeDictation.add(id);
	else activeDictation.delete(id);
};

export const isDictationActive = (): boolean => activeDictation.size > 0;

/**
 * What a registered component does for a HOLD: a start on the binding's
 * keydown and a stop on its release.
 *
 * `stop` takes the REASON because release and abort are different outcomes for
 * the component that owns the recording: a release confirms what was said
 * (subject to the component's own minimum-clip rule), an abort means the press
 * was never a hold at all - a second key landed, or the component is going
 * away - and its capture is discarded rather than transcribed.
 */
export type HoldActionHandler = {
	/** Begin the hold action. Called on the binding's keydown, immediately. */
	start: () => void;
	/** End the hold action: the binding was released, or the hold was aborted. */
	stop: (reason?: "release" | "abort") => void;
};

type SpeechToTextHandler = {
	id: string;
	priority: SpeechToTextPriority;
	handler: HoldActionHandler;
	isActive: () => boolean;
	isFocused?: () => boolean;
};

/**
 * Global registry for speech-to-text handlers
 * This ensures only one handler receives the event at a time
 *
 * Exported so a node-level test can drive the capture-phase contract without
 * mounting React (`scripts/hold-escape-claim.test.mjs`): the registration hook
 * below is the only production entry point, and it still owns the one
 * singleton this module installs.
 */
export class SpeechToTextManager {
	private handlers = new Map<string, SpeechToTextHandler>();
	private isListening = false;
	private ipcUnsubscribers: Array<() => void> = [];
	/**
	 * The handler a hold is currently dispatched to, and the fact that lets the
	 * keyup reach it: the components' own `isActive` turns false the moment a
	 * recording starts, so release cannot ask the registry again - it would find
	 * the composer inactive and leave the recording orphaned.
	 */
	private engaged: { id: string; handler: HoldActionHandler } | null = null;

	/**
	 * Register a speech-to-text handler
	 */
	register(
		id: string,
		priority: SpeechToTextPriority,
		handler: HoldActionHandler,
		isActive: () => boolean,
		isFocused?: () => boolean,
		options?: { skipRefresh?: boolean },
	): void {
		this.handlers.set(id, { id, priority, handler, isActive, isFocused });
		/*
		 * RE-READ THE ROW WHENEVER A SURFACE THAT USES THE BINDING COMES UP. The
		 * stored value can change between mounts (the settings page, `lop config
		 * edit`), and registration is the one moment this module hears about; a
		 * refresh is single-flight and a failed one keeps the last resolution
		 * (see `refreshPushToTalkBinding`). Callers inside a React Query tree pass
		 * `skipRefresh: true` and hydrate through the shared `desktopKeys.settings`
		 * cache instead so conversation switches do not issue duplicate
		 * `GET /v1/settings` requests alongside chat/composer queries.
		 */
		if (!options?.skipRefresh) {
			void refreshPushToTalkBinding();
		}
		this.setupListener();
	}

	/**
	 * Unregister a speech-to-text handler
	 */
	unregister(id: string): void {
		this.handlers.delete(id);
		/*
		 * A HOLD DOES NOT OUTLIVE ITS REGISTRATION. This handler is going away
		 * with a recording possibly in flight (the composer unmounts on the
		 * New-chat identity flip), and a recording nothing can release is the
		 * orphan this whole contract exists to prevent. Aborted rather than
		 * released: the handler is unmounting, so there is no one left for a
		 * transcript to land in.
		 */
		if (this.engaged?.id === id) {
			const { handler } = this.engaged;
			this.engaged = null;
			try {
				handler.stop("abort");
			} catch {
				// The component is unmounting mid-call; nothing to salvage here.
			}
		}
		if (this.handlers.size === 0) {
			this.removeListener();
		}
	}

	/**
	 * Handle the speech-to-text event by dispatching to the highest priority active handler
	 */
	private handleSpeechToText = (): void => {
		/*
		 * MAIN TOOK A CHORD THE HOLD KEY BEGINS. Start recording is claimed in the
		 * main process (`before-input-event`), so its second key never reaches the
		 * keydown listener below - but the modifier's own keydown did, and engaged
		 * a hold. Without this the composer's one-recorder rule refused the chord's
		 * start and the shortcut did nothing. The chord is the user's real intent,
		 * so it replaces the hold: the press that was never a hold is discarded.
		 */
		const held = this.engaged;
		this.releaseHold("abort");
		/*
		 * THE HANDLER THE HOLD WAS ON TAKES THE CHORD, not whoever `isActive` says.
		 * The abort above has settled the composer's refs, but its `isActive` reads
		 * state that only updates on the next render: a take that had already
		 * started still reads "recording", so `highestActive()` returned nothing
		 * and the chord ended in no recording at all (QA round 2, Q1: any chord
		 * after the take started; only the first ~100 ms worked). The handler's own
		 * `start` is guarded by its attempt ref, which the abort has cleared.
		 */
		const target = held?.handler ?? this.highestActive()?.handler;
		target?.start();
	};

	/**
	 * The palette doors are claimed in main for the same reason: Cmd/Ctrl+P is a
	 * chord on the hold's own modifier, and the key that makes it a chord never
	 * arrives here to abort the hold.
	 */
	private handlePaletteDoor = (): void => {
		this.releaseHold("abort");
	};

	/**
	 * The highest-priority handler that would accept a hold right now.
	 */
	private highestActive(): SpeechToTextHandler | null {
		const activeHandlers = Array.from(this.handlers.values())
			.filter((h) => h.isActive())
			.sort((a, b) => b.priority - a.priority);
		// Resolve equal-priority editors at the instant of the shortcut, not by
		// mount order. A higher-priority surface still owns its normal override.
		const first = activeHandlers[0];
		if (!first) return null;
		return (
			activeHandlers.find(
				(h) => h.priority === first.priority && h.isFocused?.(),
			) ?? first
		);
	}

	/**
	 * Dispatch a hold. `preventDefault` so the binding never types: that is
	 * load-bearing for the modifier combo.
	 */
	private engage(event: KeyboardEvent): void {
		const active = this.highestActive();
		if (!active) return;
		event.preventDefault();
		this.engaged = { id: active.id, handler: active.handler };
		active.handler.start();
	}

	/**
	 * End the engaged hold, if any.
	 */
	private releaseHold(reason: "release" | "abort"): void {
		const engaged = this.engaged;
		if (!engaged) return;
		this.engaged = null;
		engaged.handler.stop(reason);
	}

	/**
	 * The window keydown listener, in the CAPTURE phase so it sees the press
	 * before any focused component can act on it (and before a textarea's own
	 * keydown). No timer anywhere: engagement happens on this event.
	 */
	private handleKeyDown = (event: KeyboardEvent): void => {
		/*
		 * An IME composition owns its keys; a hold is never part of one.
		 */
		if (event.isComposing) return;
		// A cleared push-to-talk binding is no door: read the resolution once
		// (not twice): `ptt` is null exactly when cleared.
		const ptt = resolvePushToTalkBinding();
		const isPttKey = ptt !== null && event.code === ptt.code;
		if (event.repeat) {
			/*
			 * Auto-repeat is the key still being held, not a second press, and
			 * not a second key. While a hold is engaged the hold OWNS the key
			 * until keyup, so the repeat must be claimed too: only the first
			 * keydown gets `preventDefault` through `engage()`, and every
			 * repeat that falls through keeps Chromium's default. When nothing
			 * is engaged a repeat is still ignored entirely, as before.
			 */
			if (isPttKey) {
				if (this.engaged) event.preventDefault();
				return;
			}
		}
		if (isPttKey) {
			/*
			 * THE RELEASE SEMANTICS OF THIS KEY ARE `engaged`'s: a keydown while
			 * a hold is already engaged is the same physical press repeating -
			 * there is nothing to start.
			 */
			if (!this.engaged) this.engage(event);
			return;
		}
		if (this.engaged) {
			/*
			 * A SECOND KEY LANDS: the bare modifier has grown into a
			 * combination (the user is typing Alt-something, not talking), and a
			 * hold that is part of a combination was never a hold. Aborted, so
			 * whatever the press captured is discarded rather than transcribed.
			 *
			 * AND WHEN THAT KEY IS ESCAPE, THE HOLD CLAIMS THE PRESS (QA round 1,
			 * Q-1). Rung 4's promise - "Esc during a recording cancels the
			 * recording and never the turn" - must hold on the PTT door too, and
			 * on that door this branch runs in the CAPTURE phase, AHEAD of the
			 * turn interrupt's own guard. Settling here re-renders, and the
			 * re-render's passive effects detach the composer's own Escape
			 * listener and clear the live recording presence before any bubble
			 * listener runs - so the guard, whose read comes later in the same
			 * dispatch, found "no recording" and killed the turn (measured 3/3 on
			 * this door while the mic-button door passed, whose settle happens
			 * after the guard's read). `preventDefault` is a property of the
			 * EVENT and is set NOW, ahead of all of that churn: the guard's
			 * predicate and its microtask both read it, whenever they run.
			 *
			 * Other second keys keep their defaults: only Escape is the rung-4
			 * key, and swallowing an arbitrary combination here would claim keys
			 * this module has no business claiming.
			 */
			if (event.key === "Escape") event.preventDefault();
			this.releaseHold("abort");
			return;
		}
	};

	/**
	 * The matching keyup ends the hold. Both ends of the binding call
	 * `preventDefault` so the combo never types anywhere in the window.
	 */
	private handleKeyUp = (event: KeyboardEvent): void => {
		if (!this.engaged) return;
		const ptt = resolvePushToTalkBinding();
		if (ptt !== null && event.code === ptt.code) {
			event.preventDefault();
			this.releaseHold("release");
		}
	};

	/**
	 * The window losing focus means the keyup will arrive somewhere else (a
	 * Cmd-Tab, another app). Released rather than left engaged: a recording
	 * nothing can end is the orphan case, and a release keeps the words.
	 */
	private handleWindowBlur = (): void => {
		this.releaseHold("release");
	};

	/**
	 * Setup the IPC listener and the window's hold listeners if not already
	 * listening
	 */
	private setupListener(): void {
		if (!this.isListening) {
			const subscribe = (channel: string, handler: () => void): void => {
				// `@electron-toolkit/preload`'s `ipcRenderer.on` wraps listeners in an
				// internal closure and returns the unsubscribe function; passing the
				// original handler to `removeListener` is a silent no-op that leaked 3
				// listeners per conversation switch. Use the returned unsubscriber when
				// present and fall back to `removeListener` for minimal test stubs.
				const unsubscribe = window.electron.ipcRenderer.on(channel, handler);
				if (typeof unsubscribe === "function") {
					this.ipcUnsubscribers.push(unsubscribe);
				} else {
					this.ipcUnsubscribers.push(() => {
						window.electron.ipcRenderer.removeListener(channel, handler);
					});
				}
			};
			subscribe("start-speech-to-text", this.handleSpeechToText);
			for (const channel of PALETTE_DOOR_CHANNELS) {
				subscribe(channel, this.handlePaletteDoor);
			}
			/*
			 * CAPTURE for keydown: the hold must start on the press itself
			 * (there is no timer to wait for a release anymore), and a focused
			 * control that handles the key first must not swallow it. The keyup
			 * listener is on the bubble phase, where nothing else listens.
			 */
			window.addEventListener("keydown", this.handleKeyDown, true);
			window.addEventListener("keyup", this.handleKeyUp);
			window.addEventListener("blur", this.handleWindowBlur);
			this.isListening = true;
		}
	}

	/**
	 * Remove the IPC listener and the window's hold listeners
	 */
	private removeListener(): void {
		if (this.isListening) {
			const unsubscribers = this.ipcUnsubscribers.splice(0);
			for (const unsubscribe of unsubscribers) {
				unsubscribe();
			}
			window.removeEventListener("keydown", this.handleKeyDown, true);
			window.removeEventListener("keyup", this.handleKeyUp);
			window.removeEventListener("blur", this.handleWindowBlur);
			this.isListening = false;
		}
		// A hold cannot outlive the listeners that would release it.
		if (this.engaged) {
			const { handler } = this.engaged;
			this.engaged = null;
			try {
				handler.stop("abort");
			} catch {
				// See `unregister`.
			}
		}
	}
}

// Global singleton instance
const speechToTextManager = new SpeechToTextManager();

// Chromium starts its media service lazily. Let an eligible desktop surface pay
// discovery cost before the first press, without requesting access, opening an
// input, retaining device information, or making a press wait on this promise.
// All three dictation hosts register here, including the mini window. The
// MediaDevices object is stable per renderer; StrictMode and remounts share it.
const discovered = new WeakSet<MediaDevices>();

function discoverDictationDevices(isActive: () => boolean) {
	if (
		typeof window === "undefined" ||
		typeof window.api?.desktop?.media !== "function" ||
		typeof MediaRecorder === "undefined"
	)
		return;
	const devices = navigator.mediaDevices;
	if (
		!devices ||
		discovered.has(devices) ||
		typeof devices.getUserMedia !== "function" ||
		typeof devices.enumerateDevices !== "function" ||
		!isActive()
	)
		return;

	const discover = () => {
		if (document.visibilityState !== "visible") return;
		document.removeEventListener("visibilitychange", discover);
		if (discovered.has(devices) || !isActive()) return;
		discovered.add(devices);
		try {
			void devices.enumerateDevices().catch(() => undefined);
		} catch {
			// Discovery is optional. The real press still owns any refusal.
		}
	};
	if (document.visibilityState === "visible") return discover();
	document.addEventListener("visibilitychange", discover);
	return () => document.removeEventListener("visibilitychange", discover);
}

/**
 * Hook for registering a speech-to-text handler with priority-based dispatch
 *
 * This hook handles both IPC events (the Cmd/Ctrl+Shift+S toggle) and the
 * window's hold bindings globally. Components no longer need to implement
 * their own hold handling logic; they own what a hold DOES:
 *
 * @param id - Unique identifier for this handler
 * @param priority - Priority level (higher numbers have higher priority)
 * @param handler - The hold action pair (`{ start, stop }`)
 * @param isActive - Function that returns whether this handler should accept a hold
 *
 * @example
 * ```tsx
 * useSpeechToTextManager(
 *   'inline-edit',
 *   SpeechToTextPriority.INLINE_EDIT,
 *   { start: handleStartRecording, stop: handleStopRecording },
 *   () => !isRecording && !isTranscribing && canEnableRecordingFeature
 * );
 * ```
 */
export const useSpeechToTextManager = (
	id: string,
	priority: SpeechToTextPriority,
	handler: HoldActionHandler,
	isActive: () => boolean,
	isFocused?: () => boolean,
): void => {
	const handlerRef = useRef(handler);
	const isActiveRef = useRef(isActive);
	const isFocusedRef = useRef(isFocused);

	// Update refs when dependencies change
	handlerRef.current = handler;
	isActiveRef.current = isActive;
	isFocusedRef.current = isFocused;

	const stableHandler = useRef<HoldActionHandler>({
		start: () => handlerRef.current.start(),
		stop: (reason) => handlerRef.current.stop(reason),
	});
	const stableIsActive = useCallback(() => {
		return isActiveRef.current();
	}, []);

	const { client, provided } = useOptionalQueryClient();
	const capabilities = provided
		? client.getQueryData<DesktopCapabilities>(desktopKeys.capabilities)
		: undefined;
	const settingsQuery = useQuery(
		{
			...backendSettingsQueryOptions(),
			enabled:
				provided &&
				(capabilities === undefined ||
					desktopFeatureEnabled(capabilities, "settings")),
		},
		client,
	);

	// Apply shared `desktopKeys.settings` snapshots strictly in causal epoch
	// order. Reading `dataUpdatedAt` and `fetchStatus` opts this observer into
	// TanStack Query's tracked-property notifications when `structuralSharing`
	// returns an unchanged `data` reference after a fresh refetch, ensuring the
	// updated WeakMap epoch is always observed (even within the same millisecond).
	const settingsData = settingsQuery.data;
	const stampedEpoch =
		settingsQuery.dataUpdatedAt >= 0 && settingsQuery.fetchStatus !== undefined
			? getSettingsSnapshotEpoch(settingsData)
			: undefined;
	useEffect(() => {
		if (!provided || !settingsData) return;
		if (stampedEpoch !== undefined) {
			applySpeechSettingsSnapshot(settingsData, stampedEpoch);
			return;
		}
		// Direct `queryClient.setQueryData(desktopKeys.settings, ...)` seeds in
		// tests have no queryFn start epoch: hydrate only fields that have not yet
		// been written or refreshed, and stamp the payload so remounts stay inert.
		const rows = Array.isArray(settingsData.settings)
			? settingsData.settings
			: null;
		if (!rows) return;
		if (bindingEpoch === 0 || voiceLockEpoch === 0) {
			const seedEpoch = nextSettingsEpoch();
			stampSettingsSnapshot(settingsData, seedEpoch);
			const row = rows.find((setting) => setting.key === "keymap.push_to_talk");
			if (bindingEpoch === 0) {
				bindingEpoch = seedEpoch;
				applyPushToTalkValue(row?.value);
			}
			if (voiceLockEpoch === 0) {
				voiceLockEpoch = seedEpoch;
				resolvedVoiceLockConfig = voiceLockConfigFromSettings(rows);
				voiceLockConfigHydrated = true;
			}
		}
	}, [provided, settingsData, stampedEpoch]);

	// Reconsider a surface whose capability arrived after mount. The handler's
	// own gate, not an account read elsewhere in the app, decides eligibility.
	useEffect(() => discoverDictationDevices(isActive), [isActive]);

	useEffect(() => {
		speechToTextManager.register(
			id,
			priority,
			stableHandler.current,
			stableIsActive,
			() => isFocusedRef.current?.() ?? false,
			{ skipRefresh: provided },
		);

		return () => {
			speechToTextManager.unregister(id);
		};
	}, [id, priority, stableIsActive, provided]);
};
