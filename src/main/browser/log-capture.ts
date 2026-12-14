import { PASSKEY_SIGNAL_SENTINEL } from "./passkey-notice";
import type { LogEntry } from "./protocol";

/**
 * Per-tab console/runtime log capture for the `logs` action.
 *
 * Ported from `extension/src/log-capture.ts` in `damianvtran/local-operator` at
 * `d383e6bfe`, including the caps and the formatter rules, because those are the
 * parts that exist for reasons rather than for shape. The one substitution is
 * mechanical: the extension routes by `chrome.debugger` events keyed by tabId,
 * this host routes `webContents.debugger` events keyed by webContents id.
 *
 * WHY a ring buffer in the host rather than reading the page: the point of
 * `logs` is to surface real console output AND uncaught exceptions that ALREADY
 * happened, and a page's console history is not readable after the fact. Driven
 * tabs capture console output and uncaught exceptions natively via Electron's
 * `console-message` event (`recordConsoleMessage`) without enabling CDP
 * `Runtime.enable`, while CDP `Log.enable` feeds browser-level messages
 * (`Log.entryAdded`, such as network/security/deprecation entries) into the
 * same ordered ring per tab. `routeDebuggerEvent` also retains handling for
 * `Runtime.consoleAPICalled` and `Runtime.exceptionThrown` if emitted.
 *
 * CONSTRAINTS:
 *   - The buffer lives in the main process and dies with the tab (and with the
 *     app). That is honest: `logs` is defined as "since this surface opened",
 *     and closing the tab tears the debugger session down anyway.
 *   - Capped two ways (entry count AND total bytes) so a page in a tight
 *     console-spam loop cannot grow the main process without bound; oldest
 *     entries are dropped first, which is the order the tool wants.
 *   - NO page-provided string is ever evaluated. We read structured CDP event
 *     payloads and stringify argument previews with a fixed formatter, keeping
 *     the no-remote-code posture the rest of the driver holds.
 */

/** Keep the newest N entries; a debugging read wants recent output, and an
 * unbounded buffer on a noisy page is a memory leak in a long-lived process. */
const MAX_ENTRIES = 200;
/** Independent byte ceiling: 200 short lines is nothing, but 200 lines each
 * carrying a stringified megabyte object would still blow up. */
const MAX_BYTES = 256 * 1024;
/** One argument preview is capped so a single huge logged object cannot dominate
 * the buffer; the tool truncates the whole response again on the Python side. */
const MAX_ARG_CHARS = 2000;

/**
 * The ceiling of each reported count: a larger number reads `99` and means
 * "99 or more". The agent's decision is "none / a few / a flood", and a page in
 * a `console.error` loop must not put a five-digit number (or, over days, an
 * unsafe integer) on every result. The counters SATURATE here rather than being
 * clamped at report time, so they are bounded where they are stored.
 */
export const CONSOLE_ERROR_COUNT_CAP = 99;

/**
 * How many error-level entries reached a tab's ring since the driving session
 * was last told (`console_errors` on a result; `host.ts` `withCooperationNotes`).
 *
 * WHY this exists at all: an agent whose click threw a JavaScript error learned
 * of it only if it thought to call `logs`. This is the nudge, on the result of
 * the action that caused it, to go and read them.
 *
 * WHY TWO INTEGERS AND NOTHING ELSE: console text is page-controlled. Inlining
 * it into every result would hand any page a channel into the agent's context
 * that the agent never asked to open. A count cannot carry an instruction, so
 * the type has no string field for one to arrive in, and the only code that
 * writes these (`countError`) adds a literal 1 chosen by OUR normalised
 * `level`/`source` constants - no number or string from a CDP payload is ever
 * assigned to, added to, or used as a key of this object. The text stays behind
 * `logs`, which the agent calls deliberately and which is already page content.
 *
 * `exceptions` = uncaught exceptions (native `console-message` `"Uncaught ..."`
 * entries or `Runtime.exceptionThrown`); `errors` = every other error-level
 * entry: `console.error`, a failed `console.assert` (the ring files it at
 * `error`, as DevTools does), and browser-level `Log.entryAdded` errors such
 * as a 404 subresource.
 */
export interface ConsoleErrorCounts {
	errors: number;
	exceptions: number;
}

interface Buffer {
	entries: LogEntry[];
	bytes: number;
	/** Unreported error counts. They live ON the ring's record on purpose: every
	 * boundary that drops or restarts the ring (tab close, `detach`, and the
	 * `stopLogCapture`/`startLogCapture` pair on a top-level navigation commit)
	 * therefore drops them too, so a count can never point at entries that `logs`
	 * can no longer show - and no second lifecycle exists to drift from the
	 * first. */
	unreported: ConsoleErrorCounts;
}

function emptyBuffer(): Buffer {
	return { entries: [], bytes: 0, unreported: { errors: 0, exceptions: 0 } };
}

const buffers = new Map<number, Buffer>();

export function hasLogCapture(webContentsId: number): boolean {
	return buffers.has(webContentsId);
}

export function startLogCapture(webContentsId: number): void {
	if (!buffers.has(webContentsId)) {
		buffers.set(webContentsId, emptyBuffer());
	}
}

export function stopLogCapture(webContentsId: number): void {
	buffers.delete(webContentsId);
}

/**
 * Whether a `logs` read with this `level` param returns error-level entries -
 * i.e. whether that read is the agent SEEING the errors a `console_errors` note
 * would have pointed it at. Mirrors the filter in `actions/page.ts` `logs` and
 * `drainLogs` below (absent, empty and `all` are "no filter"; anything else is
 * an exact, case-insensitive level match), and is kept beside them so the
 * three cannot disagree silently. A non-string is "no filter", as
 * `stringParam` reads it.
 */
export function logsLevelAdmitsErrors(level: unknown): boolean {
	const wanted = typeof level === "string" ? level.trim().toLowerCase() : "";
	return wanted === "" || wanted === "all" || wanted === "error";
}

/** The buffered entries, newest last, optionally filtered by level and capped. */
export function drainLogs(
	webContentsId: number,
	options: { level?: string; limit?: number } = {},
): LogEntry[] {
	const buffer = buffers.get(webContentsId);
	if (!buffer) return [];
	const level = options.level?.trim().toLowerCase() ?? "";
	const filtered = level
		? buffer.entries.filter((entry) => entry.level === level)
		: buffer.entries;
	const limit =
		typeof options.limit === "number" &&
		Number.isFinite(options.limit) &&
		options.limit > 0
			? Math.floor(options.limit)
			: filtered.length;
	// The newest `limit` entries, still newest-last.
	return filtered.slice(Math.max(0, filtered.length - limit));
}

function bufferFor(webContentsId: number): Buffer {
	let buffer = buffers.get(webContentsId);
	if (!buffer) {
		buffer = emptyBuffer();
		buffers.set(webContentsId, buffer);
	}
	return buffer;
}

/**
 * Count one entry that was just appended to the ring, if it is an error.
 *
 * Called from `push` and nowhere else, so "counted" and "readable through
 * `logs level='error'`" are the same set by construction (an empty
 * `Log.entryAdded` the router drops is not counted either). The two branches
 * compare against the constants THIS module wrote into the entry; the entry's
 * page-provided fields (`text`, `url`, `line`, `timestamp`) are not read.
 */
function countError(buffer: Buffer, entry: LogEntry): void {
	if (entry.level !== "error") return;
	const counts = buffer.unreported;
	if (entry.source === "exception") {
		counts.exceptions = Math.min(
			CONSOLE_ERROR_COUNT_CAP,
			counts.exceptions + 1,
		);
	} else {
		counts.errors = Math.min(CONSOLE_ERROR_COUNT_CAP, counts.errors + 1);
	}
}

/**
 * The unreported error counts for a tab, RESET by being read - the
 * `presenceController.drain` rule: saying it is what clears it, so a caller
 * that cannot put the answer on a result must not call this.
 *
 * Null when nothing was counted (or the tab is not captured), so the common
 * result carries no key at all. A fresh object every time: the caller spreads
 * it into a wire result and must not be holding the live counters.
 */
export function takeConsoleErrorCounts(
	webContentsId: number,
): ConsoleErrorCounts | null {
	const counts = buffers.get(webContentsId)?.unreported;
	if (!counts || (counts.errors === 0 && counts.exceptions === 0)) return null;
	const taken: ConsoleErrorCounts = {
		errors: counts.errors,
		exceptions: counts.exceptions,
	};
	counts.errors = 0;
	counts.exceptions = 0;
	return taken;
}

function push(webContentsId: number, entry: LogEntry): void {
	const buffer = bufferFor(webContentsId);
	buffer.entries.push(entry);
	buffer.bytes += entry.text.length;
	// Before the eviction loop: an error that a spam loop then pushes out of the
	// ring still happened, and "99 or more" is the honest report of that.
	countError(buffer, entry);
	while (buffer.entries.length > MAX_ENTRIES || buffer.bytes > MAX_BYTES) {
		const dropped = buffer.entries.shift();
		if (!dropped) break;
		buffer.bytes -= dropped.text.length;
	}
}

/** Normalize a CDP console API `type` to the tool's level vocabulary. */
function levelForConsole(type: unknown): string {
	switch (type) {
		case "error":
		case "assert":
			return "error";
		case "warning":
			return "warning";
		case "info":
			return "info";
		case "debug":
			return "log";
		default:
			return "log";
	}
}

/** Normalize a CDP `Log.entryAdded` level to the tool vocabulary. */
function levelForLogEntry(level: unknown): string {
	switch (level) {
		case "error":
			return "error";
		case "warning":
			return "warning";
		case "info":
			return "info";
		default:
			return "log";
	}
}

/** Normalize Electron `console-message` levels (string in Electron 45+, numeric 0..3 legacy). */
function levelForElectronConsole(level: unknown): string {
	switch (level) {
		case "error":
		case 3:
			return "error";
		case "warning":
		case 2:
			return "warning";
		case "info":
		case 1:
			return "info";
		case "debug":
		case 0:
			return "log";
		default:
			return "log";
	}
}

/**
 * Record one native Electron `webContents` `console-message` into the tab's log
 * ring buffer without enabling CDP `Runtime.enable`.
 *
 * WHY THIS REPLACES `Runtime.enable`: enabling the CDP Runtime domain causes
 * Chromium to format objects/errors lazily on `console.*` calls, triggering
 * `Error.prepareStackTrace` / custom `.stack` getter traps that bot detectors
 * use to identify DevTools automation. Electron's native `console-message`
 * delivers console output AND uncaught exceptions/rejections (`"Uncaught ..."`)
 * with zero CDP Runtime overhead. Internal passkey-notice sentinel lines are
 * filtered here so they do not pollute agent log reads.
 */
export function recordConsoleMessage(
	webContentsId: number,
	entry: {
		level: number | string;
		message: string;
		lineNumber?: number;
		sourceId?: string;
		timestamp?: number;
	},
): void {
	if (!buffers.has(webContentsId)) return;
	const rawMessage =
		typeof entry.message === "string"
			? entry.message
			: String(entry.message ?? "");
	if (rawMessage.startsWith(PASSKEY_SIGNAL_SENTINEL)) return;
	const level = levelForElectronConsole(entry.level);
	// Chromium delivers uncaught throws and unhandled promise rejections on
	// `console-message` at level `"error"` prefixed with `"Uncaught "`. Map them
	// to our literal `"exception"` source so `console_errors.exceptions` keeps
	// distinguishing uncaught exceptions from `console.error` calls without
	// copying any page-controlled value into the counters.
	const source =
		level === "error" && rawMessage.startsWith("Uncaught ")
			? "exception"
			: "console";
	push(webContentsId, {
		level,
		text: clip(rawMessage.trim()),
		source,
		url: typeof entry.sourceId === "string" ? entry.sourceId : "",
		line:
			typeof entry.lineNumber === "number" && Number.isFinite(entry.lineNumber)
				? entry.lineNumber
				: 0,
		timestamp:
			typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
				? entry.timestamp
				: Date.now(),
	});
}

/** Render a `Runtime.RemoteObject` argument to a short string WITHOUT evaluating
 * anything: CDP already sent a value or a preview, and only those fields are
 * read. */
function renderArg(arg: Record<string, unknown> | undefined): string {
	if (!arg) return "";
	if (arg.type === "string") return String(arg.value ?? "");
	if ("value" in arg && arg.value !== undefined) return String(arg.value);
	if (typeof arg.description === "string") return arg.description;
	if (arg.type === "undefined") return "undefined";
	if (arg.subtype === "null") return "null";
	return String(arg.type ?? "");
}

function clip(text: string): string {
	return text.length > MAX_ARG_CHARS
		? `${text.slice(0, MAX_ARG_CHARS)}…`
		: text;
}

interface StackTraceLike {
	callFrames?: Array<{ url?: string; lineNumber?: number }>;
}

function topFrame(stackTrace: unknown): { url: string; line: number } {
	const frames = (stackTrace as StackTraceLike | undefined)?.callFrames;
	const frame = frames?.[0];
	return {
		url: typeof frame?.url === "string" ? frame.url : "",
		line: typeof frame?.lineNumber === "number" ? frame.lineNumber : 0,
	};
}

/**
 * The single debugger event router.
 *
 * `webContents.debugger` delivers every domain event for a driven view, so this
 * routes by the source id into the right buffer and ignores events for views it
 * is not capturing — the same shape as the extension's `onEvent`, including the
 * refusal to interpret an event for a tab it does not hold.
 */
export function routeDebuggerEvent(
	webContentsId: number,
	method: string,
	rawParams?: object,
): void {
	if (!buffers.has(webContentsId)) return;
	const params = (rawParams ?? {}) as Record<string, unknown>;

	if (method === "Runtime.consoleAPICalled") {
		const args = Array.isArray(params.args)
			? (params.args as Record<string, unknown>[])
			: [];
		const text = clip(args.map(renderArg).join(" ").trim());
		const frame = topFrame(params.stackTrace);
		push(webContentsId, {
			level: levelForConsole(params.type),
			text,
			source: "console",
			url: frame.url,
			line: frame.line,
			timestamp:
				typeof params.timestamp === "number" ? params.timestamp : Date.now(),
		});
		return;
	}

	if (method === "Runtime.exceptionThrown") {
		const details = (params.exceptionDetails ?? {}) as Record<string, unknown>;
		// Prefer the thrown value's description (message plus stack); fall back to
		// the bare exception text CDP always provides.
		const exception = (details.exception ?? {}) as Record<string, unknown>;
		const text = clip(
			typeof exception.description === "string" && exception.description
				? exception.description
				: String(details.text ?? "uncaught exception"),
		);
		const frame = topFrame(details.stackTrace);
		push(webContentsId, {
			level: "error",
			text,
			source: "exception",
			url: frame.url || String(details.url ?? ""),
			line: frame.line || Number(details.lineNumber ?? 0),
			timestamp:
				typeof params.timestamp === "number" ? params.timestamp : Date.now(),
		});
		return;
	}

	if (method === "Log.entryAdded") {
		const entry = (params.entry ?? {}) as Record<string, unknown>;
		const text = clip(String(entry.text ?? ""));
		if (!text) return;
		push(webContentsId, {
			level: levelForLogEntry(entry.level),
			text,
			source: "log-entry",
			url: String(entry.url ?? ""),
			line: Number(entry.lineNumber ?? 0),
			timestamp:
				typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
		});
	}
}
