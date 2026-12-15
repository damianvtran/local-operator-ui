/**
 * ExtensionManager: Chrome Web Store extensions for the embedded browser
 * (design extension-manager-design.md §4.1). Replaces the single-vendor
 * 1Password controller; that controller already WAS an extension manager
 * specialised to one id, so this generalizes it rather than adding a second
 * install stack beside it.
 *
 * Trust model, in order:
 * 1. Packages come only from the fixed store download URL for a regex-checked
 *    id, and must carry a valid developer proof bound to that id AND the Chrome
 *    Web Store publisher proof (crx.ts). No unpacked, sideloaded or CRX2 loads.
 * 2. Consent is a native dialog built from the VERIFIED manifest; the state
 *    entry it writes is the only consent. A cached CRX is never consent.
 * 3. The signed CRX is the trust root: every load (install, enable, startup)
 *    re-verifies it and extracts a fresh private tree; an edited extraction has
 *    no effect, a flipped CRX byte surfaces as `error: "verify"`.
 * 4. Updates are strictly newer 4-part versions only, re-verified the same way;
 *    one that asks for more access waits (`needs-reconsent`) with the old
 *    version still loaded — Chrome's own behaviour.
 * 5. Agents cannot drive any of this: management is desktop-renderer IPC only,
 *    installs come only from a user-owned presented focused tab, and every
 *    consent is a native dialog CDP cannot click (design §4.4).
 *
 * Why not electron-chrome-web-store's main-process half: no signature
 * verification, prefix origin check, unvalidated uninstall path (`..` deletes
 * userData), 3-part version compare, trust-on-disk loader (design §1).
 *
 * Bytecode build constraint (electron.vite.config.ts): no arrow functions in
 * class property initialisers; assign them in the constructor instead.
 */
import { readFile, rm } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { BrowserWindow, type Session, type WebContents } from "electron";
import {
	EXTENSION_STARTUP_DEADLINE_MS,
	type ExtensionError,
	type ExtensionInstallProgress,
	type ExtensionStatus,
	type ExtensionSummary,
	type ExtensionUpdateReport,
	NATIVE_HOST_NAME,
	isExtensionId,
	storeListingUrl,
} from "../../../shared/browser-extensions";
import type { WindowShow } from "../../window-mode";
import { presentPopupWindow } from "../../window-raise";
import {
	type AdapterBinding,
	type NativeHostRequest,
	dispatchActionClick,
	dispatchInstalled,
	extensionIdOfUrl,
	extensionsAdapter,
	isExtensionPageOf,
	runtimePopupUrl,
} from "./adapter";
import { ONEPASSWORD_EXTENSION_ID } from "./crx";
import type { NativeHostAnswer, NativeHostPrompt } from "./dialogs";
import {
	type ExtensionManifest,
	type PreparedExtension,
	UnsupportedManifestError,
	crxPath,
	downloadStoreCrx,
	ensurePrivateDirectory,
	persistStoreCrx,
	prepareExtension,
	removeStaleExtractions,
} from "./install";
import {
	type ExtensionAccess,
	accessGrew,
	accessOf,
	isStrictUpgrade,
} from "./policy";
import {
	type ExtensionsState,
	type InstalledExtension,
	type NativeHostGrant,
	readExtensionsState,
	writeExtensionsState,
} from "./state";

export interface InstallPrompt {
	id: string;
	name: string;
	version: string;
	access: ExtensionAccess;
	/** "update": an already-installed extension's newer version asks for more. */
	kind: "install" | "enable" | "update";
}

export interface ExtensionHooks {
	window: BrowserWindow;
	show: WindowShow;
	backgroundThrottling: boolean;
	/** `<userData>/browser-extensions`. */
	root: string;
	changed: () => void;
	/** A USER tab for `url` (http(s), about:blank, or a page of an ACTIVE
	 * extension — main's hook re-checks the scheme and `isActive`). */
	createTab: (url: string, active: boolean) => Promise<WebContents>;
	selectTab: (contents: WebContents) => void;
	activeTab: () => WebContents | null;
	removeTab: (contents: WebContents) => void;
	/** Main's native-focus + presented USER-tab fact, not a worker-supplied flag. */
	mayPresentExtensionPopup: () => boolean;
	/** Native dialogs. Implementations answer false when the app window is not
	 * focused, so a probe/agent cannot summon or satisfy them. */
	confirmInstall: (prompt: InstallPrompt) => Promise<boolean>;
	confirmRemove: (name: string) => Promise<boolean>;
	/** First use of a desktop app (native messaging host) by an extension.
	 * "unavailable" when the app may not show UI right now. */
	confirmNativeHost: (prompt: NativeHostPrompt) => Promise<NativeHostAnswer>;
	/** Optional internal measurement: durations/categories only. */
	workerStartupMeasured?: (result: {
		elapsedMs: number;
		outcome: "ready" | "error";
	}) => void;
}

/** Chrome's webstorePrivate.Result values the store page understands. */
export type StoreInstallResult =
	| "success"
	| "user_cancelled"
	| "already_installed"
	| "install_in_progress"
	| "install_error"
	| "manifest_error"
	| "invalid_id"
	| "blocked_by_policy";

interface Runtime {
	status: ExtensionStatus;
	error: ExtensionError;
	prepared: PreparedExtension | null;
	popupPath: string | null;
	optionsPath: string | null;
	operation: AbortController;
	pending: Promise<unknown> | null;
	/** Extension-page WINDOW requests refused while the app was unfocused,
	 * presented on the user's next explicit open of this extension (U1). */
	deferred: string[];
}

/** Bound on queued window requests per extension (U1). Not a measured
 * distribution: a queue exists to keep a one-shot onboarding page from being
 * lost, and 1Password issues exactly one (its install-time welcome page,
 * `background.js` onInstalled). Three keeps the newest few and drops the oldest,
 * so an extension cannot grow main's memory by spamming requests. */
const MAX_DEFERRED_PAGES = 3;
/** R2-2: how long after the user's own act (install settled, toolbar Open)
 * the extension's first tab may still come to the foreground. Long enough
 * for a busy worker to answer onInstalled/onClicked with tabs.create, short
 * enough that a tab opened later is clearly not a response to that act. */
const FOREGROUND_ARM_MS = 30_000;
/** How long `deliverInstallEvent` waits for the worker's top-level
 * `runtime.onInstalled.addListener` to reach main (an IPC hop that can trail
 * the worker's `running` status under load). Bounded: a worker that never
 * listens is simply not told. */
const INSTALL_LISTENER_WAIT_MS = 15_000;
const INSTALL_LISTENER_POLL_MS = 100;

function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const cancel = () => reject(new Error("Extension operation cancelled"));
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) cancel();
		operation
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", cancel));
	});
}

/** Icons are inlined as data URLs (no new protocol handler) and bounded: a
 * larger file is simply not shown. 64 KiB is far above a 128px PNG icon. */
const MAX_ICON_BYTES = 64 * 1024;
const ICON_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

async function iconOf(prepared: PreparedExtension): Promise<string | null> {
	const icons = prepared.manifest.icons;
	if (!icons || typeof icons !== "object") return null;
	const sizes = Object.entries(icons as Record<string, unknown>)
		.filter(([size, path]) => /^\d+$/.test(size) && typeof path === "string")
		.sort(([a], [b]) => Number(a) - Number(b));
	const chosen =
		sizes.filter(([size]) => Number(size) <= 128).pop() ?? sizes[0];
	if (!chosen) return null;
	const path = resolve(
		prepared.directory,
		String(chosen[1]).replace(/^\//, ""),
	);
	const rel = relative(prepared.directory, path);
	const type = ICON_TYPES[extname(path).toLowerCase()];
	if (!type || !rel || rel.startsWith("..")) return null;
	try {
		const bytes = await readFile(path);
		return bytes.length > MAX_ICON_BYTES
			? null
			: `data:${type};base64,${bytes.toString("base64")}`;
	} catch {
		return null;
	}
}

/** A manifest-relative page as an absolute URL INSIDE that extension, or null
 * (a manifest pointing elsewhere is ignored rather than opened). */
function extensionPage(id: string, page: unknown): string | null {
	if (typeof page !== "string" || !page) return null;
	try {
		const url = new URL(page, `chrome-extension://${id}/`);
		return isExtensionPageOf(url.href, id) ? url.href : null;
	} catch {
		return null;
	}
}

function optionsPageOf(id: string, manifest: ExtensionManifest): string | null {
	return (
		extensionPage(id, manifest.options_ui?.page) ??
		extensionPage(id, manifest.options_page)
	);
}

/**
 * Q1: Remove must also delete Chromium's extension value store. Electron's
 * `removeExtension` is an UNLOAD, not Chrome's uninstall, and
 * `clearStorageData({origin})` does not cover `chrome.storage.local/sync`, which
 * live in leveldb directories named by id under the session's storage path. A
 * password manager keeps its account/session there, so leaving them made a
 * reinstall resurrect the old data (QA round 1 repro).
 *
 * `id` is regex-checked again here (no caller-supplied path segment can reach
 * `join`), and the target must resolve directly under its parent directory.
 * A null storagePath (in-memory session) has nothing on disk to remove.
 */
export const EXTENSION_SETTINGS_DIRECTORIES = [
	"Local Extension Settings",
	"Sync Extension Settings",
] as const;

export async function removeExtensionSettings(
	storagePath: string | null | undefined,
	id: string,
): Promise<void> {
	if (!storagePath || !isExtensionId(id)) return;
	for (const name of EXTENSION_SETTINGS_DIRECTORIES) {
		const parent = resolve(storagePath, name);
		const target = resolve(parent, id);
		if (relative(parent, target) !== id) continue;
		await rm(target, { recursive: true, force: true }).catch(() => {});
	}
}

export class ExtensionManager {
	private state: ExtensionsState = { version: 1, extensions: {} };
	private runtimes = new Map<string, Runtime>();
	private windows = new Map<string, BrowserWindow>();
	private disposed = false;
	private lifetime = new AbortController();
	private updating: Promise<ExtensionUpdateReport> | null = null;
	/** Installs between the store click and the consent dialog (U5). */
	private installing = new Map<string, ExtensionInstallProgress["phase"]>();
	/** Ids whose next extension tab follows the user's OWN act — a consented
	 * install (the onboarding page 1Password opens from onInstalled) or the
	 * user's "Open" with no popup (onClicked). The FIRST tab the extension then
	 * asks for is selected; every other stays background. Value = expiry
	 * (ms epoch): R2-2, an extension that opens no tab must not get a
	 * selected tab hours later, so the arm lapses FOREGROUND_ARM_MS after the
	 * act settles and is dropped on unload. */
	private foregroundArmed = new Map<string, number>();
	/** Native-host refusals, `${id}\n${host}` -> the host as the dialog showed
	 * it. Session-only, so a refused host does not re-prompt on every
	 * reconnect attempt (1Password retries on a timer). A "Don't allow" and a
	 * Revoke both land here; the details page lists them as "Not allowed"
	 * with "Ask again", which only deletes the entry: the next connection
	 * attempt still has to pass the native consent sheet, so no page, agent
	 * or renderer can grant through it. */
	private nativeDenied = new Map<string, NativeHostGrant>();
	/** One open consent question per (extension, host): concurrent connects
	 * (worker + popup, or a retry loop) share it instead of stacking dialogs. */
	private nativeAsking = new Map<string, Promise<boolean>>();
	private readonly binding: AdapterBinding;
	constructor(
		private session: Session,
		private hooks: ExtensionHooks,
		binding?: AdapterBinding,
	) {
		this.binding = binding ?? extensionsAdapter(session);
		this.binding.hooks = hooks;
		this.binding.openExtension = (url, large) =>
			this.openPage(url, false, large);
		this.binding.openExtensionTab = (url) => this.openExtensionTab(url);
		this.binding.isActiveExtension = (id) => this.isActive(id);
		this.binding.authorizeNativeHost = (request) =>
			this.authorizeNativeHost(request);
		this.binding.mayActivateTab = () =>
			[...this.windows.values()].some(
				(window) => !window.isDestroyed() && window.isFocused(),
			);
		this.workerRunning = this.workerRunning.bind(this);
		this.session.serviceWorkers?.on?.(
			"running-status-changed",
			this.workerRunning,
		);
	}

	/** QA Q3: a worker that missed the startup deadline (heavy host load) and
	 * reaches `running` later makes the extension ready after all, without the
	 * user doing anything. Engine event, not a timer. */
	private workerRunning(details: {
		versionId: number;
		runningStatus: string;
	}): void {
		if (this.disposed || details.runningStatus !== "running") return;
		let scope: string;
		try {
			scope = this.session.serviceWorkers.getInfoFromVersionID(
				details.versionId,
			).scope;
		} catch {
			return;
		}
		const id = extensionIdOfUrl(scope);
		const runtime = id ? this.runtimes.get(id) : undefined;
		if (
			id &&
			runtime?.prepared &&
			!runtime.pending &&
			runtime.status === "error" &&
			runtime.error === "worker" &&
			this.state.extensions[id]?.enabled
		) {
			this.set(id, "enabled");
			void this.deliverInstallEvent(id, this.lifetime.signal);
		}
	}

	/** Arm `id`'s next extension tab to come to the foreground: `ttl` ms from
	 * now, or until further notice (null) while the act is still in progress. */
	private armForeground(id: string, ttl: number | null): void {
		this.foregroundArmed.set(
			id,
			ttl === null ? Number.POSITIVE_INFINITY : Date.now() + ttl,
		);
		if (ttl === null) return;
		// Dropped once lapsed so the map does not keep stale ids.
		const timer = setTimeout(() => {
			if ((this.foregroundArmed.get(id) ?? 0) <= Date.now())
				this.foregroundArmed.delete(id);
		}, ttl + 1);
		timer.unref?.();
	}

	/**
	 * Deliver the `runtime.onInstalled` a consented install/update owes the
	 * extension (U1b; see `InstalledExtension.installEvent`). The router only
	 * reaches listeners already registered, so this waits — bounded, by polling
	 * the router's listener table, which has no event to subscribe to — for the
	 * worker's listener. Cleared and saved only after it was sent.
	 */
	private async deliverInstallEvent(
		id: string,
		signal: AbortSignal,
	): Promise<void> {
		const entry = this.state.extensions[id];
		const event = entry?.installEvent;
		if (!entry || !event) return;
		const deadline = Date.now() + INSTALL_LISTENER_WAIT_MS;
		for (;;) {
			if (signal.aborted || this.disposed || !this.isActive(id)) return;
			if (this.state.extensions[id]?.installEvent !== event) return;
			if (dispatchInstalled(this.binding, id, event)) break;
			if (Date.now() >= deadline) break;
			await new Promise((resolve) =>
				setTimeout(resolve, INSTALL_LISTENER_POLL_MS),
			);
		}
		// Sent, or the extension never listened: either way it is owed no more.
		entry.installEvent = undefined;
		try {
			this.save();
		} catch {
			/* Re-delivered on the next load at worst. */
		}
	}

	// ---- queries ---------------------------------------------------------

	/** Loaded and enabled (a worker error still counts: it is loaded). */
	isActive(id: string): boolean {
		const entry = this.state.extensions[id];
		const runtime = this.runtimes.get(id);
		return (
			!this.disposed &&
			!!entry?.enabled &&
			!!runtime?.prepared &&
			(runtime.status === "enabled" ||
				runtime.status === "needs-reconsent" ||
				(runtime.status === "error" && runtime.error === "worker"))
		);
	}

	list(): ExtensionSummary[] {
		return Object.entries(this.state.extensions)
			.map(([id, entry]) => this.summary(id, entry))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Installs still downloading/verifying (U5), for progress + Cancel. */
	installs(): ExtensionInstallProgress[] {
		return [...this.installing].map(([id, phase]) => ({ id, phase }));
	}

	private setInstalling(
		id: string,
		phase: ExtensionInstallProgress["phase"] | null,
	): void {
		if (phase) this.installing.set(id, phase);
		else this.installing.delete(id);
		if (!this.disposed) this.hooks.changed();
	}

	/** For the store page's install button state only (design §3C): id,
	 * enabled and version — nothing that enumerates more than it must. */
	storeStatus(id: string): "enabled" | "disabled" | "installable" {
		const entry = this.state.extensions[id];
		return !entry ? "installable" : entry.enabled ? "enabled" : "disabled";
	}

	storeList(): { id: string; enabled: boolean; version: string }[] {
		return Object.entries(this.state.extensions).map(([id, entry]) => ({
			id,
			enabled: entry.enabled,
			version: entry.version,
		}));
	}

	private summary(id: string, entry: InstalledExtension): ExtensionSummary {
		const runtime = this.runtimes.get(id);
		const access = entry.consented ?? {
			allSites: true,
			hosts: [],
			permissions: [],
		};
		const status: ExtensionStatus =
			runtime?.status ?? (entry.enabled ? "loading" : "disabled");
		return {
			id,
			name: entry.name,
			version: entry.version,
			status:
				status === "enabled" && entry.pendingVersion
					? "needs-reconsent"
					: status,
			error: runtime?.error ?? null,
			hasPopup: !!runtime?.popupPath && this.isActive(id),
			hasOptions: !!runtime?.optionsPath && this.isActive(id),
			iconDataUrl: entry.icon,
			allSites: access.allSites,
			hosts: access.hosts,
			permissions: access.permissions,
			pendingVersion: entry.pendingVersion ?? null,
			description: entry.description ?? "",
			hasHomepage: !!entry.homepage,
			waitingPages: runtime?.deferred.length ?? 0,
			nativeHosts: (entry.nativeHosts ?? []).map((grant) => ({ ...grant })),
			refusedHosts: this.refusedHosts(id),
		};
	}

	private runtime(id: string): Runtime {
		let runtime = this.runtimes.get(id);
		if (!runtime) {
			runtime = {
				status: "disabled",
				error: null,
				prepared: null,
				popupPath: null,
				optionsPath: null,
				operation: new AbortController(),
				pending: null,
				deferred: [],
			};
			this.runtimes.set(id, runtime);
		}
		return runtime;
	}

	private set(
		id: string,
		status: ExtensionStatus,
		error: ExtensionError = null,
	): void {
		const runtime = this.runtime(id);
		runtime.status = status;
		runtime.error = error;
		if (!this.disposed) this.hooks.changed();
	}

	private save(): void {
		writeExtensionsState(this.hooks.root, this.state);
	}

	/** Per-id single flight: a second op on a busy id is refused (null), not
	 * queued, so a double click can never interleave two loads of one id. */
	private exclusive<T>(
		id: string,
		task: (signal: AbortSignal) => Promise<T>,
	): Promise<T | null> {
		const runtime = this.runtime(id);
		if (this.disposed || runtime.pending) return Promise.resolve(null);
		runtime.operation = new AbortController();
		const signal = AbortSignal.any([
			this.lifetime.signal,
			runtime.operation.signal,
		]);
		const pending = task(signal).finally(() => {
			if (runtime.pending === pending) runtime.pending = null;
		});
		runtime.pending = pending;
		return pending;
	}

	cancel(id: string): void {
		this.runtimes.get(id)?.operation.abort();
	}

	// ---- startup -----------------------------------------------------------

	/** Load every enabled extension from its re-verified CRX. Concurrent per
	 * id (review R1-3): each activation filters worker events by its own scope,
	 * so one slow worker no longer delays the others, and the host does not
	 * await this at all (index.ts) — browser startup never waits on a worker. */
	async restore(): Promise<void> {
		if (this.disposed) return;
		await ensurePrivateDirectory(this.hooks.root);
		this.state = readExtensionsState(this.hooks.root);
		await this.migrateSingleVendorLayout();
		const loads: Promise<unknown>[] = [];
		for (const [id, entry] of Object.entries(this.state.extensions)) {
			if (this.disposed) return;
			if (!entry.enabled) {
				this.set(id, "disabled");
				continue;
			}
			loads.push(this.restoreOne(id, entry));
		}
		await Promise.all(loads);
	}

	private restoreOne(id: string, entry: InstalledExtension): Promise<unknown> {
		return this.exclusive(id, async (signal) => {
			try {
				await removeStaleExtractions(this.hooks.root, id);
				const crx = await readFile(crxPath(this.hooks.root, id));
				const prepared = await prepareExtension(this.hooks.root, id, crx).catch(
					() => null,
				);
				if (!prepared) return this.set(id, "error", "verify");
				this.recordDetails(entry, prepared);
				await this.activate(id, prepared, signal);
				// A migrated single-vendor entry's consent was that dialog's
				// all-sites text; pin it to the verified manifest it now runs.
				if (entry.consented === null && this.runtime(id).prepared) {
					entry.consented = accessOf(prepared.manifest);
					this.save();
					if (id === ONEPASSWORD_EXTENSION_ID)
						await rm(join(this.hooks.root, "1password"), {
							recursive: true,
							force: true,
						});
				}
			} catch {
				this.set(id, "error", "startup");
			}
		});
	}

	/** U7: the user's Retry on a "not ready"/"not working" enabled extension —
	 * the same re-verified load restore performs, nothing more. */
	async retry(id: string): Promise<boolean> {
		const entry = this.state.extensions[id];
		if (!entry?.enabled) return false;
		await this.restoreOne(id, entry);
		return this.runtimes.get(id)?.status === "enabled";
	}

	/** One-shot, idempotent migration of `browser-extensions/1password/
	 * {official.crx,enabled.json}` (the unreleased single-vendor layout). The
	 * `enabled` value is copied verbatim; an absent/null marker stays absent, so
	 * a cached package never becomes implicit consent. The old directory is kept
	 * until the migrated entry loads (removed in restore()). */
	private async migrateSingleVendorLayout(): Promise<void> {
		const id = ONEPASSWORD_EXTENSION_ID;
		if (this.state.extensions[id]) return;
		const legacy = join(this.hooks.root, "1password");
		let enabled: unknown;
		let crx: Buffer;
		try {
			enabled = JSON.parse(
				await readFile(join(legacy, "enabled.json"), "utf8"),
			)?.enabled;
			crx = await readFile(join(legacy, "official.crx"));
		} catch {
			return;
		}
		if (typeof enabled !== "boolean") return;
		let prepared: PreparedExtension;
		try {
			prepared = await prepareExtension(this.hooks.root, id, crx);
		} catch {
			return; // An unverifiable legacy package is not migrated.
		}
		try {
			await persistStoreCrx(this.hooks.root, id, crx);
			this.state.extensions[id] = {
				enabled,
				installedAt: Date.now(),
				version: String(prepared.manifest.version ?? ""),
				name: prepared.name,
				icon: await iconOf(prepared),
				consented: null,
			};
			this.save();
			// A disabled entry never loads, so restore() would never reach the
			// cleanup below; its package now lives at <id>/official.crx.
			if (!enabled) await rm(legacy, { recursive: true, force: true });
		} finally {
			await prepared.dispose();
		}
	}

	// ---- install / enable / disable / remove --------------------------------

	/** Page-facing details captured from a verified package. Saved by the
	 * caller's own save(); fills entries written before the page existed. */
	private recordDetails(
		entry: InstalledExtension,
		prepared: PreparedExtension,
	): void {
		if (
			entry.description === prepared.description &&
			entry.homepage === prepared.homepage
		)
			return;
		entry.description = prepared.description;
		entry.homepage = prepared.homepage;
		try {
			this.save();
		} catch {
			/* Display-only fields; the next load retries. */
		}
	}

	/** Store-page install. The caller (webstore.ts) has already proved the
	 * request came from the exact store origin in a user-owned, presented,
	 * focused tab. Download + verify first, then a native dialog built from the
	 * VERIFIED manifest; nothing is persisted or loaded before "Add". */
	async installFromStore(id: string): Promise<StoreInstallResult> {
		if (!isExtensionId(id)) return "invalid_id";
		if (this.state.extensions[id]) return "already_installed";
		const result = await this.exclusive(
			id,
			async (signal): Promise<StoreInstallResult> => {
				let prepared: PreparedExtension;
				try {
					this.setInstalling(id, "downloading");
					const crx = await downloadStoreCrx(id, signal);
					if (signal.aborted) throw new Error("Install cancelled");
					this.setInstalling(id, "verifying");
					prepared = await prepareExtension(this.hooks.root, id, crx);
				} catch (error) {
					this.setInstalling(id, null);
					await this.forgetIfUninstalled(id);
					if (error instanceof UnsupportedManifestError)
						return "manifest_error";
					return signal.aborted ? "user_cancelled" : "install_error";
				}
				this.setInstalling(id, null);
				const access = accessOf(prepared.manifest);
				const version = String(prepared.manifest.version ?? "");
				const allowed =
					!signal.aborted &&
					(await this.hooks.confirmInstall({
						id,
						name: prepared.name,
						version,
						access,
						kind: "install",
					}));
				if (!allowed || signal.aborted || this.disposed) {
					await prepared.dispose();
					await this.forgetIfUninstalled(id);
					return "user_cancelled";
				}
				try {
					await persistStoreCrx(this.hooks.root, id, prepared.crx);
					this.state.extensions[id] = {
						enabled: true,
						installedAt: Date.now(),
						version,
						name: prepared.name,
						icon: await iconOf(prepared),
						consented: access,
						description: prepared.description,
						homepage: prepared.homepage,
						installEvent: { reason: "install" },
					};
					this.save();
				} catch {
					await prepared.dispose();
					delete this.state.extensions[id];
					await this.forgetIfUninstalled(id);
					return "install_error";
				}
				// Armed BEFORE activate: 1Password requests its welcome tab from
				// onInstalled, dispatched at the end of the load.
				this.armForeground(id, null);
				try {
					await this.activate(id, prepared, signal);
				} finally {
					// R2-2: the window starts when the load settles, not at install.
					// Do not re-arm if the first onboarding tab already consumed it.
					if (this.foregroundArmed.has(id))
						this.armForeground(id, FOREGROUND_ARM_MS);
				}
				return "success";
			},
		);
		return result ?? "install_in_progress";
	}

	/** Remove the private directory of an id that has no state entry (a
	 * cancelled/failed install), so cancel leaves nothing on disk. */
	private async forgetIfUninstalled(id: string): Promise<void> {
		if (this.state.extensions[id]) return;
		this.runtimes.delete(id);
		await rm(join(this.hooks.root, id), { recursive: true, force: true }).catch(
			() => {},
		);
		if (!this.disposed) this.hooks.changed();
	}

	async setEnabled(id: string, enabled: boolean): Promise<boolean> {
		const entry = this.state.extensions[id];
		if (!entry) return false;
		if (!enabled) {
			// Disable wins over an in-flight load: abort it, then unload.
			this.cancel(id);
			await this.runtimes.get(id)?.pending?.catch(() => {});
			const done = await this.exclusive(id, async () => {
				await this.unload(id);
				entry.enabled = false;
				this.save();
				this.set(id, "disabled");
				return true;
			});
			return done ?? false;
		}
		const done = await this.exclusive(id, async (signal) => {
			// Re-enable (or approve a pending update) asks again: the user sees the
			// access of the exact package that will run.
			const pending = !!entry.pendingVersion;
			let prepared: PreparedExtension;
			try {
				const crx = await readFile(
					crxPath(this.hooks.root, id, pending ? "pending" : "official"),
				);
				prepared = await prepareExtension(this.hooks.root, id, crx);
			} catch {
				this.set(id, "error", "verify");
				return false;
			}
			const access = accessOf(prepared.manifest);
			const version = String(prepared.manifest.version ?? "");
			if (
				!(await this.hooks.confirmInstall({
					id,
					name: prepared.name,
					version,
					access,
					kind: pending ? "update" : "enable",
				})) ||
				signal.aborted
			) {
				await prepared.dispose();
				return false;
			}
			if (pending) {
				await persistStoreCrx(this.hooks.root, id, prepared.crx);
				await rm(crxPath(this.hooks.root, id, "pending"), { force: true });
				entry.pendingVersion = undefined;
				if (entry.version !== version)
					entry.installEvent = {
						reason: "update",
						previousVersion: entry.version,
					};
				entry.version = version;
				entry.name = prepared.name;
				entry.icon = await iconOf(prepared);
			}
			entry.description = prepared.description;
			entry.homepage = prepared.homepage;
			entry.enabled = true;
			entry.consented = access;
			this.save();
			await this.activate(id, prepared, signal);
			return true;
		});
		return done ?? false;
	}

	/** Remove = unload + delete `<root>/<id>/` + clear the extension origin's
	 * storage (IndexedDB, localStorage, service worker registrations) + forget
	 * consent. Disable, by contrast, keeps storage. */
	async uninstall(id: string): Promise<boolean> {
		const entry = this.state.extensions[id];
		if (!entry || !isExtensionId(id)) return false;
		if (!(await this.hooks.confirmRemove(entry.name))) return false;
		this.cancel(id);
		await this.runtimes.get(id)?.pending?.catch(() => {});
		const done = await this.exclusive(id, async () => {
			await this.unload(id);
			// The state entry carries the desktop-app grants, so deleting it
			// drops them; the session refusals go too, so a reinstall asks fresh.
			delete this.state.extensions[id];
			this.forgetNativeDenials(id);
			this.save();
			await rm(join(this.hooks.root, id), { recursive: true, force: true });
			await this.session
				.clearStorageData({ origin: `chrome-extension://${id}` })
				.catch(() => {});
			await removeExtensionSettings(this.session.storagePath, id);
			return true;
		});
		// R1-2: only the op that actually removed the extension drops its
		// runtime; a lost race leaves the winner's runtime (and its tree) intact.
		if (done) this.runtimes.delete(id);
		if (!this.disposed) this.hooks.changed();
		return done ?? false;
	}

	// ---- desktop apps (native messaging) ------------------------------------

	/**
	 * The per-call decision behind `chrome.runtime.connectNative` /
	 * `sendNativeMessage` (adapter.ts). The patched library has already run
	 * Chrome's host checks (manifest found, allowed_origins names this
	 * extension, program present), so a prompt is only ever about a host that
	 * genuinely offers itself to this extension. Allowed only when ALL hold:
	 * - the extension is installed AND enabled here, and the caller is its
	 *   own page or worker (not another extension borrowing its id);
	 * - the permission set the user approved at install includes
	 *   `nativeMessaging` (the library re-checks the loaded manifest);
	 * - the user allowed this exact host for this extension — persisted in
	 *   the state entry — or allows it now in the native dialog.
	 * Refusals last for the session; an unavailable dialog (window not
	 * focused) refuses this call only, so the next attempt can ask.
	 */
	async authorizeNativeHost(request: NativeHostRequest): Promise<boolean> {
		const { extensionId: id, application: host } = request;
		const entry = this.state.extensions[id];
		if (
			!entry ||
			!this.isActive(id) ||
			extensionIdOfUrl(request.senderUrl) !== id ||
			!entry.consented?.permissions.includes("nativeMessaging") ||
			!NATIVE_HOST_NAME.test(host)
		)
			return false;
		if (entry.nativeHosts?.some((grant) => grant.name === host)) return true;
		const key = `${id}\n${host}`;
		if (this.nativeDenied.has(key)) return false;
		const asking = this.nativeAsking.get(key);
		if (asking) return asking;
		const question = (async () => {
			const answer = await this.hooks.confirmNativeHost({
				extensionName: entry.name,
				host,
				description: request.host.description.slice(0, 200),
				path: request.host.path,
			} satisfies NativeHostPrompt);
			if (answer === "unavailable") return false;
			if (answer === "deny") {
				this.nativeDenied.set(key, {
					name: host,
					description: request.host.description.slice(0, 200),
				});
				if (!this.disposed) this.hooks.changed();
				return false;
			}
			// Re-read: the extension may have been removed or disabled while
			// the dialog was open; a grant must not outlive its entry.
			const current = this.state.extensions[id];
			if (current !== entry || !this.isActive(id)) return false;
			if (!current.nativeHosts?.some((grant) => grant.name === host)) {
				current.nativeHosts = [
					...(current.nativeHosts ?? []),
					{ name: host, description: request.host.description.slice(0, 200) },
				];
				this.save();
				if (!this.disposed) this.hooks.changed();
			}
			return true;
		})()
			.catch(() => false)
			.finally(() => this.nativeAsking.delete(key));
		this.nativeAsking.set(key, question);
		return question;
	}

	/** Withdraw consent for one desktop app and close its live connections
	 * (the extension's port sees Chrome's "forbidden" lastError). The next
	 * connection attempt asks again. */
	revokeNativeHost(id: string, host: string): boolean {
		const entry = this.state.extensions[id];
		if (!entry?.nativeHosts?.some((grant) => grant.name === host)) return false;
		const revoked = entry.nativeHosts.find((grant) => grant.name === host);
		const remaining = entry.nativeHosts.filter((grant) => grant.name !== host);
		// Revoke is a refusal too (design D3): 1Password reconnects on a timer
		// and the window is focused right after the click, so without this the
		// consent sheet would come straight back and Revoke would look broken.
		// The row becomes "Not allowed · Ask again".
		if (revoked) this.nativeDenied.set(`${id}\n${host}`, { ...revoked });
		// An empty list is dropped (undefined), so state.json carries no key.
		entry.nativeHosts = remaining.length ? remaining : undefined;
		this.save();
		this.binding.adapter.disconnectNativeHosts(id, host);
		if (!this.disposed) this.hooks.changed();
		return true;
	}

	/** "Ask again" on the details page: forget this session's refusal only.
	 * Grants nothing — the extension's next attempt asks through the native
	 * consent sheet as if it were the first. */
	clearNativeRefusal(id: string, host: string): boolean {
		if (!this.nativeDenied.delete(`${id}\n${host}`)) return false;
		if (!this.disposed) this.hooks.changed();
		return true;
	}

	private refusedHosts(id: string): NativeHostGrant[] {
		const refused: NativeHostGrant[] = [];
		for (const [key, grant] of this.nativeDenied)
			if (key.startsWith(`${id}\n`)) refused.push({ ...grant });
		return refused;
	}

	private forgetNativeDenials(id: string): void {
		for (const key of this.nativeDenied.keys())
			if (key.startsWith(`${id}\n`)) this.nativeDenied.delete(key);
	}

	private async unload(id: string): Promise<void> {
		const runtime = this.runtime(id);
		runtime.deferred = [];
		this.foregroundArmed.delete(id);
		const window = this.windows.get(id);
		if (window && !window.isDestroyed()) window.close();
		this.session.extensions.removeExtension(id);
		await runtime.prepared?.dispose();
		runtime.prepared = null;
		runtime.popupPath = null;
		runtime.optionsPath = null;
	}

	// ---- updates -------------------------------------------------------------

	/** Manual "Check for updates" (v1 ships no timer; see PR body). For each
	 * installed id: download the store's current package, verify it exactly as
	 * an install, and accept only a STRICTLY newer 4-part version. More access
	 * than consented → park it as pending.crx and mark needs-reconsent while the
	 * old version keeps running. Reports applied / parked / failed (U2). */
	checkUpdates(): Promise<ExtensionUpdateReport> {
		if (this.updating) return this.updating;
		this.updating = this.runUpdates().finally(() => {
			this.updating = null;
		});
		return this.updating;
	}

	private async runUpdates(): Promise<ExtensionUpdateReport> {
		const report: ExtensionUpdateReport = { applied: 0, pending: 0, failed: 0 };
		for (const [id, entry] of Object.entries(this.state.extensions)) {
			if (this.disposed) break;
			const outcome = await this.exclusive(
				id,
				async (
					signal,
				): Promise<"applied" | "pending" | "failed" | "current"> => {
					let prepared: PreparedExtension;
					try {
						prepared = await prepareExtension(
							this.hooks.root,
							id,
							await downloadStoreCrx(id, signal),
						);
					} catch {
						return "failed";
					}
					const version = String(prepared.manifest.version ?? "");
					const baseline = entry.pendingVersion ?? entry.version;
					if (!isStrictUpgrade(baseline, version) || signal.aborted) {
						await prepared.dispose();
						return entry.pendingVersion ? "pending" : "current";
					}
					const access = accessOf(prepared.manifest);
					if (entry.consented && accessGrew(entry.consented, access)) {
						await persistStoreCrx(this.hooks.root, id, prepared.crx, "pending");
						await prepared.dispose();
						entry.pendingVersion = version;
						this.save();
						this.hooks.changed();
						return "pending";
					}
					await persistStoreCrx(this.hooks.root, id, prepared.crx);
					// R1-1: a newer package within consent supersedes any parked one;
					// approving the stale pending.crx later would roll back.
					if (entry.pendingVersion) {
						entry.pendingVersion = undefined;
						await rm(crxPath(this.hooks.root, id, "pending"), { force: true });
					}
					entry.installEvent = {
						reason: "update",
						previousVersion: entry.version,
					};
					entry.version = version;
					entry.name = prepared.name;
					entry.icon = await iconOf(prepared);
					entry.description = prepared.description;
					entry.homepage = prepared.homepage;
					this.save();
					if (entry.enabled) await this.activate(id, prepared, signal);
					else await prepared.dispose();
					return "applied";
				},
			);
			// A busy id (another op holds it) was not checked: count it as failed
			// so the summary never claims "up to date" for it.
			if (outcome === "applied") report.applied++;
			else if (outcome === "pending") report.pending++;
			else if (outcome !== "current") report.failed++;
		}
		return report;
	}

	// ---- load + worker readiness ---------------------------------------------

	/** Load a verified extraction and, for an MV3 service worker, wait for the
	 * engine to register and start it (bounded by EXTENSION_STARTUP_DEADLINE_MS).
	 * A load that succeeds but whose worker never starts stays loaded with
	 * `error: "worker"` — the honest state the menu shows — rather than claiming
	 * the extension works. */
	private async activate(
		id: string,
		prepared: PreparedExtension,
		outer: AbortSignal,
	): Promise<void> {
		const runtime = this.runtime(id);
		this.set(id, "loading");
		const scope = `chrome-extension://${id}/`;
		const workers = this.session.serviceWorkers;
		const hasWorker =
			typeof prepared.manifest.background?.service_worker === "string";
		const startedAt = performance.now();
		const deadline = new AbortController();
		const timer = setTimeout(
			() => deadline.abort(),
			EXTENSION_STARTUP_DEADLINE_MS,
		);
		const signal = AbortSignal.any([outer, deadline.signal]);
		let registrationReady = () => {};
		let removeListeners = () => {};
		const registered = new Promise<void>((yes, no) => {
			registrationReady = yes;
			const versions = new Set<number>();
			const cancelled = () => no(new Error("Extension load cancelled"));
			signal.addEventListener("abort", cancelled, { once: true });
			if (signal.aborted) cancelled();
			const completed = (_event: unknown, details: { scope: string }) => {
				if (details.scope === scope) yes();
			};
			const changed = (details: {
				versionId: number;
				runningStatus: string;
			}) => {
				if (details.runningStatus === "starting") {
					try {
						if (workers.getInfoFromVersionID(details.versionId).scope === scope)
							versions.add(details.versionId);
					} catch {
						/* No matching worker. */
					}
					return;
				}
				if (
					details.runningStatus !== "stopping" &&
					details.runningStatus !== "stopped"
				)
					return;
				if (versions.has(details.versionId))
					no(new Error("Extension worker stopped"));
				try {
					if (workers.getInfoFromVersionID(details.versionId).scope === scope)
						no(new Error("Extension worker stopped"));
				} catch {
					/* Removed worker: registration is still awaited. */
				}
			};
			workers.on("registration-completed", completed);
			workers.on("running-status-changed", changed);
			removeListeners = () => {
				workers.removeListener("registration-completed", completed);
				workers.removeListener("running-status-changed", changed);
				signal.removeEventListener("abort", cancelled);
			};
		});
		// Mark handled immediately: a worker can fail during loadExtension itself.
		void registered.catch(() => {});
		let loaded = false;
		try {
			const window = this.windows.get(id);
			if (window && !window.isDestroyed()) window.close();
			this.session.extensions.removeExtension(id);
			const loading = this.session.extensions.loadExtension(prepared.directory);
			// Electron has no cancellable loadExtension. A late completion may only
			// unload its OWN unique directory, never a newer load of the same id.
			void loading
				.then(() => {
					if (
						outer.aborted &&
						this.session.extensions.getExtension(id)?.path ===
							prepared.directory
					)
						this.session.extensions.removeExtension(id);
				})
				.catch(() => {});
			const extension = await withAbort(loading, outer);
			if (extension.id !== id) throw new Error("Extension identity mismatch");
			loaded = true;
			const previous = runtime.prepared;
			runtime.prepared = prepared;
			if (previous && previous !== prepared) await previous.dispose();
			runtime.popupPath = extensionPage(
				id,
				prepared.manifest.action?.default_popup,
			);
			runtime.optionsPath = optionsPageOf(id, prepared.manifest);
			if (hasWorker) {
				// Restart/cached registration can already be running without a new
				// registration event. A snapshot is an engine fact, not a delay.
				if (
					Object.values(workers.getAllRunning()).some(
						(worker) => worker.scope === scope,
					)
				)
					registrationReady();
				await registered;
				await withAbort(workers.startWorkerForScope(scope), signal);
			}
			if (this.disposed) throw new Error("Browser host stopped");
			this.set(id, "enabled");
			void this.deliverInstallEvent(id, outer);
		} catch {
			if (outer.aborted || !loaded) {
				this.session.extensions.removeExtension(id);
				// The previous version was unloaded above, so its tree must not keep
				// isActive() true for an extension that is no longer loaded.
				const stale = runtime.prepared;
				runtime.prepared = null;
				if (stale && stale !== prepared) await stale.dispose();
				await prepared.dispose();
				runtime.popupPath = null;
				runtime.optionsPath = null;
				if (this.state.extensions[id]?.enabled === false)
					this.set(id, "disabled");
				else this.set(id, "error", "startup");
			} else this.set(id, "error", "worker");
		} finally {
			clearTimeout(timer);
			removeListeners();
			this.hooks.workerStartupMeasured?.({
				elapsedMs: Math.round(performance.now() - startedAt),
				outcome: runtime.status === "enabled" ? "ready" : "error",
			});
		}
	}

	// ---- extension windows -----------------------------------------------------

	/** App-initiated (desktop menu press, sender-checked by IPC). */
	async openPopup(id: string): Promise<boolean> {
		if (!this.isActive(id)) return false;
		const runtime = this.runtimes.get(id);
		// U1a: the popup Chrome would show NOW, for the user's active tab — the
		// extension may have changed it with action.setPopup. 1Password sets ""
		// while no account is signed in, and expects the click to reach
		// action.onClicked, which opens its welcome/sign-in page in a tab.
		const tab = this.hooks.activeTab();
		const tabId = tab && !tab.isDestroyed() ? tab.id : -1;
		const declared = runtime?.popupPath ?? null;
		const current = tabId < 0 ? null : runtimePopupUrl(this.binding, id, tabId);
		const url = !current
			? declared
			: current.url && isExtensionPageOf(current.url, id)
				? current.url
				: null;
		if (!url && tabId >= 0) {
			// No popup for this tab: Chrome's click is onClicked(tab). The tab
			// the extension opens in answer follows the user's own press.
			this.armForeground(id, FOREGROUND_ARM_MS);
			if (dispatchActionClick(this.binding, id, tabId)) {
				await this.presentDeferred(id);
				return true;
			}
			this.foregroundArmed.delete(id);
		}
		// An extension with no popup can still have queued pages (U1): "Open"
		// presents those.
		const waiting = runtime?.deferred.length ?? 0;
		if (!url && !waiting) return false;
		const opened = url
			? await this.openPage(url, true).then(
					() => true,
					() => false,
				)
			: false;
		await this.presentDeferred(id);
		return opened || waiting > 0;
	}

	async openOptions(id: string): Promise<boolean> {
		const url = this.runtimes.get(id)?.optionsPath;
		if (!url || !this.isActive(id)) return false;
		const opened = await this.openPage(url, true, true).then(
			() => true,
			() => false,
		);
		await this.presentDeferred(id);
		return opened;
	}

	/** U1: pages an extension asked to show while the app was unfocused are
	 * presented now, on the user's own open of THAT extension — so the
	 * presentation comes from a user action and the agent/focus boundary holds.
	 * They open as user tabs (one popup window per id would replace each other),
	 * the last one selected. */
	private async presentDeferred(id: string): Promise<void> {
		const runtime = this.runtimes.get(id);
		if (!runtime?.deferred.length) return;
		const urls = runtime.deferred.splice(0);
		for (const [index, url] of urls.entries())
			if (this.isActive(id))
				await this.hooks
					.createTab(url, index === urls.length - 1)
					.catch(() => {});
		if (!this.disposed) this.hooks.changed();
	}

	/** U1: an extension's `chrome.tabs.create` for one of its OWN pages (an
	 * onboarding or sign-in page) opens as a background USER tab, regardless of
	 * focus — a tab is not a window raise, so it needs no presentation gate, and
	 * a user tab is never agent-drivable (registry.requireSurface refuses
	 * extension documents). The first one after a consented install is selected
	 * (it follows the user's own Add); every other stays in the background. */
	async openExtensionTab(url: string): Promise<WebContents> {
		const id = extensionIdOfUrl(url);
		if (this.disposed || !id || !this.isActive(id))
			throw new Error("Unsupported extension page");
		const until = this.foregroundArmed.get(id);
		this.foregroundArmed.delete(id);
		return this.hooks.createTab(
			url,
			until !== undefined && Date.now() <= until,
		);
	}

	/** Details view links: the store listing and the manifest homepage, each in
	 * a user tab. Main builds both URLs from the regex-checked id / stored
	 * http(s) homepage; nothing renderer-supplied is opened. */
	async openListing(id: string): Promise<boolean> {
		if (!this.state.extensions[id]) return false;
		return this.hooks.createTab(storeListingUrl(id), true).then(
			() => true,
			() => false,
		);
	}

	async openHomepage(id: string): Promise<boolean> {
		const homepage = this.state.extensions[id]?.homepage;
		if (!homepage) return false;
		return this.hooks.createTab(homepage, true).then(
			() => true,
			() => false,
		);
	}

	/** One extension window per id. Popups and options pages open here, in a
	 * window rather than a registry tab; navigation is confined to the
	 * extension's own origin. Extension pages CAN be registry user tabs (U1:
	 * `tabs.create`, a typed address) — there `registry.requireSurface`, which
	 * refuses `chrome-extension:` documents to every agent action, is the
	 * boundary, not registry membership (R2-3). */
	private async openPage(
		url: string,
		appUserAction = false,
		large = false,
	): Promise<BrowserWindow> {
		const id = extensionIdOfUrl(url);
		if (this.disposed || !id || !this.isActive(id))
			throw new Error("Unsupported extension UI");
		const existing = this.windows.get(id);
		// A worker's action/open-window request is NOT a human press. Only the
		// sender-checked app command or main-owned FOREGROUND USER-tab context can
		// start UI. This is a focus/ownership policy, not proof of a DOM gesture.
		if (
			!appUserAction &&
			!this.hooks.mayPresentExtensionPopup() &&
			(!existing || existing.isDestroyed() || !existing.isFocused())
		) {
			// U1: refused now, but not lost — queued for the user's next explicit
			// open of this extension (bounded, newest kept).
			const runtime = this.runtime(id);
			if (!runtime.deferred.includes(url)) {
				runtime.deferred.push(url);
				runtime.deferred.splice(
					0,
					Math.max(0, runtime.deferred.length - MAX_DEFERRED_PAGES),
				);
				if (!this.disposed) this.hooks.changed();
			}
			throw new Error("Extension popup requires the app's user action");
		}
		if (existing && !existing.isDestroyed()) {
			if (existing.webContents.getURL() !== url) await existing.loadURL(url);
			presentPopupWindow(existing, this.presentation(id), {
				trigger: "popup-open",
			});
			return existing;
		}
		const window = new BrowserWindow({
			parent: this.hooks.window,
			width: large ? 820 : 480,
			height: large ? 720 : 680,
			show: false,
			autoHideMenuBar: true,
			webPreferences: {
				session: this.session,
				backgroundThrottling: this.hooks.backgroundThrottling,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		this.windows.set(id, window);
		window.on("closed", () => {
			if (this.windows.get(id) === window) this.windows.delete(id);
		});
		const navigate = (event: Electron.Event, target: string) => {
			if (isExtensionPageOf(target, id)) return;
			event.preventDefault();
			void this.hooks.createTab(target, window.isFocused()).catch(() => {});
		};
		window.webContents.on("will-navigate", navigate);
		window.webContents.on("will-redirect", navigate);
		window.webContents.on("will-attach-webview", (event) =>
			event.preventDefault(),
		);
		window.webContents.setWindowOpenHandler(({ url: target }) => {
			if (isExtensionPageOf(target, id))
				void this.openPage(target).catch(() => {});
			else
				void this.hooks.createTab(target, window.isFocused()).catch(() => {});
			return { action: "deny" };
		});
		try {
			await window.loadURL(url);
		} catch (error) {
			window.close();
			throw error;
		}
		presentPopupWindow(window, this.presentation(id), {
			trigger: "popup-open",
		});
		return window;
	}

	private presentation(id: string): WindowShow {
		// Extension startup/background activity never raises a hidden/unfocused
		// app. A real foreground user action — including inside an authorized
		// focused OAuth popup window where `mayPresentExtensionPopup()` is true —
		// retains the app's own launch policy.
		const mainFocused =
			this.hooks.window.isFocused() && this.hooks.window.isVisible();
		const own = this.windows.get(id);
		const ownFocused =
			!!own && !own.isDestroyed() && own.isFocused() && own.isVisible();
		const popupAuthorized =
			this.hooks.show === "focus" && this.hooks.mayPresentExtensionPopup();
		return mainFocused || ownFocused || popupAuthorized
			? this.hooks.show
			: "never";
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.lifetime.abort();
		for (const window of this.windows.values())
			if (!window.isDestroyed()) window.close();
		this.windows.clear();
		this.binding.hooks = null;
		this.binding.openExtension = null;
		this.binding.openExtensionTab = null;
		this.session.serviceWorkers?.removeListener?.(
			"running-status-changed",
			this.workerRunning,
		);
		this.binding.isActiveExtension = null;
		this.binding.authorizeNativeHost = null;
		this.binding.mayActivateTab = null;
		for (const [id, runtime] of this.runtimes) {
			this.session.extensions.removeExtension(id);
			await runtime.pending?.catch(() => {});
			await runtime.prepared?.dispose();
			runtime.prepared = null;
		}
	}
}
