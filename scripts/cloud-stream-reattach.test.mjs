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
const { useCloudCanonicalSession, cloudStreamNeedsRunnerReattach } =
	await import(path.href).finally(() => unlink(path));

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
