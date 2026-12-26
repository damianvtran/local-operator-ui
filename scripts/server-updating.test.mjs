/**
 * "The server is updating" instead of failures while `lop update` reloads the
 * daemon in place.
 *
 * WHAT THIS PINS, and why each half matters:
 *
 *  - the fence predicate recognises local-operator's reload admission answer
 *    (`503 {"detail": "service is preparing a safe reload; retry shortly"}`,
 *    `server/reload.py`) and the coded form a future backend may send - and
 *    NOTHING else: a genuine plane-closed 503 must keep its real copy;
 *  - main rewrites the fence into the `serverUpdating` code and opens a bounded
 *    window in the daemon state machine; inside it missed probes do not move the
 *    state toward `detached`, and follow-on failures keep their code with a
 *    display-only hint (asks treat `transport.failed` as unknown-outcome, so a
 *    code rewrite could double-send);
 *  - the window closes on proof the update landed, and EXPIRES to today's real
 *    error behaviour at its cap - a daemon wedged behind its fence is still
 *    reported;
 *  - the renderer reads the code (and the hint) into one neutral sentence, a
 *    status-strip row with a spinner and no Retry, and an `updating` error kind.
 *
 * Pure logic, bundled in memory with an injected clock and a stubbed `fetch`:
 * nothing waits out a real interval and no daemon is started.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();
const load = async (contents) => {
	const bundle = await build({
		stdin: { contents, resolveDir: ROOT, loader: "ts" },
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		alias: {
			"@shared": "./src/renderer/src/shared",
			"@features": "./src/renderer/src/features",
		},
		/*
		 * The renderer modules reach `window`-bound stores through their imports;
		 * nothing here renders, so those are left to resolve as the desktop suite's
		 * other renderer bundles do.
		 */
		logLevel: "silent",
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);
};

const contract = await load('export * from "./src/shared/desktop-contract";');
const state = await load('export * from "./src/main/backend/daemon-status";');
const transport = await load('export * from "./src/main/desktop-transport";');
const renderer = await load(
	[
		'export { t } from "./src/i18n";',
		'export { DesktopControlError, UserFacingError, userFacingMessage, isServerUpdatingError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
		'export { backendErrorKind, backendCompatibilityMessage, BACKEND_ERROR_REMEDY } from "./src/renderer/src/shared/api/local-operator/backend-error";',
		'export { chatStatusDisplay } from "./src/renderer/src/features/chat/chat-status";',
	].join("\n"),
);

const FENCE = "service is preparing a safe reload; retry shortly";
const PLANE_CLOSED =
	"Desktop controls require a backend started by the desktop app.";
const UPDATING_EN =
	"The Local Operator server is updating. It will be back in a moment.";

/* ------------------------------------------------------- the fence predicate */

test("the fence predicate: the legacy sentence and the coded form, on a 503 only", () => {
	const { isServeReloadFence, SERVE_RELOAD_FENCE_DETAIL } = contract;
	// The constant IS the backend's sentence, byte for byte (measured on a real
	// 0.101.37/0.101.38 reload, 2026-11-09).
	assert.equal(SERVE_RELOAD_FENCE_DETAIL, FENCE);
	assert.equal(isServeReloadFence(503, { detail: FENCE }), true);
	assert.equal(
		isServeReloadFence(503, {
			detail: {
				code: "serve_reloading",
				message: FENCE,
				retry_after_ms: 1000,
			},
		}),
		true,
	);
});

test("the fence predicate refuses everything that is not the fence", () => {
	const { isServeReloadFence } = contract;
	// A genuinely closed plane is NOT an update: its real copy must survive.
	assert.equal(isServeReloadFence(503, { detail: PLANE_CLOSED }), false);
	// The right sentence on the wrong status.
	assert.equal(isServeReloadFence(500, { detail: FENCE }), false);
	assert.equal(isServeReloadFence(200, { detail: FENCE }), false);
	// Near-misses and other shapes.
	assert.equal(isServeReloadFence(503, { detail: `${FENCE}.` }), false);
	assert.equal(isServeReloadFence(503, { detail: { code: "other" } }), false);
	assert.equal(isServeReloadFence(503, { detail: { message: FENCE } }), false);
	assert.equal(isServeReloadFence(503, null), false);
	assert.equal(isServeReloadFence(503, FENCE), false);
	assert.equal(isServeReloadFence(503, {}), false);
});

/* ------------------------------------------------- the state machine window */

const identity = {
	url: "http://127.0.0.1:7341",
	instanceId: "inst-synthetic-a",
	pid: 4242,
	version: "0.0.0-test",
	prefix: "/tmp/synthetic",
	installKind: "uv",
};

const machine = () => {
	const clock = { now: 1_000_000 };
	const m = new state.DaemonStateMachine(() => clock.now);
	m.attach(identity, { owned: false });
	return { m, clock };
};

test("the bound sits above the measured reload distribution", () => {
	// Measured n = 11, median 3.43 s, max 5.06 s (fence -> successor answer); the
	// backend's own worst fence is ~32 s. The window must exceed both.
	assert.ok(state.SERVER_UPDATING_EXTEND_MS > 5_060 + 30_000);
	assert.ok(state.SERVER_UPDATING_CAP_MS > 32_000 + 5_060 + 30_000);
	assert.ok(state.SERVER_UPDATING_CAP_MS >= state.SERVER_UPDATING_EXTEND_MS);
});

test("a fence answer opens the window once, and the snapshot says so", () => {
	const { m } = machine();
	assert.equal(m.snapshot().updating, false);
	assert.equal(m.noteServerUpdating(), true, "the first fence opens it");
	assert.equal(m.noteServerUpdating(), false, "later fences only extend it");
	assert.equal(m.isServerUpdating(), true);
	assert.equal(m.snapshot().updating, true);
});

test("each fence answer extends the window, and the cap bounds it", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	// Extended by every fence, so a long reload never lapses mid-way: three
	// half-window steps (90 s) outlive one un-extended window (60 s)...
	for (let i = 0; i < 3; i++) {
		clock.now += state.SERVER_UPDATING_EXTEND_MS / 2;
		assert.equal(m.isServerUpdating(), true, `still updating at step ${i}`);
		m.noteServerUpdating();
	}
	// ...but never past the cap from the first sighting, however many fences.
	clock.now = 1_000_000 + state.SERVER_UPDATING_CAP_MS - 1;
	m.noteServerUpdating();
	assert.equal(m.isServerUpdating(), true);
	clock.now = 1_000_000 + state.SERVER_UPDATING_CAP_MS;
	assert.equal(m.isServerUpdating(), false, "the cap is a hard ceiling");
	// A fence after the cap does NOT reopen it: a daemon stuck behind its fence
	// is the condition the cap exists to report.
	m.noteServerUpdating();
	assert.equal(m.isServerUpdating(), false);
	assert.equal(m.snapshot().updating, false);
});

test("MAJOR-1: pre-fence-started 200 during drain never closes window or resets cap anchor; post-fence admitted answer closes once and retires episode", () => {
	const { m, clock } = machine();
	const seqBeforeFence = m.currentFenceSeq();
	const startedBeforeFence = clock.now - 500; // dispatched 500 ms BEFORE window
	assert.equal(m.noteServerUpdating(), true);
	const anchor = m.updateEpisodeCapAnchor();
	assert.equal(anchor, clock.now);

	// Slow pre-fence read resolves 200 from draining old image A during drain.
	clock.now += 1_200;
	m.observe({ kind: "identified" }); // /health is fence-exempt during drain
	const moved = m.recordTransportSuccess({
		requestFenceSeq: seqBeforeFence,
		requestStartedAt: startedBeforeFence,
	});
	assert.equal(moved, false, "straggler 200 does not move state or close");
	assert.equal(
		m.isServerUpdating(),
		true,
		"window stays open on pre-fence 200",
	);
	assert.equal(m.snapshot().updating, true);
	assert.equal(m.updateEpisodeCapAnchor(), anchor, "cap anchor unchanged");
	assert.equal(
		m.getState(),
		"attached",
		"liveness recorded without flapping state",
	);
	assert.ok(
		m.snapshot().lastTransportAt === clock.now,
		"straggler 200 still counted as transport liveness",
	);

	// Request started after first fence, but a LATER fence answered while it was
	// in flight -> its generation is stale too and cannot close.
	const seqAfterFirstFence = m.currentFenceSeq();
	const startedAfterFirstFence = clock.now + 100;
	clock.now += 400;
	m.noteServerUpdating(); // another fence answered at +400 ms while request out
	clock.now += 200;
	assert.equal(
		m.recordTransportSuccess({
			requestFenceSeq: seqAfterFirstFence,
			requestStartedAt: startedAfterFirstFence,
		}),
		false,
		"request overtaken by a newer fence does not close window",
	);
	assert.equal(m.isServerUpdating(), true);
	assert.equal(m.updateEpisodeCapAnchor(), anchor);

	// Genuine post-fence request with NO fence arriving during its flight, and
	// aligned identity -> closes cleanly and retires episode cap anchor.
	const goodSeq = m.currentFenceSeq();
	const goodStart = clock.now; // >= lastFenceAnswerAt
	clock.now += 300;
	assert.equal(
		m.recordTransportSuccess({
			requestFenceSeq: goodSeq,
			requestStartedAt: goodStart,
		}),
		true,
		"post-fence aligned admitted answer closes window",
	);
	assert.equal(m.isServerUpdating(), false);
	assert.equal(m.snapshot().pairing.available, true);
	assert.equal(m.updateEpisodeCapAnchor(), null, "completed episode retired");

	// A genuinely NEW update episode after verified healthy close opens fresh.
	clock.now += 60_000;
	assert.equal(m.noteServerUpdating(), true);
	assert.equal(m.updateEpisodeCapAnchor(), clock.now);
	assert.equal(m.isServerUpdating(), true);
});

test("MAJOR-1 cap continuity: episode cap anchor never resets across lapse, straggler fences, or pre-fence straggler 200s; straggler fences never reopen lapsed window", () => {
	const { m, clock } = machine();
	const start = clock.now;
	m.noteServerUpdating();
	assert.equal(m.updateEpisodeCapAnchor(), start);

	// Interleave straggler 200s (older fence generations) and fence extensions.
	for (let i = 1; i <= 3; i++) {
		clock.now = start + i * 15_000;
		m.observe({ kind: "identified" });
		m.recordTransportSuccess({
			requestFenceSeq: m.currentFenceSeq() - 1,
			requestStartedAt: start - 10_000,
		});
		assert.equal(m.isServerUpdating(), true, `still updating in cycle ${i}`);
		assert.equal(m.updateEpisodeCapAnchor(), start, "anchor never reset");
		m.noteServerUpdating();
		assert.equal(m.updateEpisodeCapAnchor(), start);
	}

	// Last fence of the loop was at start + 45 s, so its window expires at
	// start + 105 s - still INSIDE the 120 s episode cap. Lapse at +106 s must
	// not reset the episode cap anchor, and straggler fences after that lapse
	// (or after the +120 s cap) never reopen blue.
	clock.now = start + 45_000 + state.SERVER_UPDATING_EXTEND_MS + 1_000;
	assert.equal(m.isServerUpdating(), false, "lapsed after 60 s silence");
	assert.equal(
		m.updateEpisodeCapAnchor(),
		start,
		"lapse did not retire anchor",
	);
	m.noteServerUpdating();
	assert.equal(m.isServerUpdating(), false, "straggler fence does not reopen");
	assert.equal(m.updateEpisodeCapAnchor(), start);
	clock.now = start + state.SERVER_UPDATING_CAP_MS;
	assert.equal(
		m.isServerUpdating(),
		false,
		"cap ceiling still anchored at first sighting",
	);
	assert.equal(m.updateEpisodeCapAnchor(), start);

	// Proven healthy recovery outside window retires the capped episode so a
	// genuinely new later update gets its own fresh cap ceiling.
	m.recordTransportSuccess();
	assert.equal(m.updateEpisodeCapAnchor(), null);
	clock.now += 10_000;
	assert.equal(
		m.noteServerUpdating(),
		true,
		"genuinely new episode after healthy recovery",
	);
	assert.equal(m.updateEpisodeCapAnchor(), clock.now);
});

test("recordTransportSuccess() without context keeps pre-existing non-window behaviour", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	clock.now += 2_000;
	assert.equal(m.recordTransportSuccess(), true);
	assert.equal(m.isServerUpdating(), false);
	assert.equal(m.getState(), "attached");
});

test("the window lapses without a fresh fence answer", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	clock.now += state.SERVER_UPDATING_EXTEND_MS;
	assert.equal(m.isServerUpdating(), false);
	assert.equal(m.serverUpdatingUntil(), null);
});

test("a lapsed window does NOT silently re-open unpushed on a pre-cap fence (AC2/AC3)", () => {
	// Once lapse has been pushed (`updating: false`), a fence arriving before the
	// 120 s cap must neither re-arm `updating` invisibly nor reset the episode's
	// clock. The episode stays closed (M2 stalled body path) until a real admitted
	// answer completes it, after which a genuinely new update can open fresh.
	const { m, clock } = machine();
	assert.equal(m.noteServerUpdating(), true);
	clock.now += state.SERVER_UPDATING_EXTEND_MS + 5_000;
	assert.equal(m.isServerUpdating(), false, "lapsed at extend deadline");
	assert.equal(
		m.noteServerUpdating(),
		false,
		"pre-cap fence does not reopen lapsed window",
	);
	assert.equal(
		m.isServerUpdating(),
		false,
		"stays closed and never flips unpushed",
	);
	assert.equal(m.serverUpdatingUntil(), null);
	m.recordTransportSuccess();
	assert.equal(
		m.noteServerUpdating(),
		true,
		"a later genuine update opens a fresh window",
	);
	assert.equal(m.isServerUpdating(), true);
});

test("adopted daemon: admitted 2xx before re-claim does NOT close on stale identity (AC2/AC3)", () => {
	// Adopted external daemon (`owned: false`): after in-place execve `/health`
	// answers instance B under the same pid while `this.identity` is still A.
	// If a desktop read slips an admitted 2xx before re-claim's `attach`, closing
	// `updating` and forcing DAEMON_PAIRED here flapped `successor`/`degraded` on
	// the next 10 s probe (observed on real headless Electron). The window closes
	// only once `identity` has been re-anchored AND an admitted answer lands.
	const { m } = machine();
	m.noteServerUpdating();
	m.observe({
		kind: "contradicted",
		pid: identity.pid,
		instanceId: "inst-synthetic-b",
		detail: "same pid answering with new instance_id",
	});
	assert.equal(
		m.isServerUpdating(),
		true,
		"contradicted same-pid keeps window open",
	);
	assert.equal(
		m.recordTransportSuccess(),
		false,
		"admitted 2xx with unaligned attachment identity does not close window",
	);
	assert.equal(
		m.isServerUpdating(),
		true,
		"window stays open until re-claim aligns identity",
	);
	assert.equal(
		m.recordTransportSuccess(),
		false,
		"still aligned false after repeat",
	);
	m.attach({ ...identity, instanceId: "inst-synthetic-b" }, { owned: false });
	assert.equal(
		m.isServerUpdating(),
		true,
		"re-claim itself still keeps window open",
	);
	assert.equal(
		m.recordTransportSuccess(),
		true,
		"admitted answer after re-claim closes once",
	);
	assert.equal(m.isServerUpdating(), false);
	assert.equal(
		m.snapshot().pairing.available,
		true,
		"pairing is proven before window closes",
	);
	assert.equal(
		m.snapshot().pairing.cause,
		null,
		"no successor cause left at close",
	);
});

test("only an admitted desktop answer closes the window; reanchored and re-claim keep it (AC2)", () => {
	// `reanchored` (/health same pid, new instance_id) and `attach` (re-claim
	// handshake) both happen while the desktop plane may STILL refuse or fail
	// requests. Closing on either was the mid-update drop -> fence re-open shudder
	// (and reset `updatingSince` to now, defeating the episode cap). Only a
	// verified admitted `/v1/desktop/` 2xx (`recordTransportSuccess`) ends it.
	const keepers = [
		[
			"reanchored (owned in-place reload)",
			(m) =>
				m.observe({
					kind: "reanchored",
					identity: { ...identity, instanceId: "inst-synthetic-b" },
					detail: "reloaded in place",
				}),
		],
		["re-claim (attach)", (m) => m.attach(identity, { owned: false })],
		["liveness-only transport answer", (m) => m.recordTransportAnswer()],
	];
	for (const [name, keep] of keepers) {
		const { m } = machine();
		m.noteServerUpdating();
		keep(m);
		assert.equal(m.isServerUpdating(), true, `${name}: keeps the window open`);
		assert.equal(m.snapshot().updating, true, `${name}: snapshot.updating`);
		assert.equal(
			m.noteServerUpdating(),
			false,
			`${name}: a later fence extends the SAME episode, not a fresh window`,
		);
		// Only the admitted desktop answer closes it, and a later genuine update
		// after that landed one opens a fresh window.
		assert.equal(m.recordTransportSuccess(), true, `${name}: admitted closes`);
		assert.equal(m.isServerUpdating(), false, `${name}: closed`);
		assert.equal(
			m.noteServerUpdating(),
			true,
			`${name}: reopens a NEW episode`,
		);
	}
});

test("post-completion grace holds isolated misses at attached then resumes F-1 rules (AC3)", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	assert.equal(m.recordTransportSuccess(), true);
	assert.equal(m.isServerUpdating(), false);
	assert.equal(m.snapshot().state, "attached");

	// Isolated slow/refused probe right after close must NOT flash yellow degraded.
	m.observe({
		kind: "unanswered",
		cause: "timeout",
		detail: "probe timed out",
	});
	assert.equal(
		m.snapshot().state,
		"attached",
		"1st unanswered held at attached in grace",
	);
	clock.now += 3_000;
	m.observe({ kind: "failed", detail: "connection reset" });
	assert.equal(
		m.snapshot().state,
		"attached",
		"1st failed below threshold held at attached in grace",
	);

	// Bounded: once grace elapses, normal F-1 thresholds apply unmodified.
	clock.now += state.UPDATE_COMPLETION_GRACE_MS + 1;
	m.observe({ kind: "failed", detail: "connection refused" });
	assert.equal(
		m.snapshot().state,
		"degraded",
		"normal failed rule resumes immediately once 15 s grace expires",
	);
});

test("post-completion grace NEVER masks a server that stays dead (bounded outage report, Q2)", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	m.recordTransportSuccess();
	// Connection refusals from close onward: DEGRADED_AFTER_FAILURES is never reset
	// by grace and still triggers enterDetached inside grace (F-1 transport
	// freshness may word it `degraded` first; past freshness it detaches).
	for (let i = 0; i < 3; i++) {
		clock.now += 2_000;
		m.observe({ kind: "failed", detail: "connection refused" });
	}
	assert.notEqual(
		m.snapshot().state,
		"attached",
		"genuinely refusing server is reported as outage within 3 probes, inside grace",
	);
	clock.now += state.UPDATE_COMPLETION_GRACE_MS + 60_000;
	for (let i = 0; i < 4; i++) {
		clock.now += 2_000;
		m.observe({ kind: "failed", detail: "connection refused" });
	}
	assert.equal(
		m.snapshot().state,
		"detached",
		"stays-detached reaches detached cleanly",
	);

	// Corroborated pid-dead inside grace still detaches at once.
	const { m: m2 } = machine();
	m2.noteServerUpdating();
	m2.recordTransportSuccess();
	m2.observe({ kind: "pid-dead" });
	assert.equal(m2.isServerUpdating(), false);
	assert.equal(
		m2.snapshot().state,
		"detached",
		"pid-dead bypasses grace immediately",
	);
});

test("an `identified` probe (same instance, /health exempt from the fence) does NOT close the window (M1/Q1)", () => {
	// reload.py lets `/health` through the fence, so the OLD image answers its
	// identity probe unchanged for the whole drain: that proves it is alive, not
	// that the update landed.
	const { m } = machine();
	m.noteServerUpdating();
	m.observe({ kind: "identified" });
	assert.equal(m.isServerUpdating(), true, "still the same image");
	assert.equal(
		m.noteServerUpdating(),
		false,
		"the next fence extends the SAME episode rather than opening a new one",
	);
});

test("a perpetual fence with real probes interleaved ends 'updating' at the cap (M1/Q1 repro)", () => {
	// The reviewer's and QA's repro: a fence answer every 5 s, an `identified`
	// probe every 10 s, a fence that never lifts. At 7a8afeabb73 the window was
	// re-opened 61 times in 300 s and still open at 600 s.
	const { m, clock } = machine();
	const start = clock.now;
	let opens = 0;
	const seen = [];
	for (let t = 0; t <= 600_000; t += 5_000) {
		clock.now = start + t;
		if (m.noteServerUpdating()) opens += 1;
		if (t % 10_000 === 0) m.observe({ kind: "identified" });
		seen.push([t, m.snapshot().updating]);
	}
	assert.equal(opens, 1, "one episode, opened once");
	for (const [t, updating] of seen)
		assert.equal(
			updating,
			t < state.SERVER_UPDATING_CAP_MS,
			`updating at t=${t / 1000}s`,
		);
});

test("a daemon that dies inside the window is not 'updating' (Q2)", () => {
	for (const kind of ["pid-dead", "no-candidate"]) {
		const { m } = machine();
		m.noteServerUpdating();
		m.observe(
			kind === "pid-dead" ? { kind } : { kind, detail: "nothing listening" },
		);
		assert.equal(m.getState(), "detached", kind);
		assert.equal(m.snapshot().updating, false, `${kind}: updating cleared`);
	}
});

test("a mere liveness answer (a refusal) does not close the window", () => {
	const { m } = machine();
	m.noteServerUpdating();
	m.recordTransportAnswer();
	assert.equal(m.isServerUpdating(), true);
});

test("missed probes inside the window do not move toward detached; after it they do", () => {
	const { m, clock } = machine();
	m.noteServerUpdating();
	for (let i = 0; i < state.UNANSWERED_BEFORE_DETACHED + 2; i++) {
		m.observe({ kind: "unanswered", cause: "timeout", detail: "no answer" });
		m.observe({ kind: "failed", detail: "health failed" });
	}
	let snap = m.snapshot();
	assert.equal(snap.state, "attached", "an update is not a disconnect");
	assert.equal(snap.unanswered, 0);
	assert.equal(snap.failures, 0);
	// Expiry reverts to today's classification: the same misses now count.
	clock.now += state.SERVER_UPDATING_CAP_MS;
	m.observe({ kind: "failed", detail: "health failed" });
	snap = m.snapshot();
	assert.equal(snap.state, "degraded");
	assert.equal(snap.failures, 1);
});

test("the window never masks a dead pid, and different-pid contradictions outside it still advance", () => {
	const { m } = machine();
	m.noteServerUpdating();
	m.observe({ kind: "pid-dead" });
	assert.equal(m.getState(), "detached");
	assert.equal(m.snapshot().updating, false);
	// Outside any update window a `contradicted` observation keeps its normal
	// meaning (re-claim still advances).
	const outside = machine();
	outside.m.observe({
		kind: "contradicted",
		detail: "another daemon",
		pid: 9999,
	});
	assert.equal(outside.m.snapshot().failures, 1, "re-claim still advances");
});

test("same-pid contradiction (adopted external execve reload) keeps the window continuously; different-pid replacement does not", () => {
	const { m, clock } = machine();
	const start = clock.now;
	m.noteServerUpdating();
	// Old image drain: /health answers `identified` and desktop ops fence.
	m.observe({ kind: "identified" });
	assert.equal(m.snapshot().updating, true);
	// execve gap: unanswered and failed probes.
	m.observe({ kind: "unanswered", cause: "timeout", detail: "timeout" });
	m.observe({ kind: "failed", detail: "connection reset" });
	assert.equal(m.snapshot().updating, true);
	// Adopted external daemon (not app-owned child) reloaded in place: same pid,
	// new instance_id -> identity-mismatch sets successor pairing and reports
	// `contradicted` with the SAME pid. Every one of these keeps `updating: true`
	// and `state: "attached"` (no degraded/detached flap).
	for (let i = 0; i < 6; i++) {
		clock.now += 500;
		m.observe({
			kind: "contradicted",
			pid: identity.pid,
			detail: "identity instance_id mismatch after reload",
		});
		assert.equal(m.snapshot().updating, true, `contradiction ${i}: updating`);
		assert.equal(m.getState(), "attached", `contradiction ${i}: state`);
		m.noteServerUpdating(); // fence answers keep extending the SAME episode
		assert.equal(m.snapshot().updating, true);
	}
	// Re-discovery / re-claim completes (`attach`), /health answers `identified`,
	// successor pairing may still briefly lag - window STILL open.
	m.attach({ ...identity, instanceId: "inst-synthetic-b" }, { owned: false });
	assert.equal(m.snapshot().updating, true, "re-claim alone does not close");
	assert.equal(m.isServerUpdating(), true);
	// Cap is still measured from FIRST fence sighting (`start`), NOT reset by the
	// interim reanchored / contradicted / attach events above.
	clock.now = start + state.SERVER_UPDATING_CAP_MS;
	assert.equal(m.isServerUpdating(), false, "hard cap from first sighting");
});

test("a different-pid daemon answering inside the window is not held by same-pid reload grace", () => {
	const { m } = machine();
	m.noteServerUpdating();
	m.observe({
		kind: "contradicted",
		pid: identity.pid + 777,
		detail: "different pid",
	});
	assert.equal(
		m.snapshot().updating,
		true,
		"first blip may still be in-window",
	);
	// Three different-pid contradictions with an unrelated pid are a replacement
	// process, not an in-place reload - it must NOT keep the window open forever.
	m.observe({
		kind: "contradicted",
		pid: identity.pid + 777,
		detail: "different pid",
	});
	m.observe({
		kind: "contradicted",
		pid: identity.pid + 777,
		detail: "different pid",
	});
	assert.equal(
		m.snapshot().updating,
		false,
		"replacement process ends the window",
	);
});

/* ------------------------------------------------------ main's transport */

const withFetch = async (respond, run) => {
	const original = globalThis.fetch;
	globalThis.fetch = async () => respond();
	try {
		return await run();
	} finally {
		globalThis.fetch = original;
	}
};
const json = (status, body) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "retry-after": "1" },
	});

test("main rewrites the fence into the serverUpdating code and flags it", async () => {
	const outcome = await withFetch(
		() => json(503, { detail: FENCE }),
		() =>
			transport.requestDesktopOutcome(
				{ op: "sessions.list" },
				"http://127.0.0.1:7341",
				"synthetic-token",
			),
	);
	assert.equal(outcome.serverUpdating, true);
	assert.equal(outcome.answered, true);
	assert.equal(outcome.response.status, 503);
	assert.equal(
		outcome.response.body.detail.code,
		contract.DESKTOP_REFUSAL_CODE.serverUpdating,
	);
	assert.equal(outcome.response.body.detail.retry_after_ms, 1000);
});

test("a genuine plane-closed 503 is relayed untouched (negative)", async () => {
	const outcome = await withFetch(
		() => json(503, { detail: PLANE_CLOSED }),
		() =>
			transport.requestDesktopOutcome(
				{ op: "sessions.list" },
				"http://127.0.0.1:7341",
				"synthetic-token",
			),
	);
	assert.equal(outcome.serverUpdating, undefined);
	assert.deepEqual(outcome.response.body, { detail: PLANE_CLOSED });
});

test("markUpdating keeps every code and adds only the display hint", () => {
	const { markUpdating } = transport;
	const list = { op: "sessions.list" };
	// Plane-closed (bare string) becomes an object WITHOUT a code, so the renderer
	// still derives `pairing.plane-closed` from the status.
	const closed = markUpdating(list, {
		status: 503,
		body: { detail: PLANE_CLOSED },
	});
	assert.deepEqual(closed.body.detail, {
		message: PLANE_CLOSED,
		updating: true,
	});
	// transport.failed keeps its code (asks: unknown outcome, never a resend).
	const failed = markUpdating(list, {
		status: 503,
		body: {
			detail: {
				code: contract.DESKTOP_REFUSAL_CODE.transportFailed,
				message: "x",
			},
		},
	});
	assert.equal(
		failed.body.detail.code,
		contract.DESKTOP_REFUSAL_CODE.transportFailed,
	);
	assert.equal(failed.body.detail.updating, true);
	// Not marked: the deadline (its own advice must survive), the app's own
	// no-credential refusal, a non-desktop route, and a success.
	const deadline = {
		status: 504,
		body: { detail: { code: "deadline_exceeded" } },
	};
	assert.equal(markUpdating(list, deadline), deadline);
	const noCred = {
		status: 503,
		body: {
			detail: {
				code: contract.DESKTOP_REFUSAL_CODE.noCredential,
				message: "x",
			},
		},
	};
	assert.equal(markUpdating(list, noCred), noCred);
	const caps = { status: 503, body: { detail: PLANE_CLOSED } };
	assert.equal(markUpdating({ op: "capabilities" }, caps), caps);
	const ok = { status: 200, body: { result: [] } };
	assert.equal(markUpdating(list, ok), ok);
});

/* ------------------------------------------------------------ the renderer */

const { DesktopControlError, UserFacingError } = renderer;
const fenceError = () =>
	new DesktopControlError(
		503,
		"The Local Operator server is updating.",
		undefined,
		contract.DESKTOP_REFUSAL_CODE.serverUpdating,
		1000,
	);

test("userFacingMessage: the code and the hint both read as the update sentence", () => {
	assert.equal(
		renderer.userFacingMessage(fenceError(), "fallback"),
		UPDATING_EN,
	);
	const flagged = new DesktopControlError(
		503,
		PLANE_CLOSED,
		undefined,
		contract.DESKTOP_REFUSAL_CODE.planeClosed,
		undefined,
		{ message: PLANE_CLOSED, updating: true },
	);
	assert.equal(renderer.userFacingMessage(flagged, "fallback"), UPDATING_EN);
	assert.equal(flagged.code, contract.DESKTOP_REFUSAL_CODE.planeClosed);
	// Media path: a UserFacingError carrying the code.
	assert.equal(
		renderer.userFacingMessage(
			new UserFacingError("x", contract.DESKTOP_REFUSAL_CODE.serverUpdating),
			"fallback",
		),
		UPDATING_EN,
	);
});

test("a genuine plane-closed refusal outside the window keeps its real copy (negative)", () => {
	const closed = new DesktopControlError(
		503,
		PLANE_CLOSED,
		undefined,
		contract.DESKTOP_REFUSAL_CODE.planeClosed,
	);
	assert.equal(renderer.isServerUpdatingError(closed), false);
	assert.equal(
		renderer.userFacingMessage(closed, "fallback"),
		renderer.t("ui.common.errors.desktop_refusal.plane_closed"),
	);
	assert.equal(renderer.backendErrorKind(closed), "unreachable");
	assert.equal(renderer.isServerUpdatingError(new Error(FENCE)), false);
});

test("backendErrorKind: updating, with the update sentence and no remedy", () => {
	assert.equal(renderer.backendErrorKind(fenceError()), "updating");
	assert.equal(renderer.BACKEND_ERROR_REMEDY.updating, "");
	assert.equal(
		renderer.backendCompatibilityMessage({
			kind: "updating",
			unpaired: false,
			missing: [],
			answered: false,
		}),
		UPDATING_EN,
	);
});

/* --------------------------------------------------------- the status strip */

const server = (extra = {}) => ({
	state: "attached",
	reconnecting: false,
	detail: null,
	pairing: { available: true, cause: null },
	...extra,
});

test("the strip's updating row: neutral, a spinner, no Retry", () => {
	const display = renderer.chatStatusDisplay({
		connectivityIssue: null,
		server: server({ updating: true }),
		internetOffline: false,
	});
	assert.equal(display.kind, "updating");
	assert.equal(display.role, "status");
	assert.equal(display.wash, "info-wash");
	assert.equal(display.action, null);
	assert.equal(display.busy, true);
	assert.equal(display.title, UPDATING_EN);
});

test("updating outranks every failure row while the window is open", () => {
	const failing = [
		server({ updating: true, state: "detached" }),
		server({ updating: true, state: "degraded" }),
		server({
			updating: true,
			pairing: { available: false, cause: "credential-refused" },
		}),
	];
	for (const s of failing)
		assert.equal(
			renderer.chatStatusDisplay({
				connectivityIssue: "server_offline",
				server: s,
				internetOffline: false,
			}).kind,
			"updating",
		);
});

test("without the window the rows are exactly today's (negative)", () => {
	assert.equal(
		renderer.chatStatusDisplay({
			connectivityIssue: null,
			server: server({ state: "detached", updating: false }),
			internetOffline: false,
		}).kind,
		"unreachable",
	);
	assert.equal(
		renderer.chatStatusDisplay({
			connectivityIssue: null,
			server: server(),
			internetOffline: false,
		}),
		null,
	);
});

const RE_BUSY_SLOT =
	/data-lo-status-busy-slot=""\s+className="flex h-7 shrink-0 items-center"[\s\S]{0,120}<Loader2/;

test("the updating band keeps the 46px band height: spinner in the Button's h-7 slot (D1)", () => {
	/*
	 * Every other strip row's content height is its `size="sm"` Button (28px,
	 * `h-7`); this row has no Button, so a bare 16px spinner made the band 8.5px
	 * shorter and the column jumped when the row changed (design round 1, D1).
	 * Pinned at the source, the convention `chat-status-strip.test.mjs` uses for
	 * the strip's markup.
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-status-strip.tsx",
		"utf8",
	);
	assert.match(source, RE_BUSY_SLOT);
	assert.match(
		readFileSync("src/renderer/src/shared/components/ui/button.tsx", "utf8"),
		/sm:\s*"min-h-7/,
		"the slot is the sm Button's own height",
	);
});
