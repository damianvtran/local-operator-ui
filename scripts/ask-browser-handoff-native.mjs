/* An opt-in case for the official hosted Mac lane. The production shell,
 * preload, WebContentsViews, IPC and OS accelerators all run. Only the local
 * Ask transport and the two local documents are fixtures. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { deflateSync } from "node:zlib";
import {
	ASK_SESSION_IDS,
	askFixture,
	startAsksAppFixture,
} from "./asks-app-fixture.mjs";
import { installedElectronBinary } from "./electron-runtime-path.mjs";
import { buildReceipt } from "./model-uncertainty-native.mjs";

// Same-lock, pre-feature UX control only; not a historical R4 reproduction.
const CONTROL = "d1ef3fab5a9582754b4caa06e32b0c9e579abfa4";
const SHA = /^[0-9a-f]{40}$/;
const BROWSER_HANDOFF_KEY = /^[0-9a-f]{64}$/;
const SESSION = ASK_SESSION_IDS[0];
const COMPOSER = '[data-tour-tag="chat-column"] textarea[aria-label="Message"]';
const ASK = "[data-lo-ask-bar]";
const OPEN = "[data-lo-ask-browser-handoff]";
const EXPAND = `${ASK} [data-lo-ask-bar-expand]`;
const NEXT = `${ASK} [data-lo-ask-bar-next]`;
const PREV = `${ASK} [data-lo-ask-bar-prev]`;
const OTHER = `${ASK} [data-ask-option-other]`;
const FIELD = `${ASK} textarea[data-ask-other]`;
const SUBMIT = `${ASK} [data-lo-ask-bar-primary]`;
const PAGE_TITLE = "Demo sign-in check";
const selected = (tab) =>
	`[data-right-canvas-tab="browser:${tab.tab}"] [role="tab"]`;
const browserTab = (tab) => `[data-tab-id="${tab.tab}"] [role="tab"]`;
// The selected tab may ellipsize its page title; its number must survive.
const marker = (selector) =>
	`${selector}[aria-selected="true"] > bdi[dir="ltr"]`;
const LONG_QUESTION =
	"Two demo tabs have the same title. Can you check whether the page marked B is ready after sign-in? Choose Other if we should pause at this step.";
const questionText = (name) =>
	name === "other-session" ? LONG_QUESTION : `Synthetic handoff ${name}`;
const CANVAS = '[data-right-canvas-body="browser"]';
const BLOCK = '[data-tour-tag="browser-media-permission-block"]';
const MEDIA = '[data-media-permission-kind="prompt"]';
const q = JSON.stringify;
const jread = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (dir, name, data) =>
	writeFileSync(join(dir, name), `${q(data, null, 2)}\n`);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function assertHostedAskHandoff(env, platform) {
	assert(
		platform === "darwin" &&
			env.CI === "true" &&
			env.GITHUB_ACTIONS === "true" &&
			env.GITHUB_REPOSITORY === "damianvtran/local-operator-ui" &&
			env.RUNNER_OS === "macOS" &&
			env.RUNNER_ENVIRONMENT === "github-hosted" &&
			env.GITHUB_WORKFLOW === "Full Test Suite" &&
			env.GITHUB_JOB === "native-proofs" &&
			env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
			env.LOCAL_OPERATOR_UI_NATIVE_SCENE === "ask-browser-handoff",
		"Ask browser handoff requires the explicitly opted-in, upstream GitHub-hosted Full Test Suite macOS lane",
	);
}

function verifyCandidate(root, env) {
	assert(
		SHA.test(env.ASK_HANDOFF_SOURCE ?? ""),
		"exact reviewed product source SHA required",
	);
	assert(
		SHA.test(env.ASK_HANDOFF_CHECKOUT ?? ""),
		"exact workflow checkout SHA required",
	);
	assert.equal(
		env.ASKS_CONTROL_OVERRIDE,
		CONTROL,
		"historical UX control pin changed",
	);
	assert.equal(git("rev-parse", "HEAD"), env.ASK_HANDOFF_CHECKOUT);
	assert.equal(
		git("rev-parse", `${env.ASK_HANDOFF_SOURCE}^{commit}`),
		env.ASK_HANDOFF_SOURCE,
	);
	assert.equal(git("rev-parse", `${CONTROL}^{commit}`), CONTROL);
	// Test/CI work may be a later checkout, but not a different product. Include
	// build inputs and resources as well as src; the receipt binds assembled bytes.
	git(
		"diff",
		"--exit-code",
		env.ASK_HANDOFF_SOURCE,
		"HEAD",
		"--",
		"src",
		"resources",
		"package.json",
		"pnpm-lock.yaml",
		"electron.vite.config.*",
		"tsconfig*.json",
		"postcss.config.*",
		"tailwind.config.*",
	);
	const receipt = jread(env.ASK_HANDOFF_BUILD_RECEIPT);
	assert.deepEqual(
		buildReceipt(root),
		receipt,
		"CI build receipt does not match the assembled checkout",
	);
	assert.equal(
		jread(join(root, "node_modules/electron/package.json")).version,
		receipt.electron,
	);
	installedElectronBinary(root, null); // Reject an ambient or missing runtime before launch.
	return receipt;
}

function compiled(root, directory = "out") {
	return Object.assign(
		{},
		...readdirSync(join(root, directory), { withFileTypes: true })
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((entry) => {
				const path = `${directory}/${entry.name}`;
				return entry.isDirectory()
					? compiled(root, path)
					: { [path]: sha256(readFileSync(join(root, path))) };
			}),
	);
}

const os = (body) =>
	execFileSync(
		"/usr/bin/osascript",
		["-e", `tell application "System Events"\n${body}\nend tell`],
		{ encoding: "utf8", timeout: 5000 },
	).trim();

/* The hosted proof can run only once, so a candidate leg must not stop at its
 * first broken claim and hide every later one behind another full hosted
 * rebuild. Each claim is a named block: a throwing block is recorded with its
 * own sanitized diagnostics, the app is put back where the NEXT block can
 * start, and the run goes on. This is reporting, not forgiveness: no assertion
 * inside a block is loosened or retried, and `finish` throws ONE error naming
 * every failed block, so the leg's verdict stays FAIL. The control leg never
 * uses it: its first failure still ends the leg.
 *
 * THE BEST-EFFORT STEPS ARE BOUNDED TOO. Diagnostics and recovery talk to a
 * renderer that may be hung: a minimized window never paints, so a screenshot
 * or a requestAnimationFrame wait can stall. The workflow job has a 55 minute
 * cap and uploads its evidence only when the step ends, so one stall would cost
 * the one hosted run its artifacts. Each step therefore has a deadline (the
 * abandoned work keeps running, its late failure is swallowed, and recovery is
 * told to start no further steps), and once `legMs` is spent the remaining
 * blocks are recorded as skipped FAILURES rather than run. `log` prints one
 * heartbeat per block so the Actions log shows progress even if the artifacts
 * are lost. The three limits are injectable so a unit test can use milliseconds
 * (the defaults are the operator's chosen budget, not a measured distribution). */
const DEFAULT_CAPTURE_DEADLINE_MS = 45_000;

export function createBlockRunner({
	capture,
	recover,
	record,
	log = () => {},
	deadlines = {},
	now = Date.now,
}) {
	const {
		captureMs = DEFAULT_CAPTURE_DEADLINE_MS,
		recoverMs = 90_000,
		legMs = 30 * 60_000,
	} = deadlines;
	const startedAt = now();
	const failures = [];
	let total = 0;
	// A progress line must never be able to fail the proof it reports on.
	const say = (line) => {
		try {
			log(`[ask-handoff] ${line}`);
		} catch {
			/* a broken log sink loses a heartbeat, not the proof */
		}
	};
	const block = async (name, run, options = {}) => {
		total++;
		if (now() - startedAt > legMs) {
			failures.push({
				block: name,
				skipped: true,
				message: `skipped: leg time budget of ${legMs} ms exhausted before this block`,
				stack: "",
				afterFailure: failures.length > 0,
			});
			say(`block ${name} skipped: leg time budget of ${legMs} ms exhausted`);
			record("block-failures", failures);
			return;
		}
		say(`block ${name} start`);
		const began = now();
		try {
			await run();
			say(`block ${name} ok ${now() - began}ms`);
		} catch (error) {
			const entry = {
				block: name,
				message: String(error?.message ?? error),
				stack: String(error?.stack ?? error),
				// Later blocks may fail only because of this one.
				afterFailure: failures.length > 0,
			};
			failures.push(entry);
			say(
				`block ${name} FAILED ${now() - began}ms: ${entry.message.split("\n", 1)[0].trim().slice(0, 200)}`,
			);
			// Persist before the best-effort steps below can hang or be killed.
			record("block-failures", failures);
			// Diagnostics first, so they show the state the block failed in.
			try {
				await withDeadline(capture(name), captureMs, "diagnostic capture");
			} catch (captureError) {
				entry.diagnosticUnavailable = true;
				if (Number.isFinite(captureError?.deadlineMs)) {
					entry.diagnosticTimeout = true;
					say(`block ${name} diagnostics exceeded ${captureMs} ms`);
				}
			}
			// `progress` keeps what an abandoned recovery found so far, and tells it
			// to start no further steps, so a stalled recovery cannot keep acting on
			// the app while the NEXT block runs.
			const progress = { gaps: [], cancelled: false };
			try {
				const returned = await withDeadline(
					recover({ ...options, progress }),
					recoverMs,
					"recovery",
				);
				const gaps = Array.isArray(returned) ? returned : progress.gaps;
				if (gaps.length) entry.recoveryGap = gaps;
			} catch (recoveryError) {
				progress.cancelled = true;
				const expired = Number.isFinite(recoveryError?.deadlineMs);
				if (expired) say(`block ${name} recovery exceeded ${recoverMs} ms`);
				entry.recoveryGap = [
					...progress.gaps,
					{
						step: "recover",
						message: expired
							? `exceeded ${recoverMs} ms`
							: String(recoveryError?.message ?? recoveryError),
					},
				];
			}
			if (entry.recoveryGap) record(`recovery-gap-${name}`, entry.recoveryGap);
			record("block-failures", failures);
		}
	};
	const finish = () => {
		if (failures.length)
			throw new Error(describeBlockFailures(failures, total));
	};
	return { block, finish, failures };
}

// Bounds one best-effort step. The abandoned work keeps running, so its late
// rejection is consumed HERE: left unhandled it would end the whole leg (Node's
// default) long after the block that started it was recorded.
function withDeadline(work, ms, what) {
	const pending = Promise.resolve(work);
	pending.catch(() => {});
	let timer;
	const expired = new Promise((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					Object.assign(new Error(`${what} exceeded ${ms} ms`), {
						deadlineMs: ms,
					}),
				),
			ms,
		);
	});
	return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}

const WHITESPACE_RUN = /\s+/g;
const SKIPPED_PREFIX = /^skipped:\s*/;

// One line per failed block, so the leg's single thrown error (and with it
// `measurements.failure` and the workflow log) names every one of them.
export function describeBlockFailures(failures, total) {
	const first = (message) => {
		const lines = String(message)
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		const head = lines[0] ?? "";
		// "The expression evaluated to a falsy value:" is not a finding by itself:
		// carry the asserted expression (the next three lines) along with it.
		const text = (head.endsWith(":") ? lines.slice(0, 4).join(" ") : head)
			.replace(WHITESPACE_RUN, " ")
			.trim();
		return text.length > 240 ? `${text.slice(0, 237)}...` : text;
	};
	return [
		`${failures.length} of ${total} candidate blocks failed:`,
		...failures.map(({ block, message, afterFailure, skipped, recoveryGap }) =>
			skipped
				? `- ${block} [skipped]: ${String(message).replace(SKIPPED_PREFIX, "")}`
				: `- ${block}${afterFailure ? " [after an earlier failure]" : ""}: ${first(message)}${
						recoveryGap?.length
							? ` [recovery gap: ${recoveryGap.map((gap) => gap.step).join(", ")}]`
							: ""
					}`,
		),
	].join("\n");
}

export async function runHostedAskHandoff({ leg, entry, prepareControl }) {
	assertHostedAskHandoff(process.env, process.platform);
	if (leg === "candidate" || leg === "control") {
		const config = jread(process.env.ASK_HANDOFF_LEG_RECEIPT);
		assert.equal(config.leg, leg);
		assert.equal(config.root, process.cwd());
		assert.deepEqual(
			compiled(config.root),
			config.compiled,
			"leg's assembled bytes changed",
		);
		return runLeg(config);
	}
	assert.equal(leg, "hosted", "expected the hosted parent leg");
	const root = process.cwd();
	const output = resolve("artifacts/ask-browser-handoff-native");
	mkdirSync(output, { recursive: true });
	let scratch;
	try {
		const candidate = verifyCandidate(root, process.env);
		// A missing automation right is a failed prerequisite, not a reason to
		// downgrade to CDP keys, change runner grants, or start another GUI.
		assert.equal(
			os("get UI elements enabled"),
			"true",
			"System Events accessibility unavailable; no permission change attempted",
		);
		const runnerTemp = process.env.RUNNER_TEMP;
		assert(runnerTemp, "GitHub-owned runner temp required");
		scratch = mkdtempSync(join(runnerTemp, "ask-handoff-"));
		const controlRoot = join(scratch, "control-app");
		// Same historical archive/build helper as the assembled Ask suite. The
		// two trees must share the admitted dependencies; no new install path.
		git("diff", "--exit-code", CONTROL, "HEAD", "--", "pnpm-lock.yaml");
		const { legEnv, ...control } = await prepareControl(controlRoot, scratch);
		assert.equal(control.commit, CONTROL);
		assert.deepEqual(legEnv, {});
		const definitions = [
			{
				leg: "control",
				root: controlRoot,
				compiled: compiled(controlRoot),
				source: control,
			},
			{
				leg: "candidate",
				root,
				compiled: candidate.outputs,
				source: candidate,
			},
		];
		save(output, "provenance.json", {
			checkout: process.env.ASK_HANDOFF_CHECKOUT,
			reviewedProduct: process.env.ASK_HANDOFF_SOURCE,
			runId: process.env.GITHUB_RUN_ID,
			controlPurpose:
				"UX only: predates presentation IPC; not a historical R4 reproduction",
			r4Source:
				"Desktop #2335 review comment 7607659430 on 91348730b5 (manager briefing)",
			controlArchiveSha256: sha256(
				readFileSync(join(scratch, "control-source.tar")),
			),
			legs: Object.fromEntries(
				definitions.map(({ leg, source, compiled }) => [
					leg,
					{ source, compiled },
				]),
			),
		});
		for (const definition of definitions) {
			const path = join(scratch, `${definition.leg}.json`);
			const dir = join(output, definition.leg);
			mkdirSync(dir);
			save(scratch, `${definition.leg}.json`, { ...definition, dir, scratch });
			await runLegChild(entry, path, definition);
			const measurements = jread(join(dir, "measurements.json"));
			assert.equal(
				measurements.verdict,
				"PASS",
				`${definition.leg} did not accept`,
			);
			assert.deepEqual(measurements.cleanup, { stopped: 1, clean: true });
			for (const frame of measurements.frames) {
				for (const png of [frame.ownerRenderer, frame.nativePage].filter(
					Boolean,
				)) {
					assert.equal(sha256(readFileSync(join(dir, png.path))), png.sha256);
				}
			}
		}
		save(output, "acceptance.json", {
			verdict: "PASS",
			legs: ["control", "candidate"],
		});
	} catch (error) {
		save(output, "failure.json", {
			verdict: "FAIL",
			error: error.stack ?? String(error),
		});
		throw error;
	} finally {
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	}
}

async function runLegChild(entry, path, { leg, root }) {
	const child = spawn(
		process.execPath,
		[entry, "--case", "ask-browser-handoff", "--leg", leg],
		{
			cwd: root,
			detached: true,
			stdio: "inherit",
			env: { ...process.env, ASK_HANDOFF_LEG_RECEIPT: path },
		},
	);
	const interrupt = () => {
		if (child.pid && child.exitCode === null && child.signalCode === null) {
			try {
				process.kill(-child.pid, "SIGTERM");
			} catch (error) {
				if (error.code !== "ESRCH") throw error;
			}
		}
	};
	process.once("SIGTERM", interrupt);
	process.once("SIGINT", interrupt);
	try {
		await new Promise((done, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => {
				if (code === 0 && !signal) done();
				else reject(Error(`${leg} proof exited ${signal ?? code}`));
			});
		});
	} finally {
		process.removeListener("SIGTERM", interrupt);
		process.removeListener("SIGINT", interrupt);
	}
}

async function until(probe, message) {
	const end = Date.now() + 15_000; // same per-element bound as notifications Ask proof
	do {
		const value = await probe();
		if (value) return value;
		await pause(100);
	} while (Date.now() < end);
	throw Error(message);
}

const FAVICON_CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function faviconPngChunk(type, data) {
	const typeBytes = Buffer.from(type, "ascii");
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	typeBytes.copy(out, 4);
	data.copy(out, 8);
	const crcInput = Buffer.concat([typeBytes, data]);
	let c = 0xffffffff;
	for (let i = 0; i < crcInput.length; i++) {
		c = FAVICON_CRC_TABLE[(c ^ crcInput[i]) & 0xff] ^ (c >>> 8);
	}
	out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
	return out;
}

/** Generate a tiny (~90 byte) valid 16x16 solid RGBA PNG for the fixture favicon. */
function solidFaviconPng(r, g, b) {
	const size = 16;
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const rowLen = 1 + size * 4;
	const raw = Buffer.alloc(rowLen * size);
	for (let y = 0; y < size; y++) {
		const row = y * rowLen;
		raw[row] = 0;
		for (let x = 0; x < size; x++) {
			raw[row + 1 + x * 4] = r;
			raw[row + 2 + x * 4] = g;
			raw[row + 3 + x * 4] = b;
			raw[row + 4 + x * 4] = 255;
		}
	}
	return Buffer.concat([
		sig,
		faviconPngChunk("IHDR", ihdr),
		faviconPngChunk("IDAT", deflateSync(raw)),
		faviconPngChunk("IEND", Buffer.alloc(0)),
	]);
}

const FIXTURE_FAVICONS = {
	A: solidFaviconPng(45, 114, 210),
	B: solidFaviconPng(217, 95, 76),
};

const LO_FAVICON_URL_RE = /^lo-favicon:\/\/[0-9a-f]{32}\/$/;

function isValidFaviconUrl(value) {
	return (
		typeof value === "string" &&
		(LO_FAVICON_URL_RE.test(value) ||
			value.startsWith("data:image/png;base64,"))
	);
}

function faviconDigest(value) {
	const valid = isValidFaviconUrl(value);
	return {
		faviconPresent: valid,
		faviconHash: valid
			? createHash("sha256").update(value).digest("hex").slice(0, 12)
			: null,
	};
}

async function ownedPage(name) {
	let requests = 0;
	const icon = FIXTURE_FAVICONS[name] ?? FIXTURE_FAVICONS.A;
	const server = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (req.method === "GET" && url.pathname === "/favicon.png") {
			res.writeHead(200, {
				"Content-Type": "image/png",
				"Cache-Control": "no-store",
			});
			res.end(icon);
			return;
		}
		if (req.method !== "GET" || url.pathname !== `/${name}`) {
			res.writeHead(404).end();
			return;
		}
		requests++;
		res.writeHead(200, {
			"Content-Type": "text/html",
			"Cache-Control": "no-store",
			"Content-Security-Policy":
				"default-src 'none'; img-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
		});
		// Identical chrome titles on purpose. Only the committed document and
		// allocation identify the page; the heading makes the native frame legible.
		res.end(`<!doctype html><head><title>${PAGE_TITLE}</title><link rel="icon" type="image/png" href="/favicon.png"></head>
			<body style="background:${name === "A" ? "#d2e6fd" : "#f4ded5"};padding:12px"><h1 data-demo-page="${name}">Demo sign-in - Page ${name}</h1>
			<label>Native input <input id="field"></label>
			<script>window.mediaState='not-requested';window.requestSyntheticCamera=()=>{window.mediaState='pending';navigator.mediaDevices.getUserMedia({video:true}).then(stream=>{for(const track of stream.getTracks())track.stop();window.mediaState='UNEXPECTED-ALLOW';},error=>{window.mediaState=error.name;});return true;};</script>`);
	});
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	return {
		name,
		url: `http://127.0.0.1:${server.address().port}/${name}`,
		requests: () => requests,
		close: () =>
			new Promise((done, reject) => {
				server.close((error) => (error ? reject(error) : done()));
				server.closeAllConnections();
			}),
	};
}

// Each leg is launched at the CSS width its own layout needs, so the two legs
// are deliberately NOT one size. WHY (chat-sidebar-layout.ts, chat-content.tsx):
// an open Canvas docks only while the row it shares with the chat keeps the
// chat's 480px floor plus the Canvas's own 400px (row >= 880). A docked 260px
// sidebar therefore YIELDS to its 56px strip whenever that is what lets the
// Canvas dock, i.e. for viewports in [936, ~1140). The old shared 1024x677 sat
// inside that window: the Canvas docked, so `[data-beside-ask]` (the compact
// side-by-side Ask, drawn only while the Canvas is NOT docked) never existed
// and hosted run 50350985454 stopped at its first assertion.
//  - candidate 900x677: below 936 the sidebar keeps its 260px, the row is 640,
//    the Canvas does not dock, and the exact-tab Ask splits the row 400:480
//    (Canvas ~291, chat ~349) with the chat neither inert nor scrimmed. 900
//    clears the 800x600 window floor and fits a 1024-wide hosted display.
//  - control 1024x677: unchanged. The pre-feature build has no handoff, it
//    passed at this size, and a control failure stops the candidate leg.
// R4 still widens the candidate to min(workArea, 1280) and zooms the shell by
// width/1280, which reaches the 1280 CSS-px docked layout that case needs.
const WINDOW_SIZE = { control: "1024x677", candidate: "900x677" };

async function runLeg(config) {
	const { leg, dir, root, scratch } = config;
	const measurements = { leg, verdict: "FAIL", rows: {}, frames: [] };
	const report = () => save(dir, "measurements.json", measurements);
	const pages = [];
	let api;
	let fixture;
	let cdp;
	let main;
	let app;
	let teardown;
	const close = () => {
		teardown ??= (async () => {
			cdp?.close();
			main?.close();
			try {
				if (app) {
					measurements.cleanup = await api.drainLiveBoots({
						why: "hosted Ask browser handoff proof",
					});
				}
			} finally {
				await Promise.all([
					fixture?.close(),
					...pages.map((page) => page.close()),
				]);
			}
		})();
		return teardown;
	};
	const interrupt = () => {
		void close().finally(() => process.exit(143));
	};
	process.once("SIGTERM", interrupt);
	process.once("SIGINT", interrupt);
	try {
		const fixtureRoot = join(scratch, `${leg}-backend`);
		mkdirSync(fixtureRoot);
		const token = randomBytes(24).toString("hex");
		fixture = await startAsksAppFixture({
			root: fixtureRoot,
			token,
			handoff: true,
		});
		pages.push(await ownedPage("A"));
		pages.push(await ownedPage("B"));
		// Size per leg (see WINDOW_SIZE): the candidate must sit below the
		// sidebar-yield window or `[data-beside-ask]` can never exist.
		process.argv.push(
			"--window-size",
			WINDOW_SIZE[leg],
			"--out",
			dir,
			"--backend",
			fixture.url,
			"--backend-records",
			fixture.records,
		);
		({ rendererDriverApi: api } = await import("./renderer-driver.mjs"));
		api.prepareDriverContext({ apiUrl: fixture.url });
		app = await api.launchApp({
			armed: false,
			apiUrl: fixture.url,
			tag: `ask-handoff-${leg}`,
			windowMode: "normal",
			syntheticMediaDevice: leg === "candidate",
			verifiedElectronBinary: installedElectronBinary(root, null),
			envExtra: { LOCAL_OPERATOR_DESKTOP_TOKEN: token },
		});
		await api.waitForDevtools(app);
		cdp = await api.CdpClient.attach(app.port, "out/renderer/index.html");
		main = await api.CdpClient.attachNode(app.inspectPort);
		// Same isolated first-run preference as the official assembled Ask cases;
		// do not make onboarding paint or dismissal a handoff prerequisite.
		await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
			source:
				'localStorage.setItem("onboarding-storage",JSON.stringify({state:{isModalComplete:true,isTourComplete:true,currentStep:"create_agent"},version:0}));',
		});
		await cdp.send("Page.reload", { ignoreCache: false });
		await api.waitForPage(cdp);
		const scene = await connectScene({
			cdp,
			main,
			app,
			dir,
			measurements,
			report,
			fixture,
			pages,
		});
		try {
			await scene.run(leg);
		} catch (error) {
			// One last owner frame, not a retry. Bound it just like a per-block
			// capture so a renderer left wedged or minimized at leg exit cannot
			// stall until the 55 minute workflow cap and lose measurements.json.
			// Keep the original failing gate even if diagnosis fails or times out.
			try {
				await withDeadline(
					scene.captureFailure(),
					DEFAULT_CAPTURE_DEADLINE_MS,
					"final diagnostic capture",
				);
			} catch (captureError) {
				measurements.diagnosticUnavailable = true;
				if (Number.isFinite(captureError?.deadlineMs)) {
					measurements.rows["final-diagnostic-timeout"] = {
						message: String(captureError.message),
					};
				}
			}
			throw error;
		}
		// Second line of defence behind the aggregate throw in `driveCandidate`: a
		// leg that recorded any failed block can never reach PASS, whatever path
		// handed control back here.
		assert.equal(
			measurements.rows["block-failures"],
			undefined,
			"a candidate block failed but the leg did not fail",
		);
		assert.equal(measurements.frames.length > 0, true, "no frames captured");
		await close();
		assert.deepEqual(measurements.cleanup, { stopped: 1, clean: true });
		// Require the actual shell price lookup; an absent caller or a failed
		// proxy request must not pass by exempting an entire URL.
		const prices = (r) =>
			r.authenticated &&
			r.method === "POST" &&
			r.path === "/v1/desktop/radient" &&
			r.acceptedHandoffRead === "prices";
		assert(fixture.requests.some(prices), "missing public prices receipt");
		const read = {
			method: "PATCH",
			path: "/v1/desktop/notifications",
			authenticated: true,
			acceptedHandoffDetailRead: {
				id: `ask:${SESSION}:handoff-${leg === "control" ? "foreground" : "notifications"}`,
				revision: 1,
			},
		};
		const answer = {
			method: "POST",
			path: `/v1/desktop/sessions/${SESSION}/answers`,
			authenticated: true,
			acceptedHandoffAnswer: true,
		};
		assert.deepEqual(
			fixture.requests.filter(
				(r) =>
					r.method !== "GET" &&
					!prices(r) &&
					!(
						r.authenticated &&
						r.method === "POST" &&
						r.acceptedHandoffRead === "watch"
					),
			),
			leg === "control" ? [read, answer] : [answer, read],
			"expected only the explicit synthetic Other answer and title read",
		);
		measurements.verdict = "PASS";
	} catch (error) {
		measurements.failure = error.stack ?? String(error);
		throw error;
	} finally {
		try {
			await close();
		} finally {
			process.removeListener("SIGTERM", interrupt);
			process.removeListener("SIGINT", interrupt);
			measurements.fixture = fixture?.handoffFrames ?? [];
			measurements.traffic = fixture?.requests ?? [];
			report();
		}
	}
}
// Runs inside the owned Electron process. Gate only real handler delivery;
// never replace its sender/argument checks, return value, or native view.
function installBarriers(ownerId, windowId, pageIds, sessionId) {
	const E = process.mainModule.require("electron");
	const handlers = E.ipcMain._invokeHandlers;
	if (!(handlers instanceof Map))
		throw Error("real IPC handler map unavailable");
	const events = [];
	const holds = new Map();
	const enter = (stage, sequence, outcome) => {
		events.push({ stage, sequence, outcome });
		return holds.get(stage)?.wait;
	};
	for (const [channel, phase] of [
		["browser-begin-handoff", "begin"],
		["browser-present-handoff-v2", "present"],
		["browser-confirm-handoff", "confirm"],
		["browser-cancel-handoff", "cancel"],
	]) {
		const original = handlers.get(channel);
		if (typeof original !== "function")
			throw Error(`missing product handler ${channel}`);
		handlers.set(channel, async function (event, ...args) {
			if (event.sender.id !== ownerId)
				return original.call(this, event, ...args);
			const sequence = args[0]?.sequence ?? args[0];
			const forward = enter(`before-${phase}`, sequence, null);
			if (forward) await forward;
			const value = await original.call(this, event, ...args);
			const outcome = phase === "begin" ? value != null : (value ?? null);
			const reply = enter(phase, sequence, outcome);
			if (reply) await reply;
			events.push({ stage: `deliver-${phase}`, sequence, outcome });
			return value;
		});
	}
	for (const [channel, stage, fields] of [
		[
			"browser-set-content-rect",
			"browser-set-content-rect",
			(args) => ({
				fence: args[1],
				rect: args[0] == null ? "null" : "non-null",
			}),
		],
		[
			"browser-set-visible",
			"browser-set-visible",
			(args) => ({
				fence: args[3],
				visible: typeof args[0] === "boolean" ? args[0] : null,
			}),
		],
	]) {
		const original = handlers.get(channel);
		if (typeof original !== "function")
			throw Error(`missing product handler ${channel}`);
		// Layout diagnostics stay observational: same receiver, arguments, return
		// value, synchronous errors and sender fence as the product handler.
		handlers.set(channel, function (event, ...args) {
			if (event.sender.id === ownerId) events.push({ stage, ...fields(args) });
			return original.call(this, event, ...args);
		});
	}
	globalThis.__askNative = {
		events,
		arm(...phases) {
			for (const phase of phases) {
				if (holds.has(phase)) throw Error(`duplicate phase ${phase}`);
				let resume;
				const wait = new Promise((done) => {
					resume = done;
				});
				holds.set(phase, { wait, resume });
			}
		},
		release(phase) {
			const hold = holds.get(phase);
			if (!hold) throw Error(`unarmed phase ${phase}`);
			holds.delete(phase);
			hold.resume();
		},
		// Recovery only: a failed block can leave holds armed, and a held real
		// handler would deadlock main-process IPC for every later block.
		releaseAll() {
			const released = [...holds.keys()];
			for (const hold of holds.values()) hold.resume();
			holds.clear();
			return released;
		},
		keys: [],
		stream: [],
		attachments: [],
		runs: {},
		mediaOSAttempts: [],
	};
	const owner = E.BrowserWindow.fromId(windowId);
	const send = owner.webContents.send;
	owner.webContents.send = function (channel, ...args) {
		const result = send.call(this, channel, ...args);
		const frames =
			channel === "desktop-stream-batch"
				? args[0]
				: channel === "desktop-stream-event"
					? args
					: [];
		for (const wire of frames) {
			if (wire.kind !== "data") continue;
			const frame = JSON.parse(wire.data);
			if (frame.session_id === sessionId) {
				globalThis.__askNative.stream.push({
					sequence: frame.seq,
					type: frame.type,
				});
			}
		}
		return result;
	};
	for (const id of [ownerId, ...pageIds]) {
		const contents = E.webContents.fromId(id);
		const runs = { nav: 0, finish: 0 };
		globalThis.__askNative.runs[id] = runs;
		contents.on("did-navigate", () => runs.nav++);
		contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
			if (isMainFrame) runs.nav++;
		});
		contents.on("did-finish-load", () => runs.finish++);
		contents.on("before-input-event", (_event, input) => {
			if (input.type === "keyDown" && input.meta) {
				globalThis.__askNative.keys.push({ id, key: input.key });
			}
		});
	}
	const view = owner.contentView;
	for (const name of ["addChildView", "removeChildView"]) {
		const original = view[name];
		view[name] = function (child, ...args) {
			const id = child.webContents?.id;
			const result = original.call(this, child, ...args);
			if (pageIds.includes(id))
				globalThis.__askNative.attachments.push({ name, id });
			return result;
		};
	}
	return true;
}

// Separate from the UI rows so a missing media prerequisite leaves their actual
// receipts intact. It is still a failing lane, not permission to try OS grants.
// Exported for unit tests and serialized via `.toString()` into `mainEval`,
// so keep all logic self-contained inside this function body.
export function armMediaTripwire(E = process.mainModule.require("electron")) {
	if (
		!E.app.commandLine.hasSwitch("use-fake-device-for-media-stream") ||
		E.app.commandLine.hasSwitch("use-fake-ui-for-media-stream")
	) {
		throw Error("expected a synthetic device and the original permission UI");
	}
	const runnerCameraStatus = E.systemPreferences.getMediaAccessStatus("camera");
	// Hosted macOS runners (e.g. GitHub Actions macos-15) report `"granted"` for
	// camera on the runner app identity even with no hardware camera. Trap camera
	// TCC status to `"not-determined"` so `MediaPermissions.check()` can never
	// auto-grant on preexisting runner state and any regressed stale Allow hits
	// `askForMediaAccess` and trips `askTrap`.
	const originalGetMediaAccessStatus =
		E.systemPreferences.getMediaAccessStatus.bind(E.systemPreferences);
	const statusTrap = (device) =>
		device === "camera"
			? "not-determined"
			: originalGetMediaAccessStatus(device);
	// A stale Allow in a regressed build is a failing observation, not a prompt.
	const askTrap = (device) => {
		globalThis.__askNative.mediaOSAttempts.push(device);
		throw Error("This synthetic proof may not request OS media access");
	};
	E.systemPreferences.getMediaAccessStatus = statusTrap;
	E.systemPreferences.askForMediaAccess = askTrap;
	if (
		E.systemPreferences.getMediaAccessStatus !== statusTrap ||
		E.systemPreferences.askForMediaAccess !== askTrap ||
		E.systemPreferences.getMediaAccessStatus("camera") !== "not-determined"
	) {
		throw Error("media safety tripwire did not install");
	}
	return {
		cameraStatus: runnerCameraStatus,
		trappedCameraStatus: "not-determined",
		syntheticDevice: true,
		fakePermissionUi: false,
	};
}

// Run in the owner renderer, without scrolling anything for the shutter. A
// renderer screenshot cannot see a WebContentsView over the Ask, so intersect
// the actual native bounds as well as checking every clipping ancestor and hit.
// Exported for unit tests and serialized via `.toString()` into the renderer,
// so keep all helpers self-contained inside this function body.
export function measureControls(selectors, views, zoom) {
	const issues = [];
	const boxes = {};
	const scrim = document
		.querySelector("[data-right-canvas-scrim]")
		?.getBoundingClientRect();
	if (scrim?.width && scrim.height) issues.push("Canvas scrim covers the chat");
	const checkHit = (key, el, rect) => {
		const hit = document.elementFromPoint(
			rect.x + rect.width / 2,
			rect.y + rect.height / 2,
		);
		if (!hit || !el.contains(hit))
			issues.push(`${key}: covered by ${hit?.tagName ?? "nothing"}`);
	};
	// Intentional `.sr-only` text (1×1 clipped absolute box) lives inside a
	// control for screen readers without occupying visible geometry. Skip only
	// those text nodes so visible text and the non-empty-lines guard stay strict.
	const isVisuallyHidden = (node, root) => {
		for (let p = node.parentElement; p && p !== root; p = p.parentElement) {
			const css = getComputedStyle(p);
			const b = p.getBoundingClientRect();
			if (
				css.position === "absolute" &&
				b.width <= 1 &&
				b.height <= 1 &&
				css.overflowX === "hidden" &&
				(css.clipPath === "inset(50%)" ||
					css.clip === "rect(0px, 0px, 0px, 0px)")
			) {
				return true;
			}
		}
		return false;
	};
	for (const [key, selector] of Object.entries(selectors)) {
		const el = document.querySelector(selector);
		if (!el) {
			issues.push(`${key}: absent`);
			continue;
		}
		const r = el.getBoundingClientRect();
		if (
			!r.width ||
			!r.height ||
			r.left < 0 ||
			r.top < 0 ||
			r.right > innerWidth ||
			r.bottom > innerHeight
		)
			issues.push(`${key}: outside viewport`);
		if (
			el.matches(":disabled") ||
			el.closest('[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"]')
		)
			issues.push(`${key}: inert or disabled`);
		for (let p = el; p; p = p.parentElement) {
			const css = getComputedStyle(p);
			if (
				css.visibility !== "visible" ||
				Number(css.opacity) !== 1 ||
				css.display === "none"
			)
				issues.push(`${key}: hidden or dimmed at ${p.tagName}`);
			if (p === el) continue;
			const b = p.getBoundingClientRect();
			if (
				(css.overflowX !== "visible" &&
					(r.left < b.left || r.right > b.right)) ||
				(css.overflowY !== "visible" && (r.top < b.top || r.bottom > b.bottom))
			)
				issues.push(`${key}: clipped by ${p.tagName}`);
		}
		for (const { id, bounds: b, shown } of views) {
			if (
				shown &&
				r.left * zoom < b.x + b.width &&
				r.right * zoom > b.x &&
				r.top * zoom < b.y + b.height &&
				r.bottom * zoom > b.y
			)
				issues.push(`${key}: obscured by native view ${id}`);
		}
		if (
			key === "field" &&
			(el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)
		)
			issues.push("Other text clipped");
		checkHit(key, el, r);
		const lines = [];
		if (key === "question" || key === "cue" || key === "marker") {
			const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				if (!node.textContent.trim()) continue;
				if (isVisuallyHidden(node, el)) continue;
				const range = document.createRange();
				range.selectNodeContents(node);
				for (const line of range.getClientRects()) {
					if (!line.width) continue;
					// Under fractional shell zoom (< 1), Range.getClientRects() snaps
					// inline text vertically to physical device pixels independently of
					// el.getBoundingClientRect() (up to 1/zoom CSS px). Keep horizontal
					// checks strict and keep slack 0 at zoom >= 1.
					const ySlack = zoom && zoom < 1 ? 1 / zoom + 0.05 : 0;
					if (
						line.left < r.left ||
						line.top < r.top - ySlack ||
						line.right > r.right ||
						line.bottom > r.bottom + ySlack
					)
						issues.push(`${key}: text overflows control`);
					// A descendant can truncate its own text even when the button
					// fits in the viewport. Check the glyph run, not just its wrapper.
					if (key === "cue") {
						for (let p = node.parentElement; p !== el; p = p.parentElement) {
							const css = getComputedStyle(p);
							const b = p.getBoundingClientRect();
							if (
								css.visibility !== "visible" ||
								Number(css.opacity) !== 1 ||
								(css.overflowX !== "visible" &&
									(line.left < b.left || line.right > b.right)) ||
								(css.overflowY !== "visible" &&
									(line.top < b.top || line.bottom > b.bottom))
							)
								issues.push(`cue: hidden or clipped by ${p.tagName}`);
						}
					}
					checkHit(key, el, line);
					lines.push(line.toJSON());
				}
			}
			if (!lines.length) issues.push(`${key}: no visible text`);
		}
		boxes[key] = {
			rect: r.toJSON(),
			lines,
			focused: document.activeElement === el,
			identity:
				key === "cue"
					? [...el.querySelectorAll("bdi")].map((part) => part.innerText.trim())
					: undefined,
			text: ["question", "cue", "marker", "submit", "other"].includes(key)
				? el.innerText.trim()
				: undefined,
		};
	}
	return {
		issues,
		boxes,
		zoom,
		viewport: [innerWidth, innerHeight],
		focus: document.hasFocus(),
		canvas: document
			.querySelector('[data-right-canvas-body="browser"]')
			?.getBoundingClientRect()
			.toJSON(),
	};
}

async function connectScene({
	cdp,
	main,
	app,
	dir,
	measurements,
	report,
	fixture,
	pages,
}) {
	const electron = 'const E=process.mainModule.require("electron");';
	const mainEval = (code) => main.evaluate(`(async()=>{${electron}${code}})()`);
	const owner = await until(
		() =>
			mainEval(`
		if(process.pid!==${app.pid}) throw Error('wrong main process');
		const w=E.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('/out/renderer/index.html'));
		return w?.isVisible() && !w.isMinimized() && { id:w.id, contents:w.webContents.id, electron:process.versions.electron };
	`),
		"the built app did not show its ordinary window",
	);
	const w = `const w=E.BrowserWindow.fromId(${owner.id});`;
	const see = () =>
		mainEval(
			`${w}return {owner:w.webContents.id,focused:E.webContents.getFocusedWebContents()?.id??null,ownerFocused:w.webContents.isFocused(),visible:w.isVisible(),foreground:w.isFocused(),views:w.contentView.children.filter(v=>v.webContents).map(v=>({id:v.webContents.id,url:v.webContents.getURL(),shown:v.getVisible(),focused:v.webContents.isFocused(),bounds:v.getBounds()}))};`,
		);
	const ui = (expression) => cdp.evaluate(expression);
	const browser = (name, ...args) =>
		ui(`window.api.browser[${q(name)}](...${q(args)})`);
	const state = () => browser("state");
	const dom = () =>
		ui(`(()=>{
		const has=s=>!!document.querySelector(s);
		return {hash:location.hash,hasFocus:document.hasFocus(),composerFocus:document.activeElement?.matches(${q(COMPOSER)}),composer:document.querySelector(${q(COMPOSER)})?.value??null,
		ask:has(${q(ASK)}),answer:!!document.querySelector('[data-lo-ask-bar-primary]:not(:disabled)'),
		canvas:has(${q(CANVAS)}),selectedCanvas:has(${q(CANVAS)})?(document.querySelector('[data-right-canvas-tab][data-active="true"]')?.getAttribute('data-right-canvas-tab')??null):null,
		besideAsk:has('[data-tour-tag="chat-column"][data-beside-ask]'),inert:has('[data-tour-tag="chat-column"][inert]'),scrim:has('[data-right-canvas-scrim]'),
		strip:document.querySelector('[data-right-canvas-strip]')?.dataset.rightCanvasStripSurface??null,
		media:has(${q(MEDIA)}),row:has('[data-notification-row]'),browser:has('[data-browser-route-shell]')};
	})()`);
	const navigate = (route) => ui(`location.hash=${q(`#${route}`)}`);
	const painted = (s) =>
		ui(
			`(()=>{const el=document.querySelector(${q(s)});return !!el&&el.getBoundingClientRect().width>0&&!el.disabled})()`,
		);
	const click = async (s, beforePress) => {
		const target = await until(
			() =>
				ui(`(()=>{
			const el=document.querySelector(${q(s)});if(!el||el.disabled)return null;
			el.scrollIntoView({block:'nearest',inline:'nearest'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,p=document.elementFromPoint(x,y);
			return r.width>0&&r.height>0&&(p===el||el.contains(p))?{x,y}:null;
		})()`),
			`control not hit-testable: ${s}`,
		);
		for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
			if (type === "mousePressed") beforePress?.();
			await cdp.send("Input.dispatchMouseEvent", {
				type,
				button: type === "mouseMoved" ? "none" : "left",
				clickCount: 1,
				...target,
			});
		}
	};
	const unreadTitle = (row) =>
		`${row}[data-notification-unread][data-notification-revision="1"] [data-notification-title]`;
	const patches = () => fixture.requests.filter((r) => r.method === "PATCH");
	let waitingVisit;
	const showWaiting = async (id) => {
		const row = `[data-notification-row=${q(id)}]`;
		await navigate("/notifications");
		// The sidebar shares the All cache. Fetch fresh Unread facts from the
		// real toolbar instead of assuming a new route implies a new request.
		waitingVisit = { id, start: null, response: null, title: false };
		const refresh =
			'[data-notifications-refresh]:not(:disabled):not([aria-busy="true"])';
		await click(refresh, () => {
			waitingVisit.start = fixture.requests.length;
		});
		await until(() => {
			const index = fixture.requests.findIndex(
				(r, i) =>
					i >= waitingVisit.start &&
					r.authenticated &&
					r.method === "GET" &&
					r.notificationState === "unread" &&
					r.notificationWaiting.some(
						(item) => item.id === id && item.revision === 1 && !item.read,
					),
			);
			if (index === -1) return false;
			waitingVisit.response = index;
			return true;
		}, "refresh did not serve the exact unread waiting Ask revision");
		await until(
			() => painted(unreadTitle(row)),
			"unread waiting Ask title is absent",
		);
		waitingVisit.title = true;
		assert.deepEqual(patches(), [], "notification read before a title press");
		record(`notification-refresh-${waitingVisit.start}`, waitingVisit);
		return row;
	};
	const openDetail = async (row, ask) => {
		const id = `ask:${SESSION}:${ask.ask_id}`;
		const revision = await ui(
			`Number(document.querySelector(${q(row)})?.dataset.notificationRevision)`,
		);
		assert.equal(revision, 1);
		await click(unreadTitle(row), () =>
			fixture.expectHandoffRead(ask, revision),
		);
		await until(
			() => patches().length,
			"title press did not mark its Ask read",
		);
		const detail = `[data-notification-detail=${q(id)}]`;
		await until(
			() => painted(`${detail} [data-lo-ask-row=${q(ask.ask_id)}]`),
			"title press did not open the exact Ask detail",
		);
		await until(
			() => patches()[0].acceptedHandoffDetailRead,
			"detail read was refused",
		);
		assert.deepEqual(
			patches().map((r) => r.acceptedHandoffDetailRead),
			[{ id, revision }],
		);
		return detail;
	};
	const frame = async (label, tab = null) => {
		const result = await cdp.send("Page.captureScreenshot", {
			format: "png",
			fromSurface: true,
		});
		const shellPath = `${label}-owner-renderer.png`;
		const writePng = (name, data) => {
			const bytes = Buffer.from(data, "base64");
			assert.equal(
				bytes.subarray(0, 8).toString("hex"),
				"89504e470d0a1a0a",
				`${name}: capture not PNG`,
			);
			assert(
				bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0,
				`${name}: empty frame`,
			);
			writeFileSync(join(dir, name), bytes);
			return {
				path: name,
				width: bytes.readUInt32BE(16),
				height: bytes.readUInt32BE(20),
				sha256: sha256(bytes),
			};
		};
		const shell = writePng(shellPath, result.result?.data ?? "");
		const native = await see();
		let page = null;
		if (tab) {
			assert(
				native.views.some((v) => v.id === tab.id && v.shown),
				`${label}: exact native child is not shown`,
			);
			page = writePng(
				`${label}-native-page-${tab.name}.png`,
				await mainEval(
					`return (await E.webContents.fromId(${tab.id}).capturePage()).toPNG().toString('base64');`,
				),
			);
		}
		measurements.frames.push({
			label,
			ownerRenderer: shell,
			nativePage: page,
			native,
			dom: await dom(),
		});
		report();
	};
	const record = (name, data) => {
		measurements.rows[name] = data;
		report();
	};
	const geometry = async (label, selectors, tab) => {
		const zoom = await mainEval(`${w}return w.webContents.getZoomFactor();`);
		let sample;
		try {
			return await until(async () => {
				const native = await see();
				const children = native.views.filter((v) => v.id !== native.owner);
				const reading = await ui(
					`(${measureControls.toString()})(${q(selectors)},${q(children)},${zoom})`,
				);
				sample = { ...reading, native };
				if (reading.issues.length) return false;
				if (selectors.cue) {
					const host = new URL(tab.url).host;
					assert.deepEqual(reading.boxes.cue.identity, [host, `#${tab.tab}`]);
					assert(reading.boxes.cue.text.includes(host));
					assert(reading.boxes.cue.text.includes(`#${tab.tab}`));
				}
				if (selectors.marker)
					assert.equal(reading.boxes.marker.text, `#${tab.tab}`);
				return sample;
			}, `${label}: interactive controls did not settle fully in view`);
		} finally {
			record(`${label}-geometry`, sample);
		}
	};
	const frontPid = () =>
		Number(
			os("get unix id of first application process whose frontmost is true"),
		);
	const osKey = async (body) => {
		const native = await see();
		assert.equal(
			native.foreground && native.visible,
			true,
			"will not send system input to an unfocused app",
		);
		// The last foreground check and the keystroke must be in the same
		// System Events request, not two separate processes racing a focus change.
		os(`set targetProcess to first application process whose frontmost is true
			if (unix id of targetProcess) is not ${app.pid} then error "probe app lost the foreground"
			${body}`);
	};
	const paint = () =>
		ui(
			"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
		);
	const aim = async (selector) => {
		await until(() => painted(selector), `focus target absent: ${selector}`);
		assert.equal(
			await ui(
				`(()=>{const el=document.querySelector(${q(selector)});el.focus();return document.hasFocus()&&document.activeElement===el})()`,
			),
			true,
		);
	};
	const chat = async (session = SESSION, throughSidebar = false) => {
		if (throughSidebar) await click(`[data-session-row-button="${session}"]`);
		else await navigate(`/chat/${session}`);
		await until(
			() =>
				painted(
					`[data-notification-owner="${session}"] textarea[aria-label="Message"]`,
				),
			`session ${session}: composer did not mount`,
		);
		if (session === SESSION)
			await until(
				() => fixture.handoffStreams(),
				"primary session's SSE snapshot was not served",
			);
		await paint();
	};
	const pageJs = (tab, code, userGesture = false) =>
		mainEval(
			`const c=E.webContents.fromId(${tab.id});if(!c||!c.getURL().startsWith(${q(tab.url)}))throw Error('wrong fixture page');return c.executeJavaScript(${q(code)}, ${Boolean(userGesture)});`,
		);
	const documentIdentity = async (tab) => {
		const page = await pageJs(
			tab,
			`({title:document.title,marker:document.querySelector('h1[data-demo-page]')?.dataset.demoPage,url:location.href})`,
		);
		assert.deepEqual(page, {
			title: PAGE_TITLE,
			marker: tab.name,
			url: tab.url,
		});
		return { tabId: tab.tab, webContentsId: tab.id, ...page };
	};
	const exact = async (tab) => {
		const s = await state();
		const n = await see();
		return (
			s.activeTabId === tab.tab &&
			n.views
				.filter((v) => v.shown && pages.some((p) => v.url.startsWith(p.url)))
				.map((v) => v.id)
				.join(",") === String(tab.id)
		);
	};
	const setupTab = async (page, handover) => {
		const created = await browser("newTab", SESSION);
		const tab = created.activeTabId;
		assert(Number.isSafeInteger(tab), "user IPC did not create a tab");
		await browser("navigate", page.url, tab);
		const id = await until(
			() =>
				mainEval(
					`const rows=E.webContents.getAllWebContents().filter(c=>c.getURL()===${q(page.url)}&&!c.isLoadingMainFrame());if(rows.length>1)throw Error('duplicate fixture tab');return rows[0]?.id;`,
				),
			`committed fixture page ${page.name} not found`,
		);
		if (handover) await browser("handOver", tab, SESSION);
		return { name: page.name, id, tab, url: page.url };
	};
	const prepare = async () => {
		// This is the real default window, not a surrogate or focus override.
		await mainEval(
			`${w}if(!w.isFocused()){E.app.focus({steal:true});w.focus();}return true;`,
		);
		await until(
			async () => (await see()).foreground && frontPid() === app.pid,
			"owned app never became the OS frontmost window",
		);
		assert.equal(
			await painted("[data-onboarding-modal]"),
			false,
			"isolated onboarding seed was not honored",
		);
		// BrowserPage starts the real chrome; the loopback URLs enter as user
		// navigations, then B is handed over through the product IPC itself.
		await navigate("/browser");
		await until(
			async () => (await state())?.tabs?.length > 0,
			"browser host IPC did not become ready",
		);
		const B = await setupTab(pages[1], true);
		const A = await setupTab(pages[0], false);
		await until(() => exact(A), "A is not the visible native tab");
		assert.notEqual(A.id, B.id);
		assert.notEqual(A.tab, B.tab);
		await until(async () => {
			const s = await state();
			return [A, B].every(
				(tab) => s.tabs.find((t) => t.tabId === tab.tab)?.title === PAGE_TITLE,
			);
		}, "the competing tabs did not publish identical chrome titles");
		record("tab-identities", {
			A,
			B,
			owner,
			pages: await Promise.all([A, B].map(documentIdentity)),
		});
		return { A, B };
	};
	const scene = {
		captureFailure: async (blockName = null) => {
			// Only the isolated app shell, never another document. Record counts,
			// booleans and synthetic identifiers, not DOM text, URLs, bodies or keys.
			const gaps = [];
			// A named capture belongs to one block of the candidate proof: its rows and
			// frame carry the block name so a later block never overwrites it. The
			// unnamed capture keeps the exact names of the strict path.
			const row = (suffix) =>
				blockName ? `failure-${blockName}-${suffix}` : `failure-${suffix}`;
			const capture = async (name, read) => {
				try {
					const value = await read();
					record(name, value);
				} catch {
					gaps.push(name);
				}
			};
			if (waitingVisit)
				record(
					blockName ? row("notification-refresh") : "last-notification-refresh",
					waitingVisit,
				);
			let isolatedShell = false;
			try {
				isolatedShell =
					(await ui(
						'location.pathname.endsWith("/out/renderer/index.html")',
					)) === true;
			} catch {
				gaps.push("failure-shell");
			}
			record(row("shell"), isolatedShell);
			await capture(row("native"), async () => {
				const value = await mainEval(`
					const n = globalThis.__askNative;
					if (!n) throw Error("native diagnostics unavailable");
					return { events: n.events, stream: n.stream, attachments: n.attachments };
				`);
				return value;
			});
			await capture(row("see"), async () => {
				const { views = [], ...rest } = await see();
				return {
					...rest,
					views: views.map((view) => ({
						id: view.id,
						shown: view.shown,
						focused: view.focused,
						bounds: view.bounds,
						urlPresent: Boolean(view.url),
					})),
				};
			});
			const rendererCapture = async (name, read) => {
				if (!isolatedShell) {
					gaps.push(name);
					return;
				}
				await capture(name, read);
			};
			await rendererCapture(row("dom"), async () => {
				const { composer, hash, ...flags } = await dom();
				return {
					...flags,
					composerPresent: Boolean(composer),
					routeHashPresent: Boolean(hash),
				};
			});
			await rendererCapture(row("state"), async () => {
				const s = await state();
				if (!s || typeof s !== "object")
					throw Error("browser state unavailable");
				const tabs = Array.isArray(s.tabs) ? s.tabs : [];
				const active = tabs.find((tab) => tab?.tabId === s.activeTabId);
				const tabId = s.presentation?.tabId ?? active?.tabId ?? null;
				const tab = tabs.find((candidate) => candidate?.tabId === tabId);
				const ack = s.handoffAcknowledgement;
				return {
					activeTabId: s.activeTabId ?? null,
					handoffPending: s.handoffPending ?? null,
					handoffAcknowledgement:
						ack && typeof ack === "object"
							? { sequence: ack.sequence ?? null, slot: ack.slot ?? null }
							: null,
					handoffLayoutFence: s.handoffLayoutFence ?? null,
					handoffSelection: s.handoffSelection ?? null,
					tabId,
					sessionId: tab?.sessionId ?? active?.sessionId ?? null,
					loading: typeof s.loading === "boolean" ? s.loading : null,
					proofPresent: Boolean(tab?.browserHandoff),
					...faviconDigest(tab?.favicon),
					tabs: tabs.map((item) => ({
						tabId: item?.tabId ?? null,
						sessionId: item?.sessionId ?? null,
						proofPresent: Boolean(item?.browserHandoff),
						...faviconDigest(item?.favicon),
					})),
				};
			});
			await rendererCapture(row("surface"), () =>
				ui(`(() => {
				const count = s => document.querySelectorAll(s).length;
				return {
					ready: count('[data-notifications-refresh]:enabled'),
					refreshError: count('[data-notifications-refresh-error]'),
					rows: count('[data-notification-row]'),
					revisionOne: count('[data-notification-row][data-notification-revision="1"]'),
					unread: count('[data-notification-row][data-notification-unread]'),
					titles: count('[data-notification-row] [data-notification-title]'),
					details: count('[data-notification-detail]'),
					cards: count('[data-notification-detail] [data-lo-ask-row]'),
					openButtons: count(${q(OPEN)}),
				};
			})()`),
			);
			// Every row above is already recorded. The summary row is recorded BEFORE
			// the screenshot too, so a capture that hangs on a hidden window loses only
			// the frame; it is recorded again below to carry a frame gap.
			const diagnostics = { shellIsolated: isolatedShell, gaps };
			record(row("diagnostics"), diagnostics);
			if (!isolatedShell) {
				gaps.push("failure-frame");
			} else {
				try {
					await frame(blockName ? `failure-${blockName}` : "failure-surface");
				} catch {
					gaps.push("failure-frame");
				}
			}
			record(row("diagnostics"), diagnostics);
		},
		run: async (leg) => {
			const { A, B } = await prepare();
			const proofOfB = (await state()).tabs.find(
				(t) => t.tabId === B.tab,
			)?.browserHandoff;
			if (leg === "candidate")
				assert(
					proofOfB?.origin === new URL(B.url).origin &&
						BROWSER_HANDOFF_KEY.test(proofOfB.key),
				);
			const makeAsk = (name, tab = B, identity = proofOfB) => ({
				...askFixture(),
				ask_id: `handoff-${name}`,
				questions: [
					{
						...askFixture().questions[0],
						question: questionText(name),
						...(name === "other-session" && {
							id: "ready",
							options: [{ label: "Ready" }],
						}),
					},
				],
				browser_handoff: {
					surface: `ui:${tab.tab}`,
					origin: new URL(tab.url).origin,
					key: identity?.key ?? "0".repeat(64),
				},
			});
			const showAsk = (name) =>
				until(
					() =>
						ui(
							`document.querySelector(${q(ASK)})?.textContent.includes(${q(questionText(name))})`,
						),
					`Ask ${name} was not rendered`,
				);
			const post = (row, delivery) => fixture.publishHandoff(row, delivery);
			const setup = {
				mainEval,
				ui,
				w,
				browser,
				state,
				dom,
				navigate,
				showWaiting,
				openDetail,
				click,
				frame,
				record,
				osKey,
				paint,
				aim,
				chat,
				pageJs,
				documentIdentity,
				exact,
				makeAsk,
				showAsk,
				post,
				see,
				pages,
				painted,
				fixture,
				geometry,
				captureFailure: (blockName) => scene.captureFailure(blockName),
			};
			await frame(`${leg}-same-title-tabs-a`, A);
			if (leg === "control") {
				assert.equal(
					proofOfB,
					undefined,
					"historical UX control unexpectedly has presentation IPC",
				);
				await chat();
				await click(COMPOSER);
				assert((await dom()).composerFocus);
				const before = makeAsk("foreground");
				assert(post(before, "live").delivered > 0);
				await showAsk("foreground");
				assert.equal(await painted(OPEN), false);
				assert.equal((await dom()).canvas, false);
				assert((await dom()).composerFocus);
				await frame("ux-control-chat-live-ask");
				const row = await showWaiting(`ask:${SESSION}:${before.ask_id}`);
				assert.equal(await painted(`${row} ${OPEN}`), false);
				await frame("ux-control-notifications-ask");
				const detail = await openDetail(row, before);
				assert.equal(await painted(`${detail} ${OPEN}`), false);
				await frame("ux-control-notifications-detail");
				await drivePending({ A, B, setup });
				record(
					"ux-control",
					"No handoff button; no historical R4 behavioral claim",
				);
				return;
			}
			assert.equal(
				await main.evaluate(
					`(${installBarriers.toString()})(${owner.contents},${owner.id},${q([A.id, B.id])},${q(SESSION)})`,
				),
				true,
			);
			await driveCandidate({ A, B, setup });
		},
	};
	return scene;
}

// Run the same user gestures in the same-lock control and candidate. Only the
// latter has presentation IPC. A restored question is not itself an instruction
// to open a tab; the expand / question-navigation gestures below are.
async function drivePending({ A, B, setup }, proof) {
	const {
		ui,
		state,
		browser,
		dom,
		click,
		frame,
		record,
		osKey,
		paint,
		aim,
		chat,
		documentIdentity,
		exact,
		makeAsk,
		showAsk,
		post,
		see,
		pages,
		painted,
		fixture,
		geometry,
	} = setup;
	const prefix = proof ? "candidate" : "ux-control";
	let attempts = proof?.afterFresh;
	// The candidate leg reports every failing case and keeps going (each case is a
	// named block that recovers the app for the next one); the control leg has no
	// `proof`, so it runs each case strictly in sequence and its first failure
	// still ends the leg, exactly as before.
	const pendingCase = (name, body, { resync = true, ...options } = {}) =>
		proof
			? proof.block(name, body, {
					...options,
					// A failed case may have started a begin it never counted, which
					// would make every later `unchanged()` fail on a stale counter.
					resync: resync
						? async () => {
								attempts = await proof.beginCount();
							}
						: undefined,
				})
			: body();
	const baseline = await proof?.revs();
	const requests = pages.map((page) => page.requests());
	const authority = async () =>
		(await state()).tabs
			.map(({ tabId, owner, sessionId, handedOver }) => ({
				tabId,
				owner,
				sessionId,
				handedOver,
			}))
			.sort((a, b) => a.tabId - b.tabId);
	// A same-session re-grant also rotates the allocation while leaving owner
	// labels unchanged. Compare in memory; the evidence never needs its key.
	const allocation = async (tab) =>
		(await state()).tabs.find((t) => t.tabId === tab.tab)?.browserHandoff;
	const originalB = await allocation(B);
	let expectedA;
	const original = await authority();
	let owners = original;
	const unchanged = async () => {
		assert.deepEqual(
			await authority(),
			owners,
			"Ask interaction changed tab ownership",
		);
		assert.deepEqual(
			pages.map((page) => page.requests()),
			requests,
		);
		if (proof) {
			assert(
				(await allocation(A))?.key === expectedA?.key &&
					(await allocation(B))?.key === originalB.key,
				"Ask interaction altered the existing browser allocation",
			);
			assert.deepEqual(
				await proof.revs(),
				baseline,
				"pending Ask changed either existing page",
			);
			assert.equal(
				await proof.beginCount(),
				attempts,
				"unexpected handoff attempt",
			);
			assert.equal((await state()).mediaPermission, null);
		}
	};
	const passive = async (label) => {
		if (proof) await proof.noBegin(label, attempts, null);
		await paint();
		assert.equal((await dom()).canvas, false);
		assert(
			!(await see()).views.some((v) => v.shown && [A.id, B.id].includes(v.id)),
		);
		await unchanged();
	};
	const inspect = async (
		phase,
		row,
		target,
		{ reveal = false, draft, controls = {} } = {},
	) => {
		const label = `${prefix}-${phase}`;
		const side = proof && reveal;
		if (side) {
			const sequence = await proof.nextBegin(attempts++);
			assert.equal(
				(await proof.stage(sequence, "deliver-confirm")).outcome,
				true,
			);
			await until(
				async () =>
					(await dom()).selectedCanvas === `browser:${target.tab}` &&
					(await exact(target)) &&
					!(await state()).handoffPending,
				`${label}: wrong Canvas tab or native page`,
			);
		}
		const sample = await geometry(
			label,
			{
				ask: `${ASK}[data-lo-ask-bar="expanded"]`,
				question: `${ASK} [data-lo-ask-question] > :first-child`,
				other: OTHER,
				...(proof && { cue: `${ASK} ${OPEN}` }),
				...(side && { marker: marker(selected(target)) }),
				...(draft && { field: FIELD, submit: SUBMIT }),
				...controls,
			},
			target,
		);
		const { boxes, native, canvas, zoom } = sample;
		assert.equal(boxes.question.text, row.questions[0].question);
		assert(boxes.other.text.includes("Other"));
		if (row.questions[0].question === LONG_QUESTION)
			assert(
				new Set(boxes.question.lines.map((line) => line.y)).size > 1,
				"long question did not wrap",
			);
		if (!proof) assert.equal(await painted(`${ASK} ${OPEN}`), false);
		assert(
			sample.focus && native.ownerFocused && native.foreground,
			`${label}: keyboard left owner`,
		);
		if (draft) {
			assert(
				boxes.field.focused &&
					(await ui(
						`window.__askOther===document.activeElement && document.activeElement.value===${q(draft)}`,
					)),
				`${label}: Other lost its node, focus or typed text`,
			);
			assert.equal(boxes.submit.text, "Submit");
			assert(boxes.submit.rect.top >= boxes.field.rect.bottom);
		}
		const current = await dom();
		assert.equal(current.hash, `#/chat/${SESSION}`);
		if (side) {
			assert(
				current.besideAsk && !current.inert && !current.scrim,
				`${label}: expected a compact side-by-side Ask`,
			);
			const child = native.views.find((v) => v.shown && v.id === target.id);
			assert(
				child &&
					!child.focused &&
					child.bounds.width > 0 &&
					child.bounds.height > 0,
			);
			const r = child.bounds;
			assert(
				canvas &&
					r.x >= Math.floor(canvas.left * zoom) &&
					r.y >= Math.floor(canvas.top * zoom) &&
					r.x + r.width <= Math.ceil(canvas.right * zoom) &&
					r.y + r.height <= Math.ceil(canvas.bottom * zoom),
				`${label}: native child outside Canvas`,
			);
			assert.equal((await state()).presentation?.tabId, target.tab);
			assert.equal(current.selectedCanvas, `browser:${target.tab}`);
		} else {
			assert.equal(current.canvas, false);
			assert(!native.views.some((v) => v.shown && [A.id, B.id].includes(v.id)));
		}
		await unchanged();
		record(label, {
			askId: row.ask_id,
			target: await documentIdentity(target),
			attempts,
			dom: current,
		});
		await frame(label, side ? target : null);
	};

	// Inputs the later cases read from earlier ones. All pure, so they are built
	// here and a case that fails early cannot leave its successors without them.
	const pending = makeAsk("other-session");
	const answer = "pause here";
	let first;
	let second;
	let stack;

	const type = async (text, expected) => {
		assert(
			(await see()).ownerFocused &&
				(await ui(
					"document.hasFocus() && window.__askOther===document.activeElement",
				)),
		);
		await osKey(`keystroke ${q(text)}`);
		await until(
			() =>
				ui(
					`window.__askOther===document.activeElement && window.__askOther.value===${q(expected)}`,
				),
			"physical typing did not reach Other",
		);
	};

	await pendingCase(
		"pending-other-session",
		async () => {
			await chat(ASK_SESSION_IDS[1], Boolean(proof));
			const delivery = post(pending, "live");
			await passive("while-other-session-selected");
			assert.equal(
				(await dom()).ask,
				false,
				"off-conversation Ask painted in the selected conversation",
			);
			await chat();
			await showAsk("other-session");
			if (proof) {
				// A maintained subscription can receive the delta while away. A cold
				// return instead hydrates this same Ask from the new stream's snapshot.
				await until(
					async () =>
						(await proof.stream()).some(
							(f) =>
								f.sequence === delivery.sequence &&
								(f.type === "snapshot" || f.type === "frontend.update"),
						),
					"off-conversation Ask never reached the owner",
				);
			}
			await passive("other-session-then-revisit");
		},
		{ keep: true },
	);
	await pendingCase(
		"pending-long",
		async () => {
			await inspect("pending-long", pending, B);
		},
		{ keep: true },
	);
	if (proof) {
		await pendingCase(
			"pending-cue-reveal",
			async () => {
				// Check the manual cue independently from the expansion that must work
				// without it, and only reopen after another deliberate gesture.
				await click(`${ASK} ${OPEN}`);
				await inspect("pending-cue-b", pending, B, { reveal: true });
			},
			{ keep: true },
		);
		await pendingCase(
			"pending-cue-dismiss",
			async () => {
				await click(proof.canvasClose);
				await until(
					async () => !(await dom()).canvas,
					"manual reveal did not close",
				);
				await passive("pending-cue-dismissed");
			},
			{ keep: true },
		);
	}
	await pendingCase(
		"pending-minimize",
		async () => {
			await click(`${ASK} [data-lo-ask-bar-minimize]`);
			await until(
				() =>
					ui(
						`document.querySelector(${q(ASK)})?.querySelector('[data-lo-ask-bar-collapse]')?.getBoundingClientRect().height===0`,
					),
				"minimized Ask transition did not finish",
			);
			await geometry(`${prefix}-pending-minimized`, { expand: EXPAND });
			await passive("pending-minimized");
			await frame(`${prefix}-pending-minimized`);
		},
		{ keep: true },
	);

	await pendingCase(
		"pending-held-begin-typing",
		async () => {
			// Hold only the real begin reply. Require the expansion alone to start it
			// before typing, then send physical input to the very same field across it.
			if (proof) await proof.arm("begin");
			await click(EXPAND);
			if (proof) await proof.nextBegin(attempts);
			await click(OTHER);
			await until(
				() =>
					ui(`document.activeElement===document.querySelector(${q(FIELD)})`),
				"Other did not receive focus",
			);
			await ui("window.__askOther=document.activeElement;true");
			await type("pause", "pause");
			assert.equal((await dom()).canvas, false);
			await geometry(`${prefix}-pending-typing`, {
				ask: ASK,
				field: FIELD,
				submit: SUBMIT,
			});
			await frame(`${prefix}-pending-typing`);
			if (proof) {
				await proof.release("begin");
				await until(
					async () => (await exact(B)) && !(await state()).handoffPending,
					"explicit expansion did not reveal existing B",
				);
			}
		},
		// No resync: the begin this case starts is deliberately counted by the NEXT
		// case's inspect(reveal), so `attempts` lags the real count by one here.
		{ keep: true, resync: false },
	);
	await pendingCase(
		"pending-other-draft",
		async () => {
			await type(" here", answer);
			await inspect("pending-other-submit", pending, B, {
				reveal: true,
				draft: answer,
			});
		},
		{ keep: true },
	);
	await pendingCase("pending-submit", async () => {
		assert(
			!fixture.requests.some((r) => r.path.endsWith("/answers")),
			"answer before Submit",
		);
		fixture.expectHandoffAnswer(pending, answer);
		await click(SUBMIT);
		await until(
			async () =>
				fixture.requests.some((r) => r.acceptedHandoffAnswer) &&
				!(await dom()).ask,
			"normal Submit did not settle the exact synthetic Other answer",
		);
		await paint();
		await unchanged();
		const submitted = await dom();
		record(`${prefix}-submitted`, {
			askId: pending.ask_id,
			dom: submitted,
			native: await see(),
		});
		// The reason to split the compact row can end with the Ask; record the
		// resulting layout before closing via the Canvas's own, non-inert strip.
		await frame(`${prefix}-after-submit`, proof && submitted.canvas ? B : null);
		if (proof && submitted.canvas) await click(proof.canvasClose);
		await until(
			async () => !(await dom()).canvas,
			"Canvas stayed open before stack case",
		);

		await geometry(`${prefix}-after-submit-closed`, { composer: COMPOSER });
		await unchanged();
	});

	await pendingCase(
		"stack-setup",
		async () => {
			// Temporarily prepare A through the same product hand-over as B. Restore
			// user ownership before Notifications and the independent R4 proof.
			await browser("handOver", A.tab, SESSION);
			owners = await authority();
			expectedA = await allocation(A);
			if (proof)
				assert(
					expectedA?.origin === new URL(A.url).origin &&
						BROWSER_HANDOFF_KEY.test(expectedA.key) &&
						expectedA.key !== originalB.key,
				);
			first = makeAsk("stack-1", B);
			second = makeAsk("stack-2", A, expectedA);
			stack = [first, second];
			assert(post(stack, "replace").delivered > 0);
			await showAsk("stack-1");
			await passive("stack-replacement");
			await inspect("stack-before", first, B, { controls: { next: NEXT } });
		},
		{ keep: true },
	);
	await pendingCase(
		"stack-steps",
		async () => {
			const step = async (label, selector, key, ask, target, other) => {
				if (key) {
					await aim(selector);
					assert((await see()).ownerFocused);
					await osKey(`key code ${key}`);
				} else await click(selector);
				await showAsk(ask === first ? "stack-1" : "stack-2");
				await inspect(label, ask, target, {
					reveal: true,
					controls: { returnStep: other },
				});
			};
			await step("stack-next-a", NEXT, null, second, A, PREV);
			await step("stack-left-b", PREV, 123, first, B, NEXT);
			await step("stack-right-a", NEXT, 124, second, A, PREV);
			await step("stack-prev-b", PREV, null, first, B, NEXT);
		},
		{ keep: true },
	);
	if (proof) {
		await pendingCase(
			"stack-dismissed",
			async () => {
				await click(proof.canvasClose);
				await until(
					async () => !(await dom()).canvas,
					"stack Canvas did not close",
				);
				const replay = post(stack, "replace");
				await until(
					async () =>
						(await proof.stream()).some(
							(f) =>
								f.type === "frontend.replace" && f.sequence === replay.sequence,
						),
					"stack replacement not observed",
				);
				await passive("stack-dismissal-and-replace");
				await inspect("stack-dismissed", first, B, {
					controls: { next: NEXT },
				});
			},
			{ keep: true },
		);
		await pendingCase(
			"stack-withdrawn",
			async () => {
				// The selected Ask disappears while its successful reservation is in
				// flight. Neither the stale A nor the passively restored B may surface.
				await proof.arm("begin");
				await click(NEXT);
				await showAsk("stack-2");
				const sequence = await proof.nextBegin(attempts++);
				const cut = (await proof.attachments()).length;
				post(first, "replace");
				await showAsk("stack-1");
				await proof.stage(sequence, "cancel");
				await proof.release("begin");
				assert.equal(
					(await proof.stage(sequence, "deliver-begin")).outcome,
					true,
				);
				await passive("stack-stale-cancelled");
				assert.equal((await state()).handoffPending, false);
				assert(
					!(await proof.attachments())
						.slice(cut)
						.some((event) => event.name === "addChildView"),
				);
				await inspect("stack-withdrawn", first, B);
			},
			{ keep: true },
		);
	}
	await pendingCase(
		"stack-late-metadata",
		async () => {
			// The selected step can precede its metadata. Preserve the id and stamp,
			// and introduce only the missing hint after the explicit selection.
			if (!proof) post(first, "replace");
			await until(
				() => ui(`document.querySelector(${q(NEXT)})?.disabled`),
				"old second step remained selectable",
			);
			const late = makeAsk("stack-late", A, expectedA);
			post([first, { ...late, browser_handoff: undefined }], "replace");
			await showAsk("stack-1");
			await click(NEXT);
			await showAsk("stack-late");
			await passive("stack-awaiting-metadata");
			assert.equal(await painted(`${ASK} ${OPEN}`), false);
			await frame(`${prefix}-stack-awaiting-metadata`);
			assert(post([first, late], "replace").delivered > 0);
			await inspect("stack-late-a", late, A, {
				reveal: true,
				controls: { prev: PREV },
			});
			if (proof) {
				await click(proof.canvasClose);
				await until(
					async () => !(await dom()).canvas,
					"late Canvas did not close",
				);
				await passive("stack-late-closed");
			}
		},
		{ keep: true },
	);
	await pendingCase("stack-restore", async () => {
		await browser("revokeHandOver", A.tab);
		expectedA = undefined;
		owners = original;
		await unchanged();
	});
}

async function driveCandidate({ A, B, setup }) {
	const {
		mainEval,
		ui,
		w,
		browser,
		state,
		dom,
		navigate,
		click,
		frame,
		record,
		osKey,
		paint,
		aim,
		chat,
		pageJs,
		exact,
		makeAsk,
		showAsk,
		post,
		see,
		pages,
		painted,
		fixture,
		captureFailure,
	} = setup;
	// The ordinary dock moves the strip into the header and removes the
	// workspace trigger. This is the actual pane close in both strip positions.
	const canvasClose = "[data-right-canvas-close]";
	const trace = () => mainEval("return __askNative.events;");
	const beginCount = async () =>
		(await trace()).filter((e) => e.stage === "before-begin").length;
	const arm = (...stages) =>
		mainEval(`__askNative.arm(...${q(stages)});return true;`);
	const release = (stage) =>
		mainEval(`__askNative.release(${q(stage)});return true;`);
	const stage = (seq, name) =>
		until(
			async () =>
				(await trace()).find((e) => e.sequence === seq && e.stage === name),
			`real IPC sequence ${seq}: stage ${name} did not arrive`,
		);
	const receipt = async () => ({
		dom: await dom(),
		native: await see(),
		active: (await state()).activeTabId,
		attempts: await beginCount(),
	});
	const nextBegin = async (start) => {
		const event = await until(
			async () => (await trace()).filter((e) => e.stage === "begin")[start],
			"real begin reply did not arrive",
		);
		assert.equal(event.outcome, true, "native begin refused the actual Ask");
		return event.sequence;
	};
	const noBegin = async (label, count, expectedCanvas) => {
		await paint();
		const after = await receipt();
		record(label, after);
		assert.equal(after.attempts, count, `${label}: a new begin reached main`);
		assert.equal(
			after.dom.selectedCanvas,
			expectedCanvas,
			`${label}: deliberate selection changed`,
		);
		assert(
			!after.native.views.some((view) => view.id === B.id && view.shown),
			`${label}: B became visible`,
		);
	};
	const hasCanvasB = async () =>
		(await dom()).selectedCanvas === `browser:${B.tab}` &&
		(await exact(B)) &&
		(await state()).handoffPending === false;
	const attachments = () => mainEval("return __askNative.attachments;");
	const stream = () => mainEval("return __askNative.stream;");
	const deltaCount = async (sequence) =>
		(await stream()).filter(
			(frame) =>
				frame.sequence === sequence && frame.type === "frontend.update",
		).length;
	const currentCounters = async () => ({
		ownerZoom: await mainEval(`${w}return w.webContents.getZoomFactor();`),
		u: await mainEval(
			`return ${q([A.id, B.id])}.map(id=>{const c=E.webContents.fromId(id);return {id,url:c.getURL(),zoom:c.getZoomLevel(),...__askNative.runs[id]};});`,
		),
		requests: pages.map((page) => page.requests()),
	});
	const revs = async () => ({
		counters: await currentCounters(),
		tabIds: (await state()).tabs.map((t) => t.tabId).sort(),
	});
	const selectRouteA = async () => {
		await navigate("/browser");
		await click(browserTab(A));
		await until(() => exact(A), "normal tab selection did not present A");
	};
	const openCanvasA = async () => {
		if (!(await painted(canvasClose))) {
			const reopen = '[data-workspace-canvas-action="reopen"]';
			if (await painted(reopen)) await click(reopen);
			else {
				await click('[data-workspace-canvas-action="launcher"]');
				await click(
					'[data-workspace-canvas-menu] [data-canvas-launcher-item="browser"]',
				);
			}
		}
		await click(selected(A));
		await until(async () => {
			const d = await dom();
			return (
				d.strip === "header" &&
				!d.besideAsk &&
				!d.inert &&
				!d.scrim &&
				d.selectedCanvas === `browser:${A.tab}` &&
				(await painted(selected(B))) &&
				(await exact(A))
			);
		}, "ordinary dock did not present A with both session tabs in the strip");
	};

	// The one place this script re-activates the owner after minimizing it: the
	// normal path and recovery restore the very same way (no other focus call).
	const restoreOwner = () =>
		mainEval(
			`${w}w.restore();E.app.focus({steal:true});w.focus();return true;`,
		);
	// True from just before this script minimizes the owner until it has seen it
	// foreground again, so recovery restores only what this script hid.
	const hidden = { minimized: false };
	// Inputs a LATER block reads from an earlier one. They are declared here, not
	// inside the block that fills them, so a failed block cannot take its
	// successors' inputs with it. On the all-pass path every one is assigned
	// before its first read, exactly as when these were block-scoped consts.
	let live; // the fresh Ask delivery that close-and-replay replays
	let afterFresh; // begin count after the fresh handoff
	let notif; // the Notifications Ask both Notifications blocks open
	let notificationId;
	let row; // its Notifications row selector
	let staleA; // A's real permission request, held across R4
	let begin; // begin count when the last attempt was armed
	let seq; // that attempt's real IPC sequence

	// Best effort, between blocks only: undo what a failed block can leave behind
	// that would make EVERY later block fail for the wrong reason. It never
	// retries or re-asserts what the failed block was checking. `keep` is for a
	// block whose successor continues from its exact state (a measuring step
	// failing after the app got where the next block expects it): then only the
	// infrastructure is repaired and the product state is left untouched.
	const recover = async ({ keep = false, resync, progress } = {}) => {
		// The runner abandons a recovery that outlives its deadline: it keeps the
		// gaps found so far (`progress.gaps`) and flips `cancelled`, after which no
		// further step may start, so a stalled recovery cannot keep acting on the
		// app while the next block runs.
		const gaps = progress?.gaps ?? [];
		const attempt = async (step, run) => {
			if (progress?.cancelled) return;
			try {
				await run();
			} catch (error) {
				gaps.push({
					step,
					message: String(error?.message ?? error).split("\n", 1)[0],
				});
			}
		};
		// A held real handler would otherwise stay deadlocked in the main process.
		await attempt("release-holds", () =>
			mainEval("return __askNative.releaseAll();"),
		);
		if (hidden.minimized)
			await attempt("restore-window", async () => {
				await restoreOwner();
				if (progress?.cancelled) return;
				await until(
					async () => (await see()).foreground && (await dom()).hasFocus,
					"foreground restoration not observed",
				);
				if (progress?.cancelled) return;
				hidden.minimized = false;
			});
		// A released begin can still attach its view and open the Canvas; let main
		// finish before the next block reads the product.
		await attempt("settle-handoff", () =>
			until(
				async () => !(await state()).handoffPending,
				"a released handoff stayed pending",
			),
		);
		if (resync) await attempt("resync-attempts", resync);
		if (keep) return gaps;
		await attempt("clear-asks", async () => {
			post(null, "replace");
		});
		await attempt("owner-chat", () => chat());
		await attempt("asks-cleared", () =>
			until(
				async () => !(await dom()).ask,
				"fixture withdrawal did not clear the previous Ask",
			),
		);
		await attempt("close-canvas", async () => {
			if (!(await painted(canvasClose))) return;
			if (progress?.cancelled) return;
			await click(canvasClose);
			if (progress?.cancelled) return;
			await until(
				async () => !(await dom()).canvas,
				"recovery could not close the Canvas",
			);
		});
		return gaps;
	};
	const { block, finish } = createBlockRunner({
		capture: (name) => captureFailure(name),
		recover,
		record,
		// One heartbeat per block, so the Actions log shows progress even if the
		// artifacts of a stalled run are never uploaded.
		log: (line) => console.log(line),
	});

	await block(
		"fresh-arrival",
		async () => {
			// Seed *before* entry, not just a replacement after mount. Confirm actual
			// hydration on the wire as well as the visible Ask and absence of IPC.
			const initial = await beginCount();
			const hydration = post(makeAsk("mount"), "replace");
			await chat();
			await showAsk("mount");
			await until(
				async () =>
					(await stream()).some(
						(f) => f.sequence === hydration.sequence && f.type === "snapshot",
					),
				"primary stream did not hydrate the already-pending Ask",
			);
			await noBegin("mount-hydration", initial, null);
			await frame("candidate-chat-hydrated");
			await click(COMPOSER);
			post(makeAsk("snapshot"), "replace");
			await showAsk("snapshot");
			await noBegin("snapshot-replace", initial, null);
			await frame("candidate-chat-before");
			post(null, "replace");
			await until(
				async () => !(await dom()).ask,
				"fixture withdrawal did not clear the previous Ask",
			);
			await click(COMPOSER);
			assert((await dom()).composerFocus && (await see()).ownerFocused);
			await osKey('keystroke "before"');
			await until(
				async () => (await dom()).composer === "before",
				"real OS typing baseline did not reach the same composer",
			);
			const noNavigation = await revs();
			const foreground = makeAsk("foreground");
			// Keep the React-owned node in its own realm; CDP returns by value.
			await ui(
				`window.__askComposer=document.querySelector(${q(COMPOSER)});true`,
			);
			live = post(foreground, "live");
			assert(live.delivered > 0);
			await until(
				() => deltaCount(live.sequence),
				"fresh Ask delta was not forwarded to the real renderer",
			);
			await showAsk("foreground");
			await until(
				hasCanvasB,
				"fresh foreground owner delta did not present exact existing B in Canvas",
			);
			assert.equal((await beginCount()) - initial, 1);
			assert.equal(
				await ui(
					"document.activeElement===window.__askComposer && window.__askComposer.isConnected && document.hasFocus()",
				),
				true,
				"handoff took keyboard ownership or remounted composer",
			);
			assert((await see()).ownerFocused, "native owner lost focus at handoff");
			await osKey('keystroke "after"');
			await until(
				async () => (await dom()).composer === "beforeafter",
				"real OS typing no longer reached the same composer",
			);
			assert.deepEqual(
				(await trace())
					.filter((event) => event.stage === "present")
					.map((event) => event.outcome),
				[true],
			);
			const freshAttachments = (await attachments()).filter(
				(event) => event.id === B.id,
			);
			assert.deepEqual(
				freshAttachments,
				[{ name: "addChildView", id: B.id }],
				"fresh handoff did not attach B exactly once",
			);
			await click(`${ASK} [data-ask-option="Staging"]`);
			await until(
				async () => (await dom()).answer,
				"answer selection did not leave a usable final answer control",
			);
			assert.deepEqual(
				await revs(),
				noNavigation,
				"chat handoff created or navigated a tab",
			);
		},
		{ keep: true },
	);
	await block(
		"fresh-layout",
		async () => {
			assert(
				(await dom()).besideAsk,
				"fresh Ask was not in compact split mode",
			);
			const favicons = await until(async () => {
				const s = await state();
				const tabs = Array.isArray(s?.tabs) ? s.tabs : [];
				const tabA = tabs.find((item) => item.tabId === A.tab);
				const tabB = tabs.find((item) => item.tabId === B.tab);
				const digestA = faviconDigest(tabA?.favicon);
				const digestB = faviconDigest(tabB?.favicon);
				return digestA.faviconPresent &&
					digestB.faviconPresent &&
					digestA.faviconHash !== digestB.faviconHash
					? { A: digestA, B: digestB }
					: null;
			}, "candidate tabs A and B did not publish distinct main-owned PNG favicons");
			const cueFavicon = await until(
				() =>
					ui(`(() => {
						const img = document.querySelector(${q(`${ASK} ${OPEN} [data-lo-ask-browser-favicon]`)});
						if (!img) return null;
						const src = img.getAttribute("src") ?? "";
						if (
							!/^lo-favicon:\/\/[0-9a-f]{32}\/$/.test(src) &&
							!src.startsWith("data:image/png;base64,")
						) {
							return null;
						}
						if (!img.complete || img.naturalWidth <= 0) return null;
						return { rendered: true, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
					})()`),
				"candidate Ask handoff cue did not render its main-owned PNG favicon",
			);
			record("candidate-favicons", { ...favicons, cue: cueFavicon });
			await setup.geometry(
				"candidate-chat-live-ask-canvas-b",
				{ cue: `${ASK} ${OPEN}`, marker: marker(selected(B)), submit: SUBMIT },
				B,
			);
			await frame("candidate-chat-live-ask-canvas-b", B);
			record("fresh-chat", await receipt());
		},
		{ keep: true },
	);

	await block("close-and-replay", async () => {
		await click(canvasClose);
		await until(
			async () => !(await dom()).canvas,
			"closing Canvas did not unmount browser",
		);
		afterFresh = await beginCount();
		const beforeReplay = await deltaCount(live.sequence);
		const replay = fixture.replayHandoff();
		assert(replay.delivered > 0);
		assert.equal(replay.sequence, live.sequence);
		await until(
			async () => (await deltaCount(live.sequence)) > beforeReplay,
			"exact stale Ask delta was not forwarded to the real renderer",
		);
		await noBegin("canvas-dismissal-and-exact-replay", afterFresh, null);
		await frame("candidate-chat-dismissed-replay");
	});

	await block("background-ask", async () => {
		// No second window or foreign app is driven: minimize this very window and
		// observe its real visibility/focus loss before the fresh delta is served.
		// close-and-replay sets this; if it failed early, baseline from here so the
		// no-new-begin check below still means something.
		afterFresh ??= await beginCount();
		post(null, "replace");
		await until(
			async () => !(await dom()).ask,
			"Ask withdrawal before background test not rendered",
		);
		hidden.minimized = true;
		await mainEval(`${w}w.minimize();return true;`);
		await until(
			async () => !(await see()).foreground && !(await dom()).hasFocus,
			"could not establish genuine background app state",
		);
		assert(post(makeAsk("background"), "live").delivered > 0);
		// The maintained chat DOM can fold the frame while backgrounded. Do not
		// restore until the new question is observable on that same owner.
		await showAsk("background");
		await restoreOwner();
		await until(
			async () => (await see()).foreground && (await dom()).hasFocus,
			"foreground restoration not observed",
		);
		hidden.minimized = false;
		await noBegin("background-live-ask", afterFresh, null);
	});

	await block("pending-chain", () =>
		drivePending(
			{ A, B, setup },
			{
				afterFresh,
				revs,
				beginCount,
				noBegin,
				nextBegin,
				stage,
				arm,
				release,
				stream,
				attachments,
				canvasClose,
				block,
			},
		),
	);

	await block(
		"notifications-row",
		async () => {
			// Exercise each button separately with A selected first. Compare the same
			// native child id and both servers' counters, not merely the /browser hash.
			notif = makeAsk("notifications");
			post(notif, "replace");
			notificationId = `ask:${SESSION}:${notif.ask_id}`;
			await selectRouteA();
			row = await setup.showWaiting(notificationId);
			// The toolbar refreshes the reel, not the independently polled Ask
			// aggregate. The live button needs both; do not conflate their failures.
			await until(
				() =>
					fixture.requests.some(
						(r) => r.authenticated && r.handoffAskIds?.includes(notif.ask_id),
					),
				"aggregate did not publish the notification Ask",
			);
			await until(
				() => painted(`${row} ${OPEN}`),
				"notification row handoff door not actionable",
			);
			await setup.geometry(
				"candidate-notifications-row-before",
				{ cue: `${row} ${OPEN}` },
				B,
			);
			await frame("candidate-notifications-row-before");
			const network = await revs();
			await click(`${row} ${OPEN}`);
			await until(
				async () =>
					(await dom()).hash === "#/browser" &&
					(await dom()).browser &&
					(await exact(B)) &&
					!(await state()).handoffPending,
				"notification row did not present B on full Browser",
			);
			assert.deepEqual(
				await revs(),
				network,
				"notification handoff created or navigated a tab",
			);
			await setup.geometry(
				"candidate-notifications-row-browser-b",
				{ marker: marker(browserTab(B)) },
				B,
			);
			await frame("candidate-notifications-row-browser-b", B);
			record("notifications-row", {
				...(await receipt()),
				target: await setup.documentIdentity(B),
			});
		},
		{ keep: true },
	);
	await block("notifications-detail", async () => {
		await selectRouteA();
		row = await setup.showWaiting(notificationId);
		const detail = await setup.openDetail(row, notif);
		const detailOpen = `${detail} [data-lo-ask-row="${notif.ask_id}"] ${OPEN}`;
		await until(
			() => painted(detailOpen),
			"notification detail handoff door not actionable",
		);
		await setup.geometry(
			"candidate-notifications-detail-before",
			{ cue: detailOpen },
			B,
		);
		await frame("candidate-notifications-detail-before");
		const network = await revs();
		await click(detailOpen);
		await until(
			async () =>
				(await dom()).hash === "#/browser" &&
				(await dom()).browser &&
				(await exact(B)) &&
				!(await state()).handoffPending,
			"notification detail did not present B on full Browser",
		);
		assert.deepEqual(
			await revs(),
			network,
			"notification handoff created or navigated a tab",
		);
		await setup.geometry(
			"candidate-notifications-detail-browser-b",
			{ marker: marker(browserTab(B)) },
			B,
		);
		await frame("candidate-notifications-detail-browser-b", B);
		record("notifications-detail", {
			...(await receipt()),
			target: await setup.documentIdentity(B),
		});
	});

	// Require actual native input observations; no synthetic before-input-event.

	const chord = async (key) => {
		const n = await mainEval("return __askNative.keys.length;");
		await osKey(`keystroke ${q(key)} using {command down}`);
		return until(
			async () =>
				(await mainEval(`return __askNative.keys.slice(${n});`)).find(
					(e) => e.key === key,
				),
			`no native before-input-event for Cmd+${key}`,
		);
	};
	const pageFocus = async (tab) => {
		const { presentation } = await state();
		assert.equal(presentation?.tabId, tab.tab);
		await browser("focusPage", presentation);
		await until(async () => {
			const n = await see();
			return (
				n.focused === tab.id ||
				n.views.some((v) => v.id === tab.id && v.focused)
			);
		}, `no native focus on ${tab.name}`);
	};
	// Pass userGesture=true so Chromium's History Manipulation Intervention does
	// not mark the synthetic pushState entry skippable on native Cmd+[ back.
	const prepareHistory = (tab) =>
		pageJs(
			tab,
			"history.pushState(null,'',location.pathname+'?history=second');true",
			true,
		);
	const zoomUserA = async (before) => {
		assert.equal((await state()).pageControls.zoomAllowed, true);
		assert.equal((await chord("=")).id, A.id);
		const after = await until(async () => {
			const now = await currentCounters();
			return now.u[0].zoom > before.u[0].zoom && now;
		}, "normal Cmd+= did not zoom the focused user page");
		assert.deepEqual(after, {
			...before,
			u: [{ ...before.u[0], zoom: after.u[0].zoom }, before.u[1]],
		});
		return after;
	};
	const normalShortcuts = async (
		tab,
		index,
		label,
		historyPrepared = false,
	) => {
		await pageFocus(tab);
		const other = index === 0 ? 1 : 0;
		if (!historyPrepared) await prepareHistory(tab);
		await until(
			async () =>
				(await currentCounters()).u[index].url.endsWith("?history=second"),
			"owned page did not acquire a real back item",
		);
		const before = await currentCounters();
		assert.equal((await chord("[")).id, tab.id);
		const afterBack = await until(async () => {
			const now = await currentCounters();
			return (
				now.u[index].url === tab.url &&
				now.u[index].nav > before.u[index].nav &&
				now
			);
		}, "normal Cmd+[ did not move the focused native page");
		assert.equal((await chord("r")).id, tab.id);
		const afterReload = await until(async () => {
			const now = await currentCounters();
			return (
				now.u[index].finish > afterBack.u[index].finish &&
				now.requests[index] === afterBack.requests[index] + 1 &&
				now
			);
		}, "normal Cmd+R did not load the focused native page once");
		let after;
		let zoomRefusal;
		if (tab === A) after = await zoomUserA(afterReload);
		else {
			// PageControls.zoom intentionally refuses agent-owned pages. Prove
			// delivery by a *fresh* refusal, not just the absence of movement.
			const { pageControls } = await state();
			assert.equal(pageControls.zoomAllowed, false);
			assert.equal(pageControls.notice, null);
			assert.equal((await chord("=")).id, B.id);
			zoomRefusal = await until(async () => {
				const s = await state();
				return s.presentation?.tabId === B.tab && s.pageControls.notice;
			}, "acknowledged B did not receive the native zoom command");
			assert.equal(zoomRefusal, "Zoom is off for tabs an agent is driving");
			after = await currentCounters();
			assert.deepEqual(after, afterReload);
		}
		assert.deepEqual(after.u[other], before.u[other]);
		assert.equal(after.requests[other], before.requests[other]);
		assert.equal(after.ownerZoom, before.ownerZoom);
		record(label, {
			before,
			afterBack,
			afterReload,
			after,
			zoomRefusal,
			native: await see(),
		});
	};

	const mediaState = (tab) => pageJs(tab, "window.mediaState");
	const requestMedia = (tab) => pageJs(tab, "window.requestSyntheticCamera()");

	await block("os-keys-user-page", async () => {
		await selectRouteA();
		await normalShortcuts(A, 0, "actionable-a-os-keys-before");
	});
	await block(
		"r4-docked",
		async () => {
			await chat();
			// Every UX case above ran in the candidate's compact 900px window (see
			// WINDOW_SIZE). R4 instead needs ordinary A AND B's Ask actionable together:
			// an unrelated compact sheet must inert chat, and the Canvas must DOCK. Fit
			// the real 1280 CSS-px desktop layout (sidebar and Canvas both docked) to the
			// runner's work area (1024 in run 49502386103) using only shell zoom;
			// browser/index.ts creates each native page in isolated zoom mode.
			const compact = await currentCounters();
			const layout = await mainEval(`${w}
		const bounds = w.getBounds();
		const area = E.screen.getDisplayMatching(bounds).workArea;
		const width = Math.min(area.width, 1280);
		w.setBounds({...bounds, x:area.x, width});
		w.webContents.setZoomFactor(width / 1280);
		return {area, bounds:w.getBounds(), zoom:w.webContents.getZoomFactor()};`);
			await paint();
			assert.deepEqual(await currentCounters(), {
				...compact,
				ownerZoom: layout.zoom,
			});
			const { tabs } = await state();
			for (const tab of [A, B]) {
				const current = tabs.find((t) => t.tabId === tab.tab);
				assert.equal(current?.sessionId, SESSION);
				assert.equal(current.owner, tab === A ? "user" : "agent");
				assert.equal(current.handedOver, tab === B);
			}
			await openCanvasA();
			record("r4-docked", { layout, dom: await dom(), native: await see() });
		},
		{ keep: true },
	);
	await block(
		"r4-permission-setup",
		async () => {
			// A no-op history command would be a false negative with a one-entry page.
			// Give BOTH competing tabs a real back item before opening the permission UI.
			await prepareHistory(A);
			await prepareHistory(B);
			assert(
				await mainEval(
					`return ${q([A.id, B.id])}.every(id=>E.webContents.fromId(id).navigationHistory.canGoBack());`,
				),
			);
			const r4 = makeAsk("r4");
			post(r4, "replace");
			await showAsk("r4");
			record(
				"r4-media-safety",
				await mainEval(`return (${armMediaTripwire.toString()})();`),
			);
			await requestMedia(A);
			staleA = await until(async () => {
				const s = await state();
				return (
					s.mediaPermission?.tabId === A.tab &&
					s.mediaPermission.kind === "prompt" &&
					s.presentation &&
					(await painted(BLOCK)) &&
					s
				);
			}, "real A permission carrier not actionable (cannot prove this phase)");
			assert.equal(await mediaState(A), "pending");
			assert.equal(await mediaState(B), "not-requested");
			await setup.geometry(
				"r4-a-permission-actionable-before",
				{ block: BLOCK, cue: `${ASK} ${OPEN}` },
				B,
			);
			await frame("r4-a-permission-actionable-before", A);
			record("r4-permission-before", {
				tab: staleA.mediaPermission.tabId,
				presentation: staleA.presentation,
				callback: await mediaState(A),
			});
			await requestMedia(B); // B's page callback stays held until it is selected and Block is pressed.
			assert.equal(await mediaState(B), "pending");
		},
		{ keep: true },
	);
	await block(
		"r4-held-phases",
		async () => {
			// Each hold gates different production work: logical begin already happened,
			// forwarding is paused, the view is attached, then real confirm is delayed.
			const phases = ["begin", "before-present", "present", "confirm"];
			await arm(...phases);
			begin = await beginCount();
			await click(`${ASK} ${OPEN}`);
			seq = await nextBegin(begin);
			for (const [index, phase] of phases.entries()) {
				const observed = await stage(seq, phase);
				assert.equal(
					observed.outcome,
					phase === "before-present" ? null : true,
				);
				const s = await state();
				assert.equal(
					s.handoffPending,
					true,
					`${phase}: test is not in a real pending main state`,
				);
				assert.equal(s.presentation, null);
				assert.equal(s.mediaPermission, null);
				await paint();
				assert.equal(
					await painted(BLOCK),
					false,
					`${phase}: previous A permission still actionable`,
				);
				const visible = (await see()).views
					.filter((v) => v.shown && [A.id, B.id].includes(v.id))
					.map((v) => v.id);
				assert.deepEqual(visible, index < 2 ? [] : [B.id]);
				const answers = [];
				// These are the actual old chrome callback arguments. Do not turn them
				// into untrusted clicks: that would give the guard a different reason to refuse.
				for (const decision of ["allow", "block"]) {
					answers.push(
						await browser(
							"decideMediaPermission",
							A.tab,
							staleA.mediaPermission.id,
							decision,
							true,
							staleA.presentation,
						),
					);
				}
				assert.deepEqual(answers, [false, false]);
				assert.deepEqual(
					[await mediaState(A), await mediaState(B)],
					["pending", "pending"],
				);
				const before = await currentCounters();
				// Mirror a real OS click on `[Open in browser]`: CDP click did not move
				// AppKit `firstResponder` off A's child view, so detaching A reset it to
				// `NSWindow` and macOS dropped Cmd chords before any `before-input-event`.
				await mainEval(`${w}w.webContents.focus();return true;`);
				await until(
					async () => (await see()).ownerFocused,
					`${phase}: owner webContents did not take native focus before OS chords`,
				);
				const observedKeys = [];
				for (const key of ["[", "r", "="]) observedKeys.push(await chord(key));
				await paint();
				const after = await currentCounters();
				assert.deepEqual(
					after,
					before,
					`${phase}: an OS chord reached the wrong tab`,
				);
				const mediaOSAttempts = await mainEval(
					"return __askNative.mediaOSAttempts;",
				);
				record(`r4-${phase}`, {
					observed,
					visible,
					before,
					after,
					staleAnswers: answers,
					observedKeys,
					mediaOSAttempts,
					native: await see(),
				});
				assert.deepEqual(mediaOSAttempts, []);
				await frame(`r4-${phase}-held`, index < 2 ? null : B);
				await release(phase);
			}
		},
		{ keep: true },
	);
	await block("r4-ordinary-block", async () => {
		await until(
			hasCanvasB,
			"real acknowledgment did not reach the ordinary Canvas",
		);
		await until(
			async () =>
				(await state()).mediaPermission?.tabId === B.tab &&
				(await painted(BLOCK)),
			"ordinary B prompt did not reappear after acknowledgment",
		);
		await setup.geometry(
			"r4-b-permission-actionable-after",
			{ block: BLOCK, marker: marker(selected(B)) },
			B,
		);
		await frame("r4-b-permission-actionable-after", B);
		for (const decision of ["allow", "block"]) {
			assert.equal(
				await browser(
					"decideMediaPermission",
					A.tab,
					staleA.mediaPermission.id,
					decision,
					true,
					staleA.presentation,
				),
				false,
				"an old A callback remained actionable after B was acknowledged",
			);
		}
		assert.deepEqual(
			[await mediaState(A), await mediaState(B)],
			["pending", "pending"],
		);
		await aim(BLOCK);
		await osKey("key code 49"); // actual Space on the product Block button
		await until(
			async () => (await mediaState(B)) === "NotAllowedError",
			"ordinary Block did not reject B's page request",
		);
		assert.equal(
			await mediaState(A),
			"pending",
			"blocking B touched A's pending callback",
		);
		assert.deepEqual(await mainEval("return __askNative.mediaOSAttempts;"), []);
		record("r4-ordinary-block", {
			A: await mediaState(A),
			B: await mediaState(B),
			native: await see(),
		});
		await frame("r4-b-block-rejected", B);
		await normalShortcuts(B, 1, "actionable-b-os-keys-after", true);
		// Bracket the suppressed Cmd+= with a positive user-owned zoom on each
		// side. Do not revoke B or reload A (its media request must survive).
		await openCanvasA();
		await pageFocus(A);
		const beforeZoom = await currentCounters();
		record("actionable-a-zoom-after", {
			before: beforeZoom,
			after: await zoomUserA(beforeZoom),
			native: await see(),
		});
		assert.equal(await mediaState(A), "pending");
	});

	// Now force genuine late replies across two deliberate user cancellations;
	// the original channel still returns its untouched value when released.
	for (const scenario of [
		{
			name: "ask-withdrawal",
			hold: "begin",
			automatic: true,
			expected: `browser:${A.tab}`,
			run: async () => {
				post(null, "replace");
				await until(
					async () => !(await dom()).ask,
					"withdrawn Ask still rendered",
				);
			},
		},
		{
			name: "canvas-selection",
			hold: "before-present",
			run: () => click(selected(A)),
			expected: `browser:${A.tab}`,
			automatic: true,
		},
		{
			name: "canvas-close",
			hold: "confirm",
			run: () => click(canvasClose),
			expected: null,
		},
		{
			name: "conversation-switch",
			hold: "present",
			run: () => chat(ASK_SESSION_IDS[1], true),
			expected: null,
			revisit: true,
		},
	]) {
		await block(`late-reply-${scenario.name}`, async () => {
			await chat();
			await openCanvasA();
			await arm(scenario.hold);
			begin = await beginCount();
			if (scenario.automatic) {
				await setup.geometry(`r4-before-${scenario.name}`, {
					composer: COMPOSER,
				});
				await click(COMPOSER);
				assert(post(makeAsk(scenario.name), "live").delivered > 0);
			} else {
				post(makeAsk(scenario.name), "replace");
				await showAsk(scenario.name);
				await setup.geometry(
					`r4-before-${scenario.name}`,
					{ cue: `${ASK} ${OPEN}` },
					B,
				);
				await click(`${ASK} ${OPEN}`);
			}
			seq = await nextBegin(begin);
			assert.equal(
				(await stage(seq, scenario.hold)).outcome,
				scenario.hold === "before-present" ? null : true,
			);
			const before = await currentCounters();
			await scenario.run();
			await stage(seq, "cancel");
			const attachmentCut = (await attachments()).length;
			await release(scenario.hold);
			const expectRefusedPresent = scenario.hold === "before-present";
			const delivered = expectRefusedPresent
				? "deliver-present"
				: `deliver-${scenario.hold}`;
			assert.equal(
				(await stage(seq, delivered)).outcome,
				!expectRefusedPresent,
			);
			await until(
				async () => !(await state()).handoffPending,
				`${scenario.name} did not cancel reservation`,
			);
			await noBegin(`r4-late-${scenario.name}`, begin + 1, scenario.expected);
			assert.deepEqual(await currentCounters(), before);
			const afterReply = (await attachments()).slice(attachmentCut);
			assert(
				!afterReply.some(
					(event) => event.name === "addChildView" && event.id === B.id,
				),
			);
			assert.equal(await mediaState(A), "pending");
			if (scenario.hold === "begin") {
				assert(
					!(await trace()).some(
						(e) => e.stage === "before-present" && e.sequence === seq,
					),
				);
			}
			if (scenario.expected)
				await until(() => exact(A), "ordinary Canvas state did not restore A");
			await frame(`r4-late-${scenario.name}`, scenario.expected ? A : null);
			if (scenario.revisit) {
				await chat();
				await showAsk(scenario.name);
				await paint();
				assert.equal(
					await beginCount(),
					begin + 1,
					"visiting the prior conversation replayed the cancelled attempt",
				);
				assert(!(await see()).views.some((v) => v.id === B.id && v.shown));
			}
		});
	}
	await block("target-close", async () => {
		// Last, close the exact disposable product tab (not just its Canvas row)
		// while its successful confirm reply is still held. No live tab IDs enter.
		await chat();
		await openCanvasA();
		post(makeAsk("target-close"), "replace");
		await showAsk("target-close");
		await setup.geometry(
			"r4-before-target-close",
			{ cue: `${ASK} ${OPEN}` },
			B,
		);
		await arm("confirm");
		begin = await beginCount();
		await click(`${ASK} ${OPEN}`);
		seq = await nextBegin(begin);
		assert.equal((await stage(seq, "confirm")).outcome, true);
		const beforeTargetClose = await currentCounters();
		const closed = await browser("closeTabs", { mode: "ids", tabIds: [B.tab] });
		assert.deepEqual(
			closed.tabs
				.filter((tab) => [A.tab, B.tab].includes(tab.tabId))
				.map((tab) => tab.tabId),
			[A.tab],
		);
		await until(
			() => mainEval(`return !E.webContents.fromId(${B.id});`),
			"B's owned webContents survived the explicit close",
		);
		const attachmentCut = (await attachments()).length;
		await release("confirm");
		assert.equal((await stage(seq, "deliver-confirm")).outcome, true);
		await paint();
		assert.equal((await state()).handoffPending, false);
		assert(
			!(await attachments())
				.slice(attachmentCut)
				.some((event) => event.id === B.id),
		);
		const survivingA = await mainEval(
			`const c=E.webContents.fromId(${A.id});return {id:c.id,url:c.getURL(),zoom:c.getZoomLevel(),...__askNative.runs[c.id]};`,
		);
		assert.deepEqual(survivingA, beforeTargetClose.u[0]);
		assert.deepEqual(
			pages.map((page) => page.requests()),
			beforeTargetClose.requests,
		);
		assert.equal(await mediaState(A), "pending");
		await frame("r4-late-target-closed");
		record("r4-late-target-close", {
			closed: B,
			survivor: survivingA,
			after: await receipt(),
		});
	});
	await block("ipc-ledger", async () => {
		const events = await trace();
		record("native-ipc", events);
		record("native-attachments", await attachments());
		record("main-to-renderer-ask-frames", await stream());
		assert.equal(
			events.filter((e) => e.stage === "before-begin").length,
			begin + 1,
		);
	});
	finish();
}
