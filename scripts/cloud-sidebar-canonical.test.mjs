/**
 * Canonical cloud integration: sidebar sections (Pinned / Running / Today /
 * Yesterday), server-authoritative pins, page frontier exclusion, off-switch
 * rollback, draft.computeTarget ↔ draft.peer mutual exclusion, placement labels
 * and sentences, BFF endpoint paths and strict request schemas, and locale parity.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
if (!globalThis.crypto?.randomUUID) {
	globalThis.crypto = dom.window.crypto;
}

const bundle = await build({
	stdin: {
		contents: [
			'export { useCanonicalSessionsStore, cloudSummaryToCanonicalRow, mergeCloudCatalogueRows } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { sectionOf, sectionRows, relativeTime, relativeTimeSentence, showsCloudBirth } from "./src/renderer/src/features/chat/chat-list-sections";',
			'export { pinnedRows } from "./src/renderer/src/features/chat/chat-sections";',
			'export { pageFrontierMs, pageOrder } from "./src/renderer/src/features/chat/chat-sidebar-view";',
			'export { remoteDeviceLabel, remoteClause } from "./src/renderer/src/features/chat/chat-remote";',
			'export { panePlacement, placementLabel, placementSentence } from "./src/renderer/src/features/chat/device/chat-device-model";',
			'export { askAgentPlacement } from "./src/renderer/src/features/chat/ask-command";',
			'export { desktopRequestSchema, desktopEndpoint, desktopRequestByteBudget } from "./src/shared/desktop-contract";',
			'export { CLOUD_SESSION_PREFIX, cloudCanonicalSessionId, cloudUpstreamSessionId, isCloudSessionRow, normalizeCloudSession, normalizeCloudSessionList } from "./src/renderer/src/shared/cloud-types";',
			'export { registerCatalogue } from "./src/i18n/messages";',
			'export { setLocale } from "./src/renderer/src/shared/i18n/index";',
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
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom", "@tanstack/react-query"],
});
const bundlePath = new URL(
	"./_cloud-sidebar-canonical.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
test.after(async () => {
	await unlink(bundlePath).catch(() => {});
});
const m = await import(bundlePath.href);

const {
	useCanonicalSessionsStore,
	cloudSummaryToCanonicalRow,
	mergeCloudCatalogueRows,
	sectionOf,
	sectionRows,
	pinnedRows,
	pageFrontierMs,
	remoteDeviceLabel,
	remoteClause,
	panePlacement,
	placementLabel,
	placementSentence,
	askAgentPlacement,
	desktopRequestSchema,
	desktopEndpoint,
	desktopRequestByteBudget,
	CLOUD_SESSION_PREFIX,
	cloudCanonicalSessionId,
	cloudUpstreamSessionId,
	isCloudSessionRow,
	registerCatalogue,
	setLocale,
} = m;
const normalizeSummaryHelper = m.normalizeCloudSession;

const summary = (over = {}) => ({
	session_id: "cs_running1",
	title: "Audit logs review",
	status: "running",
	compute_mode: "cheap",
	observed_pool: "spot",
	restore_state: "fresh",
	pinned: false,
	created_at: 1700000000,
	updated_at: 1700000000,
	last_activity_at: 1700000000,
	...over,
});

test("desktopEndpoint maps cloud ops to P4 daemon BFF routes with exact verbs and bodies", () => {
	assert.deepEqual(
		m.desktopEndpoint(
			m.desktopRequestSchema.parse({ op: "cloud_capacity.read" }),
		),
		{
			path: "/v1/desktop/cloud-capacity",
			method: "GET",
		},
	);

	const list = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.list",
			limit: 50,
			includeArchived: true,
		}),
	);
	assert.equal(list.method, "GET");
	assert.equal(
		list.path,
		"/v1/desktop/cloud-sessions?limit=50&include_archived=true",
	);

	const create = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.create",
			computeMode: "cheap",
			idempotencyKey: "idem-1",
			clientRequestId: "3f6c2b1a-1111-4222-8333-444455556666",
			model: "default",
			repoUrl: "https://github.com/org/repo",
		}),
	);
	assert.equal(create.method, "POST");
	assert.equal(create.path, "/v1/desktop/cloud-sessions");
	assert.equal(create.body.compute_mode, "cheap");
	assert.equal(create.body.idempotency_key, "idem-1");
	// No local/mesh-only fields ever ride a cloud create (no peer, cwd, network_id, task ARN).
	for (const forbidden of [
		"peer",
		"cwd",
		"directory",
		"network_id",
		"task_arn",
		"size",
	]) {
		assert.equal(
			forbidden in create.body,
			false,
			`forbidden field ${forbidden} in cloud create`,
		);
	}

	const steer = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.steer",
			sessionId: "cs_abc",
			text: "Continue the review",
			requestId: "3f6c2b1a-1111-4222-8333-444455556667",
		}),
	);
	assert.equal(steer.path, "/v1/desktop/cloud-sessions/cs_abc/steer");
	assert.deepEqual(steer.body, {
		text: "Continue the review",
		request_id: "3f6c2b1a-1111-4222-8333-444455556667",
	});

	const patch = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.patch",
			sessionId: "cs_abc",
			computeMode: "fast",
		}),
	);
	assert.equal(patch.method, "PATCH");
	assert.deepEqual(patch.body, { compute_mode: "fast" });

	const wake = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.wake",
			sessionId: "cs_abc",
		}),
	);
	assert.equal(wake.method, "POST");
	assert.equal(wake.path, "/v1/desktop/cloud-sessions/cs_abc/wake");

	const dl = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.download",
			sessionId: "cs_abc",
			path: "src/index.ts",
		}),
	);
	assert.equal(dl.method, "POST");
	assert.equal(dl.path, "/v1/desktop/cloud-sessions/cs_abc/files/download-url");
	assert.deepEqual(dl.body, { path: "src/index.ts" });

	// P4 has NO `/v1/desktop/cloud-sessions/{bare}/stream` route: cloud streams
	// are served only by `GET /v1/desktop/sessions/{cloud:<bare>}/events` (the
	// route dispatches a `cloud:` prefix to `cloud_session_stream`).
	const streamBare = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.stream",
			sessionId: "cs_abc",
		}),
	);
	assert.equal(streamBare.method, "GET");
	assert.equal(streamBare.path, "/v1/desktop/sessions/cloud%3Acs_abc/events");
	assert.equal(streamBare.path.includes("?"), false);
	const streamCanonical = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "cloud_sessions.stream",
			sessionId: "cloud:cs_abc",
		}),
	);
	assert.equal(streamCanonical.path, streamBare.path);
});

test("cloud request schema rejects path traversal ids and invalid compute modes", () => {
	for (const badId of ["../etc/passwd", "a/b", "a.b", "a%2Fb", ""]) {
		const r = m.desktopRequestSchema.safeParse({
			op: "cloud_sessions.get",
			sessionId: badId,
		});
		assert.equal(r.success, false, `should reject sessionId ${badId}`);
	}
	const badMode = m.desktopRequestSchema.safeParse({
		op: "cloud_sessions.create",
		computeMode: "turbo",
	});
	assert.equal(badMode.success, false);
	// Byte budget accepts valid upload bodies.
	assert.ok(m.desktopRequestByteBudget("cloud_sessions.upload") >= 6_000_000);
});

test("cloud rows merge into Pinned, Running, Today and Yesterday with server-authoritative pins", () => {
	const now = new Date(2026, 11, 27, 12, 0, 0).getTime();
	const nowSec = now / 1000;
	const todaySec = nowSec - 60;
	const yesterdaySec = nowSec - 26 * 3600;

	const rows = [
		m.cloudSummaryToCanonicalRow(
			m.normalizeCloudSession({
				...summary({
					session_id: "cs_run",
					status: "running",
					busy: true,
					turn_running: true,
				}),
				updated_at: todaySec,
				created_at: todaySec,
				last_activity_at: todaySec,
			}),
		),
		m.cloudSummaryToCanonicalRow(
			m.normalizeCloudSession({
				...summary({ session_id: "cs_prov", status: "provisioning" }),
				updated_at: todaySec,
				created_at: todaySec,
				last_activity_at: todaySec,
			}),
		),
		m.cloudSummaryToCanonicalRow(
			m.normalizeCloudSession({
				...summary({ session_id: "cs_today", status: "hibernated" }),
				updated_at: todaySec,
				created_at: todaySec,
				last_activity_at: todaySec,
				pinned: true,
			}),
		),
		m.cloudSummaryToCanonicalRow(
			m.normalizeCloudSession({
				...summary({ session_id: "cs_yest", status: "hibernated" }),
				updated_at: yesterdaySec,
				created_at: yesterdaySec,
				last_activity_at: yesterdaySec,
			}),
		),
	];

	assert.equal(rows[0].locality, "cloud");
	assert.equal(rows[0].host_kind, "radient_cloud");
	assert.equal(rows[0].session_id, "cloud:cs_run");
	assert.equal(rows[0].owner_device, "");
	assert.equal(rows[0].owner_device_name, "Radient Cloud");

	// Pinned via server `pinned: true` — local pin index empty and ignored.
	const pinned = pinnedRows(rows, true);
	assert.deepEqual(
		pinned.map((r) => r.session_id),
		["cloud:cs_today"],
	);
	const sections = sectionRows(rows, now, "active", false);
	assert.deepEqual(sections.running.map((r) => r.session_id).sort(), [
		"cloud:cs_prov",
		"cloud:cs_run",
	]);
	assert.deepEqual(
		sections.today.map((r) => r.session_id),
		["cloud:cs_today"],
	);
	assert.deepEqual(
		sections.yesterday.map((r) => r.session_id),
		["cloud:cs_yest"],
	);
});

test("Legacy Cloud heartbeats cannot promote idle or failed rows above genuine activity", () => {
	const birth = Date.parse("2026-12-31T11:00:00Z") / 1000;
	const now = birth + 90000;
	const local = {
		session_id: "device",
		locality: "local",
		created_at: now - 720,
		updated_at: now - 480,
	};
	for (const status of ["running", "failed"]) {
		for (const poll of [now, now + 30]) {
			const raw = {
				session_id: "idle",
				status,
				busy: false,
				turn_running: false,
				created_at: birth,
				updated_at: poll,
				last_activity_at: poll,
			};
			const paired = m.normalizeCloudSessionList({
				summaries: [raw],
				sessions: [{ id: "cloud:idle", cloud: raw, mtime: poll }],
			});
			const { sessions } = mergeCloudCatalogueRows([local], paired.sessions, {
				capacityEnabled: true,
			});
			const row = sessions[1];
			assert.deepEqual(
				[
					sectionOf(row, poll * 1000, "active"),
					m.relativeTime(row, poll * 1000, "active"),
					row.updated_at,
				],
				["yesterday", "1d", birth],
			);
			assert.equal(m.pageOrder(sessions, "active-first", "active")[0], local);
			assert.equal(row.cloud_activity_fallback, true);
			assert.equal(m.showsCloudBirth(row, "active"), true);
			assert.equal(m.showsCloudBirth(row, "created"), false);
			assert.equal(
				m.relativeTimeSentence(row, poll * 1000, "active"),
				"created 1 day ago",
			);
			const fresh = cloudSummaryToCanonicalRow(
				m.normalizeCloudSession({
					...raw,
					conversation_activity_at: new Date(poll * 1000).toISOString(),
				}),
			);
			assert.equal(m.showsCloudBirth(fresh, "active"), false);
			assert.equal(
				m.pageOrder([local, fresh], "active-first", "active")[0],
				fresh,
			);
			assert.equal(
				m.pageOrder([local, fresh], "active-first", "created")[1],
				fresh,
			);
			assert.equal(
				m.relativeTimeSentence(fresh, poll * 1000, "active"),
				"last active just now",
			);
		}
	}
});

test("fallback dates use the full Created sentence in RTL and long-label locales", (t) => {
	const created_at = 1_790_000_000;
	const row = cloudSummaryToCanonicalRow(
		m.normalizeCloudSession({
			session_id: "legacy",
			status: "failed",
			created_at,
			last_activity_at: created_at + 3600,
		}),
	);
	t.after(() => setLocale("en"));
	for (const locale of ["ar", "ur", "es"]) {
		registerCatalogue(
			locale,
			JSON.parse(
				readFileSync(
					`src/i18n/catalogues/${locale}/ui.chat.sidebar_view.json`,
					"utf8",
				),
			),
		);
		setLocale(locale);
		const now = (created_at + 3600) * 1000;
		const label = m.relativeTimeSentence(row, now, "active");
		assert.ok(label && !label.includes("created"));
		assert.equal(label, m.relativeTimeSentence(row, now, "created"));
		assert.notEqual(
			label,
			m.relativeTimeSentence(
				{ ...row, cloud_activity_fallback: false },
				now,
				"active",
			),
		);
	}
});

test("Cloud list polls never turn a missing server clock into sidebar activity", (t) => {
	let now = new Date(2026, 10, 1, 23, 59).getTime();
	t.mock.method(Date, "now", () => now);
	const local = {
		session_id: "here",
		locality: "local",
		updated_at: now / 1000 - 480,
	};
	const failed = {
		session_id: "old",
		status: "failed",
		last_activity_at: now / 1000,
		updated_at: now,
		mtime: now,
	};
	const poll = () => {
		const { sessions } = m.normalizeCloudSessionList({
			summaries: [
				{
					...failed,
					last_activity_at: now / 1000,
					updated_at: now,
					mtime: now,
				},
			],
		});
		const result = mergeCloudCatalogueRows([local], sessions, {
			capacityEnabled: true,
		});
		return m.pageOrder(result.sessions, "active-first", "active");
	};
	const first = poll();
	now += 120_000;
	const next = poll();
	assert.deepEqual(next, first);
	assert.equal(next[0], local);
	assert.equal(next[1].session_id, "cloud:old");
	for (const basis of ["active", "created"]) {
		assert.equal(sectionOf(next[1], now, basis), "older");
		assert.equal(m.relativeTime(next[1], now, basis), "");
	}
});

test("Cloud activity outranks metadata for idle, failed and fresh rows across a local midnight", () => {
	const now = new Date(2026, 10, 2, 0, 1).getTime();
	const active = new Date(2026, 10, 1, 0, 30).getTime() / 1000;
	const born = active - 3600;
	const iso = new Date(active * 1000)
		.toISOString()
		.replace(".000Z", ".987654321Z");
	const normal = {
		session_id: "idle",
		status: "running",
		turn_running: false,
		busy: false,
	};
	for (const status of ["running", "failed", "hibernated"]) {
		for (const value of [
			iso,
			active,
			String(active),
			active * 1000,
			String(active * 1000),
		]) {
			const detail = {
				...normal,
				status,
				last_activity_at: now,
				conversation_activity_at: iso,
				created_at: value,
				updated_at: now,
			};
			const row = cloudSummaryToCanonicalRow(m.normalizeCloudSession(detail));
			assert.equal(row.updated_at, active);
			assert.equal(sectionOf(row, now, "active"), "yesterday");
			assert.equal(row.created_at, active);
			assert.equal(sectionOf(row, now, "created"), "yesterday");
			assert.equal(
				sectionOf(
					cloudSummaryToCanonicalRow(
						m.normalizeCloudSession({ ...detail, created_at: born }),
					),
					now,
					"created",
				),
				"week",
			);
		}
	}
	const initial = mergeCloudCatalogueRows(
		[],
		[
			m.normalizeCloudSession({
				...normal,
				created_at: born,
				conversation_activity_at: iso,
			}),
		],
		{ capacityEnabled: true },
	);
	let state = initial;
	for (const patch of [
		{},
		{ updated_at: now },
		{ created_at: born, updated_at: now },
	]) {
		const failure = m.normalizeCloudSession({
			...normal,
			status: "failed",
			...patch,
		});
		state = mergeCloudCatalogueRows(state.sessions, [failure], {
			capacityEnabled: true,
			previousSummaries: state.cloudSummaries,
		});
		assert.equal(state.sessions[0].updated_at, active);
		assert.equal(state.sessions[0].created_at, born);
		assert.equal(state.sessions[0].cloud_status, "failed");
	}
});

test("Cloud projections supply only matching clocks when raw summaries are sparse", () => {
	const old = 1_780_000_000;
	const a = { session_id: "a", created_at: old - 60, updated_at: old + 86_400 };
	const iso = (at) => new Date(at * 1000).toISOString();
	const b = { session_id: "b", conversation_activity_at: iso(old + 30) };
	const row = {
		id: "cloud:a",
		conversation_activity_at: iso(old),
		mtime: (old + 90) * 1000,
	};
	const other = {
		id: "cloud:b",
		conversation_activity_at: iso(old + 90),
		mtime: old + 90,
	};
	const { sessions } = m.normalizeCloudSessionList({
		summaries: [a, b],
		sessions: [other, row],
	});
	assert.deepEqual(
		sessions.map((s) => s.updatedAt),
		[old, old + 30],
	);
	assert.equal(m.normalizeCloudSession({ ...row, cloud: a }).updatedAt, old);
	assert.equal(
		m.normalizeCloudSession({ ...a, canonical_row: row }).updatedAt,
		old,
	);
	assert.equal(
		m.normalizeCloudSession({ ...a, canonical_row: other }).updatedAt,
		a.created_at,
	);
	for (const unknown of [
		0,
		"0",
		-1,
		"-1",
		"invalid",
		"0001-01-01T00:00:00Z",
		1e30,
		null,
		undefined,
		"2026-11-02T04:31:00",
		old,
	]) {
		const s = m.normalizeCloudSession({
			...a,
			last_activity_at: old,
			conversation_activity_at: unknown,
			created_at: null,
		});
		assert.equal(s.updatedAt, 0);
		assert.equal(s.createdAt, 0);
	}
});

test("Cloud list and detail projections cannot promote metadata, birth or poll time to activity", () => {
	const born = 1_793_334_660;
	const active = 1_793_507_460;
	const now = 1_793_595_660;
	const session = { session_id: "idle", status: "running", busy: false };
	const known = m.normalizeCloudSession({
		...session,
		created_at: born,
		conversation_activity_at: new Date(active * 1000).toISOString(),
	});
	const seed = mergeCloudCatalogueRows([], [known], { capacityEnabled: true });
	for (const [created_at, updated_at, mtime, cold] of [
		[null, now, now, 0],
		[born, null, born, born],
		[born, now, now, born],
		[null, null, now, 0],
	]) {
		const raw = {
			...session,
			created_at,
			updated_at,
			...(!created_at && !updated_at && { last_activity_at: null }),
		};
		const row = { id: "cloud:idle", mtime, cloud: raw };
		const pair = m.normalizeCloudSessionList({
			summaries: [raw],
			sessions: [row],
		});
		for (const wire of [
			pair.sessions[0],
			m.normalizeCloudSession({ ...raw, canonical_row: row }),
			m.normalizeCloudSession(row),
		]) {
			const next = mergeCloudCatalogueRows(seed.sessions, [wire], {
				capacityEnabled: true,
				previousSummaries: seed.cloudSummaries,
			});
			assert.equal(next.sessions[0].updated_at, active);
			assert.equal(wire.updatedAt, cold);
			assert.equal(wire.activityFallback, true);
		}
	}
	// Neither an earlier correction nor a new turn should stick to the old clock.
	for (const last_activity_at of [active - 60, now]) {
		const raw = {
			...session,
			conversation_activity_at: new Date(last_activity_at * 1000).toISOString(),
			turn_running: last_activity_at === now,
		};
		const next = mergeCloudCatalogueRows(
			seed.sessions,
			[m.normalizeCloudSession(raw)],
			{
				capacityEnabled: true,
				previousSummaries: seed.cloudSummaries,
			},
		);
		assert.equal(next.sessions[0].updated_at, last_activity_at);
		if (raw.turn_running)
			assert.equal(
				sectionOf(next.sessions[0], now * 1000, "active"),
				"running",
			);
	}
});

test("Cloud ISO without a zone is UTC, including at local midnight after DST", (t) => {
	const saved = process.env.TZ;
	process.env.TZ = "America/Toronto";
	t.after(() => {
		if (saved === undefined) Reflect.deleteProperty(process.env, "TZ");
		else process.env.TZ = saved;
	});
	const stamp = 1_793_593_860;
	const now = (stamp + 1800) * 1000;
	const session = {
		session_id: "zoned",
		status: "failed",
		canonical_row: { id: "cloud:zoned", mtime: stamp },
	};
	for (const last_activity_at of [
		"2026-11-02T04:31:00",
		"2026-11-02T04:31:00.123456789Z",
		"2026-11-01T23:31:00-05:00",
		"2026-11-02T05:31:00+01:00",
	]) {
		const summary = m.normalizeCloudSession({
			...session,
			created_at: last_activity_at,
			conversation_activity_at: last_activity_at,
		});
		assert.equal(summary.createdAt, stamp);
		assert.equal(
			summary.activityFallback,
			last_activity_at === "2026-11-02T04:31:00",
		);
		assert.equal(summary.updatedAt, stamp, last_activity_at);
		const row = cloudSummaryToCanonicalRow(summary);
		assert.equal(sectionOf(row, now, "active"), "yesterday");
		assert.equal(m.relativeTime(row, now, "active"), "30m");
	}
});

test("pageFrontierMs ignores cloud rows so peer pagination cursor never skips local rows", () => {
	const localOnly = [
		{ session_id: "loc_1", locality: "local", updated_at: 1000 },
		{ session_id: "loc_2", locality: "local", updated_at: 900 },
	];
	const withCloud = [
		...localOnly,
		{
			session_id: "cloud:cs_new",
			locality: "cloud",
			host_kind: "radient_cloud",
			updated_at: 999999999,
		},
	];
	assert.equal(pageFrontierMs(withCloud), pageFrontierMs(localOnly));
});

test("capacity off-switch (enabled:false) removes cloud rows and leaves local/remote untouched", () => {
	const baseLocal = [
		{ session_id: "loc_keep", locality: "local", pinned: false },
		{
			session_id: "peer_keep",
			locality: "remote",
			owner_device: "d_1",
			pinned: false,
		},
	];
	const summaryObj = m.normalizeCloudSession(summary({ session_id: "cs_off" }));
	const on = mergeCloudCatalogueRows(baseLocal, [summaryObj], {
		capacityEnabled: true,
	});
	assert.equal(on.sessions.length, 3);
	assert.equal(on.cloudCatalogueEnabled, true);

	const off = mergeCloudCatalogueRows(on.sessions, [summaryObj], {
		capacityEnabled: false,
	});
	assert.equal(off.cloudCatalogueEnabled, false);
	assert.equal(off.cloudSummaries && Object.keys(off.cloudSummaries).length, 0);
	assert.deepEqual(
		off.sessions.map((r) => r.session_id),
		["loc_keep", "peer_keep"],
	);
});

test("draft.computeTarget and draft.peer are mutually exclusive on the live store", () => {
	const store = useCanonicalSessionsStore.getState();
	const key = "draft-cloud-mutual-test";
	// Seed a draft row through store updateDraft create path (full identity patch).
	useCanonicalSessionsStore.setState((state) => ({
		drafts: {
			...state.drafts,
			[key]: {
				key,
				createRequestId: "req-mutual-1",
				admissionRequestId: "adm-mutual-1",
				text: "",
				pending: false,
				peer: "d_peer_mesh_1",
			},
		},
	}));
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].peer,
		"d_peer_mesh_1",
	);

	// Picking cloud clears peer (never stuffs cloud into peer).
	useCanonicalSessionsStore
		.getState()
		.setDraftComputeTarget(key, { kind: "cloud", mode: "cheap" });
	const afterCloud = useCanonicalSessionsStore.getState().drafts[key];
	assert.deepEqual(afterCloud.computeTarget, { kind: "cloud", mode: "cheap" });
	assert.equal(afterCloud.peer, undefined);

	// Picking a mesh peer clears computeTarget.
	useCanonicalSessionsStore.getState().setDraftPeer(key, "d_peer_mesh_2");
	const afterPeer = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(afterPeer.computeTarget, undefined);
	assert.equal(afterPeer.peer, "d_peer_mesh_2");

	// Picking local (peer null) also clears computeTarget when cloud was set.
	useCanonicalSessionsStore
		.getState()
		.setDraftComputeTarget(key, { kind: "cloud", mode: "fast" });
	useCanonicalSessionsStore.getState().setDraftPeer(key, null);
	const afterLocal = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(afterLocal.computeTarget, undefined);
	assert.equal(afterLocal.peer, undefined);

	useCanonicalSessionsStore.getState().setPreferredCloudMode("cheap");
});

test("DevicePlacement cloud-draft and cloud labels/sentences and remoteClause match exact copy", () => {
	const cd = panePlacement({
		draft: { deviceId: null, name: "" },
		computeTarget: { kind: "cloud", mode: "cheap" },
		host: null,
		move: undefined,
		reachableFor: () => null,
	});
	assert.equal(cd.kind, "cloud-draft");
	assert.equal(placementLabel(cd), "New on Radient Cloud");
	assert.equal(
		placementSentence(cd),
		"New conversations start on Radient Cloud. Click to choose where conversations run.",
	);

	const live = panePlacement({
		draft: null,
		cloudHost: true,
		host: null,
		move: undefined,
		reachableFor: () => null,
	});
	assert.equal(live.kind, "cloud");
	assert.equal(placementLabel(live), "On Radient Cloud");
	assert.equal(
		placementSentence(live),
		"This conversation runs on Radient Cloud.",
	);

	const row = {
		session_id: "cloud:cs_a",
		locality: "cloud",
		host_kind: "radient_cloud",
		owner_device: "",
		owner_device_name: "Radient Cloud",
	};
	assert.equal(remoteDeviceLabel(row), "Radient Cloud");
	assert.equal(remoteClause(row, null), "on Radient Cloud");
	assert.equal(isCloudSessionRow(row), true);
	assert.equal(cloudUpstreamSessionId(row), "cs_a");
	assert.equal(cloudCanonicalSessionId("cs_a"), "cloud:cs_a");

	const ask = askAgentPlacement({
		sessionId: "cloud:cs_a",
		backendUrl: "http://127.0.0.1:4097",
		sessions: [row],
		placementFacts: {},
	});
	assert.deepEqual(ask, { kind: "elsewhere", device: "Radient Cloud" });
});

test("all 12 locales ship exact cloud_session key sets with matching placeholders", () => {
	const en = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.chat.cloud_session.json", "utf8"),
	);
	const locales = [
		"ar",
		"es",
		"fr",
		"hi",
		"ko",
		"pt",
		"ru",
		"uk",
		"ur",
		"vi",
		"zh-CN",
	];
	const paramsOf = (s) => {
		const names = new Set();
		for (const m of s.matchAll(/\{(\w+)[,}]/g)) names.add(m[1]);
		return [...names].sort();
	};
	for (const loc of locales) {
		const cat = JSON.parse(
			readFileSync(
				`src/i18n/catalogues/${loc}/ui.chat.cloud_session.json`,
				"utf8",
			),
		);
		assert.deepEqual(
			Object.keys(cat).sort(),
			Object.keys(en).sort(),
			`keys mismatch in ${loc}`,
		);
		for (const k of Object.keys(en)) {
			assert.deepEqual(
				paramsOf(cat[k]),
				paramsOf(en[k]),
				`params mismatch ${loc} ${k}`,
			);
			assert.ok(!cat[k].includes("..."), `ASCII ellipsis in ${loc} ${k}`);
			assert.ok(!cat[k].includes("!"), `bang in ${loc} ${k}`);
		}
		const dev = JSON.parse(
			readFileSync(`src/i18n/catalogues/${loc}/ui.chat.device.json`, "utf8"),
		);
		assert.equal(typeof dev["ui.chat.device.sentence.cloud"], "string");
		assert.equal(typeof dev["ui.chat.device.sentence.draft_cloud"], "string");
	}
});
