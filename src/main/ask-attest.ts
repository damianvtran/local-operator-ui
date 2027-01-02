/**
 * The main-process half of making an ordinary Send count as the OPERATOR'S answer.
 *
 * WHY THIS EXISTS. Core stamps every ask answer with the surface that gave it
 * (`asks/surfaces`), and the dangerous-delete guard counts an answer as consent
 * only when that stamp is proved. A runtime the wake supervisor, a peer or a
 * model's `bash` started gives the desktop app no capability to prove with, so the
 * operator's own click landed as `by.surface = unverified` and the guard refused
 * it (incidents a-48e3, a-73d3). Core's fix (`asks/app_attest.py`, local-operator
 * #4132) is a per-runtime AF_UNIX listener at
 * `<config>/run/attest/<session_id>.sock` that identifies its dialler by kernel
 * audit token and the app's CODE SIGNATURE, and records the exact answer content
 * that dialler attests, single-use, for 30 s. When serve's ordinary `ask_respond` /
 * `ask_revise` then carries the SAME content, the stamp is `desktop`. This module
 * is that dialler, plus the one decision core cannot make from outside the
 * process: whether a PERSON is driving this window right now.
 *
 * SILENT, BY THE OPERATOR'S DECISION. The first version proved an answer only
 * through a second door ("Sign and send...") and a native confirmation sheet. In
 * a-73d3 the operator pressed the ordinary Send, as anyone would, and the approval
 * did not count. The operator asked for no OS popup, no Touch ID and no extra
 * button: "we must prioritize smooth user experience and minimal clicks". So the
 * plain `sessions.answer` carries the proof itself, and nothing is asked twice.
 *
 * WHAT IS STILL PROTECTED. The desktop API is reachable by anything holding the
 * desktop bearer: an agent the operator runs, a peer, Team Bridge, a relay. None of
 * them passes through this process, so none can produce a proven answer; theirs is
 * stamped `unverified` exactly as before and the guard keeps refusing it. Dev and
 * unsigned builds never attest (decision D4), nor does a window that is unfocused,
 * driven over CDP, or has DevTools open.
 *
 * WHAT WAS GIVEN UP. The sheet was a surface no page script could draw or click, so
 * a person had confirmed the exact words. That is gone: main now proves that a
 * person used this window within the last few seconds, NOT that they chose this
 * answer. A script running INSIDE the app's own main window (a compromised
 * dependency, an injection bug) could ride on a real click within
 * `ASK_INPUT_WINDOW_MS` and have an answer of its own choosing attested. After a
 * Send main accepted, that script could also ride the batch rule below, up to
 * `ASK_PRESS_CAP_MS` after the click. The operator accepted that for a Send that
 * just works.
 *
 * WHAT NEITHER VERSION STOPS. OS-level synthetic input looks like a person to this
 * process: Accessibility-granted automation, including this harness's own
 * `computer` tool, which could click the old sheet just as well.
 *
 * ATTEST ONLY WHEN all of this holds, every fact read by main:
 *   - the shared provenance gate (`app-attest.ts`), from the main window's own main
 *     frame, and still the same document immediately before each dial;
 *   - a mouse press or Enter/Space that MAIN saw on that webContents within
 *     `ASK_INPUT_WINDOW_MS` (`RecentUserInput`), and the page's own transient
 *     activation read from an isolated world. OR, for a batch, the press main
 *     accepted for the previous Send: Submit all sends its asks one after another,
 *     and a slow first proof would otherwise outlive the press for the rest. That
 *     needs the same document, a Send within `ASK_BATCH_GAP_MS` of main answering
 *     the previous one, and no more than `ASK_PRESS_CAP_MS` since the press itself.
 *     It replaces ONLY these two reads; every other check here runs for each ask;
 *   - main's own `asks.list` read has the ask, still answerable for this act, and no
 *     answered question is secret (a secret is never consent).
 *
 * IT NEVER GATES. Any miss, refusal, timeout or error forwards the same body once,
 * as if this module were not here. Everything together is bounded by
 * `ASK_ATTEST_BOUND_MS` and at most `ASK_ATTEST_MAX_DIALS` dials. The one cost is
 * the proof: when the receipt says the answer is not consent-bearing, main logs why
 * (`AskAnswerProver`), never the words. A quit ends the wait at once (`forwardWaiting`), so the answer leaves before the app does.
 *
 * WHICH ACTS. Only `respond` and `revise`: they carry an answer the guard may read
 * as consent. Decline, dismiss and gate (`epoch`) answers are never touched.
 *
 * NO `electron` IMPORT. Every Electron fact arrives through `AskAttestHost`, so this
 * is tested with typed doubles and a real socket (`scripts/ask-attest.test.mjs`).
 */

import { createHash } from "node:crypto";
import {
	ASK_ATTEST_BOUND_MS,
	type DesktopRequest,
	type DesktopResponse,
	desktopRequestSchema,
} from "../shared/desktop-contract";
import type { DesktopFeedFrame } from "../shared/desktop-session-contract";
import {
	FAST_SNAPSHOT_PARSE_BYTES,
	detectTopLevelFrameType,
	extractSnapshotFrontendSlice,
} from "../shared/stream-frame-scan";
import {
	type AttestDialFailure,
	type AttestDocument,
	type AttestProvenanceFacts,
	type AttestProvenanceRefusal,
	attestProvenanceRefusal,
	attestSocketPath,
	boundedActivation,
	dialAttest,
	sameAttestDocument,
} from "./app-attest";

/** Core's frame `op` (`AttestService._ask_frame`). */
export const ASK_ATTEST_FRAME_OP = "ask_attest";

/**
 * The isolated world main reads page activation in. Not 0 (the page's own world,
 * where a script can redefine `navigator.userActivation`), not 999 (the preload
 * world) and not the pairing probe's 1984, so the two probes never share globals.
 */
export const ASK_ATTEST_PROBE_WORLD_ID = 1_985;

/**
 * The most ONE dial to the attestation listener may take before it is cut and a
 * retry considered, in ms. Every dial gets `min(remaining bound, this cap)`.
 *
 * WHY 14 s. One uncapped dial used to receive `deadline - now`, so a slow cold
 * dial consumed the whole bound and no retry could ever run. 14 s sits above the
 * measured ~12.6 s cold runtime verify in `a-ff11` (load ~30 + concurrent runtime
 * boot and MCP spawns), so a normal cold verify still finishes on its first
 * socket without a reconnect, and leaves `20_000 - 14_000 = 6_000` ms of the
 * 20 s `ASK_ATTEST_BOUND_MS` after a max-length first dial for a retry on the
 * runtime's now-warm or single-flighted static cache (~0.2-0.6 s warm, ~2 s
 * under load). A third dial still fits inside that remaining budget if the
 * second also fails fast. (`ATTEST_DIAL_TIMEOUT_MS` in `app-attest.ts` stays the
 * default for callers that pass no `timeoutMs`; ask answers pass theirs here.)
 */
export const ASK_ATTEST_DIAL_CAP_MS = 14_000;

/**
 * The most attestation dials ONE answer may ever start, whatever fails.
 *
 * WHY 3. Retries exist for two transient states: a cold listener whose verify
 * outran the first socket (`"timeout"`), and a listener still coming up
 * (`"listener_unavailable"`, with `ensureListener` between dials). Three dials
 * cover initial attempt, cold timeout retry and one spare, while hard-bounding
 * a persistently timing-out or missing listener so it can never loop; every
 * dial also stays inside `ASK_ATTEST_BOUND_MS` via its `timeoutMs`.
 */
export const ASK_ATTEST_MAX_DIALS = 3;

/**
 * How recent the person's last press must be for a Send to be theirs.
 *
 * Chromium's own transient user activation lasts 5 s (`kActivationLifespan`), and
 * the isolated-world read below is already bound by it, so a longer window here
 * would add nothing and a shorter one would refuse what the browser still calls
 * the user's gesture.
 */
export const ASK_INPUT_WINDOW_MS = 5_000;

/**
 * How soon after main answers one Send the next must arrive to be the same batch.
 *
 * Counted from the ANSWER, not from the proof: the renderer sends the next ask only
 * once the previous one has returned, and that forward alone takes a good part of a
 * second. What is left to cover is the renderer's own turn and one IPC hop.
 */
export const ASK_BATCH_GAP_MS = 1_000;

/**
 * The longest one press can cover a batch, counted from the press itself.
 *
 * WHY THIS NUMBER. The largest batch among 2,502 recorded answers was 5 (49 batches
 * in all, 2026-12-23), and the cap must still cover it when the first proof uses
 * the whole of `ASK_ATTEST_BOUND_MS` (20 s): 20 s bound + ~0.6 s forward + 4 x
 * ~1.6 s for the four asks between it and the last (a localhost `asks.list` read,
 * a ~0.5 s proof on a checked runtime, a ~0.6 s forward and the renderer's turn),
 * i.e. ~27.0 s. In `submitAll` (`scripts/ask-attest.test.mjs`, turn 20 ms, proof
 * 500 ms, forward 600 ms) the fifth ask's press check lands at `24_000 + 4 * readMs`
 * ms, so at the largest tested `readMs` (200 ms) it is 24.8 s and
 * `ASK_ATTEST_BOUND_MS + 12_000` (32 s) leaves 7.2 s of headroom (>= 1 s asserted
 * for every `readMs` there: 0, 50, 90, 200 ms). A longer or slower batch still
 * sends every answer; the ones past the cap go unproven.
 */
export const ASK_PRESS_CAP_MS = ASK_ATTEST_BOUND_MS + 12_000;

/**
 * How long a quit waits for an answer it just released to leave the process.
 *
 * Measured on Electron 45.1.0 (2026-12-23, load ~120): without a wait, 3 of 25
 * quits never delivered the released request to a local server; with it, 25 of 25
 * did. An answer usually returns in ~0.6 s, and a daemon too busy to reply must
 * not hold the quit.
 */
export const ASK_QUIT_LEAVE_MS = 1_000;

/**
 * How often a parked session's engage looks for its stream and its runtime.
 *
 * `engageSessionThroughStream` sleeps one beat before it leases and one between
 * roster reads, and its default is 5 s (it was built for an update's re-engage,
 * which nobody is watching). At that pace a parked session could never be proven
 * inside `ASK_ATTEST_BOUND_MS`.
 */
export const ASK_ENGAGE_BEAT_MS = 200;

/** Why an answer went out without a proof. Fixed strings: they are what main logs. */
export type AskAttestMiss =
	| AttestProvenanceRefusal
	| AttestDialFailure
	/** Main saw no press on this window within `ASK_INPUT_WINDOW_MS`. */
	| "no_recent_input"
	/** The page itself reports no transient activation. */
	| "no_user_action"
	/** The sending document changed (navigation, renderer loss) meanwhile. */
	| "document_changed"
	/** Main's own read of the asks failed. */
	| "ask_read_failed"
	/** Main's read has no such ask here, or it can no longer take this act. */
	| "ask_closed"
	/** An answered question is secret: never attested. */
	| "secret_answer"
	/** A change to an answer that was not itself proven (core keeps the weakest). */
	| "answer_unconfirmed"
	/** The session has no runtime with a listener, and none could be started. */
	| "runtime_not_started"
	/** The app began to quit while this answer waited for its proof. */
	| "app_quitting"
	/** Anything unexpected. The answer still goes out. */
	| "error";

/**
 * Core's `asks.surfaces.GUARD_TRUSTED_SURFACES`: the stamps the dangerous-delete
 * guard counts as the operator's — terminal, tui, desktop, mirror, phone.
 * Mirrored, not owned: main reads it only to skip a revise that core's
 * weakest-surface fold could never honour. Update this set whenever core's
 * changes (`scripts/ask-attest.test.mjs` pins it).
 */
export const GUARD_TRUSTED_SURFACES: ReadonlySet<string> = new Set([
	"terminal",
	"tui",
	"desktop",
	"mirror",
	"phone",
]);

/** The ordinary answer op, whichever of its shapes it carries. */
export type AskForwardRequest = Extract<
	DesktopRequest,
	{ op: "sessions.answer" }
>;

/** The `respond`/`revise` shape of `sessions.answer`: the only one ever attested. */
export type QueuedAskAnswer = Pick<AskForwardRequest, "sessionId" | "revise"> &
	Required<Pick<AskForwardRequest, "askId" | "answers">>;

/**
 * The queued-ask answer in a renderer's request, or null when it is anything else:
 * another op, a decline, a dismissal, a gate answer, or a body the contract refuses
 * (which goes on to be refused by the transport, as it always was).
 */
export function queuedAskAnswer(input: unknown): QueuedAskAnswer | null {
	if ((input as { op?: unknown } | null)?.op !== "sessions.answer") return null;
	const parsed = desktopRequestSchema.safeParse(input);
	if (!parsed.success || parsed.data.op !== "sessions.answer") return null;
	const { sessionId, askId, answers, revise, decline, dismiss, epoch } =
		parsed.data;
	if (askId === undefined || answers === undefined) return null;
	if (decline || dismiss || epoch !== undefined) return null;
	return { sessionId, askId, answers, revise };
}

/**
 * The ONE answer an attestation vouches for, copied and frozen before the first
 * await, so nothing can change it between main's reads and the dial.
 */
export type FrozenAskAnswer = Readonly<{
	sessionId: string;
	askId: string;
	act: "respond" | "revise";
	answers: Readonly<Record<string, readonly string[]>>;
}>;

export function freezeAskAnswer(request: QueuedAskAnswer): FrozenAskAnswer {
	const answers: Record<string, readonly string[]> = {};
	for (const [questionId, values] of Object.entries(request.answers))
		answers[questionId] = Object.freeze(values.map((value) => String(value)));
	return Object.freeze({
		sessionId: request.sessionId,
		askId: request.askId,
		act: request.revise === true ? "revise" : "respond",
		answers: Object.freeze(answers),
	});
}

/** One image as core's dispatch arm receives it (`data_b64` is the payload). */
export type AskWireImage = {
	question_id: string;
	mime_type: string;
	data_b64: string;
};

/** One attested image: core's `attested_images` shape. */
export type AskAttestImage = {
	question_id: string;
	mime_type: string;
	sha256: string;
};

/**
 * Core's `image_digests` rule: sha256 hex of the base64-DECODED bytes (never the
 * base64 text - the core contract test pins that exact mistake as `unverified`),
 * bound to the question it answers and its MIME type, sorted (order is not part of
 * the answer). The queued-ask route carries no images today, so `askAttestFrame`
 * defaults to none; this is the rule a future image answer must use.
 *
 * STANDARD ALPHABET ONLY (code review round 1, M1). Node's base64 decoder also
 * accepts the URL-safe `-`/`_`; Python's `b64decode` does not (it drops them and
 * then fails), so the two sides would digest different bytes for one payload.
 * Such a payload THROWS here: a caller must refuse to attest an image core could
 * never match rather than send a digest that silently fails closed.
 */
export function askImageDigests(
	images: readonly AskWireImage[],
): AskAttestImage[] {
	return images
		.map((image) => {
			const text = String(image.data_b64 ?? "");
			if (/[-_]/.test(text))
				throw new RangeError("image data is not standard base64"); // i18n: ignore main-process diagnostic, never shown
			return {
				question_id: String(image.question_id ?? ""),
				mime_type: String(image.mime_type ?? ""),
				sha256: createHash("sha256")
					.update(Buffer.from(text, "base64"))
					.digest("hex"),
			};
		})
		.sort((a, b) =>
			a.question_id !== b.question_id
				? a.question_id < b.question_id
					? -1
					: 1
				: a.mime_type !== b.mime_type
					? a.mime_type < b.mime_type
						? -1
						: 1
					: a.sha256 < b.sha256
						? -1
						: a.sha256 > b.sha256
							? 1
							: 0,
		);
}

/**
 * The frame core's `AttestService._ask_frame` reads. EVERY key is always present
 * (the core contract test `test_ask_attest_contract.py` pins the key set):
 * `images` is `[]` when none, and `reason` is `null` because only a dismissal
 * carries one and a dismissal is never attested here.
 */
export type AskAttestFrame = {
	op: typeof ASK_ATTEST_FRAME_OP;
	session_id: string;
	ask_id: string;
	act: "respond" | "revise";
	answers: Record<string, string[]>;
	images: AskAttestImage[];
	reason: null;
};

export function askAttestFrame(
	answer: FrozenAskAnswer,
	images: readonly AskWireImage[] = [],
): AskAttestFrame {
	const answers: Record<string, string[]> = {};
	for (const [questionId, values] of Object.entries(answer.answers))
		answers[questionId] = [...values];
	return {
		op: ASK_ATTEST_FRAME_OP,
		session_id: answer.sessionId,
		ask_id: answer.askId,
		act: answer.act,
		answers,
		images: askImageDigests(images),
		reason: null,
	};
}

/** `<config>/run/attest/<session_id>.sock` - core's `socket_path(run_dir, sid)`. */
export function askAttestSocketPath(
	configDir: string,
	sessionId: string,
): string {
	return attestSocketPath(configDir, `${sessionId}.sock`);
}

/** One question as MAIN reads it: only what the checks use. */
export type MainAskQuestion = {
	id: string;
	question: string;
	options: string[];
	secret: boolean;
};

/** One ask as MAIN reads it from `asks.list`. */
export type MainAskRow = {
	askId: string;
	sessionId: string;
	status: string;
	delivered: boolean;
	/** Epoch ms of the deadline, or null when the row names none. */
	expiresAtMs: number | null;
	/** `answered_by.surface` of the recorded answer, or null when the row has none. */
	answeredBySurface: string | null;
	questions: MainAskQuestion[];
};

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function mainAskRow(raw: unknown): MainAskRow | null {
	const row = record(raw);
	if (!row || !Array.isArray(row.questions)) return null;
	const questions: MainAskQuestion[] = [];
	for (const item of row.questions) {
		const question = record(item);
		if (!question || !str(question.id)) return null;
		questions.push({
			id: str(question.id),
			question: str(question.question),
			options: Array.isArray(question.options)
				? question.options.map((option) => str(record(option)?.label))
				: [],
			secret: question.secret === true,
		});
	}
	const expires = row.expires_at;
	return {
		askId: str(row.ask_id),
		sessionId: str(row.session_id),
		status: str(row.status),
		delivered: row.delivered === true,
		expiresAtMs:
			typeof expires === "number" && Number.isFinite(expires) ? expires : null,
		answeredBySurface: str(record(row.answered_by)?.surface) || null,
		questions,
	};
}

/**
 * The ask the frozen answer addresses, if main's read shows it still answerable
 * for this act; else why not.
 *
 * - `respond` needs `open`; `revise` needs `answered` and NOT yet delivered (the
 *   window design §10 names; core refuses otherwise).
 * - Every answered question id must be one of the ask's questions, so main never
 *   vouches for an answer to a question it cannot name (and whose secrecy it
 *   cannot check).
 * - A row past its deadline is closed whatever its status says.
 */
export function liveAskRow(
	asks: unknown,
	answer: FrozenAskAnswer,
	nowMs: number,
):
	| { row: MainAskRow }
	| { refusal: "ask_closed" | "ask_read_failed" | "answer_unconfirmed" } {
	if (!Array.isArray(asks)) return { refusal: "ask_read_failed" };
	const raw = asks.find((item) => {
		const row = record(item);
		return (
			row !== null &&
			row.ask_id === answer.askId &&
			row.session_id === answer.sessionId
		);
	});
	const row = raw === undefined ? null : mainAskRow(raw);
	if (!row) return { refusal: "ask_closed" };
	const answerable =
		answer.act === "respond"
			? row.status === "open"
			: row.status === "answered" && !row.delivered;
	if (!answerable) return { refusal: "ask_closed" };
	if (row.expiresAtMs !== null && !(row.expiresAtMs > nowMs))
		return { refusal: "ask_closed" };
	const ids = new Set(row.questions.map((question) => question.id));
	const keys = Object.keys(answer.answers);
	if (keys.length === 0 || keys.some((key) => !ids.has(key)))
		return { refusal: "ask_closed" };
	// Q1: core's fold keeps the weakest surface, so only a change to an answer that
	// was ITSELF trusted can still be consent afterwards.
	if (
		answer.act === "revise" &&
		!GUARD_TRUSTED_SURFACES.has(row.answeredBySurface ?? "")
	)
		return { refusal: "answer_unconfirmed" };
	return { row };
}

/** Whether `answer` holds the value of a question main's own read calls secret. */
function answersSecret(answer: FrozenAskAnswer, row: MainAskRow): boolean {
	return row.questions.some(
		(question) => question.secret && answer.answers[question.id] !== undefined,
	);
}

/** Unicode control (Cc) and format (Cf: bidi overrides/isolates, zero-width) characters. */
const SHEET_INVISIBLE = /[\p{Cc}\p{Cf}]/gu;

/**
 * Agent- or person-written text as ONE flat line (`ask-panel-form.ts`): every
 * whitespace run (newlines, U+2028/2029 included) becomes one space, and control
 * and format characters are removed, so a question cannot draw its own fake
 * "→ No" line and a bidi override cannot reorder what the person reads.
 */
export function sheetText(text: string): string {
	return text
		.replace(/\s+/gu, " ")
		.replace(SHEET_INVISIBLE, "")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * Which conversation an ask belongs to, from MAIN's own read (`sessions.list`):
 * its display name and bound agent, each "" when the read has none.
 */
export type AskSessionLabel = { title: string; agent: string };

/** The conversation's row in a `sessions.list` answer, reduced to its label. */
export function askSessionLabel(
	body: unknown,
	sessionId: string,
): AskSessionLabel | null {
	const sessions = record(record(body)?.result)?.sessions;
	if (!Array.isArray(sessions)) return null;
	const row = sessions
		.map(record)
		.find((item) => item !== null && item.id === sessionId);
	if (!row) return null;
	return {
		title: str(row.name),
		agent: str(record(row.binding)?.agent),
	};
}

/** Main's own reads, as `ask-panel-form.ts` takes them. */
export type AskAnswerHost = {
	/** Main's own `asks.list` read (`GET /v1/desktop/asks`). */
	readAsks: () => Promise<DesktopResponse>;
	/** Main's own `sessions.list` read. */
	readSessions: () => Promise<DesktopResponse>;
	nowMs?: () => number;
};

/** What main supplies per answer; every field is main's own reading. */
export type AskAttestHost = Pick<AskAnswerHost, "readAsks" | "nowMs"> & {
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
	 * Bring up a parked session's runtime, and so its listener: true once a runtime
	 * is there. Core binds the listener BEFORE it publishes the runtime's record
	 * (`session/runtime/server.py` `_serve`), so one more dial settles it and there
	 * is nothing to poll for. Must stop when `signal` aborts.
	 */
	ensureListener?: (sessionId: string, signal: AbortSignal) => Promise<boolean>;
	/** Main's log: a reason and ids, never the question or the answer. */
	log?: (line: string) => void;
	/** Override for `ASK_ATTEST_BOUND_MS` (tests). */
	boundMs?: number;
	/** Override for `ASK_ATTEST_DIAL_CAP_MS` (tests). */
	dialCapMs?: number;
	attest?: typeof dialAttest;
};

async function readLiveAsk(
	host: AskAttestHost,
	answer: FrozenAskAnswer,
): Promise<ReturnType<typeof liveAskRow>> {
	const response = await host.readAsks();
	if (!(response.status >= 200 && response.status < 300))
		return { refusal: "ask_read_failed" };
	return liveAskRow(
		record(record(response.body)?.result)?.asks,
		answer,
		(host.nowMs ?? Date.now)(),
	);
}

/** A press main accepted for a Send, and the document it was made in. */
type AcceptedPress = { at: number; document: AttestDocument };

/** The press a Send was proven by: `#pressMiss` sets it, `#send` carries it on. */
type BatchPress = {
	accepted: AcceptedPress | null;
};

/**
 * Sends queued-ask answers, each proven when it can be (see the file header).
 *
 * One per app: it holds the two facts that outlive a single Send, the press a batch
 * is riding on and the answers still waiting for their proof.
 */
export class AskAnswerProver {
	#carried: (AcceptedPress & { answeredAt: number }) | null = null;
	readonly #waiting = new Set<AbortController>();
	readonly #sends = new Set<Promise<void>>();

	/** `now` must be the clock `RecentUserInput` reads. */
	constructor(private readonly now: () => number = () => performance.now()) {}

	/**
	 * Send one answer. `forward` is the ordinary send of the body the renderer gave,
	 * and it is called EXACTLY ONCE whatever happens before it. That is the whole
	 * contract: this can add a proof and at most `ASK_ATTEST_BOUND_MS`, and can take
	 * nothing away.
	 */
	send(
		request: QueuedAskAnswer,
		host: AskAttestHost,
		forward: () => Promise<DesktopResponse>,
	): Promise<DesktopResponse> {
		const sent = this.#send(request, host, forward);
		const settled: Promise<void> = sent.then(
			() => undefined,
			() => undefined,
		);
		this.#sends.add(settled);
		void settled.then(() => this.#sends.delete(settled));
		return sent;
	}

	async #send(
		request: QueuedAskAnswer,
		host: AskAttestHost,
		forward: () => Promise<DesktopResponse>,
	): Promise<DesktopResponse> {
		const boundMs = host.boundMs ?? ASK_ATTEST_BOUND_MS;
		const press: BatchPress = { accepted: null };
		const stop = new AbortController();
		this.#waiting.add(stop);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const miss = await Promise.race([
			this.#attempt(
				request,
				host,
				press,
				stop.signal,
				performance.now() + boundMs,
			).catch((): AskAttestMiss => "error"),
			new Promise<AskAttestMiss>((resolve) => {
				timer = setTimeout(() => resolve("timeout"), boundMs);
				stop.signal.addEventListener("abort", () => resolve("app_quitting"), {
					once: true,
				});
			}),
		]);
		clearTimeout(timer);
		this.#waiting.delete(stop);
		stop.abort();
		try {
			const response = await forward();
			// `consent_bearing` is serve's reading of the runtime's own stamp. False is
			// what a refused delete later traces back to, so say why while it is known.
			if (record(record(response.body)?.result)?.consent_bearing === false)
				host.log?.(
					`Ask ${request.askId} in ${request.sessionId}: the answer does not count as consent (${miss ?? "attested, but the runtime stamped it unverified"})`,
				);
			return response;
		} finally {
			// Whatever became of THIS answer: a batch may hold a secret or a closed ask,
			// and the press that sent the batch is as good for the next one. A Send the
			// quit released is not a batch step, so it hands nothing on: after a cancelled
			// quit the next Send needs a fresh press, as it would have anyway.
			if (press.accepted && miss !== "app_quitting")
				this.#carried = { ...press.accepted, answeredAt: this.now() };
		}
	}

	/**
	 * Stop waiting and forward every held answer now, unproven.
	 *
	 * For a quit: the process would otherwise go down holding an answer the person
	 * already sent. A Send released this way does not pass its press on (see
	 * `#send`), so if the quit is cancelled the next Send is proven only by a fresh
	 * press, as usual.
	 */
	forwardWaiting(): void {
		for (const stop of this.#waiting) stop.abort();
	}

	/**
	 * Settles once no answer is on its way out, or after `ASK_QUIT_LEAVE_MS`; null
	 * when there is none. `will-quit` waits on it, because Electron can end the
	 * process within milliseconds of `before-quit` and take the request with it.
	 */
	leaving(): Promise<void> | null {
		if (this.#sends.size === 0) return null;
		return Promise.race([
			Promise.all(this.#sends).then(() => undefined),
			new Promise<void>((resolve) => setTimeout(resolve, ASK_QUIT_LEAVE_MS)),
		]);
	}

	/** Whether a person's press is behind this Send: null when it is, else why not. */
	async #pressMiss(
		press: BatchPress,
		document: AttestDocument,
		host: AskAttestHost,
	): Promise<AskAttestMiss | null> {
		const carried = this.#carried;
		const now = this.now();
		if (
			carried &&
			sameAttestDocument(carried.document, document) &&
			now - carried.answeredAt <= ASK_BATCH_GAP_MS &&
			now - carried.at <= ASK_PRESS_CAP_MS
		) {
			// Taken here, AFTER the gate and document checks and with no await between:
			// an answer that never had a document (the mini view) must not spend the
			// batch's press, and one carry still admits one Send. Its ORIGINAL time
			// goes on, so a batch can never extend its own cap.
			this.#carried = null;
			press.accepted = { at: carried.at, document };
			return null;
		}
		// Read once, at the Send: a slow runtime must not age out the press behind it.
		const at = host.recentPress();
		if (at === null) return "no_recent_input";
		if (!(await boundedActivation(() => host.userActivation())))
			return "no_user_action";
		press.accepted = { at, document };
		return null;
	}

	/** Try to attest `request`: null when the runtime accepted it, else why not. */
	async #attempt(
		request: QueuedAskAnswer,
		host: AskAttestHost,
		press: BatchPress,
		signal: AbortSignal,
		deadline: number,
	): Promise<AskAttestMiss | null> {
		const refused = attestProvenanceRefusal(host.facts());
		if (refused) return refused;
		const document = host.document();
		if (!document) return "no_window";
		const pressMiss = await this.#pressMiss(press, document, host);
		if (pressMiss) return pressMiss;
		const answer = freezeAskAnswer(request);
		const read = await readLiveAsk(host, answer);
		if ("refusal" in read) return read.refusal;
		if (answersSecret(answer, read.row)) return "secret_answer";

		const perDialCapMs = host.dialCapMs ?? ASK_ATTEST_DIAL_CAP_MS;
		const dial = async (): Promise<AskAttestMiss | null> => {
			// Re-proved before EVERY dial: a wait for the runtime or a slow cold dial
			// must not become a time in which the person left, DevTools opened or the
			// page navigated and main still vouches.
			const late = attestProvenanceRefusal(host.facts());
			if (late) return late;
			const current = host.document();
			if (!current || !sameAttestDocument(document, current))
				return "document_changed";
			// Never cut past the whole bound: main stops vouching when the answer
			// goes out plain. Capped per dial so one slow cold socket cannot starve
			// a warm retry.
			const timeoutMs = Math.min(deadline - performance.now(), perDialCapMs);
			if (signal.aborted || timeoutMs <= 0) return "timeout";
			return (host.attest ?? dialAttest)(
				askAttestSocketPath(host.configDir(), answer.sessionId),
				askAttestFrame(answer),
				{ timeoutMs },
			);
		};

		// Only transient cold/attach outcomes retry, at most `ASK_ATTEST_MAX_DIALS`
		// times and never past `deadline` or an abort. Gate refusals, document
		// changes, listener/frame refusals and errors are verdicts and return at once.
		let lastFailure: AskAttestMiss = "timeout";
		for (let attempt = 0; attempt < ASK_ATTEST_MAX_DIALS; attempt++) {
			if (signal.aborted || deadline - performance.now() <= 0) return "timeout";
			if (attempt > 0 && lastFailure === "listener_unavailable") {
				// A genuinely missing listener needs its runtime engaged; a timeout
				// does not (the runtime exists and its cold verify is finishing).
				if (!host.ensureListener) return lastFailure;
				if (!(await host.ensureListener(answer.sessionId, signal)))
					return signal.aborted ? "app_quitting" : "runtime_not_started";
				if (signal.aborted || deadline - performance.now() <= 0)
					return "timeout";
			}
			const outcome = await dial();
			if (outcome === null) return null;
			if (outcome !== "timeout" && outcome !== "listener_unavailable")
				return outcome;
			lastFailure = outcome;
		}
		return lastFailure;
	}
}

/** The slice of Electron's `WebContents` that `RecentUserInput` listens to. */
export type UserInputSource = {
	on(
		event: "before-mouse-event",
		listener: (event: unknown, mouse: { type: string }) => void,
	): unknown;
	on(
		event: "before-input-event",
		listener: (
			event: unknown,
			input: { type: string; key: string; isAutoRepeat: boolean },
		) => void,
	): unknown;
	on(event: "did-navigate", listener: () => void): unknown;
};

/**
 * When a person last pressed something in a window, as MAIN saw it.
 *
 * WHY NOT ONLY `navigator.userActivation`. That is the page's own state, read from
 * the renderer. These events pass through the main process on their way to the
 * page, so page script cannot raise them: `element.click()` and dispatched events
 * never appear here. Input injected over CDP does (measured on Electron 45.1.0,
 * `browser/extensions/tab-engagement.ts`), which is why the provenance gate refuses
 * an attached debugger and every remote-debugging launch.
 *
 * Only the presses that can activate a control count: mouse buttons, Enter, Space.
 * Main cannot see what had the focus, so a Space or a new line typed into a text
 * field counts too; other keys, moving and scrolling do not. A new document starts
 * with none. An assistive press that arrives as neither goes out unproven.
 */
export class RecentUserInput {
	readonly #at = new WeakMap<object, number>();

	constructor(private readonly now: () => number = () => performance.now()) {}

	watch(contents: UserInputSource): void {
		const mark = () => this.#at.set(contents, this.now());
		contents.on("before-mouse-event", (_event, mouse) => {
			if (mouse.type === "mouseDown" || mouse.type === "mouseUp") mark();
		});
		contents.on("before-input-event", (_event, input) => {
			if (
				input.type === "keyDown" &&
				!input.isAutoRepeat &&
				(input.key === "Enter" || input.key === " ")
			)
				mark();
		});
		contents.on("did-navigate", () => this.#at.delete(contents));
	}

	/** When `contents` last had such a press, or null past `ASK_INPUT_WINDOW_MS`. */
	last(contents: object): number | null {
		const at = this.#at.get(contents);
		return at !== undefined && this.now() - at <= ASK_INPUT_WINDOW_MS
			? at
			: null;
	}
}

/**
 * Let each runtime with an open ask check this app's signature BEFORE the answer.
 *
 * WHY. Core's first check of an app process is a nested code check of the whole
 * bundle, cached per runtime afterwards. A first connection took 3.7-4.6 s against
 * the installed 0.80.5 on a loaded Mac (2026-12-23) and later Sends ~0.5 s, so
 * without this the first Send in every conversation would stall for seconds, or
 * miss the bound and go out unproven.
 * The listener runs that check when a connection opens, before any frame, so
 * connecting is enough. NOTHING IS ATTESTED HERE: no frame is sent.
 *
 * It follows the `asks.list` replies main already relays (no read or timer of its
 * own), skips a parked session (no socket, and an open ask is no reason to start a
 * runtime), and goes one at a time because each check costs a core's worth of
 * hashing. `identity` changes when a runtime restarts, whose cache is then empty.
 */
export class AskListenerWarmer {
	readonly #warmed = new Map<string, string>();
	readonly #pending = new Set<string>();
	#running = false;

	constructor(
		private readonly identity: (sessionId: string) => string | null,
		private readonly connect: (sessionId: string) => Promise<unknown>,
	) {}

	async observe(asks: unknown): Promise<void> {
		// A reply that arrives mid-run is dropped: the poll brings another.
		if (this.#running || !Array.isArray(asks)) return;
		for (const raw of asks) {
			const row = record(raw);
			const sessionId = str(row?.session_id);
			if (row?.status === "open" && sessionId) this.#pending.add(sessionId);
		}
		await this.#drain();
	}

	/**
	 * Pre-warm one session whose ask just arrived over live SSE (before the next
	 * `asks.list` poll). Uses the same serial drain loop so at most one nested
	 * code-signature check runs at a time.
	 */
	async warmSession(sessionId: string): Promise<void> {
		if (!sessionId) return;
		this.#pending.add(sessionId);
		if (this.#running) return;
		await this.#drain();
	}

	async #drain(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		try {
			while (this.#pending.size > 0) {
				const sessionId = this.#pending.values().next().value;
				if (sessionId === undefined) break;
				this.#pending.delete(sessionId);
				const identity = this.identity(sessionId);
				if (identity === null || this.#warmed.get(sessionId) === identity)
					continue;
				this.#warmed.set(sessionId, identity);
				await this.connect(sessionId).catch(() => undefined);
			}
		} finally {
			this.#running = false;
		}
	}
}

/**
 * Maximum age of an authoritative `asks.list` snapshot before `OpenAskTracker`
 * degrades to fail-safe (`shouldAttest = true`).
 *
 * Three times the renderer's 10 s `FLEET_ASKS_POLL_MS` cadence: active windows
 * refresh well inside this window even under GC/load jitter, while a window
 * returning from background throttling (or a stalled poll) fails safe until its
 * next `asks.list` read lands.
 */
export const OPEN_ASK_SNAPSHOT_MAX_AGE_MS = 30_000;

export type OpenAskTrackerOptions = {
	/** Monotonic clock in ms (injectable for tests). */
	now?: () => number;
	/** Snapshot freshness bound in ms (default `OPEN_ASK_SNAPSHOT_MAX_AGE_MS`). */
	snapshotMaxAgeMs?: number;
	/**
	 * Invoked whenever a live SSE event signals an open ask on `sessionId`
	 * ahead of the next `asks.list` poll, so main can pre-warm `<sid>.sock`.
	 */
	onSessionOpenAsk?: (sessionId: string) => void;
};

/**
 * Ask statuses that core admits for `ask_withdraw(reason="answered_in_chat")`
 * and upgrades with `operator_message_attest` (core `asks/queue.py`, Decision
 * D10): active `"open"` asks and `"timed_out"` asks. Settled statuses
 * (`"answered"`, `"declined"`, `"dismissed"`, `"withdrawn"`, `"expired"`) do
 * not consume chat-message attestations.
 */
function isChatAttestableAskStatus(status: unknown): boolean {
	return status === "open" || status === "timed_out";
}

/** Whether a frontend snapshot or partial `changes` object carries an attestable ask. */
function frontendHasOpenAsk(state: unknown): boolean {
	const obj = record(state);
	if (!obj) return false;
	if (typeof obj.asks_open === "number" && obj.asks_open > 0) return true;
	if (Array.isArray(obj.asks)) {
		for (const raw of obj.asks) {
			if (isChatAttestableAskStatus(record(raw)?.status)) return true;
		}
	}
	if (record(obj.pending_gate)?.kind === "ask") return true;
	if (Array.isArray(obj.pending_gates)) {
		for (const raw of obj.pending_gates) {
			if (record(raw)?.kind === "ask") return true;
		}
	}
	return false;
}

/** Quick substring check so irrelevant SSE updates skip `JSON.parse` entirely. */
function rawMentionsAskFields(data: string): boolean {
	return (
		data.includes('"asks_open"') ||
		data.includes('"asks"') ||
		data.includes('"pending_gate"') ||
		data.includes('"pending_gates"')
	);
}

/**
 * Main-process fail-safe tracker of which sessions may currently have an open
 * ask that could consume an `operator_message_attest` proof
 * (`ask_withdraw(reason="answered_in_chat")`).
 *
 * WHY THIS EXISTS. `operator_message_attest` only applies to an already-open
 * ask (`at_ms >= created_at` on core), yet dialing `<sid>.sock` on an ordinary
 * chat message triggers a cold nested macOS code-signature verification on the
 * exact runtime handling `POST /messages` (measured 0.9-7.3 s `admit_ms`
 * stalls). Gating the dial to sessions that may have an open ask removes that
 * cold-socket contention on >95% of messages while preserving 100% attestation
 * coverage whenever an ask is open or could have just opened.
 *
 * FAIL-SAFE CONTRACT. `shouldAttest(sessionId)` returns `false` ONLY when ALL
 * of the following hold simultaneously:
 *   1. The machine-wide desktop feed is currently connected;
 *   2. Main holds an authoritative `asks.list` snapshot taken under that live
 *      feed (or confirmed empty at feed `open`) within `snapshotMaxAgeMs`;
 *   3. No `notifications` feed frame with `waiting_count > 0` is still waiting
 *      for its triggered `asks.list` reconciliation; and
 *   4. `sessionId` is NOT in the open-ask set (populated from `asks.list`,
 *      desktop feed `session_status`/`notification`/`open` frames, and live
 *      per-session SSE `snapshot`/`frontend.replace`/`frontend.update`/
 *      `notification` frames).
 *
 * Live SSE signals are monotonic-add (never prematurely clearing an open ask on
 * a partial delta); only an authoritative `asks.list` whose `snapshotVersion`
 * was not overtaken mid-flight replaces the open-ask set.
 */
export class OpenAskTracker {
	private readonly now: () => number;
	private readonly snapshotMaxAgeMs: number;
	private readonly onSessionOpenAsk?: (sessionId: string) => void;
	private feedConnected = false;
	private hasSnapshot = false;
	private snapshotAt = 0;
	private snapshotTakenWhileConnected = false;
	private unresolvedNotifications = false;
	private lastFeedEpoch: string | null = null;
	private version = 0;
	private readonly openSessions = new Set<string>();

	constructor(options: OpenAskTrackerOptions = {}) {
		this.now = options.now ?? (() => performance.now());
		this.snapshotMaxAgeMs =
			options.snapshotMaxAgeMs ?? OPEN_ASK_SNAPSHOT_MAX_AGE_MS;
		this.onSessionOpenAsk = options.onSessionOpenAsk;
	}

	/**
	 * Monotonic mutation version, captured right before dispatching `asks.list`
	 * so an in-flight response that started before a newer live SSE ask event or
	 * feed reset cannot overwrite the newer state when it lands.
	 */
	get snapshotVersion(): number {
		return this.version;
	}

	/** Clear all authority state on backend restart / rotation (fail safe). */
	reset(): void {
		this.version += 1;
		this.feedConnected = false;
		this.hasSnapshot = false;
		this.snapshotAt = 0;
		this.snapshotTakenWhileConnected = false;
		this.unresolvedNotifications = false;
		this.lastFeedEpoch = null;
		this.openSessions.clear();
	}

	/** Mirror `DesktopFeedRelay` liveness; disconnecting drops the baseline. */
	setFeedConnected(connected: boolean): void {
		if (this.feedConnected === connected) return;
		this.feedConnected = connected;
		if (!connected) {
			this.version += 1;
			this.hasSnapshot = false;
			this.snapshotAt = 0;
			this.snapshotTakenWhileConnected = false;
			this.unresolvedNotifications = false;
			this.openSessions.clear();
		}
	}

	/** Observe an `asks.list` HTTP response relayed through main. */
	observeAsksListResponse(
		response: DesktopResponse,
		startedVersion?: number,
	): void {
		if (response.status !== 200) {
			this.invalidateSnapshot();
			return;
		}
		const asks = (response.body as { result?: { asks?: unknown } } | null)
			?.result?.asks;
		this.observeAsksList(asks, startedVersion);
	}

	/** Observe an `asks.list` failure (network/abort/exception) -> fail safe. */
	observeAsksListFailure(): void {
		this.invalidateSnapshot();
	}

	/** Observe the `result.asks` array from a 200 `asks.list` response. */
	observeAsksList(asks: unknown, startedVersion?: number): void {
		if (!Array.isArray(asks)) {
			this.invalidateSnapshot();
			return;
		}
		const nextOpen = new Set<string>();
		for (const raw of asks) {
			const row = record(raw);
			const sessionId = str(row?.session_id);
			if (isChatAttestableAskStatus(row?.status) && sessionId)
				nextOpen.add(sessionId);
		}
		const matchesVersion =
			startedVersion === undefined || startedVersion === this.version;
		if (matchesVersion) {
			this.openSessions.clear();
			for (const sessionId of nextOpen) this.openSessions.add(sessionId);
			this.hasSnapshot = true;
			this.snapshotAt = this.now();
			this.snapshotTakenWhileConnected = this.feedConnected;
			this.unresolvedNotifications = false;
			return;
		}
		// A live SSE ask event or feed reset happened while this read was in
		// flight: preserve newer state and only union any open asks we did see.
		for (const sessionId of nextOpen) this.openSessions.add(sessionId);
	}

	/** Observe one parsed machine-wide `DesktopFeedFrame`. */
	observeFeedFrame(frame: DesktopFeedFrame): void {
		if (frame.type === "open") {
			if (this.lastFeedEpoch !== null && frame.epoch !== this.lastFeedEpoch) {
				this.invalidateSnapshot();
			}
			this.lastFeedEpoch = frame.epoch;
			const statuses = frame.payload.attention_status;
			if (statuses && typeof statuses === "object") {
				for (const [identity, status] of Object.entries(statuses)) {
					if (status?.code !== "answer") continue;
					const sessionId = identity.startsWith("session/")
						? identity.slice(8)
						: identity;
					if (sessionId) this.markSessionOpenAsk(sessionId);
				}
			}
			if (frame.payload.notifications === null) {
				// Inbox/asks store unreadable on backend: fail safe.
				this.invalidateSnapshot();
			} else if (frame.payload.notifications !== undefined) {
				const waiting = frame.payload.notifications.waiting_count;
				if (typeof waiting !== "number" || waiting > 0) {
					this.unresolvedNotifications = true;
					this.version += 1;
				} else if (
					waiting === 0 &&
					this.hasSnapshot &&
					!this.snapshotTakenWhileConnected &&
					this.openSessions.size === 0 &&
					this.feedConnected &&
					this.now() - this.snapshotAt <= this.snapshotMaxAgeMs
				) {
					// Initial startup race where `asks.list` returned empty right before
					// the feed connected and `open` confirms zero waiting asks on disk.
					this.snapshotTakenWhileConnected = true;
					this.snapshotAt = this.now();
				}
			}
			return;
		}
		if (frame.type === "gap") {
			this.invalidateSnapshot();
			return;
		}
		if (frame.type === "session_status") {
			if (
				frame.payload?.code === "answer" &&
				typeof frame.session_id === "string" &&
				frame.session_id.length > 0
			) {
				this.markSessionOpenAsk(frame.session_id);
			}
			return;
		}
		if (frame.type === "notification") {
			if (
				frame.payload?.kind === "ask" &&
				typeof frame.session_id === "string" &&
				frame.session_id.length > 0
			) {
				this.markSessionOpenAsk(frame.session_id);
			}
			return;
		}
		if (frame.type === "notifications") {
			// `waiting_count` is the fleet count of open asks, without session ids.
			// Whenever it is non-zero (or invalid), fail safe until the renderer's
			// `useQueuedAskAttention` refetch of `asks.list` resolves which sessions.
			const waiting = frame.payload?.waiting_count;
			if (typeof waiting !== "number" || waiting > 0) {
				this.unresolvedNotifications = true;
				this.version += 1;
			}
		}
	}

	/**
	 * Fast-path observer for raw per-session SSE frames (`observeStream`).
	 * Avoids `JSON.parse` on high-frequency non-ask frames and on multi-megabyte
	 * `snapshot` `history.entries` payloads.
	 */
	observeStreamRaw(sessionId: string, data: string): void {
		if (!sessionId || !data) return;
		try {
			const frameType = detectTopLevelFrameType(data);
			if (frameType !== null) {
				if (
					frameType === "heartbeat" ||
					frameType === "open" ||
					frameType === "gap" ||
					frameType === "event" ||
					frameType === "aside_delta" ||
					frameType === "attention" ||
					frameType.startsWith("admission.")
				) {
					return;
				}
				if (frameType === "snapshot" || frameType === "frontend.replace") {
					if (data.length > FAST_SNAPSHOT_PARSE_BYTES) {
						const slice = extractSnapshotFrontendSlice(data);
						if (slice === null) {
							// Oversized or unexpected layout: fail safe for this session.
							this.markSessionOpenAsk(sessionId);
							return;
						}
						if (!rawMentionsAskFields(slice)) return;
						const frontend = JSON.parse(slice) as { snapshot?: unknown };
						if (frontendHasOpenAsk(frontend?.snapshot)) {
							this.markSessionOpenAsk(sessionId);
						}
						return;
					}
					if (!rawMentionsAskFields(data)) return;
					const parsed = JSON.parse(data) as {
						payload?: { frontend?: { snapshot?: unknown } };
					};
					if (frontendHasOpenAsk(parsed?.payload?.frontend?.snapshot)) {
						this.markSessionOpenAsk(sessionId);
					}
					return;
				}
				if (frameType === "frontend.update") {
					if (!rawMentionsAskFields(data)) return;
					const parsed = JSON.parse(data) as {
						payload?: { changes?: unknown };
					};
					if (frontendHasOpenAsk(parsed?.payload?.changes)) {
						this.markSessionOpenAsk(sessionId);
					}
					return;
				}
				if (frameType === "notification") {
					if (!data.includes('"ask"')) return;
					const parsed = JSON.parse(data) as {
						payload?: { kind?: unknown };
					};
					if (parsed?.payload?.kind === "ask") {
						this.markSessionOpenAsk(sessionId);
					}
					return;
				}
				return;
			}
			// Escaped or unusual envelope: fall back safely without parsing multi-MB history.
			if (data.length > FAST_SNAPSHOT_PARSE_BYTES) {
				if (rawMentionsAskFields(data)) this.markSessionOpenAsk(sessionId);
				return;
			}
			if (!rawMentionsAskFields(data) && !data.includes('"ask"')) return;
			const parsed = JSON.parse(data) as {
				type?: unknown;
				payload?: {
					kind?: unknown;
					changes?: unknown;
					frontend?: { snapshot?: unknown };
				};
			};
			if (
				(parsed?.type === "snapshot" || parsed?.type === "frontend.replace") &&
				frontendHasOpenAsk(parsed.payload?.frontend?.snapshot)
			) {
				this.markSessionOpenAsk(sessionId);
			} else if (
				parsed?.type === "frontend.update" &&
				frontendHasOpenAsk(parsed.payload?.changes)
			) {
				this.markSessionOpenAsk(sessionId);
			} else if (
				parsed?.type === "notification" &&
				parsed.payload?.kind === "ask"
			) {
				this.markSessionOpenAsk(sessionId);
			}
		} catch {
			// A malformed frame must never disrupt the stream relay.
		}
	}

	/** Record that `sessionId` has an open ask right now and warm its listener. */
	markSessionOpenAsk(sessionId: string): void {
		if (!sessionId) return;
		this.version += 1;
		this.openSessions.add(sessionId);
		try {
			this.onSessionOpenAsk?.(sessionId);
		} catch {
			// Warming is best-effort and must never break frame observation.
		}
	}

	/**
	 * Whether main should dial `<sessionId>.sock` for `operator_message_attest`.
	 * Returns `true` (fail-safe) unless a live desktop feed AND a fresh,
	 * resolved `asks.list` snapshot prove `sessionId` has no open ask.
	 */
	shouldAttest(sessionId: string): boolean {
		if (!sessionId) return true;
		if (!this.feedConnected) return true;
		if (!this.hasSnapshot || !this.snapshotTakenWhileConnected) return true;
		if (this.unresolvedNotifications) return true;
		if (this.now() - this.snapshotAt > this.snapshotMaxAgeMs) return true;
		return this.openSessions.has(sessionId);
	}

	private invalidateSnapshot(): void {
		this.version += 1;
		this.hasSnapshot = false;
		this.snapshotAt = 0;
		this.snapshotTakenWhileConnected = false;
	}
}
