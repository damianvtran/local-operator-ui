import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, afterEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * SPEED AND VOLUME ON THE VOICE STRIP.
 *
 * WHAT IS MEASURED, and why:
 *   1. THE RULES (`voice-controls-model.ts`): the offered speeds sit inside the
 *      daemon's 0.5-2.0 range, a pace set elsewhere that is off the grid is
 *      still read, and only ElevenLabs narrows the range.
 *   2. THE VOLUME STORE: a whole percent, clamped, default 100, reset to 100, and
 *      a bad stored value never holds the voice silent.
 *   3. THE PANEL: speed pills show the SAVED pace, a press writes
 *      `speech.voice.pace` through `settings.edit` (the one write funnel, so it
 *      is the same setting Settings shows), a refusal puts the old value back,
 *      Reset writes `settings.reset` and puts the volume back to 100, and the
 *      ElevenLabs range note appears for that provider only.
 *   4. NO SPEED ROW, NO SPEED HALF: a backend without `features.tts` still gets
 *      a working volume slider.
 * WHAT THIS IS NOT: layout or colour (the design round's frames).
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	HTMLFormElement: window.HTMLFormElement,
	Element: window.Element,
	Node: window.Node,
	NodeFilter: window.NodeFilter,
	DocumentFragment: window.DocumentFragment,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	FocusEvent: window.FocusEvent,
	KeyboardEvent: window.KeyboardEvent,
	MouseEvent: window.MouseEvent,
	PointerEvent: window.MouseEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	requestAnimationFrame: (callback) => setTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia = (query) => ({
	matches: false,
	media: String(query),
	onchange: null,
	addListener: () => {},
	removeListener: () => {},
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.hasPointerCapture = () => false;
window.HTMLElement.prototype.releasePointerCapture = () => {};

/* The daemon, as far as this panel can see it. */
const daemon = {
	tts: 1,
	pace: 1.25,
	provider: null,
	calls: [],
	refuse: false,
	/** Milliseconds a write waits BEFORE the daemon applies it, by value. */
	delay: {},
	/** Milliseconds the NEXT settings.list answer waits; it answers with the value from when it was asked. */
	listDelay: 0,
};
const row = (key, value, def, extra = {}) => ({
	key,
	section: "speech",
	label: key,
	kind: "float",
	help: "",
	value,
	default: def,
	is_default: value === def,
	minimum: null,
	maximum: null,
	members: [],
	choices: [],
	empty_unsets: false,
	redacted: false,
	...extra,
});
window.api = {
	desktop: {
		request: async (request) => {
			const ok = (result) => ({
				status: 200,
				body: { status: 200, message: "ok", result },
			});
			daemon.calls.push(request);
			switch (request.op) {
				case "capabilities":
					return ok({
						desktop_contract: 1,
						desktop_available: true,
						desktop_auth: "bearer",
						features: {
							settings: 1,
							...(daemon.tts ? { tts: daemon.tts } : {}),
						},
					});
				case "settings.list": {
					const asked = daemon.pace;
					if (daemon.listDelay) {
						const wait = daemon.listDelay;
						daemon.listDelay = 0;
						await new Promise((r) => setTimeout(r, wait));
					}
					return ok({
						settings: [
							row("speech.voice.pace", asked, 1),
							row("speech.provider", daemon.provider, null, { kind: "enum" }),
						],
					});
				}
				case "settings.edit":
					if (daemon.refuse || daemon.refuseOn?.includes(request.value))
						return { status: 500, body: { detail: "The daemon refused." } };
					if (daemon.delay[request.value])
						await new Promise((r) =>
							setTimeout(r, daemon.delay[request.value]),
						);
					daemon.pace = request.value;
					return ok({});
				case "settings.reset":
					daemon.pace = 1;
					return ok({});
				default:
					return ok({});
			}
		},
	},
};

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/voice/voice-controls-model";
			export { useVoiceOutputStore } from "./src/renderer/src/features/voice/voice-output-store";
			export { VoiceControls } from "./src/renderer/src/features/voice/voice-controls";
			export { VoiceKeepReadingSetting } from "./src/renderer/src/features/settings/components/voice-keep-reading-setting";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
});
const bundlePath = new URL(
	`./_voice-controls-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const m = await import(bundlePath.href);
await unlink(bundlePath);

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const {
	QueryClient,
	QueryClientProvider,
	VoiceControls,
	VoiceKeepReadingSetting,
	useVoiceOutputStore,
} = m;

const client = new QueryClient({
	defaultOptions: {
		queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
	},
});
let root = null;
const flush = async () => {
	for (let i = 0; i < 6; i += 1)
		await act(async () => {
			await new Promise((r) => setTimeout(r, 5));
		});
};
const doc = () => window.document;
const click = (el) =>
	act(async () => {
		el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});

async function mount() {
	doc().body.innerHTML = "<div id='root'></div>";
	root = createRoot(doc().getElementById("root"));
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(VoiceControls),
			),
		);
	});
	await flush();
}
const trigger = () => doc().querySelector("[data-voice-controls]");
async function open() {
	await click(trigger());
	await flush();
}
const pills = () => [...doc().querySelectorAll("[data-voice-pace]")];
const checked = () =>
	pills()
		.find((p) => p.checked)
		?.getAttribute("data-voice-pace");
const slider = () =>
	doc().querySelector("[data-voice-volume] input[type=range]");

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	client.clear();
	Object.assign(daemon, {
		tts: 1,
		pace: 1.25,
		provider: null,
		calls: [],
		refuse: false,
		refuseOn: [],
		delay: {},
	});
	useVoiceOutputStore.setState({ volume: 100, keepReading: false });
	window.localStorage.clear();
});
after(() => {
	try {
		window.close();
	} catch {}
});

/* --------------------------------- rules --------------------------------- */

test("RULES: every offered speed is inside the daemon's 0.5-2.0, in order, and includes normal", () => {
	assert.deepEqual(
		[...m.VOICE_PACES],
		[...m.VOICE_PACES].sort((a, b) => a - b),
	);
	assert.ok(m.VOICE_PACES.every((p) => p >= 0.5 && p <= 2));
	assert.ok(m.VOICE_PACES.includes(m.DEFAULT_PACE));
});

test("RULES: a pace set elsewhere is read as a number, off the grid is not 'offered', junk is null", () => {
	assert.equal(m.paceOf(1.1), 1.1);
	assert.equal(m.paceOf("1"), null);
	assert.equal(m.paceOf(Number.NaN), null);
	assert.equal(m.isOfferedPace(1.25), true);
	assert.equal(m.isOfferedPace(1.1), false);
	assert.equal(m.isOfferedPace(null), false);
});

test("RULES: only ElevenLabs narrows the range, to the daemon's own 0.7-1.2", () => {
	assert.deepEqual(m.paceRangeFor("elevenlabs"), { min: 0.7, max: 1.2 });
	assert.equal(m.paceRangeFor("radient"), null);
	assert.equal(m.paceRangeFor(null), null);
});

test("RULES: volume is a whole percent, clamped; a non-number is full, never silence", () => {
	assert.equal(m.clampVolume(40.4), 40);
	assert.equal(m.clampVolume(300), 100);
	assert.equal(m.clampVolume(-4), 0);
	for (const bad of [
		Number.NaN,
		"50",
		null,
		undefined,
		Number.POSITIVE_INFINITY,
	])
		assert.equal(m.clampVolume(bad), 100);
});

/* ------------------------------ volume store ------------------------------ */

test("STORE: volume defaults to 100, clamps on write, resets to 100 and is kept in localStorage", () => {
	const s = () => useVoiceOutputStore.getState();
	assert.equal(s().volume, 100);
	s().setVolume(35);
	assert.equal(s().volume, 35);
	assert.equal(
		JSON.parse(window.localStorage.getItem("voice-output")).state.volume,
		35,
	);
	s().setVolume(999);
	assert.equal(s().volume, 100);
	s().setVolume(-1);
	assert.equal(s().volume, 0);
	s().resetVolume();
	assert.equal(s().volume, 100);
});

/* --------------------------- keep reading (issue 2638) --------------------------- */

test("STORE: keep-reading defaults OFF, is kept in localStorage, and a stored non-boolean never switches it on", () => {
	const s = () => useVoiceOutputStore.getState();
	assert.equal(s().keepReading, false, "today's behaviour is the default");
	s().setKeepReading(true);
	assert.equal(s().keepReading, true);
	assert.equal(
		JSON.parse(window.localStorage.getItem("voice-output")).state.keepReading,
		true,
	);
	s().setKeepReading(false);
	assert.equal(s().keepReading, false);
	// The merge is what a reload runs over a stored value from anywhere.
	const merged = useVoiceOutputStore.persist
		.getOptions()
		.merge({ volume: 40, keepReading: "yes" }, s());
	assert.equal(merged.keepReading, false, "only a real true counts");
	assert.equal(merged.volume, 40, "volume is untouched by the new field");
	assert.equal(
		useVoiceOutputStore.persist
			.getOptions()
			.merge({ volume: 40, keepReading: true }, s()).keepReading,
		true,
	);
});

test("SETTING ROW: Keep reading while I talk is a switch that writes the store, and is absent without the desktop bridge", async () => {
	const rowRoot = async () => {
		doc().body.innerHTML = "<div id='root'></div>";
		root = createRoot(doc().getElementById("root"));
		await act(async () => {
			root.render(React.createElement(VoiceKeepReadingSetting));
		});
		await flush();
	};
	await rowRoot();
	assert.equal(doc().querySelector("[role=switch]"), null, "no bridge, no row");
	await act(async () => root.unmount());
	window.api.desktop.qwenVoice = {};
	try {
		await rowRoot();
		const sw = doc().querySelector("[role=switch]");
		assert.ok(sw, "the switch is drawn");
		assert.equal(sw.getAttribute("aria-checked"), "false");
		await click(sw);
		await flush();
		assert.equal(useVoiceOutputStore.getState().keepReading, true);
		assert.match(doc().body.textContent, /Keep reading while I talk/);
		assert.match(doc().body.textContent, /headphones/i);
	} finally {
		window.api.desktop.qwenVoice = undefined;
	}
});

/* -------------------------------- the panel -------------------------------- */

test("PANEL: the trigger names the saved speed and the panel shows it selected", async () => {
	await mount();
	assert.match(trigger().getAttribute("aria-label"), /1\.25/);
	assert.equal(trigger().textContent.trim(), "1.25×");
	await open();
	assert.equal(pills().length, m.VOICE_PACES.length);
	assert.equal(checked(), "1.25");
	assert.ok(doc().querySelector("[role=radiogroup]"), "a named radio group");
});

test("PANEL: pressing a speed writes speech.voice.pace through settings.edit and the pill follows at once", async () => {
	await mount();
	await open();
	await click(pills().find((p) => p.getAttribute("data-voice-pace") === "1.5"));
	await flush();
	const edits = daemon.calls.filter((c) => c.op === "settings.edit");
	assert.deepEqual(edits, [
		{ op: "settings.edit", key: "speech.voice.pace", value: 1.5 },
	]);
	assert.equal(checked(), "1.5");
	assert.equal(trigger().textContent.trim(), "1.5×");
});

test("PANEL: a refused write puts the saved speed back", async () => {
	daemon.refuse = true;
	await mount();
	await open();
	await click(pills().find((p) => p.getAttribute("data-voice-pace") === "2"));
	await flush();
	assert.equal(daemon.pace, 1.25, "the daemon kept its value");
	assert.equal(checked(), "1.25", "the control did not keep the refused one");
});

test("PANEL: two quick presses end on the second, and the first answer does not flick the pill back", async () => {
	// 1.75 reaches the daemon late, so when the first answer (1.5) comes back the
	// daemon still says 1.5: a refresh then would put the pill on 1.5 mid-flight.
	daemon.delay = { 1.75: 120 };
	await mount();
	await open();
	// Both presses land before either answer: one act, no await between them.
	await act(async () => {
		for (const v of ["1.5", "1.75"])
			pills()
				.find((p) => p.getAttribute("data-voice-pace") === v)
				.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 40));
	});
	assert.equal(checked(), "1.75", "second press shown while the first settles");
	await act(async () => {
		await new Promise((r) => setTimeout(r, 250));
	});
	await flush();
	assert.equal(daemon.pace, 1.75);
	assert.equal(checked(), "1.75");
});

test("PANEL: a settings read already in flight cannot put the old speed back over a press", async () => {
	// The read was asked while the daemon said 1.25 and answers late; the press
	// (written slowly) must stay on screen when that stale answer lands. Without
	// cancelling the read first, the pill flicks back to 1.25 mid-write.
	daemon.delay = { 1.5: 250 };
	await mount();
	await open();
	daemon.listDelay = 80;
	await act(async () => {
		void client.invalidateQueries();
	});
	await act(async () => {
		pills()
			.find((p) => p.getAttribute("data-voice-pace") === "1.5")
			.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 150));
	});
	assert.equal(checked(), "1.5", "the stale read answered; the press held");
	await act(async () => {
		await new Promise((r) => setTimeout(r, 250));
	});
	await flush();
	assert.equal(daemon.pace, 1.5);
	assert.equal(checked(), "1.5");
});

test("PANEL: a refused first press does not undo a second press that is still waiting", async () => {
	daemon.refuseOn = [1.5];
	daemon.delay = { 1.75: 80 };
	await mount();
	await open();
	await act(async () => {
		for (const v of ["1.5", "1.75"])
			pills()
				.find((p) => p.getAttribute("data-voice-pace") === v)
				.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 30));
	});
	assert.equal(checked(), "1.75", "the refusal did not restore the old value");
	await act(async () => {
		await new Promise((r) => setTimeout(r, 250));
	});
	await flush();
	assert.equal(daemon.pace, 1.75);
	assert.equal(checked(), "1.75");
});

test("PANEL: volume 0 is cued on the trigger (muted icon, named), and full volume is not", async () => {
	await mount();
	assert.equal(trigger().hasAttribute("data-voice-silent"), false);
	const normal = trigger().getAttribute("aria-label");
	await act(async () => useVoiceOutputStore.getState().setVolume(0));
	await flush();
	assert.equal(trigger().hasAttribute("data-voice-silent"), true);
	const silent = trigger().getAttribute("aria-label");
	assert.ok(silent.startsWith(normal), "keeps the speed it names");
	assert.match(silent, /0/, "says the volume is off");
	await act(async () => useVoiceOutputStore.getState().setVolume(5));
	await flush();
	assert.equal(trigger().hasAttribute("data-voice-silent"), false);
	assert.equal(trigger().getAttribute("aria-label"), normal);
});

test("PANEL: a pace set elsewhere that is off the grid shows on the trigger and selects nothing", async () => {
	daemon.pace = 1.1;
	await mount();
	assert.equal(trigger().textContent.trim(), "1.1×");
	await open();
	assert.equal(checked(), undefined);
});

test("PANEL: the range note shows for ElevenLabs only", async () => {
	await mount();
	await open();
	assert.doesNotMatch(
		doc().querySelector("[data-voice-speed]").textContent,
		/ElevenLabs/,
	);
	await act(async () => root.unmount());
	root = null;
	client.clear();
	daemon.provider = "elevenlabs";
	await mount();
	await open();
	assert.match(
		doc().querySelector("[data-voice-speed]").textContent,
		/ElevenLabs only speaks between 0\.7× and 1\.2×/,
	);
});

test("PANEL: the volume slider moves the stored level and nothing is sent to the daemon for it", async () => {
	await mount();
	await open();
	const input = slider();
	assert.equal(input.value, "100");
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(
			window.HTMLInputElement.prototype,
			"value",
		).set;
		setter.call(input, "60");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	assert.equal(useVoiceOutputStore.getState().volume, 60);
	assert.match(input.getAttribute("aria-valuetext"), /60/);
	assert.equal(
		daemon.calls.filter((c) => c.op === "settings.edit").length,
		0,
		"volume is this computer's, not a daemon setting",
	);
});

test("PANEL: Reset writes settings.reset for speed and puts volume back to 100; with nothing to reset it does nothing", async () => {
	await mount();
	await open();
	const reset = () => doc().querySelector("[data-voice-controls-reset]");
	useVoiceOutputStore.getState().setVolume(30);
	await flush();
	await click(reset());
	await flush();
	assert.equal(useVoiceOutputStore.getState().volume, 100);
	assert.ok(
		daemon.calls.some(
			(c) => c.op === "settings.reset" && c.key === "speech.voice.pace",
		),
	);
	assert.equal(checked(), "1");
	assert.equal(
		reset().getAttribute("aria-disabled"),
		"true",
		"keeps its place and focus",
	);
	const before = daemon.calls.length;
	await click(reset());
	await flush();
	assert.equal(
		daemon.calls.slice(before).filter((c) => c.op === "settings.reset").length,
		0,
	);
});

test("PANEL: a backend without the speech surface gets the volume slider and no speed half", async () => {
	daemon.tts = 0;
	await mount();
	assert.equal(trigger().textContent.trim(), "", "no speed on the trigger");
	assert.match(trigger().getAttribute("aria-label"), /Voice controls$/);
	await open();
	assert.equal(doc().querySelector("[data-voice-speed]"), null);
	assert.ok(slider());
});
