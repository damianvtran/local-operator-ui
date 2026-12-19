import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The pending gate's clickable options — the `ask` set the model authored, and
 * the approval pair the client owns — asserted against the SHIPPED modules.
 *
 * Three things are checked here, and each is a property that a screenshot
 * cannot prove and that a future edit could break silently:
 *
 * 1. **A pressed option posts exactly ONE answer, carrying its LABEL.**
 *    The wire contract is "answer with the label the model wrote"
 *    (`ask_picker.py`: "It answers with TEXT, not an index"), so a body
 *    carrying an index — or carrying the visible numeral — is the defect this
 *    change exists to remove. The request is validated by the REAL
 *    `desktopRequestSchema` and mapped by the REAL path mapper, so a change to
 *    either that broke the answer op would fail here rather than in QA.
 *
 * 1b. **One answer in flight means one request on the wire.** This is
 *    `answerGateOption`'s lock, held and interleaved on purpose. The round-1
 *    review found the previous version of this test asserting a `disabled` prop
 *    and never reaching the race at all, with the lock itself (`sendLock`) — the
 *    thing the comments in `chat-page.tsx` rest the claim on — exercised by no
 *    test anywhere.
 *
 * 2. **A bare numeral resolves to the option it names.** The card prints
 *    `1.`, `2.`, `3.`; typing `1` used to send the string "1". See
 *    `resolveNumericAnswer` for why the rule is as narrow as it is — the
 *    negative cases below are the contract, not an afterthought.
 *
 * 3. **`recommended` is read as OPTIONAL.** A backend older than the ask-picker
 *    contract omits the key, and defaulting it to 0 would badge the first
 *    option on every legacy ask. Absent, null, out-of-range and non-integer all
 *    have to mark nothing.
 *
 * 4. **A press is reported from its own outcome, never from its card.** The
 *    verdict used to be a DOM read — "is the card still on screen?" — so a press
 *    the owner took was reported lost whenever its own success had already
 *    removed that card (the response and the owner's state push have no ordering
 *    between them; the measured margin is ~76 ms). `answerReport` is asserted in
 *    all four of its cases here, including the one the bug was: a `2xx` says
 *    nothing at all.
 *
 * 5. **An approval's press carries the strict boolean and nothing else.**
 *    Approve and Deny are the client's own labels (`APPROVAL_OPTIONS`; the wire
 *    sends no options for this kind), and the daemon route rejects
 *    `question_index` on an approval — so the request these tests validate is
 *    `{op, sessionId, epoch, requestId, approved}`, with no `value` and no
 *    `questionIndex` on it at all, and the JSON the route receives carries only
 *    the keys it reads.
 *
 * ## Why the component is exercised as an element tree, not through a DOM
 *
 * There is no jsdom in this repo's tree and this change is not the place to
 * add one. So `AskOptions` is CALLED — it is a function of its props — and the
 * returned React element tree is walked for the real `<button>` nodes. Their
 * `onClick` is the shipped handler, and invoking it is what a click does after
 * React's event plumbing, so the value that reaches `onAnswer` is the value
 * the app sends. What this cannot see is the browser's own refusal to
 * dispatch a click on a `disabled` button; that half is asserted as the
 * `disabled` prop here and demonstrated for real in the live-renderer evidence
 * on the PR.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { AskOptions } from "./src/renderer/src/features/chat/components/trace/ask-options";',
			'export { resolveNumericAnswer, answerValue, answerReport, answerRefusedWithoutACode, answerOutcomeIsUnknown, answerOwnerIsBusy, answerSessionUnreachable, answerUnconfirmedMessage, settledElsewhereMessage, questionMovedOnMessage, answerUnconfirmedLead, answerBusyMessage, answerSessionUnreachableMessage, answerLostToReconnectMessage, unsentAnswerMessage, shouldTabIntoAnswerOptions, composerFocusIsOurs, createSendLock, APPROVAL_OPTIONS, approvalVerdict, approvalAnswerValue, answerGateOption, answerGateSecret, secretAnswerDockedMessage, errorCodeOf, ANSWER_UNCONFIRMED_CODE, gateIsSecret } from "./src/renderer/src/features/chat/ask-answer";',
			'export { DesktopControlError, UserFacingError, userFacingMessage } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
			'export { buildSendPayload, sendFailureCopy, ANSWER_NOT_SENT_CODE, withBusyResends, withholdsRetryHint } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { DESKTOP_LOST_SIGHT_CODE, RUNTIME_BUSY_CODE } from "./src/shared/desktop-contract";',
			'export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { QuestionDock, questionDockHint, questionKeyOf } from "./src/renderer/src/features/chat/components/trace/question-dock";',
			'export { askOptionKeyIntent } from "./src/renderer/src/features/chat/components/trace/ask-options";',
			'export { AskRecommendedBadge, recommendedIndexes } from "./src/renderer/src/features/chat/components/ask-recommended";',
			'export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// Stylesheets carry no assertion here and Node cannot import them.
	loader: { ".css": "empty" },
	jsx: "automatic",
	// React stays EXTERNAL so the bundle shares one copy with this file's own
	// imports. Bundled instead, `react-dom/server`'s CJS build reaches for a
	// dynamic `require("stream")` that esbuild's ESM output cannot satisfy, and
	// two React copies would give the component a different dispatcher than the
	// renderer this test imports.
	/*
	 * The renderer's `import.meta.env`, which these bundles did not need until the
	 * canonical transcript's answer action row read the speech credential probe
	 * (`@shared/hooks/use-credentials` -> `@shared/config`): `loadConfig` runs
	 * `Object.entries(import.meta.env)` at module scope, so without this define the
	 * bundle throws `Cannot convert undefined or null to object` at import time and
	 * the whole file fails before a test runs. `{}` is what `shared-composer.test.mjs`
	 * bakes for the same reason: nothing here reads a VITE_ variable.
	 */
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		/* One copy with the provider the renders wrap in; the hook inside the
		 * bundle must find the client. */
		"@tanstack/react-query",
	],
	/*
	 * THE LOCALE HOOK, NEUTRALISED FOR THE DIRECT CALLS. `AskOptions` subscribes
	 * to the locale now (so a language switch repaints it), and the cases below
	 * call it as the plain function it also is — see the header: there is no
	 * jsdom here, so the element tree is walked rather than mounted, and a hook
	 * cannot run outside a render. The two alternatives are worse: dropping the
	 * subscription from the component trades a real reactivity bug for a green
	 * run, and adding a renderer changes the lockfile. The subscription itself is
	 * proven in `scripts/i18n/locale-reactivity.test.mjs`; what THIS file still
	 * exercises is the shipped tree and its handlers, with `t()` reading the real
	 * store on every call.
	 */
	plugins: [
		{
			name: "ask-options-locale-standin",
			setup(builder) {
				builder.onResolve({ filter: /^@shared\/i18n\/use-locale$/ }, () => ({
					path: "locale",
					namespace: "ask-options-locale",
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: "ask-options-locale" },
					() => ({
						contents: `import { currentLocale } from "./src/i18n/locale";\nexport const useI18nLocale = () => currentLocale();`,
						loader: "js",
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
});

// Written to a real file rather than imported as a `data:` URL: React DOM's
// server build resolves its own CJS entry at import time, and a `data:` URL
// has no base path to resolve it from (the same trap
// `backend-error-surfaces.test.mjs` records).
const bundlePath = new URL("./_ask-options.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);
/*
 * The transcript reads its cross-session visibility through react-query; in a
 * server render the hooks resolve to their loading state, whose fail-closed
 * answer is "show everything". The provider is external to the bundle so this
 * client and the `useQuery` inside it are one copy.
 */
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});
const {
	QuestionDock,
	questionDockHint,
	questionKeyOf,
	askOptionKeyIntent,
	AskOptions,
	AskRecommendedBadge,
	recommendedIndexes,
	resolveNumericAnswer,
	answerValue,
	answerReport,
	answerRefusedWithoutACode,
	answerOutcomeIsUnknown,
	settledElsewhereMessage,
	questionMovedOnMessage,
	answerUnconfirmedMessage,
	answerUnconfirmedLead,
	answerLostToReconnectMessage,
	answerBusyMessage,
	answerSessionUnreachableMessage,
	unsentAnswerMessage,
	shouldTabIntoAnswerOptions,
	composerFocusIsOurs,
	createSendLock,
	APPROVAL_OPTIONS,
	approvalVerdict,
	approvalAnswerValue,
	answerGateOption,
	answerGateSecret,
	answerOwnerIsBusy,
	answerSessionUnreachable,
	secretAnswerDockedMessage,
	errorCodeOf,
	DesktopControlError,
	UserFacingError,
	userFacingMessage,
	buildSendPayload,
	sendFailureCopy,
	withBusyResends,
	withholdsRetryHint,
	ANSWER_NOT_SENT_CODE,
	ANSWER_UNCONFIRMED_CODE,
	gateIsSecret,
	DESKTOP_LOST_SIGHT_CODE,
	RUNTIME_BUSY_CODE,
	desktopRequestSchema,
	desktopEndpoint,
	CanonicalTranscript,
	EMPTY_TRANSCRIPT,
} = await import(bundlePath.href);
// Unlinked as soon as the graph is evaluated, so no build artifact survives a
// crash mid-run and none can be committed by accident.
await unlink(bundlePath);

/**
 * A child element that is ITS OWN COMPONENT, resolved the way React would.
 *
 * These rigs call a card as a plain function, so a mark that lives in its own
 * component (`ask-recommended.tsx`'s badge) arrives as an ELEMENT - `props` are
 * its inputs, not its output - and a walk that follows only `props.children`
 * cannot see it at all. That is not hypothetical: the recommendation mark moved
 * into its own module on 2026-10-04 and the assertion that reads the word
 * `Recommended` on a row went silently blind (it read `false` for every option)
 * until this was added.
 *
 * FUNCTION components only: a lucide icon is a `forwardRef` OBJECT, so it is
 * left as it was and the walks below see exactly the host elements they saw
 * before.
 */
function resolvedChildren(node) {
	if (typeof node.type === "function") return node.type(node.props);
	return node.props?.children;
}

/** Every `<button>` in a rendered element tree, in document order. */
function buttonsOf(node, found = []) {
	if (node === null || node === undefined || typeof node !== "object") {
		return found;
	}
	if (Array.isArray(node)) {
		for (const child of node) buttonsOf(child, found);
		return found;
	}
	if (node.type === "button") found.push(node);
	const children = resolvedChildren(node);
	if (children !== undefined) buttonsOf(children, found);
	return found;
}

/** The visible text of an element tree, with the `aria-hidden` parts removed. */
function accessibleText(node, out = []) {
	if (node === null || node === undefined || typeof node === "boolean")
		return out;
	if (typeof node === "string" || typeof node === "number") {
		out.push(String(node));
		return out;
	}
	if (Array.isArray(node)) {
		for (const child of node) accessibleText(child, out);
		return out;
	}
	// Decoration is excluded exactly as a screen reader excludes it, which is
	// what makes the ordinal assertion below meaningful.
	if (node.props?.["aria-hidden"] === true) return out;
	const children = resolvedChildren(node);
	if (children !== undefined) accessibleText(children, out);
	return out;
}

/** Every text node in an element tree, `aria-hidden` decoration INCLUDED. */
function visibleText(node, out = []) {
	if (node === null || node === undefined || typeof node === "boolean")
		return out;
	if (typeof node === "string" || typeof node === "number") {
		out.push(String(node));
		return out;
	}
	if (Array.isArray(node)) {
		for (const child of node) visibleText(child, out);
		return out;
	}
	const children = resolvedChildren(node);
	if (children !== undefined) visibleText(children, out);
	return out;
}

const OPTIONS = [
	{
		label: "Popup is open — generate the pairing code",
		description: "I will read the code back to you.",
	},
	{ label: "Popup is not open", description: "Walk me through opening it." },
	{ label: "Something else" },
];

const gate = (over = {}) => ({
	request_id: "11111111-1111-4111-8111-111111111111",
	kind: "ask",
	title: "Is the extension popup open?",
	detail: "",
	options: OPTIONS,
	secret: false,
	question_index: 0,
	question_total: 1,
	...over,
});

const render = (props) =>
	AskOptions({
		options: OPTIONS,
		requestId: "req-1",
		onAnswer: () => {},
		...props,
	});

const SESSION = "a1b2c3d4e5f6";
const EPOCH = "epoch-7";

/** Run one press through the shipped answer path with a recording transport. */
const press = async ({ label, over = {}, send, lock = createSendLock() }) => {
	const sent = [];
	const outcome = await answerGateOption(
		{
			gate: gate(over),
			sessionId: SESSION,
			epoch: EPOCH,
			label,
			lock,
		},
		send ?? (async (request) => void sent.push(request)),
	);
	return { outcome, sent };
};

test("a pressed option answers with its label, and that label is what the wire carries", async () => {
	// Half one: the button's OWN handler, on the tree the shipped component
	// returns. This is what a click does after React's event plumbing.
	const answered = [];
	const buttons = buttonsOf(
		render({ onAnswer: (label) => answered.push(label) }),
	);
	assert.equal(buttons.length, 3, "one control per option");

	// The SECOND option, so a passing assertion cannot be an index-0 accident.
	buttons[1].props.onClick();
	assert.deepEqual(answered, ["Popup is not open"]);

	// Half two: the SHIPPED answer path, carrying what the click produced. The
	// round-1 review found the old version of this test hand-building the
	// request object, which proved the schema and the endpoint mapper but not
	// that this path emits either of them.
	const { outcome, sent } = await press({
		label: answered[0],
		over: { question_index: 1 },
	});
	assert.equal(outcome.status, "sent");
	assert.equal(sent.length, 1);

	// The REAL schema and the REAL mapper, on the body this path built.
	const parsed = desktopRequestSchema.parse(sent[0]);
	assert.equal(parsed.value, "Popup is not open");
	const wire = desktopEndpoint(parsed);
	assert.equal(wire.path, `/v1/desktop/sessions/${SESSION}/answers`);
	assert.equal(wire.method, "POST");
	assert.equal(wire.body.value, "Popup is not open");
	// `questionIndex` is the GATE's own, not the option's position: answering
	// question 2 with its first option must not report question 1.
	assert.equal(wire.body.question_index, 1);
	// An index would validate as a string and be meaningless to the model, so
	// the label is asserted positively rather than by absence of a number.
	assert.notEqual(wire.body.value, "2");
});

test("one press is one answer: the second loses, and the lock lets go", async () => {
	const lock = createSendLock();
	const sent = [];
	const send = async (request) => void sent.push(request);

	// Two presses dispatched from ONE tick — a double click, or a click racing
	// a keyboard activation on the same question. This is the race a `disabled`
	// prop cannot express, and asserting the prop was all the previous version
	// of this test did (code review round 1).
	const [first, second] = await Promise.all([
		press({ label: OPTIONS[1].label, send, lock }),
		press({ label: OPTIONS[2].label, send, lock }),
	]);
	assert.deepEqual(
		[first.outcome.status, second.outcome.status],
		["sent", "refused"],
	);
	assert.equal(
		sent.length,
		1,
		"one answer in flight is one answer on the wire",
	);
	assert.equal(sent[0].value, OPTIONS[1].label);

	// The loser sends nothing at all: a refusal is not a failed request.
	assert.deepEqual(second.sent, []);
	// And the lock is free again, so the lock does not wedge the question after
	// a successful answer.
	assert.equal(lock.held, false);
	const third = await press({ label: OPTIONS[0].label, send, lock });
	assert.equal(third.outcome.status, "sent");
	assert.equal(sent.length, 2);
});

test("a question that cannot be addressed, or an approval label outside the pair, is never sent", async () => {
	const lock = createSendLock();
	for (const deps of [
		// The approval pair is exhaustive: the loop's label ("whatever") is no
		// press of any control the card offers, so it is refused before the lock
		// — and the two unaddressable shapes apply to both kinds the same way.
		{
			gate: gate({ kind: "approval", options: [] }),
			sessionId: SESSION,
			epoch: EPOCH,
		},
		{
			gate: gate({ kind: "approval", options: [] }),
			sessionId: null,
			epoch: EPOCH,
		},
		{
			gate: gate({ kind: "approval", options: [] }),
			sessionId: SESSION,
			epoch: null,
		},
		{ gate: gate(), sessionId: null, epoch: EPOCH },
		{ gate: gate(), sessionId: SESSION, epoch: null },
	]) {
		const sent = [];
		const outcome = await answerGateOption(
			{ ...deps, label: "whatever", lock },
			async (request) => void sent.push(request),
		);
		assert.equal(outcome.status, "refused");
		assert.deepEqual(sent, []);
		// A refusal must not hold the lock: taking it before the preconditions
		// would leave the composer disabled on a request that never left.
		assert.equal(lock.held, false);
	}
});

test("an approval mounts the client's pair, and each press posts its own boolean", async () => {
	// THE MOUNT, through the SHIPPED carrier: the DOCK renders the option band
	// with the client pair on it — the wire carries no options for this kind, and
	// this was the branch that did not exist (the card was typed-answers-only).
	// The fold onto `601a9d5032` re-pointed main's mount from the transcript,
	// which no longer draws the gate at all (§F1), to the dock that does; the ask
	// half of the same component is asserted above.
	const markup = renderToStaticMarkup(
		createElement(QuestionDock, {
			gate: gate({ kind: "approval", options: [] }),
			onAnswer: () => {},
		}),
	);
	assert.ok(markup.includes('aria-label="Answer options"'));
	for (const option of APPROVAL_OPTIONS) {
		assert.ok(markup.includes(option.label), `${option.label} paints`);
		assert.ok(
			markup.includes(option.description),
			`${option.label}'s consequence line paints`,
		);
	}
	assert.ok(
		!markup.includes("Recommended"),
		"nothing on an approval is marked recommended - the model authored no options for it",
	);

	// And the SHIPPED answer path, once per option: the label a button submits
	// becomes the STRICT BOOLEAN the route takes, with neither `value` nor
	// `questionIndex` riding along - the daemon rejects a question index on an
	// approval, and a label would be a value the route does not read.
	for (const [option, expected] of [
		[APPROVAL_OPTIONS[0], true],
		[APPROVAL_OPTIONS[1], false],
	]) {
		const { outcome, sent } = await press({
			label: option.label,
			over: { kind: "approval", options: [] },
		});
		assert.equal(outcome.status, "sent");
		assert.equal(sent.length, 1);
		assert.ok(!("value" in sent[0]), "an approval carries no value");
		assert.ok(
			!("questionIndex" in sent[0]),
			"an approval carries no questionIndex",
		);
		const parsed = desktopRequestSchema.parse(sent[0]);
		assert.equal(parsed.approved, expected);
		const wire = desktopEndpoint(parsed);
		assert.equal(wire.path, `/v1/desktop/sessions/${SESSION}/answers`);
		assert.equal(wire.method, "POST");
		assert.equal(wire.body.approved, expected);
		// The mapper spells every optional key out, so the absence check has to
		// be about the BYTES: `JSON.stringify` drops `undefined`, and this is
		// what the route actually receives.
		assert.equal(
			JSON.stringify(wire.body),
			JSON.stringify({
				epoch: EPOCH,
				request_id: gate().request_id,
				approved: expected,
			}),
			"the route receives the boolean and the addressing, nothing else",
		);
	}
});

test("two approval presses racing post one answer, and a stale label never takes the lock", async () => {
	// The one-answer-in-flight property the ask pair asserts, on the approval
	// pair: Approve and Deny dispatched from ONE tick are two answers to a
	// one-shot gate, and only one may leave. The loser sends nothing at all.
	const lock = createSendLock();
	const sent = [];
	const send = async (request) => void sent.push(request);
	const approval = { over: { kind: "approval", options: [] }, send, lock };
	const [first, second] = await Promise.all([
		press({ ...approval, label: APPROVAL_OPTIONS[0].label }),
		press({ ...approval, label: APPROVAL_OPTIONS[1].label }),
	]);
	assert.deepEqual(
		[first.outcome.status, second.outcome.status],
		["sent", "refused"],
	);
	assert.equal(
		sent.length,
		1,
		"one answer in flight is one answer on the wire",
	);
	assert.equal(sent[0].approved, true);
	assert.equal(lock.held, false);

	// A label outside the pair is refused BEFORE the lock is claimed: it cannot
	// be a press of any control the card offers, so nothing about it belongs on
	// the wire — and a held lock would disable the two real options.
	const bogus = await press({ ...approval, label: "Allow all" });
	assert.equal(bogus.outcome.status, "refused");
	assert.deepEqual(bogus.sent, []);
	assert.equal(lock.held, false);
	assert.equal(sent.length, 1);
});

test("a typed approval answer takes the shipped words and the card's own ordinals", () => {
	// THE WORDS. "Reply yes or no in the composer" predates the buttons, and the
	// hint teaches it: it must keep working, with case and padding forgiven
	// exactly as the shipped inline rule forgave them.
	for (const [text, expected] of [
		["yes", true],
		["y", true],
		["approve", true],
		["ok", true],
		["allow", true],
		["no", false],
		["n", false],
		["deny", false],
		["reject", false],
		["cancel", false],
		[" Approve ", true],
		["DENY", false],
	]) {
		assert.equal(approvalAnswerValue(text), expected, `${text} resolves`);
	}
	// THE ORDINALS. The card prints `1.` `2.`, and a numeral it draws must be
	// typeable - the ask card's own rule, with its `1.` spelling included.
	for (const [text, expected] of [
		["1", true],
		["2", false],
		["1.", true],
		[" 2. ", false],
	]) {
		assert.equal(approvalAnswerValue(text), expected, `${text} resolves`);
	}
	// And the negative cases are the contract: nothing here may choose for the
	// user. `3` is not an option the pair offers, `01` is a different string,
	// and prose is an answer the user meant literally.
	for (const text of [
		"3",
		"0",
		"-1",
		"01",
		"11",
		"1 of them",
		"maybe",
		"yes please",
		"no thanks",
	]) {
		assert.equal(approvalAnswerValue(text), null, `${text} must not resolve`);
	}
	// The two labels are the pair's own, so the words path and the verdict agree
	// on every string BOTH understand - the property that keeps the buttons and
	// the typed path from disagreeing about one label.
	for (const option of APPROVAL_OPTIONS) {
		assert.equal(
			approvalAnswerValue(option.label),
			approvalVerdict(option.label),
		);
	}
	// And the ask rule still leaves approvals alone: its resolution is for the
	// model's options, which an approval does not have.
	assert.equal(
		resolveNumericAnswer(gate({ kind: "approval", options: [] }), "1"),
		"1",
	);
});

test("a failed answer reports the transport's own code, like a failed send", async () => {
	// One error surface: the click path used to drop `error.code`, so the
	// composer's alert could not offer the remedies that key off it for any
	// failure that came from pressing an option (code review round 1, R-MINOR).
	const coded = Object.assign(new Error("boom"), {
		code: "unresolved_attachment",
	});
	const lock = createSendLock();
	const outcome = await answerGateOption(
		{ gate: gate(), sessionId: SESSION, epoch: EPOCH, label: "x", lock },
		async () => {
			throw coded;
		},
	);
	assert.equal(outcome.status, "failed");
	assert.equal(errorCodeOf(outcome.error), "unresolved_attachment");
	assert.equal(errorCodeOf(new Error("no code")), undefined);
	assert.equal(errorCodeOf("not an error"), undefined);
	// A throw must release the lock too, or one transport blip wedges the
	// composer and the card together until a reload.
	assert.equal(lock.held, false);
});

test("an unresolvable typed approval answer renders the sentence, not an unconfirmed send", () => {
	/*
	 * THE CLASS IS THE DISCRIMINATOR (agent review round 1, MAJOR-1; UX round 1,
	 * U1). `chat-page.tsx` throws this sentence from the approval branch, and a
	 * plain `Error` carries no code — so the composer's table classified the
	 * outcome as UNKNOWN and rendered "Couldn't confirm your message was sent."
	 * with a Retry that re-ran the same refusal, over a press that provably sent
	 * nothing (measured: Retry reproduced the identical alert). These two
	 * executions run through the SHIPPED classifier and copy table and are the
	 * whole difference: the bare `Error` first, so the defect is pinned as a
	 * state the table can produce, then the shipped throw's own shape.
	 */
	const SENTENCE = "Reply yes or no to answer the approval request.";
	const bare = sendFailureCopy(new Error(SENTENCE), undefined, false);
	assert.equal(
		bare.retry,
		true,
		"a bare Error is the unconfirmed arm, with a Retry",
	);
	assert.notEqual(
		bare.message,
		SENTENCE,
		"and not the sentence the code promises",
	);
	const fixed = sendFailureCopy(
		new UserFacingError(SENTENCE, ANSWER_NOT_SENT_CODE),
		undefined,
		false,
	);
	assert.equal(fixed.message, SENTENCE, "the authored sentence renders");
	assert.equal(
		fixed.retry,
		false,
		"with no Retry: nothing was sent, so there is nothing to resend",
	);
	assert.equal(fixed.code, ANSWER_NOT_SENT_CODE);
	/*
	 * And the call site THROWS that class — the table above is only reached with
	 * the right shape if the source builds it, and `chat-page.tsx` is unreachable
	 * from this bundle's entry points (the same hole the call-site pins below
	 * close; comments are stripped first, exactly as there).
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	assert.match(
		code,
		/throw new UserFacingError\(\s*t\("ui\.chat\.approval\.reply_required"\),\s*ANSWER_NOT_SENT_CODE,?\s*\)/,
		"the approval branch must throw UserFacingError carrying ANSWER_NOT_SENT_CODE - a bare Error beside this sentence renders as an unknown outcome with a Retry that cannot work",
	);
	// The sentence itself now comes from the catalogue, so this pins the key that
	// supplies it instead of the literal (i18n extraction; the copy was unkeyed).
	assert.equal(
		SENTENCE,
		"Reply yes or no to answer the approval request.",
		"the English catalogue value must stay the sentence this test asserts",
	);
	assert.doesNotMatch(
		code,
		/throw new Error\(\s*"Reply yes or no to answer the approval request\."/,
		"the bare-Error throw must not come back",
	);
});

test("a bare numeral resolves to that option's label", () => {
	const g = gate();
	assert.equal(resolveNumericAnswer(g, "1"), OPTIONS[0].label);
	assert.equal(resolveNumericAnswer(g, "2"), OPTIONS[1].label);
	assert.equal(resolveNumericAnswer(g, "3"), OPTIONS[2].label);
	// Surrounding whitespace is still a bare numeral: the user pressed 1 and
	// Enter.
	assert.equal(resolveNumericAnswer(g, " 2 "), OPTIONS[1].label);
	// And so is the spelling the card ITSELF prints. The ordinals render as
	// `1.` `2.` `3.`, so the most literal transcription of the option's own mark
	// was the one spelling that did not resolve, and it went to the model as
	// prose with no signal that the pick had not been taken (UX round 1, U5).
	assert.equal(resolveNumericAnswer(g, "1."), OPTIONS[0].label);
	assert.equal(resolveNumericAnswer(g, " 2. "), OPTIONS[1].label);
});

test("only a bare, in-range numeral on an options ask is resolved", () => {
	const g = gate();
	// Prose that merely contains a numeral is an answer the user meant
	// literally. Rewriting it would substitute an option they did not choose.
	// `01` and `11` are here rather than above because they are not ordinals the
	// card offers: `01` is a different string from `1` and `11` is not a rung.
	for (const text of [
		"1 of them",
		"option 1",
		"01",
		"11",
		"0",
		"-1",
		"one",
		"1,",
		"1..",
	]) {
		assert.equal(
			resolveNumericAnswer(g, text),
			text,
			`must not rewrite ${text}`,
		);
	}
	// Out of range falls through unchanged: answering the seventh of three is
	// not something this can invent.
	assert.equal(resolveNumericAnswer(g, "7"), "7");
	assert.equal(resolveNumericAnswer(g, "7."), "7.");
	// A gate with no options is a free-text or secret ask, where a numeral is
	// very often the real answer.
	assert.equal(resolveNumericAnswer(gate({ options: [] }), "1"), "1");
	// An approval carries no WIRE options; its pair is the client's own and is
	// resolved by `approvalAnswerValue`, so this rule must leave it untouched.
	assert.equal(
		resolveNumericAnswer(gate({ kind: "approval", options: [] }), "1"),
		"1",
	);
});

test("a staged reply's bare ordinal still resolves to the option's label", () => {
	/*
	 * The round-1 MAJOR, made assertable in round 2. The composer does not send
	 * what the user typed: `message-input.tsx` wraps it in `buildSendPayload`, so
	 * with a reply staged the box holds `2` while the wire would carry
	 * `<reply-to>…</reply-to>\n2`. Resolving the PAYLOAD — which is what shipped
	 * before the fix — leaves that wrapped numeral as the answer value of a
	 * one-shot gate, and the model receives it as prose. `answerValue` resolves the
	 * TYPED text; revert it to the payload and the middle assertion fails, which is
	 * the guard the round-1 fix shipped without (code review round 2, F1).
	 */
	const g = gate();
	const payload = buildSendPayload("2", [
		{ text: "Is the extension popup open?" },
	]);
	assert.equal(payload, "<reply-to>Is the extension popup open?</reply-to>\n2");
	assert.equal(answerValue(g, "2", payload), OPTIONS[1].label);
	assert.equal(answerValue(g, " 1. ", payload), OPTIONS[0].label);
});

test("a reply-wrapped payload is not an ordinal, and is not rewritten", () => {
	/*
	 * The other half of the same decision. A caller with no separate typed text —
	 * the `typed ?? payload` fallback the suggestion grid and any prefix-free
	 * caller take — must not have a wrapped numeral rewritten into an option the
	 * user never picked, and prose must reach the wire exactly as typed whichever
	 * door it came through.
	 */
	const g = gate();
	const payload = buildSendPayload("2", [
		{ text: "Is the extension popup open?" },
	]);
	assert.equal(answerValue(g, undefined, payload), payload);
	assert.equal(answerValue(g, payload, payload), payload);
	for (const text of ["Something else", "1 of them", "option 2", "7", "01"]) {
		assert.equal(answerValue(g, text, text), text, `must not rewrite ${text}`);
	}
	// A payload-only caller holding a genuinely bare ordinal still resolves: that
	// is what the suggestion grid's two-argument call relies on.
	assert.equal(answerValue(g, undefined, "1"), OPTIONS[0].label);
});

test("the gate branch resolves the TYPED text at the call site the app ships", () => {
	/*
	 * The `answerValue` guard above is not the whole MAJOR: reverting the CALL
	 * SITE is the cheaper regression, and it left this file 17/17 green, because
	 * neither `chat-page.tsx` nor `message-input.tsx` is reachable from the entry
	 * points this bundle builds — esbuild walks only what those imports pull in,
	 * and the component that composes the answer is not one of them (code review
	 * round 3, m3).
	 *
	 * A rendered-component test would need a DOM this repo carries no jsdom for, so
	 * the call site is pinned the way `window-mode.test.mjs` pins the window-raise
	 * policy: by reading the shipped source and asserting the one expression that
	 * carries the decision. That is deliberately a pin on THIS expression rather
	 * than a general rule, so a rewrite of the gate branch has to come here and say
	 * what replaced it instead of quietly dropping the guard.
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	/*
	 * A text match is satisfiable by text that is not code, so the source is
	 * stripped of its comments before it is matched: a comment quoting the
	 * expression would otherwise leave the guard green through a revert that left
	 * the quotation behind (code review round 4, n5). The block-comment strip is
	 * non-greedy and the line-comment strip skips `://`, so a URL inside a string
	 * does not swallow the rest of its line.
	 */
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	assert.match(
		code,
		/value:\s*answerValue\(\s*gate,\s*typed,\s*content,?\s*\),\s*\n\s*questionIndex:/,
		"the ask branch must build its value as answerValue(gate, typed, content) - the typed text second, never the composed payload - and it must do so where the request body is built, beside questionIndex",
	);
	assert.equal(
		(code.match(/resolveNumericAnswer\(/g) ?? []).length,
		0,
		"the ordinal rule is reached through answerValue rather than called directly on a payload",
	);
});

test("the approval branch resolves the TYPED text at the call site the app ships", () => {
	/*
	 * The `approvalAnswerValue` assertions above are not the whole contract:
	 * reverting the CALL SITE is the cheaper regression, and it left this file
	 * green — `chat-page.tsx` is unreachable from this bundle's entry points (see
	 * the ask pin above; agent review round 1, MINOR-2). The sabotage the review
	 * ran: `approvalAnswerValue(content)` in place of the typed resolution, and
	 * nothing here moved. The pin is deliberately on THIS expression and on the
	 * request body beside it, so a rewrite has to come here and say what replaced
	 * it instead of quietly dropping the guard.
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	const start = code.indexOf(
		"const approved = approvalAnswerValue(typed ?? content)",
	);
	assert.ok(
		start >= 0,
		"the approval branch must resolve the TYPED text beside the payload - typed first, never the composed content alone",
	);
	const block = code.slice(start, code.indexOf("});", start) + 3);
	assert.match(
		block,
		/requestId:\s*gate\.request_id,\s*approved,?\s*\}/,
		"the request body beside it carries `approved` - the strict boolean the route reads",
	);
	assert.doesNotMatch(
		block,
		/\bvalue\s*:/,
		"and NO `value`: the daemon rejects one on an approval",
	);
	assert.doesNotMatch(
		block,
		/questionIndex|question_index/,
		"and no question index either - the daemon rejects it on an approval",
	);
});

test("a winning press consumes an answer-shaped draft, and never a message", () => {
	/*
	 * UX round 1, U4: a keyboard user types `1`, presses an option, and the
	 * keystrokes stayed in the box - focus is already there, so the next Enter
	 * sent `1` as an ordinary message (measured: a real turn started with it).
	 * The press now consumes the draft exactly as the typed path does, and this
	 * pins the two halves that make that safe: WHERE it is called (the sent arm,
	 * for an approval only) and WHAT it refuses to touch (anything that is not an
	 * approval answer - `approvalAnswerValue` returning `null` leaves the box
	 * alone, so a message in progress survives). `chat-page.tsx` and
	 * `message-input.tsx` are unreachable from this bundle, so both are pinned
	 * by source, as the pins above are.
	 */
	const strip = (text) =>
		text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	const chatPage = strip(
		readFileSync(
			"src/renderer/src/features/chat/components/chat-page.tsx",
			"utf8",
		),
	);
	const sentArm = chatPage.slice(
		chatPage.indexOf('case "sent":'),
		chatPage.indexOf('case "card":'),
	);
	assert.ok(sentArm.length > 0, "the sent arm is where the consume belongs");
	/*
	 * THE ARM INVOKES THE CALLER'S CLAUSE, and the clause is at the OPTION path's
	 * call site. The switch itself now lives in the shared tail
	 * (`settleGateAnswer`), because the secret submit runs the same tail and a
	 * secret answer has no composer draft to consume; `onSent` is the arm's
	 * whole part of the consume, and the approval-only condition is the
	 * caller's.
	 */
	assert.match(
		sentArm,
		/onSent\?\.\(\);/,
		"the sent arm must invoke the caller's own clause",
	);
	const optionClause = chatPage.slice(
		chatPage.indexOf("settleGateAnswer(outcome, key, () => {"),
	);
	assert.ok(
		optionClause.length > 0,
		"the option path must have its own clause at its call site",
	);
	assert.match(
		optionClause.slice(0, 900),
		/gate\.kind === "approval"\)\s*\n?\s*input\.current\?\.consumeApprovalAnswerDraft\(\)/,
		"and the clause must consume the draft, and only for an approval",
	);
	const inputSource = strip(
		readFileSync(
			"src/renderer/src/shared/components/composer/message-input.tsx",
			"utf8",
		),
	);
	assert.match(
		inputSource,
		/consumeApprovalAnswerDraft[\s\S]{0,240}?approvalAnswerValue\(newMessage\) === null[\s\S]{0,120}?setNewMessage\(""\)/,
		"the method must clear ONLY an answer-shaped draft: approvalAnswerValue returning null (prose, a partial token) returns with the box untouched",
	);
	assert.match(
		inputSource,
		/useImperativeHandle\(ref, \(\) => \(\{[\s\S]{0,400}?consumeApprovalAnswerDraft/,
		"and the handle must actually expose it",
	);
	// The predicate itself, on the discriminating cases: an answer is consumed,
	// a message in progress is not.
	for (const text of ["1", "yes", " 2. ", "DENY"]) {
		assert.notEqual(approvalAnswerValue(text), null, `${text} is consumed`);
	}
	for (const text of [
		"1 small thing",
		"maybe",
		"yes please",
		"please do this",
	]) {
		assert.equal(approvalAnswerValue(text), null, `${text} survives`);
	}
});

test("the press's report is routed by the LIVE card's identity, at the call site the app ships", () => {
	/*
	 * Two things the `answerReport` assertions above cannot see, and both left this
	 * file green when they were sabotaged (code review round 1, m1 and m2):
	 *
	 * - the SWITCH that consumes the report. `chat-page.tsx` is unreachable from
	 *   this bundle's entry points, so swapping the `card` and `composer` arms —
	 *   writing the refusal where nothing renders — changed nothing here. The same
	 *   hole the `answerValue` call-site pin above was written for.
	 * - the VALUE handed to it. `document.querySelector('[aria-label="Answer
	 *   options"]') !== null` is true for ANY options card, including the card of
	 *   the NEXT question in the same ask, which cannot render this press's refusal
	 *   (design round 1, D1). The unit assertions take that boolean as an argument,
	 *   so they cannot see what the app passes.
	 *
	 * Pinned by reading the shipped source, comments stripped first so a quotation
	 * cannot satisfy it — the `window-mode.test.mjs` pattern this file already uses.
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");

	// The live facts the report is built from, read from the refs the layout effect
	// keeps current — never from the closure this handler resumed in, which is the
	// value the deleted conjunct compared with itself. Both writes sit INSIDE a
	// `useLayoutEffect`: the render-body spelling ran inside commits React can
	// discard (StrictMode, Suspense), and a leaked newer key would render the
	// moved-on sentence for a question still on screen (agent review round 2,
	// MINOR-3). The effect is what keeps the liveness — it runs inside the commit,
	// after DOM mutation and before paint — without that hazard.
	const effectBody = code.match(
		/useLayoutEffect\(\(\) => \{\s*\n\s*liveGateKey\.current = gateKey;\s*\n\s*liveOwnerEpoch\.current = canonical\.ownerEpoch;\s*\n\s*\}\);/,
	)?.[0];
	assert.ok(
		effectBody,
		"both live facts must be written together, inside the commit and not during a render React can discard",
	);
	/*
	 * And the write is INSIDE that effect and nowhere else. Anchoring on the
	 * indentation of one spelling would miss a re-spelled or one-lined write
	 * (agent review round 3, G), so the effect's own body is removed first and the
	 * assertion is about what is left: any assignment to either ref outside the
	 * commit is the hazard the layout effect replaces, whatever it looks like.
	 */
	assert.doesNotMatch(
		code.replace(effectBody, ""),
		/\b(?:liveGateKey|liveOwnerEpoch)\s*\.\s*current\s*=(?!=)/,
		"the live facts must be written inside the commit and nowhere else - a render-body write lands even when React discards the render",
	);
	// The frame: the DOM read, the live key against the press's own key, and the
	// two epochs. `sentEpoch` is the closure value ON PURPOSE (it is what the press
	// sent); everything else is live.
	assert.match(
		code,
		/liveGateKey: liveGateKey\.current,\s*\n\s*pressedGateKey: pressedKey,\s*\n\s*sentEpoch: canonical\.ownerEpoch,\s*\n\s*liveEpoch: liveOwnerEpoch\.current,\s*\n\s*cardOnScreen:/,
		"the report must be given the live key, the press's own key, the epoch it SENT and the live one",
	);
	assert.match(
		code,
		/cardOnScreen:\s*\n?\s*document\.querySelector\(\s*`\$\{ASK_OPTIONS_SELECTOR\}, \[data-ask-secret\]`,?\s*\)\s*!==\s*\n?\s*null,/,
		"the DOM read is the frame's cardOnScreen over BOTH answer surfaces - the options band and the secret field's form - with the identity decided by the keys rather than by the query alone",
	);
	// The composer arm: the sentence AND the report's own code, in that arm, plus
	// the two fields the notice reads beside them. `muted` decides the band's ink
	// and `retry` whether a control row is laid out, and both may otherwise be
	// inherited from the draft's last failure (design round 1, D4/D5).
	assert.match(
		code,
		/case "composer":[\s\S]{0,1600}?setSendError\(report\.message\);\s*\n\s*setSendErrorCode\(report\.code\);[\s\S]{0,400}?setSendErrorMuted\(report\.muted\);\s*\n\s*setSendErrorRetry\(report\.retry\);/,
		"the composer arm must write the report's message, its code, its register and its retry verdict - the code stops the alert inheriting the draft's failure, and the last two stop it inheriting the draft's ink or a Retry that would send the box",
	);
	// The card arm writes to the card's own hold, and only with this press's key.
	// `report.refused` and not a sentence composed here: the register is the
	// outcome's, so the card carries the same string the composer would (UX round
	// 2, U7 / QA Q1).
	assert.match(
		code,
		/case "card":[\s\S]{0,600}?setAnswerState\(\{\s*key: pressedKey,\s*sending: false,\s*refused: report\.refused,\s*retryable: report\.retryable,\s*muted: report\.muted,\s*\}\);/,
		"the card arm must write the report's own sentence, its retryable classification and its register onto the press's card state - the classification is what lets a definite refusal release the secret field while an unknowable one keeps the hold, and the register is what keeps an absorbed failure out of the danger band",
	);
	assert.doesNotMatch(
		code,
		/refused:\s*unsentAnswerMessage\(/,
		"the card arm must not compose the definite sentence itself - that is what made an unknowable outcome claim a loss",
	);
	// The sent arm says nothing: no sentence is written on the winning path.
	// (Its consume clause is the caller's and is pinned by its own test above; the
	// register this assertion protects is the ABSENCE of a sentence here.)
	assert.match(
		code,
		/case "sent":[\s\S]{0,1600}?setAnswerState\(\{\s*key: pressedKey,\s*sending: false,\s*refused: null,\s*retryable: false,\s*muted: false,\s*\}\);\s*\n?[\s\S]{0,200}?onSent\?\.\(\);\s*\n?[\s\S]{0,200}?return;/,
		"the sent arm settles the card's hold with nothing to retry and no register of its own, invokes the caller's clause, and returns without a sentence",
	);
	assert.doesNotMatch(
		code,
		/setSendError\(\s*(?:questionMovedOnMessage|settledElsewhereMessage|answerUnconfirmedLead)/,
		"the sentence is chosen by `answerReport`, never written by the call site",
	);
});

test("the gate's focus restore refuses a composer the user has taken", () => {
	/*
	 * The delta's one new decision, and the one it added the hard way: handing
	 * focus to the composer at the press is what fixed U12, and the same hand-off
	 * is indistinguishable from a user CLICKING into an empty box unless the
	 * pointer interaction is tracked. Two measured failures came out of that
	 * (UX round 4): the restore stole the caret and the next `Space` answered the
	 * NEXT question for them (U13), and whether it moved at all depended on which
	 * of two asynchronous paths landed first (U14).
	 *
	 * It is a pure predicate over exactly those inputs - the box, what holds focus,
	 * and whether a pointer has landed since the hand-off - for the same reason
	 * `shouldTabIntoAnswerOptions` is: the DOM-reading caller cannot be asserted
	 * here, so the decision is lifted out of it (code review round 4, n6). Every
	 * row below is a state the rig produced, and the last one is the state it must
	 * MOVE in, so a predicate that always refused would fail here rather than pass.
	 */
	const box = (over = {}) => ({ value: "", ...over });
	const other = { value: "" };
	const focused = box();

	// The press's own hand-off: focused, empty, untouched. The restore moves.
	assert.equal(composerFocusIsOurs(focused, focused, false), true);
	// No composer in the tree at all.
	assert.equal(composerFocusIsOurs(null, null, false), false);
	// Focus is somewhere else entirely.
	assert.equal(composerFocusIsOurs(box(), other, false), false);
	// A follow-up typed during the hold - the case round 3's guard caught.
	assert.equal(
		composerFocusIsOurs(box({ value: "follow up" }), focused, false),
		false,
	);
	// Whitespace is content: the user is in the box, whatever they typed.
	assert.equal(
		composerFocusIsOurs(box({ value: "   " }), focused, false),
		false,
	);
	// U13: clicked into during the hold, still empty, still focused. The caret is
	// theirs, so the restore must leave it alone.
	assert.equal(composerFocusIsOurs(focused, focused, true), false);
});

test("forward Tab moves into the options only when the composer is done with", () => {
	const event = (over = {}) => ({
		key: "Tab",
		shiftKey: false,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		...over,
	});
	const composer = (over = {}) => ({
		value: "hello",
		selectionStart: 5,
		selectionEnd: 5,
		...over,
	});
	const tab = (e = {}, c = {}, live = true) =>
		shouldTabIntoAnswerOptions(event(e), composer(c), live);
	// The route the round asked for, and the only one: an unmodified Tab, content
	// in the box, the caret at the end of it, and a live option to land on.
	assert.equal(tab(), true);
	// The guards the shipped handler did not have. Each was measured on the real
	// surface as a one-way door out of the composer — 22 consecutive forward Tabs
	// never left the composer/options cycle from an empty box or a mid-draft caret
	// (UX round 2, U7; code review round 2, F2).
	assert.equal(tab({}, { value: "" }), false);
	assert.equal(tab({}, { value: "   " }), false);
	assert.equal(tab({}, { selectionStart: 2, selectionEnd: 2 }), false);
	// A selection is not a caret at the end: the user is editing, not leaving.
	assert.equal(tab({}, { selectionStart: 1, selectionEnd: 4 }), false);
	// Every other chord, and every other key, keeps its native meaning.
	assert.equal(tab({ shiftKey: true }), false);
	assert.equal(tab({ ctrlKey: true }), false);
	assert.equal(tab({ altKey: true }), false);
	assert.equal(tab({ metaKey: true }), false);
	assert.equal(tab({ key: "Enter" }), false);
	// A held or absent card offers no live option, so Tab behaves natively — the
	// half of the old handler that was already right.
	assert.equal(tab({}, {}, false), false);
	// A selection the browser cannot report (no textarea) is not the end of the
	// text either.
	assert.equal(tab({}, { selectionStart: null, selectionEnd: null }), false);
});

test("the card prints no ordinal a user could not type against", () => {
	const twelve = Array.from({ length: 12 }, (_, index) => ({
		label: `Option ${String(index + 1)}`,
	}));
	const buttons = buttonsOf(render({ options: twelve }));
	assert.equal(buttons.length, 12);
	const textOf = (button) =>
		visibleText(button).join("").replace(/\s+/g, " ").trim();
	// 1-9 keep the keycap, because typing one answers that option (§F1 draws the
	// keycap without the list's trailing dot).
	assert.match(textOf(buttons[8]), /^9\s?Option 9/);
	// 10-12 do not, because `resolveNumericAnswer` is 1-9 and the terminal's
	// shortcut has no tenth rung: a numeral there is a key that cannot be pressed,
	// which is the class of lie this card exists to stop telling (UX round 2,
	// U11). The rows stay pressable.
	for (const index of [9, 10, 11]) {
		assert.doesNotMatch(textOf(buttons[index]), /^1[0-2]/);
	}
});

test("a press is reported from its OWN outcome, never from its card", () => {
	/*
	 * The cases that discriminate, and the bug this replaces.
	 *
	 * The old verdict asked the DOM whether the card was still on screen, so a
	 * press the owner TOOK was reported lost whenever its own success had already
	 * removed that card — which is the ordering a busy turn produces, because the
	 * answer's response and the owner's state push have no ordering between them.
	 * The `sent` assertions below are that bug: they used to demand the sentence.
	 *
	 * `frame()` builds the live facts the caller reads at the moment the outcome
	 * lands, and its defaults are the state a refused press usually leaves: the
	 * card gone, no gate pending, and the epoch unmoved. Every arm below overrides
	 * only the fact it is about, so a sentence can only change for the reason its
	 * own case names.
	 */
	const UNSENT =
		"Your answer was not sent. The request could not be completed.";
	const EPOCH = "40d350af1fb84884833ad3a3e84a2c8d";
	const frame = (over = {}) => ({
		liveGateKey: null,
		pressedGateKey: "req-1:0",
		sentEpoch: EPOCH,
		liveEpoch: EPOCH,
		cardOnScreen: false,
		...over,
	});
	/*
	 * The owner's own refusal: 409, and no typed code. ALL THREE of the route's
	 * codeless refusals take this shape, which is why the status alone cannot pick
	 * the sentence and the live facts must (code review round 1, MAJOR-1): a
	 * settlement, an ask that advanced, and an epoch the previous runtime minted.
	 * The bodies are the route's own, measured.
	 */
	const settled = new DesktopControlError(
		409,
		"This question or approval is no longer pending",
	);
	const advanced = new DesktopControlError(
		409,
		"the answer does not match the current question",
	);
	const rolledOver = new DesktopControlError(
		409,
		"This answer belongs to an earlier session owner",
	);

	// (i) 2xx, with the store AND the card already cleared before the response
	// resolves. The owner has our value, so the composer says nothing at all —
	// the report is the same whatever the frame holds.
	assert.deepEqual(answerReport({ status: "sent" }, frame()), { to: "sent" });
	assert.deepEqual(
		answerReport({ status: "sent" }, frame({ cardOnScreen: true })),
		{ to: "sent" },
	);

	// (ii) all three refusals ARE the answer route's codeless refusal — the
	// predicate is about the shape, and the sentence is about the state.
	for (const error of [settled, advanced, rolledOver]) {
		assert.equal(
			answerRefusedWithoutACode(error),
			true,
			`${error.message} is the answer route refusing without a code`,
		);
	}

	// (iii) the SPLIT, which is the fix for MAJOR-1: the same status, three
	// states, three sentences — and each of them true of the state it renders in.
	// A. No gate pending and the epoch unmoved: something settled it, and it was
	// not this press (a press the owner took answers 2xx), so "somewhere else" is a
	// fact.
	assert.deepEqual(
		answerReport({ status: "failed", error: settled }, frame()),
		{
			to: "composer",
			message: settledElsewhereMessage(),
			code: ANSWER_NOT_SENT_CODE,
			/*
			 * The register and the retry verdict travel WITH the sentence, because the
			 * notice may otherwise inherit both from the last send: `muted` from a
			 * send lock, `retry` from a failure the composer could have repeated. See
			 * the fields' notes on `AnswerReport` (design round 1, D5).
			 */
			muted: false,
			retry: false,
		},
	);
	// B. A gate pending that is a DIFFERENT question: the ask advanced past the
	// question this press answered.
	assert.deepEqual(
		answerReport(
			{ status: "failed", error: advanced },
			frame({ liveGateKey: "req-1:1" }),
		),
		{
			to: "composer",
			message: questionMovedOnMessage(),
			code: ANSWER_NOT_SENT_CODE,
			muted: false,
			retry: false,
		},
	);
	// C. The epoch MOVED: the press was addressed to a runtime instance that is
	// gone, so nothing about who answered the question is established and the app
	// must not claim another front end did. The honest sentence carries the
	// backend's own reason — and this is the state the reviewer measured with the
	// question still pending and still answerable, which the old wording got wrong.
	assert.deepEqual(
		answerReport(
			{ status: "failed", error: rolledOver },
			frame({ liveEpoch: "ffffffffffffffffffffffffffffffff" }),
		),
		{
			to: "composer",
			message: answerLostToReconnectMessage(),
			code: ANSWER_NOT_SENT_CODE,
			muted: false,
			retry: false,
		},
	);
	// D. The epoch moved with a gate still pending under the SAME key: the same
	// arm, because the rollover is checked first and it is the fact that makes
	// every other reading unusable. This is the state the reviewer measured.
	assert.deepEqual(
		answerReport(
			{ status: "failed", error: rolledOver },
			frame({
				liveEpoch: "ffffffffffffffffffffffffffffffff",
				liveGateKey: "req-1:0",
				cardOnScreen: false,
			}),
		),
		{
			to: "composer",
			message: answerLostToReconnectMessage(),
			code: ANSWER_NOT_SENT_CODE,
			muted: false,
			retry: false,
		},
	);

	// (iv) the card carries the sentence only while it is the PRESSED card: on
	// screen AND the pressed question. Either half alone is a card this report
	// cannot use.
	const onPressedCard = (error, over = {}) =>
		answerReport(
			{ status: "failed", error },
			frame({ cardOnScreen: true, liveGateKey: "req-1:0", ...over }),
		);
	// The card is on screen but it is the NEXT question's (design round 1, D1):
	// the sentence goes to the composer, which is the surface that survives.
	assert.equal(
		answerReport(
			{ status: "failed", error: settled },
			frame({ cardOnScreen: true, liveGateKey: "req-1:1" }),
		).to,
		"composer",
	);
	// The pressed question is live but no card has painted it yet.
	assert.equal(
		answerReport(
			{ status: "failed", error: settled },
			frame({ cardOnScreen: false, liveGateKey: "req-1:0" }),
		).to,
		"composer",
	);

	// (v) THE REGISTER IS THE OUTCOME'S, NOT THE SURFACE'S (UX round 2, U7; QA
	// round 2, Q1). The deadline shape leaves the card up *precisely because* the
	// request is still in flight, so this is what a plain press reaches — and it
	// used to be told "Your answer was not sent" and then denied it in the next
	// clause. One error class, one claim, on whichever surface carries it.
	const deadline = new DesktopControlError(
		504,
		"The app waits up to 20 seconds for this request, and it was still running when the app stopped waiting. It may or may not have reached the server; check the result before repeating it.",
		undefined,
		"deadline_exceeded",
	);
	assert.deepEqual(onPressedCard(deadline), {
		to: "card",
		refused: answerUnconfirmedMessage(deadline),
		// THE UNKNOWABLE ARM KEEPS THE HOLD: the answer may have landed, so a
		// retry could send it twice — the one classification the secret field
		// reads before it dares reopen (design round 1, D1; UX round 1, U1).
		retryable: false,
		// A failure the app cannot claim, which is not the same as one the user
		// must repair: the register is the ARM's (design round 1, D4).
		muted: false,
	});
	// The card's copy does not assert a loss, which is the whole finding.
	assert.doesNotMatch(
		onPressedCard(deadline).refused,
		/your answer was not sent/i,
		"the card must not claim a loss for an outcome the module calls unknowable",
	);

	// (vi) THE ROLLOVER SENTENCE IS THE APP'S OWN, ON BOTH SURFACES (UX round 2,
	// U8; design round 2, D9). A rollover refusal arrives with the gate still
	// painted, so the card arm is the one a plain press reaches while the composer
	// arm is the one a race reaches; rendering the backend's raw `detail` on one and
	// an authored sentence on the other made the copy a function of a race the user
	// cannot see. Same string, both surfaces, and it is the app's voice rather than
	// the route's — the route's sentence names an owner the user has never met.
	assert.deepEqual(
		onPressedCard(rolledOver, {
			liveEpoch: "ffffffffffffffffffffffffffffffff",
		}),
		{
			to: "card",
			refused: answerLostToReconnectMessage(),
			// A DEFINITE not-sent refusal is retryable: the same question is
			// still live and a retry carries the live epoch.
			retryable: true,
			muted: false,
		},
	);
	assert.equal(
		answerReport(
			{ status: "failed", error: rolledOver },
			frame({ liveEpoch: "ffffffffffffffffffffffffffffffff" }),
		).message,
		answerLostToReconnectMessage(),
	);
	assert.doesNotMatch(
		answerLostToReconnectMessage(),
		/earlier session owner|session owner/i,
		"the rollover sentence must not carry the backend's own vocabulary",
	);
	assert.match(
		answerLostToReconnectMessage(),
		/\.$/,
		"the family's sentences end in a full stop, and this one did not",
	);

	// (vii) THE SIXTH STATE the enumeration used to leave unnamed (agent review
	// round 2, NIT-4): a codeless `409` with the pressed question STILL LIVE and its
	// card painted. A `409` never settled OUR value, so the not-sent half holds, and
	// with the gate still current the app has nothing better to say than what the
	// route said.
	assert.deepEqual(onPressedCard(settled), {
		to: "card",
		refused: `Your answer was not sent. ${settled.message}`,
		// Established not-sent, so the secret card may offer the kept value
		// again; the options band never reads this.
		retryable: true,
		muted: false,
	});

	// (v) NO HTTP RESPONSE AT ALL: the outcome is unknown, and the sentence says
	// so rather than asserting a loss (UX round 1, U1 — the owner HAD kept the
	// pressed label while the composer claimed it was not sent). The code is the
	// press's own (`ANSWER_UNCONFIRMED_CODE`): the send's code for this state was
	// removed with the held claim, and the composer's decisions are now taken from
	// the notice the failure carries, so this is kept as the one thing a reader can
	// branch on rather than as the thing that decided the copy.
	for (const error of [
		new DesktopControlError(
			null,
			"Desktop controls could not reach the backend process.",
		),
		new Error("409"),
	]) {
		assert.equal(
			answerOutcomeIsUnknown(error),
			true,
			`${String(error.message)} carries no HTTP response, so the outcome is unknown`,
		);
		assert.deepEqual(answerReport({ status: "failed", error }, frame()), {
			to: "composer",
			message: answerUnconfirmedMessage(error),
			code: ANSWER_UNCONFIRMED_CODE,
			// Unknowable, and yet not the busy arm: `danger`, and no retry the
			// composer could offer (the notice's Retry sends the BOX).
			muted: false,
			retry: false,
		});
	}
	/*
	 * And the same arm for the two failures MAIN authors: its deadline (a `504` whose
	 * own sentence already says "It may or may not have reached the server; check the
	 * result before repeating it") and its transport failure. Both are measured —
	 * `--hold-answers-ms` rendered the first against the committed rig — and both
	 * would otherwise land in the definite arm on their status alone, which is the
	 * false claim this arm exists to stop (UX round 1, U1).
	 *
	 * THE DAEMON'S OWN HOP FAILURE (`runtime_unreachable`) USED TO BE THE THIRD HERE
	 * and has its own block below: it is the same unknowable class, but it now carries
	 * a sentence of the APP's rather than the backend's prose (design round 1, D3).
	 */
	for (const error of [
		new DesktopControlError(
			504,
			"The app waits up to 20 seconds for this request, and it was still running when the app stopped waiting. It may or may not have reached the server; check the result before repeating it.",
			undefined,
			"deadline_exceeded",
		),
		new DesktopControlError(
			503,
			"Desktop controls could not reach the backend process.",
			undefined,
			"transport.failed",
		),
	]) {
		assert.equal(
			answerOutcomeIsUnknown(error),
			true,
			`${String(error.message)} is the app losing sight of the request, not the owner refusing it`,
		);
		assert.deepEqual(answerReport({ status: "failed", error }, frame()), {
			to: "composer",
			message: answerUnconfirmedMessage(error),
			code: ANSWER_UNCONFIRMED_CODE,
			// Unknowable, and yet not the busy arm: `danger`, and no retry the
			// composer could offer (the notice's Retry sends the BOX).
			muted: false,
			retry: false,
		});
	}
	/*
	 * THE DAEMON'S HOP FAILURE, ON BOTH SURFACES (design round 1, D3). It is round 2's
	 * MAJOR-1 — the answers route hands the value to the session's owner over a
	 * WRITE-THEN-AWAIT-ACK frame, so a lost or slow ack answers `503 {"code":
	 * "runtime_unreachable"}` and the request may have arrived and settled with only
	 * its ack lost — and round 1 of the DESIGN review added the second half: the app
	 * keeps the unknowable lead and drops the backend's reason, because "Session
	 * owner" is the wire noun and "Reconnect and reconcile before retrying" is a
	 * remedy this screen cannot carry out. The route's own text is asserted as text
	 * that must NOT be painted, so a future re-echo of `error.message` fails here.
	 */
	const unreachable = new DesktopControlError(
		503,
		"Session owner is unavailable. Reconnect and reconcile before retrying.",
		undefined,
		DESKTOP_LOST_SIGHT_CODE.runtimeUnreachable,
	);
	assert.equal(answerSessionUnreachable(unreachable), true);
	assert.equal(
		answerOwnerIsBusy(unreachable),
		false,
		"the two codes are separate facts and may not borrow each other's sentence",
	);
	assert.equal(
		answerOutcomeIsUnknown(unreachable),
		true,
		"the daemon could not hand the answer over, so nothing is established about it",
	);
	assert.equal(
		answerSessionUnreachableMessage().startsWith(answerUnconfirmedLead()),
		true,
		"the dead-owner arm keeps the lead the committed frames photograph",
	);
	assert.equal(
		answerSessionUnreachableMessage().includes("Session owner"),
		false,
		"the app's wire noun must not reach the screen",
	);
	assert.deepEqual(
		answerReport(
			{ status: "failed", error: unreachable },
			frame({ cardOnScreen: true, liveGateKey: "req-1:0" }),
		),
		{
			to: "card",
			refused: answerSessionUnreachableMessage(),
			// The card keeps its options disabled: nothing about this refusal
			// establishes that the answer did not land (design round 1, arm 2).
			retryable: false,
			// A failure the user reads as one: the danger band.
			muted: false,
		},
	);
	assert.deepEqual(
		answerReport({ status: "failed", error: unreachable }, frame()),
		{
			to: "composer",
			message: answerSessionUnreachableMessage(),
			code: ANSWER_UNCONFIRMED_CODE,
			muted: false,
			retry: false,
		},
	);
	/*
	 * THE RETRYABLE-BUSY ARM, AND THE FALSE CLAIM IT REPLACED (design round 1,
	 * D1/D2/D4/D5). This is the arm the UI half of the backend change exists for:
	 * the answers route answers `503 {"code": "runtime_busy", "retryable": true,
	 * "retry_after_ms": 2000}` for a live owner that is not answering, and the app
	 * used to paint "Your answer was not sent. Session owner is busy and did not
	 * confirm this request. Retrying is safe." — a definite claim about a
	 * write-then-wait request whose ack may simply have been lost, in the backend's
	 * own vocabulary, followed by an instruction to press what the app has already
	 * pressed.
	 *
	 * One assertion per numbered rule the design round wrote down, because the copy
	 * gate the round ran on these files is blind to this whole class: it cannot see
	 * a false claim, a noun the user has never met, or the word "safe".
	 */
	const busy = new DesktopControlError(
		503,
		"Session owner is busy and did not confirm this request. Retrying is safe.",
		undefined,
		RUNTIME_BUSY_CODE,
	);
	assert.equal(answerOwnerIsBusy(busy), true);
	assert.equal(
		answerOwnerIsBusy(unreachable),
		false,
		"the busy verdict may not be read off any other code",
	);
	assert.equal(answerSessionUnreachable(busy), false);
	assert.equal(
		answerOutcomeIsUnknown(busy),
		true,
		"the frame was written and only its ack was lost, so nothing about arrival is established",
	);
	/*
	 * D1/D2/D3, as text: the busiest four claims are each one the arm cannot make.
	 */
	for (const forbidden of [
		"was not sent",
		"safe",
		"retrying",
		"try again",
		"send it again",
		"session owner",
		"the owner",
		"reconcile",
		"reconnect",
		"runtime",
		"503",
	]) {
		assert.equal(
			answerBusyMessage().toLowerCase().includes(forbidden),
			false,
			`the busy arm's copy may not say "${forbidden}"`,
		);
	}
	assert.equal(
		answerBusyMessage().startsWith("Your answer isn't confirmed yet."),
		true,
		"the busy arm leads with what is knowable and claims nothing about arrival",
	);
	assert.deepEqual(
		answerReport(
			{ status: "failed", error: busy },
			frame({ cardOnScreen: true, liveGateKey: "req-1:0" }),
		),
		{
			to: "card",
			refused: answerBusyMessage(),
			// The hold STAYS: the answer may have landed, so the secret field must
			// not reopen over it (D5's "resolve it in the direction of withholding").
			retryable: false,
			// A failure the app is absorbing rather than one the user must repair
			// (D4): the muted half of the band's register, not the danger half.
			muted: true,
		},
	);
	assert.deepEqual(answerReport({ status: "failed", error: busy }, frame()), {
		to: "composer",
		message: answerBusyMessage(),
		code: ANSWER_UNCONFIRMED_CODE,
		muted: true,
		retry: false,
	});
	/*
	 * AND THE COMPOSER MAY NOT OFFER A PRESS FOR IT (D5). The alert's control row
	 * is laid out from a retry verdict it can inherit from the last send, so the
	 * report carries one of its own; and the code path that reads the code
	 * (`withholdsRetryHint`) used to exclude `runtime_busy` on the argument that
	 * the backend's sentence asked for the press — an argument that removing that
	 * sentence retires.
	 */
	assert.equal(
		withholdsRetryHint(RUNTIME_BUSY_CODE),
		true,
		"the composer's Retry sends the BOX, which is not the question the press was about",
	);
	assert.equal(
		withholdsRetryHint("some_unlisted_code"),
		false,
		"the withholding list is a list, not a default",
	);
	/*
	 * AND A REFUSAL WHOSE SENTENCE ARRIVES AS A STRING `detail` IS NOT DROPPED (the
	 * backend PR's QA Q-4). `desktopResult` puts a body's `detail` where this
	 * translator can read it whichever shape it arrived in — an object carrying
	 * `message`, or the bare string the owner wrote — so the press path keeps the
	 * owner's sentence on the codeless-409 arms rather than replacing it with the
	 * fallback. The transport half of the same shape is driven against the real
	 * `desktopResult` in `desktop-renderer-transport.test.mjs`; what is pinned here
	 * is that the sentence survives all the way to the string a user reads.
	 */
	const stringDetail = new DesktopControlError(
		409,
		"This answer belongs to an earlier session owner",
	);
	assert.equal(
		errorCodeOf(stringDetail),
		undefined,
		"a string detail declares no code, which is what makes the 409 codeless here",
	);
	assert.equal(answerRefusedWithoutACode(stringDetail), true);
	assert.equal(
		userFacingMessage(stringDetail, "The request could not be completed."),
		"This answer belongs to an earlier session owner",
		"an owner's sentence that crossed the wire as a string must not be dropped",
	);
	/*
	 * The two the BACKEND authors are NOT this arm, whatever their status: a `503`
	 * the daemon sent (`pairing.plane-closed`) was answered and refused, and
	 * `pairing.no-credential` is main refusing to send the request at all.
	 */
	for (const error of [
		new DesktopControlError(
			503,
			"The daemon is running with its desktop plane shut.",
			undefined,
			"pairing.plane-closed",
		),
		new DesktopControlError(
			503,
			"This app holds no token for the daemon it can see.",
			undefined,
			"pairing.no-credential",
		),
	]) {
		assert.equal(
			answerOutcomeIsUnknown(error),
			false,
			`${String(error.message)} was a refusal, not a lost request`,
		);
	}

	// (vi) a status the backend really sent: it was heard and it refused, so
	// "your answer was not sent" is what the backend just said. A coded 409 keeps
	// its own code and its own remedies.
	for (const error of [
		new DesktopControlError(503, "Session owner is unavailable."),
		new DesktopControlError(
			409,
			"That message is too large to send.",
			undefined,
			"request_too_large",
		),
	]) {
		assert.equal(
			answerRefusedWithoutACode(error),
			false,
			`${String(error.message)} must not be read as the answer route's bare refusal`,
		);
		assert.equal(
			answerOutcomeIsUnknown(error),
			false,
			`${String(error.message)} is a response the backend sent`,
		);
		assert.deepEqual(answerReport({ status: "failed", error }, frame()), {
			to: "composer",
			message: unsentAnswerMessage(error),
			// The transport's own code where it carried one — `desktopResult`
			// attaches one for the statuses it classifies — and the report's own
			// otherwise, because the alert's hint must be a function of THIS
			// failure rather than of the draft's last one.
			code: errorCodeOf(error) ?? ANSWER_NOT_SENT_CODE,
			muted: false,
			retry: false,
		});
	}
	/*
	 * And the SETTLED sentence must not be rendered for a refusal the live facts
	 * do not establish — the wording is true only of the arm that has no gate
	 * pending, which is what the split above is for. Pinned here so a reinstatement
	 * is caught by the instrument rather than by a reader who would have to know
	 * the route's three bodies (code review round 1, MAJOR-1).
	 *
	 * The rollover's own sentence is the app's, not the route's (design round 2,
	 * D9), so the pin is also that the backend's `detail` never reaches a user here.
	 */
	assert.equal(
		answerReport(
			{ status: "failed", error: rolledOver },
			frame({ liveEpoch: "ffffffffffffffffffffffffffffffff" }),
		).message,
		answerLostToReconnectMessage(),
		"the settled sentence must not be reached when the epoch moved",
	);
	/*
	 * The COPY of the two remaining sentences, pinned for what each may claim.
	 * A comparison against the imported constant cannot see a rewording, so these
	 * are the assertions that catch one — and each is about the arm the sentence
	 * actually renders in:
	 *
	 *   - the moved-on sentence must not name a cause it cannot establish. The ask
	 *     ADVANCING produces it too, and there is no other front end in that case.
	 *   - the unknown-outcome sentence must not assert a loss at all. That is the
	 *     whole reason it exists (UX round 1, U1).
	 */
	assert.doesNotMatch(
		questionMovedOnMessage(),
		/somewhere else|another front end|other (?:device|window|tab)/i,
		"the moved-on sentence must not name a cause the ask advancing cannot establish",
	);
	assert.doesNotMatch(
		answerUnconfirmedLead(),
		/your answer was not sent/i,
		"the unknown-outcome sentence must not assert a loss the app cannot know",
	);

	// The reason is carried, and only authored copy is: a `UserFacingError` is a
	// sentence we wrote, while a runtime exception's `message` is not copy at all.
	assert.equal(
		unsentAnswerMessage(
			new UserFacingError("That message is too large to send."),
		),
		"Your answer was not sent. That message is too large to send.",
	);
	assert.equal(
		unsentAnswerMessage(new TypeError("fetch failed")),
		UNSENT,
		"a stack-trace fragment must never become the user's copy",
	);

	// And refused stays silent whatever the frame holds: nothing was sent, and the
	// holder of the lock is the surface that reports it.
	assert.deepEqual(answerReport({ status: "refused" }, frame()), {
		to: "refused",
	});
	assert.deepEqual(
		answerReport({ status: "refused" }, frame({ cardOnScreen: true })),
		{ to: "refused" },
	);
});

/*
 * THE APP'S OWN REPEAT, WHICH IS WHY ARM 1a CAN BE SILENCE (design round 1, arm
 * 1 and D2/D5). A busy owner is a moment the app waits out rather than a failure
 * it hands the user, so a press repeats under the SAME request id until the
 * daemon takes it or the bounded budget is spent — and only what is left after
 * that can reach `answerReport`. Both halves are asserted, and the silence is
 * asserted as the CALLER's view: the first case returns `sent`, so no report
 * exists for the attempts that were lost, and the second is the one refusal the
 * busy sentence is written for.
 *
 * The waits are real (`withBusyResends` sleeps `retry_after_ms`), so the errors
 * carry `0`: the pacing itself is the send path's contract, exercised in
 * `canonical-chat.test.mjs`, and is not what this case is about.
 */
test("a busy owner is waited out, and only the refusal that survives is reported", async () => {
	// The same live facts the report reads: the pressed question is no longer on
	// screen and no gate is pending, which is the state the composer arm is for.
	const frame = {
		liveGateKey: null,
		pressedGateKey: "req-1:0",
		sentEpoch: EPOCH,
		liveEpoch: EPOCH,
		cardOnScreen: false,
	};
	const busy = () =>
		new DesktopControlError(
			503,
			"Session owner is busy and did not confirm this request.",
			undefined,
			RUNTIME_BUSY_CODE,
			0,
		);

	// (a) The owner takes it on the third attempt. The caller sees a sent answer
	// and NOTHING about the two refusals, which is arm 1a stated as a behaviour.
	let attempts = 0;
	const taken = [];
	const answered = await press({
		label: OPTIONS[0].label,
		send: async (request) => {
			taken.push(request);
			attempts += 1;
			if (attempts <= 2) throw busy();
			return { detail: "approved" };
		},
	});
	assert.equal(answered.outcome.status, "sent");
	assert.equal(
		taken.length,
		3,
		"the press must repeat until the owner takes it, not fail on the first busy answer",
	);
	for (const request of taken) {
		// The receipt is keyed on the body, so ANY difference here would make the
		// repeat a 409 or a duplicate rather than an idempotent re-send.
		assert.deepEqual(
			request,
			taken[0],
			"every repeat must carry the SAME request, not a rebuilt one",
		);
	}

	// (b) The owner never takes it — the one case the busy sentence renders in.
	const spent = [];
	const refused = await press({
		label: OPTIONS[0].label,
		send: async (request) => {
			spent.push(request);
			throw busy();
		},
	});
	assert.equal(refused.outcome.status, "failed");
	assert.ok(refused.outcome.error instanceof DesktopControlError);
	assert.equal(refused.outcome.error.code, RUNTIME_BUSY_CODE);
	assert.equal(
		spent.length,
		4,
		"the budget is a bound, not a retry loop: three repeats then the refusal",
	);
	assert.deepEqual(
		answerReport(refused.outcome, frame),
		{
			to: "composer",
			message: answerBusyMessage(),
			code: ANSWER_UNCONFIRMED_CODE,
			muted: true,
			retry: false,
		},
		"what survives the budget is the one sentence this arm is entitled to",
	);

	// (c) And an error that is NOT the busy code is thrown on the first attempt,
	// so the classification downstream sees exactly what it saw before the repeat.
	const other = new DesktopControlError(409, "settled elsewhere");
	let occasions = 0;
	const untouched = await press({
		label: OPTIONS[0].label,
		send: async () => {
			occasions += 1;
			throw other;
		},
	});
	assert.equal(untouched.outcome.error, other);
	assert.equal(occasions, 1, "only a busy owner is repeated for");
});

test("recommended is optional, and marks only a real index", () => {
	const marked = (props) =>
		buttonsOf(render(props)).map((button) =>
			accessibleText(button).join(" ").includes("Recommended"),
		);
	// The harness hoists the recommended option to index 0.
	assert.deepEqual(marked({ recommended: 0 }), [true, false, false]);
	assert.deepEqual(marked({ recommended: 2 }), [false, false, true]);
	// Absent (a backend older than the ask-picker contract), null, out of
	// range, and non-integer all mark nothing rather than defaulting to 0.
	assert.deepEqual(marked({}), [false, false, false]);
	assert.deepEqual(marked({ recommended: null }), [false, false, false]);
	assert.deepEqual(marked({ recommended: 9 }), [false, false, false]);
	assert.deepEqual(marked({ recommended: -1 }), [false, false, false]);
	assert.deepEqual(marked({ recommended: 1.5 }), [false, false, false]);
});

test("several recommended rows are each marked, and an old payload marks one", () => {
	const marked = (props) =>
		buttonsOf(render(props)).map((button) =>
			accessibleText(button).join(" ").includes("Recommended"),
		);
	// The set arrives beside `recommended` (the first row, always 0).
	assert.deepEqual(marked({ recommended: 0, recommendedAll: [0, 1] }), [
		true,
		true,
		false,
	]);
	assert.deepEqual(marked({ recommended: 0, recommendedAll: [0, 1, 2] }), [
		true,
		true,
		true,
	]);
	// A payload without the set is exactly the single-badge reading it always was.
	assert.deepEqual(marked({ recommended: 0 }), [true, false, false]);
	assert.deepEqual(marked({ recommended: 0, recommendedAll: null }), [
		true,
		false,
		false,
	]);
	// Out-of-range entries are dropped, not clamped to the last row.
	assert.deepEqual(marked({ recommended: 0, recommendedAll: [0, 7, -1] }), [
		true,
		false,
		false,
	]);
	// Nothing recommended, nothing marked, whatever a stray set says.
	assert.deepEqual(marked({ recommendedAll: [9] }), [false, false, false]);
});

test("the docked card threads recommended_all from the gate to its rows", () => {
	// The dock is the only caller that hands `gate.recommended_all` to
	// `AskOptions`: dropping that one prop passes every `AskOptions` test above
	// and leaves a second badge missing on the real card.
	const badges = (over) =>
		renderToStaticMarkup(
			createElement(QuestionDock, { gate: gate(over), onAnswer: () => {} }),
		).split("Recommended").length - 1;
	assert.equal(badges({ recommended: 0, recommended_all: [0, 1] }), 2);
	// A payload from a runtime that predates the set marks exactly one row.
	assert.equal(badges({ recommended: 0 }), 1);
	assert.equal(badges({ recommended: 0, recommended_all: null }), 1);
});

test("recommendedIndexes validates each entry and never clamps", () => {
	const set = (...args) => [...recommendedIndexes(...args)].sort();
	assert.deepEqual(set(0, [0, 1], 3), [0, 1]);
	assert.deepEqual(set(0, undefined, 3), [0]);
	assert.deepEqual(set(0, null, 3), [0]);
	assert.deepEqual(set(null, undefined, 3), []);
	assert.deepEqual(set(undefined, undefined, 3), []);
	assert.deepEqual(set(0, [0, 1, 1], 3), [0, 1], "a duplicate is one row");
	assert.deepEqual(set(0, [0, 3, -1, 1.5, "1", Number.NaN], 3), [0]);
	// No usable entry: the first member, `recommended`, is still known.
	assert.deepEqual(set(0, [5], 3), [0]);
	assert.deepEqual(set(0, [], 3), [0]);
	// ...but never a row the model did not name.
	assert.deepEqual(set(5, [5], 3), []);
	assert.deepEqual(set(0, "0,1", 3), [0]);
});

test("the recommended option's label is bolded, and the mark is a glyph beside it", () => {
	// The operator's report: the recommendation was the word `Recommended` in the
	// same weight as everything around it, so it read as part of the description.
	// Two things now carry it - the label's own weight step, which survives a
	// reader who skims past the badge, and the badge itself, which is a glyph plus
	// the word rather than the word alone.
	const collect = (node, predicate, out = []) => {
		if (node === null || node === undefined || typeof node !== "object")
			return out;
		if (Array.isArray(node)) {
			for (const child of node) collect(child, predicate, out);
			return out;
		}
		if (predicate(node)) out.push(node);
		if (node.props?.children !== undefined)
			collect(node.props.children, predicate, out);
		return out;
	};
	const hasClass = (node, token) =>
		typeof node.props?.className === "string" &&
		node.props.className.split(" ").includes(token);

	const buttons = buttonsOf(render({ recommended: 0 }));
	const bold = collect(buttons[0], (node) => hasClass(node, "font-semibold"));
	assert.equal(bold.length, 1, "exactly the label carries the weight step");
	assert.equal(accessibleText(bold[0]).join(" "), OPTIONS[0].label);
	assert.deepEqual(
		collect(buttons[1], (node) => hasClass(node, "font-semibold")),
		[],
		"an unmarked option's label keeps its normal weight",
	);

	/*
	 * THE BADGE IS ITS OWN ELEMENT, which is the half that makes
	 * `recommended != selected` possible: it is keyed on `marked`, while the
	 * roving selection is the row's focus ground - so arrowing onto another
	 * option moves the cursor and leaves this exactly where it is. A mark that
	 * were the selection's twin would be erased by that keypress, and the user
	 * would be choosing against advice he could no longer see.
	 */
	const badges = collect(
		buttons[0],
		(node) => node.type === AskRecommendedBadge,
	);
	assert.equal(
		badges.length,
		1,
		"the mark is its own element, keyed on the recommendation",
	);
	assert.equal(
		collect(buttons[1], (node) => node.type === AskRecommendedBadge).length,
		0,
		"and an unmarked row carries none",
	);
	// Rendered on its own - the child element is opaque to the tree walk above -
	// the mark is the glyph plus the word, and the glyph is decoration: a screen
	// reader hears "Recommended" once, which is why it is `aria-hidden`.
	const badgeMarkup = renderToStaticMarkup(
		createElement(AskRecommendedBadge, {}),
	);
	assert.match(badgeMarkup, />Recommended</);
	assert.match(badgeMarkup, /aria-hidden="true">▸</);
	// Not a hue: the measured decision is that every chromatic candidate for this
	// mark failed WCAG AA on the light theme, so the accent is not spent here.
	assert.ok(!badgeMarkup.includes("accent"));
});

test("one answer at a time: every option is disabled while one is in flight", () => {
	// The RENDERED half of the property. `busy` is the composer's shared
	// in-flight flag, and `SessionPanel` also holds it after a press until the
	// gate itself moves — so there is no live control for a second press to
	// land on in either window.
	//
	// The RACE — two presses dispatched from one tick — is a different claim,
	// and it is asserted against the shipped handler in "one press is one
	// answer" above. A `disabled` prop cannot express it, which is exactly what
	// the round-1 review caught the previous version of this test asserting.
	const live = buttonsOf(render({ onAnswer: () => {} }));
	assert.deepEqual(
		live.map((b) => Boolean(b.props.disabled)),
		[false, false, false],
		"options are live before an answer is in flight",
	);
	const inFlight = buttonsOf(render({ busy: true, onAnswer: () => {} }));
	assert.deepEqual(
		inFlight.map((b) => Boolean(b.props.disabled)),
		[true, true, true],
		"every option is disabled while an answer is in flight",
	);
});

test("the accessible name is the label, not the numeral", () => {
	const buttons = buttonsOf(render({ recommended: 0 }));
	const first = accessibleText(buttons[0]).join(" ");
	// The ordinal is decoration and must not be read out: "1. Popup is open"
	// names a position the agent cannot use.
	assert.ok(!first.includes("1."), `ordinal leaked into the name: ${first}`);
	assert.ok(first.includes("Popup is open"));
	// The consequence line stays visible — both the phone card and the
	// terminal picker show it, and it is often what distinguishes two options.
	assert.ok(first.includes("I will read the code back to you."));
	// The third option has no description and must still render.
	assert.ok(accessibleText(buttons[2]).join(" ").includes("Something else"));
});

test("a secret ask renders no options at all", () => {
	// `secret: true` arrives with EMPTY options: the answer is a credential
	// typed into the dock's own masked field (`SecretAnswer`), and a clickable
	// list has nothing to offer it. The field itself is the dock's business and
	// is asserted below; what this case pins is that the OPTION band stays out
	// of the credential path entirely.
	assert.equal(render({ options: [] }), null);
});

/*
 * How much SOURCE may sit between the dock and the composer in the pane.
 *
 * It is a guard against an UNRELATED block being swept in between the two, not a
 * measurement of the dock: the dock's half of the contract is the ORDER, which is
 * asserted on its own a line above and which no ceiling can replace.
 *
 * §G3's STOPPED-TURN LINE AND §5's SEQUENTIAL ASK BAR ARE THE TWO SIBLINGS
 * ALLOWED IN BETWEEN, and both are deliberate composer-adjacent bands rather
 * than slack. `chat-content.tsx` places `<StoppedTurn>` below `<QuestionDock>`
 * and `<AskBar>` directly above `<MessageInput>` inside the bottom composer
 * region. Measured on this head: 3372 characters with block comments stripped
 * (2306 from `<QuestionDock` to `<AskBar` + 1066 from `<AskBar` to
 * `<MessageInput`), so this ceiling clears both intentional bands and still
 * fails if an unrelated block lands between the dock and the composer.
 */
const DOCK_TO_COMPOSER_CEILING = 4000;

test("the transcript no longer draws the question: it is docked (§F1)", () => {
	/*
	 * The card used to be the transcript's last item, and a long turn put it
	 * off-screen (U14). It is docked above the composer now, so the SHIPPED
	 * transcript given a pending gate must draw none of it - a second copy there
	 * would be the same question twice, one of them unreachable.
	 */
	const markup = renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(CanonicalTranscript, {
				transcript: EMPTY_TRANSCRIPT,
				gate: gate({ recommended: 0 }),
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				awaitingHydration: false,
				error: null,
			}),
		),
	);
	assert.ok(!markup.includes('aria-label="Answer options"'));
	assert.ok(!markup.includes("Popup is not open"));
	/*
	 * And the pane mounts the dock, at the composer, on the live gate: pinned on
	 * the call site because `chat-content.tsx` is not reachable from this bundle.
	 */
	const pane = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	).replace(/\/\*[\s\S]*?\*\//g, "");
	/*
	 * AND IT IS FED THE ONE DERIVED GATE, not the raw field.
	 *
	 * Pinned as a REFUSAL as well as a match (agent review round 1, F3): the mirror
	 * rule used to be applied at this render and nowhere else, so the dock was
	 * correct while four other readers kept consuming the mirrored ask. `effectiveGate`
	 * is now the single place the rule is applied, and a call site that went back to
	 * reading `pending_gate` directly would reintroduce the divergence - so the
	 * assertion names the value it must take and forbids the field it must not.
	 */
	assert.match(pane, /<QuestionDock[\s\S]{0,400}gate=\{gate\}/);
	assert.ok(
		!/<QuestionDock[\s\S]{0,400}gate=\{canonical/.test(pane),
		"the dock takes the one derived gate, never the raw mirrored field",
	);
	const dockAt = pane.indexOf("<QuestionDock");
	const askBarAt = pane.indexOf("<AskBar", dockAt);
	const composerAt = pane.indexOf("<MessageInput", dockAt);
	assert.ok(
		dockAt > 0 &&
			askBarAt > dockAt &&
			composerAt > askBarAt &&
			composerAt - dockAt < DOCK_TO_COMPOSER_CEILING,
		"the dock renders before AskBar and the composer, staying inside the bottom composer region",
	);
});

test("the docked card renders options as real controls", () => {
	const markup = renderToStaticMarkup(
		createElement(QuestionDock, {
			gate: gate({ recommended: 0, question_index: 0, question_total: 2 }),
			onAnswer: () => {},
		}),
	);
	assert.ok(markup.includes("<fieldset"), "the options are a labelled group");
	assert.ok(markup.includes('aria-label="Answer options"'));
	assert.ok(markup.includes('aria-label="Question from the agent"'));
	assert.ok(markup.includes("Popup is not open"), "every option label paints");
	assert.ok(markup.includes("Recommended"), "the recommended option is marked");
	// §F1: the accent is the card's border, and only there.
	assert.match(markup, /<section[^>]*class="[^"]*border-accent/);
	assert.ok(markup.includes("The agent is asking"));
	assert.ok(!markup.includes("Sending your answer"));
	assert.ok(markup.includes("Question 1 of 2."));
	assert.ok(
		!/<li[^>]*>[^<]*Popup is not open/.test(markup),
		"options must not render as inert list items",
	);
});

test("the hint names only keys that work", () => {
	assert.equal(
		questionDockHint(gate()),
		"Up/Down choose · Enter or 1-3 answers · Esc hides · or type your own answer below",
	);
	assert.equal(
		questionDockHint(gate({ question_index: 1, question_total: 3 })),
		"Question 2 of 3. Up/Down choose · Enter or 1-3 answers · Esc hides · or type your own answer below",
	);
	// A secret ask has no options, and the composer is NOT its answer path any
	// more: the field the card draws is, and the sentence names it. The prefix
	// composes with it like it does with the options sentence below.
	assert.equal(
		questionDockHint(gate({ options: [], secret: true })),
		"Type or paste the secret above · Enter sends · Esc hides",
	);
	assert.equal(
		questionDockHint(
			gate({ options: [], secret: true, question_index: 1, question_total: 3 }),
		),
		"Question 2 of 3. Type or paste the secret above · Enter sends · Esc hides",
	);
	// Held — an UNKNOWABLE outcome keeps the secret field and Send disabled
	// (a retry could send the answer twice), so the sentence must name the one
	// key that still works and never an Enter that cannot send (design round 1,
	// D1; UX round 1, U1; QA round 1, Q-1). The call site passes `held` only
	// for that arm — a DEFINITE refusal releases the field, so it keeps the
	// idle sentence — which is the split `question-dock.tsx`'s `secretReleased`
	// computes and `secret-ask.test.mjs` drives on the shipped component.
	assert.equal(
		questionDockHint(gate({ options: [], secret: true }), true),
		"Held while this answer's fate is unknown — it may have landed, so nothing can send again · Esc in the card hides it",
	);
	assert.equal(
		questionDockHint(
			gate({ options: [], secret: true, question_index: 1, question_total: 3 }),
			true,
		),
		"Question 2 of 3. Held while this answer's fate is unknown — it may have landed, so nothing can send again · Esc in the card hides it",
	);
	assert.equal(
		questionDockHint(gate({ kind: "approval", options: [] })),
		"Press 1 or 2 to answer, click Approve or Deny, type yes or no, or press Escape in the message box to stop the turn.",
	);
	assert.equal(
		questionDockHint(gate({ kind: "approval", options: [] }), false, 3),
		"Press 1 or 2 to answer, use Left/Right to browse approvals, type yes or no, or press Escape in the message box to stop the turn.",
	);
	// Held — a refused answer holds the card's options disabled for its whole
	// life, so the sentence names the composer path instead (main's held copy,
	// carried into this carrier by the fold; agent review round 1, finding 7).
	assert.equal(
		questionDockHint(gate({ kind: "approval", options: [] }), true),
		"Answer from the composer instead: type yes, no, 1, or 2 and send, or press Escape in the message box to stop the turn.",
	);
	// Twelve options: the digits stop at nine, because the tenth has no key.
	const twelve = Array.from({ length: 12 }, (_, i) => ({
		label: `Option ${String(i + 1)}`,
	}));
	assert.match(
		questionDockHint(gate({ options: twelve })),
		/Enter or 1-9 answers/,
	);
});

test("the secret predicate fails closed, in ONE spelling for every consumer", () => {
	/*
	 * `gateIsSecret` is the SINGLE reading of `secret` (agent review round 1,
	 * NIT-1): the dock's field arm, the hint, the composer's closure, the page's
	 * send refusal and `answerGateSecret`'s precondition all import it, so a
	 * contract-violating value cannot be masked on one surface while another
	 * stays open. It reads TRUTHINESS — anything the wire means as "secret" gets
	 * the masked treatment, and that is the fail-closed direction — while only
	 * false/absent read as an ordinary ask. The non-boolean truthy is the case
	 * the three old spellings disagreed about.
	 */
	assert.equal(gateIsSecret({ secret: true }), true);
	assert.equal(gateIsSecret({ secret: 1 }), true);
	assert.equal(gateIsSecret({ secret: "yes" }), true);
	assert.equal(gateIsSecret({ secret: {} }), true);
	assert.equal(gateIsSecret({ secret: false }), false);
	assert.equal(gateIsSecret({}), false);
	assert.equal(gateIsSecret(null), false);
	assert.equal(gateIsSecret(undefined), false);
});

test("the option keys: arrows rove, digits answer, and nothing else is claimed", () => {
	const key = (k, over = {}) => ({
		key: k,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		shiftKey: false,
		...over,
	});
	const intent = (k, focused, count = 3, busy = false, over = {}) =>
		askOptionKeyIntent(key(k, over), focused, count, busy);
	// Down from the fieldset lands on the first row; it wraps at the ends.
	assert.deepEqual(intent("ArrowDown", -1), { kind: "move", index: 0 });
	assert.deepEqual(intent("ArrowDown", 0), { kind: "move", index: 1 });
	assert.deepEqual(intent("ArrowDown", 2), { kind: "move", index: 0 });
	assert.deepEqual(intent("ArrowUp", 0), { kind: "move", index: 2 });
	assert.deepEqual(intent("ArrowUp", 2), { kind: "move", index: 1 });
	// A digit answers that option directly; one past the count is not the card's.
	assert.deepEqual(intent("2", 0), { kind: "answer", index: 1 });
	assert.equal(intent("4", 0), null);
	assert.equal(intent("0", 0), null);
	// Enter is the focused button's own activation, so the card does not claim it
	// (claiming it would answer twice); Escape is the dock's.
	assert.equal(intent("Enter", 1), null);
	assert.equal(intent("Escape", 1), null);
	// Chords belong to the app, and nothing is claimed while an answer is in flight.
	assert.equal(intent("1", 0, 3, false, { metaKey: true }), null);
	assert.equal(intent("ArrowDown", 0, 3, false, { altKey: true }), null);
	assert.equal(intent("ArrowDown", 0, 3, true), null);
	assert.equal(intent("1", 0, 3, true), null);
});

test("an answer in flight says so, and the card holds itself after a press", () => {
	const base = { gate: gate({ recommended: 0 }), onAnswer: () => {} };
	const sending = renderToStaticMarkup(
		createElement(QuestionDock, {
			...base,
			answering: true,
			answer: { sending: true, refused: null },
		}),
	);
	assert.ok(sending.includes("Sending your answer…"));
	assert.ok(!sending.includes("The agent is asking"));

	const held = renderToStaticMarkup(
		createElement(QuestionDock, {
			...base,
			answer: { sending: false, refused: null },
		}),
	);
	assert.ok(held.includes("disabled"), "the card holds its options disabled");
	assert.ok(held.includes("The agent is asking"));
	assert.ok(!held.includes("<output"));

	const refused = renderToStaticMarkup(
		createElement(QuestionDock, {
			...base,
			answer: {
				sending: false,
				refused:
					"Your answer was not sent. The request could not be completed.",
			},
		}),
	);
	assert.ok(refused.includes("<output"));
	assert.ok(refused.includes("Your answer was not sent."));
});

test("a held approval refusal names the composer, not the buttons", () => {
	// (agent review round 1, finding 7; UX round 1, U2/U3.) While a refused or
	// unconfirmed answer holds the APPROVAL card, its options are disabled for
	// the rest of the card's life, so the buttons-first sentence would instruct
	// the two controls that cannot send and name no control that still can. The
	// held card swaps to the composer, which still reaches the gate, and keeps
	// the exit; the idle card keeps the buttons-first sentence. Rendered from the
	// shipped carrier (the dock, re-pointed by the fold onto `601a9d5032` — the
	// transcript no longer draws the gate), through the same approval gate the
	// mount test uses.
	const base = {
		gate: gate({ kind: "approval", options: [] }),
		onAnswer: () => {},
	};
	const refused = renderToStaticMarkup(
		createElement(QuestionDock, {
			...base,
			answer: {
				sending: false,
				refused:
					"Your answer was not sent. The request could not be completed.",
			},
		}),
	);
	assert.ok(
		refused.includes(
			"Answer from the composer instead: type yes, no, 1, or 2 and send, or press Escape in the message box to stop the turn.",
		),
		"a held refusal names the composer path",
	);
	assert.ok(
		!refused.includes("Press 1 or 2 to answer"),
		"and must not instruct the buttons it disabled",
	);
	const idle = renderToStaticMarkup(createElement(QuestionDock, base));
	assert.ok(
		idle.includes(
			"Press 1 or 2 to answer, click Approve or Deny, type yes or no, or press Escape in the message box to stop the turn.",
		),
		"while the card the buttons can still answer keeps the direct-key and button sentence",
	);
});

/* ------------------------------------------------------------------ */
/* The secret ask: the docked masked field and its own answer path     */
/* ------------------------------------------------------------------ */

/** A secret gate, as the wire sends it: EMPTY options, `secret: true`. */
const secretGate = (over = {}) =>
	gate({
		options: [],
		secret: true,
		title: "Paste the GitHub token",
		detail: "",
		...over,
	});

/** Every `<button>`/`<input>` open tag in a rendered markup string. */
const tagsOf = (markup, name) =>
	[...markup.matchAll(new RegExp(`<${name}[^>]*>`, "g"))].map(
		(match) => match[0],
	);

test("the dock draws a masked field for a secret ask, and no options", () => {
	const markup = renderToStaticMarkup(
		createElement(QuestionDock, {
			gate: secretGate(),
			onAnswer: () => {},
			onAnswerSecret: () => {},
		}),
	);
	/*
	 * THE FIELD'S OWN SUPPRESSIONS, one assertion each, and each one is the
	 * phone card's (`mobile/web/src/components/pending-card.tsx`'s secret
	 * variant): a credential must be masked on screen and must not enter the
	 * platform keyboard's learn/suggest machinery.
	 */
	const [input] = tagsOf(markup, "input");
	assert.ok(input, "the field paints");
	assert.ok(input.includes('type="password"'), "masked on screen");
	assert.match(input, /autocomplete="off"/i, "no autocomplete");
	assert.match(input, /autocapitalize="none"/i, "no autocapitalisation");
	assert.match(input, /autocorrect="off"/i, "no autocorrect");
	assert.match(input, /spellcheck="false"/i, "no spellcheck");
	assert.ok(input.includes('placeholder="Paste the secret"'));
	assert.ok(
		input.includes('aria-label="Secret value"'),
		"the field has a name of its own for a screen reader",
	);
	// The reassurance line, ABOVE the field (the phone card's own placement
	// decision: the claim about a credential is read before pasting it).
	assert.ok(
		markup.includes(
			"Hidden as you type — sent to the agent, not shown in the transcript.",
		),
		"the reassurance line paints",
	);
	assert.ok(
		markup.indexOf("Hidden as you type") < markup.indexOf("<input"),
		"and it is read before the field",
	);
	// No option band: there is nothing to offer.
	assert.ok(!markup.includes('aria-label="Answer options"'));
	// The submit control: the form's own button, disabled while empty.
	const [submit] = tagsOf(markup, "button").filter((tag) =>
		tag.includes('type="submit"'),
	);
	assert.ok(submit, "the Send control paints as the form's submit button");
	assert.ok(
		submit.includes("disabled"),
		"and is disabled while the field is empty",
	);
	// A surface that cannot answer gets a DISABLED field rather than a live one
	// nothing can hand over.
	const readOnly = renderToStaticMarkup(
		createElement(QuestionDock, {
			gate: secretGate(),
			onAnswer: () => {},
		}),
	);
	const [readOnlyInput] = tagsOf(readOnly, "input");
	assert.ok(readOnlyInput.includes("disabled"), "no handler, no input");
	// And an ordinary ask draws no password field anywhere near the band.
	const ordinary = renderToStaticMarkup(
		createElement(QuestionDock, {
			gate: gate(),
			onAnswer: () => {},
			onAnswerSecret: () => {},
		}),
	);
	assert.ok(!ordinary.includes('type="password"'));
});

test("the field's state is keyed per question, so the next one starts fresh", () => {
	const a = questionKeyOf(secretGate({ question_index: 0 }));
	const b = questionKeyOf(secretGate({ question_index: 1 }));
	assert.equal(
		a,
		questionKeyOf(secretGate({ question_index: 0 })),
		"the same question keys the same",
	);
	assert.notEqual(
		a,
		b,
		"the next question of the same request is a DIFFERENT key, and React remounts a keyed child — which is what empties the typed value",
	);
	/*
	 * And the dock actually keys the field on it: the mechanism, pinned at the
	 * render site, because the remount above is React's contract rather than
	 * anything this file can observe in static markup. The jsdom rig
	 * (`scripts/secret-ask.test.mjs`) drives the remount itself.
	 */
	const dock = readFileSync(
		"src/renderer/src/features/chat/components/trace/question-dock.tsx",
		"utf8",
	).replace(/\/\*[\s\S]*?\*\//g, "");
	assert.match(dock, /const key = questionKeyOf\(gate\);/);
	assert.match(dock, /<SecretAnswer[\s\S]{0,300}?key=\{key\}/);
});

/** Run one secret submit through the shipped answer path with a recorder. */
const submitSecret = async ({
	value,
	over = {},
	send,
	lock = createSendLock(),
	sessionId = SESSION,
	epoch = EPOCH,
}) => {
	const sent = [];
	const outcome = await answerGateSecret(
		{
			gate: secretGate(over),
			sessionId,
			epoch,
			value,
			lock,
		},
		send ?? (async (request) => void sent.push(request)),
	);
	return { outcome, sent };
};

test("a submitted secret answers with the typed value, trimmed, on its own question", async () => {
	const { outcome, sent } = await submitSecret({
		value: "  ghp_example_not_a_real_token  ",
		over: { question_index: 2, question_total: 3 },
	});
	assert.equal(outcome.status, "sent");
	assert.equal(sent.length, 1);
	/*
	 * The REAL schema and the REAL mapper, on the body this path built — the
	 * same pair the option press is held to, because both answer one wire op.
	 */
	const parsed = desktopRequestSchema.parse(sent[0]);
	const wire = desktopEndpoint(parsed);
	assert.equal(wire.path, `/v1/desktop/sessions/${SESSION}/answers`);
	assert.equal(wire.method, "POST");
	assert.equal(
		wire.body.value,
		"ghp_example_not_a_real_token",
		"the value reaches the wire trimmed — the whole rule both parity surfaces apply",
	);
	assert.equal(
		wire.body.question_index,
		2,
		"the question's own index, from the gate rather than a default",
	);
	assert.equal(
		sent[0].requestId,
		"11111111-1111-4111-8111-111111111111",
		"the gate's request id, so the owner can route it",
	);
	assert.ok(
		!("approved" in sent[0]),
		"an ask answer carries no approval flag, and no surprise keys survived the schema",
	);
	// The outcome carries nothing back into the UI: no echo, and no value.
	assert.deepEqual(Object.keys(outcome), ["status"]);
});

test("a secret answer that is empty, unaddressed, or aimed at another gate is never sent", async () => {
	const lock = createSendLock();
	for (const scenario of [
		{ name: "empty", value: "", over: {} },
		{ name: "whitespace only", value: "   ", over: {} },
		{
			name: "a non-secret ask",
			value: "x",
			over: { secret: false, options: OPTIONS },
		},
		{
			name: "an approval",
			value: "x",
			over: { kind: "approval", secret: false },
		},
		{ name: "no session", value: "x", over: {}, sessionId: null },
		{ name: "no epoch", value: "x", over: {}, epoch: null },
	]) {
		const { outcome, sent } = await submitSecret(scenario);
		assert.equal(outcome.status, "refused", scenario.name);
		assert.deepEqual(sent, [], `${scenario.name}: nothing on the wire`);
		assert.equal(lock.held, false, `${scenario.name}: the lock is not held`);
	}
	// A lock already held by an in-flight answer refuses the next submit without
	// sending; nothing here may be a second request for one question.
	lock.tryAcquire();
	const held = await submitSecret({ value: "held", lock });
	assert.equal(held.outcome.status, "refused");
	assert.deepEqual(held.sent, []);
	lock.release();
});

test("one secret answer in flight is one answer on the wire, and the lock lets go", async () => {
	const lock = createSendLock();
	const sent = [];
	const send = async (request) => void sent.push(request);
	const [first, second] = await Promise.all([
		submitSecret({ value: "first-token", send, lock }),
		submitSecret({ value: "second-token", send, lock }),
	]);
	assert.deepEqual(
		[first.outcome.status, second.outcome.status],
		["sent", "refused"],
	);
	assert.equal(
		sent.length,
		1,
		"one answer in flight is one answer on the wire",
	);
	assert.equal(sent[0].value, "first-token");
	assert.equal(lock.held, false, "the loser leaves the lock free");
	const third = await submitSecret({ value: "third-token", send, lock });
	assert.equal(third.outcome.status, "sent");
	assert.equal(sent.length, 2);
});

test("the pane refuses a typed send while a secret question waits, before any answer arm", () => {
	/*
	 * THE COMPOSER'S REFUSAL AT THE PAGE'S DOOR. The composer's own closure
	 * (readOnly, the placeholder, the JS guard) still leaves doors that reach
	 * `send`: a suggestion chip, the stopped-turn Retry, a programmatic caller.
	 * This refusal is what stops any of them posting their text as a
	 * credential's answer, and it must sit BEFORE the approval/ask arms below it
	 * — after them, the ask arm would answer the gate with whatever the door
	 * carried. The READ is `gateIsSecret` — the one predicate every consumer of
	 * the secret bit shares (agent review round 1, NIT-1), so this door cannot
	 * disagree with the composer's closure or the dock's field arm.
	 */
	const pane = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	).replace(/\/\*[\s\S]*?\*\//g, "");
	const from = pane.indexOf("const send = async (");
	assert.ok(from > -1, "the page's send door is still one function");
	const body = pane.slice(from);
	const refusal = body.indexOf("if (gateIsSecret(gate))");
	const approval = body.indexOf('if (gate.kind === "approval")');
	const ask = body.indexOf("await answerGate", approval);
	assert.ok(refusal > -1, "the secret refusal exists");
	assert.ok(
		refusal < approval && approval < ask,
		"and it comes before both answer arms",
	);
	assert.match(
		body.slice(refusal, refusal + 400),
		/throw new UserFacingError\(\s*secretAnswerDockedMessage\(\),\s*ANSWER_NOT_SENT_CODE,\s*\)/,
		"the refusal is the authored sentence with the not-sent code, so the alert offers no press that cannot work",
	);
});
