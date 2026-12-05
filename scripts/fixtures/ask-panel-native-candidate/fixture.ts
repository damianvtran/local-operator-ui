import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserWindow, WebContentsView, app, session } from "electron";
import {
	ATTEST_DEBUG_SWITCHES,
	attestAutomationRefusal,
} from "../../../src/main/app-attest";
import { ASK_PANEL_NAVIGATION_SUBMIT } from "../../../src/main/ask-panel-form";
import {
	type AskPanelCaptureFailure,
	openInertAskPanel,
} from "../../../src/main/ask-panel-native";
import { launchEnv } from "../../../src/main/backend/launch-env";

const FIXTURE_TOKEN = /^native-ask-fixture-[0-9a-f-]+$/;
const NONCE_INPUT = /name="nonce" value="([a-f0-9-]+)"/;
const PROFILE_PATHS = ["userData", "sessionData"] as const;

function assertPrivateDirectory(path: string): void {
	assert.equal(realpathSync(path), path);
	const stat = lstatSync(path);
	assert(stat.isDirectory() && stat.uid === process.getuid?.());
	assert.equal(stat.mode & 0o077, 0);
}

function assertEffectiveProfile(profile: string): void {
	assertPrivateDirectory(profile);
	for (const name of PROFILE_PATHS) assert.equal(app.getPath(name), profile);
}

// This entry exists only in the explicitly built candidate, not a launch flag
// usable in the product. Refuse before importing the app if scope is not the
// candidate supervisor's throwaway profile and explicitly selected fake daemon.
function isolatedRoot(): string {
	const root = launchEnv.LOCAL_OPERATOR_UI_ASK_PANEL_CANDIDATE_ROOT;
	assert(root);
	assertPrivateDirectory(root);
	const backend = new URL(launchEnv.LOCAL_OPERATOR_UI_ATTACH_BACKEND_URL ?? "");
	assert(!app.isPackaged && process.platform === "darwin");
	assert.equal(realpathSync(process.cwd()), root);
	assert(!existsSync(join(root, ".env")));
	for (const [value, leaf] of [
		[launchEnv.HOME, "home"],
		[launchEnv.LOCAL_OPERATOR_CONFIG_DIR, "config"],
		[launchEnv.LOCAL_OPERATOR_LOG_DIR, "logs"],
	] as const) {
		assert.equal(realpathSync(value ?? ""), join(root, leaf));
	}
	assert.deepEqual(
		process.argv.filter((arg) => arg.startsWith("--window-mode")),
		["--window-mode=headless"],
	);
	assert(app.commandLine.hasSwitch("use-mock-keychain"));
	assert.equal(launchEnv.LOCAL_OPERATOR_UI_TELEMETRY, "off");
	assert.equal(launchEnv.LOCAL_OPERATOR_NO_NOTIFICATIONS, "1");
	assert.equal(launchEnv.VITE_DISABLE_BACKEND_MANAGER, "true");
	assert.equal(
		attestAutomationRefusal({ argv: process.argv, env: launchEnv }),
		null,
	);
	// Chromium also has effective switches that Node's argv may not show.
	assert(!app.commandLine.hasSwitch("user-data-dir"));
	assert(
		!ATTEST_DEBUG_SWITCHES.some((flag) =>
			app.commandLine.hasSwitch(flag.slice(2)),
		),
	);
	assert(
		!Object.keys(launchEnv).some(
			(key) => key.startsWith("CMUX_") || key.startsWith("LOP_"),
		),
	);
	assert(
		backend.protocol === "http:" &&
			backend.hostname === "127.0.0.1" &&
			backend.port &&
			backend.port !== "1111" &&
			backend.port !== "8080" &&
			backend.href === `${backend.origin}/`,
	);
	assert.equal(launchEnv.VITE_LOCAL_OPERATOR_API_URL, backend.origin);
	assert(FIXTURE_TOKEN.test(launchEnv.LOCAL_OPERATOR_DESKTOP_TOKEN ?? ""));

	// The scratch-profile switch is itself a driver marker. Isolate this
	// alternate entry with Electron's path API, not by hiding a launch fact.
	// Bind sessionData too: Chromium's session storage has its own path key
	// and must be set before ready; the app's lock uses userData on import.
	const profile = join(root, "profile");
	assertPrivateDirectory(profile);
	assert(!app.isReady() && !app.hasSingleInstanceLock());
	for (const name of PROFILE_PATHS) app.setPath(name, profile);
	assertEffectiveProfile(profile);
	return root;
}

function preflight(): string {
	try {
		return isolatedRoot();
	} catch {
		// The synchronous main entry runs before Electron's browser message loop,
		// so its early exit stops evaluation without an uncaught startup dialog.
		// Do not print the launch environment.
		console.error(
			"[ask-panel-candidate] refused: isolated launch contract not met",
		);
		process.exit(2);
	}
}

type InspectStage =
	| "owner-window"
	| "effective-profile"
	| "renderer-bootstrap"
	| "child-mount"
	| "child-frame"
	| "child-session"
	| "child-document"
	| "child-capture"
	| "capture-write"
	| "negative-nav"
	| "receipt-write"
	| "child-close";

type InspectDiagnostic = {
	stage: InspectStage;
	captureFailure?: AskPanelCaptureFailure;
};

async function inspect(
	owner: BrowserWindow,
	root: string,
	diagnostic: InspectDiagnostic,
): Promise<void> {
	assert(!owner.isVisible() && !owner.isFocusable(), "app must stay headless");
	diagnostic.stage = "effective-profile";
	assertEffectiveProfile(join(root, "profile"));
	diagnostic.stage = "renderer-bootstrap";
	assert.equal(
		fileURLToPath(owner.webContents.mainFrame.url),
		join(__dirname, "../renderer/index.html"),
	);
	diagnostic.stage = "child-mount";
	const address = { sessionId: "synthetic-session", askId: "synthetic-ask" };
	const now = Date.now();
	const ask = {
		session_id: address.sessionId,
		ask_id: address.askId,
		status: "open",
		delivered: false,
		created_at: now - 1,
		expires_at: now + 1,
		questions: [
			{
				id: "fixture-choice",
				question: "Which synthetic choice should the panel show?",
				multi: false,
				secret: false,
				options: [{ label: "First choice" }, { label: "Second choice" }],
			},
		],
	};
	const sessions = [{ id: address.sessionId, name: "Synthetic panel fixture" }];
	let reads = 0;
	const panel = await openInertAskPanel(
		owner,
		{
			async readAsks() {
				reads++;
				return { status: 200, body: { result: { asks: [ask] } } };
			},
			async readSessions() {
				return { status: 200, body: { result: { sessions } } };
			},
			nowMs: () => now,
		},
		address,
	);
	assert(panel, "the protected child must mount");
	try {
		// This is main's already attached child, not a driver target or an
		// independent browser. The same document identity must also back the PNG.
		diagnostic.stage = "child-frame";
		const view = owner.contentView.children.at(-1);
		assert(view instanceof WebContentsView);
		const contents = view.webContents;
		assert.equal(contents.id, panel.document.contentsId);
		assert.equal(contents.mainFrame.frameToken, panel.document.frameToken);
		diagnostic.stage = "child-session";
		assert(
			contents.session !== session.defaultSession &&
				!contents.session.isPersistent(),
		);
		assert.deepEqual(contents.session.getPreloadScripts(), []);
		diagnostic.stage = "child-document";
		const url = contents.mainFrame.url;
		assert(url.startsWith("data:text/html;charset=utf-8;base64,"));
		const html = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
		assert.equal(
			createHash("sha256").update(html).digest("hex"),
			panel.document.sha256,
		);
		diagnostic.stage = "child-capture";
		const image = await panel.capture((failure) => {
			diagnostic.captureFailure = failure;
		});
		assert(image, "capture must come from the still-bound child");
		diagnostic.stage = "capture-write";
		writeFileSync(join(root, "ask-panel-child.png"), image.toPNG(), {
			flag: "wx",
		});

		// A main load is a negative control, not a synthetic click. Give it the
		// correct nonce and choice so a wrong payload cannot explain refusal.
		diagnostic.stage = "negative-nav";
		const nonce = html.toString("utf8").match(NONCE_INPUT)?.[1];
		assert(nonce, "the loaded document must contain the fixture nonce");
		const query = new URLSearchParams({ nonce, choice: "0" });
		const failed = await contents
			.loadURL(`${ASK_PANEL_NAVIGATION_SUBMIT}?${query}`)
			.then(
				() => false,
				() => true,
			);
		assert(
			failed && (await panel.observation) === null,
			"main load must not be observed as a submit",
		);
		assert.equal(
			reads,
			1,
			"programmatic navigation must not reach the freshness reread",
		);
		assert(
			!owner.contentView.children.includes(view),
			"refusal revokes the child",
		);
		diagnostic.stage = "receipt-write";
		const receipt = JSON.stringify(
			{
				electron: process.versions.electron,
				document: panel.document,
				viewport: image.getSize(),
				privateSession: true,
				programmaticLoad: "refused",
				canonicalAskReads: reads,
				humanSubmit: "not exercised",
			},
			null,
			2,
		);
		writeFileSync(join(root, "ask-panel-native-receipt.json"), `${receipt}\n`, {
			flag: "wx",
		});
	} finally {
		// Successful cleanup must not replace the stage of a pending failure.
		const inspectedStage = diagnostic.stage;
		diagnostic.stage = "child-close";
		panel.close();
		diagnostic.stage = inspectedStage;
	}
}

const root = preflight();
app.once("browser-window-created", (_event, owner) => {
	owner.webContents.once("did-finish-load", () => {
		const diagnostic: InspectDiagnostic = { stage: "owner-window" };
		void inspect(owner, root, diagnostic).then(
			() => app.quit(),
			(error: unknown) => {
				// Keep the log safe for evidence: even AssertionError can carry
				// document, nonce or profile values. Emit literals, never error fields.
				const errorClass =
					error instanceof assert.AssertionError
						? "ERR_ASSERTION"
						: "fixture_error";
				console.error(
					`[ask-panel-candidate] failed: ${diagnostic.stage} ${errorClass}`,
				);
				// Keep the stage line stable for the supervisor. The extra line is a
				// broker outcome, not a native cause inferred from view geometry.
				if (diagnostic.stage === "child-capture" && diagnostic.captureFailure)
					console.error(
						`[ask-panel-candidate] capture outcome: ${diagnostic.captureFailure}`,
					);
				app.exit(1);
			},
		);
	});
});
