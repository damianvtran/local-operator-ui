const { contextBridge } = require("electron");

/**
 * Frame preload asset (`session.registerPreloadScript`, type `frame`) adding the
 * non-empty `window.chrome` surface (`loadTimes`, `csi`, `app`) Chromium only
 * ships in branded Google Chrome builds.
 *
 * WHY: a Chrome-shaped UA string without `window.chrome.loadTimes` is a classic
 * embedded-WebView/Electron tell to Google sign-in risk checks.
 *
 * HOW IT STAYS CLEAN:
 * - Sandboxed frame preload (`require("electron")` only, zero imports): works
 *   with `sandbox: true` and `contextIsolation: true` untouched.
 * - `contextBridge.executeInMainWorld` runs `installChromeSurface` in the page's
 *   main world BEFORE page scripts. Nothing is exposed via
 *   `contextBridge.exposeInMainWorld`, and `chrome.ipcRenderer` is NEVER set, so
 *   no preload bridge leaks into page JavaScript.
 * - Self-contained function: serialized by source into the main world; no outer
 *   closure variables are referenced. Must be called with NO arguments from the
 *   preload so `this` is `window` (or falls back to `globalThis`).
 */
function installChromeSurface(page) {
	const root = page || globalThis;
	if (!root || !root.performance) return;
	const existing = root.chrome;
	if (existing && typeof existing.loadTimes === "function") return;

	const perf = root.performance;
	const timeOrigin =
		typeof perf.timeOrigin === "number" && perf.timeOrigin > 0
			? perf.timeOrigin
			: Date.now() - perf.now();
	const timing = perf.timing || {};
	const navStart =
		typeof timing.navigationStart === "number" && timing.navigationStart > 0
			? timing.navigationStart
			: timeOrigin;

	const relMs = (epochMs) => {
		const value = Number(epochMs);
		if (!Number.isFinite(value) || value <= 0) return perf.now() / 1000;
		return Math.max(0, (value - navStart) / 1000);
	};
	const navEntry =
		typeof perf.getEntriesByType === "function"
			? perf.getEntriesByType("navigation")[0]
			: undefined;
	const nonDecreasing = (a, b) => Math.max(a, b);

	const loadTimes = () => {
		const domContentLoaded = navEntry
			? relMs(navStart + navEntry.domContentLoadedEventEnd)
			: relMs(timing.domContentLoadedEventEnd);
		const loadEventEnd = navEntry
			? relMs(navStart + navEntry.loadEventEnd)
			: relMs(timing.loadEventEnd);
		const requestTime = (navStart - 80) / 1000;
		const startLoadTime = nonDecreasing(navStart / 1000, requestTime);
		const commitLoadTime =
			nonDecreasing(
				navStart + 20 + (navEntry ? navEntry.responseStart : 0),
				startLoadTime * 1000,
			) / 1000;
		const finishDocumentLoadTime =
			nonDecreasing(navStart + domContentLoaded * 1000, commitLoadTime * 1000) /
			1000;
		const finishLoadTime =
			nonDecreasing(
				navStart + (loadEventEnd > 0 ? loadEventEnd : perf.now()) * 1000,
				finishDocumentLoadTime * 1000,
			) / 1000;
		return {
			commitLoadTime,
			connectionInfo: "h2",
			finishDocumentLoadTime,
			finishLoadTime,
			firstPaintAfterLoadTime: 0,
			firstPaintTime: commitLoadTime,
			navigationType: "Other",
			npnNegotiatedProtocol: "h2",
			requestTime,
			startLoadTime,
			wasAlternateProtocolAvailable: false,
			wasFetchedViaSpdy: true,
			wasNpnNegotiated: true,
		};
	};

	const csi = () => {
		const loadEnd = navEntry ? navEntry.loadEventEnd : perf.now();
		return {
			onloadT: Math.round(navStart + loadEnd),
			pageT: Math.max(0, Math.round(perf.now())),
			startE: Math.round(navStart),
			tran: 15,
		};
	};

	const app = {
		getDetails: () => null,
		getIsInstalled: () => false,
		installState: (cb) => {
			if (typeof cb === "function") cb("not_installed");
		},
		runningState: () => "cannot_run",
	};

	// `defineProperty` with plain value descriptors mirrors Chrome's own `window.chrome`
	// shape closely enough and never exposes `ipcRenderer` or any Node/Electron binding.
	const surface = existing || {};
	if (typeof surface.loadTimes !== "function") {
		Object.defineProperty(surface, "loadTimes", {
			value: loadTimes,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	}
	if (typeof surface.csi !== "function") {
		Object.defineProperty(surface, "csi", {
			value: csi,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	}
	if (!surface.app) {
		Object.defineProperty(surface, "app", {
			value: app,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	}
	if (!root.chrome) {
		Object.defineProperty(root, "chrome", {
			value: surface,
			writable: true,
			configurable: true,
			enumerable: true,
		});
	}
}

if (
	contextBridge &&
	typeof contextBridge.executeInMainWorld === "function" &&
	(typeof process === "undefined" || process.isMainFrame !== false)
) {
	contextBridge.executeInMainWorld({ func: installChromeSurface });
}

module.exports = { installChromeSurface };
