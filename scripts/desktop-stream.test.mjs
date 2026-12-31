import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The authenticated session relay's silence watchdog, and the refusal code it
 * carries.
 *
 * WHY THE WATCHDOG IS WORTH A TEST OF ITS OWN. A half-open socket after a
 * sleep/wake reports no error, no end and no data — `reader.read()` simply never
 * resolves. Without the watchdog the renderer sits on "live" while nothing can
 * reach it: no completion banner, no unseen mark, no reconnect. Nothing else in
 * the system can notice that state, because from every other surface the app
 * looks connected.
 *
 * The 45 s silence bound is derived from the backend's own 15 s heartbeat, so
 * the timings are injectable: a bound only a 45-second test can reach is a bound
 * nobody runs.
 */
const bundle = await build({
	stdin: {
		// The notice vocabulary comes along so the watchdog's own detail is
		// asserted against the shared list rather than against a copy of a string:
		// #144 moved these sentences into `desktop-stream-notice.ts` as the ONE
		// authority, and a test that hard-codes one would stop noticing when the
		// relay and the vocabulary disagree.
		contents:
			'export * from "./src/main/desktop-stream"; export { DESKTOP_STREAM_DETAIL } from "./src/shared/desktop-stream-notice";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { DesktopStreamRelay, DESKTOP_STREAM_DETAIL } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const SESSION = "123456abcdef";

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A controllable SSE body that honours the abort signal, as a real fetch does. */
function sseSource(signal) {
	let controller;
	const stream = new ReadableStream({
		start(next) {
			controller = next;
		},
	});
	signal?.addEventListener("abort", () => {
		try {
			controller.error(new Error("aborted"));
		} catch {
			// Already finished; an ordinary race in a test.
		}
	});
	const encoder = new TextEncoder();
	return {
		response: new Response(stream, { status: 200 }),
		push: (frame) => {
			controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
		},
		// Raw bytes, so a case can hand the relay framing this backend's own
		// encoder never writes: another line ending, a split read, a folded field.
		pushRaw: (text) => controller.enqueue(encoder.encode(text)),
		finish: () => controller.close(),
	};
}

test("a side subscription relays gates without notifying; promoting the same id restores observation", async (t) => {
	const gate = {
		type: "frontend.update",
		session_id: SESSION,
		payload: { changes: { pending_gate: { kind: "approval" } } },
	};
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		urls.push(String(url));
		const source = sseSource(init.signal);
		source.push(gate);
		source.finish();
		return source.response;
	});
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	t.after(() => relay.dispose());
	const observed = [];
	relay.observe((id, data) => {
		observed.push([id, JSON.parse(data)]);
	});
	for (const sideConversation of [true, undefined]) {
		const frames = [];
		const end = Promise.withResolvers();
		relay.subscribe({ sessionId: SESSION, sideConversation }, (event) => {
			if (event.kind === "data") frames.push(JSON.parse(event.data));
			else if (event.kind === "error") end.reject(new Error(event.detail));
			else end.resolve();
		});
		await end.promise;
		assert.deepEqual(frames, [gate]);
		assert.deepEqual(observed, sideConversation ? [] : [[SESSION, gate]]);
	}
	assert.equal(urls[0], urls[1], "no new owner capability or query parameter");
});

test("a silent socket is reported as an error, not waited on forever", async () => {
	const original = globalThis.fetch;
	const source = { current: null };
	globalThis.fetch = async (_url, init) => {
		source.current = sseSource(init?.signal);
		return source.current.response;
	};
	// The silence bound is generous relative to the pacing below, not tight
	// against it: this file runs inside a suite of several hundred tests under a
	// concurrency cap, so a bound that only holds on an idle machine is a flaky
	// test rather than a finding.
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token", {
		silenceTimeoutMs: 400,
		watchdogTickMs: 30,
	});
	const events = [];
	relay.subscribe({ sessionId: SESSION }, (event) => events.push(event));
	await sleep(60);
	// One frame proves the socket is live before it goes quiet, so the test is
	// about SILENCE rather than about a connection that never worked.
	source.current.push({ type: "heartbeat", session_id: SESSION });
	await sleep(60);
	assert.equal(
		events.filter((event) => event.kind === "data").length,
		1,
		"the live frame arrived",
	);
	// Now nothing at all. The watchdog must say so, and it must end the read.
	await sleep(900);
	const errors = events.filter((event) => event.kind === "error");
	assert.equal(errors.length, 1, JSON.stringify(events));
	// The relay names silence with the vocabulary's OWN sentence for a stream that
	// ended: from the reader's side there is one distinction that matters («the
	// connection is gone»), and inventing a second string for it here is what
	// #144 removed.
	assert.equal(errors[0].detail, DESKTOP_STREAM_DETAIL.ended);
	assert.equal(
		events.at(-1).kind,
		"end",
		"the read ended, so the caller's error path can reconnect",
	);
	relay.dispose();
	globalThis.fetch = original;
});

test("an activity reset keeps a busy stream alive", async () => {
	const original = globalThis.fetch;
	const source = { current: null };
	globalThis.fetch = async (_url, init) => {
		source.current = sseSource(init?.signal);
		return source.current.response;
	};
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token", {
		silenceTimeoutMs: 400,
		watchdogTickMs: 30,
	});
	const events = [];
	relay.subscribe({ sessionId: SESSION }, (event) => events.push(event));
	await sleep(60);
	// ANY byte counts as activity, not only a heartbeat: a stream carrying a turn
	// is alive by definition, and a watchdog that only accepted heartbeat records
	// would tear down the busiest socket in the app.
	for (let index = 0; index < 6; index += 1) {
		source.current.push({ type: "event", session_id: SESSION, payload: {} });
		// Paced on purpose: the watchdog is the thing being watched.
		await sleep(60);
	}
	assert.deepEqual(
		events.filter((event) => event.kind === "error"),
		[],
		"a stream that keeps talking is never torn down",
	);
	relay.dispose();
	globalThis.fetch = original;
});

test("a refused stream carries the status, which is how a 404 is tellable apart", async () => {
	const original = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 404 });
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	const events = [];
	relay.subscribe({ sessionId: SESSION }, (event) => events.push(event));
	await sleep(60);
	assert.deepEqual(events, [
		{
			streamId: events[0].streamId,
			kind: "error",
			detail: DESKTOP_STREAM_DETAIL.refused(404),
			// The renderer needs this to land on the transcript's named
			// "no longer on this machine" state instead of printing transport text
			// for a conversation that simply is not there (M6).
			status: 404,
		},
	]);
	relay.dispose();
	globalThis.fetch = original;
});

/** One refused subscription, and the single frame it produced. */
async function refusalFrame(response) {
	const original = globalThis.fetch;
	globalThis.fetch = async () => response;
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	try {
		const frame = await new Promise((resolve) => {
			relay.subscribe({ sessionId: SESSION }, resolve);
		});
		const { streamId, ...rest } = frame;
		assert.equal(typeof streamId, "string");
		return rest;
	} finally {
		relay.dispose();
		globalThis.fetch = original;
	}
}

const refusal = (status, body) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

test("a refusal carries the code its body declared, and nothing else from the body", async () => {
	assert.deepEqual(
		await refusalFrame(
			refusal(403, {
				detail: { code: "remote_view_denied", text: "studio-mac said no" },
			}),
		),
		{
			kind: "error",
			detail: DESKTOP_STREAM_DETAIL.refused(403),
			status: 403,
			code: "remote_view_denied",
		},
	);
});

test("a refusal that declares no usable code is the frame it always was", async () => {
	const plain = (status) => ({
		kind: "error",
		detail: DESKTOP_STREAM_DETAIL.refused(status),
		status,
	});
	for (const [status, body] of [
		[403, { detail: "Forbidden" }],
		[403, { detail: { text: "no code" } }],
		[403, { detail: { code: "Not a code: http://host/?token=x" } }],
		[403, { detail: { code: 7 } }],
		[503, "{not json"],
		[503, "null"],
	])
		assert.deepEqual(await refusalFrame(refusal(status, body)), plain(status));
	assert.deepEqual(
		await refusalFrame(new Response(null, { status: 401 })),
		plain(401),
	);
});

test("a refusal whose body never finishes is still reported", async () => {
	const stalled = new Response(new ReadableStream({ start() {} }), {
		status: 403,
		headers: { "Content-Type": "application/json" },
	});
	assert.deepEqual(await refusalFrame(stalled), {
		kind: "error",
		detail: DESKTOP_STREAM_DETAIL.refused(403),
		status: 403,
	});
});

/** A refusal whose JSON never ends, counting what is taken from it. */
function endlessRefusal({ stall = false } = {}) {
	const chunk = new TextEncoder().encode(`${stall ? "{" : " "}`.repeat(1024));
	const body = { read: 0, cancelled: false };
	body.response = new Response(
		new ReadableStream({
			pull(controller) {
				if (stall && body.read > 0) return new Promise(() => undefined);
				body.read += chunk.byteLength;
				controller.enqueue(chunk);
			},
			cancel() {
				body.cancelled = true;
			},
		}),
		{ status: 403, headers: { "Content-Type": "application/json" } },
	);
	return body;
}

test("a refusal whose body never ends is read up to a cap, then cancelled", async () => {
	const body = endlessRefusal();
	assert.deepEqual(await refusalFrame(body.response), {
		kind: "error",
		detail: DESKTOP_STREAM_DETAIL.refused(403),
		status: 403,
	});
	assert.equal(body.cancelled, true);
	assert.ok(body.read <= 20 * 1024, `read ${body.read} bytes`);
	const { read } = body;
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(body.read, read, "nothing reads on behind the frame");
});

test("disposing while a refusal's body is being read cancels it", async () => {
	const original = globalThis.fetch;
	const body = endlessRefusal({ stall: true });
	globalThis.fetch = async () => body.response;
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	const frames = [];
	try {
		relay.subscribe({ sessionId: SESSION }, (frame) => frames.push(frame));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.ok(body.read > 0, "the body is being read");
		assert.equal(body.cancelled, false);
		relay.dispose();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(body.cancelled, true, "without waiting for the deadline");
		assert.deepEqual(
			frames.filter((frame) => frame.kind === "error"),
			[],
			"a stream nobody holds reports no refusal",
		);
	} finally {
		relay.dispose();
		globalThis.fetch = original;
	}
});

/*
 * THE TERMINATOR'S OWN SPELLING, which is the part of the framing above that
 * cannot be inferred from a pure-LF stream.
 *
 * A blank line is TWO line endings, and each of them may independently be `LF`,
 * `CRLF` or a bare `CR`: `\n\r`, `\n\r\n` and `\r\n\r` terminate a record
 * exactly as `\n\n` does. A scanner that looks for each spelling as a fixed pair
 * (`"\r\n\r\n"`, `"\n\n"`, `"\r\r"`) therefore misses the mixed three, and the
 * miss is silent in the worst way: two records stay in one buffer and are handed
 * to the renderer as their concatenation, whose `JSON.parse` fails inside a
 * `catch` that skips the frame — so both records vanish with nothing on screen
 * to say a frame was dropped. This is a DELIVERY regression rather than a
 * theoretical one: the pre-branch relay carried an `\n\r\n` terminator (two
 * records) and an `\r\n\r` one (the first record), and it is the shapes a proxy
 * or a non-Node producer can emit.
 */
test("a blank line is any two endings, mixed spellings included", async () => {
	const original = globalThis.fetch;
	const source = { current: null };
	globalThis.fetch = async (_url, init) => {
		source.current = sseSource(init?.signal);
		return source.current.response;
	};
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	const events = [];
	const observed = [];
	relay.observe((sessionId, data) => observed.push({ sessionId, data }));
	relay.subscribe({ sessionId: SESSION }, (event) => events.push(event));
	await sleep(60);

	// Each record here is terminated by a different MIXED pair, and the last two
	// share a terminator SPLIT across reads (`\n` ends one chunk, `\r\n` starts
	// the next) so a parser that only rebuilt whole terminators from one read
	// would stall on a stream whose bytes are perfectly legal.
	source.current.pushRaw('data: {"n":1}\n\r');
	source.current.pushRaw('data: {"n":2}\n\r\n');
	source.current.pushRaw('data: {"n":3}\r\n\r');
	source.current.pushRaw('data: {"n":4}\n');
	source.current.pushRaw('\r\ndata: {"n":5}\r\n\r');
	await sleep(60);

	assert.deepEqual(
		events
			.filter((event) => event.kind === "data")
			.map((event) => JSON.parse(event.data)),
		[{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }],
		"each record terminates on its own blank line, however the two endings are spelled",
	);
	assert.deepEqual(
		observed.map((entry) => JSON.parse(entry.data)),
		[{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }],
		"and main's own observer is handed the same five records",
	);
	relay.dispose();
	globalThis.fetch = original;
});

test("unsubscribe is validated, so a garbage id cannot abort another stream", () => {
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	// Nothing is bound to these, and neither may throw: the renderer's teardown
	// path runs on unmount, where an exception would take the panel down.
	relay.unsubscribe("not-a-stream-id");
	relay.unsubscribe("0".repeat(32));
	relay.dispose();
});

/*
 * THE RELAY'S FRAMING, against the wire format rather than against this
 * backend's own encoder.
 *
 * The desktop stream's records arrive as `data: {json}` terminated by a blank
 * line, and the relay used to recognise exactly one spelling of both: `\n\n` as
 * the terminator and one `data:` line as the whole record. Neither is the
 * contract. The spec allows `CRLF`, `LF` or a bare `CR` as a line ending, so a
 * proxy between this app and its backend that rewrites line endings made the
 * buffer never match — records piled up until the 8 MB cap refused the stream,
 * which reads to the user as a conversation that simply stops. And a multi-line
 * `data:` field is ONE value: a relay that emits each line as its own frame hands
 * the renderer a fragment `JSON.parse` cannot read.
 */
test("CRLF frames, split terminators and folded data fields all parse", async () => {
	const original = globalThis.fetch;
	const source = { current: null };
	globalThis.fetch = async (_url, init) => {
		source.current = sseSource(init?.signal);
		return source.current.response;
	};
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	const events = [];
	const observed = [];
	relay.observe((sessionId, data) => observed.push({ sessionId, data }));
	relay.subscribe({ sessionId: SESSION }, (event) => events.push(event));
	await sleep(60);

	// 1. A record terminated CRLF — the spelling a line-ending-rewriting proxy
	//    produces, and the one the old parser could not see.
	source.current.pushRaw('data: {"type":"heartbeat"}\r\n\r\n');
	// 2. The same, with the terminator SPLIT across two reads: `\r` ends one
	//    chunk, `\n\r\n` starts the next.
	source.current.pushRaw('data: {"type":"event"}\r');
	source.current.pushRaw("\n\r\n");
	// 3. One record whose value is folded from TWO `data:` lines, as SSE defines
	//    the field. Joined with a newline: the two halves parse as one JSON object
	//    and neither half parses alone.
	source.current.pushRaw('data: {"type":"fold",\ndata: "n":1}\n\n');
	// 4. A record carrying `event:` and a comment beside its data: both are
	//    transport metadata with no consumer here, and the data still arrives.
	source.current.pushRaw(
		': keepalive\nevent: message\ndata: {"type":"tagged"}\n\n',
	);
	// 5. A record split in the middle of its payload, so the parser cannot lean on
	//    a record arriving whole.
	source.current.pushRaw('data: {"type":"half"');
	source.current.pushRaw("}\n\n");
	await sleep(60);

	const frames = events
		.filter((event) => event.kind === "data")
		.map((event) => JSON.parse(event.data));
	assert.deepEqual(
		frames,
		[
			{ type: "heartbeat" },
			{ type: "event" },
			{ type: "fold", n: 1 },
			{ type: "tagged" },
			{ type: "half" },
		],
		"every record arrives once, whole, in order",
	);
	assert.deepEqual(
		observed.map((entry) => entry.sessionId),
		Array(5).fill(SESSION),
		"and main's own observer sees the same records the renderer does",
	);
	assert.deepEqual(
		observed.map((entry) => JSON.parse(entry.data)),
		frames,
		"the observer is handed the folded payload, not one fragment per line",
	);
	relay.dispose();
	globalThis.fetch = original;
});

/*
 * THE OPEN-FRAME NEGOTIATION AT THE RELAY (agent review round 1, F6). This is
 * the main process's own request builder for the SSE subscribe, and the flag
 * changes the unit of `limit` on the page the renderer later reads - so it may
 * ride only when the RENDERER says it understands that page, and never on a
 * value it did not send. `undefined`, a literal `false` and a truthy string are
 * all "the renderer did not negotiate this", and each must leave the request
 * byte-for-byte what an old backend has always been served.
 */
test("stream flags ride subscribe only on literal true and the inline-ui gate", async () => {
	const original = globalThis.fetch;
	const urls = [];
	globalThis.fetch = async (url) => {
		urls.push(String(url));
		return new Response(null, { status: 404 });
	};
	try {
		const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
		for (const openFrame of [true, false, undefined, "1"]) {
			relay.subscribe(
				{
					sessionId: SESSION,
					openFrame,
					inlineUi: openFrame,
					inlineUiProviderLogin: openFrame,
				},
				() => {},
			);
			await sleep(40);
		}
		relay.subscribe(
			{
				sessionId: SESSION,
				inlineUi: true,
				inlineUiProviderLogin: false,
			},
			() => {},
		);
		await sleep(40);
		relay.subscribe(
			{
				sessionId: SESSION,
				inlineUi: false,
				inlineUiProviderLogin: true,
			},
			() => {},
		);
		await sleep(40);
		assert.deepEqual(
			urls.map((url) => url.includes("open_frame=1")),
			[true, false, false, false, false, false],
			"only the literal `true` asks for the open frame",
		);
		assert.deepEqual(
			urls.map((url) => new URL(url).searchParams.get("inline_ui")),
			["1", null, null, null, "1", null],
			"legacy and invalid flags do not alter the SSE query",
		);
		assert.deepEqual(
			urls.map((url) =>
				new URL(url).searchParams.get("inline_ui_provider_login"),
			),
			["1", null, null, null, null, null],
			"provider login is strict 0/1 and cannot bypass inline UI",
		);
		assert.deepEqual(
			urls.map((url) => new URL(url).searchParams.get("inline_ui_image_grid")),
			["1", null, null, null, "1", null],
			"image_grid opt-in rides with inline_ui only",
		);
		assert.ok(
			urls.every((url) => url.includes("frontend_replace=1")),
			"and the flag this relay DOES fix on the renderer's behalf is untouched",
		);
		relay.dispose();
	} finally {
		globalThis.fetch = original;
	}
});

test("the complete peer-source declaration rides the subscribe only on the renderer's own `true`", async () => {
	const original = globalThis.fetch;
	const urls = [];
	globalThis.fetch = async (url) => {
		urls.push(String(url));
		return new Response(null, { status: 404 });
	};
	try {
		const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
		for (const peerJournalSource of [true, false, undefined, "1"])
			relay.subscribe(
				{
					sessionId: SESSION,
					journalOrder: true,
					orderIds: ["a"],
					peerJournalSource,
				},
				() => {},
			);
		assert.deepEqual(
			urls.map((url) => url.includes("peer_journal_source=1")),
			[true, false, false, false],
			"only the literal `true` declares the complete contract",
		);
		// Forwarded beside its journal-order opt-in (the wire carries the
		// complete family only under both), and set BEFORE the bounded ids so
		// the relay's own budget has seen it by the time `appendJournalOrderIds`
		// measures what is actually sent.
		assert.ok(urls[0].includes("journal_order=1"));
		assert.ok(
			urls[0].indexOf("peer_journal_source") < urls[0].indexOf("order_ids"),
		);
		relay.dispose();
	} finally {
		globalThis.fetch = original;
	}
});

test("a cloud subscription opens P4's `/events` route with the cloud: id and no local query", async (t) => {
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		urls.push(String(url));
		const source = sseSource(init.signal);
		// P3's opening frames: snapshot then session_status. Body-only is what
		// the renderer receives over IPC (main folds `data:` lines only).
		source.pushRaw(
			`event: snapshot\ndata: ${JSON.stringify({
				type: "snapshot",
				epoch: "e1",
				version: 1,
				session: { id: "cs_abc", status: "provisioning" },
			})}\n\n`,
		);
		source.finish();
		return source.response;
	});
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	t.after(() => relay.dispose());
	const frames = [];
	const end = Promise.withResolvers();
	relay.subscribe(
		{ sessionId: "cloud:cs_abc", sideConversation: true },
		(event) => {
			if (event.kind === "data") frames.push(JSON.parse(event.data));
			else if (event.kind === "error") end.reject(new Error(event.detail));
			else end.resolve();
		},
	);
	await end.promise;
	assert.equal(frames.length, 1);
	assert.equal(frames[0].type, "snapshot");
	assert.equal(urls.length, 1);
	// P4 has no `/v1/desktop/cloud-sessions/{bare}/stream` route (that path
	// 404s); its `/events` route dispatches the `cloud:` prefix to
	// `cloud_session_stream`, and returns before reading local negotiation
	// query params — so none are sent.
	assert.equal(
		urls[0],
		"http://127.0.0.1:9/v1/desktop/sessions/cloud%3Acs_abc/events",
	);
	assert.equal(urls[0].includes("?"), false, "no local negotiation query");
});

test(
	"disposing a cloud subscription closes the HTTP response even while awaiting the next frame",
	{ timeout: 5000 },
	async (t) => {
		const closed = Promise.withResolvers();
		const server = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.on("close", () => closed.resolve());
			res.write('data: {"type":"snapshot","session":{"status":"running"}}\n\n');
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const relay = new DesktopStreamRelay(
			`http://127.0.0.1:${server.address().port}/`,
			"fixture",
		);
		t.after(() => {
			relay.dispose();
			server.closeAllConnections();
			server.close();
		});
		const data = Promise.withResolvers();
		const handle = relay.subscribe(
			{ sessionId: "cloud:cs_abc", sideConversation: true },
			(event) => {
				if (event.kind === "data") data.resolve();
				if (event.kind === "error") data.reject(new Error(event.detail));
			},
		);
		await data.promise;
		relay.unsubscribe(handle.streamId);
		await closed.promise;
	},
);
