import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE CHECKPOINT HOOK'S POLICY — one manifest read, a bounded warm, and the
 * poll that waits only for what the reader asked about (design D2/D5/D10).
 *
 * The hook is driven through a real client renderer rather than restated,
 * because its state IS its effects: when the fetch starts, when the poll arms
 * and disarms, and what a failure does to the manifest already on screen.
 * `renderToStaticMarkup` — what `warm-session.test.mjs` uses for its
 * effect-free twin — would run none of that.
 *
 * Fake timers are the point, not a convenience: the poll's contract is
 * "1.5 s apart, ~45 s at most", and a suite that literally waited 45 s would
 * be replaced by one that counts requests. Both `setTimeout` and `Date` are
 * mocked, so the deadline arithmetic moves with the ticks.
 */

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { useCheckpoints } from "./src/renderer/src/features/chat/canonical/use-checkpoints";
			export { CHECKPOINT_BUILD_POLL_MIN_MS, CHECKPOINT_BUILD_POLL_MAX_MS } from "./src/renderer/src/features/chat/canonical/use-checkpoints";
			/*
			 * The manifest MEMORY is window state, and it survives a mount -
			 * which is exactly what most of the arms here must not inherit: each
			 * scripts a window's own first read (of a working op, of a missing
			 * one, of a blip). freshWindow is how an arm says so, and the arms
			 * that are ABOUT the memory do not call it.
			 */
			export { __resetCheckpointManifestCache, loadCheckpointManifest, warmCheckpointManifest } from "./src/renderer/src/features/chat/canonical/checkpoint-manifest-cache";
			import { useState } from "react";
			import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			import { useOpenPrefetch } from "./src/renderer/src/features/chat/canonical/use-open-prefetch";
			/*
			 * The probe: one client render per mount, and every render hands its
			 * answer to the tracker so a test reads the LAST one after any
			 * sequence of interactions.
			 */
			export function Harness({ sessionId, track }) {
				track(useCheckpoints(sessionId));
				return null;
			}
			/*
			 * The PANE's composition, for the one arm whose subject is the two reads
			 * sharing an owner (agent review round 2, R3): the transcript's hook and
			 * the open's prefetch, mounted together, with the capability answer
			 * arriving LATER when the advertised prop flips. Kept separate from
			 * Harness above so no existing arm's request environment changes.
			 */
			/*
			 * PARENT AND CHILD, because that is the app's order and the arms about the
			 * marker depend on it (agent review round 3, R9): React runs the CHILD's
			 * effects before the parent's, so here the hook's read starts first and the
			 * parent's prefetch joins it in flight - the opposite of calling both in one
			 * component, which is what the round pointed out the earlier harness did.
			 * A withPrefetch of false is a hook-only mount: no warm at all.
			 */
			function Prefetched({ sessionId, track }) {
				track(useCheckpoints(sessionId));
				return null;
			}
			function PrefetchParent({ sessionId, track, advertised, withPrefetch }) {
				if (withPrefetch) useOpenPrefetch(sessionId, advertised === true);
				return createElement(Prefetched, { sessionId, track });
			}
			export function PrefetchHarness({
				sessionId,
				track,
				advertised,
				withPrefetch = true,
			}) {
				/*
				 * The provider lives INSIDE the bundle, because react-query is bundled
				 * here (only react and react-dom are external) - a QueryClient from the
				 * test file would be a second copy of the context and would not satisfy
				 * this hook. Per mount, so no arm inherits another's query cache, and
				 * with retries off, because these arms count requests.
				 */
				const [client] = useState(
					() => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
				);
				return createElement(
					QueryClientProvider,
					{ client },
					createElement(PrefetchParent, {
						sessionId,
						track,
						advertised,
						withPrefetch,
					}),
				);
			}
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	external: ["react", "react-dom", "react/jsx-runtime"],
	write: false,
	plugins: [
		{
			name: "checkpoints-transport-fixture",
			setup(builder) {
				// Only the network is faked, as `warm-session.test.mjs` does: the
				// rest of the real module stays real, and `desktopResult` becomes
				// this file's scripted backend.
				builder.onResolve({ filter: /desktop-api$/ }, () => ({
					path: "transport",
					namespace: "checkpoints-fixture",
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: "checkpoints-fixture" },
					() => ({
						contents: `export * from ${JSON.stringify(
							`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
						)}
export const desktopResult = (request) => globalThis.__checkpointRequest(request);`,
						loader: "js",
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
});
// Written beside this file rather than imported as a data: URL, for the reason
// `warm-session.test.mjs` gives: react stays external, and a data: URL has no
// base path from which to resolve it.
const bundlePath = new URL("./_use-checkpoints.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	Harness,
	PrefetchHarness,
	CHECKPOINT_BUILD_POLL_MIN_MS,
	CHECKPOINT_BUILD_POLL_MAX_MS,
	__resetCheckpointManifestCache,
	loadCheckpointManifest,
	warmCheckpointManifest,
} = await import(bundlePath.href);
await unlink(bundlePath);
const { createRoot } = await import("react-dom/client");

/**
 * Start this arm's window with no manifest memory at all.
 *
 * Called by every arm that scripts its own first read (which is all of them but
 * the memory arm): without it, one test's successful answer would seed the next
 * test's first render, and the assertion it makes about a failing read would be
 * about a window that had already read successfully.
 */
const freshWindow = () => __resetCheckpointManifestCache();

/** A manifest around a checkpoint list, with a ready index unless asked. */
const manifest = (checkpoints, index = { state: "ready" }) => ({
	session_id: "s1",
	index,
	checkpoints,
});

const user = (over = {}) => ({
	id: "u1",
	kind: "user",
	turn: 1,
	ts: 1780000000,
	seq: 10,
	text: "a message",
	...over,
});

const completion = (over = {}) => ({
	id: "c1",
	kind: "completion",
	turn: 1,
	ts: 1780000001,
	seq: 50,
	text: "an answer",
	naming: { state: "pending", name: null, summary: null },
	...over,
});

/**
 * A scripted backend. An array answers step by step, the last entry repeating
 * for a case that runs off the end; a function answers per request, for a test
 * whose op decides the shape. Every request is recorded. An answer that is an
 * `Error` is thrown, which is how a case models a missing route.
 */
function backend(script) {
	const requests = [];
	let index = 0;
	globalThis.__checkpointRequest = async (request) => {
		requests.push(request);
		let step;
		if (typeof script === "function") {
			step = script(request);
		} else if (Array.isArray(script)) {
			step = script[Math.min(index, script.length - 1)];
			index += 1;
		} else {
			// One answer for every request: an `Error` here models a route the
			// installed backend simply does not have.
			step = script;
		}
		if (step instanceof Error) throw step;
		return step;
	};
	return requests;
}

/** console.warn capture, since the hook's degradation contract is one warn. */
function captureWarnings() {
	const warns = [];
	const original = console.warn;
	console.warn = (...args) => {
		warns.push(args);
	};
	return {
		warns,
		restore: () => {
			console.warn = original;
		},
	};
}

/**
 * A DOM and a root for one case, rendering the probe harness; the tracker hands
 * every render's result to the test.
 */
async function mountHook(
	sessionId,
	{ prefetch = false, withPrefetch = true } = {},
) {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
	});
	const { window } = dom;
	const originals = new Map();
	const shims = {
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [name, value] of Object.entries(shims)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value,
		});
	}
	const root = createRoot(window.document.getElementById("root"));
	let latest = null;
	/* Every render's answer, in order: what the build-follow arms count. */
	const history = [];
	const track = (result) => {
		latest = result;
		history.push(result);
	};
	/*
	 * `prefetch: true` mounts the PANE's composition instead — the transcript's hook
	 * beside `useOpenPrefetch` — with the capability answer under the test's own
	 * control (`setAdvertised`), which is the seam agent review round 2's R3 needs:
	 * the answer arriving AFTER the mount is the shape that fired the second read.
	 */
	let advertisedNow = false;
	const render = async (id, advertised) => {
		await act(async () => {
			root.render(
				prefetch
					? React.createElement(PrefetchHarness, {
							sessionId: id,
							track,
							advertised: advertised ?? advertisedNow,
							withPrefetch,
						})
					: React.createElement(Harness, { sessionId: id, track }),
			);
		});
	};
	await render(sessionId);
	return {
		latest: () => latest,
		history,
		flush: async () => {
			await act(async () => {});
		},
		switchTo: async (id) => {
			await render(id);
		},
		/** The capability answer landing late (`prefetch` mounts only). */
		setAdvertised: async (value) => {
			advertisedNow = value;
			await render(sessionId, value);
		},
		close: async () => {
			await act(async () => {
				root.unmount();
			});
			for (const [name, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
			dom.window.close();
		},
	};
}

test("one manifest supplies user navigation and ordered preview entries", async () => {
	freshWindow();
	const u1 = user({ id: "u1", turn: 1 });
	const u2 = user({ id: "u2", turn: 2, seq: 60 });
	const requests = backend([
		manifest([
			u1,
			completion({ id: "c1", turn: 1 }),
			u2,
			completion({ id: "c2", turn: 2 }),
		]),
	]);
	const rail = await mountHook("s1");
	try {
		assert.equal(rail.latest().state, "ready");
		assert.equal(rail.latest().building, false);
		assert.deepEqual(
			rail.latest().checkpoints,
			[u1, u2],
			"completion rows never reach useActiveCheckpoint",
		);
		assert.deepEqual(
			rail.latest().railEntries.map(({ id }) => id),
			["u1", "c1", "u2", "c2"],
			"the preview retains each closing id in manifest order without another read",
		);
		assert.equal(
			"warm" in rail.latest(),
			false,
			"turn naming warm is removed from useCheckpoints",
		);
		assert.deepEqual(requests, [
			{ op: "sessions.checkpoints", sessionId: "s1" },
		]);
	} finally {
		await rail.close();
	}
});

test("a completion-only manifest exposes an empty user checkpoint list", async () => {
	freshWindow();
	backend([manifest([completion()])]);
	const rail = await mountHook("s1");
	try {
		assert.equal(rail.latest().state, "ready");
		assert.deepEqual(rail.latest().checkpoints, []);
	} finally {
		await rail.close();
	}
});

test("a missing op degrades without spamming: one warn per failure per conversation", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	const capture = captureWarnings();
	const requests = backend(new Error("404: unknown route"));
	const rail = await mountHook("s1");
	try {
		assert.equal(rail.latest().state, "error");
		assert.equal(rail.latest().building, false);
		assert.deepEqual(rail.latest().checkpoints, []);
		assert.equal(capture.warns.length, 1, "the load failure speaks once");
		/* A refresh while already broken keeps the state and does not re-log. */
		await act(async () => {
			rail.latest().refresh();
		});
		await rail.flush();
		assert.equal(rail.latest().state, "error");
		assert.equal(capture.warns.length, 1, "the sentence is latched");
		/* A new conversation earns its own latch. */
		await rail.switchTo("s2");
		assert.equal(rail.latest().state, "error");
		assert.equal(capture.warns.length, 2);
		assert.equal(requests.at(-1).sessionId, "s2");
	} finally {
		capture.restore();
		await rail.close();
	}
});

test("a refresh failure keeps the last manifest in view", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	const u1 = user();
	const requests = backend([manifest([u1, completion()]), new Error("blip")]);
	const capture = captureWarnings();
	const rail = await mountHook("s1");
	try {
		await act(async () => {
			rail.latest().refresh();
		});
		await rail.flush();
		assert.equal(rail.latest().state, "ready", "the viewer keeps what it had");
		assert.deepEqual(rail.latest().checkpoints, [u1]);
		assert.equal(capture.warns.length, 1);
		assert.equal(requests.length, 2);
	} finally {
		capture.restore();
		await rail.close();
	}
});

test("a building read resolving after unmount neither applies nor re-arms a build follow", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	let releaseHeld = null;
	let reads = 0;
	const requests = backend(() => {
		reads += 1;
		if (reads === 1) return manifest([], { state: "building" });
		return new Promise((resolve) => {
			releaseHeld = () => {
				resolve(manifest([], { state: "building" }));
			};
		});
	});
	const rail = await mountHook("s1");
	try {
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS);
		await rail.flush();
		assert.ok(releaseHeld, "the build follow's read is in flight");
		await rail.close();
		await act(async () => {
			releaseHeld();
		});
		const settled = requests.length;
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 5);
		await rail.flush();
		assert.equal(
			requests.length,
			settled,
			"a post-unmount read must not re-arm a build follow episode",
		);
	} finally {
		await rail.close().catch(() => {});
	}
});

test("a manifest this window already holds: the rail paints from it, and a failed re-read cannot blank it", async (t) => {
	freshWindow();
	const u1 = user();
	const first = backend([manifest([u1, completion()])]);
	/* The window's first read of this conversation. */
	const before = await mountHook("s1");
	assert.equal(before.latest().state, "ready");
	await before.close();
	assert.equal(first.length, 1, "the first window read it once");

	/* The second mount is the same window, so the memory is intact. */
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const capture = captureWarnings();
	const requests = backend(new Error("blip"));
	const after = await mountHook("s1");
	try {
		assert.equal(
			after.latest().state,
			"ready",
			"the ticks are there in the first render, before any answer",
		);
		assert.deepEqual(after.latest().checkpoints, [u1]);
		assert.equal(after.latest().building, false);
		await after.flush();
		assert.equal(requests.length, 1, "the read still went out");
		assert.equal(
			after.latest().state,
			"ready",
			"a failed re-read keeps the manifest this window holds",
		);
		assert.deepEqual(after.latest().checkpoints, [u1]);
	} finally {
		capture.restore();
		await after.close();
	}
});

test("one request serves the open-time prefetch and the hook's own mount", async (t) => {
	freshWindow();
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	let release = null;
	let reads = 0;
	backend(() => {
		reads += 1;
		return new Promise((resolve) => {
			release = () => resolve(manifest([user()]));
		});
	});
	const prefetched = loadCheckpointManifest("s1");
	const rail = await mountHook("s1");
	try {
		await rail.flush();
		assert.equal(reads, 1, "the mount joined the prefetch's request");
		assert.equal(rail.latest().state, "loading");
		await act(async () => {
			release();
		});
		await rail.flush();
		await prefetched;
		assert.equal(reads, 1, "one request for both asks");
		assert.equal(rail.latest().state, "ready");
	} finally {
		await rail.close();
	}
});

test("a manifest this open already read is SERVED, not re-read (QA round 1, Q-2)", async () => {
	freshWindow();
	let reads = 0;
	backend(() => {
		reads += 1;
		return Promise.resolve(manifest([user()]));
	});
	await warmCheckpointManifest("s1");
	assert.equal(reads, 1, "the open read the manifest");

	const rail = await mountHook("s1");
	try {
		await rail.flush();
		assert.equal(
			reads,
			1,
			"the mount did not re-read what this open had just read",
		);
		assert.equal(rail.latest().state, "ready", "it paints the memory");
		assert.equal(
			rail.latest().checkpoints.length,
			1,
			"and the memory's ticks are the rail's",
		);
	} finally {
		await rail.close();
	}
});

test("a served memory is CORRECTABLE: a later read's answer is what the rail paints (R6)", async () => {
	freshWindow();
	backend([manifest([user({ id: "u1", turn: 1 })])]);
	const opener = await mountHook("s1", { prefetch: true });
	try {
		await opener.flush();
		assert.equal(
			opener.latest().checkpoints.length,
			1,
			"the first open read the journal as it was",
		);
	} finally {
		await opener.close();
	}

	const second = backend([
		manifest([
			user({ id: "u1", turn: 1 }),
			completion({ id: "c1", turn: 1 }),
			user({ id: "u2", turn: 2, seq: 60 }),
		]),
	]);
	const next = await mountHook("s1", { prefetch: true });
	try {
		await next.flush();
		assert.equal(
			second.length,
			1,
			"one read for this open - the pane's own prefetch",
		);
		await next.flush();
		assert.equal(
			next.latest().checkpoints.length,
			2,
			"and its answer is what the rail paints, not the served memory",
		);
	} finally {
		await next.close();
	}
});

test("a warm read that only JOINS the hook's own read leaves no marker behind (R9)", async () => {
	freshWindow();
	const first = backend([manifest([user({ id: "u1", turn: 1 })])]);
	const opener = await mountHook("s1", { prefetch: true });
	try {
		await opener.flush();
		assert.equal(first.length, 1, "one read, started by the hook and joined");
	} finally {
		await opener.close();
	}

	const second = backend([
		manifest([
			user({ id: "u1", turn: 1 }),
			user({ id: "u2", turn: 2, seq: 60 }),
		]),
	]);
	const again = await mountHook("s1", { prefetch: true, withPrefetch: false });
	try {
		await again.flush();
		assert.equal(
			second.length,
			1,
			"a hook-only remount reads rather than serving a leftover marker",
		);
		assert.equal(
			again.latest().checkpoints.length,
			2,
			"and paints the journal's current manifest",
		);
	} finally {
		await again.close();
	}
});

test("the pane's two reads are separate: the capability answer cannot re-ask the manifest (R3)", async (t) => {
	/*
	 * R3's measured waterfall, as the round wrote it:
	 * `["sessions.checkpoints","settings.list","sessions.checkpoints"]` - the open's
	 * checkpoint read started while the capability answer was unknown, the answer
	 * flipped the dependency, and the SAME effect fired the registry prefetch AND a
	 * second checkpoint read (the cache dedupes in flight only, and this read had
	 * already settled). The two reads have different dependency stories - the
	 * conversation and the plane - so they are two effects now, and the checkpoint
	 * one is latched per conversation id.
	 */
	freshWindow();
	const requests = backend((request) =>
		request.op === "settings.list"
			? { settings: [] }
			: manifest([user(), completion()]),
	);
	const rail = await mountHook("s1", { prefetch: true });
	const ops = () => requests.map((request) => request.op);
	try {
		await rail.flush();
		assert.deepEqual(
			ops(),
			["sessions.checkpoints"],
			"the open's own read, with the capability answer still unknown",
		);
		await rail.setAdvertised(true);
		await rail.flush();
		assert.deepEqual(
			ops(),
			["sessions.checkpoints", "settings.list"],
			"the capability answer starts the registry prefetch and does not re-ask the manifest",
		);
	} finally {
		await rail.close();
	}
});

/*
 * THE BUILD FOLLOW (conversation-first-paint). Today's core answers `building`
 * (an empty manifest) on the cold first open of a large journal and expects the
 * client to ask again; the naming poll only ran while a NAME was pending, so the
 * rail stayed empty for the whole visit (installed 0.42.7: building_at_settled
 * true, 0 ticks). These arms pin the re-read: its ladder, that it stops on a
 * ready answer, that a switch releases it, and that the naming poll is untouched.
 */

const building = (checkpoints = []) =>
	manifest(checkpoints, { state: "building" });

test("building -> building -> ready re-reads on the ladder, renders the user ticks once, then stops", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	const u1 = user();
	const requests = backend([
		building(),
		building(),
		manifest([u1, completion()]),
	]);
	const rail = await mountHook("s1");
	try {
		assert.equal(requests.length, 1, "the mount read");
		assert.equal(rail.latest().building, true);
		assert.equal(rail.latest().checkpoints.length, 0);
		const rendersBefore = rail.history.length;
		/* Rung 1: 250 ms. Still building, nothing new to paint. */
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS - 1);
		await rail.flush();
		assert.equal(requests.length, 1, "nothing before the first rung");
		t.mock.timers.tick(1);
		await rail.flush();
		assert.equal(requests.length, 2, "re-read at 250 ms");
		const sinceReread = rail.history.slice(rendersBefore - 1);
		assert.ok(
			sinceReread.every(
				(result) =>
					result.checkpoints === sinceReread[0].checkpoints &&
					result.building === true,
			),
			"an equally empty building answer hands the rail the same values",
		);
		/* Rung 2: doubled to 500 ms. Ready. */
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS * 2 - 1);
		await rail.flush();
		assert.equal(requests.length, 2, "the ladder doubles");
		t.mock.timers.tick(1);
		await rail.flush();
		assert.equal(requests.length, 3, "re-read at 500 ms");
		assert.equal(rail.latest().building, false);
		assert.deepEqual(rail.latest().checkpoints, [u1]);
		const distinct = new Set(rail.history.map((result) => result.checkpoints));
		assert.equal(
			distinct.size,
			2,
			"exactly two checkpoint values ever rendered: the empty one and the ticks",
		);
		/* Ready ends the follow: no more reads, ever. */
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 20);
		await rail.flush();
		assert.equal(requests.length, 3, "the follow stops on ready");
		assert.ok(
			requests.every((request) => request.op === "sessions.checkpoints"),
		);
	} finally {
		await rail.close();
	}
});

test("the build follow backs off to its 2 s cap and survives a failed re-read", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	let calls = 0;
	const requests = backend(() => {
		calls += 1;
		/* The third read blips; the follow must re-arm from the last answer. */
		if (calls === 3) return new Error("blip");
		return building();
	});
	const warnings = captureWarnings();
	const rail = await mountHook("s1");
	try {
		const gaps = [];
		let last = 0;
		let elapsed = 0;
		for (let step = 0; step < 12_000 && requests.length < 9; step += 50) {
			const before = requests.length;
			t.mock.timers.tick(50);
			elapsed += 50;
			await rail.flush();
			if (requests.length > before) {
				gaps.push(elapsed - last);
				last = elapsed;
			}
		}
		assert.deepEqual(
			gaps,
			[250, 500, 1000, 2000, 2000, 2000, 2000, 2000],
			"250 ms doubling to the 2 s cap, unbroken by the failed read",
		);
		assert.equal(rail.latest().building, true, "the last answer still paints");
		assert.equal(
			rail.latest().state,
			"ready",
			"a refresh failure is not an error",
		);
	} finally {
		warnings.restore();
		await rail.close();
	}
});

test("a switch mid-follow cancels the old conversation's re-reads", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	const requests = backend((request) =>
		request.sessionId === "s1" ? building() : manifest([user()]),
	);
	const rail = await mountHook("s1");
	try {
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS);
		await rail.flush();
		assert.equal(requests.length, 2, "s1 is being followed");
		await rail.switchTo("s2");
		const afterSwitch = requests.length;
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 10);
		await rail.flush();
		assert.deepEqual(
			requests.slice(afterSwitch - 1).map((request) => request.sessionId),
			["s2"],
			"one read for s2 (ready, so no follow) and nothing more for s1",
		);
		assert.equal(rail.latest().building, false);
	} finally {
		await rail.close();
	}
	/* And an unmount mid-follow leaves no timer behind. */
	freshWindow();
	const after = backend(() => building());
	const second = await mountHook("s3");
	await second.close();
	t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 10);
	assert.equal(after.length, 1, "no re-read after unmount");
});

/*
 * R1: a cached build is already an obligation to follow, even if this mount's
 * refresh fails. These use the real manifest cache and hook; only transport and
 * time are controlled. The successful-refresh and cached-ready controls keep a
 * passing test from merely proving that every cached answer now polls forever.
 */
for (const state of ["building", "stale"]) {
	test(`a cached ${state} seed recovers after the mount refresh fails`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		freshWindow();
		backend(manifest([], { state }));
		await loadCheckpointManifest("s1");
		const ticks = [user()];
		const requests = backend([
			new Error("transient mount refresh failure"),
			manifest(ticks),
		]);
		const warnings = captureWarnings();
		const rail = await mountHook("s1");
		try {
			assert.equal(requests.length, 1, "the failed mount refresh ran");
			assert.equal(rail.latest().building, true);
			assert.equal(rail.latest().checkpoints.length, 0);
			t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS);
			await rail.flush();
			assert.equal(requests.length, 2, "the seeded build still owns a follow");
			assert.equal(rail.latest().building, false);
			assert.deepEqual(rail.latest().checkpoints, ticks);
			t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 20);
			await rail.flush();
			assert.equal(requests.length, 2, "ready ends the follow");
		} finally {
			await rail.close();
			warnings.restore();
		}
	});
}

test("a cached building seed with a successful mount refresh follows once, not twice", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	backend(building());
	await loadCheckpointManifest("s1");
	const requests = backend([building(), manifest([user()])]);
	const rail = await mountHook("s1");
	try {
		assert.equal(requests.length, 1);
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MIN_MS);
		await rail.flush();
		assert.equal(requests.length, 2, "seed and refresh share one follow timer");
		assert.equal(rail.latest().building, false);
		assert.equal(rail.latest().checkpoints.length, 1);
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 20);
		await rail.flush();
		assert.equal(requests.length, 2);
	} finally {
		await rail.close();
	}
});

test("a cached ready seed does not start a build follow when its refresh fails", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	freshWindow();
	const ticks = [user()];
	backend(manifest(ticks));
	await loadCheckpointManifest("s1");
	const requests = backend(new Error("transient ready refresh failure"));
	const warnings = captureWarnings();
	const rail = await mountHook("s1");
	try {
		t.mock.timers.tick(CHECKPOINT_BUILD_POLL_MAX_MS * 20);
		await rail.flush();
		assert.equal(requests.length, 1, "a ready seed owes no build follow");
		assert.equal(rail.latest().building, false);
		assert.deepEqual(rail.latest().checkpoints, ticks);
	} finally {
		await rail.close();
		warnings.restore();
	}
});
