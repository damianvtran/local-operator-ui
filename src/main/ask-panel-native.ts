import { createHash, randomUUID } from "node:crypto";
import { types } from "node:util";
import {
	type BrowserWindow,
	type NativeImage,
	WebContentsView,
	type WebFrameMain,
	app,
	session,
} from "electron";
import {
	ATTEST_DEBUG_SWITCHES,
	attestAutomationRefusal,
	refusalEnv,
} from "./app-attest";
import type { FrozenAskAnswer } from "./ask-attest";
import {
	ASK_PANEL_NAVIGATION_SUBMIT,
	createAskPanelForm,
} from "./ask-panel-form";
import { launchEnv } from "./backend/launch-env";

type NativeDocument = Readonly<{
	ownerId: number;
	contentsId: number;
	frameTreeNodeId: number;
	processId: number;
	frameToken: string;
	sha256: string;
}>;

type NativeObservation = Readonly<{
	document: NativeDocument;
	answer: FrozenAskAnswer;
}>;

export type AskPanelCaptureFailure =
	| "pre-bind"
	| "pre-visibility"
	| "reject"
	| "reject-no-surface"
	| "empty"
	| "post-bind"
	| "post-visibility";

type InertAskPanel = Readonly<{
	document: NativeDocument;
	capture: (
		onFailure?: (failure: AskPanelCaptureFailure) => void,
	) => Promise<NativeImage | null>;
	observation: Promise<NativeObservation | null>;
	close: () => void;
}>;

type FrameNavigation = {
	url: string;
	isMainFrame: boolean;
	isSameDocument: boolean;
	frame: WebFrameMain | null;
	initiator?: WebFrameMain | null;
};

// Reserve before the asynchronous main reads. Do not stack controls or let an
// older document survive while a second candidate is reading its ask.
let active: symbol | undefined;

/**
 * Unwired main-only prototype. It observes a canceled form navigation, not a
 * human gesture or authorization. It never signs, dials, forwards, or exposes
 * a transport, target handle, preload, or IPC verb to any renderer.
 *
 * A partition-scoped POST handler sees a Request, not the exact initiating
 * frame and its navigation in the same observation. Instead, Blink places the
 * choice indices and nonce on the destination of a native GET form. Electron
 * supplies that destination AND the initiator on the owned child's cancelable
 * will-frame-navigate event, before any request. The reserved destination is
 * never served, and this private session also denies network fetches.
 */
export async function openInertAskPanel(
	owner: BrowserWindow,
	host: Parameters<typeof createAskPanelForm>[0],
	address: Parameters<typeof createAskPanelForm>[1],
): Promise<InertAskPanel | null> {
	if (active || owner.isDestroyed() || automationPresent(owner)) return null;
	const lease = Symbol();
	active = lease;
	const release = () => {
		if (active === lease) active = undefined;
	};
	let handedOff = false;
	try {
		const form = await createAskPanelForm(host, address, "navigation");
		if (!form || owner.isDestroyed() || automationPresent(owner)) return null;
		const panel = await mount(owner, form, release);
		handedOff = panel !== null;
		return panel;
	} finally {
		if (!handedOff) release();
	}
}

function automationPresent(owner: BrowserWindow, child?: WebContentsView) {
	const contents = owner.webContents;
	return (
		attestAutomationRefusal({
			argv: process.argv,
			env: refusalEnv(launchEnv, process.env),
		}) !== null ||
		// Chromium's effective switches need not all be in process.argv.
		ATTEST_DEBUG_SWITCHES.some((flag) =>
			app.commandLine.hasSwitch(flag.slice(2)),
		) ||
		contents.isDevToolsOpened() ||
		contents.debugger.isAttached() ||
		(child !== undefined &&
			(child.webContents.isDevToolsOpened() ||
				child.webContents.debugger.isAttached()))
	);
}

async function mount(
	owner: BrowserWindow,
	form: NonNullable<Awaited<ReturnType<typeof createAskPanelForm>>>,
	release: () => void,
): Promise<InertAskPanel | null> {
	// Inject the bytes directly into the fresh top level. No other partition or
	// document has a route to retrieve them. The exact URL includes the bytes of
	// the frozen, single-use document; the hash is just a safe evidence label.
	const bytes = Buffer.from(form.html, "utf8");
	const url = `data:text/html;charset=utf-8;base64,${bytes.toString("base64")}`;
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const privateSession = session.fromPartition(`ask-panel-${randomUUID()}`);
	privateSession.setPermissionRequestHandler((_contents, _permission, reply) =>
		reply(false),
	);
	privateSession.setPermissionCheckHandler(() => false);
	privateSession.on("will-download", (event) => event.preventDefault());
	// Defense in depth for programmatic loadURL (which skips will-frame-
	// navigate) and any subresource that gets past CSP. The only permitted
	// request is the data document itself, which never needs the network.
	privateSession.webRequest.onBeforeRequest((details, reply) =>
		reply({ cancel: details.url !== url }),
	);
	const view = new WebContentsView({
		webPreferences: {
			session: privateSession,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: true,
			allowRunningInsecureContent: false,
			javascript: false,
			devTools: false,
			webviewTag: false,
		},
	});
	const contents = view.webContents;
	const ownerContents = owner.webContents;
	let document: NativeDocument | null = null;
	let started = false;
	let committed = false;
	let attempted = false;
	let closed = false;
	let resolve!: (value: NativeObservation | null) => void;
	const observation = new Promise<NativeObservation | null>((done) => {
		resolve = done;
	});

	function finish(result: NativeObservation | null) {
		if (closed) return;
		closed = true;
		// Revoke synchronously. An Electron callback can drain microtasks before
		// it returns to Chromium, so dispose on the next Node turn instead.
		setImmediate(() => {
			try {
				if (!owner.isDestroyed()) {
					owner.off("closed", close);
					owner.off("resize", resize);
					owner.contentView.removeChildView(view);
				}
				if (!ownerContents.isDestroyed()) {
					ownerContents.off("devtools-opened", close);
					ownerContents.debugger.off("detach", close);
				}
				if (!contents.isDestroyed())
					contents.close({ waitForBeforeUnload: false });
			} finally {
				release();
				resolve(result);
			}
		});
	}

	const close = () => finish(null);
	const resize = () => {
		const { width, height } = owner.contentView.getBounds();
		view.setBounds({ x: 0, y: 0, width, height });
	};

	function top(): WebFrameMain | null {
		if (
			closed ||
			owner.isDestroyed() ||
			contents.isDestroyed() ||
			contents.session !== privateSession ||
			privateSession.isPersistent() ||
			owner.contentView.children.at(-1) !== view ||
			automationPresent(owner, view)
		)
			return null;
		const frame = contents.mainFrame;
		return !frame.detached &&
			frame.parent === null &&
			frame.frames.length === 0 &&
			frame.frameToken &&
			frame.url === url
			? frame
			: null;
	}

	function matches(
		frame: WebFrameMain | null | undefined,
		source: NativeDocument,
	) {
		return (
			frame &&
			!frame.detached &&
			frame.parent === null &&
			frame.url === url &&
			frame.frameTreeNodeId === source.frameTreeNodeId &&
			frame.processId === source.processId &&
			frame.frameToken === source.frameToken
		);
	}

	function isOwnAttempt(event: FrameNavigation) {
		const source = document;
		return (
			!closed &&
			source &&
			view.getVisible() &&
			event.isMainFrame &&
			!event.isSameDocument &&
			// The target may be speculative for a cross-origin navigation. The
			// tree node identifies the destination slot; the *initiator* must
			// name the live source host, its frame token and the exact bytes.
			event.frame?.frameTreeNodeId === source.frameTreeNodeId &&
			event.url.startsWith(`${ASK_PANEL_NAVIGATION_SUBMIT}?`) &&
			matches(top(), source) &&
			matches(event.initiator, source)
		);
	}

	try {
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-attach-webview", (event) => event.preventDefault());
		contents.on("will-redirect", (event) => {
			event.preventDefault();
			close();
		});
		contents.on("did-navigate-in-page", close);
		contents.on("render-process-gone", close);
		contents.once("destroyed", close);
		contents.on("devtools-opened", close);
		contents.debugger.on("detach", close);
		ownerContents.on("devtools-opened", close);
		ownerContents.debugger.on("detach", close);
		contents.on("did-start-navigation", (event) => {
			// Sole exception: main's own initial load, never a reload or a
			// renderer navigation. A frame token alone does not pin a document.
			if (
				!started &&
				event.url === url &&
				event.isMainFrame &&
				!event.isSameDocument &&
				event.initiator == null
			) {
				started = true;
				return;
			}
			if (!isOwnAttempt(event)) close();
		});
		contents.on(
			"did-frame-navigate",
			(_event, destination, _code, _status, isMainFrame) => {
				if (!started || committed || !isMainFrame || destination !== url)
					close();
				else committed = true;
			},
		);
		contents.on("will-frame-navigate", (event) => {
			// No attempted navigation, even a correct one, is allowed to leave.
			event.preventDefault();
			const source = document;
			if (!source || attempted || !isOwnAttempt(event)) return;
			attempted = true;
			void form.consumeNavigation(event.url).then((answer) => {
				// Rereading canonical data yielded to main. A different frame,
				// covering view, debugger or close during that read loses the lease.
				finish(
					answer && matches(top(), source) && view.getVisible()
						? Object.freeze({ document: source, answer })
						: null,
				);
			}, close);
		});
		owner.once("closed", close);
		owner.on("resize", resize);
		view.setVisible(false);
		resize();
		owner.contentView.addChildView(view);
		await contents.loadURL(url);
		const frame = top();
		if (!committed || !frame) {
			close();
			await observation;
			return null;
		}
		const source = Object.freeze({
			ownerId: owner.id,
			contentsId: contents.id,
			frameTreeNodeId: frame.frameTreeNodeId,
			processId: frame.processId,
			frameToken: frame.frameToken,
			sha256,
		});
		document = source;
		view.setVisible(true);
		return Object.freeze({
			document: source,
			async capture(onFailure) {
				// Report the first failed check only after it has refused the image.
				// The fixture cannot turn an outcome into proof or bypass a guard.
				const refuse = (failure: AskPanelCaptureFailure) => {
					onFailure?.(failure);
					return null;
				};
				if (!matches(top(), source)) return refuse("pre-bind");
				if (!view.getVisible()) return refuse("pre-visibility");
				const image = await contents
					.capturePage(undefined, { stayHidden: true })
					.catch((error: unknown): "reject" | "reject-no-surface" =>
						// Electron 45.1.0's dedicated pre-copy rejection. Compare its
						// exact Error message without invoking an accessor or forwarding it.
						types.isNativeError(error) &&
						Object.getOwnPropertyDescriptor(error, "message")?.value ===
							"Current display surface not available for capture"
							? "reject-no-surface"
							: "reject",
					);
				if (typeof image === "string") return refuse(image);
				if (!image || image.isEmpty()) return refuse("empty");
				if (!matches(top(), source)) return refuse("post-bind");
				if (!view.getVisible()) return refuse("post-visibility");
				return image;
			},
			observation,
			close,
		});
	} catch {
		close();
		await observation;
		return null;
	}
}
