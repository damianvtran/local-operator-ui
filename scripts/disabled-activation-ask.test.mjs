import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Exercise the shipped main and renderer policy without Electron or a dependency
// install. Only peripheral locale/API imports are doubled; the row parser,
// attestation ceremony, ask projection and mirror rule are production source.
const main = new URL("../src/main/ask-attest.ts", import.meta.url);
const queue = new URL(
	"../src/renderer/src/features/chat/ask-queue.ts",
	import.meta.url,
);
const locale = "export const t = (key) => key;";
const doubles = new Map([
	[new URL("../src/i18n/index.ts", import.meta.url).href, locale],
	["@shared/i18n", locale],
	[
		"@shared/api/local-operator/desktop-api",
		`export const DESKTOP_REFUSAL_PLACEHOLDER = "";
		export class DesktopControlError extends Error {}
		export const userFacingMessage = () => "";`,
	],
	[
		new URL("../src/shared/desktop-contract.ts", import.meta.url).href,
		`export const DESKTOP_CONTRACT_REFUSAL_DETAIL = "";
		export const DESKTOP_REFUSAL_CODE = "";
		export const RUNTIME_BUSY_CODE = "";`,
	],
]);
const hook = registerHooks({
	resolve(specifier, context, nextResolve) {
		let target = specifier;
		if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
			const path = new URL(specifier, context.parentURL);
			const tsPath = new URL(`${path.href}.ts`);
			if (existsSync(tsPath)) target = tsPath.href;
		}
		const source = doubles.get(target);
		if (source !== undefined)
			return {
				url: `data:text/javascript,${encodeURIComponent(source)}`,
				shortCircuit: true,
			};
		return nextResolve(target, context);
	},
});
const { AskSheetLock, attestAskAnswer } = await import(main.href);
const { askQueueView, effectiveGate } = await import(queue.href);
hook.deregister();

const ids = { session_id: "0123456789ab", ask_id: "a-3f9c" };
const option = "Continue";
const integration = {
	id: "team_integration",
	question: "Publish this integration app?",
	options: [{ label: option }],
};
const ordinary = { ...integration, id: "ordinary", question: "Continue?" };
const marked = {
	...integration,
	question: "Legacy activation review",
	activation_fallback: {
		line: "Fixture only",
		source_locale: "ur",
		channel: null,
	},
};
const row = (question, overrides = {}) => ({
	...ids,
	status: "open",
	delivered: false,
	questions: [question],
	...overrides,
});

function hostFixture(rows, { allowSheet = false, approve = false } = {}) {
	const trace = [];
	const sheet = new AskSheetLock();
	const forbidden = (door) => () => {
		trace.push(door);
		assert.fail(`unexpected ${door} in source-only fixture`);
	};
	return {
		trace,
		host: {
			sheet,
			facts: () => ({
				platform: "darwin",
				packaged: true,
				argv: [],
				env: {},
				windowMode: "normal",
				window: {
					visible: true,
					focused: true,
					minimized: false,
					devToolsOpened: false,
					debuggerAttached: false,
				},
			}),
			document: () => ({
				webContentsId: 1,
				processId: 1,
				frameToken: "doc",
				generation: 0,
			}),
			userActivation: async () => true,
			readAsks: async () => {
				trace.push("asks.list");
				return { status: 200, body: { result: { asks: rows.shift() } } };
			},
			readSessions: allowSheet
				? async () => ({ status: 200, body: { result: { sessions: [] } } })
				: forbidden("sessions.list"),
			showSheet: allowSheet
				? async () => {
						trace.push("sheet fixture");
						return approve;
					}
				: forbidden("sheet"),
			...(allowSheet ? {} : { ensureListener: forbidden("listener warmup") }),
			configDir: forbidden("socket path"),
			attest: forbidden("proof"),
			forward: forbidden("settlement"),
		},
	};
}
const request = (id, extra = {}) => ({
	op: "asks.attestedAnswer",
	sessionId: ids.session_id,
	askId: ids.ask_id,
	answers: { [id]: [option] },
	...extra,
});
const refused = {
	status: 403,
	body: {
		detail: {
			code: "ask_attest_refused",
			reason: "ask_closed",
			message: "This app could not confirm the answer as yours (ask_closed).",
		},
	},
};

test("Stage A refuses the authoritative marked row before naming a sheet or settling", async () => {
	for (const question of [marked, { ...marked, activation_fallback: null }]) {
		const { host, trace } = hostFixture([[row(question)]]);
		assert.deepEqual(
			await attestAskAnswer(request(question.id), host),
			refused,
		);
		assert.deepEqual(trace, ["asks.list"]);
	}
});

test("Stage A refuses revision and a newly marked row on the post-sheet reread", async () => {
	const revision = hostFixture([
		[row(marked, { status: "answered", answered_by: { surface: "desktop" } })],
	]);
	assert.deepEqual(
		await attestAskAnswer(request(marked.id, { revise: true }), revision.host),
		refused,
	);
	assert.deepEqual(revision.trace, ["asks.list"]);

	// Start with exactly the same visible text; only the trusted row's marker
	// changes. A same-words sheet comparison alone must not permit settlement.
	const reread = hostFixture(
		[
			[row(integration)],
			[
				row({
					...integration,
					activation_fallback: marked.activation_fallback,
				}),
			],
		],
		{ allowSheet: true, approve: true },
	);
	assert.deepEqual(
		await attestAskAnswer(request(integration.id), reread.host),
		refused,
	);
	assert.deepEqual(reread.trace, ["asks.list", "sheet fixture", "asks.list"]);
});

test("Marker-free ordinary and integration publish rows keep the ordinary confirmation door", async () => {
	for (const question of [
		ordinary,
		integration,
		{ ...ordinary, activation_fallback: marked.activation_fallback },
	]) {
		const { host, trace } = hostFixture(
			[[row(marked, { session_id: "another-session" }), row(question)]],
			{ allowSheet: true },
		);
		assert.deepEqual(await attestAskAnswer(request(question.id), host), {
			status: 200,
			body: { result: { cancelled: true } },
		});
		assert.deepEqual(trace, ["asks.list", "sheet fixture"]);
	}
});

test("Shared session/fleet/notification projection offers no activation action or optimistic receipt", () => {
	const stale = row(marked);
	const mirror = { kind: "ask", task_id: stale.ask_id };
	const normal = row(ordinary, { ask_id: "a-1111" });
	const publish = row(integration, { ask_id: "a-2222" });
	const frame = {
		asks: [stale, normal, publish],
		asks_open: 3,
		pending_gate: mirror,
	};
	const view = askQueueView(frame, {
		[stale.ask_id]: {
			sending: false,
			refused: null,
			settled: {
				status: "answered",
				at: 1,
				answers: { [marked.id]: [option] },
			},
		},
	});
	assert.deepEqual(
		view.rows.map(({ ask }) => ask.ask_id),
		[normal.ask_id, publish.ask_id],
	);
	assert.deepEqual(
		view.rows.map(({ canAnswer, canDecline }) => [canAnswer, canDecline]),
		[
			[true, true],
			[true, true],
		],
	);
	assert.equal(view.head?.ask, normal);
	// Preserve Core's count rather than claiming that filtering settled anything.
	assert.equal(view.open, frame.asks_open);
	assert.equal(view.delivering, 0);
	assert.equal(effectiveGate(frame), null);

	for (const status of ["open", "timed_out", "answered", "late"]) {
		const unavailable = askQueueView({ asks: [row(marked, { status })] });
		assert.deepEqual(unavailable.rows, []);
		assert.equal(unavailable.head, null);
		assert.equal(unavailable.delivering, 0);
	}
	assert.equal(stale.status, "open");
	assert.equal(askQueueView({ asks_open: 0 }).published, true);
	assert.equal(effectiveGate({ pending_gate: mirror }), mirror);
});
