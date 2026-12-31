import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/canonical/transcript-reducer"; export * from "./src/renderer/src/features/chat/canonical/journal-order"; export * from "./src/renderer/src/features/chat/canonical/load-older"; export * from "./src/renderer/src/features/chat/canonical/journal-order-repair"; export * from "./src/shared/desktop-contract"; export * from "./src/shared/journal-order-query"; export * from "./src/renderer/src/features/chat/canonical/stranded-hold-order-source";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@shared/i18n": "./src/i18n",
	},
	write: false,
});
const R = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const msg = (id, role = "user", text = id) => ({
	id,
	role,
	content: [{ type: "text", text }],
	tool_calls: [],
});
const row = (id, seq, ts = 100 - seq, payload = msg(id)) => ({
	id,
	type: "message",
	ts,
	payload,
	journal_seq: seq,
});
const page = (entries, generation = "scope-A", extra = {}) => ({
	entries,
	has_more: true,
	cursor_missing: false,
	journal_generation: generation,
	journal_order_state: "ready",
	...extra,
});
const ids = (state) => state.records.map((record) => record.id);
const start = (entries) =>
	R.applyHistoryPage(R.EMPTY_TRANSCRIPT, page(entries), {
		authoritative: true,
	});

test("reverse pages use source positions with backwards/equal timestamps, not arrival", () => {
	let state = start([row("last", 3, 1)]);
	const custom = row("recovery", 1, 99, {
		kind: "custom",
		custom_type: "session_mcp_recovery",
		details: { text: "MCP server connected again" },
	});
	state = R.applyHistoryPage(state, page([custom, row("middle", 2, 99)]), {
		pagedBefore: "last",
	});
	state = R.applyHistoryPage(state, page([row("first", 0, 100)]), {
		pagedBefore: "recovery",
	});
	assert.deepEqual(ids(state), ["first", "recovery", "middle", "last"]);
	assert.equal(state.oldestId, "first");
	state = R.applyHistoryPage(state, page([custom, row("middle", 2, 99)]));
	assert.deepEqual(ids(state), ["first", "recovery", "middle", "last"]);
});

test("a rotation keeps held history above the latest send through every partial order read", () => {
	// The owner's rewrite remints the domain between send and reply. The first
	// read has tail facts, then repairs arrive in separate, non-contiguous chunks.
	const held = [2, 248, 249, 1194, 5328, 6093, 6717];
	const history = held.map((n) => row(String(n), n));
	let state = start(history.slice(-1));
	// An earlier continuation can become an interior page when a later
	// authoritative window spans the entire cut, including the opening row.
	state = R.applyHistoryPage(state, page(history.slice(2, -1)), {
		pagedBefore: "6717",
	});
	state = R.applyHistoryPage(state, page(history), { authoritative: true });
	state = R.appendPendingUser(state, "6725", "new", [], 2000);
	for (const message of [msg("6725"), msg("6728", "assistant")])
		state = R.applyEvent(state, { type: "message_start", message });
	const expected = [...held, 6725, 6728].map(String);
	for (const batch of [
		[1194, 6717, 6725],
		[5328, 6093],
		[2],
		[248, 249],
		[6728],
	]) {
		state = R.applyJournalOrderMetadata(
			state,
			page([row("6725", 7)], "scope-B", {
				journal_ordinals: Object.fromEntries(
					batch.map((n) => [n, expected.indexOf(String(n))]),
				),
			}),
		);
		assert.deepEqual(ids(state), expected, `repair ${batch}`);
	}
	assert.deepEqual(R.journalLookupIds(state), []);
});

test("a filtered replay cannot pin old journal facts behind a live reply", () => {
	let state = start([row("tail", 70)]);
	state = R.applyEvent(state, {
		type: "message_start",
		message: msg("reply", "assistant"),
	});
	state = R.applyEvent(state, {
		type: "history_delta",
		messages: [msg("opening"), msg("old")],
	});
	state = R.applyJournalOrderMetadata(
		state,
		page([], "scope-A", {
			journal_ordinals: { opening: 0, old: 1 },
		}),
	);
	assert.deepEqual(ids(state), ["opening", "old", "tail", "reply"]);
	assert.deepEqual(R.journalLookupIds(state), ["reply"]);
});

test("quiet off-page echo heals from metadata only, survives seal/RPC failure, images stay on id", () => {
	let state = start([row("before", 0, 0.1)]);
	state = R.appendPendingUser(
		state,
		"send",
		"own send",
		[{ data: "QQ==", mimeType: "image/png" }],
		1000,
	);
	state = R.applyHistoryPage(state, page([row("newer", 3, 50)]));
	assert.equal(
		state.records.find((record) => record.id === "send").provisional,
		true,
	);
	const image = state.records.find((record) => record.id === "send").images;
	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "scope-A",
		rows: [{ id: "send", journal_seq: 1, role: "user" }],
	});
	assert.deepEqual(ids(state), ["before", "send", "newer"]);
	const send = state.records.find((record) => record.id === "send");
	assert.equal(send.provisional, undefined);
	assert.equal(send.local, undefined);
	assert.equal(send.images, image);
	assert.equal(R.removeLocalRecord(state, "send"), state);
	assert.equal(R.sealDisjointBlock(state, { id: "newer", ts: 50000 }), state);
});

const startWithUnplacedRow = () =>
	R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		page([row("before", undefined, 0)], "scope-A", {
			journal_order_state: "building",
		}),
		{ authoritative: true },
	);

for (const noteFirst of [false, true]) {
	test(`a renderer-only note ${noteFirst ? "behind a source row" : "at the tail"} cannot hold a confirmed send`, () => {
		let state = startWithUnplacedRow();
		const note = (next) =>
			R.appendLocalNote(next, "Local move receipt", "info");
		if (noteFirst) state = note(state);
		state = R.applyEvent(state, {
			type: "message_end",
			message: msg("live", "assistant"),
		});
		if (!noteFirst) state = note(state);
		state = R.appendPendingUser(state, "sent", "Just sent", []);
		state = R.applyHistoryPage(state, page([row("sent", 102)]));
		assert.deepEqual(
			ids(state).filter((id) => id === "live" || id === "sent"),
			["live", "sent"],
			"the real row is still unresolved; its position must not be abandoned",
		);

		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: [{ id: "live", journal_seq: 100 }],
		});
		assert.deepEqual(
			ids(state).filter((id) => id === "before" || id === "sent"),
			["before", "sent"],
			"walking past the note still waits for a real row behind it",
		);
		state = R.applyHistoryPage(
			state,
			page([row("queued", 101), row("sent", 102)]),
			{ authoritative: true },
		);
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: [{ id: "before", journal_seq: 99 }],
		});
		assert.deepEqual(
			state.records.filter(({ kind }) => kind !== "notice").map(({ id }) => id),
			["before", "live", "queued", "sent"],
			"owner order wins once all real predecessors have coordinates",
		);
	});
}

for (const throughSourceRow of [false, true]) {
	test(`reusing a compose slot cannot move a confirmed send ${throughSourceRow ? "behind a stable row" : "that followed the old compose"}`, () => {
		const compose = (tool_call_id, supersedes_tool_call_id) => ({
			type: "tool_call_compose",
			tool_call_id,
			tool_name: "read",
			argument_bytes: 12,
			supersedes_tool_call_id,
		});
		let state = R.applyEvent(startWithUnplacedRow(), compose("compose:0"));
		if (throughSourceRow) {
			state = R.applyEvent(state, {
				type: "message_start",
				message: msg("live", "assistant", ""),
			});
			state = R.applyEvent(state, {
				type: "message_end",
				message: msg("live", "assistant", "Earlier live message"),
			});
		}
		state = R.appendPendingUser(state, "sent", "Just sent", []);
		if (throughSourceRow) {
			// Learn the stable row's fact while it still follows the first call.
			// A subsequent page cannot restamp a row that already has an ordinal.
			state = R.applyEvent(state, {
				type: "journal_order_ready",
				journal_generation: "scope-A",
				rows: [{ id: "live", journal_seq: 7 }],
			});
		}
		state = R.applyEvent(state, compose("real-0", "compose:0"));
		assert.equal(state.index.has("tool:compose:0"), false);
		assert.ok(state.index.has("tool:real-0"));
		state = R.applyHistoryPage(
			state,
			page([row("sent", 8), row("answer", 9, 0, msg("answer", "assistant"))]),
		);
		const whileUnresolved = ids(state).filter(
			(id) => id === "before" || id === "sent",
		);
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: [{ id: "before", journal_seq: 6 }],
		});
		const exchange = () =>
			ids(state).filter((id) => id === "sent" || id === "answer");
		assert.deepEqual(exchange(), ["sent", "answer"]);
		state = R.applyEvent(state, compose("compose:0"));
		assert.ok(state.index.has("tool:compose:0"));
		assert.deepEqual(
			exchange(),
			["sent", "answer"],
			"a different call cannot revoke known order",
		);
		assert.deepEqual(
			whileUnresolved,
			["before", "sent"],
			"bypassing the slot must not abandon a real unresolved predecessor",
		);
	});
}

test("a peer order fact cannot move a later message ahead of a compose arrival", () => {
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		page([row("before", undefined, 0)], "scope-A", {
			journal_order_state: "building",
		}),
		{ authoritative: true, peerSource: true },
	);
	state = R.applyEvent(state, {
		type: "tool_call_compose",
		tool_call_id: "compose:0",
		tool_name: "read",
		argument_bytes: 12,
	});
	state = R.applyEvent(state, {
		type: "message_end",
		message: msg("later", "assistant"),
	});
	const arrivalOrder = ["before", "tool:compose:0", "later"];
	assert.deepEqual(ids(state), arrivalOrder);

	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "scope-A",
		rows: [{ id: "later", journal_seq: 8 }],
	});
	assert.deepEqual(
		ids(state),
		arrivalOrder,
		"the later fact must not jump the gap",
	);

	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "scope-A",
		rows: [{ id: "before", journal_seq: 6 }],
	});
	assert.deepEqual(ids(state), arrivalOrder);
});

test("answer photos settle once in citation order, through a live seed and the journal", () => {
	const text =
		"[Sky](https://example.org/sky) or [Sand](https://example.org/sand)";
	const photo = {
		kind: "image",
		attachment: "a".repeat(32),
		content_type: "image/jpeg",
		name: "Sky",
		width: 1500,
		height: 2000,
		size_bytes: 125000,
	};
	const second = { ...photo, attachment: "b".repeat(32), name: "Sand" };
	const message = msg("answer", "assistant", text);
	const entries = [row("question", 0)];
	const live = {
		type: "message_end",
		message: {
			...message,
			content: [...message.content, { ...photo, type: "artifact" }, second],
		},
	};
	const pending = R.applyEvent(start(entries), {
		type: "message_start",
		message: msg("answer", "assistant", ""),
	});
	assert.equal(pending.records.at(-1).images, undefined);
	const settled = R.applyEvent(pending, live);
	const { images } = settled.records.at(-1);
	assert.deepEqual(
		images.map((image) => image.name),
		["Sky", "Sand"],
	);
	assert.deepEqual(
		images.map((image) => image.attachment),
		[photo.attachment, second.attachment],
	);
	assert.equal(images[0].mimeType, photo.content_type);
	assert.equal(images[0].width, photo.width);
	assert.equal(images[0].height, photo.height);
	assert.equal(images[0].sizeBytes, photo.size_bytes);
	assert.equal(images[0].sourceUrl, null);
	assert.equal(images[0].data, null);
	const seeded = R.applyLiveSeed(start(entries), {
		streaming: true,
		generation: 1,
		live_events: [live],
	});
	assert.deepEqual(seeded.records.at(-1).images, images);
	const durable = row("answer", 1, 101, {
		...message,
		content: [{ text }, photo, second],
	});
	for (const state of [settled, seeded, start([...entries, durable])]) {
		const reloaded = R.applyHistoryPage(state, page([durable]));
		assert.deepEqual(ids(reloaded), ["question", "answer"]);
		const answer = reloaded.records.at(-1);
		assert.equal(answer.text, text);
		assert.deepEqual(answer.images, images);
		assert.equal(answer.images, state.records.at(-1).images);
	}
});

test("older prose, inline pictures, URLs and tool narration don't create answer photos", () => {
	const answer = msg("answer", "assistant", "Plain answer");
	const image = { kind: "image", attachment: "f".repeat(32) };
	const source_url = "https://example.org/image.png";
	for (const message of [
		answer,
		{
			...answer,
			content: [
				...answer.content,
				{ type: "image", data: "QQ==" },
				{ attachment: image.attachment, mime_type: "image/png" },
				{ kind: "image", source_url },
				{ ...image, source_url },
				{ ...image, attachment: source_url },
				{ ...image, kind: "video" },
			],
		},
		{
			...answer,
			content: [...answer.content, image],
			tool_calls: [{ id: "call", name: "read" }],
		},
	]) {
		const state = R.applyEvent(R.EMPTY_TRANSCRIPT, {
			type: "message_end",
			message,
		});
		for (const source of [state, start([row("answer", 0, 99, message)])]) {
			assert.equal(source.records[0].text, "Plain answer");
			assert.equal("images" in source.records[0], false);
		}
	}
});

test("same-id live payload update cannot erase proven position or move sender/body to another row", () => {
	let state = start([
		row("a", 0, 3, msg("a", "assistant", "old")),
		row("b", 1, 2),
	]);
	state = R.applyEvent(
		state,
		{ type: "message_end", message: msg("a", "assistant", "richer") },
		900000,
	);
	assert.deepEqual(ids(state), ["a", "b"]);
	assert.equal(state.records[0].text, "richer");
	assert.equal(state.records[0].journalSeq, 0);
	assert.equal(state.records[0].journalGeneration, "scope-A");
});

test("wrong non-authoritative domain mutates no payload/cursor; authority remints revision", () => {
	let state = start([row("a", 0)]);
	const revision = state.orderRevision;
	const next = R.applyHistoryPage(state, page([row("intruder", 0)], "scope-B"));
	assert.equal(next.records, state.records);
	assert.equal(next.oldestId, state.oldestId);
	assert.equal(next.journalGeneration, "scope-A");
	assert.equal(next.orderNeedsReconcile, true);
	state = R.applyHistoryPage(next, page([row("b", 0)], "scope-B"), {
		authoritative: true,
		orderRead: R.journalOrderRead(next),
	});
	assert.equal(state.journalGeneration, "scope-B");
	assert.ok(state.orderRevision > revision);
	assert.equal(state.orderNeedsReconcile, false);
	// Old-domain record coordinates are retained as historical facts, but cannot
	// rank in the current confirmed class without a new same-domain proof.
	assert.equal(
		state.records.find((record) => record.id === "a").journalGeneration,
		"scope-A",
	);
});

test("same-conversation old-revision load-older result is stale at await and commit", async () => {
	let state = start([row("tail", 5)]);
	let release;
	const pending = new Promise((resolve) => {
		release = resolve;
	});
	const loader = R.createOlderLoader();
	const request = loader.load("same-session", {
		getTranscript: () => state,
		readPage: () => pending,
		isCurrent: () => true,
		commit: (update) => {
			state = update(state);
			return state;
		},
	});
	state = R.applyHistoryPage(state, page([row("replacement", 0)], "scope-B"), {
		authoritative: true,
	});
	release(page([row("late-old", 4)]));
	assert.equal((await request).kind, "stale");
	assert.ok(!ids(state).includes("late-old"));
});

const supplement = (id, seq, anchor, version, state = "done") => ({
	id,
	type: "custom",
	ts: 300 - seq,
	journal_seq: seq,
	payload: {
		custom_type: "supplement_v1",
		details: {
			anchor,
			job: "synthetic-job",
			version,
			state,
			files: [],
			components: [],
			error: "",
			at: 200,
		},
	},
});

test("tool and supplement keep own coordinates while placed at the causal owner", () => {
	const owner = row("owner", 1, 100, {
		...msg("owner", "assistant"),
		tool_calls: [{ id: "call", function: { name: "bash", arguments: "{}" } }],
	});
	let state = start([
		row("later", 2, 1),
		row("result", 5, 0, {
			...msg("result", "tool"),
			tool_call_id: "call",
			name: "bash",
		}),
		supplement("supp-new", 6, "owner", 2),
	]);
	state = R.applyHistoryPage(state, page([owner]), { pagedBefore: "later" });
	assert.deepEqual(ids(state), [
		"owner",
		"tool:call",
		"supplement:owner",
		"later",
	]);
	const tool = state.records.find((r) => r.kind === "tool");
	assert.equal(tool.sourceEntryId, "result");
	assert.equal(tool.journalSeq, 5);
	const block = state.records.find((r) => r.kind === "supplement");
	assert.equal(block.sourceEntryId, "supp-new");
	assert.equal(block.journalSeq, 6);
	state = R.applyHistoryPage(
		state,
		page([supplement("supp-old", 3, "owner", 1, "queued")]),
		{ pagedBefore: "owner" },
	);
	const after = state.records.find((r) => r.kind === "supplement");
	assert.equal(after.version, 2);
	assert.equal(after.sourceEntryId, "supp-new");
	assert.equal(after.journalSeq, 6);
});

test("legacy/building omission keeps authority and transitive mixed admission has no clock lane", () => {
	let state = start([row("first", 0, 200), row("last", 3, 1)]);
	state = R.applyEvent(
		state,
		{ type: "message_end", message: msg("unknown", "assistant") },
		-999,
	);
	state = R.applyHistoryPage(state, {
		entries: [row("first", undefined, 900)],
		has_more: true,
		cursor_missing: false,
	});
	state = R.applyHistoryPage(state, page([row("middle", 2, 100)]));
	assert.deepEqual(ids(state), ["first", "middle", "last", "unknown"]);
	assert.equal(state.journalGeneration, "scope-A");
	assert.equal(state.records[0].journalSeq, 0);
	assert.equal(state.records.at(-1).journalSeq, undefined);
});

const repairDeps = (getState, setState, read) => ({
	getTranscript: getState,
	isCurrent: () => true,
	read,
	page: (response) => response,
	lookupPath: "/v1/desktop/sessions/aaaaaaaaaaaa",
	commit: (response, revision, orderRead) => {
		if (R.currentOrderRevision(getState()) === revision)
			setState(R.applyJournalOrderMetadata(getState(), response, orderRead));
	},
});

test("journal repair seals only IDs the actual endpoint sends, with every inline UI, order_only, and peer flag", async () => {
	for (const [kind, peer, allowOrderOnly] of [
		["authority", false, true],
		["authority", false, false],
		["authority", true, true],
		["lookup", true, true],
		["payload", true, true],
	]) {
		for (const login of [true, false]) {
			const backlog = Array.from({ length: 837 }, (_, i) =>
				String(i).padStart(i % 7 ? 32 : 36, "0"),
			);
			const sent = [];
			const plan = R.journalRepairPlan(
				kind,
				"aaaaaaaaaaaa",
				login,
				peer,
				"domain-A",
				allowOrderOnly,
			);
			while (sent.length < backlog.length) {
				const orderIds = R.journalOrderIdBatch(
					backlog.slice(sent.length),
					plan.path,
					plan.query,
				);
				assert.ok(orderIds.length);
				const { path } = R.desktopEndpoint({ ...plan.request, orderIds });
				assert.ok(Buffer.byteLength(path) <= R.JOURNAL_ORDER_QUERY_BYTES);
				const query = new URL(path, "http://test.invalid").searchParams;
				assert.equal(
					query.has("inline_ui_provider_login"),
					login && kind !== "lookup",
				);
				const expectsOrderOnly =
					kind === "authority" && !peer && allowOrderOnly;
				assert.equal(plan.orderOnly, expectsOrderOnly);
				assert.equal(query.has("order_only"), expectsOrderOnly);
				if (expectsOrderOnly) {
					assert.equal(query.get("order_only"), "1");
					assert.ok(
						path.indexOf("journal_order=1&order_only=1") <
							path.indexOf("order_ids="),
						path,
					);
				}
				assert.equal(query.has("peer_journal_source"), peer);
				assert.deepEqual(query.getAll("order_ids"), orderIds);
				sent.push(...orderIds);
			}
			assert.deepEqual(sent, backlog);
		}
	}
});

test("local authority repair converges identically on order_only=1 minimal snapshots and legacy full snapshots", async () => {
	const sessionId = "aaaaaaaaaaaa";
	const buildInitialState = () => {
		let s = R.applyHistoryPage(R.EMPTY_TRANSCRIPT, {
			entries: [row("cached-0", undefined, 10), row("cached-1", undefined, 20)],
			has_more: true,
			cursor_missing: false,
		});
		s = R.applyHistoryPage(s, page([row("tail", 20, 100)]), {
			authoritative: true,
		});
		s = R.appendPendingUser(s, "pending-send", "user send", [], 200);
		s = R.applyEvent(s, {
			type: "message_start",
			message: msg("live-reply", "assistant", "assistant reply"),
		});
		return { ...s, orderNeedsReconcile: true };
	};

	const serverOrdinals = {
		"cached-0": 1,
		"cached-1": 5,
		tail: 20,
		"pending-send": 21,
		"live-reply": 22,
	};

	const runMode = async (mode) => {
		let state = buildInitialState();
		const dispatchedPaths = [];
		const outcome = await R.repairJournalOrder({
			getTranscript: () => state,
			isCurrent: () => true,
			lookupPath: `/v1/desktop/sessions/${sessionId}`,
			sweep: (current, _attempted, sweepOptions) =>
				R.journalRepairPlan(
					"authority",
					sessionId,
					true,
					false,
					current.journalGeneration,
					sweepOptions?.allowOrderOnly !== false &&
						R.canUseOrderOnlyAuthority(current),
				),
			read: async (orderIds, kind, readOptions) => {
				assert.equal(kind, "authority");
				const { request } = R.journalRepairPlan(
					kind,
					sessionId,
					true,
					false,
					state.journalGeneration,
					readOptions?.orderOnly === true && R.canUseOrderOnlyAuthority(state),
				);
				const endpoint = R.desktopEndpoint({ ...request, orderIds });
				dispatchedPaths.push(endpoint.path);
				const ordinals = Object.fromEntries(
					orderIds
						.filter((id) => Object.hasOwn(serverOrdinals, id))
						.map((id) => [id, serverOrdinals[id]]),
				);
				if (mode === "order_only") {
					return {
						session_id: sessionId,
						epoch: "ep-1",
						seq: 4,
						type: "snapshot",
						payload: {
							frontend: {
								state_version: 2,
								epoch: "ep-1",
								sequence: 4,
								snapshot: {
									state_version: 2,
									session_id: sessionId,
									epoch: "ep-1",
									sequence: 4,
								},
							},
							history: {
								entries: [],
								has_more: false,
								cursor_missing: false,
								journal_order_state: "ready",
								journal_generation: "scope-A",
								journal_ordinals: ordinals,
								journal_missing_ids: [],
								reconcile: false,
							},
							cold: false,
							cold_reason: null,
							attaching: false,
							temporary: null,
						},
					};
				}
				// Legacy server: ignores order_only=1 and returns a full snapshot with entries.
				return {
					session_id: sessionId,
					epoch: "ep-1",
					seq: 4,
					type: "snapshot",
					payload: {
						frontend: {
							state_version: 2,
							epoch: "ep-1",
							sequence: 4,
							snapshot: {
								state_version: 2,
								session_id: sessionId,
								epoch: "ep-1",
								sequence: 4,
								model: "claude-sonnet-4-5",
								status: "idle",
							},
						},
						history: {
							entries: [
								row("cached-0", 1, 10),
								row("cached-1", 5, 20),
								row("tail", 20, 100),
							],
							has_more: true,
							cursor_missing: false,
							journal_order_state: "ready",
							journal_generation: "scope-A",
							journal_ordinals: ordinals,
							journal_missing_ids: [],
						},
					},
				};
			},
			page: (frame) => frame.payload.history,
			commit: (frame, revision, orderRead) => {
				if (R.currentOrderRevision(state) === revision) {
					state = R.applyJournalOrderMetadata(
						state,
						frame.payload.history,
						orderRead,
					);
				}
			},
		});
		return { outcome, state, dispatchedPaths };
	};

	const fast = await runMode("order_only");
	const legacy = await runMode("legacy");

	assert.equal(fast.outcome.kind, "complete");
	assert.equal(legacy.outcome.kind, "complete");
	assert.equal(fast.dispatchedPaths.length, 1);
	assert.deepEqual(fast.dispatchedPaths, legacy.dispatchedPaths);
	assert.ok(
		fast.dispatchedPaths[0].includes("journal_order=1&order_only=1&order_ids="),
		fast.dispatchedPaths[0],
	);
	assert.deepEqual(
		fast.outcome.transcript.journalPositions,
		legacy.outcome.transcript.journalPositions,
	);
	assert.deepEqual(ids(fast.outcome.transcript), [
		"cached-0",
		"cached-1",
		"tail",
		"pending-send",
		"live-reply",
	]);
	assert.deepEqual(
		ids(fast.outcome.transcript),
		ids(legacy.outcome.transcript),
	);
	assert.equal(fast.outcome.transcript.journalGeneration, "scope-A");
	assert.equal(fast.outcome.transcript.orderNeedsReconcile, false);
	assert.deepEqual(R.journalLookupIds(fast.outcome.transcript), []);
});

test("BLOCKER-1: unbound durable live tool disables orderOnly and keeps live rows ordered on generation install", async () => {
	const sessionId = "aaaaaaaaaaaa";
	// Start on a cold/building index with an initial user row.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [row("u-0", undefined, 1)],
			has_more: false,
			cursor_missing: false,
			journal_order_state: "building",
		},
		{ authoritative: true },
	);
	// Ephemeral nested eval sub-call and reusable compose slot do NOT block orderOnly.
	const withEphemeralOnly = R.applyEvent(
		R.applyEvent(state, {
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 12,
		}),
		{
			type: "tool_execution_start",
			tool_call_id: "outer:0123456789abcdef0123456789abcdef",
			tool_name: "read",
			args: { path: "README.md" },
		},
	);
	assert.equal(R.canUseOrderOnlyAuthority(withEphemeralOnly), true);

	// Live turn with an unbound durable tool (`tool:call-1`) followed by a-2,
	// provisional u-next, and a-3 (matching the Wave 1 BLOCKER-1 reproduction).
	state = R.applyEvent(state, {
		type: "message_start",
		message: {
			id: "a-1",
			role: "assistant",
			content: [],
			tool_calls: [{ id: "call-1", name: "read", arguments: {} }],
		},
	});
	state = R.applyEvent(state, {
		type: "tool_execution_start",
		tool_call_id: "call-1",
		tool_name: "read",
		args: { path: "file.txt" },
	});
	state = R.applyEvent(state, {
		type: "tool_execution_end",
		tool_call_id: "call-1",
		tool_name: "read",
		result: "ok",
		is_error: false,
	});
	state = R.applyEvent(state, {
		type: "message_start",
		message: msg("a-2", "assistant", "mid"),
	});
	state = R.appendPendingUser(state, "u-next", "follow-up", [], 50);
	state = R.applyEvent(state, {
		type: "message_start",
		message: msg("a-3", "assistant", "finish"),
	});
	// Non-authoritative journal_order_ready under a fresh generation drops
	// event.rows and marks orderNeedsReconcile: true.
	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "gen-1",
		rows: [
			{ id: "u-0", journal_seq: 0, role: "user" },
			{ id: "a-1", journal_seq: 1, role: "assistant" },
			{
				id: "e-tool-1",
				journal_seq: 2,
				role: "tool",
				tool_call_id: "call-1",
			},
			{ id: "a-2", journal_seq: 3, role: "assistant" },
			{ id: "a-3", journal_seq: 4, role: "assistant" },
			{ id: "u-next", journal_seq: 5, role: "user" },
		],
	});
	assert.equal(state.orderNeedsReconcile, true);
	assert.equal(
		R.canUseOrderOnlyAuthority(state),
		false,
		"unbound durable live tool must disable orderOnly",
	);

	const dispatched = [];
	const outcome = await R.repairJournalOrder({
		getTranscript: () => state,
		isCurrent: () => true,
		lookupPath: `/v1/desktop/sessions/${sessionId}`,
		sweep: (current, _attempted, sweepOptions) =>
			R.journalRepairPlan(
				"authority",
				sessionId,
				true,
				false,
				current.journalGeneration,
				sweepOptions?.allowOrderOnly !== false &&
					R.canUseOrderOnlyAuthority(current),
			),
		read: async (orderIds, kind, readOptions) => {
			const { request } = R.journalRepairPlan(
				kind,
				sessionId,
				true,
				false,
				state.journalGeneration,
				readOptions?.orderOnly === true && R.canUseOrderOnlyAuthority(state),
			);
			const { path } = R.desktopEndpoint({ ...request, orderIds });
			dispatched.push({ path, orderOnly: request.orderOnly === true });
			assert.equal(
				path.includes("order_only"),
				false,
				`must fetch full snapshot while tool:call-1 lacks sourceEntryId: ${path}`,
			);
			return page(
				[
					row("u-0", 0, 1),
					row("a-1", 1, 2, {
						id: "a-1",
						role: "assistant",
						content: [],
						tool_calls: [{ id: "call-1", name: "read", arguments: {} }],
					}),
					{
						id: "e-tool-1",
						type: "message",
						ts: 3,
						journal_seq: 2,
						payload: {
							id: "e-tool-1",
							role: "tool",
							tool_call_id: "call-1",
							tool_name: "read",
							content: [{ type: "text", text: "ok" }],
						},
					},
					row("a-2", 3, 4, msg("a-2", "assistant", "mid")),
					row("a-3", 4, 5, msg("a-3", "assistant", "finish")),
					row("u-next", 5, 6, msg("u-next", "user", "follow-up")),
				],
				"gen-1",
				{
					journal_ordinals: {
						"u-0": 0,
						"a-1": 1,
						"a-2": 3,
						"a-3": 4,
						"u-next": 5,
					},
				},
			);
		},
		page: (response) => response,
		commit: (response, revision, orderRead) => {
			if (R.currentOrderRevision(state) === revision) {
				state = R.applyJournalOrderMetadata(state, response, orderRead);
			}
		},
	});

	assert.equal(outcome.kind, "complete");
	assert.equal(dispatched.length, 1);
	assert.equal(dispatched[0].orderOnly, false);
	assert.equal(outcome.transcript.orderNeedsReconcile, false);
	assert.equal(outcome.transcript.journalGeneration, "gen-1");
	const tool = outcome.transcript.records.find((r) => r.id === "tool:call-1");
	assert.equal(tool.sourceEntryId, "e-tool-1");
	assert.equal(tool.journalSeq, 2);
	assert.deepEqual(ids(outcome.transcript), [
		"u-0",
		"a-1",
		"tool:call-1",
		"a-2",
		"a-3",
		"u-next",
	]);
	// Once every durable tool has bound sourceEntryId, orderOnly is re-enabled.
	assert.equal(R.canUseOrderOnlyAuthority(outcome.transcript), true);
});

test("BLOCKER-2: local orderOnly authority returning building falls back once to full GET without looping", async () => {
	const sessionId = "aaaaaaaaaaaa";
	const makeBuildingState = () => {
		const s = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [row("cached-0", undefined, 10)],
				has_more: false,
				cursor_missing: false,
				journal_order_state: "building",
			},
			{ authoritative: true },
		);
		return { ...s, orderNeedsReconcile: true };
	};

	// (a) order_only=1 returns building -> falls back once to non-order_only -> ready.
	{
		let state = makeBuildingState();
		const dispatched = [];
		const outcome = await R.repairJournalOrder({
			getTranscript: () => state,
			isCurrent: () => true,
			lookupPath: `/v1/desktop/sessions/${sessionId}`,
			sweep: (current, _attempted, sweepOptions) =>
				R.journalRepairPlan(
					"authority",
					sessionId,
					true,
					false,
					current.journalGeneration,
					sweepOptions?.allowOrderOnly !== false &&
						R.canUseOrderOnlyAuthority(current),
				),
			read: async (orderIds, kind, readOptions) => {
				const { request } = R.journalRepairPlan(
					kind,
					sessionId,
					true,
					false,
					state.journalGeneration,
					readOptions?.orderOnly === true && R.canUseOrderOnlyAuthority(state),
				);
				const { path } = R.desktopEndpoint({ ...request, orderIds });
				dispatched.push({
					path,
					orderOnly: request.orderOnly === true,
				});
				if (dispatched.length === 1) {
					return {
						entries: [],
						has_more: false,
						cursor_missing: false,
						journal_order_state: "building",
						reconcile: false,
					};
				}
				return page([row("cached-0", 0, 10)], "scope-A", {
					journal_ordinals: { "cached-0": 0 },
				});
			},
			page: (response) => response,
			commit: (response, revision, orderRead) => {
				if (R.currentOrderRevision(state) === revision) {
					state = R.applyJournalOrderMetadata(state, response, orderRead);
				}
			},
		});
		assert.equal(outcome.kind, "complete");
		assert.deepEqual(
			dispatched.map((d) => d.orderOnly),
			[true, false],
		);
		assert.equal(dispatched[0].path.includes("order_only=1"), true);
		assert.equal(dispatched[1].path.includes("order_only"), false);
		assert.equal(outcome.transcript.journalGeneration, "scope-A");
		assert.equal(outcome.transcript.orderNeedsReconcile, false);
		assert.equal(outcome.transcript.records[0].journalSeq, 0);
	}

	// (b) order_only=1 returns building -> falls back once to non-order_only ->
	// still building -> cleanly yields waiting without looping.
	{
		let state = makeBuildingState();
		const dispatched = [];
		const outcome = await R.repairJournalOrder({
			getTranscript: () => state,
			isCurrent: () => true,
			lookupPath: `/v1/desktop/sessions/${sessionId}`,
			sweep: (current, _attempted, sweepOptions) =>
				R.journalRepairPlan(
					"authority",
					sessionId,
					true,
					false,
					current.journalGeneration,
					sweepOptions?.allowOrderOnly !== false &&
						R.canUseOrderOnlyAuthority(current),
				),
			read: async (orderIds, kind, readOptions) => {
				const { request } = R.journalRepairPlan(
					kind,
					sessionId,
					true,
					false,
					state.journalGeneration,
					readOptions?.orderOnly === true && R.canUseOrderOnlyAuthority(state),
				);
				const { path } = R.desktopEndpoint({ ...request, orderIds });
				dispatched.push({
					path,
					orderOnly: request.orderOnly === true,
				});
				return {
					entries: [],
					has_more: false,
					cursor_missing: false,
					journal_order_state: "building",
					reconcile: false,
				};
			},
			page: (response) => response,
			commit: (response, revision, orderRead) => {
				if (R.currentOrderRevision(state) === revision) {
					state = R.applyJournalOrderMetadata(state, response, orderRead);
				}
			},
		});
		assert.equal(outcome.kind, "waiting");
		assert.deepEqual(
			dispatched.map((d) => d.orderOnly),
			[true, false],
			"must fall back exactly once to arm server SSE wake, then wait",
		);
		assert.equal(dispatched[0].path.includes("order_only=1"), true);
		assert.equal(dispatched[1].path.includes("order_only"), false);
	}

	// (c) Negative controls: peer authority returning building and local orderOnly
	// returning unsupported must NOT trigger the orderOnly building fallback.
	for (const [peer, orderState] of [
		[true, "building"],
		[false, "unsupported"],
	]) {
		let state = makeBuildingState();
		let calls = 0;
		const outcome = await R.repairJournalOrder({
			getTranscript: () => state,
			isCurrent: () => true,
			lookupPath: `/v1/desktop/sessions/${sessionId}`,
			sweep: (current, _attempted, sweepOptions) =>
				R.journalRepairPlan(
					"authority",
					sessionId,
					true,
					peer,
					current.journalGeneration,
					sweepOptions?.allowOrderOnly !== false &&
						R.canUseOrderOnlyAuthority(current),
				),
			read: async () => {
				calls++;
				return {
					entries: [],
					has_more: false,
					cursor_missing: false,
					journal_order_state: orderState,
					reconcile: false,
				};
			},
			page: (response) => response,
			commit: (response, revision, orderRead) => {
				if (R.currentOrderRevision(state) === revision) {
					state = R.applyJournalOrderMetadata(state, response, orderRead);
				}
			},
		});
		assert.equal(outcome.kind, "waiting");
		assert.equal(
			calls,
			1,
			`peer=${peer} state=${orderState} must not fall back`,
		);
	}
});

test("more than 512 cached identities resolve in bounded same-domain batches; missing IDs do not spin", async () => {
	let state = R.applyHistoryPage(R.EMPTY_TRANSCRIPT, {
		entries: Array.from({ length: 1030 }, (_, i) =>
			row(`cache-${i}`, undefined),
		),
		has_more: false,
		cursor_missing: false,
	});
	state = R.applyHistoryPage(state, page([row("tail", 2000)]), {
		authoritative: true,
	});
	const calls = [];
	await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async (requested) => {
				calls.push(requested);
				return page([], "scope-A", {
					journal_ordinals: Object.fromEntries(
						requested
							.filter((id) => id !== "cache-17")
							.map((id) => [id, Number(id.slice(6))]),
					),
					journal_missing_ids: requested.includes("cache-17")
						? ["cache-17"]
						: [],
				});
			},
		),
	);
	assert.ok(calls.length > 2);
	for (const call of calls) {
		const endpoint = R.desktopEndpoint({
			op: "sessions.get",
			sessionId: "aaaaaaaaaaaa",
			journalOrder: true,
			orderIds: call,
		});
		assert.ok(Buffer.byteLength(endpoint.path) <= R.JOURNAL_ORDER_QUERY_BYTES);
		assert.ok(call.length <= 512);
	}
	assert.equal(new Set(calls.flat()).size, 1030);
	assert.equal(
		state.records.filter((r) => r.journalGeneration === "scope-A").length,
		1030,
	);
	assert.equal(
		state.records.find((r) => r.id === "cache-1029").journalSeq,
		1029,
	);
	assert.deepEqual(R.journalLookupIds(state), ["cache-17"]);
});

test("cold ready-domain race earns one authoritative quiet read, unsupported never spins", async () => {
	let state = R.applyHistoryPage(R.EMPTY_TRANSCRIPT, {
		entries: [row("send", undefined)],
		has_more: false,
		cursor_missing: false,
		journal_order_state: "building",
	});
	state = { ...state, orderNeedsReconcile: true };
	let calls = 0;
	await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				if (calls === 1) {
					state = R.applyEvent(state, {
						type: "journal_order_ready",
						journal_generation: "cold-domain",
						rows: [{ id: "send", journal_seq: 0 }],
					});
					return {
						entries: [],
						has_more: false,
						cursor_missing: false,
						journal_order_state: "building",
					};
				}
				return page([], "cold-domain", { journal_ordinals: { send: 0 } });
			},
		),
	);
	assert.equal(calls, 2);
	assert.equal(state.records[0].journalSeq, 0);
	assert.equal(state.orderNeedsReconcile, false);
	calls = 0;
	await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				return {
					entries: [],
					has_more: false,
					cursor_missing: false,
					journal_order_state: "unsupported",
				};
			},
		),
	);
	assert.equal(calls, 1);
	assert.equal(state.journalGeneration, "cold-domain");
});

test("repair snapshot rejects same-session old source after await", async () => {
	let state = start([row("present", 0)]);
	let resolve;
	const delayed = new Promise((done) => {
		resolve = done;
	});
	const flight = R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			() => delayed,
		),
	);
	state = R.applyHistoryPage(state, page([row("new-domain", 0)], "scope-B"), {
		authoritative: true,
	});
	const cursor = state.oldestId;
	resolve(page([row("stale", 1)], "scope-A"));
	await flight;
	assert.equal(state.journalGeneration, "scope-B");
	assert.equal(state.oldestId, cursor);
	assert.ok(!ids(state).includes("stale"));
});

test("captured replay offsets include silent rows and overlap; not disjoint page enumeration", () => {
	assert.equal(R.capturedJournalOrdinals.size, 400);
	assert.deepEqual(
		[...R.capturedJournalOrdinals.values()].sort((a, b) => a - b),
		Array.from({ length: 400 }, (_, i) => i + 305),
	);
	assert.equal(
		R.CAPTURED_REPLAY_DOMAIN,
		"synthetic-replay-captured-journal-lines",
	);
});

test("strict IPC old/off/on query shapes and ID bounds", () => {
	for (const op of ["sessions.get", "sessions.history"]) {
		const base = { op, sessionId: "aaaaaaaaaaaa" };
		assert.ok(R.desktopRequestSchema.safeParse(base).success);
		const oldPath = R.desktopEndpoint(base).path;
		assert.ok(!oldPath.includes("journal_order"));
		assert.equal(
			R.desktopEndpoint({ ...base, journalOrder: false, orderIds: ["a"] }).path,
			oldPath,
		);
		const parsed = R.desktopRequestSchema.parse({
			...base,
			journalOrder: true,
			orderIds: ["a", "b"],
		});
		const query = new URL(R.desktopEndpoint(parsed).path, "http://fixture")
			.searchParams;
		assert.equal(query.get("journal_order"), "1");
		assert.deepEqual(query.getAll("order_ids"), ["a", "b"]);
		for (const orderIds of [
			[""],
			["x".repeat(129)],
			Array.from({ length: 513 }, () => "a"),
		])
			assert.equal(
				R.desktopRequestSchema.safeParse({
					...base,
					journalOrder: true,
					orderIds,
				}).success,
				false,
			);
	}
});

test("equal-ms reverse-page sidecar + overlap + unchanged full reread retains source slot", () => {
	const sidecar = {
		id: "sidecar",
		ts: 10.0001,
		type: "message",
		journal_seq: 2,
		payload: {
			kind: "custom",
			custom_type: "session_mcp_recovery",
			details: { text: "sidecar" },
		},
	};
	const message = row("owner", 1, 10.0002);
	let state = start([sidecar]);
	state = R.applyHistoryPage(state, page([row("prior", 0, 50), message]), {
		pagedBefore: "sidecar",
	});
	assert.deepEqual(ids(state), ["prior", "owner", "sidecar"]);
	state = R.applyHistoryPage(state, page([message, sidecar]));
	state = R.applyHistoryPage(
		state,
		page([row("prior", 0, 50), message, sidecar]),
	);
	assert.deepEqual(ids(state), ["prior", "owner", "sidecar"]);
	assert.equal(state.oldestId, "prior");
});

test("ready domain racing an old ready snapshot stays owed and resolves through one new source read", async () => {
	let state = start([row("send", 0)]);
	let calls = 0;
	const outcome = await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				if (calls === 1) {
					state = R.applyEvent(state, {
						type: "journal_order_ready",
						journal_generation: "scope-B",
						rows: [{ id: "send", journal_seq: 9 }],
					});
					return page([], "scope-A");
				}
				return page([], "scope-B", { journal_ordinals: { send: 9 } });
			},
		),
	);
	assert.equal(calls, 2);
	assert.equal(outcome.kind, "complete");
	assert.equal(state.records[0].journalGeneration, "scope-B");
	assert.equal(state.records[0].journalSeq, 9);
	assert.equal(state.orderNeedsReconcile, false);
});

test("repair attempts reset with the authoritative source domain, not a prior domain's missing set", async () => {
	let state = start([row("tail", 1000)]);
	state = R.applyHistoryPage(state, {
		entries: Array.from({ length: 600 }, (_, i) =>
			row(`cache-${i}`, undefined),
		),
		has_more: false,
		cursor_missing: false,
	});
	let calls = 0;
	const batches = [];
	await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async (requested) => {
				calls++;
				batches.push(requested);
				return page([], calls === 1 ? "scope-A" : "scope-B", {
					journal_ordinals: Object.fromEntries(
						requested.map((id) => [
							id,
							id === "tail" ? 1000 : Number(id.slice(6)),
						]),
					),
				});
			},
		),
	);
	assert.equal(state.journalGeneration, "scope-B");
	assert.equal(
		state.records.filter((r) => r.journalGeneration === "scope-B").length,
		601,
	);
	assert.ok(batches.every((ids) => ids.length <= 512));
	assert.ok(calls >= 4);
});

test("load older commit fence rejects a source reset after the awaited result was checked", async () => {
	let state = start([row("tail", 9)]);
	const loader = R.createOlderLoader();
	const result = await loader.load("same-session", {
		getTranscript: () => state,
		isCurrent: () => true,
		readPage: async () => page([row("older", 8)]),
		commit: (update) => {
			state = R.applyHistoryPage(state, page([row("new", 0)], "scope-B"), {
				authoritative: true,
			});
			state = update(state);
			return state;
		},
	});
	assert.equal(result.kind, "stale");
	assert.equal(state.journalGeneration, "scope-B");
	assert.ok(!ids(state).includes("older"));
});

test("building and unsupported first reads never fabricate a source domain or coordinate", () => {
	for (const journal_order_state of [
		"building",
		"unavailable",
		"unsupported",
		undefined,
	]) {
		const state = R.applyHistoryPage(R.EMPTY_TRANSCRIPT, {
			entries: [row("first", undefined)],
			has_more: false,
			cursor_missing: false,
			journal_order_state,
		});
		assert.equal(state.journalGeneration, undefined);
		assert.equal(state.records[0].journalSeq, undefined);
		assert.equal(state.records[0].journalGeneration, undefined);
	}
});

test("legal raw colon IDs heal off-tail metadata without borrowing payload, images or cursor", async () => {
	for (const rawId of [
		"synthetic:raw-send",
		"tool:raw-user",
		"supplement:raw-user",
	]) {
		let state = start([row("tail-before", 0)]);
		state = R.appendPendingUser(
			state,
			rawId,
			"own text",
			[{ data: "QQ==", mimeType: "image/png" }],
			1234,
		);
		state = R.applyHistoryPage(state, page([row("tail-after", 2)]));
		const image = state.records.find((r) => r.id === rawId).images;
		const cursor = state.oldestId;
		const requests = [];
		const outcome = await R.repairJournalOrder(
			repairDeps(
				() => state,
				(next) => {
					state = next;
				},
				async (requested) => {
					requests.push(requested);
					return page(
						[
							row(
								"unrequested-tail",
								100,
								999,
								msg("unrequested-tail", "assistant", "must not be adopted"),
							),
							row(
								rawId,
								1,
								888,
								msg(rawId, "user", "must not replace own text"),
							),
						],
						"scope-A",
						{ journal_ordinals: { [rawId]: 1 } },
					);
				},
			),
		);
		assert.equal(outcome.kind, "complete");
		assert.deepEqual(requests, [[rawId]]);
		const record = state.records.find((r) => r.id === rawId);
		assert.equal(record.journalSeq, 1);
		assert.equal(record.provisional, undefined);
		assert.equal(record.local, undefined);
		assert.equal(record.text, "own text");
		assert.equal(record.images, image);
		assert.equal(state.oldestId, cursor);
		assert.deepEqual(ids(state), ["tail-before", rawId, "tail-after"]);
	}
	// Kind/provenance, not a prefix, separates synthesized keys from legal IDs.
	const base = start([row("raw:cache", undefined)]);
	const virtual = {
		...base,
		records: [
			...base.records,
			{ kind: "tool", id: "tool:virtual" },
			{ kind: "supplement", id: "supplement:virtual" },
			{ kind: "tool", id: "tool:durable", sourceEntryId: "raw:tool" },
		],
	};
	assert.deepEqual(R.journalLookupIds(virtual), ["raw:cache", "raw:tool"]);
});

test("obsolete ready demand before dispatch converges to fresh current authority", async () => {
	let state = start([row("present", 0)]);
	state = R.applyHistoryPage(state, page([row("present", 0)], "scope-B"), {
		authoritative: true,
	});
	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "scope-A",
		rows: [],
	});
	let calls = 0;
	const outcome = await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				return page([], "scope-B");
			},
		),
	);
	assert.equal(calls, 1);
	assert.equal(outcome.kind, "complete");
	assert.equal(state.journalGeneration, "scope-B");
	assert.equal(state.orderWantedGeneration, undefined);
	assert.equal(state.orderNeedsReconcile, false);
});

test("same opaque demand returning during the read is a distinct wake, not predispatch debt", async () => {
	let state = start([row("present", 0)]);
	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "obsolete",
		rows: [],
	});
	let calls = 0;
	const outcome = await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				if (calls === 1) {
					state = R.applyEvent(state, {
						type: "journal_order_ready",
						journal_generation: "other",
						rows: [],
					});
					state = R.applyEvent(state, {
						type: "journal_order_ready",
						journal_generation: "obsolete",
						rows: [],
					});
				}
				return page([], "scope-A");
			},
		),
	);
	assert.equal(calls, 2);
	assert.equal(outcome.kind, "complete");
	assert.equal(state.orderNeedsReconcile, false);
});

test("UUID, max ASCII and encoded Unicode caches continue within bytes and count without losing identities", async () => {
	for (const makeId of [
		(i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		(i) => "a".repeat(125) + String(i).padStart(3, "0"),
		(i) => "漢".repeat(125) + String(i).padStart(3, "0"),
	]) {
		const rawIds = Array.from({ length: 512 }, (_, i) => makeId(i));
		let state = R.applyHistoryPage(R.EMPTY_TRANSCRIPT, {
			entries: rawIds.map((id) => row(id, undefined)),
			has_more: false,
			cursor_missing: false,
		});
		const batches = [];
		const cursor = state.oldestId;
		const outcome = await R.repairJournalOrder(
			repairDeps(
				() => state,
				(next) => {
					state = next;
				},
				async (requested) => {
					batches.push(requested);
					const endpoint = R.desktopEndpoint({
						op: "sessions.get",
						sessionId: "aaaaaaaaaaaa",
						journalOrder: true,
						orderIds: requested,
					});
					assert.ok(
						Buffer.byteLength(endpoint.path) <= R.JOURNAL_ORDER_QUERY_BYTES,
					);
					assert.deepEqual(
						new URL(endpoint.path, "http://host").searchParams.getAll(
							"order_ids",
						),
						requested,
					);
					return page([], "scope-A", {
						journal_ordinals: Object.fromEntries(
							requested.map((id) => [id, rawIds.indexOf(id)]),
						),
					});
				},
			),
		);
		assert.equal(outcome.kind, "complete");
		assert.ok(batches.length > 1);
		assert.equal(batches.flat().length, 512);
		assert.equal(new Set(batches.flat()).size, 512);
		assert.deepEqual(R.journalLookupIds(state), []);
		assert.deepEqual(ids(state), rawIds);
		assert.equal(state.oldestId, cursor);
	}
});

test("generic and same-domain named wakes during ready reads retry IDs missing from the older response", async () => {
	for (const debt of ["none", "generic", "named"]) {
		for (const during of ["generic", "same-domain"]) {
			let state = start([row("before", 0)]);
			state = R.appendPendingUser(
				state,
				"quiet-send",
				"OWN",
				[{ data: "QQ==", mimeType: "image/png" }],
				1234,
			);
			if (debt !== "none")
				state = R.applyEvent(
					state,
					debt === "generic"
						? { type: "journal_order_ready", reconcile: true }
						: {
								type: "journal_order_ready",
								journal_generation: "obsolete",
								rows: [],
							},
				);
			const image = state.records.find((r) => r.id === "quiet-send").images;
			const cursor = state.oldestId;
			const calls = [];
			const outcome = await R.repairJournalOrder(
				repairDeps(
					() => state,
					(next) => {
						state = next;
					},
					async (requested) => {
						calls.push(requested);
						if (calls.length === 1) {
							const prior = state.orderDemand;
							state = R.applyEvent(
								state,
								during === "generic"
									? { type: "journal_order_ready", reconcile: true }
									: {
											type: "journal_order_ready",
											journal_generation: "scope-A",
											rows: [],
										},
							);
							assert.notEqual(state.orderDemand, prior);
							return page([], "scope-A", {
								journal_missing_ids: ["quiet-send"],
							});
						}
						return page([], "scope-A", {
							journal_ordinals: { "quiet-send": 1 },
						});
					},
				),
			);
			assert.deepEqual(
				calls,
				[["quiet-send"], ["quiet-send"]],
				`${debt}/${during}`,
			);
			assert.equal(outcome.kind, "complete");
			assert.equal(state.orderNeedsReconcile, false);
			assert.equal(state.orderDemand, undefined);
			const send = state.records.find((r) => r.id === "quiet-send");
			assert.equal(send.journalSeq, 1);
			assert.equal(send.provisional, undefined);
			assert.equal(send.text, "OWN");
			assert.equal(send.images, image);
			assert.equal(state.oldestId, cursor);
		}
	}
});

test("a continuously changing ready source is bounded per flight without sealing the later demand", async () => {
	let state = start([row("before", 0)]);
	state = R.appendPendingUser(state, "quiet-send", "OWN", [], 1234);
	let calls = 0;
	const outcome = await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async () => {
				calls++;
				state = R.applyEvent(state, {
					type: "journal_order_ready",
					reconcile: true,
				});
				return page([], "scope-A", { journal_missing_ids: ["quiet-send"] });
			},
		),
	);
	assert.equal(calls, 2);
	assert.equal(outcome.kind, "waiting");
	assert.equal(state.orderNeedsReconcile, true);
	assert.ok(state.orderDemand);
	assert.equal(
		state.records.find((r) => r.id === "quiet-send").provisional,
		true,
	);
	const later = await R.repairJournalOrder(
		repairDeps(
			() => state,
			(next) => {
				state = next;
			},
			async (requested) => {
				calls++;
				assert.deepEqual(requested, ["quiet-send"]);
				return page([], "scope-A", { journal_ordinals: { "quiet-send": 1 } });
			},
		),
	);
	assert.equal(calls, 3);
	assert.equal(later.kind, "complete");
	assert.equal(state.orderNeedsReconcile, false);
	assert.equal(state.records.find((r) => r.id === "quiet-send").journalSeq, 1);
});

test("a same-domain authority without a dispatch witness cannot erase newly owed debt", () => {
	let state = start([row("before", 0)]);
	state = R.applyEvent(state, { type: "journal_order_ready", reconcile: true });
	const demand = state.orderDemand;
	state = R.applyHistoryPage(state, page([], "scope-A"), {
		authoritative: true,
	});
	assert.equal(state.orderDemand, demand);
	assert.equal(state.orderNeedsReconcile, true);
});

test("metadata producer retains the established DEV deep-freeze guard and production no-op", async () => {
	for (const DEV of [true, false]) {
		const bundle = await build({
			stdin: {
				contents:
					'export * from "./src/renderer/src/features/chat/canonical/transcript-reducer"; export * from "./src/renderer/src/features/chat/canonical/journal-order";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "esm",
			platform: "node",
			alias: {
				"@shared": "./src/renderer/src/shared",
				"@shared/i18n": "./src/i18n",
			},
			write: false,
			define: { "import.meta.env": JSON.stringify({ DEV }) },
		});
		const M = await import(
			`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
		);
		let state = M.applyHistoryPage(
			M.EMPTY_TRANSCRIPT,
			page([row("before", 0)]),
			{ authoritative: true },
		);
		state = M.appendPendingUser(
			state,
			"own-freeze-send",
			"OWN",
			[{ data: "QQ==", mimeType: "image/png" }],
			1234,
		);
		const prior = state.records.find((r) => r.id === "own-freeze-send");
		const unchanged = state.records.find((r) => r.id === "before");
		state = M.applyJournalOrderMetadata(
			state,
			page([], "scope-A", { journal_ordinals: { "own-freeze-send": 1 } }),
			M.journalOrderRead(state),
		);
		const next = state.records.find((r) => r.id === "own-freeze-send");
		assert.equal(next.images, prior.images);
		assert.equal(
			state.records.find((r) => r.id === "before"),
			unchanged,
		);
		assert.equal(Object.isFrozen(next), DEV);
		assert.equal(Object.isFrozen(next.images), DEV);
		if (DEV) {
			assert.throws(() => {
				next.text = "changed";
			}, TypeError);
			assert.throws(() => {
				next.images.push({ data: "changed", mimeType: "image/png" });
			}, TypeError);
		} else {
			assert.doesNotThrow(() => {
				next.text = "changed";
			});
			assert.doesNotThrow(() => {
				next.images.push({ data: "changed", mimeType: "image/png" });
			});
		}
	}
});

/* ---------------------------------------------------------------------------
 * The complete peer-source contract's consumer half (stage S1): the
 * facts-only lookup, its deliberate non-authority, and the ONE coalesced
 * authoritative read an owed reconcile settles through.
 * ------------------------------------------------------------------------ */

/** An owner metadata answer: the frozen four-key envelope plus source facts. */
const lookupPage = (generation, ordinals = {}, extra = {}) => ({
	entries: [],
	has_more: false,
	cursor_missing: false,
	journal_order_state: "ready",
	journal_generation: generation,
	...(Object.keys(ordinals).length ? { journal_ordinals: ordinals } : {}),
	...extra,
});
/** The loop response shape the peer repair contract declares: `{kind, page}`. */
const asResponse = (kind, pageShape) => ({ kind, page: pageShape });

test("peer declarations carry the exact wire shape; undeclared requests stay byte-identical", () => {
	const authority = R.desktopEndpoint({
		op: "sessions.get",
		sessionId: "aaaaaaaaaaaa",
		journalOrder: true,
		orderIds: ["send"],
		peerJournalSource: true,
	}).path;
	assert.equal(
		authority,
		"/v1/desktop/sessions/aaaaaaaaaaaa?journal_order=1&peer_journal_source=1&order_ids=send",
	);
	// Without the declaration: the request every local conversation has always
	// sent, one byte unchanged by the flag's existence.
	assert.equal(
		R.desktopEndpoint({
			op: "sessions.get",
			sessionId: "aaaaaaaaaaaa",
			journalOrder: true,
			orderIds: ["send"],
		}).path,
		"/v1/desktop/sessions/aaaaaaaaaaaa?journal_order=1&order_ids=send",
	);
	// The facts-only lookup: declaration, purpose and fence in the one order
	// the repair loop budgets against (`journal-order-repair`'s `sweep`).
	const lookup = R.desktopEndpoint({
		op: "sessions.history",
		sessionId: "aaaaaaaaaaaa",
		limit: 100,
		journalOrder: true,
		orderIds: ["send"],
		peerJournalSource: true,
		sourceRead: "metadata",
		expectedJournalGeneration: "scope-A",
	}).path;
	assert.equal(
		lookup,
		"/v1/desktop/sessions/aaaaaaaaaaaa/history?limit=100&journal_order=1&peer_journal_source=1&source_read=metadata&expected_journal_generation=scope-A&order_ids=send",
	);
	assert.ok(Buffer.byteLength(lookup) <= R.JOURNAL_ORDER_QUERY_BYTES);
});

test("a facts-only lookup admits same-domain coordinates without an install, a settle, or a body effect", () => {
	let state = start([row("before", 0, 0.1)]);
	state = R.appendPendingUser(
		state,
		"send",
		"own send",
		[{ data: "QQ==", mimeType: "image/png" }],
		1000,
	);
	state = R.appendPendingUser(state, "unattested", "held", [], 1001);
	const image = state.records.find((record) => record.id === "send").images;
	const held = state.records.find((record) => record.id === "unattested");
	const cursor = state.oldestId;
	const revision = state.orderRevision;
	const next = R.applyPeerSourceFacts(
		state,
		lookupPage("scope-A", { send: 1 }),
		{ authoritative: false },
	);
	const healed = next.records.find((record) => record.id === "send");
	/*
	 * THE FACTS ARE NOT A BODY (complete peer contract, finding 1): the plus one
	 * declared lookup gives the send its same-domain COORDINATE, and neither
	 * releases the hold nor reattests anything — `provisional`/`local` STAY (only
	 * a body-carrying commit, `applyPeerSourcePayload` or an accepted page, ends
	 * the hold and stamps the record). This is the behaviour the architect's RED
	 * reading flipped; the old expectation (hold released on coordinates alone)
	 * belonged to the facts-only S1 that this commit replaces.
	 */
	assert.equal(healed.provisional, true);
	assert.equal(healed.local, true);
	assert.equal(healed.images, image);
	assert.equal(healed.journalSeq, undefined);
	// Same-channel facts DID land: the lookup's coordinate is in the fact map,
	// so the sweep can rank the row without re-asking for its fact.
	assert.equal(next.journalPositions.get("send")?.seq, 1);
	// And the carried, unattested body is now owed for a payload read.
	assert.ok(R.journalBodyOwedIds(next).includes("send"));
	// The answer did not attest "unattested", so its held state is NOT
	// stripped: same record object, hold intact.
	assert.equal(
		next.records.find((record) => record.id === "unattested"),
		held,
	);
	assert.equal(next.oldestId, cursor);
	assert.equal(next.orderRevision, revision);
	assert.equal(next.orderNeedsReconcile, undefined);
});

test("a lookup under a rebuilt source records the debt and never installs; the authority read settles it", () => {
	let state = start([row("present", 0)]);
	state = R.appendPendingUser(state, "send", "own send", [], 1000);
	const records = state.records;
	state = R.applyPeerSourceFacts(
		state,
		{
			entries: [],
			has_more: false,
			cursor_missing: false,
			journal_order_state: "unavailable",
			journal_generation: "scope-B",
			reconcile: true,
		},
		{ authoritative: false },
	);
	// "the generation rides the answer so the client knows a re-read is owed,
	// not as an authority to install": nothing moved.
	assert.equal(state.journalGeneration, "scope-A");
	assert.equal(state.records, records);
	assert.equal(state.orderNeedsReconcile, true);
	assert.equal(state.orderWantedGeneration, "scope-B");
	// The one coalesced authoritative read answers in the wanted domain and
	// settles the demand through its dispatch witness.
	const read = R.journalOrderRead(state);
	state = R.applyHistoryPage(state, page([], "scope-B"), {
		authoritative: true,
		orderRead: read,
	});
	assert.equal(state.journalGeneration, "scope-B");
	assert.equal(state.orderNeedsReconcile, false);
	assert.equal(state.orderWantedGeneration, undefined);
});

test("a reconcile correction with no generation records the generic debt, and never an install", () => {
	let state = start([row("present", 0)]);
	const records = state.records;
	state = R.receiveJournalOrder(
		state,
		{ journal_order_state: "unavailable", reconcile: true },
		[],
		true,
	);
	assert.equal(state.journalMode, true);
	assert.equal(state.orderNeedsReconcile, true);
	assert.equal(state.orderWantedGeneration, undefined);
	assert.notEqual(state.orderDemand, undefined);
	assert.equal(state.journalGeneration, "scope-A");
	assert.equal(state.records, records);
	const demand = state.orderDemand;
	// A byte-identical repeat is not a new fact: same state, same demand
	// object, so the repair loop's stamp cannot mistake it for a wake.
	const repeat = R.receiveJournalOrder(
		state,
		{ journal_order_state: "unavailable", reconcile: true },
		[],
		true,
	);
	assert.equal(repeat, state);
	assert.equal(repeat.orderDemand, demand);
});

/** The loop deps a peer-scoped conversation supplies, mirroring the hook. */
const peerDeps = (getState, setState, read) => ({
	getTranscript: getState,
	isCurrent: () => true,
	read,
	page: (response) => response.page,
	lookupPath: "/v1/desktop/sessions/aaaaaaaaaaaa",
	sweep: (state) => {
		if (state.orderNeedsReconcile === true)
			return {
				kind: "authority",
				path: "/v1/desktop/sessions/aaaaaaaaaaaa",
				query: new URLSearchParams({
					journal_order: "1",
					peer_journal_source: "1",
				}),
			};
		const generation = state.journalGeneration;
		/*
		 * THE THREE-KIND SWEEP (the hook's own): facts first, bodies second, one
		 * kind per iteration. A kind that is fixed to "lookup" would never dispatch
		 * the payload subset - the read that actually admits the body the facts
		 * lookup owed - so the chain would settle coordinates and return, exactly
		 * the defect this cell pins when it goes missing.
		 */
		if (typeof generation !== "string" || generation.length === 0)
			return {
				kind: "none",
				path: "/v1/desktop/sessions/aaaaaaaaaaaa/history",
				query: new URLSearchParams(),
			};
		if (R.journalFactsNeeded(state).length > 0)
			return {
				kind: "lookup",
				path: "/v1/desktop/sessions/aaaaaaaaaaaa/history",
				query: new URLSearchParams({
					limit: "100",
					journal_order: "1",
					peer_journal_source: "1",
					source_read: "metadata",
					expected_journal_generation: generation,
				}),
			};
		if (R.journalBodyOwedIds(state).length > 0)
			return {
				kind: "payload",
				path: "/v1/desktop/sessions/aaaaaaaaaaaa/history",
				query: new URLSearchParams({
					limit: "100",
					journal_order: "1",
					peer_journal_source: "1",
					source_read: "payload",
					expected_journal_generation: generation,
				}),
			};
		return {
			kind: "none",
			path: "/v1/desktop/sessions/aaaaaaaaaaaa/history",
			query: new URLSearchParams(),
		};
	},
	commit: (response, revision, orderRead) => {
		if (R.currentOrderRevision(getState()) !== revision) return;
		/*
		 * THE HOOK'S OWN ROUTING: a peer conversation settles its owed reconcile
		 * through the PEER authoritative commit (`applyPeerSourceFacts` with
		 * `authoritative: true`), never the local metadata commit — the local one
		 * now writes the lane back to local, which would drop the peer debt the
		 * authority read just incurred and cut the chain short. Payload bodies
		 * admit through the subset commit; an ordinary lookup is facts-only.
		 */
		setState(
			response.kind === "authority"
				? R.applyPeerSourceFacts(getState(), response.page, {
						authoritative: true,
						orderRead,
					})
				: response.kind === "payload"
					? R.applyPeerSourcePayload(getState(), response.page, orderRead)
					: R.applyPeerSourceFacts(getState(), response.page, {
							authoritative: false,
						}),
		);
	},
});

test("peer sweeps take the facts-only lookup; an owed reconcile takes one authority read", async () => {
	let state = start([row("present", 0)]);
	state = R.appendPendingUser(state, "send", "own send", [], 1000);
	state = R.appendPendingUser(state, "other", "held", [], 1001);
	const calls = [];
	const outcome = await R.repairJournalOrder(
		peerDeps(
			() => state,
			(next) => {
				state = next;
			},
			async (orderIds, kind) => {
				calls.push({ ids: [...orderIds], kind });
				if (kind === "lookup") {
					// The first lookup meets a REBUILT source; the second (after
					// the authority read installed B) answers in B.
					if (state.journalGeneration !== "scope-B")
						return {
							kind,
							page: {
								entries: [],
								has_more: false,
								cursor_missing: false,
								journal_order_state: "unavailable",
								journal_generation: "scope-B",
								reconcile: true,
							},
						};
					return {
						kind,
						page: lookupPage("scope-B", { present: 0 }),
					};
				}
				if (kind === "payload")
					return {
						kind,
						page: page(
							orderIds.map((id, at) => row(id, at === 0 ? 0 : 1)),
							"scope-B",
							{ source_present_ids: [...orderIds] },
						),
					};
				return {
					kind,
					page: page([], "scope-B", {
						journal_ordinals: { send: 1, other: 2 },
					}),
				};
			},
		),
	);
	/*
	 * THE CHAIN (the unified commit), and its four exact reads: the facts lookup
	 * that meets the rebuilt source, the ONE coalesced authoritative read its owed
	 * reconcile earns (which installs scope-B and owes every loaded body), the
	 * re-lookup that places whatever B can attest, and the typed payload subset
	 * that admits the owed bodies under B and settles the debt. The old
	 * `['lookup','authority','lookup']` shape was the S1 sweep; the terminal
	 * payload read is what makes the complete contract's body recovery real.
	 */
	assert.equal(outcome.kind, "complete");
	assert.deepEqual(
		calls.map((call) => call.kind),
		["lookup", "authority", "lookup", "payload"],
	);
	// Every batch is bounded, and the lookup batch's own wire shape fits the
	// encoded budget the loop sized it against.
	assert.ok(calls.every((call) => call.ids.length <= R.JOURNAL_ORDER_ID_LIMIT));
	assert.ok(
		Buffer.byteLength(
			R.desktopEndpoint({
				op: "sessions.history",
				sessionId: "aaaaaaaaaaaa",
				limit: 100,
				journalOrder: true,
				orderIds: calls[0].ids,
				peerJournalSource: true,
				sourceRead: "metadata",
				expectedJournalGeneration: "scope-A",
			}).path,
		) <= R.JOURNAL_ORDER_QUERY_BYTES,
	);
	assert.equal(state.journalGeneration, "scope-B");
	assert.equal(state.orderNeedsReconcile, false);
	assert.deepEqual(R.journalLookupIds(state), []);
	assert.equal(
		state.records.find((record) => record.id === "present").journalSeq,
		0,
	);
	assert.equal(
		state.records.find((record) => record.id === "send").journalSeq,
		1,
	);
});

test("a continuation page with no coordinates ranks above the tail, in both lanes", () => {
	// A `before_id` page answered while the owner's index is still building:
	// right rows, no `journal_seq` (see `JournalPosition.sourcePrecedes`).
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("t4", 4), row("t5", 5), row("t6", 6)]),
			{ authoritative: true, peerSource },
		);
		state = R.applyHistoryPage(
			state,
			building([row("y0", 0), row("y1", 1), row("y2", 2)]),
			{ pagedBefore: "t4", peerSource },
		);
		assert.deepEqual(ids(state), ["y0", "y1", "y2", "t4", "t5", "t6"], lane);
		// A second building continuation goes above the first.
		state = R.applyHistoryPage(state, building([row("x0", 0)]), {
			pagedBefore: "y0",
			peerSource,
		});
		assert.deepEqual(
			ids(state),
			["x0", "y0", "y1", "y2", "t4", "t5", "t6"],
			lane,
		);
		// A live row still joins at the end, and keeps its place.
		state = R.applyEvent(
			state,
			{ type: "message_end", message: msg("live", "assistant") },
			900000,
		);
		assert.equal(ids(state).at(-1), "live", lane);
	}
});

test("a rotation after a building continuation heals once the new domain's coordinates land, in both lanes", () => {
	// The review round 1 shape (R1-M1 / QA Q2): a `before_id` page read while
	// the owner's index is building, then a domain rotation (`compact_file`
	// rewrites the journal, the index re-scans under a fresh generation) whose
	// tail page covers only the newest rows, then the new domain's coordinates
	// for every row. The old tail rows lose their placement at the rotation;
	// they must not be re-anchored into a loop with the continuation rows, or
	// the settled order is wrong for good (nothing asks again: every row then
	// carries a current coordinate, so the lookup set is empty).
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const settled = ["y0", "y1", "y2", "y3", "t4", "t5", "t6", "t7", "t8"];
	// Both lanes are read before any assertion, so a failure shows each lane.
	const actual = {};
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		const series = {};
		actual[lane] = series;
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("t4", 4), row("t5", 5)]),
			{ authoritative: true, peerSource },
		);
		state = R.applyHistoryPage(
			state,
			building([row("y0", 0), row("y1", 1), row("y2", 2), row("y3", 3)]),
			{ pagedBefore: "t4", peerSource },
		);
		series.continuation = ids(state).join(" ");
		// The rotated domain's tail: only the newest rows.
		state = R.applyHistoryPage(
			state,
			page([row("t6", 6), row("t7", 7), row("t8", 8)], "scope-B"),
			{ authoritative: true, peerSource },
		);
		// Every row placed in the new domain (the owner's correction / repair).
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-B",
			rows: settled.map((id, seq) => ({ id, journal_seq: seq })),
		});
		series.settled = ids(state).join(" ");
		// Live rows still join at the end and keep it.
		state = R.applyEvent(
			state,
			{ type: "message_end", message: msg("live", "assistant") },
			900000,
		);
		series.live = ids(state).join(" ");
	}
	const expected = {
		continuation: settled.slice(0, 6).join(" "),
		settled: settled.join(" "),
		live: [...settled, "live"].join(" "),
	};
	assert.deepEqual(actual, { local: expected, peer: expected });
});

test("a continuation onto an open page that was itself building still ranks above it, in both lanes", () => {
	// Review round 1 R1-m1 / QA Q3: the open's page answered `building` too, so
	// the row a continuation is loaded in front of has no coordinate either. The
	// older page must still paint above it, and a live row still joins below.
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const actual = {};
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			building([row("t4", 4), row("t5", 5), row("t6", 6)]),
			{ authoritative: true, peerSource },
		);
		state = R.applyHistoryPage(
			state,
			building([row("y0", 0), row("y1", 1), row("y2", 2)]),
			{ pagedBefore: "t4", peerSource },
		);
		const series = { continuation: ids(state).join(" ") };
		actual[lane] = series;
		state = R.applyEvent(
			state,
			{ type: "message_end", message: msg("live", "assistant") },
			900000,
		);
		series.live = ids(state).join(" ");
	}
	const expected = {
		continuation: "y0 y1 y2 t4 t5 t6",
		live: "y0 y1 y2 t4 t5 t6 live",
	};
	assert.deepEqual(actual, { local: expected, peer: expected });
});

test("a partly placed older page keeps its unplaced rows beside their own page neighbours, in both lanes", () => {
	// Review round 2 R2-m1: a continuation read while the index was building,
	// then a correction that places only SOME of its rows. An unplaced row must
	// stay beside the placed rows of its own page, not drop to the boundary of
	// the row the page was loaded in front of (`y0 y2 y3 y1 t4 t5`).
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const actual = {};
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		const series = {};
		actual[lane] = series;
		for (const unanswered of ["y1", "y0"]) {
			let state = R.applyHistoryPage(
				R.EMPTY_TRANSCRIPT,
				page([row("t4", 4), row("t5", 5)]),
				{ authoritative: true, peerSource },
			);
			state = R.applyHistoryPage(
				state,
				building([row("y0", 0), row("y1", 1), row("y2", 2), row("y3", 3)]),
				{ pagedBefore: "t4", peerSource },
			);
			state = R.applyEvent(state, {
				type: "journal_order_ready",
				journal_generation: "scope-A",
				rows: ["y0", "y1", "y2", "y3"]
					.map((id, seq) => ({ id, journal_seq: seq }))
					.filter(({ id }) => id !== unanswered),
			});
			const first = ids(state).join(" ");
			// Deterministic: an unrelated live commit keeps the same order above it.
			state = R.applyEvent(
				state,
				{ type: "message_end", message: msg("live", "assistant") },
				900000,
			);
			series[`${unanswered} unanswered`] = [first, ids(state).join(" ")];
		}
	}
	const expected = {
		"y1 unanswered": ["y0 y1 y2 y3 t4 t5", "y0 y1 y2 y3 t4 t5 live"],
		"y0 unanswered": ["y0 y1 y2 y3 t4 t5", "y0 y1 y2 y3 t4 t5 live"],
	};
	assert.deepEqual(actual, { local: expected, peer: expected });
});

test("a peer payload read keeps a placed page row's continuation stamp, so an unanswered page-mate stays with its page", () => {
	// QA round 3 Q8: the peer lane admits bodies through the `source_read=payload`
	// subset (`applyPeerSourcePayload`), which rebuilds each answered record. A
	// rebuild that drops `sourcePrecedes` leaves the unanswered row (the owner's
	// index lacks it) with no page-mate to sit behind, so it falls to the
	// boundary of the row the page was loaded in front of (`y0 y2 y3 y1 t4 t5`).
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const series = {};
	for (const unanswered of ["y1", "y0"]) {
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("t4", 4), row("t5", 5)]),
			{ authoritative: true, peerSource: true },
		);
		state = R.applyHistoryPage(
			state,
			building([row("y0", 0), row("y1", 1), row("y2", 2), row("y3", 3)]),
			{ pagedBefore: "t4", peerSource: true },
		);
		const answered = ["y0", "y1", "y2", "y3"].filter((id) => id !== unanswered);
		// The facts lookup owes the bodies; the payload subset admits them.
		state = R.applyPeerSourceFacts(
			state,
			lookupPage(
				"scope-A",
				Object.fromEntries(answered.map((id) => [id, Number(id[1])])),
			),
			{ authoritative: false },
		);
		state = R.applyPeerSourcePayload(
			state,
			page(
				answered.map((id) => row(id, Number(id[1]))),
				"scope-A",
				{
					source_present_ids: answered,
				},
			),
		);
		const admitted = ids(state).join(" ");
		const stamps = answered
			.map((id) => state.records.find((record) => record.id === id))
			.map((record) => `${record.id}:${record.sourcePrecedes ?? "-"}`)
			.join(" ");
		state = R.applyEvent(
			state,
			{ type: "message_end", message: msg("live", "assistant") },
			900000,
		);
		series[`${unanswered} unanswered`] = {
			admitted,
			stamps,
			live: ids(state).join(" "),
		};
	}
	assert.deepEqual(series, {
		"y1 unanswered": {
			admitted: "y0 y1 y2 y3 t4 t5",
			stamps: "y0:t4 y2:t4 y3:t4",
			live: "y0 y1 y2 y3 t4 t5 live",
		},
		"y0 unanswered": {
			admitted: "y0 y1 y2 y3 t4 t5",
			stamps: "y1:t4 y2:t4 y3:t4",
			live: "y0 y1 y2 y3 t4 t5 live",
		},
	});
});

test("two stacked building pages corrected users-first keep page order after each batch, in both lanes", () => {
	// Review round 2 R2-m1, the realistic route: the owner's correction sends
	// user rows first (`journal_order_correction_batches`, 128 per event), so
	// after the first event every assistant row of both pages is unplaced while
	// its user is placed. The assistants must stay behind their own users.
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const turn = (prefix, from) => [
		row(`${prefix}u${from}`, from, 100 - from, msg(`${prefix}u${from}`)),
		row(
			`${prefix}a${from + 1}`,
			from + 1,
			99 - from,
			msg(`${prefix}a${from + 1}`, "assistant"),
		),
	];
	const xPage = [...turn("x", 0), ...turn("x", 2)];
	const yPage = [...turn("y", 4), ...turn("y", 6)];
	const settled = [...xPage, ...yPage].map((entry) => entry.id);
	const actual = {};
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("t8", 8), row("t9", 9)]),
			{ authoritative: true, peerSource },
		);
		state = R.applyHistoryPage(state, building(yPage), {
			pagedBefore: "t8",
			peerSource,
		});
		state = R.applyHistoryPage(state, building(xPage), {
			pagedBefore: "yu4",
			peerSource,
		});
		const series = { pages: ids(state).join(" ") };
		actual[lane] = series;
		const coordinates = settled.map((id, seq) => ({ id, journal_seq: seq }));
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: coordinates.filter(({ id }) => id.includes("u")),
		});
		series.users = ids(state).join(" ");
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: coordinates.filter(({ id }) => id.includes("a")),
		});
		series.all = ids(state).join(" ");
	}
	const order = [...settled, "t8", "t9"].join(" ");
	const expected = { pages: order, users: order, all: order };
	assert.deepEqual(actual, { local: expected, peer: expected });
});

test("with no older page loaded the rankers build no loaded-row context, in both lanes", () => {
	// Review round 2 R2-m2: the continuation rules (`precedesFloor`, the page
	// positions) cost an O(N) pass and an N-entry map on every commit. A cold
	// open with live rows carries no `sourcePrecedes`, so it must build none of
	// it; the counter is the work metric (no wall clock in the suite).
	const building = (entries) => ({
		entries: entries.map(({ journal_seq: _seq, ...entry }) => entry),
		has_more: true,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const actual = {};
	for (const peerSource of [false, true]) {
		const lane = peerSource ? "peer" : "local";
		const before = R.__loadedOrderPasses();
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("t4", 4), row("t5", 5)]),
			{ authoritative: true, peerSource },
		);
		for (let i = 0; i < 5; i++)
			state = R.applyEvent(
				state,
				{ type: "message_end", message: msg(`live${i}`, "assistant") },
				900000 + i,
			);
		const cold = R.__loadedOrderPasses() - before;
		state = R.applyHistoryPage(state, building([row("y0", 0)]), {
			pagedBefore: "t4",
			peerSource,
		});
		actual[lane] = {
			cold,
			loaded: R.__loadedOrderPasses() - before > cold,
			order: ids(state).slice(0, 2).join(" "),
		};
	}
	const expected = { cold: 0, loaded: true, order: "y0 t4" };
	assert.deepEqual(actual, { local: expected, peer: expected });
});

/* -------- Provisional ordering, monotonic stamps & upsert fast path ------ */

const perfHistoryEntry = (id, seq, ts = 1000 + seq, payload = msg(id)) => ({
	id,
	type: "message",
	ts,
	payload,
	...(seq !== undefined ? { journal_seq: seq } : {}),
});

test("C1: provisional user echo stays in arrival order among unplaced rows (local & peer lanes)", () => {
	for (const peerSource of [false, true]) {
		// Building index: initial rows have no journal_seq yet.
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [
					perfHistoryEntry("u1", undefined, 100, msg("u1", "user", "first")),
					perfHistoryEntry(
						"a1",
						undefined,
						101,
						msg("a1", "assistant", "reply"),
					),
				],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "building",
			},
			{ authoritative: true, peerSource },
		);
		// Flip into journalMode with unplaced rows + a provisional user send.
		state = { ...state, journalMode: true };
		state = R.appendPendingUser(state, "u2", "second", [], 200_000);
		assert.deepEqual(
			state.records.map((r) => r.id),
			["u1", "a1", "u2"],
			`peerSource=${peerSource}: provisional echo must stay after unplaced prior rows`,
		);

		// Ready domain with placed u0, unplaced live turn (a0, t0), then rapid u1 & u2.
		let live = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [perfHistoryEntry("u0", 0, 100, msg("u0", "user", "zero"))],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g2",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		live = R.applyEvent(
			live,
			{ type: "message_start", message: msg("a0", "assistant", "") },
			101_000,
		);
		live = R.applyEvent(
			live,
			{
				type: "message_update",
				message: msg("a0", "assistant", ""),
				delta: "working...",
			},
			101_100,
		);
		live = R.applyEvent(
			live,
			{
				type: "message_end",
				message: msg("a0", "assistant", "done"),
			},
			101_200,
		);
		// Now u1 and u2 are sent rapidly before journal_order_ready confirms either.
		live = R.appendPendingUser(live, "u1", "follow up 1", [], 102_000);
		live = R.appendPendingUser(live, "u2", "follow up 2", [], 103_000);
		assert.deepEqual(
			live.records.map((r) => r.id),
			["u0", "a0", "u1", "u2"],
			`peerSource=${peerSource}: rapid provisional sends preserve exact arrival order`,
		);
	}
});

test("C2: busy/steered provisional echo does not trap old-turn continuations, while idle echo holds new replies behind it", () => {
	for (const peerSource of [false, true]) {
		// Case A: prior turn is actively running (streaming assistant a1 at seq 1).
		let busy = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [perfHistoryEntry("u1", 0, 100, msg("u1", "user", "start"))],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		busy = R.applyEvent(
			busy,
			{ type: "message_start", message: msg("a1", "assistant", "") },
			101_000,
		);
		busy = R.applyEvent(
			busy,
			{
				type: "message_update",
				message: msg("a1", "assistant", ""),
				delta: "checking files",
			},
			101_100,
		);
		busy = R.applyEvent(busy, {
			type: "journal_order_ready",
			journal_generation: "g1",
			rows: [{ id: "a1", journal_seq: 1, role: "assistant" }],
		});
		// User queues/steers u2 while a1 is still streaming.
		busy = R.appendPendingUser(busy, "u2", "also check tests", [], 102_000);
		// Prior turn emits a continuation tool row while u2 is still provisional.
		busy = R.applyEvent(
			busy,
			{
				type: "tool_execution_start",
				tool_call_id: "t1",
				tool_name: "read",
				args: { path: "a.ts" },
			},
			102_100,
		);
		assert.deepEqual(
			busy.records.map((r) => r.id),
			["u1", "a1", "tool:t1", "u2"],
			`peerSource=${peerSource}: continuation tool row from active turn stays above queued provisional user echo`,
		);

		// Case B: prior turn is IDLE (settled a1 at seq 1), user sends u2, reply a2 arrives before confirm.
		let idle = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [
					perfHistoryEntry("u1", 0, 100, msg("u1", "user", "hi")),
					perfHistoryEntry("a1", 1, 101, msg("a1", "assistant", "hello")),
				],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		idle = R.appendPendingUser(idle, "u2", "next question", [], 102_000);
		idle = R.applyEvent(
			idle,
			{ type: "message_start", message: msg("a2", "assistant", "") },
			102_100,
		);
		idle = R.applyEvent(
			idle,
			{
				type: "message_update",
				message: msg("a2", "assistant", ""),
				delta: "answer to u2",
			},
			102_200,
		);
		assert.deepEqual(
			idle.records.map((r) => r.id),
			["u1", "a1", "u2", "a2"],
			`peerSource=${peerSource}: reply to idle provisional send must stay below the user echo`,
		);
	}
});

for (const peerSource of [false, true]) {
	const lane = peerSource ? "peer" : "local";
	const open = () =>
		R.applyHistoryPage(R.EMPTY_TRANSCRIPT, page([row("before", 0)]), {
			authoritative: true,
			peerSource,
		});
	const startMessage = (id, role = "assistant") => ({
		type: "message_start",
		message: msg(id, role),
	});
	const confirm = (state, id, seq) =>
		R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: [{ id, role: "user", journal_seq: seq }],
		});
	const send = (state, id) =>
		R.appendPendingUser(state, id, id, [], 101_000, [], true);
	const register = (state, id) => R.applyEvent(state, startMessage(id, "user"));
	const notice = {
		type: "subagent_end",
		job_id: "task",
		label: "Research",
		status: "finished",
	};
	const work = (state) =>
		R.applyEvent(R.applyEvent(state, startMessage("work")), {
			type: "message_end",
			message: msg("work", "assistant"),
		});
	const reply = (state) =>
		R.applyEvent(R.applyEvent(state, startMessage("reply")), {
			type: "message_update",
			message: msg("reply", "assistant"),
			delta: "answer",
		});
	const proofs = {
		positions: (state, entries) =>
			R.applyEvent(state, {
				type: "journal_order_ready",
				journal_generation: "scope-A",
				rows: entries.map(({ id, journal_seq, payload }) => ({
					id,
					journal_seq,
					role: payload.role,
				})),
			}),
		page: (state, entries) =>
			R.applyHistoryPage(state, page(entries), {
				authoritative: true,
				peerSource,
			}),
		...(peerSource && {
			payload: (state, entries) =>
				R.applyPeerSourcePayload(state, page(entries)),
		}),
	};
	for (const [source, prove] of Object.entries(proofs)) {
		test(`${lane} ${source}: a live reply follows both registered users when their source order reverses`, () => {
			let state = send(send(open(), "a"), "b");
			state = prove(register(state, "b"), [row("b", 2)]);
			state = reply(register(state, "a"));
			assert.deepEqual(ids(state), ["before", "a", "b", "reply"]);
			for (const seq of [1, 3]) {
				const users = seq === 1 ? ["a", "b"] : ["b", "a"];
				const expected = ["before", ...users, "reply"];
				const proven = prove(state, [row("a", seq)]);
				assert.deepEqual(ids(proven), expected);
				const ended = R.applyEvent(proven, {
					type: "message_end",
					message: msg("reply", "assistant", "answer"),
				});
				assert.equal(ended.index, proven.index);
				assert.deepEqual(ids(ended), expected);
				assert.deepEqual(
					ids(
						proofs.positions(ended, [
							row("reply", 4, 99, msg("reply", "assistant")),
						]),
					),
					expected,
				);
			}
		});
		test(`${lane} ${source}: a continuation between presses precedes both users through partial and batched reads`, () => {
			const presses = send(work(send(open(), "a")), "b");
			const live = reply(register(register(presses, "a"), "b"));
			const expected = ["before", "work", "a", "b", "reply"];
			const a = row("a", 2);
			const b = row("b", 3);
			const answer = row("reply", 4, 104, msg("reply", "assistant"));
			for (const batches of [
				[[a], [b]],
				[[b], [a]],
				[[a, b]],
				[[answer], [b, a]],
			]) {
				let state = live;
				for (const batch of batches) {
					state = prove(state, batch);
					assert.deepEqual(ids(state), expected);
				}
				for (const [id, seq] of [
					["reply", 4],
					["work", 1],
				]) {
					state = proofs.positions(state, [
						row(id, seq, 100, msg(id, "assistant")),
					]);
					assert.deepEqual(ids(state), expected);
				}
			}
		});
	}
	test(`${lane}: a missing middle position cannot strand the reply behind the wrong sibling`, () => {
		let state = send(send(send(open(), "a"), "b"), "c");
		state = confirm(register(state, "c"), "c", 3);
		state = reply(register(register(state, "b"), "a"));
		state = confirm(state, "a", 4);
		const expected = ["before", "b", "c", "a", "reply"];
		assert.deepEqual(ids(state), expected);
		state = confirm(state, "b", 2);
		assert.deepEqual(ids(state), expected);
		// The reply's own position, when known, overrides the live inference.
		state = proofs.positions(state, [
			row("reply", 1, 101, msg("reply", "assistant")),
		]);
		assert.deepEqual(ids(state), ["before", "reply", "b", "c", "a"]);
	});
	test(`${lane}: a live notice does not split parallel calls at a busy press`, () => {
		const tool = (id) => ({
			type: "tool_execution_start",
			tool_call_id: id,
			tool_name: "read",
			args: { path: "a.ts" },
		});
		let state = send(R.applyEvent(open(), tool("one")), "a");
		const pending = state.records.at(-1);
		state = R.applyEvent(R.applyEvent(state, notice), tool("two"));
		const expected = ["before", "tool:one", "subagent:task", "tool:two", "a"];
		assert.deepEqual(ids(state), expected);
		assert.equal(state.records.at(-1), pending);
		const otherTurn = R.applyEvent(register(state, "other"), tool("three"));
		assert.deepEqual(ids(otherTurn), [...expected, "other", "tool:three"]);
		state = R.applyEvent(register(state, "a"), tool("three"));
		assert.deepEqual(ids(state), [...expected, "tool:three"]);
	});
	if (peerSource) {
		test("peer: verified users can reorder behind fact-placed work following a transient notice", () => {
			let state = send(send(work(R.applyEvent(open(), notice)), "a"), "b");
			state = reply(register(register(state, "b"), "a"));
			const bodies = [
				row("b", 2),
				row("a", 3),
				row("reply", 4, 104, msg("reply", "assistant")),
			];
			state = proofs.positions(state, [
				row("work", 1, 101, msg("work", "assistant")),
				...bodies,
			]);
			for (const id of ["a", "b"])
				assert.equal(state.records[state.index.get(id)].provisional, true);
			state = proofs.payload(state, bodies);
			assert.deepEqual(ids(state), [
				"before",
				"subagent:task",
				"work",
				"b",
				"a",
				"reply",
			]);
			assert.equal(
				state.records[state.index.get("work")].journalSeq,
				undefined,
			);
			for (const { id, journal_seq } of bodies)
				assert.equal(
					state.records[state.index.get(id)].journalSeq,
					journal_seq,
				);
		});
	}
	test(`${lane}: live work stays together across a busy press and an owner restatement starts the reply chain`, () => {
		let state = R.applyEvent(open(), startMessage("running"));
		state = R.appendPendingUser(state, "first", "first", [], 101_000);
		const first = state.records.at(-1);
		const indexBeforeEnd = state.index;
		state = R.applyEvent(state, {
			type: "message_end",
			message: msg("running", "assistant"),
		});
		assert.equal(
			state.index,
			indexBeforeEnd,
			"settling text does not rebuild an unchanged index",
		);
		state = send(state, "second");
		state = R.applyEvent(state, {
			type: "tool_execution_start",
			tool_call_id: "continuation",
			tool_name: "read",
			args: { path: "a.ts" },
		});
		const toolIndex = state.index;
		state = R.applyEvent(state, {
			type: "tool_execution_end",
			tool_call_id: "continuation",
			tool_name: "read",
			is_error: false,
			result: { content: [] },
		});
		assert.equal(
			state.index,
			toolIndex,
			"a pure tool settle must not re-sort the transcript",
		);
		state = R.applyEvent(state, startMessage("more"));
		const previous = ["before", "running", "tool:continuation", "more"];
		assert.deepEqual(ids(state), [...previous, "first", "second"]);
		assert.equal(state.records[state.index.get("first")], first);
		state = R.applyEvent(state, startMessage("first", "user"));
		state = R.applyEvent(state, startMessage("reply"));
		assert.deepEqual(ids(state), [...previous, "first", "reply", "second"]);
		assert.equal(
			state.records[state.index.get("reply")].sourceAdmissionAnchor,
			"first",
		);
		state = R.applyEvent(state, startMessage("second", "user"));
		state = confirm(state, "second", 6);
		state = R.applyEvent(state, startMessage("next"));
		assert.deepEqual(ids(state), [
			...previous,
			"first",
			"reply",
			"second",
			"next",
		]);
		assert.equal(state.records.at(-1).sourceAdmissionAnchor, "second");
		assert.equal(state.index.size, state.records.length);
	});
	test(`${lane}: a busy press over a building index cannot jump above its unplaced history`, () => {
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			page([row("earlier", undefined, 50)], "scope-A", {
				journal_order_state: "building",
			}),
			{ authoritative: true, peerSource },
		);
		state = R.applyEvent(state, startMessage("working"));
		state = send(send(state, "one"), "two");
		state = confirm(state, "two", 3);
		const expected = ["earlier", "working", "one", "two"];
		assert.deepEqual(ids(state), expected);
		const partial = page([row("two", 3)]);
		if (peerSource) {
			const admitted = R.applyPeerSourcePayload(state, partial);
			assert.deepEqual(
				ids(admitted),
				expected,
				"a subset can release the body without moving it above the gap",
			);
			assert.equal(admitted.records.at(-1).local, undefined);
		}
		state = R.applyHistoryPage(state, partial, {
			peerSource,
			authoritative: true,
		});
		assert.deepEqual(
			ids(state),
			expected,
			"a page must keep the arrival witness too",
		);
		state = confirm(state, "one", 2);
		state = R.applyEvent(state, {
			type: "journal_order_ready",
			journal_generation: "scope-A",
			rows: [
				{ id: "earlier", journal_seq: 0, role: "user" },
				{ id: "working", journal_seq: 1, role: "assistant" },
			],
		});
		assert.deepEqual(ids(state), ["earlier", "working", "one", "two"]);
	});
	for (const via of ["page", "position"]) {
		test(`${lane}: second ${via} before first preserves press order until the owner's own order is known`, () => {
			const first = send(open(), "one");
			let state = send(first, "two");
			state =
				via === "page"
					? R.applyHistoryPage(state, page([row("two", 2)]), { peerSource })
					: confirm(state, "two", 2);
			assert.deepEqual(ids(state), ["before", "one", "two"]);
			const held = state.records[state.index.get("one")];
			assert.equal(held, first.records.at(-1));
			assert.equal(
				held.journalSeq,
				undefined,
				"a neighbour is not proof of position",
			);
			assert.equal(held.local, true);
			if (peerSource && via === "position")
				assert.equal(
					state.records.at(-1).local,
					true,
					"peer metadata cannot attest a body",
				);
			state = send(state, "three");
			state = confirm(state, "three", 4);
			assert.deepEqual(ids(state), ["before", "one", "two", "three"]);
			const normal = confirm(state, "one", 1);
			assert.deepEqual(ids(normal), ["before", "one", "two", "three"]);
			const reversed = confirm(state, "one", 3);
			assert.deepEqual(ids(reversed), ["before", "two", "one", "three"]);
			const settled = R.applyHistoryPage(
				reversed,
				page([row("two", 2), row("one", 3), row("three", 4)]),
				{ peerSource, authoritative: true },
			);
			assert.deepEqual(ids(settled), ["before", "two", "one", "three"]);
			for (const [index, record] of settled.records.entries()) {
				assert.equal(settled.index.get(record.id), index);
				assert.equal(record.busyEcho, undefined);
				assert.equal(record.local, undefined);
			}
			assert.equal(
				send(settled, "one"),
				settled,
				"a retry must not paint a duplicate",
			);
		});
	}
}

test("C3: legacy non-journalMode live starts use monotonic timestamps without skewing tool startedAt", () => {
	// History entry has server timestamp ahead of client clock.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [
				{
					id: "u-hist",
					type: "message",
					ts: 2_000, // 2_000_000 ms
					payload: msg("u-hist", "user", "earlier"),
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	assert.ok(!state.journalMode);

	const skewedClientNow = 1_500_000;
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("u-live", "user", "live user") },
		skewedClientNow,
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a-live", "assistant", "") },
		skewedClientNow + 10,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c1",
			tool_name: "bash",
			args: { command: "ls" },
		},
		skewedClientNow + 50,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c2",
			tool_name: "read",
			args: { path: "a.ts" },
			started_at_epoch: 1500.08,
		},
		skewedClientNow + 80,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-hist", "u-live", "a-live", "tool:c1", "tool:c2"],
	);
	for (const id of ["u-hist", "u-live", "a-live", "tool:c1"]) {
		const rec = state.records.find((r) => r.id === id);
		assert.ok(
			rec.ts >= 2_000_000,
			`${rec.id} ts (${rec.ts}) must not fall behind earlier history`,
		);
	}
	const tool = state.records.find((r) => r.id === "tool:c1");
	assert.equal(
		tool.startedAt,
		skewedClientNow + 50,
		"tool startedAt preserves truthful wall-clock fallback",
	);
	const datedTool = state.records.find((r) => r.id === "tool:c2");
	assert.equal(
		datedTool.startedAt,
		1_500_080,
		"tool with stated started_at_epoch preserves its server epoch",
	);
});

test("B3: journalMode upsert fast path skips full re-sort & index rebuild on streaming message_update", () => {
	const entries = [];
	for (let i = 0; i < 60; i++) {
		entries.push(
			perfHistoryEntry(
				`u-${i}`,
				i * 2,
				1000 + i * 2,
				msg(`u-${i}`, "user", `q ${i}`),
			),
		);
		entries.push(
			perfHistoryEntry(
				`a-${i}`,
				i * 2 + 1,
				1001 + i * 2,
				msg(`a-${i}`, "assistant", `a ${i}`),
			),
		);
	}
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries,
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-perf",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a-stream", "assistant", "") },
		2_000_000,
	);
	// First delta already has `sourceAdmissionAnchor` stamped by `message_start`.
	const stableIndex = state.index;
	let indexRebuilds = 0;
	for (let k = 0; k < 50; k++) {
		state = R.applyEvent(
			state,
			{
				type: "message_update",
				message: msg("a-stream", "assistant", ""),
				delta: `token-${k} `,
			},
			2_000_010 + k,
		);
		if (state.index !== stableIndex) indexRebuilds += 1;
	}
	assert.equal(
		indexRebuilds,
		0,
		"streaming message_update deltas must hit the O(1) upsert fast path without rebuilding index or re-sorting",
	);
	assert.equal(
		state.records.at(-1).text,
		Array.from({ length: 50 }, (_, k) => `token-${k} `).join(""),
	);
});

test("R1-4: upsert fast path bypasses when rememberJournalCalls updates call slots or when sourceAdmissionAnchor was removed", () => {
	// Part 1: rememberJournalCalls updates journalCallOwners/journalCallSlots on
	// an in-place message_update and on a replayed message_end.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [perfHistoryEntry("u0", 0, 1000, msg("u0", "user", "go"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a1", "assistant", "") },
		1_001_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "message_update",
			message: msg("a1", "assistant", ""),
			delta: "running ",
		},
		1_001_010,
	);
	// Two sibling tool calls arrive in reverse slot order (c2 before c1).
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c2",
			tool_name: "read",
			args: { path: "b.ts" },
		},
		1_001_020,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c1",
			tool_name: "read",
			args: { path: "a.ts" },
		},
		1_001_030,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u0", "a1", "tool:c2", "tool:c1"],
	);
	// An in-place message_update carries tool_calls declaring slot 0=c1, 1=c2.
	state = R.applyEvent(
		state,
		{
			type: "message_update",
			message: {
				...msg("a1", "assistant", ""),
				tool_calls: [{ id: "c1" }, { id: "c2" }],
			},
			delta: "tools",
		},
		1_001_040,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u0", "a1", "tool:c1", "tool:c2"],
		"in-place message_update with new tool_calls must reorder sibling calls",
	);

	// Also verify a replayed message_end (already settled streaming=false) with
	// updated tool_calls bypasses the fast path and reorders sibling calls.
	let replayed = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [perfHistoryEntry("u0", 0, 1000, msg("u0", "user", "go"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14-replay",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	replayed = R.applyEvent(
		replayed,
		{ type: "message_end", message: msg("a2", "assistant", "calling") },
		1_002_000,
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "tool_execution_start",
			tool_call_id: "d2",
			tool_name: "read",
			args: { path: "d2.ts" },
		},
		1_002_010,
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "tool_execution_start",
			tool_call_id: "d1",
			tool_name: "read",
			args: { path: "d1.ts" },
		},
		1_002_020,
	);
	assert.deepEqual(
		replayed.records.map((r) => r.id),
		["u0", "a2", "tool:d2", "tool:d1"],
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "message_end",
			message: {
				...msg("a2", "assistant", "calling"),
				tool_calls: [{ id: "d1" }, { id: "d2" }],
			},
		},
		1_002_030,
	);
	assert.deepEqual(
		replayed.records.map((r) => r.id),
		["u0", "a2", "tool:d1", "tool:d2"],
		"replayed message_end updating tool_calls must reorder sibling calls",
	);

	// Part 2: when a row's sourceAdmissionAnchor was removed (e.g. retired
	// compose placeholder via removeMatching), the next in-place update must
	// bypass the fast path and self-heal its sourceAdmissionAnchor.
	let anchored = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [perfHistoryEntry("u0", 0, 1000, msg("u0", "user", "start"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14-anchor",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 12,
		},
		1_003_000,
	);
	anchored = R.applyEvent(
		anchored,
		{ type: "message_start", message: msg("a-after", "assistant", "") },
		1_003_010,
	);
	assert.equal(
		anchored.records.find((r) => r.id === "a-after")?.sourceAdmissionAnchor,
		"tool:compose:0",
		"a-after initially anchors behind the compose placeholder",
	);
	// Create the real tool row first, then retire the placeholder via
	// `tool_call_compose` with `supersedes_tool_call_id: "compose:0"` (which
	// runs `supersedesRetire` -> `removeMatching` on `tool:compose:0`).
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_execution_start",
			tool_call_id: "real-0",
			tool_name: "read",
			args: { path: "x.ts" },
		},
		1_003_020,
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_call_compose",
			tool_call_id: "real-0",
			tool_name: "read",
			argument_bytes: 12,
			supersedes_tool_call_id: "compose:0",
		},
		1_003_030,
	);
	assert.equal(
		anchored.index.has("tool:compose:0"),
		false,
		"retired placeholder is removed from index",
	);
	assert.equal(
		anchored.records.find((r) => r.id === "a-after")?.sourceAdmissionAnchor,
		"tool:compose:0",
		"before update, a-after still carries the removed anchor",
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "message_update",
			message: msg("a-after", "assistant", ""),
			delta: "healed",
		},
		1_003_040,
	);
	const healedAnchor = anchored.records.find(
		(r) => r.id === "a-after",
	)?.sourceAdmissionAnchor;
	assert.ok(
		healedAnchor !== undefined &&
			healedAnchor !== "tool:compose:0" &&
			anchored.index.has(healedAnchor),
		`in-place update must self-heal a removed sourceAdmissionAnchor (got ${String(healedAnchor)})`,
	);
});

test("ephemeral nested eval sub-calls rank beside their outer eval without poisoning gapSafeCoordinates or appendPendingUser", () => {
	const hexA = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
	const hexB = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
	assert.equal(R.outerToolCallId("eval-1"), null);
	assert.equal(R.outerToolCallId("compose:0"), null);
	assert.equal(R.outerToolCallId(`eval-1:${hexA}`), "eval-1");
	assert.equal(
		R.outerToolCallId(`functions.eval:0:${hexA}`),
		"functions.eval:0",
	);
	assert.equal(R.outerToolCallId(`eval-1:${hexA.toUpperCase()}`), null);

	// 1. Live nested eval calls rank beside outer eval (under assistant owner)
	// and never trap a following user send in appendPendingUser or gapSafeCoordinates.
	let state = start([
		row("u0", 0, 100),
		row("a0", 1, 101, {
			...msg("a0", "assistant", "Inspecting"),
			tool_calls: [{ id: "eval-1", name: "eval", arguments: { code: "..." } }],
		}),
	]);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "eval-1",
			tool_name: "eval",
			args: { code: "tool('read', path='a.ts')" },
		},
		102_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-1:${hexA}`,
			tool_name: "read",
			args: { path: "a.ts" },
		},
		102_100,
	);
	const nestedRunning = state.records.find(
		(r) => r.id === `tool:eval-1:${hexA}`,
	);
	assert.equal(
		R.isEphemeralNestedToolRecord(nestedRunning, state.journalCallOwners),
		true,
	);
	assert.equal(
		R.isLiveOnlyRecord(nestedRunning, state.journalCallOwners),
		true,
	);
	assert.deepEqual(ids(state), [
		"u0",
		"a0",
		"tool:eval-1",
		`tool:eval-1:${hexA}`,
	]);

	// Finish nested sub-call and outer eval, then place outer eval via journal_order_ready.
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: `eval-1:${hexA}`,
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
		},
		102_200,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "eval-1",
			tool_name: "eval",
			result: { content: [{ type: "text", text: "done" }] },
		},
		102_300,
	);
	state = R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "scope-A",
		rows: [
			{ id: "e-eval-1", journal_seq: 2, role: "tool", tool_call_id: "eval-1" },
		],
	});

	// appendPendingUser must skip the ephemeral nested sub-call and anchor on tool:eval-1.
	state = R.appendPendingUser(state, "u1", "Follow-up", [], 103_000);
	assert.equal(
		state.records.find((r) => r.id === "u1")?.sourceAdmissionAnchor,
		"tool:eval-1",
	);

	// Even if a pre-existing row DID carry an anchor pointing at the ephemeral nested
	// sub-call, gapSafeCoordinates skips isLiveOnlyRecord and places u1 at seq=3,
	// then clears its proven sourceAdmissionAnchor.
	const poisoned = {
		...state,
		records: state.records.map((r) =>
			r.id === "u1"
				? { ...r, sourceAdmissionAnchor: `tool:eval-1:${hexA}` }
				: r,
		),
	};
	const settled = R.applyHistoryPage(
		poisoned,
		page([
			row("u1", 3, 103, msg("u1", "user", "Follow-up")),
			row("a1", 4, 104, msg("a1", "assistant", "Done")),
		]),
		{ authoritative: true },
	);
	assert.deepEqual(ids(settled), [
		"u0",
		"a0",
		"tool:eval-1",
		`tool:eval-1:${hexA}`,
		"u1",
		"a1",
	]);
	assert.equal(
		settled.records.find((r) => r.id === "u1")?.sourceAdmissionAnchor,
		undefined,
		"proven durable user row must clear sourceAdmissionAnchor once gapSafeCoordinates succeeds",
	);

	// 2. Fallback to placed outer tool when the assistant owner shell is absent,
	// while a durable diff_binding_v1 keeps its own earlier journal_seq order.
	let shellState = start([
		row("u0", 0, 100),
		row("e-eval-2", 5, 105, {
			id: "e-eval-2",
			role: "tool",
			tool_call_id: "eval-2",
			tool_name: "eval",
			content: [{ type: "text", text: "eval ok" }],
		}),
		row("a-after", 6, 106, msg("a-after", "assistant", "Later answer")),
	]);
	// Append live nested call at tail (verifies tryTailAppendFastPath yields to full sort).
	shellState = R.applyEvent(
		shellState,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-2:${hexB}`,
			tool_name: "browser",
			args: { action: "snapshot" },
		},
		107_000,
	);
	assert.deepEqual(
		ids(shellState),
		["u0", "tool:eval-2", `tool:eval-2:${hexB}`, "a-after"],
		"live nested eval sub-call must rank beside placed outer tool:eval-2, ahead of later rows",
	);

	// Durable nested write diff binding (seq=4, emitted before tool:eval-2 at seq=5)
	// must NOT be classified ephemeral and must rank in strict journal_seq order.
	const durableBinding = {
		kind: "tool",
		id: `tool:eval-2:${hexA}`,
		ts: 104_000,
		toolCallId: `eval-2:${hexA}`,
		toolName: "write",
		intent: null,
		args: null,
		phase: "done",
		argumentBytes: 0,
		output: null,
		isError: false,
		durationS: null,
		startedAt: null,
		endedAt: null,
		images: [],
		added: 1,
		removed: 0,
		diff: ["+hello"],
		diffFull: { state: "archived", rows: 1 },
		captureOnly: true,
		stopped: false,
		sourceEntryId: "bind-entry-4",
		journalSeq: 4,
		journalGeneration: "scope-A",
	};
	assert.equal(
		R.isEphemeralNestedToolRecord(durableBinding, shellState.journalCallOwners),
		false,
	);
	const orderedWithBinding = R.journalOrderedRecords(shellState, [
		...shellState.records,
		durableBinding,
	]);
	assert.deepEqual(
		orderedWithBinding.map((r) => r.id),
		[
			"u0",
			`tool:eval-2:${hexA}`,
			"tool:eval-2",
			`tool:eval-2:${hexB}`,
			"a-after",
		],
	);
});

test("local lane recovers placed sourceAdmissionAnchor cycles while keeping gap safety and strict peer cycles", () => {
	const base = start([
		row("u1", 10, 100, msg("u1", "user", "First")),
		row("a1", 11, 101, msg("a1", "assistant", "Second")),
		row("u2", 12, 102, msg("u2", "user", "Third")),
	]);
	// Inject a cycle between two already-placed rows (u1 <-> u2) in local lane.
	const cyclicLocal = [
		{ ...base.records[2], sourceAdmissionAnchor: "u1" },
		{ ...base.records[1] },
		{ ...base.records[0], sourceAdmissionAnchor: "u2" },
	];
	const recovered = R.journalOrderedRecords(base, cyclicLocal);
	assert.deepEqual(
		recovered.map((r) => r.id),
		["u1", "a1", "u2"],
		"local lane must recover own coordinates from a cycle of already-placed rows",
	);
	assert.equal(recovered[0].sourceAdmissionAnchor, undefined);
	assert.equal(recovered[2].sourceAdmissionAnchor, undefined);

	// Local lane must still fail closed when a chain reaches an unplaced non-live-only row.
	const unplacedGap = {
		kind: "assistant",
		id: "gap",
		ts: 99_000,
		text: "still unplaced",
		streaming: false,
		stopReason: null,
		error: false,
	};
	const withGap = R.journalOrderedRecords(base, [
		unplacedGap,
		{ ...base.records[0], sourceAdmissionAnchor: "gap" },
		base.records[1],
	]);
	assert.deepEqual(
		withGap.map((r) => r.id),
		["a1", "gap", "u1"],
		"placed row behind an unplaced real predecessor stays held in suffix until gap resolves",
	);

	// Peer lane preserves its strict fail-closed raw arrival-chain contract on cycles.
	const peerState = { ...base, journalPeerSource: true };
	const cyclicPeer = R.journalOrderedRecords(peerState, cyclicLocal);
	assert.deepEqual(
		cyclicPeer.map((r) => r.id),
		["a1", "u2", "u1"],
		"peer lane keeps strict fail-closed cycle behavior (a1 placed, cyclic u2/u1 remain in suffix)",
	);
});

test("session 8bb410a2ba43 replay: nested eval + poisoned user anchor + gen rotation condensed reopen stays strictly ordered with zero stale lookups", () => {
	const hex1121 = "11210000000000000000000000000001";
	const hex1131 = "11310000000000000000000000000002";

	// Build a gen-1 session with earlier raw rows, two evals (11:21, 11:31) with
	// nested sub-calls, 11:39 user (seq=2207), and 11:47 assistant (seq=2543).
	const earlyRawEntries = Array.from({ length: 20 }, (_, i) =>
		row(
			`raw-${i}`,
			100 + i,
			1_000 + i,
			msg(`raw-${i}`, i % 2 === 0 ? "user" : "assistant", `early ${i}`),
		),
	);
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		page(
			[
				...earlyRawEntries,
				row("a-1121", 2000, 11_210, {
					...msg("a-1121", "assistant", ""),
					tool_calls: [{ id: "eval-1121", name: "eval", arguments: {} }],
				}),
				row("e-eval-1121", 2001, 11_211, {
					id: "e-eval-1121",
					role: "tool",
					tool_call_id: "eval-1121",
					tool_name: "eval",
					content: [{ type: "text", text: "checked rules" }],
				}),
				row("a-1131", 2100, 11_310, {
					...msg("a-1131", "assistant", ""),
					tool_calls: [{ id: "eval-1131", name: "eval", arguments: {} }],
				}),
				row("e-eval-1131", 2101, 11_311, {
					id: "e-eval-1131",
					role: "tool",
					tool_call_id: "eval-1131",
					tool_name: "eval",
					content: [{ type: "text", text: "checked mailbox" }],
				}),
			],
			"gen-1",
			{ has_more: false },
		),
		{ authoritative: true },
	);

	// Live nested eval bars from 11:21 and 11:31 plus 11:39 user send and 11:47 answer.
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-1121:${hex1121}`,
			tool_name: "browser",
			intent: "Leaving verified rules unchanged",
			args: { action: "read" },
		},
		11_212_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: `eval-1121:${hex1121}`,
			tool_name: "browser",
			result: { content: [{ type: "text", text: "ok" }] },
		},
		11_213_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-1131:${hex1131}`,
			tool_name: "browser",
			intent: "Confirming exact mailbox in Recently deleted",
			args: { action: "read" },
		},
		11_312_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: `eval-1131:${hex1131}`,
			tool_name: "browser",
			result: { content: [{ type: "text", text: "ok" }] },
		},
		11_313_000,
	);
	state = R.appendPendingUser(
		state,
		"u-1139",
		"11:39 AM message",
		[],
		11_390_000,
	);
	state = R.applyHistoryPage(
		state,
		page(
			[
				row("u-1139", 2207, 11_390, msg("u-1139", "user", "11:39 AM message")),
				row(
					"a-1147",
					2543,
					11_470,
					msg("a-1147", "assistant", "11:47 AM answer"),
				),
			],
			"gen-1",
			{ has_more: false },
		),
		{ authoritative: true },
	);

	// Even if a pre-fix paint cache handed us u-1139 still anchored onto the
	// 11:31 nested eval bar, same-projection condensed reopen under rotated gen-2
	// must recover completely.
	const preFixPoisoned = {
		...state,
		records: state.records.map((r) =>
			r.id === "u-1139"
				? { ...r, sourceAdmissionAnchor: `tool:eval-1131:${hex1131}` }
				: r,
		),
	};
	const condensedReopen = R.applyHistoryPage(
		preFixPoisoned,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-2",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			next_before_id: "raw-0",
			collapsed_segments: [
				{
					id: "seg-span:raw-0",
					run_key: "a-1147",
					segment_key: "seg:turn-1147",
					span_start_id: "raw-0",
					span_end_id: "e-eval-1131",
					first_id: "raw-0",
					first_seq: 100,
					last_seq: 2101,
					first_ts: 1_000,
					last_ts: 11_311,
					row_count: 24,
					paintable_count: 22,
					saw_work: true,
					is_step: true,
					closes_quietly: false,
					quiet_close_id: null,
					after_answer: false,
					completed: false,
					has_narration_rows: false,
					all_cross_session: false,
					label_kind: null,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 12,
					partial: false,
					complete: true,
					cross_session_action_count: 0,
					cross_session_worked_seconds: null,
					action_buckets: [{ name: "eval", count: 2 }],
					group: null,
					internal: null,
					media: [],
					media_count: 0,
					stamp_ts: 11_311,
					carries_turn_head: true,
				},
			],
			entries: [
				row("u-1139", 2207, 11_390, msg("u-1139", "user", "11:39 AM message")),
				row(
					"a-1147",
					2543,
					11_470,
					msg("a-1147", "assistant", "11:47 AM answer"),
				),
				row("u-1313", 2553, 13_130, msg("u-1313", "user", "1:13 PM message")),
				row(
					"a-1313",
					2554,
					13_131,
					msg("a-1313", "assistant", "1:13 PM answer"),
				),
			],
		},
		{ authoritative: true },
	);

	// Live 1:15 PM running tool arrives on top of the reopened condensed view.
	const withLiveTool = R.applyEvent(
		condensedReopen,
		{
			type: "tool_execution_start",
			tool_call_id: "live-1315",
			tool_name: "bash",
			args: { command: "echo hi" },
		},
		13_150_000,
	);

	assert.deepEqual(
		ids(withLiveTool),
		[
			"seg-span:raw-0",
			"u-1139",
			"a-1147",
			"u-1313",
			"a-1313",
			"tool:live-1315",
		],
		"exact 8bb410a2ba43 sequence must render in strict chronological order with zero orphaned nested eval rows",
	);
	assert.equal(
		withLiveTool.records.find((r) => r.id === "u-1139")?.sourceAdmissionAnchor,
		undefined,
	);
	assert.deepEqual(
		R.journalLookupIds(condensedReopen),
		[],
		"generation-rotated condensed reopen must leave zero stale old-gen raw IDs for order_ids lookup",
	);
});

test("M2: tryTailAppendFastPath matches full journalOrderedRecords when an orphan nested eval sub-call arrives before tool:<outer>", () => {
	const hexOrphan = "44444444444444444444444444444444";
	const base = start([
		row("u0", 0, 100, msg("u0", "user", "Start")),
		row("a0", 1, 101, msg("a0", "assistant", "Earlier answer")),
	]);

	// Orphan nested eval sub-call (args: null) arrives BEFORE tool:eval-late exists.
	// Using applyEvent exercises tailAppended=true (`tryTailAppendFastPath`).
	const afterOrphan = R.applyEvent(
		base,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-late:${hexOrphan}`,
			tool_name: "read",
			args: null,
		},
		102_000,
	);
	const fullAfterOrphan = R.journalOrderedRecords(base, [
		...base.records,
		afterOrphan.records.find((r) => r.id === `tool:eval-late:${hexOrphan}`),
	]);
	assert.deepEqual(
		ids(afterOrphan),
		fullAfterOrphan.map((r) => r.id),
		"fast-path and full ranker must agree immediately after orphan nested call arrives",
	);

	// Now a placed later row arrives, followed by placed outer tool:eval-late at an earlier seq=2.
	// Because the orphan nested call caused `hasDanglingAnchor: true`, the fast path must NOT
	// mask re-ranking when `tool:eval-late` arrives!
	const withLater = R.applyHistoryPage(
		afterOrphan,
		page(
			[row("a-later", 5, 105, msg("a-later", "assistant", "Later turn"))],
			"scope-A",
			{ has_more: false },
		),
		{ authoritative: true },
	);
	const outerToolRec = {
		kind: "tool",
		id: "tool:eval-late",
		ts: 102_000,
		toolCallId: "eval-late",
		toolName: "eval",
		intent: null,
		args: null,
		phase: "done",
		argumentBytes: 0,
		output: "ok",
		isError: false,
		durationS: 0.1,
		startedAt: null,
		endedAt: 102_100,
		images: [],
		added: 0,
		removed: 0,
		diff: null,
		diffFull: null,
		stopped: false,
		sourceEntryId: "e-eval-late",
		journalSeq: 2,
		journalGeneration: "scope-A",
	};
	// Tail-appending outer tool (tailAppended=true) MUST match full ranker (tailAppended=false):
	// both place `tool:eval-late` at seq=2 and pull the previously-orphaned nested call
	// right beside it ahead of `a-later` (seq=5).
	const fastResult = R.journalOrderedRecords(
		withLater,
		[...withLater.records, outerToolRec],
		true,
	);
	const fullResult = R.journalOrderedRecords(
		withLater,
		[...withLater.records, outerToolRec],
		false,
	);
	assert.deepEqual(
		fastResult.map((r) => r.id),
		fullResult.map((r) => r.id),
		"tail-append fast path must match full journalOrderedRecords identically when outer tool arrives after orphan nested call",
	);
	assert.deepEqual(
		fastResult.map((r) => r.id),
		["u0", "a0", "tool:eval-late", `tool:eval-late:${hexOrphan}`, "a-later"],
	);
});

/*
 * THE REFUSED-FLIGHT BACKOFF (`orderRepairRetryWaitMs`).
 *
 * Live incident 2026-12-27 12:19 EST (host load ~90): the repair read hung the
 * full 20 s deadline and the effect re-dispatched it the moment it failed -
 * refusals at 12:19:23.435, 12:19:43.519, 12:20:03.557 (a 20.08 s cadence). The
 * wait is a pure decision over the recorded refusal, so it is driven directly.
 */
test("a refused order-repair flight backs off on the same debt, doubling to a cap", () => {
	const demand = { generation: "g1" };
	const backoff = { key: "k1", demand, failures: 1, failedAt: 10_000 };
	// Same authority, same demand, the moment after: the base wait, whole.
	assert.equal(
		R.orderRepairRetryWaitMs({ backoff, key: "k1", demand, now: 10_000 }),
		R.ORDER_REPAIR_BACKOFF_BASE_MS,
	);
	// Halfway through the window the answer is the REMAINDER, not a fresh window.
	assert.equal(
		R.orderRepairRetryWaitMs({
			backoff,
			key: "k1",
			demand,
			now: 10_000 + R.ORDER_REPAIR_BACKOFF_BASE_MS / 2,
		}),
		R.ORDER_REPAIR_BACKOFF_BASE_MS / 2,
	);
	// The window has closed: ask now.
	assert.equal(
		R.orderRepairRetryWaitMs({
			backoff,
			key: "k1",
			demand,
			now: 10_000 + R.ORDER_REPAIR_BACKOFF_BASE_MS,
		}),
		0,
	);
	// Consecutive refusals double the wait and stop at the cap.
	assert.equal(R.orderRepairBackoffMs(1), R.ORDER_REPAIR_BACKOFF_BASE_MS);
	assert.equal(R.orderRepairBackoffMs(2), R.ORDER_REPAIR_BACKOFF_BASE_MS * 2);
	assert.equal(R.orderRepairBackoffMs(3), R.ORDER_REPAIR_BACKOFF_BASE_MS * 4);
	assert.equal(R.orderRepairBackoffMs(50), R.ORDER_REPAIR_BACKOFF_MAX_MS);
	assert.equal(R.orderRepairBackoffMs(0), 0);
});

test("orderDemand updates on the same authority preserve backoff; a new authority or cleared backoff dispatches immediately", () => {
	const demand = { generation: "g1" };
	const backoff = { key: "k1", demand, failures: 4, failedAt: 10_000 };
	// A distinct orderDemand object arriving from live SSE ticks while the
	// backend is timing out must NOT reset backoff to 0 ms (that caused
	// back-to-back 20 s reconcile timeout loops under server load).
	assert.equal(
		R.orderRepairRetryWaitMs({
			backoff,
			key: "k1",
			demand: { generation: "g2" },
			now: 10_000,
		}),
		R.orderRepairBackoffMs(4),
	);
	assert.equal(
		R.orderRepairRetryWaitMs({
			backoff,
			key: "k1",
			demand: {},
			now: 15_000,
		}),
		R.orderRepairBackoffMs(4) - 5_000,
	);
	// Repeated refusals interleaved with fresh orderDemand ticks still climb
	// 5s -> 10s -> 20s -> 40s -> 60s on the same authority.
	const expected = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000];
	for (let failures = 1; failures <= expected.length; failures += 1) {
		assert.equal(
			R.orderRepairRetryWaitMs({
				backoff: {
					key: "k1",
					demand: { generation: `g${failures}` },
					failures,
					failedAt: 100_000,
				},
				key: "k1",
				demand: { generation: `g${failures + 1}` },
				now: 100_000,
			}),
			expected[failures - 1],
		);
	}
	// A new authority (session switch, reconnect, gap boundary, view epoch) asks now.
	assert.equal(
		R.orderRepairRetryWaitMs({ backoff, key: "k2", demand, now: 10_000 }),
		0,
	);
	// And a cleared backoff (after any answered flight) is the ordinary no-wait.
	assert.equal(
		R.orderRepairRetryWaitMs({ backoff: null, key: "k1", demand, now: 10_000 }),
		0,
	);
});
