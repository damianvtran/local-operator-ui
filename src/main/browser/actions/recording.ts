import {
	accessSync,
	closeSync,
	constants as fsConstants,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { CdpContents } from "../cdp";
import { BrowserHostError } from "../errors";
import { AUTH_REQUEST_REFUSAL_REASON } from "../extensions/auth-request";
import { CDP_DEADLINE_MS } from "../vendor/driver/deadline";
import type { BrowserActionContext } from "./context";
import { requesterOf, stringParam } from "./context";
import { type HqClip, HqSession } from "./recording-hq";

/**
 * `record_start` / `record_stop`: a video recording of one driven tab, written
 * by the desktop app's main process, addressed by the path the harness chose.
 * Design: `docs/design/browser-recording.md` (D3-D9, D11, D13, D14), which is
 * the decision record this file implements and must not silently outgrow.
 *
 * WHY THE HOST WRITES THE FILE AND NOT THE HARNESS (D3). A clip is megabytes and
 * minutes long; the RPC body cap is 1 MiB (`rpc.ts`) and a base64 stream through
 * it would be a second, lossy channel for bytes Chromium already holds on disk.
 * The `download` verb is the precedent: the harness composes and approves a
 * path, the host writes into it. So the path arrives absolute, and everything
 * policy-shaped (workspace confinement, the scratchpad cap, the scheme refusal)
 * has already been decided in Python before this file sees it.
 *
 * WHY THE PATH IS FIXED AT START (D4). Approval happens once, before any pixel
 * is captured: a denied start writes nothing and starts nothing, and a typo in
 * the destination fails in the first second rather than after a ten-minute
 * clip. Chromium's stream is a delete-on-close temporary file, so bytes only
 * reach this process at stop; a crash therefore leaves no half-file and no
 * orphan, and a hard kill loses the clip by construction.
 *
 * WHAT THIS FILE DOES NOT DO, each deliberately:
 * - it never creates a directory. A missing parent is a refusal, because the
 *   host has no opinion about where the harness's recordings live (D5);
 * - it never overwrites. The publish is `linkSync`, which fails `EEXIST`; an
 *   existing target is refused at start and again at publish when something
 *   else claimed the name while the clip was recording;
 * - it never returns a partial file. The `.part` inode is unlinked on every
 *   failure path, so a reported path always names a complete clip (D5);
 * - it never reports bytes it did not write. `bytes` is the count of bytes
 *   fsync'd to the part before the publish, and Python re-checks the size on
 *   disk (D9).
 *
 * TEARDOWN IS ABORT-AND-DISCARD (D7). Chromium's `PageHandler::Disable` stops
 * the screencast but not the media recorder, and a detach destroys the stream's
 * backing file, so there is nothing to salvage once the debugger boundary is
 * crossed. `abortRecording` is called from `CdpPool.dropCaptures` at all four
 * boundaries (the detach event, `forget`, `detach`, and `close` through
 * `detach`); only the DevTools detach leaves a tombstone, because it is the one
 * case where the tab survives and a later `record_stop` can still be answered.
 *
 * TWO ENGINES (D15). `quality` absent or `"standard"` is everything above, unchanged:
 * `Page.startScreenRecording`, Chromium's AV1 encoder, bytes read back with
 * `IO.read`. `quality: "high"` is a SEPARATE engine in `recording-hq.ts`
 * (screencast frames -> a hidden WebCodecs H.264 encoder -> `recording-mux.ts`), and
 * this file only BRANCHES to it at the points where the two differ: start, finalize,
 * the cap and every exit path. `Recording.engine` is the discriminator, and the
 * publish (`.part` -> fsync -> `linkSync`) is shared, so both engines write the
 * same way and a reported path is a complete file either way.
 *
 * THE ENCODER IS A CHILD PROCESS of the app (`DevTools Media Encoding Service`),
 * one per recording. `MAX_CONCURRENT_RECORDINGS` bounds how many run at once;
 * the number is a product decision until QA measures the CPU of two (D6 says so
 * in as many words), and it matters because `MAX_AGENT_TABS` is 8.
 */

/** The UNSIZED capture shape (D14): the ceiling the encoder scales a clip to fit
 * inside, a frame rate it sustains on a hidden view, and no audio. A
 * `record_start` carrying `width`/`height` replaces the ceiling with a real
 * viewport (see `sizeOf`); omitting them keeps this behaviour exactly. */
export const RECORD_WIDTH = 1280;
export const RECORD_HEIGHT = 720;
export const RECORD_FPS = 10;

/** The agent-tunable size contract (D14/RS1). The 4K ceiling lives in ONE place
 * per side so raising it is a constant change plus docs, not a rewrite. */
export const RECORD_MIN_SIDE = 240;
export const RECORD_MAX_SIDE = 3840;
export const RECORD_MAX_PIXELS = 3840 * 2160;

/** How long a sized start waits for the emulated viewport to be laid out before
 * refusing `record_size`/`not_applied`. The probe measured the page resizing on
 * the next frame. */
export const RECORD_LAYOUT_SETTLE_MS = 2_000;

/** Poll cadence for that wait: the normal case settles on the first check, and a
 * short interval keeps a stuck tab to ~40 round trips, not a spin. */
export const RECORD_LAYOUT_POLL_MS = 50;

/** How long a sized start waits, once the page's own inner size matches, for a
 * frame AT that size to reach the compositor the encoder captures. Bound and
 * poll cadence are separate from the layout wait above on purpose: the two
 * measure different things and either can be the one that fails. */
export const RECORD_FRAME_SETTLE_MS = 2_000;

/** Above this area a clip counts as "large" for the provisional rule below. */
export const RECORD_LARGE_AREA = 1920 * 1080;

/** Provisional until two concurrent 4K encoders are measured: at most ONE
 * recording above 1920x1080 runs at a time. The probe measured 227 % CPU and
 * about 370-390 MB encoder RSS for a single 4K clip (374 MB at 6 s, 389 MB at
 * 30 s; 8K: 778 % / 1.2 GB). Lower the value or drop the rule when that
 * measurement lands; it is not wire contract. */
export const MAX_CONCURRENT_LARGE_RECORDINGS = 1;

/** The longest single path component, in bytes, the filesystems we run on allow. */
const MAX_NAME_BYTES = 255;

/** How long a recording runs before the host stops it (D6). `max_duration_s`
 * must be inside `1..RECORD_MAX_DURATION_S`; the default is the product's
 * answer for "long enough for a demo, short enough to stay a few MB". */
export const RECORD_DEFAULT_DURATION_S = 120;
export const RECORD_MAX_DURATION_S = 600;

/** The most this host will write for one clip (D6). The harness may ask for
 * less — a scratchpad destination is capped at the scratchpad's own 32 MiB
 * write limit — and never for more. */
export const RECORD_MAX_BYTES = 64 * 1024 * 1024;

/** How many recordings may run at once, app-wide (D6). */
export const MAX_CONCURRENT_RECORDINGS = 2;

/** `Page.startScreenRecording` launches the encoder utility process, so its
 * budget is the attach class rather than the read class. `record_stop`'s 20 s
 * covers the flush Chromium performs while finalizing the stream. */
export const RECORD_START_DEADLINE_MS = 20_000;
export const RECORD_STOP_DEADLINE_MS = 20_000;

/** The whole stop, read loop included, stays under the harness's 60 s command
 * budget (D8) with room to answer: 45 s here, 60 s there, and the client's
 * timeout derives from the same table. */
export const RECORD_STOP_BUDGET_MS = 45_000;

/** How long a REPLACE waits for the old recorder to stop (D7's abort-and-discard
 * applied to a tab whose attachment survives). Chromium refuses a second
 * `Page.startScreenRecording` with "Screencast is already active" while the old
 * recorder is live — measured on Electron 45.1.0 — so discarding the old state
 * without stopping the stream would make a hand-over impossible. */
export const RECORD_ABORT_DEADLINE_MS = 2_000;

/**
 * Minimum settle window between `Page.startScreenRecording` and
 * `Page.stopScreenRecording` on the same tab.
 *
 * WHY THIS EXISTS (proven live against Electron 45.1.0 / Chromium 156):
 * `Page.startScreenRecording` constructs `content::WebContentsVideoCaptureDevice`
 * and posts `base::SequenceBound<content::WebContentsFrameTracker>::Construct`
 * onto `CrBrowserMain` carrying a raw `base::Unretained(cursor_controller_)`
 * pointer, then resolves the CDP reply immediately. Sending
 * `Page.stopScreenRecording` before `CrBrowserMain` drains that queued
 * `Construct` task synchronously destroys `WebContentsVideoCaptureDevice`,
 * triggering `UnretainedDanglingRawPtrDetectedCrash` (`SIGTRAP`) and killing
 * the entire desktop app (0 ms crashed 100%; >= 50 ms survived 18/18 cycles).
 * 250 ms gives a 5x safety margin above the measured drain time.
 */
export const RECORD_START_STOP_SETTLE_MS = 250;

/** One `IO.read` page. 1 MiB is the size the probe measured as reliable, and it
 * keeps the decoded copy of a page small enough for the main process. */
export const RECORD_READ_BYTES = 1024 * 1024;

/** Chromium 153 added `Page.startScreenRecording` (D9). A build below it cannot
 * be asked, and the protocol schema does not list the command, so the version is
 * the first classifier and Chromium's own message the second. */
const RECORD_FIRST_CHROMIUM_MAJOR = 153;

/** `quality` on `record_start`: `"standard"` is the AV1 path this file was written
 * for, `"high"` is the H.264 screencast path (D15). */
export type RecordQuality = "standard" | "high";
type RecordEngine = RecordQuality;

/** One running recording. */
interface Recording {
	/** `requesterOf(...)`: `session:<id>`, or the request id when the caller
	 * supplied no session identity. */
	owner: string;
	contents: CdpContents;
	cdp: BrowserActionContext["cdp"];
	/** The absolute path the harness approved. Published to, never replaced. */
	path: string;
	/** `<dir>/.<name>.part`: the inode bytes are written to before the publish. */
	partPath: string;
	startedAt: number;
	maxBytes: number;
	maxDurationS: number;
	/** The confirmed size of a sized recording. Both are absent on the unsized
	 * path, which reports no width/height. */
	width?: number;
	height?: number;
	/** The tab viewport this recording owns: absent when it installed no override,
	 * and the token its exits must present before clearing (see
	 * `viewportOverrides`, review M1). */
	viewportToken?: object;
	/** The auto-stop timer. Cleared by every exit path. */
	timer: ReturnType<typeof setTimeout> | undefined;
	/** The one finalize in flight, shared by the timer and a `record_stop` that
	 * arrives while it runs, so the stream is stopped exactly once. */
	finishing: Promise<Record<string, unknown>> | null;
	/** Set by `abortRecording`: a finalize that lands afterwards must not write a
	 * settled result over the abort. */
	aborted: boolean;
	/** Which engine captures this clip (D21). `"high"` owns `encoder`. */
	engine: RecordEngine;
	/** The high-quality session: screencast subscription, encoder window, buffered
	 * chunks. Every exit path disposes it (`abortRecording`, `endReplaced`). */
	encoder?: HqSession;
	/** Why the clip ended, when something other than the caller decided: the byte
	 * cap sets `"max_bytes"` before it finalises. */
	stopReason?: "stop" | "max_duration" | "max_bytes";
	/** Background liveness hold spanning the recording's lifetime so long clips
	 * on unpresented tabs stay unthrottled past the idle grace window. */
	releaseLiveness?: () => void;
}

/** Idempotently releases the background liveness hold owned by `recording`. */
function releaseRecordingLiveness(recording: Recording): void {
	const release = recording.releaseLiveness;
	if (!release) return;
	recording.releaseLiveness = undefined;
	release();
}

/**
 * What a later `record_stop` can be answered with after the recording is gone.
 *
 * Two outcomes and no third: a finished result the caller has not collected
 * yet, or the typed failure that ended it. The failure is stored as the error
 * itself rather than as a string so a `record_too_large` auto-stop still reaches
 * the agent as `record_too_large`.
 */
type Settled = { owner: string } & (
	| { result: Record<string, unknown> }
	| { error: BrowserHostError }
);

const recordings = new Map<number, Recording>();

/** Whether a recording is running on this view. The presence overlay is
 * rendered on a tab nobody is watching exactly when this is true: showing the
 * agent's pointer is what a recording of its work is for. */
export function recordingActive(webContentsId: number): boolean {
	return recordings.has(webContentsId);
}
const settled = new Map<number, Settled>();
/**
 * Slots taken by starts that have passed the cap check but not yet registered.
 *
 * The check and the registration are separated by `await`s (attach, then the CDP
 * start), so four starts that arrive together all read `recordings.size === 0`
 * and all proceed — the cap held only for calls that happened to serialise
 * (review M1). A reservation is taken SYNCHRONOUSLY with the path it will write,
 * which also makes a duplicate path impossible before either start registers.
 * Key is a token; value is the absolute path and whether the start is LARGE for
 * the provisional one-large-at-a-time rule (RS5), so four simultaneous sized
 * starts cannot all see the same count.
 */
const reservations = new Map<
	string,
	{
		webContentsId: number;
		path: string;
		cancelled: boolean;
		/** Why `abortRecording` cancelled this start: a provider prompt is answered
		 * differently from a released tab (see `recordStart`). */
		cancelReason?: string;
		large: boolean;
		/** A high-quality start's teardown, registered before its first `await` so an
		 * abort that lands while the encoder window is still opening can destroy it. */
		dispose?: () => void;
	}
>();
/**
 * The viewport override each tab currently carries, keyed by view id.
 *
 * A sized start installs one and every exit path clears it, but those exits belong
 * to DIFFERENT recordings: a finalize, abort or replace of a displaced recording
 * can land after a successor has installed its own override on the same tab.
 * Clearing then would leave the live recording at a size nobody asked for, so a
 * clear only acts while its own token is still the tab's (review M1). The claim
 * happens BEFORE the CDP call, so a clear that interleaves with an install sees
 * itself superseded rather than racing the set.
 */
const viewportOverrides = new Map<number, object>();

interface ScreenRecordingSettleGate {
	startedAt: number;
	settled: boolean;
	timer: ReturnType<typeof setTimeout>;
	promise: Promise<void>;
	resolve: () => void;
}

/**
 * Tracks when `Page.startScreenRecording` began on each tab so any immediate
 * `Page.stopScreenRecording` waits out `RECORD_START_STOP_SETTLE_MS` before
 * tearing down Chromium's `WebContentsVideoCaptureDevice`.
 */
const screenRecordingStartedAt = new Map<number, number>();
const screenRecordingSettle = new Map<number, ScreenRecordingSettleGate>();

function clearScreenRecordingStart(webContentsId: number): void {
	screenRecordingStartedAt.delete(webContentsId);
	const gate = screenRecordingSettle.get(webContentsId);
	if (gate) {
		clearTimeout(gate.timer);
		gate.settled = true;
		screenRecordingSettle.delete(webContentsId);
		gate.resolve();
	}
}

function markScreenRecordingStart(webContentsId: number): void {
	clearScreenRecordingStart(webContentsId);
	const startedAt = Date.now();
	screenRecordingStartedAt.set(webContentsId, startedAt);
	let resolveGate!: () => void;
	const promise = new Promise<void>((resolve) => {
		resolveGate = resolve;
	});
	const gate: ScreenRecordingSettleGate = {
		startedAt,
		settled: false,
		timer: undefined as unknown as ReturnType<typeof setTimeout>,
		promise,
		resolve: resolveGate,
	};
	gate.timer = setTimeout(() => {
		gate.settled = true;
		if (screenRecordingSettle.get(webContentsId) === gate) {
			screenRecordingSettle.delete(webContentsId);
			screenRecordingStartedAt.delete(webContentsId);
		}
		gate.resolve();
	}, RECORD_START_STOP_SETTLE_MS);
	gate.timer.unref?.();
	screenRecordingSettle.set(webContentsId, gate);
}

/**
 * Wait until at least `settleMs` has elapsed since `Page.startScreenRecording`
 * on `webContentsId`, then clear the tracked timestamp before sending
 * `Page.stopScreenRecording`.
 *
 * Uses the start-time settle timer for the default window (re-reffed while an
 * active caller awaits it so Node's event loop stays alive, while un-stopped
 * recordings remain unref'd); custom `settleMs` overrides fall back to
 * remaining wall-clock time.
 */
export async function waitForScreenRecordingStartSettle(
	webContentsId: number,
	settleMs = RECORD_START_STOP_SETTLE_MS,
): Promise<void> {
	const startedAt = screenRecordingStartedAt.get(webContentsId);
	if (startedAt === undefined || settleMs <= 0) {
		clearScreenRecordingStart(webContentsId);
		return;
	}
	const gate = screenRecordingSettle.get(webContentsId);
	if (settleMs === RECORD_START_STOP_SETTLE_MS && gate) {
		if (!gate.settled) {
			gate.timer.ref?.();
			await gate.promise;
		}
		if (screenRecordingStartedAt.get(webContentsId) === startedAt) {
			clearScreenRecordingStart(webContentsId);
		}
		return;
	}
	const remaining = settleMs - (Date.now() - startedAt);
	if (remaining > 0) {
		await new Promise<void>((resolve) => {
			setTimeout(resolve, remaining);
		});
	}
	if (screenRecordingStartedAt.get(webContentsId) === startedAt) {
		clearScreenRecordingStart(webContentsId);
	}
}

function notActive(): BrowserHostError {
	return new BrowserHostError(
		"internal",
		"no recording is running on this tab for this requester; start one with record_start",
		{ reason: "record_not_active" },
	);
}

/** The refusal a finalize raises when an abort (DevTools detach, replace) lands
 * while it is reading or publishing. */
function abortedWhileSaving(): BrowserHostError {
	return new BrowserHostError(
		"internal",
		"the recording was discarded while it was being saved; nothing was written",
		{ reason: "record_aborted" },
	);
}

function typedFailure(error: unknown): BrowserHostError {
	if (error instanceof BrowserHostError) return error;
	return new BrowserHostError(
		"internal",
		error instanceof Error ? error.message : String(error),
		{ reason: "record_failed" },
	);
}

/**
 * The Chromium major this process is running, or 0 when it cannot be read.
 *
 * Read from `process.versions.chrome` because that is the one fact available
 * without asking the target anything, and asking is exactly what may be
 * impossible: a missing command answers with an error whose text is unverified
 * on 152 (D9).
 */
function chromiumMajor(): number {
	const version = process.versions.chrome ?? "";
	const major = Number.parseInt(version.split(".")[0] ?? "", 10);
	return Number.isFinite(major) ? major : 0;
}

/** A refusal that must arrive before any CDP call: the path is the approval's
 * subject, so it is checked before the tab is touched. */
function pathRefusal(path: string, detail: string): BrowserHostError {
	return new BrowserHostError("internal", detail, {
		reason: "record_path",
		path,
	});
}

/**
 * Apply D5's host-side invariants to the approved path.
 *
 * These repeat what Python already decided, and that repetition is the point:
 * the host is the trust boundary for the one thing it does with the value — a
 * write. A path that is relative, not an `.mp4`, under a directory this process
 * cannot write, or already present (in any form, symlinks included: `lstat`)
 * is refused here, before the encoder is started.
 */
function preflightPath(params: Record<string, unknown>): string {
	const path = stringParam(params, "path");
	if (!path) {
		throw pathRefusal(
			"",
			"record_start requires the harness-chosen output path: an absolute path ending in .mp4",
		);
	}
	if (!isAbsolute(path)) {
		throw pathRefusal(path, `the recording path must be absolute: ${path}`);
	}
	const name = basename(path);
	if (!name.toLowerCase().endsWith(".mp4") || name.length === ".mp4".length) {
		throw pathRefusal(path, `the recording path must end in .mp4: ${path}`);
	}
	// The part file is `.<name>.part`, which is 6 bytes longer than the name the
	// approval carries. A name that fits as the final path but not as the part
	// would be accepted here and lose the whole clip at stop (ENAMETOOLONG), so
	// the longer of the two is what is checked. 255 bytes is the per-component
	// limit on APFS, ext4 and NTFS alike.
	if (Buffer.byteLength(`.${name}.part`, "utf8") > MAX_NAME_BYTES) {
		throw pathRefusal(
			path,
			`the recording file name is too long: it must be at most ${MAX_NAME_BYTES - 6} bytes, so that its temporary ".part" file also fits`,
		);
	}
	const dir = dirname(path);
	let parentIsDirectory = false;
	try {
		parentIsDirectory = statSync(dir).isDirectory();
	} catch {
		parentIsDirectory = false;
	}
	if (!parentIsDirectory) {
		throw pathRefusal(
			path,
			`the recording path's parent directory does not exist or is not a directory: ${dir}`,
		);
	}
	try {
		accessSync(dir, fsConstants.W_OK);
	} catch {
		throw pathRefusal(
			path,
			`the recording path's parent directory is not writable: ${dir}`,
		);
	}
	let present = true;
	try {
		lstatSync(path);
	} catch {
		present = false;
	}
	if (present) {
		throw pathRefusal(
			path,
			`the recording path already exists and is never overwritten: ${path}`,
		);
	}
	return path;
}

/** D6's duration cap, in seconds. */
function durationOf(params: Record<string, unknown>): number {
	const raw = params.max_duration_s;
	if (raw === undefined) return RECORD_DEFAULT_DURATION_S;
	const seconds = Number(raw);
	if (
		!Number.isInteger(seconds) ||
		seconds < 1 ||
		seconds > RECORD_MAX_DURATION_S
	) {
		throw new BrowserHostError(
			"internal",
			`record_start max_duration_s takes WHOLE SECONDS only: give an integer from 1 to ${RECORD_MAX_DURATION_S}. Nothing was started.`,
			{ reason: "record_failed", param: "max_duration_s" },
		);
	}
	return seconds;
}

/** D6's byte cap. The harness may lower it (a scratchpad destination) and may
 * not raise it past this host's own ceiling. */
function maxBytesOf(params: Record<string, unknown>): number {
	const raw = params.max_bytes;
	if (raw === undefined) return RECORD_MAX_BYTES;
	const bytes = Number(raw);
	if (!Number.isInteger(bytes) || bytes < 1 || bytes > RECORD_MAX_BYTES) {
		throw new BrowserHostError(
			"internal",
			`record_start max_bytes must be a whole number of bytes from 1 to ${RECORD_MAX_BYTES}; nothing was started`,
			{ reason: "record_failed", param: "max_bytes" },
		);
	}
	return bytes;
}

interface RecordSize {
	width: number;
	height: number;
}

/**
 * D15's `quality`: absent and `"standard"` are the same request, and anything else
 * is refused before a single CDP call. The refusal is tagged `record_quality`, the
 * capability's own name, with `why: "value"`, so the harness renders its own copy.
 */
function qualityOf(params: Record<string, unknown>): RecordQuality {
	const raw = params.quality;
	if (raw === undefined || raw === null || raw === "standard") {
		return "standard";
	}
	if (raw === "high") return "high";
	throw new BrowserHostError(
		"internal",
		`record_start quality must be "standard" or "high": got ${JSON.stringify(raw)}. Nothing was started.`,
		{ reason: "record_quality", param: "quality", why: "value" },
	);
}

/** A refusal that must arrive before any side effect, tagged with the field and
 * the cause so Python can render its own copy (RS2). */
function sizeRefusal(
	why: "incomplete" | "range" | "odd" | "area" | "visible" | "not_applied",
	param: "width" | "height" | "size",
	detail: string,
): BrowserHostError {
	return new BrowserHostError("internal", `${detail} Nothing was started.`, {
		reason: "record_size",
		param,
		why,
	});
}

/**
 * D14's agent-tunable size, or null for the fixed ceiling.
 *
 * Both or neither: a lone `height` is a half-expressed request, not a request
 * for a default width. Even sides are required because the encoder's chroma
 * planes are half resolution; the area cap allows 2160x3840 portrait while
 * refusing 3840x3840. Every refusal names the bound and says nothing started.
 */
function sizeOf(params: Record<string, unknown>): RecordSize | null {
	const hasWidth = params.width !== undefined;
	const hasHeight = params.height !== undefined;
	if (!hasWidth && !hasHeight) return null;
	if (!hasWidth || !hasHeight) {
		const missing = hasWidth ? "height" : "width";
		throw sizeRefusal(
			"incomplete",
			missing,
			`record_start width and height must be given together; ${missing} is missing.`,
		);
	}
	const width = Number(params.width);
	const height = Number(params.height);
	if (!Number.isInteger(width) || !Number.isInteger(height)) {
		const param = Number.isInteger(width) ? "height" : "width";
		throw sizeRefusal(
			"range",
			param,
			`record_start width and height must be whole numbers of pixels: got ${String(params.width)}x${String(params.height)}.`,
		);
	}
	if (width % 2 !== 0 || height % 2 !== 0) {
		const param = width % 2 !== 0 ? "width" : "height";
		throw sizeRefusal(
			"odd",
			param,
			`record_start ${param} must be even, because the encoder's chroma planes are half resolution: got ${width}x${height}.`,
		);
	}
	if (
		width < RECORD_MIN_SIDE ||
		width > RECORD_MAX_SIDE ||
		height < RECORD_MIN_SIDE ||
		height > RECORD_MAX_SIDE
	) {
		const param =
			width < RECORD_MIN_SIDE || width > RECORD_MAX_SIDE ? "width" : "height";
		throw sizeRefusal(
			"range",
			param,
			`record_start ${param} must be from ${RECORD_MIN_SIDE} to ${RECORD_MAX_SIDE} pixels: got ${width}x${height}.`,
		);
	}
	if (width * height > RECORD_MAX_PIXELS) {
		throw sizeRefusal(
			"area",
			"size",
			`record_start ${width}x${height}: the area is larger than ${RECORD_MAX_SIDE}x${RECORD_MAX_PIXELS / RECORD_MAX_SIDE} (${RECORD_MAX_PIXELS} pixels), which is this host's ceiling.`,
		);
	}
	return { width, height };
}

/** True when a size is above 1080p's area, the provisional large-clip rule. */
function isLarge(size: RecordSize): boolean {
	return size.width * size.height > RECORD_LARGE_AREA;
}

/** The same rule for a recording or a start that may be unsized. */
function isLargeRecording(recording: {
	width?: number;
	height?: number;
}): boolean {
	const size = sizeOfRecording(recording);
	return size !== null && isLarge(size);
}

/** The confirmed size of a recording, or null when it used the ceiling. */
function sizeOfRecording(recording: {
	width?: number;
	height?: number;
}): RecordSize | null {
	return recording.width === undefined || recording.height === undefined
		? null
		: { width: recording.width, height: recording.height };
}

/** The page's own inner size, in CSS pixels, from a `Runtime.evaluate` answer,
 * or null when the answer is not a pair of numbers. */
function sizeFromValue(value: unknown): RecordSize | null {
	if (!Array.isArray(value) || value.length !== 2) return null;
	const width = Number(value[0]);
	const height = Number(value[1]);
	if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
	return { width: Math.round(width), height: Math.round(height) };
}

/**
 * The page's own inner size, in CSS pixels, or null when the answer is not a
 * pair of numbers.
 *
 * WHY `window.innerWidth` AND NOT `Page.getLayoutMetrics`: that command's
 * `cssLayoutViewport.clientWidth` EXCLUDES the scrollbar, so a page tall enough
 * to scroll reports 1905 for a 1920-wide override and a start that worked was
 * refused `not_applied` after the 2 s wait (measured on Electron 45.1.0, review
 * m1). `innerWidth`/`innerHeight` are what the page sees, scrollbar included,
 * which is the surface the encoder captures.
 */
async function innerViewport(
	cdp: BrowserActionContext["cdp"],
	contents: CdpContents,
): Promise<RecordSize | null> {
	const answer = await cdp.send<{ result?: { value?: unknown } }>(
		contents,
		"Runtime.evaluate",
		{
			expression: "[window.innerWidth, window.innerHeight]",
			returnByValue: true,
		},
		{ deadlineMs: CDP_DEADLINE_MS },
	);
	return sizeFromValue(answer?.result?.value);
}

/** Whether a failed `Runtime.evaluate` is a state these waits can poll through.
 *
 * TWO FAILURES ARE THE ANSWER, NOT A "NOT YET": a destroyed view is refused
 * `tab_closed` by `send` before a command leaves, and a view DevTools has taken
 * answers `debugger_conflict` (`cdp.ts` `sendTo`). Neither can heal inside a
 * two-second poll, so retrying either only hides the real cause behind the
 * wait's own `not_applied` — a `record_size` refusal for a tab that is gone.
 *
 * EVERYTHING ELSE STAYS RETRYABLE, and `deadline`'s own stall (`internal`) is
 * the case that must stay: a promise that has not settled is exactly what the
 * window exists for. */
function isWaitableEvaluateFailure(error: unknown): boolean {
	if (!(error instanceof BrowserHostError)) return true;
	return error.code !== "tab_closed" && error.code !== "debugger_conflict";
}

/** Wait until the emulated viewport is the one that was asked for, or refuse.
 * Polling reads the page's own layout, not a value this process wrote: the
 * override can be accepted while the renderer has not laid out yet.
 *
 * A TRANSIENT `Runtime.evaluate` FAILURE IS A "NOT YET": during a navigation the
 * tab answers `Cannot get default execution context` (or "Cannot find default
 * execution context") until the new document exists, and that is a start racing
 * a load, not a start that cannot resize. Treating it as the answer made the
 * whole start fail with a raw CDP error instead of waiting out the poll window
 * (review n-A).
 *
 * The answer is the REQUESTED size: the poll passes only on an exact match, so
 * reporting the request is reporting the measurement, and the echoed width and
 * height stay the round numbers the caller asked for. */
async function waitForViewport(
	cdp: BrowserActionContext["cdp"],
	contents: CdpContents,
	size: RecordSize,
): Promise<RecordSize> {
	const deadline = Date.now() + RECORD_LAYOUT_SETTLE_MS;
	for (;;) {
		let measured: RecordSize | null = null;
		try {
			measured = await innerViewport(cdp, contents);
		} catch (error) {
			// See the note above: the poll owns this window, so it retries what a
			// later poll can answer. A dead tab or a DevTools hand-over cannot be.
			if (!isWaitableEvaluateFailure(error)) throw error;
			measured = null;
		}
		if (
			measured &&
			measured.width === size.width &&
			measured.height === size.height
		) {
			return size;
		}
		if (Date.now() >= deadline) {
			throw sizeRefusal(
				"not_applied",
				"size",
				`record_start could not apply ${size.width}x${size.height} to the tab's viewport within ${RECORD_LAYOUT_SETTLE_MS / 1000} s.`,
			);
		}
		await new Promise((resolveWait) =>
			setTimeout(resolveWait, RECORD_LAYOUT_POLL_MS),
		);
	}
}

/** Two `requestAnimationFrame` callbacks, resolved with the inner size the tab
 * reports at that point. The first callback runs after the resized frame has
 * been laid out and painted, the second after that frame has been handed to the
 * compositor — which is the surface the encoder captures. */
const FRAME_SETTLE_EXPRESSION =
	"new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve([window.innerWidth, window.innerHeight]))); })";

/**
 * Wait until the tab has DRAWN a frame at the size the layout poll confirmed.
 *
 * WHY THE POLL IS NOT ENOUGH (QA Q1): `window.innerWidth` reports the override
 * as soon as the renderer is told about it, but `Page.startScreenRecording`
 * captures the COMPOSITOR's surface. Starting the instant the numbers matched
 * left the encoder's first frames holding the PREVIOUS 1280x720 raster — the
 * old layout stretched across a 3840x2160 clip, and a 1280x720 patch on black
 * at 2160x3840 and 3840x1080 — while the clip was coded at the requested size
 * and its LAST frame was right (measured 2026-11-02 on Electron 45.1.0, QA Q1).
 *
 * WHY `requestAnimationFrame` AND NOT A TIMER: a timer waits a guessed number
 * of milliseconds for work whose duration depends on the size and the machine
 * (500 ms was enough in the probe, but only because it is far longer than the
 * three-frame path it was really waiting for). rAF callbacks are driven by the
 * compositor's BeginFrames, so two of them mean what this wait means: a frame
 * exists. Measured on the real hidden view: 8-14 ms per pair, and the first
 * frame carried the requested size in 8 of 8 runs at each of 3840x2160,
 * 2160x3840 and 1920x1080, against 3 of 3 stale at 2160x3840 with no wait.
 *
 * THIS WAIT ONLY RUNS ON A HIDDEN VIEW BECAUSE `attach` TURNS ON FOCUS
 * EMULATION: neither callback arrives on a view the app never raises until
 * `Emulation.setFocusEmulationEnabled` (`cdp.ts` `attach`) has made the page
 * believe it is focused; the same evaluate never replied within 2.5 s without
 * it. The wait therefore depends on that call, not on the view being visible.
 *
 * A view that never draws one is refused `record_size`/`not_applied` by the
 * caller: a clip whose first frame is the old layout is a wrong clip, not a
 * slow one. */
async function waitForCompositedFrame(
	cdp: BrowserActionContext["cdp"],
	contents: CdpContents,
	size: RecordSize,
): Promise<void> {
	// Hidden views do not fire `requestAnimationFrame` without focus emulation
	// (measured: 2.5 s timeout without it). Acquire it transiently for this wait
	// now that `cdp.attach()` no longer leaves focus emulation enabled at rest.
	const run = async (): Promise<void> => {
		const deadline = Date.now() + RECORD_FRAME_SETTLE_MS;
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			let measured: RecordSize | null = null;
			try {
				const answer = await cdp.send<{ result?: { value?: unknown } }>(
					contents,
					"Runtime.evaluate",
					{
						expression: FRAME_SETTLE_EXPRESSION,
						awaitPromise: true,
						returnByValue: true,
					},
					{ deadlineMs: remaining },
				);
				measured = sizeFromValue(answer?.result?.value);
			} catch (error) {
				// A promise that never settles, and a document that is being replaced,
				// both land here; the loop's deadline is what decides. A tab that is gone
				// or in DevTools' hands cannot draw again, so its own error is the answer
				// rather than a `not_applied` two seconds later.
				if (!isWaitableEvaluateFailure(error)) throw error;
				measured = null;
			}
			if (
				measured &&
				measured.width === size.width &&
				measured.height === size.height
			) {
				return;
			}
			await new Promise((resolveWait) =>
				setTimeout(resolveWait, RECORD_LAYOUT_POLL_MS),
			);
		}
		throw sizeRefusal(
			"not_applied",
			"size",
			`record_start applied ${size.width}x${size.height} to the tab's viewport, but the tab did not draw a frame at that size within ${RECORD_FRAME_SETTLE_MS / 1000} s.`,
		);
	};
	return cdp.withFocusEmulation
		? cdp.withFocusEmulation(contents, run, { skipIfFocused: true })
		: run();
}

/** Apply one recording's override and claim the tab's viewport for it.
 * Returns the token every later clear for that recording must present. */
async function installViewport(
	cdp: BrowserActionContext["cdp"],
	contents: CdpContents,
	size: RecordSize,
): Promise<object> {
	const token: object = {};
	viewportOverrides.set(contents.id, token);
	try {
		await cdp.send(
			contents,
			"Emulation.setDeviceMetricsOverride",
			{
				width: size.width,
				height: size.height,
				deviceScaleFactor: 1,
				mobile: false,
			},
			{ deadlineMs: CDP_DEADLINE_MS },
		);
	} catch (error) {
		// The claim outlived no override: drop it before the start's own failure
		// path looks for a token it never received.
		if (viewportOverrides.get(contents.id) === token) {
			viewportOverrides.delete(contents.id);
		}
		throw error;
	}
	return token;
}

/** Drop a viewport override, best effort.
 *
 * ONLY THE RECORDING THAT INSTALLED IT MAY CLEAR IT: a finalize, abort or replace
 * belonging to a displaced recording reaches here after its successor has
 * installed its own override, and clearing then would leave the live recording at
 * an unrequested size (review M1). The token is checked synchronously, before any
 * await, so a superseded clear never issues a command at all.
 *
 * Bounded and swallowed on purpose otherwise: this runs on detach, tab close and
 * failure paths whose original error is the answer, and an emulation clear that
 * cannot reach a dying session must never replace it. A session that is gone
 * drops its override by itself. */
async function clearViewport(
	cdp: BrowserActionContext["cdp"],
	contents: CdpContents,
	token: object,
): Promise<void> {
	if (viewportOverrides.get(contents.id) !== token) return;
	viewportOverrides.delete(contents.id);
	// A DESTROYED VIEW ENDS THIS PATH WITHOUT A CDP CALL. `send` answers a
	// destroyed view by calling `forget`, whose `dropCaptures` calls
	// `abortRecording`, which is where this clear came from — so asking recursed
	// until the stack went (depth ~870, RangeError; review m2). The session's
	// override dies with its debugger session.
	if (contents.isDestroyed()) return;
	try {
		await cdp.send(
			contents,
			"Emulation.clearDeviceMetricsOverride",
			{},
			{ deadlineMs: CDP_DEADLINE_MS },
		);
	} catch {
		// Best effort: see above.
	}
}

/** The cap in the words the refusal uses: MiB for a sane cap, KiB for a test-sized
 * one, so "larger than 0 MiB" can never be the only thing a reader sees. */
function capWords(bytes: number): string {
	return bytes >= 1024 * 1024
		? `${Math.floor(bytes / (1024 * 1024))} MiB`
		: `${Math.round(bytes / 1024)} KiB`;
}

/** D9's start-error taxonomy: version first, then Chromium's own text. */
function classifyStartFailure(error: unknown): BrowserHostError {
	// The pool's capture backstop already answered with the typed prompt
	// refusal; re-wording it as an engine failure would send the agent to
	// "update the desktop app" for a password manager on screen.
	if (
		error instanceof BrowserHostError &&
		error.data?.reason === AUTH_REQUEST_REFUSAL_REASON
	)
		return error;
	const message = error instanceof Error ? error.message : String(error);
	const major = chromiumMajor();
	if (major > 0 && major < RECORD_FIRST_CHROMIUM_MAJOR) {
		return new BrowserHostError(
			"internal",
			`the desktop app's browser engine (Chromium ${major}) has no video recording; it needs Chromium ${RECORD_FIRST_CHROMIUM_MAJOR} or newer. Update the desktop app and retry. Screenshots still work. Nothing was written.`,
			{ reason: "record_unsupported", chromium: major },
		);
	}
	if (/AV1\/libaom|libaom/i.test(message)) {
		return new BrowserHostError(
			"internal",
			"this browser engine build cannot encode AV1, which video recording needs. Nothing was written.",
			{ reason: "record_av1_unavailable", detail: message },
		);
	}
	if (
		/not found|wasn't found|was not found|unknown method|-32601/i.test(message)
	) {
		return new BrowserHostError(
			"internal",
			`this browser engine has no video recording (${message}); it needs Chromium ${RECORD_FIRST_CHROMIUM_MAJOR} or newer. Nothing was written.`,
			{ reason: "record_unsupported", detail: message },
		);
	}
	// Chromium's own refusal is the most useful sentence available, so it is
	// carried verbatim rather than summarised (D9).
	return new BrowserHostError("internal", message, {
		reason: "record_failed",
	});
}

/**
 * The result shape of both methods, from one place so the two cannot drift.
 *
 * An UNSIZED clip reports no width/height: `RECORD_WIDTH`/`RECORD_HEIGHT` are
 * only the ceiling handed to Chromium, the clip is scaled to fit inside it, and
 * a presented 1380x868 view measured 1144x720. A SIZED clip reports the size the
 * layout poll confirmed, because that is a claim this host measured, not the
 * ceiling it asked for.
 */
function captureShape(size?: RecordSize | null): Record<string, unknown> {
	return {
		fps: RECORD_FPS,
		container: "mp4",
		codec: "av1",
		...(size ? { width: size.width, height: size.height } : {}),
	};
}

/** The high-quality counterpart: always H.264 and always MEASURED, because the
 * encoder is configured from the frames it was actually given, so even an unsized
 * clip knows its size (D15). */
function highShape(session: HqSession): Record<string, unknown> {
	return {
		fps: session.fps,
		container: "mp4",
		codec: session.codec,
		width: session.width,
		height: session.height,
	};
}

/**
 * Read the stream into the part file, or refuse.
 *
 * The loop asks for `min(page, remaining + 1)` bytes: paging keeps the decoded
 * copy to 1 MiB (it is written out as each page arrives, never accumulated),
 * and the extra byte is what makes the cap PROVEN rather than inferred from a
 * page that happened to fit exactly (D5/D6). `offset` is deliberately not sent
 * — Chromium's stream position advances with each read, and a delete-on-close
 * stream may not support seeking at all.
 */
async function readStream(
	recording: Recording,
	handle: string,
	budgetAt: number,
	fd: number,
): Promise<number> {
	let bytes = 0;
	for (;;) {
		if (recording.aborted) throw abortedWhileSaving();
		if (Date.now() > budgetAt) {
			throw new BrowserHostError(
				"internal",
				`the recording did not finish within ${RECORD_STOP_BUDGET_MS / 1000} s; nothing was saved`,
				{ reason: "record_failed" },
			);
		}
		const remaining = recording.maxBytes - bytes;
		const page = await recording.cdp.send<{
			data?: string;
			base64Encoded?: boolean;
			eof?: boolean;
		}>(
			recording.contents,
			"IO.read",
			{ handle, size: Math.min(RECORD_READ_BYTES, remaining + 1) },
			{ deadlineMs: CDP_DEADLINE_MS },
		);
		const data = typeof page?.data === "string" ? page.data : "";
		const chunk = data
			? Buffer.from(data, page?.base64Encoded === false ? "utf8" : "base64")
			: Buffer.alloc(0);
		if (chunk.length > 0) {
			writeSync(fd, chunk);
			bytes += chunk.length;
		}
		if (bytes > recording.maxBytes) {
			const atSize = sizeOfRecording(recording);
			throw new BrowserHostError(
				"internal",
				`the recording is larger than ${capWords(recording.maxBytes)}${atSize ? ` at ${atSize.width}x${atSize.height}` : ""}; nothing was saved. Record a shorter span (timeout_s) and retry.`,
				{ reason: "record_too_large", max_bytes: recording.maxBytes },
			);
		}
		if (page?.eof === true || chunk.length === 0) break;
	}
	return bytes;
}

/**
 * Publish a finished `.part` to the approved path: a hard link, so it is atomic and
 * cannot replace a file that appeared while the clip was recording. Shared by both
 * engines, which is what keeps "a reported path names a complete clip" one rule.
 */
function publishPart(partPath: string, path: string): void {
	try {
		// `linkSync` fails `EEXIST`, which is the overwrite refusal: the target
		// was absent at start but something claimed the name during the clip.
		linkSync(partPath, path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EEXIST") {
			throw pathRefusal(
				path,
				`the recording path appeared while recording and is never overwritten: ${path}`,
			);
		}
		throw error;
	}
	try {
		unlinkSync(partPath);
	} catch {
		// The clip is published; a stray dotfile is not worth failing a saved
		// recording over.
	}
}

/**
 * Stop the stream, write the approved file, and report what landed.
 *
 * The publish is a hard link from the part inode, so it is atomic and cannot
 * replace a file that appeared while the clip was recording. Every failure path
 * closes the stream and unlinks the part before it throws: a reported path
 * always names a complete clip.
 */
async function runFinalize(
	recording: Recording,
	autoStopped: boolean,
): Promise<Record<string, unknown>> {
	if (recording.engine === "high")
		return runFinalizeHigh(recording, autoStopped);
	const { contents, cdp, path, partPath } = recording;
	const budgetAt = Date.now() + RECORD_STOP_BUDGET_MS;
	let handle = "";
	let fd: number | null = null;
	let createdPart = false;
	let endedAt = recording.startedAt;
	let viewportCleared = false;
	try {
		await waitForScreenRecordingStartSettle(contents.id);
		const stopped = await cdp.send<{ stream?: string }>(
			contents,
			"Page.stopScreenRecording",
			{},
			{ deadlineMs: RECORD_STOP_DEADLINE_MS },
		);
		endedAt = Date.now();
		// AFTER the stop, never before: the last frames must not be rescaled.
		// Restoring here also covers the duration timer, which finalizes without
		// a caller.
		if (recording.viewportToken) {
			await clearViewport(cdp, contents, recording.viewportToken);
			viewportCleared = true;
		}
		handle = typeof stopped?.stream === "string" ? stopped.stream : "";
		if (recording.aborted) throw abortedWhileSaving();
		if (!handle) {
			throw new BrowserHostError(
				"internal",
				"the browser engine returned no recording stream; nothing was saved",
				{ reason: "record_failed" },
			);
		}
		// 0600, as D5 promises for the default directory's files: a clip of a page is
		// the same class of data as a screenshot, and the process umask would
		// otherwise leave it readable by every account on the machine.
		fd = openSync(partPath, "wx", 0o600);
		// From here the part is OURS to delete. A stale `.part` from an earlier
		// crash makes this open throw `EEXIST`, and the failure path must not
		// delete a file this recording never created (review N1).
		createdPart = true;
		const bytes = await readStream(recording, handle, budgetAt, fd);
		if (bytes === 0) {
			throw new BrowserHostError(
				"internal",
				"the recording produced no bytes; nothing was saved",
				{ reason: "record_failed" },
			);
		}
		// An abort that landed during the last page must not publish: it already
		// wrote a tombstone saying nothing was written.
		if (recording.aborted) throw abortedWhileSaving();
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		publishPart(partPath, path);
		return {
			path,
			bytes,
			duration_ms: endedAt - recording.startedAt,
			auto_stopped: autoStopped,
			...captureShape(sizeOfRecording(recording)),
		};
	} catch (error) {
		throw typedFailure(error);
	} finally {
		// A stop that threw never reached the clear above; a later capture on this
		// tab must not inherit an override nobody asked for.
		if (recording.viewportToken && !viewportCleared) {
			await clearViewport(cdp, contents, recording.viewportToken);
		}
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Already closed, or the descriptor went with the failure.
			}
		}
		if (createdPart) {
			try {
				unlinkSync(partPath);
			} catch {
				// The publish already consumed it, or the unlink is not permitted to
				// undo a completed publish — either way the clip is the answer.
			}
		}
		if (handle) {
			try {
				await cdp.send(
					contents,
					"IO.close",
					{ handle },
					{ deadlineMs: CDP_DEADLINE_MS },
				);
			} catch {
				// Chromium drops the stream with the session; a close that cannot
				// complete must not turn a saved clip into an error.
			}
		}
	}
}

/** Write every part, however many `write` calls that takes. */
function writeAll(fd: number, buffer: Buffer): void {
	let offset = 0;
	while (offset < buffer.length) {
		offset += writeSync(fd, buffer, offset, buffer.length - offset);
	}
}

/**
 * The high-quality counterpart of `runFinalize` (D18, D21): the clip is already
 * boxed in memory, so there is no stream to read, only the same `.part` -> fsync ->
 * `linkSync` publish. Nothing has touched the disk until here, which is what keeps
 * "a hard kill leaves no file" true for this engine too.
 *
 * ORDER: stop and drain the encoder (`finish` also stops the screencast, awaited,
 * because this tab survives), THEN restore the viewport, so the last frames are
 * not rescaled; the session is disposed on every path out.
 */
async function runFinalizeHigh(
	recording: Recording,
	autoStopped: boolean,
): Promise<Record<string, unknown>> {
	const { contents, cdp, path, partPath } = recording;
	const session = recording.encoder;
	let fd: number | null = null;
	let createdPart = false;
	let viewportCleared = false;
	try {
		if (!session) throw abortedWhileSaving();
		const clip: HqClip = await session.finish();
		if (recording.viewportToken) {
			await clearViewport(cdp, contents, recording.viewportToken);
			viewportCleared = true;
		}
		if (recording.aborted) throw abortedWhileSaving();
		// 0600 and `wx`, for the reasons the standard path gives.
		fd = openSync(partPath, "wx", 0o600);
		createdPart = true;
		let bytes = 0;
		for (const part of clip.parts) {
			writeAll(fd, part);
			bytes += part.length;
		}
		if (recording.aborted) throw abortedWhileSaving();
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		publishPart(partPath, path);
		return {
			path,
			bytes,
			duration_ms: clip.endedAt - recording.startedAt,
			auto_stopped: autoStopped,
			...highShape(session),
			quality: "high",
			encoder: clip.encoder,
			frames: clip.frames,
			measured_fps: clip.measuredFps,
			avg_bitrate_kbps: clip.avgBitrateKbps,
			stop_reason:
				recording.stopReason ?? (autoStopped ? "max_duration" : "stop"),
		};
	} catch (error) {
		throw typedFailure(error);
	} finally {
		if (recording.viewportToken && !viewportCleared) {
			await clearViewport(cdp, contents, recording.viewportToken);
		}
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Already closed, or the descriptor went with the failure.
			}
		}
		if (createdPart) {
			try {
				unlinkSync(partPath);
			} catch {
				// The publish already consumed it.
			}
		}
		// The window, the subscription and the chunks go with the clip, saved or not.
		session?.dispose();
	}
}

/** Record the outcome once and clear the entry, whichever caller got there
 * first (the duration timer or the agent's own `record_stop`). */
function settle(
	webContentsId: number,
	recording: Recording,
	outcome: { result: Record<string, unknown> } | { error: BrowserHostError },
): void {
	if (recordings.get(webContentsId) === recording) {
		recordings.delete(webContentsId);
	}
	if (recording.timer !== undefined) {
		clearTimeout(recording.timer);
		recording.timer = undefined;
	}
	releaseRecordingLiveness(recording);
	// An aborted recording has already written its own tombstone (or none); a
	// finalize that lands after the abort must not speak for the tab again.
	if (recording.aborted) return;
	settled.set(webContentsId, { owner: recording.owner, ...outcome });
}

/** What ending a stream needs: the attachment and the target, nothing else. */
type Stoppable = Pick<Recording, "cdp" | "contents" | "width" | "height"> & {
	viewportToken?: object;
	/** A high-quality recording's session: its screencast is stopped (awaited, where
	 * the tab survives) instead of `Page.stopScreenRecording` (D21). */
	encoder?: HqSession;
};

/**
 * End a recording that another owner is taking over, without salvaging its bytes.
 *
 * D7's "abort the old recording (discard), start fresh" assumes the old capture
 * can be discarded; measured on Electron 45.1.0, Chromium keeps the media
 * recorder alive until it is stopped, and the next `Page.startScreenRecording`
 * on that target is refused with "Screencast is already active". So the abort is
 * a stop: bounded at 2 s, best effort, and the stream is closed unread — the
 * bytes are thrown away, which is what discard means.
 */
export async function endReplaced(recording: Stoppable): Promise<void> {
	try {
		// The stop has to reach a target the pool still has a session for; on the
		// replace path it does, and on the cancellation path the handle was just
		// forgotten, so the attachment is re-opened best-effort (a closed tab throws
		// and is caught below).
		await recording.cdp.attach(recording.contents).catch(() => undefined);
		if (recording.encoder) {
			// The other engine: there is no recorder or stream, only a screencast
			// Chromium keeps running until it is told to stop. Awaited, bounded, and
			// followed by a dispose that is a no-op when an abort already ran it.
			await recording.encoder.stopCapture(true);
			recording.encoder.dispose();
			return;
		}
		await waitForScreenRecordingStartSettle(recording.contents.id);
		const stopped = await recording.cdp.send<{ stream?: string }>(
			recording.contents,
			"Page.stopScreenRecording",
			{},
			{ deadlineMs: RECORD_ABORT_DEADLINE_MS },
		);
		const handle = typeof stopped?.stream === "string" ? stopped.stream : "";
		if (handle) {
			await recording.cdp
				.send(
					recording.contents,
					"IO.close",
					{ handle },
					{ deadlineMs: RECORD_ABORT_DEADLINE_MS },
				)
				.catch(() => undefined);
		}
	} catch {
		// A session that is already gone cannot be stopped; the start below is where
		// that becomes visible, with Chromium's own words.
	} finally {
		// After the stop attempt, so the discarded frames were captured at the size
		// the request asked for and the tab does not keep it afterwards.
		if (recording.viewportToken) {
			await clearViewport(
				recording.cdp,
				recording.contents,
				recording.viewportToken,
			);
		}
	}
}

/**
 * Discard a recording and END Chromium's recorder for it.
 *
 * The bookkeeping-only abort is right where the handle is already going away
 * (`forget`, `detach`, a closing tab): the session dies with it. It is WRONG where
 * the tab stays alive and attached, because Chromium keeps the media recorder
 * running and the next `Page.startScreenRecording` on that target is refused with
 * "Screencast is already active" (measured; review F1). `endReplaced` is the stop,
 * bounded at `RECORD_ABORT_DEADLINE_MS` per call.
 */
export async function abortAndEnd(
	webContentsId: number,
	reason: string,
): Promise<void> {
	const recording = recordings.get(webContentsId);
	if (!recording) {
		abortRecording(webContentsId, reason);
		return;
	}
	abortRecording(webContentsId, reason);
	await endReplaced(recording);
}

/** The tombstone `detail` of a recording a password manager's prompt ended. */
export const PROMPT_DISCARD_REASON = "passkey_prompt";

/**
 * A password manager's prompt just loaded in this tab (`extensions/
 * auth-request.ts`): DISCARD every recording on it, now.
 *
 * WHAT THIS IS, AND IS NOT. It is a CAPTURE guard and nothing else: the tab is
 * not held and the agent keeps working in it (operator requirement, 2026-11-23),
 * but a clip is the one artefact that would leave the agent holding a video of
 * the prompt after the fact. A screenshot is answered immediately and visibly to
 * a person who is looking at that tab; a recording publishes later, to anyone
 * the session talks to (review R1/Q1, R2/Q2). The pre-engagement boundary is
 * untouched: a provider document only loads in an agent tab after a trusted
 * click into it, so there is nothing to record before that.
 *
 * WHY DISCARD, NOT PAUSE. The default engine is Chromium's in-process recorder
 * (`Page.startScreenRecording`): it encodes the composited surface, prompt frame
 * included, and raises no CDP event that could be filtered, so a paused clip
 * would still carry the prompt to the agent at `record_stop`. The high-quality
 * engine could be paused in principle, but restarting its screencast mid-prompt
 * is exactly the re-encode this guard exists to avoid. So both end here, with a
 * tombstone that tells the owner's `record_stop` why, and nothing is written.
 *
 * Synchronous bookkeeping first (`abortRecording`: aborted flag, timer, encoder
 * window, start reservations), then Chromium's recorder is stopped and its
 * stream closed UNREAD (`endReplaced`). A stop already in flight (`finishing`) is
 * not stopped twice: it sees `aborted` and throws before publishing.
 */
export function discardRecordingForAuthPrompt(webContentsId: number): void {
	const recording = recordings.get(webContentsId);
	const stopping = !!recording?.finishing;
	abortRecording(webContentsId, PROMPT_DISCARD_REASON, {
		tombstone: true,
		explanation:
			"A password manager's prompt opened in this tab, so the recording was discarded to keep the prompt out of it. Nothing was written; the tab is still yours, and a new recording works once the prompt has gone.",
	});
	if (recording && !stopping) void endReplaced(recording);
}

/** Finalize at most once per recording, and share the result. */
function finish(
	webContentsId: number,
	recording: Recording,
	autoStopped: boolean,
): Promise<Record<string, unknown>> {
	if (!recording.finishing) {
		recording.finishing = runFinalize(recording, autoStopped);
		void recording.finishing.then(
			(result) => settle(webContentsId, recording, { result }),
			(error: unknown) =>
				settle(webContentsId, recording, { error: typedFailure(error) }),
		);
	}
	return recording.finishing;
}

/**
 * Start a recording on one tab.
 *
 * Order is the contract: the same-owner refusal and the path/limit checks run
 * before any CDP call, so a refusal costs the tab nothing; the replace of
 * another owner's recording happens only once this start is known to be
 * permitted; and the entry is registered after Chromium accepted, so a start
 * that failed leaves no state a later stop could misread.
 */
export async function recordStart(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const tab = ctx.registry.requireSurface(String(params.tab ?? ""));
	const contents = tab.view.webContents;
	const id = contents.id;
	const owner = requesterOf(params, requestId);
	const active = recordings.get(id);
	if (active) {
		if (active.owner === owner) {
			// `age_ms` is integer milliseconds and is part of the frozen contract: a
			// harness reads it to age the refusal, so a seconds field would be a
			// second contract (review N3).
			const ageMs = Math.max(0, Math.round(Date.now() - active.startedAt));
			throw new BrowserHostError(
				"busy",
				`a recording is already running on this tab for this session: ${active.path} (${Math.round(ageMs / 1000)}s into its ${active.maxDurationS}s cap). Stop it with record_stop before starting another.`,
				{ reason: "record_active", path: active.path, age_ms: ageMs },
			);
		}
	}
	// The size is validated before anything with a side effect: a refusal must
	// cost the tab no CDP call (RS1/RS2).
	const size = sizeOf(params);
	// Same rule for `quality`: an unknown value costs the tab nothing, and neither
	// does a host that has no encoder window to give (a test, a story): that is the
	// typed "unavailable" a caller can answer by retrying without `quality`.
	const quality = qualityOf(params);
	if (quality === "high" && !ctx.recordingEncoder) {
		throw new BrowserHostError(
			"internal",
			"high-quality recording is not available here (this host was built without its encoder window). Retry without quality for the standard recording; nothing was started.",
			{
				reason: "record_quality_unavailable",
				why: "no_h264_encoder",
				detail: "no encoder window",
			},
		);
	}
	if (size && tab.presented) {
		throw sizeRefusal(
			"visible",
			"size",
			`record_start cannot grow the tab the user is looking at to ${size.width}x${size.height}: that view is the app's own content area. Activate another tab, or omit width/height for a 1280x720 clip.`,
		);
	}
	const path = preflightPath(params);
	const maxDurationS = durationOf(params);
	const maxBytes = maxBytesOf(params);
	// A START ALREADY IN FLIGHT ON THIS TAB. The entry above is only visible once
	// Chromium accepted, so without this a second start on the same tab passes the
	// same check and both proceed (review F3).
	const inFlight = [...reservations.values()].some(
		(entry) => entry.webContentsId === id,
	);
	if (inFlight) {
		throw new BrowserHostError(
			"busy",
			"a recording is already starting on this tab; wait for that start to finish, then use record_stop before starting another. Nothing was started twice.",
			{ reason: "record_active", path },
		);
	}
	// ONE PATH, ONE RECORDING. Two recordings writing one destination would open
	// the same `.<name>.part` and interleave their bytes; a RESERVED start counts
	// too, because it is about to write that path (review N1). The comparison is
	// on resolved paths, or `/d/../d/x.mp4` slips past `x.mp4` (review F2).
	const canonicalPath = resolve(path);
	const pathTaken =
		[...recordings.values()].some(
			(other) => resolve(other.path) === canonicalPath,
		) ||
		[...reservations.values()].some(
			(entry) => resolve(entry.path) === canonicalPath,
		);
	if (pathTaken) {
		throw pathRefusal(
			path,
			`this path is already being recorded: ${path}. Choose another name; a recording is never overwritten or shared.`,
		);
	}
	// THE SLOT IS COUNTED BEFORE THE FIRST `await`, and the reservation carries
	// this start's path. Four calls that arrive together all see the same size
	// otherwise, and the cap holds only by luck (review M1).
	const effective = recordings.size - (active ? 1 : 0) + reservations.size;
	if (effective >= MAX_CONCURRENT_RECORDINGS) {
		throw new BrowserHostError(
			"busy",
			`${MAX_CONCURRENT_RECORDINGS} recordings are already running, which is this host's cap; stop one with record_stop and retry. Nothing was started.`,
			{ reason: "record_limit", limit: MAX_CONCURRENT_RECORDINGS },
		);
	}
	// The provisional large-clip rule (RS5): the probe measured 227 % CPU and
	// about 370-390 MB RSS for ONE 4K encoder (374 MB at 6 s, 389 MB at 30 s), so
	// two at once are not a shape to discover in a user's session. Counted
	// synchronously with the reservation below, for the same reason as the global
	// cap. The active entry on THIS tab is being replaced, so it does not count
	// against this start.
	if (size && isLarge(size)) {
		const largeRunning = [...recordings.values()].filter(
			(other) => other !== active && isLargeRecording(other),
		).length;
		const largeStarting = [...reservations.values()].filter(
			(entry) => entry.large,
		).length;
		if (largeRunning + largeStarting >= MAX_CONCURRENT_LARGE_RECORDINGS) {
			throw new BrowserHostError(
				"busy",
				`a recording larger than 1920x1080 is already running, and this host allows ${MAX_CONCURRENT_LARGE_RECORDINGS} at a time; stop it with record_stop, ask for 1920x1080 or smaller, or omit width/height. Nothing was started.`,
				{ reason: "record_limit", limit: MAX_CONCURRENT_LARGE_RECORDINGS },
			);
		}
	}
	// A PROVIDER PROMPT ON SCREEN (architect option A, review S3): a clip of it
	// would hand the agent vault UI, so the start is refused HERE — after the
	// same-owner, path and limit refusals and before the first CDP call or the
	// replace of another owner's recording, which is the ordering contract
	// above. Both engines pass this one point. The admission-time discard
	// (`discardRecordingForAuthPrompt`) still covers a prompt that arrives
	// while the start is in flight or once it is running.
	ctx.registry.assertNoAuthPrompt(id, "capture");
	const promptEpoch = ctx.registry.authPromptEpoch(id);
	if (active) {
		// The other owner's session is gone (the wedge `owner_recover` exists to
		// avoid), so its recording is discarded rather than allowed to block this
		// tab forever. The abort is synchronous, so the slot above is already free.
		abortRecording(id, "replaced_by_another_owner");
	}
	const reservation = `${Date.now()}-${Math.random()}`;
	const entry: {
		webContentsId: number;
		path: string;
		cancelled: boolean;
		cancelReason?: string;
		large: boolean;
		dispose?: () => void;
	} = {
		webContentsId: id,
		path,
		cancelled: false,
		large: size !== null && isLarge(size),
	};
	reservations.set(reservation, entry);
	// The size the layout poll confirmed; `size` itself for the unsized path,
	// where nothing is polled and the ceiling stays in force.
	let measured = size;
	/** The token of THIS start's viewport claim, once one is installed. */
	let viewportToken: object | undefined;
	let started = false;
	/** The high-quality session, from the moment its window starts opening. */
	let hq: HqSession | undefined;
	/** The cap fired before the recording below existed (a first frame bigger than
	 * the limit): finalised as soon as there is a recording to finalise. */
	let capEarly = false;
	let capHandler: (() => void) | null = null;
	try {
		// The abort above drops our state; this ends the recorder itself, which is
		// what lets the next start succeed on the same target.
		if (active) await endReplaced(active);
		await ctx.cdp.attach(contents);
		// A sized start is a real viewport change (measured: the page reflows and
		// fires one resize event), applied BEFORE the recorder starts so the
		// encoder sees the requested surface from its first frame.
		if (size) {
			viewportToken = await installViewport(ctx.cdp, contents, size);
			measured = await waitForViewport(ctx.cdp, contents, size);
			// The poll proved the page's geometry; this proves the compositor has a
			// frame at it, which is what the encoder's first frame must show (Q1).
			await waitForCompositedFrame(ctx.cdp, contents, measured);
		}
		if (quality === "high" && ctx.recordingEncoder) {
			const service = ctx.recordingEncoder;
			await HqSession.start(
				{
					cdp: ctx.cdp,
					contents,
					service,
					maxWidth: measured?.width ?? RECORD_WIDTH,
					maxHeight: measured?.height ?? RECORD_HEIGHT,
					size: measured,
					maxBytes,
					onCap: () => {
						if (capHandler) capHandler();
						else capEarly = true;
					},
				},
				(session) => {
					// Before the window's first await: an abort that lands while it is
					// still opening finds the session through the reservation and
					// destroys it.
					hq = session;
					entry.dispose = () => session.dispose();
				},
			);
			started = true;
		} else {
			try {
				markScreenRecordingStart(id);
				await ctx.cdp.send(
					contents,
					"Page.startScreenRecording",
					{
						audio: false,
						maxWidth: measured?.width ?? RECORD_WIDTH,
						maxHeight: measured?.height ?? RECORD_HEIGHT,
						frameRate: RECORD_FPS,
					},
					{ deadlineMs: RECORD_START_DEADLINE_MS },
				);
				markScreenRecordingStart(id);
				started = true;
			} catch (error) {
				// A provider prompt loaded while this start was in flight: the discard
				// already ran, but Chromium's recorder may still be running with nobody
				// left to stop it. Treat it as started so the cancelled branch below
				// stops it (`Page.stopScreenRecording` + `IO.close`) and the agent gets
				// the typed answer. Other cancellations keep their own: their tab is
				// going away.
				if (entry.cancelReason !== PROMPT_DISCARD_REASON) {
					clearScreenRecordingStart(id);
					throw classifyStartFailure(error);
				}
				started = true;
			}
		}
	} catch (error) {
		reservations.delete(reservation);
		// A failed high-quality start disposed its session already (window,
		// subscription, timers); this waits for the screencast's stop, bounded, so
		// the tab is quiet before the viewport goes back.
		if (hq) await hq.stopCapture().catch(() => undefined);
		// Every failed start restores the viewport; clearViewport is best effort
		// and never masks the error this start is about to report.
		if (size && viewportToken) {
			await clearViewport(ctx.cdp, contents, viewportToken);
		}
		throw error;
	}
	// A prompt that became present without the admission-time discard reaching
	// this start (an admission between the pre-check and the reservation, or a
	// provider frame the committed tree shows) is the same discard: the clip
	// may already carry it, so nothing is registered and nothing is published.
	if (
		!entry.cancelled &&
		(ctx.registry.authPromptEpoch(id) !== promptEpoch ||
			ctx.registry.authPromptPresent(id))
	) {
		entry.cancelled = true;
		entry.cancelReason = PROMPT_DISCARD_REASON;
	}
	// The tab was released while this start was in flight (`forget`/`detach`, or a
	// DevTools detach): registering now would leave a recording on a handle nobody
	// can stop. Chromium may have started the capture anyway, so it is ended before
	// the refusal returns (review F4).
	if (entry.cancelled) {
		reservations.delete(reservation);
		// endReplaced stops the recorder, then restores the viewport; a start that
		// never reached Chromium has no stream to stop and is restored directly.
		if (started) {
			await endReplaced({
				cdp: ctx.cdp,
				contents,
				width: measured?.width,
				height: measured?.height,
				viewportToken,
				encoder: hq,
			});
		} else if (size && viewportToken) {
			await clearViewport(ctx.cdp, contents, viewportToken);
		}
		// The capture guard, not a tab lock: nothing was recorded and the tab is
		// still the agent's, so the agent may start another recording once the
		// prompt has gone.
		if (entry.cancelReason === PROMPT_DISCARD_REASON)
			throw new BrowserHostError(
				"owner_refused",
				"a password manager's prompt appeared in that tab, so the recording was discarded rather than handing you its pixels; nothing was saved, and the tab is still yours",
				{ reason: "record_aborted", detail: PROMPT_DISCARD_REASON },
			);
		throw new BrowserHostError(
			"internal",
			"that browser tab was released while the recording was starting; nothing was saved. Use 'open' with a URL to get a new tab.",
			{ reason: "record_failed" },
		);
	}
	const recording: Recording = {
		owner,
		contents,
		cdp: ctx.cdp,
		path,
		partPath: `${dirname(path)}/.${basename(path)}.part`,
		startedAt: Date.now(),
		maxBytes,
		maxDurationS,
		...(measured ? { width: measured.width, height: measured.height } : {}),
		...(viewportToken ? { viewportToken } : {}),
		timer: undefined,
		finishing: null,
		aborted: false,
		engine: quality,
		...(hq ? { encoder: hq } : {}),
	};
	const releaseLiveness = await ctx.liveness?.acquire(contents);
	if (entry.cancelled) {
		releaseLiveness?.();
		reservations.delete(reservation);
		if (started) {
			await endReplaced({
				cdp: ctx.cdp,
				contents,
				width: measured?.width,
				height: measured?.height,
				viewportToken,
				encoder: hq,
			});
		} else if (size && viewportToken) {
			await clearViewport(ctx.cdp, contents, viewportToken);
		}
		if (entry.cancelReason === PROMPT_DISCARD_REASON)
			throw new BrowserHostError(
				"owner_refused",
				"a password manager's prompt appeared in that tab, so the recording was discarded rather than handing you its pixels; nothing was saved, and the tab is still yours",
				{ reason: "record_aborted", detail: PROMPT_DISCARD_REASON },
			);
		throw new BrowserHostError(
			"internal",
			"that browser tab was released while the recording was starting; nothing was saved. Use 'open' with a URL to get a new tab.",
			{ reason: "record_failed" },
		);
	}
	const prior = recordings.get(id);
	if (prior) releaseRecordingLiveness(prior);
	recording.releaseLiveness = releaseLiveness;
	recordings.set(id, recording);
	// The entry now carries the slot; the reservation has done its job.
	reservations.delete(reservation);
	recording.timer = setTimeout(() => {
		// The timer is not a command, so it cannot hold the tab lane; it finalizes
		// through the same `finish` a stop uses, which is what makes the stream
		// stop exactly once. `unref` so a pending clip cannot keep the app alive.
		void finish(id, recording, true).catch(() => undefined);
	}, maxDurationS * 1000);
	recording.timer.unref?.();
	if (hq) {
		const session = hq;
		// The byte cap ends a high-quality clip GRACEFULLY: what is in memory is a
		// complete clip, so it is finalised and published rather than discarded
		// (standard keeps `record_too_large`, because its bytes only exist at stop).
		capHandler = () => {
			if (recording.aborted || recording.finishing) return;
			recording.stopReason = "max_bytes";
			void finish(id, recording, true).catch(() => undefined);
		};
		// An encoder window that dies mid-clip is a failed clip, reported by the
		// next `record_stop` like any other auto-stop failure (D21).
		session.onFailure((error) => failHigh(id, recording, error));
		if (capEarly) capHandler();
		return {
			recording: true,
			path,
			max_duration_s: maxDurationS,
			max_bytes: maxBytes,
			quality: "high",
			...highShape(session),
			encoder: session.encoder,
			bitrate_bps: session.bitrate,
		};
	}
	return {
		recording: true,
		path,
		max_duration_s: maxDurationS,
		max_bytes: maxBytes,
		...captureShape(measured),
	};
}

/**
 * A high-quality recording whose encoder died, or failed on its own.
 *
 * It settles like an auto-stop that failed: the entry is released and the NEXT
 * `record_stop` gets the typed `record_failed`. The screencast is stopped (the tab
 * survives an encoder crash, and Chromium would keep producing frames into nothing)
 * and the viewport restored, on this path as on every other exit. A finalize already
 * in flight reports the same failure itself, so it is left alone.
 */
function failHigh(
	webContentsId: number,
	recording: Recording,
	error: BrowserHostError,
): void {
	if (recording.aborted || recording.finishing) return;
	if (recordings.get(webContentsId) !== recording) return;
	const session = recording.encoder;
	settle(webContentsId, recording, { error });
	session?.dispose();
	void (async () => {
		await session?.stopCapture().catch(() => undefined);
		if (recording.viewportToken) {
			await clearViewport(
				recording.cdp,
				recording.contents,
				recording.viewportToken,
			);
		}
	})();
}

/**
 * Stop the recording this requester owns, or explain why there is none.
 *
 * A tombstone is consumed exactly once, so "the same error after a second stop"
 * is `record_not_active` rather than a repeated story about a clip that is
 * already gone (D7).
 */
export async function recordStop(
	ctx: BrowserActionContext,
	params: Record<string, unknown>,
	requestId: string,
): Promise<Record<string, unknown>> {
	const tab = ctx.registry.requireSurface(String(params.tab ?? ""));
	const id = tab.view.webContents.id;
	const owner = requesterOf(params, requestId);
	const recording = recordings.get(id);
	if (recording) {
		// A non-owner gets the same answer as nobody: the tab's owner is not the
		// caller's business (D7).
		if (recording.owner !== owner) throw notActive();
		try {
			return await finish(id, recording, false);
		} finally {
			// The caller holds the answer, so the tombstone this finalize wrote is
			// redundant: a second stop must say "nothing is running", not repeat a
			// failure the caller already read (D7's "same error after a second stop"
			// applies to `record_not_active`). An AUTO-stop keeps its tombstone,
			// because nobody was there to read it.
			settled.delete(id);
		}
	}
	const pending = settled.get(id);
	if (settled.has(id) && pending?.owner === owner) {
		settled.delete(id);
		if ("error" in pending) throw pending.error;
		return pending.result;
	}
	throw notActive();
}

/**
 * What the tombstone says about why the debugger connection ended.
 *
 * It deliberately does NOT name a cause. Electron 45.1.0 emits the `detach` event
 * with the constant reason `"target closed"` whatever happened, a DevTools
 * takeover included (`electron_api_debugger.cc`, per the round-2 review), so the
 * reason cannot tell a closed page from a DevTools window and a sentence that
 * claimed to would sometimes be wrong. The raw reason stays in the message so a
 * reader can see exactly what Electron said.
 */
function detachExplanation(): string {
	return "The debugger connection to the tab ended (the page went away, or DevTools took it)";
}

/**
 * Discard a recording because the debugger lifecycle ended under it (D7).
 *
 * Called from `CdpPool.dropCaptures`, so every boundary that ends the
 * attachment ends the encoder with it. The timer is cleared here and not left
 * to fire against a recording nobody owns.
 *
 * `options.tombstone` is for the detach EVENT: the tab survives a DevTools
 * attach, so a later `record_stop` can be answered with what happened. `forget`
 * and `detach` pass nothing and also DROP an older tombstone — the handle is
 * gone there, and there is nothing left to tell.
 */
export function abortRecording(
	webContentsId: number,
	reason: string,
	options: {
		tombstone?: boolean;
		clearSettled?: boolean;
		/** The tombstone's sentence, where the cause is known (a prompt); the
		 * default is the detach event's deliberately cause-free one. */
		explanation?: string;
	} = {},
): void {
	// A start in flight for this tab is cancelled with the handle: if its CDP call
	// still lands, it must not register a recording nobody can stop (review F4).
	for (const [token, entry] of reservations) {
		if (entry.webContentsId === webContentsId) {
			entry.cancelled = true;
			entry.cancelReason = reason;
			reservations.delete(token);
			// A high-quality start still opening its window: destroy it now.
			entry.dispose?.();
		}
	}
	const recording = recordings.get(webContentsId);
	if (recording) {
		recording.aborted = true;
		// The other engine's teardown, synchronous (D21): unsubscribe, destroy the
		// encoder window, drop the chunks, clear the timers, and ask Chromium to stop
		// the screencast best effort. Where the tab survives, the caller awaits the
		// stop itself (`endReplaced`).
		recording.encoder?.dispose();
		if (recording.timer !== undefined) {
			clearTimeout(recording.timer);
			recording.timer = undefined;
		}
		// Dropped BEFORE the clear, so a clear that re-enters this function through
		// `send -> forget -> dropCaptures` finds no recording to abort again (review
		// m2).
		recordings.delete(webContentsId);
		releaseRecordingLiveness(recording);
		// A detach or close drops the session's emulation with it, but a replace or
		// a document refusal keeps the tab, and a later capture must not inherit a
		// size nobody asked for. Best effort on this synchronous path: the promise
		// swallows every failure, and the token check inside makes a superseded
		// recording's clear a no-op (review M1).
		if (recording.viewportToken) {
			void clearViewport(
				recording.cdp,
				recording.contents,
				recording.viewportToken,
			);
		}
	}
	if (options.tombstone && recording) {
		settled.set(webContentsId, {
			owner: recording.owner,
			error: new BrowserHostError(
				"internal",
				options.explanation ??
					`${detachExplanation()}; the recording was discarded (${reason}). Nothing was written.`,
				{ reason: "record_aborted", detail: reason },
			),
		});
		return;
	}
	// A detach EVENT with no recording running is a hand-over of a tab whose clip
	// already finished and that its owner has not collected yet. Deleting that
	// result would answer the next `record_stop` with "nothing is running" and
	// lose the path it earned (review N2). `forget`/`detach` end the handle and
	// pass `clearSettled`, which is where an uncollected result really is dead.
	if (recording || options.clearSettled) settled.delete(webContentsId);
}
