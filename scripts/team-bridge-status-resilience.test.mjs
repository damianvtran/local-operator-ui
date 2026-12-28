/**
 * A STATUS ANSWER IN HAND OUTRANKS A TRANSIENT REFETCH FAILURE.
 *
 * Incident (operator screenshot, 00:06:15 local): right after a `lop` update
 * the backend was swapped under the running app. The page held a cached READY
 * status answer from before the swap; the background status refetch failed
 * while the new backend was starting, so query-core kept the cached `data`
 * and also set `isError`. The page's eligibility ladder mapped that error to
 * the TERMINAL "Team Bridge is unavailable" gate (`teamBridgeEligibility`
 * answers null for a usable status, and `??` treated that as "no answer") and
 * hid a working page — while the status query had no interval that would ever
 * clear the error short of a window focus or remount.
 *
 * Asserted here through the shipped page (container, hooks, React Query, the
 * owner fence) with only the preload transport faked
 * (`fixtures/team-bridge-auth-owner-page.mjs`):
 *
 * 1. Cached READY status + a failing status refetch (503) still renders the
 *    normal page (shared thread + composer), not the unavailable gate. The
 *    cached answer is still in the query state next to `isError` — the exact
 *    incident state.
 * 2. With NO status answer the failing read still shows the unavailable gate
 *    (the fallback ladder is intact).
 *
 * The self-heal schedule (a transient failure or "unavailable" answer retries
 * on a bounded, per-state-stable backoff; a throttle keeps its own wait; a
 * healthy answer schedules nothing) is pinned in team-bridge-directory.test.mjs
 * next to the existing rate-limit retry tests.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { delay, mount, ui } from "./fixtures/team-bridge-auth-owner-page.mjs";

const ACCOUNT = "acct_a";
const UNAVAILABLE = "Team Bridge is unavailable";
const ROW = "Shared thread";

/** The transport refusal the backend swap produced: "Server is offline". */
const serverOffline = () => ({
	status: 503,
	body: { detail: "Server is offline" },
});

/** The READY answer a previously healthy session left under `statusFor`. */
const seedReadyStatus = (client, updatedAt = Date.now() - 120_000) =>
	client.setQueryData(
		ui.teamBridgeKeys.statusFor(ACCOUNT),
		{
			capability: 1,
			state: "ready",
			read_only: false,
			account_id: ACCOUNT,
			tenant_id: "org_shared",
			surface_state: "D",
			visibility: {
				settings: true,
				inbox: true,
				account_door: true,
				onboarding: false,
			},
			update_required: false,
			local: { enabled: true, onboarding: "done", session: "present" },
			status: {
				tenants: [
					{
						tenant_id: "org_shared",
						tenant_name: "Shared",
						eligible: true,
						endpoint: null,
					},
				],
			},
			consent: null,
			error: null,
		},
		{ updatedAt },
	);

/* The query retries once on its own (TanStack's ~1 s default delay) before
   moving to `error`; bound the wait generously for a loaded runner. */
async function waitFor(predicate, label, timeoutMs = 8_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay();
	}
	assert.fail(`timed out: ${label}`);
}

test("a cached READY status keeps the page usable while its background refetch fails", async () => {
	const app = await mount({
		path: "/team-bridge",
		waitReady: false,
		seed: ({ client, fixture }) => {
			seedReadyStatus(client);
			fixture.statusFor = serverOffline;
		},
	});
	try {
		const statusKey = ui.teamBridgeKeys.statusFor(ACCOUNT);
		await waitFor(
			() => app.client.getQueryState(statusKey)?.status === "error",
			"the background status refetch fails",
		);
		const failed = app.client.getQueryState(statusKey);
		assert.equal(
			failed?.data?.state,
			"ready",
			"the cached READY answer is still present beside the error",
		);
		assert.ok(
			failed?.errorUpdatedAt > 0,
			"the query really recorded the failed read",
		);
		await waitFor(
			() => app.host.textContent.includes(ROW),
			"the normal page renders its conversation",
		);
		assert.equal(
			app.host.textContent.includes(UNAVAILABLE),
			false,
			"no terminal unavailable gate over a usable status answer",
		);
		assert.ok(app.host.querySelector("textarea"), "the composer is offered");
	} finally {
		await app.close();
	}
});

test("with no status answer the failing read still shows the unavailable gate", async () => {
	const app = await mount({
		path: "/team-bridge",
		waitReady: false,
		seed: ({ fixture }) => {
			fixture.statusFor = serverOffline;
		},
	});
	try {
		const statusKey = ui.teamBridgeKeys.statusFor(ACCOUNT);
		await waitFor(
			() => app.client.getQueryState(statusKey)?.status === "error",
			"the status read fails with no cached answer",
		);
		assert.equal(
			app.client.getQueryState(statusKey)?.data,
			undefined,
			"there is no status data to fall back to",
		);
		await waitFor(
			() => app.host.textContent.includes(UNAVAILABLE),
			"the unavailable gate",
		);
		assert.equal(
			app.host.textContent.includes(ROW),
			false,
			"no conversation surface under the gate",
		);
	} finally {
		await app.close();
	}
});
