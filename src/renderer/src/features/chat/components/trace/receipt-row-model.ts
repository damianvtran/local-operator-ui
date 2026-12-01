/**
 * The two receipt rows: an inbound peer message, and a wake delivery.
 *
 * Both are the same defect class — MODEL-FACING MARKUP PAINTED ON A HUMAN
 * SURFACE — and both were reported from the live app:
 *
 * - a cross-session `lop send` rendered as its own card type whose body was the
 *   provenance envelope verbatim, `<peer-session-message from_pid=92064
 *   conversation='…' model='…'>…</peer-session-message>`;
 * - a scheduled wake rendered `(alarm) Scheduled wake w-9 (1, every 6h) — cancel
 *   with wake({op:"cancel",id:"w-9"})`, an instruction addressed to the model.
 *
 * The TUI paints both as ordinary ledger rows (`PeerMessageBlock`, `WakeBlock` in
 * `local_operator/tui/widgets/transcript.py`), and the phone's fold does the same
 * (`local_operator/mobile/projection.py`), which is the precedent this ports.
 * Nothing here is new behaviour: it is the derivation those two surfaces already
 * share, expressed once so the app's row cannot drift from theirs.
 *
 * Pure, and separate from the row component, for the reason `tool-row-model.ts`
 * is separate from `tool-row.tsx`: every rule below has a right answer, and there
 * is no React test host in this repo. `scripts/tool-row.test.mjs` asserts them.
 *
 * THE SENDER FIELDS ARE UNTRUSTED. They cross a process boundary from another
 * session, and a conversation name is free text the peer chose. The TUI treats
 * them as the least trusted data it renders and sanitises every one of them
 * (`_sanitize_sender_field`), which is why nothing here prints a raw field.
 * THREE hazards are closed, and all three reach a DOM text node:
 *
 * - SHAPE. A newline in a name split a pinned one-row card into three rows.
 * - RENDERING. A format character (Unicode `Cf` — RTL override, ZWSP, BOM)
 *   reorders the glyphs AROUND it, and control sequences re-ink their host.
 *   React escaping is HTML escaping: it does not touch either, because neither
 *   is markup. An unterminated `U+202E` in a pid visibly scrambled the one field
 *   a reader uses to address the peer back — a label that misreports the address
 *   is worse than no label.
 * - SIZE. Length is bounded so a hostile name cannot own the row.
 *
 * The boundary is `peerFields`: it is the ONLY constructor of a `PeerSender`
 * (the reducer projects every wire row through it), so it is where all five
 * fields are sanitised and therefore the reason no field needs re-checking at
 * the point it is painted. `senderField` is exported and asserted directly, which
 * is what makes that single choke point checkable.
 */

/**
 * The three separators these derivations split on, hoisted because a regex
 * literal inside a function is rebuilt on every call and the peer rows of a
 * transcript are rebuilt on every reconnect (`useTopLevelRegex`).
 */
/**
 * Hub receipts are agent-to-agent facts, not operator questions. Keep the raw
 * display body separate from its model envelope: reply-requested is historical
 * intent, never a claim that a reply is still outstanding. Old envelopes remain
 * readable without requiring fields their producer did not persist.
 */
export type HubReceipt = {
	body: string;
	envelope: string;
	direction: string;
	label: string;
	jobId: string;
	sender: PeerSender;
	expectsReply: boolean | null;
	steer: boolean | null;
	/**
	 * WHO addressed the child (`docs/SUBAGENT_COMPOSER.md` § 3.2): `"operator"`
	 * when a human sent the row from a composer, `""` when the producer stamped
	 * no actor — which is the parent agent's own `hub` steer, the only other
	 * producer of a `to_child` row. Positive provenance, never inferred from the
	 * body: without it the operator's own words rendered as "Parent · Steered"
	 * in the child reader (agent review round 1, M1).
	 */
	actor: string;
	/** The surface the operator sent from (`tui|desktop|mobile|remote`), or `""`. */
	surface: string;
};

/**
 * The one instruction line `format_operator_message` (core `harness/comms.py`)
 * writes between the `<operator-message>` tags and the operator's text. Matched
 * BYTE FOR BYTE, as `extract_operator_message` does, so a human quoting the tag
 * in their own words is left alone; it is what `operatorEnvelopeBody` strips
 * and what the live row's headline would otherwise paint (M1).
 */
export const OPERATOR_MESSAGE_INSTRUCTION =
	"The operator — the human this session ultimately serves — is speaking to you directly, not your parent agent. Apply it from now on.";

/** The actor value the core stamps for a human composer (`comms.OPERATOR_ACTOR`). */
export const OPERATOR_ACTOR = "operator";

const OPERATOR_MESSAGE_TAG = "<operator-message>";
const OPERATOR_MESSAGE_CLOSE_TAG = "</operator-message>";
/*
 * The byte-stable HEADER `format_operator_message` writes: tag, newline, the
 * instruction line, blank line. It is the search key below — never the bare
 * tag — so a preamble or body that merely mentions `<operator-message>` can
 * neither match nor shift the body (the same key `extract_operator_message`
 * uses in the core).
 */
const OPERATOR_MESSAGE_HEADER = `${OPERATOR_MESSAGE_TAG}\n${OPERATOR_MESSAGE_INSTRUCTION}\n\n`;

/**
 * The operator's words inside an `<operator-message>` envelope THIS code's core
 * built, or `null` for anything else — the exact inverse of
 * `format_operator_message`, ported so the two surfaces agree on the row.
 *
 * WHY A SEPARATE READER. A child the operator RESUMED from a composer is
 * relaunched with the envelope as its prompt (`comms._operator_resume`), and a
 * launch prompt is a bare user row: no `hub_receipt` marker, because the
 * launcher never stamps one. The TUI's page folds that row as the same "You"
 * receipt every other operator message gets (`subagent_view.py`); this is the
 * desktop's half of that rule. It admits ONLY the exact instruction, so a row
 * that merely resembles the envelope keeps its ordinary user treatment.
 *
 * WHY THE ENVELOPE IS MATCHED AT THE END, NOT THE START. The core's
 * `run_subagent` prepends the `[resume context — …]` block (and the role's
 * preamble) to a resumed prompt, strictly before it, so the durable launch row
 * reads `prefix + envelope`. A `startsWith` match left exactly that row — the
 * one every composer resume produces — painting as raw XML plus the
 * model-facing instruction in the child reader (agent review round 2, M1b).
 * The rule is `extract_operator_message`'s, byte for byte: the row must END
 * with the close tag, the header (tag + instruction + blank line) is searched
 * anywhere, and the first header wins. A prefix with no close tag, a lookalike
 * instruction, or a child's own text that mentions the tag all stay `null`.
 */
export function operatorEnvelopeBody(text: string): string | null {
	const stripped = text.trim();
	if (!stripped.endsWith(OPERATOR_MESSAGE_CLOSE_TAG)) return null;
	const start = stripped.indexOf(OPERATOR_MESSAGE_HEADER);
	if (start < 0) return null;
	const body = stripped
		.slice(
			start + OPERATOR_MESSAGE_HEADER.length,
			stripped.length - OPERATOR_MESSAGE_CLOSE_TAG.length,
		)
		.trim();
	return body || null;
}

// Exact producer preambles only: quoted instructions in arbitrary body text are
// not classification. This inverse mirrors harness/comms.py's envelope builder.
const HUB_PREAMBLES = new Map([
	[
		"This changes your instructions. Apply it from now on, and drop work it makes pointless.",
		"steer",
	],
	[
		"Answer it now with the `hub` tool — a short, direct reply — then carry on with what you were doing. Do not restructure your work around the question.",
		"ask",
	],
	[
		"This is a note, not a question. No reply is needed unless it changes what you should do.",
		"note",
	],
]);
const HUB_LABEL = /\blabel=(['"])(.*?)\1/;
const HUB_JOB = /\bjob=(['"])(.*?)\1/;
/*
 * `operator-message` is admitted beside the two agent envelopes (M1): the core
 * writes it with the same three-part shape, and a row whose marker carries no
 * `body` (or a legacy row with no marker at all) would otherwise paint the
 * whole envelope — the model-facing instruction included — as the headline.
 */
const HUB_ENVELOPE =
	/^<(parent-message|subagent-message|operator-message)\b[^>]*>\n([\s\S]*)\n<\/\1>$/;

export function hubFields(details: Record<string, unknown>): HubReceipt {
	const envelope = typeof details.text === "string" ? details.text : "";
	const matched = HUB_ENVELOPE.exec(envelope);
	let parsedBody = matched?.[2];
	const separator = parsedBody?.indexOf("\n\n") ?? -1;
	// A child can quote these exact instructions in its own body. Only the
	// parent wrapper, with no contradictory structural direction, is provenance
	// for historical intent; text resemblance alone must never request a reply.
	const parentEnvelope =
		matched?.[1] === "parent-message" &&
		(details.direction === undefined ||
			details.direction === "" ||
			details.direction === "to_child");
	const preamble =
		parentEnvelope && separator >= 0
			? HUB_PREAMBLES.get((parsedBody ?? "").slice(0, separator))
			: undefined;
	if (matched?.[1] === "parent-message" && preamble)
		parsedBody = (parsedBody ?? "").slice(separator + 2);
	// The operator envelope's one instruction is stripped only when it is the
	// core's own, byte for byte — the same rule the parent preambles follow —
	// through the end-anchored reader so a `[resume context …]` prefix ahead of
	// the envelope (the resumed launch row) is read the same way (M1b).
	const operatorBody = operatorEnvelopeBody(envelope);
	const operatorEnvelope = operatorBody !== null;
	if (operatorEnvelope) parsedBody = operatorBody;
	const direction =
		typeof details.direction === "string"
			? details.direction
			: matched?.[1] === "subagent-message"
				? "to_parent"
				: preamble || operatorEnvelope
					? "to_child"
					: "";
	return {
		body:
			typeof details.body === "string"
				? details.body
				: parsedBody?.trim()
					? parsedBody
					: envelope,
		envelope,
		direction,
		label: senderField(
			details.label ??
				(matched && HUB_LABEL.exec(matched[0].split("\n", 1)[0])?.[2]),
		),
		jobId: senderField(
			details.job_id ??
				(matched && HUB_JOB.exec(matched[0].split("\n", 1)[0])?.[2]),
		),
		sender: peerFields(details).sender,
		expectsReply:
			typeof details.expects_reply === "boolean"
				? details.expects_reply
				: details.expects_reply === undefined && preamble
					? preamble === "ask"
					: null,
		steer:
			typeof details.steer === "boolean"
				? details.steer
				: details.steer === undefined && preamble
					? preamble === "steer"
					: null,
		/*
		 * `actor` comes from the marker first (positive provenance), and from the
		 * envelope's tag only for a row the producer never stamped — the resumed
		 * launch prompt — where the exact instruction match above is the proof.
		 * Sanitised like every other advisory: it reaches a text node.
		 */
		actor: senderField(
			details.actor ?? (operatorEnvelope ? OPERATOR_ACTOR : undefined),
		),
		surface: senderField(details.surface),
	};
}

/**
 * The host's words for the two actors a `to_child` row can have, passed in
 * because this module is pure (no catalogue): `canonical-transcript.tsx` hands
 * it `ui.chat.run_details.composer.actor_operator` / `actor_parent`.
 */
export type HubActorLabels = {
	/** "You": the human operator addressed the child from a composer. */
	operator: string;
	/** "Parent agent": the parent's own `hub` steer, with no actor stamped. */
	parent: string;
};

export function hubIdentity(
	receipt: HubReceipt,
	labels?: HubActorLabels,
): string {
	/*
	 * THE OPERATOR OUTRANKS EVERY OTHER FIELD (M1). A row the human sent is
	 * "You", full stop: the marker's `steer: true` is how the wire delivered it,
	 * not something the reader needs told, and no label/job id names the human
	 * better than the word does.
	 */
	if (receipt.actor === OPERATOR_ACTOR && labels) return labels.operator;
	const sender =
		receipt.label ||
		receipt.jobId ||
		receipt.sender.conversationName ||
		receipt.sender.sessionId ||
		(receipt.direction === "to_child"
			? (labels?.parent ?? "Parent")
			: receipt.direction === "to_parent"
				? "Subagent"
				: "Hub");
	return [
		sender,
		receipt.expectsReply ? "Reply requested" : "",
		receipt.steer ? "Steered" : "",
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * Clean sender display name for calm standalone hub receipt disclosures
 * (`Message from <name>`), omitting trailing `" · Reply requested"` and
 * `" · Steered"` tags that belong only in technical in-group rows and expanded
 * detail panes. Prefers human-chosen `label`, `sender.conversationName`, and
 * `peerName(sender)` (`cwd` basename or 8-char session prefix) ahead of opaque
 * `jobId`, and returns `null` rather than unlocalized English fallback words so
 * callers fall back through `t()`.
 */
export function hubSenderName(
	receipt: HubReceipt,
	labels?: Partial<HubActorLabels>,
): string | null {
	if (receipt.actor === OPERATOR_ACTOR && labels?.operator) {
		return labels.operator;
	}
	return (
		receipt.label.trim() ||
		receipt.sender.conversationName.trim() ||
		peerName(receipt.sender).name ||
		receipt.jobId.trim() ||
		(receipt.direction === "to_child" ? (labels?.parent ?? null) : null)
	);
}

/*
 * Matches Core's frozen job_result header (`background job '<label>' <status>`
 * or `subagent '<label>' ...`) on the first line only so quoted phrases inside
 * the result body can never impersonate a sender label. Non-greedy match +
 * status/punctuation anchor lets apostrophes inside the label survive intact
 * (e.g. `background job 'damian's build' completed:`).
 */
const JOB_RESULT_LABEL =
	/^(?:background job|subagent)\s+(['"])([^\n]+?)\1(?:\s+(?:completed|failed|cancelled|paused|finished)\b|\s*[:.\u2014-]|$)/i;
const LINE_BREAK = /\r?\n/;

/**
 * Extracts a sanitised background-job or subagent display label from a
 * `job_result` record's first line, or `null` when the sentence carries no
 * named job/subagent header.
 */
export function jobResultSenderLabel(record: {
	headline?: string | null;
	text?: string | null;
}): string | null {
	for (const candidate of [record.headline, record.text]) {
		if (typeof candidate !== "string") continue;
		const trimmed = candidate.trim();
		if (!trimmed) continue;
		const firstLine = trimmed.split(LINE_BREAK, 1)[0] ?? "";
		const matched = JOB_RESULT_LABEL.exec(firstLine);
		if (!matched) continue;
		const label = senderField(matched[2]);
		if (label) return label;
	}
	return null;
}

/**
 * The kinds of internal traffic the transcript may fold beside the actions that
 * caused it, as ONE classification rather than a set of type strings repeated
 * at each consumer.
 *
 * WHY THESE FIVE (and only these): each is a receipt for work the same turn
 * already owns, not a new instruction from the operator. A job result closes a
 * call the turn started, a monitor prompt is the harness telling the running
 * turn that its monitor fired, a wake delivery names the alarm that opened the
 * turn, and a peer/hub message is a sibling session's note arriving while the
 * work continues. They are the same five kinds `turn-segments.ts` treats as
 * CONTINUATION triggers (`CONTINUATION_CUSTOMS` plus `peer`/`wake`), so the
 * two tiers finally agree on what continues a turn rather than disagreeing by
 * omission on `job_result` and `monitor_prompt`.
 *
 * ARBITRARY CUSTOM NOTICES STAY BOUNDARIES. A `session_incident` or a
 * `session_mcp_unavailable` is a statement the agent must react to; folding it
 * under a count would hide the sentence that changed the plan. The test is
 * STRUCTURAL (kind + producer type), never the message text.
 */
export type InternalReceiptFamily =
	| "incoming"
	| "job_result"
	| "wake"
	| "monitor_prompt";

export function receiptFamilyOf(record: {
	kind: string;
	customType?: string;
	receipt?: { actor?: string };
}): InternalReceiptFamily | null {
	if (record.kind === "peer") return "incoming";
	if (record.kind === "wake") return "wake";
	if (record.kind !== "custom") return null;
	switch (record.customType) {
		case "hub_message":
			/*
			 * THE OPERATOR'S OWN MESSAGE TO A CHILD IS NOT A RECEIPT (M1). It
			 * rides the hub row shape because the core stamps it with the same
			 * marker, but it is exactly the thing this family excludes by
			 * definition - "a new instruction from the operator" - and folding it
			 * under `Ran 1 command` hid the human's words behind a count in the
			 * child reader. A boundary row, painted in place as "You".
			 */
			if (record.receipt?.actor === OPERATOR_ACTOR) return null;
			return "incoming";
		case "team_bridge_message":
			return "incoming";
		case "job_result":
			return "job_result";
		case "monitor_prompt":
			return "monitor_prompt";
		default:
			return null;
	}
}

/** Positive structural classification; arbitrary custom notices remain boundaries. */
export function isInternalReceipt(record: {
	kind: string;
	customType?: string;
	receipt?: { actor?: string };
}): boolean {
	return receiptFamilyOf(record) !== null;
}

const WHITESPACE_RUN = /\s+/;
const TRAILING_SEPARATORS = /[\\/]+$/;
const PATH_SEPARATOR = /[\\/]/;
const ENVELOPE_BREAK = "\n\n";
const CANCEL_INSTRUCTION = " — cancel with wake(";

/**
 * How much of one advisory sender field is printed.
 *
 * `_SENDER_FIELD_MAX_CHARS` (transcript.py:2242), ported: generous enough that
 * no honest conversation name, model label or directory basename is clipped,
 * small enough that a hostile one cannot own the row.
 */
const SENDER_FIELD_MAX_CHARS = 120;

/**
 * The control sequences a label must not carry, 7-bit (ESC) and 8-bit (C1).
 *
 * A port of `local_operator/ansi.py`'s `_CONTROL_RE`, the helper the TUI's own
 * `_sanitize_line` delegates to, and it is ported in full rather than
 * approximated: an `ESC [`-only pattern leaves the 8-bit form (which does not
 * look like an escape once decoded) live, and a negated payload class cannot
 * cross an ESC, so an OSC payload carrying one survived the whole alternation.
 * The string controls (OSC/DCS/SOS/PM/APC) go WITH their payload up to the
 * terminator, because their content is device data and leaving `tmux;title`
 * behind afterwards converts a control sequence into wrong text.
 *
 * SHARED with the supplement block's display boundary
 * (`canonical/supplement-model.ts::displayText`), which the TUI's own
 * `display_text` also ports: one alphabet, one definition, so a name that is
 * safe in a peer row is safe in a file callout by construction.
 */
export const CONTROL_SEQUENCES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE the subject — this is the terminal's control-sequence alphabet, ported from `local_operator/ansi.py`'s `_CONTROL_RE`, and a pattern that avoided writing them could not match them.
	/(?:\u001b[\]PX^_]|[\u009d\u0090\u0098\u009e\u009f])(?:(?!\u0007|\u001b\\|\u009c)[\s\S])*(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\[|\u009b)[0-?]*[ -/]*$|\u001b[ -/]+[0-~]|\u001b[@-Z\\-_]|\u001b$|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Every Unicode `Cf` (format) character.
 *
 * A format character is NOT a control sequence and survives the strip above:
 * `U+202E` (RTL override) and its relatives reorder the glyphs around them, and
 * a zero-width joiner hides the seam in a spliced word. The category is what
 * makes the class exhaustive — an explicit codepoint list misses the next bidi
 * control somebody finds.
 */
const FORMAT_CHARACTERS = /\p{Cf}/gu;

/**
 * How much of a peer body is read to build the collapsed row's preview.
 *
 * `_SNIPPET_SOURCE_MAX_CHARS`, ported — and NOT a display cap. The wire allows a
 * peer message up to `PEER_MESSAGE_MAX_BYTES` (256 KiB), and both the collapse
 * and the split walk the string they are handed, so this bounds the WORK. It sits
 * four orders of magnitude above any reachable row, so it can never be the thing
 * that decides what a reader sees.
 */
const SNIPPET_SOURCE_MAX_CHARS = 4096;

/**
 * The one-line, bounded, whitespace-collapsed form of an advisory sender field.
 *
 * Offending characters are removed rather than escaped, because this is an
 * identity LABEL: the point is to say which session reached in, not to display
 * what an odd name contained.
 *
 * The ORDER is the reference's and each step depends on the one above it. The
 * strips come FIRST because stripping can expose the whitespace they were
 * hiding: a sequence's payload can contain a newline, so collapsing first would
 * leave that newline standing after the introducer was removed. Whitespace runs
 * (newlines and tabs included) then collapse to single spaces so a name stays
 * one paragraph and the row stays one row. The bound is LAST, so it counts the
 * characters a reader can actually see.
 *
 * A non-string is coerced through `String` rather than rejected: `details.sender`
 * is untyped on the wire, and `pid` is an integer on every producer that puts one
 * there (`session/session.py` writes it bare), so a number is the SHAPE of a real
 * pid rather than an attack.
 */
export function senderField(value: unknown): string {
	if (value === null || value === undefined) return "";
	const text = typeof value === "string" ? value : String(value);
	return text
		.replace(CONTROL_SEQUENCES, "")
		.replace(FORMAT_CHARACTERS, "")
		.split(WHITESPACE_RUN)
		.filter(Boolean)
		.join(" ")
		.slice(0, SENDER_FIELD_MAX_CHARS);
}

/**
 * The sender identity a receipt row carries.
 *
 * Every field is advisory and every one can be absent: `details["sender"]` is
 * whatever the sending session put on the wire, and a row recovered from an
 * envelope alone has three of the five.
 */
export type PeerSender = {
	/** `pid` of the sending session, as text. Never a number in, never coerced. */
	pid: string;
	/** The name the sender's conversation chose, if it has one. */
	conversationName: string;
	/** The sender's working directory, used for its basename when unnamed. */
	cwd: string;
	/** The sender's session id, used for a short prefix when unnamed. */
	sessionId: string;
	/** The sender's model label, shown last and shed first in a terminal. */
	modelLabel: string;
};

/** An all-absent sender, so the record shape is never a nullable pair. */
export const EMPTY_SENDER: PeerSender = {
	pid: "",
	conversationName: "",
	cwd: "",
	sessionId: "",
	modelLabel: "",
};

/**
 * `(name, quoted)` for the sending session, or `("", false)`.
 *
 * The ladder — conversation name, then cwd basename, then a short session id —
 * is why a peer receipt never degrades to a bare pid: a row naming `pid 1` names
 * nothing a reader can act on, and the whole point of the row is to say WHICH
 * session reached in.
 *
 * `quoted` is false for the two fallbacks. A name the peer CHOSE is quoted; a
 * directory basename and an id prefix are the app guessing, and rendering them
 * identically told the reader nothing about which they were looking at — two
 * sessions in sibling checkouts would both read as "user-dashboard".
 */
export function peerName(sender: PeerSender): {
	name: string;
	quoted: boolean;
} {
	if (sender.conversationName) {
		return { name: sender.conversationName, quoted: true };
	}
	const cwd = sender.cwd.replace(TRAILING_SEPARATORS, "");
	if (cwd) {
		// Split on both separators rather than one: the app runs on Windows too,
		// where the TUI's `os.path.basename` would keep the whole path as a name.
		const base = cwd.split(PATH_SEPARATOR).pop() ?? "";
		// A trailing slash says "this is a directory", which is the only thing
		// that distinguishes a guessed name from a chosen one when both are
		// unquoted.
		if (base) return { name: `${base}/`, quoted: false };
	}
	if (sender.sessionId) {
		// A short prefix: a full ULID is 26 characters of entropy that pushes the
		// message preview off the row without helping the eye.
		return { name: sender.sessionId.slice(0, 8), quoted: false };
	}
	return { name: "", quoted: false };
}

/**
 * The identity a collapsed receipt row leads with.
 *
 * The name alone, not a `peer message from …` sentence: the `peer` name column
 * and the inbound glyph already say what kind of row this is, and repeating it
 * in the summary is a caption where a label belongs. When the ladder finds
 * nothing at all, the pid is the last thing that identifies the sender, and
 * "another session" is the same fallback vocabulary `harness/comms.py` uses —
 * kept identical so a reader meeting one in a transcript and one in a tool
 * result does not think they are two different states.
 */
export function peerIdentity(sender: PeerSender): string {
	const { name, quoted } = peerName(sender);
	if (name) return quoted ? `"${name}"` : name;
	return sender.pid ? `pid ${sender.pid}` : "another session";
}

/**
 * The expansion's identity line: `"<name>" · pid N · <model>`.
 *
 * This is the information the collapsed row cannot hold, and the reason a peer
 * row is worth opening: the pid and the model are what a reader needs in order
 * to address the peer back, and no snippet can carry them. `peerHasDetail` is
 * what decides whether it is offered at all, and its answer is exactly this line
 * being a fact the summary did not already carry.
 *
 * The TUI attaches the model only when the composed line still fits on one row,
 * because a terminal has to shed something (`_header`). A paragraph has no such
 * budget — it wraps — so the shedding does not port; the ORDER does, and it is
 * the shed order: name, then pid, then model, the model last because it is
 * context rather than an address.
 */
export function peerIdentityLine(sender: PeerSender): string {
	const { name, quoted } = peerName(sender);
	const parts: string[] = [];
	if (sender.pid) parts.push(`pid ${sender.pid}`);
	if (sender.modelLabel) parts.push(sender.modelLabel);
	if (name) return [quoted ? `"${name}"` : name, ...parts].join(" · ");
	if (parts.length > 0) return parts.join(" · ");
	// Nothing identifying at all: the one case that still needs prose, because a
	// bare "·"-joined empty list says nothing.
	return "another session";
}

/**
 * Does a peer row's expansion carry a fact its collapsed row does not?
 *
 * The disclosure is offered on this answer and nothing else, because an
 * expansion that restates the row above it costs a click and pays back nothing.
 * Two things can make it worth opening:
 *
 * - a BODY, which the collapsed row can only preview one line of;
 * - the identity LINE, when it adds the pid or the model the collapsed SUMMARY
 *   has no room for. `peerSummary` leads with the name only, so a named or
 *   pied sender's identity line carries the addressing facts — that is the
 *   TUI's own justification for an always-expandable peer block
 *   (`PeerMessageBlock.can_expand()`).
 *
 * The case this closes is the all-absent sender: summary `another session`,
 * identity line `another session`, so the expansion delivers the row verbatim.
 * The sibling receipt already rules the same case static (a wake with no prompt
 * has no body to disclose), and the two must agree about it.
 */
export function peerHasDetail(sender: PeerSender, body: string): boolean {
	if (body.trim()) return true;
	return peerIdentityLine(sender) !== peerIdentity(sender);
}

/**
 * The collapsed row's preview of the message body.
 *
 * The FIRST non-empty line, whitespace-collapsed.
 *
 * The TUI collapses the WHOLE body instead (`_snippet`) and lets the row
 * truncate it, which is the right shape for a fixed-width cell: the row sheds
 * the tail either way, so starting from the whole body shows strictly more of a
 * multi-paragraph note. This row truncates too, so the wider rule would be
 * defensible here — the narrower one is kept because "the first line" is what a
 * one-line preview claims to be, and nothing is lost: the full text is one click
 * away in the expansion rather than shed.
 */
export function peerSnippet(body: string): string {
	for (const line of body.slice(0, SNIPPET_SOURCE_MAX_CHARS).split("\n")) {
		const collapsed = senderField(line);
		if (collapsed) return collapsed;
	}
	return "";
}

/** The collapsed row's summary: who sent it, then a preview of what they said. */
export function peerSummary(sender: PeerSender, body: string): string {
	const identity = peerIdentity(sender);
	const snippet = peerSnippet(body);
	return snippet ? `${identity} · ${snippet}` : identity;
}

/**
 * Do two senders print identically?
 *
 * The reducer keeps a record's OBJECT IDENTITY stable when a replayed history
 * page teaches nothing new, because the transcript's equality gate compares
 * record fields by reference and a freshly built sender would report every
 * replayed peer row as changed (`extractImages` makes the same bargain for the
 * `images` array). This is the comparison that lets the previous object be
 * reused.
 */
export function sameSender(a: PeerSender, b: PeerSender): boolean {
	return (
		a.pid === b.pid &&
		a.conversationName === b.conversationName &&
		a.cwd === b.cwd &&
		a.sessionId === b.sessionId &&
		a.modelLabel === b.modelLabel
	);
}

/**
 * The provenance envelope a peer delivery is wrapped in for the model.
 *
 * Built by `Session._peer_custom_message` (`session/session.py`) as
 * `<peer-session-message from_pid=<pid> conversation=<name> model=<label>>\n
 * <message>\n</peer-session-message>`, with the three attributes written through
 * Python's `repr` — so a name containing an apostrophe comes back in DOUBLE
 * quotes and both spellings have to parse.
 *
 * The tag scans are QUOTE-AWARE, and that is not tidiness: `_peer_custom_message`
 * writes each attribute through Python's `repr`, so a conversation name
 * containing `>` comes back as `conversation='a>b'`. A `[^>]*` scan stops at the
 * `>` inside that quoted value — the whole open tag then parses as
 * `conversation="'a"` and the rest of the envelope lands in the body as text,
 * which is the one thing this module exists to prevent. `(?:[^>"']|"[^"]*"|'[^']*')`
 * is the same reluctant-of-nothing scan with the quoted values consumed whole.
 * An UNTERMINATED quote therefore fails to match at all, and that is a TRADE
 * rather than a free win. The safe direction is real — the alternative consumes
 * the tag only up to the `>` inside a quoted value and drops the rest of the
 * envelope into the body as text — but what a scan cannot parse it also cannot
 * remove, so the fragment survives as text. A row carrying `details.body` pays
 * nothing for that; a row carrying ONLY the envelope is the case `peerFields`
 * answers explicitly, and there the tag is cut by the fallback rule beside
 * `UNPARSED_OPEN_TAG` rather than left standing in the row.
 */
const PEER_ENVELOPE =
	/^<peer-session-message\s+((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/peer-session-message>\s*$/;

/** Any envelope tag, wherever it sits — see `peerFields`. */
const PEER_ENVELOPE_TAG =
	/<\/?peer-session-message(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/**
 * The open tag of an envelope whose own attributes would not parse.
 *
 * Used on exactly one path — the fallback in `peerFields`, where `PEER_ENVELOPE`
 * did not match at all and there is therefore no inner text to recover. It cuts
 * at the FIRST `>`, which is the only tag end available without a parse: the
 * producer (`Session._peer_custom_message`) writes the whole open tag on one line
 * with the message after it, and every input that actually reaches here — a name
 * carrying both quote kinds, which Python's `repr` escapes with a backslash, or a
 * genuinely unterminated quote — ends its tag at that first `>`. A value that
 * CONTAINS a `>` is the case the quote-aware scan exists for, and such an
 * envelope parses, so it never reaches this rule; if one ever does, the cut lands
 * inside the value and leaves a short fragment in front of the message, which is
 * the imperfect half of a recovery whose alternative is a row with nothing on it.
 */
const UNPARSED_OPEN_TAG = /^<peer-session-message[^>]*>/;

/**
 * One `key=value` attribute of an envelope's open tag.
 *
 * All three spellings are real. `_peer_custom_message` writes the three values
 * through Python's `repr`: a string lands in single quotes, a string CONTAINING
 * an apostrophe lands in double quotes, and `pid` — which is an integer — lands
 * BARE (`from_pid=92064`). A parser that only knew the quoted forms silently
 * dropped the pid of every peer that ever sent a message.
 */
const PEER_ENVELOPE_ATTR =
	/([a-zA-Z_]+)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s>]+))/g;

/**
 * The human-facing fields of one peer delivery: what was said, and by whom.
 *
 * `details` is the wire payload of a `peer_message` custom row, which carries
 * THREE things: `text` is the model-facing envelope, `body` is the raw message
 * and `sender` is the advisory identity. The UIs are supposed to render the
 * second and third (the mobile fold does exactly that, `mobile/projection.py`),
 * and the first must never reach a human surface.
 *
 * NEITHER source is trusted to be free of the envelope, which is why the strip
 * runs over whichever body was CHOSEN rather than only over the envelope's own
 * inner text: `details.body` is the peer's own message, and a peer that quotes an
 * envelope in it is quoting — but the operator's rule is that no envelope tag
 * reaches an expanded body at all, and a strip is what makes that true of both
 * paths. The cost is that a peer cannot print the tag as literal text; the TUI
 * pays the same one for the same reason.
 *
 * The envelope is still parsed, for the rows that carry ONLY it: a transcript
 * written by an older producer, or one whose `details` were dropped by a
 * delivery path that was never updated. Recovering `from_pid`, `conversation`
 * and `model` from the open tag means such a row still names its sender instead
 * of degrading to "another session", and recovering the body from inside the
 * wrapper means it still has something to say. When the open tag itself cannot be
 * read — an unterminated quoted attribute, or a name carrying both quote kinds,
 * which is what reaches it — there is no `inner` to recover, so the fallback cuts
 * the tag at its first `>` (`UNPARSED_OPEN_TAG`) and keeps the raw text behind it.
 * That is deliberate and it is the cheaper half of the trade: on this path the
 * text IS the message, and a message behind a cut-open tag is recoverable where an
 * empty body is a receipt with nothing on it (QA round 2, Q-5 — one input measured
 * `body="please re-run the export"` before round 1's quote-aware scan and `""`
 * after it, and the peer's words are back on the row either way).
 *
 * `details.sender` WINS field by field rather than wholesale: the two sources
 * carry overlapping but not identical facts, and a row that has a `sender` dict
 * missing only `model_label` should take that one field from the envelope rather
 * than lose the other four.
 */
export function peerFields(details: Record<string, unknown>): {
	body: string;
	sender: PeerSender;
} {
	const text = String(details.text ?? details.detail ?? "");
	const match = PEER_ENVELOPE.exec(text.trim());
	const attrs: Record<string, string> = {};
	if (match) {
		for (const attr of match[1].matchAll(PEER_ENVELOPE_ATTR)) {
			attrs[attr[1]] = attr[2] ?? attr[3] ?? attr[4] ?? "";
		}
	}
	const inner = match ? match[2] : "";
	/*
	 * The UNMATCHED path keeps the raw text, and this is the path the fallback
	 * exists for: with the quote-aware scan an unparseable open tag leaves `inner`
	 * empty, so a row that carried ONLY the envelope — the older-producer case —
	 * lost the body, the pid, the name and the model at once and degraded to a
	 * static `another session` with nothing to open. The tag is cut at its first
	 * `>` on the way (`UNPARSED_OPEN_TAG`): the message is what the reader came
	 * for, and a row that printed the model-facing envelope in front of it would
	 * be the defect this module exists for, one path over.
	 */
	const chosen =
		String(details.body ?? "").trim() ||
		inner ||
		(match ? "" : text.trim().replace(UNPARSED_OPEN_TAG, ""));
	// The envelope must not survive the unwrap even when a body quoted one, so any
	// tag still standing is removed rather than trusted to be absent — on the body
	// that was CHOSEN, which is what makes the claim cover `details.body` too. This
	// is the "never let the envelope reach the view" rule expressed as a strip
	// instead of a check.
	const body = chosen.replace(PEER_ENVELOPE_TAG, "").trim();
	const raw = (details.sender ?? {}) as Record<string, unknown>;
	const field = (fromSender: unknown, fromEnvelope: string | undefined) =>
		senderField(fromSender) || senderField(fromEnvelope);
	return {
		body,
		sender: {
			pid: field(raw.pid, attrs.from_pid),
			conversationName: field(raw.conversation_name, attrs.conversation),
			cwd: field(raw.cwd, undefined),
			sessionId: field(raw.session_id, undefined),
			modelLabel: field(raw.model_label, attrs.model),
		},
	};
}

/**
 * Is this wake row the resume CATCH-UP rather than a receipt?
 *
 * The catch-up is the folded prompt for the wakes that came due while the
 * session was down, and BOTH shipping surfaces drop it on replay for the same
 * stated reason: it is user-attributed, so replaying it "would put a raw
 * '(alarm) The session resumed…' line in the transcript as if the user had typed
 * it" (`tui/session_presentation.py`, `mobile/projection.py`). Its own first
 * paragraph is addressed to the model — "handle them as missed wakes, checking
 * the CURRENT state rather than replaying each past occurrence" — so a receipt
 * row has nothing honest to show from it, and the API that renders a punctual
 * delivery must not be handed one.
 */
export function wakeIsCatchup(details: Record<string, unknown>): boolean {
	return Boolean(details.wake_catchup);
}

/**
 * Is this wake row a HIDDEN delivery - one no human surface may paint?
 *
 * Two producers write the marker today: a patience fire (`ask`'s internal
 * timer), and Aida's first-run greeting trigger, whose text is a factual line
 * addressed to her (`[first-run] surface=desktop; ...`). The operator's rule for
 * the second is that the conversation OPENS on her message: a wake receipt, or
 * worse a user row, above it reads as if the user had typed the trigger.
 *
 * The core decides this once (`harness/rows.py::is_hidden_wake_delivery`) and
 * already drops the row from the history window it serves, so on a current
 * backend this is the second line of defence: it covers a page from an owner
 * whose window predates that drop and a `history_delta` frame, which reaches
 * `durableRecord` without passing through the window at all.
 *
 * STRICT `=== true`: the producer writes a JSON boolean, and the fail-safe
 * direction is to SHOW a row - hiding something a person needed to see is the
 * worse failure (the same asymmetry `isHarnessInjected` states).
 *
 * THE ONE DIVERGENCE FROM THE CORE, NAMED SO THE PRODUCER KNOWS WHICH SHAPE IS
 * LOAD-BEARING (code review round 1, R3): `harness/rows.py`'s
 * `is_hidden_wake_delivery` reads the same marker TRUTHILY
 * (`bool(details.get("hidden"))`), so a producer that wrote a truthy
 * non-boolean - `"yes"`, `1` - would have the core drop the row from the
 * served window while this client kept painting it on a `history_delta`. Strict
 * is kept, deliberately, because the two failures are not symmetric: the
 * divergence costs a stale row on screen, and mirroring the core would let a
 * malformed value from a future producer silently hide a message from the person
 * it was addressed to. What is load-bearing is a JSON `true`, and the producer
 * GUARANTEES that shape: the backend writes `details.hidden` as a real boolean on
 * the greeting's `custom_type: "wake_prompt"` row (confirmed on the backend side
 * in round 1). This docblock is where that is stated, rather than the divergence
 * being rediscovered from the two implementations.
 */
export function wakeIsHidden(details: Record<string, unknown>): boolean {
	return details.hidden === true;
}

/**
 * The human-readable headline of a wake delivery.
 *
 * A wake's persisted text is `<envelope>\n\n<message>`, and the envelope is
 * MODEL-FACING markup: `(alarm) Scheduled wake w-9 (1, every 6h) — cancel with
 * wake({op:"cancel",id:"w-9"})`. The cancel how-to is an instruction for the
 * model, and the `(alarm)`/`Scheduled wake` markers restate what the row's own
 * clock glyph already says — so what the user wants from this line is WHICH wake
 * fired, not how to stop it.
 *
 * A verbatim port of `wake_receipt_headline`
 * (`local_operator/harness/rows.py:397`), comments included, because the phone
 * renders the same receipt from the same helper and a second implementation is
 * how the two drift. The doubled-prefix loop is not defensive padding: a single
 * strip leaves `(alarm) (alarm) …` on a human surface, which is the exact defect
 * the function exists to prevent surviving inside the function that prevents it.
 */
export function wakeReceiptHeadline(text: string): string {
	let head = text.split(ENVELOPE_BREAK)[0] ?? "";
	head = head.split(WHITESPACE_RUN).filter(Boolean).join(" ");
	head = head.split(CANCEL_INSTRUCTION)[0];
	const alarm = "(alarm) ";
	while (head.startsWith(alarm)) head = head.slice(alarm.length);
	const prefix = "Scheduled wake ";
	if (head.startsWith(prefix)) head = head.slice(prefix.length);
	return head.trim();
}

/**
 * The prompt the wake actually delivered — everything after the envelope.
 *
 * The TUI's expansion is "the MESSAGE, not the verbatim text re-dumped: the
 * headline row already carries the envelope, so repeating it (cancel how-to
 * included) reads as a second, louder wake". Empty when the delivery carried no
 * envelope, which is the caller's signal that there is nothing to disclose.
 */
export function wakePromptBody(text: string): string {
	const separator = text.indexOf(ENVELOPE_BREAK);
	return separator === -1 ? "" : text.slice(separator + 2).trim();
}
