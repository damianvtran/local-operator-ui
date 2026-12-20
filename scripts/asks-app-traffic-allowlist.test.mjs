// Shutdown traffic reached the native proof in runs 50455547745 and 50592358702.
// Exercise both the fixture's real HTTP boundary and proof admission independently.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startAsksAppFixture } from "./asks-app-fixture.mjs";
import { assertTrafficAllowed } from "./asks-app-regression.mjs";

const DOOR = "/v1/desktop/computer/session/resident";
const row = (method, path, authenticated = true) => ({
	method,
	path,
	authenticated,
});
const release = { ...row("DELETE", DOOR), residentRelease: true };
const postPaths = [
	"/v1/desktop/sessions/s/watch",
	"/__fixture/state",
	"/v1/desktop/radient",
];
const ADMITTED = [
	row("GET", "/v1/desktop/asks"),
	row("GET", "/health", false),
	...postPaths.map((path) => row("POST", path)),
	release,
];

const REFUSED = [
	...postPaths.flatMap((path) => [row("DELETE", path), row("PUT", path)]),
	row("DELETE", DOOR), // unclassified
	{ ...release, authenticated: false },
	{ ...release, residentRelease: false },
	...["POST", "PUT", "PATCH"].map((method) => ({ ...release, method })),
	...[
		"/v1/desktop/computer/session",
		`${DOOR}/`,
		`${DOOR}/x`,
		`/proxy${DOOR}`,
	].map((path) => ({ ...release, path })),
	row("POST", "/v1/desktop/sessions/s/rename"),
];

test("only the exact release may accompany reads and modelled POSTs", () => {
	assert.doesNotThrow(() => assertTrafficAllowed([...ADMITTED, release]));
	for (const request of REFUSED) {
		assert.throws(
			() => assertTrafficAllowed([...ADMITTED, request]),
			/unmodelled method/,
			JSON.stringify(request),
		);
	}
	for (const path of postPaths) {
		assert.throws(
			() => assertTrafficAllowed([row("POST", path, false)]),
			/unauthenticated non-read/,
		);
	}
	for (const action of [
		"send",
		"answer",
		"answers",
		"interrupt",
		"steer",
		"messages",
		"turns",
	]) {
		for (const method of ["GET", "POST", "DELETE"]) {
			assert.throws(
				() =>
					assertTrafficAllowed([
						row(method, `/v1/desktop/sessions/s/${action}`),
					]),
				/forbidden write/,
			);
		}
	}
});

test("the fixture classifies the exact default binding without storing queries or serving a release", async () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-traffic-"),
	);
	const token = "synthetic-traffic-token";
	const fixture = await startAsksAppFixture({ root, port: 0, token });
	try {
		const url = `${fixture.url}${DOOR}?binding=default`;
		const bare = await fetch(url, { method: "DELETE" });
		const authed = await fetch(url, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${token}` },
		});
		assert.equal(
			bare.status,
			401,
			"unauthenticated release is refused, not served",
		);
		assert.equal(authed.status, 405);
		// The fixture stores a classification, never the raw query string.
		const recorded = fixture.requests.filter((r) => r.method === "DELETE");
		assert.deepEqual(recorded, [
			{
				method: "DELETE",
				path: DOOR,
				authenticated: false,
				residentRelease: true,
			},
			release,
		]);
		for (const query of [
			"",
			"?binding=",
			"?binding=other",
			"?binding=default&force=1",
			"?binding=default&binding=other",
		]) {
			const other = await fetch(`${fixture.url}${DOOR}${query}`, {
				method: "DELETE",
				headers: { Authorization: `Bearer ${token}` },
			});
			assert.equal(other.status, 405);
			const request = fixture.requests.at(-1);
			assert.deepEqual(request, { ...release, residentRelease: false });
			assert.throws(
				() => assertTrafficAllowed([request]),
				/unmodelled method: DELETE/,
			);
		}
		// End to end through the allowlist: the authenticated row is the door, the
		// bare one is not.
		assert.doesNotThrow(() => assertTrafficAllowed([recorded[1]]));
		assert.throws(
			() => assertTrafficAllowed(recorded),
			/unmodelled method: DELETE/,
		);
	} finally {
		await fixture.close();
		rmSync(root, { recursive: true, force: true });
	}
});
