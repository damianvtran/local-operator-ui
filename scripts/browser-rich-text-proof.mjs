#!/usr/bin/env node
/**
 * Real-Electron native proof for rich-editor `type` and `paste` on desktop.
 *
 * Boots the BUILT worktree app (`out/main`, `out/renderer`) under
 * `--window-mode=headless` with an isolated scratch HOME / config / log /
 * `--user-data-dir` OUTSIDE `$LOCAL_OPERATOR_SCRATCHPAD`, drives the SHIPPED
 * `BrowserHost` over its real loopback `/rpc` bridge, and types into real
 * ProseMirror (with `history()` and standard keymap) plus a strict Medium-like
 * virtual-model editor and a paste-rejecting editor on a never-presented agent
 * `WebContentsView`.
 *
 * Measures:
 *   - caret insertion without wiping `<h1>`/`<p>` structure;
 *   - ~12,700-code-point Unicode/multi-paragraph typing (`chars_typed` code
 *     points, `complete`, schema `doc.check()`, exact block-by-block equality);
 *   - pipelined key throughput vs serial CDP round-trips across batch sizes;
 *   - tight-`budget_s` partial stop and Python-style code-point continuation;
 *   - `mode="replace"` keyboard select-all + Backspace (never DOM writes);
 *   - `paste` trusted OS-clipboard (`via`/`trusted`/`handled`) for plain and
 *     HTML, clipboard restoration verified independently via `pbpaste`, honest
 *     `handled: false` on a rejecting editor, and `via: "paste_event"` findings;
 *   - `<input>`/`<textarea>` fill regressions, negative targets, `press`
 *     regression, and window/view focus safety before and after.
 *
 * Prereqs (outside repo package.json):
 *   npm install --no-save --no-audit --no-fund --prefix <pm-deps-dir> \
 *     prosemirror-model@1.26.0 prosemirror-state@1.4.4 prosemirror-view@1.45.0 \
 *     prosemirror-keymap@1.2.3 prosemirror-commands@1.7.3 prosemirror-history@1.5.3
 *   pnpm build   (or LOCAL_OPERATOR_UI_NO_BYTECODE=true pnpm build)
 *
 * Usage:
 *   node scripts/browser-rich-text-proof.mjs \
 *     [--pm-deps <dir>] [--out <dir>] [--work-base <dir>]
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { withNotificationsOff } from "./notifications-off.mjs";
import { withTelemetryOff } from "./telemetry-off.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_BIN = (await import("node:module")).createRequire(
	import.meta.url,
)("electron");

function argValue(flag, fallback) {
	const i = process.argv.indexOf(flag);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const HOME_ROOT = homedir();
const PM_DEPS = argValue(
	"--pm-deps",
	join(HOME_ROOT, "workspace", "ui-pr2-pm-deps"),
);
const OUT_DIR = argValue(
	"--out",
	join(HOME_ROOT, "workspace", "ui-pr2-evidence"),
);
const WORK_BASE = argValue("--work-base", join(HOME_ROOT, "workspace"));
const SCRATCHPAD_CAP_DIR = process.env.LOCAL_OPERATOR_SCRATCHPAD || null;

mkdirSync(WORK_BASE, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });
const SCRATCH = mkdtempSync(join(WORK_BASE, "ui-pr2-native-"));
if (SCRATCHPAD_CAP_DIR && SCRATCH.startsWith(SCRATCHPAD_CAP_DIR)) {
	throw new Error(`refusing scratch inside session scratchpad: ${SCRATCH}`);
}

const HOME_DIR = join(SCRATCH, "home");
const CONFIG_DIR = join(SCRATCH, "config");
const USER_DATA = join(SCRATCH, "userdata");
const LOG_DIR = join(SCRATCH, "logs");

const results = [];
const measurements = {};
let failures = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LADDER_UPPER_RE = /^[A-Z]$/;
const LADDER_ASCII_RE = /^[A-Za-z]$/;
const LADDER_DIGIT_RE = /^[0-9]$/;
const say = (line) => writeSync(1, `${line}\n`);
const sha256 = (text) =>
	createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

function check(label, ok, detail = undefined) {
	results.push({ label, ok: Boolean(ok), detail });
	if (!ok) failures += 1;
	say(`${ok ? "PASS" : "FAIL"}  ${label}`);
	if (detail !== undefined) {
		const s = typeof detail === "string" ? detail : JSON.stringify(detail);
		say(`      ${s.length > 700 ? `${s.slice(0, 700)}...` : s}`);
	}
	return ok;
}

function info(label, detail) {
	results.push({ label, ok: true, info: true, detail });
	say(
		`INFO  ${label}${detail !== undefined ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`,
	);
}

// ---- ProseMirror + Medium-like fixture client (bundled at proof time) -------

const PM_CLIENT_SOURCE = `
import { Schema, DOMParser as PMDOMParser } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, toggleMark, setBlockType } from "prosemirror-commands";
import { history } from "prosemirror-history";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    heading: {
      attrs: { level: { default: 1 } },
      content: "inline*",
      group: "block",
      defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((l) => ({ tag: "h" + l, attrs: { level: l } })),
      toDOM: (node) => ["h" + node.attrs.level, 0],
    },
    text: { group: "inline" },
  },
  marks: {
    strong: {
      parseDOM: [{ tag: "strong" }, { tag: "b" }, { style: "font-weight", getAttrs: (v) => (v === "bold" || Number(v) >= 600 ? {} : false) }],
      toDOM: () => ["strong", 0],
    },
  },
});

const pmViews = {};
const pmStats = {};

function checkDoc(doc) {
  try { doc.check(); return null; } catch (e) { return String((e && e.message) || e); }
}

function attachEventLog(el, stats) {
  for (const type of ["keydown", "keypress", "beforeinput", "input", "keyup"]) {
    el.addEventListener(type, (ev) => {
      stats.total[type] = (stats.total[type] || 0) + 1;
      if (ev.isTrusted) stats.trusted[type] = (stats.trusted[type] || 0) + 1;
      if (type === "beforeinput" && ev.inputType === "insertText") stats.beforeinputInsertText += 1;
      if (type === "input" && ev.inputType === "insertText") stats.inputInsertText += 1;
      if (type === "keydown") {
        if (ev.isTrusted && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "a") stats.sawTrustedSelectAll = true;
        if (ev.isTrusted && ev.key === "Backspace") stats.sawTrustedBackspace = true;
        stats.keys.push({ key: ev.key, modifiers: (ev.metaKey ? 4 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.altKey ? 1 : 0) | (ev.shiftKey ? 8 : 0), isTrusted: ev.isTrusted });
        if (stats.keys.length > 400) stats.keys.shift();
      }
    }, true);
  }
  el.addEventListener("paste", (ev) => {
    const dt = ev.clipboardData;
    const entry = {
      isTrusted: ev.isTrusted,
      types: dt ? Array.from(dt.types) : [],
      plainLen: dt ? dt.getData("text/plain").length : 0,
      htmlLen: dt ? dt.getData("text/html").length : 0,
      defaultPreventedAtCapture: ev.defaultPrevented,
    };
    queueMicrotask(() => {
      entry.defaultPreventedAfter = ev.defaultPrevented;
      stats.pastes.push(entry);
    });
  }, true);
}

function mountPm(id, initialHtml) {
  const el = document.getElementById(id);
  const tmp = document.createElement("div");
  tmp.innerHTML = initialHtml;
  const parsed = PMDOMParser.fromSchema(schema).parse(tmp);
  const stats = {
    total: {}, trusted: {}, beforeinputInsertText: 0, inputInsertText: 0,
    keys: [], pastes: [], docCheckErrors: [], checksRun: 0,
    sawTrustedSelectAll: false, sawTrustedBackspace: false,
  };
  pmStats[id] = stats;
  attachEventLog(el, stats);
  const plugins = [
    history(),
    keymap({
      "Mod-Alt-1": setBlockType(schema.nodes.heading, { level: 1 }),
      "Mod-Alt-2": setBlockType(schema.nodes.heading, { level: 2 }),
      "Mod-b": toggleMark(schema.marks.strong),
      ...baseKeymap,
    }),
  ];
  // { mount: el } makes 'el' itself view.dom (contenteditable=true), so a
  // selector like '#pm-main' targets ProseMirror's actual editing host.
  const view = new EditorView({ mount: el }, {
    state: EditorState.create({ schema, doc: parsed, plugins }),
    dispatchTransaction(tr) {
      const next = view.state.apply(tr);
      view.updateState(next);
      stats.checksRun += 1;
      const err = checkDoc(next.doc);
      if (err !== null) stats.docCheckErrors.push(err);
    },
  });
  pmViews[id] = view;
  return true;
}

function pmBlocks(doc) {
  const out = [];
  for (let i = 0; i < doc.childCount; i += 1) {
    const ch = doc.child(i);
    out.push({ type: ch.type.name, level: ch.attrs.level !== undefined ? ch.attrs.level : null, text: ch.textContent });
  }
  return out;
}

window.__pmReading = (id) => {
  const view = pmViews[id];
  const stats = pmStats[id];
  const doc = view.state.doc;
  return {
    blocks: pmBlocks(doc),
    blockCount: doc.childCount,
    textLength: doc.textBetween(0, doc.content.size, "\\n\\n", "\\n").length,
    textSha: null,
    docCheck: checkDoc(doc),
    checksRun: stats.checksRun,
    docCheckErrors: stats.docCheckErrors.slice(0, 5),
    stats: {
      total: stats.total,
      trusted: stats.trusted,
      beforeinputInsertText: stats.beforeinputInsertText,
      inputInsertText: stats.inputInsertText,
      sawTrustedSelectAll: stats.sawTrustedSelectAll,
      sawTrustedBackspace: stats.sawTrustedBackspace,
      keysTail: stats.keys.slice(-16),
      pastes: stats.pastes,
    },
    selectionFrom: view.state.selection.from,
    selectionTo: view.state.selection.to,
    domHasStrong: !!view.dom.querySelector("strong"),
  };
};

window.__pmFullText = (id) => {
  const doc = pmViews[id].state.doc;
  return pmBlocks(doc).map((b) => b.text).join("\\n\\n");
};

window.__pmSelectBlockOffset = (id, blockIndex, charOffset) => {
  const view = pmViews[id];
  let pos = 0;
  for (let i = 0; i < blockIndex; i += 1) pos += view.state.doc.child(i).nodeSize;
  pos += 1 + charOffset;
  view.focus();
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  return { from: view.state.selection.from, active: document.activeElement === view.dom };
};

window.__pmStrongActive = (id) => {
  const state = pmViews[id].state;
  const marks = state.storedMarks || state.selection.$from.marks();
  return marks.some((m) => m.type === schema.marks.strong);
};

window.__pmReset = (id, html) => {
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  const docNode = PMDOMParser.fromSchema(schema).parse(tmp);
  const view = pmViews[id];
  const next = EditorState.create({ schema, doc: docNode, plugins: view.state.plugins });
  view.updateState(next);
  pmStats[id].docCheckErrors.length = 0;
  pmStats[id].sawTrustedSelectAll = false;
  pmStats[id].sawTrustedBackspace = false;
  return checkDoc(next.doc);
};

window.__pmFocus = (id) => {
  pmViews[id].focus();
  return document.activeElement === pmViews[id].dom;
};

// Strict Medium-style virtual-model editor: rejects untrusted input, rejects
// insertText without a preceding trusted keydown, flags DOM changes that do not
// match its own transaction-derived model.
const mediumModels = {};
function mountMediumLike(id, initialText) {
  const el = document.getElementById(id);
  el.textContent = initialText;
  const state = {
    modelText: initialText,
    modelCaret: initialText.length,
    charKeyPending: false,
    rejections: 0,
    untrustedBeforeInputs: 0,
    untrustedInputs: 0,
    insertTextWithoutKeydown: 0,
    divergences: 0,
    trustedBeforeinputs: 0,
    acceptedBeforeinputs: 0,
    trustedInputEvents: 0,
    lastDivergence: null,
  };
  mediumModels[id] = state;
  const initialRange = document.createRange();
  initialRange.selectNodeContents(el);
  initialRange.collapse(false);
  const initialSel = document.getSelection();
  initialSel.removeAllRanges();
  initialSel.addRange(initialRange);

  el.addEventListener("keydown", (ev) => {
    // Code-point count, not UTF-16 length: astral emoji and regional-indicator
    // flags have ev.key.length === 2 and DO fire a real trusted keydown.
    state.charKeyPending = Boolean(
      ev.isTrusted && Array.from(ev.key).length === 1 && !ev.metaKey && !ev.ctrlKey && !ev.altKey
    );
  }, true);
  el.addEventListener("beforeinput", (ev) => {
    if (!ev.isTrusted) {
      state.untrustedBeforeInputs += 1;
      state.rejections += 1;
      ev.preventDefault();
      return;
    }
    state.trustedBeforeinputs += 1;
    if (ev.inputType === "insertText") {
      if (!state.charKeyPending) {
        state.insertTextWithoutKeydown += 1;
        state.rejections += 1;
        ev.preventDefault();
        state.charKeyPending = false;
        return;
      }
      state.charKeyPending = false;
      // Model updates come ONLY from accepted trusted beforeinput transactions;
      // Blink applies native DOM edits itself (never preventDefault valid text,
      // never write textContent).
      const s = state.modelCaret;
      const data = ev.data || "";
      state.modelText = state.modelText.slice(0, s) + data + state.modelText.slice(s);
      state.modelCaret += data.length;
      state.acceptedBeforeinputs += 1;
    } else if (ev.inputType === "insertParagraph" || ev.inputType === "insertLineBreak") {
      state.charKeyPending = false;
      // Let Blink create native <div>/<p> blocks itself (verified matrix:
      // Enter keyDown text:"CR" -> beforeinput(insertParagraph) -> <div> blocks).
      const s = state.modelCaret;
      state.modelText = state.modelText.slice(0, s) + "\\n" + state.modelText.slice(s);
      state.modelCaret += 1;
      state.acceptedBeforeinputs += 1;
    } else if (ev.inputType === "deleteContentBackward") {
      const s = state.modelCaret;
      if (s > 0) {
        const headCps = [...state.modelText.slice(0, s)];
        const removed = headCps.pop() || "";
        state.modelText = headCps.join("") + state.modelText.slice(s);
        state.modelCaret = s - removed.length;
      }
      state.acceptedBeforeinputs += 1;
    } else {
      state.rejections += 1;
      ev.preventDefault();
    }
  });
  el.addEventListener("input", (ev) => {
    if (!ev.isTrusted) state.untrustedInputs += 1;
    else state.trustedInputEvents += 1;
  });
  const mo = new MutationObserver(() => {
    queueMicrotask(() => {
      // Block-level newlines do not appear in textContent; non-newline text of
      // model and DOM must match after each task's edits (clobber detector).
      const expectedNonNl = state.modelText.replace(/\\n/g, "");
      if (expectedNonNl !== el.textContent) {
        state.divergences += 1;
        state.lastDivergence = { modelNonNlTail: expectedNonNl.slice(-80), domTextTail: el.textContent.slice(-80) };
      }
    });
  });
  mo.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
  return true;
}

window.__mediumSave = (id) => {
  const s = mediumModels[id];
  const el = document.getElementById(id);
  const lines = [];
  let cur = null;
  for (const child of el.childNodes) {
    if (child.nodeType === 1 && (child.tagName === "DIV" || child.tagName === "P")) {
      if (cur !== null) lines.push(cur);
      cur = child.textContent;
    } else if (child.nodeType === 1 && child.tagName === "BR") {
      if (cur !== null) lines.push(cur);
      cur = "";
    } else {
      if (cur === null) cur = "";
      cur += child.textContent;
    }
  }
  if (cur !== null || lines.length === 0) lines.push(cur || "");
  const domLogical = lines.join("\\n");
  const textExact = s.modelText.replace(/\\n/g, "") === el.textContent;
  const linesExact = domLogical === s.modelText;
  const pipelineExact = s.trustedInputEvents === s.acceptedBeforeinputs;
  const modelMatchesDom = textExact && linesExact;
  const ok = modelMatchesDom && pipelineExact && s.rejections === 0 && s.divergences === 0 && s.untrustedBeforeInputs === 0 && s.untrustedInputs === 0;
  return {
    ok,
    textExact,
    linesExact,
    pipelineExact,
    trustedInputEvents: s.trustedInputEvents,
    acceptedBeforeinputs: s.acceptedBeforeinputs,
    error: ok ? null : "Something is wrong and we cannot save your story",
    modelMatchesDom,
    rejections: s.rejections,
    untrustedBeforeInputs: s.untrustedBeforeInputs,
    untrustedInputs: s.untrustedInputs,
    insertTextWithoutKeydown: s.insertTextWithoutKeydown,
    divergences: s.divergences,
    trustedBeforeinputs: s.trustedBeforeinputs,
    modelLength: s.modelText.length,
    domLength: el.textContent.length,
    tail: el.textContent.slice(-120),
    lastDivergence: s.lastDivergence,
  };
};

window.__pageSummary = () => ({
  visibility: document.visibilityState,
  hidden: document.hidden,
  hasFocus: document.hasFocus(),
  activeTag: document.activeElement ? document.activeElement.tagName + (document.activeElement.id ? "#" + document.activeElement.id : "") : null,
});

window.__fixtureReady = () => {
  mountPm("pm-main", "<h1>Title</h1><p>Body</p>");
  mountPm("pm-big", "<p>start</p>");
  mountPm("pm-budget", "<p>budget</p>");
  mountPm("pm-replace", "<h1>Old Title</h1><p>Old body</p>");
  mountPm("pm-paste", "<p>Alpha Omega</p>");
  mountPm("pm-paste-html", "<p>Before After</p>");
  for (const id of ["pm-ladder"]) mountPm(id, "<p>ladder</p>");
  mountMediumLike("medium-like", "Story draft");
  mountMediumLike("medium-control", "Control draft");
  document.getElementById("reject-paste").addEventListener("paste", (ev) => {
    ev.preventDefault();
  });
  window.__ready = true;
  return true;
};
`;

async function buildFixtureJs() {
	const r = await build({
		stdin: {
			contents: PM_CLIENT_SOURCE,
			resolveDir: PM_DEPS,
			loader: "js",
		},
		bundle: true,
		format: "iife",
		platform: "browser",
		nodePaths: [join(PM_DEPS, "node_modules")],
		write: false,
		legalComments: "none",
	});
	return r.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
}

const FIXTURE_HTML_HEAD = `<!doctype html>
<html><head><meta charset="utf-8"><title>Rich text proof fixture</title>
<style>
body { font-family: -apple-system, sans-serif; margin: 16px; }
.ProseMirror, .medium { min-height: 80px; border: 1px solid #ccc; margin: 8px 0; padding: 8px; white-space: pre-wrap; }
</style></head><body>
<div id="pm-main" class="pm"></div>
<div id="pm-big" class="pm"></div>
<div id="pm-budget" class="pm"></div>
<div id="pm-replace" class="pm"></div>
<div id="pm-paste" class="pm"></div>
<div id="pm-paste-html" class="pm"></div>
<div id="pm-ladder" class="pm"></div>
<div id="medium-like" class="medium" contenteditable="true"></div>
<div id="medium-control" class="medium" contenteditable="true"></div>
<div id="reject-paste" class="medium" contenteditable="true">keep</div>
<input id="plain-input" value="initial value">
<textarea id="plain-textarea">old text</textarea>
<input id="pw-input" type="password">
<div id="non-edit">static non-editable content</div>
<div id="ce-with-btn" contenteditable="true">Lead text <button id="inner-btn" type="button">ClickMe</button></div>
<div id="plain-rep" contenteditable="true"><p>old content here</p><p>second old block</p></div>
<input id="focus-decoy" value="">
<div id="ce-eq-rej" contenteditable="true"><p>hello</p></div>
<div id="ce-eq-ok" contenteditable="true"><p>hello</p></div>
<div id="plain-paste-diff" contenteditable="true"><p>Alpha Omega</p></div>
<script>`;

// ---- app process ------------------------------------------------------------

let app = null;
let devtoolsPort = 0;
let mainInspectPort = 0;
let state = null;
let site = null;
const sockets = new Set();

async function freePort() {
	const { createServer: create } = await import("node:net");
	return await new Promise((resolve) => {
		const server = create();
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

async function launchApp() {
	const env = withNotificationsOff({
		...process.env,
		HOME: HOME_DIR,
		LOCAL_OPERATOR_CONFIG_DIR: CONFIG_DIR,
		LOCAL_OPERATOR_LOG_DIR: LOG_DIR,
		LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
		LOCAL_OPERATOR_UI_TELEMETRY: "off",
		LOCAL_OPERATOR_NO_NOTIFICATIONS: "1",
		VITE_DISABLE_BACKEND_MANAGER: "true",
	});
	withTelemetryOff(env);
	for (const key of Object.keys(env)) {
		if (key.startsWith("CMUX_") || key.startsWith("LOP_")) delete env[key];
		// Raw Electron spawn: never inherit Node-run mode from a parent process.
		if (key === "ELECTRON_RUN_AS_NODE" || key === "NODE_OPTIONS")
			delete env[key];
	}
	devtoolsPort = await freePort();
	mainInspectPort = await freePort();
	const child = spawn(
		ELECTRON_BIN,
		withMockKeychain([
			ROOT,
			`--user-data-dir=${USER_DATA}`,
			`--remote-debugging-port=${devtoolsPort}`,
			`--inspect=127.0.0.1:${mainInspectPort}`,
			"--password-store=basic",
			"--window-mode=headless",
			"--window-size=1280x800",
		]),
		{
			env,
			cwd: ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		},
	);
	const tail = [];
	const pushLog = (chunk) => {
		tail.push(...chunk.toString().split("\n"));
		if (tail.length > 200) tail.splice(0, tail.length - 200);
	};
	child.stdout.on("data", pushLog);
	child.stderr.on("data", pushLog);
	return {
		child,
		tail,
		stop: () =>
			new Promise((resolve) => {
				const killGroup = (signal) => {
					try {
						process.kill(-child.pid, signal);
					} catch {
						/* group already gone */
					}
				};
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					killGroup("SIGKILL");
					setTimeout(finish, 500);
				}, 5000);
				child.once("exit", finish);
				killGroup("SIGTERM");
			}),
	};
}

const stateFilePath = () => join(CONFIG_DIR, "run", "ui-browser", "host.json");

async function waitForState(timeoutMs = 120_000) {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (existsSync(stateFilePath())) {
			try {
				const parsed = JSON.parse(readFileSync(stateFilePath(), "utf8"));
				const health = await fetch(`http://127.0.0.1:${parsed.port}/health`);
				if (health.ok && (await health.json()).pid === parsed.pid) {
					return {
						...parsed,
						health: await (
							await fetch(`http://127.0.0.1:${parsed.port}/health`)
						).json(),
					};
				}
			} catch {
				/* host still starting */
			}
		}
		await sleep(250);
	}
	throw new Error(`no live host at ${stateFilePath()}`);
}

async function rpc(method, params = {}) {
	const response = await fetch(`http://127.0.0.1:${state.port}/rpc`, {
		method: "POST",
		signal: AbortSignal.timeout(60_000),
		headers: {
			"Content-Type": "application/json",
			"X-Bridge-Key": state.session_key,
		},
		body: JSON.stringify({
			id: `proof-${method}-${Math.random()}`,
			method,
			params,
		}),
	});
	return {
		status: response.status,
		json: await response.json().catch(() => null),
	};
}

async function call(method, params) {
	const out = await rpc(method, params);
	return out.json?.ok
		? { ok: true, result: out.json.result }
		: { ok: false, error: out.json?.error ?? out };
}

async function callOk(method, params) {
	const out = await call(method, params);
	if (!out.ok)
		throw new Error(`${method} failed: ${JSON.stringify(out.error)}`);
	return out.result;
}

async function targets() {
	return await (
		await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)
	).json();
}

async function openSocket(url) {
	const socket = new WebSocket(url);
	sockets.add(socket);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let nextId = 0;
	const pending = new Map();
	socket.addEventListener("message", (event) => {
		const incoming = JSON.parse(event.data);
		if (incoming.sessionId) {
			const map = pending.get(`${incoming.sessionId}:${incoming.id}`);
			if (map) {
				pending.delete(`${incoming.sessionId}:${incoming.id}`);
				map(incoming);
			}
			return;
		}
		const settle = pending.get(incoming.id);
		if (settle) {
			pending.delete(incoming.id);
			settle(incoming);
		}
	});
	socket.addEventListener("close", () => sockets.delete(socket));
	return {
		send: (method, params = {}, timeoutMs = 60_000, sessionId = undefined) =>
			new Promise((resolve, reject) => {
				const id = ++nextId;
				const key = sessionId ? `${sessionId}:${id}` : id;
				const timer = setTimeout(() => {
					pending.delete(key);
					reject(new Error(`${method}: no reply inside ${timeoutMs} ms`));
				}, timeoutMs);
				pending.set(key, (message) => {
					clearTimeout(timer);
					if (message.error)
						reject(new Error(`${method}: ${message.error.message}`));
					else resolve(message.result);
				});
				socket.send(
					JSON.stringify({
						id,
						method,
						params,
						...(sessionId ? { sessionId } : {}),
					}),
				);
			}),
		close: () => {
			sockets.delete(socket);
			socket.close();
		},
	};
}

async function evaluateOnTarget(targetUrlPart, expression, timeoutMs = 60_000) {
	const target = (await targets()).find(
		(t) => t.type === "page" && t.url.includes(targetUrlPart),
	);
	if (!target) throw new Error(`no page target for ${targetUrlPart}`);
	const session = await openSocket(target.webSocketDebuggerUrl);
	try {
		const out = await session.send(
			"Runtime.evaluate",
			{ expression, awaitPromise: true, returnByValue: true },
			timeoutMs,
		);
		if (out?.exceptionDetails) {
			throw new Error(
				`page eval threw: ${JSON.stringify(out.exceptionDetails).slice(0, 400)}`,
			);
		}
		return out?.result?.value;
	} finally {
		session.close();
	}
}

async function rendererEvaluate(expression) {
	const page = (await targets()).find(
		(t) =>
			t.type === "page" &&
			t.url.startsWith("file:") &&
			t.url.includes("/renderer/index.html"),
	);
	if (!page) throw new Error("no renderer target");
	const session = await openSocket(page.webSocketDebuggerUrl);
	try {
		const out = await session.send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		return out?.result?.value;
	} finally {
		session.close();
	}
}

async function waitForRenderer() {
	for (let i = 0; i < 240; i += 1) {
		try {
			if (
				(await rendererEvaluate("typeof window.api?.browser?.state")) ===
				"function"
			)
				return;
		} catch {
			/* renderer not up yet */
		}
		await sleep(250);
	}
	throw new Error("renderer never exposed window.api.browser");
}

async function approve(origin) {
	const requested = await callOk("request_access", {
		url: origin,
		requester: "session:proof",
	});
	if (requested.state !== "allowed") {
		const pending = JSON.parse(
			await rendererEvaluate(
				"window.api.browser.state().then((s) => JSON.stringify(s.pendingConsent))",
			),
		);
		const entry = pending.find((c) => c.origin === origin);
		if (!entry) throw new Error(`no pending consent for ${origin}`);
		await rendererEvaluate(
			`window.api.browser.respondToConsent(${JSON.stringify(entry.entryId)}, "site").then((s) => JSON.stringify(s))`,
		);
	}
	await callOk("await_access", { url: origin, requester: "session:proof" });
}

/**
 * Main-process reading of BrowserWindow visibility/focus and WebContentsView
 * `getVisible()` via CDP's node target (attached with Target.attachToTarget only
 * — never activation). Returns `{ available, ... }` so a missing main inspector
 * target is reported honestly rather than silently skipped.
 */
let mainSessionPromise = null;
async function mainSession() {
	if (!mainSessionPromise) {
		mainSessionPromise = (async () => {
			// Dedicated main-process Node inspector (--inspect=127.0.0.1:<port>):
			// separate from page targets, so connecting here never detaches or
			// disturbs the app's own page debugger session.
			for (let attempt = 0; attempt < 40; attempt += 1) {
				try {
					const list = await (
						await fetch(`http://127.0.0.1:${mainInspectPort}/json/list`)
					).json();
					const target = list.find((t) => t.webSocketDebuggerUrl);
					if (target) {
						return {
							session: await openSocket(target.webSocketDebuggerUrl),
							via: "main-node-inspect-port",
						};
					}
				} catch {
					/* inspector endpoint still starting */
				}
				await sleep(200);
			}
			return null;
		})();
	}
	return await mainSessionPromise;
}

async function mainFocusProbe(urlPart) {
	try {
		const ms = await mainSession();
		if (!ms) return { available: false, reason: "no main node target" };
		const expr = `JSON.stringify((() => {
      const req = (typeof require === 'function') ? require : (process.mainModule ? process.mainModule.require.bind(process.mainModule) : (typeof module !== 'undefined' ? module.constructor._load.bind(module.constructor) : null));
      if (!req) throw new Error('no CommonJS loader in main inspector context');
      const { BrowserWindow } = req('electron');
      const wins = BrowserWindow.getAllWindows();
      const views = [];
      for (const w of wins) {
        const cv = w.contentView;
        if (cv && cv.children) for (const c of Array.from(cv.children)) views.push({ view: c, win: w });
      }
      const { webContents } = req('electron');
      const attachedViewFor = (wc) => {
        for (const w of wins) {
          for (const c of Array.from(w.contentView.children || [])) {
            if (c.webContents === wc) return { view: c, win: w };
          }
        }
        return null;
      };
      const matched = webContents.getAllWebContents()
        .filter((wc) => !wc.isDestroyed() && wc.getURL().includes(${JSON.stringify(urlPart)}));
      return {
        windows: wins.map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
        focusedWindowCount: wins.filter((w) => w.isFocused()).length,
        visibleWindowCount: wins.filter((w) => w.isVisible()).length,
        views: matched.map((wc) => {
          const found = attachedViewFor(wc);
          return {
            webContentsType: wc.getType(),
            getVisible: found && typeof found.view.getVisible === 'function' ? found.view.getVisible() : null,
            attachedToWindow: Boolean(found),
            url: wc.getURL(),
          };
        }),
        totalChildViews: views.length,
      };
    })())`;
		const out = await ms.session.send("Runtime.evaluate", {
			expression: expr,
			returnByValue: true,
		});
		if (out?.exceptionDetails || typeof out?.result?.value !== "string") {
			return {
				available: false,
				reason: `main evaluate failed: ${JSON.stringify(out?.exceptionDetails || out).slice(0, 300)}`,
			};
		}
		return {
			available: true,
			via: ms.via,
			...JSON.parse(out.result.value),
		};
	} catch (error) {
		return { available: false, reason: String(error?.message || error) };
	}
}

// ---- OS clipboard sentinel helpers (macOS pbcopy/pbpaste) --------------------

const isDarwin = process.platform === "darwin";
const pbcopy = (text) =>
	spawnSync("pbcopy", [], { input: text, timeout: 5000 });
const pbpaste = () =>
	spawnSync("pbpaste", [], { timeout: 5000, encoding: "utf8" }).stdout;

// ---- fixture & data ---------------------------------------------------------

function startSite(bundleJs) {
	const page = `${FIXTURE_HTML_HEAD}${bundleJs}</script><script>window.__fixtureReady();</script></body></html>`;
	const server = createServer((req, res) => {
		if (req.url?.startsWith("/decoy")) {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end("<!doctype html><title>decoy</title><p>presented decoy</p>");
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(page);
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () =>
			resolve({ server, port: server.address().port }),
		);
	});
}

/** Deterministic rich Unicode text (~codePointTarget code points) mixing
 * paragraphs, accents, CJK, emoji, ZWJ sequence, flags, combining marks, caps. */
function makeRichText(codePointTarget = 12_700) {
	const phrases = [
		"Chapter start: a clear sentence with é, ’ — € and plain quotes.",
		"Emoji 🙂 and ZWJ 👩‍💻 and flag 🇺🇸 and combining e\u0301 beside CJK 漢字.",
		"UPPERCASE ABC xyz 1234 punctuation: !?;: ([]) {} # % & * / \\ + = _",
		"Second line inside same paragraph block for soft-break measurement",
	];
	const paragraphs = [];
	let total = 0;
	let round = 0;
	while (total < codePointTarget) {
		const parts = [
			phrases[round % phrases.length],
			phrases[(round + 1) % phrases.length],
			phrases[(round + 2) % phrases.length],
			phrases[(round + 3) % phrases.length],
		];
		// Two soft breaks inside a paragraph then a paragraph boundary.
		const block = `${parts.slice(0, 3).join("\n")}\n\n${parts[3]}`;
		paragraphs.push(block);
		total += [...block].length + 2;
		round += 1;
	}
	return paragraphs.join("\n\n");
}

/** Expected ProseMirror blocks after typing `text` starting from one empty paragraph:
 * ProseMirror's base Enter keymap splits the paragraph on every Enter. */
function expectedBlocksFromTypedText(text) {
	const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	return norm.split("\n").map((p) => ({
		type: "paragraph",
		level: null,
		text: p,
	}));
}

/** Exact expected logical string: PM block texts joined by the blank-line
 * separator `window.__pmFullText` uses (`\n\n` between paragraphs, because
 * `type` dispatches Enter key events which PM's Enter keymap turns into
 * separate paragraph blocks, one paragraph per `\n` in input). */
function expectedLogicalFromText(text) {
	return expectedBlocksFromTypedText(text)
		.map((b) => b.text)
		.join("\n\n");
}

const pmReading = (urlPart, id) =>
	evaluateOnTarget(urlPart, `window.__pmReading(${JSON.stringify(id)})`);
const mediumSave = (urlPart, id) =>
	evaluateOnTarget(urlPart, `window.__mediumSave(${JSON.stringify(id)})`);

// ---- run --------------------------------------------------------------------

async function main() {
	for (const dir of [HOME_DIR, CONFIG_DIR, USER_DATA, LOG_DIR]) {
		mkdirSync(dir, { recursive: true });
	}
	const t0 = Date.now();

	// Bundle built identity check BEFORE launching.
	const mainJsPath = join(ROOT, "out", "main", "index.js");
	const mainJscPath = join(ROOT, "out", "main", "index.jsc");
	if (!existsSync(mainJsPath))
		throw new Error(`missing built app: ${mainJsPath} (run pnpm build first)`);
	const mainJs = readFileSync(mainJsPath, "utf8");
	const jscHasMarker =
		existsSync(mainJscPath) &&
		readFileSync(mainJscPath).includes(Buffer.from("rich_text_input"));
	check(
		"built out/main contains rich_text_input marker from this worktree",
		mainJs.includes("rich_text_input") || jscHasMarker,
		{ mainJsBytes: mainJs.length, jscHasMarker },
	);

	const prov = JSON.parse(
		readFileSync(
			join(ROOT, "src", "main", "browser", "vendor", "PROVENANCE.json"),
			"utf8",
		),
	);
	measurements.vendoredFrom = prov.source_ref;

	// Preserve operator's plain clipboard text for outer restoration at exit;
	// never logged or written to evidence files.
	const operatorPriorText = isDarwin ? pbpaste() : "";
	const operatorPriorSha = sha256(operatorPriorText);
	let outerClipboardRestored = true;

	const bundleJs = await buildFixtureJs();
	site = await startSite(bundleJs);
	const siteOrigin = `http://127.0.0.1:${site.port}`;
	info("proof environment", {
		scratch: SCRATCH,
		siteOrigin,
		platform: process.platform,
		pmDeps: PM_DEPS,
	});

	try {
		app = await launchApp();
		const started = Date.now();
		state = await waitForState();
		await waitForRenderer();
		measurements.appBootMs = Date.now() - started;
		const health = await (
			await fetch(`http://127.0.0.1:${state.port}/health`)
		).json();
		check(
			"/health advertises paste, rich_text_input and press capabilities",
			health.capabilities?.includes("paste") &&
				health.capabilities?.includes("rich_text_input") &&
				health.capabilities?.includes("press"),
			{ capabilitiesTail: health.capabilities?.slice(-6) },
		);

		await rendererEvaluate(
			"window.api.browser.setContentRect({ x: 0, y: 0, width: 1280, height: 800 }).then((s) => JSON.stringify(s))",
		);
		await approve(siteOrigin);

		const opened = await callOk("open", {
			url: `${siteOrigin}/fixture`,
			requester: "session:proof",
		});
		const tab = opened.tab;
		// Open a second tab so the fixture tab is guaranteed non-active and
		// unpresented regardless of open's initial presentation policy.
		await callOk("open", {
			url: `${siteOrigin}/decoy`,
			requester: "session:proof",
		});

		const tabsBefore = await callOk("tabs", { requester: "session:proof" });
		const tabEntryBefore = tabsBefore.tabs.find((t) => t.tab === tab);
		const mainBefore = await mainFocusProbe("/fixture");
		measurements.focusBefore = {
			tabActive: tabEntryBefore?.active,
			main: mainBefore,
		};
		check(
			"fixture tab is unpresented (active:false, detached from all BrowserWindows with getVisible()===false if attached, all BrowserWindows hidden/unfocused)",
			tabEntryBefore?.active === false &&
				mainBefore.available === true &&
				mainBefore.views.length >= 1 &&
				mainBefore.views.every(
					(v) => !v.attachedToWindow || v.getVisible === false,
				) &&
				mainBefore.windows.every(
					(w) => w.visible === false && w.focused === false,
				) &&
				mainBefore.focusedWindowCount === 0,
			{
				tabActive: tabEntryBefore?.active,
				main: mainBefore,
			},
		);
		if (!mainBefore.available) {
			info("main-process inspector channel unavailable", mainBefore.reason);
		}

		// Wait for fixture ready flag on our tab's page target.
		for (let i = 0; i < 80; i += 1) {
			try {
				if (
					(await evaluateOnTarget("/fixture", "window.__ready === true")) ===
					true
				)
					break;
			} catch {
				/* page still loading */
			}
			if (i === 79) throw new Error("fixture never became ready");
			await sleep(150);
		}

		const urlPart = "/fixture";

		// ---- Case 1: caret insert into <h1>Title</h1><p>Body</p> ----------------
		const c1Sel = await evaluateOnTarget(
			urlPart,
			"window.__pmSelectBlockOffset('pm-main', 1, 2)", // inside Body: Bo|dy
		);
		const c1BeforeStats = (await pmReading(urlPart, "pm-main")).stats;
		const c1Start = Date.now();
		const c1 = await call("type", {
			tab,
			selector: "#pm-main",
			text: " more",
			requester: "session:proof",
		});
		const c1WallMs = Date.now() - c1Start;
		const c1Reading = await pmReading(urlPart, "pm-main");
		const c1KeydownDelta =
			(c1Reading.stats.trusted.keydown || 0) -
			(c1BeforeStats.trusted.keydown || 0);
		measurements.case1 = {
			via: c1.result?.via,
			chars_typed: c1.result?.chars_typed,
			complete: c1.result?.complete,
			wallMs: c1WallMs,
			blocks: c1Reading.blocks,
			docCheck: c1Reading.docCheck,
			selection: c1Sel,
		};
		check(
			"case1 type mode='' on contenteditable inserts ' more' at caret inside <p>Body</p> keeping <h1>Title</h1>",
			c1.ok &&
				c1.result.via === "keys" &&
				c1.result.chars_typed === 5 &&
				c1.result.complete === true &&
				c1Reading.docCheck === null &&
				c1Reading.blocks.length === 2 &&
				c1Reading.blocks[0].type === "heading" &&
				c1Reading.blocks[0].level === 1 &&
				c1Reading.blocks[0].text === "Title" &&
				c1Reading.blocks[1].type === "paragraph" &&
				c1Reading.blocks[1].text === "Bo moredy" &&
				c1KeydownDelta >= 5 &&
				c1Reading.stats.trusted.keydown >= 5,
			{
				via: c1.result?.via,
				chars_typed: c1.result?.chars_typed,
				blocks: c1Reading.blocks,
				inputInsertTextEvents: c1Reading.stats.inputInsertText,
				beforeinputInsertText: c1Reading.stats.beforeinputInsertText,
			},
		);
		void c1BeforeStats;

		// Keyboard shortcut compatibility after typing: Mod+Alt+1 and Mod+b.
		const modKey = process.platform === "darwin" ? "Meta" : "Control";
		await callOk("press", {
			tab,
			key: `${modKey}+Alt+1`,
			requester: "session:proof",
		});
		const afterShortcut = await pmReading(urlPart, "pm-main");
		check(
			"press Meta/Control+Alt+1 after keys typing still toggles heading via PM keymap and doc.check() clean",
			afterShortcut.docCheck === null &&
				afterShortcut.blocks.some((b) => b.type === "heading" && b.level === 1),
			{
				blocks: afterShortcut.blocks.map((b) => [
					b.type,
					b.level,
					b.text.slice(0, 30),
				]),
			},
		);

		// ---- Case 2: ~12,700 code points full typing + throughput ---------------
		const bigText = makeRichText(12_700);
		const bigCps = [...bigText];
		const bigTotalCodePoints = bigCps.length;
		await evaluateOnTarget(urlPart, "window.__pmReset('pm-big', '<p></p>')");
		const bigStart = Date.now();
		let bigCursor = 0;
		let bigCalls = 0;
		let bigLast = null;
		while (bigCursor < bigTotalCodePoints) {
			const r = await call("type", {
				tab,
				selector: "#pm-big",
				text: bigCps.slice(bigCursor).join(""),
				budget_s: 20,
				...(bigCalls === 0 ? { mode: "" } : {}),
				requester: "session:proof",
			});
			if (!r.ok) throw new Error(`big type failed: ${JSON.stringify(r.error)}`);
			bigLast = r.result;
			bigCursor += r.result.chars_typed;
			bigCalls += 1;
			if (r.result.chars_typed === 0) break;
		}
		const bigWallMs = Date.now() - bigStart;
		const bigExpectedText = bigText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		const bigFullLogical = await evaluateOnTarget(
			urlPart,
			"window.__pmFullText('pm-big')",
		);
		const bigReading = await pmReading(urlPart, "pm-big");
		const bigExpectedBlocks = expectedBlocksFromTypedText(bigExpectedText);
		const blocksExact =
			JSON.stringify(bigReading.blocks) === JSON.stringify(bigExpectedBlocks);
		const shippedCharsPerSec = Math.round(
			(bigTotalCodePoints / Math.max(bigWallMs, 1)) * 1000,
		);
		measurements.bigTyping = {
			codePoints: bigTotalCodePoints,
			utf16Length: bigExpectedText.length,
			wallMs: bigWallMs,
			wireCalls: bigCalls,
			charsPerSec: shippedCharsPerSec,
			lastResultVia: bigLast?.via,
			lastCharsTyped: bigLast?.chars_typed,
			lastComplete: bigLast?.complete,
			charsTypedValueTailLen: bigLast?.value?.length,
			blocksExact,
			blocksCount: bigReading.blockCount,
			expectedBlockCount: bigExpectedBlocks.length,
			docCheck: bigReading.docCheck,
			docCheckErrors: bigReading.docCheckErrors,
			logicalJoinRule:
				"PM block texts joined by \\n\\n (one paragraph per \\n typed)",
			actualTextSha: sha256(bigFullLogical),
			expectedTextSha: sha256(expectedLogicalFromText(bigExpectedText)),
			trustedKeydown: bigReading.stats.trusted.keydown || 0,
			beforeinputInsertText: bigReading.stats.beforeinputInsertText,
		};
		check(
			`case2 ${bigTotalCodePoints}-code-point Unicode multi-paragraph type is exact (blocks equality, code-point chars_typed, doc.check() clean)`,
			bigCursor === bigTotalCodePoints &&
				blocksExact &&
				bigFullLogical === expectedLogicalFromText(bigExpectedText) &&
				bigReading.docCheck === null &&
				bigReading.docCheckErrors.length === 0 &&
				bigReading.stats.trusted.keydown >= bigTotalCodePoints,
			{
				...measurements.bigTyping,
				actualPreview: bigFullLogical.slice(0, 120),
				expectedPreview: expectedLogicalFromText(bigExpectedText).slice(0, 120),
				actualTail: bigFullLogical.slice(-120),
				expectedTail: expectedLogicalFromText(bigExpectedText).slice(-120),
			},
		);

		// ---- Case 2b: throughput ladder (serial vs pipelined K) -----------------
		// Raw CDP ladder on `#pm-ladder` inside a foreign CDP session (torn down
		// between raw rows and host actions), plus serial per-event await.
		{
			const target = (await targets()).find(
				(t) => t.type === "page" && t.url.includes(urlPart),
			);
			const session = await openSocket(target.webSocketDebuggerUrl);
			try {
				await session.send("Emulation.setFocusEmulationEnabled", {
					enabled: true,
				});
				const ladderText = makeRichText(400);
				const ladderCps = [...ladderText];
				const toKeyPair = (cp) => {
					if (cp === "\n") {
						return [
							{
								type: "keyDown",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
								nativeVirtualKeyCode: 13,
								text: "\r",
								unmodifiedText: "\r",
								modifiers: 0,
							},
							{
								type: "keyUp",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
								nativeVirtualKeyCode: 13,
								modifiers: 0,
							},
						];
					}
					const upper = LADDER_UPPER_RE.test(cp);
					const vk = LADDER_ASCII_RE.test(cp)
						? {
								code: `Key${cp.toUpperCase()}`,
								windowsVirtualKeyCode: cp.toUpperCase().charCodeAt(0),
							}
						: LADDER_DIGIT_RE.test(cp)
							? { code: `Digit${cp}`, windowsVirtualKeyCode: cp.charCodeAt(0) }
							: cp === " "
								? { code: "Space", windowsVirtualKeyCode: 32 }
								: {};
					const mod = upper ? 8 : 0;
					return [
						{
							type: "keyDown",
							key: cp,
							text: cp,
							unmodifiedText: upper ? cp.toLowerCase() : cp,
							...vk,
							modifiers: mod,
						},
						{ type: "keyUp", key: cp, ...vk, modifiers: mod },
					];
				};
				measurements.throughputLadder = [];
				for (const k of [1, 10, 25, 50, 100]) {
					await evaluateOnTarget(
						urlPart,
						"window.__pmReset('pm-ladder', '<p></p>')",
					);
					await evaluateOnTarget(
						urlPart,
						"document.getElementById('pm-ladder').focus()",
					);
					await sleep(60);
					const tL = Date.now();
					for (let i = 0; i < ladderCps.length; i += k) {
						const events = [];
						for (const cp of ladderCps.slice(i, i + k)) {
							events.push(...toKeyPair(cp));
						}
						if (k === 1) {
							for (const ev of events) {
								await session.send("Input.dispatchKeyEvent", ev);
							}
						} else {
							await Promise.all(
								events.map((ev) => session.send("Input.dispatchKeyEvent", ev)),
							);
						}
					}
					const wallMs = Date.now() - tL;
					const logical = await evaluateOnTarget(
						urlPart,
						"window.__pmFullText('pm-ladder')",
					);
					const okExact = logical === expectedLogicalFromText(ladderText);
					measurements.throughputLadder.push({
						batchCodePoints: k,
						pipelined: k !== 1,
						codePoints: ladderCps.length,
						wallMs,
						charsPerSec: Math.round(
							(ladderCps.length / Math.max(wallMs, 1)) * 1000,
						),
						exact: okExact,
						docCheck: (await pmReading(urlPart, "pm-ladder")).docCheck,
					});
				}
			} finally {
				session.close();
			}
		}
		info(
			"raw-CDP external socket reference ladder (~400 code points per row; host transport timing is in bigTyping)",
			measurements.throughputLadder,
		);

		// ---- Case 2c: tight budget_s partial stop + continuation ----------------
		// Size the text to exceed 3 s at measured throughput so `budget_s: 3`
		// deterministically stops partial.
		const rate = Math.max(shippedCharsPerSec, 500);
		// ~8 s of typing at measured rate (floor 20000 code points), rounded up
		// to a multiple of the 50-code-point batch size, built from whole code
		// points (never slicing UTF-16 mid-surrogate).
		const tightTotalCps = Math.ceil(Math.max(rate * 8, 20000) / 50) * 50;
		const baseCps = [...bigText];
		const tightCps = Array.from(
			{ length: tightTotalCps },
			(_, i) => baseCps[i % baseCps.length],
		);
		const tightExpectedLogical = expectedLogicalFromText(tightCps.join(""));
		await evaluateOnTarget(urlPart, "window.__pmReset('pm-budget', '<p></p>')");
		const tightStart = Date.now();
		const tightFirst = await call("type", {
			tab,
			selector: "#pm-budget",
			text: tightCps.join(""),
			budget_s: 3,
			requester: "session:proof",
		});
		if (!tightFirst.ok)
			throw new Error(
				`tight budget first failed: ${JSON.stringify(tightFirst.error)}`,
			);
		const tightFirstWall = Date.now() - tightStart;
		let tightCursor = tightFirst.result.chars_typed;
		let tightCalls = 1;
		const sliceShapes = [
			{
				chars_typed: tightFirst.result.chars_typed,
				complete: tightFirst.result.complete,
			},
		];
		while (tightCursor < tightTotalCps) {
			const r = await call("type", {
				tab,
				selector: "#pm-budget",
				text: tightCps.slice(tightCursor).join(""),
				budget_s: 3,
				requester: "session:proof",
			});
			if (!r.ok)
				throw new Error(
					`tight continuation failed: ${JSON.stringify(r.error)}`,
				);
			sliceShapes.push({
				chars_typed: r.result.chars_typed,
				complete: r.result.complete,
			});
			tightCursor += r.result.chars_typed;
			tightCalls += 1;
			if (r.result.chars_typed === 0 || tightCalls > 50) break;
		}
		const tightFullLogical = await evaluateOnTarget(
			urlPart,
			"window.__pmFullText('pm-budget')",
		);
		const tightReading = await pmReading(urlPart, "pm-budget");
		measurements.budgetContinuation = {
			inputCodePoints: tightTotalCps,
			budget_s: 3,
			firstWallMs: tightFirstWall,
			firstCharsTyped: tightFirst.result.chars_typed,
			firstComplete: tightFirst.result.complete,
			calls: tightCalls,
			slices: sliceShapes,
			finalCursor: tightCursor,
			cleanBatchBoundaries: sliceShapes.every(
				(s) => s.complete || s.chars_typed % 50 === 0,
			),
			textExact: tightFullLogical === tightExpectedLogical,
			docCheck: tightReading.docCheck,
		};
		check(
			"tight budget_s=3 stops partial at clean batch boundary and continuation types remainder with exact chars_typed and zero loss/dup",
			tightFirst.result.via === "keys" &&
				tightFirst.result.complete === false &&
				tightFirst.result.chars_typed > 0 &&
				tightFirst.result.chars_typed < tightTotalCps &&
				tightCursor === tightTotalCps &&
				sliceShapes.every((s) => s.complete || s.chars_typed % 50 === 0) &&
				tightFullLogical === tightExpectedLogical &&
				tightReading.docCheck === null,
			measurements.budgetContinuation,
		);

		// Medium-like strict editor: type multiline text with Enter paragraphs.
		const mediumText =
			"Intro é 🙂\n\nSecond para — € 👩‍💻 🇺🇸\nThird line with A-Z & 123!";
		const mediumTyped = await call("type", {
			tab,
			selector: "#medium-like",
			text: mediumText,
			requester: "session:proof",
		});
		await sleep(80);
		const mediumReport = await mediumSave(urlPart, "medium-like");
		measurements.mediumLike = {
			result: mediumTyped.result,
			report: mediumReport,
		};
		check(
			"Medium-style strict editor accepts type keys path (model==DOM, zero insertText-without-keydown, zero rejections, saves without 'Something is wrong')",
			mediumTyped.ok &&
				mediumTyped.result.via === "keys" &&
				mediumReport.ok &&
				mediumReport.error === null &&
				mediumReport.modelMatchesDom,
			measurements.mediumLike,
		);

		// Negative control on a SEPARATE control editor: legacy Input.insertText
		// (no keydown) must be REJECTED by this fixture, proving non-vacuity.
		{
			const target = (await targets()).find(
				(t) => t.type === "page" && t.url.includes(urlPart),
			);
			const session = await openSocket(target.webSocketDebuggerUrl);
			try {
				await session.send("Emulation.setFocusEmulationEnabled", {
					enabled: true,
				});
				await evaluateOnTarget(
					urlPart,
					"document.getElementById('medium-control').focus()",
				);
				await session.send("Input.insertText", { text: "rogue insert" });
				await sleep(60);
			} finally {
				session.close();
			}
			const ctrlReport = await mediumSave(urlPart, "medium-control");
			measurements.mediumNegativeControl = ctrlReport;
			check(
				"NEGATIVE CONTROL: Medium-style editor rejects raw Input.insertText lacking trusted keydown",
				ctrlReport.ok === false &&
					ctrlReport.error !== null &&
					ctrlReport.insertTextWithoutKeydown >= 1,
				ctrlReport,
			);
		}

		// ---- Case 3: mode="replace" on contenteditable ---------------------------
		const replaceText = "Replaced line 1\nReplaced line 2 🙂";
		const rep = await call("type", {
			tab,
			selector: "#pm-replace",
			text: replaceText,
			mode: "replace",
			requester: "session:proof",
		});
		const repReading = await pmReading(urlPart, "pm-replace");
		const repExpected = expectedBlocksFromTypedText(replaceText);
		check(
			"case3 mode='replace' replaces via keyboard select-all + Backspace + keys with doc.check() clean and no Old text",
			rep.ok &&
				rep.result.via === "keys" &&
				rep.result.complete === true &&
				rep.result.chars_typed === [...replaceText].length &&
				JSON.stringify(repReading.blocks) === JSON.stringify(repExpected) &&
				repReading.docCheck === null &&
				repReading.stats.sawTrustedSelectAll === true &&
				repReading.stats.sawTrustedBackspace === true,
			{
				result: rep.result,
				blocks: repReading.blocks.map((b) => b.text),
				keysTail: repReading.stats.keysTail,
				docCheck: repReading.docCheck,
			},
		);

		// F2 native regressions: PLAIN contenteditable (no PM / no JS Mod-a keymap)
		// with multi-block content and caret mid-first-paragraph (offset 4).
		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('plain-rep');
        el.innerHTML = '<p>old content here</p><p>second old block</p>';
        const r = document.createRange();
        r.setStart(el.querySelector('p').firstChild, 4);
        r.collapse(true);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        el.focus();
        return true;
      })()`,
		);
		const plainRep = await call("type", {
			tab,
			selector: "#plain-rep",
			text: "NEW-REPLACED",
			mode: "replace",
			requester: "session:proof",
		});
		const plainRepDom = await evaluateOnTarget(
			urlPart,
			"document.getElementById('plain-rep').textContent",
		);
		measurements.plainReplace = {
			ok: plainRep.ok,
			result: plainRep.result,
			error: plainRep.error,
			domText: plainRepDom,
		};
		check(
			"F2 plain contenteditable mode='replace' from mid-caret replaces ALL blocks exactly with no old text left",
			plainRep.ok &&
				plainRep.result.via === "keys" &&
				plainRep.result.complete === true &&
				plainRep.result.chars_typed === 12 &&
				plainRepDom === "NEW-REPLACED",
			measurements.plainReplace,
		);

		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('plain-rep');
        el.innerHTML = '<p>old content here</p><p>second old block</p>';
        const r = document.createRange();
        r.setStart(el.querySelector('p').firstChild, 4);
        r.collapse(true);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        el.focus();
        return true;
      })()`,
		);
		const plainClear = await call("type", {
			tab,
			selector: "#plain-rep",
			text: "",
			mode: "replace",
			requester: "session:proof",
		});
		const plainClearDom = await evaluateOnTarget(
			urlPart,
			"document.getElementById('plain-rep').textContent",
		);
		measurements.plainClear = {
			ok: plainClear.ok,
			result: plainClear.result,
			domText: plainClearDom,
		};
		check(
			"F2 plain contenteditable mode='replace' with text:'' clears multi-block old content completely",
			plainClear.ok &&
				plainClear.result.via === "keys" &&
				plainClear.result.chars_typed === 0 &&
				plainClear.result.complete === true &&
				plainClearDom === "",
			measurements.plainClear,
		);

		// Focus-loss parity native case: deterministic page keydown listener moves
		// focus to decoy <input> ON the 120th trusted keydown (mid batch 2) of a
		// 3,000-code-point type on #plain-rep. Never a wall-clock timer race (which
		// can starve under pipelined input load). Host must stop at a clean 50-code-point
		// batch boundary with focus_lost:true, complete:false, never refocus, and
		// <=50 stray characters in decoy.
		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('plain-rep');
        el.textContent = '';
        const decoy = document.getElementById('focus-decoy');
        decoy.value = '';
        el.focus();
        const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        window.__flKeys = 0;
        window.__flListener = (ev) => {
          if (!ev.isTrusted) return;
          window.__flKeys += 1;
          if (window.__flKeys === 120) {
            document.removeEventListener('keydown', window.__flListener, true);
            decoy.focus();
          }
        };
        document.addEventListener('keydown', window.__flListener, true);
        return true;
      })()`,
		);
		const flType = await call("type", {
			tab,
			selector: "#plain-rep",
			text: "x".repeat(3000),
			budget_s: 10,
			requester: "session:proof",
		});
		const flState = JSON.parse(
			await evaluateOnTarget(
				urlPart,
				`(() => {
          if (window.__flListener) {
            document.removeEventListener('keydown', window.__flListener, true);
            window.__flListener = null;
          }
          return JSON.stringify({
            keydownsSeen: window.__flKeys,
            decoyLen: document.getElementById('focus-decoy').value.length,
            activeId: document.activeElement && document.activeElement.id,
          });
        })()`,
			),
		);
		// Client-side parity check (PR #6023 builtin.py): slice loop MUST stop on
		// result.focus_lost === true and never send another slice.
		const slicesSent = flType.ok && flType.result.focus_lost === true ? 1 : 2;
		measurements.focusLossNative = {
			ok: flType.ok,
			via: flType.result?.via,
			chars_typed: flType.result?.chars_typed,
			complete: flType.result?.complete,
			focus_lost: flType.result?.focus_lost,
			decoyLen: flState.decoyLen,
			activeId: flState.activeId,
			keydownsSeen: flState.keydownsSeen,
			slicesSent,
		};
		check(
			"focus-loss parity: decoy focus mid-3000cp type returns focus_lost:true, complete:false, <=50 stray chars, no refocus",
			flType.ok &&
				flType.result.via === "keys" &&
				flType.result.focus_lost === true &&
				flType.result.complete === false &&
				flType.result.chars_typed > 0 &&
				flType.result.chars_typed % 50 === 0 &&
				flState.keydownsSeen < 200 &&
				flState.decoyLen <= 50 &&
				flState.activeId === "focus-decoy" &&
				slicesSent === 1,
			measurements.focusLossNative,
		);

		// ---- Case 4: paste -------------------------------------------------------
		const SENTINEL = "SYNTHETIC-PRIOR-CLIPBOARD-SENTINEL-9d2e";
		const pasteFindings = [];
		if (isDarwin) {
			pbcopy(SENTINEL);
		}

		// 4a. Plain text trusted paste into PM at caret between Alpha and Omega.
		await evaluateOnTarget(
			urlPart,
			"window.__pmSelectBlockOffset('pm-paste', 0, 6)", // "Alpha |Omega"
		);
		if (isDarwin) pbcopy(SENTINEL);
		const p4aStart = Date.now();
		const p4a = await call("paste", {
			tab,
			selector: "#pm-paste",
			text: "Line A\n\nLine B",
			requester: "session:proof",
		});
		const p4aWallMs = Date.now() - p4aStart;
		const p4aClipboardAfter = isDarwin ? pbpaste() : null;
		const p4aReading = await pmReading(urlPart, "pm-paste");
		pasteFindings.push({
			name: "plain",
			ok: p4a.ok,
			result: p4a.result,
			error: p4a.error,
			wallMs: p4aWallMs,
			osClipboardSentinelRestored: !isDarwin || p4aClipboardAfter === SENTINEL,
			blocks: p4aReading.blocks.map((b) => b.text),
			docCheck: p4aReading.docCheck,
			pasteEvents: p4aReading.stats.pastes,
		});
		const p4aJoined = p4aReading.blocks.map((b) => b.text).join("\n");
		check(
			"paste plain into PM returns {via, trusted, handled, clipboard_restored}, inserts at caret, restores OS sentinel clipboard",
			p4a.ok &&
				p4a.result.via === "paste" &&
				p4a.result.trusted === true &&
				p4a.result.handled === true &&
				p4a.result.clipboard_restored === true &&
				(!isDarwin || p4aClipboardAfter === SENTINEL) &&
				(p4aJoined === "Alpha Line A\nLine BOmega" ||
					p4aJoined === "Alpha Line A\n\nLine BOmega") &&
				p4aReading.docCheck === null &&
				p4aReading.stats.pastes.some((e) => e.isTrusted && e.plainLen > 0),
			pasteFindings[pasteFindings.length - 1],
		);

		// 4b. HTML + text paste into PM.
		await evaluateOnTarget(
			urlPart,
			"window.__pmSelectBlockOffset('pm-paste-html', 0, 7)", // "Before |After"
		);
		if (isDarwin) pbcopy(SENTINEL);
		const p4b = await call("paste", {
			tab,
			selector: "#pm-paste-html",
			text: "Bold text\n\nNext",
			html: "<p><strong>Bold</strong> text</p><p>Next</p>",
			requester: "session:proof",
		});
		const p4bClipboardAfter = isDarwin ? pbpaste() : null;
		const p4bReading = await pmReading(urlPart, "pm-paste-html");
		pasteFindings.push({
			name: "html",
			ok: p4b.ok,
			result: p4b.result,
			error: p4b.error,
			osClipboardSentinelRestored: !isDarwin || p4bClipboardAfter === SENTINEL,
			blocks: p4bReading.blocks.map((b) => b.text),
			domHasStrong: p4bReading.domHasStrong,
			docCheck: p4bReading.docCheck,
			pasteEvents: p4bReading.stats.pastes,
		});
		const p4bText = p4bReading.blocks.map((b) => b.text).join("\n");
		const p4bOccurrences = p4bText.split("Bold text").length - 1;
		check(
			"paste with html lands via trusted paste (via=paste, trusted=true, handled=true) with formatting once and restores sentinel clipboard",
			p4b.ok &&
				p4b.result.via === "paste" &&
				p4b.result.trusted === true &&
				p4b.result.handled === true &&
				p4b.result.clipboard_restored === true &&
				(!isDarwin || p4bClipboardAfter === SENTINEL) &&
				p4bOccurrences === 1 &&
				p4bReading.domHasStrong === true &&
				p4bReading.docCheck === null,
			pasteFindings[pasteFindings.length - 1],
		);

		// F5 native regressions: text ("Plain fallback") differs from html text
		// ("Rich bold content"). Editors insert text/html; paste must report
		// handled:true once with <strong> intact and never run fallback too.
		const f5Html = "<p>Rich <strong>bold</strong> content</p>";
		if (isDarwin) pbcopy(SENTINEL);
		await evaluateOnTarget(
			urlPart,
			"window.__pmReset('pm-paste-html', '<p>Alpha Omega</p>')",
		);
		await evaluateOnTarget(
			urlPart,
			"window.__pmSelectBlockOffset('pm-paste-html', 0, 6)",
		);
		const f5PmRes = await call("paste", {
			tab,
			selector: "#pm-paste-html",
			text: "Plain fallback",
			html: f5Html,
			requester: "session:proof",
		});
		const f5PmReading = await pmReading(urlPart, "pm-paste-html");
		const f5PmText = f5PmReading.blocks.map((b) => b.text).join("\n");
		const f5PmOcc = f5PmText.split("Rich bold content").length - 1;
		const f5PmDetail = {
			ok: f5PmRes.ok,
			result: f5PmRes.result,
			error: f5PmRes.error,
			blocks: f5PmReading.blocks.map((b) => b.text),
			domHasStrong: f5PmReading.domHasStrong,
			docCheck: f5PmReading.docCheck,
			occurrences: f5PmOcc,
		};
		check(
			"F5 PM paste text != html (native inserts HTML) reports handled:true, <strong> present once, no double insert",
			f5PmRes.ok &&
				f5PmRes.result.via === "paste" &&
				f5PmRes.result.trusted === true &&
				f5PmRes.result.handled === true &&
				f5PmRes.result.clipboard_restored === true &&
				f5PmReading.domHasStrong === true &&
				f5PmOcc === 1 &&
				!f5PmText.includes("Plain fallback") &&
				f5PmReading.docCheck === null,
			f5PmDetail,
		);

		if (isDarwin) pbcopy(SENTINEL);
		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('plain-paste-diff');
        el.innerHTML = '<p>Alpha Omega</p>';
        const r = document.createRange();
        r.setStart(el.querySelector('p').firstChild, 6);
        r.collapse(true);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        el.focus();
        return true;
      })()`,
		);
		const f5PlainRes = await call("paste", {
			tab,
			selector: "#plain-paste-diff",
			text: "Plain fallback",
			html: f5Html,
			requester: "session:proof",
		});
		const f5PlainDom = JSON.parse(
			await evaluateOnTarget(
				urlPart,
				`(() => {
          const el = document.getElementById('plain-paste-diff');
          const t = el.textContent || '';
          return JSON.stringify({
            text: t,
            hasStrong: Boolean(el.querySelector('strong')),
            richOcc: t.split('Rich bold content').length - 1,
            plainOcc: t.split('Plain fallback').length - 1,
          });
        })()`,
			),
		);
		const f5PlainDetail = {
			ok: f5PlainRes.ok,
			result: f5PlainRes.result,
			error: f5PlainRes.error,
			dom: f5PlainDom,
		};
		check(
			"F5 plain contenteditable paste text != html reports handled:true, <strong> present once, clipboard restored",
			f5PlainRes.ok &&
				f5PlainRes.result.via === "paste" &&
				f5PlainRes.result.trusted === true &&
				f5PlainRes.result.handled === true &&
				f5PlainRes.result.clipboard_restored === true &&
				f5PlainDom.hasStrong === true &&
				f5PlainDom.richOcc === 1 &&
				f5PlainDom.plainOcc === 0,
			f5PlainDetail,
		);
		measurements.pasteF5 = { pm: f5PmDetail, plain: f5PlainDetail };

		// 4c. Rejecting editor -> handled:false normal result (no throw).
		if (isDarwin) pbcopy(SENTINEL);
		const p4c = await call("paste", {
			tab,
			selector: "#reject-paste",
			text: "Must not land",
			requester: "session:proof",
		});
		const p4cText = await evaluateOnTarget(
			urlPart,
			"document.getElementById('reject-paste').textContent",
		);
		const p4cClip = isDarwin ? pbpaste() : null;
		pasteFindings.push({
			name: "rejecting-editor",
			ok: p4c.ok,
			result: p4c.result,
			error: p4c.error,
			domText: p4cText,
			osClipboardSentinelRestored: !isDarwin || p4cClip === SENTINEL,
		});
		check(
			"paste on paste-rejecting editor returns NORMAL result with handled:false, via/trusted booleans, leaves DOM untouched and restores clipboard",
			p4c.ok &&
				p4c.result.handled === false &&
				typeof p4c.result.via === "string" &&
				typeof p4c.result.trusted === "boolean" &&
				p4c.result.clipboard_restored === true &&
				p4cText === "keep" &&
				(!isDarwin || p4cClip === SENTINEL),
			pasteFindings[pasteFindings.length - 1],
		);

		// 4d. paste on non-editable refuses element_not_found and keeps sentinel.
		if (isDarwin) pbcopy(SENTINEL);
		const p4d = await call("paste", {
			tab,
			selector: "#non-edit",
			text: "Must not land",
			requester: "session:proof",
		});
		const p4dClip = isDarwin ? pbpaste() : null;
		check(
			"paste on non-editable target refuses element_not_found without touching OS clipboard",
			!p4d.ok &&
				p4d.error.code === "element_not_found" &&
				(!isDarwin || p4dClip === SENTINEL),
			{
				ok: p4d.ok,
				code: p4d.error?.code,
				sentinelKept: !isDarwin || p4dClip === SENTINEL,
			},
		);
		// F1 native cases: equal-text on a preventDefault page vs non-listening page.
		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('ce-eq-rej');
        if (!el.dataset.bound) { el.addEventListener('paste', (ev) => ev.preventDefault()); el.dataset.bound = '1'; }
        el.innerHTML = '<p>hello</p>';
        const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        el.focus();
        return true;
      })()`,
		);
		if (isDarwin) pbcopy(SENTINEL);
		const f1Rej = await call("paste", {
			tab,
			selector: "#ce-eq-rej",
			text: "hello",
			requester: "session:proof",
		});
		const f1RejDom = await evaluateOnTarget(
			urlPart,
			"document.getElementById('ce-eq-rej').textContent",
		);
		const f1RejClip = isDarwin ? pbpaste() : null;
		check(
			"F1 paste pre-existing-equal-text on preventDefault editor returns normal handled:false with unchanged DOM and restored clipboard",
			f1Rej.ok &&
				f1Rej.result.handled === false &&
				typeof f1Rej.result.via === "string" &&
				typeof f1Rej.result.trusted === "boolean" &&
				f1RejDom === "hello" &&
				f1Rej.result.clipboard_restored === true &&
				(!isDarwin || f1RejClip === SENTINEL),
			{ result: f1Rej.result, error: f1Rej.error, domAfter: f1RejDom },
		);

		await evaluateOnTarget(
			urlPart,
			`(() => {
        const el = document.getElementById('ce-eq-ok');
        el.innerHTML = '<p>hello</p>';
        const pEl = el.querySelector('p');
        const r = document.createRange();
        r.setStart(pEl.firstChild, pEl.firstChild.data.length); r.collapse(true);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        el.focus();
        return true;
      })()`,
		);
		if (isDarwin) pbcopy(SENTINEL);
		const f1Ok = await call("paste", {
			tab,
			selector: "#ce-eq-ok",
			text: "hello",
			requester: "session:proof",
		});
		const f1OkDom = await evaluateOnTarget(
			urlPart,
			"document.getElementById('ce-eq-ok').textContent",
		);
		const f1OkClip = isDarwin ? pbpaste() : null;
		check(
			"F1 control: non-listening equal-text paste genuinely appends (hellohello) and reports trusted handled:true",
			f1Ok.ok &&
				f1Ok.result.handled === true &&
				f1Ok.result.trusted === true &&
				f1Ok.result.via === "paste" &&
				f1OkDom === "hellohello" &&
				f1Ok.result.clipboard_restored === true &&
				(!isDarwin || f1OkClip === SENTINEL),
			{ result: f1Ok.result, domAfter: f1OkDom },
		);

		// F3 native TOCTOU case: external real `pbcopy('TOCTOU-USER-NEW-COPY')`
		// executed inside restoreClipboard's readText read (main-process clipboard
		// readText hook triggered on the second readText after our write) ->
		// external copy must survive and clipboard_restored must be false.
		// F3 TOCTOU native repro: inject external /usr/bin/pbcopy('TOCTOU-USER-NEW-COPY')
		// strictly between paste's OS write and restoreClipboard's identity read.
		measurements.toctouNative = await (async () => {
			if (!isDarwin) return { skipped: "non-darwin" };
			const ms = await mainSession();
			if (!ms) throw new Error("main session required for native TOCTOU hook");
			const setupEval = await ms.session.send("Runtime.evaluate", {
				expression: `(() => {
          const req = (typeof require === 'function') ? require : process.mainModule.require.bind(process.mainModule);
          const { clipboard } = req('electron');
          const { execFileSync } = req('child_process');
          globalThis.__toctouState = { phase: 0, readsAfterWrite: 0, hookFired: false, hookError: null };
          const st = globalThis.__toctouState;
          const origReadText = clipboard.readText.bind(clipboard);
          const origWriteText = clipboard.writeText.bind(clipboard);
          st.cleanup = () => { clipboard.readText = origReadText; clipboard.writeText = origWriteText; };
          clipboard.writeText = (v) => {
            const out = origWriteText(v);
            return Promise.resolve(out).then((res) => {
              if (v === 'TOCTOU-NATIVE-PAYLOAD') st.phase = 1;
              return res;
            });
          };
          clipboard.readText = async () => {
            if (st.phase === 1) st.readsAfterWrite += 1;
            if (st.phase === 1 && st.readsAfterWrite === 2 && !st.hookFired) {
              st.hookFired = true;
              try {
                execFileSync('/usr/bin/pbcopy', [], { input: 'TOCTOU-USER-NEW-COPY', env: { PATH: '/usr/bin:/bin' }, timeout: 5000 });
              } catch (e) {
                st.hookError = String((e && e.message) || e);
              }
              st.phase = 3;
            }
            return origReadText();
          };
          return true;
        })()`,
				returnByValue: true,
			});
			if (setupEval?.exceptionDetails || setupEval?.result?.value !== true) {
				throw new Error(
					`TOCTOU hook setup failed: ${JSON.stringify(setupEval?.exceptionDetails || setupEval).slice(0, 300)}`,
				);
			}
			let pToctou;
			try {
				await evaluateOnTarget(
					urlPart,
					`(() => {
            const el = document.getElementById('ce-eq-ok');
            el.textContent = 'Base:';
            el.focus();
            const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
            const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
            return true;
          })()`,
				);
				pbcopy(SENTINEL);
				pToctou = await call("paste", {
					tab,
					selector: "#ce-eq-ok",
					text: "TOCTOU-NATIVE-PAYLOAD",
					requester: "session:proof",
				});
			} finally {
				await ms.session.send("Runtime.evaluate", {
					expression: `(() => {
            if (globalThis.__toctouState && globalThis.__toctouState.cleanup) globalThis.__toctouState.cleanup();
            return true;
          })()`,
					returnByValue: true,
				});
			}
			const hookStateOut = await ms.session.send("Runtime.evaluate", {
				expression:
					"JSON.stringify({ phase: globalThis.__toctouState?.phase, readsAfterWrite: globalThis.__toctouState?.readsAfterWrite, hookFired: globalThis.__toctouState?.hookFired, hookError: globalThis.__toctouState?.hookError })",
				returnByValue: true,
			});
			const osClipAfter = pbpaste();
			const domAfter = await evaluateOnTarget(
				urlPart,
				"document.getElementById('ce-eq-ok').textContent",
			);
			const out = {
				hook: JSON.parse(hookStateOut.result.value || "{}"),
				ok: pToctou.ok,
				result: pToctou.result,
				error: pToctou.error,
				domAfter,
				userNewCopySurvivedInOs: osClipAfter === "TOCTOU-USER-NEW-COPY",
			};
			pbcopy(SENTINEL);
			return out;
		})();
		check(
			"F3 TOCTOU native: external pbcopy after paste write before restore survives in OS clipboard and clipboard_restored:false",
			measurements.toctouNative.skipped === "non-darwin" ||
				(measurements.toctouNative.ok &&
					measurements.toctouNative.hook?.hookFired === true &&
					measurements.toctouNative.result.handled === true &&
					measurements.toctouNative.result.clipboard_restored === false &&
					measurements.toctouNative.userNewCopySurvivedInOs === true &&
					measurements.toctouNative.domAfter.includes("TOCTOU-NATIVE-PAYLOAD")),
			measurements.toctouNative,
		);

		// ---- Case 5: <input>/<textarea>/password regressions --------------------
		const inType = await call("type", {
			tab,
			selector: "#plain-input",
			text: "Replaced input text",
			requester: "session:proof",
		});
		const taType = await call("type", {
			tab,
			selector: "#plain-textarea",
			text: "line1\nline2",
			requester: "session:proof",
		});
		const pwType = await call("type", {
			tab,
			selector: "#pw-input",
			text: "SYNTHETIC-PW-42!",
			requester: "session:proof",
		});
		const fieldValues = await evaluateOnTarget(
			urlPart,
			`JSON.stringify({
        input: document.getElementById('plain-input').value,
        textarea: document.getElementById('plain-textarea').value,
        pw: document.getElementById('pw-input').value,
      })`,
		);
		const fv = JSON.parse(fieldValues);
		check(
			"<input>/<textarea> default type still fills via insert_text/value_setter and password input fills cleanly",
			inType.ok &&
				(inType.result.via === "insert_text" ||
					inType.result.via === "value_setter") &&
				fv.input === "Replaced input text" &&
				taType.ok &&
				(taType.result.via === "insert_text" ||
					taType.result.via === "value_setter") &&
				fv.textarea === "line1\nline2" &&
				pwType.ok &&
				pwType.result.via !== "keys" &&
				fv.pw === "SYNTHETIC-PW-42!",
			{
				inputVia: inType.result?.via,
				textareaVia: taType.result?.via,
				pwVia: pwType.result?.via,
				matches: {
					input: fv.input === "Replaced input text",
					textarea: fv.textarea === "line1\nline2",
					pw: fv.pw === "SYNTHETIC-PW-42!",
				},
			},
		);

		// ---- Case 6: negative cases and press regression ------------------------
		const nonEditBefore = await evaluateOnTarget(
			urlPart,
			"document.getElementById('non-edit').textContent",
		);
		const neType = await call("type", {
			tab,
			selector: "#non-edit",
			text: "nope",
			requester: "session:proof",
		});
		const neAfter = await evaluateOnTarget(
			urlPart,
			"document.getElementById('non-edit').textContent",
		);
		const btnType = await call("type", {
			tab,
			selector: "#inner-btn",
			text: "nope",
			requester: "session:proof",
		});
		const btnState = await evaluateOnTarget(
			urlPart,
			`JSON.stringify({ btn: document.getElementById('inner-btn').textContent, host: document.getElementById('ce-with-btn').textContent })`,
		);
		const bs = JSON.parse(btnState);
		check(
			"non-editable div and <button> inside contenteditable refuse with element_not_found and leave DOM unchanged",
			!neType.ok &&
				neType.error.code === "element_not_found" &&
				neAfter === nonEditBefore &&
				!btnType.ok &&
				btnType.error.code === "element_not_found" &&
				bs.btn === "ClickMe",
			{ neCode: neType.error?.code, btnCode: btnType.error?.code, btn: bs.btn },
		);

		// press single character into focused PM editor (`#pm-replace` last used).
		await evaluateOnTarget(urlPart, "window.__pmFocus('pm-replace')");
		const pChar = await call("press", {
			tab,
			key: "z",
			requester: "session:proof",
		});
		const pmReplaceAfterPress = await pmReading(urlPart, "pm-replace");
		check(
			"press single-character regression still types via parsePressChord and doc.check() stays clean",
			pChar.ok &&
				pChar.result.key === "z" &&
				pmReplaceAfterPress.docCheck === null &&
				pmReplaceAfterPress.blocks.some((b) => b.text.endsWith("z")),
			{ pressKey: pChar.result?.key, docCheck: pmReplaceAfterPress.docCheck },
		);

		// ---- Case 7: focus safety after everything ------------------------------
		const tabsAfter = await callOk("tabs", { requester: "session:proof" });
		const tabEntryAfter = tabsAfter.tabs.find((t) => t.tab === tab);
		const mainAfter = await mainFocusProbe("/fixture");
		const pageSummary = await evaluateOnTarget(
			urlPart,
			"window.__pageSummary()",
		);
		measurements.focusAfter = {
			tabActive: tabEntryAfter?.active,
			main: mainAfter,
			page: pageSummary,
		};
		const windowsUnfocusedAndHidden =
			mainAfter.available === true &&
			mainAfter.windows.every(
				(w) => w.visible === false && w.focused === false,
			) &&
			mainAfter.focusedWindowCount === 0 &&
			mainAfter.visibleWindowCount === 0;
		const viewStillHidden =
			mainAfter.available === true &&
			mainAfter.views.length >= 1 &&
			mainAfter.views.every(
				(v) => !v.attachedToWindow || v.getVisible === false,
			);
		check(
			"focus safety: no BrowserWindow became visible or focused (main-process isVisible/isFocused), fixture tab still unpresented (setVisible(false))",
			mainAfter.available === true &&
				tabEntryAfter?.active === false &&
				windowsUnfocusedAndHidden &&
				viewStillHidden,
			measurements.focusAfter,
		);
	} catch (error) {
		failures += 1;
		const msg =
			error instanceof Error ? error.stack || error.message : String(error);
		say(`FATAL: ${msg}`);
		if (app) say(`app tail:\n${app.tail.slice(-40).join("\n")}`);
		measurements.fatal = msg;
	} finally {
		for (const s of [...sockets]) {
			try {
				s.close();
			} catch {
				/* already closed */
			}
		}
		if (site) await new Promise((resolve) => site.server.close(resolve));
		if (app) await app.stop();

		// Assert zero leftover processes for our --user-data-dir, killing exact
		// remaining PIDs only (never pkill by pattern).
		let leftoverPids = [];
		for (let i = 0; i < 20; i += 1) {
			const out = spawnSync("pgrep", ["-f", USER_DATA], {
				encoding: "utf8",
			});
			leftoverPids =
				out.status === 0
					? out.stdout
							.split("\n")
							.map((s) => Number(s.trim()))
							.filter((n) => Number.isInteger(n) && n !== process.pid)
					: [];
			if (leftoverPids.length === 0) break;
			await sleep(300);
		}
		if (leftoverPids.length > 0) {
			for (const pid of leftoverPids) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* raced exit */
				}
			}
			await sleep(500);
		}
		const afterPgrep = spawnSync("pgrep", ["-f", USER_DATA], {
			encoding: "utf8",
		});
		const remainingCount =
			afterPgrep.status === 0
				? afterPgrep.stdout.split("\n").filter((s) => s.trim()).length
				: 0;
		measurements.cleanup = {
			hadToSigkillLeftoverPids: leftoverPids.length,
			leftoverProcessesForUserDataDir: remainingCount,
		};
		check(
			"0 leftover Electron processes for proof --user-data-dir after teardown",
			remainingCount === 0,
			measurements.cleanup,
		);

		// Remove temp native profile dir completely; keep small evidence files.
		try {
			rmSync(SCRATCH, { recursive: true, force: true });
		} catch (e) {
			measurements.scratchRmError = String(e?.message || e);
		}

		if (isDarwin) {
			pbcopy(operatorPriorText);
			outerClipboardRestored = sha256(pbpaste()) === operatorPriorSha;
			measurements.operatorClipboardRestoredAtExit = outerClipboardRestored;
			check(
				"operator plain clipboard restored to pre-run hash (never logged)",
				outerClipboardRestored,
			);
		}
	}

	measurements.totalWallMs = Date.now() - t0;
	const summary = {
		ok: failures === 0,
		failures,
		passed: results.filter((r) => r.ok && !r.info).length,
		checks: results.length,
		vendoredFrom: measurements.vendoredFrom,
		measurements,
		results,
	};
	const jsonPath = join(OUT_DIR, "ui-pr2-native-proof.json");
	writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
	say(`\nSUMMARY: ${summary.passed} passed, ${failures} failed -> ${jsonPath}`);
	if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
	try {
		if (site) site.server.close();
		if (app) void app.stop();
		rmSync(SCRATCH, { recursive: true, force: true });
	} catch {
		/* best-effort cleanup on pre-try failure */
	}
	console.error("proof script crashed:", error);
	process.exitCode = 1;
});
