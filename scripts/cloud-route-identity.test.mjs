import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE `cloud:<upstream>` ROUTE IDENTITY (P7 launch QA, defect 2).
 *
 * The sidebar links every row as `/chat/<session_id>`. Local rows carry a
 * 12-hex id; cloud rows carry the canonical `cloud:<upstream>` id — and the
 * chat-page route gate knew only the local shape, so a cloud route (the row's
 * own click, a reload, a bare `#/chat/cloud:<id>` deep link) painted the
 * "This legacy link has no canonical chat" notice and never called
 * `openSession`. The pane only appeared when state restore happened to land on
 * the same id. These assertions pin the shape predicate the gate now uses and
 * that the gate actually consults it.
 */

const bundle = await build({
	stdin: {
		contents:
			'export { isCloudCanonicalSessionId } from "./src/renderer/src/shared/cloud-types";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
	},
	loader: { ".css": "empty" },
	define: { "import.meta.env": "{}" },
});
const { isCloudCanonicalSessionId } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("canonical cloud session ids are accepted, malformed ones rejected", () => {
	assert.equal(
		isCloudCanonicalSessionId("cloud:972eec1e06caabaeb977da7692dce0b7"),
		true,
	);
	assert.equal(isCloudCanonicalSessionId("cloud:cs_abc-123"), true);
	for (const bad of [
		"",
		"cloud:",
		"cloud:a/b",
		"cloud:a.b",
		"cloud:a%2Fb",
		"972eec1e06caabaeb977da7692dce0b7",
		`cloud:${"a".repeat(129)}`,
	]) {
		assert.equal(isCloudCanonicalSessionId(bad), false, `rejects ${bad}`);
	}
});

test("the chat-page route gate accepts both session shapes and never rejects a cloud id as legacy", () => {
	const page = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	assert.match(
		page,
		/import \{ isCloudCanonicalSessionId \} from "@shared\/cloud-types"/,
		"the gate reads the shared cloud-id predicate",
	);
	assert.match(
		page,
		/const isSessionRouteIdentity = \(id: string\): boolean =>\s*SESSION_ID\.test\(id\) \|\| isCloudCanonicalSessionId\(id\)/,
		"route identity is the local 12-hex id OR a canonical cloud id",
	);
	assert.match(
		page,
		/if \(!isSessionRouteIdentity\(routeIdentity\)\) \{\s*setRouteError\(t\("ui\.chat\.page_chrome\.legacy_link"\)\);/,
		"the legacy-link notice is reached only through the combined predicate",
	);
	assert.equal(
		/if \(!SESSION_ID\.test\(routeIdentity\)\)/.test(page),
		false,
		"the local-only regex no longer gates the route",
	);
});
