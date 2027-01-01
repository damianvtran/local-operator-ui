/**
 * Main's silent proof that a CHAT MESSAGE the operator typed is theirs.
 *
 * WHY THIS EXISTS. When an ask card is open and the operator answers in the
 * chat composer instead of the card, the agent settles the ask with
 * `ask_withdraw answered_in_chat` and the runtime records the answer as the
 * `chat` surface (`unverified`). Core's per-runtime AF_UNIX attestation listener
 * (the same one `ask-attest.ts` dials for a queued-ask answer) also accepts a
 * silent signed-app attestation of the operator's EXACT chat message text, so
 * the runtime can let that chat answer count as the operator's.
 *
 * WHAT MAIN SENDS. One frame on `<config>/run/attest/<session_id>.sock`:
 *   `{"op":"operator_message_attest","session_id":"...","request_id":"...","text_sha256":"..."}`
 * `request_id` is the renderer's message request id (the desktop route forwards
 * it as the runtime prompt frame's `command_id`), so the runtime binds the
 * attestation to that exact message. `text_sha256` is the lowercase hex sha256
 * of the exact UTF-8 text the renderer asked to send, nothing else - the
 * runtime matches it against the message it receives. Main never logs the text
 * or its digest.
 *
 * WHAT IS STILL PROTECTED. The same provenance gate and human-input reads as
 * `AskAnswerProver` (`ask-attest.ts`), because the question is the same one: is
 * a person driving this signed app's main window right now?
 *   - the shared provenance gate (`app-attest.ts`): packaged signed macOS app,
 *     no debugger/CDP/dev flags/window-mode refusal, main window visible,
 *     focused and with no DevTools open;
 *   - the same sending document/main frame before and after the activation read;
 *   - a mouse press or Enter/Space main saw on that webContents within
 *     `ASK_INPUT_WINDOW_MS` (`RecentUserInput`), and the page's own transient
 *     activation read from an isolated world.
 * Dev and unsigned builds never attest; neither does any other window.
 *
 * IT NEVER GATES AND NEVER WAITS. An ordinary chat message never starts or
 * engages a runtime: main only dials a listener that is ALREADY there
 * (`existsSync` on the session's socket). `forward` is called immediately - the
 * proof runs BESIDE the sent message, never before it, so a chat send adds no
 * latency (the runtime accepts either arrival order: attestation before the
 * prompt dispatch consumes it, or after the prompt upgrades it by
 * `request_id` + digest). Any refusal, missing socket, dial failure, timeout or
 * error is logged with the session id and the reason only, at most
 * `MESSAGE_ATTEST_BOUND_MS` later, and never reaches the send.
 *
 * NO `electron` IMPORT. Every Electron fact arrives through
 * `MessageAttestHost`, so this is tested with typed doubles and a real socket
 * (`scripts/operator-message-attest.test.mjs`).
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	type DesktopResponse,
	desktopRequestSchema,
} from "../shared/desktop-contract";
import {
	type AttestDialFailure,
	type AttestDocument,
	type AttestProvenanceFacts,
	type AttestProvenanceRefusal,
	attestProvenanceRefusal,
	boundedActivation,
	dialAttest,
	sameAttestDocument,
} from "./app-attest";
import { askAttestSocketPath } from "./ask-attest";

/** Core's frame `op` for an operator chat message. */
export const MESSAGE_ATTEST_FRAME_OP = "operator_message_attest";

/**
 * How long ONE background proof attempt may run, in ms.
 *
 * The proof never delays the send (the message is forwarded immediately), so
 * this bounds only how long a dial and its cleanup may hold a socket open and
 * how late its miss can be logged. Two seconds sits above a warm listener's
 * verify (~0.2-0.6 s warm, ~2 s under load) and only partly covers a cold one -
 * a cold runtime's first verify can take longer, and that message simply stays
 * unproven. The dial is cut at the same bound.
 */
export const MESSAGE_ATTEST_BOUND_MS = 2_000;

/** The chat message in a renderer's request; never the frozen body itself. */
export type QueuedChatMessage = {
	sessionId: string;
	requestId: string;
	text: string;
};

/**
 * The `sessions.message` in a renderer's request when it carries text and a
 * request id, or null for anything else: another op, a body the contract
 * refuses (which goes on to be refused by the transport, as it always was), an
 * empty text (an images-only send carries no typed words to attest), or a
 * missing/empty requestId (the runtime binds the attestation to it).
 */
export function queuedChatMessage(input: unknown): QueuedChatMessage | null {
	if ((input as { op?: unknown } | null)?.op !== "sessions.message")
		return null;
	const parsed = desktopRequestSchema.safeParse(input);
	if (!parsed.success || parsed.data.op !== "sessions.message") return null;
	const { sessionId, requestId, text } = parsed.data;
	if (text.length === 0) return null;
	if (typeof requestId !== "string" || requestId.length === 0) return null;
	return { sessionId, requestId, text };
}

/** Core's `operator_message_attest` frame: the text itself never leaves main. */
export type MessageAttestFrame = {
	op: typeof MESSAGE_ATTEST_FRAME_OP;
	session_id: string;
	request_id: string;
	text_sha256: string;
};

/** The frame for one message: request id + sha256 of its EXACT UTF-8 text. */
export function messageAttestFrame(
	message: QueuedChatMessage,
): MessageAttestFrame {
	return {
		op: MESSAGE_ATTEST_FRAME_OP,
		session_id: message.sessionId,
		request_id: message.requestId,
		text_sha256: createHash("sha256")
			.update(Buffer.from(message.text, "utf8"))
			.digest("hex"),
	};
}

/** Why a chat message went out without a proof. Fixed strings: main logs them. */
export type MessageAttestMiss =
	| AttestProvenanceRefusal
	| AttestDialFailure
	/** The sending document is not the main window's main frame. */
	| "no_window"
	/** Main saw no press on this window within `ASK_INPUT_WINDOW_MS`. */
	| "no_recent_input"
	/** The page itself reports no transient activation. */
	| "no_user_action"
	/** The sending document changed (navigation, renderer loss) meanwhile. */
	| "document_changed"
	/** Anything unexpected. The message still goes out. */
	| "error";

/** What main supplies per chat message; every field is main's own reading. */
export type MessageAttestHost = {
	/** The gate's facts, read at the moment of the call. */
	facts: () => AttestProvenanceFacts;
	/** The SENDING document, or null when it is not the main window's main frame. */
	document: () => AttestDocument | null;
	/** When main last saw a press on this window, if recently (`RecentUserInput`). */
	recentPress: () => number | null;
	/** Isolated-world `navigator.userActivation.isActive`. */
	userActivation: () => Promise<boolean>;
	configDir: () => string;
	/**
	 * Fail-safe open-ask gate: whether `sessionId` may currently have an open
	 * ask that could consume `operator_message_attest`. Defaults to `() => true`
	 * so callers without a live open-ask tracker keep unconditional behavior;
	 * when it returns `false`, main skips the background proof and socket dial
	 * while still calling `forward` immediately.
	 */
	shouldAttest?: (sessionId: string) => boolean;
	/** Main's log: a session id and a reason, never the message or its digest. */
	log?: (line: string) => void;
	/** Override for `MESSAGE_ATTEST_BOUND_MS` (tests). */
	boundMs?: number;
	attest?: typeof dialAttest;
};

/** Try to attest `message`: null when the runtime accepted it, else why not. */
async function attempt(
	message: QueuedChatMessage,
	host: MessageAttestHost,
	deadline: number,
): Promise<MessageAttestMiss | null> {
	const refused = attestProvenanceRefusal(host.facts());
	if (refused) return refused;
	const document = host.document();
	if (!document) return "no_window";
	if (host.recentPress() === null) return "no_recent_input";
	if (!(await boundedActivation(() => host.userActivation())))
		return "no_user_action";
	// Re-proved after the activation read, right before the dial: a wait there
	// must not become a time in which the window lost focus, DevTools opened or
	// the page navigated and main still vouches.
	const late = attestProvenanceRefusal(host.facts());
	if (late) return late;
	const current = host.document();
	if (!current || !sameAttestDocument(document, current))
		return "document_changed";
	const socketPath = askAttestSocketPath(host.configDir(), message.sessionId);
	// An ordinary chat message never starts or engages a runtime: no socket means
	// no listener to prove to (a parked session, an older core, a non-macOS host).
	if (!existsSync(socketPath)) return "listener_unavailable";
	const timeoutMs = deadline - performance.now();
	if (timeoutMs <= 0) return "timeout";
	return (host.attest ?? dialAttest)(socketPath, messageAttestFrame(message), {
		timeoutMs,
	});
}

/**
 * Send one chat message, attested when it can be. `forward` is the ordinary
 * send of the body the renderer gave, and it is called EXACTLY ONCE, at once:
 * the proof runs BESIDE the send and never delays it. That is the whole
 * contract: this can add a proof (bounded by `MESSAGE_ATTEST_BOUND_MS`) and
 * take nothing away - no gating, no waiting, no unhandled rejection.
 */
export function proveOperatorMessage(
	message: QueuedChatMessage,
	host: MessageAttestHost,
	forward: () => Promise<DesktopResponse>,
): Promise<DesktopResponse> {
	const response = forward();
	let attestNeeded = true;
	if (host.shouldAttest) {
		try {
			attestNeeded = host.shouldAttest(message.sessionId) !== false;
		} catch {
			// Fail safe: a broken predicate never suppresses a needed attestation.
			attestNeeded = true;
		}
	}
	if (attestNeeded)
		void proveInBackground(message, host).catch(() => undefined);
	return response;
}

/**
 * Prove and log one miss (session id and reason only) without ever surfacing an
 * error: the message has already left, so this is bookkeeping and a dial only.
 */
async function proveInBackground(
	message: QueuedChatMessage,
	host: MessageAttestHost,
): Promise<void> {
	const boundMs = host.boundMs ?? MESSAGE_ATTEST_BOUND_MS;
	const deadline = performance.now() + boundMs;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const miss = await Promise.race([
		attempt(message, host, deadline).catch((): MessageAttestMiss => "error"),
		new Promise<MessageAttestMiss>((resolve) => {
			timer = setTimeout(() => resolve("timeout"), boundMs);
		}),
	]);
	clearTimeout(timer);
	if (miss === null) return;
	try {
		host.log?.(`Message in ${message.sessionId}: not attested (${miss})`);
	} catch {
		// The proof runs beside the send and must never surface an error.
	}
}
