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
	on(event: "did-finish-load" | "did-navigate", cb: () => void): void;
	removeListener?(event: string, cb: () => void): void;
}

interface ThrottleTrackedEntry {
	unpresented: boolean;
	onLoadOrNavigate: () => void;
}

/**
 * Keeps unpresented (hidden AND detached) tab views running rAF and CSS transitions
 * without changing native presentation or painting pixels.
 *
 * Why re-apply on navigation/load: Chromium's `RenderWidget` resets background
 * throttling state across cross-document navigation, so a one-shot
 * `setBackgroundThrottling(false)` at tab creation decays to full throttling after
 * the first load (measured on Electron 45.1.0: rAF drops to 0/s without re-apply;
 * with re-apply on an unpresented view `rafPerSec` stays ~106–120/s and Material
 * CSS transitions complete via `transitionend` in ~550 ms). When presented we
 * restore `defaultBackgroundThrottling` (the window-mode launch plan's value) so
 * the normal window-mode contract is preserved.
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
		const onLoadOrNavigate = (): void => {
			// Look up live membership rather than only closing over `entry`, so a
			// callback that was already queued (or on an emitter without
			// `removeListener`) is inert after `forget`/`dispose`.
			const current = this.entries.get(contents);
			if (!current || !current.unpresented || contents.isDestroyed()) return;
			contents.setBackgroundThrottling(false);
		};
		this.entries.set(contents, { unpresented: false, onLoadOrNavigate });
		contents.on("did-finish-load", onLoadOrNavigate);
		contents.on("did-navigate", onLoadOrNavigate);
	}

	/**
	 * Records presentation state and applies throttling immediately: disabled
	 * while unpresented, restored to `defaultBackgroundThrottling` when presented.
	 */
	setPresented(contents: BackgroundThrottleContents, presented: boolean): void {
		if (contents.isDestroyed()) return;
		const entry = this.entries.get(contents);
		if (entry) entry.unpresented = !presented;
		contents.setBackgroundThrottling(
			presented ? this.defaultBackgroundThrottling : false,
		);
	}

	/** Removes tracking and listeners for one view on teardown. */
	forget(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (!entry) return;
		this.entries.delete(contents);
		if (contents.removeListener && !contents.isDestroyed()) {
			contents.removeListener("did-finish-load", entry.onLoadOrNavigate);
			contents.removeListener("did-navigate", entry.onLoadOrNavigate);
		}
	}

	/** Detaches every tracked view's listeners and clears all tracking. */
	dispose(): void {
		for (const contents of [...this.entries.keys()]) {
			this.forget(contents);
		}
	}
}
