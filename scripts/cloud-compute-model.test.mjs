/**
 * Radient Cloud pure model rules, executed against the real bundled modules.
 *
 * Covers: row visibility/eligibility/rate formatting (`radientCloudRowView`),
 * speed change routing (`cloudSpeedChangeIntent`), `Switch to Faster` PATCH→wake
 * sequencing (`runSwitchComputeModeAndWake`), P4 refusal envelope parsing without
 * raw server prose leakage (`CloudRefusal.fromResponse`, `cloudRefusalFacts`,
 * `cloudRefusalView`), exact decimal rates, `images.unsupported` gate, repo URL
 * normalization safety, and non-destructive upload-queue retry.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

const MASK = "[" + "red" + "acted]";
const REPO_PLACEHOLDER_LITERAL_RE = /const repoPlaceholderText = "([^"]+)"/;
const INVALID_REPO_ALERT_RE =
	/\{invalidRepo \? \([\s\S]*?role="alert"[\s\S]*?ui\.canvas\.insert_link_dialog\.url[\s\S]*?ownerRepoFormatText[\s\S]*?repoPlaceholderText[\s\S]*?\) : null\}/;

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/remote-compute/cloud-compute-model";',
			'export * from "./src/renderer/src/features/remote-compute/cloud-composer";',
			'export { workingActivityText } from "./src/renderer/src/features/chat/canonical/working-line-copy";',
			'export { workingLineInputFor, deriveWorkingLine } from "./src/renderer/src/features/chat/canonical/working-line-model";',
			'export { sessionCost, withCloudCompute, UNPRICEABLE_TEXT } from "./src/renderer/src/features/chat/session-status/session-cost";',
			'export { subscriptionSpend } from "./src/renderer/src/features/chat/session-status/spend-basis-fixtures";',
			'export * from "./src/renderer/src/shared/cloud-types";',
			'export * from "./src/renderer/src/features/remote-compute/cloud-upload-queue";',
			'export { draftCreatesTemporary } from "./src/renderer/src/features/chat/chat-temporary";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
});
const bundleUrl = new URL("./_cloud-compute-model.bundle.mjs", import.meta.url);
await writeFile(bundleUrl, bundle.outputFiles[0].text);
test.after(async () => {
	await unlink(bundleUrl).catch(() => {});
});
const m = await import(bundleUrl.href);

test("a streaming legacy Cloud projection exposes its waiting gate without granting actions", () => {
	const gate = {
		request_id: "g123",
		kind: "approval",
		title: "bash",
		detail: "Run checks",
	};
	const state = m.cloudComposerFrontend(
		"cloud:test",
		undefined,
		{ streaming: true, pending: gate, pending_count: 1 },
		{ banked: 0, startedAt: null },
		m.cloudSettings({}),
	);
	assert.equal(state.pending_gate?.request_id, gate.request_id);
	assert.equal(state.pending_gates_total, 1);
	assert.equal(state.streaming, true, "Stop still interrupts a waiting turn");
});

const CAP = m.normalizeCloudCapacity({
	enabled: true,
	eligible: true,
	funded: true,
	compute_modes: [
		{
			id: "cheap",
			pool: "spot",
			ready: true,
			price_usd_per_hour: "0.03981717",
			upstream_usd_per_hour: "0.02654478",
			display_price: "$0.04",
			idle_timeout_seconds: 600,
			expected_start_seconds: 30,
		},
		{
			id: "fast",
			pool: "on_demand",
			ready: true,
			price_usd_per_hour: "0.13029",
			upstream_usd_per_hour: "0.08686",
			display_price: "$0.13",
			idle_timeout_seconds: 1800,
			expected_start_seconds: 20,
		},
	],
	free_hours: {
		enabled: true,
		included_seconds: 144000,
		remaining_seconds: 86400,
		month_utc: "2026-12",
	},
});

test("desktop first-use mode is fast and labels are Cheaper / Faster", () => {
	assert.equal(m.DESKTOP_CLOUD_DEFAULT_MODE, "fast");
	const row = (capacity) =>
		m.radientCloudRowView({
			signedIn: true,
			placementKind: "draft",
			preferredMode: m.DESKTOP_CLOUD_DEFAULT_MODE,
			capacity,
		});
	assert.equal(row(CAP).rateText, "$0.13/hr");
	assert.equal(
		row({
			...CAP,
			modes: {
				...CAP.modes,
				fast: {
					...CAP.modes.fast,
					displayPrice: "$0.19",
				},
			},
		}).rateText,
		"$0.19/hr",
	);
	assert.equal(
		row({
			...CAP,
			modes: {
				...CAP.modes,
				fast: {
					...CAP.modes.fast,
					displayPrice: null,
					priceUsdPerHour: null,
				},
			},
		}).rateText,
		null,
	);
	assert.equal(m.cloudModeLabel("cheap"), "Cheaper");
	assert.equal(m.cloudModeLabel("fast"), "Faster");
});

test("exact decimal prices never float-round to $0.00 and prefer server display_price", () => {
	assert.equal(m.decimalStringToCents("0.03981717"), 4n);
	assert.equal(m.formatCloudHourlyRate("0.03981717"), "$0.04");
	assert.equal(m.formatCloudHourlyRate("0.13029"), "$0.13");
	assert.equal(m.cloudModeDisplayRate("cheap", CAP), "$0.04");
	assert.equal(m.cloudModeDisplayRate("fast", CAP), "$0.13");
	const onlyDecimal = {
		...CAP,
		modes: {
			...CAP.modes,
			cheap: { ...CAP.modes.cheap, displayPrice: null },
		},
	};
	assert.equal(m.cloudModeDisplayRate("cheap", onlyDecimal), "$0.04");
	const explicitNull = {
		...CAP,
		modes: {
			...CAP.modes,
			cheap: { ...CAP.modes.cheap, displayPrice: null, priceUsdPerHour: null },
		},
	};
	assert.equal(m.cloudModeDisplayRate("cheap", explicitNull), null);
});

test("live and draft rows do not invent a price when a selected tier has no quote", () => {
	for (const capacity of [
		null,
		{ ...CAP, modes: { ...CAP.modes, fast: null } },
		{
			...CAP,
			modes: {
				...CAP.modes,
				fast: {
					...CAP.modes.fast,
					priceUsdPerHour: "invalid",
					displayPrice: null,
				},
			},
		},
	]) {
		for (const placementKind of ["cloud", "draft", "local"]) {
			const view = m.radientCloudRowView({
				signedIn: true,
				capacity,
				placementKind,
				preferredMode: "fast",
				errorStatus: capacity ? null : 503,
			});
			assert.equal(view.rateText, null);
			assert.ok(["none", "retry"].includes(view.action));
		}
	}
	const live = m.radientCloudRowView({
		signedIn: true,
		capacity: {
			...CAP,
			modes: {
				...CAP.modes,
				fast: { ...CAP.modes.fast, displayPrice: "$0.19" },
			},
		},
		placementKind: "cloud",
		preferredMode: "fast",
	});
	assert.equal(live.rateText, "$0.19/hr");
	assert.equal(
		m.cloudSessionBannerModel({ status: "capacity_unavailable" })
			.showSwitchFaster,
		false,
	);
});

test("terminal recovery never guesses the new chat speed", () => {
	for (const computeMode of ["cheap", "fast", undefined]) {
		const view = m.cloudRefusalView(
			{ status: 409, code: "session_terminal" },
			{ computeMode, phase: "steer" },
		);
		assert.equal(view.actions.length, computeMode ? 1 : 0);
		if (computeMode)
			assert.equal(
				view.actions[0].label,
				`Start new chat with ${m.cloudModeLabel(computeMode)}`,
			);
	}
});

test("radientCloudRowView signed-out offers sign-in and never draft placement", () => {
	const v = m.radientCloudRowView({
		signedIn: false,
		capacity: null,
		placementKind: "draft",
		preferredMode: "cheap",
	});
	assert.equal(v.kind, "signed-out");
	assert.equal(v.visible, true);
	assert.equal(v.action, "sign-in");
	assert.equal(v.status, "Sign in with Radient");
	assert.notEqual(v.action, "pick-draft");
});

test("radientCloudRowView hidden when server disables/offers false or 404", () => {
	for (const input of [
		{
			signedIn: true,
			capacity: { ...CAP, enabled: false },
			pending: false,
			placementKind: "draft",
			preferredMode: "cheap",
		},
		{
			signedIn: true,
			capacity: { ...CAP, offered: false },
			pending: false,
			placementKind: "draft",
			preferredMode: "cheap",
		},
		{
			signedIn: true,
			capacity: null,
			errorStatus: 404,
			pending: false,
			placementKind: "draft",
			preferredMode: "cheap",
		},
	]) {
		const v = m.radientCloudRowView(input);
		assert.equal(v.kind, "hidden");
		assert.equal(v.visible, false);
		assert.equal(v.disabled, true);
	}
});

test("radientCloudRowView not-eligible preview shows reason and never raw 403 body", () => {
	const v = m.radientCloudRowView({
		signedIn: true,
		capacity: { ...CAP, eligible: false, reasonCode: "preview_not_enabled" },
		pending: false,
		placementKind: "draft",
		preferredMode: "cheap",
	});
	assert.equal(v.kind, "not-eligible");
	assert.equal(v.visible, true);
	assert.equal(v.disabled, true);
	assert.equal(v.action, "none");
	assert.equal(v.status, "Not available for your account yet");
	assert.ok(!v.sentence.includes("403"));
});

test("radientCloudRowView loading, error, low balance and ready states", () => {
	const loading = m.radientCloudRowView({
		signedIn: true,
		capacity: null,
		pending: true,
		placementKind: "cloud-draft",
		preferredMode: "cheap",
	});
	assert.equal(loading.kind, "loading");
	assert.equal(loading.ariaBusy, true);
	assert.equal(loading.action, "none");
	assert.equal(loading.status, "Checking…");

	const err = m.radientCloudRowView({
		signedIn: true,
		capacity: null,
		pending: false,
		errorStatus: 503,
		placementKind: "cloud-draft",
		preferredMode: "cheap",
	});
	assert.equal(err.kind, "error");
	assert.equal(err.status, "Unavailable right now");
	assert.equal(err.action, "retry");

	const low = m.radientCloudRowView({
		signedIn: true,
		capacity: { ...CAP, funded: false },
		pending: false,
		placementKind: "cloud-draft",
		preferredMode: "cheap",
	});
	assert.equal(low.kind, "low-balance");
	assert.equal(low.status, "Low balance");

	const readyCheap = m.radientCloudRowView({
		signedIn: true,
		capacity: CAP,
		pending: false,
		placementKind: "cloud-draft",
		preferredMode: "cheap",
	});
	assert.equal(readyCheap.kind, "ready");
	assert.equal(readyCheap.current, true);
	assert.ok(readyCheap.rateText.includes("0.04"));

	const readyLive = m.radientCloudRowView({
		signedIn: true,
		capacity: CAP,
		pending: false,
		placementKind: "cloud",
		preferredMode: "cheap",
	});
	assert.equal(readyLive.action, "none");
	assert.equal(readyLive.status, "on Radient Cloud");
});

test("cloudSpeedChangeIntent respects draft vs default-only vs next-wake vs new-chat", () => {
	assert.deepEqual(
		m.cloudSpeedChangeIntent({ placementKind: "cloud-draft", mode: "fast" }),
		{ kind: "update-draft-mode", mode: "fast" },
	);
	assert.deepEqual(
		m.cloudSpeedChangeIntent({ placementKind: "draft", mode: "fast" }),
		{ kind: "save-default-only", mode: "fast" },
	);
	assert.deepEqual(
		m.cloudSpeedChangeIntent({ placementKind: "local", mode: "cheap" }),
		{ kind: "save-default-only", mode: "cheap" },
	);
	assert.deepEqual(
		m.cloudSpeedChangeIntent({
			placementKind: "cloud",
			mode: "fast",
			sessionStatus: "hibernated",
		}),
		{ kind: "patch-next-wake", mode: "fast" },
	);
	assert.deepEqual(
		m.cloudSpeedChangeIntent({
			placementKind: "cloud",
			mode: "fast",
			sessionStatus: "running",
		}),
		{ kind: "open-new-draft", mode: "fast" },
	);
});

test("Switch to Faster runs PATCH {compute_mode:'fast'} THEN /wake on sleeping sessions", async () => {
	const calls = [];
	const out = await m.runSwitchComputeModeAndWake({
		sessionId: "cs_speed1",
		targetMode: "fast",
		currentStatus: "hibernated",
		patch: async (args) => {
			calls.push(`patch:${args.computeMode}:${args.sessionId}`);
			return { ok: true };
		},
		wake: async (args) => {
			calls.push(`wake:${args.sessionId}`);
			return { status: "provisioning" };
		},
		refetch: async () => {
			calls.push("refetch");
		},
	});
	assert.equal(out, "woke");
	assert.deepEqual(calls, ["patch:fast:cs_speed1", "wake:cs_speed1"]);
});

test("Compute speed on next wake (wakeNow:false) PATCHes without waking", async () => {
	const calls = [];
	const out = await m.runSwitchComputeModeAndWake({
		sessionId: "cs_nextwake",
		targetMode: "cheap",
		currentStatus: "hibernated",
		wakeNow: false,
		patch: async (args) => {
			calls.push(`patch:${args.computeMode}`);
		},
		wake: async () => {
			calls.push("wake");
		},
		refetch: async () => {
			calls.push("refetch");
		},
	});
	assert.equal(out, "patch-only");
	assert.deepEqual(calls, ["patch:cheap"]);
});

test("running session speed choice PATCHes next wake only and never calls /wake now", async () => {
	const calls = [];
	const out = await m.runSwitchComputeModeAndWake({
		sessionId: "cs_run",
		targetMode: "fast",
		currentStatus: "running",
		patch: async () => {
			calls.push("patch");
		},
		wake: async () => {
			calls.push("wake");
		},
		refetch: async () => {},
	});
	assert.equal(out, "patch-only");
	assert.deepEqual(calls, ["patch"]);
});

test("PATCH 409 session_running refetches quietly and never loops /wake", async () => {
	let refetches = 0;
	let wakes = 0;
	const out = await m.runSwitchComputeModeAndWake({
		sessionId: "cs_race",
		targetMode: "fast",
		currentStatus: "hibernated",
		patch: async () => {
			throw m.CloudRefusal.fromResponse(409, {
				error: { code: "session_running", message: "RAW" },
			});
		},
		wake: async () => {
			wakes += 1;
		},
		refetch: async () => {
			refetches += 1;
		},
	});
	assert.equal(out, "next-wake-hint");
	assert.equal(refetches, 1);
	assert.equal(wakes, 0);
});

test("P4 BFF {error:{code,message,refusal_key,retry_after}} refusal never leaks server message", () => {
	const LEAK = "LEAKED_INTERNAL_POD_IP_10_99_1_42";
	const err = m.CloudRefusal.fromResponse(402, {
		error: {
			code: "insufficient_credits",
			message: `Insufficient balance on ${LEAK}: card declined`,
			refusal_key: "ui.chat.cloud_session.refusal.insufficient_credits",
		},
	});
	assert.equal(err.status, 402);
	assert.equal(err.code, "insufficient_credits");
	assert.ok(!err.message.includes(LEAK));
	const view = m.cloudRefusalView(err, { phase: "create" });
	assert.equal(
		view.body,
		"Your Radient balance is too low to start this session. Add credits, then try again. Nothing was started or charged.",
	);
	assert.deepEqual(
		view.actions.map((a) => a.id),
		["add-credits"],
	);
	assert.equal(view.actions[0].label, "Add credits");
	assert.ok(!JSON.stringify(view).includes(LEAK));

	const raErr = m.CloudRefusal.fromResponse(503, {
		error: { code: "capacity_unavailable", retry_after: 25, message: LEAK },
	});
	assert.equal(raErr.retryAfterMs, 25000);
});

test("capacity_unavailable refusal offers RFC L564 Try again (try-again) without unpriced Switch to Faster", () => {
	const view = m.cloudRefusalView(
		{ status: 503, code: "capacity_unavailable" },
		{ phase: "wake" },
	);
	assert.equal(
		view.body,
		"No cloud machines are free right now. Try again in a few minutes.",
	);
	// RFC L564 maps 503 capacity_unavailable to refusal.capacity_unavailable +
	// remedy.try_again ONLY; the priced Switch to Faster lives on the capacity
	// banner with its on-demand rate beside it, never as an unpriced card button.
	assert.deepEqual(
		view.actions.map((a) => a.id),
		["try-again"],
	);
	assert.equal(view.actions[0].label, "Try again");
});

test("refusal_key hint maps generic P4 codes to localized copy without reading message", () => {
	const err = m.CloudRefusal.fromResponse(503, {
		error: {
			code: "cloud_request_failed",
			refusal_key: "ui.chat.cloud_session.refusal.capacity_unavailable",
			message: "SECRET MARKER XYZ",
		},
	});
	assert.equal(err.code, "capacity_unavailable");
	const view = m.cloudRefusalView(err);
	assert.equal(
		view.body,
		"No cloud machines are free right now. Try again in a few minutes.",
	);
});

test("no raw server text ever leaks across a sweep of refusal codes/statuses", () => {
	const LEAK = "UNTRUSTED_TENANT_SECRET_MARKER";
	const codes = [
		[401, "login_required"],
		[402, "insufficient_credits"],
		[402, "billing_inactive"],
		[402, "billing_exhausted_running"],
		[403, "preview_not_enabled"],
		[400, "invalid_compute_mode"],
		[400, "cloud_images_unsupported"],
		[409, "run_limit"],
		[409, "session_running"],
		[409, "session_deleting"],
		[500, "internal_error"],
		[503, "capacity_unavailable"],
		[503, "admission_unavailable"],
		[403, "attestation_failed"],
		[403, "not_configured"],
	];
	for (const [status, code] of codes) {
		const view = m.cloudRefusalView(
			{
				status,
				code,
				limit: 3,
				body: {
					error: {
						code,
						message: `${LEAK} ${code}`,
						detail: `${LEAK} detail string`,
					},
				},
			},
			{ phase: "create" },
		);
		assert.ok(!JSON.stringify(view).includes(LEAK), `leak in ${code}`);
		if (view.silent) {
			// session_deleting (and silent session_running on non-patch) renders NO body.
			assert.equal(view.body, "", `silent refusal ${code} painted copy`);
		} else {
			assert.ok(view.body.length > 0, `non-silent refusal ${code} had no copy`);
		}
	}
});

test("cloud_images_unsupported and composer image gate use exact images.unsupported copy", () => {
	const view = m.cloudRefusalView(
		{ status: 400, code: "cloud_images_unsupported" },
		{ phase: "steer" },
	);
	const expected =
		"Image attachments aren't available on Radient Cloud yet. Remove the image or choose a computer.";
	assert.equal(view.body, expected);
	assert.equal(view.actions.length, 0);
	assert.equal(
		m.cloudImagesDisabledReason({
			cloudTargetIsCloud: true,
			localFallbackAtSend: false,
			imagesCount: 1,
		}),
		expected,
	);
	assert.equal(
		m.cloudImagesDisabledReason({
			cloudTargetIsCloud: false,
			localFallbackAtSend: true,
			imagesCount: 2,
		}),
		expected,
	);
	assert.equal(
		m.cloudImagesDisabledReason({
			cloudTargetIsCloud: true,
			localFallbackAtSend: false,
			imagesCount: 0,
		}),
		null,
	);
});

test("localFallbackAtSend requires disconnected non-offline home with eligible capacity (not gated on funded)", () => {
	// RFC §7.3 L448 forbids gating send/fallback readiness on `funded`.
	assert.equal(
		m.localFallbackAtSend({
			cloudTargetIsCloud: false,
			connected: false,
			offline: false,
			capacity: { ...CAP, funded: false },
		}),
		true,
	);
	assert.equal(
		m.localFallbackAtSend({
			cloudTargetIsCloud: false,
			connected: false,
			offline: false,
			capacity: CAP,
		}),
		true,
	);
	assert.equal(
		m.localFallbackAtSend({
			cloudTargetIsCloud: false,
			connected: true,
			offline: false,
			capacity: CAP,
		}),
		false,
	);
	assert.equal(
		m.localFallbackAtSend({
			cloudTargetIsCloud: true,
			connected: false,
			offline: false,
			capacity: CAP,
		}),
		false,
	);
});

test("cost normalizer drops held amounts so holds never render as spent", () => {
	const s = m.normalizeCloudSession({
		session_id: "cs_cost",
		status: "running",
		compute_mode: "cheap",
		cost: { basis: "quote", amount_usd: "0.05", held: "5.00" },
	});
	assert.ok(s);
	assert.equal(s.cost.amountUsd, "0.05");
	assert.equal("held" in s.cost, false);
});

test("normalizePublicRepoUrl accepts owner/repo and public HTTPS, rejects credentials and private hosts", () => {
	assert.equal(
		m.normalizePublicRepoUrl("owner/repo"),
		"https://github.com/owner/repo",
	);
	assert.equal(
		m.normalizePublicRepoUrl("https://github.com/org/repo.git"),
		"https://github.com/org/repo",
	);
	const credUrl = ["https://user:passw", "ord@github.com/org/repo"].join("");
	for (const bad of [
		"",
		"http://github.com/org/repo",
		credUrl,
		"https://127.0.0.1/org/repo",
		"https://192.168.1.5/org/repo",
		"https://10.0.0.2/org/repo",
		"file:///tmp/x/y",
		"https://github.com/onlyowner",
	]) {
		assert.equal(m.normalizePublicRepoUrl(bad), null, `should reject ${bad}`);
	}
});

test("cloud upload queue keeps failed uploads queued and removes only uploaded files", () => {
	const key = "draft-upload-test";
	m.clearQueuedCloudUploads(key);
	const a = new File(["aaa"], "a.txt");
	const b = new File(["bbb"], "b.txt");
	m.queueCloudDraftUploads(key, [a, b]);
	assert.equal(m.peekQueuedCloudUploads(key).length, 2);
	m.removeQueuedCloudUpload(key, a);
	assert.deepEqual(m.peekQueuedCloudUploads(key), [b]);
	m.clearQueuedCloudUploads(key);
	assert.equal(m.peekQueuedCloudUploads(key).length, 0);
	assert.ok(m.cloudUploadRelativePath("a.txt").includes("uploads"));
});

test("source hygiene: zero banned legacy identifier and zero redaction markers in touched sources", () => {
	const files = [
		"src/renderer/src/features/remote-compute/cloud-compute-model.ts",
		"src/renderer/src/features/remote-compute/cloud-compute-row.tsx",
		"src/renderer/src/shared/cloud-types.ts",
		"src/shared/desktop-contract.ts",
		"src/renderer/src/shared/store/canonical-sessions-store.ts",
	];
	for (const f of files) {
		const text = readFileSync(f, "utf8");
		assert.ok(!/\bcloudTargetReady\b/.test(text), `banned identifier in ${f}`);
		assert.ok(!text.includes(MASK), `redaction marker in ${f}`);
	}
});

test("P4 BFF list payload ({sessions: desktop rows, summaries: raw}) normalizes cleanly and temporary excludes cloud", () => {
	const rawSummary = {
		session_id: "cs_p4_1",
		title: "P4 cloud chat",
		status: "running",
		compute_mode: "cheap",
		pinned: true,
		created_at: "2026-12-27T10:00:00Z",
		updated_at: "2026-12-27T10:05:00Z",
		cost: { amount_usd: "0.12", basis: "quote", held: "3.00" },
	};
	const desktopRow = {
		id: "cloud:cs_p4_1",
		name: "P4 cloud chat",
		locality: "cloud",
		host_kind: "radient_cloud",
		cloud_session_id: "cs_p4_1",
		cloud_status: "running",
		pinned: true,
		cloud: rawSummary,
	};
	for (const payload of [
		{ sessions: [desktopRow], summaries: [rawSummary], next_cursor: null },
		{ sessions: [desktopRow], next_cursor: null },
	]) {
		const out = m.normalizeCloudSessionList(payload);
		assert.equal(out.sessions.length, 1);
		assert.equal(out.sessions[0].sessionId, "cs_p4_1");
		assert.equal(out.sessions[0].canonicalId, "cloud:cs_p4_1");
		assert.equal(out.sessions[0].title, "P4 cloud chat");
		assert.equal(out.sessions[0].status, "running");
		assert.equal(out.sessions[0].pinned, true);
		assert.ok(out.sessions[0].createdAt > 1700000000);
		assert.ok(out.sessions[0].updatedAt > 1700000000);
		assert.equal(out.sessions[0].cost.amountUsd, "0.12");
	}
	assert.equal(
		m.draftCreatesTemporary(
			{ temporary: true, computeTarget: { kind: "cloud", mode: "cheap" } },
			true,
		),
		false,
	);
});

test("C11: 403 preview_not_enabled requires machine code; unknown/uncoded 403 get generic + try-again", () => {
	const genericBody =
		"We could not start your session on Radient Cloud. Try again in a moment.";
	const previewBody = "Radient Cloud is not available for your account yet.";

	for (const err of [
		m.CloudRefusal.fromResponse(403, {
			error: { code: "edge_forbidden", message: "x" },
		}),
		{ status: 403, body: { error: { code: "edge_forbidden", message: "x" } } },
		{ status: 403, body: {} },
		m.CloudRefusal.fromResponse(403, {}),
		{ status: 403, code: "attestation_failed" },
	]) {
		const view = m.cloudRefusalView(err, { phase: "create" });
		assert.equal(view.slug, "generic");
		assert.equal(view.body, genericBody);
		assert.deepEqual(
			view.actions.map((a) => a.id),
			["try-again"],
		);
		assert.equal(view.actions[0].label, "Try again");
	}

	const previewViews = [
		m.cloudRefusalView(
			{ status: 403, body: { error: { code: "preview_not_enabled" } } },
			{ phase: "create" },
		),
		m.cloudRefusalView(
			{
				status: 403,
				refusal_key: "ui.chat.cloud_session.refusal.preview_not_enabled",
			},
			{ phase: "create" },
		),
		m.cloudRefusalView(
			m.CloudRefusal.fromResponse(403, {
				refusal_key: "ui.chat.cloud_session.refusal.preview_not_enabled",
			}),
			{ phase: "create" },
		),
		m.cloudRefusalView(
			m.CloudRefusal.fromResponse(403, {
				error: {
					code: "cloud_request_failed",
					refusal_key: "ui.chat.cloud_session.refusal.preview_not_enabled",
				},
			}),
			{ phase: "create" },
		),
	];
	for (const view of previewViews) {
		assert.equal(view.slug, "preview");
		assert.equal(view.body, previewBody);
	}

	// Specific coded branches below 403 still win by machine code.
	assert.equal(
		m.cloudRefusalView({ status: 403, code: "attestation_unavailable" }).slug,
		"attestation",
	);
	assert.equal(
		m.cloudRefusalView({ status: 403, code: "not_configured" }).slug,
		"not-configured",
	);
});

test("D2: clone alert example passes repo validator and CTA uses clone action key", () => {
	const menuSrc = readFileSync(
		"src/renderer/src/features/remote-compute/cloud-workspace-menu.tsx",
		"utf8",
	);
	const phMatch = menuSrc.match(REPO_PLACEHOLDER_LITERAL_RE);
	assert.ok(phMatch, "repoPlaceholderText literal present");
	const normalized = m.normalizePublicRepoUrl(phMatch[1]);
	assert.ok(normalized !== null, `placeholder passes validator: ${phMatch[1]}`);

	assert.ok(
		INVALID_REPO_ALERT_RE.test(menuSrc),
		"invalidRepo alert must use URL label + ownerRepoFormatText + repoPlaceholderText",
	);
	assert.ok(
		!menuSrc.includes("enter_a_full_url_like_https_mcp_example_com_mcp"),
	);
	assert.ok(!menuSrc.includes("mcp.example.com"));
	assert.ok(!menuSrc.includes("confirmation_modal.confirm"));
	assert.ok(menuSrc.includes('t("ui.chat.cloud_session.workspace.clone")'));
});

test("cloud start and handoff use one interruptible transcript wait, preserving its clock", () => {
	assert.equal(
		m.cloudSessionBannerModel({ status: "provisioning" }).kind,
		"none",
	);
	assert.notEqual(
		m.cloudSessionBannerModel({ status: "capacity_unavailable" }).kind,
		"none",
	);
	const line = (patch = {}) =>
		m.deriveWorkingLine(
			m.workingLineInputFor({
				waiting: true,
				starting: true,
				startingSince: 42000,
				compacting: false,
				cloudWait: "starting",
				unavailable: false,
				records: [],
				...patch,
			}),
		);
	const start = line();
	assert.equal(start.activity.kind, "starting_cloud");
	assert.equal(
		m.workingActivityText(start.activity),
		"Starting on Radient Cloud",
	);
	const waiting = line({ cloudWait: "waiting" });
	assert.equal(waiting.activity.kind, "waiting_for_agent");
	assert.equal(waiting.phase, start.phase);
	assert.equal(start.startedAt, 42000);
	assert.equal(waiting.startedAt, start.startedAt);
	assert.equal(line({ stopping: true }).activity.kind, "stopping");
	assert.equal(
		line({ starting: false, cloudWait: undefined }).activity.kind,
		"thinking",
	);
	assert.equal(line({ unavailable: true }), null);
	assert.equal(
		line({ waiting: false, starting: false, cloudWait: undefined }),
		null,
	);
});

const idle = { banked: 0, startedAt: null };
test("cloud duration banks only the observed open intervals, keeping phase and reconnect updates stable", () => {
	const resumed = m.advanceCloudDuration(idle, true, 4, 100);
	assert.equal(resumed.startedAt, 96);
	assert.equal(m.advanceCloudDuration(resumed, true, 0, 102), resumed);
	const paused = m.advanceCloudDuration(resumed, false, null, 110);
	assert.deepEqual(paused, { banked: 14, startedAt: null });
	assert.deepEqual(m.advanceCloudDuration(paused, true, null, 1000), {
		banked: 14,
		startedAt: 1000,
	});
});

test("rapid cloud switches use only the target's levels and wait on missing metadata", () => {
	const settings = m.cloudSettings({
		models: [
			{ provider: "fixed", model_id: "same", connected: true, efforts: [] },
			{ provider: "unknown", model_id: "same", connected: true },
			{
				provider: "known",
				model_id: "same",
				connected: true,
				efforts: ["high"],
			},
		],
	});
	const projected = (provider, effort_ladder) =>
		m.cloudComposerFrontend(
			"cloud:test",
			undefined,
			{
				model_selector: `${provider}/same`,
				effort_ladder,
			},
			idle,
			settings,
		).selected_model;
	const old = projected("prior", ["low", "medium"]);
	const target = (provider) => ({ provider, modelId: "same" });
	assert.deepEqual(m.cloudEffortChoices(old, target("fixed"), settings), []);
	assert.equal(
		m.cloudEffortChoices(old, target("unknown"), settings),
		undefined,
	);
	assert.deepEqual(m.cloudEffortChoices(old, target("known"), settings), [
		"high",
	]);
	const confirmed = projected("unknown", ["high", "max"]);
	assert.deepEqual(
		m.cloudEffortChoices(confirmed, target("unknown"), settings),
		["high", "max"],
	);
	const effort = { kind: "effort", change: { effort: "high" } };
	const team = { kind: "team", change: { team: "research" } };
	assert.equal(m.unsupportedCloudEffort(effort, confirmed), false);
	for (const ladder of [[], ["low"]]) {
		const restricted = projected("known", ladder);
		assert.deepEqual(
			m.cloudEffortChoices(restricted, undefined, settings),
			ladder,
		);
		assert.equal(m.unsupportedCloudEffort(effort, restricted), true);
		assert.deepEqual(m.settleCloudPick([effort, team], effort, false), [team]);
		assert.equal(m.unsupportedCloudEffort(team, restricted), false);
	}
});

test("cloud model choices are scoped to connected remote routes, keeping vendor ids opaque", () => {
	const settings = m.cloudSettings({
		models: [
			{
				provider: "radient",
				model_id: "vendor/the-model",
				name: "Routed",
				connected: true,
			},
			{
				provider: "vendor",
				model_id: "the-model",
				name: "Direct",
				connected: true,
				efforts: ["low", "medium", "low"],
			},
			{
				provider: "vendor",
				model_id: "the-model",
				name: "Duplicate",
				connected: true,
			},
			{ provider: "elsewhere", model_id: "remote", connected: false },
			{ provider: "local", model_id: "no-connection" },
		],
		teams: [{ name: "planner", label: "Planning" }, { name: "" }],
	});
	assert.deepEqual(
		settings.models.map((model) => model.selector),
		["radient/vendor/the-model", "vendor/the-model"],
	);
	assert.deepEqual(
		settings.teams.map((team) => team.name),
		["planner"],
	);
	const state = m.cloudComposerFrontend(
		"cloud:test",
		undefined,
		{
			model_selector: "vendor/the-model",
			effort: "medium",
			effective_identity: { team: "planner" },
			context_tokens: 1234,
			context_window: 64000,
			context_is_estimate: true,
		},
		idle,
		settings,
	);
	assert.equal(state.selected_model.provider, "vendor");
	assert.equal(state.selected_model.model_id, "the-model");
	assert.equal(state.selected_model.display_name, "Direct");
	assert.deepEqual(state.selected_model.reasoning_efforts, ["low", "medium"]);
	assert.equal(state.active_team, "planner");
	assert.equal(state.context_tokens, 1234);
	assert.equal(state.context_window, 64000);
	assert.equal(state.context_is_estimate, true);
});

test("cloud settlement is additive once beside the authoritative model receipt or legacy owner spend", () => {
	const cost = { amountUsd: "0.25", basis: "billed", held: "25.00" };
	const receipt = (projection) => {
		const state = m.cloudComposerFrontend(
			"cloud:test",
			undefined,
			projection,
			idle,
		);
		return m.sessionCost(state, state.last_usage, { costChannels: true });
	};
	const legacy = {
		cumulative_parent_cost: 0.31,
		subagent_cost: 0.07,
		subagent_cost_knowledge: "exact",
		child_costs: { helper: 0.07 },
		cost_knowledge: "exact",
	};
	const legacyCost = m.withCloudCompute(
		receipt({ ...legacy, spend_channels: { version: 9 } }),
		cost,
	);
	assert.equal(legacyCost.total, 0.63);
	assert.equal(legacyCost.compute.basis, "billed");
	const combined = m.withCloudCompute(
		receipt({ ...legacy, spend_channels: m.subscriptionSpend }),
		cost,
	);
	assert.equal(combined.channels.totalMicro, 12410000);
	assert.equal(combined.total, 12.66);
	assert.equal(
		combined.compute.funding.reduce((sum, row) => sum + row.micro, 0),
		12660000,
	);
	assert.equal(m.withCloudCompute(combined, cost), combined);
	const unknown = receipt({ usage: { input_tokens: 100 } });
	assert.equal(
		m.withCloudCompute(unknown, { amountUsd: "0", basis: "quote" }).text,
		m.UNPRICEABLE_TEXT,
	);
	assert.equal(m.withCloudCompute(unknown, cost).isFloor, true);
	for (const amountUsd of [undefined, "", "-0.1", "NaN", "0x42", "Infinity"])
		assert.equal(m.withCloudCompute(unknown, { ...cost, amountUsd }), unknown);
});

test("cloud team origin is explicit, and same-name cloud rows always win", () => {
	const local = { name: "private", source: "local" };
	const cloud = { name: "private" };
	const teamSource = (teams) =>
		m.cloudSettings({ teams }).teams.map((row) => row.source);
	assert.deepEqual(teamSource([local]), ["local"]);
	assert.deepEqual(teamSource([local, cloud]), ["cloud"]);
	assert.deepEqual(teamSource([cloud, local]), ["cloud"]);
});

test("a cloud team choice states when it will copy and keeps the picked label after confirmation", () => {
	const { teams } = m.cloudSettings({
		teams: [
			{ name: "private", label: "Planning", source: "local" },
			{ name: "existing", label: "Research" },
		],
	});
	const [local, remote] = m.cloudTeamOptions(teams, "existing");
	assert.equal(local.meta, "Copy to Radient Cloud");
	assert.equal(local.wrapMeta, true);
	assert.equal(local.current, false);
	assert.equal(remote.meta, "Radient Cloud");
	assert.equal(remote.current, true);
	const selected = m
		.cloudTeamOptions(teams, "private")
		.find((choice) => choice.current);
	assert.equal(selected.label, "Planning");
	assert.equal(selected.value, "private");
	assert.equal(selected.meta, "Radient Cloud");
});

test("rapid model, effort and team picks are applied once in order and never cross workspaces", () => {
	const model = {
		kind: "model",
		change: { provider: "radient", modelId: "vendor/test" },
		sessionId: "cloud:a",
		requestId: "1",
	};
	const effort = {
		kind: "effort",
		change: { effort: "high" },
		sessionId: "cloud:a",
		requestId: "2",
	};
	const team = {
		kind: "team",
		change: { team: "private", teamSource: "local" },
		sessionId: "cloud:a",
		requestId: "3",
	};
	const pending = [model, effort, team].reduce(m.queueCloudPick, []);
	assert.deepEqual(pending, [model, effort, team]);
	assert.equal(
		m.queueCloudPick(pending, { ...team, requestId: "extra" }),
		pending,
	);
	assert.deepEqual(m.settleCloudPick(pending, model, true), [effort, team]);
	assert.deepEqual(m.settleCloudPick(pending, model, false), [team]);
	const other = { ...model, sessionId: "cloud:b", requestId: "4" };
	const rebound = m.queueCloudPick(pending, other);
	assert.deepEqual(rebound, [other]);
	assert.equal(m.settleCloudPick(rebound, model, true), rebound);
});
