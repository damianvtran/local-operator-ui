import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE SEARCH STEP'S TWO BRANCHES, RENDERED — the default, and the save.
 *
 * `onboarding-default-model.test.mjs` proves the shape of these tests for step 2
 * and the reason they are rendered at all: a rule asserted only in source is
 * asserted by nobody, because the line that changes is the CALL. This file is
 * the same contract for the redesigned search step:
 *
 *  1. the step OPENS on the Free branch - the free rotation needs no key, and
 *     the step used to present a single-key form that read as a requirement
 *     while the free pool was already serving;
 *  2. the free copy names the pool accurately (and does NOT advertise
 *     Perplexity, which is best-effort/walled and appears only as a key);
 *  3. the keys branch lists every search provider as its own row, and a value
 *     left in a row is saved on BLUR under that row's own credential key;
 *  4. a stored key reads as Saved without the user touching anything.
 *
 * What it cannot claim: jsdom has no layout engine, so "on screen" is the
 * component's own contract, not geometry. Pixels live in the committed frames.
 *
 * The harness is this repository's committed one for a rendered surface
 * (`scripts/backend-settings-collapse.test.mjs`): esbuild bundles the shipped
 * component against the renderer's aliases, and the DOM is jsdom with a real
 * `react-dom/client` root driven through `act`.
 */

// React DOM feature-detects input events at import time, so give it a document
// before loading it.
const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
/*
 * jsdom's window IS the DOM, but it is not the global environment the bundled
 * component runs in: ladder primitives reference `HTML*Element` as bare
 * globals, which jsdom defines on its window and Node does not define at all.
 * Every property the window owns is therefore promoted, not just `window` and
 * `document`.
 */
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// A few of jsdom's own accessors refuse to be read out of context; the
		// ones the components need are plain constructors and do not.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

/*
 * `import.meta.env` is the bundler's and this is not the bundler: without it
 * `load-config.ts` calls `Object.entries(undefined)` while the module graph is
 * evaluated. The values are what a build needs, not a configuration under test.
 */
globalThis.__RIG_ENV__ = {
	VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1",
	VITE_RADIENT_SERVER_BASE_URL: "https://api.example.invalid/v1",
	VITE_RADIENT_CLIENT_ID: "rig",
	VITE_GOOGLE_CLIENT_ID: "rig.apps.googleusercontent.com",
	VITE_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
	VITE_MICROSOFT_TENANT_ID: "common",
	VITE_PUBLIC_POSTHOG_KEY: "",
	VITE_PUBLIC_POSTHOG_HOST: "https://us.i.posthog.com",
	VITE_LOG_LEVEL: "info",
};

/*
 * The desktop bridge, installed before the module graph is evaluated: without
 * `window.api.desktop` the renderer takes its browser-dev HTTP branch, which is
 * not the code that ships. Both surfaces share the credential list and update;
 * the settings cases also negotiate sessionless search controls. `storedKeys` is the bridge's own store,
 * so an update is visible to the refetch the mutation starts, the way a real
 * backend's answer would be.
 */
let storedKeys = [];
const updates = [];
/*
 * Set per test: a save whose transport refuses, so the row's own refusal
 * register (U2) and the value-retention contract have a case rather than a
 * source reading.
 */
let failUpdate = false;
let pendingUpdateGate = null;
let pendingCatalogRequest = null;
let catalog = null;
const controls = [];
let failCatalog = false;
globalThis.window.api = {
	desktop: {
		request: async (request) => {
			switch (request?.op) {
				case "capabilities":
					return {
						status: 200,
						body: {
							result: {
								desktop_available: true,
								features: catalog ? { search_providers: 1 } : {},
							},
						},
					};
				case "searchProviders.control":
				case "searchProviders.list": {
					const cmd = request.control;
					controls.push(cmd ?? "list");
					if (pendingCatalogRequest) await pendingCatalogRequest;
					if (!catalog || failCatalog)
						return { status: 503, body: { detail: "private diagnostic" } };
					if (cmd?.action === "login")
						catalog.operations = [
							{
								id: "a".repeat(32),
								action: "login",
								name: cmd.provider,
								status: "running",
								created_at: 1,
								credential_removed: false,
								authorization_url: "https://example.invalid/login",
								browser_opened: false,
							},
						];
					if (cmd?.action === "cancel") catalog.operations = [];
					if (cmd?.action === "remove_key")
						storedKeys = storedKeys.filter(
							(key) =>
								key !==
								catalog.providers.find((r) => r.id === cmd.provider).key_name,
						);
					if (cmd?.action === "logout")
						catalog.providers.find(
							(r) => r.id === cmd.provider,
						).oauth_signed_in = false;
					for (const r of catalog.providers)
						r.key_stored = storedKeys.includes(r.key_name);
					return {
						status: 200,
						body: { result: { data: structuredClone(catalog) } },
					};
				}
				case "credentials.list":
					return {
						status: 200,
						body: {
							status: 200,
							message: "ok",
							result: { keys: [...storedKeys] },
						},
					};
				case "credentials.update": {
					if (pendingUpdateGate) {
						await pendingUpdateGate;
					}
					if (failUpdate) {
						return {
							status: 503,
							body: { detail: "the transport refused this write" },
						};
					}
					updates.push({ key: request.key, value: request.value });
					if (!storedKeys.includes(request.key)) storedKeys.push(request.key);
					return { status: 200, body: { status: 200, message: "ok" } };
				}
				default:
					return { status: 503, body: { detail: "not part of this test" } };
			}
		},
	},
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { SearchProviders } from "./src/renderer/src/features/settings/components/search-providers";
			export { readSearchCatalog } from "./src/renderer/src/features/settings/components/use-search-providers";
            export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";
            export { buildRenderedEntries } from "./src/renderer/src/features/settings/search/settings-search-index";
            export { SearchApiStep } from "./src/renderer/src/features/onboarding/components/steps/search-api-step";
			export { CREDENTIAL_MANIFEST } from "./src/renderer/src/features/settings/components/credential-manifest";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	// React stays external so the bundle shares ONE copy with this file's own
	// imports: two copies give the component a different dispatcher than the one
	// `act` drives. `packages: "external"` keeps the rest of node_modules out of
	// the bundle for the same family of reasons.
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	// Stylesheets and images carry no assertion here and Node cannot import them.
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".webp": "empty",
	},
	define: { "import.meta.env": "globalThis.__RIG_ENV__" },
	jsx: "automatic",
	write: false,
});

// Written to a real file rather than imported as a data: URL: modules resolved
// from a data: URL have no base path for the renderer's aliases.
const bundlePath = new URL(
	`./_search-api-step-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	QueryClient,
	QueryClientProvider,
	SearchApiStep,
	SearchProviders,
	readSearchCatalog,
	desktopRequestSchema,
	desktopEndpoint,
	buildRenderedEntries,
	CREDENTIAL_MANIFEST,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const click = async (el) => {
	assert.ok(el, "the control this step presses must be rendered");
	await act(async () => {
		el.dispatchEvent(
			new bootstrapDOM.window.MouseEvent("click", { bubbles: true }),
		);
	});
};

const type = async (el, value) => {
	assert.ok(el, "the field this step types into must be rendered");
	await act(async () => {
		// React's `onChange` reads the DOM property's setter, not the attribute.
		const setter = Object.getOwnPropertyDescriptor(
			bootstrapDOM.window.HTMLInputElement.prototype,
			"value",
		).set;
		setter.call(el, value);
		el.dispatchEvent(new bootstrapDOM.window.Event("input", { bubbles: true }));
	});
};

/** The blur a user causes by leaving the field. React's `onBlur` is `focusout`. */
const blur = async (el) => {
	await act(async () => {
		el.dispatchEvent(
			new bootstrapDOM.window.FocusEvent("focusout", { bubbles: true }),
		);
	});
};

const until = async (check, what, timeoutMs = 5000) => {
	const start = Date.now();
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() - start > timeoutMs)
			assert.fail(`timed out waiting for ${what}`);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
	}
};

const mount = async (props = {}, Component = SearchApiStep) => {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				gcTime: Number.POSITIVE_INFINITY,
				// The connectivity gate must be OPEN before any credentials read is
				// worth asserting: its server-health and internet answers are seeded
				// below, and an infinite staleTime keeps a refetch from re-asking a
				// port nothing is listening on.
				staleTime: Number.POSITIVE_INFINITY,
				retryOnMount: false,
			},
			// A mutation's cache entry otherwise schedules its own five-minute GC,
			// which keeps the process alive long past the last assertion (measured
			// in `settings-account-gate.test.mjs`).
			mutations: { gcTime: 0 },
		},
	});
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	client.setQueryData(["internet-connectivity"], true);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(Component, props),
			),
		);
	});
	// The first credentials read is a query; the assertions below assume it has
	// landed, so the mount waits for the list to have been answered.
	await until(
		() =>
			Boolean(
				document.querySelector(
					Component === SearchApiStep
						? "input[type='radio']"
						: "[data-search-row]",
				),
			),
		"the step to render",
	);
	return {
		container,
		teardown: async () => {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		},
	};
};

const freeRadio = () => document.getElementById("onboarding-search-mode-free");
const keysRadio = () => document.getElementById("onboarding-search-mode-keys");
const rowFor = (key) => document.querySelector(`[data-search-key="${key}"]`);
const inputFor = (key) =>
	document.querySelector(`[data-search-key="${key}"] input`);
/** The provider keys the keys branch must offer, in the manifest's own order. */
/**
 * The catalogue's search rows, read from the shipped manifest rather than
 * restated: the step's contract is to render every Search entry, in order.
 */
const searchRows = () =>
	CREDENTIAL_MANIFEST.filter((cred) => cred.type === "search");

/** The provider names every search row must show, in the catalogue's order. */
const EXPECTED_NAMES = [
	"SERP API key",
	"Tavily API key",
	"Brave API key",
	"Exa API key",
	"Parallel API key",
	"Perplexity API key",
	"Keenable API key",
];

const settle = async (ms = 60) => {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
};

test("the step opens on Free, and its copy describes the free option without naming a vendor", async () => {
	storedKeys = [];
	updates.length = 0;
	const mounted = await mount();
	try {
		assert.equal(freeRadio().checked, true, "Free must be the default branch");
		assert.equal(keysRadio().checked, false, "adding keys must be opt-in");
		assert.equal(
			document.querySelectorAll("input[type='password']").length,
			0,
			"the free branch must not ask for a key",
		);
		/*
		 * Scoped to the FREE row: the keys row now names the first three key
		 * providers on purpose (stage refresh, spec § 6: "SerpApi, Tavily, Brave
		 * and others"), because there the vendors ARE the choice.
		 */
		const text =
			document.querySelector('[data-search-mode="onboarding-search-mode-free"]')
				?.textContent ?? "";
		/*
		 * The free option says what it costs the reader (nothing, no key, slower
		 * when busy) and names NO search vendor (onboarding audit U9): four
		 * company names in a first-run dialog are vocabulary a new user has no
		 * use for, and the list goes stale each time the runtime's rotation
		 * changes. The vendors are still named where they are a choice, in the
		 * key rows of the other branch.
		 */
		assert.ok(
			text.includes("Shared search services."),
			"the free option must say it is free and shared",
		);
		assert.ok(
			text.includes("No key needed."),
			"the free option must say no key is needed",
		);
		for (const vendor of ["DuckDuckGo", "Tavily", "Exa", "Parallel"]) {
			assert.ok(
				!text.includes(vendor),
				`the free option must not name ${vendor}`,
			);
		}
		assert.ok(
			text.includes("Recommended"),
			"Free must carry the recommendation cue",
		);
		assert.ok(
			!text.includes("Perplexity"),
			"Perplexity must not be advertised as part of the reliable free pool",
		);
	} finally {
		await mounted.teardown();
	}
});

test("the keys branch lists every provider, and leaving a field saves its own key", async () => {
	storedKeys = [];
	updates.length = 0;
	const mounted = await mount();
	try {
		await click(keysRadio());
		assert.equal(keysRadio().checked, true);
		assert.equal(freeRadio().checked, false);

		const declared = searchRows();
		assert.equal(
			declared.length,
			7,
			"the catalogue carries seven search providers",
		);
		assert.deepEqual(
			declared.map((cred) => cred.name),
			EXPECTED_NAMES,
			"the catalogue's search rows, in the order the step renders them",
		);
		const rows = [...document.querySelectorAll("[data-search-key]")].map((el) =>
			el.getAttribute("data-search-key"),
		);
		assert.deepEqual(
			rows,
			declared.map((cred) => cred.key),
			"every catalogue row gets its own field, in the manifest's order",
		);
		for (const cred of declared) {
			assert.ok(
				rowFor(cred.key)?.textContent.includes(cred.name),
				`the ${cred.key} row names its provider`,
			);
			assert.ok(
				rowFor(cred.key).querySelector('img[alt=""]')?.getAttribute("src"),
				`${cred.key} carries its brand mark`,
			);
		}

		const brave = inputFor("BRAVE_API_KEY");
		await type(brave, "brave-test-key");
		await blur(brave);

		await until(() => updates.length === 1, "the blur to save the typed key");
		assert.deepEqual(
			updates,
			[{ key: "BRAVE_API_KEY", value: "brave-test-key" }],
			"a row saves under its OWN credential key",
		);

		// The saved state is visible, and only on the row that saved: the
		// mutation refetches the list, whose bridge now carries the key.
		await until(
			() => (rowFor("BRAVE_API_KEY")?.textContent ?? "").includes("Saved"),
			"the Saved badge on the saved row",
		);
		assert.ok(
			!(rowFor("EXA_API_KEY")?.textContent ?? "").includes("Saved"),
			"a row with no stored key must not claim one",
		);
	} finally {
		await mounted.teardown();
	}
});

test("a key the backend already holds reads as Saved without touching the field", async () => {
	storedKeys = ["BRAVE_API_KEY"];
	updates.length = 0;
	failUpdate = false;
	const mounted = await mount();
	try {
		await click(keysRadio());
		await until(
			() => (rowFor("BRAVE_API_KEY")?.textContent ?? "").includes("Saved"),
			"the Saved badge for a stored key",
		);
		assert.equal(updates.length, 0, "nothing may be written by rendering");
	} finally {
		await mounted.teardown();
	}
});

test("a blur that changes nothing does not write again", async () => {
	storedKeys = [];
	updates.length = 0;
	failUpdate = false;
	const mounted = await mount();
	try {
		await click(keysRadio());
		const brave = inputFor("BRAVE_API_KEY");
		await type(brave, "brave-test-key");
		await blur(brave);
		await until(() => updates.length === 1, "the first blur to save");
		/*
		 * A second blur with the same bytes is NOT a write (review round 1, R1):
		 * the field stays populated on purpose - a stored key can be replaced the
		 * same way it was added - and without the last-saved guard every pass
		 * over the row wrote the same value again.
		 */
		await blur(brave);
		await settle();
		assert.equal(updates.length, 1, "an unchanged blur must not re-save");
		// ...and a changed value still writes.
		await type(brave, "brave-test-key-2");
		await blur(brave);
		await until(() => updates.length === 2, "the changed value to save");
		assert.deepEqual(updates[1], {
			key: "BRAVE_API_KEY",
			value: "brave-test-key-2",
		});
	} finally {
		await mounted.teardown();
	}
});

test("a failed save keeps the value and states the refusal on the row", async () => {
	storedKeys = [];
	updates.length = 0;
	failUpdate = true;
	const mounted = await mount();
	try {
		await click(keysRadio());
		const brave = inputFor("BRAVE_API_KEY");
		await type(brave, "brave-test-key");
		await blur(brave);
		const row = await until(
			() =>
				(rowFor("BRAVE_API_KEY")?.textContent ?? "").includes("Not saved")
					? rowFor("BRAVE_API_KEY")
					: null,
			"the row's inline refusal",
		);
		assert.ok(
			row.textContent.includes("Not saved —"),
			"the refusal names the write, not just a stack",
		);
		assert.equal(
			inputFor("BRAVE_API_KEY").value,
			"brave-test-key",
			"the typed value survives a failed save so the next blur can retry",
		);
		assert.ok(
			!(row.textContent ?? "").includes("Saved"),
			"a refused write must not read as saved",
		);
		// A retry after the transport recovers clears the register.
		failUpdate = false;
		await blur(inputFor("BRAVE_API_KEY"));
		await until(() => updates.length === 1, "the retry to save");
		await until(
			() => !(rowFor("BRAVE_API_KEY")?.textContent ?? "").includes("Not saved"),
			"the refusal to clear on success",
		);
	} finally {
		await mounted.teardown();
	}
});

/*
 * The toast half of the save contract, pinned at the seam the two files meet
 * (UX round 1 U4, widened by round 2's U5): this step is
 * `useUpdateCredential`'s only caller and turns the shared SUCCESS toast OFF,
 * because a toast per field names the env var rather than the provider and
 * repeats away. Failures are NOT switchable: the deduped error toast is the
 * one report that survives the step unmounting, so leaving Finish/Skip with a
 * failed save in flight still surfaces it. The hook defaults the success
 * switch ON for any future caller.
 */
test("the step silences only the success toast, and the failure backstop is not switchable", async () => {
	const { readFileSync } = await import("node:fs");
	const step = readFileSync(
		"src/renderer/src/features/onboarding/components/steps/search-api-step.tsx",
		"utf8",
	);
	const hook = readFileSync(
		"src/renderer/src/shared/hooks/use-update-credential.ts",
		"utf8",
	);
	assert.ok(
		step.includes("successToasts: false"),
		"the step must silence the success announcement",
	);
	assert.ok(
		hook.includes("options?.successToasts ?? true"),
		"the hook's default must stay announced for every future caller",
	);
	assert.ok(
		hook.includes("if (successToasts)") && hook.includes("showSuccessToast("),
		"the SUCCESS toast is the one the switch gates",
	);
	assert.ok(
		hook.includes("showErrorToast(errorMessage);") &&
			!hook.includes("if (successToasts) showErrorToast"),
		"the failure toast must stay raised whichever way the switch is set (U5)",
	);
});

/*
 * The same seam, EXECUTED rather than read: the hook is bundled a second time
 * with its toast manager and API client replaced by stubs, driven through a
 * real render, and both directions are asserted - a successful save with the
 * switch off raises nothing, a failed one still reaches `showErrorToast`.
 * The stubs are written beside this file (the bundle's own path trick) and
 * unlinked in the same run; they exist because the seam is a module boundary
 * and the manager's real dedupe/telemetry is not what this test is about.
 */
test("a successful save stays silent, a failed one still raises the backstop", async () => {
	const { writeFile: writeFileSeam, unlink: unlinkSeam } = await import(
		"node:fs/promises"
	);
	const toastStub = new URL(
		`./_update-credential-toast-stub-${process.pid}.mjs`,
		import.meta.url,
	);
	const apiStub = new URL(
		`./_update-credential-api-stub-${process.pid}.mjs`,
		import.meta.url,
	);
	await writeFileSeam(
		toastStub,
		`// Records every toast the hook raises, for the test to read.
` +
			`globalThis.__TOAST_CALLS__ = globalThis.__TOAST_CALLS__ ?? [];
` +
			`export const showSuccessToast = (message) => {
` +
			`\tglobalThis.__TOAST_CALLS__.push(["success", message]);
` +
			`};
` +
			`export const showErrorToast = (message) => {
` +
			`\tglobalThis.__TOAST_CALLS__.push(["error", message]);
` +
			`};
`,
	);
	await writeFileSeam(
		apiStub,
		`// Answers like the desktop transport; refuses when the test says so.
` +
			`export const createLocalOperatorClient = () => ({
` +
			`\tcredentials: {
` +
			`\t\tupdateCredential: async () => {
` +
			`\t\t\tif (globalThis.__SEAM_FAIL__) throw new Error("refused: seam-value-2");
` +
			`\t\t\treturn { status: 200, message: "ok" };
` +
			`\t\t},
` +
			`\t},
` +
			`});
`,
	);
	try {
		const seam = await build({
			stdin: {
				contents: `
					import { createElement } from "react";
					import { useUpdateCredential } from "./src/renderer/src/shared/hooks/use-update-credential";
					export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
					export { useUpdateCredential };
					export { createElement };
					export const Probe = ({ onReady }) => {
						onReady(useUpdateCredential({ successToasts: false }));
						return null;
					};
				`,
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "esm",
			platform: "node",
			// The renderer's aliases are tsconfig paths, not node resolutions.
			alias: {
				"@renderer": "./src/renderer/src",
				"@shared": "./src/renderer/src/shared",
				"@features": "./src/renderer/src/features",
				"@assets": "./src/renderer/src/assets",
			},
			/*
			 * Plugins rather than `alias`: alias rewrites SUBPATHS too, and
			 * `@shared/api/local-operator/backend-error` (imported by a real
			 * neighbour in this graph) must keep resolving to the SDK. The
			 * filters are anchored so only the exact specifiers are stubbed.
			 */
			plugins: [
				{
					name: "update-credential-seam-stubs",
					setup(buildSeam) {
						buildSeam.onResolve(
							{ filter: /^@shared\/api\/local-operator$/ },
							() => ({ path: apiStub.pathname }),
						);
						buildSeam.onResolve(
							{ filter: /^@shared\/utils\/toast-manager$/ },
							() => ({ path: toastStub.pathname }),
						);
					},
				},
			],
			external: [
				"react",
				"react-dom",
				"react/jsx-runtime",
				"@tanstack/react-query",
			],
			packages: "external",
			loader: {
				".css": "empty",
				".png": "empty",
				".svg": "empty",
				".webp": "empty",
			},
			define: { "import.meta.env": "globalThis.__RIG_ENV__" },
			jsx: "automatic",
			write: false,
		});
		const seamPath = new URL(
			`./_update-credential-seam-${process.pid}.mjs`,
			import.meta.url,
		);
		await writeFileSeam(seamPath, seam.outputFiles[0].text);
		/*
		 * The unlink is a `finally`, not the statement after the import: a seam
		 * bundle that fails to LOAD (measured: the alias-vs-plugin cut of this
		 * test threw `ERR_MODULE_NOT_FOUND` here) used to leave the file in
		 * `scripts/`, where `check-scripts-lint` then found it. The temp file
		 * must not survive either outcome.
		 */
		let seamExports;
		try {
			seamExports = await import(seamPath.href);
		} finally {
			await unlinkSeam(seamPath).catch(() => {});
		}
		const {
			QueryClient: SeamClient,
			QueryClientProvider: SeamProvider,
			Probe,
			createElement: seamCreate,
		} = seamExports;
		globalThis.__TOAST_CALLS__.length = 0;
		globalThis.__SEAM_FAIL__ = false;
		let mutation = null;
		const client = new SeamClient({
			// Production retries mutations by default. A rejected key must leave
			// only one receipt and wait for the user to explicitly resubmit it.
			defaultOptions: { mutations: { gcTime: 0, retry: 1, retryDelay: 0 } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					seamCreate(
						SeamProvider,
						{ client },
						seamCreate(Probe, {
							onReady: (next) => {
								mutation = next;
							},
						}),
					),
				);
			});
			assert.ok(mutation, "the probe must hand back the mutation");
			// Direction one: a successful save with the switch OFF raises nothing.
			await act(async () => {
				await mutation.mutateAsync({
					key: "BRAVE_API_KEY",
					value: "seam-value",
				});
			});
			assert.deepEqual(
				globalThis.__TOAST_CALLS__,
				[],
				"a successful save must stay silent under successToasts: false",
			);
			// Direction two: a FAILED save still reaches the shared toast, which
			// is the report that outlives the step (U5).
			globalThis.__SEAM_FAIL__ = true;
			await act(async () => {
				await assert.rejects(
					() =>
						mutation.mutateAsync({
							key: "BRAVE_API_KEY",
							value: "seam-value-2",
						}),
					"a refused write must reject, so the row's retry stays in charge",
				);
			});
			assert.deepEqual(
				globalThis.__TOAST_CALLS__,
				[["error", "The key could not be saved."]],
				"a failed save reaches the shared toast without echoing the key",
			);
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	} finally {
		await unlinkSeam(toastStub).catch(() => {});
		await unlinkSeam(apiStub).catch(() => {});
	}
});

test("F4: blur + Continue awaits the same in-flight save and rethrows its failure", async () => {
	storedKeys = [];
	updates.length = 0;
	failUpdate = true;
	let releaseGate = null;
	pendingUpdateGate = new Promise((resolve) => {
		releaseGate = resolve;
	});
	let flushBeforeContinue = null;
	const mounted = await mount({
		onBeforeContinue: (run) => {
			flushBeforeContinue = run;
		},
	});
	try {
		await click(keysRadio());
		await type(inputFor("TAVILY_API_KEY"), "tvly-race-key");
		assert.equal(typeof flushBeforeContinue, "function");

		// Trigger onBlur (starts handleSave(false)), then immediately run beforeContinue
		// (handleSave(true)) while the save is still in flight.
		await blur(inputFor("TAVILY_API_KEY"));
		let continueSettled = false;
		let continueError = null;
		const continuePromise = flushBeforeContinue()
			.then(() => {
				continueSettled = true;
			})
			.catch((err) => {
				continueSettled = true;
				continueError = err;
			});

		await settle(25);
		assert.equal(
			continueSettled,
			false,
			"Continue must wait for the in-flight blur save rather than returning early",
		);

		// Release the failed save: Continue must reject instead of silently advancing.
		releaseGate();
		await act(async () => {
			await continuePromise;
		});
		assert.ok(
			continueError,
			"Continue must rethrow the failed in-flight blur save",
		);

		// Retry with a succeeding deferred save: Continue awaits and resolves cleanly.
		failUpdate = false;
		pendingUpdateGate = new Promise((resolve) => {
			releaseGate = resolve;
		});
		await blur(inputFor("TAVILY_API_KEY"));
		let retrySettled = false;
		const retryContinue = flushBeforeContinue().then(() => {
			retrySettled = true;
		});
		await settle(25);
		assert.equal(
			retrySettled,
			false,
			"Continue must wait for the succeeding in-flight save before advancing",
		);
		releaseGate();
		await act(async () => {
			await retryContinue;
		});
		assert.equal(retrySettled, true);
		assert.equal(
			updates.filter((u) => u.key === "TAVILY_API_KEY").length,
			1,
			"blur + Continue for the same value must issue a single write",
		);
	} finally {
		failUpdate = false;
		pendingUpdateGate = null;
		await mounted.teardown();
	}
});

test("F5: clicking Sign in with Radient after a failed attempt never locks aria-busy or Escape", async () => {
	storedKeys = [];
	updates.length = 0;
	const radientProvider = {
		id: "radient",
		name: "Radient",
		local: false,
		credential_optional: false,
		configured: false,
		has_credential: false,
		auth_methods: ["oauth"],
	};
	const mounted = await mount({
		radient: radientProvider,
		radientConnected: false,
	});
	try {
		const radientRow = document.querySelector(
			'[data-search-mode="onboarding-search-mode-radient"]',
		);
		const signInButton = radientRow?.querySelector("button");
		assert.ok(signInButton, "Radient sign-in trigger button must render");

		// Open well -> ProviderDetail autoStart fails against the stubbed 503 bridge
		// and settles with radientWaiting = false while keeping the well open.
		await click(signInButton);
		await until(
			() => Boolean(radientRow?.querySelector("[data-settings-escape-owner]")),
			"Radient well to open",
		);
		await until(
			() => signInButton.getAttribute("aria-busy") !== "true",
			"failed OAuth flow to settle and clear aria-busy",
		);

		// Clicking Sign in with Radient again after failure must toggle the well
		// closed cleanly rather than setting aria-busy="true" forever.
		await click(signInButton);
		assert.equal(
			signInButton.getAttribute("aria-busy"),
			null,
			"re-clicking after a failed OAuth attempt must not lock aria-busy",
		);
		assert.equal(
			radientRow?.querySelector("[data-settings-escape-owner]"),
			null,
			"re-clicking while settled must toggle the well closed",
		);

		// Re-open, wait for failure settle, and verify Escape closes the well cleanly.
		await click(signInButton);
		await until(
			() => Boolean(radientRow?.querySelector("[data-settings-escape-owner]")),
			"Radient well to reopen",
		);
		await until(
			() => signInButton.getAttribute("aria-busy") !== "true",
			"reopened failed flow to settle",
		);
		await act(async () => {
			document.dispatchEvent(
				new bootstrapDOM.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
				}),
			);
		});
		assert.equal(
			radientRow?.querySelector("[data-settings-escape-owner]"),
			null,
			"Escape must close the settled Radient well",
		);
	} finally {
		await mounted.teardown();
	}
});

// The desktop request boundary accepts service IDs, never a URL, raw secret
// or arbitrary credential name. Settings edits and resets have no retry token.
test("search requests are scoped and ordinary settings writes stay token-free", () => {
	const control = {
		action: "remove_key",
		provider: "keenable",
		confirmed: true,
	};
	const request = { op: "searchProviders.control", control };
	assert.deepEqual(desktopEndpoint(desktopRequestSchema.parse(request)), {
		method: "POST",
		path: "/v1/desktop/search-providers",
		body: control,
	});
	for (const invalid of [
		{ ...control, confirmed: false },
		{ ...control, provider: "openai" },
		{ ...control, key: "OTHER" },
		{ action: "login", provider: "tavily", url: "https://example.invalid" },
		{ action: "cancel", operation_id: "unknown" },
	])
		assert.equal(
			desktopRequestSchema.safeParse({ ...request, control: invalid }).success,
			false,
		);
	const key = "web_search.providers";
	for (const write of [
		{ op: "settings.edit", key, value: ["keenable"] },
		{ op: "settings.reset", key },
	]) {
		const endpoint = desktopEndpoint(desktopRequestSchema.parse(write));
		assert.equal(
			JSON.stringify(endpoint.body),
			write.value ? JSON.stringify({ value: write.value }) : undefined,
		);
		assert.equal(
			desktopRequestSchema.safeParse({
				...write,
				keenableConfirmation: "a".repeat(32),
			}).success,
			false,
		);
	}
});

const searchFixture = () => ({
	providers: searchRows().map(({ key, providerId }) => ({
		id: providerId,
		key_name: providerId === "serpapi" ? "SERPAPI_API_KEY" : key,
		key_stored: false,
		key_from_env: providerId === "brave",
		oauth_supported: ["tavily", "keenable"].includes(providerId),
		oauth_signed_in: providerId === "keenable",
	})),
	operations: [],
});
const settingsRow = (id) =>
	document.querySelector(`[data-search-row="search.${id}"]`);
const action = (id, label) =>
	[...settingsRow(id).querySelectorAll("button")].find(
		(b) => b.textContent === label && !b.disabled,
	);
const ready = (id, label) => until(() => action(id, label), `${id}: ${label}`);

test("Settings discovers every onboarding key, saves without revealing it, replaces, confirms removal and honors aliases", async () => {
	catalog = searchFixture();
	storedKeys = ["SERPAPI_API_KEY"];
	updates.length = controls.length = 0;
	const app = await mount({ active: true }, SearchProviders);
	try {
		await ready("serpapi", "Remove key");
		const list = app.container.querySelector(
			'ul[aria-label="Search providers"]',
		);
		assert.equal(list.children.length, searchRows().length);
		const marks = new Set();
		for (const { providerId, brand } of searchRows()) {
			const item = settingsRow(providerId);
			assert.equal(item.tagName, "LI");
			assert.equal(item.parentElement, list);
			const mark = item.querySelector('[aria-hidden="true"] img[alt=""]');
			assert.ok(mark?.getAttribute("src"), brand);
			marks.add(mark.src);
			assert.ok(
				item.querySelector("output")?.textContent.trim(),
				`${brand} has a visible method or status`,
			);
		}
		assert.equal(marks.size, searchRows().length);
		assert.deepEqual(
			buildRenderedEntries(app.container).map((e) => e.label),
			searchRows().map((c) => c.brand),
		);
		assert.ok(
			settingsRow("brave").textContent.includes("Key from environment"),
		);
		assert.equal(action("brave", "Sign in"), undefined);
		assert.equal(action("brave", "Remove key"), undefined);
		for (const [id, label, key] of [
			["serpapi", "Replace key", "SERPAPI_API_KEY"],
			["keenable", "Add key", "KEENABLE_API_KEY"],
			["keenable", "Replace key", "KEENABLE_API_KEY"],
		]) {
			await click(await ready(id, label));
			const field = settingsRow(id).querySelector("input");
			assert.equal(field.type, "password");
			assert.equal(field.value, "");
			assert.equal(document.activeElement, field);
			await type(field, "  secret-placeholder  ");
			await click(action(id, "Save"));
			await until(
				() => !settingsRow(id).querySelector("input"),
				"key editor closed",
			);
			assert.deepEqual(updates.at(-1), { key, value: "secret-placeholder" });
			assert(!app.container.innerHTML.includes("secret-placeholder"));
			await ready(id, "Replace key");
		}
		await click(action("keenable", "Remove key"));
		await click(action("keenable", "Cancel"));
		assert(storedKeys.includes("KEENABLE_API_KEY"));
		await click(action("keenable", "Remove key"));
		await click(action("keenable", "Remove"));
		await ready("keenable", "Add key");
		assert.deepEqual(storedKeys, ["SERPAPI_API_KEY"]);
		assert(
			controls.some(
				(c) =>
					c.action === "remove_key" && c.provider === "keenable" && c.confirmed,
			),
		);
	} finally {
		await app.teardown();
		catalog = null;
	}
});

const pressEscape = (field) =>
	act(async () => {
		field.dispatchEvent(
			new bootstrapDOM.window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});

test("a search key remains locked from the first submit through the catalog read", async () => {
	catalog = searchFixture();
	storedKeys = [];
	updates.length = 0;
	const read = Promise.withResolvers();
	const app = await mount({ active: true }, SearchProviders);
	try {
		await ready("tavily", "Sign in");
		await click(action("tavily", "Add key"));
		const field = settingsRow("tavily").querySelector("input");
		await type(field, "first-draft");
		controls.length = 0;
		pendingCatalogRequest = read.promise;
		await act(async () => {
			// Submit twice in the same turn, before React can disable Save.
			field.form.requestSubmit();
			field.form.requestSubmit();
		});
		await until(() => controls.includes("list"), "post-write catalog refresh");
		assert.equal(updates.length, 1);
		assert(field.readOnly);
		for (const label of ["Save", "Close", "Cancel"])
			assert.equal(action("tavily", label), undefined, label);
		await type(field, "later-draft");
		await pressEscape(field);
		assert.equal(settingsRow("tavily").querySelector("input"), field);
		assert.equal(field.value, "first-draft");
		await act(async () => field.form.requestSubmit());
		await act(async () => read.resolve());
		await ready("tavily", "Replace key");
		assert.equal(settingsRow("tavily").querySelector("input"), null);
		assert.deepEqual(updates, [
			{ key: "TAVILY_API_KEY", value: "first-draft" },
		]);
	} finally {
		read.resolve();
		pendingCatalogRequest = null;
		await app.teardown();
		catalog = null;
	}
});

const grant = (name, created_at, status, action = "login") => ({
	name,
	created_at,
	status,
	action,
	id: created_at.toString(16).padStart(32, "0"),
	credential_removed: false,
});

test("a POST settles its own stale grant but does not outrank newer history", async () => {
	catalog = searchFixture();
	const running = grant("tavily", 1, "running");
	catalog.operations = [running];
	catalog.operation = { ...running, status: "cancelled" };
	const request = { action: "status", operation_id: running.id };
	try {
		const settled = await readSearchCatalog(request);
		assert.deepEqual(
			settled.operations.map((op) => op.status),
			["cancelled"],
		);
		catalog.operations.push(grant("tavily", 2, "failed"));
		const newer = await readSearchCatalog(request);
		assert.deepEqual(
			newer.operations.map((op) => op.status),
			["failed"],
		);
	} finally {
		catalog = null;
	}
});

test("a refresh and remount show each account's newest outcome, not its first failure or cancellation", async () => {
	catalog = searchFixture();
	storedKeys = ["SERPAPI_API_KEY"];
	catalog.providers.find((row) => row.id === "exa").oauth_supported = true;
	catalog.operations = [
		grant("tavily", 1, "cancelled"),
		grant("tavily", 2, "failed"),
		grant("keenable", 3, "complete"),
		grant("keenable", 4, "failed", "logout"),
		grant("exa", 5, "failed"),
		grant("exa", 6, "complete"),
		grant("exa", 7, "complete", "logout"),
	];
	const alert = (id) => settingsRow(id).querySelector('[role="alert"]');
	const check = () => {
		assert.equal(alert("tavily")?.textContent, "Couldn’t sign in. Try again.");
		assert.equal(alert("keenable")?.textContent, "Sign-out did not complete.");
		assert.equal(alert("exa"), null);
	};
	let app = await mount({ active: true }, SearchProviders);
	try {
		await ready("tavily", "Sign in");
		check();
		// A write in another row replaces the catalog, not the outcome here.
		catalog.operations.reverse();
		await click(action("serpapi", "Remove key"));
		await click(action("serpapi", "Remove"));
		await ready("serpapi", "Add key");
		check();
		await app.teardown();
		catalog.operations.reverse();
		app = await mount({ active: true }, SearchProviders);
		await ready("keenable", "Sign out");
		check();
	} finally {
		await app.teardown();
		catalog = null;
	}
});

test("grant focus stays in the initiating row; other grants wait but independent keys remain editable", async () => {
	catalog = searchFixture();
	catalog.providers.find((row) => row.id === "exa").oauth_supported = true;
	controls.length = 0;
	storedKeys = [];
	const app = await mount({ active: true }, SearchProviders);
	try {
		const start = await ready("tavily", "Sign in");
		await click(action("brave", "Add key"));
		const field = settingsRow("brave").querySelector("input");
		await type(field, "keep-draft");
		start.focus();
		await click(start);
		const cancel = await ready("tavily", "Cancel");
		assert.equal(document.activeElement, cancel);
		assert(!action("exa", "Sign in"));
		assert(!action("keenable", "Sign out"));
		assert(action("exa", "Add key"));
		assert(action("brave", "Save"));
		assert(!field.readOnly);
		await click(cancel);
		const retry = await ready("tavily", "Sign in");
		assert.equal(document.activeElement, retry);
		assert.equal(field.value, "keep-draft");
		assert.equal(controls.filter((c) => c.action === "login").length, 1);
		const signOut = await ready("keenable", "Sign out");
		for (const dismiss of [pressEscape, click]) {
			signOut.focus();
			await click(signOut);
			const keep = action("keenable", "Cancel");
			assert.equal(document.activeElement, keep);
			await dismiss(keep);
			assert.equal(document.activeElement, signOut);
		}
		// A confirmation already open when the grant starts cannot bypass the
		// lock, and moving to a link during the POST must win over restoration.
		await click(signOut);
		const post = Promise.withResolvers();
		pendingCatalogRequest = post.promise;
		retry.focus();
		await click(retry);
		const link = field.form.querySelector("a");
		link.focus();
		pendingCatalogRequest = null;
		await act(async () => post.resolve());
		await ready("tavily", "Cancel");
		assert.equal(document.activeElement, link);
		const logout = settingsRow("keenable").querySelector("form");
		assert(logout.querySelector('button[type="submit"]').disabled);
		await act(async () => logout.requestSubmit());
		assert(!controls.some((c) => c.action === "logout"));
	} finally {
		pendingCatalogRequest = null;
		await app.teardown();
		catalog = null;
	}
});

test("capability-driven search sign-in resumes without another login and permits cancel and confirmed sign-out", async () => {
	catalog = searchFixture();
	controls.length = 0;
	storedKeys = [];
	let app = await mount({ active: true }, SearchProviders);
	try {
		await click(await ready("tavily", "Sign in"));
		await ready("tavily", "Cancel");
		assert.equal(
			settingsRow("tavily").querySelector("a").href,
			"https://example.invalid/login",
		);
		await app.teardown();
		catalog.operations[0].authorization_url = "javascript:void(0)";
		app = await mount({ active: true }, SearchProviders);
		await ready("tavily", "Cancel");
		assert.equal(settingsRow("tavily").querySelector("a"), null);
		await click(action("tavily", "Cancel"));
		await ready("tavily", "Sign in");
		assert.equal(controls.filter((c) => c.action === "login").length, 1);
		assert(
			controls.some(
				(c) => c.action === "cancel" && c.operation_id === "a".repeat(32),
			),
		);
		await click(action("keenable", "Sign out"));
		assert.ok(
			settingsRow("keenable").textContent.includes("Other integrations"),
		);
		await click(settingsRow("keenable").querySelector('button[type="submit"]'));
		await ready("keenable", "Sign in");
		assert(controls.some((c) => c.action === "logout" && c.confirmed));
	} finally {
		await app.teardown();
		catalog = null;
	}
});

test("old core keeps ordinary search key entry, no unsupported sign-in or deletion", async () => {
	storedKeys = ["KEENABLE_API_KEY"];
	controls.length = 0;
	const app = await mount({ active: true }, SearchProviders);
	try {
		await ready("keenable", "Replace key");
		await ready("tavily", "Add key");
		assert(!action("keenable", "Remove key"));
		assert(!action("tavily", "Sign in"));
		assert.deepEqual(controls, []);
	} finally {
		await app.teardown();
	}
});

test("search service failures do not expose diagnostics or retire independent API key controls", async () => {
	catalog = searchFixture();
	storedKeys = [];
	failCatalog = true;
	failUpdate = true;
	const app = await mount({ active: true }, SearchProviders);
	try {
		await until(
			() => app.container.querySelector('[role="alert"]'),
			"sign-in load failure",
		);
		await click(await ready("tavily", "Add key"));
		const field = settingsRow("tavily").querySelector("input");
		await type(field, "secret-placeholder");
		await click(action("tavily", "Save"));
		await until(
			() => settingsRow("tavily").querySelector('[role="alert"]'),
			"save failure",
		);
		assert(!app.container.textContent.includes("private diagnostic"));
		assert(!app.container.textContent.includes(field.value));
		assert.equal(field.value, "secret-placeholder");
		await click(action("tavily", "Cancel"));
		assert.equal(settingsRow("tavily").querySelector("input"), null);
		failCatalog = false;
		await click(app.container.querySelector('[role="alert"] button'));
		await ready("tavily", "Sign in");
	} finally {
		await app.teardown();
		catalog = null;
		failCatalog = failUpdate = false;
	}
});
