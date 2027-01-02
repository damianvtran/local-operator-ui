import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inspect } from "node:util";
import { build } from "esbuild";

/*
 * Import an in-memory esbuild bundle WITHOUT letting its `data:` URL reach a
 * diagnostic.
 *
 * Node names a `data:` module by its whole URL, so every stack frame inside the
 * bundle used to print the entire base64 module: one failing assertion here
 * emitted a single 11,920,277-byte line (88% of a 25.8 MiB CI shard log), which
 * is 11x the 1 MiB per-line ceiling `scripts/ci-log-guard.mjs` enforces and the
 * same class of line that stalled this shard at its job cap before. A constant
 * `//# sourceURL=` label changes frame DISPLAY only - executed code, error
 * types, function names and line:column positions are untouched - which is the
 * pattern onboarding-i18n-contract and console-host already use. Errors thrown
 * while the module initialises can still carry the native URL before the
 * directive applies, so those are rewritten to the label and rethrown as the
 * real error, never swallowed. The label must stay a short constant: anything
 * derived from the bundle text would reintroduce the payload.
 */
async function importBundle(result, label) {
	const source = `${result.outputFiles[0].text}\n//# sourceURL=${label}\n`;
	const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
	try {
		return await import(moduleUrl);
	} catch (error) {
		if (error instanceof Error) {
			error.message = error.message.replaceAll(moduleUrl, label);
			if (typeof error.stack === "string")
				error.stack = error.stack.replaceAll(moduleUrl, label);
		}
		throw error;
	}
}

// Bundle in memory so this regression guard uses the shipped TS paths without
// adding a second app build, dependency tree, or permanent generated fixture.
const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/main/desktop-transport"; export * from "./src/main/desktop-ipc"; export * from "./src/main/viewer-record"; export * from "./src/main/picker-directory"; export * from "./src/main/supplement-mounts"; export * from "./src/shared/supplement-frame-url"; export {desktopRequestByteBudget, desktopRequestDeadlineMs, desktopRequestDeadlineDetail, DESKTOP_DEADLINE_EXCEEDED_CODE, MAX_DESKTOP_REQUEST_BYTES, MAX_DESKTOP_ENVELOPE_BYTES, MAX_DESKTOP_ENVELOPE_OVERHEAD_BYTES, DESKTOP_REQUEST_TOO_LARGE_DETAIL, desktopEndpoint, desktopRequestSchema} from "./src/shared/desktop-contract"; export { desktopResult } from "./src/renderer/src/shared/api/local-operator/desktop-api"; export { refusalDetail, jobCancelNotFoundCopy } from "./src/renderer/src/features/chat/components/run-details/job-controls-model"; export { requestDesktopMediaOutcome } from "./src/main/desktop-media"; export { DESKTOP_REFUSAL_CODE } from "./src/shared/desktop-contract"; export { dropHeadlessOpenReceipt } from "./src/main/desktop-ipc";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	plugins: [
		{
			name: "electron-fixture",
			setup(builder) {
				builder.onResolve({ filter: /^electron$/ }, () => ({
					path: "electron",
					namespace: "fixture",
				}));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
					contents: `
			export const ipcMain = { handle: (name, handler) => globalThis.__desktopHandlers.set(name, handler) };
			export const shell = { openExternal: async (url) => { globalThis.__desktopOpens.push(url); } };
		`,
					loader: "js",
				}));
			},
		},
	],
});
const {
	ViewerRecordPublisher,
	requestDesktop,
	requestDesktopOutcome,
	desktopAnswerProvesPairing,
	trustedDesktopFrame,
	registerDesktopIPC,
	isAdmittedSender,
	SupplementFrameMounts,
	supplementMountUrl,
	guardForegroundReceipts,
	dropHeadlessOpenReceipt,
	desktopEndpoint,
	rememberPickedDirectory,
	withRememberedDirectory,
	requestDesktopMediaOutcome,
	DESKTOP_REFUSAL_CODE,
	desktopRequestByteBudget,
	desktopRequestDeadlineMs,
	desktopRequestDeadlineDetail,
	DESKTOP_DEADLINE_EXCEEDED_CODE,
	MAX_DESKTOP_REQUEST_BYTES,
	MAX_DESKTOP_ENVELOPE_BYTES,
	MAX_DESKTOP_ENVELOPE_OVERHEAD_BYTES,
	DESKTOP_REQUEST_TOO_LARGE_DETAIL,
	desktopResult,
	refusalDetail,
	jobCancelNotFoundCopy,
	// Aliased: the session-variables bundle binds the plain names too. Both
	// bundles now resolve before the first registration, so this alias keeps two
	// namespaces from colliding rather than dodging a TDZ window.
	desktopEndpoint: jobsCancelEndpoint,
	desktopRequestSchema: jobsCancelSchema,
} = await importBundle(bundle, "desktop-contract.test.bundle.mjs");

/*
 * Built and imported HERE, above the first `test(` registration, rather than
 * beside the tests that read it.
 *
 * `node:test` starts a top-level batch as soon as this module yields, so a
 * module-level `await` sitting after a `test(` call lets the root `after` hook
 * close the shared server while the file is still registering tests. Every
 * registration made after that await then reaches a closed port, and the
 * transport reports the ECONNREFUSED as a 503 - measured as 4/11 failures here
 * at 4e2e51da78 against 0/6 at its parent. Hoisting the build takes the await
 * out of the middle of registration; the tests that read these bindings are
 * unchanged and still sit where they belong.
 */
const rendererBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/shared/api/local-operator/session-variables-api"; export { desktopRequestSchema, desktopEndpoint, isWritableVariableKey } from "./src/shared/desktop-contract"; export { desktopFeatureEnabled } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	/*
	 * `desktop-hooks` now reaches the composer's optional-client seam, and the
	 * renderer's own `@shared` alias is what resolves it - the same aliasing
	 * every sibling harness carries, and the reason a bare resolveDir is not
	 * enough. Narrower than the wholesale alias on purpose: this bundle's other
	 * specifiers are relative and must keep resolving the way they do.
	 */
	alias: {
		"@shared/hooks/use-optional-query-client":
			"./src/renderer/src/shared/hooks/use-optional-query-client.ts",
	},
});
const {
	listSessionVariables,
	createSessionVariable,
	updateSessionVariable,
	deleteSessionVariable,
	isWritableVariableKey,
	desktopRequestSchema,
	desktopEndpoint: rendererDesktopEndpoint,
	// The capability gate the pins tests read: the SAME export the renderer bundle carries, so
	// the test asks the shipped predicate rather than a restatement of it.
	desktopFeatureEnabled,
} = await importBundle(
	rendererBundle,
	"desktop-contract.test.renderer-bundle.mjs",
);

let server;
let url;
const seen = [];
const token = "synthetic-main-process-token";
/** The jobs cancel's path, hoisted for `useTopLevelRegex`'s reason (its siblings hold their own the same way). */
const JOBS_CANCEL_PATH =
	/^\/v1\/desktop\/sessions\/([a-f0-9]{12})\/jobs\/([^/]+)\/cancel$/;
before(async () => {
	server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		seen.push({
			path: req.url,
			method: req.method,
			authorization: req.headers.authorization,
			body: Buffer.concat(chunks).toString(),
		});
		if (
			req.url?.startsWith("/v1/auth/accounts/") &&
			req.url.endsWith("/select")
		) {
			res.setHeader("Content-Type", "application/json");
			const selected = req.url === "/v1/auth/accounts/42/select";
			res.statusCode = selected ? 200 : 404;
			res.end(
				JSON.stringify(
					selected
						? { result: { id: 42, selected: true } }
						: { detail: { code: "account_not_found" } },
				),
			);
			return;
		}
		if (
			req.method === "DELETE" &&
			["/v1/auth/accounts/42", "/v1/auth/accounts/999"].includes(req.url)
		) {
			const found = req.url === "/v1/auth/accounts/42";
			res.writeHead(found ? 200 : 404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify(
					found
						? { result: { id: 42 } }
						: { detail: { code: "account_not_found" } },
				),
			);
			return;
		}
		if (req.url === "/v1/desktop/attention/seen") {
			// An older backend is still entitled to refuse the newly admitted ID.
			res.writeHead(422, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					detail: [
						{
							loc: ["body", "items", 1, "session_id"],
							msg: "String should match pattern '^[a-f0-9]{12}$'",
							input: "abcdef0123456789abcdef0123456789",
						},
					],
				}),
			);
			return;
		}
		if (req.url === "/v1/settings/redirect") {
			res.writeHead(302, { Location: `${url}/stolen` });
			res.end();
			return;
		}
		/*
		 * The backend's store-failure ladder, at the boundary this hop exists to
		 * cross.
		 *
		 * A CODED error body on a non-2xx status has to arrive intact, because the
		 * renderer classifies the send from `detail.code` and renders `detail.message`
		 * verbatim: a hop that parsed a body only for 2xx would turn an out-of-space
		 * 507 into "the backend could not complete this request", and the composer's
		 * retry hint would be the only advice on screen - which is the incident this
		 * ladder was split for.
		 *
		 * Keyed on the session id so no other case in this file changes shape, and it
		 * uses the statuses and codes the backend's error ladder raises
		 * (`store_busy` 503, `store_out_of_space` 507, `store_unavailable` 500).
		 */
		const storeFailure = {
			503503503503: [
				503,
				"store_busy",
				"Read state is busy right now. It will catch up on its own.",
			],
			507507507507: [
				507,
				"store_out_of_space",
				"There is not enough space on this disk to save your message. Free up space, then send it again.",
			],
			500500500500: [
				500,
				"store_unavailable",
				"This chat's stored state could not be read or written. Retrying will not help; check this machine's storage and its logs.",
			],
		}[req.url.match(/\/sessions\/([a-f0-9]{12})\/messages/)?.[1]];
		if (storeFailure) {
			const [status, code, message] = storeFailure;
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ detail: { code, message } }));
			return;
		}
		/*
		 * THE JOBS CANCEL, at the same boundary. These bodies are BYTE-FOR-BYTE
		 * what the landed core route (#2207, merged as 8f62ad4bacbf) sent this
		 * branch's own real-path run (`cancel-driver.py` + `cancel-client.mjs`,
		 * scratchpad; the client half used this repo's own `desktopEndpoint`
		 * and `desktopRequestSchema`), so the refusal assertions below are
		 * about the wire the app actually meets, not a shape invented here.
		 * Keyed on the job id so no other case changes shape.
		 */
		const cancelPath = req.url?.match(JOBS_CANCEL_PATH);
		if (cancelPath) {
			const sessionId = cancelPath[1];
			const jobId = cancelPath[2];
			if (jobId === "aaaaaaaaaaaa") {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						detail: {
							code: "jobs_not_found",
							message: "not cancelled — the provider no longer knows the job",
							session_id: sessionId,
						},
					}),
				);
				return;
			}
			if (jobId === "job-settled") {
				res.writeHead(409, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						detail: {
							code: "jobs_not_cancelled",
							message: "job job-settled was not cancelled (status: completed)",
							session_id: sessionId,
						},
					}),
				);
				return;
			}
			if (jobId === "job-bare") {
				// A 404 whose JSON carries no `detail`: the placeholder class the
				// frozen-sentence substitution exists for. (An UNPARSEABLE body
				// would instead become main's own transport-failure sentence,
				// which is a different, correct arm — not this one.)
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end("{}");
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					status: 200,
					message: "Desktop session result.",
					result: { job_id: jobId, cancelled: true },
				}),
			);
			return;
		}
		res.setHeader("Content-Type", "application/json");
		res.end(
			JSON.stringify({
				result:
					req.url === "/v1/capabilities"
						? {
								desktop_available: true,
								team_setup_revision: "synthetic-revision",
								features: { auth: 1, settings: 1 },
							}
						: { saved: true },
			}),
		);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
	await new Promise((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
});

test("bulk receipt validation reports the local or backend field without echoing inputs", async () => {
	const completionToken = "00000000-0000-4000-8000-000000000001";
	const sessionId = "abcdef0123456789abcdef0123456789";
	const request = {
		op: "attention.seen",
		items: [
			{ sessionId: "0123456789ab", completionToken },
			{ sessionId, completionToken },
		],
	};
	const priorWindow = globalThis.window;
	globalThis.window = {
		api: { desktop: { request: (input) => requestDesktop(input, url, token) } },
	};
	try {
		const priorRequests = seen.length;
		await assert.rejects(
			() =>
				desktopResult({
					...request,
					items: [
						request.items[0],
						{ sessionId: "../private-path", completionToken },
					],
				}),
			{
				status: 422,
				message:
					"body.items[1].sessionId: String should match pattern '^(?:[a-f0-9]{12}|[a-f0-9]{32})$'",
			},
		);
		const foreign = await requestDesktopOutcome(
			{
				...request,
				items: [{ ...request.items[0], privateField: "not-for-IPC" }],
			},
			url,
			token,
		);
		assert.deepEqual(foreign, {
			answered: false,
			response: {
				status: 422,
				body: {
					detail: [
						{
							loc: ["body", "items", 0],
							msg: "Extra fields are not permitted",
						},
					],
				},
			},
		});
		assert.equal(
			seen.length,
			priorRequests,
			"invalid local bodies must not go out over HTTP",
		);
		await assert.rejects(() => desktopResult(request), {
			status: 422,
			message:
				"body.items[1].session_id: String should match pattern '^[a-f0-9]{12}$'",
		});
		assert.equal(seen.length, priorRequests + 1);
		assert.equal(JSON.parse(seen.at(-1).body).items[1].session_id, sessionId);
	} finally {
		globalThis.window = priorWindow;
	}
});

test("real HTTP receives only allowlisted route and main-owned bearer", async () => {
	const response = await requestDesktop(
		{ op: "auth.key", provider: "openai", value: "synthetic-provider-key" },
		url,
		token,
	);
	assert.equal(response.status, 200);
	const last = seen.at(-1);
	assert.equal(last.path, "/v1/auth/providers/openai/key");
	assert.equal(last.method, "PUT");
	assert.equal(last.authorization, `Bearer ${token}`);
	assert.deepEqual(JSON.parse(last.body), { value: "synthetic-provider-key" });
	assert.ok(!JSON.stringify(response).includes(token));
});

test("plugin reads and stable-ID installs use the paired desktop API", async () => {
	const cwd = "/synthetic/team workspace";
	const list = { op: "plugins.list", cwd };
	assert.equal((await requestDesktop(list, url, token)).status, 200);
	assert.equal(seen.at(-1).method, "GET");
	assert.equal(
		seen.at(-1).path,
		`/v1/desktop/plugins?${new URLSearchParams({ cwd })}`,
	);
	assert.equal(seen.at(-1).body, "");
	assert.equal(seen.at(-1).authorization, `Bearer ${token}`);
	assert.equal(
		desktopEndpoint({ op: "plugins.list" }).path,
		"/v1/desktop/plugins",
	);

	const install = { op: "plugins.install", id: "linear" };
	assert.equal((await requestDesktop(install, url, token)).status, 200);
	assert.equal(seen.at(-1).method, "POST");
	assert.equal(seen.at(-1).path, "/v1/desktop/plugins/install");
	assert.deepEqual(JSON.parse(seen.at(-1).body), { id: "linear" });
	assert.deepEqual(desktopEndpoint({ ...install, cwd }).body, {
		id: "linear",
		cwd,
	});

	const before = seen.length;
	assert.equal((await requestDesktop(install, url, null)).status, 503);
	for (const invalid of [
		{ ...install, url: "https://fixture.invalid" },
		{ ...install, cwd: "relative" },
		{ ...install, id: "" },
	]) {
		assert.equal(desktopRequestSchema.safeParse(invalid).success, false);
	}
	assert.equal(seen.length, before);
});

test("Team setup revision reaches the renderer through paired capability negotiation only", async () => {
	const priorWindow = globalThis.window;
	try {
		for (const bearer of [token, null]) {
			globalThis.window = {
				api: {
					desktop: { request: (input) => requestDesktop(input, url, bearer) },
				},
			};
			const caps = await desktopResult({ op: "capabilities" });
			assert.equal(seen.at(-1).path, "/v1/capabilities");
			assert.equal(
				caps.team_setup_revision,
				bearer ? "synthetic-revision" : undefined,
			);
		}
	} finally {
		globalThis.window = priorWindow;
	}
});

test("unpaired desktop fails closed but public negotiation explains unavailable controls", async () => {
	assert.equal(
		(await requestDesktop({ op: "settings.list" }, url, null)).status,
		503,
	);
	const response = await requestDesktop({ op: "capabilities" }, url, null);
	assert.equal(response.body.result.desktop_available, false);
});

test("a store-failure envelope crosses this hop with its status, code and sentence intact", async () => {
	const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	/*
	 * The renderer reads the send's category off `detail.code` and shows
	 * `detail.message` as the sentence, so the three store arms of the backend's
	 * error ladder have to survive this hop whole - on 507 and 500 as much as on
	 * the 503 the composer used to see for all of them. Measured through real
	 * loopback HTTP, not a stubbed `fetch`: the assertion is about what MAIN hands
	 * the renderer after a non-2xx status.
	 */
	for (const [sessionId, status, code] of [
		["503503503503", 503, "store_busy"],
		["507507507507", 507, "store_out_of_space"],
		["500500500500", 500, "store_unavailable"],
	]) {
		const response = await requestDesktop(
			{
				op: "sessions.message",
				sessionId,
				requestId,
				text: "look at this screenshot",
			},
			url,
			token,
		);
		assert.equal(response.status, status);
		assert.equal(response.body.detail.code, code);
		// The sentence is the backend's own, untouched: it names the volume and the
		// remedy, which is a fact only the process that touched the store has.
		assert.match(response.body.detail.message, /\S/);
		assert.equal(
			response.body.detail.message.startsWith("The backend could not"),
			false,
			"a classified store failure must not arrive as the transport's generic sentence",
		);
	}
});

test("the jobs cancel op pins its route, and its refusals land on the frozen sentence", async () => {
	/*
	 * (a) THE MAPPING, pure: the schema admits the op and refuses a missing or
	 * extra field, and the endpoint builder emits the POST the landed core
	 * route (#2207, merge 8f62ad4bacbf) serves — both segments encoded. This
	 * is the client half of the chain; the server half is pinned by the
	 * branch's real-path run, whose captured bodies the arms below serve.
	 */
	const parsed = jobsCancelSchema.parse({
		op: "jobs.cancel",
		sessionId: "0123456789ab",
		jobId: "a/b c",
	});
	assert.deepEqual(jobsCancelEndpoint(parsed), {
		path: "/v1/desktop/sessions/0123456789ab/jobs/a%2Fb%20c/cancel",
		method: "POST",
	});
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "jobs.cancel",
			sessionId: "0123456789ab",
		}),
	);
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "jobs.cancel",
			sessionId: "0123456789ab",
			jobId: "job-live",
			extra: 1,
		}),
	);

	/*
	 * (b)/(c) THE PRESS AND THE REFUSALS, through the renderer's OWN chain:
	 * desktopResult -> desktopRequest -> window.api.desktop.request (main's
	 * IPC) -> the real transport -> real loopback HTTP. The window stub is
	 * the IPC seam, not a mock of the chain: it hands the request to the
	 * SAME `requestDesktop` the app's main process ships.
	 */
	const priorWindow = globalThis.window;
	globalThis.window = {
		api: {
			desktop: {
				request: async (request) => requestDesktop(request, url, token),
			},
		},
	};
	try {
		const receipt = await desktopResult({
			op: "jobs.cancel",
			sessionId: "0123456789ab",
			jobId: "job-live",
		});
		assert.deepEqual(receipt, { job_id: "job-live", cancelled: true });
		const press = seen.at(-1);
		assert.equal(
			press.path,
			"/v1/desktop/sessions/0123456789ab/jobs/job-live/cancel",
		);
		assert.equal(press.method, "POST");
		assert.equal(press.authorization, `Bearer ${token}`);
		assert.equal(
			press.body,
			"",
			"the press carries no body — main's own composition for this op",
		);

		const rejection = (jobId) =>
			desktopResult({
				op: "jobs.cancel",
				sessionId: "0123456789ab",
				jobId,
			}).then(
				() => assert.fail(`the ${jobId} refusal must reject`),
				(error) => error,
			);
		/*
		 * The unknown-job 404 carries the engine's own sentence — the same
		 * string as the frozen fallback constant, which is exactly the
		 * agreement the mapping exists to keep; the settled 409 renders the
		 * tool's sentence verbatim; a 404 with nothing readable in it falls to
		 * the frozen phrase rather than a generic error.
		 */
		const unknown = await rejection("aaaaaaaaaaaa");
		assert.equal(unknown.code, "jobs_not_found", "the machine code survives");
		assert.equal(refusalDetail(unknown), jobCancelNotFoundCopy());

		const settled = await rejection("job-settled");
		assert.equal(
			refusalDetail(settled),
			"job job-settled was not cancelled (status: completed)",
		);

		const bare = await rejection("job-bare");
		assert.equal(refusalDetail(bare), jobCancelNotFoundCopy());
	} finally {
		globalThis.window = priorWindow;
	}
});

test("arbitrary URL, injected headers, path traversal and wrong body types never reach HTTP", async () => {
	const count = seen.length;
	for (const request of [
		{ op: "fetch", url: "https://evil.example" },
		{ op: "auth.key", provider: "../config", value: "secret" },
		{
			op: "auth.key",
			provider: "openai",
			value: "secret",
			headers: { Authorization: "bad" },
		},
		{ op: "config.update", value: { arbitrary_secret: "not-allowed" } },
		{ op: "auth.input", id: "id", value: "secret" },
	]) {
		const response = await requestDesktop(request, url, token);
		assert.equal(response.status, 422);
		assert.ok(!JSON.stringify(response).includes("secret"));
	}
	assert.equal(seen.length, count);
});

test("canonical session operations preserve identity, arguments and main-owned authorization", async () => {
	const sessionId = "123456abcdef";
	const childId = "fedcba987654";
	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	for (const [operation, suffix, method, expected] of [
		[
			{ op: "sessions.create", requestId, cwd: "/tmp/example" },
			"",
			"POST",
			{ request_id: requestId, cwd: "/tmp/example" },
		],
		/*
		 * THE DEVICE A PANE PICKED REACHES THE WIRE, and this row is the only place that
		 * can say so: the header's control records the destination on the draft row,
		 * `admitChatDraft` passes it to `createSession`, and the REQUEST BODY is composed
		 * field by field HERE - where `peer` was accepted by the schema above and dropped
		 * from the body, so a create aimed at another machine posted `{request_id, cwd}`,
		 * was created on THIS one, and the chip then relabelled itself `On this device`
		 * (UX round 1, U1 - the operator's headline flow reporting success for the wrong
		 * machine). The row below pins the mapping; the row above pins the omission that
		 * keeps an ordinary create byte-for-byte what it was.
		 */
		[
			{ op: "sessions.create", requestId, cwd: "~", peer: "d_bbox1111" },
			"",
			"POST",
			{ request_id: requestId, cwd: "~", peer: "d_bbox1111" },
		],
		[{ op: "sessions.get", sessionId }, `/${sessionId}`, "GET", undefined],
		[
			{ op: "sessions.get", sessionId, inlineUi: true },
			`/${sessionId}?inline_ui=1&inline_ui_image_grid=1`,
			"GET",
			undefined,
		],
		/*
		 * THE OPEN-FRAME FLAG, AT THE ONE HOP THAT BUILDS THE QUERY (agent review
		 * round 1, F6). With `open_frame=1` the backend counts `limit` in PAINTABLE
		 * rows and strips the bytes no surface paints, so a page in that shape
		 * handed to a caller that did not negotiate it is a page that caller reads
		 * wrong. The row WITHOUT the flag is the byte-for-byte claim an old
		 * renderer keeps; the rows with it are the negotiation, and a literal
		 * `false` is not a negotiation.
		 */
		[
			{ op: "sessions.history", sessionId, limit: 100 },
			`/${sessionId}/history?limit=100`,
			"GET",
			undefined,
		],
		[
			{
				op: "sessions.history",
				sessionId,
				limit: 100,
				beforeId: "entry-1",
				openFrame: true,
				inlineUi: true,
			},
			`/${sessionId}/history?inline_ui=1&inline_ui_image_grid=1&limit=100&before_id=entry-1&open_frame=1&supplements=1&diff_bindings=1`,
			"GET",
			undefined,
		],
		[
			{ op: "sessions.history", sessionId, limit: 50, openFrame: false },
			`/${sessionId}/history?limit=50`,
			"GET",
			undefined,
		],
		[
			{
				op: "sessions.search",
				q: "retention sweep",
				limit: 25,
			},
			"/search?q=retention+sweep&limit=25",
			"GET",
			undefined,
		],
		[
			{
				op: "sessions.message",
				sessionId,
				requestId,
				text: "hello",
				mode: "steer",
			},
			`/${sessionId}/messages`,
			"POST",
			{ request_id: requestId, text: "hello", images: [], mode: "steer" },
		],
		[
			{
				op: "sessions.message",
				sessionId,
				requestId,
				text: "hello",
				inlineUi: true,
			},
			`/${sessionId}/messages`,
			"POST",
			{
				request_id: requestId,
				text: "hello",
				images: [],
				mode: "prompt",
				inline_ui: true,
			},
		],
		[
			{
				op: "sessions.command",
				sessionId,
				requestId,
				command: "goal",
				args: "Keep one identity",
			},
			`/${sessionId}/commands`,
			"POST",
			{
				request_id: requestId,
				command: "goal",
				args: "Keep one identity",
				images: [],
			},
		],
		[
			{
				op: "sessions.answer",
				sessionId,
				requestId: "gate-id",
				epoch: "owner-epoch",
				approved: false,
			},
			`/${sessionId}/answers`,
			"POST",
			{ request_id: "gate-id", epoch: "owner-epoch", approved: false },
		],
		/*
		 * The run panel's reader. It is the newest read on this surface and it
		 * had NO unit pin: `grep -rn 'subagents.transcript' scripts/` was empty,
		 * so the op's endpoint mapping and the two ids it validates rested on a
		 * story frame whose page came out of a fixture seam. The mapping is
		 * asserted here through the REAL transport (the request is issued and the
		 * path is read off the wire), and the query string is part of it: the
		 * cursor is `before_id` — an entry id, not an offset — and the row cap
		 * defaults to the parent's own 100.
		 */
		[
			{ op: "subagents.transcript", sessionId, childId },
			`/${sessionId}/children/${childId}/transcript?limit=100`,
			"GET",
			undefined,
		],
		[
			{
				op: "subagents.transcript",
				sessionId,
				childId,
				beforeId: "entry-abc",
				limit: 25,
			},
			`/${sessionId}/children/${childId}/transcript?limit=25&before_id=entry-abc`,
			"GET",
			undefined,
		],
		/*
		 * Full-diff pages (parent and contained child): the CALL id and the row
		 * window, nothing else — no digest ever reaches the wire.
		 */
		[
			{
				op: "sessions.diff",
				sessionId,
				callId: "toolu_01AbC",
				start: 0,
				limit: 200,
			},
			`/${sessionId}/tool-calls/toolu_01AbC/diff?start=0&offset=0&limit=200`,
			"GET",
			undefined,
		],
		[
			{
				op: "subagents.diff",
				sessionId,
				childId,
				callId: "call_9",
				start: 417,
				// A continuation cursor: the server-issued offset is echoed as-is.
				offset: 12_000,
				limit: 200,
			},
			`/${sessionId}/children/${childId}/tool-calls/call_9/diff?start=417&offset=12000&limit=200`,
			"GET",
			undefined,
		],
		// The launch-row point read (run-details R1): `entry_id`, one row.
		[
			{
				op: "subagents.transcript",
				sessionId,
				childId,
				entryId: "subagent-launch:job-1",
				limit: 1,
			},
			`/${sessionId}/children/${childId}/transcript?limit=1&entry_id=subagent-launch%3Ajob-1`,
			"GET",
			undefined,
		],
		[
			{
				op: "sessions.watch",
				sessionId,
				subscriptionId: "a".repeat(32),
				visible: false,
				canNotify: true,
			},
			`/${sessionId}/watch`,
			"POST",
			{ subscription_id: "a".repeat(32), visible: false, can_notify: true },
		],
		[
			{
				op: "sessions.seen",
				sessionId,
				completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			},
			`/${sessionId}/seen`,
			"POST",
			{ completion_token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
		],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, `/v1/desktop/sessions${suffix}`);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
		assert.deepEqual(
			actual.body ? JSON.parse(actual.body) : undefined,
			expected,
		);
	}
	const count = seen.length;
	for (const input of [
		{ op: "sessions.get", sessionId: "../config" },
		{
			op: "sessions.message",
			sessionId,
			requestId: "not-a-uuid",
			text: "hello",
		},
		{ op: "sessions.command", sessionId, requestId, command: "goal extra" },
		// A search carries a query and nothing else: no query at all is not a
		// search of everything, and a query longer than the backend's own bound is
		// refused here rather than by the backend's generic "invalid fields".
		{ op: "sessions.search" },
		// An EMPTY query is refused by name too. The backend answers one by listing
		// the whole store (the phone's web client asks for exactly that), but this
		// surface already holds that list — its box is a filter over the catalogue —
		// so an empty `q` would ask the server to send back everything the client
		// has (review round 1, R5).
		{ op: "sessions.search", q: "" },
		{ op: "sessions.search", q: "x".repeat(257) },
		{ op: "sessions.search", q: "ok", limit: 501 },
		{
			op: "sessions.search",
			q: "ok",
			sessionId,
		},
		// A receipt carries a completion token and nothing else: a timestamp or a
		// bodyless call is what let a background tab acknowledge an unseen result.
		{ op: "sessions.seen", sessionId },
		{ op: "sessions.seen", sessionId, completionToken: "now" },
		{
			op: "sessions.seen",
			sessionId: "../config",
			completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		},
		{
			op: "sessions.seen",
			sessionId,
			completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			seenAt: 123,
		},
		{
			op: "sessions.watch",
			sessionId,
			subscriptionId: "a".repeat(32),
			visible: "true",
			canNotify: true,
		},
		/*
		 * The reader's own containment, refused before any HTTP. Neither id is a
		 * path and neither may be shaped like one: the route resolves the child
		 * directory from the ids and the parent's roster, so a traversal that
		 * reached `endpoint()` would be renderer-controlled path text. The cursor
		 * is bounded like every other entry id (128 chars), and an unknown field
		 * is refused rather than ignored.
		 */
		{ op: "subagents.transcript", sessionId, childId: "../config" },
		{ op: "subagents.transcript", sessionId: "../config", childId },
		{ op: "subagents.transcript", sessionId, childId, limit: 501 },
		{ op: "subagents.transcript", sessionId, childId, limit: 0 },
		{
			op: "subagents.transcript",
			sessionId,
			childId,
			beforeId: "e".repeat(129),
		},
		{ op: "subagents.transcript", sessionId, childId, path: "/etc/passwd" },
		// Full-diff pages: no path-shaped call id, the 200-row cap, and no digest.
		{ op: "sessions.diff", sessionId, callId: "../x", start: 0, limit: 200 },
		{ op: "sessions.diff", sessionId, callId: "a/b", start: 0, limit: 200 },
		{ op: "sessions.diff", sessionId, callId: "c", start: 0, limit: 201 },
		{ op: "sessions.diff", sessionId, callId: "c", start: -1, limit: 1 },
		{ op: "sessions.diff", sessionId, callId: "c", start: 0.5, limit: 1 },
		{
			op: "sessions.diff",
			sessionId,
			callId: "c",
			start: 0,
			offset: -1,
			limit: 1,
		},
		{
			op: "sessions.diff",
			sessionId,
			callId: "c",
			start: 0,
			offset: 1.5,
			limit: 1,
		},
		{
			op: "sessions.diff",
			sessionId,
			callId: "c",
			start: 0,
			offset: "3",
			limit: 1,
		},
		{
			op: "sessions.diff",
			sessionId,
			callId: "c",
			start: 0,
			limit: 1,
			digest: "a".repeat(32),
		},
		{
			op: "sessions.get",
			sessionId,
			inlineUiProviderLogin: 1,
		},
		{
			op: "sessions.get",
			sessionId,
			journalOrder: true,
			orderOnly: 1,
		},
		{
			op: "sessions.history",
			sessionId,
			inlineUiProviderLogin: "true",
		},
		{
			op: "sessions.historySpan",
			sessionId,
			fromId: "entry-a",
			toId: "entry-b",
			inlineUiProviderLogin: "1",
		},
		{
			op: "subagents.diff",
			sessionId,
			childId: "../config",
			callId: "c",
			start: 0,
			limit: 1,
		},
	])
		assert.equal((await requestDesktop(input, url, token)).status, 422);
	assert.equal(seen.length, count);
});

test("Aida's control plane maps to its frozen route, and the action vocabulary is closed", async () => {
	/*
	 * The freeze this slice codes against (`design.md` § 4): ONE route pair, and
	 * the ACTION travels in the route's own body field (`{"op": ...}`) — the one
	 * place this envelope's `op` and the route's `op` are two different words.
	 * Read as one and every control would go out as `{"op": "aida.control"}`, a
	 * word the route does not serve, and the failure would look like a defect of
	 * the user's press. Asserted through the REAL transport, so the mapping, the
	 * method and the bearer are read off the wire rather than off the source.
	 */
	for (const action of ["open", "pause", "resume", "greet", "status"]) {
		const response = await requestDesktop(
			{ op: "aida.control", action },
			url,
			token,
		);
		assert.equal(response.status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, "/v1/desktop/aida");
		assert.equal(actual.method, "POST");
		assert.equal(actual.authorization, `Bearer ${token}`);
		assert.deepEqual(JSON.parse(actual.body), { op: action });
	}
	const read = await requestDesktop({ op: "aida.status" }, url, token);
	assert.equal(read.status, 200);
	const actual = seen.at(-1);
	assert.equal(actual.path, "/v1/desktop/aida");
	assert.equal(actual.method, "GET");
	/*
	 * And a word outside the vocabulary is refused HERE (422), before any socket
	 * opens: the route's `op` enum is closed, so a renderer typo must not travel
	 * as a request the backend answers with a refusal the user reads as their
	 * own mistake.
	 */
	const before = seen.length;
	for (const invalid of [
		{ op: "aida.control", action: "toggle" },
		{ op: "aida.control" },
		{ op: "aida.control", action: "open", sessionId: "123456abcdef" },
	]) {
		assert.equal((await requestDesktop(invalid, url, token)).status, 422);
	}
	assert.equal(
		seen.length,
		before,
		"a refused envelope never reaches the wire",
	);
});

test("gated legacy reads travel the authenticated contract, not a bare fetch", async () => {
	// These routes are gated in managed mode (agent inventory, cwd paths, job
	// history and conversation content are the same tenant's data as the
	// control plane), so the renderer's old bare `fetch` 401s against exactly
	// the backend this app starts. Each must reach its real path, carry the
	// main-owned bearer, and preserve the arguments the previous URL builder
	// put in the query string.
	const agentId = "fixture-agent";
	for (const [operation, path, method] of [
		[
			{ op: "legacy.agents.list", page: 2, perPage: 25 },
			"/v1/agents?page=2&per_page=25",
			"GET",
		],
		[
			{
				op: "legacy.agents.list",
				page: 1,
				perPage: 10,
				name: "qa",
				direction: "desc",
			},
			"/v1/agents?page=1&per_page=10&name=qa&direction=desc",
			"GET",
		],
		[{ op: "legacy.agent.get", agentId }, `/v1/agents/${agentId}`, "GET"],
		[
			{ op: "legacy.agent.history", agentId, page: 3, perPage: 50 },
			`/v1/agents/${agentId}/history?page=3&per_page=50`,
			"GET",
		],
		[{ op: "legacy.jobs.list" }, "/v1/jobs", "GET"],
		[
			{ op: "legacy.jobs.list", agentId, status: "running" },
			`/v1/jobs?agent_id=${agentId}&status=running`,
			"GET",
		],
		[{ op: "legacy.job.get", jobId: "job-1" }, "/v1/jobs/job-1", "GET"],
		[{ op: "legacy.models.providers" }, "/v1/models/providers", "GET"],
		// The provider/sort/direction the model list actually builds. Dropping
		// them would silently widen every filtered list to the whole catalogue.
		[
			{
				op: "legacy.models",
				provider: "openai",
				sort: "name",
				direction: "ascending",
			},
			"/v1/models?provider=openai&sort=name&direction=ascending",
			"GET",
		],
		[
			{ op: "auth.probe", provider: "ollama" },
			"/v1/auth/providers/ollama/probe",
			"POST",
		],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, path);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
	}

	// The vocabulary stays closed: no traversal, no invented sort key, no
	// renderer-supplied URL.
	const count = seen.length;
	for (const input of [
		{ op: "legacy.agent.get", agentId: "../config" },
		{ op: "legacy.job.get", jobId: "../../etc/passwd" },
		{ op: "legacy.models", sort: "; drop" },
		{ op: "legacy.models", direction: "sideways" },
		{ op: "legacy.agents.list", perPage: 10000 },
		{ op: "auth.probe", provider: "../config" },
	])
		assert.equal((await requestDesktop(input, url, token)).status, 422);
	assert.equal(seen.length, count);
});

test("the schedules surface travels the authenticated contract with its body intact", async () => {
	// Review round 3 reproduced an unauthenticated cross-origin POST that
	// persisted an ACTIVE schedule -- a prompt the user's own agent later runs.
	// The whole family is gated now, so every one of these must carry the
	// main-owned bearer, and the write bodies must arrive unmangled: a dropped
	// `is_active` or `interval` silently reschedules the user's automation.
	const agentId = "fixture-agent";
	const scheduleId = "fixture-schedule";
	const create = {
		prompt: "summarize my inbox",
		interval: 30,
		unit: "minutes",
		is_active: true,
		one_time: false,
	};
	for (const [operation, path, method, body] of [
		[
			{ op: "legacy.schedules.list", page: 2, perPage: 25 },
			"/v1/schedules?page=2&per_page=25",
			"GET",
		],
		[
			{ op: "legacy.agent.schedules.list", agentId, page: 1, perPage: 10 },
			`/v1/agents/${agentId}/schedules?page=1&per_page=10`,
			"GET",
		],
		[
			{ op: "legacy.agent.schedule.create", agentId, schedule: create },
			`/v1/agents/${agentId}/schedules`,
			"POST",
			create,
		],
		[
			{ op: "legacy.schedule.get", scheduleId },
			`/v1/schedules/${scheduleId}`,
			"GET",
		],
		[
			{
				op: "legacy.schedule.edit",
				scheduleId,
				schedule: { prompt: "changed", is_active: false },
			},
			`/v1/schedules/${scheduleId}`,
			"PATCH",
			{ prompt: "changed", is_active: false },
		],
		[
			{ op: "legacy.schedule.remove", scheduleId },
			`/v1/schedules/${scheduleId}`,
			"DELETE",
		],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, path);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
		if (body) assert.deepEqual(JSON.parse(actual.body), body);
	}

	// The vocabulary stays closed here too: no traversal through a schedule id,
	// no unit the backend enum does not have, no extra key smuggled into a body
	// the server would accept.
	const count = seen.length;
	for (const input of [
		{ op: "legacy.schedule.get", scheduleId: "../../v1/config" },
		{
			op: "legacy.agent.schedule.create",
			agentId: "../config",
			schedule: create,
		},
		{
			op: "legacy.agent.schedule.create",
			agentId,
			schedule: { ...create, unit: "fortnights" },
		},
		{
			op: "legacy.agent.schedule.create",
			agentId,
			schedule: { ...create, agent_id: "someone-else" },
		},
		{
			op: "legacy.agent.schedule.create",
			agentId,
			schedule: { prompt: "no interval" },
		},
		{ op: "legacy.schedules.list", perPage: 10000 },
	])
		assert.equal((await requestDesktop(input, url, token)).status, 422);
	assert.equal(seen.length, count);
});

test("every remaining gated legacy call travels the contract, not a bare fetch", async () => {
	// `apiConfig.baseUrl` points AT THE BACKEND, so these did not pass through
	// the main-process relay at all: in managed mode they went out with no
	// bearer and 401'd. QA clicked "New agent" in the live app and got 401
	// (review round 3, Q7). Each must now reach its real path and method with
	// the main-owned bearer, and the write bodies must arrive unmangled.
	const agentId = "fixture-agent";
	const agent = { name: "new agent", security_prompt: "be careful" };
	for (const [operation, path, method, body] of [
		[{ op: "legacy.agent.create", agent }, "/v1/agents", "POST", agent],
		[
			{ op: "legacy.agent.update", agentId, update: { name: "renamed" } },
			`/v1/agents/${agentId}`,
			"PATCH",
			{ name: "renamed" },
		],
		[{ op: "legacy.agent.delete", agentId }, `/v1/agents/${agentId}`, "DELETE"],
		[
			{ op: "legacy.agent.conversation.clear", agentId },
			`/v1/agents/${agentId}/conversation`,
			"DELETE",
		],
		[
			{ op: "legacy.agent.systemPrompt.get", agentId },
			`/v1/agents/${agentId}/system-prompt`,
			"GET",
		],
		[
			{
				op: "legacy.agent.systemPrompt.update",
				agentId,
				systemPrompt: "be terse",
			},
			`/v1/agents/${agentId}/system-prompt`,
			"PUT",
			{ system_prompt: "be terse" },
		],
		[
			{ op: "legacy.agent.download", agentId },
			`/v1/agents/${agentId}/download`,
			"GET",
		],
		[{ op: "legacy.job.cancel", jobId: "job-1" }, "/v1/jobs/job-1", "DELETE"],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, path);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
		if (body) assert.deepEqual(JSON.parse(actual.body), body);
	}

	/*
	 * The legacy agent-variable ops are GONE from the vocabulary, not merely
	 * unused. The code-memory panel was their only consumer, and a
	 * familiar-looking call is how the bug comes back: a session id sent to
	 * `/v1/agents/{id}/execution-variables` can only 404, because that route
	 * resolves agent-directory UUIDs. Refusing the op at the contract is what
	 * makes that mistake impossible rather than merely unlikely.
	 */
	const count = seen.length;
	for (const input of [
		{ op: "legacy.agent.variables.list", agentId },
		{ op: "legacy.agent.variables.get", agentId, key: "API_TOKEN" },
		{
			op: "legacy.agent.variables.delete",
			agentId,
			key: "../../../v1/credentials",
		},
		{ op: "legacy.agent.update", agentId: "../config", update: {} },
		{ op: "legacy.job.cancel", jobId: "../agents" },
		{ op: "legacy.agent.create", agent: {}, extra: "smuggled" },
	])
		assert.equal((await requestDesktop(input, url, token)).status, 422);
	assert.equal(seen.length, count);
});

test("Ultra account selection is a bodyless authenticated write and preserves 404", async () => {
	const choice = { op: "accounts.select", accountId: 42 };
	const answer = await requestDesktop(choice, url, token);
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.body.result, { id: 42, selected: true });
	assert.deepEqual(seen.at(-1), {
		path: "/v1/auth/accounts/42/select",
		method: "POST",
		authorization: `Bearer ${token}`,
		body: "",
	});
	const wrong = await requestDesktop({ ...choice, accountId: 999 }, url, token);
	assert.equal(wrong.status, 404);
	assert.equal(wrong.body.detail.code, "account_not_found");

	const before = seen.length;
	for (const accountId of [0, -1, 1.5, "42", Number.MAX_SAFE_INTEGER + 1]) {
		assert.equal(
			(await requestDesktop({ ...choice, accountId }, url, token)).status,
			422,
		);
	}
	assert.equal(
		(await requestDesktop({ ...choice, confirmed: true }, url, token)).status,
		422,
	);
	assert.equal((await requestDesktop(choice, url, null)).status, 503);
	assert.equal(
		seen.length,
		before,
		"unpaired and invalid operations never open a socket",
	);
});

test("confirmed Ultra account sign-out sends a bodyless authenticated DELETE for one row", async () => {
	const removal = { op: "accounts.remove", accountId: 42, confirmed: true };
	const answer = await requestDesktop(removal, url, token);
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.body.result, { id: 42 });
	assert.deepEqual(seen.at(-1), {
		path: "/v1/auth/accounts/42",
		method: "DELETE",
		authorization: `Bearer ${token}`,
		body: "",
	});
	const wrong = await requestDesktop(
		{ ...removal, accountId: 999 },
		url,
		token,
	);
	assert.equal(wrong.status, 404);
	assert.equal(wrong.body.detail.code, "account_not_found");
	const before = seen.length;
	assert.equal(
		(await requestDesktop({ ...removal, confirmed: false }, url, token)).status,
		422,
	);
	assert.equal(
		(await requestDesktop({ op: removal.op, accountId: 42 }, url, token))
			.status,
		422,
	);
	assert.equal((await requestDesktop(removal, url, null)).status, 503);
	assert.equal(seen.length, before, "unconfirmed removal never opens a socket");
});

test("control catalogues, lifecycle, MCP and Radient use closed main-owned transport", async () => {
	const sessionId = "123456abcdef";
	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	for (const [operation, path, method, body] of [
		[{ op: "legacy.models" }, "/v1/models", "GET"],
		[
			{ op: "legacy.agent.upload", agentId: "fixture-agent" },
			"/v1/agents/fixture-agent/upload",
			"POST",
		],
		[{ op: "commands.list" }, "/v1/desktop/commands", "GET"],
		[
			{ op: "commands.entities", sessionId, command: "team", name: "test" },
			`/v1/desktop/sessions/${sessionId}/command-entities?command=team&name=test`,
			"GET",
		],
		[
			{ op: "models.catalogue", live: true },
			"/v1/desktop/models?live=true",
			"GET",
		],
		/*
		 * THE SCOPED FORM OF THE SAME READ (agent review round 1, R1-4): the
		 * no-scope row above pins the old shape, and this one pins the parameter
		 * the access-aware picker asks for — appended only when asked, so an old
		 * backend sees byte-identical requests (`desktop-contract.ts`).
		 */
		[
			{ op: "models.catalogue", live: true, scope: "usable" },
			"/v1/desktop/models?live=true&scope=usable",
			"GET",
		],
		[
			{ op: "usage.get", provider: "openai", live: true },
			"/v1/desktop/usage?live=true&refresh=false&provider=openai",
			"GET",
		],
		/*
		 * The redeem route, and the row pins BOTH halves of the hop that a spend
		 * breaks on silently: the camelCase request fields the schema speaks and the
		 * snake_case body the route reads, plus the path and method (a POST sent to
		 * the GET path would answer with a report and never spend, which reads as a
		 * successful reset until the credits do not move).
		 */
		[
			{
				op: "usage.reset",
				provider: "openai",
				credentialRef: "cred:7",
				identity: "me@example.com",
				redeemRequestId: requestId,
			},
			"/v1/desktop/usage/reset",
			"POST",
			{
				provider: "openai",
				credential_ref: "cred:7",
				identity: "me@example.com",
				redeem_request_id: requestId,
			},
		],
		/*
		 * A ref-only body, because it is the shape the desktop panel actually sends:
		 * it has the ref a report carried and not necessarily the label. `identity`
		 * is then ABSENT from the body rather than sent as `null`, which the route's
		 * `min_length=1` would refuse.
		 */
		[
			{
				op: "usage.reset",
				provider: "openai",
				credentialRef: "org_01J8Z3K4",
				redeemRequestId: requestId,
			},
			"/v1/desktop/usage/reset",
			"POST",
			{
				provider: "openai",
				credential_ref: "org_01J8Z3K4",
				redeem_request_id: requestId,
			},
		],
		[
			{ op: "analytics.get", sessionId, days: 7 },
			`/v1/desktop/analytics?days=7&session_id=${sessionId}`,
			"GET",
		],
		[
			{ op: "analytics.models", days: 7, sessionId },
			`/v1/desktop/analytics/models?days=7&session_id=${sessionId}`,
			"GET",
		],
		// `/session`'s Model speed omits `days` so no 30-day cutoff hides older calls.
		[
			{ op: "analytics.models", sessionId },
			`/v1/desktop/analytics/models?session_id=${sessionId}`,
			"GET",
		],
		/*
		 * The two diagnostics reads, and the reason they are here rather than in a
		 * test of their own: the map is one switch, and an op that reaches the
		 * wrong PATH is the failure mode this table exists to catch — a panel
		 * asking `/v1/desktop/sessions/{id}/report` of a backend that serves it at
		 * another path shows a 404 as "unavailable", which reads as a broken
		 * backend rather than a wrong URL.
		 */
		[{ op: "info.get" }, "/v1/desktop/info", "GET"],
		[
			{ op: "sessions.report", sessionId, recentLimit: 25 },
			`/v1/desktop/sessions/${sessionId}/report?recent_limit=25`,
			"GET",
		],
		[
			{ op: "skills.list", sessionId, name: "fixture" },
			`/v1/desktop/skills?session_id=${sessionId}&name=fixture`,
			"GET",
		],
		/*
		 * The SESSIONLESS arm: `cwd` travels as the folder to discover from (the
		 * URLSearchParams encoding is the contract's, not a caller's), the literal
		 * `~` the staged draft default carries is accepted whole, and NEITHER
		 * parameter is the home-roots read — never a malformed request.
		 */
		[
			{ op: "skills.list", cwd: "/tmp/skill-folder", name: "fixture" },
			"/v1/desktop/skills?cwd=%2Ftmp%2Fskill-folder&name=fixture",
			"GET",
		],
		[{ op: "skills.list", cwd: "~" }, "/v1/desktop/skills?cwd=%7E", "GET"],
		[{ op: "skills.list" }, "/v1/desktop/skills", "GET"],
		[
			{ op: "sessions.failovers", sessionId },
			`/v1/desktop/sessions/${sessionId}/failovers`,
			"GET",
		],
		[
			{ op: "sessions.variables.list", sessionId },
			`/v1/desktop/sessions/${sessionId}/variables`,
			"GET",
		],
		[
			{
				op: "sessions.credential",
				sessionId,
				action: "store",
				key: "TEST_KEY",
				value: "fixture-secret",
			},
			`/v1/desktop/sessions/${sessionId}/credentials`,
			"POST",
		],
		[
			{ op: "sessions.side.list", sessionId },
			`/v1/desktop/sessions/${sessionId}/side-conversations`,
			"GET",
		],
		[
			{ op: "sessions.side.create", sessionId, requestId },
			`/v1/desktop/sessions/${sessionId}/side-conversations`,
			"POST",
		],
		[
			{ op: "sessions.side.promote", sessionId, requestId },
			`/v1/desktop/sessions/${sessionId}/side-conversations/promote`,
			"POST",
		],
		[
			{ op: "sessions.fork", sessionId, requestId, message: "Continue" },
			`/v1/desktop/sessions/${sessionId}/fork`,
			"POST",
		],
		[
			{ op: "sessions.stop", requestId, targets: [sessionId], confirmed: true },
			"/v1/desktop/stop",
			"POST",
		],
		[
			{ op: "sessions.aside", sessionId, requestId, text: "Question" },
			`/v1/desktop/sessions/${sessionId}/asides`,
			"POST",
		],
		[
			{
				op: "sessions.adopt",
				sessionId,
				requestId,
				asideId: requestId,
				confirmed: true,
			},
			`/v1/desktop/sessions/${sessionId}/asides/${requestId}/adopt`,
			"POST",
		],
		[
			{ op: "mcp.list", sessionId },
			`/v1/desktop/sessions/${sessionId}/mcp`,
			"GET",
		],
		[
			{
				op: "mcp.control",
				sessionId,
				control: {
					action: "add",
					name: "plugin:fixture",
					command: "fixture",
					args: ["two words"],
					env: { TOKEN: "${TOKEN}" },
				},
			},
			`/v1/desktop/sessions/${sessionId}/mcp`,
			"POST",
		],
		[
			{ op: "radient.request", control: { operation: "account" } },
			"/v1/desktop/radient",
			"POST",
		],
		...[
			{
				operation: "org_team_subscription.get",
				account_id: "account-fixture",
				tenant_id: "tenant-fixture",
			},
			{
				operation: "org_team_subscription.set",
				account_id: "account-fixture",
				tenant_id: "tenant-fixture",
				request_id: requestId,
				payload: { enabled: false },
			},
			{
				operation: "org_auto_sync.get",
				account_id: "account-fixture",
				tenant_id: "tenant-fixture",
			},
			{
				operation: "org_auto_sync.set",
				account_id: "account-fixture",
				tenant_id: "tenant-fixture",
				request_id: requestId,
				payload: {
					team: false,
					agent: true,
					skill: true,
					subscribe: true,
					expected: { team: true, agent: true, skill: true, subscribe: false },
				},
			},
		].map((control) => [
			{ op: "radient.request", control },
			"/v1/desktop/radient",
			"POST",
		]),
		[
			{ op: "accounts.remove", accountId: 1, confirmed: true },
			"/v1/auth/accounts/1",
			"DELETE",
		],
		/*
		 * The previews' sign op (file-serving RFC § 4, Phase A adoption): NOT
		 * under `/v1/desktop/` - the core's sign route accepts the desktop bearer
		 * or its own access token - and the body is the contract the renderer and
		 * the core share: the route word, the raw path, and the TTL under the
		 * core's own `ttl_s` spelling. The row's body also pins the CASING hop
		 * (`ttlS` -> `ttl_s`), which is the mapping a preview breaks on silently.
		 */
		[
			{
				op: "static.sign",
				route: "html",
				path: "/tmp/example/report.html",
				ttlS: 600,
			},
			"/v1/static/sign",
			"POST",
			{ route: "html", path: "/tmp/example/report.html", ttl_s: 600 },
		],
	]) {
		const response = await requestDesktop(operation, url, token);
		assert.equal(response.status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, path);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
		assert.ok(!actual.path.includes("fixture-secret"));
		assert.ok(!JSON.stringify(response).includes("fixture-secret"));
		if (body) assert.deepEqual(JSON.parse(actual.body), body);
		if (operation.control)
			assert.deepEqual(JSON.parse(actual.body), operation.control);
	}
	/*
	 * THE FORK BODY'S TWO FORMS, compared by BODY rather than by path alone.
	 *
	 * The route validates the pair TOGETHER - an entry id with `next_safe` is a
	 * 422, `at_entry` without one is a 422 - so WHICH KEYS this builder sends is
	 * the contract, not an implementation detail. The whole-conversation form must
	 * send no `entry_id` key at all (the exact bytes a client that has never heard
	 * of cuts sends, which is what keeps the old call byte-identical), and the cut
	 * must send both halves of the pair.
	 */
	for (const [operation, expected] of [
		[
			{ op: "sessions.fork", sessionId, requestId, message: "Continue" },
			{ request_id: requestId, message: "Continue" },
		],
		[
			{
				op: "sessions.fork",
				sessionId,
				requestId,
				boundary: "at_entry",
				entryId: "4f2c1a",
			},
			{
				request_id: requestId,
				boundary: "at_entry",
				entry_id: "4f2c1a",
			},
		],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		assert.deepEqual(
			JSON.parse(seen.at(-1).body),
			expected,
			`${operation.boundary ?? "next_safe"} sends exactly the keys the route pairs`,
		);
	}
	/*
	 * A boundary the route does not know is refused BEFORE the transport, by the
	 * schema's own enum: this is the one field a renderer could widen by typo, and
	 * a typo that reached the route would be a 422 the reader cannot act on.
	 */
	const beforeBoundaryRefusal = seen.length;
	await requestDesktopOutcome(
		{
			op: "sessions.fork",
			sessionId,
			requestId,
			boundary: "at_next_safe",
		},
		url,
		token,
	);
	assert.equal(
		seen.length,
		beforeBoundaryRefusal,
		"an unknown boundary never reaches the transport",
	);
	/*
	 * Code memory's write half, compared by BODY rather than by path alone:
	 * create carries the key, update deliberately does not (once the name
	 * exists it is immutable and travels in the path), and the body shape is the
	 * route's own `{key, value, type}` / `{value, type}`. The key below has a
	 * space in it on purpose - a Python name is not the only legal key
	 * (`globals()["outstanding total"] = 1` is memory like any other), so the
	 * path must percent-encode it rather than the renderer refusing to address
	 * a name the panel lists.
	 */
	const codeMemoryKey = "outstanding total";
	for (const [operation, path, method, body] of [
		[
			{
				op: "sessions.variables.create",
				sessionId,
				key: codeMemoryKey,
				value: "7",
				type: "int",
			},
			`/v1/desktop/sessions/${sessionId}/variables`,
			"POST",
			{ key: codeMemoryKey, value: "7", type: "int" },
		],
		[
			{
				op: "sessions.variables.update",
				sessionId,
				key: codeMemoryKey,
				value: "{'a': 1}",
				type: "dict",
			},
			`/v1/desktop/sessions/${sessionId}/variables/outstanding%20total`,
			"PATCH",
			{ value: "{'a': 1}", type: "dict" },
		],
		[
			{ op: "sessions.variables.delete", sessionId, key: codeMemoryKey },
			`/v1/desktop/sessions/${sessionId}/variables/outstanding%20total`,
			"DELETE",
		],
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 200);
		const actual = seen.at(-1);
		assert.equal(actual.path, path);
		assert.equal(actual.method, method);
		assert.equal(actual.authorization, `Bearer ${token}`);
		if (body) assert.deepEqual(JSON.parse(actual.body), body);
	}

	/*
	 * A key that could address another route, and a type outside the six-name
	 * table, are both refused BEFORE the transport: the key becomes a path
	 * segment, and the type selects the worker's coercion - neither is a value
	 * to guess at.
	 */
	const beforeRefusals = seen.length;
	for (const operation of [
		{ op: "sessions.variables.delete", sessionId, key: "../../v1/credentials" },
		{
			op: "sessions.variables.update",
			sessionId,
			key: "a/b",
			value: "1",
			type: "int",
		},
		{
			op: "sessions.variables.create",
			sessionId,
			key: "x",
			value: "1",
			type: "string",
		},
		{ op: "sessions.variables.list", sessionId: "not-a-session" },
	]) {
		assert.equal((await requestDesktop(operation, url, token)).status, 422);
	}
	assert.equal(seen.length, beforeRefusals);
	const count = seen.length;

	for (const operation of [
		{ op: "sessions.stop", requestId, targets: [sessionId], confirmed: false },
		{
			op: "mcp.control",
			sessionId,
			control: {
				action: "add",
				name: "test",
				command: "fixture",
				env: { TOKEN: "fixture-secret" },
			},
		},
		{
			op: "mcp.control",
			sessionId,
			control: { action: "fetch", url: "https://example.org" },
		},
		{ op: "radient.request", control: { operation: "tokens.get" } },
		{
			op: "radient.request",
			control: {
				operation: "account",
				headers: { Authorization: "fixture-secret" },
			},
		},
		{ op: "accounts.remove", accountId: 1, confirmed: false },
	]) {
		const response = await requestDesktop(operation, url, token);
		assert.equal(response.status, 422);
		assert.ok(!JSON.stringify(response).includes("fixture-secret"));
	}
	assert.equal(seen.length, count);
});

test("subscription operations require the displayed account, tenant and exact intent shape", async () => {
	const count = seen.length;
	const requestId = crypto.randomUUID();
	const get = {
		operation: "org_team_subscription.get",
		account_id: "account-fixture",
		tenant_id: "tenant-fixture",
	};
	const set = {
		operation: "org_team_subscription.set",
		account_id: "account-fixture",
		tenant_id: "tenant-fixture",
		request_id: requestId,
		payload: { enabled: true },
	};
	const readSync = { ...get, operation: "org_auto_sync.get" };
	const expected = { team: true, agent: true, skill: true, subscribe: false };
	const sync = {
		...set,
		operation: "org_auto_sync.set",
		payload: { ...expected, skill: false, expected },
	};
	for (const control of [
		{ ...readSync, account_id: undefined },
		{ ...readSync, tenant_id: undefined },
		{ ...readSync, payload: sync.payload },
		{ ...readSync, request_id: requestId },
		{ ...sync, account_id: undefined },
		{ ...sync, tenant_id: undefined },
		{ ...sync, request_id: undefined },
		{ ...sync, confirmed: true },
		{ ...sync, payload: set.payload },
		{ ...set, payload: sync.payload },
		{ ...sync, payload: { team: true, agent: true, skill: false } },
		{ ...sync, payload: expected },
		{ ...sync, payload: { ...sync.payload, subscribe: undefined } },
		{ ...sync, payload: { ...sync.payload, subscribe: "true" } },
		...[
			{ team: true, agent: true, skill: true },
			{ ...expected, team: null },
			{ ...expected, agent: 1 },
			{ ...expected, skill: "true" },
			{ ...expected, subscribe: 0 },
			{ ...expected, extra: false },
		].map((invalid) => ({
			...sync,
			payload: { ...sync.payload, expected: invalid },
		})),
		{ ...sync, payload: { ...sync.payload, team: 1 } },
		{ ...sync, payload: { ...sync.payload, skill: "false" } },
		{ ...sync, payload: { ...sync.payload, agent: null } },
		{ ...sync, payload: { ...sync.payload, extra: true } },
		{ ...get, account_id: undefined },
		{ ...get, account_id: 1 },
		{ ...get, tenant_id: undefined },
		{ ...get, request_id: requestId },
		{ ...get, payload: { enabled: true } },
		{ ...set, account_id: undefined },
		{ ...set, account_id: "account/other" },
		{ ...set, tenant_id: undefined },
		{ ...set, request_id: undefined },
		{ ...set, payload: {} },
		{ ...set, payload: { enabled: "false" } },
		{ ...set, payload: { enabled: false, confirm: true } },
		{ ...set, payload: { enabled: true, account_id: set.account_id } },
	]) {
		assert.equal(
			(await requestDesktop({ op: "radient.request", control }, url, token))
				.status,
			422,
		);
	}
	assert.equal(
		seen.length,
		count,
		"a malformed preference request is never sent",
	);
});

test("redirect cannot forward the main capability", async () => {
	const response = await requestDesktop(
		{ op: "settings.edit", key: "redirect", value: true },
		url,
		token,
	);
	assert.equal(response.status, 503);
	assert.ok(!seen.some((request) => request.path === "/stolen"));
});

test("sender URL allows only packaged file or exact dev origin", () => {
	assert.ok(
		trustedDesktopFrame(
			"file:///app/index.html#/settings",
			"file:///app/index.html",
		),
	);
	assert.ok(
		!trustedDesktopFrame("file:///app/other.html", "file:///app/index.html"),
	);
	assert.ok(
		!trustedDesktopFrame("https://evil.example", "http://localhost:5187"),
	);
	assert.ok(
		!trustedDesktopFrame("http://localhost:5188", "http://localhost:5187"),
	);
});

test("the local-file handlers' sender test admits only a window's main frame on its own document", () => {
	/*
	 * `read-file-bytes` and `probe-files` take AGENT-SUPPLIED paths now (message
	 * attachments), so their lock is the sender (agent review round 1, R3). This
	 * pins the rule they share with the desktop plane: sender AND main frame AND
	 * the window's own URL, each window on its own document only.
	 */
	const mainFrame = { url: "file:///app/index.html#/chat" };
	const mainContents = { mainFrame };
	const mainWindow = { webContents: mainContents, isDestroyed: () => false };
	const miniFrame = { url: "file:///app/mini.html" };
	const miniContents = { mainFrame: miniFrame };
	const miniWindow = { webContents: miniContents, isDestroyed: () => false };
	const admitted = [
		{ window: mainWindow, url: "file:///app/index.html" },
		{ window: miniWindow, url: "file:///app/mini.html" },
	];
	const event = (sender, senderFrame) => ({ sender, senderFrame });

	assert.ok(isAdmittedSender(event(mainContents, mainFrame), admitted));
	assert.ok(isAdmittedSender(event(miniContents, miniFrame), admitted));
	// A child frame of the main window: right sender, wrong frame.
	assert.ok(
		!isAdmittedSender(
			event(mainContents, { url: "file:///app/index.html" }),
			admitted,
		),
	);
	// The main window's contents navigated to a foreign page that kept the preload.
	const hijacked = { url: "https://evil.example/" };
	assert.ok(
		!isAdmittedSender(event({ mainFrame: hijacked }, hijacked), [
			{
				window: {
					webContents: { mainFrame: hijacked },
					isDestroyed: () => false,
				},
				url: "file:///app/index.html",
			},
		]),
	);
	// Each window is admitted only on its OWN document: the mini window showing
	// the main document's URL is not the mini window.
	const crossed = { url: "file:///app/index.html" };
	assert.ok(
		!isAdmittedSender(event({ mainFrame: crossed }, crossed), [
			{
				window: {
					webContents: { mainFrame: crossed },
					isDestroyed: () => false,
				},
				url: "file:///app/mini.html",
			},
		]),
	);
	// Another window's webContents, a destroyed window, and no window at all.
	assert.ok(!isAdmittedSender(event({ mainFrame: {} }, {}), admitted));
	assert.ok(
		!isAdmittedSender(event(mainContents, mainFrame), [
			{
				window: { ...mainWindow, isDestroyed: () => true },
				url: "file:///app/index.html",
			},
		]),
	);
	assert.ok(
		!isAdmittedSender(event(mainContents, mainFrame), [
			{ window: null, url: "file:///app/index.html" },
		]),
	);
});

test("a watch release withdraws the record's conversation, so a later click switches instead of raising", async () => {
	/*
	 * QA ROUND 2, Q1 — the entry point the renderer actually uses.
	 *
	 * The presence withdrawal (R2-4) and the routing record are two answers to two
	 * questions, and only the first was being cleared: a click after navigating away
	 * from A found the record still naming A, was answered with a raise, and because
	 * that branch reports success no later rung of the ladder was tried. So this
	 * drives the real handler with the real publisher and then reads the FILE the
	 * backend's `lop resume-click` reads, because the file is what the click routes on.
	 */
	globalThis.__desktopHandlers = new Map();
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const owner = { webContents: contents, isDestroyed: () => false };
	const released = [];
	const dir = mkdtempSync(join(tmpdir(), "viewer-release-"));
	const publisher = new ViewerRecordPublisher(dir, 4249);
	publisher.setControlPort(1);
	publisher.start();
	publisher.noteSession("conversation-a");
	assert.equal(
		JSON.parse(readFileSync(join(dir, "4249.json"), "utf8")).current_session,
		"conversation-a",
	);
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async () => ({ status: 200, body: { result: {} } }),
		undefined,
		undefined,
		{
			releaseWatch: (windowId, sessionId) =>
				released.push([windowId, sessionId]),
		},
		(sessionId) => {
			released.push(["record", sessionId]);
			publisher.releaseSession(sessionId);
		},
	);
	await globalThis.__desktopHandlers.get("desktop-watch-release")(
		{ sender: contents, senderFrame: frame },
		{ sessionId: "conversation-a" },
	);
	assert.deepEqual(
		released,
		[
			[contents.id, "conversation-a"],
			["record", "conversation-a"],
		],
		"the release withdraws the presence AND the routing record",
	);
	assert.equal(
		JSON.parse(readFileSync(join(dir, "4249.json"), "utf8")).current_session,
		"",
		"a click for that conversation must now be told to switch to it",
	);
	publisher.stop();
	rmSync(dir, { recursive: true, force: true });

	/*
	 * ...AND THE LIVE CALL SITE IS WIRED, which is the half a handler test cannot
	 * see: a handler that offers the hook is useless if `index.ts` never passes the
	 * record to it. Asserted on the call's own argument list, the way this suite's
	 * sibling guards assert the shapes they depend on.
	 */
	const index = readFileSync("src/main/index.ts", "utf8");
	const call = index.slice(index.indexOf("registerDesktopIPC("));
	assert.match(
		call.slice(0, call.indexOf(");")),
		/viewerRecord\?\.releaseSession\(sessionId\)/,
		"index.ts must hand the release handler the live viewer record, or the record keeps naming the conversation the pane left",
	);
});

test("IPC rejects other frames and opens only backend-returned authorization once", async () => {
	globalThis.__desktopHandlers = new Map();
	globalThis.__desktopOpens = [];
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const owner = { webContents: contents, isDestroyed: () => false };
	const calls = [];
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async (request) => {
			calls.push(request);
			return {
				status: 200,
				body: {
					result: { auth_url: "https://provider.example/authorize?state=test" },
				},
			};
		},
	);
	const invoke = globalThis.__desktopHandlers.get("desktop-request");
	assert.throws(() =>
		invoke({ sender: {}, senderFrame: frame }, { op: "settings.list" }),
	);
	assert.throws(() =>
		invoke(
			{ sender: contents, senderFrame: { url: frame.url } },
			{ op: "settings.list" },
		),
	);
	assert.equal(calls.length, 0);
	const event = { sender: contents, senderFrame: frame };
	await invoke(event, { op: "settings.list" });
	const open = globalThis.__desktopHandlers.get("desktop-open-authorization");
	await open(event, "operation-1");
	await open(event, "operation-1");
	assert.equal(globalThis.__desktopOpens.length, 1);
	assert.equal(calls.at(-1).op, "auth.status");
	await assert.rejects(() => open(event, "https://evil.example"));
	frame.url = "https://evil.example";
	assert.throws(() => invoke(event, { op: "settings.list" }));
});

test("a second admitted window passes the gate, and only on its own document", async () => {
	/*
	 * THE MINI VIEW'S HALF OF THE GATE (quick-send design §D.1/§E.1). The mini
	 * view is a second renderer document whose composer resolves the seat and
	 * sends through the desktop plane (`capabilities`, `aida.status`, the send
	 * via `admitChatDraft`), so `registerDesktopIPC` grew an `additionalWindows`
	 * list — each window with its OWN trusted document URL. Three arms in one
	 * test because they are three readings of one rule, and each alone would be
	 * satisfiable by a gate that admits too much:
	 *
	 *   - the second window, on its own URL, passes (without this the feature
	 *     fails closed at its first request — measured once, in the app log of
	 *     the `mini-view` scene's first run);
	 *   - the same window presenting the MAIN window's URL does not (a window
	 *     admitted on another document's URL is a window admitted on any);
	 *   - a window on no list does not, however plausible its URL.
	 */
	globalThis.__desktopHandlers = new Map();
	const mainFrame = { url: "file:///app/index.html" };
	const mainContents = { mainFrame };
	const mainWindow = { webContents: mainContents, isDestroyed: () => false };
	const miniFrame = { url: "file:///app/mini.html" };
	const miniContents = { mainFrame: miniFrame };
	const miniWindow = { webContents: miniContents, isDestroyed: () => false };
	const strangerFrame = { url: "file:///app/mini.html" };
	const strangerContents = { mainFrame: strangerFrame };
	const calls = [];
	registerDesktopIPC(
		() => mainWindow,
		"file:///app/index.html",
		async (request) => {
			calls.push(request);
			return { status: 200, body: { result: {} } };
		},
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		() => [{ window: miniWindow, url: "file:///app/mini.html" }],
	);
	const invoke = globalThis.__desktopHandlers.get("desktop-request");
	await invoke(
		{ sender: miniContents, senderFrame: miniFrame },
		{ op: "aida.status" },
	);
	assert.equal(
		calls.length,
		1,
		"the admitted second window reaches the transport",
	);
	assert.throws(
		() =>
			invoke(
				{ sender: miniContents, senderFrame: { url: mainFrame.url } },
				{ op: "aida.status" },
			),
		/This window cannot use desktop controls/,
		"the second window must be admitted on ITS document, not the main window's",
	);
	assert.throws(
		() =>
			invoke(
				{ sender: strangerContents, senderFrame: strangerFrame },
				{ op: "aida.status" },
			),
		/This window cannot use desktop controls/,
		"a window on no list is refused however its URL reads",
	);
	assert.equal(
		calls.length,
		1,
		"neither refusal reached the transport, so nothing was answered behind the gate",
	);

	// A real admitted mini window can send chat requests above, but never read
	// receipts, obtain offers, or change this purpose on behalf of Settings.
	for (const action of ["get", "offer", "accept", "withdraw"]) {
		const request = {
			op: `guard.workFalsePositive.${action}`,
			tenantId: "ten_acme",
			...(action === "accept"
				? {
						offerId: "a".repeat(32),
						disclosureDigest: `sha256:${"b".repeat(64)}`,
					}
				: {}),
		};
		const before = calls.length;
		for (const event of [
			{ sender: miniContents, senderFrame: miniFrame },
			{ sender: mainContents, senderFrame: { url: mainFrame.url } },
		]) {
			assert.throws(
				() => invoke(event, request),
				/This window cannot use desktop controls/,
			);
		}
		assert.equal(calls.length, before);
		await invoke({ sender: mainContents, senderFrame: mainFrame }, request);
		assert.deepEqual(calls.slice(before), [request]);
	}
});

test("chat dictation probes and uploads on the paired plane; prompts carry only receipt IDs", async () => {
	await requestDesktop({ op: "stt.paths" }, url, token);
	assert.equal(seen.at(-1).path, "/v1/stt/paths?composer=true");
	assert.equal(seen.at(-1).authorization, `Bearer ${token}`);
	const sessionId = "123456789abc";
	const take = {
		op: "stt.transcribe",
		fileName: "take.webm",
		mimeType: "audio/webm",
		fields: {
			composer: "true",
			session_id: sessionId,
			audio_duration_s: "1.125",
		},
	};
	const bytes = new Uint8Array([1, 2, 3]);
	const count = seen.length;
	const invalid = await requestDesktopMediaOutcome(
		{ ...take, fields: { ...take.fields, amount_micro: "1" } },
		bytes,
		url,
		token,
	);
	assert.equal(invalid.response.kind, "error");
	const blocked = await requestDesktopMediaOutcome(take, bytes, url, null);
	assert.equal(blocked.response.kind, "error");
	assert.equal(seen.length, count);
	const { response } = await requestDesktopMediaOutcome(
		take,
		bytes,
		url,
		token,
	);
	assert.equal(response.status, 200);
	const wire = seen.at(-1);
	assert.equal(wire.path, "/v1/stt/transcriptions");
	assert.equal(wire.authorization, `Bearer ${token}`);
	assert.equal(wire.method, "POST");
	for (const [name, value] of Object.entries(take.fields))
		assert.ok(wire.body.includes(`name="${name}"\r\n\r\n${value}\r\n`));
	assert.match(wire.body, /filename="take.webm"/);
	const prompt = {
		op: "sessions.message",
		sessionId,
		text: "hello",
		requestId: crypto.randomUUID(),
	};
	const ids = [crypto.randomUUID().replaceAll("-", "")];
	for (const sttReceiptIds of [undefined, [], ids]) {
		const parsed = desktopRequestSchema.parse({ ...prompt, sttReceiptIds });
		const { body } = desktopEndpoint(parsed);
		if (sttReceiptIds?.length) assert.deepEqual(body.stt_receipt_ids, ids);
		else assert.ok(!("stt_receipt_ids" in body));
	}
	assert.equal(
		desktopRequestSchema.safeParse({
			...prompt,
			sttReceiptIds: [{ amount_micro: 1 }],
		}).success,
		false,
	);
});

test("the media relay hands on ArrayBuffer-backed bytes and refuses anything else", async () => {
	// `Blob`, which the relay builds a multipart body from, accepts only views
	// over a plain ArrayBuffer, and the DOM typings cannot tell a SharedArrayBuffer
	// view from an ArrayBuffer-backed one at the call site -- which is why the
	// narrowing lives at this boundary. Each case below is a branch of it.
	globalThis.__desktopHandlers = new Map();
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const owner = { webContents: contents, isDestroyed: () => false };
	const seen = [];
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async () => ({ status: 200, body: { result: {} } }),
		undefined,
		async (_input, bytes) => {
			seen.push(bytes);
			return { status: 200, kind: "json", body: { result: {} } };
		},
	);
	const invoke = globalThis.__desktopHandlers.get("desktop-media");
	const event = { sender: contents, senderFrame: frame };
	const input = { op: "speech.create" };

	// A whole ArrayBuffer is adopted as a view over it.
	const buffer = new ArrayBuffer(4);
	new Uint8Array(buffer).set([1, 2, 3, 4]);
	await invoke(event, input, buffer);
	assert.deepEqual([...seen.at(-1)], [1, 2, 3, 4]);

	// A view keeps its own offset and length: the relay forwards the bytes the
	// caller chose, not the whole backing buffer.
	const backing = new Uint8Array([9, 8, 7, 6, 5]);
	await invoke(event, input, backing.subarray(1, 4));
	assert.deepEqual([...seen.at(-1)], [8, 7, 6]);
	assert.ok(seen.at(-1).buffer instanceof ArrayBuffer);

	// A SharedArrayBuffer view is not a valid Blob part. It is refused as absent
	// bytes rather than copied into an ArrayBuffer-backed view that would claim
	// to be exactly what the caller sent.
	await invoke(event, input, new Uint8Array(new SharedArrayBuffer(4)));
	assert.equal(seen.at(-1), null);

	// Everything that is not binary at all is absent bytes too.
	for (const notBytes of [null, undefined, "bytes", { 0: 1 }, 42]) {
		await invoke(event, input, notBytes);
		assert.equal(seen.at(-1), null, JSON.stringify(notBytes));
	}
});

test("the supplement arm channel is sender-gated, URL-gated, and absent when unconfigured", async () => {
	/*
	 * The mount permit's renderer half (turn-supplements memo §4.1; round-1 R1
	 * asked for this exact contract case): the arm channel obeys the same
	 * sender gate as every other channel here, it answers `{ ok: false }` for
	 * a URL that is not armarble WITHOUT arming anything, and a host with no
	 * permit table mounts no channel at all — the shape every node suite and
	 * any older host passes.
	 */
	globalThis.__desktopHandlers = new Map();
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const owner = { webContents: contents, isDestroyed: () => false };
	const mounts = new SupplementFrameMounts();
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async () => ({ status: 200, body: { result: {} } }),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		mounts,
	);
	const invoke = globalThis.__desktopHandlers.get(
		"desktop-supplement-frame-arm",
	);
	assert.ok(invoke, "a configured host must register the arm channel");
	const url = supplementMountUrl("5ea1face0001", "a".repeat(32));
	assert.deepEqual(
		await invoke({ sender: contents, senderFrame: frame }, url),
		{ ok: true },
	);
	assert.equal(mounts.armedCount, 1);
	// A live URL never arms: the permit table's own validation answers false.
	assert.deepEqual(
		await invoke(
			{ sender: contents, senderFrame: frame },
			"https://example.com/x",
		),
		{ ok: false },
	);
	assert.equal(
		mounts.armedCount,
		1,
		"a refused URL must not stand as a permit",
	);
	// The sender gate: another frame of the same window is not the app. The
	// handler's gate throws SYNCHRONOUSLY (the shape every other channel here
	// has), so the assertion is `throws` over a thunk, not `rejects`.
	assert.throws(
		() =>
			invoke(
				{ sender: contents, senderFrame: { url: "file:///app/other.html" } },
				url,
			),
		/desktop controls/,
	);
	// A host WITHOUT the permit table registers no channel at all.
	globalThis.__desktopHandlers = new Map();
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async () => ({ status: 200, body: { result: {} } }),
	);
	assert.equal(
		globalThis.__desktopHandlers.has("desktop-supplement-frame-arm"),
		false,
	);
});

test("a picker reopens where the last one of its kind landed", () => {
	// Electron 43 stopped the OS remembering the last-used directory and made
	// Downloads the default, so main remembers it instead. `kind` is per picker
	// so the working-directory picker and the file picker do not share a
	// directory; a caller's own `defaultPath` is never overwritten; and a
	// remembered directory that is gone falls back rather than handing the OS a
	// path it will silently ignore. Real directories on disk, because the module
	// checks that the remembered path still exists.
	const scratch = mkdtempSync(join(tmpdir(), "picker-test-"));
	const picked = join(scratch, "project");
	mkdirSync(picked, { recursive: true });
	const file = join(picked, "notes.txt");
	writeFileSync(file, "x");
	const fallback = "/fallback";

	// Nothing remembered yet: the FALLBACK, not undefined. An undefined
	// defaultPath is exactly what Electron 43 turns into Downloads, which is the
	// behaviour this module exists to avoid.
	assert.equal(
		withRememberedDirectory("picker-test-directory", {}, fallback).defaultPath,
		fallback,
		"the first use of a picker must not land on Downloads",
	);

	// A directory pick remembers the path itself; a file pick remembers its parent.
	rememberPickedDirectory("picker-test-directory", [picked], true);
	assert.equal(
		withRememberedDirectory("picker-test-directory", {}, fallback).defaultPath,
		picked,
	);
	rememberPickedDirectory("picker-test-file", [file]);
	assert.equal(
		withRememberedDirectory("picker-test-file", {}, fallback).defaultPath,
		picked,
	);
	assert.equal(
		withRememberedDirectory("picker-test-other", {}, fallback).defaultPath,
		fallback,
		"one picker's directory must not leak into another's",
	);

	// An explicit defaultPath from the caller wins.
	assert.equal(
		withRememberedDirectory(
			"picker-test-file",
			{ defaultPath: "/elsewhere" },
			fallback,
		).defaultPath,
		"/elsewhere",
	);

	// A cancelled pick reports no paths and must not clear or corrupt the memory:
	// reopening in the directory the user was last in is the point.
	rememberPickedDirectory("picker-test-file", []);
	assert.equal(
		withRememberedDirectory("picker-test-file", {}, fallback).defaultPath,
		picked,
	);

	// A remembered directory that is gone (unmounted, renamed, deleted) falls
	// back, and is forgotten rather than offered again if the path reappears.
	const gone = join(scratch, "unmounted");
	mkdirSync(gone, { recursive: true });
	rememberPickedDirectory("picker-test-gone", [gone], true);
	assert.equal(
		withRememberedDirectory("picker-test-gone", {}, fallback).defaultPath,
		gone,
	);
	rmSync(gone, { recursive: true, force: true });
	assert.equal(
		withRememberedDirectory("picker-test-gone", {}, fallback).defaultPath,
		fallback,
		"a remembered directory that no longer exists must not be handed back",
	);
	mkdirSync(gone, { recursive: true });
	assert.equal(
		withRememberedDirectory("picker-test-gone", {}, fallback).defaultPath,
		fallback,
		"the stale entry is dropped, not merely skipped while it is missing",
	);

	// The options the caller passed are preserved, and the caller's object is not
	// mutated -- the renderer's own options object crosses the IPC boundary.
	const options = { properties: ["openFile"], title: "Select File" };
	const returned = withRememberedDirectory(
		"picker-test-file",
		options,
		fallback,
	);
	assert.deepEqual(returned.properties, ["openFile"]);
	assert.equal(returned.title, "Select File");
	assert.equal(options.defaultPath, undefined);

	rmSync(scratch, { recursive: true, force: true });
});

test("a read receipt is admitted only by an actually foreground native window", async () => {
	// Renderer visibility cannot prove native foreground: an occluded, hidden or
	// minimized window still reports `visibilityState === "visible"` and can
	// still hold document focus. Main owns the real BrowserWindow, so this is
	// the only place the claim can be checked -- and it is enforced on the
	// shared typed request door so no alternate caller can route around it.
	globalThis.__desktopHandlers = new Map();
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const state = {
		destroyed: false,
		visible: true,
		minimized: false,
		focused: true,
	};
	const owner = {
		webContents: contents,
		isDestroyed: () => state.destroyed,
		isVisible: () => state.visible,
		isMinimized: () => state.minimized,
		isFocused: () => state.focused,
	};
	const calls = [];
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async (request) => {
			calls.push(request);
			return { status: 200, body: { result: { unseen: false } } };
		},
	);
	const invoke = globalThis.__desktopHandlers.get("desktop-request");
	const event = { sender: contents, senderFrame: frame };
	const receipt = {
		op: "sessions.seen",
		sessionId: "123456abcdef",
		completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	};

	await invoke(event, receipt);
	assert.equal(calls.length, 1, "a focused, visible window may acknowledge");

	// Every individual negative must refuse on its own: a background window is
	// unfocused, an occluded/hidden one is not visible, and a minimized one can
	// report both while showing the user nothing.
	for (const background of [
		{ focused: false },
		{ visible: false },
		{ minimized: true },
	]) {
		Object.assign(state, { visible: true, minimized: false, focused: true });
		Object.assign(state, background);
		await assert.rejects(
			() => invoke(event, receipt),
			/foreground/,
			JSON.stringify(background),
		);
	}
	assert.equal(calls.length, 1, "no background state reached the backend");

	// The gate is specific to receipts. Ordinary control traffic from a
	// background window is legitimate and must not be broken by it.
	Object.assign(state, { visible: false, minimized: true, focused: false });
	await invoke(event, { op: "settings.list" });
	assert.equal(calls.at(-1).op, "settings.list");

	Object.assign(state, { visible: true, minimized: false, focused: true });
	await invoke(event, receipt);
	assert.equal(
		calls.length,
		3,
		"the receipt is admitted again once foreground",
	);
});

test("receipt revisions converge monotonically across reconnects and reordering", async () => {
	// Owner epochs restart; the receipt clock does not. Frames arrive reordered
	// after a reconnect, and a snapshot captured before an acknowledgement can
	// land after it -- so applying whatever arrived last would resurrect an
	// already-read result or, worse, hide a newer unread one.
	const contract = await build({
		stdin: {
			contents: 'export * from "./src/shared/desktop-session-contract";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
	});
	const { mergeCompletionAttention } = await importBundle(
		contract,
		"desktop-contract.test.session-contract-bundle.mjs",
	);
	const sessionId = "123456abcdef";
	const at = (published, acknowledged, extra = {}) => ({
		conversation_id: `session/${sessionId}`,
		completion_token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		anchor_id: "result-1",
		kind: "complete",
		unseen: published > acknowledged,
		revision: [published, acknowledged],
		supported: true,
		...extra,
	});
	const merge = (current, incoming) =>
		mergeCompletionAttention(current, incoming, sessionId)?.revision;

	assert.deepEqual(merge(undefined, at(2, 1)), [2, 1]);
	assert.deepEqual(merge(at(1, 1), at(2, 1)), [2, 1]);
	assert.deepEqual(merge(at(2, 1), at(2, 2)), [2, 2]);
	// Neither clock may run backwards, whichever direction the staleness is in.
	assert.deepEqual(merge(at(2, 2), at(1, 1)), [2, 2]);
	assert.deepEqual(merge(at(2, 2), at(2, 1)), [2, 2]);
	// Identity is namespaced: a persistent agent conversation and an unrelated
	// session are different authorities even when the trailing id matches.
	for (const foreign of [
		{ conversation_id: "session/ffffffffffff" },
		{ conversation_id: `agent/${sessionId}` },
		{ revision: ["x", 1] },
		{ revision: [-1, 0] },
		{ revision: [3] },
	]) {
		assert.deepEqual(
			merge(at(2, 2), at(9, 9, foreign)),
			[2, 2],
			JSON.stringify(foreign),
		);
	}
	assert.deepEqual(merge(at(2, 2), undefined), [2, 2]);
});

test("the receipt gate rides the sender, so a non-IPC main caller cannot bypass it", async () => {
	// `DesktopNotifier` holds its own reference to the same underlying sender
	// and calls it directly, so a gate living only inside the `desktop-request`
	// IPC handler would not cover it. Not exploitable while the notifier emits
	// only `sessions.watch` — but it is precisely how a future main-process
	// caller would acquire an ungated `sessions.seen`.
	const state = { visible: false, minimized: true, focused: false };
	const owner = {
		isDestroyed: () => false,
		isVisible: () => state.visible,
		isMinimized: () => state.minimized,
		isFocused: () => state.focused,
	};
	const calls = [];
	const guarded = guardForegroundReceipts(
		() => owner,
		async (input) => {
			calls.push(input);
			return { status: 200, body: { result: {} } };
		},
	);
	const receipt = {
		op: "sessions.seen",
		sessionId: "123456abcdef",
		completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	};

	// A background window is refused even though this never touches ipcMain.
	await assert.rejects(() => guarded(receipt), /foreground/);
	assert.equal(calls.length, 0);

	// The notifier's own traffic is unaffected: a lease is not a read, and it
	// legitimately reports presence from a background window.
	await guarded({
		op: "sessions.watch",
		sessionId: "123456abcdef",
		subscriptionId: "a".repeat(32),
		visible: false,
		canNotify: true,
	});
	assert.equal(calls.length, 1);

	Object.assign(state, { visible: true, minimized: false, focused: true });
	await guarded(receipt);
	assert.equal(calls.length, 2);

	// Double application (sender-wrapped AND registered through the IPC entry)
	// must stay idempotent rather than double-refusing a legitimate receipt.
	const twice = guardForegroundReceipts(() => owner, guarded);
	await twice(receipt);
	assert.equal(calls.length, 3);
});

// The guard that produced this test refused every op at a bare 262144, which is
// 29% of what the backend accepts and less than one pasted Retina screenshot,
// while the schema in the same package promised eight 1,000,000-char images. A
// per-op table is what keeps the pipe and the promise from disagreeing again.
test("byte budgets are per operation, and message ops get the backend's real headroom", () => {
	// Pinned to `Prompt.nonempty` in desktop_sessions.py:101 (900,000) less
	// envelope headroom. Only the ops that carry images get it.
	assert.equal(desktopRequestByteBudget("sessions.message"), 880000);
	assert.equal(desktopRequestByteBudget("sessions.command"), 880000);
	// `sessions.fork` declares the same 200,000-char text field as
	// `sessions.message`, so it belongs in the same tier; on the control budget
	// it 413'd a fork message the schema promised to accept (round 1, R3).
	assert.equal(desktopRequestByteBudget("sessions.fork"), 880000);
	// Sized to its OWN schema, which declares 1,000,000 characters. Any smaller
	// number is a pipe narrower than the promise in front of it - the exact
	// asymmetry this contract exists to prevent (round 1, R3).
	assert.equal(
		desktopRequestByteBudget("legacy.agent.systemPrompt.update"),
		1100000,
	);
	// Control ops move fixed-shape fields and must stay tight: a wider budget
	// there buys nothing and widens what an untrusted renderer can push.
	assert.equal(desktopRequestByteBudget("config.update"), 262144);
	assert.equal(desktopRequestByteBudget("auth.key"), 262144);
	assert.equal(desktopRequestByteBudget("capabilities"), 262144);
	// The dev proxy bounds a streamed read by this before the op is knowable,
	// then defers to the per-op refusal. It must cover the widest budget or it
	// truncates a legal request before anything can classify it - so this is
	// asserted as a RELATIONSHIP, not a literal, because pinning the literal is
	// what would silently re-narrow the read when a tier is added.
	for (const op of [
		"sessions.message",
		"sessions.command",
		"sessions.fork",
		"legacy.agent.systemPrompt.update",
		"legacy.agent.editFile",
		"config.update",
	])
		assert.ok(
			MAX_DESKTOP_REQUEST_BYTES >= desktopRequestByteBudget(op),
			`the streamed read bound must cover ${op}`,
		);
	// The inline edit's buffer-sized body is now the widest tier.
	assert.equal(
		MAX_DESKTOP_REQUEST_BYTES,
		desktopRequestByteBudget("legacy.agent.editFile"),
	);
	// The proxy weighs the ENVELOPE, which is wider than any body budget.
	assert.ok(MAX_DESKTOP_ENVELOPE_BYTES > MAX_DESKTOP_REQUEST_BYTES);
	assert.equal(
		MAX_DESKTOP_ENVELOPE_BYTES,
		MAX_DESKTOP_REQUEST_BYTES + MAX_DESKTOP_ENVELOPE_OVERHEAD_BYTES,
	);
});

test("a message just under the budget is sent and just over is refused before any HTTP", async () => {
	const sessionId = "123456abcdef";
	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const budget = desktopRequestByteBudget("sessions.message");
	const text = "Five screenshots and a long question.";
	// Reach the budget with an IMAGE, because that is the ordinary way to reach
	// it. (Not the ONLY way: JSON escaping makes a C0 control 6 bytes, so 200,000
	// NULs is ~1.2 MB inside the 200,000-char cap. The guard refuses that too;
	// the point here is the attachment-carrying case.) Measure the envelope rather
	// than hardcoding it, so a field added to the body cannot silently move the
	// boundary this test claims to pin.
	const envelope = Buffer.byteLength(
		JSON.stringify({
			request_id: requestId,
			text,
			images: [{ data_b64: "", mime_type: "image/png" }],
			mode: "prompt",
		}),
	);
	const message = (bytes) => ({
		op: "sessions.message",
		sessionId,
		requestId,
		text,
		images: [
			{ data_b64: "A".repeat(bytes - envelope), mime_type: "image/png" },
		],
	});

	const count = seen.length;
	const fits = await requestDesktop(message(budget), url, token);
	assert.equal(fits.status, 200);
	assert.equal(Buffer.byteLength(seen.at(-1).body), budget);
	// The old global literal is the number this payload used to die on, and it
	// is 3.4x under what the backend accepts. Stated here so a regression that
	// reinstates it fails with the reason attached.
	assert.ok(budget > 262144);

	// One byte over is the whole difference: no fetch, and the detail names the
	// message rather than "this desktop request", which is not what the user
	// believes they sent.
	const over = await requestDesktop(message(budget + 1), url, token);
	assert.equal(over.status, 413);
	assert.equal(over.body.detail, DESKTOP_REQUEST_TOO_LARGE_DETAIL);
	// The backstop cannot name a size, so it must at least name an action -
	// "too large" with no remedy is an unfinished error (review round 1, Q-3).
	assert.match(over.body.detail, /Remove an image, or split the text/);
	assert.equal(
		seen.length,
		count + 1,
		"the refused body must never reach HTTP",
	);
});

test("the inline edit reaches its chat route with the main-owned bearer, a buffer-sized budget and a model-sized deadline", async () => {
	// The canvas editor's inline edit used to be a renderer fetch with no bearer;
	// it must now leave from main like every other control, with the body the
	// backend's `AgentEditFileRequest` reads arriving byte-for-byte.
	const agentId = "11111111-2222-4333-8444-555555555555";
	const editRequest = {
		hosting: "openai",
		model: "gpt-synthetic",
		file_path: "notes/draft.md",
		file_content: "# Title\n\nsome text\n",
		edit_prompt: "make the title louder",
		selection: "# Title",
		attachments: ["data:image/png;base64,iVBORw0KGgo="],
	};
	const response = await requestDesktop(
		{ op: "legacy.agent.editFile", agentId, request: editRequest },
		url,
		token,
	);
	assert.equal(response.status, 200);
	const last = seen.at(-1);
	assert.equal(last.path, `/v1/chat/agents/${agentId}/edit`);
	assert.equal(last.method, "POST");
	assert.equal(last.authorization, `Bearer ${token}`);
	// Key ORDER is the schema's, not the caller's; the object is the same.
	assert.deepEqual(JSON.parse(last.body), editRequest);
	assert.ok(!JSON.stringify(response).includes(token));

	// Unpaired: refused before any HTTP, like every other gated op.
	const count = seen.length;
	const unpaired = await requestDesktop(
		{ op: "legacy.agent.editFile", agentId, request: editRequest },
		url,
		null,
	);
	assert.equal(unpaired.status, 503);
	assert.equal(unpaired.body.detail.code, DESKTOP_REFUSAL_CODE.noCredential);
	assert.equal(seen.length, count);

	// BUDGET: derived from the app's own ceilings (see INLINE_EDIT_BYTE_BUDGET):
	// a buffer and a whole-buffer selection at MAX_FILE_READ_BYTES (64 MiB), one
	// MAX_ATTACHMENT_UPLOAD_BYTES (32 MiB) attachment as base64, 64 KiB envelope.
	// Asserted against the named ceilings, so moving either fails here.
	const { MAX_FILE_READ_BYTES, MAX_ATTACHMENT_UPLOAD_BYTES } =
		await importBundle(
			await build({
				stdin: {
					contents:
						'export { MAX_FILE_READ_BYTES } from "./src/shared/desktop-contract"; export { MAX_ATTACHMENT_UPLOAD_BYTES } from "./src/shared/attachment-upload";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			}),
			"desktop-contract.test.ceilings-bundle.mjs",
		);
	assert.equal(
		desktopRequestByteBudget("legacy.agent.editFile"),
		2 * MAX_FILE_READ_BYTES +
			Math.ceil((MAX_ATTACHMENT_UPLOAD_BYTES * 4) / 3) +
			64 * 1024,
	);
	// Far above both tiers it would otherwise have fallen into.
	assert.ok(
		desktopRequestByteBudget("legacy.agent.editFile") >
			desktopRequestByteBudget("sessions.message"),
	);

	// DEADLINE: the route may make three sequential model calls, so the 20 s
	// control budget is wrong; main's undici gives up on headers at 300 s by
	// default, so the deadline sits just inside that to end on its own 504.
	assert.equal(desktopRequestDeadlineMs("legacy.agent.editFile"), 295000);
	assert.ok(desktopRequestDeadlineMs("legacy.agent.editFile") < 300000);
	assert.ok(
		desktopRequestDeadlineMs("legacy.agent.editFile") >
			3 * desktopRequestDeadlineMs("config.get"),
	);
});

test("control ops stay far below their own budget, so the tight cap is a backstop not a limit", async () => {
	// The widest control field in the vocabulary is a 32768-char credential, so
	// no legitimate control body approaches 262,144. That is the design: the
	// tight budget bounds a malformed or hostile renderer payload, and refusing
	// a real control at it would be a bug. A body past the SCHEMA is rejected
	// earlier and never reaches HTTP either way.
	const count = seen.length;
	const legitimate = await requestDesktop(
		{ op: "credentials.update", key: "SOME_KEY", value: "v".repeat(32768) },
		url,
		token,
	);
	assert.equal(legitimate.status, 200);
	assert.ok(
		Buffer.byteLength(seen.at(-1).body) <
			desktopRequestByteBudget("credentials.update"),
	);
	const oversize = await requestDesktop(
		{ op: "credentials.update", key: "SOME_KEY", value: "v".repeat(32769) },
		url,
		token,
	);
	assert.equal(oversize.status, 422);
	assert.equal(
		seen.length,
		count + 1,
		"the refused body must never reach HTTP",
	);
});

test("sessions.warm reaches the warm route with an empty body on the control budget", async () => {
	// R12. The op carries no text and no images, so it must NOT be in
	// `MESSAGE_OPS`: a message-tier budget on a 2-byte body would widen what an
	// untrusted renderer can push for nothing in return. This is the op the
	// renderer fires from a KEYSTROKE, so it is also the one where a wrong
	// budget is cheapest to miss and most often exercised.
	const sessionId = "123456abcdef";
	assert.equal(
		desktopRequestByteBudget("sessions.warm"),
		desktopRequestByteBudget("capabilities"),
		"the warm op takes the control budget, so it must not be a MESSAGE_OPS member",
	);
	const count = seen.length;
	const response = await requestDesktop(
		{ op: "sessions.warm", sessionId },
		url,
		token,
	);
	assert.equal(response.status, 200);
	assert.equal(seen.length, count + 1, "exactly one request reached HTTP");
	const last = seen.at(-1);
	assert.equal(last.path, `/v1/desktop/sessions/${sessionId}/warm`);
	assert.equal(last.method, "POST");
	assert.equal(last.authorization, `Bearer ${token}`);
	// `{}` and not an omitted body: the transport only sets Content-Type when a
	// body exists, and the route's input model forbids extras while still
	// requiring a JSON object, so an absent body 422s a legal call.
	assert.deepEqual(JSON.parse(last.body), {});
	// The op literal is shorter than the longest one the envelope allowance was
	// justified from ("sessions.command"), so that constant needs no change.
	assert.ok("sessions.warm".length < "sessions.command".length);

	// The closed vocabulary still refuses a warm that tries to carry payload or
	// address something that is not a session id.
	for (const bad of [
		{ op: "sessions.warm" },
		{ op: "sessions.warm", sessionId: "../config" },
		{ op: "sessions.warm", sessionId, text: "smuggled" },
		{
			op: "sessions.warm",
			sessionId,
			requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		},
	]) {
		const refused = await requestDesktop(bad, url, token);
		assert.equal(
			refused.status,
			422,
			`${JSON.stringify(bad)} must not reach HTTP`,
		);
	}
	assert.equal(seen.length, count + 1, "no malformed warm reached the network");
});

test("sessions.interrupt reaches the interrupt route with request_id only", async () => {
	/*
	 * The op the composer's Stop control and its Escape accelerator fire. It
	 * carries no text and no images, so it is NOT a `MESSAGE_OPS` member: a
	 * message-tier budget on a 36-byte body would widen what an untrusted
	 * renderer can push for nothing in return.
	 *
	 * The body is the point of the whole change and is asserted exactly. The
	 * control used to post `{op: "sessions.command", command: "stop"}`, which the
	 * backend answers with a PRESENTATION FORM - HTTP 200 and a `native_action`
	 * asking the client to open the session-stop picker - while the turn kept
	 * streaming. A route reached with the wrong body is indistinguishable from a
	 * stop that worked, so this test pins the body to `{request_id}` alone and the
	 * path to the interrupt route, and never `.../stop`, which is the kill switch.
	 */
	const sessionId = "123456abcdef";
	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	assert.equal(
		desktopRequestByteBudget("sessions.interrupt"),
		desktopRequestByteBudget("capabilities"),
		"the interrupt op takes the control budget, so it must not be a MESSAGE_OPS member",
	);
	const count = seen.length;
	const response = await requestDesktop(
		{ op: "sessions.interrupt", sessionId, requestId },
		url,
		token,
	);
	assert.equal(response.status, 200);
	assert.equal(seen.length, count + 1, "exactly one request reached HTTP");
	const last = seen.at(-1);
	assert.equal(last.path, `/v1/desktop/sessions/${sessionId}/interrupt`);
	assert.equal(last.method, "POST");
	assert.equal(last.authorization, `Bearer ${token}`);
	assert.deepEqual(JSON.parse(last.body), { request_id: requestId });

	/*
	 * There is no `confirmed` field, and its ABSENCE is a decision rather than an
	 * omission: an interrupt destroys nothing - the session and its process keep
	 * running - so requiring a confirmation would make Escape useless on the one
	 * path where a second press is not available.
	 */
	const confirmed = await requestDesktop(
		{ op: "sessions.interrupt", sessionId, requestId, confirmed: true },
		url,
		token,
	);
	assert.equal(confirmed.status, 422, "an interrupt is not confirmable");

	/*
	 * `sessions.interrupt` is now the LONGEST op literal in the vocabulary (18
	 * characters against `sessions.command`'s 16), which is the fact
	 * `MAX_DESKTOP_ENVELOPE_OVERHEAD_BYTES` is sized from. Asserted rather than
	 * asserted-in-a-comment: the widest possible envelope this op can produce has
	 * to fit the allowance the streaming proxy adds on top of the body budget, or
	 * the proxy truncates a request `requestDesktop` and the backend both accept.
	 */
	for (const op of ["sessions.interrupt", "sessions.command"]) {
		const envelope = Buffer.byteLength(
			JSON.stringify({ op, sessionId, requestId }),
		);
		const body = Buffer.byteLength(JSON.stringify({ request_id: requestId }));
		assert.ok(
			envelope - body <= MAX_DESKTOP_ENVELOPE_OVERHEAD_BYTES,
			`the ${op} envelope exceeds the proxy's overhead allowance`,
		);
	}

	// The closed vocabulary still refuses an interrupt that tries to carry
	// payload, address something that is not a session id, or drop the receipt
	// key the route's idempotency is built on.
	for (const bad of [
		{ op: "sessions.interrupt" },
		{ op: "sessions.interrupt", sessionId },
		{ op: "sessions.interrupt", sessionId, requestId: "not-a-uuid" },
		{ op: "sessions.interrupt", sessionId: "../config", requestId },
		{ op: "sessions.interrupt", sessionId, requestId, command: "stop" },
	]) {
		const refused = await requestDesktop(bad, url, token);
		assert.equal(
			refused.status,
			422,
			`${JSON.stringify(bad)} must not reach HTTP`,
		);
	}
	assert.equal(
		seen.length,
		count + 1,
		"no malformed interrupt reached the network",
	);
});

/*
 * ---------------------------------------------------------------------------
 * The code-memory read path, through the SHIPPING renderer module.
 *
 * Review round 1 (C-01 / Q-1 / U1) found the panel reading one envelope level
 * too shallow: the four routes answer `result: {data: <state>, replayed: false}`
 * and `desktopResult` returns `envelope.result`, so `data.state` was undefined
 * and every state fell through to the empty branch - a populated namespace
 * rendering "Nothing stored yet". Nothing in the suite could see it, because
 * every fixture answered the shape for which an unwrapped read works.
 *
 * So this test does not assert a fixture's shape. It replays the bodies the
 * BACKEND sent - copied from a live session against PR #1101's routes - through
 * the module the renderer really calls, and asserts the resolved value. The
 * second half is the guard that would have failed before the fix: the same
 * module, handed the shallow envelope, must NOT resolve a state. A test that
 * only asserted the correct shape would keep passing if someone re-flattened
 * the read path and re-flattened the fixture with it.
 * ---------------------------------------------------------------------------
 */
const SESSION = "8fd6c6a40934";

/** Serve fixed bodies through the renderer transport, as a backend would. */
const serveRenderBodies = (bodies) => {
	globalThis.window = {
		api: {
			desktop: {
				request: async (request) => {
					const body = bodies[request.op];
					if (!body) throw new Error(`no body for ${request.op}`);
					return { status: 200, body };
				},
			},
		},
	};
};

/** What `GET /v1/desktop/sessions/{id}/variables` really answers. */
const LIST_BODY = {
	status: 200,
	message: "Desktop session result.",
	result: {
		data: {
			state: "observed",
			runtime: "running",
			kernel: "resident",
			variables: [
				{
					key: "total_outstanding",
					type: "float",
					value: "1234.5",
					editable: true,
					truncated: false,
				},
			],
			truncated: false,
		},
		replayed: false,
	},
};

const VARIABLE = {
	key: "total_outstanding",
	type: "float",
	value: "1234.5",
	editable: true,
	truncated: false,
};

test("a code-memory read resolves the state inside the backend's `data` wrapper", async () => {
	serveRenderBodies({ "sessions.variables.list": LIST_BODY });
	const result = await listSessionVariables(SESSION);
	assert.equal(
		result.state,
		"observed",
		"the read must resolve the state the backend named, not the wrapper around it",
	);
	assert.equal(result.variables.length, 1);
	assert.equal(result.variables[0].key, "total_outstanding");
});

test("the writes resolve their ack out of the same wrapper", async () => {
	serveRenderBodies({
		"sessions.variables.create": {
			status: 200,
			message: "ok",
			result: { data: { state: "ok", variable: VARIABLE }, replayed: false },
		},
		// A variable of its own, so the assertion below reads as "the update's ack
		// is what came back" rather than as "the write was ignored": the value
		// asked for and the value answered are deliberately different.
		"sessions.variables.update": {
			status: 200,
			message: "ok",
			result: {
				data: {
					state: "ok",
					variable: { ...VARIABLE, value: "9" },
				},
				replayed: false,
			},
		},
		"sessions.variables.delete": {
			status: 200,
			message: "ok",
			result: { data: { state: "ok" }, replayed: false },
		},
	});
	const created = await createSessionVariable(SESSION, {
		key: "total_outstanding",
		value: "1234.5",
		type: "float",
	});
	assert.equal(created.key, "total_outstanding");
	const updated = await updateSessionVariable(SESSION, {
		key: "total_outstanding",
		value: "9",
		type: "float",
	});
	// The ack's own value, which is the one the backend stored, not the one the
	// request asked for: an unwrap that read the wrong level would return the
	// request body and still pass a comparison against it.
	assert.equal(updated.value, "9");
	await deleteSessionVariable(SESSION, "total_outstanding");
});

test("the shallow envelope - the shape this PR shipped against - does not resolve a state", async () => {
	serveRenderBodies({
		"sessions.variables.list": {
			status: 200,
			message: "ok",
			// What the Storybook fixtures used to answer: the state where the
			// backend puts its wrapper. Kept as a test rather than deleted from
			// history, because this is the exact body that made a broken read
			// path look correct in 98 committed frames.
			result: LIST_BODY.result.data,
		},
	});
	const result = await listSessionVariables(SESSION);
	assert.equal(
		result?.state,
		undefined,
		"if this ever resolves a state, the read path is reading a shape the backend does not send",
	);
});

test("a dot-only key is refused by the contract and never addressed", () => {
	for (const key of [".", "..", "...", "", "a".repeat(129), "bad\u0007name"]) {
		assert.equal(
			isWritableVariableKey(key),
			false,
			`${key} must not be addressable`,
		);
		const parsed = desktopRequestSchema.safeParse({
			op: "sessions.variables.delete",
			sessionId: SESSION,
			key,
		});
		assert.equal(parsed.success, false, `${key} must not pass the schema`);
	}
	/*
	 * And why the rule has to be a refusal rather than a warning: the endpoint
	 * builder itself is happy to produce the traversing path, and `new URL` in
	 * the transport resolves it away before the request leaves - so a name of
	 * dots would address `/variables/` or the collection, not the name. Pinned
	 * here so the rule cannot be relaxed without this line failing.
	 */
	const { path: traversing } = rendererDesktopEndpoint({
		op: "sessions.variables.delete",
		sessionId: SESSION,
		key: "..",
	});
	assert.equal(
		new URL(traversing, "http://127.0.0.1:1111").pathname,
		`/v1/desktop/sessions/${SESSION}/`,
		"a dot-only key re-points the request; the schema refusal is what stops it",
	);
	// Names that are legal memory stay addressable: a space, a dot inside a
	// name, and a dunder - the reason this is a denylist rather than an
	// identifier regex.
	for (const key of ["outstanding total", "a.b", "__builtins__"]) {
		assert.equal(
			isWritableVariableKey(key),
			true,
			`${key} must stay addressable`,
		);
		const { path } = rendererDesktopEndpoint({
			op: "sessions.variables.delete",
			sessionId: SESSION,
			key,
		});
		assert.equal(
			new URL(path, "http://127.0.0.1:1111").pathname,
			`/v1/desktop/sessions/${SESSION}/variables/${encodeURIComponent(key)}`,
		);
	}
});
test("sessions.presence claims the kinds and the window the delivery lease reads", async () => {
	// B1. The lease is what makes rung 2 eligible, and it reads three fields
	// beside `can_notify`: the kinds this app can deliver, the conversation a
	// window is displaying, and that window's own state. A claim that omits them
	// is not a weaker claim, it is a claim to NOTHING - the backend defaults
	// `can_notify_kinds` to empty (so every completion falls to the runtime's own
	// banner, whose claim advances the read watermark and leaves this app nothing
	// to compose) and `window` to all-false (so `attended` is false and a
	// completion in the conversation ON SCREEN is bannered). Both are the
	// operator's reported symptom, so the body is asserted here rather than
	// trusted to the call site that builds it.
	const sessionId = "123456abcdef";
	const count = seen.length;
	const response = await requestDesktop(
		{
			op: "sessions.presence",
			subscriptionId: "c".repeat(32),
			canNotify: true,
			canNotifyKinds: ["complete", "error"],
			sessionId,
			window: {
				exists: true,
				focused: true,
				visible: true,
				minimized: false,
			},
		},
		url,
		token,
	);
	assert.equal(response.status, 200);
	assert.equal(seen.length, count + 1, "exactly one request reached HTTP");
	const last = seen.at(-1);
	assert.equal(last.path, "/v1/desktop/presence");
	assert.equal(last.method, "POST");
	assert.equal(last.authorization, `Bearer ${token}`);
	assert.deepEqual(JSON.parse(last.body), {
		subscription_id: "c".repeat(32),
		can_notify: true,
		can_notify_kinds: ["complete", "error"],
		session_id: sessionId,
		window: {
			exists: true,
			focused: true,
			visible: true,
			minimized: false,
		},
	});

	// A windowless app is a real state and must still name its window object as
	// all-false with an empty session: the backend discards a session id that
	// arrives without a window, and a stale id here would suppress the banner for
	// a conversation nobody can see.
	const windowless = await requestDesktop(
		{
			op: "sessions.presence",
			subscriptionId: "d".repeat(32),
			canNotify: true,
			canNotifyKinds: ["complete", "error"],
			sessionId: "",
			window: {
				exists: false,
				focused: false,
				visible: false,
				minimized: false,
			},
		},
		url,
		token,
	);
	assert.equal(windowless.status, 200);
	assert.deepEqual(JSON.parse(seen.at(-1).body), {
		subscription_id: "d".repeat(32),
		can_notify: true,
		can_notify_kinds: ["complete", "error"],
		session_id: "",
		window: { exists: false, focused: false, visible: false, minimized: false },
	});

	// The vocabulary stays closed: a partial window object would let the
	// renderer's assumptions about which fields the backend reads drift silently.
	for (const bad of [
		{
			op: "sessions.presence",
			subscriptionId: "c".repeat(32),
			canNotify: true,
		},
		{
			op: "sessions.presence",
			subscriptionId: "c".repeat(32),
			canNotify: true,
			canNotifyKinds: ["complete"],
			sessionId,
			window: { exists: true, focused: true, visible: true },
		},
		{
			op: "sessions.presence",
			subscriptionId: "c".repeat(32),
			canNotify: true,
			// A kind the feed cannot compose is not a kind this app may claim.
			canNotifyKinds: ["complete", "ask"],
			sessionId,
			window: { exists: true, focused: true, visible: true, minimized: false },
		},
	]) {
		const refused = await requestDesktop(bad, url, token);
		assert.equal(
			refused.status,
			422,
			`${JSON.stringify(bad)} must not reach HTTP`,
		);
	}
	assert.equal(
		seen.length,
		count + 2,
		"no malformed presence beat reached the network",
	);
});

test("sessions.move reaches the working-directory route with the path, on the control budget", async () => {
	// The op that moves a live session. Two things it must not do: take the
	// MESSAGE budget (a 4 KB path is not prose, and the message tier is the wider
	// one an untrusted renderer gets), and carry anything beyond the two fields
	// the route's own model declares.
	const sessionId = "123456abcdef";
	assert.equal(
		desktopRequestByteBudget("sessions.move"),
		desktopRequestByteBudget("capabilities"),
		"the move op takes the control budget, so it must not be a MESSAGE_OPS member",
	);
	const count = seen.length;
	const requestId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const response = await requestDesktop(
		{ op: "sessions.move", sessionId, requestId, cwd: "/Users/me/moved" },
		url,
		token,
	);
	assert.equal(response.status, 200);
	assert.equal(seen.length, count + 1, "exactly one request reached HTTP");
	const last = seen.at(-1);
	assert.equal(
		last.path,
		`/v1/desktop/sessions/${sessionId}/working-directory`,
	);
	assert.equal(last.method, "POST");
	assert.equal(last.authorization, `Bearer ${token}`);
	// The path goes over AS TYPED. Resolving `~` and a relative path is the
	// backend's job, because the base for a relative path is the SESSION's
	// directory - a rule the renderer cannot apply without owning the session.
	assert.deepEqual(JSON.parse(last.body), {
		request_id: requestId,
		cwd: "/Users/me/moved",
	});

	// The declared ceiling is payable rather than aspirational: a path at the
	// schema's own 4096-character bound reaches the network instead of being
	// refused by the renderer's pre-flight for a body the schema promised.
	const longest = "a".repeat(4096);
	const atBound = await requestDesktop(
		{ op: "sessions.move", sessionId, requestId, cwd: longest },
		url,
		token,
	);
	assert.equal(
		atBound.status,
		200,
		"a path at the schema's bound must fit the control budget",
	);
	assert.equal(JSON.parse(seen.at(-1).body).cwd, longest);

	// The closed vocabulary still refuses a move that cannot mean anything.
	for (const bad of [
		{ op: "sessions.move", sessionId, requestId },
		{ op: "sessions.move", sessionId, requestId, cwd: "" },
		{ op: "sessions.move", sessionId, requestId, cwd: "x".repeat(4097) },
		{ op: "sessions.move", sessionId, cwd: "/tmp/x" },
		{
			op: "sessions.move",
			sessionId,
			requestId,
			cwd: "/tmp/x",
			text: "smuggled",
		},
	]) {
		const refused = await requestDesktop(bad, url, token);
		assert.equal(
			refused.status,
			422,
			`${JSON.stringify(bad)} must not reach HTTP`,
		);
	}
	assert.equal(seen.length, count + 2, "no malformed move reached the network");
});

// The deadline table, and the one failure that used to be indistinguishable
// from a dead backend.
//
// WHY A TABLE. One 20 s literal applied to every op, and for `analytics.get`
// that was not a bound on the request — it was a bound on how long the app
// would wait for an answer the daemon was still producing. Measured against one
// isolated backend and one copy of the ledger: 12.1-17.8 s warm for the 30-day
// window, 39.6 s cold, 5.6-11.8 s for 7 days. Every read of a cold ledger was
// therefore abandoned mid-scan, the app's retry put a second scan on the daemon,
// and the user was told the backend "could not complete this request".
test("long-budget reads get a budget sized for what makes them slow, and controls keep the short one", () => {
	// The ledger reads: sized by the worst cold read measured (39.6 s) rather
	// than by the request.
	assert.equal(desktopRequestDeadlineMs("analytics.get"), 90000);
	assert.equal(desktopRequestDeadlineMs("sessions.report"), 90000);
	// `usage.get` shares the long budget for a DIFFERENT reason, and the comment
	// here used to state the wrong one: it is not a local scan at all (review
	// round 1, R1). `/v1/desktop/usage` answers from the provider controller's
	// cache or from a live fan-out to each provider's quota endpoint, so its cost
	// is the network's and the backend's per-account retries. What the two shapes
	// have in common is only that neither is bounded by the request.
	assert.equal(desktopRequestDeadlineMs("usage.get"), 90000);
	// `usage.reset` is on the SAME budget for the same reason plus one more: its
	// answer contains the forced live read, and the vendor redeem comes before
	// it. On the control budget the app would abandon a request that was still
	// spending a credit.
	assert.equal(desktopRequestDeadlineMs("usage.reset"), 90000);
	// A send is the one WRITE that legitimately waits: a cold conversation's
	// runtime boot is the backend's own foreground envelope (30 s engage + 15 s
	// welcome ack + 15 s sync, documented at 60 s worst); measured 31.1 s on this
	// host at load ~85. Twenty seconds made the composer give up mid-boot.
	assert.equal(desktopRequestDeadlineMs("sessions.message"), 90000);
	assert.equal(desktopRequestDeadlineMs("sessions.command"), 90000);
	// Create / draft mint / warm carry a 60 s fallback ceiling while a cold owner
	// binds (65 s in the renderer via the +5 s margin); fast paths never wait on it.
	for (const op of ["sessions.create", "sessions.draft", "sessions.warm"])
		assert.equal(desktopRequestDeadlineMs(op), 60000, op);
	// Everything else answers from state already in memory, so twenty seconds of
	// silence is a failure and must stay one. `info.get` and `sessions.failovers`
	// are deliberately NOT on the long budget: one is a host snapshot whose slow
	// part is a child process, the other is routing state.
	for (const op of [
		"config.get",
		"capabilities",
		"info.get",
		"sessions.failovers",
	])
		assert.equal(desktopRequestDeadlineMs(op), 20000, op);
	// The sentence names the budget it ran out of, and says what the read can be
	// done about; asserting on the number keeps the copy and the constant from
	// drifting apart, which is the failure mode this whole table exists to
	// remove. The NEGATIVE assertion is the real property (review round 1, N1):
	// what the old sentence got wrong was inviting a second attempt at work the
	// daemon was still doing, so a rewording that keeps that out passes and one
	// that reads it back in fails.
	const ledger = desktopRequestDeadlineDetail("analytics.get", 90000);
	assert.equal(ledger.code, DESKTOP_DEADLINE_EXCEEDED_CODE);
	assert.match(ledger.message, /90 seconds/);
	assert.match(ledger.message, /reopen the panel/);
	assert.match(ledger.message, /Nothing was read/);
	assert.doesNotMatch(ledger.message, /try again/);
	// A WRITE gets no claim about what the server did with the request: the app
	// aborted a fetch, it did not observe the outcome (design round 1, D1).
	const write = desktopRequestDeadlineDetail("sessions.message", 90000);
	assert.equal(write.code, DESKTOP_DEADLINE_EXCEEDED_CODE);
	assert.match(write.message, /90 seconds/);
	assert.match(write.message, /may or may not have reached the server/);
	assert.doesNotMatch(write.message, /Nothing was changed/);
	// And a control READ keeps the flat assurance, which is knowable for it.
	const control = desktopRequestDeadlineDetail("config.get", 20000);
	assert.equal(control.code, DESKTOP_DEADLINE_EXCEEDED_CODE);
	assert.match(control.message, /20 seconds/);
	assert.match(control.message, /Nothing was read/);
});

// The real path, against a real socket that accepts and never answers: what an
// expired read now returns, and that it is NOT what a dead backend returns.
//
// It exercises the real loopback HTTP server and real `AbortSignal.timeout`
// `TimeoutError` abort path with a 200x clock scale on `AbortSignal.timeout`
// (20s -> 100ms) while still asserting the exact unscaled 20_000ms budget passed
// by `requestDesktopOutcome`, avoiding 20s of idle wall-clock sleep.
test("a request that runs out of its budget answers 504 with its own code, not an unreachable 503", async () => {
	const SCALE = 200;
	const origTimeout = AbortSignal.timeout;
	const observedMs = [];
	AbortSignal.timeout = (ms) => {
		observedMs.push(ms);
		return origTimeout.call(AbortSignal, Math.max(10, Math.round(ms / SCALE)));
	};
	const stall = createServer(() => {});
	await new Promise((resolve) => stall.listen(0, "127.0.0.1", resolve));
	const stallUrl = `http://127.0.0.1:${stall.address().port}`;
	try {
		const started = Date.now();
		const outcome = await requestDesktopOutcome(
			{ op: "config.get" },
			stallUrl,
			token,
		);
		const elapsed = Date.now() - started;
		assert.deepEqual(
			observedMs,
			[20000],
			"the control op must hand fetch the 20s control budget",
		);
		assert.equal(outcome.response.status, 504);
		assert.equal(
			outcome.response.body.detail.code,
			DESKTOP_DEADLINE_EXCEEDED_CODE,
		);
		// Liveness: a timeout that never got a response is not an answered
		// request, so the daemon state machine must not read it as one. This is
		// the same distinction the 503 carries, and it is why the flag is left
		// alone by the branch above.
		assert.equal(outcome.answered, false);
		assert.ok(
			elapsed >= 80 && elapsed < 5000,
			`the scaled control budget is ~100ms; this took ${elapsed}ms`,
		);
	} finally {
		AbortSignal.timeout = origTimeout;
		await new Promise((resolve) => stall.close(resolve));
	}
});

// The transport's ACTUAL signal for a ledger op, which no assertion on the table
// can bind (review round 1, R2).
//
// With the same 200x `AbortSignal.timeout` scale (20s control -> 100ms, 90s
// ledger -> 450ms), holding the real socket for 130ms (> scaled control budget)
// proves `fetch` received the real 90_000ms ledger signal rather than the 20s
// control budget, without burning 22s of real wall-clock sleep.
test("a ledger read outlives the old control budget and still answers", async () => {
	const SCALE = 200;
	const origTimeout = AbortSignal.timeout;
	const observedMs = [];
	AbortSignal.timeout = (ms) => {
		observedMs.push(ms);
		return origTimeout.call(AbortSignal, Math.max(10, Math.round(ms / SCALE)));
	};
	const HOLD_MS = 130;
	let timer;
	const stall = createServer((_req, res) => {
		timer = setTimeout(() => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ result: { data: {} } }));
		}, HOLD_MS);
	});
	await new Promise((resolve) => stall.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${stall.address().port}`;
	try {
		const started = Date.now();
		const outcome = await requestDesktopOutcome(
			{ op: "analytics.get", days: 7 },
			url,
			token,
		);
		const elapsed = Date.now() - started;
		assert.deepEqual(
			observedMs,
			[90000],
			"a ledger read must hand fetch the 90s ledger budget",
		);
		assert.equal(
			outcome.response.status,
			200,
			`a ledger read was abandoned at the control budget (returned in ${elapsed}ms)`,
		);
		assert.equal(outcome.answered, true);
		assert.ok(
			elapsed >= HOLD_MS - 10,
			`the socket held ${HOLD_MS}ms; this returned in ${elapsed}ms`,
		);
	} finally {
		clearTimeout(timer);
		AbortSignal.timeout = origTimeout;
		await new Promise((resolve) => stall.close(resolve));
	}
});

test("a checklist reads and sets presentation state through the session route", async () => {
	const sessionId = "123456abcdef";
	const change = {
		message_id: "answer",
		index: 3,
		source: "1a9c9c70",
		checked: false,
		expected_revision: 1,
	};
	for (const op of ["sessions.checklist", "sessions.checklist.set"]) {
		const write = op === "sessions.checklist.set";
		const response = await requestDesktop(
			{ op, sessionId, ...(write ? { change } : {}) },
			url,
			token,
		);
		assert.equal(response.status, 200);
		assert.equal(
			seen.at(-1).path,
			`/v1/desktop/sessions/${sessionId}/checklist`,
		);
		assert.equal(seen.at(-1).method, write ? "PUT" : "GET");
		if (write) assert.deepEqual(JSON.parse(seen.at(-1).body), change);
	}
});

test("a pin press sends the desired state to the session's own route", async () => {
	const sessionId = "123456abcdef";
	const count = seen.length;
	const response = await requestDesktop(
		{ op: "sessions.pin", sessionId, pinned: true },
		url,
		token,
	);
	assert.equal(response.status, 200);
	assert.equal(seen.length, count + 1, "one press is one request");
	assert.equal(seen.at(-1).path, `/v1/desktop/sessions/${sessionId}/pin`);
	assert.equal(seen.at(-1).method, "POST");
	/*
	 * The DESIRED STATE is the body, and that is the whole point of the op: there
	 * is no `toggle` verb whose retry flips the pin back. The route makes a repeat
	 * a no-op rather than putting the call on the receipt ladder, which is why a
	 * retried press here is harmless by construction.
	 */
	assert.deepEqual(JSON.parse(seen.at(-1).body), { pinned: true });
	assert.deepEqual(
		rendererDesktopEndpoint({
			op: "sessions.pin",
			sessionId,
			pinned: false,
		}),
		{
			path: `/v1/desktop/sessions/${sessionId}/pin`,
			method: "POST",
			body: { pinned: false },
		},
	);
	/*
	 * `pinned` is required, not defaulted. A schema that let it default would make
	 * a malformed press silently mean one of the two directions - and the direction
	 * it guessed would be the one nobody was told about.
	 */
	for (const bad of [
		{ op: "sessions.pin", sessionId },
		{ op: "sessions.pin", sessionId, pinned: "true" },
		{ op: "sessions.pin", sessionId, pinned: true, reorder: true },
		{ op: "sessions.pin", sessionId: "../../etc", pinned: true },
		{ op: "sessions.pin", sessionId: "zzzzzzzzzzzz", pinned: true },
	]) {
		const refused = await requestDesktop(bad, url, token);
		assert.equal(
			refused.status,
			422,
			`${JSON.stringify(bad)} must not reach HTTP`,
		);
	}
	assert.equal(seen.length, count + 1, "no malformed pin reached the network");
});

test("session_pins is its own feature key, and its absence closes the feature", () => {
	/*
	 * Its own key rather than a bump of `session_catalogue`, on the rule that file
	 * states: the catalogue is a surface that works perfectly well without pins, so
	 * gating the LIST on the pin store's version would hide a working list behind an
	 * update it does not need.
	 */
	assert.equal(
		desktopFeatureEnabled(
			{
				desktop_available: true,
				features: { session_catalogue: 3, session_pins: 1 },
			},
			"session_pins",
		),
		true,
	);
	/*
	 * ...and absent means CLOSED, which the renderer reads as "mount no pin at all"
	 * rather than "mount a disabled one": a reserved slot with nothing behind it
	 * advertises a feature the user cannot get.
	 */
	assert.equal(
		desktopFeatureEnabled(
			{ desktop_available: true, features: { session_catalogue: 3 } },
			"session_pins",
		),
		false,
	);
	assert.equal(
		desktopFeatureEnabled(
			{ desktop_available: false, features: { session_pins: 1 } },
			"session_pins",
		),
		false,
	);
	assert.equal(desktopFeatureEnabled(undefined, "session_pins"), false);
});

test("aside_adopt_queue is its own feature key, and its absence keeps the idle-only adopt", () => {
	/*
	 * Fails closed like every key: an owner that does not advertise the queue still
	 * writes an adopt immediately, so the panel must keep its idle-only gate there.
	 */
	assert.equal(
		desktopFeatureEnabled(
			{ desktop_available: true, features: { aside_adopt_queue: 1 } },
			"aside_adopt_queue",
		),
		true,
	);
	assert.equal(
		desktopFeatureEnabled(
			{ desktop_available: true, features: {} },
			"aside_adopt_queue",
		),
		false,
	);
	assert.equal(desktopFeatureEnabled(undefined, "aside_adopt_queue"), false);
});
/**
 * The paged catalogue's four new parameters, and the one promise they carry.
 *
 * WHY THIS BELONGS IN THE TRANSPORT SUITE rather than only where the store is
 * driven: the compatibility claim is about the REQUEST, and it is a claim about
 * bytes. An older daemon is fully supported only if a client that names none of
 * the new parameters sends the request it has always sent - and a client that
 * names them against a daemon that ignores unknown query parameters would receive
 * an UNSCOPED page, which is why the capability exists and why the schema admits
 * the fields at all.
 */
test("the catalogue's paging parameters are optional, typed, and inert when unset", () => {
	const plain = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 50,
	});
	assert.equal(plain.success, true);
	assert.equal(
		rendererDesktopEndpoint(plain.data).path,
		"/v1/desktop/sessions?limit=50",
		"a request that asks for no paging parameter is what this app always sent",
	);

	const scoped = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 25,
		scope_kind: "team",
		scope_name: "lopdev",
		cursor: "abc",
		with_counts: true,
		include_archived: true,
	});
	assert.equal(scoped.success, true);
	assert.equal(
		rendererDesktopEndpoint(scoped.data).path,
		"/v1/desktop/sessions?limit=25&include_archived=true&scope_kind=team&scope_name=lopdev&cursor=abc&with_counts=true",
		"the two parameters this request has always carried come first, so the paged form is a strict superset",
	);

	// The closed vocabulary, and the bound: a third axis or an over-long name is
	// refused HERE by name rather than arriving as the daemon's generic 422.
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "sessions.list",
			scope_kind: "workspace",
			scope_name: "x",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "sessions.list",
			scope_kind: "team",
			scope_name: "t".repeat(65),
		}).success,
		false,
	);
	// A scope NAME is store data, so it is encoded rather than interpolated: a `&`
	// in a team's name would otherwise end the parameter and change the question.
	const odd = desktopRequestSchema.safeParse({
		op: "sessions.list",
		scope_kind: "team",
		scope_name: "a&b=c",
	});
	assert.equal(odd.success, true);
	assert.match(rendererDesktopEndpoint(odd.data).path, /scope_name=a%26b%3Dc/);
});

/**
 * The catalogue's SORT parameter: optional, single-valued, and appended last.
 *
 * WHY THE WIRE IS THE PLACE FOR THIS, on the same rule the paging test above
 * states: a daemon that predates the parameter IGNORES it silently, so the
 * compatibility promise is about bytes - a request that names no sort must
 * serialize exactly as it always did - and the vocabulary is closed HERE,
 * because a typo the route never sees would be answered as the rank order under
 * a request that asked for another, with nothing in the answer to tell.
 */
test("the catalogue's sort parameter rides only when asked for, and only as activity", () => {
	const plain = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 50,
	});
	assert.equal(plain.success, true);
	assert.equal(
		rendererDesktopEndpoint(plain.data).path,
		"/v1/desktop/sessions?limit=50",
		"a request that names no sort is byte-identical to the one this app always sent",
	);

	const activity = desktopRequestSchema.safeParse({
		op: "sessions.list",
		limit: 50,
		include_archived: true,
		sort: "activity",
	});
	assert.equal(activity.success, true);
	assert.equal(
		rendererDesktopEndpoint(activity.data).path,
		"/v1/desktop/sessions?limit=50&include_archived=true&sort=activity",
		"sort appends after every parameter that predates it, so nothing without it moves",
	);

	// The closed vocabulary, refused by name before the wire: a value the schema
	// admits is a value the route must answer, and the route admits one.
	assert.equal(
		desktopRequestSchema.safeParse({ op: "sessions.list", sort: "sideways" })
			.success,
		false,
	);
});

/**
 * The projects search op, the ranked read it builds, and the version that gates it.
 *
 * WHY THE WIRE IS THE PLACE FOR THIS: the route is a STATIC path declared before
 * `/v1/desktop/projects/{key}` on the backend, so the only thing keeping a query
 * from being answered as a project literally named `search` is this client
 * building the path it intends - and a query is user text, so a bare `&` or `#`
 * in it would otherwise end the parameter or truncate the request instead of
 * being searched for. The gate matters for the same reason: a version-1 backend
 * has no index route, so a client that asked anyway would paint a 404 it caused
 * itself, which is the fail-closed rule the whole desktop plane follows.
 */
test("the projects search op builds the ranked read, bounds q by name, and is gated on projects 2", () => {
	const parsed = desktopRequestSchema.safeParse({
		op: "projects.search",
		q: "migration & notes",
		limit: 25,
	});
	assert.equal(parsed.success, true);
	assert.equal(
		rendererDesktopEndpoint(parsed.data).path,
		"/v1/desktop/projects/search?q=migration+%26+notes&limit=25",
		"a query is encoded, not interpolated: an `&` must not end the parameter",
	);
	/* The limit travels explicitly rather than being left to the route's own
	 * default: the caller's list, not a second authority the app cannot see, is
	 * what decides how many rows a view asked for. */
	const plain = desktopRequestSchema.safeParse({
		op: "projects.search",
		q: "abc",
	});
	assert.equal(plain.success, true);
	assert.match(rendererDesktopEndpoint(plain.data).path, /limit=100$/);
	/* The closed vocabulary and both bounds, refused HERE by name rather than by
	 * the transport's generic 422: an empty query is refused because this surface
	 * already holds the listing an empty one would send back, and 256/200 are the
	 * route's own numbers. */
	assert.equal(
		desktopRequestSchema.safeParse({ op: "projects.search", q: "" }).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "projects.search",
			q: "x".repeat(257),
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "projects.search",
			q: "ok",
			limit: 201,
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({ op: "projects.search", q: "ok", extra: 1 })
			.success,
		false,
	);
	/*
	 * THE GATE. Version 1 of `projects` is every backend that can serve the tab
	 * and has no index route; version 2 is the additive bump the core slice
	 * shipped. So the tab itself still opens at 1, and ONLY the search read is
	 * held back - which is what makes the bump a version rather than a lock.
	 */
	const caps = (version) => ({
		desktop_available: true,
		features: { projects: version },
	});
	assert.equal(
		desktopFeatureEnabled(caps(1), "projects", 2),
		false,
		"a version-1 backend has no index route to answer",
	);
	assert.equal(desktopFeatureEnabled(caps(2), "projects", 2), true);
	assert.equal(
		desktopFeatureEnabled(caps(1), "projects"),
		true,
		"the tab itself needs only version 1",
	);
	assert.equal(
		desktopFeatureEnabled(undefined, "projects", 2),
		false,
		"no capability answer is not a licence to ask",
	);
});

/**
 * The pairing question, asked of one answer.
 *
 * WHY this is its own guard: `desktopAnswerProvesPairing` is the call site's
 * whole contribution to the state machine's identity accounting, and the
 * incident it exists for (2026-09-18) turned on exactly this predicate being
 * absent - every answer, refusal included, was counted as a successful request,
 * so a daemon replaced under the app held it at `attached` for 28 minutes while
 * the app reported "not paired with the running Local Operator server".
 */
test("only an answer the desktop plane admitted proves this app is still paired", () => {
	const gated = { op: "sessions.list", limit: 1 };
	assert.equal(
		desktopAnswerProvesPairing(gated, { status: 200 }),
		true,
		"a 2xx from a route the plane has to admit is the pairing, proven",
	);
	for (const status of [401, 403, 503]) {
		assert.equal(
			desktopAnswerProvesPairing(gated, { status }),
			false,
			`a ${status} is an ANSWER - liveness evidence - and never proof of a pairing`,
		);
	}
	assert.equal(
		desktopAnswerProvesPairing({ op: "capabilities" }, { status: 200 }),
		false,
		"the capability op is served WITHOUT admitting anyone, which is how the renderer reads a shut plane's posture - a 200 from it says nothing about this app's pairing",
	);
	assert.equal(
		desktopAnswerProvesPairing(
			{ op: "auth.start", provider: "openai" },
			{ status: 200 },
		),
		false,
		"a route OUTSIDE the desktop prefix is never pairing evidence, whatever status it answers: which status one of these families would answer is not knowable from the answer itself, which is why the predicate keys on the prefix rather than on the family - `/v1/auth` carries `require_desktop` unconditionally and answers `503` on an unclaimed daemon, while `/v1/agents` answers `200` there until the plane is enabled",
	);
	assert.equal(
		desktopAnswerProvesPairing({}, { status: 422 }),
		false,
		"a request the schema refused was never sent, so it proves nothing",
	);
});

// ---------------------------------------------------------------------------
// The media relay's refusal ladder, main-process side. Every packaged app
// reaches media through this module (`requestDesktopMediaOutcome`), and the
// reading it does is what the renderer's `mediaError` sentence is built from -
// so both the i18n envelope and the two older shapes are driven against a real
// loopback here, not a restatement of the parsing.

test("main reads a media refusal's {code,params,text} envelope: text forwarded, declared codes first", async () => {
	const answers = [];
	const server = createServer((_req, res) => {
		const answer = answers.shift();
		res.writeHead(answer.status, { "content-type": "application/json" });
		res.end(JSON.stringify(answer.payload));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		// The core's i18n envelope on a route outside the desktop plane.
		answers.push({
			status: 422,
			payload: {
				detail: {
					code: "wire.errors.media_refused",
					params: { provider: "openai" },
					text: "The voice provider refused the request.",
				},
			},
		});
		const envelope = await requestDesktopMediaOutcome(
			{ op: "speech.create", request: { text: "hello" } },
			null,
			base,
			"token",
		);
		assert.equal(envelope.response.kind, "error");
		if (envelope.response.kind !== "error") return;
		assert.equal(
			envelope.response.detail,
			"The voice provider refused the request.",
			"the envelope's text is what the relay forwards",
		);

		// A DECLARED code from the desktop vocabulary wins over the status.
		answers.push({
			status: 503,
			payload: {
				detail: {
					code: "pairing.plane-closed",
					params: {},
					text: "Custom shut sentence.",
				},
			},
		});
		const declared = await requestDesktopMediaOutcome(
			{
				op: "sessions.attachment",
				sessionId: "123456abcdef",
				digest: "a".repeat(32),
			},
			null,
			base,
			"token",
		);
		assert.equal(declared.response.kind, "error");
		if (declared.response.kind !== "error") return;
		assert.equal(declared.response.detail, "Custom shut sentence.");
		assert.equal(declared.response.code, DESKTOP_REFUSAL_CODE.planeClosed);

		/*
		 * The fallback half of the declared-code precedence (review round 1,
		 * NIT-2): a declared code that is NOT this app's vocabulary must not be
		 * echoed and must not erase the status-derived one - the route+status
		 * that would map still does.
		 */
		answers.push({
			status: 503,
			payload: {
				detail: {
					code: "wire.errors.media_refused",
					params: {},
					text: "A refused media sentence.",
				},
			},
		});
		const nonVocabulary = await requestDesktopMediaOutcome(
			{
				op: "sessions.attachment",
				sessionId: "123456abcdef",
				digest: "a".repeat(32),
			},
			null,
			base,
			"token",
		);
		assert.equal(nonVocabulary.response.kind, "error");
		if (nonVocabulary.response.kind !== "error") return;
		assert.equal(nonVocabulary.response.detail, "A refused media sentence.");
		assert.equal(
			nonVocabulary.response.code,
			DESKTOP_REFUSAL_CODE.planeClosed,
			"a non-vocabulary declared code falls back to the status-derived one",
		);

		// The oldest shape: one prose string, code still status-derived.
		answers.push({ status: 503, payload: { detail: "not your token" } });
		const legacy = await requestDesktopMediaOutcome(
			{
				op: "sessions.attachment",
				sessionId: "123456abcdef",
				digest: "a".repeat(32),
			},
			null,
			base,
			"token",
		);
		assert.equal(legacy.response.kind, "error");
		if (legacy.response.kind !== "error") return;
		assert.equal(legacy.response.detail, "not your token");
		assert.equal(legacy.response.code, DESKTOP_REFUSAL_CODE.planeClosed);
	} finally {
		server.close();
	}
});

test("the stream-subscribe IPC forwards the complete peer-source declaration, and refuses a non-boolean", async () => {
	/*
	 * THE IPC HALF OF THE DECLARATION, beside the three transports' cells: the
	 * renderer hands `peerJournalSource` through the same strict gate as
	 * `journalOrder`, and the relay it reaches must receive it as a BOOLEAN
	 * (a coerced string would sail past this boundary and be silently dropped
	 * by the relay's own `=== true`). The refusal arm is the same boundary's
	 * negative control, one field over from the existing journal-order cases.
	 */
	globalThis.__desktopHandlers = new Map();
	const frame = { url: "file:///app/index.html" };
	const contents = { mainFrame: frame };
	const owner = { webContents: contents, isDestroyed: () => false };
	const seen = [];
	const relay = {
		subscribe: (args) => {
			seen.push(args);
			return { streamId: "stream-1" };
		},
		unsubscribe: () => {},
	};
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async () => ({ status: 200, body: { result: {} } }),
		() => relay,
	);
	const subscribe = globalThis.__desktopHandlers.get(
		"desktop-stream-subscribe",
	);
	const event = { sender: contents, senderFrame: frame };
	assert.deepEqual(
		await subscribe(event, {
			sessionId: "aaaaaaaaaaaa",
			journalOrder: true,
			orderIds: ["a"],
			peerJournalSource: true,
			inlineUi: true,
		}),
		{ streamId: "stream-1" },
	);
	assert.equal(seen[0].peerJournalSource, true);
	assert.equal(seen[0].journalOrder, true);
	assert.equal(seen[0].inlineUi, true);
	assert.throws(
		() => subscribe(event, { sessionId: "aaaaaaaaaaaa", inlineUi: "1" }),
		/Invalid stream subscription/,
	);
	assert.throws(
		() =>
			subscribe(event, { sessionId: "aaaaaaaaaaaa", peerJournalSource: "1" }),
		/Invalid stream subscription/,
	);
	assert.equal(seen.length, 1, "a refused declaration never reaches the relay");
});

test("team_bridge.conversations.members.add matches the desktop route's body shape", () => {
	// The route takes the member array AS the body and tenant_id as a query
	// parameter. Wrapping both in an object (the original mapping) answered 422
	// before the handler ran; this pins the wire shape the route actually reads.
	const endpoint = jobsCancelEndpoint({
		op: "team_bridge.conversations.members.add",
		conversation_id: "bcv_abc12345",
		tenant_id: "tnt_1",
		members: [{ account_id: "acc_b", kind: "human", display_label: "Bea" }],
	});
	assert.equal(endpoint.method, "POST");
	assert.equal(
		endpoint.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/members?tenant_id=tnt_1",
	);
	assert.deepEqual(endpoint.body, [
		{ account_id: "acc_b", kind: "human", display_label: "Bea" },
	]);
});

test("team_bridge account-scoped reads map scope=account and page on cursor", () => {
	/*
	 * The renderer's All organizations view sends `scope: "account"` through the
	 * desktop op. Before the op schema accepted it, the strict member answered 422
	 * `Invalid desktop operation.` before any HTTP, so the default view and the
	 * sidebar badge could never load. These pin the wire shape the route reads:
	 * the account page pages on `cursor`, while `before` belongs to a tenant page.
	 */
	// The op schema admits the account scope before the endpoint sees it; a
	// strict member that omits it is the 422 this test exists to prevent.
	assert.equal(
		jobsCancelSchema.parse({ op: "team_bridge.unread", scope: "account" })
			.scope,
		"account",
	);
	assert.equal(
		jobsCancelSchema.parse({
			op: "team_bridge.conversations.list",
			scope: "account",
		}).scope,
		"account",
	);

	const list = jobsCancelEndpoint({
		op: "team_bridge.conversations.list",
		scope: "account",
		limit: 20,
		cursor: "cursor_1",
	});
	assert.equal(list.method, "GET");
	assert.equal(
		list.path,
		"/v1/desktop/team-bridge/conversations?scope=account&limit=20&cursor=cursor_1",
	);

	// The tenant page keeps its own `before`; the two paging parameters are not
	// interchangeable.
	const tenantPage = jobsCancelEndpoint({
		op: "team_bridge.conversations.list",
		tenant_id: "tnt_1",
		before: "before_1",
	});
	assert.equal(
		tenantPage.path,
		"/v1/desktop/team-bridge/conversations?tenant_id=tnt_1&before=before_1",
	);

	const unread = jobsCancelEndpoint({
		op: "team_bridge.unread",
		scope: "account",
	});
	assert.equal(unread.method, "GET");
	assert.equal(unread.path, "/v1/desktop/team-bridge/unread?scope=account");

	// The tenant read keeps its existing shape; the two forms are alternatives.
	const tenant = jobsCancelEndpoint({
		op: "team_bridge.unread",
		tenant_id: "tnt_1",
	});
	assert.equal(tenant.path, "/v1/desktop/team-bridge/unread?tenant_id=tnt_1");

	// The account scope is never a tenant selector: both together are refused
	// at the same boundary, as the route refuses them.
	assert.throws(
		() =>
			jobsCancelSchema.parse({
				op: "team_bridge.unread",
				scope: "account",
				tenant_id: "tnt_1",
			}),
		{ message: /An account-scoped read cannot name a tenant/ },
	);
	assert.throws(
		() =>
			jobsCancelSchema.parse({
				op: "team_bridge.conversations.list",
				scope: "account",
				tenant_id: "tnt_1",
			}),
		{ message: /An account-scoped read cannot name a tenant/ },
	);
	// `before` beside the account scope is the request shape the route refuses;
	// the op boundary refuses it too, and the test names the rule rather than
	// accepting any throw.
	assert.throws(
		() =>
			jobsCancelSchema.parse({
				op: "team_bridge.conversations.list",
				scope: "account",
				before: "before_1",
			}),
		{ message: /An account-scoped page uses cursor, not before/ },
	);
});

test("team_bridge directory is tenant-scoped and status is the shared status route", () => {
	/*
	 * The directory slice's two reads. `directory` names its tenant in the QUERY
	 * and refuses an op without one: there is no account-wide directory in this
	 * client, so a missing tenant must be a 422 at this boundary rather than a
	 * server-default organization the reader never chose. `status` is the
	 * existing status payload under the bridge namespace; an absent boundary is
	 * no query at all, not the literal "undefined" the sibling settings op
	 * emits when its boundary is missing.
	 */
	assert.throws(() => jobsCancelSchema.parse({ op: "team_bridge.directory" }));
	const directory = jobsCancelEndpoint({
		op: "team_bridge.directory",
		tenant_id: "tnt_1",
	});
	assert.equal(directory.method, "GET");
	assert.equal(
		directory.path,
		"/v1/desktop/team-bridge/directory?tenant_id=tnt_1",
	);
	// The tenant is an encoded query VALUE: a crafted id cannot add a second
	// parameter or a path segment.
	const crafted = jobsCancelEndpoint({
		op: "team_bridge.directory",
		tenant_id: "tnt_1&scope=account",
	});
	assert.equal(
		crafted.path,
		"/v1/desktop/team-bridge/directory?tenant_id=tnt_1%26scope%3Daccount",
	);

	const status = jobsCancelEndpoint({
		op: "team_bridge.status",
		boundary: "surface_open",
	});
	assert.equal(status.method, "GET");
	assert.equal(
		status.path,
		"/v1/desktop/team-bridge/status?boundary=surface_open",
	);
	const bareStatus = jobsCancelEndpoint({ op: "team_bridge.status" });
	assert.equal(bareStatus.path, "/v1/desktop/team-bridge/status");
});

test("team_bridge join adds the caller and notify rides the read route", () => {
	/*
	 * The discoverable-channel slice (agent-server #148) has two writes this
	 * client owns. Join is the conversation domain's own POST .../join, with the
	 * row's tenant in the body: in the merged view the rail scope is "all", so a
	 * join that named no organization would be resolved by the server's default
	 * — the one way a row could be joined under the wrong tenant.
	 *
	 * Notify is a field on the READ route, not a separate route. The op therefore
	 * sends `notify` and no `seq`: choosing a preference must never advance the
	 * cursor, and the body shape this test pins is exactly what the route reads.
	 */
	const join = jobsCancelEndpoint({
		op: "team_bridge.conversations.join",
		conversation_id: "bcv_abc12345",
		tenant_id: "tnt_2",
	});
	assert.equal(join.method, "POST");
	assert.equal(
		join.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/join",
	);
	assert.deepEqual(join.body, { tenant_id: "tnt_2" });

	const noTenant = jobsCancelEndpoint({
		op: "team_bridge.conversations.join",
		conversation_id: "bcv_abc12345",
	});
	assert.equal(noTenant.body, undefined);

	const notify = jobsCancelEndpoint({
		op: "team_bridge.conversations.notify",
		conversation_id: "bcv_abc12345",
		tenant_id: "tnt_2",
		notify: "mention",
	});
	assert.equal(notify.method, "POST");
	assert.equal(
		notify.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/read",
	);
	assert.deepEqual(notify.body, { tenant_id: "tnt_2", notify: "mention" });
	assert.equal(
		"seq" in notify.body,
		false,
		"a preference write carries no seq",
	);
	assert.equal(
		"muted" in notify.body,
		false,
		"the legacy flag is not sent beside notify",
	);

	// The closed set is the op boundary's, so a typo cannot reach the route.
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "team_bridge.conversations.notify",
			conversation_id: "bcv_abc12345",
			notify: "loud",
		}),
	);
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "team_bridge.conversations.notify",
			conversation_id: "bcv_abc12345",
		}),
	);
});

test("team_bridge agent_notify: the owner's agent level is a PUT on the runtime's agent-notify route", () => {
	/*
	 * Wake-on-every-message: the runtime resolves the owner's agent endpoint, so
	 * the body carries only the level and the owner receipt, never an endpoint id
	 * or a read-cursor `seq`.
	 */
	const write = jobsCancelEndpoint(
		jobsCancelSchema.parse({
			op: "team_bridge.conversations.agent_notify",
			expected_account_id: "acct_1",
			conversation_id: "bcv_abc12345",
			tenant_id: "tnt_2",
			notify: "mute",
		}),
	);
	assert.equal(write.method, "PUT");
	assert.equal(
		write.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/agent-notify",
	);
	assert.deepEqual(write.body, {
		expected_account_id: "acct_1",
		tenant_id: "tnt_2",
		notify: "mute",
	});
	for (const bad of [
		{ notify: "loud" },
		{ notify: undefined },
		{ notify: "all", endpoint_id: "ep_1" },
	])
		assert.throws(() =>
			jobsCancelSchema.parse({
				op: "team_bridge.conversations.agent_notify",
				conversation_id: "bcv_abc12345",
				...bad,
			}),
		);
});

test("team_bridge archive: the list takes a closed status and delete is a DELETE on the conversation", () => {
	/*
	 * Archive -> view archived -> permanent delete (agent-server radient-ml/agent-server#219,
	 * local-operator #3005). The list's `status` is sent ONLY when asked, so the
	 * default request is byte-identical to the one an older server already
	 * answers. Delete is a DELETE on the conversation itself, not an action
	 * on the lifecycle POST: a method that cannot be reached by mistyping an
	 * `action`, and one the route's own owner-receipt guard covers.
	 */
	const live = jobsCancelEndpoint(
		desktopRequestSchema.parse({
			op: "team_bridge.conversations.list",
			tenant_id: "tnt_2",
		}),
	);
	assert.equal(
		live.path,
		"/v1/desktop/team-bridge/conversations?tenant_id=tnt_2",
	);

	const archived = jobsCancelEndpoint(
		desktopRequestSchema.parse({
			op: "team_bridge.conversations.list",
			scope: "account",
			status: "archived",
		}),
	);
	assert.equal(archived.method, "GET");
	assert.equal(
		archived.path,
		"/v1/desktop/team-bridge/conversations?scope=account&status=archived",
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "team_bridge.conversations.list",
			status: "deleted",
		}).success,
		false,
		"status is a closed set at the op boundary",
	);

	const del = jobsCancelEndpoint(
		desktopRequestSchema.parse({
			op: "team_bridge.conversations.delete",
			conversation_id: "bcv_abc12345",
			tenant_id: "tnt_2",
			expected_account_id: "acc_a",
		}),
	);
	assert.equal(del.method, "DELETE");
	assert.equal(
		del.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345?tenant_id=tnt_2&expected_account_id=acc_a",
	);
	assert.equal(del.body, undefined, "a delete carries no body");
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "team_bridge.conversations.lifecycle",
			conversation_id: "bcv_abc12345",
			action: "delete",
		}).success,
		false,
		"delete is not a lifecycle action",
	);
});

test("team_bridge rename: POST .../rename with the owner receipt in the body beside the name and an empty query", () => {
	/*
	 * Unlike the bodyless lifecycle/delete ops (receipt in the query via
	 * conversationOwnerQuery), rename carries a body, so the daemon's
	 * ConversationRenameIn (local-operator #4368) reads tenant_id and
	 * expected_account_id from the BODY and refuses 422 if either appears in the
	 * query. A query receipt would therefore fail every guarded rename; this pins
	 * the placement so a later "make it match archive" edit cannot regress it.
	 */
	const route = jobsCancelEndpoint(
		desktopRequestSchema.parse({
			op: "team_bridge.conversations.rename",
			conversation_id: "bcv_abc12345",
			name: "  launch-crew ",
			tenant_id: "tnt_2",
			expected_account_id: "acc_a",
		}),
	);
	assert.equal(route.method, "POST");
	assert.equal(
		route.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/rename",
		"no query string: the daemon refuses a query receipt on rename",
	);
	assert.equal(route.path.includes("?"), false);
	assert.deepEqual(
		route.body,
		{
			name: "launch-crew",
			tenant_id: "tnt_2",
			expected_account_id: "acc_a",
		},
		"name trimmed at the boundary; receipt in the body",
	);
	const bare = jobsCancelEndpoint(
		desktopRequestSchema.parse({
			op: "team_bridge.conversations.rename",
			conversation_id: "bcv_abc12345",
			name: "x",
		}),
	);
	assert.equal(
		bare.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/rename",
	);
	assert.deepEqual(
		bare.body,
		{ name: "x" },
		"no receipt keys when none was captured",
	);
	const parse = (name) =>
		desktopRequestSchema.safeParse({
			op: "team_bridge.conversations.rename",
			conversation_id: "bcv_abc12345",
			name,
		}).success;
	assert.equal(parse("   "), false, "blank after trim is refused");
	assert.equal(
		parse("🚀".repeat(64)),
		true,
		"64 code points (128 UTF-16 units)",
	);
	assert.equal(parse("🚀".repeat(65)), false, "65 code points");
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "team_bridge.conversations.rename",
			conversation_id: "bcv_abc12345",
			name: "x",
			topic: "y",
		}).success,
		false,
		"strict: no other field rides along",
	);
});

test("team_bridge threads: replies maps to the replies route and send carries thread_root_id", () => {
	/*
	 * Threads (agent-server #164, local-operator #2757). The replies op reads
	 * one thread FORWARD (inclusive after_seq), and the send op forwards
	 * thread_root_id only when set, so a channel-level post's body is byte-for-
	 * byte what it was before threads and an older runtime never sees the key.
	 */
	const replies = jobsCancelEndpoint(
		jobsCancelSchema.parse({
			op: "team_bridge.messages.replies",
			conversation_id: "bcv_abc12345",
			message_id: "bcmsg_root0001",
			expected_account_id: "acct_1",
			tenant_id: "tnt_2",
			limit: 50,
			after_seq: 7,
		}),
	);
	assert.equal(replies.method, "GET");
	assert.equal(
		replies.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/messages/bcmsg_root0001/replies?expected_account_id=acct_1&tenant_id=tnt_2&limit=50&after_seq=7",
	);
	/*
	 * Since 29c1bf919ee a thread read binds to the captured account and its
	 * tenant (local-operator #3149's required receipts), so there is no longer a
	 * bare, query-less replies read: each receipt missing on its own is refused
	 * before any HTTP, rather than reaching the hub as whoever signs in next.
	 */
	const thread = {
		op: "team_bridge.messages.replies",
		conversation_id: "bcv_abc12345",
		message_id: "bcmsg_root0001",
		expected_account_id: "acct_1",
		tenant_id: "tnt_2",
	};
	for (const receipt of ["expected_account_id", "tenant_id"]) {
		const { [receipt]: _dropped, ...withoutReceipt } = thread;
		assert.throws(
			() => jobsCancelSchema.parse(withoutReceipt),
			new RegExp(`"${receipt}"`),
		);
	}
	// Newest-first thread paging forwards its exclusive older cursor without
	// inventing a forward cursor; strict validation still rejects invalid keys.
	const older = jobsCancelEndpoint(
		jobsCancelSchema.parse({ ...thread, before_seq: 3, order: "desc" }),
	);
	assert.equal(older.method, "GET");
	assert.equal(
		older.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/messages/bcmsg_root0001/replies?expected_account_id=acct_1&tenant_id=tnt_2&before_seq=3&order=desc",
	);
	assert.equal(
		new URL(older.path, "https://example.invalid").searchParams.has(
			"after_seq",
		),
		false,
	);
	assert.throws(() => jobsCancelSchema.parse({ ...thread, before_seq: 0 }));
	assert.throws(() => jobsCancelSchema.parse({ ...thread, after_seq: -1 }));
	assert.throws(() => jobsCancelSchema.parse({ ...thread, unknown_key: true }));

	for (const [op, expectedPath] of [
		[
			"team_bridge.messages.get",
			"/v1/desktop/team-bridge/conversations/bcv_abc12345/messages/bcmsg_reply0001?expected_account_id=acct_1&tenant_id=tnt_2",
		],
		[
			"team_bridge.owner_audit.message",
			"/v1/desktop/team-bridge/owner-audit/conversations/bcv_abc12345/messages/bcmsg_reply0001?expected_account_id=acct_1&tenant_id=tnt_2",
		],
	]) {
		const lookupInput = {
			op,
			conversation_id: "bcv_abc12345",
			message_id: "bcmsg_reply0001",
			expected_account_id: "acct_1",
			tenant_id: "tnt_2",
		};
		const lookup = jobsCancelEndpoint(jobsCancelSchema.parse(lookupInput));
		assert.equal(lookup.method, "GET");
		assert.equal(lookup.path, expectedPath);
		for (const receipt of ["expected_account_id", "tenant_id"]) {
			const { [receipt]: _dropped, ...withoutReceipt } = lookupInput;
			assert.throws(
				() => jobsCancelSchema.parse(withoutReceipt),
				new RegExp(`"${receipt}"`),
			);
		}
		assert.throws(() =>
			jobsCancelSchema.parse({ ...lookupInput, unknown_key: true }),
		);
	}

	const reply = jobsCancelEndpoint(
		jobsCancelSchema.parse({
			op: "team_bridge.messages.send",
			conversation_id: "bcv_abc12345",
			expected_account_id: "acct_1",
			tenant_id: "tnt_2",
			client_ref: "ref-1",
			body: "on it",
			thread_root_id: "bcmsg_root0001",
		}),
	);
	assert.deepEqual(reply.body, {
		expected_account_id: "acct_1",
		tenant_id: "tnt_2",
		client_ref: "ref-1",
		body: "on it",
		thread_root_id: "bcmsg_root0001",
	});
	// A threaded send without the captured account is refused by the union, so
	// a caller cannot forget the receipt and post the reply as someone else.
	assert.throws(
		() =>
			jobsCancelSchema.parse({
				op: "team_bridge.messages.send",
				conversation_id: "bcv_abc12345",
				tenant_id: "tnt_2",
				client_ref: "ref-1",
				body: "on it",
				thread_root_id: "bcmsg_root0001",
			}),
		/Thread replies require the captured account/,
	);
	const plain = jobsCancelEndpoint({
		op: "team_bridge.messages.send",
		conversation_id: "bcv_abc12345",
		client_ref: "ref-2",
		body: "hi",
	});
	assert.equal("thread_root_id" in plain.body, false);
	/*
	 * STRUCTURED @-MENTIONS (local-operator #3204's `MentionIn`). Forwarded
	 * verbatim when present; ABSENT, not `[]`, when the composer has none, so a
	 * backend without `team_bridge_send_mentions` sees the pre-mention body.
	 */
	assert.equal("mentions" in plain.body, false);
	const mentioned = jobsCancelEndpoint(
		jobsCancelSchema.parse({
			op: "team_bridge.messages.send",
			conversation_id: "bcv_abc12345",
			client_ref: "ref-3",
			body: "@Ben Tran @Aida (Ben Tran) look",
			mentions: [
				{ kind: "human", account_id: "acct_ben" },
				{ kind: "agent", account_id: "acct_ben", endpoint_id: "bep_aida" },
			],
		}),
	);
	assert.deepEqual(mentioned.body.mentions, [
		{ kind: "human", account_id: "acct_ben" },
		{ kind: "agent", account_id: "acct_ben", endpoint_id: "bep_aida" },
	]);
	const emptyMentions = jobsCancelEndpoint(
		jobsCancelSchema.parse({
			op: "team_bridge.messages.send",
			conversation_id: "bcv_abc12345",
			client_ref: "ref-4",
			body: "hi",
			mentions: [],
		}),
	);
	assert.equal("mentions" in emptyMentions.body, false);
	// Duplicates and unknown row fields fail here, not as a remote 422.
	assert.throws(
		() =>
			jobsCancelSchema.parse({
				op: "team_bridge.messages.send",
				conversation_id: "bcv_abc12345",
				client_ref: "ref-5",
				body: "hi",
				mentions: [
					{ kind: "human", account_id: "acct_ben" },
					{ kind: "human", account_id: "acct_ben" },
				],
			}),
		/Duplicate mention/,
	);
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "team_bridge.messages.send",
			conversation_id: "bcv_abc12345",
			client_ref: "ref-6",
			body: "hi",
			mentions: [{ kind: "human", account_id: "acct_ben", label: "Ben" }],
		}),
	);
	assert.throws(() =>
		jobsCancelSchema.parse({
			op: "team_bridge.messages.send",
			conversation_id: "bcv_abc12345",
			client_ref: "ref-7",
			body: "hi",
			mentions: [{ kind: "channel", account_id: "acct_ben" }],
		}),
	);
});

test("a bulk Undo is admitted from a background window while real receipts stay gated", async () => {
	// THE INVERSE MUST NOT BE STRICTER THAN THE ACTION (QA round 1, Q-1). This
	// test asserted the opposite until the round that found the defect, and that
	// assertion is part of why it survived review: the Undo on a bulk dismissal
	// rides `notifications.read` (a gated op) while the dismissal it inverts rides
	// `notifications.dismiss` (deliberately ungated). So the gesture could be
	// performed from a background window and then not taken back - measured as a
	// real press on the receipt's own Undo leaving every row dismissed and
	// sending no request at all.
	//
	// The undo carries no seen-claim: it names no row as seen, carries no content,
	// and can only revert the journal its own token identifies. That claim is made
	// by the read WHICH SET the state, still asserted gated below on this same
	// sender and these same background states.
	const request = desktopRequestSchema.parse({
		op: "notifications.read",
		verb: "undo",
		target: { operationToken: "fixture-journal" },
	});
	const calls = [];
	const state = { visible: false, minimized: false, focused: false };
	const guarded = guardForegroundReceipts(
		() => ({
			isDestroyed: () => false,
			isVisible: () => state.visible,
			isMinimized: () => state.minimized,
			isFocused: () => state.focused,
		}),
		async (input) => {
			calls.push(input);
			return { status: 200, body: { result: {} } };
		},
	);
	for (const background of [
		{ visible: false, minimized: false, focused: true },
		{ visible: true, minimized: true, focused: true },
		{ visible: true, minimized: false, focused: false },
	]) {
		Object.assign(state, background);
		await guarded(request);
	}
	assert.equal(
		calls.length,
		3,
		"the Undo must reach transport from every background window state",
	);
	/*
	 * The gate itself is intact, on this same augmented sender and these same
	 * background states: the read that SETS read state is the seen-claim.
	 */
	const read = desktopRequestSchema.parse({
		op: "notifications.read",
		verb: "read",
		target: { items: [{ id: "n_aaaaaaaaaaaaaaaa", revision: 1 }] },
	});
	for (const background of [
		{ visible: false, minimized: false, focused: true },
		{ visible: true, minimized: true, focused: true },
		{ visible: true, minimized: false, focused: false },
	]) {
		Object.assign(state, background);
		await assert.rejects(
			() => guarded(read),
			(error) => error.message.includes("foreground"),
		);
	}
	await assert.rejects(
		() =>
			guarded({
				op: "sessions.seen",
				sessionId: "123456abcdef",
				completionToken: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			}),
		/foreground/,
	);
	assert.equal(
		calls.length,
		3,
		"nothing but the Undo reached transport from a background window",
	);
	assert.equal(
		desktopRequestSchema.safeParse({ ...request, op: "notifications.dismiss" })
			.success,
		false,
		"the unguarded IPC operation cannot carry a journal Undo",
	);
	Object.assign(state, { visible: true, minimized: false, focused: true });
	await guarded(read);
	assert.equal(
		calls.length,
		4,
		"mock native state positive; NOT real native foreground evidence",
	);
	assert.deepEqual(desktopEndpoint(request).body, {
		op: "undo",
		operation_token: "fixture-journal",
	});
});

test("a failing contract assertion renders a bounded diagnostic, never the data: bundle", async () => {
	/*
	 * Regression guard for the 11,920,277-byte line: a failure inside a bundled
	 * module must stay readable in a CI shard log whose per-line ceiling is
	 * 1 MiB (`ci-log-guard.mjs --max-line-bytes 1048576`). The broken case is
	 * the one that produced that line - a thread read missing its captured
	 * account, rejected by the shipped schema from inside the bundle - rendered
	 * the way the test runner renders it (`inspect`, which carries the stack).
	 *
	 * The raw import is the negative control: without it, a bound that held
	 * because the stack happened to omit bundle frames would pass vacuously. It
	 * must show the payload; the labelled import must not.
	 */
	const contractOnly = await build({
		stdin: {
			contents:
				'export { desktopRequestSchema } from "./src/shared/desktop-contract";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
	});
	const broken = {
		op: "team_bridge.messages.replies",
		conversation_id: "bcv_abc12345",
		message_id: "bcmsg_root0001",
		tenant_id: "tnt_2",
	};
	const rendered = (schema) => {
		try {
			schema.parse(broken);
		} catch (error) {
			return inspect(error);
		}
		assert.fail("the receipt-less thread read must be refused");
	};
	const raw = await import(
		`data:text/javascript;base64,${Buffer.from(contractOnly.outputFiles[0].text).toString("base64")}`
	);
	const rawOutput = rendered(raw.desktopRequestSchema);
	assert.ok(
		rawOutput.includes("data:text/javascript;base64,"),
		"control: an unlabelled bundle's frames carry the data: URL",
	);
	const labelled = await importBundle(
		contractOnly,
		"desktop-contract.test.guard-bundle.mjs",
	);
	const output = rendered(labelled.desktopRequestSchema);
	assert.match(output, /expected_account_id/);
	assert.match(output, /desktop-contract\.test\.guard-bundle\.mjs:\d+:\d+/);
	assert.equal(output.includes("data:"), false);
	const bytes = Buffer.byteLength(output);
	assert.ok(
		bytes < 64 * 1024,
		`failure rendering is ${bytes} bytes; the raw control was ${Buffer.byteLength(rawOutput)}`,
	);
});

test("a usage reset names an account and carries a client-minted UUID", () => {
	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const parses = (credentialRef) =>
		desktopRequestSchema.safeParse({
			op: "usage.reset",
			provider: "openai",
			credentialRef,
			redeemRequestId: requestId,
		}).success;
	/*
	 * EVERY SHAPE THE BACKEND PUBLISHES, because this fixture used to be the one
	 * string the tests invented ("cred-7") rather than the two forms the backend
	 * sends: `_credential_ref` answers the row's `identity_key` when it has one
	 * (an email, an org/account/project id, or `radient-account:[...]`) and
	 * `cred:<row id>` when it does not. A character class narrow enough to refuse
	 * the colon or the `@` rejected every REAL ref, so the request never left the
	 * renderer and the panel reported an unknown fate for a credit that was never
	 * offered (review round 1, B1). The bound is the route's own
	 * `max_length=128`, and nothing shorter.
	 */
	for (const ref of [
		"cred:7",
		"me@example.com",
		"org_01J8Z3K4",
		"radient-account:[sub=a1b2]",
	]) {
		assert.equal(parses(ref), true, `${ref} is a real credential ref`);
	}
	assert.equal(parses("x".repeat(128)), true, "the route's own bound is 128");
	assert.equal(parses("x".repeat(129)), false, "129 is past the route's bound");
	assert.equal(parses(""), false, "an empty ref is not an identifier");
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "usage.reset",
			provider: "openai",
			identity: "me@example.com",
			redeemRequestId: requestId,
		}).success,
		true,
		"the backend's compatibility arm: identity alone names the account",
	);
	/*
	 * Neither identifier: refused HERE as well as in the backend's body model, so
	 * the app never sends the one request shape whose only possible answer is a
	 * `refused` verdict about a spend it never attempted.
	 */
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "usage.reset",
			provider: "openai",
			redeemRequestId: requestId,
		}).success,
		false,
	);
	/*
	 * The id is the vendor's idempotency key, so it has to be a UUID rather than
	 * any string a caller happened to hold: a free-form label would let a "retry"
	 * carry a different key and spend a second credit.
	 */
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "usage.reset",
			provider: "openai",
			credentialRef: "cred:7",
			redeemRequestId: "retry-1",
		}).success,
		false,
	);
});

/*
 * Amazon Bedrock's AWS panel ops (bedrock design §7 routes 3-6): each reaches
 * exactly its route with the backend's snake_case body, and the bounds that
 * keep a Region out of a hostname and a profile name inside its `[profile …]`
 * line refuse before any HTTP happens.
 */
test("bedrock AWS panel ops reach their routes and refuse malformed connections", async () => {
	const accessKeyId = ["AKIA", "SYNTHETIC", "0000000"].join("");
	for (const [request, path, method, body] of [
		[{ op: "auth.bedrock.context" }, "/v1/auth/providers/bedrock/aws", "GET"],
		[
			{
				op: "auth.bedrock.connect",
				connection: {
					method: "profile",
					profile: "acme.dev",
					region: "us-west-2",
				},
			},
			"/v1/auth/providers/bedrock/connection",
			"PUT",
			{ method: "profile", profile: "acme.dev", region: "us-west-2" },
		],
		[
			{
				op: "auth.bedrock.connect",
				connection: {
					method: "access_key",
					region: "eu-central-1",
					access_key_id: accessKeyId,
					secret_access_key: "synthetic-secret",
					session_token: null,
				},
			},
			"/v1/auth/providers/bedrock/connection",
			"PUT",
			{
				method: "access_key",
				region: "eu-central-1",
				access_key_id: accessKeyId,
				secret_access_key: "synthetic-secret",
				session_token: null,
			},
		],
		[
			{
				op: "auth.bedrock.connect",
				connection: { method: "ambient", region: null },
			},
			"/v1/auth/providers/bedrock/connection",
			"PUT",
			{ method: "ambient", region: null },
		],
		[
			{ op: "auth.bedrock.ssoLogin", profile: "acme-dev-sso" },
			"/v1/auth/providers/bedrock/sso-login",
			"POST",
			{ profile: "acme-dev-sso" },
		],
		[
			{ op: "auth.bedrock.check", credentialId: 12 },
			"/v1/auth/providers/bedrock/check",
			"POST",
			{ credential_id: 12 },
		],
	]) {
		const response = await requestDesktop(request, url, token);
		assert.equal(response.status, 200, request.op);
		const last = seen.at(-1);
		assert.equal(last.path, path);
		assert.equal(last.method, method);
		if (body) assert.deepEqual(JSON.parse(last.body), body);
	}

	const count = seen.length;
	for (const request of [
		// A Region that would rewrite the hostname.
		{
			op: "auth.bedrock.connect",
			connection: {
				method: "api_key",
				region: "evil.example/",
				api_key: "secret",
			},
		},
		// A profile name escaping its config section.
		{
			op: "auth.bedrock.connect",
			connection: {
				method: "profile",
				profile: "dev]\n[x",
				region: "us-east-1",
			},
		},
		// Unknown method, and an extra key on a strict arm.
		{
			op: "auth.bedrock.connect",
			connection: { method: "imds", region: "us-east-1" },
		},
		{
			op: "auth.bedrock.connect",
			connection: { method: "ambient", region: null, api_key: "secret" },
		},
		// Access key pair missing its secret.
		{
			op: "auth.bedrock.connect",
			connection: {
				method: "access_key",
				region: "us-east-1",
				access_key_id: accessKeyId,
				session_token: null,
			},
		},
		{ op: "auth.bedrock.ssoLogin", profile: "" },
		{ op: "auth.bedrock.check", credentialId: 0 },
	]) {
		const response = await requestDesktop(request, url, token);
		assert.equal(response.status, 422, JSON.stringify(request));
		assert.ok(!JSON.stringify(response).includes("secret"));
	}
	assert.equal(seen.length, count);
});

/*
 * Review round 1, R4: Bedrock's connect and check wait on AWS twice - a
 * credential resolve capped at 15 s (`CREDENTIAL_TIMEOUT_S`) and a probe whose
 * 15 s httpx timeout bounds each of its four phases - so the daemon's bounded
 * worst case is 75 s before it stores the row. The transport must wait longer
 * than that, or it reports a deadline for a connect the backend then saves.
 */
test("bedrock connect and check wait longer than the daemon's bounded worst case", () => {
	const daemonWorstCaseMs = (15 + 4 * 15) * 1000;
	for (const op of ["auth.bedrock.connect", "auth.bedrock.check"]) {
		assert.ok(
			desktopRequestDeadlineMs(op) > daemonWorstCaseMs,
			`${op}: ${desktopRequestDeadlineMs(op)} ms`,
		);
	}
	// The context read and the SSO start answer without waiting on AWS.
	assert.equal(desktopRequestDeadlineMs("auth.bedrock.context"), 20000);
});

test("guard false-positive remote writes use the 90 s write budget while local get keeps 20 s read-only", () => {
	assert.equal(desktopRequestDeadlineMs("guard.workFalsePositive.get"), 20000);
	const readDetail = desktopRequestDeadlineDetail(
		"guard.workFalsePositive.get",
		20000,
	);
	assert.equal(readDetail.code, DESKTOP_DEADLINE_EXCEEDED_CODE);
	assert.match(readDetail.message, /20 seconds/);
	assert.match(readDetail.message, /Nothing was read/);

	for (const op of [
		"guard.workFalsePositive.offer",
		"guard.workFalsePositive.accept",
		"guard.workFalsePositive.withdraw",
	]) {
		assert.equal(desktopRequestDeadlineMs(op), 90000, op);
		const detail = desktopRequestDeadlineDetail(op, 90000);
		assert.equal(detail.code, DESKTOP_DEADLINE_EXCEEDED_CODE, op);
		assert.match(detail.message, /90 seconds/, op);
		assert.match(detail.message, /may or may not have reached the server/, op);
		assert.doesNotMatch(detail.message, /Nothing was read/, op);
	}
});

test("sessions.get orderOnly pairs strictly with journalOrder and serializes before order_ids", () => {
	const sessionId = "aaaaaaaaaaaa";
	const paired = jobsCancelSchema.parse({
		op: "sessions.get",
		sessionId,
		journalOrder: true,
		orderOnly: true,
		orderIds: ["entry-a", "entry-b"],
	});
	const pairedPath = desktopEndpoint(paired).path;
	assert.equal(
		pairedPath,
		`/v1/desktop/sessions/${sessionId}?journal_order=1&order_only=1&order_ids=entry-a&order_ids=entry-b`,
	);
	assert.ok(
		pairedPath.indexOf("journal_order=1&order_only=1") <
			pairedPath.indexOf("order_ids="),
		pairedPath,
	);

	// Non-boolean orderOnly is rejected by the strict schema.
	for (const bad of [1, "1", "true", null]) {
		assert.equal(
			jobsCancelSchema.safeParse({
				op: "sessions.get",
				sessionId,
				journalOrder: true,
				orderOnly: bad,
			}).success,
			false,
			`orderOnly=${JSON.stringify(bad)} must fail validation`,
		);
	}

	// Unpaired orderOnly (without journalOrder: true) must never emit order_only=1.
	for (const request of [
		{ op: "sessions.get", sessionId, orderOnly: true },
		{ op: "sessions.get", sessionId, journalOrder: false, orderOnly: true },
		{
			op: "sessions.get",
			sessionId,
			journalOrder: true,
			orderOnly: false,
			orderIds: ["entry-a"],
		},
	]) {
		const parsed = jobsCancelSchema.parse(request);
		const { path } = desktopEndpoint(parsed);
		assert.equal(
			path.includes("order_only"),
			false,
			`${JSON.stringify(request)} -> ${path}`,
		);
	}
});

test("interactions.receipt maps to the server route and is dropped only in headless launches", () => {
	const request = {
		op: "interactions.receipt",
		streamId: "a".repeat(32),
		sessionId: "123456abcdef",
		clickMs: 1700000000000,
		settledMs: 1700000000120.5,
		parsedMs: 1700000000080,
		mainFoldMs: 12.3,
		chars: 4096,
		delivery: "live",
	};
	assert.equal(jobsCancelSchema.safeParse(request).success, true);
	assert.deepEqual(desktopEndpoint(request), {
		path: "/v1/desktop/interactions/receipt",
		method: "POST",
		body: {
			stream_id: "a".repeat(32),
			session_id: "123456abcdef",
			click_ms: 1700000000000,
			settled_ms: 1700000000120.5,
			parsed_ms: 1700000000080,
			main_fold_ms: 12.3,
			chars: 4096,
			delivery: "live",
		},
	});
	// The optional closed `surface` label: accepted for every surface, mapped
	// verbatim into the snake_case body, and refused outside the vocabulary.
	for (const surface of ["desktop", "relay-web", "native"]) {
		const labelled = { ...request, surface };
		assert.equal(jobsCancelSchema.safeParse(labelled).success, true);
		const endpoint = desktopEndpoint(labelled);
		assert.equal(endpoint.body.surface, surface);
		assert.equal(endpoint.body.stream_id, "a".repeat(32));
	}
	// The same strict schema refuses text fields, unknown keys, bad ids and
	// non-finite/unbounded numbers before any socket opens.
	for (const bad of [
		{ ...request, streamId: "A".repeat(32) },
		{ ...request, sessionId: "not-a-session" },
		{ ...request, text: "conversation" },
		{ ...request, clickMs: Number.NaN },
		{ ...request, clickMs: Number.POSITIVE_INFINITY },
		{ ...request, clickMs: 1e15 },
		{ ...request, mainFoldMs: -1 },
		{ ...request, chars: 1.5 },
		{ ...request, delivery: "free text" },
		{ ...request, surface: "web" },
		{ ...request, surface: "Desktop" },
		{ ...request, surface: "relay_web" },
		{ ...request, surface: "free text" },
		{ ...request, surface: ["desktop"] },
		{ ...request, surface: 1 },
		{
			op: "interactions.receipt",
			streamId: "a".repeat(32),
			sessionId: "123456abcdef",
		},
	]) {
		assert.equal(
			jobsCancelSchema.safeParse(bad).success,
			false,
			`${JSON.stringify(bad)} must be refused`,
		);
	}
	assert.equal(
		dropHeadlessOpenReceipt(request, { headless: true, optedIn: false }),
		true,
	);
	assert.equal(
		dropHeadlessOpenReceipt(request, { headless: true, optedIn: true }),
		false,
	);
	assert.equal(
		dropHeadlessOpenReceipt(request, { headless: false, optedIn: false }),
		false,
	);
	assert.equal(
		dropHeadlessOpenReceipt(
			{ op: "capabilities" },
			{ headless: true, optedIn: false },
		),
		false,
	);
	assert.equal(
		dropHeadlessOpenReceipt(null, { headless: true, optedIn: false }),
		false,
	);
});
