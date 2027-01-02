/**
 * String-safe, zero-allocation top-level JSON scanners for raw session SSE
 * frames (`DesktopSessionFrame`).
 *
 * WHY THIS EXISTS. Session `snapshot` frames can carry multi-megabyte
 * `history.entries` payloads. Electron main's stream observers (`DesktopNotifier`
 * and `OpenAskTracker`) only inspect the outer envelope (`type`, `payload.type`)
 * or the small bounded `payload.frontend` projection. Scanning direct top-level
 * JSON keys structurally avoids synchronously `JSON.parse`ing multi-megabyte
 * history arrays in main before the renderer parses the same frame, while
 * ensuring nested tool output or message prose can never spoof a top-level key.
 *
 * NO `electron` IMPORT so both `desktop-notifier.ts` and electron-free
 * main-process modules (`ask-attest.ts`) can share one implementation.
 */

/**
 * Threshold above which main stream observers avoid full `JSON.parse` on
 * `snapshot` SSE frames by fast-extracting only `payload.frontend`.
 */
export const FAST_SNAPSHOT_PARSE_BYTES = 32 * 1024;

/** Maximum byte span scanned for the `payload.frontend` object before falling back. */
const FAST_FRONTEND_SCAN_MAX_BYTES = 64 * 1024;

function skipJsonWhitespace(data: string, pos: number): number {
	let i = pos;
	while (i < data.length) {
		const ch = data.charCodeAt(i);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
			i += 1;
		} else {
			break;
		}
	}
	return i;
}

/**
 * Scan a JSON string literal starting at its opening `"` (`data[openQuote]`).
 * Returns the index of the closing unescaped `"`, or `-1` if malformed.
 */
function scanJsonStringEnd(data: string, openQuote: number): number {
	if (data.charCodeAt(openQuote) !== 34 /* " */) return -1;
	let escaped = false;
	for (let i = openQuote + 1; i < data.length; i += 1) {
		const ch = data.charCodeAt(i);
		if (escaped) {
			escaped = false;
		} else if (ch === 92 /* \ */) {
			escaped = true;
		} else if (ch === 34 /* " */) {
			return i;
		}
	}
	return -1;
}

/**
 * Scan one JSON object or array literal starting at `openIndex` (`{` or `[`),
 * respecting quoted string literals and backslash escapes, optionally bounded
 * by `maxBytes`. Returns the inclusive closing brace/bracket index, or `-1`.
 */
function findMatchingJsonContainerEnd(
	data: string,
	openIndex: number,
	maxBytes = Number.POSITIVE_INFINITY,
): number {
	const openCh = data.charCodeAt(openIndex);
	if (openCh !== 123 /* { */ && openCh !== 91 /* [ */) return -1;
	const limit = Math.min(data.length, openIndex + maxBytes);
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = openIndex; i < limit; i += 1) {
		const ch = data.charCodeAt(i);
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === 92 /* \ */) {
				escaped = true;
			} else if (ch === 34 /* " */) {
				inString = false;
			}
			continue;
		}
		if (ch === 34 /* " */) {
			inString = true;
		} else if (ch === 123 /* { */ || ch === 91 /* [ */) {
			depth += 1;
		} else if (ch === 125 /* } */ || ch === 93 /* ] */) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Advance past one JSON value starting at `start` without allocating substrings
 * or AST nodes. Returns the index immediately after the value, or `-1` on
 * malformed input.
 */
function skipJsonValue(data: string, start: number): number {
	if (start >= data.length) return -1;
	const ch = data.charCodeAt(start);
	if (ch === 34 /* " */) {
		const end = scanJsonStringEnd(data, start);
		return end >= 0 ? end + 1 : -1;
	}
	if (ch === 123 /* { */ || ch === 91 /* [ */) {
		const end = findMatchingJsonContainerEnd(data, start);
		return end >= 0 ? end + 1 : -1;
	}
	let i = start;
	while (i < data.length) {
		const c = data.charCodeAt(i);
		if (
			c === 44 /* , */ ||
			c === 125 /* } */ ||
			c === 93 /* ] */ ||
			c === 32 ||
			c === 9 ||
			c === 10 ||
			c === 13
		) {
			break;
		}
		i += 1;
	}
	return i > start ? i : -1;
}

/**
 * Walk ONLY the direct (depth-1) keys of a JSON object literal starting at
 * `openBrace`. Nested strings and objects are skipped via structural depth
 * tracking so keys inside tool arguments or message prose can never spoof or
 * shadow top-level properties. Returns `false` if syntax is unexpected or a
 * key contains escape sequences (signaling callers to fall back to `JSON.parse`).
 */
function scanDirectObjectKeys(
	data: string,
	openBrace: number,
	onKey: (key: string, valueStart: number) => "stop" | "continue",
): boolean {
	if (data.charCodeAt(openBrace) !== 123 /* { */) return false;
	let pos = skipJsonWhitespace(data, openBrace + 1);
	if (pos >= data.length) return false;
	if (data.charCodeAt(pos) === 125 /* } */) return true;
	while (pos < data.length) {
		if (data.charCodeAt(pos) !== 34 /* " */) return false;
		const keyEnd = scanJsonStringEnd(data, pos);
		if (keyEnd < 0) return false;
		const rawKey = data.slice(pos + 1, keyEnd);
		if (rawKey.includes("\\")) return false;
		pos = skipJsonWhitespace(data, keyEnd + 1);
		if (data.charCodeAt(pos) !== 58 /* : */) return false;
		const valueStart = skipJsonWhitespace(data, pos + 1);
		if (valueStart >= data.length) return false;
		if (onKey(rawKey, valueStart) === "stop") return true;
		const valueEnd = skipJsonValue(data, valueStart);
		if (valueEnd < 0) return false;
		pos = skipJsonWhitespace(data, valueEnd);
		const sep = data.charCodeAt(pos);
		if (sep === 44 /* , */) {
			pos = skipJsonWhitespace(data, pos + 1);
			continue;
		}
		if (sep === 125 /* } */) return true;
		return false;
	}
	return false;
}

function readUnescapedJsonString(
	data: string,
	valueStart: number,
): string | null {
	if (data.charCodeAt(valueStart) !== 34 /* " */) return null;
	const endQuote = scanJsonStringEnd(data, valueStart);
	if (endQuote < 0) return null;
	const rawVal = data.slice(valueStart + 1, endQuote);
	return rawVal.includes("\\") ? null : rawVal;
}

/**
 * Scan the direct top-level `"type"` string of a raw SSE JSON object (without
 * parsing nested payloads). Returns `null` when syntax is unexpected or uses
 * escapes so callers fall back safely.
 */
export function detectTopLevelFrameType(data: string): string | null {
	const start = skipJsonWhitespace(data, 0);
	if (start >= data.length || data.charCodeAt(start) !== 123 /* { */) {
		return null;
	}
	let frameType: string | null = null;
	const ok = scanDirectObjectKeys(data, start, (key, valueStart) => {
		if (key !== "type") return "continue";
		frameType = readUnescapedJsonString(data, valueStart);
		return "stop";
	});
	return ok ? frameType : null;
}

/**
 * Single-pass direct-key envelope scan for `observeRaw`: extracts top-level
 * `"type"` and, ONLY when `"type" === "event"`, the direct `"type"` field of
 * top-level `"payload"`. Stops immediately once `"type"` is found for any
 * non-`"event"` frame so large snapshots are never walked unnecessarily.
 */
export function scanStreamFrameEnvelope(
	data: string,
): { type: string; payloadType: string | null } | null {
	const start = skipJsonWhitespace(data, 0);
	if (start >= data.length || data.charCodeAt(start) !== 123 /* { */) {
		return null;
	}
	let frameType: string | null = null;
	let sawType = false;
	let payloadBrace = -1;
	const ok = scanDirectObjectKeys(data, start, (key, valueStart) => {
		if (key === "type") {
			sawType = true;
			frameType = readUnescapedJsonString(data, valueStart);
			if (frameType !== "event" || payloadBrace >= 0) return "stop";
			return "continue";
		}
		if (key === "payload" && data.charCodeAt(valueStart) === 123 /* { */) {
			payloadBrace = valueStart;
			if (sawType) return "stop";
		}
		return "continue";
	});
	if (!ok || frameType === null) return null;
	let payloadType: string | null = null;
	if (frameType === "event" && payloadBrace >= 0) {
		const payloadOk = scanDirectObjectKeys(
			data,
			payloadBrace,
			(key, valueStart) => {
				if (key !== "type") return "continue";
				payloadType = readUnescapedJsonString(data, valueStart);
				return "stop";
			},
		);
		if (!payloadOk) payloadType = null;
	}
	return { type: frameType, payloadType };
}

/**
 * Detect whether a raw SSE JSON payload is a top-level `"type": "snapshot"`
 * frame without parsing `history.entries`. Walks ONLY direct top-level keys of
 * the JSON object with string/brace depth tracking so nested `"type":"snapshot"`
 * text inside payloads can never spoof a snapshot envelope. Returns `null` when
 * callers should fall back to `JSON.parse`.
 */
export function detectSnapshotFrameEnvelope(data: string): boolean | null {
	const frameType = detectTopLevelFrameType(data);
	return frameType === null ? null : frameType === "snapshot";
}

/**
 * Slice the bounded `payload.frontend` JSON object literal out of a raw
 * `snapshot` or `frontend.replace` SSE string without parsing `history.entries`.
 * Returns `null` on unexpected layouts or when `payload.frontend` exceeds
 * `FAST_FRONTEND_SCAN_MAX_BYTES`.
 */
export function extractSnapshotFrontendSlice(data: string): string | null {
	const rootBrace = skipJsonWhitespace(data, 0);
	if (rootBrace >= data.length || data.charCodeAt(rootBrace) !== 123 /* { */) {
		return null;
	}
	let payloadBrace = -1;
	const foundPayload = scanDirectObjectKeys(
		data,
		rootBrace,
		(key, valueStart) => {
			if (key !== "payload") return "continue";
			if (data.charCodeAt(valueStart) === 123 /* { */) {
				payloadBrace = valueStart;
			}
			return "stop";
		},
	);
	if (!foundPayload || payloadBrace < 0) return null;

	let frontendBrace = -1;
	const foundFrontend = scanDirectObjectKeys(
		data,
		payloadBrace,
		(key, valueStart) => {
			if (key !== "frontend") return "continue";
			if (data.charCodeAt(valueStart) === 123 /* { */) {
				frontendBrace = valueStart;
			}
			return "stop";
		},
	);
	if (!foundFrontend || frontendBrace < 0) return null;

	const endBrace = findMatchingJsonContainerEnd(
		data,
		frontendBrace,
		FAST_FRONTEND_SCAN_MAX_BYTES,
	);
	if (endBrace < 0) return null;
	return data.slice(frontendBrace, endBrace + 1);
}

/**
 * Extract `frontend.epoch` and whether `frontend.snapshot.pending_gate` is
 * non-null from a large raw `snapshot` SSE string without parsing
 * `history.entries`. Walks direct top-level keys of the envelope and of
 * `payload` so a nested `"frontend"` object inside `history` or inside
 * `pending_gate.arguments` can never shadow the real `payload.frontend`.
 * Returns `null` on any unexpected layout so callers fall back safely to full
 * `JSON.parse`.
 */
export function extractSnapshotFrontendFast(
	data: string,
): { epoch: string; hasPendingGate: boolean } | null {
	const slice = extractSnapshotFrontendSlice(data);
	if (slice === null) return null;
	try {
		const frontend = JSON.parse(slice) as {
			epoch?: unknown;
			snapshot?: {
				pending_gate?: unknown;
				pending_gates?: unknown;
			} | null;
		};
		if (
			typeof frontend?.epoch !== "string" ||
			!frontend.snapshot ||
			typeof frontend.snapshot !== "object"
		) {
			return null;
		}
		const hasPendingGates =
			Array.isArray(frontend.snapshot.pending_gates) &&
			frontend.snapshot.pending_gates.length > 0;
		return {
			epoch: frontend.epoch,
			hasPendingGate: frontend.snapshot.pending_gate != null || hasPendingGates,
		};
	} catch {
		return null;
	}
}
