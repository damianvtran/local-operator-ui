import type { MenuItemConstructorOptions, PopupOptions } from "electron";

/**
 * `clipboard`, which the browser host's `copy` action writes through.
 *
 * WHY IT IS MODELLED AS A REAL STORE rather than a no-op: `copy` reads its own
 * write back to answer `verified`, so a stub that forgot the value would make
 * every test of the receipt assert a permanent false. The store is in memory and
 * per process; `failWrite` lets a test drive the OS-refused path, which is the
 * one branch the host cannot otherwise reach without a locked clipboard.
 *
 * It records what was written so a test can assert the BYTES landed, and it never
 * prints them — the same rule the shipped action follows.
 */
type StubClipboardDataValue = string | Blob | { title: string; url: string };

/** Read a getType value whether it is a Blob (Electron 45) or a raw string. */
export async function clipboardValueToText(value: unknown): Promise<string> {
	if (typeof value === "string") return value;
	if (value && typeof (value as Blob).text === "function") {
		return (value as Blob).text();
	}
	return "";
}

/** Minimal stand-in for Electron 45's `ClipboardItem` class, which `paste`
 * snapshots and writes through the promise-only async clipboard. Mirrors real
 * Electron 45 `getType`, which resolves string MIME payloads as `Blob` objects
 * rather than strings. */
export class ClipboardItem {
	readonly types: string[];
	readonly #items: Record<string, StubClipboardDataValue>;
	constructor(items: Record<string, StubClipboardDataValue>) {
		this.#items = {};
		for (const [mime, value] of Object.entries(items)) {
			this.#items[mime] =
				typeof value === "string" ? new Blob([value], { type: mime }) : value;
		}
		this.types = Object.keys(items);
	}
	async getType(type: string): Promise<StubClipboardDataValue> {
		if (!this.types.includes(type)) {
			throw new Error(`type ${type} is not in this ClipboardItem`);
		}
		return this.#items[type];
	}
}

const plainClipboardItem = (text: string) =>
	new ClipboardItem({ "text/plain": String(text) });

export const clipboard = {
	text: "",
	failWrite: null as string | null,
	items: [] as ClipboardItem[],
	/** Tracks `text` when a test assigns `clipboard.text = ...` directly, so
	 * `read()` and `readText()` see the same bytes either way. */
	syncedText: "",
	/** Async like the real one: Electron 45 made the clipboard promise-only. */
	async writeText(value: string): Promise<void> {
		if (clipboard.failWrite) {
			throw new Error(clipboard.failWrite);
		}
		clipboard.text = String(value);
		clipboard.syncedText = clipboard.text;
		clipboard.items = [plainClipboardItem(clipboard.text)];
	},
	async readText(): Promise<string> {
		if (clipboard.text !== clipboard.syncedText) {
			clipboard.items = clipboard.text
				? [plainClipboardItem(clipboard.text)]
				: [];
			clipboard.syncedText = clipboard.text;
		}
		return clipboard.text;
	},
	async read(): Promise<ClipboardItem[]> {
		await clipboard.readText();
		return [...clipboard.items];
	},
	async write(items: ClipboardItem[]): Promise<void> {
		if (clipboard.failWrite) {
			throw new Error(clipboard.failWrite);
		}
		clipboard.items = [...items];
		const first = items[0];
		const plain = first?.types.includes("text/plain")
			? await clipboardValueToText(await first.getType("text/plain"))
			: "";
		clipboard.text = plain;
		clipboard.syncedText = plain;
	},
	clear(): void {
		clipboard.text = "";
		clipboard.syncedText = "";
		clipboard.items = [];
	},
};

/**
 * `session`, which `profile.ts` imports as a value for `fromPartition`.
 *
 * The stub has no browsing profile and cannot make one: `installBrowserSessionHandlers`
 * takes the Session as an argument, which is exactly how the permission rules are
 * driven here (a fake session records the handlers it was given). The one entry
 * point that would ask Electron for the real session refuses rather than
 * pretending a jar exists.
 */
export const session = {
	fromPartition(): never {
		throw new Error(
			"the electron stub has no browsing session: pass a fake Session",
		);
	},
};

/**
 * A stand-in for Electron's `electron` module, for the desktop suite's
 * in-memory bundles.
 *
 * WHY IT EXISTS. A few browser modules import Electron as a VALUE rather than
 * through a type-only import, and each is a deliberate narrow exception:
 * `consent-notifier.ts` (`Notification`), `profile.ts` (`session.fromPartition`,
 * the one correct source of the browsing jar) and `actions/page.ts` (`clipboard`,
 * because `copy` must write from MAIN and never from a page). Everything else
 * reaches Electron through a type-only import, which is what let the desktop
 * suite's bundles go without a fixture ("no fixture is needed"). The unaliased
 * import resolves, in plain Node, to the electron package's own `index.js`, which
 * calls `getElectronPath()` at module scope and throws when the binary's
 * `path.txt` is not where it expects it. So a test that wants to exercise the
 * banner rule at all — and the rule is "one banner per count change", which the
 * live app can only ever show a human, and a headless run never shows anybody —
 * has to substitute the module.
 *
 * WHAT IT IS NOT: it is not a fake of Electron. It models the three members the
 * notifier reads (`isSupported`, and a constructed notification's `show` and its
 * `on`/`once` settle listeners), the one member the browser IPC module needs to
 * be registrable (`ipcMain.handle`), and the native menu the tab actions channel
 * builds and pops (`Menu`), records what was raised, and does nothing else.
 * `scripts/*-fixture` files of the same shape are used by the other suites that
 * need one part of an external package.
 *
 * WHY `ipcMain` IS HERE (added with the conversation-attribution change): the
 * `browser-new-tab` argument is validated AT THE BOUNDARY, and a boundary that
 * is only tested through the function behind it is not tested at all. Registering
 * the real handlers against this registry lets a test invoke a channel the way the
 * renderer's `ipcRenderer.invoke` does — through the same `authorize` gate, the
 * same sender checks and the same validators the app runs.
 */

/**
 * `ipcMain`, as far as this repo's main process uses it: `handle`, with the
 * handlers reachable so a test can invoke one.
 *
 * The stored handler is what the channel's REAL registration passed, so a test
 * that invokes `browser-new-tab` exercises the shipped authorize gate and the
 * shipped validator rather than a copy of them.
 */
export const ipcMain = {
	handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),

	/**
	 * The listener side, which is a different mechanism from `handle` and is what the
	 * capture view's handshake rides: `waitForCapture` waits on `ipcMain.on` for a
	 * page's answer and unsubscribes with `removeListener`. Modelled here so a test can
	 * ANSWER a handshake — or deliberately not answer one — against the shipped wait
	 * rather than a re-implementation of it.
	 */
	listeners: new Map<
		string,
		Set<(event: unknown, ...args: unknown[]) => unknown>
	>(),

	on(
		channel: string,
		listener: (event: unknown, ...args: unknown[]) => unknown,
	) {
		const set = ipcMain.listeners.get(channel) ?? new Set();
		set.add(listener);
		ipcMain.listeners.set(channel, set);
	},

	removeListener(
		channel: string,
		listener: (event: unknown, ...args: unknown[]) => unknown,
	): void {
		ipcMain.listeners.get(channel)?.delete(listener);
	},

	/** Deliver a page's answer, the way `ipcRenderer.send` does. */
	emit(channel: string, event: unknown, ...args: unknown[]): void {
		for (const listener of [...(ipcMain.listeners.get(channel) ?? [])]) {
			listener(event, ...args);
		}
	},

	handle(
		channel: string,
		handler: (event: unknown, ...args: unknown[]) => unknown,
	): void {
		ipcMain.handlers.set(channel, handler);
	},

	/**
	 * The unregistration side. A namespace that can be registered twice in one
	 * process (the console's host can be stopped and restarted, and the evidence rig
	 * does exactly that) has to be able to remove its handlers, and a stub without
	 * this made that half of the shipped code untestable — which is how
	 * `unregisterConsoleIpc` came to be called by nothing in the suite.
	 */
	removeHandler(channel: string): void {
		ipcMain.handlers.delete(channel);
	},

	/** Between registrations, so one test's handlers do not answer another's. */
	reset(): void {
		ipcMain.handlers.clear();
		ipcMain.listeners.clear();
	},
};

/**
 * `Menu`, as far as the tab actions menu needs it: `buildFromTemplate`, and the
 * `popup` a built menu is shown with.
 *
 * WHY IT IS HERE. The tab actions menu is a NATIVE menu built in main
 * (`src/main/browser/ipc.ts`), so that module imports `Menu` as a VALUE — the
 * bundle carries every member a module imports, not only the ones a test
 * reaches. Modelled are the two calls the shipped code makes: the static
 * constructor, and `popup`, whose `callback` is the DISMISSAL settlement the
 * channel answers `null` with. The template is kept as built so a test can fire
 * an item's own `click` — the handler the shipped builder attached — rather than
 * a copy of its rule.
 *
 * WHAT IT IS NOT: no menu is displayed and no item is chosen for you. `popup`
 * only records, and `closePopup` runs the recorded callback exactly once, the
 * way closing a real menu does — leaving a built menu dismissable is what keeps
 * the click-then-close pair driveable through the channel's own settlement guard
 * (LOH-13).
 */
export class Menu {
	/** Every menu built, in order, so a test can reach the one under assertion. */
	static readonly built: Menu[] = [];

	static buildFromTemplate(
		template: readonly MenuItemConstructorOptions[],
	): Menu {
		return new Menu(template);
	}

	/** Between cases, like the other recorders here. */
	static reset(): void {
		Menu.built.length = 0;
	}

	/** What was popped, so a test can assert the anchor and the owner window. */
	popupOptions: PopupOptions | null = null;

	constructor(readonly template: readonly MenuItemConstructorOptions[]) {
		Menu.built.push(this);
	}

	popup(options: PopupOptions = {}): void {
		this.popupOptions = options;
	}

	/**
	 * The dismissal path. One-shot: a real menu closes once, so a second call has
	 * no callback left to run.
	 */
	closePopup(): void {
		const callback = this.popupOptions?.callback;
		this.popupOptions = null;
		callback?.();
	}
}

export class Notification {
	/** What was raised, most recent last, so a test can assert the copy and the
	 * COUNT rather than only that something happened. */
	static raised: Array<{ title: string; body: string; silent: boolean }> = [];

	/** Flipped by tests that need the platform answer to be "no". */
	static supported = true;

	static isSupported(): boolean {
		return Notification.supported;
	}

	static reset(): void {
		Notification.raised = [];
		Notification.supported = true;
	}

	readonly options: { title: string; body: string; silent: boolean };

	/** The settle listeners, by event. See `once` for why they are one-shot. */
	#listeners = new Map<string, Array<() => void>>();

	constructor(options: { title: string; body: string; silent: boolean }) {
		this.options = options;
	}

	on(event: "click", listener: () => void): void {
		this.#listen(event, listener);
	}

	/**
	 * The notification lifetime's registration surface: `retain` attaches the
	 * click, and `close`/`failed`, with `once` (see
	 * `src/main/notification-lifetime.ts` — an unheld banner's click emits nothing
	 * once V8 collects the wrapper, electron/electron#16922). Modelled rather than
	 * stubbed away so a test can fire the settle events the real EventEmitter fires.
	 */
	once(event: "click" | "close" | "failed", listener: () => void): void {
		this.#listen(event, listener);
	}

	/** Fire a settle event the way the real EventEmitter fires a one-shot. */
	emit(event: "click" | "close" | "failed"): void {
		const listeners = this.#listeners.get(event) ?? [];
		this.#listeners.delete(event);
		for (const listener of listeners) listener();
	}

	#listen(event: string, listener: () => void): void {
		const listeners = this.#listeners.get(event) ?? [];
		listeners.push(listener);
		this.#listeners.set(event, listeners);
	}

	show(): void {
		Notification.raised.push(this.options);
	}

	/** What a real click on the banner does. */
	click(): void {
		this.emit("click");
	}
}

/**
 * `app`, as far as this repo's main process uses it in a bundled test.
 *
 * Added with the WebAuthn work: `src/main/webauthn.ts` imports `app` as a VALUE,
 * because the platform authenticator is configured once per process through
 * `app.configureWebAuthn`. The two members modelled are the two that module
 * reads — `isPackaged` (the gate's "unpackaged" arm) and the configuration call
 * itself, recorded so a test can assert WHAT was configured and, just as
 * importantly, that nothing was configured when the gate said no.
 *
 * `configureWebAuthn` is deliberately silent and non-throwing, which is what the
 * real call does when the entitlement is missing (measured; see the module's
 * header): a stub that threw would make the gate look load-bearing for a reason
 * the platform does not provide.
 */
export const app = {
	/** Flipped by tests: the gate's first check after the platform. */
	isPackaged: false,
	/** What was configured, most recent last. */
	webauthnConfigured: [] as Array<{
		touchID: { keychainAccessGroup: string; promptReason: string };
	}>,
	configureWebAuthn(options: {
		touchID: { keychainAccessGroup: string; promptReason: string };
	}): void {
		app.webauthnConfigured.push(options);
	},
	reset(): void {
		app.isPackaged = false;
		app.webauthnConfigured = [];
	},
};

/**
 * `contextBridge` and `ipcRenderer`, as far as `src/preload/index.ts` needs them
 * to LOAD.
 *
 * WHY THEY ARE HERE. The preload is where every inbound IPC payload is validated
 * — including the passkey chooser's, which is parsed by `parseWebauthnRequest` —
 * and a validator tested through a copy of itself is not tested. Importing the
 * real module is what makes the test bind the shipped parser, and the module
 * calls `contextBridge.exposeInMainWorld` at its own module scope, so the stub
 * has to answer that call. `ipcRenderer` is present for the same reason: the
 * module reads it at import time, and the channels that USE it are driven
 * elsewhere (through `ipcMain`'s handler registry, as the renderer's `invoke`
 * would).
 *
 * WHAT THEY ARE NOT: neither is a fake of Electron's bridge. `exposeInMainWorld`
 * records nothing and returns nothing — the exposed object is reachable in a real
 * renderer and is not simulated here — and `ipcRenderer.invoke` deliberately
 * REJECTS, so a test that reaches for the real transport by accident fails loudly
 * instead of silently talking to a stub.
 */
export const contextBridge = {
	exposeInMainWorld(): void {
		// Nothing to model: the exposure is a wiring step, and the wiring is
		// covered by the desktop-transport contract tests that boot the preload.
	},
};

export const ipcRenderer = {
	on(): void {},
	removeListener(): void {},
	async invoke(channel: string): Promise<never> {
		throw new Error(
			`the electron stub has no transport: ${channel} was invoked directly`,
		);
	},
};

/**
 * `webFrame`, which `@electron-toolkit/preload` imports at its module scope.
 *
 * Present so the preload MODULE loads. Nothing in this repo's own code calls a
 * member of it, and the suite never reaches a zoom or routing call, so an empty
 * object is the honest model rather than a set of methods that pretend to work.
 */
export const webFrame = {};

/**
 * `BrowserWindow`, which the console's capture view CONSTRUCTS (design 13.3).
 *
 * It is the one Electron class in this suite that is instantiated rather than
 * merely called, and the console host builds one lazily — so a bundle that
 * includes `console/capture.ts` needs the class to exist even when no capture is
 * ever taken. Every member here is one the capture view actually reads, and
 * nothing else is modelled: `loadURL` resolves immediately, `capturePage` returns
 * a blank image (which the view's own non-blank assert is what rejects), and the
 * lifecycle members are honest no-ops, because the point of this stub is that the
 * MODULE loads and the RULES around it can be driven.
 */
export class BrowserWindow {
	/**
	 * Every window this stub made, in order. The capture view builds its own window and
	 * keeps it private, so this is how a test reaches the one under assertion — and
	 * counting them is how it tells a RE-MEASURED window from a replaced one.
	 */
	static readonly instances: BrowserWindow[] = [];
	private destroyed = false;
	/** Every `setContentSize` the shipped code asked for, in order: the grid-to-pixels
	 * arithmetic is what tells a measured window from one sized by the 8/16 defaults. */
	readonly contentSizes: Array<{ width: number; height: number }> = [];
	readonly webContents = {
		capturePage: async () => ({
			toPNG: () => Buffer.alloc(0),
			toBitmap: () => Buffer.alloc(0),
		}),
		/** Every channel this window's page was sent, so a test can answer the one it
		 * is waiting for and assert the feed's shape. */
		sent: [] as Array<{ channel: string; payload: unknown }>,
		send(channel: string, payload?: unknown): void {
			this.sent.push({ channel, payload });
		},
		on(): void {},
		removeListener(): void {},
	};
	constructor(readonly options: Record<string, unknown> = {}) {
		BrowserWindow.instances.push(this);
	}
	async loadURL(): Promise<void> {}
	setContentSize(width: number, height: number): void {
		this.contentSizes.push({ width, height });
	}
	isDestroyed(): boolean {
		return this.destroyed;
	}
	destroy(): void {
		this.destroyed = true;
	}
}
