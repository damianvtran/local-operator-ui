import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

// These are real Node Requests and the existing wire builders, not an Electron
// or a human-input fixture. A decoded answer is intentionally NOT a stamp.
const { outputFiles } = await build({
	stdin: {
		contents: `
			export * from "./src/main/ask-panel-form";
			export { askAttestFrame, askForwardRequest } from "./src/main/ask-attest";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const {
	ASK_PANEL_CSP,
	ASK_PANEL_DOCUMENT,
	ASK_PANEL_SUBMIT,
	askAttestFrame,
	askForwardRequest,
	createAskPanelForm,
} = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

const address = { sessionId: "synthetic-session", askId: "a-synthetic" };
const now = 1_800_000_000_000;
const question = {
	id: "fixture-question",
	question: 'Use the synthetic fixture <example> & "preview"?',
	options: [
		{ label: "<Confirm>", description: 'Only the fixture & "preview".' },
		{ label: "Do not confirm", description: "Make no change." },
		{ label: "Hold", description: "Leave it pending." },
	],
	secret: false,
	multi: false,
	question_id: "",
};

function fixture() {
	const row = {
		session_id: address.sessionId,
		ask_id: address.askId,
		created_at: now - 1,
		expires_at: now + 1,
		status: "open",
		delivered: false,
		cwd: "/synthetic/<fixture>",
		questions: [structuredClone(question)],
	};
	const session = {
		id: address.sessionId,
		name: "<Fixture>",
		binding: { agent: "<Agent>" },
	};
	const state = {
		reads: 0,
		now,
		rows: [row],
		sessions: [session],
		status: 200,
	};
	const host = {
		async readAsks() {
			state.reads++;
			return { status: state.status, body: { result: { asks: state.rows } } };
		},
		async readSessions() {
			return { status: 200, body: { result: { sessions: state.sessions } } };
		},
		nowMs: () => state.now,
	};
	return { row, session, state, host };
}

const NONCE_INPUT = /name="nonce" value="([a-f0-9-]{36})"/;
const RADIO_INPUT = /type="radio" name="choice" value="(\d+)"/g;
const ACTIVE_OR_CHECKED =
	/<(?:script|example|Confirm|Fixture|Agent)\b|\bchecked\b/;

function nonceOf(form) {
	assert.ok(form, "an eligible ask produced a form");
	const nonce = form.html.match(NONCE_INPUT)?.[1];
	assert.ok(nonce, "the nonce was rendered in the document");
	return nonce;
}

function post(nonce, fields, url = ASK_PANEL_SUBMIT) {
	return new Request(url, {
		method: "POST",
		body: new URLSearchParams([["nonce", nonce], ...fields]),
	});
}

test("renders the canonical context as text; only indices are serialized for choices", async () => {
	const { host } = fixture();
	const form = await createAskPanelForm(host, address);
	nonceOf(form);
	for (const expected of [
		"synthetic-session",
		"&lt;Fixture&gt;",
		"&lt;Agent&gt;",
		"/synthetic/&lt;fixture&gt;</code>",
		"synthetic fixture &lt;example&gt; &amp; &quot;preview&quot;",
		'value="0"><bdi>&lt;Confirm&gt;</bdi>',
		"Only the fixture &amp; &quot;preview&quot;.",
		`action="${ASK_PANEL_SUBMIT}" method="post"`,
	])
		assert.ok(form.html.includes(expected), expected);
	assert.deepEqual(
		[...form.html.matchAll(RADIO_INPUT)].map((match) => match[1]),
		["0", "1", "2"],
	);
	assert.doesNotMatch(form.html, ACTIVE_OR_CHECKED);
	assert.equal(
		ASK_PANEL_CSP,
		`default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${ASK_PANEL_SUBMIT}`,
	);
});

test("synthetic POST maps to the same frozen content for the existing attestation frame and forward request", async () => {
	const { host, session, state } = fixture();
	const form = await createAskPanelForm(host, address);
	const nonce = nonceOf(form);
	state.sessions.unshift({ ...session, id: "other-session" });
	assert.equal(await form.consume(new Request(ASK_PANEL_DOCUMENT)), null);
	assert.equal(
		await form.consume(
			post(nonce, [["choice", "0"]], "lop-ask-panel://elsewhere/submit"),
		),
		null,
	);
	const answer = await form.consume(post(nonce, [["choice", "0"]]));
	assert.equal(
		state.reads,
		2,
		"initial render and valid POST each read main's ask source",
	);
	assert.deepEqual(answer, {
		...address,
		act: "respond",
		answers: { [question.id]: ["<Confirm>"] },
	});
	assert.ok(Object.isFrozen(answer.answers[question.id]));
	assert.deepEqual(
		askAttestFrame(answer).answers,
		askForwardRequest(answer).answers,
	);
	assert.equal(
		await form.consume(post(nonce, [["choice", "0"]])),
		null,
		"replayed request",
	);
});

test("does not accept wrong nonce, answer labels, extra fields or invalid indices", async (t) => {
	for (const [name, fields] of [
		["label", [["choice", "<Confirm>"]]],
		[
			"choice with text",
			[
				["choice", "0"],
				["text", "Yes"],
			],
		],
		["empty index", [["choice", ""]]],
		["leading zero", [["choice", "00"]]],
		["outside range", [["choice", "3"]]],
		[
			"two radio choices",
			[
				["choice", "0"],
				["choice", "1"],
			],
		],
		[
			"duplicate nonce",
			[
				["nonce", "other"],
				["choice", "0"],
			],
		],
		["no choice", []],
		["wrong nonce", [["choice", "0"]]],
	]) {
		await t.test(name, async () => {
			const { host, state } = fixture();
			const form = await createAskPanelForm(host, address);
			const nonce = nonceOf(form);
			const submittedNonce =
				name === "wrong nonce" ? "0".repeat(nonce.length) : nonce;
			assert.equal(await form.consume(post(submittedNonce, fields)), null);
			assert.equal(
				await form.consume(post(nonce, [["choice", "0"]])),
				null,
				"rejected POST burned lease",
			);
			assert.equal(state.reads, 1, "invalid input didn't read the ask again");
		});
	}
});

test("malformed content type and non-canonical encoding fail before canonical reread", async () => {
	for (const [mime, index] of [
		["text/plain", "0"],
		["application/x-www-form-urlencoded", "%30"],
	]) {
		const { host, state } = fixture();
		const form = await createAskPanelForm(host, address);
		const nonce = nonceOf(form);
		assert.equal(
			await form.consume(
				new Request(ASK_PANEL_SUBMIT, {
					method: "POST",
					headers: { "Content-Type": mime },
					body: `nonce=${nonce}&choice=${index}`,
				}),
			),
			null,
		);
		assert.equal(state.reads, 1);
	}
});

test("multiple selections follow document order, not sender priority", async () => {
	for (const [indices, expected] of [
		[
			["0", "2"],
			["<Confirm>", "Hold"],
		],
		[["2", "0"], null],
		[["1", "1"], null],
	]) {
		const { host, row } = fixture();
		row.questions[0].multi = true;
		const form = await createAskPanelForm(host, address);
		const nonce = nonceOf(form);
		assert.ok(form.html.includes('type="checkbox" name="choice"'));
		const answer = await form.consume(
			post(
				nonce,
				indices.map((index) => ["choice", index]),
			),
		);
		assert.deepEqual(answer?.answers[question.id] ?? null, expected);
	}
});

test("fails closed if main's second read can't reproduce the shown revision", async (t) => {
	for (const [name, mutate] of [
		[
			"stale question",
			({ row }) => {
				row.questions[0].question += " Changed.";
			},
		],
		[
			"changed option description",
			({ row }) => {
				row.questions[0].options[0].description += " Changed.";
			},
		],
		[
			"reordered choices",
			({ row }) => {
				row.questions[0].options.reverse();
			},
		],
		[
			"changed working directory",
			({ row }) => {
				row.cwd += "/changed";
			},
		],
		[
			"changed conversation title",
			({ session }) => {
				session.name = "Another conversation";
			},
		],
		[
			"conflicting title for the shown session",
			({ session, state }) => {
				state.sessions.push({ ...session, name: "Another conversation" });
			},
		],
		[
			"session disappeared",
			({ state }) => {
				state.sessions = [];
			},
		],
		[
			"reused ask id",
			({ row }) => {
				row.created_at--;
			},
		],
		[
			"expired",
			({ row, state }) => {
				state.now = row.expires_at;
			},
		],
		[
			"settled",
			({ row }) => {
				row.status = "answered";
			},
		],
		[
			"read failed",
			({ state }) => {
				state.status = 503;
			},
		],
	]) {
		await t.test(name, async () => {
			const data = fixture();
			const form = await createAskPanelForm(data.host, address);
			const nonce = nonceOf(form);
			mutate(data);
			assert.equal(await form.consume(post(nonce, [["choice", "0"]])), null);
			assert.equal(
				await form.consume(post(nonce, [["choice", "0"]])),
				null,
				"the rejected reread burned the lease",
			);
			assert.equal(data.state.reads, 2);
		});
	}
});

test("unshowable or ambiguous asks never get a document", async (t) => {
	for (const [name, mutate] of [
		[
			"secret",
			({ row }) => {
				row.questions[0].secret = true;
			},
		],
		[
			"Bridge id",
			({ row }) => {
				row.questions[0].question_id = "synthetic-bridge";
			},
		],
		[
			"relayed",
			({ row }) => {
				row.relay = { ask_id: "synthetic-peer-ask" };
			},
		],
		[
			"image",
			({ row }) => {
				row.attachments = {};
			},
		],
		[
			"context update",
			({ row }) => {
				row.context = [{ text: "An update" }];
			},
		],
		[
			"question id on the object prototype",
			({ row }) => {
				row.questions[0].id = "__proto__";
			},
		],
		[
			"option that isn't displayed exactly",
			({ row }) => {
				row.questions[0].options[0].label = "A\u202eB";
			},
		],
		[
			"question with unpaired Unicode surrogate",
			({ row }) => {
				row.questions[0].question = "A\ud800B";
			},
		],
		[
			"duplicate identity",
			({ row, state }) => {
				state.rows.push(structuredClone(row));
			},
		],
		[
			"other session on ask row",
			({ row }) => {
				row.session_id = "different-session";
			},
		],
		[
			"only a different session in the catalogue",
			({ session }) => {
				session.id = "different-session";
			},
		],
		[
			"missing session row",
			({ state }) => {
				state.sessions = [];
			},
		],
		[
			"duplicate session rows with identical labels",
			({ session, state }) => {
				state.sessions.push(structuredClone(session));
			},
		],
	]) {
		await t.test(name, async () => {
			const data = fixture();
			mutate(data);
			assert.equal(await createAskPanelForm(data.host, address), null);
		});
	}
});

test("reserves one attempt before a concurrent POST or a new render can reuse it", async () => {
	const { host } = fixture();
	const form = await createAskPanelForm(host, address);
	const nonce = nonceOf(form);
	const results = await Promise.all([
		form.consume(post(nonce, [["choice", "0"]])),
		form.consume(post(nonce, [["choice", "1"]])),
	]);
	assert.deepEqual(results[0]?.answers[question.id], ["<Confirm>"]);
	assert.equal(results[1], null);
	const replacement = await createAskPanelForm(host, address);
	assert.notEqual(nonceOf(replacement), nonce);
	assert.equal(await replacement.consume(post(nonce, [["choice", "0"]])), null);
});
