/** The native parent seam, kept independent of Electron for regression tests. */
export interface BrowserViewParent<View> {
	readonly children: readonly View[];
	addChildView(view: View): void;
	removeChildView(view: View): void;
}

/**
 * Visibility is not a native focus boundary: Electron can make a hidden attached
 * WebContentsView the first responder when its navigation commits. Detach every
 * unpresented page instead; a previously sized view retains its compositor and
 * viewport (1280x720 for inactive tabs), so agent reads/input/capture still work.
 *
 * Presentation changes parent membership only, never the view, WebContents,
 * partition, debugger, history or capability. Avoid re-adding an attached page:
 * that would reorder it above native overlays and can itself move focus.
 */
export function setBrowserViewPresented<View>(
	parent: BrowserViewParent<View>,
	view: View,
	presented: boolean,
): void {
	const attached = parent.children.includes(view);
	if (presented && !attached) parent.addChildView(view);
	else if (!presented && attached) parent.removeChildView(view);
}

/**
 * Minimal slice of Electron's `WebContents` the throttle keeper touches, kept
 * structural so tests can drive it with plain EventEmitters and no Electron import.
 */
export interface BackgroundThrottleContents {
	isDestroyed(): boolean;
	setBackgroundThrottling(throttling: boolean): void;
	on(
		event: "did-finish-load" | "did-navigate" | "did-navigate-in-page",
		cb: () => void,
	): void;
	removeListener?(event: string, cb: () => void): void;
}

interface ThrottleTrackedEntry {
	unpresented: boolean;
	onLoadOrNavigate: () => void;
	timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keeps unpresented (hidden AND detached) tab views running rAF and CSS transitions
 * without changing native presentation or painting pixels.
 *
 * Why deferred re-apply: Chromium's `RenderWidget` resets background throttling
 * state both across cross-document loads AND on same-document navigation
 * (`history.pushState` fires `did-navigate-in-page` BEFORE the reset finishes, so a
 * synchronous re-apply is overwritten). Scheduling `setBackgroundThrottling(false)`
 * on the next macrotask (`setTimeout(..., 0)`) lands after Chromium's reset; paired
 * with leaving CDP focus emulation on for unpresented tabs (see `CdpPool`), this
 * keeps rAF at ~120/s and lets Material CSS transitions complete on an unpresented
 * view (measured on Electron 45.1.0). When presented we cancel pending pokes and
 * restore `defaultBackgroundThrottling` (the window-mode launch plan's value).
 */
export class BackgroundThrottleKeeper {
	private readonly defaultBackgroundThrottling: boolean;
	private readonly entries = new Map<
		BackgroundThrottleContents,
		ThrottleTrackedEntry
	>();

	constructor(options: { defaultBackgroundThrottling: boolean }) {
		this.defaultBackgroundThrottling = options.defaultBackgroundThrottling;
	}

	/** Registers navigation/load re-apply listeners once per `contents`. */
	attach(contents: BackgroundThrottleContents): void {
		if (this.entries.has(contents)) return;
		// Look up live membership inside poke rather than closing over mutable state,
		// so queued callbacks on a forgotten view are inert.
		const onLoadOrNavigate = (): void => {
			this.poke(contents);
		};
		this.entries.set(contents, {
			unpresented: false,
			onLoadOrNavigate,
			timer: null,
		});
		contents.on("did-finish-load", onLoadOrNavigate);
		contents.on("did-navigate", onLoadOrNavigate);
		contents.on("did-navigate-in-page", onLoadOrNavigate);
	}

	/**
	 * Schedules one coalesced, deferred (`setTimeout(..., 0)`) unref'd
	 * `setBackgroundThrottling(false)` macrotask if `contents` is still tracked as
	 * unpresented and alive. Used after navigation events and agent input actions.
	 */
	poke(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (!entry || !entry.unpresented || contents.isDestroyed()) return;
		if (entry.timer !== null) clearTimeout(entry.timer);
		const timer = setTimeout(() => {
			entry.timer = null;
			const current = this.entries.get(contents);
			if (
				!current ||
				current !== entry ||
				!entry.unpresented ||
				contents.isDestroyed()
			)
				return;
			contents.setBackgroundThrottling(false);
		}, 0);
		timer.unref?.();
		entry.timer = timer;
	}

	/**
	 * Records presentation state and applies throttling immediately: disabled
	 * while unpresented, restored to `defaultBackgroundThrottling` when presented.
	 * Cancels any pending deferred poke on presentation change.
	 */
	setPresented(contents: BackgroundThrottleContents, presented: boolean): void {
		const entry = this.entries.get(contents);
		if (entry?.timer != null) {
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		if (contents.isDestroyed()) return;
		if (entry) entry.unpresented = !presented;
		contents.setBackgroundThrottling(
			presented ? this.defaultBackgroundThrottling : false,
		);
	}

	/** Removes tracking, pending timers and listeners for one view on teardown. */
	forget(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (!entry) return;
		if (entry.timer !== null) {
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		this.entries.delete(contents);
		if (contents.removeListener && !contents.isDestroyed()) {
			contents.removeListener("did-finish-load", entry.onLoadOrNavigate);
			contents.removeListener("did-navigate", entry.onLoadOrNavigate);
			contents.removeListener("did-navigate-in-page", entry.onLoadOrNavigate);
		}
	}

	/** Detaches every tracked view's listeners and clears all tracking. */
	dispose(): void {
		for (const contents of [...this.entries.keys()]) {
			this.forget(contents);
		}
	}
}
