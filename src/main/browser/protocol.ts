import {
	CONSOLE_COMMAND_TIMEOUTS_S,
	CONSOLE_ERROR_CODES,
	CONSOLE_METHODS,
} from "../console/protocol";

/**
 * The session-leg wire envelope, mirrored for the UI host.
 *
 * This is NOT a second protocol. It is the same `Request`/`Response`/
 * `ErrorCode` vocabulary `local_operator/browser_bridge/protocol.py` defines,
 * so the Python session client (`BridgeClient.call`, `backend.py`) can talk to
 * this host by reading a different state file and changing nothing else. The
 * design (`docs/design/ui-browser-tab.md` 3(a), 10.1-10.2) requires exactly
 * that: one POST to `http://127.0.0.1:<port>/rpc` with the `X-Bridge-Key`
 * header, and a `Response` back.
 *
 * PROVENANCE — read this before editing a single value here.
 *
 * The design's end state (12.2) is that this file is a GENERATED, vendored
 * artifact: `gen_ts.py` grows a second target and emits
 * `src/main/browser/vendor/protocol.gen.ts` from `protocol.py`, with a
 * `PROVENANCE.json` pin and a `check-vendored.mjs` CI gate. That lop-side work
 * (design PR 2: `gen_ts.py` bundle target) has not landed on this branch's
 * base, so this file is the hand-written stand-in and is deliberately kept
 * byte-comparable with the Python source it mirrors: same constant names, same
 * string values, same order. Every value below was read off
 * `local_operator/browser_bridge/protocol.py` at `d383e6bfe`.
 *
 * TODO(vendoring): replace this file with the generated `protocol.gen.ts` and
 * delete nothing else — the imports in `host.ts`/`rpc.ts` are written against
 * the names this file exports so the swap is a path change, not a rewrite.
 *
 * WHY PROTO_VERSION IS NOT BUMPED BY THIS WORK. Adding a host does not add a
 * wire method, change an envelope, or add an `ErrorCode` the released extension
 * could emit, so the window invariant at `protocol.py:20-45` is respected. A
 * bump would close every already-released extension build with 4001, which the
 * design calls out as a defect rather than a nicety.
 */

/** The protocol version this host answers (`protocol.py:16`). */
export const PROTO_VERSION = 1;

/** How long the browser session's consent prompt is given before auto-deny.
 *
 * Mirrored from `protocol.py:227`. In this host the prompt renders in UI chrome
 * (design 9.2) which is a later PR; until then a pending request simply expires
 * unanswered, which default-denies — the honest direction.
 */
export const ORIGIN_PROMPT_TIMEOUT_MS = 60_000;

/**
 * Every RPC method this host answers, in the Python source's order, followed by
 * the console namespace.
 *
 * ONE LIST, TWO SOURCES. The console's names live in `console/protocol.ts` and
 * are spread in here rather than copied, because this list is the wire's closed
 * gate: `isMethod` is what stands between a request and the dispatcher, so a
 * second hand-kept copy is exactly how a method ends up reachable on one side and
 * refused on the other. Adding a host does not move `PROTO_VERSION`: the console's
 * names are additive, and an older peer simply never sends them (design 10.2's
 * proto rule).
 *
 * `retitle` is present because the wire carries it and the session may send it;
 * the host answers it as a no-op (design 4: the UI has no tab groups, and the
 * tab's label is the page title).
 */
export const METHODS = [
	"open",
	"goto",
	"read",
	"snapshot",
	"screenshot",
	"click",
	"type",
	// Trusted desktop key input; the core mirror must add this at the same
	// position because this list is the closed admission gate, not discovery.
	"press",
	"close",
	"status",
	"tabs",
	"scroll",
	"logs",
	// The structured read actions (`styles`, `hit_test`, `ancestors`), in
	// `protocol.py`'s tuple order: page-geometry reads answered by fixed
	// self-contained page functions (the vendored `driver/geometry-read.ts`),
	// capped and rounded in the page. This array is the wire's closed gate, so
	// it must stay byte-comparable with the Python source it mirrors.
	"styles",
	"hit_test",
	"ancestors",
	// The read-only DOM query: CSS in, element descriptors out. A read by
	// construction (no write, no navigation, no caller-supplied code), served by
	// every non-cmux host like the structured reads above.
	"query",
	"request_access",
	"await_access",
	"cancel_access",
	"retitle",
	"owner_recover",
	"owner_finish",
	"owner_retain",
	"owner_release",
	...CONSOLE_METHODS,
	// File transfer, appended in the Python source's order so the two lists stay
	// comparable by eye (design §6.1, §6.5). Both halves are NOT symmetric on the
	// extension, and the reason is a measurement rather than a preference — see
	// `EXTENSION_CANNOT_SERVE` in `browser_bridge/protocol.py`: no extension build
	// can serve `download`, because Chrome refuses an extension every CDP primitive
	// that could put a file where the harness chose (measured 2026-09-18, Chrome
	// 153), while `upload` rides `DOM.setFileInputFiles` on the session it already
	// holds. THIS host serves both.
	"download",
	"upload",
	// Desktop-only network capture. The extension does not implement these
	// methods; backend capability discovery must gate them by host.
	"network_start",
	"network_stop",
	"network_read",
	"network_clear",
	// Desktop-only video recording. Appended after the network family in the order
	// `protocol.py`'s METHODS tuple carries them, so the hand-kept mirror stays
	// comparable by eye (D8).
	"record_start",
	"record_stop",
	// Pointer-move without a press (hover-revealed menus, row actions, tooltips).
	// APPENDED here so no existing method's index moves on this host. The Python
	// mirror (`protocol.py`, local-operator#3326) places it right after `press`
	// instead: the lists are NOT byte-comparable at this entry, and the wire is by
	// NAME, so `isMethod` admits it either way. Hosts advertise it in
	// HOST_CAPABILITIES (beside `press`), which is what lets the harness refuse it
	// on an app that predates it instead of sending an unknown method.
	"hover",
	// DOM/native and page-owned ARIA selection; never an OS popup.
	"select",
	// Write one form control's value and read it back: a native <select> by
	// label or value, an <input>/<textarea> through the prototype setter (so a
	// framework's instance tracker cannot swallow the update), `input` then
	// `change` dispatched. Appended here so no existing method index moves.
	"setvalue",
	// Clipboard write through the HOST rather than through a page permission:
	// the element's bytes are read in an isolated world and written from the main
	// process, and the answer is a receipt (chars, a 16-hex sha256, verified) that
	// carries no text at all. APPENDED (after `setvalue`, which main landed first)
	// so no existing method's index moves on this host, the same rule `hover`
	// follows above: the Python mirror places it in its own group and the wire is
	// by NAME, so `isMethod` admits it either way, and HOST_CAPABILITIES is what
	// refuses it on a host that predates it instead of a version bump (an additive
	// method must not close an already-released peer with `proto_mismatch`).
	"copy",
	// Trusted clipboard paste into an editing host (OS clipboard write, caret
	// focus, then the native paste command). APPENDED at the end so `press` stays
	// immediately after `type` and no existing method's index moves; Python's
	// `protocol.py` also appends `"paste"` to `METHODS` and capability-gates it.
	"paste",
] as const;

export type Method = (typeof METHODS)[number];

const METHOD_SET: ReadonlySet<string> = new Set<string>(METHODS);

/** Whether a raw string is one of the methods above. */
export function isMethod(value: unknown): value is Method {
	return typeof value === "string" && METHOD_SET.has(value);
}

/**
 * Per-method budgets, mirrored from `COMMAND_TIMEOUTS` (`protocol.py:233`).
 *
 * The host does not enforce these (the session's daemon/client does) — they are
 * here because `await_access`'s bounded slice and `scroll`'s settle both need a
 * number the two sides agree on, and inventing a second constant beside the
 * one the Python side already publishes is how the two drift.
 */
export const COMMAND_TIMEOUTS_S: Record<Method, number> = {
	owner_recover: 20.0,
	owner_finish: 20.0,
	owner_retain: 20.0,
	owner_release: 20.0,
	open: 30.0,
	goto: 30.0,
	click: 25.0,
	type: 25.0,
	press: 25.0,
	// A pointer move plus a short settle: no navigation, no wait on the page.
	hover: 20.0,
	select: 25.0,
	// One page program plus a read-back: the same budget as `select`, which is
	// the same shape (resolve, run, report), and it waits on no page load.
	setvalue: 25.0,
	// One selector resolution, one isolated-world read and one synchronous
	// clipboard write: the cheapest shape in this table, and it waits on nothing.
	copy: 20.0,
	// One clipboard write, a native paste key pair, a bounded settle and a
	// read-back: the same 25 s envelope `protocol.py` COMMAND_TIMEOUTS carries.
	paste: 25.0,
	read: 20.0,
	snapshot: 20.0,
	screenshot: 20.0,
	close: 20.0,
	status: 20.0,
	tabs: 20.0,
	scroll: 20.0,
	logs: 20.0,
	styles: 20.0,
	hit_test: 20.0,
	ancestors: 20.0,
	// The same one-shot page-script class as the reads above.
	query: 20.0,
	request_access: 20.0,
	await_access: 25.0,
	cancel_access: 20.0,
	retitle: 20.0,
	...CONSOLE_COMMAND_TIMEOUTS_S,
	// `download` waits on a PAGE rather than on us: the click that starts it may be
	// followed by a slow server, and the agent's own `timeout_s` may raise the wait
	// (clamped to `CAPS.downloadTimeoutMaxS`). It is the one method whose bound is
	// measured in minutes rather than seconds, which is why the harness's discovery
	// record is what tells a session this host can serve it at all (design §6.3)
	// rather than the budget implying it.
	download: 120.0,
	// `upload` is local: the browser reads the bytes off disk, so the budget covers
	// the attach plus the read-back that proves the DOM holds them.
	upload: 60.0,
	network_start: 20.0,
	network_stop: 20.0,
	network_read: 20.0,
	network_clear: 20.0,
	// `record_start` covers the attach plus the encoder utility process launch.
	// `record_stop` is the host's 45 s stop budget with the answer's room on top
	// (D8): the client timeout derives from this table, so this is the only place
	// the nesting lives.
	record_start: 20.0,
	record_stop: 60.0,
};

/**
 * The typed error vocabulary, mirrored from `ErrorCode` (`protocol.py:283-333`).
 *
 * The string values are the contract: the session maps them to model-facing
 * sentences, and an unknown value fails the Python-side model validation and is
 * SILENTLY DROPPED (the frame never reaches the agent). So a host-side failure
 * must reuse a code from this list — never invent one.
 */
export const ERROR_CODES = [
	"extension_disconnected",
	"not_paired",
	"tab_closed",
	"nav_failed",
	"nav_timeout",
	"element_not_found",
	"origin_denied",
	"origin_prompt_pending",
	"origin_not_allowed",
	"debugger_conflict",
	"access_queue_full",
	"tab_limit",
	"tab_ambiguous",
	"busy",
	"proto_mismatch",
	"owner_refused",
	"extension_unresponsive",
	// Present for MIRROR PARITY with `protocol.py`'s `ErrorCode`, and emitted by the
	// DAEMON, never by this host (§6.2). It has to be in this list for the reason
	// `rpc.ts` narrows an unknown code to `internal`: an already-released session
	// validates `ErrorDetail.code` against the Python enum, so a frame carrying a
	// code it does not know is DROPPED — which is worse than a wrong answer, because
	// the caller waits out its whole budget. The daemon is on the safe side of that
	// direction (daemon -> session), a browser host is not, which is exactly why a
	// policy refusal travels as an `ok: true` result here.
	"capability_unsupported",
	// Paired with the core press follow-up before callers use this new method.
	// Also the refusal for a `press` chord outside the grammar (press-chord.ts).
	"unsupported_key",
	"internal",
	// The console namespace's own additions (design 10.6). Spread rather than copied
	// for the same reason METHODS is: this list is what `rpc.ts` narrows a raised
	// code against, and an unknown code is silently dropped by the session's model —
	// a command that hangs rather than one that fails.
	...CONSOLE_ERROR_CODES,
	// `copy`'s two refusals, in `protocol.py`'s order (the `ErrorCode` enum the
	// generated `protocol.gen.ts` carries). They arrived with the action: an element
	// that exists but has no text is not a missing element, and a clipboard the OS
	// refused is not a host fault, and collapsing either into a code that means
	// something else is how a caller's correction advice goes wrong. Additive in the
	// safe direction — this host emits them, and only a session that knows the
	// vocabulary reads them.
	"empty_element_text",
	"clipboard_write_failed",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** One buffered console/runtime log line, as `logs` returns it (newest last). */
export interface LogEntry {
	level: string;
	text: string;
	source: string;
	url: string;
	line: number;
	timestamp: number;
}

/** What `scroll` reports back so the agent knows where the viewport landed. */
export interface ScrollResult {
	scrollX: number;
	scrollY: number;
	moreBelow: boolean;
	moreRight: boolean;
	url: string;
	title: string;
}

/** One file's facts, in the ONE shape both hosts return for `download` and
 * `upload` — byte-for-byte the generated `FileFact` (`gen_ts.py`, design §6.1).
 *
 * `sha256` is computed by PYTHON, never by a host: a host that reports a hash it
 * did not compute is a host whose word is being trusted, which is the property
 * the post-hoc verification (§5.3) exists to remove. A host therefore sends ""
 * here and Python replaces it from the bytes on disk.
 *
 * `sniffed` is what the reporting side observed about the CONTENT, or "" when it
 * could observe nothing — which is every case in this host: only Python reads the
 * bytes. `mime` is what the SERVER declared. */
export interface FileFact {
	name: string;
	path: string;
	bytes: number;
	mime: string;
	sniffed: string;
	sha256: string;
}

/** `download` -> the files that landed, whether a capture was armed at all, and
 * why not. `armed: false` with a `reason` is a POLICY ANSWER, not a fault. */
export interface DownloadResult {
	files: FileFact[];
	armed: boolean;
	reason: string;
}

/** `upload` -> the selectors that accepted files, and the facts of what the DOM
 * actually holds after the attach (read back, never assumed). */
export interface UploadResult {
	inputs: string[];
	accepted: FileFact[];
}

/** `setvalue` -> the value the control actually holds after the write, read back
 * from the page rather than assumed.
 *
 * `value` is ABSENT for `<input type=password>`: the program reads it back to
 * answer `verified` honestly and then drops it, because this result rides into a
 * transcript and a credential must not. `input_type` and `matched` are additive
 * desktop-only extensions of the shared `{value, kind?, verified?, url, title}`
 * shape (the wire table in the sibling `local-operator` PR owns that base): the
 * DOM type the write went through, and the option a `<select>` resolved to —
 * the same `{index, label, value}` triple `select` returns. */
export interface SetvalueResult {
	value?: string;
	kind?: "input" | "textarea" | "select";
	verified: boolean;
	input_type?: string;
	matched?: { index: number; label: string; value: string };
	url: string;
	title: string;
}

/**
 * Capability TOKENS that are not wire methods: a flag on a method the host already
 * serves. `press_chord` says this build's `press` understands the extended
 * contract (a modifier chord such as `Control+K`, the closed base-key table, and an
 * optional `selector` to focus first). It cannot be inferred from `press` alone:
 * every desktop build since the 8-key allowlist advertises `press`, and such a build
 * would ignore `selector` and answer `unsupported_key` for the rest, so the harness
 * (`protocol.PRESS_CHORD_CAPABILITY`, damianvtran/local-operator#3326) sends only a
 * legacy-shaped press on `press` alone and requires this exact spelling for more.
 *
 * `record_size` is the second token: it says this build's `record_start` accepts a
 * `width`/`height`, so the harness may request a resized capture. It is a capability
 * TOKEN and not a wire method — absent from `METHODS` on purpose, which is what keeps
 * the extension from ever advertising it — and it needs no `PROTO_VERSION` bump: an
 * old harness simply never sends the fields, and a host that does not advertise this
 * token is refused by capability rather than by version arithmetic.
 *
 * `record_quality` is the third token, on the same terms: it advertises that
 * `record_start` accepts `quality: "standard" | "high"` and that `high` answers with
 * `codec: "h264"`. A host without it ignores the field and records AV1, which is why
 * the harness gates the parameter on this name AND checks the echoed codec.
 */
export type HostCapabilityToken =
	| "press_chord"
	| "record_size"
	| "record_quality"
	| "agent_presence"
	| "rich_text_input";

/**
 * The methods THIS host build serves, as it advertises them.
 *
 * WHY CAPABILITY AND NOT A VERSION COMPARISON (design §6.3): a host that predates
 * a feature must produce a TYPED degrade naming the remedy, and version
 * arithmetic cannot tell "older" from "current but stopped answering" — the two
 * have opposite remedies. The same list travels in the discovery record
 * (`state-file.ts`'s `capabilities`) and in `/health`, which is what lets the
 * harness degrade without opening a socket at all.
 *
 * The structured reads (`styles`, `hit_test`, `ancestors`) ride this list for the
 * same reason as the file verbs: a build that predates them answers their frames
 * with a bare `internal` (its dispatch has no case), which the session can only
 * render as "the bridge broke" — the capability turns the same peer into a
 * typed, actionable refusal instead.
 *
 * ONE constant, three writers: a second list beside this one is how a host starts
 * advertising something it does not serve. The list is a constant of THIS build, so
 * it is not a runtime probe: a build that lists `record_*` can still be running an
 * engine without `Page.startScreenRecording` (Chromium below 153), and that case is
 * refused at `record_start` with `record_unsupported`, not by the capability list.
 *
 * `record_size` is a CAPABILITY, not a wire method: it advertises that
 * `record_start` accepts `width`/`height`. It is deliberately absent from
 * `METHODS`, so the extension can never advertise it, and an old harness simply
 * never sends the fields.
 */
export const HOST_CAPABILITIES: readonly (Method | HostCapabilityToken)[] = [
	"console_resources",
	"console_cleanup",
	"styles",
	"hit_test",
	"ancestors",
	"query",
	"download",
	"upload",
	// Desktop-only trusted keys. Core must capability-gate extension/cmux and
	// older desktop hosts instead of sending them an unknown method.
	"press",
	// The extended-press flag (see `HostCapabilityToken`). Advertised with the same
	// change that implements the grammar in `actions/press-chord.ts`, never ahead of it.
	"press_chord",
	// `hover` rides the same list as `press` for the same reason: desktop-only, and
	// the extension/cmux hosts and older desktop apps must be refused by capability.
	"hover",
	"select",
	// Writing a value into a form control. On the same list as `select` for the
	// same reason: an app build that predates it answers the frame with a bare
	// `internal`, which a caller can only read as "the bridge broke"; the
	// capability turns that peer into a typed refusal instead.
	"setvalue",
	// Session-scoped network capture. DESKTOP-ONLY: the extension's debugger is
	// attached only for the duration of an action, so it holds no standing session
	// to keep a `Network` subscription on. The backend therefore gates these four
	// on this list rather than on `PROTO_VERSION`.
	"network_start",
	"network_stop",
	"network_read",
	"network_clear",
	// Video recording is served by this host build because it ships on a runtime
	// with `Page.startScreenRecording` (D8): the Electron bump is the ordering
	// PR-A owns, so a build that predates the bump advertises nothing it cannot
	// do.
	"record_start",
	"record_stop",
	// Sized recording (width/height on record_start) is not a method; the
	// harness capability-gates the two params on this name.
	"record_size",
	// High-quality recording (quality on record_start) is not a method either; the
	// harness capability-gates the one param on this name.
	"record_quality",
	// Clipboard write, served by the DESKTOP app's browser host only: the copy is
	// a Node-side `clipboard.writeText` in the host's main process, which a
	// browser extension has no equivalent of (an extension's clipboard API is
	// user-gesture-bound and cannot be driven from a service worker), and the
	// cmux host drives a panel it does not own the process of. Advertising it here
	// is what lets the harness refuse `copy` by CAPABILITY on the extension, the
	// cmux host and any desktop build that predates this one — the `download`
	// precedent — instead of sending a method the peer answers `internal` for or,
	// worse, never answers at all.
	"copy",
	// The agent presence overlay and the human/agent cooperation contract: this
	// build reads `params.intent`, `params.turn` and `params.turn_started_at`,
	// may answer an acting verb with `busy` + `data.reason` `human_active` /
	// `user_takeover`, and may add `human_activity` and `control` to a result. A TOKEN, not a method, and
	// diagnostic only - it gates nothing: an older harness ignores the keys and
	// reads the two refusals as the plain `busy` it already retries once.
	"agent_presence",
	// Trusted paste into an editing host: `paste` is in `METHODS` and in Python's
	// `CAPABILITY_GATED_METHODS`, so it MUST also be advertised in this list —
	// `HostCapabilities.serves("paste")` is a membership test on `capabilities`
	// from the discovery record. Appended at the END so no existing adjacency
	// (`press`->`press_chord`->`hover`, `hover`->`select`) moves.
	"paste",
	// Rich-editor text input: `type` on a contenteditable editing host inserts at
	// the caret via trusted per-code-point key events (`mode`, `budget_s`,
	// `chars_typed`, `complete`), never `textContent` or select-all. A capability
	// TOKEN, not a wire method (`rich_text_input` is deliberately NOT in
	// `METHODS`): Python gates sending `mode`/`budget_s` and slice continuation on
	// `capabilities.serves("rich_text_input")`, and sends legacy fill shape to a
	// host lacking this token so an older host never wipes a rich draft.
	"rich_text_input",
];

export interface Request {
	id: string;
	method: Method;
	params: Record<string, unknown>;
}

export interface ErrorDetail {
	code: ErrorCode;
	message: string;
	data: Record<string, unknown>;
}

export type Response =
	| { id: string; ok: true; result: Record<string, unknown> }
	| { id: string; ok: false; error: ErrorDetail };

/**
 * The body `/health` answers, and the check a STALE state file is acquitted by
 * (design 10.2).
 *
 * `pid` is the reason this is not a bare 200: a stale state file whose port has
 * been recycled by another process must NOT be acquitted, and the caller knows
 * which pid it is asking about. The bridge's `_health_ok` (`backend.py:185-194`)
 * requires `extension_connected` for the same reason.
 */
export interface HealthBody {
	instance_id?: string;
	host: "ui";
	proto: number;
	pid: number;
	/**
	 * Whether the console capability is up (design 10.1: `/health` reports the
	 * console capability as well as host/pid).
	 *
	 * OPTIONAL AND ADDITIVE, which is what keeps the probe's contract intact: the
	 * Python side's `_health_ok` requires `host` and `pid` and ignores everything
	 * else, so an older reader is unaffected and a newer one learns one more fact
	 * from a request it was already making. `/health` stays UNKEYED and answers only
	 * facts that identify this process — never anything readable from the jar.
	 */
	console?: boolean;
	/** The methods this build serves, additively (§6.3): a caller that predates the
	 * field reads a missing key as "nothing advertised" and degrades typed, and one
	 * that does not reads the same list the discovery record carries. */
	capabilities: string[];
}
