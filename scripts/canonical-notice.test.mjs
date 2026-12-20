import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/*
 * The transcript reads its cross-session visibility through react-query
 * (`useCrossSessionHidden`), so even a server render needs a client in scope.
 * Nothing is seeded: in SSR the hooks resolve to their loading state, whose
 * fail-closed answer is "show everything" - the same answer an old backend
 * gets.
 */
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});

// This is a separate file from the transport tests: bundling the transcript
// is asynchronous and must finish before any tests or HTTP teardown can run.
const bundle = await build({
	stdin: {
		contents: `export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
 export { EMPTY_TRANSCRIPT, applyEvent, applyHistoryPage, applyLiveSeed, dropLiveRecords, markLiveRecordsTruncated } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
 export { copyTextForRecord } from "./src/renderer/src/features/chat/canonical/transcript-copy";
 export { MemoryRouter } from "react-router-dom";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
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
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
		/* One copy with the provider below; the hook inside the bundle must find
		 * the client the renders provide. */
		"@tanstack/react-query",
	],
});
const bundlePath = new URL("./_canonical-notice.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let CanonicalTranscript;
let EMPTY_TRANSCRIPT;
let applyEvent;
let applyHistoryPage;
let applyLiveSeed;
let dropLiveRecords;
let markLiveRecordsTruncated;
let copyTextForRecord;
let MemoryRouter;
try {
	({
		CanonicalTranscript,
		EMPTY_TRANSCRIPT,
		applyEvent,
		applyHistoryPage,
		applyLiveSeed,
		dropLiveRecords,
		markLiveRecordsTruncated,
		copyTextForRecord,
		MemoryRouter,
	} = await import(bundlePath.href));
} finally {
	await unlink(bundlePath);
}

// Render through NoticeRow, not TraceLine alone: the regression was the caller
// omitting verbOverride, which changed the label, glyph AND narration length.
// In particular a detail-less row has no disclosure to recover a clipped error.
for (const [name, headline, detail, expectedCalmLabel] of [
	...["failed", "completed"].flatMap((outcome) =>
		[null, "The full supporting job output."].map((detail) => [
			`${outcome}, ${detail ? "with detail" : "without detail"}`,
			`background job 'long-verification-job' ${outcome}: ${"Complete diagnostic context must remain readable. ".repeat(3)}END OF RESULT`,
			detail,
			`long-verification-job · ${outcome}`,
		]),
	),
	[
		"ordinary job",
		"The independent reviewer finished inspecting every requested verification report and found no remaining blockers.",
		null,
		"Job result",
	],
]) {
	/*
 * THE EPISODE-ORIGIN BOUNDARY, RENDERED — the rule an internal episode may
 * collapse only on settled work.
 *
 * WHY THESE EXIST. The internal-episode eligibility classified an origin row
 * and then condensed it wherever it sat. That is right when a run's work has
 * already settled (the episode is a continuation of it) or when the episode is
 * a genuine run of exchanges (>=2 receipts). It is wrong when the episode IS
 * the run's opening content with a single receipt: there is nothing to
 * continue and nothing to batch, so collapsing it hides the reader's only
 * content - a failed background job's verdict, a peer's request, a wake's
 * prompt.
 *
 * QA round 1 measured exactly these shapes absorbing (Q1: `[job_result, tool]`
; Q2: a lone peer, wake or `subagent:` notice) while base painted them. The rule
 * below is what the production code now enforces; each row pins one arm.
 *
 * WHAT THE ASSERTIONS CHECK. A row that PAINTS states its own headline/body in
 * the rendered text. A row that is absorbed into an internal episode does not:
 * the episode's bar label (e.g. "Job result", "Peer message", "Wake") replaces
 * it. So `assert.ok(text.includes(SENTINEL))` is the paint/absorb discriminator,
 * and the sentinel is unique per case so no other row can satisfy it.
 */
	/* A fixed clock, so a rendered row's stamp never decides a test's fate. */
	const TS = 1_760_000_000_000;

	const noticeRows = {
		user: (id, text) => ({
			kind: "user",
			id,
			ts: TS,
			text,
			images: [],
			optimistic: false,
		}),
		tool: (id, extra = {}) => ({
			kind: "tool",
			id,
			ts: TS,
			toolCallId: id,
			toolName: "bash",
			intent: null,
			args: {},
			phase: "done",
			argumentBytes: 0,
			notRunReason: null,
			neverSent: false,
			isError: false,
			stopped: false,
			startedAt: TS,
			endedAt: TS + 1_000,
			durationS: 1,
			outputBytes: null,
			images: [],
			...extra,
		}),
		answer: (id, extra = {}) => ({
			kind: "assistant",
			id,
			ts: TS,
			text: "Settled answer body.",
			streaming: false,
			complete: true,
			stopReason: "stop",
			images: [],
			...extra,
		}),
		peer: (id, body, extra = {}) => ({
			kind: "peer",
			id,
			ts: TS,
			body,
			sender: {
				conversationName: "Other",
				sessionId: "sess-other",
				jobId: "",
				label: "Other",
				direction: "to_parent",
			},
			expectsReply: true,
			steer: false,
			...extra,
		}),
		wake: (id, text) => ({ kind: "wake", id, ts: TS, text }),
		jobResult: (id, headline, level = "info") => ({
			kind: "custom",
			id,
			ts: TS,
			customType: "job_result",
			level,
			category: null,
			provider: null,
			headline,
			text: headline,
			attribution: "system",
			detail: null,
		}),
		subagentNotice: (id, text) => ({
			kind: "notice",
			id,
			ts: TS,
			level: "info",
			complete: false,
			text,
		}),
	};

	/* Render `records` through the real transcript and return markup + text. */
	const renderTranscriptOf = (records) => {
		const markup = renderToStaticMarkup(
			h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, {
					transcript: { ...EMPTY_TRANSCRIPT, records },
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: { current: null },
					isSmallView: false,
					status: "live",
					failure: null,
					hydrated: true,
					onReconnect: () => {},
				}),
			),
		);
		const text = markup.replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'");
		return { markup, text };
	};
	const visibleTextOf = (records) => renderTranscriptOf(records).text;

	for (const [name, records, expectedLabel, hiddenSnippet] of [
		/*
		 * ARM A - an episode that OPENS the run's content with ONE receipt stays
		 * standalone (not folded into `[data-turn-summary]`). Peer, wake, and
		 * non-error `job_result` rows use calm standalone `<CalmReceiptDisclosure>`
		 * (localized dimmed label, no body snippet while collapsed); subagent
		 * notices keep their inline text.
		 */
		[
			"a lone peer receipt renders as a calm standalone disclosure, not a group bar",
			[noticeRows.peer("lone-peer", "UNIQUE-PEER-REQUEST-BODY")],
			"Message from Other",
			"UNIQUE-PEER-REQUEST-BODY",
		],
		[
			"a lone wake renders as a calm standalone disclosure, not a group bar",
			[noticeRows.wake("lone-wake", "Wake: UNIQUE-WAKE-PROMPT-BODY")],
			"Wake",
			"UNIQUE-WAKE-PROMPT-BODY",
		],
		[
			"a lone subagent notice paints its verdict, not the bar label",
			[
				noticeRows.subagentNotice(
					"subagent:abc",
					"Subagent reviewer finished: UNIQUE-SUBAGENT-VERDICT-BODY",
				),
			],
			"UNIQUE-SUBAGENT-VERDICT-BODY",
			null,
		],
		/*
		 * Q1 - the shape with a SIBLING but still no settled work before it.
		 * Opening `job_result` rows show the name and verdict in a standalone
		 * disclosure instead of absorbing into a turn-summary bar.
		 */
		[
			"a failed job result beside a tool, opening the run, stays standalone calm",
			[
				noticeRows.jobResult(
					"no-answer-job",
					"background job 'x' failed: UNIQUE-FAIL-HEADLINE",
				),
				noticeRows.tool("no-answer-job-tool"),
			],
			"x · failed",
			"UNIQUE-FAIL-HEADLINE",
		],
		[
			"a completed job result beside a tool, opening the run, stays standalone calm",
			[
				noticeRows.jobResult(
					"no-answer-job-ok",
					"background job 'x' completed: UNIQUE-JOB-HEADLINE",
				),
				noticeRows.tool("no-answer-job-tool-2"),
			],
			"x · completed",
			"UNIQUE-JOB-HEADLINE",
		],
		/*
		 * ARM B - the other side of the rule, so a future change cannot quietly
		 * widen the exemption. Base ALREADY folded this shape (a settled answer
		 * precedes the receipt), so it stays condensed: the episode is a
		 * continuation of work that has finished.
		 */
	]) {
		test(`internal episode paints its opening content: ${name}`, () => {
			const { markup, text } = renderTranscriptOf(records);
			assert.ok(
				text.includes(expectedLabel),
				`${expectedLabel} must paint; got: ${text.slice(0, 200)}`,
			);
			const firstId = records[0].id;
			assert.equal(
				markup.includes(`data-turn-summary=""`) &&
					markup.includes(`data-record-id="${firstId}"`) &&
					!markup.includes(`data-record-id="${firstId}" data-record-kind=`),
				false,
				"opening lone receipt must stay a standalone row, not be absorbed into a TurnSummary group bar",
			);
			if (hiddenSnippet) {
				assert.ok(
					markup.includes("data-calm-receipt"),
					"standalone peer/job_result receipt uses CalmReceiptDisclosure",
				);
				assert.ok(
					!text.includes(hiddenSnippet),
					`collapsed calm receipt omits body snippet (${hiddenSnippet})`,
				);
			}
		});
	}

	/*
	 * The rule's SECOND arm, rendered: once settled work precedes the receipt, the
	 * same job_result row condenses again (base folded `[user, tool, answer, job,
	 * tool]`). This is the guard against a fix that simply exempts the customType
	 * and stops the feature working where it belongs.
	 */
	test("an internal episode after settled work still condenses", () => {
		const records = [
			noticeRows.user("settled-user", "hi"),
			noticeRows.tool("settled-tool-1"),
			noticeRows.answer("settled-answer"),
			noticeRows.jobResult(
				"settled-job",
				"background job 'y' completed: SETTLED-JOB-HEADLINE",
			),
			noticeRows.tool("settled-tool-2"),
		];
		const text = visibleTextOf(records);
		assert.ok(
			!text.includes("SETTLED-JOB-HEADLINE"),
			"the post-answer job result stays condensed (the feature's whole point)",
		);
		assert.ok(
			text.includes("Settled answer body."),
			"the settled answer that authorises the condensing is still painted",
		);
	});

	test(`standalone non-error job result renders calm disclosure without technical ledger chrome: ${name}`, () => {
		const { markup, text } = renderTranscriptOf([
			{
				kind: "custom",
				id: "job-regression",
				ts: 1_760_000_000_000,
				customType: "job_result",
				level: "info",
				category: null,
				provider: null,
				headline,
				text: [headline, detail].filter(Boolean).join("\n"),
				attribution: "system",
				detail,
			},
		]);
		assert.ok(
			markup.includes("data-calm-receipt"),
			"standalone non-music, non-error job_result renders CalmReceiptDisclosure",
		);
		assert.ok(
			text.includes(expectedCalmLabel),
			`expected calm label "${expectedCalmLabel}", got: ${text}`,
		);
		assert.ok(!text.includes("job result:"));
		assert.ok(!text.includes("Worked on the request"));
		assert.ok(!markup.includes("lucide-message-square-text"));
		assert.ok(!markup.includes("lucide-code-xml"));
		assert.equal(
			markup.includes('aria-expanded="false"'),
			true,
			"standalone job_result with headline/detail opens directly on one click",
		);
	});
}

/*
 * THE PROVIDER-FAILURE AFFORDANCE, RENDERED — the half the matcher's own suite
 * cannot see: that `NoticeRow` calls `providerErrorGuidance` at all, and that
 * what it renders is a real link to the settings surface.
 *
 * WHAT THIS DEFENDS. The decision suite
 * (`scripts/provider-error-guidance.test.mjs`) pins the classification; a
 * component that never called it would leave every one of those cases green.
 * The pair here is therefore the call site: the row draws the action, and the
 * route it points at is the two-literal deep link the settings page resolves
 * (`scripts/settings-section-routes.test.mjs` binds the section id).
 *
 * `MemoryRouter` is required because the action is a router `Link`; a link
 * outside a router is not a test-lightness question, it throws.
 */

function renderRecord(record) {
	return renderTranscript({ ...EMPTY_TRANSCRIPT, records: [record] });
}

/** Render the real transcript, including its default closed tool groups. */
function renderTranscript(transcript, waiting = false) {
	return renderToStaticMarkup(
		h(
			MemoryRouter,
			{},
			h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, {
					transcript,
					gate: null,
					waiting,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: { current: null },
					isSmallView: false,
					status: "live",
					failure: null,
					hydrated: true,
					onReconnect: () => {},
				}),
			),
		),
	);
}

const pendingTool = {
	type: "tool_execution_start",
	tool_call_id: "call_outlook",
	tool_name: "plugins",
	args: { op: "connect", id: "microsoft-365" },
	started_at_epoch: 1_760_000_000,
};
const browserInstruction = {
	type: "notice",
	kind: "info",
	attention: "user_action",
	tool_call_id: pendingTool.tool_call_id,
	text: "Outlook: Finish sign-in in your browser. To cancel, select Stop here.",
	code: "tui.notices.plugin_oauth_waiting_desktop",
	params: { provider: "Outlook" },
};
const waitForBrowser = () =>
	applyEvent(
		applyEvent(EMPTY_TRANSCRIPT, { type: "agent_start", generation: 1 }),
		pendingTool,
	);

const showsInstructions = (state) =>
	renderTranscript(state, true).includes(browserInstruction.text);

test("the linked user-action notice renders beside the still-closed tool group", () => {
	const ordinary = { type: "notice", kind: "info", text: "Ordinary tool log." };
	const running = applyEvent(waitForBrowser(), ordinary);
	const pending = applyEvent(running, browserInstruction);
	const { document } = new JSDOM(renderTranscript(pending, true)).window;
	assert.ok(
		document.querySelector(
			'[data-turn-summary][aria-expanded="false"], [data-turn-summary] [aria-expanded="false"]',
		),
	);
	assert.ok(document.body.textContent.includes(browserInstruction.text));
	assert.ok(!document.body.textContent.includes(ordinary.text));
	assert.deepEqual(pending.records.find((row) => row.userAction)?.userAction, {
		tool_call_id: pendingTool.tool_call_id,
		code: browserInstruction.code,
		params: browserInstruction.params,
	});
	assert.equal(
		applyEvent(pending, browserInstruction),
		pending,
		"duplicate receipt is idempotent",
	);
	assert.equal(
		applyEvent(running, {
			...browserInstruction,
			tool_call_id: "another_tool",
		}),
		running,
	);
});

test("completion and abort retire the instruction without reviving it on replay", () => {
	const pending = applyEvent(waitForBrowser(), browserInstruction);
	for (const event of [
		{ ...pendingTool, type: "tool_execution_end" },
		{ type: "agent_end", generation: 1, aborted: true },
		{ type: "agent_start", generation: 2 },
	]) {
		const settled = applyEvent(pending, event);
		assert.equal(showsInstructions(settled), false, event.type);
		assert.equal(applyEvent(settled, browserInstruction), settled, event.type);
	}
});

test("only an authoritative in-flight seed can restore an instruction", () => {
	const live = {
		generation: 1,
		streaming: true,
		live_events: [pendingTool, browserInstruction],
	};
	const pending = applyLiveSeed(EMPTY_TRANSCRIPT, live);
	assert.equal(showsInstructions(pending), true);
	assert.equal(
		showsInstructions(dropLiveRecords(pending)),
		false,
		"paint cache cannot claim a tool is still waiting",
	);
	assert.equal(
		showsInstructions(markLiveRecordsTruncated(pending)),
		false,
		"missing receipts invalidate the live claim",
	);
	assert.equal(
		showsInstructions(applyLiveSeed(pending, { ...live, streaming: false })),
		false,
	);
	assert.equal(
		showsInstructions(
			applyLiveSeed(pending, { ...live, live_events: [browserInstruction] }),
		),
		false,
	);
	assert.equal(
		showsInstructions(
			applyLiveSeed(pending, { ...live, generation: 0, live_events: [] }),
		),
		true,
	);
	const reconciled = applyHistoryPage(
		pending,
		{
			entries: [
				{
					id: "durable-tool-result",
					type: "message",
					ts: 1_760_000_001,
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: pendingTool.tool_call_id,
						tool_name: "plugins",
						content: "Finished",
					},
				},
			],
			has_more: false,
		},
		{ keepPaging: true },
	);
	assert.equal(showsInstructions(reconciled), false);
});

/** A session incident, as the reducer builds one. */
const incident = (overrides) => ({
	kind: "custom",
	id: "incident-provider-failure",
	ts: 1_760_000_000_000,
	customType: "session_incident",
	level: "error",
	category: null,
	provider: null,
	headline:
		"402: insufficient credits. Add credits to keep using Radient models.",
	text: "402: insufficient credits. Add credits to keep using Radient models.",
	attribution: "system",
	detail: null,
	...overrides,
});

test("a Radient billing incident carries the action, pointed at the account section", () => {
	const markup = renderRecord(
		incident({ category: "billing", provider: "radient/sonar-pro" }),
	);
	assert.ok(
		markup.includes("Open Radient account"),
		"the incident's remedy must be on the row, and named for where it lands",
	);
	assert.ok(
		markup.includes('href="/settings?section=radient"'),
		"the billing class must open the account section, where the balance and billing entry live (UX round 1, U3)",
	);
});

test("a refused credential asks the reader to sign in again", () => {
	const markup = renderRecord(
		incident({
			category: "auth",
			provider: "radient/auto",
			headline: "Radient refused the credential this machine holds.",
			text: "Radient refused the credential this machine holds.",
		}),
	);
	assert.ok(markup.includes("Sign in to Radient"));
	assert.ok(
		markup.includes('href="/settings?section=providers&amp;provider=radient"'),
	);
});

test("a non-Radient auth failure names the surface, not an account", () => {
	const markup = renderRecord(
		incident({
			category: "auth",
			provider: "anthropic/claude-opus-5",
			headline: "All OAuth credentials for provider 'anthropic' were refused.",
			text: "All OAuth credentials for provider 'anthropic' were refused.",
		}),
	);
	assert.ok(markup.includes("Open provider settings"));
	assert.ok(
		!markup.includes("Sign in to Radient"),
		"only a Radient failure may name Radient's sign-in",
	);
	assert.ok(markup.includes('href="/settings?section=providers"'));
});

test("a known category outside the set earns no affordance, whatever its payload quotes", () => {
	const markup = renderRecord(
		incident({
			category: "network",
			provider: null,
			headline: "connection reset while relaying: insufficient credits",
			text: "connection reset while relaying: insufficient credits",
		}),
	);
	assert.ok(
		!markup.includes("Open provider settings"),
		"the classifier's own answer must beat the prose it quotes",
	);
});

test("a notice with no classification falls back to the text families", () => {
	const markup = renderRecord({
		kind: "notice",
		id: "notice-quota",
		ts: 1_760_000_000_000,
		text: "The provider refused: insufficient credits. Top up the account or switch provider.",
		level: "error",
	});
	assert.ok(markup.includes("Open provider settings"));
	assert.ok(markup.includes('href="/settings?section=providers"'));
});

/*
 * A RADIENT 402 IS NEVER A RATE LIMIT, rendered through the shipped row.
 *
 * The runtime files the relayed refusal under `rate-limit`; the row used to say
 * "rate-limit: rate limit or quota exceeded (HTTP 402)" and offer a provider
 * settings button. The guidance beneath it is a client component reading the
 * account (`scripts/radient-credits-guidance.test.mjs` drives that half); here
 * the row's own words and which rows mount it are pinned.
 */
const RADIENT_402 = {
	category: "rate-limit",
	provider: "radient/auto",
	headline: "rate limit or quota exceeded (HTTP 402): insufficient credits",
	text: "[session incident (radient/auto)] rate-limit: rate limit or quota exceeded (HTTP 402): insufficient credits",
};

test("a Radient 402 filed as a rate limit reads as out of credits", () => {
	const markup = renderRecord(incident(RADIENT_402));
	const text = markup.replace(/<[^>]*>/g, "");
	assert.ok(text.includes("Error"), text);
	assert.ok(!text.includes("billing:"), text);
	assert.ok(
		text.includes("Out of credits (HTTP 402): insufficient credits"),
		text,
	);
	assert.ok(!/rate-limit/i.test(text), text);
	assert.ok(!/rate limit or quota/i.test(text), text);
	assert.ok(
		markup.includes('href="/settings?section=radient"'),
		"the account section stays one press away beside the console actions",
	);
	assert.ok(
		!markup.includes("Open provider settings"),
		"a balance failure is not repaired in the providers grid",
	);
	const withMetadata = renderRecord(
		incident({
			...RADIENT_402,
			providerLimit: {
				version: 1,
				provider: "radient",
				model_id: "auto",
				brand: "Radient",
				state: "depleted",
				kind: "radient",
				resets_at_ms: null,
				observed_at_ms: 1_760_000_000_000,
				evidence_at_ms: 1_760_000_000_000,
				source: "incident",
			},
		}),
	);
	assert.equal(
		withMetadata.replace(/<[^>]*>/g, ""),
		text,
		"matching Radient metadata leaves the established wording untouched",
	);
	assert.ok(withMetadata.includes('href="/settings?section=radient"'));
	assert.ok(!withMetadata.includes("You've run out of credits"));
});

test("a transient rate limit explains throttling without claiming account exhaustion", () => {
	const markup = renderRecord(
		incident({
			category: "rate-limit",
			provider: "anthropic/claude-opus-5",
			headline: "rate limit or quota exceeded (HTTP 429)",
			text: "[session incident (anthropic/claude-opus-5)] rate-limit: rate limit or quota exceeded (HTTP 429)",
		}),
	);
	const text = markup.replace(/<[^>]*>/g, "");
	assert.ok(
		text.includes("Too many requests right now. Try again later."),
		text,
	);
	assert.ok(!text.includes("provider limit reached"), text);
	assert.ok(!text.includes("usage limit"), text);
	assert.ok(!text.includes("rate-limit:"), text);
	assert.ok(!text.includes("HTTP 429"), text);
	assert.ok(text.includes("anthropic/claude-opus-5"), text);
	assert.ok(markup.includes('aria-expanded="false"'));
	assert.ok(
		!text.includes("Ask agent about failover"),
		"no writable composer in this reader",
	);
	assert.ok(text.includes("Open provider settings"));
	assert.ok(!text.includes("Out of credits"));
	assert.ok(!text.includes("Top up"));
});

// Exercise the durable custom job_result envelope, the reducer, NoticeRow and
// the real monetary helper together. Isolated MusicResult props missed both
// the unbound attachment scope and the versioned receipt mismatch.
test("canonical music job_result preserves each track's monetary provenance", () => {
	const costs = [
		{ v: 1, amount_usd: 0.0075, basis: "billed" },
		{ v: 1, amount_usd: 0, basis: "billed" },
		{ v: 1, amount_usd: 0.01, basis: "estimated" },
		{ v: 1, basis: "billed" },
		{ v: 1, amount_usd: 0.1, basis: "unknown" },
	];
	const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "music-settled",
				ts: 1760000000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "job_result",
					details: {
						text: "Music settled",
						material: "music",
						attribution: "Fixture attribution",
						tracks: costs.map((cost, index) => ({
							id: `track-${index}`,
							title: `Variant ${index}`,
							variant_index: index,
							cost,
							...(index === 3 ? { error_type: "failed" } : {}),
						})),
						artifacts: [0, 1].map((index) => ({
							digest: "a".repeat(32),
							track_id: `track-${index}`,
							artifact_id: `artifact-${index}`,
							role: "full_mix",
							name: `variant-${index}.mp3`,
						})),
					},
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	assert.equal(transcript.records[0].music.tracks.length, 5);
	assert.notEqual(
		transcript.records[0].music.tracks[0].images[0].id,
		transcript.records[0].music.tracks[1].images[0].id,
	);
	const markup = renderToStaticMarkup(
		h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				transcript,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				hydrated: true,
				onReconnect: () => {},
				attachmentScope: { sessionId: "synthetic-music", childId: null },
			}),
		),
	);
	assert.match(markup, /data-music-result/);
	assert.match(markup, /Cost \$0\.0075 \(billed\)/);
	assert.match(markup, /Cost \$0 \(billed\)/);
	assert.match(markup, /Cost \$0\.01 \(estimated\)/);
	assert.equal((markup.match(/Cost \$/g) ?? []).length, 3);
	assert.match(markup, /data-music-track="track-3"/);
	assert.match(markup, /Fixture attribution/);
});

test("R-MAJOR-1: applyHistoryPage multi-line (3+ lines) and >160-char standalone job_result rows expand without duplicating the opening line", async () => {
	const dom = new JSDOM("<!doctype html><html><body></body></html>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const pendingRafs = new Set();
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLInputElement: window.HTMLInputElement,
		Element: window.Element,
		Node: window.Node,
		NodeFilter: window.NodeFilter,
		MutationObserver: window.MutationObserver,
		SVGElement: window.SVGElement,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		localStorage: window.localStorage,
		navigator: window.navigator,
		getComputedStyle: window.getComputedStyle.bind(window),
		requestAnimationFrame: (cb) => {
			const id = setTimeout(() => {
				pendingRafs.delete(id);
				cb(Date.now());
			}, 0);
			pendingRafs.add(id);
			return id;
		},
		cancelAnimationFrame: (id) => {
			pendingRafs.delete(id);
			clearTimeout(id);
		},
		IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IntersectionObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		},
		matchMedia: (query) => ({
			matches: false,
			media: query,
			onchange: null,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
			dispatchEvent: () => false,
		}),
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	window.matchMedia ??= shims.matchMedia;
	window.Element.prototype.scrollIntoView = () => {};

	const { createRoot } = await import("react-dom/client");
	const multiLineText = [
		"background job 'multi-check' completed:",
		"First finding line stays unique.",
		"Second detail line confirms full body.",
		"Third summary line ends cleanly.",
	].join("\n");
	const longSingleLineText = `background job 'long-check' completed: ${"Detailed diagnostic token ".repeat(8)}FINAL-MARKER`;

	try {
		for (const [label, id, rawText, expectedTrigger, uniqueNeedle] of [
			[
				"3+ line relayRow job_result",
				"job-multiline",
				multiLineText,
				"multi-check · completed",
				"background job 'multi-check' completed:",
			],
			[
				">160-char relayRow job_result",
				"job-longline",
				longSingleLineText,
				"long-check · completed",
				"background job 'long-check' completed:",
			],
		]) {
			const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id,
						ts: 1_760_000_000,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "job_result",
							attribution: "user",
							details: { job_id: id, text: rawText },
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			});
			// Confirm relayRow populated detail === text (the exact condition R-MAJOR-1 guards).
			assert.equal(transcript.records[0].detail, rawText, label);
			const container = window.document.createElement("div");
			window.document.body.appendChild(container);
			const root = createRoot(container);
			await act(async () => {
				root.render(
					h(
						QueryClientProvider,
						{ client: queryClient },
						h(CanonicalTranscript, {
							transcript,
							gate: null,
							waiting: false,
							loadingOlder: false,
							onLoadOlder: async () => true,
							containerRef: { current: null },
							isSmallView: false,
							status: "live",
							failure: null,
							hydrated: true,
							onReconnect: () => {},
						}),
					),
				);
			});
			const row = container.querySelector(`[data-record-id="${id}"]`);
			const button = row?.querySelector(
				"[data-calm-receipt] button[aria-expanded]",
			);
			assert.equal(button?.textContent?.trim(), expectedTrigger, label);
			await act(async () => {
				button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			});
			const paragraphs = [...row.querySelectorAll("[data-calm-receipt] p")];
			assert.equal(
				paragraphs.length,
				1,
				`${label}: expanded panel renders full detail once without stacking a duplicate headline`,
			);
			const bodyText = paragraphs[0].textContent ?? "";
			assert.equal(bodyText, rawText, `${label}: full unclipped text renders`);
			assert.equal(
				bodyText.split(uniqueNeedle).length - 1,
				1,
				`${label}: opening line appears exactly once`,
			);
			assert.ok(
				paragraphs[0].querySelector('bdi[dir="auto"]'),
				`${label}: expanded body isolates prose direction with <bdi dir="auto">`,
			);
			await act(async () => {
				root.unmount();
			});
			container.remove();
		}
	} finally {
		for (const id of pendingRafs) clearTimeout(id);
		pendingRafs.clear();
		dom.window.close();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	}
});

test("timed-out ask renders bordered AskCard with questions and timed-out indicator (no side-line)", () => {
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "ask-timeout-a-85c1",
				ts: 1_760_000_000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "ask_timeout",
					details: {
						ask_id: "a-85c1",
						waited_s: 45 * 60,
						urgent: false,
						lapsed_while_stopped: true,
						questions: [
							{
								id: "q1",
								question: "Which environment should I deploy this build to?",
							},
						],
					},
				},
			},
			{
				id: "ask-timeout-legacy",
				ts: 1_760_000_100,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "ask_timeout",
					details: {
						ask_id: "a-0001",
						waited_s: 15 * 60,
					},
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});

	const markup = renderToStaticMarkup(
		h(
			MemoryRouter,
			{},
			h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, {
					transcript: page,
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: { current: null },
					isSmallView: false,
					status: "live",
					failure: null,
					hydrated: true,
					onReconnect: () => {},
				}),
			),
		),
	);
	const dom = new JSDOM(`<!doctype html><body>${markup}</body>`);
	const { document } = dom.window;

	const modernRow = document.querySelector(
		'[data-record-id="ask-timeout-a-85c1"]',
	);
	const modernCard = modernRow?.querySelector(
		'[data-ask-receipt="ask_timeout"]',
	);
	assert.ok(modernCard, "modern ask_timeout mounts inside AskCard");
	assert.equal(modernCard.tagName, "DIV", "bordered card container, not <p>");
	assert.ok(
		modernCard.className.includes("rounded-lg") &&
			modernCard.className.includes("border-hairline") &&
			!modernCard.className.includes("border-s"),
		"timed-out ask keeps bordered AskCard chrome without side-line",
	);
	assert.ok(
		modernCard.textContent?.includes(
			"Which environment should I deploy this build to?",
		),
		"renders persisted question inside timed-out AskCard",
	);
	const indicator = modernCard.querySelector("[data-ask-timeout-indicator]");
	assert.ok(indicator, "renders explicit timed-out indicator");
	assert.ok(
		indicator.querySelector("svg.lucide-clock"),
		"timed-out indicator carries Clock icon",
	);
	assert.ok(
		indicator.textContent?.includes(
			"Timed out after 45m — the agent goes ahead without your answer (ask a-85c1)",
		),
		"timed-out indicator uses localized askTimeoutSummary copy",
	);
	assert.equal(
		copyTextForRecord(page.records[0]),
		"Which environment should I deploy this build to?\n\nTimed out after 45m — the agent goes ahead without your answer (ask a-85c1)",
	);

	const legacyRow = document.querySelector(
		'[data-record-id="ask-timeout-legacy"]',
	);
	const legacyCard = legacyRow?.querySelector(
		'[data-ask-receipt="ask_timeout"]',
	);
	assert.ok(legacyCard, "legacy ask_timeout also renders bordered AskCard");
	assert.ok(
		legacyCard.className.includes("rounded-lg") &&
			legacyCard.className.includes("border-hairline") &&
			!legacyCard.className.includes("border-s"),
		"legacy ask_timeout keeps bordered AskCard chrome without side-line",
	);
	assert.equal(
		legacyCard.querySelectorAll("p").length,
		1,
		"legacy ask_timeout with no questions renders only the timed-out indicator",
	);
	assert.equal(
		copyTextForRecord(page.records[1]),
		"Timed out after 15m — the agent goes ahead without your answer (ask a-0001)",
	);
	dom.window.close();
});

test("writable pane shows Switch model CTA with exact button hierarchy across all switchable provider failure classes", () => {
	const SESSION_ID = "sess-writable-cta";
	const recovery = {
		sessionId: SESSION_ID,
		switchModel: () => {},
		askFailover: () => {},
	};
	const renderWritable = (record, overrides = {}, client = queryClient) => {
		const markup = renderToStaticMarkup(
			h(
				MemoryRouter,
				{},
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						frontend: { session_id: SESSION_ID, cwd: "/demo", epoch: 1 },
						providerRecovery: recovery,
						transcript: { ...EMPTY_TRANSCRIPT, records: [record] },
						gate: null,
						waiting: false,
						loadingOlder: false,
						onLoadOlder: async () => true,
						containerRef: { current: null },
						isSmallView: false,
						status: "live",
						failure: null,
						hydrated: true,
						onReconnect: () => {},
						...overrides,
					}),
				),
			),
		);
		const dom = new JSDOM(`<!doctype html><body>${markup}</body>`);
		const controls = [
			...dom.window.document.querySelectorAll(
				"[data-provider-actions] button, [data-provider-actions] a",
			),
		].map((el) => ({
			tag: el.tagName,
			text: el.textContent?.trim(),
			className: el.className,
			href: el.getAttribute("href"),
		}));
		dom.window.close();
		return { markup, controls };
	};

	// 1. rate-limit (429): Switch model (primary) + Ask agent about failover (tonal) + Open provider settings (ghost)
	const rl = renderWritable(
		incident({
			category: "rate-limit",
			provider: "anthropic/claude-opus-5",
			headline: "rate limit or quota exceeded (HTTP 429)",
			text: "[session incident (anthropic/claude-opus-5)] rate-limit: rate limit or quota exceeded (HTTP 429)",
		}),
	);
	assert.deepEqual(
		rl.controls.map((c) => c.text),
		["Switch model", "Ask agent about failover", "Open provider settings"],
	);
	assert.ok(rl.controls[0].className.includes("bg-accent"));
	assert.ok(rl.controls[2].className.includes("bg-transparent"));

	// 2. quota: Switch model + Ask agent about failover + Open provider settings
	const quotaRow = renderWritable(
		incident({
			category: "quota",
			provider: "openai/gpt-5",
			headline: "insufficient_quota: usage quota exhausted",
			text: "[session incident (openai/gpt-5)] quota: insufficient_quota: usage quota exhausted",
		}),
	);
	assert.deepEqual(
		quotaRow.controls.map((c) => c.text),
		["Switch model", "Ask agent about failover", "Open provider settings"],
	);

	// 3. rate-limit overload (529): Switch model ONLY (no Ask agent about failover, no settings link)
	const overload = renderWritable(
		incident({
			category: "rate-limit",
			provider: "anthropic/claude-opus-5",
			headline:
				"transient provider error (HTTP 529): overloaded_error: Overloaded",
			text: "[session incident (anthropic/claude-opus-5)] rate-limit: transient provider error (HTTP 529): overloaded_error: Overloaded",
		}),
	);
	assert.deepEqual(
		overload.controls.map((c) => c.text),
		["Switch model"],
	);

	// 4. auth (Radient): Switch model (primary) + Sign in to Radient (ghost), NO Ask agent about failover
	const authRadient = renderWritable(
		incident({
			category: "auth",
			provider: "radient/auto",
			headline: "401 Unauthorized: Sign in to Radient to access your account",
			text: "401 Unauthorized: Sign in to Radient to access your account",
		}),
	);
	assert.deepEqual(
		authRadient.controls.map((c) => c.text),
		["Switch model", "Sign in to Radient"],
	);
	assert.ok(authRadient.controls[1].className.includes("bg-transparent"));

	// 5. auth (non-Radient): Switch model + Open provider settings
	const authOther = renderWritable(
		incident({
			category: "auth",
			provider: "anthropic/claude-opus-5",
			headline: "All OAuth credentials for provider 'anthropic' were refused.",
			text: "All OAuth credentials for provider 'anthropic' were refused.",
		}),
	);
	assert.deepEqual(
		authOther.controls.map((c) => c.text),
		["Switch model", "Open provider settings"],
	);

	// 6. billing (non-Radient): Switch model + Open provider settings, NO Ask agent about failover
	const billingOther = renderWritable(
		incident({
			category: "billing",
			provider: "anthropic/claude-opus-5",
			headline: "HTTP 402: credit balance is too low",
			text: "HTTP 402: credit balance is too low",
		}),
	);
	assert.deepEqual(
		billingOther.controls.map((c) => c.text),
		["Switch model", "Open provider settings"],
	);

	// 7. Radient out-of-credits (filed under rate-limit): RadientCreditsGuidance leads with Switch model inside [data-provider-actions]
	const radient402 = renderWritable(incident(RADIENT_402));
	assert.equal(radient402.controls[0]?.text, "Switch model");
	assert.ok(radient402.controls.some((c) => c.text === "Open Radient account"));

	// 7b. Radient out-of-credits with switch_model_suggested: false suppresses Switch model
	// and keeps conditional console links intact even on a writable pane.
	const unknownRadientClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	unknownRadientClient.setQueryData(["desktop", "capabilities"], {
		desktop_available: true,
		features: { radient: 0 },
	});
	const radient402UnknownWritable = renderWritable(
		incident(RADIENT_402),
		{},
		unknownRadientClient,
	);
	assert.deepEqual(
		radient402UnknownWritable.controls.map((c) => c.text),
		["Switch model", "Open Radient account"],
	);
	const radient402OptOut = renderWritable(
		incident({
			...RADIENT_402,
			category: "billing",
			providerFailure: {
				provider: "radient",
				model_id: "auto",
				kind: "billing",
				status: 402,
				switch_model_suggested: false,
			},
		}),
		{},
		unknownRadientClient,
	);
	assert.deepEqual(
		radient402OptOut.controls.map((c) => c.text),
		[
			"Open verification page",
			"Top up in Radient console",
			"Open Radient account",
		],
		"switch_model_suggested: false suppresses Switch model and preserves console links",
	);

	// 8. provider 5xx (attributed): Switch model ONLY
	const provider502 = renderWritable(
		incident({
			category: "provider",
			provider: "openrouter/qwen/qwen3.8-max",
			headline: "transient provider error (HTTP 502): provider_unavailable",
			text: "[session incident (openrouter/qwen/qwen3.8-max)] provider: transient provider error (HTTP 502): provider_unavailable",
		}),
	);
	assert.deepEqual(
		provider502.controls.map((c) => c.text),
		["Switch model"],
	);

	// 9. network (provider-attributed) quoting "insufficient credits": Switch model ONLY, NEVER billing
	const attributedNetwork = renderWritable(
		incident({
			category: "network",
			provider: "radient/auto",
			headline: "connection reset while relaying: insufficient credits",
			text: "[session incident (radient/auto)] network: connection reset while relaying: insufficient credits",
		}),
	);
	assert.deepEqual(
		attributedNetwork.controls.map((c) => c.text),
		["Switch model"],
	);
	assert.ok(!attributedNetwork.markup.includes("Open Radient account"));
	assert.ok(!attributedNetwork.markup.includes("Open provider settings"));

	// 10. unknown with details.provider_failure parsed through applyHistoryPage (and reference-preserved on replay)
	const historyEntry = {
		id: "incident-structured-pf",
		ts: 1_760_000_000,
		type: "message",
		payload: {
			kind: "custom",
			custom_type: "session_incident",
			details: {
				text: "[session incident (meta/muse-ember-1.1)] unknown: provider dropped stream\nThis is why the previous turn ended.",
				raw: "provider dropped stream",
				provider_failure: {
					provider: "meta",
					model_id: "muse-ember-1.1",
					kind: "transient",
					status: 502,
					switch_model_suggested: true,
				},
			},
		},
	};
	const firstPage = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [historyEntry],
		has_more: false,
		cursor_missing: false,
	});
	const replayPage = applyHistoryPage(firstPage, {
		entries: [historyEntry],
		has_more: false,
		cursor_missing: false,
	});
	assert.deepEqual(firstPage.records[0].providerFailure, {
		provider: "meta",
		model_id: "muse-ember-1.1",
		kind: "transient",
		status: 502,
		switch_model_suggested: true,
	});
	assert.equal(
		replayPage.records[0].providerFailure,
		firstPage.records[0].providerFailure,
		"replayed history preserves providerFailure reference for shallowEqual",
	);
	const structuredUnknown = renderWritable(firstPage.records[0]);
	assert.deepEqual(
		structuredUnknown.controls.map((c) => c.text),
		["Switch model"],
	);

	// 11. Read-only / child / non-live / gated panes hide Switch model while preserving safe settings links
	for (const readOnlyOverride of [
		{ providerRecovery: null },
		{ providerRecovery: { ...recovery, sessionId: "different-session" } },
		{ attachmentScope: { sessionId: SESSION_ID, childId: "subagent-1" } },
		{ status: "unavailable" },
	]) {
		const roAuth = renderWritable(
			incident({
				category: "auth",
				provider: "radient/auto",
				headline: "401 Unauthorized: Sign in to Radient to access your account",
				text: "401 Unauthorized: Sign in to Radient to access your account",
			}),
			readOnlyOverride,
		);
		assert.deepEqual(
			roAuth.controls.map((c) => c.text),
			["Sign in to Radient"],
		);
		assert.ok(
			!roAuth.controls[0].className.includes("bg-transparent"),
			"read-only settings link stays secondary, not ghost",
		);
		const roProvider = renderWritable(
			incident({
				category: "provider",
				provider: "openrouter/qwen/qwen3.8-max",
				headline: "transient provider error (HTTP 502): bad gateway",
				text: "[session incident (openrouter/qwen/qwen3.8-max)] provider: transient provider error (HTTP 502): bad gateway",
			}),
			readOnlyOverride,
		);
		assert.deepEqual(roProvider.controls, []);
	}
});

test("writable pane NEVER renders Switch model on excluded failure classes, non-request stops, or non-provider notices", () => {
	const SESSION_ID = "sess-writable-negative";
	const recovery = {
		sessionId: SESSION_ID,
		switchModel: () => {},
		askFailover: () => {},
	};
	const excludedRecords = [
		[
			"mcp category",
			incident({
				category: "mcp",
				provider: "anthropic/claude-opus-5",
				headline: "MCP server 'notion': MCP authorization failed",
				text: "MCP server 'notion': MCP authorization failed",
			}),
		],
		[
			"legacy MCP 401 filed under auth",
			incident({
				category: "auth",
				provider: "anthropic/claude-opus-5",
				headline:
					"MCP server 'notion': MCP authorization failed; notion rejected our credentials (401)",
				text: "MCP server 'notion': MCP authorization failed; notion rejected our credentials (401)",
			}),
		],
		[
			"context-length",
			incident({
				category: "context-length",
				provider: "deepseek/deepseek-flash",
				headline: "invalid request: prompt is too large",
				text: "invalid request: prompt is too large",
			}),
		],
		[
			"context-limit",
			incident({
				category: "context-limit",
				provider: "openai/gpt-5",
				headline: "maximum context length exceeded",
				text: "maximum context length exceeded",
			}),
		],
		[
			"content-filter",
			incident({
				category: "content-filter",
				provider: "openai/gpt-5",
				headline: "blocked by safety system",
				text: "blocked by safety system",
			}),
		],
		[
			"reasoning-echo",
			incident({
				category: "reasoning-echo",
				provider: "deepseek/deepseek-r1",
				headline: "reasoning_content must be passed back",
				text: "reasoning_content must be passed back",
			}),
		],
		[
			"request (400)",
			incident({
				category: "request",
				provider: "openai/gpt-5",
				headline: "invalid request (HTTP 400): unsupported parameter",
				text: "invalid request (HTTP 400): unsupported parameter",
			}),
		],
		[
			"cut-off",
			incident({
				category: "cut-off",
				provider: null,
				headline: "the turn was cut off and the cause could not be determined",
				text: "the turn was cut off and the cause could not be determined",
			}),
		],
		[
			"bare provider-less network",
			incident({
				category: "network",
				provider: null,
				headline: "connection reset while relaying: insufficient credits",
				text: "connection reset while relaying: insufficient credits",
			}),
		],
		[
			"unknown local disk full",
			incident({
				category: "unknown",
				provider: "anthropic/claude-opus-5",
				headline: "[Errno 28] No space left on device",
				text: "[Errno 28] No space left on device",
			}),
		],
		[
			"retired completion notice",
			{
				kind: "notice",
				id: "notice-retired",
				ts: 1_760_000_000_000,
				complete: true,
				level: "warning",
				text: "Retired for an update — a turn was in flight and was cut; its earlier output is kept",
			},
		],
		[
			"compaction refusal notice",
			{
				kind: "notice",
				id: "notice-compaction",
				ts: 1_760_000_000_000,
				level: "error",
				copy: {
					id: "compaction_not_run",
					sentence: "compaction failed: HTTP 503 service unavailable",
				},
				text: "Context was not compacted — compaction failed: HTTP 503 service unavailable",
			},
		],
		[
			"monitor alert custom row",
			{
				kind: "custom",
				id: "monitor-alert-1",
				ts: 1_760_000_000_000,
				customType: "monitor_prompt",
				monitorAlert: true,
				monitorName: "api-watch",
				level: "info",
				category: null,
				provider: null,
				headline: "HTTP 502 bad gateway on watched endpoint",
				text: "HTTP 502 bad gateway on watched endpoint",
				detail: null,
				attribution: "system",
			},
		],
		[
			"network HTTP 400 invalid parameter timeout",
			incident({
				category: "network",
				provider: "openai/gpt-5",
				headline: "invalid request (HTTP 400): Invalid parameter 'timeout'",
				text: "[session incident (openai/gpt-5)] network: invalid request (HTTP 400): Invalid parameter 'timeout'",
			}),
		],
		[
			"provider HTTP 400 upstream rejected tool schema",
			incident({
				category: "provider",
				provider: "openrouter/qwen/qwen3.8-max",
				headline: "invalid request (HTTP 400): upstream rejected tool schema",
				text: "[session incident (openrouter/qwen/qwen3.8-max)] provider: invalid request (HTTP 400): upstream rejected tool schema",
			}),
		],
		[
			"provider upstream safety system refusal",
			incident({
				category: "provider",
				provider: "openrouter/openai/gpt-5",
				headline: "upstream provider refused request: blocked by safety system",
				text: "[session incident (openrouter/openai/gpt-5)] provider: upstream provider refused request: blocked by safety system",
			}),
		],
		[
			"Radient 402 with switch_model_suggested: false",
			incident({
				...RADIENT_402,
				category: "billing",
				providerFailure: {
					provider: "radient",
					model_id: "auto",
					kind: "billing",
					status: 402,
					switch_model_suggested: false,
				},
			}),
		],
		[
			"informational notice quoting rate limit",
			{
				kind: "notice",
				id: "notice-info",
				ts: 1_760_000_000_000,
				level: "info",
				text: "rate limit or quota exceeded (HTTP 429)",
			},
		],
	];

	for (const [label, record] of excludedRecords) {
		const markup = renderToStaticMarkup(
			h(
				MemoryRouter,
				{},
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(CanonicalTranscript, {
						frontend: { session_id: SESSION_ID, cwd: "/demo", epoch: 1 },
						providerRecovery: recovery,
						transcript: { ...EMPTY_TRANSCRIPT, records: [record] },
						gate: null,
						waiting: false,
						loadingOlder: false,
						onLoadOlder: async () => true,
						containerRef: { current: null },
						isSmallView: false,
						status: "live",
						failure: null,
						hydrated: true,
						onReconnect: () => {},
					}),
				),
			),
		);
		assert.ok(
			!markup.includes("Switch model"),
			`${label}: must NEVER show Switch model`,
		);
	}
});

/*
 * THE CREDENTIAL TRANSFER NOTICE (`team_bridge_transfer_notice`).
 *
 * The harness writes it to the RECEIVING agent's session when another agent's
 * Team Bridge credential transfer was saved as a local secret. Before its arm
 * the generic custom path painted the model-facing `details.text` (an
 * instruction to the agent) or, with no text, dropped the row. It must be one
 * localized line built from the structured facts, and never an unrendered row.
 */
test("a credential transfer notice is one localized line from its structured facts", () => {
	const MODEL_FACING =
		"[transfer notice] MODEL-FACING-SENTINEL: a credential was saved as $SYNTHETIC_SECRET; use it from bash, never print it.";
	const entry = (id, details) => ({
		id,
		ts: 1_760_000_000,
		type: "message",
		payload: {
			kind: "custom",
			custom_type: "team_bridge_transfer_notice",
			details,
		},
	});
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("transfer-saved", {
				text: MODEL_FACING,
				sender_label: "Aida (Ola\u001b[31m Fagbemi)",
				status: "saved",
			}),
			// No text at all: the generic arm used to drop this row entirely.
			entry("transfer-neutral", { sender: { name: "Santa Claus" } }),
			entry("transfer-unnamed", { status: "failed" }),
		],
		has_more: false,
		cursor_missing: false,
	});
	const [saved, neutral, unnamed] = page.records;
	assert.equal(page.records.length, 3, "no transfer notice is dropped");
	assert.deepEqual(saved.transferNotice, {
		sender: "Aida (Ola Fagbemi)",
		saved: true,
	});
	assert.deepEqual(neutral.transferNotice, {
		sender: "Santa Claus",
		saved: false,
	});
	assert.deepEqual(unnamed.transferNotice, { sender: null, saved: false });

	const savedMarkup = renderRecord(saved);
	assert.ok(
		savedMarkup.includes(
			"Credential received from Aida (Ola Fagbemi) · saved securely",
		),
		savedMarkup,
	);
	assert.ok(savedMarkup.includes('data-transfer-notice="saved"'));
	// The model-facing sentence is the row's source only, never its words.
	assert.ok(!savedMarkup.includes("MODEL-FACING-SENTINEL"));
	assert.ok(!savedMarkup.includes("SYNTHETIC_SECRET"));
	// An informational notice is never dressed as a provider failure.
	assert.ok(!savedMarkup.includes("Switch model"));

	const neutralMarkup = renderRecord(neutral);
	assert.ok(neutralMarkup.includes("Credential received from Santa Claus"));
	assert.ok(!neutralMarkup.includes("saved securely"));
	assert.ok(neutralMarkup.includes('data-transfer-notice="received"'));
	// Only `status: "saved"` earns the claim; an unnamed sender gets the
	// Bridge receipt's own fallback name.
	const unnamedMarkup = renderRecord(unnamed);
	assert.ok(unnamedMarkup.includes("Credential received from Team Bridge"));
	assert.ok(!unnamedMarkup.includes("saved securely"));

	// Copy resolves the same words the row shows.
	assert.equal(
		copyTextForRecord(saved),
		"Credential received from Aida (Ola Fagbemi) · saved securely",
	);
});
