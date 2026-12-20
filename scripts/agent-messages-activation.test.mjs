import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// Mount both app consumers. Only the desktop transport is synthetic; account
// transitions, cache notifications, status parsing and the coordinator are real.
const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const bundle = await build({
	stdin: {
		contents: `
export * from "./src/renderer/src/features/agent-messages/use-agent-messages";
export * from "./src/renderer/src/shared/hooks/radient-account-authority";
export {useTeamBridgeStatus} from "./src/renderer/src/features/team-bridge/use-team-bridge";
export {teamBridgeKeys} from "./src/renderer/src/features/team-bridge/team-bridge-keys";
export {useGuardStatus, guardKeys} from "./src/renderer/src/features/guard/guard-hooks";
export {desktopKeys} from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
export {membershipKeys} from "./src/renderer/src/features/agent-hub/hooks/use-memberships-query";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	jsx: "automatic",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@features": "./src/renderer/src/features",
		"@shared": "./src/renderer/src/shared",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "empty",
		".webp": "empty",
		".png": "empty",
	},
	define: { "import.meta.env": "{}" },
});
const path = new URL(`./_activation-${process.pid}.mjs`, import.meta.url);
await writeFile(path, bundle.outputFiles[0].contents);
const {
	useAgentMessages,
	useTeamBridgeStatus,
	teamBridgeKeys,
	useGuardStatus,
	guardKeys,
	agentMessagesModel,
	radientUserKeys,
	desktopKeys,
	membershipKeys,
	beginRadientAuthorityTransition,
	settleRadientAuthority,
} = await import(path.href).finally(() => unlink(path));
const fixture = JSON.parse(
	readFileSync("scripts/fixtures/agent-messages-status.json", "utf8"),
);
const membership = (status = "active", plan = "active") => ({
	tenant_id: "team",
	status,
	plan: { status: plan },
});
const account = (id, rows) => ({
	account: { id, tenant_id: "team" },
	memberships: rows,
});
const mount = async (
	t,
	{ bridge = false, guard = false, throttled = false } = {},
) => {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				staleTime: Number.POSITIVE_INFINITY,
				gcTime: Number.POSITIVE_INFINITY,
			},
		},
	});
	const root = createRoot(document.getElementById("root"));
	t.after(async () => {
		await act(async () => root.unmount());
		agentMessagesModel.setAccount(null);
		client.clear();
	});
	const calls = [];
	const caps = {
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features: { team_bridge: 1, radient: 1, guard: guard ? 1 : 0 },
	};
	const next = { id: "one", surface: "A", caps };
	const refresh = (revision, overrides = {}) =>
		act(async () => {
			next.caps = { ...caps, team_setup_revision: revision, ...overrides };
			await client.invalidateQueries({ queryKey: desktopKeys.capabilities });
		});
	window.api = {
		desktop: {
			request: async (req) => {
				if (req.op === "capabilities")
					return { status: 200, body: { result: await next.caps } };
				calls.push(req.op);
				if (req.op === "guard.status")
					return {
						status: 200,
						body: {
							result: { mode: next.surface === "A" ? "non_team" : "none" },
						},
					};
				assert.ok(
					["agent_messages.status", "team_bridge.status"].includes(req.op),
				);
				return {
					status: 200,
					body: {
						result: {
							...fixture,
							error: throttled
								? {
										code: "rate_limited",
										message: "Wait",
										retry_after_seconds: 60,
									}
								: null,
							account_id: next.id,
							tenant_id: next.surface === "A" ? null : "team",
							surface_state: next.surface,
							local: { ...fixture.local, enabled: false },
							status: { available: true, tenants: [] },
						},
					},
				};
			},
		},
	};
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(
		radientUserKeys.user(),
		account("one", [membership("pending")]),
	);
	function Neighbours() {
		useTeamBridgeStatus();
		useGuardStatus({ poll: false });
		return null;
	}
	function Probe() {
		const { snapshot } = useAgentMessages();
		return snapshot.status?.surface_state ?? null;
	}
	await act(async () =>
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(Probe),
				createElement(Probe),
				bridge && createElement(Neighbours),
			),
		),
	);
	assert.equal(document.body.textContent, "AA");
	return { client, calls, next, refresh };
};
for (const kind of ["invite", "paid"])
	test(`verified ${kind} activation drops only the negative status once`, async (t) => {
		const { client, calls, next } = await mount(t);
		const update = async (row) =>
			act(async () => {
				if (kind === "invite")
					client.setQueryData(radientUserKeys.user(), account("one", [row]));
				else
					client.setQueryData(membershipKeys.account("one"), {
						memberships: [row],
					});
			});
		await update(membership("active", "none"));
		await update(membership("pending"));
		await act(async () => {
			client.setQueryData(membershipKeys.account("other"), {
				memberships: [membership()],
			});
		});
		assert.equal(calls.length, 1);
		next.surface = "C";
		await update(membership());
		assert.equal(document.body.textContent, "CC");
		await update(membership());
		await act(async () => agentMessagesModel.check("window_focus"));
		assert.deepEqual(calls, ["agent_messages.status", "agent_messages.status"]);
		assert.equal(
			agentMessagesModel.getSnapshot().status.local.enabled,
			false,
			"opt-out stays off",
		);
	});
for (const guard of [false, true])
	for (const order of ["worker-first", "early-negative"])
		test(`Team activation ${order} with Guard ${guard ? "idle" : "disabled"}`, async (t) => {
			const { client, calls, next, refresh } = await mount(t, {
				bridge: true,
				guard,
			});
			const active = () =>
				act(async () => {
					if (guard)
						client.setQueryData(
							radientUserKeys.user(),
							account("one", [membership()]),
						);
					else
						client.setQueryData(membershipKeys.account("one"), {
							memberships: [membership()],
						});
				});
			const bridge = () =>
				client.getQueryData(teamBridgeKeys.statusFor("one"))?.surface_state;
			assert.equal(bridge(), "A");
			if (order === "worker-first") next.surface = "C";
			await active();
			assert.equal(document.body.textContent, next.surface.repeat(2));
			assert.equal(bridge(), next.surface);
			const before = [...calls];
			next.surface = "C";
			await active();
			for (const missing of [undefined, null, "", " ", 1, {}])
				await refresh(missing);
			await refresh("stale", { desktop_auth: "other" });
			assert.deepEqual(calls, before, "a profile is not a worker completion");
			await refresh("ready");
			assert.equal(document.body.textContent, "CC");
			assert.equal(bridge(), "C");
			assert.equal(
				client.getQueryData(guardKeys.status)?.mode,
				guard ? "none" : undefined,
			);
			const after = [...calls];
			await refresh("ready");
			await active();
			await act(async () => agentMessagesModel.check("window_focus"));
			assert.deepEqual(
				calls,
				after,
				"one completion across consumers, no new polling",
			);
			for (const op of ["agent_messages.status", "team_bridge.status"])
				assert.equal(
					calls.filter((x) => x === op).length,
					order === "worker-first" ? 2 : 3,
				);
			assert.ok(
				calls.every((op) =>
					[
						"agent_messages.status",
						"team_bridge.status",
						"guard.status",
					].includes(op),
				),
			);
		});

test("Only a new setup revision can dislodge a still-negative answer", async (t) => {
	const { calls, next, refresh } = await mount(t);
	await refresh("first");
	assert.equal(calls.length, 2);
	next.surface = "C";
	await refresh(null);
	await refresh("first");
	assert.equal(calls.length, 2);
	await refresh("second");
	assert.equal(calls.length, 3);
	assert.equal(document.body.textContent, "CC");
});

test("Team setup never shortcuts a policy backoff", async (t) => {
	const { client, calls, refresh } = await mount(t, {
		bridge: true,
		throttled: true,
	});
	const before = [...calls];
	await act(async () =>
		client.setQueryData(radientUserKeys.user(), account("one", [membership()])),
	);
	await refresh("completed");
	assert.deepEqual(calls, before);
});

test("A held capability reply cannot consume a revision for a new login", async (t) => {
	const { client, calls, next, refresh } = await mount(t);
	const initial = next.caps;
	const held = Promise.withResolvers();
	next.caps = held.promise;
	let pending;
	await act(async () => {
		pending = client.invalidateQueries({ queryKey: desktopKeys.capabilities });
	});
	await act(async () => beginRadientAuthorityTransition(client));
	await act(async () => {
		settleRadientAuthority(client, 1, "one");
		client.setQueryData(radientUserKeys.user(), account("one", [membership()]));
	});
	assert.equal(calls.length, 2);
	next.surface = "C";
	await act(async () => {
		held.resolve({ ...initial, team_setup_revision: "complete" });
		await pending;
	});
	assert.equal(calls.length, 2);
	await refresh("complete");
	assert.equal(document.body.textContent, "CC");
});

test("a new credential in the same Team never revives a prior negative", async (t) => {
	const { client, calls, next } = await mount(t);
	for (const [epoch, id] of [
		[1, "two"],
		[2, "one"],
		[3, "one"],
	]) {
		next.id = id;
		next.surface = "C";
		await act(async () => beginRadientAuthorityTransition(client));
		assert.equal(document.body.textContent, "");
		await act(async () => {
			settleRadientAuthority(client, epoch, id);
			client.setQueryData(radientUserKeys.user(), account(id, [membership()]));
		});
		assert.equal(document.body.textContent, "CC");
		assert.equal(calls.length, epoch + 1);
	}
});
