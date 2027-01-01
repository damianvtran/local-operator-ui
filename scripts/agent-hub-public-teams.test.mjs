/**
 * The public teams library: the anonymous read, the display name, and what the
 * catalogue does with the rows it fetched.
 *
 *     node --test scripts/agent-hub-public-teams.test.mjs
 *
 * Five claims, each with the instrument that can falsify it.
 *
 * 1. THE DISPLAY NAME IS THE RUNTIME'S DERIVATION, NOT A SECOND ONE. The hub
 *    carries no label field, so every listing derives the human spelling from
 *    the key. The derivation asserted here is copied from
 *    `local_operator/display_labels.py` (`default_label`), including the case a
 *    reader is most likely to get wrong: an initialism token keeps its upper
 *    case (`qa-tester` -> `QA Tester`). The one deliberate DIVERGENCE from the
 *    core's composition is that the hub does NOT fall back to the raw key when
 *    the derived form differs only in case: `mathematician` reads
 *    `Mathematician` here, because the core's raw-key arm protects a LOCAL row
 *    that has a stored-label field, and a hub row has none.
 *
 * 2. THE PUBLIC READ IS ANONYMOUS AND CARRIES NO BEARER. `listPublicTeams` and
 *    `getPublicTeam` are the one hub path that does not ride the desktop proxy,
 *    and the claim that makes that safe is asserted rather than asserted-to: the
 *    request carries no Authorization header, asks the hub's own `/v1/teams`
 *    route, and refuses a redirect (following one would render another origin's
 *    rows as the public hub).
 *
 * 3. A FAILURE IS A TYPED ONE. A non-2xx and an unreadable body raise
 *    `PublicHubError` with the status the retry policy reads, and a transport
 *    failure raises it with a NULL status — which is what tells "the hub refused"
 *    from "the hub was never reached".
 *
 * 4. THE HOOK REGISTERS THE KEY ITS BUILDER PRODUCES, and the DETAIL key is the
 *    id's. Mounted against a real `QueryClient`: the list hook's key is compared
 *    with `publicTeamKeys.list(...)`, and a page change registers a different
 *    one (the agent list's own defect — a hook keying an inline array while a
 *    builder existed — is the reason this is measured rather than read).
 *
 * 5. THE CATALOGUE FILTERS AND THE BRIEF IS A READ. Mounted in jsdom against
 *    both transports: typing in the box narrows the rendered rows without a
 *    second request, and opening a row issues exactly ONE `getPublicTeam` — the
 *    brief is the one field the list form omits, so the expand is where that
 *    read belongs.
 *
 * WHAT IT DOES NOT PROVE: that the live hub serves the shape these fixtures use
 * (the frames against the real hub do), or that the surface renders as designed
 * (the frames do). The mounts below are jsdom, not a browser: they prove keys,
 * requests and text, and nothing about pixels.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Use the same accessible-name computation as Storybook's role queries.
const require = createRequire(import.meta.url);
const { computeAccessibleDescription, computeAccessibleName } = createRequire(
	require.resolve("@storybook/test"),
)("dom-accessibility-api");
const read = (path) => readFileSync(path, "utf8");

const FEATURE = "src/renderer/src/features/agent-hub";

/* ------------------------------------------------------ 1. the display name */

/*
 * The bundled helper and the API module, in one data: URL. Both are pure enough
 * to import without a DOM; the module's own `@shared/config` import is aliased
 * away because it builds the app's environment at module scope and throws in a
 * bare node import (measured: "Failed to load configuration").
 */
const configStubPath = new URL(
	`./_public-teams-config-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(
	configStubPath,
	`export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
	export const config = {};`,
);
/* `@shared/config/api-config` is a SUBPATH of the alias above, and esbuild's
 * alias rewrites by prefix — so the subpath needs its own stub or the rewrite
 * points at `<stub-file>/api-config`. Only the two names the app reads. */
const apiConfigStubPath = new URL(
	`./_public-teams-api-config-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(
	apiConfigStubPath,
	`export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
	export const setDiscoveredBackendUrl = () => {};`,
);
const apiBundle = await build({
	stdin: {
		contents: `
			export { hubDisplayName, deriveHubDisplayName, normalizeHubKey } from "./${FEATURE}/display-name";
			export { listPublicTeams, getPublicTeam, PublicHubError } from "@shared/api/radient/agents-api";
			export { publicHubFailureMessage } from "./${FEATURE}/public-hub-failure";
			export { retryPublicHubQuery } from "./${FEATURE}/hooks/use-public-teams-query";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@shared/config": configStubPath.pathname,
		"@shared/config/api-config": apiConfigStubPath.pathname,
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});
const apiSource = apiBundle.outputFiles[0].text;
const loadApi = () =>
	import(
		`data:text/javascript;base64,${Buffer.from(apiSource).toString("base64")}#${Math.random()}`
	);

/*
 * The cases are the runtime's own, and each names the module it came from so a
 * reader can check the rule rather than the test.
 */
const DISPLAY_NAME_CASES = [
	// `default_label` splits on [._-] and Title Cases each token ...
	[
		"data-quality",
		"Data Quality",
		"a separator is information the key cannot carry",
	],
	["content-writer", "Content Writer", "the public catalogue's own keys"],
	["engineering-platform", "Engineering Platform", "three tokens"],
	[
		"local_operator-development",
		"Local Operator Development",
		"an underscore separates too",
	],
	["content.writer", "Content Writer", "so does a dot"],
	// ... except the initialisms, which stay upper-cased.
	["qa-tester", "QA Tester", "an initialism token is not Title Cased"],
	["ux-reviewer", "UX Reviewer", "one of the six"],
	/*
	 * THE DIVERGENCE FROM THE CORE'S COMPOSITION, case by case: the core's
	 * teams arm drops a derived form that differs from the key only in case,
	 * because a LOCAL row's key is all anybody chose and it has a label field
	 * for the case a human does choose. The hub has no label field, so the
	 * derived form IS the display and the raw-key arm would leave `content`
	 * lowercase between two Title-Case siblings.
	 */
	["mathematician", "Mathematician", "the hub paints the derivation, always"],
	["ui", "UI", "an initialism alone is upper-cased, not left raw"],
	["content", "Content", "the live catalogue's one-token keys"],
	[
		"investigations",
		"Investigations",
		"the same, and the frame a manager read",
	],
	["aida", "Aida", "a single token is still Title Cased"],
	["support-desk", "Support Desk", "the live catalogue's own spelling"],
];

test("the display-name rule is the runtime's, case by case", async () => {
	const { hubDisplayName } = await loadApi();
	for (const [key, expected, why] of DISPLAY_NAME_CASES) {
		assert.equal(hubDisplayName(key), expected, `${key}: ${why}`);
	}
	assert.equal(hubDisplayName(""), "", "the empty key is not a crash");
	// The derived form is exported for the pinned cases above to be readable
	// against the runtime's module rather than against the composition.
	const { deriveHubDisplayName } = await loadApi();
	assert.equal(deriveHubDisplayName("qa-tester"), "QA Tester");
	assert.equal(deriveHubDisplayName("mathematician"), "Mathematician");
});

/* ------------------------------------------------------ 2/3. the public read */

/** A `fetch` stub that records what it was asked and answers one envelope. */
const stubFetch = (handler) => {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
};

const jsonResponse = (status, body) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
});

test("listPublicTeams asks the hub's public route, anonymously, and paginates", async () => {
	const { listPublicTeams } = await loadApi();
	const stub = stubFetch(async () =>
		jsonResponse(200, {
			msg: "Teams listed successfully",
			result: {
				page: 2,
				per_page: 12,
				records: [{ id: "t", name: "data-quality" }],
				total_pages: 3,
				total_records: 30,
			},
		}),
	);
	try {
		const envelope = await listPublicTeams("https://api.radienthq.com", 2, 12);
		assert.equal(stub.calls.length, 1);
		assert.equal(
			stub.calls[0].url,
			"https://api.radienthq.com/v1/teams?page=2&per_page=12",
			"the hub's own route, with the page it asked for",
		);
		assert.equal(stub.calls[0].init.method, "GET");
		assert.equal(
			stub.calls[0].init.redirect,
			"error",
			"a followed redirect would render another origin's rows as the public hub",
		);
		const headers = stub.calls[0].init.headers;
		assert.equal(
			Object.keys(headers).some((key) => /authorization/i.test(key)),
			false,
			"no bearer rides this read — the route is anonymous",
		);
		assert.equal(envelope.result.total_records, 30);
		assert.equal(envelope.result.records[0].name, "data-quality");
	} finally {
		stub.restore();
	}
});

test("getPublicTeam reads one document by id, and encodes it into the path", async () => {
	const { getPublicTeam } = await loadApi();
	const stub = stubFetch(async () =>
		jsonResponse(200, {
			msg: "Team retrieved successfully",
			result: { id: "a/b", name: "content", instructions: "Do the thing." },
		}),
	);
	try {
		const envelope = await getPublicTeam("https://api.radienthq.com/", "a/b");
		assert.equal(
			stub.calls[0].url,
			"https://api.radienthq.com/v1/teams/a%2Fb",
			"a trailing slash is not doubled and the id is encoded",
		);
		assert.equal(
			envelope.result.instructions,
			"Do the thing.",
			"the document arrives under `result`, not wrapped",
		);
	} finally {
		stub.restore();
	}
});

test("a hub failure is reported as a hub failure, never as the local server", async () => {
	const { publicHubFailureMessage, PublicHubError, retryPublicHubQuery } =
		await loadApi();
	/*
	 * Design round 1, D1 = QA round 1, Q1: `backendErrorKind` reads a status off a
	 * `DesktopControlError` only, so every `PublicHubError` fell through to
	 * `unreachable` and the alert told the reader "The Local Operator server is not
	 * answering." — naming a machine that was answering — while discarding the
	 * transport's own sentence.
	 */
	assert.equal(
		publicHubFailureMessage(
			"The public team catalogue could not be read.",
			new PublicHubError("The public hub answered 503.", 503),
		),
		"The public hub answered 503.",
		"the transport's own sentence is what the reader gets",
	);
	assert.equal(
		publicHubFailureMessage(
			"The public team catalogue could not be read.",
			new PublicHubError("The public hub could not be reached.", null),
		),
		"The public hub could not be reached.",
		"and the transport arm is a complete sentence, with no browser text in it",
	);
	assert.match(
		publicHubFailureMessage(
			"The public team catalogue could not be read.",
			new Error("x"),
		),
		/not answering/,
		"an error that is not the hub's still gets the local server's diagnosis",
	);

	/*
	 * Agent review round 1, m2: the docstring claimed transport failures get no
	 * second ask while the code retried once. The code now does what the desktop
	 * policy does — a null status is not worth another wait.
	 */
	assert.equal(
		retryPublicHubQuery(0, new PublicHubError("never reached", null)),
		false,
	);
	assert.equal(
		retryPublicHubQuery(0, new PublicHubError("answered 503", 503)),
		true,
	);
	assert.equal(
		retryPublicHubQuery(1, new PublicHubError("answered 503", 503)),
		false,
	);
	assert.equal(
		retryPublicHubQuery(0, new PublicHubError("answered 404", 404)),
		false,
	);
});

test("a refusal and a transport failure raise typed errors, and are told apart", async () => {
	const { listPublicTeams, PublicHubError } = await loadApi();
	const refused = stubFetch(async () => jsonResponse(503, { detail: "nope" }));
	try {
		await assert.rejects(
			() => listPublicTeams("https://api.radienthq.com"),
			(error) => {
				assert.ok(error instanceof PublicHubError, "a typed error");
				assert.equal(error.status, 503, "the status the retry policy reads");
				return true;
			},
		);
	} finally {
		refused.restore();
	}
	const unreachable = stubFetch(async () => {
		throw new TypeError("fetch failed");
	});
	/*
	 * THE LOG IS PART OF THE CONTRACT (reviewer round 3, R3-4): `reason` is
	 * documented as being for logs, and a field no line reads is a claim rather
	 * than a behaviour. Captured here so the wiring cannot be deleted silently.
	 */
	const logged = [];
	const realConsoleError = console.error;
	console.error = (...args) => logged.push(args);
	try {
		await assert.rejects(
			() => listPublicTeams("https://api.radienthq.com"),
			(error) => {
				assert.ok(error instanceof PublicHubError);
				assert.equal(
					error.status,
					null,
					"no answer is not the same fact as a refusal",
				);
				/*
				 * QA round 2, Q2: the browser's own text belongs on the error, for a
				 * log, and NOT in the sentence a reader meets.
				 */
				assert.equal(
					error.message,
					"The public hub could not be reached.",
					"a complete sentence, with no `Failed to fetch` in it",
				);
				assert.match(
					String(error.reason),
					/fetch failed/,
					"the transport's own text is kept, on the cause",
				);
				return true;
			},
		);
	} finally {
		unreachable.restore();
		console.error = realConsoleError;
	}
	assert.ok(
		logged.some(
			([message, reason]) =>
				String(message).startsWith("The public hub could not be reached:") &&
				reason instanceof TypeError,
		),
		"the transport's own text reaches the log the field claims it is for",
	);
	const unreadable = stubFetch(async () => ({
		ok: true,
		status: 200,
		json: async () => {
			throw new SyntaxError("not json");
		},
	}));
	try {
		await assert.rejects(
			() => listPublicTeams("https://api.radienthq.com"),
			(error) => {
				assert.ok(error instanceof PublicHubError);
				assert.equal(error.status, 200);
				return true;
			},
		);
	} finally {
		unreadable.restore();
	}
});

/* ------------------------------------------------------- 4/5. the hook, mounted */

/*
 * The mount bundle. Written to disk with `packages: "external"` so the component
 * under test and this file's `react-dom` share ONE React (a data: URL cannot
 * resolve a bare specifier, and two Reacts is an invalid hook call).
 *
 * `@shared/config` is replaced, for the reason the org-sharing suite records:
 * it builds the app's environment at module scope and throws in a bare node
 * import. The hook reads `apiConfig.radientBaseUrl` and nothing else from it.
 */
const mountBundle = await build({
	stdin: {
		contents: `
			export { usePublicTeamsQuery, usePublicTeamQuery, publicTeamKeys } from "./${FEATURE}/hooks/use-public-teams-query";
			export { PublicTeamsLibrary } from "./${FEATURE}/components/public-teams-library";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	loader: { ".css": "empty" },
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@shared/config": configStubPath.pathname,
		"@shared/config/api-config": apiConfigStubPath.pathname,
	},
	write: false,
});
/*
 * THE STUBS GO NOW, not in a hook (reviewer round 3, R3-1's neighbourhood): both
 * bundles have inlined them by this point, and an `after()` hook registered
 * before the second build was a race — node:test can run a hook as soon as it
 * considers the file's tests settled, and one measured run had the stub
 * unlinked while the mount build was still resolving its aliases, which fails
 * as "Could not resolve …_public-teams-api-config-<pid>.mjs" and takes the whole
 * lane down. Deleting them here removes the window instead of narrowing it.
 */
await unlink(configStubPath).catch(() => {});
await unlink(apiConfigStubPath).catch(() => {});
const mountPath = new URL(
	`./_public-teams-mount-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(mountPath, mountBundle.outputFiles[0].text);
after(async () => {
	await unlink(mountPath).catch(() => {});
});

/** Representative list rows, trimmed to what these claims read. */
const TEAM_ROWS = [
	{
		id: "team-1",
		name: "support-desk",
		description: "Triage and response crew.",
		manager: "manager",
		project: "",
		version: "1.0.0",
		members: [{ role: "researcher", kind: "agent", count: 2 }],
		account_metadata: { name: "Damian Tran" },
		created_date: "2026-10-03T11:38:21.442Z",
		updated_at: "2026-10-03T11:38:21.442Z",
	},
	{
		id: "team-2",
		name: "data-quality",
		description: "Guardrails for the records.",
		manager: "manager",
		project: "",
		version: "1.0.0",
		members: [],
		account_metadata: { name: "Damian Tran" },
		created_date: "2026-10-03T11:38:21.442Z",
		updated_at: "2026-10-03T11:38:21.442Z",
	},
];

/**
 * A jsdom document with both transports stubbed.
 *
 * `window.fetch` answers the hub (the anonymous public read) and
 * `window.api.desktop.request` answers the desktop bridge (the pull the library
 * mounts). Requests are recorded per transport so a claim can say which one it
 * counted.
 */
const mountLibrary = async ({
	rows = TEAM_ROWS,
	holdList = false,
	refusePull = false,
} = {}) => {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		pretendToBeVisual: true,
		url: "http://localhost/",
	});
	const previous = {
		window: globalThis.window,
		document: globalThis.document,
		fetch: globalThis.fetch,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	// Radix's portal and focus scope use the document's native constructors.
	const globals = new Map();
	for (const key of [
		"Node",
		"NodeFilter",
		"HTMLElement",
		"Element",
		"DocumentFragment",
		"CustomEvent",
		"HTMLInputElement",
		"MutationObserver",
		"getComputedStyle",
	]) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		globalThis[key] = dom.window[key];
	}

	const hubRequests = [];
	const hubFetch = async (input) => {
		const url = String(input);
		if (url.includes("/v1/teams/")) {
			hubRequests.push("get");
			const id = decodeURIComponent(url.split("/v1/teams/")[1]);
			const row = rows.find((team) => team.id === id);
			return jsonResponse(200, {
				msg: "Team retrieved successfully",
				// `result` IS the document (see `HubTeamResult`): the live route does not
				// wrap it, and a stub that did hid the empty-brief defect this file's own
				// live pass found.
				result: { ...row, instructions: "Screen, then report." },
			});
		}
		hubRequests.push("list");
		if (holdList) return await new Promise(() => {});
		// Returning all rows regardless of the request would hide lost recommendations.
		const { searchParams } = new URL(url);
		const page = Number(searchParams.get("page"));
		const perPage = Number(searchParams.get("per_page"));
		return jsonResponse(200, {
			msg: "Teams listed successfully",
			result: {
				page,
				per_page: perPage,
				records: rows.slice((page - 1) * perPage, page * perPage),
				total_pages: Math.ceil(rows.length / perPage),
				total_records: rows.length,
			},
		});
	};
	/*
	 * BOTH globals. The module under test is bundled to a file and imported by
	 * node, so its `fetch` is READ FROM `globalThis` at call time — a stub set only
	 * on `dom.window` answers nothing and the mount then photographs the loading
	 * state (measured: the first run of this file did exactly that).
	 */
	dom.window.fetch = hubFetch;
	globalThis.fetch = hubFetch;

	const bridgeRequests = [];
	dom.window.api = {
		desktop: {
			request: async (request) => {
				bridgeRequests.push(request.op ?? request.control?.operation);
				// The arm the local server takes with no Radient credential: a prose
				// 401, not a coded `PublicationError` (QA round 1, Q2).
				if (refusePull) {
					return { status: 401, body: { detail: "Unauthorized" } };
				}
				return {
					status: 200,
					body: {
						status: 200,
						message: "Team pulled from Radient successfully",
						result: { id: "local-1", name: "support-desk" },
					},
				};
			},
		},
	};

	const mod = await import(mountPath.href);
	const { QueryClient, QueryClientProvider } = mod;
	const { createRoot } = await import("react-dom/client");
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(dom.window.document.getElementById("root"));
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client: queryClient },
				React.createElement(mod.PublicTeamsLibrary, {
					signedIn: true,
					onOpenSettings: () => {},
				}),
			),
		);
	});
	/*
	 * SETTLE THE READ. The query resolves in a microtask the render's own `act`
	 * does not flush, so without this the assertions run against the loading
	 * state (measured: the first version of this file asserted over skeletons and
	 * reported "the row paints no name"). The bound is the rig's, not a race: a
	 * fixture that never settles fails loudly here instead of hanging.
	 */
	const settled = () =>
		/(teams? in the public hub|No teams have been published|Try again)/.test(
			dom.window.document.body.textContent ?? "",
		);
	for (let attempt = 0; attempt < 100 && !settled(); attempt += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
	assert.ok(settled(), "the catalogue read settled");

	return {
		dom,
		mod,
		queryClient,
		hubRequests,
		bridgeRequests,
		teardown: async () => {
			await act(async () => root.unmount());
			// Radix defers focus restoration; keep its CustomEvent in this DOM realm.
			await new Promise((resolve) => setTimeout(resolve, 0));
			/*
			 * DESTROY THE MUTATIONS. This is the handle that hung this lane
			 * (reviewer round 3, R3-1), and it is not the queries' gc timer the
			 * comment below is about: React Query's `MutationCache.remove()` — the
			 * path `queryClient.clear()` takes — deletes a mutation from the set
			 * WITHOUT calling `destroy()`, so the mutation's own `gcTime` timer
			 * (five minutes, the library default for mutations) stays armed in the
			 * loop. The refused-pull case runs one, and after that the file's tests
			 * all pass and the process sits idle for the full five minutes, which
			 * the suite runner's bound reads as a failure. Measured rather than
			 * guessed: `process.report` on the hung process shows exactly one
			 * referenced timer with 294 s left, and an `async_hooks` `Timeout`
			 * tracker names its creation site as `Mutation.scheduleGc`.
			 */
			for (const mutation of queryClient.getMutationCache().getAll()) {
				mutation.destroy();
			}
			// React Query keeps a gc timer per cached query; without `clear()` the
			// process lives ten more minutes and `node --test` waits it out.
			queryClient.clear();
			dom.window.close();
			for (const [key, descriptor] of globals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete globalThis[key];
			}
			globalThis.window = previous.window;
			globalThis.document = previous.document;
			globalThis.fetch = previous.fetch;
			globalThis.IS_REACT_ACT_ENVIRONMENT = false;
		},
	};
};

const text = (dom) => dom.window.document.body.textContent ?? "";

/**
 * Flush until `predicate` holds, or fail by name.
 *
 * A settled query lands in a microtask the render's own `act` does not flush, so
 * every assertion that follows an ACTION needs this; the bound is the rig's, so a
 * fixture that never settles fails loudly rather than hanging the runner.
 */
const settle = async (predicate, label) => {
	for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
	assert.ok(predicate(), label);
};

test("the library paints the display names and the rows' own facts", async () => {
	const mounted = await mountLibrary();
	try {
		assert.match(text(mounted.dom), /Support Desk/);
		assert.match(text(mounted.dom), /Data Quality/);
		assert.doesNotMatch(
			text(mounted.dom),
			/support-desk/,
			"the key is not what the card paints",
		);
		assert.match(text(mounted.dom), /Damian Tran/, "the author line");
		assert.match(text(mounted.dom), /2 teams in the public hub/);
		/*
		 * THE LANDMARK'S NAME, mounted rather than pinned in source (reviewer
		 * round 3, R3-2). This is the assertion whose absence let round 1's D4 fix
		 * drop `aria-label="Public teams"` without a red test: per HTML-AAM a
		 * `<section>` is exposed as `region` only when it has an accessible name,
		 * and the `<h2>` beside it does not supply one, so the whole library lost
		 * its landmark silently. The heading is asserted here too, because the two
		 * are the pair the fix has to keep.
		 */
		const region = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-public-teams"]',
		);
		assert.equal(
			region?.getAttribute("aria-label"),
			"Public teams",
			"the section keeps the name that makes it a landmark",
		);
		assert.equal(
			region?.querySelector("h2")?.textContent,
			"Public teams",
			"and the heading the outline needs sits inside it",
		);
		assert.equal(
			mounted.hubRequests.filter((kind) => kind === "list").length,
			1,
			"one listing read for the first paint",
		);
	} finally {
		await mounted.teardown();
	}
});

const previewSelector = '[data-hub-item] button[aria-haspopup="dialog"]';
const escapePreview = async ({ dom }) => {
	const { document, KeyboardEvent } = dom.window;
	await act(async () => {
		document.activeElement.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await settle(
		() => !document.querySelector('[role="dialog"]'),
		"one Escape closes the preview",
	);
};

function assertIllustration(control, size) {
	const illustration = control.querySelector('span[aria-hidden="true"]');
	assert.ok(illustration.classList.contains(size));
	const masks = Array.from(illustration.children);
	assert.equal(masks.length, 2);
	assert.deepEqual(
		masks.map((mask) =>
			[...mask.classList].filter((item) => item.startsWith("bg-")),
		),
		[["bg-ink-muted"], ["bg-accent"]],
	);
	assert.deepEqual(
		masks.map((mask) => mask.style.maskPosition),
		["center top", "center bottom"],
	);
	assert.match(masks[0].style.maskImage, /^url\(/);
	assert.equal(masks[1].style.maskImage, masks[0].style.maskImage);
	for (const mask of masks) {
		assert.equal(mask.style.maskSize, "100% 200%");
		assert.equal(mask.style.maskRepeat, "no-repeat");
	}
}

const PAGE_ONLY_NOTICE = /Search covers teams on this page/;
const recommendedIds = [
	"01d2117f-7b78-4687-bcca-249ff10c18ea",
	"0e24b36d-4520-428d-8840-64e3d031942d",
	"4aa70138-52f0-4ea2-baac-21fe75e85011",
	"c4997b8f-2110-4efd-a200-e33c1285b56d",
];

test("recommendations follow listing ids only, keep the curated order and preview one team at a time", async () => {
	const pins = recommendedIds.map((id, index) => ({
		...TEAM_ROWS[0],
		id,
		name: `renamed-${index}`,
		label: "Unexpected catalogue metadata",
		members: [{ role: `evidence-reviewer-${index}`, kind: "agent", count: 1 }],
	}));
	const namesake = { ...TEAM_ROWS[1], name: "software-development" };
	const mounted = await mountLibrary({
		rows: [namesake, pins[3], pins[0], pins[2], pins[1], pins[0]],
	});
	try {
		const { document } = mounted.dom.window;
		const listed = () =>
			Array.from(
				document.querySelectorAll('[data-testid="agent-hub-public-team"]'),
				(el) => el.dataset.teamName,
			);
		assert.deepEqual(listed(), [
			"renamed-0",
			"renamed-1",
			"renamed-2",
			"renamed-3",
			"software-development",
		]);
		assert.deepEqual(
			Array.from(document.querySelectorAll("h3"), (h) => h.textContent),
			["Recommended teams", "More teams"],
		);
		assert.deepEqual(mounted.hubRequests, ["list"]);
		const [first, second] = document.querySelectorAll(previewSelector);
		assert.equal(computeAccessibleName(first), "Renamed 0");
		assertIllustration(first, "@min-[30rem]/hub:size-20");
		for (const [index, trigger] of [first, second].entries()) {
			await act(async () => trigger.click());
			await settle(
				() =>
					document.querySelector(
						'[role="dialog"] [data-testid="agent-hub-public-team-brief"]',
					),
				"the requested brief opened",
			);
			assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
			const dialog = document.getElementById(
				trigger.getAttribute("aria-controls"),
			);
			assert.equal(dialog.getAttribute("role"), "dialog");
			assert.equal(
				computeAccessibleName(dialog),
				computeAccessibleName(trigger),
			);
			assert.ok(dialog.textContent.includes(`evidence-reviewer-${index}`));
			assert.ok(document.activeElement === dialog.querySelector("h2"));
			assertIllustration(dialog, "size-13");
			await escapePreview(mounted);
			assert.equal(trigger.getAttribute("aria-expanded"), "false");
			await settle(
				() => document.activeElement === trigger,
				"focus returned to the originating tile",
			);
		}
		assert.deepEqual(mounted.hubRequests, ["list", "get", "get"]);
		const search = document.querySelector('input[type="search"]');
		for (const [query, expected] of [
			["Unexpected catalogue metadata", []],
			["evidence reviewer 2", ["renamed-2"]],
			["software development", ["software-development"]],
			["guardrails", ["software-development"]],
		]) {
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					mounted.dom.window.HTMLInputElement.prototype,
					"value",
				).set.call(search, query);
				search.dispatchEvent(
					new mounted.dom.window.Event("input", { bubbles: true }),
				);
			});
			assert.deepEqual(listed(), expected);
		}
		assert.equal(
			document.querySelector("h3"),
			null,
			"an exact namesake never becomes a recommendation",
		);
		assert.equal(mounted.hubRequests.length, 3);
	} finally {
		await mounted.teardown();
	}
});
test("the search narrows the rendered rows without a second request", async () => {
	const mounted = await mountLibrary();
	try {
		const box = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-public-teams-search"]',
		);
		assert.ok(box, "the search box is rendered");
		/*
		 * REACT'S OWN VALUE SETTER, not a plain assignment. React tracks the last
		 * value it rendered and skips its `onChange` when the DOM value still equals
		 * it, so `box.value = "data"` followed by an `input` event is a write React
		 * deliberately ignores — measured: the first version of this test filtered
		 * nothing and reported two rows.
		 */
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				mounted.dom.window.HTMLInputElement.prototype,
				"value",
			)?.set;
			setter?.call(box, "data");
			box.dispatchEvent(
				new mounted.dom.window.Event("input", { bubbles: true }),
			);
		});
		await settle(
			() =>
				mounted.dom.window.document.querySelectorAll(
					'[data-testid="agent-hub-public-team"]',
				).length === 1,
			"the filter narrowed the rendered rows",
		);
		const rendered = mounted.dom.window.document.querySelectorAll(
			'[data-testid="agent-hub-public-team"]',
		);
		assert.equal(rendered.length, 1, "one row matches");
		assert.match(text(mounted.dom), /Data Quality/);
		assert.doesNotMatch(text(mounted.dom), /Support Desk/);
		assert.equal(
			mounted.hubRequests.filter((kind) => kind === "list").length,
			1,
			"the filter is client-side: no second read",
		);

		/*
		 * AND THE KEY'S OWN SPELLING MATCHES. `data-quality` is what the hub and the
		 * CLI print; normalising the QUERY to the display form's shape is what lets
		 * one term cover both spellings (agent review round 1, n2).
		 */
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				mounted.dom.window.HTMLInputElement.prototype,
				"value",
			)?.set;
			setter?.call(box, "data-quality");
			box.dispatchEvent(
				new mounted.dom.window.Event("input", { bubbles: true }),
			);
		});
		await settle(
			() =>
				mounted.dom.window.document.querySelectorAll(
					'[data-testid="agent-hub-public-team"]',
				).length === 1,
			"the key's own spelling finds the same row",
		);
	} finally {
		await mounted.teardown();
	}
});

test("opening a row is the ONE brief read the list form omits", async () => {
	const mounted = await mountLibrary();
	try {
		assert.equal(
			mounted.hubRequests.filter((kind) => kind === "get").length,
			0,
			"nothing is fetched until a row is opened",
		);
		const trigger = mounted.dom.window.document.querySelector(previewSelector);
		assert.ok(trigger, "the first row carries a brief trigger");
		assert.equal(computeAccessibleName(trigger), "Support Desk");
		const description = computeAccessibleDescription(trigger);
		assert.match(description, /Damian Tran/);
		assert.match(description, /v1\.0\.0/);
		assert.equal(description.match(/Triage and response crew\./g)?.length, 1);
		assert.match(description, /2 members/);
		assert.match(description, /researcher ×2/);
		assertIllustration(trigger, "size-11");
		await act(async () => {
			trigger.dispatchEvent(
				new mounted.dom.window.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle(
			() => text(mounted.dom).includes("Collaboration brief"),
			"the brief read settled into the open row",
		);
		assert.equal(
			mounted.hubRequests.filter((kind) => kind === "get").length,
			1,
			"opening one row is one getPublicTeam",
		);
		assert.match(text(mounted.dom), /Collaboration brief/);
		assert.match(text(mounted.dom), /Screen, then report\./);
	} finally {
		await mounted.teardown();
	}
});

const setSearchValue = async (mounted, box, value) => {
	/*
	 * REACT'S OWN VALUE SETTER, not a plain assignment: React skips its `onChange`
	 * when the DOM value still equals the last one it rendered.
	 */
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(
			mounted.dom.window.HTMLInputElement.prototype,
			"value",
		)?.set;
		setter?.call(box, value);
		box.dispatchEvent(new mounted.dom.window.Event("input", { bubbles: true }));
	});
};

test("newer listings do not push recommended teams out of the starter gallery or search", async () => {
	const more = [
		"presentations",
		"financial-analysis",
		"market-research",
		"marketing",
		"business-operations",
		"product-design",
		"local-operator-development",
		"support-desk",
		"investigations",
		"data-science",
		"data-quality",
		"engineering-platform",
	];
	const recommended = [
		"software-development",
		"knowledge-work",
		"delivery-team",
		"content",
	];
	const rows = [
		...more.map((name) => ({ ...TEAM_ROWS[0], name, id: name })),
		...recommended
			.map((name, i) => ({ ...TEAM_ROWS[0], name, id: recommendedIds[i] }))
			.reverse(),
	];
	const mounted = await mountLibrary({ rows });
	try {
		const { document } = mounted.dom.window;
		const listed = () =>
			Array.from(
				document.querySelectorAll("[data-team-name]"),
				(el) => el.dataset.teamName,
			);
		assert.deepEqual(listed(), [...recommended, ...more]);
		assert.equal(
			document.querySelector('[data-testid="agent-hub-pager"]'),
			null,
		);
		assert.doesNotMatch(text(mounted.dom), PAGE_ONLY_NOTICE);
		const box = document.querySelector('input[type="search"]');
		for (const name of [
			"software-development",
			"delivery-team",
			"market-research",
		]) {
			await setSearchValue(mounted, box, name.replaceAll("-", " "));
			assert.deepEqual(listed(), [name]);
		}
		assert.deepEqual(mounted.hubRequests, ["list"]);
	} finally {
		await mounted.teardown();
	}
});

test("a catalogue larger than the Hub page limit still pages and names the search boundary", async () => {
	const rows = Array.from({ length: 101 }, (_, i) => ({
		...TEAM_ROWS[0],
		id: `team-${i}`,
		name: `team-${i}`,
	}));
	const mounted = await mountLibrary({ rows });
	try {
		const { document } = mounted.dom.window;
		assert.equal(document.querySelectorAll("[data-team-name]").length, 100);
		assert.match(text(mounted.dom), PAGE_ONLY_NOTICE);
		const next = document.querySelector('[aria-label="Next page"]');
		// jsdom has no layout or scroll implementation.
		mounted.dom.window.HTMLElement.prototype.scrollIntoView = () => {};
		await act(async () => next.click());
		await settle(
			() => document.querySelector('[data-team-name="team-100"]'),
			"the remaining team is on page two",
		);
		assert.equal(document.querySelectorAll("[data-team-name]").length, 1);
		assert.deepEqual(mounted.hubRequests, ["list", "list"]);
	} finally {
		await mounted.teardown();
	}
});

test("clearing the search returns the caret to the box", async () => {
	const mounted = await mountLibrary();
	try {
		const box = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-public-teams-search"]',
		);
		assert.ok(box, "the search box is rendered");
		await setSearchValue(mounted, box, "data");
		await settle(
			() =>
				mounted.dom.window.document.querySelectorAll(
					'[data-testid="agent-hub-public-team"]',
				).length === 1,
			"the filter applied",
		);
		box.focus();
		await setSearchValue(mounted, box, "");
		await settle(
			() =>
				mounted.dom.window.document.querySelectorAll(
					'[data-testid="agent-hub-public-team"]',
				).length === 2,
			"the filter cleared",
		);
		/*
		 * The platform's own clear control takes focus with it when it is pressed,
		 * so the caret has to be handed back or the reader types at nothing (agent
		 * review round 1, m3; round 2, m3 asked for the pin).
		 */
		assert.equal(
			mounted.dom.window.document.activeElement,
			box,
			"the caret is back in the box that was cleared",
		);
	} finally {
		await mounted.teardown();
	}
});

test("a failed Add stays with the requesting dialog above its brief, then follows the tile", async () => {
	const mounted = await mountLibrary({ refusePull: true });
	try {
		const { document } = mounted.dom.window;
		const briefTrigger = document.querySelector(previewSelector);
		await act(async () => {
			briefTrigger.dispatchEvent(
				new mounted.dom.window.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle(
			() => text(mounted.dom).includes("Collaboration brief"),
			"the brief opened",
		);
		const dialog = document.querySelector('[role="dialog"]');
		const pull = dialog.querySelector('button[aria-label^="Add"]');
		assert.match(computeAccessibleName(pull), /Support Desk/);
		await act(async () => {
			pull.dispatchEvent(
				new mounted.dom.window.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await settle(
			() =>
				dialog.querySelector(
					'[data-testid="agent-hub-public-team-pull-error"]',
				),
			"the refusal rendered",
		);
		const failure = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-public-team-pull-error"]',
		);
		assert.ok(failure, "the failure block is rendered");
		/*
		 * THE ACTOR IS THIS MACHINE (QA round 2, Q1): the 401 is the local server's
		 * own credential check, taken before any hub call.
		 */
		assert.match(
			failure.textContent,
			/This device isn’t signed in\. Sign in, then add the team again\./,
		);
		assert.equal(
			computeAccessibleName(failure.querySelector("button")),
			"Open settings to sign in",
		);
		assert.ok(dialog.contains(failure) && dialog.contains(pull));
		assert.deepEqual(mounted.bridgeRequests, ["team.pull"]);
		const brief = mounted.dom.window.document.querySelector(
			'[data-testid="agent-hub-public-team-brief"]',
		);
		assert.ok(brief, "the brief is still open");
		assert.ok(
			failure.compareDocumentPosition(brief) &
				mounted.dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
			"the refusal precedes the brief in document order",
		);
		await escapePreview(mounted);
		const failures = document.querySelectorAll(
			'[data-testid="agent-hub-public-team-pull-error"]',
		);
		assert.equal(failures.length, 1);
		assert.ok(briefTrigger.closest("[data-hub-item]").contains(failures[0]));
		assert.match(failures[0].textContent, /Open settings to sign in/);
		assert.deepEqual(
			mounted.bridgeRequests,
			["team.pull"],
			"closing must not retry the failed Add",
		);
	} finally {
		await mounted.teardown();
	}
});

test("the prose about a name paints the derived form too", async () => {
	/*
	 * A SOURCE pin for the agent details and card surfaces this suite has no mount
	 * for. Private team actions and refusals are exercised on the mounted roster.
	 * The idiom is `agent-hub-org-sharing.test.mjs`'s own for that page.
	 */
	const details = read(
		"src/renderer/src/features/agent-hub/agent-details-page.tsx",
	);
	assert.match(
		details,
		/const displayName = agent \? hubDisplayName\(agent\.name\) : ""/,
		"the page derives the name once",
	);
	assert.match(
		details,
		/t\("ui\.hub\.lifecycle\.archive\.body", \{ name: displayName \}\)/,
		"the archive confirmation is composed from the derived name",
	);
	const lifecycleCopy = JSON.parse(
		read("src/i18n/catalogues/en/ui.hub.lifecycle.json"),
	);
	assert.equal(
		lifecycleCopy["ui.hub.lifecycle.archive.body"],
		'"{name}" will be hidden from the active catalogue. You can restore it from Archived at any time.',
	);
	assert.match(
		details,
		/agentActionFailureMessage\(\s*failure\.action,\s*failure\.error,\s*displayName,/,
	);
	for (const action of ["like", "favourite", "download"]) {
		assert.match(
			details,
			new RegExp(`onError: \\(\\) => setFailedAction\\("${action}"\\)`),
			`the ${action} failure reaches the shared alert`,
		);
		assert.match(
			details,
			new RegExp(`failedAction === "${action}"`),
			`the ${action} failure selects its own action prose`,
		);
	}
	/*
	 * DELIST BECAME ARCHIVE (recoverable), with restore and permanent delete
	 * only offered once archived. The lifecycle failures report through the same
	 * shared alert slot, and the three new arms have their own titles.
	 */
	for (const action of ["archive", "restore", "delete"]) {
		assert.match(
			details,
			new RegExp(`setFailedAction\\("${action}"\\)`),
			`the ${action} failure reaches the shared alert`,
		);
	}
	for (const action of ["archive", "restore"]) {
		assert.match(
			details,
			new RegExp(`failedAction === "${action}"`),
			`the ${action} failure selects its own action prose`,
		);
	}
	// Permanent delete is the terminal else arm in the failure chain, so its
	// own `action: "delete" as const` is what proves it reaches the alert.
	assert.match(details, /action: "delete" as const/);
	for (const [action, key] of [
		["archive", "ui.hub.lifecycle.archive.failed"],
		["restore", "ui.hub.lifecycle.restore.failed"],
		["delete", "ui.hub.lifecycle.delete.failed"],
	]) {
		assert.match(
			details,
			new RegExp(
				`case "${action}":\\s*return t\\("${key.replace(/\./g, "\\.")}"\\)`,
			),
			`the ${action} failure has its own title`,
		);
	}
	assert.doesNotMatch(
		details,
		/t\("ui\.hub\.detail\.delist_body", \{ name: agent\.name \}\)/,
	);
	assert.match(details, /data-testid="agent-archive"/);
	assert.match(details, /data-testid="agent-restore"/);
	assert.match(details, /data-testid="agent-delete"/);
	assert.match(details, /data-testid="agent-history"/);

	const container = read(
		"src/renderer/src/features/agent-hub/components/agent-card-container.tsx",
	);
	assert.match(container, /agentActionFailureMessage\(/);
	assert.match(
		container,
		/hubDisplayName\(agent\.name\),/,
		"the alert is composed from the derived name",
	);
});

test("the hook registers the key its own builder produces", async () => {
	const mounted = await mountLibrary();
	try {
		const keys = mounted.queryClient
			.getQueryCache()
			.getAll()
			.map((query) => query.queryKey);
		const pageOne = mounted.mod.publicTeamKeys.list(1, 100);
		assert.ok(
			keys.some((key) => JSON.stringify(key) === JSON.stringify(pageOne)),
			`the mounted hook registered ${JSON.stringify(pageOne)}`,
		);
	} finally {
		await mounted.teardown();
	}
});
