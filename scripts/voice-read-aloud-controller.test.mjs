import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { after, mock, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * THE READ-ALOUD RUNNER, DRIVEN THROUGH THE SHIPPED CONTROLLER (review round 1,
 * finding 7). The store's queue actions and the turn fold are pinned in
 * `voice-read-aloud.test.mjs`; this file mounts the REAL `QwenVoiceController`
 * with a fake BYOK-style bridge and drives the races the runner exists for:
 * order, a refusal, a speak that never reports playback, a Replay racing an
 * automatic item's `voice.text`, the person talking mid-ask, a Replay of a
 * queued card, pause, a gate announcement (outranking the queue) and a refused
 * Replay (the old audio was never stopped, so nothing moves).
 *
 * WHAT IS REAL: `qwen-voice-controller.tsx`, `voice-store.ts`, `voice-turns.ts`
 * as they ship. WHAT IS STUBBED: the desktop bridge, the voice.text answer and
 * the modules that need Electron (`@shared/*`, the router, react-query): the
 * stub set `voice-turns.test.mjs` uses for the same controller.
 *
 * Time is real except where a case waits out the start window, which uses
 * `node:test`'s mock clock (`PLAYBACK_START_WINDOW_MS` is 30 s).
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const win = dom.window;
globalThis.window = win;
globalThis.document = win.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const STUBS = {
	"@shared/api/local-operator/desktop-api":
		"export const desktopMedia=()=>new Promise(()=>{}); export const mediaError=()=>({message:''}); export const desktopResult=(req)=>globalThis.__desktopResult(req); export const subscribeDesktopStream=()=>()=>{};",
	"@shared/hooks/use-desktop-feed": "export const useDesktopFeed=()=>({});",
	"@shared/i18n": "export const t=(k)=>k;",
	"@shared/utils/toast-manager":
		"const n=(k)=>(m)=>{(globalThis.__toasts??=[]).push([k,m]);}; export const dismissToast=()=>{}; export const showErrorToast=n('e'); export const showInfoToast=n('i'); export const showWarningToast=n('w');",
	"@shared/api/local-operator/desktop-hooks":
		"export const desktopFeatureEnabled=()=>true; export const useDesktopCapabilities=()=>({});",
	"@shared/api/query-client": "export const queryClient={};",
	"@features/settings/settings-dialog-store":
		"export const navigateOrOpenSettings=()=>{}; export const openSettings=()=>{};",
	"@shared/hooks/use-canonical-session":
		"export const streamRetryDelayMs=()=>1;",
};
const LOCAL = {
	"react-router-dom": "export const useNavigate=()=>()=>{};",
	"@tanstack/react-query": "export const useQueryClient=()=>({});",
};
const result = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/voice/qwen-voice-controller";
			export { useVoiceStore } from "./src/renderer/src/features/voice/voice-store";
			export { registerVoiceSpeechLink, bargeInVoiceFor } from "./src/renderer/src/shared/lib/voice-speech-link";
		`,
		resolveDir: process.cwd(),
		loader: "tsx",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	write: false,
	packages: "external",
	define: { "import.meta.env": "{}" },
	plugins: [
		{
			name: "stub-electron-boundaries",
			setup(b) {
				// The seam module is pure (no Electron), so it is the real one.
				b.onResolve({ filter: /^@shared\/lib\/voice-speech-link$/ }, () => ({
					path: `${process.cwd()}/src/renderer/src/shared/lib/voice-speech-link.ts`,
				}));
				b.onResolve({ filter: /^@(shared|features\/settings)\// }, (a) => ({
					path: a.path,
					namespace: "stub",
				}));
				b.onResolve(
					{ filter: /^(react-router-dom|@tanstack\/react-query)$/ },
					(a) => ({ path: a.path, namespace: "local" }),
				);
				b.onResolve(
					{ filter: /\/(use-voice-status|use-voice-switch|voice-stream)$/ },
					(a) => ({ path: a.path, namespace: "voice-edge" }),
				);
				b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => {
					if (!(a.path in STUBS)) throw new Error(`no stub for ${a.path}`);
					return { contents: STUBS[a.path], loader: "js" };
				});
				b.onLoad({ filter: /.*/, namespace: "local" }, (a) => ({
					contents: LOCAL[a.path],
					loader: "js",
				}));
				b.onLoad({ filter: /.*/, namespace: "voice-edge" }, (a) => ({
					contents: a.path.endsWith("use-voice-status")
						? "export const applyVoiceActive=()=>{}; export const useVoiceStatus=()=>({enabled:true,activeSessionId:'s1'});"
						: a.path.endsWith("use-voice-switch")
							? "export const useVoiceSwitchSync=()=>{};"
							: "export const subscribeVoiceStream=()=>({dispose(){},retry(){}});",
					loader: "js",
				}));
				/*
				 * THE RUNNER'S INTERNALS, exposed to this harness only: the module keeps
				 * its production exports unchanged (the appended line is test-only and
				 * never ships), the way `profile-save-row-dom.test.mjs` exposes a row.
				 */
				b.onLoad({ filter: /qwen-voice-controller\.tsx$/ }, (a) => ({
					contents: `${readFileSync(a.path, "utf8")}\nexport const __x={speakSource,readAloud,advanceQueue,stopRunner,get runner(){return runner}};`,
					loader: "tsx",
					resolveDir: `${process.cwd()}/src/renderer/src/features/voice`,
				}));
			},
		},
	],
});
const bundlePath = new URL(
	`./_voice-read-aloud-controller-${process.pid}.mjs`,
	import.meta.url,
);
writeFileSync(bundlePath, result.outputFiles[0].text);
const m = await import(bundlePath.href);
after(() => {
	rmSync(bundlePath, { force: true });
	win.close();
});

const {
	QwenVoiceController,
	pressReplay,
	pauseQwenVoice,
	useVoiceStore,
	registerVoiceSpeechLink,
	bargeInVoiceFor,
	__x,
} = m;
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act, createElement } = React;

const S = "s1";
/*
 * THE CONTROLLER LEAVES ONE UNREF'D BOUND BEHIND PER ACCEPTED SPEAK (the 30 s
 * `closeRequest` after `playback.started` was never heard), which would keep
 * this file alive for half a minute after its last test. Track and clear them.
 */
const realSetTimeout = globalThis.setTimeout;
const tracked = new Set();
globalThis.setTimeout = (fn, ms, ...args) => {
	const id = realSetTimeout(fn, ms, ...args);
	tracked.add(id);
	return id;
};
after(() => {
	for (const id of tracked) clearTimeout(id);
	globalThis.setTimeout = realSetTimeout;
});

const status = {
	rig: "ready",
	webui_url: null,
	clients: 1,
	muted: false,
	paused: false,
};

/* THE FAKE BRIDGE: BYOK's behaviour, which is where the races live. */
let handler;
let byok;
let speakCalls = [];
let playingStarted = false;
let refuseNext = 0;
let rejectNext = 0;
let cancelCalls = 0;
let gates = {};
const emit = (type, extra = {}) =>
	handler({ type, at: new Date().toISOString(), ...extra });
win.api = {
	desktop: {
		qwenVoice: {
			getStatus: async () => status,
			onStatus: () => () => {},
			onTake: () => () => {},
			onByok: (h) => {
				byok = h;
				return () => {};
			},
			onEvent: (h) => {
				handler = h;
				return () => {};
			},
			speak: async ({ text }) => {
				if (rejectNext > 0) {
					rejectNext -= 1;
					throw new Error("the rig page is gone");
				}
				if (refuseNext > 0) {
					refuseNext -= 1;
					return { spoken: false, reason: "no_client" };
				}
				// BYOK stops the old audio inside speak(): the cancel lands while the
				// replacement's request is open.
				if (playingStarted) {
					playingStarted = false;
					emit("realtime.playback.cancelled");
				}
				speakCalls.push(text);
				return { spoken: true };
			},
			setMuted: async (v) => ({ ...status, muted: v }),
			cancelPlayback: async () => {
				cancelCalls += 1;
				// Main's cut ends in the rig's own cancelled event, as BYOK's speak does.
				if (playingStarted) {
					playingStarted = false;
					emit("realtime.playback.cancelled");
				}
			},
			pause: async () => ({ ...status, paused: true }),
		},
	},
};
globalThis.__desktopResult = async (req) => {
	const source = req.source ?? {};
	const key =
		source.kind === "gate" ? `gate:${source.requestId}` : source.messageId;
	if (gates[key]) await gates[key];
	if (globalThis.__textFails?.has(key)) throw new Error("the source is gone");
	return {
		text: `T:${key}`,
		full_text: `T:${key}`,
		spoken_source: "summary",
		truncated: false,
		...(globalThis.__segments?.[key]
			? { segments: globalThis.__segments[key] }
			: {}),
	};
};

/* Mount the real controller once; its onEvent handler serves every scenario. */
const root = createRoot(win.document.getElementById("root"));
await act(async () => {
	root.render(createElement(QwenVoiceController));
});
assert.ok(handler, "the controller subscribed to the rig's events");
assert.ok(byok, "the controller subscribed to main's byok pushes");

/* THE SPEECH SIDE OF THE SEAM, stubbed: what the speech store registers. */
let silenced = 0;
let played = new Set();
registerVoiceSpeechLink({
	silenceForVoice: () => {
		silenced += 1;
	},
	summaryPlayed: (id) => played.has(id),
});

const reset = () => {
	__x.stopRunner();
	speakCalls = [];
	gates = {};
	playingStarted = false;
	refuseNext = 0;
	rejectNext = 0;
	cancelCalls = 0;
	silenced = 0;
	played = new Set();
	globalThis.__segments = {};
	globalThis.__textFails = new Set();
	useVoiceStore.setState({
		active: { session_id: S, enabled_at: 1 },
		rig: status,
		activity: null,
		lastSpoken: null,
		spoken: {},
		speakRequest: null,
		reading: null,
		queue: [],
		run: null,
		playing: null,
		skipped: {},
		playbackStartedAt: null,
		tick: null,
		exchange: null,
	});
};
const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async (hops = 25) => {
	for (let i = 0; i < hops; i += 1) await Promise.resolve();
};
const started = () => {
	playingStarted = true;
	emit("realtime.playback.started");
};
const ended = () => {
	playingStarted = false;
	emit("realtime.playback.ended", { accepted: true });
};
const state = () => useVoiceStore.getState();

test("baseline: auto-read messages play one after another, in arrival order", async () => {
	reset();
	await __x.readAloud(S, "m1");
	await __x.readAloud(S, "m2");
	await __x.readAloud(S, "m3");
	await flush();
	assert.deepEqual(speakCalls, ["T:m1"], "one at a time");
	started();
	await wait();
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:m1", "T:m2"]);
	started();
	await wait();
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:m1", "T:m2", "T:m3"]);
	started();
	await wait();
	ended();
	await wait();
	assert.equal(__x.runner, "idle");
	assert.equal(state().queue.length, 0);
});

test("a refused first speak is dropped and the next waiting message plays", async () => {
	reset();
	refuseNext = 1;
	await __x.readAloud(S, "a1");
	await __x.readAloud(S, "a2");
	await __x.readAloud(S, "a3");
	await flush();
	assert.deepEqual(speakCalls, ["T:a2"], "a1 refused, a2 started");
	assert.equal(state().spoken.a1, undefined, "a refusal claims nothing");
	assert.deepEqual(
		state().queue.map((q) => q.messageId),
		["a3"],
	);
	started();
	await wait();
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:a2", "T:a3"]);
	started();
	await wait();
	ended();
	await wait();
	assert.equal(__x.runner, "idle");
});

test("a speak accepted with no playback event does not stall: speech_failed releases the runner", async () => {
	reset();
	await __x.readAloud(S, "b1");
	await __x.readAloud(S, "b2");
	await flush();
	assert.deepEqual(speakCalls, ["T:b1"]);
	assert.equal(__x.runner, "starting");
	// BYOK's failReply before segment 0 sends `speech_failed` and no playback
	// event of any kind.
	byok({ kind: "speech_failed", sessionId: S, code: "failed" });
	await flush();
	assert.deepEqual(speakCalls, ["T:b1", "T:b2"], "the run moves on");
});

test("the starting window is bounded: a `starting` speak with no event falls through to the next item", async () => {
	reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		__x.readAloud(S, "s1a");
		__x.readAloud(S, "s2a");
		await flush();
		assert.deepEqual(speakCalls, ["T:s1a"]);
		assert.equal(__x.runner, "starting");
		mock.timers.tick(29_999);
		await flush();
		assert.deepEqual(speakCalls, ["T:s1a"], "inside the start window");
		mock.timers.tick(1);
		await flush();
		assert.deepEqual(
			speakCalls,
			["T:s1a", "T:s2a"],
			"past it: the runner moves on",
		);
	} finally {
		mock.timers.reset();
	}
});

test("Replay racing an automatic item's in-flight voice.text: the pressed message wins, the stale ask never speaks", async () => {
	reset();
	await __x.readAloud(S, "c1");
	await __x.readAloud(S, "c2");
	await flush();
	started();
	await wait();
	// c1 ends: the runner asks for c2 and waits on voice.text.
	let release;
	gates.c2 = new Promise((resolve) => {
		release = resolve;
	});
	ended();
	await flush();
	assert.equal(state().speakRequest?.messageId, "c2");
	await pressReplay(S, "c1");
	await flush();
	release();
	await wait();
	assert.deepEqual(speakCalls, ["T:c1", "T:c1"], "c2 was dropped");
	assert.equal(state().lastSpoken.messageId, "c1");
});

test("talking while the next item's voice.text is in flight: the queue clears, the stale ask never speaks", async () => {
	reset();
	await __x.readAloud(S, "d1");
	await __x.readAloud(S, "d2");
	await flush();
	started();
	await wait();
	let release;
	gates.d2 = new Promise((resolve) => {
		release = resolve;
	});
	ended();
	await flush();
	assert.equal(state().speakRequest?.messageId, "d2");
	emit("realtime.provider.speech_started");
	await wait();
	assert.deepEqual(state().queue, [], "talking clears the waiting queue");
	release();
	await wait();
	assert.deepEqual(speakCalls, ["T:d1"], "d2 never spoke");
	assert.equal(state().spoken.d2, undefined, "nothing claims d2 was spoken");
	assert.equal(state().speakRequest, null, "the dropped request is closed");
	assert.equal(state().lastSpoken.messageId, "d1");
	assert.equal(__x.runner, "idle");
});

test("Replay of a queued card plays it now, and the rest of the queue continues after it", async () => {
	reset();
	await __x.readAloud(S, "f1");
	await __x.readAloud(S, "f2");
	await __x.readAloud(S, "f3");
	await flush();
	started();
	await wait();
	await pressReplay(S, "f3");
	await wait();
	assert.deepEqual(speakCalls, ["T:f1", "T:f3"], "the pressed one plays");
	assert.equal(state().spoken.f1?.interrupted, true, "f1 was cut");
	assert.equal(state().spoken.f3?.interrupted, false);
	assert.deepEqual(
		state().queue.map((q) => q.messageId),
		["f2"],
		"f2 still waits",
	);
	started();
	await wait();
	ended();
	await wait();
	assert.deepEqual(
		speakCalls,
		["T:f1", "T:f3", "T:f2"],
		"the run continues after the Replay",
	);
	started();
	await wait();
	ended();
	await wait();
	assert.equal(__x.runner, "idle");
});

test("a superseded Replay press does not put the older message over the newer one: p2 never speaks over p3", async () => {
	reset();
	await __x.readAloud(S, "p1");
	await __x.readAloud(S, "p2");
	await __x.readAloud(S, "p3");
	await flush();
	started();
	await wait();
	// p2 and p3 are queued; pressing Replay on p2 then p3 leaves both voice.text
	// asks out, and the older press's answer lands first (its epoch superseded).
	let releaseP2;
	let releaseP3;
	gates.p2 = new Promise((resolve) => {
		releaseP2 = resolve;
	});
	gates.p3 = new Promise((resolve) => {
		releaseP3 = resolve;
	});
	const press2 = pressReplay(S, "p2");
	await flush();
	const press3 = pressReplay(S, "p3");
	await flush();
	releaseP2();
	await wait();
	releaseP3();
	await wait();
	await Promise.all([press2, press3]);
	assert.deepEqual(
		speakCalls,
		["T:p1", "T:p3"],
		"p2's refused press leaves p3's runner alone; p2 never speaks over p3",
	);
	assert.equal(state().spoken.p2, undefined, "p2 was never spoken");
	assert.equal(state().lastSpoken.messageId, "p3");
	assert.deepEqual(
		state().queue.map((q) => q.messageId),
		["p2"],
		"p2 still waits its turn",
	);
});

test("pause stops the runner and clears the queue; waiting messages read Not played", async () => {
	reset();
	await __x.readAloud(S, "g1");
	await __x.readAloud(S, "g2");
	await flush();
	started();
	await wait();
	await pauseQwenVoice();
	await wait();
	assert.deepEqual(state().queue, []);
	assert.equal(state().run, null);
	assert.equal(state().skipped.g2?.sessionId, S);
	assert.equal(__x.runner, "idle");
	assert.deepEqual(speakCalls, ["T:g1"], "nothing new was spoken");
});

test("a gate announcement outranks the queue: it is never cut by the next waiting summary", async () => {
	reset();
	await __x.readAloud(S, "h1");
	await __x.readAloud(S, "h2");
	await flush();
	started();
	await wait();
	await __x.speakSource(S, { kind: "gate", requestId: "r1" }, {});
	await wait();
	assert.deepEqual(
		speakCalls,
		["T:h1", "T:gate:r1"],
		"the gate plays, h2 does not",
	);
	assert.deepEqual(state().queue, [], "the waiting queue was cleared");
	assert.equal(state().skipped.h2?.sessionId, S);
	assert.equal(__x.runner, "idle");
});

test("a refused Replay leaves the old audio playing, marks nothing and does not advance the queue", async () => {
	reset();
	await __x.readAloud(S, "k1");
	await __x.readAloud(S, "k2");
	await flush();
	started();
	await wait();
	assert.equal(state().playing?.messageId, "k1");
	refuseNext = 1;
	await pressReplay(S, "k2");
	await wait();
	assert.deepEqual(speakCalls, ["T:k1"], "only k1 ever spoke");
	assert.notEqual(
		state().spoken.k1?.interrupted,
		true,
		"the still-playing card is not marked stopped",
	);
	assert.equal(state().playing?.messageId, "k1", "k1 is still playing");
	assert.deepEqual(
		state().queue.map((q) => q.messageId),
		["k2"],
		"the refused Replay leaves the card queued",
	);
	assert.equal(__x.runner, "playing", "the runner is back on the old audio");
	// The old audio finishes normally: the run continues with k2.
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:k1", "T:k2"]);
});

test("a bridge.speak rejection in the queue is a refusal: the request closes, the record is undone and the next waiting message plays", async () => {
	reset();
	rejectNext = 1;
	await __x.readAloud(S, "r1");
	await __x.readAloud(S, "r2");
	await flush();
	// The rejected ask is r1's refusal: it claims nothing, its request is closed
	// (not left open for the 30 s start window) and r2 takes the runner.
	assert.deepEqual(speakCalls, ["T:r2"], "r1 was refused, r2 started");
	assert.equal(state().spoken.r1, undefined, "a rejection claims nothing");
	assert.equal(state().speakRequest?.messageId, "r2");
	assert.equal(__x.runner, "starting");
});

test("a bridge.speak rejection on a Replay press settles the press: the request closes and the runner goes idle", async () => {
	reset();
	await __x.readAloud(S, "r3");
	await flush();
	started();
	await wait();
	ended();
	await wait();
	assert.equal(__x.runner, "idle");
	assert.equal(state().speakRequest, null);
	rejectNext = 1;
	// On the unfixed controller this press rejects and leaves the request open
	// ("Speaking") with the runner in `starting` until the 30 s timer.
	await pressReplay(S, "r3").catch(() => {});
	await wait();
	assert.equal(state().speakRequest, null, "the request is closed");
	assert.equal(__x.runner, "idle", "the runner is not stranded in starting");
	assert.notEqual(state().spoken.r3?.interrupted, true);
});

test("a refused Replay over an automatic item's voice.text marks the dropped item Not played and lets the queue continue", async () => {
	reset();
	await __x.readAloud(S, "q1");
	await __x.readAloud(S, "q2");
	await __x.readAloud(S, "q3");
	await flush();
	started();
	await wait();
	let release;
	gates.q2 = new Promise((resolve) => {
		release = resolve;
	});
	ended();
	await flush();
	assert.equal(state().speakRequest?.messageId, "q2");
	// q2's voice.text is out; press Replay on q1 and have the rig refuse.
	refuseNext = 1;
	await pressReplay(S, "q1");
	await flush();
	assert.equal(state().skipped.q2?.sessionId, S, "q2 reads Not played");
	// The queue moves on at once instead of waiting out the 30 s start window.
	assert.deepEqual(
		speakCalls,
		["T:q1", "T:q3"],
		"the refused press left the queue running with q3",
	);
	release();
	await wait();
	assert.equal(state().spoken.q2, undefined, "the stale ask never speaks");
});

test("an accepted Replay during an automatic item's voice.text marks the dropped item Not played", async () => {
	reset();
	await __x.readAloud(S, "w1");
	await __x.readAloud(S, "w2");
	await __x.readAloud(S, "w3");
	await flush();
	started();
	await wait();
	let release;
	gates.w2 = new Promise((resolve) => {
		release = resolve;
	});
	ended();
	await flush();
	assert.equal(state().speakRequest?.messageId, "w2");
	await pressReplay(S, "w1");
	await flush();
	assert.deepEqual(speakCalls, ["T:w1", "T:w1"], "w1 replays, w2 was dropped");
	assert.equal(state().skipped.w2?.sessionId, S, "w2 reads Not played");
	assert.equal(state().spoken.w2, undefined);
	release();
	await wait();
	// The replay ends: the queue continues with w3.
	started();
	await wait();
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:w1", "T:w1", "T:w3"]);
});

/* ---- design D6: the voice lane and the card's own Play never double-read ---- */

test("voice audio accepted by the rig silences the speech player; a refused speak silences nothing", async () => {
	reset();
	await __x.readAloud(S, "v1");
	await flush();
	assert.deepEqual(speakCalls, ["T:v1"]);
	assert.equal(silenced, 1, "an accepted speak stops the card's Play audio");
	refuseNext = 1;
	await __x.readAloud(S, "v2");
	await flush();
	assert.equal(silenced, 1, "a refusal left the speech player alone");
});

test("the read-aloud queue skips a message the card's Play already read, on arrival and while it waited", async () => {
	reset();
	played = new Set(["d1"]);
	await __x.readAloud(S, "d1");
	await flush();
	assert.deepEqual(speakCalls, [], "an already-read summary is not spoken");
	assert.equal(useVoiceStore.getState().queue.length, 0);
	// Played through the card while it waited in the queue behind a playing one.
	await __x.readAloud(S, "d2");
	await __x.readAloud(S, "d3");
	await flush();
	started();
	await wait();
	played.add("d3");
	ended();
	await wait();
	assert.deepEqual(speakCalls, ["T:d2"], "d3 was skipped, not spoken twice");
	assert.equal(
		useVoiceStore.getState().skipped.d3?.sessionId,
		S,
		"reads Not played",
	);
});

test("a speech press in the holder's chat is a barge-in: voice stops and the queue clears; another chat's press leaves voice alone", async () => {
	reset();
	await __x.readAloud(S, "b1");
	await __x.readAloud(S, "b2");
	await flush();
	started();
	await wait();
	bargeInVoiceFor("some-other-chat");
	await flush();
	assert.equal(cancelCalls, 0, "voice is not this chat's: untouched");
	assert.equal(useVoiceStore.getState().queue.length, 1);
	bargeInVoiceFor(S);
	await flush();
	assert.equal(cancelCalls, 1, "the playing audio is cut");
	assert.equal(
		useVoiceStore.getState().queue.length,
		0,
		"the queue is dropped",
	);
	assert.equal(__x.runner, "idle");
	assert.equal(useVoiceStore.getState().skipped.b2?.sessionId, S);
	// Nothing speaking: a press is not a barge-in and cuts nothing.
	bargeInVoiceFor(S);
	await flush();
	assert.equal(cancelCalls, 1);
});

test("the reading position: the server's pieces are kept for the message being spoken, and the page's segment_start moves the index", async () => {
	reset();
	globalThis.__segments = { r1: ["One. ", "Two. ", "Three."], r2: ["Only."] };
	await __x.readAloud(S, "r1");
	await flush();
	assert.deepEqual(state().reading, {
		sessionId: S,
		messageId: "r1",
		segments: ["One. ", "Two. ", "Three."],
		index: -1,
	});
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	assert.equal(state().reading.index, 0);
	byok({ kind: "segment_start", sessionId: S, index: 2 });
	assert.equal(state().reading.index, 2);
	// Another conversation's report, a bad index: ignored.
	byok({ kind: "segment_start", sessionId: "someone-else", index: 1 });
	byok({ kind: "segment_start", sessionId: S, index: "1" });
	byok({ kind: "segment_start", sessionId: S, index: 0.5 });
	assert.equal(state().reading.index, 2);
	started();
	await wait();
	ended();
	await wait();
	// The next message brings its own position; one piece has nothing to move
	// between, so it keeps none.
	await __x.readAloud(S, "r2");
	await flush();
	assert.equal(state().reading, null);
	started();
	await wait();
	ended();
	await wait();
});

test("a server that sends no pieces leaves no reading position (nothing is highlighted)", async () => {
	reset();
	await __x.readAloud(S, "n1");
	await flush();
	assert.equal(state().reading, null);
	byok({ kind: "segment_start", sessionId: S, index: 1 });
	assert.equal(state().reading, null);
	started();
	await wait();
	ended();
	await wait();
});

test("the pieces report in order: a report that skips ahead of a reply that has not started is ignored", async () => {
	reset();
	globalThis.__segments = { o1: ["One. ", "Two. ", "Three."] };
	await __x.readAloud(S, "o1");
	await flush();
	// A late report from the reply this one replaced.
	byok({ kind: "segment_start", sessionId: S, index: 1 });
	byok({ kind: "segment_start", sessionId: S, index: 2 });
	assert.equal(state().reading.index, -1);
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	assert.equal(state().reading.index, 0);
	// Going back is not a report either.
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	byok({ kind: "segment_start", sessionId: S, index: 1 });
	assert.equal(state().reading.index, 1);
	started();
	await wait();
	ended();
	await wait();
});

test("Replay of a highlighted card clears its old position while voice.text is out, then starts again from the top", async () => {
	reset();
	globalThis.__segments = { p1: ["One. ", "Two. ", "Three."] };
	await __x.readAloud(S, "p1");
	await flush();
	started();
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	byok({ kind: "segment_start", sessionId: S, index: 2 });
	ended();
	await wait();
	assert.equal(state().reading.index, 2, "left behind when the audio ended");
	let release;
	gates.p1 = new Promise((resolve) => {
		release = resolve;
	});
	const pressed = pressReplay(S, "p1");
	await flush();
	assert.equal(state().speakRequest?.messageId, "p1");
	assert.equal(state().reading, null, "no old position under the new request");
	release();
	await pressed;
	await flush();
	assert.equal(state().reading.index, -1, "this read starts from the top");
	started();
	await wait();
	ended();
	await wait();
});

test("a refused speak for another message leaves the playing message's position alone", async () => {
	reset();
	globalThis.__segments = {
		q1: ["One. ", "Two. ", "Three."],
		q2: ["Four. ", "Five."],
	};
	await __x.readAloud(S, "q1");
	await flush();
	started();
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	byok({ kind: "segment_start", sessionId: S, index: 1 });
	refuseNext = 1;
	await pressReplay(S, "q2");
	await wait();
	assert.equal(state().reading.messageId, "q1");
	assert.equal(state().reading.index, 1);
	ended();
	await wait();
});

test("a Replay of the card that is still playing, refused or unanswerable, keeps its highlight", async () => {
	reset();
	globalThis.__segments = { w1: ["One. ", "Two. ", "Three."] };
	await __x.readAloud(S, "w1");
	await flush();
	started();
	byok({ kind: "segment_start", sessionId: S, index: 0 });
	byok({ kind: "segment_start", sessionId: S, index: 1 });
	const playing = state().reading;
	// The rig refuses the press: w1 never stopped.
	refuseNext = 1;
	await pressReplay(S, "w1");
	await wait();
	assert.equal(state().reading.messageId, "w1");
	assert.equal(state().reading.index, 1);
	// /voice/text fails for the press: also nothing changed.
	globalThis.__textFails.add("w1");
	await pressReplay(S, "w1");
	await wait();
	assert.equal(state().reading.messageId, "w1");
	assert.equal(state().reading.index, 1);
	assert.equal(playing.segments, state().reading.segments);
	globalThis.__textFails.clear();
	ended();
	await wait();
});
