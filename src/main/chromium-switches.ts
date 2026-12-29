/**
 * Chromium / V8 command-line switches that prevent the macOS renderer
 * priority-inversion deadlock when the main window is blurred or occluded.
 *
 * WHY THIS EXISTS (proven via live `sample` + `ps -M` on a frozen renderer):
 * When macOS marks the window hidden/occluded or unfocused, Chromium lowers
 * the renderer V8 isolate priority to `kBestEffort`, scheduling V8
 * `OptimizingCompileTaskExecutor::RunCompilationJob` onto
 * `ThreadPoolBackgroundWorker` (`QOS_CLASS_BACKGROUND`, `PRI=4T`). Under high
 * host CPU load, XNU starves `PRI=4T` to 0.0% CPU while that background worker
 * holds a V8 safepoint lock; `CrRendererMain` then permanently deadlocks in
 * `cthread_yield`/`swtch_pri` while the compositor thread (`PRI=47T`) keeps
 * running CSS animations.
 *
 * WHY THIS IS A PURE, ELECTRON-FREE MODULE: `src/main/index.ts` boots Electron
 * at module load and cannot be imported in Node desktop contract tests. Keeping
 * the switch lists and merge logic here lets `scripts/chromium-switches.test.mjs`
 * exercise the exact shipped code directly.
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH:
 * - No attestation-denylisted switches (`ATTEST_DEBUG_SWITCHES`,
 *   `AGENT_LAUNCH_FLAGS`, or `--lo-*`).
 * - Does NOT disable `PartitionAllocUnretainedDanglingPtr` (verified that
 *   disabling it converts a real Chromium UAF into `SIGBUS`).
 * - Does NOT alter `resolved.backgroundThrottling` in `src/main/window-mode.ts`.
 */

/** Minimal slice of Electron's `app.commandLine` needed to read and append switches. */
export interface CommandLineLike {
	getSwitchValue(name: string): string;
	appendSwitch(name: string, value?: string): void;
	hasSwitch?(name: string): boolean;
}

/** Bare boolean Chromium switches that keep the renderer out of background QoS. */
export const RENDERER_PRIORITY_BOOLEAN_SWITCHES = [
	"disable-renderer-backgrounding",
	"disable-backgrounding-occluded-windows",
] as const;

/** Chromium features disabled via comma-separated `--disable-features`. */
export const RENDERER_PRIORITY_DISABLED_FEATURES = [
	"IsolatesPriorityBestEffortWhenHidden",
	"IsolatesPriorityUseProcessPriority",
	"MacWebContentsOcclusion",
] as const;

/** Chromium features enabled via comma-separated `--enable-features`. */
export const RENDERER_PRIORITY_ENABLED_FEATURES = [
	"V8ConcurrentMaglevHighPriorityThreads",
	"V8ConcurrentMarkingHighPriorityThreads",
	"V8ConcurrentSparkplugHighPriorityThreads",
] as const;

/** V8 flags appended to whitespace-separated `--js-flags`. */
export const RENDERER_PRIORITY_JS_FLAGS = ["--no-efficiency-mode"] as const;

const COMMA_SPLIT = /,/;
const WHITESPACE_SPLIT = /\s+/;

function mergeDelimitedSwitch(
	existing: string,
	additions: readonly string[],
	splitPattern: RegExp,
	delimiter: string,
): string {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const raw of existing.split(splitPattern)) {
		const token = raw.trim();
		if (!token || seen.has(token)) continue;
		seen.add(token);
		merged.push(token);
	}
	for (const token of additions) {
		if (seen.has(token)) continue;
		seen.add(token);
		merged.push(token);
	}
	return merged.join(delimiter);
}

/**
 * Append the renderer priority switches to Chromium's command line strictly
 * BEFORE `app.whenReady()`, preserving and deduplicating any pre-existing
 * `disable-features`, `enable-features`, and `js-flags` values.
 */
export function applyRendererPrioritySwitches(
	commandLine: CommandLineLike,
): void {
	for (const name of RENDERER_PRIORITY_BOOLEAN_SWITCHES) {
		if (!commandLine.hasSwitch?.(name)) {
			commandLine.appendSwitch(name);
		}
	}

	const existingDisabled = commandLine.getSwitchValue("disable-features");
	const mergedDisabled = mergeDelimitedSwitch(
		existingDisabled,
		RENDERER_PRIORITY_DISABLED_FEATURES,
		COMMA_SPLIT,
		",",
	);
	if (
		!commandLine.hasSwitch?.("disable-features") ||
		mergedDisabled !== existingDisabled
	) {
		commandLine.appendSwitch("disable-features", mergedDisabled);
	}

	const existingEnabled = commandLine.getSwitchValue("enable-features");
	const mergedEnabled = mergeDelimitedSwitch(
		existingEnabled,
		RENDERER_PRIORITY_ENABLED_FEATURES,
		COMMA_SPLIT,
		",",
	);
	if (
		!commandLine.hasSwitch?.("enable-features") ||
		mergedEnabled !== existingEnabled
	) {
		commandLine.appendSwitch("enable-features", mergedEnabled);
	}

	const existingJsFlags = commandLine.getSwitchValue("js-flags");
	const mergedJsFlags = mergeDelimitedSwitch(
		existingJsFlags,
		RENDERER_PRIORITY_JS_FLAGS,
		WHITESPACE_SPLIT,
		" ",
	);
	if (
		!commandLine.hasSwitch?.("js-flags") ||
		mergedJsFlags !== existingJsFlags
	) {
		commandLine.appendSwitch("js-flags", mergedJsFlags);
	}
}
