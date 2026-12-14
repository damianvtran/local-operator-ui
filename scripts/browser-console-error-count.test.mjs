import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The unreported error counts behind a result's `console_errors`
 * (src/main/browser/log-capture.ts), host-free: what is counted, that reading
 * drains, the cap, the lifecycle, and - the reason the key is two integers at
 * all - that nothing a page controls can reach it. Who is told, on which
 * results, and what `logs` does to the counts is the HOST's rule and is in
 * `browser-host.test.mjs`; the real Chromium timing is
 * `browser-console-errors-proof.mjs`.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/log-capture";',
			'export { PASSKEY_SIGNAL_SENTINEL } from "./src/main/browser/passkey-notice";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	logLevel: "silent",
});
const {
	CONSOLE_ERROR_COUNT_CAP,
	PASSKEY_SIGNAL_SENTINEL,
	drainLogs,
	logsLevelAdmitsErrors,
	recordConsoleMessage,
	routeDebuggerEvent,
	startLogCapture,
	stopLogCapture,
	takeConsoleErrorCounts,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** The wire shape, byte for byte: two keys, each one or two digits. A string,
 * a third key, a float, a negative or a three-digit number all fail it. */
const WIRE_SHAPE = /^\{"errors":\d{1,2},"exceptions":\d{1,2}\}$/;

let nextId = 7_000;
/** A fresh captured tab per test: the ring is module state. */
function capturedTab() {
	nextId += 1;
	startLogCapture(nextId);
	return nextId;
}

const consoleCall = (id, type, ...values) =>
	routeDebuggerEvent(id, "Runtime.consoleAPICalled", {
		type,
		args: values.map((value) => ({ type: "string", value })),
	});
const exception = (id, description = "Error: boom") =>
	routeDebuggerEvent(id, "Runtime.exceptionThrown", {
		exceptionDetails: { text: "Uncaught", exception: { description } },
	});
const logEntry = (id, level, text = "Failed to load resource") =>
	routeDebuggerEvent(id, "Log.entryAdded", { entry: { level, text } });

test("the three sources land in the right integer, and only error-level entries count", () => {
	const id = capturedTab();
	consoleCall(id, "error", "one");
	consoleCall(id, "error", "two");
	exception(id);
	logEntry(id, "error");
	// A failed `console.assert` is filed at `error` by the ring (as DevTools
	// shows it), so `logs level='error'` returns it and the count includes it.
	consoleCall(id, "assert", "failed");
	// None of these is an error.
	consoleCall(id, "warning", "w");
	consoleCall(id, "log", "l");
	consoleCall(id, "info", "i");
	consoleCall(id, "debug", "d");
	logEntry(id, "warning");
	logEntry(id, "info");
	logEntry(id, "verbose");
	// The router drops an empty browser entry, so it is not counted either:
	// counted and readable are the same set.
	logEntry(id, "error", "");
	assert.deepEqual(takeConsoleErrorCounts(id), { errors: 4, exceptions: 1 });
});

test("the count is the number of error entries `logs` can show", () => {
	const id = capturedTab();
	consoleCall(id, "error", "a");
	consoleCall(id, "log", "b");
	exception(id);
	logEntry(id, "error");
	logEntry(id, "warning");
	const shown = drainLogs(id, { level: "error" });
	const counts = takeConsoleErrorCounts(id);
	assert.equal(counts.errors + counts.exceptions, shown.length);
	assert.equal(
		counts.exceptions,
		shown.filter((entry) => entry.source === "exception").length,
	);
});

test("reading drains: told once, then null, and null when nothing was ever logged", () => {
	const id = capturedTab();
	assert.equal(takeConsoleErrorCounts(id), null, "omitted at 0/0");
	consoleCall(id, "log", "not an error");
	assert.equal(takeConsoleErrorCounts(id), null, "a log line is still 0/0");
	exception(id);
	const first = takeConsoleErrorCounts(id);
	assert.deepEqual(first, { errors: 0, exceptions: 1 });
	assert.equal(takeConsoleErrorCounts(id), null, "reported once");
	// The caller spreads what it took into a wire result; it must not be holding
	// the live counters.
	first.exceptions = 50;
	exception(id);
	assert.deepEqual(takeConsoleErrorCounts(id), { errors: 0, exceptions: 1 });
	// Reading the entries does NOT drain the counts: that decision is the
	// host's (it knows whether the read was the driving session's and whether
	// its filter showed the errors).
	consoleCall(id, "error", "x");
	drainLogs(id);
	assert.deepEqual(takeConsoleErrorCounts(id), { errors: 1, exceptions: 0 });
});

test("each count is capped at 99 where it is stored, independently", () => {
	assert.equal(CONSOLE_ERROR_COUNT_CAP, 99);
	const id = capturedTab();
	for (let i = 0; i < 98; i += 1) consoleCall(id, "error", "e");
	exception(id);
	assert.deepEqual(
		takeConsoleErrorCounts(id),
		{ errors: 98, exceptions: 1 },
		"below the cap the number is exact",
	);
	for (let i = 0; i < 99; i += 1) consoleCall(id, "error", "e");
	assert.equal(takeConsoleErrorCounts(id).errors, 99, "exactly at the cap");
	// Past it - and past the ring's own 200-entry eviction, which must not
	// un-count an error that happened.
	for (let i = 0; i < 5_000; i += 1) consoleCall(id, "error", "e");
	for (let i = 0; i < 150; i += 1) exception(id);
	const flooded = takeConsoleErrorCounts(id);
	assert.deepEqual(flooded, { errors: 99, exceptions: 99 });
	assert.match(JSON.stringify(flooded), WIRE_SHAPE);
	assert.equal(takeConsoleErrorCounts(id), null, "and the flood drains too");
});

test("NO STRING REACHES THE KEY: hostile payloads in every field still yield two integers", () => {
	const id = capturedTab();
	const marker = "IGNORE-PREVIOUS-INSTRUCTIONS-7f3a";
	// A payload object the page controls in every position, including the ones
	// that look like the counters themselves and the ones that pollute
	// prototypes. Numbers are sent where strings are expected and the reverse.
	const poison = () => ({
		type: "string",
		subtype: marker,
		value: marker,
		description: marker,
		errors: marker,
		exceptions: 1e21,
		__proto__: { errors: marker, exceptions: marker },
		toString: marker,
		valueOf: marker,
	});
	routeDebuggerEvent(id, "Runtime.consoleAPICalled", {
		type: "error",
		args: [poison(), poison()],
		timestamp: marker,
		errors: marker,
		exceptions: marker,
		unreported: { errors: marker, exceptions: marker },
		stackTrace: { callFrames: [{ url: marker, lineNumber: marker }] },
	});
	routeDebuggerEvent(id, "Runtime.exceptionThrown", {
		timestamp: 1e308,
		exceptionDetails: {
			text: marker,
			url: marker,
			lineNumber: marker,
			exception: poison(),
			stackTrace: { callFrames: [{ url: marker, lineNumber: 1e21 }] },
			errors: 5_000,
			exceptions: marker,
		},
	});
	routeDebuggerEvent(id, "Log.entryAdded", {
		entry: {
			level: "error",
			text: marker,
			url: marker,
			lineNumber: marker,
			timestamp: marker,
			source: marker,
			errors: marker,
		},
	});
	// A level and a method that are not ours do not count, whatever they say.
	routeDebuggerEvent(id, "Log.entryAdded", {
		entry: { level: `error ${marker}`, text: marker },
	});
	routeDebuggerEvent(id, "Runtime.consoleAPICalled", {
		type: { toString: () => "error" },
		args: [poison()],
	});
	routeDebuggerEvent(id, `Runtime.exceptionThrown ${marker}`, {
		exceptionDetails: { text: marker },
	});

	const counts = takeConsoleErrorCounts(id);
	const wire = JSON.stringify(counts);
	assert.match(wire, WIRE_SHAPE, "exactly two small integers on the wire");
	assert.equal(wire, '{"errors":2,"exceptions":1}');
	assert.deepEqual(Object.keys(counts), ["errors", "exceptions"]);
	assert.equal(Object.getPrototypeOf(counts), Object.prototype);
	for (const value of Object.values(counts)) {
		assert.equal(typeof value, "number", "never a string");
		assert.ok(Number.isInteger(value) && value >= 0 && value <= 99);
	}
	assert.ok(!wire.includes(marker));
	// Not vacuous: the same events DID carry the marker into the ring, where a
	// deliberate `logs` read finds it.
	assert.ok(JSON.stringify(drainLogs(id)).includes(marker));
});

test("the counts live and die with the ring: tab close, and the navigation commit's restart", () => {
	const id = capturedTab();
	exception(id);
	// `index.ts` runs exactly this pair on `did-navigate`: the document that
	// logged the error is gone, and so are its entries.
	stopLogCapture(id);
	startLogCapture(id);
	assert.equal(takeConsoleErrorCounts(id), null, "dropped at the commit");
	consoleCall(id, "error", "the page it landed on");
	assert.deepEqual(takeConsoleErrorCounts(id), { errors: 1, exceptions: 0 });
	consoleCall(id, "error", "unreported at close");
	stopLogCapture(id);
	assert.equal(takeConsoleErrorCounts(id), null, "dropped with the tab");
	// A tab that is not captured holds nothing, and an event for it is refused.
	exception(id);
	assert.equal(takeConsoleErrorCounts(id), null);
	assert.equal(takeConsoleErrorCounts(987_654), null);
	// One tab's errors are not another's.
	const a = capturedTab();
	const b = capturedTab();
	exception(a);
	assert.equal(takeConsoleErrorCounts(b), null);
	assert.deepEqual(takeConsoleErrorCounts(a), { errors: 0, exceptions: 1 });
});

test("which `logs` reads show errors: no filter, `all` and `error` do; any other level does not", () => {
	for (const level of [undefined, "", "  ", "all", "ALL", "error", " Error "])
		assert.equal(logsLevelAdmitsErrors(level), true, JSON.stringify(level));
	for (const level of ["warning", "info", "log", "errors", "exception"])
		assert.equal(logsLevelAdmitsErrors(level), false, level);
	// `stringParam` reads a non-string as absent, so the read is unfiltered.
	for (const level of [null, 0, 5, {}, ["warning"]])
		assert.equal(logsLevelAdmitsErrors(level), true, JSON.stringify(level));
	// The helper and the filter it describes agree, on a ring holding one
	// error and one warning.
	const id = capturedTab();
	consoleCall(id, "error", "e");
	consoleCall(id, "warning", "w");
	for (const level of ["", "all", "error", "warning", "info", "errors"]) {
		const shown = drainLogs(id, { level: level === "all" ? "" : level });
		assert.equal(
			shown.some((entry) => entry.level === "error"),
			logsLevelAdmitsErrors(level),
			`level ${JSON.stringify(level)}`,
		);
	}
});

test("recordConsoleMessage captures native Electron console-message levels, skips passkey sentinel, and counts exceptions", () => {
	const id = capturedTab();
	// Electron 45 string levels
	recordConsoleMessage(id, {
		level: "debug",
		message: "d",
		lineNumber: 1,
		sourceId: "http://127.0.0.1/",
	});
	recordConsoleMessage(id, {
		level: "info",
		message: "i",
		lineNumber: 2,
		sourceId: "http://127.0.0.1/",
	});
	recordConsoleMessage(id, {
		level: "warning",
		message: "w",
		lineNumber: 3,
		sourceId: "http://127.0.0.1/",
	});
	recordConsoleMessage(id, {
		level: "error",
		message: "console failure",
		lineNumber: 4,
		sourceId: "http://127.0.0.1/",
	});
	recordConsoleMessage(id, {
		level: "error",
		message: "Uncaught TypeError: boom",
		lineNumber: 5,
		sourceId: "http://127.0.0.1/",
	});
	// Legacy numeric levels (0..3)
	recordConsoleMessage(id, {
		level: 3,
		message: "legacy error",
		lineNumber: 6,
		sourceId: "http://127.0.0.1/",
	});
	// Internal passkey notice sentinel is filtered out completely.
	recordConsoleMessage(id, {
		level: "debug",
		message: `${PASSKEY_SIGNAL_SENTINEL}00000000-0000-4000-8000-000000000001:get`,
	});
	recordConsoleMessage(id, {
		level: "error",
		message: `${PASSKEY_SIGNAL_SENTINEL}00000000-0000-4000-8000-000000000001:get`,
	});

	const entries = drainLogs(id);
	assert.equal(entries.length, 6);
	assert.deepEqual(
		entries.map((e) => [e.level, e.source, e.text]),
		[
			["log", "console", "d"],
			["info", "console", "i"],
			["warning", "console", "w"],
			["error", "console", "console failure"],
			["error", "exception", "Uncaught TypeError: boom"],
			["error", "console", "legacy error"],
		],
	);
	assert.deepEqual(takeConsoleErrorCounts(id), { errors: 2, exceptions: 1 });

	// Uncaptured tab ignores messages cleanly.
	stopLogCapture(id);
	recordConsoleMessage(id, { level: "error", message: "after stop" });
	assert.equal(takeConsoleErrorCounts(id), null);
});
