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
const mount = async (t) => {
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
	const next = { id: "one", surface: "A" };
	window.api = {
		desktop: {
			request: async (req) => {
				calls.push(req.op);
				assert.equal(req.op, "agent_messages.status");
				return {
					status: 200,
					body: {
						result: {
							...fixture,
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
	client.setQueryData(desktopKeys.capabilities, {
		desktop_contract: 1,
		desktop_available: true,
		features: { team_bridge: 1, radient: 1 },
	});
	client.setQueryData(
		radientUserKeys.user(),
		account("one", [membership("pending")]),
	);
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
			),
		),
	);
	assert.equal(document.body.textContent, "AA");
	return { client, calls, next };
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
