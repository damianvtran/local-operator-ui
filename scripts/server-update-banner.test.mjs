/**
 * ONE updating voice per screen, and no red copies of it (server-update banner).
 *
 * WHAT THIS PINS (runtime execution of the real selectors and components, no
 * source-text regexes):
 *  - `chatStatusDisplay` stays `kind: "updating"` (info wash, `role="status"`,
 *    spinner, no Retry/dismiss) across every `connectivityIssue`, `pairing`,
 *    `reconnecting`, `state` and `startup` combination while main's window is open;
 *  - `routeNoticeSentence` never paints red for update-provenance store `error`
 *    (during the window OR stale after close), while non-update errors after close
 *    and legacy-link `routeError` still render;
 *  - `composerSendErrorWithheld` withholds update-episode notices (never popping
 *    on close) and non-update connection stand-down, while genuine non-update
 *    errors still display during an update;
 *  - `undeliveredSuppressedForUpdate` hides update-labelled row lines ONLY while
 *    `serverUpdating` is open, so unresolved unknown-outcome recovery surfaces
 *    honestly once the window closes (never auto-resent, never lost);
 *  - `bannerYieldsToStrip` yields `updating` to the strip when strip is mounted
 *    and keeps the one banner on non-chat routes and `updateStalled` past cap;
 *  - `ChatStatusStripView` renders `updating` as one `role="status"` band with the
 *    `h-7` busy slot (46 px row grammar), the updating sentence and no `<button>`.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const ROOT = process.cwd();
const bundle = await build({
	stdin: {
		contents: [
			'export { t } from "./src/i18n";',
			'export { chatStatusDisplay, chatStatusKey } from "./src/renderer/src/features/chat/chat-status";',
			'export { ChatStatusStripView } from "./src/renderer/src/features/chat/components/chat-status-strip";',
			'export { routeNoticeSentence, composerSendErrorWithheld, undeliveredSuppressedForUpdate, pageLocalUpdateAlertWithheld, sendErrorUpdatingFromOrigin, isChatStripRoute, isUpdateEpisodeNotice } from "./src/renderer/src/features/chat/update-notice";',
			'export { composerNoticeFor } from "./src/renderer/src/features/chat/composer-notice";',
			'export { bannerYieldsToStrip, compatibilityBannerMessageInput, BackendCompatibilityBannerView } from "./src/renderer/src/shared/components/common/backend-compatibility-banner";',
			'export { Alert } from "./src/renderer/src/shared/components/ui/alert";',
			'export { backendCompatibilityMessage } from "./src/renderer/src/shared/api/local-operator/backend-error";',
			'export { isServerUpdatingError } from "./src/renderer/src/shared/api/local-operator/server-updating-error";',
			'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
			'export { retryOfferedForFailureCode } from "./src/renderer/src/features/chat/composer-notice";',
			'export { DESKTOP_REFUSAL_CODE } from "./src/shared/desktop-contract";',
		].join("\n"),
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "cjs",
	jsx: "automatic",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
	define: { "import.meta.env": "{}" },
	loader: { ".css": "empty" },
	logLevel: "silent",
	write: false,
});
const req = createRequire(import.meta.url);
const cjsModule = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	req,
	cjsModule,
	cjsModule.exports,
);
const m = cjsModule.exports;
const {
	t,
	chatStatusDisplay,
	chatStatusKey,
	ChatStatusStripView,
	routeNoticeSentence,
	composerSendErrorWithheld,
	undeliveredSuppressedForUpdate,
	pageLocalUpdateAlertWithheld,
	sendErrorUpdatingFromOrigin,
	isChatStripRoute,
	composerNoticeFor,
	bannerYieldsToStrip,
	compatibilityBannerMessageInput,
	BackendCompatibilityBannerView,
	Alert,
	backendCompatibilityMessage,
	isServerUpdatingError,
	DesktopControlError,
	retryOfferedForFailureCode,
	DESKTOP_REFUSAL_CODE,
} = m;

const UPDATING_EN =
	"The Local Operator server is updating. It will be back in a moment.";

test("chatStatusDisplay: kind 'updating' is invariant across connectivity, pairing, state, reconnecting and startup (AC2/AC4)", () => {
	assert.equal(t("ui.chat.status.updating"), UPDATING_EN);
	const baseline = {
		kind: "updating",
		role: "status",
		wash: "info-wash",
		title: UPDATING_EN,
		detail: null,
		action: null,
		actionLabel: null,
		dot: "info",
		busy: true,
	};
	let count = 0;
	for (const connectivityIssue of ["server_offline", "internet_offline", null])
		for (const internetOffline of [false, true])
			for (const state of [
				"attached",
				"degraded",
				"detached",
				"wedged",
				"connecting",
			])
				for (const reconnecting of [false, true])
					for (const pairing of [
						{ available: false, cause: "successor" },
						{ available: false, cause: "credential-refused" },
						{ available: false, cause: "unpaired" },
						{ available: true, cause: null },
						null,
					])
						for (const startup of [
							{ phase: "starting", startedAt: 1, budgetMs: 30000 },
							{ phase: "failed", startedAt: 1, settledAt: 2, reason: "exited" },
							null,
						]) {
							count++;
							const display = chatStatusDisplay({
								connectivityIssue,
								internetOffline,
								server: {
									state,
									updating: true,
									reconnecting,
									pairing,
									startup,
								},
							});
							assert.deepEqual(display, baseline);
						}
	assert.equal(count, 3 * 2 * 5 * 2 * 5 * 3, `matrix size ${count}`);
});

test("chatStatusDisplay negative: once updating is false the ordinary rows apply again (AC3)", () => {
	// Healthy + paired + attached -> null (clean exit, no tail).
	assert.equal(
		chatStatusDisplay({
			connectivityIssue: null,
			internetOffline: false,
			server: {
				state: "attached",
				updating: false,
				pairing: { available: true, cause: null },
			},
		}),
		null,
	);
	// Genuine non-update outage still displays when window is closed.
	const outage = chatStatusDisplay({
		connectivityIssue: "server_offline",
		internetOffline: false,
		server: {
			state: "detached",
			updating: false,
			pairing: { available: true, cause: null },
		},
	});
	assert.ok(outage && outage.kind !== "updating");
});

test("ChatStatusStripView: updating row is one role=status band, spinner slot, no Retry/dismiss button, never collapsed (AC1/AC4)", () => {
	const display = chatStatusDisplay({
		connectivityIssue: "server_offline",
		internetOffline: false,
		server: { state: "degraded", updating: true },
	});
	for (const dismissedKey of [null, chatStatusKey(display), "unreachable:"]) {
		const html = renderToStaticMarkup(
			createElement(ChatStatusStripView, {
				display,
				dismissedKey,
				onDismiss: () => {},
				onShow: () => {},
			}),
		);
		assert.match(html, /role="status"/);
		assert.match(html, /data-lo-status-strip/);
		assert.match(html, /data-lo-status-busy=/);
		assert.match(html, /data-lo-status-busy-slot=/);
		assert.match(
			html,
			/\bh-7\b/,
			"busy slot keeps the 46px band height grammar",
		);
		assert.ok(html.includes(UPDATING_EN), html);
		assert.ok(
			!html.includes("data-lo-status-pill"),
			"updating never collapses to a pill",
		);
		assert.ok(!html.includes("<button"), "no Retry and no dismiss control");
	}
});

test("routeNoticeSentence: never red for update-episode error during OR after window; non-update and routeError still speak (AC1/AC3/AC4)", () => {
	// Update-era store error: withheld regardless of strip/banner flags.
	for (const stripSpeaksConnection of [true, false])
		for (const coveredByCompatibilityBanner of [true, false]) {
			assert.equal(
				routeNoticeSentence({
					routeError: null,
					error: UPDATING_EN,
					errorUpdating: true,
					stripSpeaksConnection,
					coveredByCompatibilityBanner,
				}),
				null,
			);
		}
	// Fresh NON-update store error AFTER the update completed (new failure wrote
	// errorUpdating: false) renders immediately.
	const realError = "Couldn't write session index to disk";
	assert.equal(
		routeNoticeSentence({
			routeError: null,
			error: realError,
			errorUpdating: false,
			stripSpeaksConnection: false,
			coveredByCompatibilityBanner: false,
		}),
		realError,
	);
	// Non-update connection error still stands down to strip/banner (R11).
	assert.equal(
		routeNoticeSentence({
			routeError: null,
			error: "Can't reach server",
			errorUpdating: false,
			stripSpeaksConnection: true,
			coveredByCompatibilityBanner: false,
		}),
		null,
	);
	assert.equal(
		routeNoticeSentence({
			routeError: null,
			error: "Can't reach server",
			errorUpdating: false,
			stripSpeaksConnection: false,
			coveredByCompatibilityBanner: true,
		}),
		null,
	);
	// Legacy-link routeError always speaks, even mid-update.
	assert.equal(
		routeNoticeSentence({
			routeError: "That conversation could not be found",
			error: UPDATING_EN,
			errorUpdating: true,
			stripSpeaksConnection: true,
			coveredByCompatibilityBanner: true,
		}),
		"That conversation could not be found",
	);
});

test("routeNoticeSentence: non-update store error speaks during update window while update error stays withheld (review MINOR-1)", () => {
	const nonUpdate = "QA non-update catalogue store failure 500";
	for (const stripSpeaksConnection of [true, false])
		for (const coveredByCompatibilityBanner of [false, true]) {
			assert.equal(
				routeNoticeSentence({
					routeError: null,
					error: nonUpdate,
					errorUpdating: false,
					serverUpdating: true,
					stripSpeaksConnection,
					coveredByCompatibilityBanner,
				}),
				nonUpdate,
				"non-update store failure is a different fact from updating",
			);
			assert.equal(
				routeNoticeSentence({
					routeError: null,
					error: UPDATING_EN,
					errorUpdating: true,
					serverUpdating: true,
					stripSpeaksConnection,
					coveredByCompatibilityBanner,
				}),
				null,
				"update-provenance store error still never paints red during window",
			);
		}
	// Outside window connection stand-down unchanged; routeError always speaks.
	assert.equal(
		routeNoticeSentence({
			routeError: null,
			error: "Can't reach server",
			errorUpdating: false,
			serverUpdating: false,
			stripSpeaksConnection: true,
			coveredByCompatibilityBanner: false,
		}),
		null,
	);
	assert.equal(
		routeNoticeSentence({
			routeError: "That conversation could not be found",
			error: nonUpdate,
			errorUpdating: false,
			serverUpdating: true,
			stripSpeaksConnection: true,
			coveredByCompatibilityBanner: false,
		}),
		"That conversation could not be found",
	);
});

test("composerSendErrorWithheld: update notices never render red (incl. after close); non-update errors still render (AC1/AC3/AC4)", () => {
	// Fence serverUpdating code, with or without flag.
	assert.equal(
		composerSendErrorWithheld({
			code: DESKTOP_REFUSAL_CODE.serverUpdating,
			stripSpeaksConnection: false,
		}),
		true,
	);
	assert.equal(
		composerSendErrorWithheld({
			code: DESKTOP_REFUSAL_CODE.serverUpdating,
			stripSpeaksConnection: true,
		}),
		true,
	);
	// Follow-on hint failure (transport.failed + updating hint) is withheld even when stripSpeaksConnection false.
	assert.equal(
		composerSendErrorWithheld({
			code: "transport.failed",
			updating: true,
			stripSpeaksConnection: false,
		}),
		true,
	);
	// Non-update validation / store / unreadable errors render even while strip speaks connection.
	for (const code of [
		"validation_failed",
		"unresolved_attachment",
		"store_write_failed",
		undefined,
	]) {
		assert.equal(
			composerSendErrorWithheld({ code, stripSpeaksConnection: true }),
			false,
			String(code),
		);
	}
	// Non-update transport failure outside strip ownership still displays (e.g. update_stalled after cap).
	assert.equal(
		composerSendErrorWithheld({
			code: "transport.failed",
			stripSpeaksConnection: false,
		}),
		false,
	);
	// Existing non-update connection stand-down preserved.
	assert.equal(
		composerSendErrorWithheld({
			code: "transport.failed",
			stripSpeaksConnection: true,
		}),
		true,
	);
});

test("composerNoticeFor threads update provenance without altering message, retry, muted, or non-update key sets (AC4)", () => {
	const baseInput = {
		error: "specific server error",
		code: DESKTOP_REFUSAL_CODE.serverUpdating,
		retry: true,
		muted: false,
		rowError: undefined,
		rowCode: undefined,
		rowRetry: undefined,
		lateDelivered: false,
	};
	const plain = composerNoticeFor(baseInput);
	const prov = composerNoticeFor({ ...baseInput, errorUpdating: true });
	assert.equal(prov.updating, true, "provenance threaded onto notice");
	assert.equal(
		prov.retry,
		plain.retry,
		"retry verdict identical to non-provenance notice",
	);
	assert.equal(prov.message, plain.message);
	assert.equal(prov.muted, plain.muted);
	const clean = composerNoticeFor({
		error: "422 validation",
		code: "validation_failed",
		retry: false,
		muted: false,
		errorUpdating: false,
		rowError: undefined,
		rowCode: undefined,
		rowRetry: undefined,
		lateDelivered: false,
	});
	assert.ok(!("updating" in clean), "no provenance key on non-update notice");
	const rowProv = composerNoticeFor({
		error: undefined,
		code: undefined,
		retry: false,
		muted: false,
		rowError: "transport failed",
		rowCode: "transport.failed",
		rowErrorUpdating: true,
		rowRetry: true,
		lateDelivered: false,
	});
	assert.equal(rowProv.updating, true, "rowErrorUpdating threaded");
});

test("undeliveredSuppressedForUpdate: window-only display suppression, never hides non-update rows or post-close recovery (AC1/AC4)", () => {
	// During open window: update-labelled rows stand down to the strip.
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: DESKTOP_REFUSAL_CODE.serverUpdating,
			serverUpdating: true,
		}),
		true,
	);
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: "transport.failed",
			updating: true,
			serverUpdating: true,
		}),
		true,
	);
	// Non-update row failures during window still display.
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: "validation_failed",
			serverUpdating: true,
		}),
		false,
	);
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: "transport.failed",
			serverUpdating: true,
		}),
		false,
	);
	// After close: unresolved rows REAPPEAR (never permanently muted).
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: "transport.failed",
			updating: true,
			serverUpdating: false,
		}),
		false,
	);
	assert.equal(
		undeliveredSuppressedForUpdate({
			code: DESKTOP_REFUSAL_CODE.serverUpdating,
			serverUpdating: false,
		}),
		false,
	);
});

test("bannerYieldsToStrip: yields updating on chat strip, never leaves non-chat routes voiceless, keeps updateStalled past cap (AC1/AC4 M2)", () => {
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: true,
			kind: "updating",
			cause: "successor",
			answered: true,
		}),
		true,
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: true,
			kind: "updating",
			cause: null,
			answered: true,
		}),
		true,
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: false,
			kind: "updating",
			cause: null,
			answered: true,
		}),
		false,
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: true,
			kind: "unreachable",
			cause: null,
			answered: false,
			updateStalled: true,
		}),
		false,
		"past cap banner speaks updateStalled rather than yielding",
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: true,
			kind: "unreachable",
			cause: null,
			answered: false,
		}),
		true,
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: false,
			kind: "unreachable",
			cause: null,
			answered: false,
		}),
		false,
	);
});

test("isChatStripRoute matches chat routes exactly; non-chat routes keep banner voice", () => {
	for (const p of ["/chat", "/chat/01ABC", "/chat/abc-123"])
		assert.equal(isChatStripRoute(p), true, p);
	for (const p of [
		"/",
		"/settings",
		"/agents",
		"/agent-hub",
		"/mesh",
		"/projects",
		"/schedules",
		"/browser",
		"/notifications",
		"/library",
	])
		assert.equal(isChatStripRoute(p), false, p);
});

test("isServerUpdatingError provenance reads fence code and display hint only, never bare sentence text (AC4)", () => {
	const fence = new DesktopControlError(
		503,
		"updating",
		undefined,
		DESKTOP_REFUSAL_CODE.serverUpdating,
		1000,
	);
	assert.equal(isServerUpdatingError(fence), true);
	const hinted = new DesktopControlError(
		503,
		"down",
		undefined,
		"transport.failed",
		undefined,
		{ code: "transport.failed", message: "down", updating: true },
	);
	assert.equal(
		isServerUpdatingError(hinted),
		true,
		"markUpdating hint classified for provenance",
	);
	const stalled = new DesktopControlError(
		503,
		"wedged",
		undefined,
		"transport.failed",
		undefined,
		{ code: "transport.failed", update_stalled: true },
	);
	assert.equal(
		isServerUpdatingError(stalled),
		false,
		"post-cap update_stalled failure is NOT updating hint",
	);
	assert.equal(
		isServerUpdatingError(new Error(UPDATING_EN)),
		false,
		"bare localized sentence text NEVER classified as updating",
	);
});

test("inUpdate banner message is always the update sentence, even with cached healthy capabilities (AC1)", () => {
	const expected = t("ui.common.errors.desktop_refusal.server_updating");
	const msg = backendCompatibilityMessage(
		compatibilityBannerMessageInput({
			inUpdate: true,
			kind: "updating",
			unpaired: false,
			missing: [],
			answered: true, // cached pre-reload capabilities payload still in query
			cause: "successor", // transient pairing cause while re-claim is pending
		}),
	);
	assert.equal(msg, expected);
	assert.notEqual(
		msg,
		backendCompatibilityMessage({
			kind: "updating",
			unpaired: false,
			missing: [],
			answered: true,
			cause: null,
		}),
	);

	// Outside an update the existing message mapping is untouched.
	const outside = compatibilityBannerMessageInput({
		inUpdate: false,
		kind: "unreachable",
		unpaired: false,
		missing: [],
		answered: false,
		cause: "successor",
	});
	assert.equal(outside.answered, false);
	assert.equal(outside.cause, "successor");
});

test("pageLocalUpdateAlertWithheld is stateless from error provenance (MAJOR-3): window, close, remount, straggler, and non-update cases", () => {
	const updateFence = () =>
		new DesktopControlError(
			503,
			"The Local Operator server is updating.",
			undefined,
			DESKTOP_REFUSAL_CODE.serverUpdating,
		);
	const updateHint = () =>
		new DesktopControlError(
			502,
			"connection reset",
			undefined,
			"transport.failed",
			undefined,
			{ code: "transport.failed", message: "connection reset", updating: true },
		);
	const nonUpdate422 = () =>
		new DesktopControlError(
			422,
			"Invalid project name",
			undefined,
			"validation",
		);
	const nonUpdate500 = () =>
		new DesktopControlError(
			500,
			"QA non-update projects failure 500",
			undefined,
			"internal",
		);

	// 1. Update-provenance errors always withheld - only `error` input exists,
	//    so window flag and mount time CANNOT influence the result.
	assert.equal(pageLocalUpdateAlertWithheld({ error: updateFence() }), true);
	assert.equal(pageLocalUpdateAlertWithheld({ error: updateHint() }), true);
	// 2. Mount AFTER close with cached update error object from window.
	const cachedFromWindow = updateFence();
	assert.equal(pageLocalUpdateAlertWithheld({ error: cachedFromWindow }), true);
	// 3. Post-close straggler fence: NEW error instance replacing prior object.
	const prior = cachedFromWindow;
	const stragglerAfterClose = updateFence();
	assert.notEqual(stragglerAfterClose, prior);
	assert.equal(
		pageLocalUpdateAlertWithheld({ error: stragglerAfterClose }),
		true,
	);
	// 4. Non-update errors (422 validation, plain 500, non-error throwable, and
	//    even copy that merely contains 'updating' without structured provenance)
	//    NEVER withheld - during window or after close alike.
	assert.equal(pageLocalUpdateAlertWithheld({ error: nonUpdate422() }), false);
	assert.equal(pageLocalUpdateAlertWithheld({ error: nonUpdate500() }), false);
	assert.equal(
		pageLocalUpdateAlertWithheld({
			error: new Error("The Local Operator server is updating."),
		}),
		false,
	);
	assert.equal(pageLocalUpdateAlertWithheld({ error: null }), false);
	assert.equal(pageLocalUpdateAlertWithheld({ error: undefined }), false);
	assert.equal(isServerUpdatingError(nonUpdate422()), false);
});

test("Projects-style red Alert slot under renderToStaticMarkup (no effects): remount-after-close & straggler render 0 danger/0 Try again, non-update renders both (MAJOR-3)", () => {
	// `renderToStaticMarkup` runs NO effects and NO state: exactly the check a
	// mount-local ref implementation fails on remount after close. Uses the real
	// `<Alert variant="danger">` primitive and the exact production gate.
	const AlertSlot = ({ isError, error }) =>
		isError && !pageLocalUpdateAlertWithheld({ error })
			? createElement(
					Alert,
					{ variant: "danger" },
					error.message,
					createElement("button", { type: "button" }, "Try again"),
				)
			: null;
	const mountHtml = (error) =>
		renderToStaticMarkup(
			createElement(AlertSlot, { isError: error !== null, error }),
		);

	const duringWindowCache = new DesktopControlError(
		503,
		"The Local Operator server is updating.",
		undefined,
		DESKTOP_REFUSAL_CODE.serverUpdating,
	);
	// Fresh mount after close with cached error -> nothing red rendered.
	const afterCloseMount = mountHtml(duringWindowCache);
	assert.ok(!afterCloseMount.includes("bg-danger-wash"), afterCloseMount);
	assert.ok(!afterCloseMount.includes("Try again"), afterCloseMount);
	assert.ok(!afterCloseMount.includes("server is updating"), afterCloseMount);

	// Straggler update 503 replacing error object after close -> still withheld.
	const stragglerHtml = mountHtml(
		new DesktopControlError(
			503,
			"The Local Operator server is updating.",
			undefined,
			DESKTOP_REFUSAL_CODE.serverUpdating,
		),
	);
	assert.ok(!stragglerHtml.includes("bg-danger-wash"), stragglerHtml);
	assert.ok(!stragglerHtml.includes("Try again"), stragglerHtml);

	// Genuine non-update 500 and 422 -> red Alert AND working Try again rendered.
	for (const realErr of [
		new DesktopControlError(
			500,
			"QA non-update projects failure 500",
			undefined,
			"internal",
		),
		new DesktopControlError(
			422,
			"Invalid project name",
			undefined,
			"validation",
		),
	]) {
		const html = mountHtml(realErr);
		assert.ok(html.includes("bg-danger-wash"), html);
		assert.ok(html.includes("Try again"), html);
		assert.ok(html.includes(realErr.message), html);
	}
	// isError false -> no alert.
	assert.equal(mountHtml(null), "");
});

test("BackendCompatibilityBannerView: inUpdate is polite role='status', non-update roles unchanged, bannerYieldsToStrip keeps chat to strip status only (D2)", () => {
	const common = {
		offerUpdate: false,
		offerRetry: false,
		updating: false,
		updateError: null,
		onRetry: () => {},
		onUpdate: () => {},
	};
	const inUpdateHtml = renderToStaticMarkup(
		createElement(BackendCompatibilityBannerView, {
			...common,
			message: UPDATING_EN,
			severity: "info",
			inUpdate: true,
		}),
	);
	assert.ok(inUpdateHtml.includes('role="status"'), inUpdateHtml);
	assert.ok(inUpdateHtml.includes(UPDATING_EN), inUpdateHtml);
	assert.ok(!inUpdateHtml.includes('role="alert"'), inUpdateHtml);
	assert.ok(!inUpdateHtml.includes("<button"), inUpdateHtml);

	for (const props of [
		{ message: UPDATING_EN, severity: "info", inUpdate: false },
		{ message: "Server successor warning", severity: "warning" },
		{ message: "Credential refused", severity: "danger", inUpdate: false },
	]) {
		const html = renderToStaticMarkup(
			createElement(BackendCompatibilityBannerView, { ...common, ...props }),
		);
		assert.ok(!html.includes("role="), `non-update role unchanged: ${html}`);
	}
	// Yield matrix: chat strip mounted -> banner yields (only strip's role=status
	// is in DOM); strip absent on non-chat -> banner renders its one role=status.
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: true,
			kind: "updating",
			cause: null,
			answered: true,
		}),
		true,
	);
	assert.equal(
		bannerYieldsToStrip({
			stripPresent: false,
			kind: "updating",
			cause: null,
			answered: true,
		}),
		false,
	);
});

test("sendErrorUpdatingFromOrigin derives provenance purely from sentence identity (native dispatch safe)", () => {
	assert.equal(sendErrorUpdatingFromOrigin("update copy", "update copy"), true);
	// Native clearError sets sendError to null -> provenance immediately false.
	assert.equal(sendErrorUpdatingFromOrigin(null, "update copy"), false);
	assert.equal(sendErrorUpdatingFromOrigin(null, null), false);
	// Any non-update caller replacing the sentence with different copy -> false.
	assert.equal(
		sendErrorUpdatingFromOrigin("422 invalid", "update copy"),
		false,
	);
	// Same sentence rewritten by non-update path (provenance slot cleared) -> false.
	assert.equal(sendErrorUpdatingFromOrigin("same copy", null), false);
});

test("update predicates import from server-updating-error (never bare desktop-api) and aside clear/busy callbacks keep [] deps", () => {
	const { readFileSync: rf } = req("node:fs");
	const boundNames = (block) =>
		block
			.split(",")
			.map(
				(s) =>
					s
						.trim()
						.replace(/^type\s+/, "")
						.split(/\s+as\s+/)[0],
			)
			.filter(Boolean);

	const sidebarPath =
		"src/renderer/src/features/chat/components/chat-sidebar.tsx";
	const sidebarSrc = rf(sidebarPath, "utf8");
	const sidebarBindings = [
		...sidebarSrc.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g),
	].filter((m) =>
		m[1]
			.split(",")
			.map(
				(s) =>
					s
						.trim()
						.replace(/^type\s+/, "")
						.split(/\s+as\s+/)[0],
			)
			.includes("isServerUpdatingError"),
	);
	assert.equal(
		sidebarBindings.length,
		1,
		"one isServerUpdatingError import in sidebar",
	);
	assert.equal(
		sidebarBindings[0][2],
		"@shared/api/local-operator/server-updating-error",
		"sidebar must not bind isServerUpdatingError from desktop-api (fixture stubs)",
	);

	// Every file this PR touches that uses either update predicate must bind it
	// from `server-updating-error`, never `desktop-api` (whose bare specifier the
	// desktop suites stub wholesale). Scoped to this PR's files so pre-existing
	// unrelated modules (`agent-detail.tsx`, `backend-error.ts` itself) stay out
	// of scope.
	const predicateFiles = [
		sidebarPath,
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"src/renderer/src/features/chat/update-notice.ts",
		"src/renderer/src/shared/components/common/backend-compatibility-banner.tsx",
		"src/renderer/src/shared/store/canonical-sessions-store.ts",
	];
	const offenders = [];
	for (const full of predicateFiles) {
		const src = rf(full, "utf8");
		for (const m of src.matchAll(
			/import\s*\{([^}]*)\}\s*from\s*"([^"]*desktop-api)"/g,
		)) {
			const names = boundNames(m[1]);
			if (
				names.includes("isServerUpdatingError") ||
				names.includes("isServerUpdateStalledError")
			) {
				offenders.push(`${full} -> ${m[2]}`);
			}
		}
	}
	assert.deepEqual(offenders, []);

	// Native `setSendError` dispatch + stable `[]` deps for clearError and
	// noteAsideRefusal (contract also pinned by aside suites; not edited here).
	const page = rf(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	assert.match(
		page,
		/clearError = useCallback\(\(\) => \{\s*setSendError\(null\);\s*setSendErrorCode\(undefined\);\s*\}, \[\]\);/,
	);
	assert.match(
		page,
		/const noteAsideRefusal = useCallback\(\(sentence: string\) => \{\s*setSendError\(sentence\);\s*setSendErrorCode\(ASIDE_STILL_ANSWERING_CODE\);\s*\}, \[\]\);/,
	);
});
