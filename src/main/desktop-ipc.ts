import {
	type BrowserWindow,
	type IpcMainEvent,
	type IpcMainInvokeEvent,
	ipcMain,
	shell,
} from "electron";
import { LANGUAGE_SETTING_KEY } from "../i18n/locale";
import {
	DESKTOP_CONTRACT_REFUSAL_DETAIL,
	type DesktopResponse,
	desktopRequestSchema,
} from "../shared/desktop-contract";
import {
	DESKTOP_FOREGROUND_REQUIRED_MESSAGE,
	SUBSCRIPTION_ID_PATTERN,
} from "../shared/desktop-contract";
import {
	LINK_PREVIEW_ARTIFACT_CHANNEL,
	LINK_PREVIEW_RESOLVE_CHANNEL,
} from "../shared/link-preview";
import { SITE_FAVICONS_RESOLVE_CHANNEL } from "../shared/site-favicon";
import { stampSnapshotSend } from "../shared/snapshot-receipt";
import { type QueuedAskAnswer, queuedAskAnswer } from "./ask-attest";
import type { DesktopMediaResponse } from "./desktop-media";
import type { DesktopNotifier } from "./desktop-notifier";
import type { DesktopStreamRelay, RelayEvent } from "./desktop-stream";
import { trustedDesktopFrame } from "./desktop-transport";
import type { LinkPreviewService } from "./link-preview/service";
import {
	MESH_PAIRING_MAIN_OPS,
	type PairingMainRequest,
	isMeshPairingMainOp,
	pairingAttestRefusal,
} from "./mesh-pairing-attest";
import { type QueuedChatMessage, queuedChatMessage } from "./message-attest";
import type { SiteFaviconService } from "./site-favicons";
import type { SupplementFrameMounts } from "./supplement-mounts";
import type { TeamBridgeNotifier } from "./team-bridge-notifier";

const OPERATION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * Whether this request is a keymap write the backend ACCEPTED.
 *
 * The op and its key are read from the REQUEST, the acceptance from the
 * RESPONSE: the fast path exists to re-read the file after a write that
 * landed, and a refused `settings.edit` (a reserved chord, a validation
 * refusal) changed nothing on disk. Named beside the handler rather than
 * inlined so the two halves of that reading sit together.
 */
function isAcceptedKeymapEdit(
	input: unknown,
	response: DesktopResponse,
): boolean {
	if (response.status < 200 || response.status >= 300) return false;
	if (input === null || typeof input !== "object") return false;
	const request = input as { op?: unknown; key?: unknown };
	return (
		request.op === "settings.edit" &&
		typeof request.key === "string" &&
		request.key.startsWith("keymap.")
	);
}

/**
 * Whether this request is a language write the backend ACCEPTED.
 *
 * Same split as `isAcceptedKeymapEdit`: the op and key are read from the
 * REQUEST, acceptance from the RESPONSE. Crucially the VALUE is never read -
 * an accepted write is a signal to re-read the backend's resolved tag, so a
 * compromised or confused renderer that posts `ui`/`zh-CN` gains nothing but a
 * round trip; a refused write changed nothing, so it triggers nothing.
 *
 * `settings.reset` is included because resetting the language row returns the
 * setting to `auto`, which can resolve to a different tag than the one on screen.
 */
export function isAcceptedLanguageEdit(
	input: unknown,
	response: DesktopResponse,
): boolean {
	if (response.status < 200 || response.status >= 300) return false;
	if (input === null || typeof input !== "object") return false;
	const request = input as { op?: unknown; key?: unknown };
	return (
		(request.op === "settings.edit" || request.op === "settings.reset") &&
		request.key === LANGUAGE_SETTING_KEY
	);
}

/**
 * The ops that owe a VISIBLE, FOCUSED window before they may be sent.
 *
 * A set rather than two chained comparisons, because the match is by op NAME
 * and the failure mode of a name-based gate is an op that is simply not
 * mentioned here: `attention.seen` shipped after `sessions.seen` and would
 * otherwise have been the one way to clear a pile of marks from a window the
 * user cannot see. Named individually rather than matched by prefix, since a
 * prefix would silently cover ops nobody decided to gate.
 */
const FOREGROUND_RECEIPT_OPS: ReadonlySet<string> = new Set([
	"sessions.seen",
	"attention.seen",
	// Notifications reel reads (contract § 5.2); `notifications.dismiss` is not
	// a "seen" claim and stays unguarded, as `sessions.notified` does.
	"notifications.read",
	"notifications.seen",
]);

/*
 * AN UNDO IS THE INVERSE OF A RECEIPT, NOT A RECEIPT (QA round 1, Q-1).
 *
 * The bulk undo is sent as `{op: "notifications.read", verb: "undo"}`, so the
 * name-based gate above caught it: a window that is not in the foreground could
 * perform a dismiss (which is deliberately NOT gated, below) but could not take
 * it back. The inverse was stricter than the action it inverts, which cannot be
 * right — QA measured exactly that: a real press on the receipt's own Undo left
 * every row dismissed and logged no PATCH at all, because this guard rejected it
 * first.
 *
 * WHY THE EXEMPTION IS SAFE. The guard exists so a claim that a HUMAN SAW a
 * result cannot be sent from a window nobody is looking at. `verb: "undo"` makes
 * no such claim: it carries no content, names no row as seen, and can only revert
 * an operation the SAME caller performed moments earlier from a token this window
 * already holds. It cannot widen a scope, resurrect anything the caller did not
 * just change, or touch a row outside that operation's own journal — the core
 * validates the token and replays its own recorded inverse. Reading is still
 * gated when it LANDS (which is when the seen-claim is made), so exempting the
 * reversal of that read narrows nothing either.
 *
 * Matched on the verb rather than by dropping `notifications.read` from the set,
 * because the op name is shared by the gated write and its unguarded inverse:
 * the set must keep naming the op. `notifications.seen` / `sessions.seen` /
 * `attention.seen` are untouched and take no verb at all.
 */
const isOperationUndo = (input: object): boolean =>
	"verb" in input && (input as { verb?: unknown }).verb === "undo";

/**
 * Wrap a desktop request sender so a read receipt requires native foreground.
 *
 * Applied to the sender ITSELF rather than inside the renderer IPC handler,
 * because `DesktopNotifier` holds its own reference to the same underlying
 * sender and calls it directly. Guarding only the IPC entry would leave that
 * path unguarded — harmless while the notifier emits nothing but
 * `sessions.watch` and `sessions.notified`, but it is exactly how a future
 * main-process caller would acquire an ungated `sessions.seen`.
 *
 * The guard is scoped to the READ-RECEIPT ops and names them individually:
 * `sessions.seen`, and `attention.seen` beside it. The bulk op rides the same
 * gate for the same reason the single one does — a receipt is a claim that a
 * human saw a result, and a hidden, occluded or minimised window has shown
 * nobody anything — and it has to be listed HERE rather than trusted to a
 * prefix or a loop, because the match is by op NAME: an op this function does
 * not name is an op that bypasses it, and the bulk op would otherwise be the
 * one way to clear a pile of marks from a window the user cannot see.
 *
 * `sessions.notified` must keep NOT being gated on it: it claims cross-surface
 * DELIVERY of a notification, which by definition fires when the window is not
 * in the foreground, so a foreground requirement there would refuse every
 * legitimate claim. The two watermarks are separate on purpose — a delivery
 * claim never marks anything read (docs/design/descriptive-notifications.md
 * 7.2).
 *
 * The renderer's own visibility test cannot establish this: an occluded,
 * hidden or minimized window still reports `visibilityState === "visible"` and
 * can hold document focus. Only main can see the real window.
 */
export function guardForegroundReceipts(
	window: () => BrowserWindow | null,
	send: (input: unknown, signal?: AbortSignal) => Promise<DesktopResponse>,
): (input: unknown, signal?: AbortSignal) => Promise<DesktopResponse> {
	return (input: unknown, signal?: AbortSignal) => {
		if (
			input !== null &&
			typeof input === "object" &&
			"op" in input &&
			typeof input.op === "string" &&
			FOREGROUND_RECEIPT_OPS.has(input.op) &&
			!isOperationUndo(input)
		) {
			const owner = window();
			if (
				!owner ||
				owner.isDestroyed() ||
				!owner.isVisible() ||
				owner.isMinimized() ||
				!owner.isFocused()
			) {
				/*
				 * The refusal IS the reader's copy, and it is declared once in the shared
				 * contract rather than written here. Only a rejection's MESSAGE survives
				 * IPC, so the renderer's transport recognises the refusal by these words
				 * (`desktop-api.ts`, `isForegroundRequired`) and shows them instead of its
				 * unreachable-backend sentence — a rewrite here against an unchanged
				 * classifier is how a reachable backend goes back to being reported as
				 * unreachable (QA round 1, Q2).
				 */
				return Promise.reject(new Error(DESKTOP_FOREGROUND_REQUIRED_MESSAGE));
			}
		}
		return send(input, signal);
	};
}

/**
 * Whether this launch must DROP the renderer's open receipt (`interactions.receipt`)
 * at the transport.
 *
 * A `headless` launch is an agent/QA harness, not a person using the app, so
 * its settled-open receipts would only pollute the durable interaction log a
 * real measurement reads. A driven run that WANTS them opts in explicitly
 * (`openReceiptsOptedIn` in `index.ts`, read from the launch env). Nothing else
 * is dropped: every other window mode sends normally, and an older server
 * without the route answers 404, which the fire-and-forget sender ignores.
 */
export function dropHeadlessOpenReceipt(
	input: unknown,
	options: { headless: boolean; optedIn: boolean },
): boolean {
	if (!options.headless || options.optedIn) return false;
	return (
		input !== null &&
		typeof input === "object" &&
		(input as { op?: unknown }).op === "interactions.receipt"
	);
}

/**
 * Settle the byte channel of the media relay to a view `Blob` accepts.
 *
 * Preload sends a structured-clone `Uint8Array`, but `BlobPart` admits only
 * views over a plain `ArrayBuffer` (`ArrayBufferView<ArrayBuffer>`), so the
 * ArrayBufferLike-vs-ArrayBuffer distinction the newer lib typings model has to
 * be resolved here -- at the untrusted boundary where the value arrives as
 * `unknown` -- rather than silenced with a cast at the `Blob` call site deeper
 * in, where nothing knows any more where the bytes came from. The renderer
 * cannot produce a `SharedArrayBuffer`-backed view (this app is not
 * cross-origin isolated), so one is refused as "no bytes" instead of being
 * copied into an ArrayBuffer-backed view that would misreport what was sent.
 */
function relayedBytes(value: unknown): Uint8Array<ArrayBuffer> | null {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (!(value instanceof Uint8Array)) return null;
	const { buffer, byteOffset, byteLength } = value;
	if (!(buffer instanceof ArrayBuffer)) return null;
	return new Uint8Array(buffer, byteOffset, byteLength);
}

/**
 * Whether an IPC event came from the MAIN FRAME of one of the app's own windows,
 * on that window's own trusted document.
 *
 * WHY THIS IS A FUNCTION OF ITS OWN. `registerDesktopIPC`'s gate and the local
 * file handlers (`read-file-bytes`, `probe-files`) must agree about who "the
 * app" is, and two spellings of that test is how one of them drifts. The file
 * handlers need it because previews now route AGENT-SUPPLIED paths into them
 * (message attachments), and what keeps a hostile document out of them is the
 * sender, not the path: the handlers' only path rule is `~` expansion, a `stat`
 * and the 64 MiB cap. A sandboxed preview frame has no `window.api` at all, so
 * this is the second lock on a door that already has one — a frame that did
 * acquire the bridge (a future `nodeIntegrationInSubFrames`, a navigation of the
 * main frame to a foreign page that kept the preload) would be refused by
 * sender and by URL.
 *
 * Each entry carries its OWN url, and neither window is admitted on the
 * other's: see the `additionalWindows` note on `registerDesktopIPC`.
 */
export function isAdmittedSender(
	event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
	admitted: readonly { window: BrowserWindow | null; url: string }[],
): boolean {
	return admitted.some(
		(candidate) =>
			candidate.window !== null &&
			!candidate.window.isDestroyed() &&
			event.sender === candidate.window.webContents &&
			event.senderFrame === candidate.window.webContents.mainFrame &&
			trustedDesktopFrame(event.senderFrame.url, candidate.url),
	);
}

function skipJsonWs(data: string, start: number): number {
	let i = start;
	while (i < data.length) {
		const c = data.charCodeAt(i);
		if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
		i += 1;
	}
	return i;
}

function scanJsonStringEnd(data: string, openQuote: number): number {
	let i = openQuote + 1;
	while (i < data.length) {
		const c = data.charCodeAt(i);
		if (c === 92 /* \\ */) {
			i += 2;
			continue;
		}
		if (c === 34 /* " */) return i;
		i += 1;
	}
	return -1;
}

function skipJsonValue(data: string, start: number): number {
	if (start >= data.length) return -1;
	const ch = data.charCodeAt(start);
	if (ch === 34 /* " */) {
		const end = scanJsonStringEnd(data, start);
		return end >= 0 ? end + 1 : -1;
	}
	if (ch === 123 /* { */ || ch === 91 /* [ */) {
		const stack: number[] = [ch === 123 ? 125 : 93];
		let i = start + 1;
		while (i < data.length) {
			const c = data.charCodeAt(i);
			if (c === 34 /* " */) {
				const end = scanJsonStringEnd(data, i);
				if (end < 0) return -1;
				i = end + 1;
				continue;
			}
			if (c === 123 /* { */) {
				stack.push(125);
			} else if (c === 91 /* [ */) {
				stack.push(93);
			} else if (c === 125 /* } */ || c === 93 /* ] */) {
				if (stack.pop() !== c) return -1;
				if (stack.length === 0) return i + 1;
			}
			i += 1;
		}
		return -1;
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

// Local direct-key scanner kept free of `desktop-notifier` runtime imports so
// IPC-only test bundles with minimal `electron` stubs (no `Notification`) build.
function detectTopLevelFrameType(data: string): string | null {
	let pos = skipJsonWs(data, 0);
	if (pos >= data.length || data.charCodeAt(pos) !== 123 /* { */) return null;
	pos = skipJsonWs(data, pos + 1);
	if (pos >= data.length || data.charCodeAt(pos) === 125 /* } */) return null;
	while (pos < data.length) {
		if (data.charCodeAt(pos) !== 34 /* " */) return null;
		const keyEnd = scanJsonStringEnd(data, pos);
		if (keyEnd < 0) return null;
		const rawKey = data.slice(pos + 1, keyEnd);
		if (rawKey.includes("\\")) return null;
		pos = skipJsonWs(data, keyEnd + 1);
		if (data.charCodeAt(pos) !== 58 /* : */) return null;
		const valueStart = skipJsonWs(data, pos + 1);
		if (valueStart >= data.length) return null;
		if (rawKey === "type") {
			if (data.charCodeAt(valueStart) !== 34 /* " */) return null;
			const valEnd = scanJsonStringEnd(data, valueStart);
			if (valEnd < 0) return null;
			const rawVal = data.slice(valueStart + 1, valEnd);
			return rawVal.includes("\\") ? null : rawVal;
		}
		const valueEnd = skipJsonValue(data, valueStart);
		if (valueEnd < 0) return null;
		pos = skipJsonWs(data, valueEnd);
		const sep = data.charCodeAt(pos);
		if (sep === 44 /* , */) {
			pos = skipJsonWs(data, pos + 1);
			continue;
		}
		return null;
	}
	return null;
}

const STREAM_COALESCE_MS = 4;
const STREAM_COALESCE_MAX_FRAMES = 64;
const STREAM_COALESCE_MAX_BYTES = 256 * 1024;

function isImmediateStreamFrame(frame: RelayEvent): boolean {
	if (frame.kind !== "data") return true;
	if (frame.receipt !== undefined) return true;
	const frameType = detectTopLevelFrameType(frame.data);
	if (frameType === null) return true;
	return (
		frameType === "open" ||
		frameType === "snapshot" ||
		frameType === "gap" ||
		frameType.startsWith("admission.")
	);
}

const ABORT_ID_SHAPE = /^[a-zA-Z0-9_.:-]{1,128}$/;

function extractAbortId(
	rawInput: unknown,
	rawAbortId: unknown,
): { input: unknown; abortId: string | null } {
	if (typeof rawAbortId === "string" && ABORT_ID_SHAPE.test(rawAbortId)) {
		return { input: rawInput, abortId: rawAbortId };
	}
	if (
		rawAbortId === undefined &&
		rawInput !== null &&
		typeof rawInput === "object" &&
		!Array.isArray(rawInput) &&
		"abortId" in rawInput
	) {
		const candidate = (rawInput as { abortId?: unknown }).abortId;
		if (typeof candidate === "string" && ABORT_ID_SHAPE.test(candidate)) {
			const { abortId: _dropped, ...rest } = rawInput as Record<
				string,
				unknown
			>;
			return { input: rest, abortId: candidate };
		}
	}
	return { input: rawInput, abortId: null };
}

export function registerDesktopIPC(
	window: () => BrowserWindow | null,
	expectedUrl: string,
	request: (input: unknown, signal?: AbortSignal) => Promise<DesktopResponse>,
	streams?: () => DesktopStreamRelay,
	media?: (
		input: unknown,
		bytes: Uint8Array<ArrayBuffer> | null,
	) => Promise<DesktopMediaResponse>,
	notifier?: DesktopNotifier,
	noteLeftSession?: (sessionId: string) => void,
	/**
	 * The global hotkey's fast path (design §G.2): called after a SUCCESSFUL
	 * `settings.edit` naming a `keymap.*` key, so the registrar re-reads the
	 * config file and applies the new chord immediately instead of waiting for
	 * the stats-poll watcher. The watcher stays the mechanism of record for
	 * every other writer (the TUI, `lop config edit`, hand edits); this exists
	 * only because the in-app write is the one where a knee-jerk re-press is
	 * seconds away. One callback, no payload — the callback re-reads the file
	 * rather than trusting this request, so the two writers share one source.
	 */
	onKeymapSettingEdited?: () => void,
	/**
	 * The windows OTHER than the main one that may use the desktop plane, each
	 * with its own trusted document URL.
	 *
	 * WHY THIS EXISTS. The Quick send mini view (design §D.1/§E.1) is a second
	 * renderer document whose composer resolves the seat and sends through this
	 * same plane — `capabilities`, `aida.status`, `aida.control`, the send via
	 * `admitChatDraft` — so it must pass the gate below, and the gate admits by
	 * FRAME: sender, main frame, and the URL trust check. A mini view that is not
	 * admitted fails closed at its first request, which is what the evidence run
	 * measured (`Error: This window cannot use desktop controls.` in the app log
	 * while the composer's Send refused).
	 *
	 * EACH WINDOW CARRIES ITS OWN URL, and neither is admitted on the other's:
	 * `mini.html` is not `index.html`, and a single shared `expectedUrl` would
	 * either refuse the mini view or, widened to a directory match, admit any
	 * document in the renderer tree. The callback shape keeps main's window
	 * lifecycle (which window exists when) in `index.ts`, where the mini view is
	 * created and destroyed, rather than in this module.
	 */
	additionalWindows?: () => readonly {
		window: BrowserWindow | null;
		url: string;
	}[],
	/**
	 * The supplement-frame mount permits (`supplement-mounts.ts`). Present only
	 * where the supplement surfaces can mount: the renderer arms the exact
	 * `data:` URL it is about to set as a frame's `src`, and the main window's
	 * navigation guard consumes that permit for the ONE child-frame navigation
	 * it authorises (memo §4.1). Absent disables the channel (the node contract
	 * tests pass none).
	 */
	supplementMounts?: SupplementFrameMounts,
	/**
	 * Team Bridge message banners. A SEPARATE owner from `notifier` because the
	 * two have different vocabularies and different dedupe stores; both ride the
	 * same sender gate below, which is the only place a renderer-supplied
	 * payload can enter main.
	 *
	 * LAST ON PURPOSE: every existing caller passes the earlier parameters
	 * positionally, and inserting this above one of them would silently turn a
	 * `noteLeftSession` callback into a notifier argument in the JS harnesses.
	 */
	teamBridgeNotifier?: TeamBridgeNotifier,
	/**
	 * The language setting's write-through tap, the twin of the keymap one above.
	 *
	 * APPENDED after `teamBridgeNotifier` rather than placed beside its keymap
	 * sibling, for the reason that parameter's own note gives: every existing
	 * caller passes the earlier parameters positionally, and inserting one above
	 * any of them would silently reinterpret a callback in the harnesses.
	 *
	 * It carries no payload. The callback re-reads the backend's resolved language
	 * (`{ op: "capabilities" }`) rather than accepting whatever the renderer wrote,
	 * because the setting has one owner and main only mirrors what the backend
	 * answers.
	 */
	onLanguageSettingEdited?: () => void,
	/** Refuse selected writes synchronously, before they reach the daemon. */
	admitDesktopRequest?: (input: unknown) => DesktopResponse | null,
	/**
	 * The link-preview proxy (`./link-preview/service`), when the backend is paired
	 * with a daemon new enough to serve core's preview routes.
	 *
	 * APPENDED LAST for the reason `teamBridgeNotifier` gives: every existing caller
	 * passes the earlier parameters positionally, and inserting one above any of
	 * them would silently reinterpret a callback in the harnesses.
	 */
	linkPreview?: LinkPreviewService,
	/**
	 * Main's own mesh pairing ops (`mesh-pairing-attest.ts` MESH_PAIRING_MAIN_OPS):
	 * the attested answer, the one-shot confirmation it consumes, and the launch's
	 * static eligibility. This channel never forwards any of them by itself - core
	 * acts on an answer only after main attested the exact body, and the other two
	 * have no core route. Absent (a harness, an older wiring) means every one is
	 * refused here with the same 403 a failed gate answers - never forwarded.
	 *
	 * APPENDED LAST for the reason `teamBridgeNotifier` gives.
	 */
	meshPairing?: (
		event: IpcMainInvokeEvent,
		request: PairingMainRequest,
	) => Promise<DesktopResponse>,
	/**
	 * Main's silent proof that a queued-ask answer is the operator's
	 * (`ask-attest.ts` `AskAnswerProver`). It must call `forward` exactly once,
	 * whatever it finds: `forward` is the ordinary send of the body as it arrived, so
	 * a host without this argument (a harness) behaves exactly as if it had missed.
	 *
	 * APPENDED LAST for the reason `teamBridgeNotifier` gives.
	 */
	proveAnswer?: (
		event: IpcMainInvokeEvent,
		answer: QueuedAskAnswer,
		forward: () => Promise<DesktopResponse>,
	) => Promise<DesktopResponse>,
	/**
	 * Non-tab favicon resolver for `web_search` / `web_fetch` tool header icons.
	 * Appended last (positional callers unchanged); registered unconditionally
	 * because web-query favicons do not depend on `linkPreview` pairing.
	 */
	siteFavicons?: SiteFaviconService,
	/**
	 * Main's silent proof that a chat message the operator typed is theirs
	 * (`message-attest.ts` `proveOperatorMessage`). It must call `forward` exactly
	 * once, immediately, whatever it finds: `forward` is the ordinary send of the
	 * body as it arrived and the proof runs beside it, never before it, so a host
	 * without this argument (a harness) behaves exactly as if it had missed.
	 *
	 * APPENDED LAST for the reason `teamBridgeNotifier` gives.
	 */
	proveMessage?: (
		event: IpcMainInvokeEvent,
		message: QueuedChatMessage,
		forward: () => Promise<DesktopResponse>,
	) => Promise<DesktopResponse>,
): void {
	const opened = new Map<string, string>();
	const inFlight = new Map<
		string,
		{ controller: AbortController; sender: unknown }
	>();
	const activeStreams = new Map<
		string,
		{ sender: unknown; close: () => void }
	>();
	const watchedSenders = new WeakSet<object>();
	const senderScope = (sender: unknown): string => {
		const id = (sender as { id?: unknown } | null)?.id;
		return typeof id === "number" || typeof id === "string" ? String(id) : "0";
	};
	const abortAllForSender = (sender: unknown): void => {
		for (const [key, entry] of inFlight) {
			if (entry.sender !== sender) continue;
			inFlight.delete(key);
			entry.controller.abort();
		}
		for (const [streamId, entry] of activeStreams) {
			if (entry.sender !== sender) continue;
			activeStreams.delete(streamId);
			entry.close();
		}
	};
	const watchSenderLifecycle = (sender: IpcMainInvokeEvent["sender"]): void => {
		if (!sender || typeof sender !== "object" || watchedSenders.has(sender)) {
			return;
		}
		watchedSenders.add(sender);
		const onDestroyed = () => abortAllForSender(sender);
		const onGone = () => abortAllForSender(sender);
		const onNavigate = (
			_navEvent: unknown,
			_url?: unknown,
			isInPlace?: unknown,
			isMainFrame?: unknown,
		) => {
			// Skip SPA pushState/hash updates and subframe navigations; hooks abort
			// session-scoped reads explicitly via `desktop-request-abort`.
			if (isInPlace === true || isMainFrame === false) return;
			abortAllForSender(sender);
		};
		if (typeof sender.once === "function") {
			sender.once("destroyed", onDestroyed);
		}
		if (typeof sender.on === "function") {
			sender.on("render-process-gone", onGone);
			sender.on("did-start-navigation", onNavigate);
		}
	};
	function admittedWindows() {
		return [
			{ window: window(), url: expectedUrl },
			...(additionalWindows?.() ?? []),
		];
	}
	function authorize(event: IpcMainInvokeEvent): void {
		if (!isAdmittedSender(event, admittedWindows())) {
			throw new Error("This window cannot use desktop controls.");
		}
	}
	if (typeof ipcMain.on === "function") {
		ipcMain.on(
			"desktop-request-abort",
			(event: IpcMainEvent, rawAbortId: unknown) => {
				if (
					!event.senderFrame ||
					!isAdmittedSender(
						{ sender: event.sender, senderFrame: event.senderFrame },
						admittedWindows(),
					)
				) {
					return;
				}
				if (
					typeof rawAbortId !== "string" ||
					!ABORT_ID_SHAPE.test(rawAbortId)
				) {
					return;
				}
				const key = `${senderScope(event.sender)}:${rawAbortId}`;
				const entry = inFlight.get(key);
				if (!entry || entry.sender !== event.sender) return;
				inFlight.delete(key);
				entry.controller.abort();
			},
		);
	}
	// Guarded here as well as at the sender: `registerDesktopIPC` is called with
	// the raw sender in some hosts (and in the contract tests), so the receipt
	// gate must not depend on the caller having wrapped it. Double application is
	// idempotent — the second check simply passes.
	const guarded = guardForegroundReceipts(window, request);
	ipcMain.handle(
		"desktop-request",
		(event, rawInput: unknown, rawAbortId?: unknown) => {
			authorize(event);
			const { input, abortId } = extractAbortId(rawInput, rawAbortId);
			// Only the Settings shell may read receipts or negotiate this grant.
			// Quick send is admitted for chat, not for member privacy choices.
			if (
				input !== null &&
				typeof input === "object" &&
				"op" in input &&
				typeof input.op === "string" &&
				input.op.startsWith("guard.workFalsePositive.") &&
				!isAdmittedSender(event, [{ window: window(), url: expectedUrl }])
			) {
				throw new Error("This window cannot use desktop controls.");
			}
			if (isMeshPairingMainOp(input)) {
				const parsed = desktopRequestSchema.safeParse(input);
				// The transport's own refusal for a malformed op (no Zod text: it can
				// carry user input), so this path answers like every other.
				if (!parsed.success || !MESH_PAIRING_MAIN_OPS.has(parsed.data.op))
					return Promise.resolve({
						status: 422,
						body: { detail: DESKTOP_CONTRACT_REFUSAL_DETAIL },
					});
				return meshPairing
					? meshPairing(event, parsed.data as PairingMainRequest)
					: Promise.resolve(pairingAttestRefusal("listener_unavailable"));
			}
			const refusal = admitDesktopRequest?.(input);
			if (refusal !== null && refusal !== undefined) return refusal;
			let controller: AbortController | undefined;
			let abortKey: string | undefined;
			if (abortId) {
				watchSenderLifecycle(event.sender);
				abortKey = `${senderScope(event.sender)}:${abortId}`;
				const existing = inFlight.get(abortKey);
				if (existing) {
					inFlight.delete(abortKey);
					existing.controller.abort();
				}
				controller = new AbortController();
				inFlight.set(abortKey, { controller, sender: event.sender });
			}
			const cleanup =
				abortKey && controller
					? (() => {
							const trackedKey = abortKey;
							const trackedController = controller;
							return () => {
								if (
									inFlight.get(trackedKey)?.controller === trackedController
								) {
									inFlight.delete(trackedKey);
								}
							};
						})()
					: undefined;
			// The same send for every op. An answer or a chat message only gets main's
			// proof attempt in front of it, so every card, drawer, batch, Enter and
			// composer path is covered here.
			const forward = () =>
				controller ? guarded(input, controller.signal) : guarded(input);
			const answer = proveAnswer ? queuedAskAnswer(input) : null;
			const message = proveMessage ? queuedChatMessage(input) : null;
			let outcome: ReturnType<typeof guarded>;
			try {
				outcome =
					proveAnswer && answer
						? proveAnswer(event, answer, forward)
						: proveMessage && message
							? proveMessage(event, message, forward)
							: forward();
			} catch (error) {
				cleanup?.();
				throw error;
			}
			if (cleanup) {
				outcome.then(cleanup, cleanup);
			}
			/*
			 * The hotkey's fast path, and the ONE if §J.6 asks for: a keymap write
			 * that the backend accepted re-applies the registration without waiting
			 * for the poll. Attached rather than awaited — the renderer's reply must
			 * not wait on our bookkeeping — and deliberately silent on failure: a
			 * refused write changed nothing to re-read, and the refusal itself is
			 * the renderer's to show.
			 */
			if (onKeymapSettingEdited) {
				outcome.then(
					(response) => {
						if (isAcceptedKeymapEdit(input, response)) onKeymapSettingEdited();
					},
					() => {},
				);
			}
			if (onLanguageSettingEdited) {
				outcome.then(
					(response) => {
						if (isAcceptedLanguageEdit(input, response))
							onLanguageSettingEdited();
					},
					() => {},
				);
			}
			return outcome;
		},
	);
	/*
	 * Arm one supplement-frame mount (turn-supplements memo §4.1, lane U-b).
	 *
	 * WHY A CHANNEL AND NOT A RENDERER-SIDE RULE: the main window's child-frame
	 * navigation guard runs in MAIN, so the one permitted navigation per frame
	 * has to be known there, and this is the renderer telling main "the next
	 * child-frame navigation to exactly this URL is mine". The sender check is
	 * the same `authorize` every other channel here uses - the app's own main
	 * frame on its own document - and the URL must be a `data:text/html` mount
	 * (`isArmableMountUrl`), so a compromised renderer still cannot arm a live
	 * URL or an arbitrary scheme. The permit moves nothing by itself: a guard
	 * refusal is answered by whether the URL was armed at all.
	 */
	if (supplementMounts) {
		ipcMain.handle("desktop-supplement-frame-arm", (event, url: unknown) => {
			authorize(event);
			return { ok: supplementMounts.arm(url) };
		});
	}
	// `/exit`: the window closes through the ordinary close path, so macOS
	// keep-alive behaviour applies unchanged in the shipped app. Nothing here
	// touches the backend: a closed window detaches its viewer and every
	// session's owner keeps running. One exception, and it is the other way
	// round from "keep alive": in a `headless` run there is exactly one window,
	// no user and nothing to reopen, so closing it ends the run (and with it the
	// backend this app owns) — see `window-all-closed` in `index.ts`. There is no
	// `beforeunload` handler in this renderer to consult either way.
	ipcMain.handle("desktop-close-window", (event) => {
		authorize(event);
		const owner = window();
		if (owner && !owner.isDestroyed()) owner.close();
	});
	// Watch-lease heartbeat. The renderer reports what it can see; main adds
	// whether it can really deliver a notification and forwards the lease.
	if (notifier) {
		ipcMain.handle("desktop-watch-heartbeat", (event, input: unknown) => {
			authorize(event);
			const args = input as {
				sessionId?: unknown;
				subscriptionId?: unknown;
				visible?: unknown;
				focused?: unknown;
			};
			if (
				typeof args?.sessionId !== "string" ||
				typeof args.subscriptionId !== "string" ||
				typeof args.visible !== "boolean" ||
				typeof args.focused !== "boolean"
			) {
				throw new Error("Invalid watch heartbeat.");
			}
			// A lease names a subscription the backend currently holds. Checked as a
			// SHAPE here, not just for being a string: this handler is the last gate
			// before an authenticated `POST .../watch`, and the backend rejects
			// anything but `[a-f0-9]{32}` with a 422. A malformed id is a lease for
			// a subscription that does not exist, so it is refused before the
			// round trip rather than earning a 422 the renderer cannot act on.
			if (!SUBSCRIPTION_ID_PATTERN.test(args.subscriptionId)) {
				throw new Error("No live event subscription to lease.");
			}
			return notifier.heartbeat(event.sender.id, {
				sessionId: args.sessionId,
				subscriptionId: args.subscriptionId,
				visible: args.visible,
				focused: args.focused,
			});
		});
		/*
		 * The renderer's pane has LEFT this conversation (review round 2, R2-4).
		 *
		 * A withdrawal, not a lease: the pane's watch stopped and its stream was
		 * unsubscribed, but the window is still open, so nothing else would ever
		 * clear the state that says this conversation is on screen. Checked as a
		 * SHAPE for the same reason the heartbeat is — this is the second entry point
		 * to the map the machine-wide presence reads.
		 *
		 * No round trip to the backend: the presence the backend sees is published by
		 * main's own feed beat, which reads this map, so clearing it here is enough
		 * and it cannot fail on a backend that is down (which is exactly when a pane
		 * navigates away to the catalogue).
		 */
		ipcMain.handle("desktop-watch-release", (event, input: unknown) => {
			authorize(event);
			const args = input as { sessionId?: unknown };
			if (typeof args?.sessionId !== "string") {
				throw new Error("Invalid watch release.");
			}
			notifier.releaseWatch(event.sender.id, args.sessionId);
			/*
			 * ...AND THE ROUTING RECORD, not only the presence (QA round 2, Q1).
			 * The presence map answers "may a banner interrupt this window"; the
			 * viewer record answers "which conversation should a click land on", and
			 * the withdrawal above only cleared the first. A click after navigating
			 * away from A was therefore answered with a raise: the record still named
			 * A, the backend read that as "already displayed", skipped
			 * `resume_session`, and reported success, so no later rung corrected it.
			 * Identity-safe and empty-id-safe on the record's side, so the deeper
			 * pane's report survives this cleanup.
			 */
			noteLeftSession?.(args.sessionId);
		});
	}
	/*
	 * Team Bridge message banners: the one renderer -> main channel that may
	 * raise an OS notification this app did not compose from a backend frame.
	 *
	 * The payload is validated in `TeamBridgeNotifier` before anything is
	 * constructed, so an oversized string, an HTML-shaped one or a malformed id
	 * rejects here rather than reaching the OS. The pending-open read is the
	 * rare no-window half: a banner clicked after every window closed leaves its
	 * target for the next renderer, which asks for it exactly once.
	 */
	if (teamBridgeNotifier) {
		const watched = new WeakSet<IpcMainInvokeEvent["sender"]>();
		const authorizeNotifications = (event: IpcMainInvokeEvent) => {
			// Only the shell owns the auth journal, not an admitted auxiliary pane.
			if (!isAdmittedSender(event, [{ window: window(), url: expectedUrl }])) {
				throw new Error("This document cannot use Team Bridge notifications.");
			}
		};
		ipcMain.handle("team-bridge:authority", (event, input: unknown) => {
			authorizeNotifications(event);
			if (!watched.has(event.sender)) {
				watched.add(event.sender);
				const contents = event.sender;
				// Electron 44 emits did-start-navigation BEFORE the guard can cancel
				// will-frame-navigate; cancellation has no commit event. Reset only
				// on a committed document replacement, never on an attempted link.
				// Frame/URL admission above still rejects departing/foreign frames.
				contents.on(
					"did-frame-navigate",
					(_event, _url, _code, _text, mainFrame) => {
						if (mainFrame) teamBridgeNotifier.resetAuthority();
					},
				);
				contents.on("render-process-gone", () =>
					teamBridgeNotifier.resetAuthority(),
				);
				contents.once("destroyed", () => teamBridgeNotifier.resetAuthority());
			}
			teamBridgeNotifier.setAuthority(input);
		});
		ipcMain.handle("team-bridge:notify", (event, input: unknown) => {
			authorizeNotifications(event);
			return teamBridgeNotifier.notify(input);
		});
		ipcMain.handle("team-bridge:read-targets", (event, owner: unknown) => {
			authorizeNotifications(event);
			return teamBridgeNotifier.readTargets(owner);
		});
		ipcMain.handle("team-bridge:dismiss-read", (event, receipt: unknown) => {
			authorizeNotifications(event);
			teamBridgeNotifier.dismissRead(receipt);
		});
		ipcMain.handle("team-bridge:directory", (event, input: unknown) => {
			authorizeNotifications(event);
			teamBridgeNotifier.syncDirectory(input);
		});
		ipcMain.handle("team-bridge:pending-open", (event) => {
			authorizeNotifications(event);
			return teamBridgeNotifier.takePendingOpen();
		});
	}
	// Binary/multipart media relay. Bytes arrive as a structured-clone
	// Uint8Array from preload; the response's bytes go back the same way.
	if (media) {
		ipcMain.handle("desktop-media", (event, input: unknown, bytes: unknown) => {
			authorize(event);
			const payload = relayedBytes(bytes);
			return media(input, payload);
		});
	}
	/*
	 * LINK PREVIEWS: two channels, and neither of them fetches anything. Main
	 * proxies core's resolve/artifact routes through this app's own desktop
	 * transports and caches artifact BYTES on disk (`./link-preview/`). A
	 * third-party URL never reaches this process, and the renderer never names one
	 * in a fetchable position either.
	 *
	 * The SAME `authorize` gate as every other channel here: a frame that somehow
	 * acquired the preload is refused rather than trusted because it reached an IPC
	 * name. The handlers always resolve - a refusal is one of the contract's states -
	 * so a broken link is a card that draws nothing, never an unhandled rejection.
	 */
	if (linkPreview) {
		ipcMain.handle(LINK_PREVIEW_RESOLVE_CHANNEL, (event, input: unknown) => {
			authorize(event);
			return linkPreview.resolve(input);
		});
		ipcMain.handle(LINK_PREVIEW_ARTIFACT_CHANNEL, (event, input: unknown) => {
			authorize(event);
			return linkPreview.artifact(input);
		});
	}
	// Outside `if (linkPreview)`: favicon lookup works before/unpaired to core.
	ipcMain.handle(SITE_FAVICONS_RESOLVE_CHANNEL, (event, input: unknown) => {
		authorize(event);
		if (!siteFavicons) return Promise.resolve({ icons: {} });
		return siteFavicons.resolve(input);
	});
	ipcMain.handle(
		"desktop-open-authorization",
		async (event, operationId: unknown, reopen: unknown = false) => {
			authorize(event);
			if (
				typeof operationId !== "string" ||
				!OPERATION_ID.test(operationId) ||
				typeof reopen !== "boolean"
			) {
				throw new Error("Invalid sign-in operation.");
			}
			// Fetch from the trusted backend, not a renderer-supplied URL. Even an
			// owned renderer cannot use this capability as a general shell opener.
			const response = await request({ op: "auth.status", id: operationId });
			const result = response.body as {
				result?: { auth_url?: unknown };
			} | null;
			const target = result?.result?.auth_url;
			if (response.status !== 200 || typeof target !== "string")
				throw new Error("This sign-in is no longer waiting for a browser.");
			const url = new URL(target);
			if (
				url.username ||
				url.password ||
				(url.protocol !== "https:" &&
					!(
						url.protocol === "http:" &&
						["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
					))
			) {
				throw new Error("The provider returned an invalid sign-in address.");
			}
			if (!reopen && opened.get(operationId) === target) return;
			opened.set(operationId, target);
			while (opened.size > 32)
				opened.delete(opened.keys().next().value as string);
			try {
				await shell.openExternal(target);
			} catch {
				opened.delete(operationId);
				throw new Error("The sign-in page could not be opened. Try again.");
			}
		},
	);

	// Authenticated session event streaming. Frames flow main -> the OWNED
	// window's webContents only; the renderer never sees the bearer, and a
	// stream dies with its subscription rather than leaking frames after the
	// consumer is gone.
	if (streams) {
		ipcMain.handle("desktop-stream-subscribe", (event, args: unknown) => {
			authorize(event);
			const input = args as {
				sessionId?: unknown;
				epoch?: unknown;
				afterSeq?: unknown;
				deltaResume?: unknown;
				openFrame?: unknown;
				inlineUi?: unknown;
				inlineUiProviderLogin?: unknown;
				journalOrder?: unknown;
				orderIds?: unknown;
				peerJournalSource?: unknown;
				condensed?: unknown;
				displayMode?: unknown;
				hideCrossSession?: unknown;
				sideConversation?: unknown;
			};
			if (
				typeof input?.sessionId !== "string" ||
				(input.epoch !== undefined && typeof input.epoch !== "string") ||
				(input.afterSeq !== undefined && typeof input.afterSeq !== "number") ||
				(input.deltaResume !== undefined &&
					typeof input.deltaResume !== "boolean") ||
				(input.openFrame !== undefined &&
					typeof input.openFrame !== "boolean") ||
				(input.inlineUi !== undefined && typeof input.inlineUi !== "boolean") ||
				(input.inlineUiProviderLogin !== undefined &&
					typeof input.inlineUiProviderLogin !== "boolean") ||
				(input.journalOrder !== undefined &&
					typeof input.journalOrder !== "boolean") ||
				(input.peerJournalSource !== undefined &&
					typeof input.peerJournalSource !== "boolean") ||
				(input.condensed !== undefined &&
					typeof input.condensed !== "boolean") ||
				(input.displayMode !== undefined &&
					input.displayMode !== "by-turn" &&
					input.displayMode !== "by-response") ||
				(input.sideConversation !== undefined &&
					typeof input.sideConversation !== "boolean") ||
				(input.hideCrossSession !== undefined &&
					typeof input.hideCrossSession !== "boolean") ||
				(input.orderIds !== undefined &&
					(!Array.isArray(input.orderIds) ||
						input.orderIds.length > 512 ||
						input.orderIds.some(
							(id) =>
								typeof id !== "string" || id.length === 0 || id.length > 128,
						)))
			) {
				throw new Error("Invalid stream subscription.");
			}
			const sender = event.sender;
			watchSenderLifecycle(sender);
			const relay = streams();
			let pending: RelayEvent[] = [];
			let pendingBytes = 0;
			let flushTimer: ReturnType<typeof setTimeout> | null = null;
			let closed = false;
			let subscribedStreamId = "";
			const clearFlushTimer = () => {
				if (flushTimer !== null) {
					clearTimeout(flushTimer);
					flushTimer = null;
				}
			};
			const closeStream = () => {
				if (closed) return;
				closed = true;
				clearFlushTimer();
				pending = [];
				pendingBytes = 0;
				if (subscribedStreamId) {
					activeStreams.delete(subscribedStreamId);
					relay.unsubscribe(subscribedStreamId);
				}
			};
			// Drain coalesced streaming delta frames in strict FIFO order. Single
			// frames stay on `desktop-stream-event` for test compatibility; batches
			// of >=2 use `desktop-stream-batch` to cut IPC serialization wakeups.
			const flushPending = () => {
				clearFlushTimer();
				if (pending.length === 0) return;
				if (closed || sender.isDestroyed()) {
					closeStream();
					return;
				}
				const batch = pending;
				pending = [];
				pendingBytes = 0;
				if (batch.length === 1) {
					sender.send("desktop-stream-event", batch[0]);
				} else {
					sender.send("desktop-stream-batch", batch);
				}
			};
			const handle = relay.subscribe(
				{
					sessionId: input.sessionId,
					epoch: input.epoch as string | undefined,
					afterSeq: input.afterSeq as number | undefined,
					deltaResume: input.deltaResume as boolean | undefined,
					openFrame: input.openFrame as boolean | undefined,
					inlineUi: input.inlineUi as boolean | undefined,
					...(input.inlineUiProviderLogin === true
						? { inlineUiProviderLogin: true }
						: {}),
					journalOrder: input.journalOrder as boolean | undefined,
					orderIds: input.orderIds as string[] | undefined,
					peerJournalSource: input.peerJournalSource as boolean | undefined,
					condensed: input.condensed as boolean | undefined,
					displayMode: input.displayMode as
						| "by-turn"
						| "by-response"
						| undefined,
					hideCrossSession: input.hideCrossSession as boolean | undefined,
					...(input.sideConversation === true
						? { sideConversation: true }
						: {}),
				},
				(frame) => {
					if (closed) return;
					if (sender.isDestroyed()) {
						subscribedStreamId ||= frame.streamId;
						closeStream();
						return;
					}
					if (isImmediateStreamFrame(frame)) {
						flushPending();
						if (closed) return;
						stampSnapshotSend(
							frame.kind === "data" ? frame.receipt : undefined,
						);
						sender.send("desktop-stream-event", frame);
						if (frame.kind === "end" || frame.kind === "error") {
							closed = true;
							clearFlushTimer();
							activeStreams.delete(subscribedStreamId || frame.streamId);
						}
						return;
					}
					pending.push(frame);
					if (frame.kind === "data") pendingBytes += frame.data.length;
					if (
						pending.length >= STREAM_COALESCE_MAX_FRAMES ||
						pendingBytes >= STREAM_COALESCE_MAX_BYTES
					) {
						flushPending();
						return;
					}
					if (flushTimer === null) {
						flushTimer = setTimeout(flushPending, STREAM_COALESCE_MS);
						flushTimer.unref?.();
					}
				},
			);
			subscribedStreamId = handle.streamId;
			if (!closed) {
				activeStreams.set(handle.streamId, { sender, close: closeStream });
			}
			return handle;
		});
		ipcMain.handle("desktop-stream-unsubscribe", (event, streamId: unknown) => {
			authorize(event);
			if (typeof streamId !== "string") return;
			const tracked = activeStreams.get(streamId);
			if (tracked) {
				tracked.close();
				return;
			}
			streams().unsubscribe(streamId);
		});
	}
}

/**
 * THE QWEN VOICE CHANNELS (`src/main/voice/qwen-voice.ts`; the main <-> renderer
 * contract in `shared/desktop-contract.ts`, `QwenVoiceBridge`). Admitted for the
 * MAIN window's own document only - the mini view has no voice - by the same
 * frame check every desktop channel uses. The renderer's values are untrusted:
 * `QwenVoice` validates each one, and `speak` is honoured only for a text main
 * relayed itself.
 */
export function registerQwenVoiceIPC(
	window: () => BrowserWindow | null,
	expectedUrl: string,
	voice: {
		/** The person's switch (default off); see `qwen-voice-setting.ts`. */
		getEnabled: () => boolean;
		setEnabled: (on: boolean) => Promise<boolean>;
		result: (input: unknown) => boolean;
		speak: (input: unknown) => { spoken: boolean; reason?: string };
		start: (reason: "renderer") => Promise<unknown>;
		getStatus: () => unknown;
		/** Open the OS microphone pane (macOS); a fixed main-only URL. */
		openMicSettings: () => void;
		/**
		 * The strip's two controls. Pause closes the hidden page (releasing the
		 * microphone) and keeps the models warm; mute silences the page's own
		 * playback. Both answer the new status, which is what the strip paints.
		 */
		pause: () => unknown;
		resume: () => unknown;
		setMuted: (muted: boolean) => unknown;
		/** The voice's own output level, a whole percent; the app-owned page applies it. */
		setVolume: (percent: number) => void;
		/** Whether the person's speech may cut a playing reply; the voice page applies it. */
		setKeepReading: (on: boolean) => void;
		/** Stop the audio now playing; the rig stays up (a speech press barges in). */
		cancelPlayback: () => void;
	},
): void {
	const authorize = (event: IpcMainInvokeEvent): void => {
		if (!isAdmittedSender(event, [{ window: window(), url: expectedUrl }])) {
			throw new Error("This window cannot use desktop controls.");
		}
	};
	ipcMain.handle("voice.qwen.enabled.get", (event) => {
		authorize(event);
		return voice.getEnabled();
	});
	ipcMain.handle("voice.qwen.enabled.set", (event, on: unknown) => {
		authorize(event);
		return voice.setEnabled(on === true);
	});
	ipcMain.handle("voice.qwen.result", (event, input: unknown) => {
		authorize(event);
		return voice.result(input);
	});
	ipcMain.handle("voice.qwen.speak", (event, input: unknown) => {
		authorize(event);
		return voice.speak(input);
	});
	ipcMain.handle("voice.qwen.start", (event) => {
		authorize(event);
		return voice.start("renderer");
	});
	ipcMain.handle("voice.qwen.status.get", (event) => {
		authorize(event);
		return voice.getStatus();
	});
	ipcMain.handle("voice.qwen.open-mic-settings", (event) => {
		authorize(event);
		voice.openMicSettings();
	});
	ipcMain.handle("voice.qwen.pause", (event) => {
		authorize(event);
		return voice.pause();
	});
	ipcMain.handle("voice.qwen.resume", (event) => {
		authorize(event);
		return voice.resume();
	});
	/**
	 * MUTE IS TYPED, not passed through: the renderer's value is untrusted, and
	 * the only two meanings here are "muted" and "not muted".
	 */
	ipcMain.handle("voice.qwen.mute", (event, muted: unknown) => {
		authorize(event);
		return voice.setMuted(muted === true);
	});
	/**
	 * VOLUME IS TYPED TOO: the renderer's value is untrusted, so anything that is
	 * not a finite number is dropped (full volume stays), and the rest is clamped
	 * to a whole percent. Nothing is persisted here; the renderer owns the value
	 * and pushes it.
	 */
	ipcMain.handle("voice.qwen.volume", (event, percent: unknown) => {
		authorize(event);
		if (typeof percent !== "number" || !Number.isFinite(percent)) return;
		voice.setVolume(Math.min(100, Math.max(0, Math.round(percent))));
	});
	/**
	 * KEEP-READING IS TYPED: the only two meanings are on and off, and only a real
	 * `true` turns it on, so a stray value from the renderer leaves today's
	 * barge-in in place. Nothing is persisted here; the renderer owns the value.
	 */
	ipcMain.handle("voice.qwen.keep-reading", (event, on: unknown) => {
		authorize(event);
		voice.setKeepReading(on === true);
	});
	ipcMain.handle("voice.qwen.cancel-playback", (event) => {
		authorize(event);
		voice.cancelPlayback();
	});
}
