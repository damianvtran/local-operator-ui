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

/** Default idle grace window after the last active hold releases before a
 * background agent tab quiesces back into Chromium throttling. */
export const DEFAULT_IDLE_GRACE_MS = 15_000;

/** Maximum wait for the one-shot wake frame subscription pulse so a blank or
 * static hidden renderer never stalls an agent command. */
export const DEFAULT_WAKE_PULSE_TIMEOUT_MS = 150;

/**
 * Minimal slice of Electron's `WebContents` the throttle keeper touches, kept
 * structural so tests can drive it with plain EventEmitters and no Electron import.
 */
export interface BackgroundThrottleContents {
	readonly id?: number;
	isDestroyed(): boolean;
	setBackgroundThrottling(throttling: boolean): void;
	getURL?(): string;
	beginFrameSubscription?(
		onlyDirty: boolean,
		cb: (...args: unknown[]) => void,
	): void;
	endFrameSubscription?(): void;
	on(
		event: "did-finish-load" | "did-navigate" | "did-navigate-in-page",
		cb: () => void,
	): void;
	removeListener?(event: string, cb: () => void): void;
}

/** Narrow lease surface handed to `BrowserHost` and actions so background agent
 * tabs wake on demand, stay live during active work/recordings, and quiesce
 * when idle or under user control. */
export interface BackgroundLiveness {
	acquire(contents: BackgroundThrottleContents): Promise<() => void>;
	touch(contents: BackgroundThrottleContents): void;
	setEligible(contents: BackgroundThrottleContents, eligible: boolean): void;
}

export interface BackgroundThrottleKeeperOptions {
	idleGraceMs?: number;
	wakePulseTimeoutMs?: number;
	isComposited?: (contents: BackgroundThrottleContents) => boolean;
	onWake?: (contents: BackgroundThrottleContents) => Promise<boolean> | boolean;
	onQuiesce?: (contents: BackgroundThrottleContents) => void;
}

interface WakeInFlight {
	promise: Promise<void>;
	cancel: () => void;
}

interface ThrottleTrackedEntry {
	presented: boolean;
	eligible: boolean;
	/** Active command or recording holds, tracked even while presented so
	 * switching away mid-action or mid-recording stays seamlessly live. */
	activeHolds: number;
	backgroundLive: boolean;
	needsWakePulse: boolean;
	onLoadOrNavigate: () => void;
	pokeTimer: ReturnType<typeof setTimeout> | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
	wakeInFlight: WakeInFlight | null;
	epoch: number;
}

/**
 * Lease-based background liveness & wake controller for unpresented (hidden
 * AND detached) tab views.
 *
 * WHY THE PAGE VISIBILITY STATE IS NEVER TOGGLED:
 * Electron's `setBackgroundThrottling` and CDP focus emulation both drive the
 * Page Visibility API: turning throttling on for a detached WebContentsView
 * flips `document.visibilityState` to `hidden`, and turning it off (or arming
 * focus emulation) flips it back to `visible`. Chromium also resets throttling
 * across loads, so a re-apply after commit fires `visibilitychange` on a
 * document whose early scripts already observed `hidden`. Real sign-in pages
 * react to that transition by reloading themselves: Okta's hosted login page
 * (`initLoginPage` inactive-tab guard) calls `location.reload()` when a tab
 * becomes visible, which replays the single-use OAuth callback URL and turns
 * the login into `access_denied / Social transaction expired`. The browser tab
 * view is therefore created with `backgroundThrottling: false` and this keeper
 * never re-enables throttling on an unpresented tab; quiescing only drops the
 * active lease, focus emulation and wake bookkeeping, leaving Page Visibility
 * stable (`visible`) for the document's whole life.
 *
 * WHY THE LEASE STILL EXISTS:
 * Eligible agent tabs acquire a hold via `acquire()` (or `touch()` for newly
 * spawned agent popup tabs), stay labelled live across active holds plus an
 * idle grace window (`DEFAULT_IDLE_GRACE_MS`), and quiesce when idle, handed
 * back to the user, or taken over.
 *
 * WHY THE ONE-SHOT WAKE PULSE + DEFERRED POKE:
 * On Electron 45.1.0, waking a previously throttled hidden+detached view via
 * `setBackgroundThrottling(false)` + CDP focus emulation leaves rAF dormant
 * until the compositor delivers one BeginFrame; a bounded one-shot
 * `beginFrameSubscription(true, ...)` pulse (guarded against clobbering
 * `CompositeBridge`'s live stream) kicks rAF back to ~120/s without keeping a
 * continuous frame sink open. Chromium's `RenderWidget` also resets throttling
 * across loads and `history.pushState` (`did-navigate-in-page`), so while a
 * tab is background-live we re-apply `setBackgroundThrottling(false)` on the
 * next macrotask (`setTimeout(..., 0)`).
 */
export class BackgroundThrottleKeeper implements BackgroundLiveness {
	private readonly idleGraceMs: number;
	private readonly wakePulseTimeoutMs: number;
	private readonly isComposited?: (
		contents: BackgroundThrottleContents,
	) => boolean;
	private readonly onWake?: (
		contents: BackgroundThrottleContents,
	) => Promise<boolean> | boolean;
	private readonly onQuiesce?: (contents: BackgroundThrottleContents) => void;
	private readonly entries = new Map<
		BackgroundThrottleContents,
		ThrottleTrackedEntry
	>();
	private readonly byId = new Map<number, BackgroundThrottleContents>();

	constructor(options: BackgroundThrottleKeeperOptions) {
		this.idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
		this.wakePulseTimeoutMs =
			options.wakePulseTimeoutMs ?? DEFAULT_WAKE_PULSE_TIMEOUT_MS;
		this.isComposited = options.isComposited;
		this.onWake = options.onWake;
		this.onQuiesce = options.onQuiesce;
	}

	/** Registers navigation/load re-apply listeners once per `contents`. */
	attach(
		contents: BackgroundThrottleContents,
		options?: { eligible?: boolean },
	): void {
		const existing = this.entries.get(contents);
		if (existing) {
			if (options?.eligible !== undefined) {
				this.setEligible(contents, options.eligible);
			}
			if (contents.id !== undefined) {
				this.byId.set(contents.id, contents);
			}
			return;
		}
		const eligible = options?.eligible ?? false;
		// Look up live membership inside poke rather than closing over mutable state,
		// so queued callbacks on a forgotten view are inert.
		const onLoadOrNavigate = (): void => {
			this.poke(contents);
		};
		this.entries.set(contents, {
			presented: false,
			eligible,
			activeHolds: 0,
			backgroundLive: false,
			needsWakePulse: !eligible,
			onLoadOrNavigate,
			pokeTimer: null,
			idleTimer: null,
			wakeInFlight: null,
			epoch: 0,
		});
		if (contents.id !== undefined) {
			this.byId.set(contents.id, contents);
		}
		contents.on("did-finish-load", onLoadOrNavigate);
		contents.on("did-navigate", onLoadOrNavigate);
		contents.on("did-navigate-in-page", onLoadOrNavigate);
	}

	/** Whether `contents` is currently awake in the background under an active
	 * lease or idle grace window. */
	isBackgroundLive(contents: BackgroundThrottleContents): boolean {
		const entry = this.entries.get(contents);
		return Boolean(
			entry?.backgroundLive &&
				!entry.presented &&
				entry.eligible &&
				!contents.isDestroyed(),
		);
	}

	/** O(1) lookup companion to `isBackgroundLive` for `CdpPool` callbacks. */
	isBackgroundLiveById(webContentsId: number): boolean {
		const contents = this.byId.get(webContentsId);
		return contents !== undefined && this.isBackgroundLive(contents);
	}

	/**
	 * Acquire a background liveness hold for an eligible tab. Returns an
	 * idempotent one-shot release function. No-ops for ineligible (user/restored/
	 * taken-over), untracked, or destroyed views.
	 */
	async acquire(contents: BackgroundThrottleContents): Promise<() => void> {
		const entry = this.entries.get(contents);
		if (!entry || !entry.eligible || contents.isDestroyed()) {
			return () => {};
		}
		entry.activeHolds += 1;
		if (entry.idleTimer !== null) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			entry.activeHolds = Math.max(0, entry.activeHolds - 1);
			if (
				this.entries.get(contents) === entry &&
				entry.activeHolds === 0 &&
				entry.backgroundLive &&
				!entry.presented &&
				entry.eligible &&
				!contents.isDestroyed()
			) {
				this.armIdleTimer(contents, entry);
			}
		};
		if (entry.presented) return release;
		try {
			if (!entry.backgroundLive) {
				entry.backgroundLive = true;
				await this.wake(contents, entry);
			} else if (entry.wakeInFlight) {
				await entry.wakeInFlight.promise;
			}
		} catch (error) {
			release();
			throw error;
		}
		return release;
	}

	/**
	 * Wakes an idle, eligible, unpresented tab for one grace window (e.g. a
	 * newly spawned agent popup tab loading before the agent drives it).
	 */
	touch(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (
			!entry ||
			!entry.eligible ||
			entry.presented ||
			contents.isDestroyed() ||
			entry.activeHolds > 0
		) {
			return;
		}
		if (!entry.backgroundLive) {
			entry.backgroundLive = true;
			void this.wake(contents, entry);
		}
		this.armIdleTimer(contents, entry);
	}

	/**
	 * Runs the one-shot wake frame pulse if `contents` is background-live and
	 * still awaiting a pulse (for example when `acquire()` ran before lazy
	 * `cdp.attach()`, so focus emulation was armed later by `attach()`).
	 */
	async pulseIfNeeded(contents: BackgroundThrottleContents): Promise<void> {
		const entry = this.entries.get(contents);
		if (
			!entry ||
			!entry.backgroundLive ||
			entry.presented ||
			!entry.eligible ||
			!entry.needsWakePulse ||
			contents.isDestroyed()
		) {
			return;
		}
		if (entry.wakeInFlight) {
			await entry.wakeInFlight.promise;
			if (
				this.entries.get(contents) !== entry ||
				!entry.backgroundLive ||
				entry.presented ||
				!entry.eligible ||
				!entry.needsWakePulse ||
				contents.isDestroyed()
			) {
				return;
			}
			if (entry.wakeInFlight) {
				await entry.wakeInFlight.promise;
				return;
			}
		}
		if (!this.canRunWakePulse(contents)) return;
		const myEpoch = entry.epoch;
		let cancelled = false;
		let cancelPulse: (() => void) | null = null;
		let resolveFlight: (() => void) | null = null;
		const promise = new Promise<void>((resolve) => {
			resolveFlight = resolve;
		});
		const flight: WakeInFlight = {
			promise,
			cancel: () => {
				if (cancelled) return;
				cancelled = true;
				cancelPulse?.();
				cancelPulse = null;
				if (entry.wakeInFlight === flight) {
					entry.wakeInFlight = null;
				}
				resolveFlight?.();
				resolveFlight = null;
			},
		};
		entry.wakeInFlight = flight;
		void this.runWakePulse(contents, entry, myEpoch, (stop) => {
			if (cancelled) stop();
			else cancelPulse = stop;
		}).finally(() => {
			cancelPulse = null;
			if (entry.wakeInFlight === flight) {
				entry.wakeInFlight = null;
			}
			resolveFlight?.();
			resolveFlight = null;
		});
		return promise;
	}

	/** O(1) lookup companion to `pulseIfNeeded` for `CdpPool` callbacks. */
	pulseIfNeededById(webContentsId: number): Promise<void> {
		const contents = this.byId.get(webContentsId);
		return contents ? this.pulseIfNeeded(contents) : Promise.resolve();
	}

	/**
	 * Schedules one coalesced, deferred (`setTimeout(..., 0)`) unref'd
	 * `setBackgroundThrottling(false)` macrotask strictly while `contents` is
	 * background-live, unpresented, eligible, and alive. Navigation events on
	 * quiesced or user tabs never unthrottle them.
	 */
	poke(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (
			!entry ||
			!entry.backgroundLive ||
			entry.presented ||
			!entry.eligible ||
			contents.isDestroyed()
		) {
			return;
		}
		if (entry.pokeTimer !== null) clearTimeout(entry.pokeTimer);
		const timer = setTimeout(() => {
			entry.pokeTimer = null;
			const current = this.entries.get(contents);
			if (
				!current ||
				current !== entry ||
				!entry.backgroundLive ||
				entry.presented ||
				!entry.eligible ||
				contents.isDestroyed()
			) {
				return;
			}
			contents.setBackgroundThrottling(false);
		}, 0);
		timer.unref?.();
		entry.pokeTimer = timer;
	}

	/**
	 * Records presentation state and reconciles throttling immediately:
	 * - Presented: cancels pending timers/wake and keeps `backgroundThrottling` false.
	 * - Unpresented: keeps live without a pulse if an eligible hold is active;
	 *   otherwise quiesces immediately with `setBackgroundThrottling(true)`.
	 */
	setPresented(contents: BackgroundThrottleContents, presented: boolean): void {
		const entry = this.entries.get(contents);
		if (contents.isDestroyed()) {
			if (entry) this.cancelPendingWork(entry);
			return;
		}
		if (!entry) {
			contents.setBackgroundThrottling(false);
			return;
		}
		// `TabRegistry.applyLayout()` calls `setPresented(view, false)` for every
		// non-active tab on any layout pass (resize, overlay, switching another
		// tab). Never tear down an already-unpresented tab's active lease,
		// in-flight wake, or idle grace window on an unrelated layout pass.
		if (!presented && !entry.presented && entry.backgroundLive) {
			return;
		}
		this.cancelPendingWork(entry);
		entry.presented = presented;
		if (presented) {
			entry.backgroundLive = false;
			entry.needsWakePulse = false;
			// Attached views run regardless of this flag; keeping it false means
			// presenting never emits a transient hidden -> visible transition either.
			contents.setBackgroundThrottling(false);
			return;
		}
		if (entry.eligible && entry.activeHolds > 0) {
			entry.backgroundLive = true;
			entry.needsWakePulse = false;
			contents.setBackgroundThrottling(false);
			this.poke(contents);
		} else {
			entry.backgroundLive = false;
			entry.needsWakePulse = true;
			// Never re-enable throttling while unpresented: that would flip Page
			// Visibility to hidden and fire visibilitychange on the page. The tab
			// keeps non-throttled visibility so later wake/lease changes cannot
			// emit a visibilitychange that makes sign-in pages reload.
			contents.setBackgroundThrottling(false);
		}
	}

	/**
	 * Updates whether `contents` may stay live in the background (agent-owned
	 * and not taken over). Dropping eligibility quiesces an unpresented view
	 * immediately; gaining eligibility stays quiesced until the next lease.
	 */
	setEligible(contents: BackgroundThrottleContents, eligible: boolean): void {
		const entry = this.entries.get(contents);
		if (!entry || entry.eligible === eligible) return;
		entry.eligible = eligible;
		if (!eligible) {
			if (!entry.presented) this.quiesce(contents, entry);
			else this.cancelPendingWork(entry);
		}
	}

	/** Removes tracking, pending timers, in-flight wakes and listeners on teardown. */
	forget(contents: BackgroundThrottleContents): void {
		const entry = this.entries.get(contents);
		if (!entry) return;
		this.entries.delete(contents);
		if (contents.id !== undefined && this.byId.get(contents.id) === contents) {
			this.byId.delete(contents.id);
		}
		this.cancelPendingWork(entry);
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

	private cancelPendingWork(entry: ThrottleTrackedEntry): void {
		if (entry.pokeTimer !== null) {
			clearTimeout(entry.pokeTimer);
			entry.pokeTimer = null;
		}
		if (entry.idleTimer !== null) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		entry.epoch += 1;
		if (entry.wakeInFlight !== null) {
			const inFlight = entry.wakeInFlight;
			entry.wakeInFlight = null;
			inFlight.cancel();
		}
	}

	private armIdleTimer(
		contents: BackgroundThrottleContents,
		entry: ThrottleTrackedEntry,
	): void {
		if (entry.idleTimer !== null) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		const myEpoch = entry.epoch;
		const timer = setTimeout(() => {
			entry.idleTimer = null;
			if (
				this.entries.get(contents) !== entry ||
				entry.epoch !== myEpoch ||
				entry.activeHolds > 0 ||
				entry.presented ||
				!entry.backgroundLive
			) {
				return;
			}
			this.quiesce(contents, entry);
		}, this.idleGraceMs);
		timer.unref?.();
		entry.idleTimer = timer;
	}

	private quiesce(
		contents: BackgroundThrottleContents,
		entry: ThrottleTrackedEntry,
	): void {
		this.cancelPendingWork(entry);
		entry.backgroundLive = false;
		if (!entry.presented) {
			entry.needsWakePulse = true;
			if (!contents.isDestroyed()) {
				// Drop focus emulation, but keep the view non-throttled: turning
				// throttling back on would flip document.visibilityState to hidden
				// and fire visibilitychange (Okta's hosted login reloads itself on
				// that transition and replays a one-time OAuth callback).
				this.onQuiesce?.(contents);
			}
		}
	}

	private canRunWakePulse(contents: BackgroundThrottleContents): boolean {
		return (
			!contents.isDestroyed() &&
			!this.isComposited?.(contents) &&
			typeof contents.beginFrameSubscription === "function" &&
			typeof contents.endFrameSubscription === "function" &&
			(contents.getURL?.() ?? "about:loaded") !== ""
		);
	}

	private wake(
		contents: BackgroundThrottleContents,
		entry: ThrottleTrackedEntry,
	): Promise<void> {
		if (entry.wakeInFlight) return entry.wakeInFlight.promise;
		const myEpoch = entry.epoch;
		let cancelled = false;
		let cancelPulse: (() => void) | null = null;
		let resolveWake: (() => void) | null = null;
		const promise = new Promise<void>((resolve) => {
			resolveWake = resolve;
		});
		const flight: WakeInFlight = {
			promise,
			cancel: () => {
				if (cancelled) return;
				cancelled = true;
				cancelPulse?.();
				cancelPulse = null;
				if (entry.wakeInFlight === flight) {
					entry.wakeInFlight = null;
				}
				resolveWake?.();
				resolveWake = null;
			},
		};
		entry.wakeInFlight = flight;

		const isStillValid = (): boolean =>
			!cancelled &&
			this.entries.get(contents) === entry &&
			entry.epoch === myEpoch &&
			!contents.isDestroyed() &&
			!entry.presented &&
			entry.eligible &&
			entry.backgroundLive;

		if (!contents.isDestroyed()) {
			contents.setBackgroundThrottling(false);
		}

		const run = async (): Promise<void> => {
			let focusArmed = true;
			if (this.onWake) {
				try {
					focusArmed = Boolean(await this.onWake(contents));
				} catch {
					focusArmed = false;
				}
			}
			if (!isStillValid()) return;
			if (
				entry.needsWakePulse &&
				focusArmed &&
				this.canRunWakePulse(contents)
			) {
				await this.runWakePulse(contents, entry, myEpoch, (stop) => {
					if (cancelled) stop();
					else cancelPulse = stop;
				});
				cancelPulse = null;
			}
		};

		void run().finally(() => {
			if (entry.wakeInFlight === flight) {
				entry.wakeInFlight = null;
			}
			resolveWake?.();
			resolveWake = null;
		});

		return promise;
	}

	private runWakePulse(
		contents: BackgroundThrottleContents,
		entry: ThrottleTrackedEntry,
		myEpoch: number,
		onCancelHandle: (stop: () => void) => void,
	): Promise<void> {
		return new Promise<void>((resolve) => {
			let started = false;
			let settled = false;
			let syncFrameArrived = false;
			let timer: ReturnType<typeof setTimeout> | null = null;

			const finish = (markPulsed: boolean): void => {
				if (settled) return;
				settled = true;
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
				// Never end a subscription owned by CompositeBridge.
				if (
					started &&
					!contents.isDestroyed() &&
					!this.isComposited?.(contents)
				) {
					try {
						contents.endFrameSubscription?.();
					} catch {
						// Best effort on a view tearing down mid-pulse.
					}
				}
				if (
					markPulsed &&
					this.entries.get(contents) === entry &&
					entry.epoch === myEpoch
				) {
					entry.needsWakePulse = false;
				}
				resolve();
			};

			onCancelHandle(() => finish(false));
			if (settled) return;

			const onFrame = (): void => {
				if (!started) {
					syncFrameArrived = true;
					return;
				}
				finish(true);
			};

			try {
				contents.beginFrameSubscription?.(true, onFrame);
				started = true;
			} catch {
				finish(false);
				return;
			}

			if (syncFrameArrived) {
				finish(true);
				return;
			}

			timer = setTimeout(() => {
				timer = null;
				finish(true);
			}, this.wakePulseTimeoutMs);
			timer.unref?.();
		});
	}
}
