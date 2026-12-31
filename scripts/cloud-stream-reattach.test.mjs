import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

/*
 * THE CLOUD STREAM'S PROVISIONING → RUNNING RE-ATTACH (P7 launch QA, defect 2).
 *
 * P3's `GET /cloud/sessions/{sid}/stream` attaches the runner projection ONLY
 * when the session row is already `running` with a daemon_session_id at connect
 * time (StreamSession's upstream goroutine re-reads the row once and returns
 * otherwise; its 1 s status poller never attaches a runner later). A stream
 * opened while the session is `provisioning` therefore carries `snapshot` +
 * `session_status` frames and nothing else, forever. The hook must re-open once
 * the status observed on that connection flips to `running` — and must NOT
 * re-open when the connection was opened while already running (that would
 * loop).
 *
 * Driven through the real hook and the real `subscribeCloudDesktopStream`
 * native path: only `window.api.desktop` is synthetic.
 */

const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const bundle = await build({
	stdin: {
		contents: `
export {paintPendingSend, discardPendingSends, pendingSendsForView, settlePendingSend} from "./src/renderer/src/shared/hooks/use-canonical-session";
export {admitChatDraft, resetCloudAccess, useCanonicalSessionsStore, resynthesisePendingSend} from "./src/renderer/src/shared/store/canonical-sessions-store";
export {stageCloudUploadFiles, clearQueuedCloudUploads} from "./src/renderer/src/features/remote-compute/cloud-upload-queue";
export {retainedSentPrompt} from "./src/renderer/src/shared/store/paint-cache";
export { useCloudCanonicalSession } from "./src/renderer/src/shared/hooks/use-cloud-canonical-session";
export { cloudStreamNeedsRunnerReattach } from "./src/renderer/src/features/remote-compute/cloud-transcript-stream";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	jsx: "automatic",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@features": "./src/renderer/src/features",
		"@shared": "./src/renderer/src/shared",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "empty",
		".webp": "empty",
		".png": "empty",
	},
	define: { "import.meta.env": "{}" },
});
const path = new URL(
	`./_cloud-stream-reattach-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(path, bundle.outputFiles[0].contents);
const {
	useCloudCanonicalSession,
	cloudStreamNeedsRunnerReattach,
	paintPendingSend,
	settlePendingSend,
	admitChatDraft,
	resetCloudAccess,
	resynthesisePendingSend,
	pendingSendsForView,
	retainedSentPrompt,
	stageCloudUploadFiles,
	clearQueuedCloudUploads,
	discardPendingSends,
	useCanonicalSessionsStore,
} = await import(path.href).finally(() => unlink(path));

const SESSION = "cloud:cs_abc";
const BARE = "cs_abc";

const SUMMARY = (status) => ({
	id: BARE,
	session_id: BARE,
	title: "Cloud task",
	status,
	compute_mode: "cheap",
});

/** One SSE frame body as P3 writes it: type + epoch + monotonic version. */
const frame = (epoch, version, fields) =>
	JSON.stringify({ epoch, version, ...fields });

const snapshot = (epoch, version, status, tail = []) =>
	frame(epoch, version, {
		type: "snapshot",
		session: SUMMARY(status),
		turn_running: false,
		messages_tail: tail,
	});

const statusFrame = (epoch, version, status) =>
	frame(epoch, version, {
		type: "session_status",
		status,
		session: SUMMARY(status),
		turn_running: false,
	});

const projection = (epoch, version, messages) =>
	frame(epoch, version, {
		type: "projection",
		session_id: BARE,
		session: SUMMARY("running"),
		projection: { session_id: BARE, messages },
		messages,
	});

/** Native desktop stream stub: records every subscribe and every dispose. */
let subscribers = [];
let historyRequests = [];
const installWindow = (t) => {
	subscribers = [];
	historyRequests = [];
	discardPendingSends(SESSION);
	useCanonicalSessionsStore.setState({ cloudSummaries: {}, sessions: [] });
	window.api = {
		desktop: {
			stream: {
				subscribe: (args, cb) => {
					const record = { args, cb, disposed: 0 };
					subscribers.push(record);
					return {
						dispose: () => {
							record.disposed += 1;
						},
					};
				},
			},
			request: async (req) => {
				if (req.op === "cloud_sessions.history") {
					historyRequests.push(req);
					return {
						status: 200,
						body: {
							messages: [],
							entries: [],
							next_cursor: null,
							has_more: false,
						},
					};
				}
				return { status: 404, body: {} };
			},
		},
	};
	t.after(() => {
		Reflect.deleteProperty(window, "api");
	});
};

/** Mount the real hook; `latest()` reads its current handle after each act(). */
const mountHook = async (t, sessionId = SESSION) => {
	const root = createRoot(document.getElementById("root"));
	let latest = null;
	const Pane = ({ id }) => {
		latest = useCloudCanonicalSession(id, true, {});
		return null;
	};
	await act(async () => {
		root.render(createElement(Pane, { id: sessionId }));
	});
	t.after(async () => {
		await act(async () => root.unmount());
	});
	return {
		latest: () => latest,
		push: async (record, body) => {
			await act(async () => {
				record.cb({
					kind: "data",
					data: typeof body === "string" ? body : JSON.stringify(body),
				});
			});
		},
		pushRaw: async (record, data) => {
			await act(async () => {
				record.cb({ kind: "data", data });
			});
		},
		settle: async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		},
	};
};

test("the predicate acts only on a non-running → running transition", () => {
	assert.equal(cloudStreamNeedsRunnerReattach("provisioning", "running"), true);
	assert.equal(cloudStreamNeedsRunnerReattach("hibernated", "running"), true);
	assert.equal(cloudStreamNeedsRunnerReattach("reclaiming", "running"), true);
	// Opened while already running: no transition, so no loop.
	assert.equal(cloudStreamNeedsRunnerReattach(null, "running"), false);
	assert.equal(cloudStreamNeedsRunnerReattach("running", "running"), false);
	assert.equal(
		cloudStreamNeedsRunnerReattach("provisioning", "provisioning"),
		false,
	);
	assert.equal(cloudStreamNeedsRunnerReattach("running", "hibernating"), false);
	assert.equal(cloudStreamNeedsRunnerReattach("running", null), false);
});

test("changing Cloud authority retires the old stream and its catalogue writes", async (t) => {
	installWindow(t);
	const original = useCanonicalSessionsStore.getState();
	useCanonicalSessionsStore.setState({ cloudCatalogueOwner: "a" });
	const hook = await mountHook(t);
	t.after(() => useCanonicalSessionsStore.setState(original));
	const [old] = subscribers;
	await hook.push(old, statusFrame("e1", 1, "provisioning"));
	assert.ok(useCanonicalSessionsStore.getState().cloudSummaries[SESSION]);
	await act(async () => {
		useCanonicalSessionsStore.setState({ cloudCatalogueOwner: null });
		useCanonicalSessionsStore
			.getState()
			.settleCloudCatalogue([], { capacityEnabled: false });
	});
	assert.equal(old.disposed, 1);
	await hook.push(old, statusFrame("e1", 2, "running"));
	assert.deepEqual(useCanonicalSessionsStore.getState().cloudSummaries, {});
	assert.equal(subscribers.length, 1);
	assert.equal(hook.latest().turnRunning, false);
});

test("same-owner denial and regrant cannot restore the old transcript or busy prompt", async (t) => {
	installWindow(t);
	const original = useCanonicalSessionsStore.getState();
	useCanonicalSessionsStore.setState({
		cloudCatalogueOwner: "a",
		activeSessionId: SESSION,
	});
	const hook = await mountHook(t);
	t.after(() => useCanonicalSessionsStore.setState(original));
	const [old] = subscribers;
	const message = {
		id: "m",
		role: "user",
		text: "PRIVATE",
		created_at: 1700000000,
	};
	await hook.push(old, snapshot("e", 1, "running", [message]));
	assert.ok(hook.latest().handle.transcript.records.length);
	window.api.desktop.request = async () => ({ status: 403, body: {} });
	await act(async () => {
		resetCloudAccess("a", false);
		useCanonicalSessionsStore
			.getState()
			.settleCloudCatalogue([], { capacityEnabled: true, complete: true });
	});
	await hook.settle();
	await hook.push(old, snapshot("e", 2, "running", [message]));
	assert.equal(hook.latest().handle.transcript.records.length, 0);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(useCanonicalSessionsStore.getState().activeSessionId, null);
	assert.deepEqual(useCanonicalSessionsStore.getState().cloudSummaries, {});
});

test("a stream opened while provisioning re-attaches once the status flips to running", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	assert.equal(subscribers.length, 1, "one stream opened on mount");
	assert.equal(subscribers[0].args.sessionId, SESSION);

	// Provisioning connection: snapshot + status frames only (P3 attaches no runner).
	await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
	await hook.push(subscribers[0], statusFrame("e1", 2, "provisioning"));
	assert.equal(subscribers.length, 1, "provisioning frames never re-open");
	assert.equal(hook.latest().handle.status, "live");

	// The 1 s status poller reports the transition.
	await hook.push(subscribers[0], statusFrame("e1", 3, "running"));
	assert.equal(subscribers[0].disposed, 1, "old provisioning stream is closed");
	assert.equal(subscribers.length, 2, "a fresh stream re-attaches the runner");
	assert.equal(subscribers[1].args.sessionId, SESSION);
	assert.ok(
		historyRequests.length >= 2,
		"the re-attach forces a tail history read",
	);

	// New connection: fresh snapshot epoch, then live projections.
	const message = {
		id: "m1",
		role: "assistant",
		text: "STREAMED_LIVE_TOKEN",
		created_at: 1700000000,
	};
	await hook.push(subscribers[1], snapshot("e2", 1, "running", [message]));
	const afterSnapshot = hook.latest().handle.transcript.records.length;

	// Re-delivering the same message in a projection must not duplicate it.
	await hook.push(subscribers[1], projection("e2", 2, [message]));
	assert.equal(
		hook.latest().handle.transcript.records.length,
		afterSnapshot,
		"same message id delivered twice stays one row",
	);
	assert.ok(afterSnapshot >= 1, "the streamed message reached the transcript");

	// A late frame from the old epoch is stale, never another re-attach.
	await hook.push(subscribers[1], statusFrame("e1", 4, "running"));
	assert.equal(subscribers.length, 2, "no re-attach loop after the flip");
	assert.equal(subscribers[1].disposed, 0);
});

test("a stream opened while already running does not re-open on its own snapshot", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	assert.equal(subscribers.length, 1);

	await hook.push(subscribers[0], snapshot("e1", 1, "running"));
	await hook.push(subscribers[0], statusFrame("e1", 2, "running"));
	await hook.push(
		subscribers[0],
		projection("e1", 3, [
			{ id: "m2", role: "assistant", text: "hello", created_at: 1700000000 },
		]),
	);
	assert.equal(subscribers.length, 1, "a running-opened stream stays put");
	assert.equal(subscribers[0].disposed, 0);
	assert.ok(hook.latest().handle.transcript.records.length >= 1);
});

test("the raw P4/P3 relay bytes (missing event:) drive the same re-attach", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	// Native path delivers JSON data only; epoch/type ride inside the body.
	await hook.pushRaw(subscribers[0], snapshot("e1", 1, "provisioning"));
	await hook.pushRaw(subscribers[0], statusFrame("e1", 2, "running"));
	assert.equal(subscribers.length, 2, "re-attached from body-only frames");
	assert.equal(subscribers[0].disposed, 1);
});

// Actual P3 proxy shape. The runner speaks SessionProjection (kind, not
// role), and P3 repeats its transcript under both aliases.
const runner = (version, streaming, transcript, extra = {}) =>
	frame("e1", version, {
		type: "projection",
		session_id: BARE,
		projection: { streaming, transcript, context_tokens: 4321, ...extra },
		messages: transcript,
		messages_tail: transcript,
	});

test("cloud uses the runner streaming edge, live row kinds, grouped tools and usage, ignoring stale heartbeat busy", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	const rows = [
		{ id: "u1", kind: "user", text: "Review this" },
		{ id: "r1", kind: "reasoning", text: "private" },
		{
			id: "t1",
			kind: "tool",
			tool_name: "read",
			tool_call_id: "tool1",
			tool_state: "running",
			text: "",
		},
		{ id: "a1", kind: "assistant", text: "Checking", final: false },
	];
	await hook.push(channel, runner(2, true, rows));
	assert.equal(hook.latest().turnRunning, true);
	assert.equal(hook.latest().projection.context_tokens, 4321);
	const records = () => hook.latest().handle.transcript.records;
	assert.deepEqual(
		records().map((r) => r.kind),
		["user", "tool", "assistant"],
	);
	assert.equal(records()[1].phase, "running");
	assert.equal(records()[2].streaming, true);
	await hook.push(channel, statusFrame("e1", 3, "running"));
	assert.equal(
		hook.latest().turnRunning,
		true,
		"lagging mirror cannot end live work",
	);
	const catalogue = useCanonicalSessionsStore.getState().sessions;
	await hook.push(
		channel,
		runner(4, true, [
			...rows.slice(0, 3),
			{ ...rows[3], text: "Checking progress" },
		]),
	);
	assert.equal(records()[2].text, "Checking progress");
	assert.equal(
		useCanonicalSessionsStore.getState().sessions,
		catalogue,
		"no per-token sidebar publish",
	);
	await hook.push(
		channel,
		runner(5, false, [
			...rows.slice(0, 2),
			{ ...rows[2], tool_state: "done" },
			{ ...rows[3], text: "Complete", final: true },
		]),
	);
	assert.equal(records()[1].phase, "done");
	assert.equal(records()[2].streaming, false);
	assert.equal(hook.latest().turnRunning, false);
	await hook.push(
		channel,
		frame("e1", 6, {
			type: "session_status",
			status: "running",
			turn_running: true,
		}),
	);
	assert.equal(
		hook.latest().turnRunning,
		false,
		"stale mirror cannot resurrect thinking",
	);
});

test("the first echo survives provisioning, late snapshots and runner ID replacement without duplicate prompts", async (t) => {
	installWindow(t);
	paintPendingSend(SESSION, {
		id: "client",
		text: "Read the repo",
		images: [],
		opening: true,
	});
	const hook = await mountHook(t);
	assert.equal(hook.latest().turnRunning, true);
	const records = () => hook.latest().handle.transcript.records;
	assert.equal(records()[0].text, "Read the repo");
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	assert.equal(hook.latest().starting, true);
	await hook.push(subscribers[0], statusFrame("cold", 2, "running"));
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().turnRunning, true);
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	await hook.push(
		subscribers[1],
		runner(2, true, [{ kind: "user", id: "runner", text: "Read the repo" }]),
	);
	assert.equal(records().length, 1);
	assert.equal(records()[0].id, "runner");
	assert.equal(
		records()[0].mountKey,
		"client",
		"keep the visible prompt's identity",
	);
	assert.equal(retainedSentPrompt(records(), "client"), "runner");
	const mounted = records()[0];
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	assert.equal(hook.latest().starting, false);
	assert.equal(records().length, 1);
	await hook.push(
		subscribers[1],
		runner(3, false, [
			{ kind: "user", id: "runner", text: "Read the repo" },
			{ kind: "assistant", id: "a", text: "Done" },
		]),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(records().length, 2);
	assert.equal(
		records()[0],
		mounted,
		"the same prompt survives streaming updates",
	);
	assert.equal(
		records()[0].mountKey,
		"client",
		"later projections keep the same row",
	);
});

test("a refused upload keeps its recovery row without waiting for an agent", async (t) => {
	installWindow(t);
	paintPendingSend(SESSION, { id: "retry", text: "Read the file", images: [] });
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	assert.equal(hook.latest().turnRunning, true);
	settlePendingSend(SESSION, "retry");
	await hook.push(channel, snapshot("e1", 2, "running"));
	assert.equal(hook.latest().turnRunning, false);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((row) => row.text),
		["Read the file"],
	);
});

for (const outcome of ["gateway", "disconnect", "refused"]) {
	test(`a cloud steer with a ${outcome} reply stays idle until a matching runner receipt`, async (t) => {
		installWindow(t);
		const key = `send:${SESSION}`;
		const text = "Read the file";
		const request = window.api.desktop.request;
		window.api.desktop.request = async (req) => {
			if (req.op !== "cloud_sessions.steer") return request(req);
			if (outcome === "disconnect") throw new Error("Network unavailable");
			return outcome === "refused"
				? { status: 503, body: { error: { code: "admission_unavailable" } } }
				: { status: 502, body: { error: { code: "relay_unavailable" } } };
		};
		const store = useCanonicalSessionsStore;
		store.setState({ drafts: {}, cloudRefusals: {} });
		t.after(() => store.setState({ drafts: {}, cloudRefusals: {} }));
		const hook = await mountHook(t);
		const channel = subscribers[0];
		const earlier = { kind: "user", id: "old", text };
		await hook.push(channel, snapshot("e1", 1, "running", [earlier]));
		await act(async () => {
			assert.equal(
				await admitChatDraft(
					key,
					{
						text,
						attachments: [],
						images: [],
						mode: "prompt",
						cwd: "/workspace",
					},
					SESSION,
				),
				null,
			);
		});
		const draft = store.getState().drafts[key];
		assert.ok(draft.error);
		assert.equal(draft.admissionAttempted, outcome !== "refused");
		if (outcome === "disconnect") {
			discardPendingSends(SESSION);
			assert.equal(resynthesisePendingSend(key, draft), true);
		}
		const rows = () => hook.latest().handle.transcript.records;
		const history = [
			earlier,
			{ kind: "user", id: "older", text, created_at: 1700000000 },
			{ kind: "user", id: "other", text: "Unrelated" },
		];
		await hook.push(channel, runner(2, false, history));
		assert.equal(hook.latest().turnRunning, false);
		assert.ok(store.getState().drafts[key]?.error);
		assert.equal(rows().filter((row) => row.local).length, 1);
		await hook.push(
			channel,
			runner(3, true, [...history, { kind: "user", id: "new", text }]),
		);
		const confirmed = outcome !== "refused";
		assert.equal(rows().filter((row) => row.local).length, confirmed ? 0 : 1);
		assert.equal(
			rows().find((row) => row.id === "new").mountKey,
			confirmed ? draft.admissionRequestId : undefined,
		);
		assert.equal(Boolean(store.getState().drafts[key]?.error), !confirmed);
		assert.equal(
			Object.keys(store.getState().cloudRefusals).length,
			confirmed ? 0 : 1,
		);
	});
}

for (const outcome of [
	"stale",
	"refused",
	"upload",
	"gateway",
	"disconnect",
	"accepted",
	"exact",
]) {
	test(`cloud receipt race (${outcome}) respects dispatch timing and the command result`, async (t) => {
		installWindow(t);
		const key = `send:${SESSION}`;
		const text = "Same request";
		const request = window.api.desktop.request;
		const entered = Promise.withResolvers();
		const response = Promise.withResolvers();
		const store = useCanonicalSessionsStore;
		store.setState({ drafts: {}, cloudRefusals: {} });
		t.after(() => {
			store.setState({ drafts: {}, cloudRefusals: {} });
			clearQueuedCloudUploads(key);
		});
		if (outcome === "upload")
			stageCloudUploadFiles(key, [new File(["fixture"], "file.txt")]);
		window.api.desktop.request = async (req) => {
			if (req.op === "cloud_sessions.get")
				return { status: 200, body: SUMMARY("running") };
			if (
				req.op !== "cloud_sessions.steer" &&
				req.op !== "cloud_sessions.upload"
			)
				return request(req);
			entered.resolve(req.op);
			return response.promise;
		};
		const hook = await mountHook(t);
		const channel = subscribers[0];
		await hook.push(channel, snapshot("e1", 1, "running"));
		let send;
		await act(async () => {
			send = admitChatDraft(
				key,
				{
					text,
					attachments: [],
					images: [],
					mode: "prompt",
					cwd: "/workspace",
				},
				SESSION,
			);
			assert.equal(
				await entered.promise,
				outcome === "upload" ? "cloud_sessions.upload" : "cloud_sessions.steer",
			);
		});
		const id = store.getState().drafts[key].admissionRequestId;
		const owner = {
			kind: "user",
			id: outcome === "exact" ? id : "runner-id",
			text,
			...(outcome === "stale" || outcome === "exact"
				? { created_at: 1700000000 }
				: {}),
		};
		const rows = () => hook.latest().handle.transcript.records;
		await hook.push(channel, runner(2, false, [owner]));
		const before = rows();
		let result;
		await act(async () => {
			if (outcome === "disconnect")
				response.reject(new Error("Network unavailable"));
			else
				response.resolve(
					outcome === "accepted"
						? { status: 200, body: { ok: true } }
						: outcome === "gateway"
							? { status: 502, body: {} }
							: {
									status: 503,
									body: { error: { code: "admission_unavailable" } },
								},
				);
			result = await send;
		});
		const accepted = ["accepted", "gateway", "disconnect", "exact"].includes(
			outcome,
		);
		assert.equal(before.length, ["upload", "stale"].includes(outcome) ? 2 : 1);
		if (before.length === 1)
			assert.equal(before[0].mountKey ?? before[0].id, id);
		assert.equal(result, accepted ? SESSION : null);
		await hook.push(channel, runner(3, false, [owner]));
		assert.equal(Boolean(store.getState().drafts[key]?.error), !accepted);
		assert.equal(rows().length, accepted ? 1 : 2);
		assert.equal(rows().filter((row) => row.local).length, accepted ? 0 : 1);
		assert.equal(
			rows()[0].mountKey,
			accepted && outcome !== "exact" ? id : undefined,
		);
		assert.equal(hook.latest().turnRunning, false);
	});
}

test("an exact receipt outranks repeated text and cannot retire a newer draft", async (t) => {
	installWindow(t);
	const key = `send:${SESSION}`;
	const text = "same prompt";
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	paintPendingSend(SESSION, { id: "first", text, images: [] });
	settlePendingSend(SESSION, "first", key);
	paintPendingSend(SESSION, { id: "second", text, images: [] });
	const next = {
		key,
		admissionRequestId: "third",
		admissionAttempted: true,
		pending: false,
		error: "retry",
	};
	useCanonicalSessionsStore.setState({ drafts: { [key]: next } });
	t.after(() => useCanonicalSessionsStore.setState({ drafts: {} }));
	await hook.push(
		channel,
		runner(2, false, [
			{ kind: "user", id: "runner", text },
			{ kind: "user", id: "first", text },
		]),
	);
	const rows = hook.latest().handle.transcript.records;
	assert.deepEqual(
		rows.map((row) => row.mountKey ?? row.id),
		["second", "first"],
	);
	assert.equal(useCanonicalSessionsStore.getState().drafts[key], next);
});

test("a silent runner connection heals with backoff and preserves content across epochs; idle is left alone", async (t) => {
	installWindow(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("cold", 1, "running"));
	await act(async () => t.mock.timers.tick(5_000));
	assert.equal(subscribers[0].disposed, 1);
	await act(async () => t.mock.timers.tick(2_000));
	assert.equal(subscribers.length, 2);
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	await hook.push(
		subscribers[1],
		runner(2, true, [
			{ id: "a", kind: "assistant", text: "Live answer", final: false },
		]),
	);
	await act(async () => t.mock.timers.tick(20_000));
	assert.equal(subscribers[1].disposed, 1);
	await act(async () => t.mock.timers.tick(2_000));
	assert.equal(subscribers.length, 3);
	await hook.push(subscribers[2], snapshot("e2", 1, "running"));
	assert.equal(hook.latest().handle.transcript.records[0].text, "Live answer");
	assert.equal(hook.latest().projection.context_tokens, 4321);
	await hook.push(
		subscribers[2],
		frame("e2", 2, {
			type: "projection",
			projection: {
				streaming: false,
				transcript: [{ id: "a", kind: "assistant", text: "Done" }],
			},
		}),
	);
	await act(async () => t.mock.timers.tick(120_000));
	assert.equal(subscribers.length, 3);
	assert.equal(hook.latest().handle.transcript.records[0].text, "Done");
});

const enqueue = (id, text = id) =>
	paintPendingSend(SESSION, { id, text, images: [] });
const pendingIds = () => pendingSendsForView(SESSION).map(({ id }) => id);

test("a coalesced projection reconciles each queued owner exactly once, including repeated prompts", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	const rows = [{ kind: "user", id: "old", text: "repeat" }];
	await hook.push(channel, runner(2, true, rows));
	enqueue("one", "repeat");
	enqueue("two", "different");
	enqueue("three", "repeat");
	await hook.push(channel, runner(3, true, rows));
	assert.deepEqual(
		pendingIds(),
		["one", "two", "three"],
		"an old equal prompt is not a receipt",
	);
	rows.push(
		{ kind: "user", id: "a", text: "repeat" },
		{ kind: "user", id: "b", text: "different" },
	);
	await hook.push(channel, runner(4, true, rows));
	assert.deepEqual(pendingIds(), ["three"]);
	await hook.push(channel, runner(5, false, rows, { queued_count: 0 }));
	assert.deepEqual(
		pendingIds(),
		["three"],
		"an idle edge cannot consume a later prompt",
	);
	rows.push({ kind: "user", id: "c", text: "repeat" });
	await hook.push(channel, runner(6, false, rows, { queued_count: 0 }));
	assert.deepEqual(pendingIds(), []);
	assert.equal(hook.latest().turnRunning, false);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((m) => m.id),
		["old", "a", "b", "c"],
	);
	const records = hook.latest().handle.transcript.records;
	assert.deepEqual(
		records.map((row) => row.mountKey),
		[undefined, "one", "two", "three"],
	);
	assert.equal(retainedSentPrompt(records, "one"), null);
	assert.equal(retainedSentPrompt(records, "three"), "c");
});

test("one full projection can reconcile a cold start and all its steers", async (t) => {
	installWindow(t);
	const ids = ["one", "two", "three"];
	for (const id of ids) enqueue(id);
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	await hook.push(subscribers[0], statusFrame("cold", 2, "running"));
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	const rows = ids.map((text) => ({
		id: `server-${text}`,
		kind: "user",
		text,
	}));
	await hook.push(subscribers[1], runner(2, true, rows));
	assert.deepEqual(pendingIds(), []);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((m) => m.id),
		rows.map((m) => m.id),
	);
	await hook.push(subscribers[1], runner(3, false, rows, { queued_count: 0 }));
	assert.equal(hook.latest().turnRunning, false);
});

for (const code of ["relay_not_ready", "conflict"]) {
	test(`cold interrupt reports ${code} and only retries on a new press`, async (t) => {
		installWindow(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		enqueue("first");
		const hook = await mountHook(t);
		await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
		const requests = [];
		window.api.desktop.request = async (req) => {
			requests.push(req);
			if (requests.length === 1)
				return { status: 409, body: { error: { code } } };
			return { status: 200, body: { status: "hibernating" } };
		};
		await act(async () => {
			hook.latest().onStop();
			hook.latest().onStop();
		});
		assert.equal(hook.latest().stopUnconfirmed, true);
		assert.equal(hook.latest().stopPending, false);
		assert.deepEqual(pendingIds(), ["first"]);
		await act(async () => t.mock.timers.tick(60_000));
		assert.deepEqual(requests, [
			{ op: "cloud_sessions.stop", sessionId: BARE, mode: "interrupt" },
		]);
		await act(async () => hook.latest().onStop());
		assert.deepEqual(
			requests.map((r) => r.mode),
			["interrupt", "interrupt"],
		);
		assert.equal(hook.latest().stopUnconfirmed, false);
		assert.equal(hook.latest().turnRunning, false);
		assert.deepEqual(pendingIds(), []);
		await hook.push(subscribers[0], statusFrame("cold", 2, "hibernated"));
		assert.equal(hook.latest().turnRunning, false);
	});
}

test("early Stop followed by the first idle runner projection stays settled across stale busy snapshots", async (t) => {
	installWindow(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	enqueue("first");
	const hook = await mountHook(t);
	const channel = subscribers[0];
	const busySnapshot = (epoch, status) =>
		frame(epoch, 1, {
			type: "snapshot",
			session: SUMMARY(status),
			turn_running: true,
		});
	await hook.push(channel, busySnapshot("e1", "provisioning"));
	const requests = [];
	window.api.desktop.request = async (req) => {
		requests.push(req);
		return { status: 200, body: { status: "running" } };
	};
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().stopPending, true);
	await hook.push(
		channel,
		frame("e1", 2, {
			type: "projection",
			session: SUMMARY("running"),
			projection: {
				streaming: false,
				messages: [{ id: "runner", kind: "user", text: "first" }],
			},
		}),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().stopPending, false);
	assert.deepEqual(pendingIds(), []);
	await act(async () => t.mock.timers.tick(3_000));
	assert.equal(
		subscribers.length,
		1,
		"an already attached runner must not be replaced",
	);
	assert.deepEqual(
		requests.map((r) => r.mode),
		["interrupt"],
	);
	await hook.push(channel, busySnapshot("e2", "running"));
	assert.equal(hook.latest().turnRunning, false);
	await hook.push(channel, statusFrame("e2", 2, "running"));
	assert.equal(hook.latest().turnRunning, false);
});

for (const status of ["running", "hibernating", "provisioning"]) {
	test(`acknowledged ${status} Stop retires every send at the press and preserves later sends`, async (t) => {
		installWindow(t);
		enqueue("one", "repeat");
		enqueue("two", "repeat");
		enqueue("three");
		const hook = await mountHook(t);
		await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
		const response = Promise.withResolvers();
		const requests = [];
		window.api.desktop.request = (req) => {
			requests.push(req);
			return response.promise;
		};
		await act(async () => hook.latest().onStop());
		assert.equal(hook.latest().stopPending, true);
		if (status === "running")
			await hook.push(subscribers[0], runner(2, false, []));
		enqueue("four");
		await act(async () => response.resolve({ status: 200, body: { status } }));
		assert.deepEqual(
			requests.map((r) => r.mode),
			["interrupt"],
		);
		assert.deepEqual(pendingIds(), ["four"]);
		assert.equal(hook.latest().turnRunning, true);
		assert.equal(hook.latest().stopPending, false);
		assert.deepEqual(
			hook.latest().handle.transcript.records.map((m) => m.id),
			["four"],
		);
		if (status === "hibernating")
			await hook.push(subscribers[0], statusFrame("e1", 2, "hibernated"));
		assert.deepEqual(pendingIds(), ["four"]);
	});
}

test("a queue-only interrupt leaves the VM booting without retaining a wait or hibernating it", async (t) => {
	installWindow(t);
	enqueue("one");
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
	const requests = [];
	window.api.desktop.request = async (req) => {
		requests.push(req);
		return { status: 200, body: { status: "provisioning" } };
	};
	await act(async () => hook.latest().onStop());
	await hook.push(subscribers[0], statusFrame("e1", 2, "provisioning"));
	assert.deepEqual(
		requests.map((r) => r.mode),
		["interrupt"],
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().stopPending, false);
});

test("active stop refuses false success on HTTP errors; a late failure cannot override an idle frame", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("e1", 1, "running"));
	const rows = [{ kind: "user", id: "u", text: "hello" }];
	await hook.push(subscribers[0], runner(2, true, rows));
	window.api.desktop.request = async () => ({
		status: 422,
		body: { error: { message: "unsafe" } },
	});
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().turnRunning, true);
	assert.equal(hook.latest().stopUnconfirmed, true);
	assert.equal(hook.latest().handle.transcript.records.length, 1);
	const response = Promise.withResolvers();
	window.api.desktop.request = () => response.promise;
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().stopPending, true);
	await hook.push(
		subscribers[0],
		runner(3, false, rows, { stop_reason: "aborted" }),
	);
	await act(async () => response.resolve({ status: 500, body: {} }));
	assert.equal(hook.latest().stopPending, false);
	assert.equal(hook.latest().stopUnconfirmed, false);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(subscribers.length, 1);
});

test("turn completion does not require a messages alias or a final transcript payload", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	await hook.push(
		channel,
		frame("e1", 2, {
			type: "projection",
			projection: {
				streaming: true,
				transcript: [
					{ kind: "assistant", text: "Message", id: "o1", final: false },
				],
			},
		}),
	);
	assert.equal(hook.latest().turnRunning, true);
	await hook.push(
		channel,
		frame("e1", 3, {
			type: "projection",
			projection: { streaming: false, stop_reason: "aborted" },
		}),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().handle.transcript.records[0].text, "Message");
	assert.equal(hook.latest().handle.transcript.records[0].streaming, false);
});
