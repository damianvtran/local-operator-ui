import assert from "node:assert/strict";
import { File as NativeFile } from "node:buffer";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * THE COMPOSER'S DROP TARGET, driven through the SHIPPED component (issue #789).
 *
 * WHAT THIS PROVES, and why it is a jsdom mount rather than the built app. The
 * evidence rig (`scripts/renderer-driver.mjs --scene composer-drop`) drives a
 * REAL file drag through Chromium's input pipeline and photographs the result,
 * which is the only instrument that can show the gesture landing. Two things it
 * cannot reach are here instead:
 *
 * 1. the REFUSING arm. In chat `isInputDisabled` can only be true through
 *    `unavailable` or `secretAnswer` - the busy term is false on the canonical
 *    path by construction (`chat-content.tsx` passes `currentJobId=null`) and
 *    chat supplies no `hostNotice` - and a conversation this machine has
 *    deleted is not something a rig can create (the daemon exposes no session
 *    delete). Mounted here, `unavailable` is a prop.
 * 2. THE PREDICATE ITSELF, on both arms: what a drop does when the box accepts
 *    and when it refuses, read off the store the send reads rather than off the
 *    pixels. The rig asserts the same facts end to end; this file is where the
 *    arms are both reachable in one process.
 *
 * WHAT IT CANNOT PROVE, said here so no report implies otherwise: jsdom has no
 * drag-and-drop engine and no layout, so the events below are CONSTRUCTED rather
 * than delivered by a browser - `dataTransfer` is a plain object with the two
 * members the handler reads (`files`, `types`), and `dropEffect` is written to,
 * not honoured. Nothing here says what a real OS drag paints or where it lands;
 * that is the rig's and QA's pass on the built app.
 *
 * The world is built BEFORE the bundle is imported, because the stores
 * (`zustand/persist`) read `localStorage` at module scope.
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
const liveTimers = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;

/*
 * The composer's own queries schedule real timers and a jsdom window has no
 * lifecycle that retires them; left alone the process never exits. Same fixture
 * business as `credential-composer.test.mjs`, for the same measured reason.
 */
const tracked =
	(real) =>
	(...args) => {
		const id = real(...args);
		liveTimers.push(id);
		return id;
	};
globalThis.setTimeout = tracked(realSetTimeout);
globalThis.setInterval = tracked(realSetInterval);

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	FocusEvent: window.FocusEvent,
	KeyboardEvent: window.KeyboardEvent,
	InputEvent: window.InputEvent,
	MouseEvent: window.MouseEvent,
	ClipboardEvent: window.ClipboardEvent,
	File: window.File,
	FileList: window.FileList,
	FileReader: window.FileReader,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	requestAnimationFrame: (callback) => realSetTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

/*
 * A hidden document, and it is not decoration: the composer's connectivity
 * probes pause only when the document is not visible, and a jsdom document
 * reports itself visible with no focus, so visible polls never stop.
 */
Object.defineProperty(window.document, "visibilityState", { value: "hidden" });
Object.defineProperty(window.document, "hidden", { value: true });

/* jsdom implements no `matchMedia` at all; one object per query, because it is
 * read through `useSyncExternalStore` and a fresh object per call re-renders
 * forever (measured in `credential-composer.test.mjs`). */
const mediaQueries = new Map();
window.matchMedia = (query) => {
	const key = String(query);
	if (!mediaQueries.has(key)) {
		mediaQueries.set(key, {
			matches: false,
			media: key,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		});
	}
	return mediaQueries.get(key);
};

window.setTimeout = tracked(realSetTimeout);
window.setInterval = tracked(realSetInterval);

window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => ({ canceled: true, filePaths: [] }),
	},
};

/*
 * THE BRIDGE THE DROP READS, and the one seam this file turns on and off.
 *
 * `getPathForFile` is what the preload exposes (Electron 44 removed `File.path`);
 * `pathFor` is the rig's answer, so the PATH arm and the FALLBACK arm - a `File`
 * the OS did not back, which the real call answers `""` for - are both reachable
 * from one mount. The whole object is replaced per case by `setPathBridge`.
 */
let pathFor = () => "";
const setPathBridge = (fn) => {
	pathFor = fn;
};
window.api = {
	desktop: {
		request: async () => ({ status: 200, body: { result: {} } }),
	},
	getPathForFile: (file) => pathFor(file),
	// The preload's synchronous pasteboard read (#1573): what the macOS
	// pasteboard's plain string is when the paste event itself omits it.
	readPasteTextSync: () => pasteboardText,
};
let pasteboardText = "";

/* ------------------------------------------------------------------ */
/* The bundle                                                          */
/* ------------------------------------------------------------------ */

const bundle = await build({
	stdin: {
		contents: `
			export { MessageInput } from "./src/renderer/src/shared/components/composer/message-input.tsx";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { flushComposerDraftPersist, hasPendingAttachmentIntake, useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { setImageRefsSupported, stagedImagePreviewPromise, __resetStagedImagePreviews } from "./src/renderer/src/features/chat/utils/attachment-encode";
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
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
});
const bundlePath = new URL(
	`./_composer-drop-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	MessageInput,
	QueryClient,
	QueryClientProvider,
	__resetStagedImagePreviews,
	flushComposerDraftPersist,
	hasPendingAttachmentIntake,
	setImageRefsSupported,
	stagedImagePreviewPromise,
	useConversationInputStore,
	useCanonicalSessionsStore: canonical,
} = await import(bundlePath.href);
await unlink(bundlePath);

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;

const client = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});
let root = null;
let mountSeq = 0;

after(async () => {
	await act(() => root?.unmount());
	for (const id of liveTimers) {
		clearTimeout(id);
		clearInterval(id);
	}
	try {
		window.close();
	} catch {
		// jsdom's own teardown; nothing to report.
	}
});

/* ------------------------------------------------------------------ */
/* Driving the composer                                                */
/* ------------------------------------------------------------------ */

/** The composer's band, which is the drop target. */
const band = () => window.document.querySelector("[data-lo-composer-band]");

/** What the store holds for a conversation, which is what the send reads. */
const staged = (conversationId) =>
	useConversationInputStore.getState().inputByConversation[conversationId]
		?.attachments ?? [];

// Snapshot at notification time, not after act() has drained the intake.
const recordWarm = (calls) => (id) => {
	calls.push({
		id,
		paths: staged(id).map(({ path }) => path),
		pending: hasPendingAttachmentIntake(id),
	});
};

/**
 * One drag event, as the handler sees it.
 *
 * `dataTransfer` is a plain object rather than a `DataTransfer`: jsdom has none,
 * and the handler reads exactly two members of it (`types` on `dragover`,
 * `files` on `drop`). `dropEffect` is a writable field so the `copy` write can
 * be asserted instead of silently dropped.
 */
const dragEvent = (type, { files = [], types = ["Files"] } = {}) => {
	const event = new window.Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", {
		value: { files, types, dropEffect: "none" },
	});
	return event;
};

const dragOver = async (options) => {
	let event;
	await act(async () => {
		event = dragEvent("dragover", options);
		band().dispatchEvent(event);
	});
	return event;
};

const drop = async (options) => {
	let event;
	await act(async () => {
		event = dragEvent("drop", options);
		band().dispatchEvent(event);
	});
	// The path arm is synchronous; the fallback arm awaits a FileReader.
	await act(async () => {
		await new Promise((resolve) => realSetTimeout(resolve, 0));
	});
	return event;
};

/** One paste of a file, through the same `ClipboardEvent` shape the handler reads. */
const pasteFile = async (file) => {
	const field = window.document.querySelector('textarea[aria-label="Message"]');
	const event = new window.Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", {
		value: {
			getData: () => "",
			items: [{ kind: "file", type: file.type, getAsFile: () => file }],
		},
	});
	await act(async () => {
		field.dispatchEvent(event);
	});
	await act(async () => {
		await new Promise((resolve) => realSetTimeout(resolve, 0));
	});
};

/** A `File` the rig hands the composer; `bytes` only matters on the fallback arm. */
const rigFile = (name, type = "image/png") =>
	new window.File([new Uint8Array([1, 2, 3, 4])], name, { type });

const destination = "000000aaaaaa";
const navigate = (path) => window.history.replaceState({}, "", `#${path}`);
function WorkspaceComposer({ onWarm, ...props }) {
	const id = canonical(
		(state) => state.activeDraftKey ?? state.activeSessionId,
	);
	// Like ChatPage, bind each render's callback to the chat it represents.
	return React.createElement(MessageInput, {
		...props,
		conversationId: id,
		onComposerInput: onWarm ? () => onWarm(id) : undefined,
	});
}

async function mount({
	unavailable = false,
	conversationId = `drop-${++mountSeq}`,
	withWorkspace = false,
	onWarm,
} = {}) {
	await act(async () => {
		root?.unmount();
	});
	window.localStorage.clear();
	useConversationInputStore.setState({ inputByConversation: {} });
	if (withWorkspace) {
		canonical.setState({ sessions: [], drafts: {}, forgotten: {} });
		canonical.getState().setActiveSession(destination);
		canonical.getState().stageDraft(undefined, true);
		conversationId = canonical.getState().activeDraftKey;
		navigate("/chat");
	}
	root = createRoot(window.document.getElementById("root"));
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(withWorkspace ? WorkspaceComposer : MessageInput, {
					isLoading: false,
					messages: [{ id: "m", role: "system", timestamp: new Date(0) }],
					conversationId,
					unavailable,
					onSendMessage: async () => true,
					...(withWorkspace && { onWarm }),
				}),
			),
		);
	});
	assert.ok(band() !== null, "the composer band mounted");
	return conversationId;
}

/* ------------------------------------------------------------------ */
/* The cases                                                           */
/* ------------------------------------------------------------------ */

test("a file dragged over the band is cancelled, so the drop can fire", async () => {
	await mount();
	setPathBridge(() => "/tmp/rig-a.png");
	const event = await dragOver({ files: [rigFile("a.png")] });
	assert.equal(
		event.defaultPrevented,
		true,
		"dragover is cancelled for a file drag - without this the drop event never fires at all, which is the reported defect",
	);
	assert.equal(
		event.dataTransfer.dropEffect,
		"copy",
		"the pointer is told this is a copy",
	);
});

test("a TEXT drag is left alone: only file drags are claimed", async () => {
	await mount();
	const event = await dragOver({ types: ["text/plain", "text/html"] });
	assert.equal(
		event.defaultPrevented,
		false,
		"cancelling every dragover would also kill the browser's own drop-text-into-the-textarea path",
	);
});

test("a dropped file attaches by PATH - the same representation the attach button stores", async () => {
	const conversationId = await mount();
	setPathBridge((file) => `/tmp/rig/${file.name}`);
	const event = await drop({ files: [rigFile("photo.png")] });
	assert.equal(
		event.defaultPrevented,
		true,
		"the drop is cancelled, so the window cannot navigate to the file",
	);
	assert.deepEqual(
		staged(conversationId).map((attachment) => attachment.path),
		["/tmp/rig/photo.png"],
		"the store holds the file's path, not a base64 copy of it",
	);
});

test("several paths attach in order and warm once; an empty drop does not warm", async () => {
	const calls = [];
	const conversationId = await mount({
		withWorkspace: true,
		onWarm: recordWarm(calls),
	});
	setPathBridge((file) => `/tmp/rig/${file.name}`);
	await drop({ files: [] });
	assert.deepEqual(calls, []);
	await drop({
		files: [rigFile("first.png"), rigFile("second.txt", "text/plain")],
	});
	assert.deepEqual(
		staged(conversationId).map((attachment) => attachment.path),
		["/tmp/rig/first.png", "/tmp/rig/second.txt"],
		"dataTransfer.files is a list: the rule is all of them, in the order the OS listed them",
	);
	assert.deepEqual(calls, [
		{ id: conversationId, paths: ["/tmp/rig/first.png"], pending: true },
	]);
	assert.equal(hasPendingAttachmentIntake(conversationId), false);
});

test("a file with no path on disk still lands, by the paste route", async () => {
	const conversationId = await mount();
	setPathBridge(() => "");
	await drop({ files: [rigFile("dragged-out-of-a-page.png")] });
	const [attachment] = staged(conversationId);
	assert.ok(
		attachment,
		"the fallback attached the file rather than dropping it silently",
	);
	assert.match(
		attachment.path,
		/^data:image\/png;base64,/,
		"a File the OS did not back has no path, so its bytes are all the renderer will ever have",
	);
});

// Switch via the canonical store directly (`useWorkspaceTabs` was retired in
// the minimal chrome redesign; pending intake holds are still tracked by
// `hasPendingAttachmentIntake`).
const switchAway = () =>
	act(() => {
		canonical.getState().setActiveSession(destination);
		navigate(`/chat/${destination}`);
	});
const openOrigin = (id) =>
	act(() => {
		canonical.getState().openDraft(id);
		navigate("/chat");
	});

// Replace only FileReader's timing. Dispatch the same events the mounted
// composer already uses; neither the test nor a lookalike handler writes chips.
function deferredReaders(t) {
	const readers = [];
	t.mock.method(window.FileReader.prototype, "readAsDataURL", function (file) {
		if (file.name === "throws.png") throw new Error("reader failed to start");
		readers.push({ reader: this, file });
	});
	return readers;
}

for (const gesture of ["image paste", "mixed drop"]) {
	test(`a pending ${gesture} stays reachable and writes only the origin draft`, async (t) => {
		const calls = [];
		const origin = await mount({
			withWorkspace: true,
			onWarm: recordWarm(calls),
		});
		const trailingPath = "/tmp/rig/path-backed.png";
		setPathBridge((file) =>
			file.name === "path-backed.png" ? trailingPath : "",
		);
		const reads = deferredReaders(t);
		const file = rigFile("pending.png");
		if (gesture === "mixed drop")
			await drop({ files: [file, rigFile("path-backed.png")] });
		else await pasteFile(file);
		assert.equal(reads.length, 1);
		assert.equal(reads[0].file, file);
		assert.deepEqual(staged(origin), []);
		await switchAway();
		assert.equal(window.location.hash, `#/chat/${destination}`);
		assert.deepEqual(
			calls,
			[],
			"pending intake alone must not warm either chat",
		);
		const retained =
			hasPendingAttachmentIntake(origin) &&
			Boolean(canonical.getState().drafts[origin]);
		const result = "data:image/png;base64,AQIDBA==";
		await act(() => reads[0].reader.onload({ target: { result } }));
		assert.deepEqual(
			staged(origin).map(({ path }) => path),
			gesture === "mixed drop" ? [result, trailingPath] : [result],
		);
		assert.deepEqual(staged(destination), []);
		assert.deepEqual(calls, [{ id: origin, paths: [result], pending: true }]);
		assert.equal(hasPendingAttachmentIntake(origin), false);
		assert.ok(
			retained,
			"origin draft and pending intake hold must survive the switch before any chip exists",
		);
		await openOrigin(origin);
		assert.equal(canonical.getState().activeDraftKey, origin);
	});
}

const RETARGET_TEAM = { kind: "team", name: "qa-team" };

test("a delayed drop keeps even a blank retargeted draft separate from the team's saved draft", async (t) => {
	const calls = [];
	const origin = await mount({
		withWorkspace: true,
		onWarm: recordWarm(calls),
	});
	let saved;
	await act(() => {
		const store = canonical.getState();
		saved = store.stageDraft(RETARGET_TEAM);
		useConversationInputStore.getState().setComposerText(saved, "Team draft");
		store.openDraft(origin);
	});
	setPathBridge(() => "");
	const reads = deferredReaders(t);
	await drop({ files: [rigFile("pending.png")] });
	assert.equal(reads.length, 1);
	assert.equal(hasPendingAttachmentIntake(origin), true);
	assert.deepEqual(staged(origin), []);
	assert.deepEqual(calls, []);

	await act(() => canonical.getState().restageDraft(RETARGET_TEAM));
	assert.equal(canonical.getState().activeDraftKey, origin);
	assert.deepEqual(canonical.getState().drafts[origin].target, RETARGET_TEAM);
	const result = "data:image/png;base64,AQIDBA==";
	await act(() => reads[0].reader.onload({ target: { result } }));
	assert.deepEqual(
		staged(origin).map((chip) => chip.path),
		[result],
	);
	assert.deepEqual(staged(saved), []);
	assert.equal(
		useConversationInputStore.getState().getCurrentInput(saved),
		"Team draft",
	);
	assert.deepEqual(calls, [{ id: origin, paths: [result], pending: true }]);
	assert.equal(hasPendingAttachmentIntake(origin), false);
});

test("a paste digest resolves to the retargeted draft, not the chat opened during upload, and survives reload", async () => {
	const origin = await mount({ withWorkspace: true });
	const receipt = Promise.withResolvers();
	const calls = [];
	setImageRefsSupported(true);
	window.api.uploadAttachment = (request) => {
		calls.push(request);
		return receipt.promise;
	};
	try {
		await pasteFile(
			new NativeFile([new Uint8Array([1, 2, 3, 4])], "preview.png", {
				type: "image/png",
			}),
		);
		assert.deepEqual(
			calls.map((call) => call.uploadKind),
			["image"],
		);
		const [preview] = staged(origin);
		assert.equal(preview.digest, undefined);
		const upload = stagedImagePreviewPromise(preview.path);
		assert.ok(upload, "the real clipboard preview is waiting for its receipt");

		await act(() => canonical.getState().restageDraft(RETARGET_TEAM));
		assert.equal(canonical.getState().activeDraftKey, origin);
		assert.equal(staged(origin)[0]?.id, preview.id);
		await switchAway();
		const digest = "abcdef0123456789abcdef0123456789";
		await act(async () => {
			receipt.resolve({
				success: true,
				attachment: { digest, mime_type: "image/png", bytes: 4 },
			});
			assert.equal((await upload)?.digest, digest);
		});
		assert.deepEqual(staged(destination), []);
		assert.equal(staged(origin)[0]?.digest, digest);
		flushComposerDraftPersist();
		const saved = JSON.parse(
			window.localStorage.getItem("conversation-input-store"),
		);
		assert.deepEqual(
			saved.state.inputByConversation[origin].attachments.map(
				(chip) => chip.path,
			),
			[`artifact:${digest}`],
		);
		await act(() => {
			useConversationInputStore.setState({ inputByConversation: {} });
			return useConversationInputStore.persist.rehydrate();
		});
		await openOrigin(origin);
		assert.deepEqual(
			staged(origin).map((chip) => chip.path),
			[`artifact:${digest}`],
		);
		assert.deepEqual(staged(destination), []);
	} finally {
		await act(() => __resetStagedImagePreviews());
		setImageRefsSupported(false);
		window.api.uploadAttachment = undefined;
	}
});

test("overlapping file reads stay protected; failures neither warm nor leave a hold", async (t) => {
	const calls = [];
	const origin = await mount({
		withWorkspace: true,
		onWarm: recordWarm(calls),
	});
	setPathBridge(() => "");
	const reads = deferredReaders(t);
	await pasteFile(rigFile("aborted.png"));
	await drop({ files: [rigFile("failed.png")] });
	await act(() => reads[0].reader.onabort());
	assert.deepEqual(calls, []);
	await switchAway();
	assert.equal(
		hasPendingAttachmentIntake(origin),
		true,
		"the second read is still pending",
	);
	await openOrigin(origin);
	await act(() => reads[1].reader.onerror());
	await pasteFile(rigFile("throws.png"));
	assert.deepEqual(staged(origin), []);
	assert.deepEqual(calls, []);
	assert.equal(hasPendingAttachmentIntake(origin), false);
	await switchAway();
	assert.equal(
		hasPendingAttachmentIntake(origin),
		false,
		"abort, error and a synchronous throw all release",
	);
});

for (const outcome of ["selected", "cancelled", "empty", "rejected"]) {
	test(`a native picker keeps its origin while pending and releases when ${outcome}`, async (t) => {
		const calls = [];
		const origin = await mount({
			withWorkspace: true,
			onWarm: recordWarm(calls),
		});
		const picker = Promise.withResolvers();
		const originalInvoke = window.electron.ipcRenderer.invoke;
		const invoke = t.mock.method(
			window.electron.ipcRenderer,
			"invoke",
			(channel, ...args) =>
				channel === "show-open-dialog"
					? picker.promise
					: originalInvoke(channel, ...args),
		);
		await act(() => {
			window.document
				.querySelector('[data-tour-tag="chat-input-attach-file-button"]')
				.click();
		});
		assert.deepEqual(
			invoke.mock.calls
				.filter(({ arguments: [channel] }) => channel === "show-open-dialog")
				.map(({ arguments: args }) => args),
			[["show-open-dialog", { properties: ["openFile", "multiSelections"] }]],
		);
		assert.deepEqual(staged(origin), []);
		await switchAway();
		assert.equal(
			hasPendingAttachmentIntake(origin),
			true,
			"the picker can settle after the renderer switches origin",
		);
		assert.deepEqual(calls, []);
		const paths =
			outcome === "selected"
				? ["/synthetic/photo.png", "/synthetic/two.png"]
				: [];
		await act(() => {
			if (outcome === "rejected")
				picker.reject(new Error("fixture dialog failure"));
			else
				picker.resolve({
					canceled: outcome === "cancelled",
					filePaths: paths,
				});
		});
		assert.deepEqual(
			staged(origin).map((attachment) => attachment.path),
			paths,
		);
		assert.deepEqual(staged(destination), []);
		assert.deepEqual(
			calls,
			paths.length ? [{ id: origin, paths, pending: true }] : [],
		);
		assert.equal(hasPendingAttachmentIntake(origin), false);
		await openOrigin(origin);
		await switchAway();
		assert.equal(staged(origin).length > 0, outcome === "selected");
		assert.equal(hasPendingAttachmentIntake(origin), false);
	});
}

test("a refusing box takes no drop, exactly as it takes no paste", async () => {
	const conversationId = await mount({ unavailable: true });
	setPathBridge((file) => `/tmp/rig/${file.name}`);
	const over = await dragOver({ files: [rigFile("photo.png")] });
	assert.equal(
		over.defaultPrevented,
		false,
		"a refused box does not claim the drag, so the OS shows its own 'no drop' cursor",
	);
	await drop({ files: [rigFile("photo.png")] });
	await pasteFile(rigFile("pasted.png"));
	assert.deepEqual(
		staged(conversationId),
		[],
		"neither route attached anything: the drop reads the same isInputDisabled term the paste does",
	);
});

/* ------------------------------------------------------------------ */
/* A pasted FILE is not also pasted as its NAME (issue #1573)          */
/* ------------------------------------------------------------------ */

/*
 * TWO PAYLOAD SHAPES, and the first is the one the shipped app actually sees.
 *
 * MEASURED (QA round 1, Electron 45.1.0 on macOS, a real Cmd+V against a
 * pasteboard holding `public.file-url` + `public.utf8-plain-text`): the event
 * carries `types: ["Files"]` and `getData("text/plain") === ""`, while
 * Chromium's default insert still types the pasteboard's plain string. So the
 * handler must read that string out of band - the preload's `readPasteTextSync`,
 * faked here as `pasteboardText`. The second shape (`text/plain` on the event)
 * is kept as the event-first source. jsdom has no default paste action, so the
 * insert is read where the browser would read it: `defaultPrevented`.
 */
const pasteWithText = async (file, text, { onEvent = true } = {}) => {
	const field = window.document.querySelector('textarea[aria-label="Message"]');
	const event = new window.Event("paste", { bubbles: true, cancelable: true });
	pasteboardText = text;
	Object.defineProperty(event, "clipboardData", {
		value: {
			types: onEvent ? ["Files", "text/plain"] : ["Files"],
			items: [
				{ kind: "file", type: file.type, getAsFile: () => file },
				...(onEvent
					? [{ kind: "string", type: "text/plain", getAsFile: () => null }]
					: []),
			],
			files: [file],
			getData: (type) => (onEvent && type === "text/plain" ? text : ""),
		},
	});
	await act(async () => {
		field.dispatchEvent(event);
	});
	await act(async () => {
		await new Promise((resolve) => realSetTimeout(resolve, 0));
	});
	pasteboardText = "";
	return event;
};

for (const [onEvent, shape] of [
	[false, 'measured macOS shape: types ["Files"], text only on the pasteboard'],
	[true, 'types ["Files","text/plain"], text on the event'],
]) {
	test(`a Finder-copied file attaches WITHOUT its name being pasted as text (#1573, ${shape})`, async () => {
		const conversationId = await mount();
		const event = await pasteWithText(
			rigFile("word.txt", "text/plain"),
			"word.txt",
			{ onEvent },
		);
		assert.equal(staged(conversationId).length, 1, "the file attached once");
		assert.equal(
			event.defaultPrevented,
			true,
			"the plain text is only the file's name, so the browser must not insert it",
		);
	});

	test(`intentional text pasted alongside a file is KEPT (#1573 control, ${shape})`, async () => {
		const conversationId = await mount();
		const event = await pasteWithText(
			rigFile("word.txt", "text/plain"),
			"please review this",
			{ onEvent },
		);
		assert.equal(staged(conversationId).length, 1, "the file still attached");
		assert.equal(
			event.defaultPrevented,
			false,
			"real prose is not the file's name; the browser's own insert stays",
		);
	});
}
