/**
 * Mounted regression tests for the sidebar's interactive entity exception dot,
 * preserved team/agent chat counts, and authorized Hub source name resolution.
 *
 * Mounts the shipped `ChatSidebar`, `EntityExceptionDot`, `HubLinkExpandedPolicy`,
 * `HubLinksPanel`, `useAuthorizedHubMemberships`, `useMembershipsQuery`, and
 * `useObservedRadientAuthority` with real Radix Popover / DropdownMenu / Tooltip
 * primitives and TanStack Query, stubbing only the transport and auth edges.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = process.cwd();
const TEAM_ID = "aaaaaaaa-1111-4222-8333-444444444444";
const TENANT_ID = "bbbbbbbb-1111-4222-8333-555555555555";
const OTHER_TENANT_ID = "cccccccc-1111-4222-8333-666666666666";
const ACCOUNT_ID = "acct-minerva-1";

/* ---- jsdom setup --------------------------------------------------------- */
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"HTMLButtonElement",
	"Element",
	"Node",
	"NodeFilter",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(DOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = DOM.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CSS ??= { escape: String };
globalThis.PointerEvent ??= DOM.window.MouseEvent;

const queuedFrames = [];
globalThis.requestAnimationFrame = (callback) => {
	queuedFrames.push(callback);
	return queuedFrames.length;
};
globalThis.cancelAnimationFrame = () => {};
const flushFrames = () => {
	for (const callback of queuedFrames.splice(0)) callback(0);
};
DOM.window.Element.prototype.scrollIntoView = () => {};
DOM.window.Element.prototype.hasPointerCapture ??= () => false;
DOM.window.Element.prototype.setPointerCapture ??= () => {};
DOM.window.Element.prototype.releasePointerCapture ??= () => {};
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
const localStorageMap = new Map();
globalThis.localStorage = {
	getItem: (key) => localStorageMap.get(key) ?? null,
	setItem: (key, value) => localStorageMap.set(key, value),
	removeItem: (key) => localStorageMap.delete(key),
};
const ATTACHED_DAEMON_SNAPSHOT = {
	state: "attached",
	url: "http://127.0.0.1:1",
	instanceId: "inst-exception-dot-test",
	pid: 4242,
	version: "0.79.0",
	pairing: { available: true, cause: null },
};
DOM.window.api = {
	backend: {
		getStatus: async () => ATTACHED_DAEMON_SNAPSHOT,
		onStatusChange: () => () => {},
	},
};
globalThis.__exceptionDotDaemonSnapshot = ATTACHED_DAEMON_SNAPSHOT;

/* ---- controllable fixture edges ------------------------------------------ */
const fixture = {
	features: {},
	teams: [],
	profiles: [],
	desktopCalls: [],
	hubLinks: { links: [], unresolved: [] },
	memberships: [],
	membershipCalls: 0,
	navigations: [],
	desktopAnswer: null,
	hubUpdates: null,
};
globalThis.__exceptionDotFixture = fixture;

const ANY_FILTER = /.*/;
const LOCAL_OPERATOR_RELATIVE_STUB =
	/^\.\/(desktop-api|desktop-hooks|backend-error)$/;
const RESOLVE_TEAM_MINERVA_ROUTE =
	/^\/agents\?kind=team&name=minerva&resolve=\d+$/;

const STUB_PATHS = [
	"@features/notifications/notifications-api",
	"@shared/api/local-operator/desktop-hooks",
	"@shared/api/local-operator/profile-hooks",
	"@shared/api/local-operator/session-search",
	"@shared/hooks/use-desktop-feed",
	"@shared/api/local-operator/backend-error",
	"react-router-dom",
	"@shared/hooks/use-canonical-session",
	"@shared/api/local-operator/desktop-api",
	"@shared/hooks/use-connectivity-status",
	"@shared/hooks/use-radient-auth",
	"@shared/api/radient/agents-api",
	"@shared/config",
	"@shared/config/api-config",
	"@shared/themes",
];
const STUB_FILTERS = STUB_PATHS.map((path) => new RegExp(`^${path}$`));

const STUB_CONTENTS = {
	"@shared/api/local-operator/desktop-api": `
		export * from ${JSON.stringify(`${ROOT}/src/renderer/src/shared/api/local-operator/desktop-api.ts`)};
		export async function desktopResult(request) {
			const f = globalThis.__exceptionDotFixture;
			f.desktopCalls.push(request);
			// A test's answer wins; \`undefined\` falls through to the defaults.
			const answered = f.desktopAnswer?.(request);
			if (answered !== undefined) return answered;
			if (request?.op === "hub.links") return f.hubLinks;
			if (request?.op === "hub.updates" && f.hubUpdates) return f.hubUpdates;
			if (request?.op === "hub.updates") {
				return {
					generated_at: "2026-12-16T10:00:00Z",
					credential: "ok",
					settings: { auto_agents: true, auto_teams: true, interval_min: 60 },
					counts: {},
					items: [],
				};
			}
			if (request?.op === "hub.retry" || request?.op === "hub.apply") {
				return { reports: [], status: { items: [], credential: "ok" } };
			}
			return {};
		}
		export const desktopControlResponse = async () =>
			new Response(JSON.stringify({ result: { agents: [] } }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		export const desktopMedia = async () => ({
			status: 404,
			kind: "error",
			detail: "no media in fixture",
		});
	`,
	"@shared/api/local-operator/desktop-hooks": `
		export { desktopFeatureEnabled, desktopFeatureState, desktopKeys } from ${JSON.stringify(
			`${ROOT}/src/renderer/src/shared/api/local-operator/desktop-hooks.ts`,
		)};
		export const useDesktopCapabilities = () => ({
			data: {
				desktop_available: true,
				version: "0.79.0",
				features: {
					completion_ack_bulk: 1,
					session_catalogue: 2,
					session_catalogue_page: 1,
					team_catalogue: 1,
					hub_links: 1,
					hub_items_by_id: 1,
					hub_updates: 1,
					profile_proposals: 1,
					...globalThis.__exceptionDotFixture.features,
				},
			},
			error: null,
			isLoading: false,
			isSuccess: true,
			refetch: async () => undefined,
		});
	`,
	"@shared/api/local-operator/profile-hooks": `
		export const useProfiles = () => ({
			data: globalThis.__exceptionDotFixture.profiles,
			error: null,
			isLoading: false,
			isSuccess: true,
			isFetching: false,
			refetch: async () => undefined,
		});
		export const useTeams = () => ({
			data: globalThis.__exceptionDotFixture.teams,
			error: null,
			isLoading: false,
			isSuccess: true,
			isFetching: false,
			refetch: async () => undefined,
		});
	`,
	"@shared/api/local-operator/session-search":
		"export const useChatSearch = () => ({ data: undefined, refused: false, isError: false, refetch: async () => undefined });",
	"@features/notifications/notifications-api": `
		import { sidebarAgentNotices } from "@features/notifications/notifications-model";
		export const useUnreadAgentNotices = () => sidebarAgentNotices({});
	`,
	"@shared/hooks/use-desktop-feed":
		"export const useDesktopFeed = () => ({ available: false, connected: true, catalogueRevision: 0 });",
	"@shared/hooks/use-connectivity-status": `
		const __health = { online: true, snapshot: globalThis.__exceptionDotDaemonSnapshot };
		export const useServerHealth = () => ({ data: __health });
		export const useServerHealthSelector = (select) => select(__health);
		export const useServerOffline = () => false;
		export const useServerUpdating = () => false;
		export const useServerPairingCause = () => null;
	`,
	"@shared/api/local-operator/backend-error": `
		export const compatibilityBannerShown = () => false;
		export const retryDesktopQuery = () => false;
		export const retryDesktopMutation = () => false;
		export const backendLoadErrorMessage = (lead) => lead;
	`,
	"react-router-dom": `
		import { createContext } from "react";\nexport const UNSAFE_NavigationContext = createContext(null);\nexport const useNavigate = () => (path) => globalThis.__exceptionDotFixture.navigations.push(path);
		export const useLocation = () => ({ pathname: "/chat" });
		export const useSearchParams = () => [new URLSearchParams(), () => undefined];
		export const Link = ({ children }) => children;
	`,
	"@shared/hooks/use-canonical-session": `
		export const echoPendingUser = () => undefined;
		export const retractPendingUser = () => undefined;
		export const retractLocalEcho = () => "retracted";
		export const peekLocalEcho = () => "unseen";
		export const paintPendingSend = () => undefined;
		export const settlePendingSend = () => undefined;
		export const hasPendingSend = () => false;
		export const movePendingSendIdentity = () => undefined;
		export const replacePendingSendText = () => undefined;
		export const discardPendingSends = () => undefined;
		export const pendingSendForView = () => null;
		export const discardPendingEchoes = () => undefined;
		export const streamRetryDelayMs = () => 1000;
	`,
	"@shared/hooks/use-radient-auth": `
		import { useQuery } from "@tanstack/react-query";
		export function useRadientAuth() {
			const q = useQuery({
				queryKey: ["radient-user", "user"],
				enabled: false,
				queryFn: async () => null,
			});
			return { isAuthenticated: Boolean(q.data?.account?.id) };
		}
	`,
	"@shared/api/radient/agents-api": `
		export async function listMemberships() {
			const f = globalThis.__exceptionDotFixture;
			f.membershipCalls += 1;
			return { result: { memberships: f.memberships } };
		}
	`,
	"@shared/config": `
		export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
		export const config = {};
		export const setDiscoveredBackendUrl = () => {};
	`,
	"@shared/config/api-config": `
		export const apiConfig = { baseUrl: "http://127.0.0.1:1", radientBaseUrl: "https://hub.test" };
		export const config = {};
		export const setDiscoveredBackendUrl = () => {};
	`,
	"@shared/themes": `
		export const DEFAULT_THEME = "localOperatorDark";
		export const isThemeName = (id) => id === "localOperatorDark";
	`,
};

const bundle = await build({
	stdin: {
		contents: `
			export { ChatSidebar } from "./src/renderer/src/features/chat/components/chat-sidebar.tsx";
			export { hubLinkSourceName } from "./src/renderer/src/features/agents/components/hub-link-policy-controls.tsx";
			export { HubLinksPanel } from "./src/renderer/src/features/agents/components/hub-links-panel.tsx";
			export { profileProposalKeys } from "./src/renderer/src/shared/api/local-operator/profile-proposal-hooks.ts";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
			export { useHubActionStore } from "./src/renderer/src/shared/api/local-operator/hub-action-store.ts";
			export {
				beginRadientAuthoritySignOut,
				beginRadientAuthorityTransition,
				radientAuthorityEpoch,
				settleRadientAuthority,
			} from "./src/renderer/src/shared/hooks/radient-account-authority.ts";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": `${ROOT}/src/renderer/src/shared`,
		"@features": `${ROOT}/src/renderer/src/features`,
	},
	external: ["react", "react-dom", "react/jsx-runtime"],
	packages: "external",
	jsx: "automatic",
	plugins: [
		{
			name: "exception-dot-fixture",
			setup(builder) {
				builder.onResolve({ filter: LOCAL_OPERATOR_RELATIVE_STUB }, (args) => {
					if (!args.importer.includes("/api/local-operator/")) return;
					const target = args.path.slice(2);
					return {
						path: `@shared/api/local-operator/${target}`,
						namespace: "exception-dot-fixture",
					};
				});
				for (const [index, path] of STUB_PATHS.entries()) {
					builder.onResolve({ filter: STUB_FILTERS[index] }, () => ({
						path,
						namespace: "exception-dot-fixture",
					}));
				}
				builder.onLoad(
					{ filter: ANY_FILTER, namespace: "exception-dot-fixture" },
					(args) => {
						const contents = STUB_CONTENTS[args.path];
						return contents === undefined
							? undefined
							: { contents, loader: "js", resolveDir: ROOT };
					},
				);
			},
		},
	],
});

const bundlePath = new URL(
	`./_sidebar-exception-dot-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(async () => {
	await unlink(bundlePath).catch(() => {});
});

const {
	ChatSidebar,
	hubLinkSourceName,
	HubLinksPanel,
	profileProposalKeys,
	useCanonicalSessionsStore,
	useHubActionStore,
	beginRadientAuthoritySignOut,
	radientAuthorityEpoch,
	settleRadientAuthority,
	QueryClient,
	QueryClientProvider,
} = await import(bundlePath.href);
const { createRoot } = await import("react-dom/client");

const idleDirection = () => ({
	state: "idle",
	classification: null,
	enabled: true,
	last_checked_at: "2026-12-16T09:50:00Z",
	last_success_at: "2026-12-16T09:40:00Z",
	attempts: 0,
	next_retry_at: null,
	error_class: null,
	error_subclass: null,
	safe_message: null,
	operation_id: null,
	model_used: null,
	summary: null,
	backup_receipt: null,
});

const orgTeamLink = (overrides = {}) => ({
	link_id: "link-minerva-1",
	kind: "team",
	local_id: TEAM_ID,
	name: TEAM_ID,
	hub_id: "hub-team-minerva",
	hub_source: "https://hub.test",
	visibility: "org",
	tenant_id: TENANT_ID,
	tenant_name: null,
	policy: { subscribe: true, auto_push: false, revision: "rev-1" },
	eligibility: { can_auto_push: false, reason: "unsupported-precondition" },
	baseline_state: "pull",
	remote_revision: "rev-remote-1",
	auto_will_apply: false,
	auto_will_push: false,
	pull: {
		...idleDirection(),
		state: "failed",
		error_class: "hub-error",
		safe_message: "could not reach the hub: the connection failed",
	},
	push: idleDirection(),
	...overrides,
});

const settle = async (rounds = 6) => {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await act(async () => flushFrames());
	}
};

const click = async (element) => {
	assert.ok(element, "expected clickable element to exist");
	await act(async () => {
		element.dispatchEvent(
			new DOM.window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	await settle(4);
};

async function mountSidebar({
	teams = [{ id: TEAM_ID, name: "minerva", label: "Minerva" }],
	hubLinks = { links: [], unresolved: [] },
	memberships = [],
	signedIn = true,
	chatCount = 629,
	proposals,
	features = {},
	hubUpdates = null,
} = {}) {
	fixture.features = features;
	fixture.hubUpdates = hubUpdates;
	fixture.teams = teams;
	fixture.profiles = [];
	fixture.desktopCalls = [];
	fixture.hubLinks = hubLinks;
	fixture.memberships = memberships;
	fixture.membershipCalls = 0;
	fixture.navigations = [];
	fixture.desktopAnswer = null;

	const drafts = [];
	const priorSessionsState = useCanonicalSessionsStore.getState();
	useHubActionStore.setState({ pending: new Set(), notes: {}, rollups: {} });
	useCanonicalSessionsStore.setState({
		sessions: [],
		loading: false,
		error: null,
		counts: {
			total: chatCount,
			scopes: teams.map((team) => ({
				kind: "team",
				name: team.name,
				total: chatCount,
			})),
		},
	});

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	if (signedIn) {
		queryClient.setQueryData(["radient-user", "user"], {
			account: { id: ACCOUNT_ID },
		});
		settleRadientAuthority(
			queryClient,
			radientAuthorityEpoch(queryClient),
			ACCOUNT_ID,
		);
	} else {
		queryClient.setQueryData(["radient-user", "user"], null);
		beginRadientAuthoritySignOut(queryClient);
	}
	if (proposals) {
		queryClient.setQueryData(profileProposalKeys.list, proposals);
	}

	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client: queryClient },
				React.createElement(ChatSidebar, {
					selectedConversation: null,
					onSelectConversation: () => undefined,
					onStageDraft: (target) => drafts.push(target),
				}),
			),
		);
	});
	await settle(8);

	return {
		container,
		queryClient,
		drafts,
		unmount: async () => {
			await act(async () => root.unmount());
			queryClient.clear();
			container.remove();
			useCanonicalSessionsStore.setState(priorSessionsState);
		},
	};
}

test("signed-in sidebar mounts the Cloud catalogue without a pin drag", async (t) => {
	const calls = [];
	DOM.window.api.desktop = {
		request: async ({ op }) => {
			calls.push(op);
			if (op === "cloud_capacity.read")
				return { status: 200, body: { enabled: true } };
			if (op === "cloud_sessions.list")
				return {
					status: 200,
					body: {
						summaries: [
							{ session_id: "phone", title: "From phone", status: "sleeping" },
						],
					},
				};
			return { status: 404, body: {} };
		},
	};
	t.after(() => {
		Reflect.deleteProperty(DOM.window.api, "desktop");
	});
	const harness = await mountSidebar();
	try {
		assert.deepEqual(
			calls.filter((op) => op.startsWith("cloud_")),
			["cloud_capacity.read", "cloud_sessions.list"],
		);
		assert.match(harness.container.textContent, /From phone/);
	} finally {
		await harness.unmount();
	}
});

test("failed org-linked team keeps chat count, renders interactive dot outside launcher, resolves Minerva source, and retries by localId", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: [
			{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "active" },
		],
		signedIn: true,
		chatCount: 629,
	});
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		assert.ok(row, "team row mounted");
		assert.ok(
			row.classList.contains("grid"),
			"row with exception dot uses two-column grid so hover rail stays in column 1",
		);

		// Chat count 629 stays visible at rest inside [data-entity-rest-cue].
		const restCue = row.querySelector("[data-entity-rest-cue]");
		assert.equal(restCue?.textContent, "629");

		// Red dot is a real <button> outside <button data-entity-name>, with zero
		// nested buttons and zero hover-vanishing classes.
		const launcher = row.querySelector("button[data-entity-name]");
		const dot = row.querySelector('button[data-entity-exception="failed"]');
		assert.ok(dot, "failed exception dot is an interactive <button>");
		assert.equal(
			launcher.contains(dot),
			false,
			"exception dot must not sit inside the launcher button",
		);
		assert.equal(
			row.querySelectorAll("button button").length,
			0,
			"zero nested buttons",
		);
		assert.equal(dot.classList.contains("group-hover:opacity-0"), false);
		assert.equal(
			dot.classList.contains("group-hover:pointer-events-none"),
			false,
		);
		assert.equal(dot.classList.contains("hover:bg-row-hover"), false);
		assert.ok(dot.ariaLabel.includes("Minerva"));
		assert.ok(dot.ariaLabel.includes("Minerva private hub"));
		assert.equal(dot.ariaLabel.includes("Source unavailable"), false);

		// Clicking the red dot does NOT stage a draft and opens the issue popover.
		await click(dot);
		assert.deepEqual(harness.drafts, []);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover, "clicking red dot opens exception popover");
		assert.ok(popover.textContent.includes("Minerva private hub"));
		assert.equal(
			popover.textContent.includes("Source unavailable"),
			false,
			"resolved active org must never render Source unavailable",
		);
		// Class first: a class the app can name speaks in its own translated
		// sentence; core's untranslated safe_message never frames it as
		// "Reason: ..." (operator restyle, 2026-12-16).
		assert.equal(
			popover.querySelector("[data-entity-exception-title]")?.textContent,
			"The last incoming update didn’t complete.",
		);
		assert.equal(
			popover.querySelector("[data-entity-exception-reason]")?.textContent,
			"Couldn't reach the hub. A retry is scheduled.",
		);
		assert.equal(popover.textContent.includes("Reason:"), false);
		assert.equal(
			popover.textContent.includes("could not reach the hub: the connection"),
			false,
		);
		assert.match(
			popover.querySelector("[data-entity-exception-meta]")?.textContent ?? "",
			/^Minerva private hub · \S/,
			"meta line reads '<source> · <when>'",
		);

		// Retry update dispatches hub.retry addressed by exact localId.
		const retryButton = [...popover.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("Retry update"),
		);
		assert.ok(retryButton, "Retry update button present");
		await click(retryButton);
		const retryCall = fixture.desktopCalls.find(
			(req) => req?.op === "hub.retry",
		);
		assert.ok(retryCall, "hub.retry invoked");
		assert.equal(retryCall.kind, "team");
		assert.equal(retryCall.localId, TEAM_ID);

		// Manage team navigates to /agents?kind=team&name=minerva.
		const manageButton = [...popover.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("Manage team"),
		);
		assert.ok(manageButton, "Manage team button present");
		await click(manageButton);
		assert.deepEqual(fixture.navigations, ["/agents?kind=team&name=minerva"]);

		// Opening the ⋮ context menu shows "Minerva · Private · failed", never "Source unavailable · failed".
		const menuButton = row.querySelector(
			'[data-entity-menu-button="team:minerva"]',
		);
		await click(menuButton);
		const menu = document.querySelector("[data-entity-action-menu]");
		assert.ok(menu, "entity action menu opened");
		assert.ok(
			menu.textContent.includes("Minerva · Private · failed"),
			`expected resolved source in context menu, got: ${menu.textContent}`,
		);
		assert.equal(menu.textContent.includes("Source unavailable"), false);
	} finally {
		await harness.unmount();
	}
});

test("signed-out viewer with stale persisted tenant_name never leaks cached org name", async () => {
	const harness = await mountSidebar({
		hubLinks: {
			links: [orgTeamLink({ tenant_name: "Stale Org" })],
			unresolved: [],
		},
		memberships: [
			{ tenant_id: TENANT_ID, tenant_name: "Stale Org", status: "active" },
		],
		signedIn: false,
		chatCount: 42,
	});
	try {
		assert.equal(
			fixture.membershipCalls,
			0,
			"signed-out viewer must not issue membership requests",
		);
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		const dot = row.querySelector('button[data-entity-exception="failed"]');
		assert.ok(dot);
		assert.equal(dot.ariaLabel.includes("Stale Org"), false);
		assert.equal(dot.ariaLabel.includes("Source unavailable"), false);

		await click(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		assert.equal(
			popover.textContent.includes("Stale Org"),
			false,
			"stale persisted tenant_name must never leak into popover",
		);
		assert.ok(
			popover.textContent.includes(
				"This link’s organization could not be identified.",
			),
		);
		assert.ok(
			popover.textContent.includes(
				"Sign in to Radient in Settings, then try again.",
			),
		);
		const sourceRetry = popover.querySelector(
			"[data-hub-link-source-unresolved] button",
		);
		assert.ok(sourceRetry, "unresolved source block renders Retry button");
		assert.equal(
			sourceRetry.disabled,
			true,
			"source Retry must be disabled while signed out",
		);

		// Close popover and verify ⋮ context menu also refuses stale tenant_name.
		await click(dot);
		const menuButton = row.querySelector(
			'[data-entity-menu-button="team:minerva"]',
		);
		await click(menuButton);
		const menu = document.querySelector("[data-entity-action-menu]");
		assert.ok(menu);
		assert.equal(menu.textContent.includes("Stale Org"), false);
		assert.ok(menu.textContent.includes("Source unavailable · failed"));
	} finally {
		await harness.unmount();
	}
});

test("inactive or non-matching membership with stale tenant_name never leaks cached org and allows source retry", async () => {
	const harness = await mountSidebar({
		hubLinks: {
			links: [orgTeamLink({ tenant_name: "Stale Org" })],
			unresolved: [],
		},
		memberships: [
			{ tenant_id: TENANT_ID, tenant_name: "Stale Org", status: "inactive" },
			{
				tenant_id: OTHER_TENANT_ID,
				tenant_name: "Other Org",
				status: "active",
			},
		],
		signedIn: true,
		chatCount: 15,
	});
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		const dot = row.querySelector('button[data-entity-exception="failed"]');
		await click(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		assert.equal(popover.textContent.includes("Stale Org"), false);
		assert.equal(popover.textContent.includes("Other Org"), false);
		assert.ok(
			popover.textContent.includes(
				"This link’s organization could not be identified.",
			),
		);
		assert.equal(
			popover.textContent.includes(
				"Sign in to Radient in Settings, then try again.",
			),
			false,
		);
		const sourceRetry = popover.querySelector(
			"[data-hub-link-source-unresolved] button",
		);
		assert.ok(sourceRetry);
		assert.equal(sourceRetry.disabled, false);
		const callsBefore = fixture.membershipCalls;
		await click(sourceRetry);
		assert.ok(
			fixture.membershipCalls > callsBefore,
			"source Retry refetches memberships",
		);
	} finally {
		await harness.unmount();
	}
});

test("healthy synced org-linked team renders zero exception dot, stays single-column flex, and resolves source in menu", async () => {
	const harness = await mountSidebar({
		hubLinks: {
			links: [orgTeamLink({ pull: idleDirection(), push: idleDirection() })],
			unresolved: [],
		},
		memberships: [
			{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "active" },
		],
		signedIn: true,
		chatCount: 88,
	});
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		assert.ok(row);
		assert.equal(row.querySelector("[data-entity-exception]"), null);
		assert.ok(
			row.classList.contains("flex"),
			"healthy row stays single-column flex with zero extra chrome",
		);
		assert.equal(row.classList.contains("grid"), false);
		assert.equal(
			row.querySelector("[data-entity-rest-cue]")?.textContent,
			"88",
		);

		await click(row.querySelector('[data-entity-menu-button="team:minerva"]'));
		const menu = document.querySelector("[data-entity-action-menu]");
		assert.ok(menu?.textContent.includes("Minerva · Private · up to date"));
	} finally {
		await harness.unmount();
	}
});

test("team with both pending proposal review and failed Hub link renders both trailing buttons cleanly", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: [
			{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "active" },
		],
		signedIn: true,
		chatCount: 24,
		proposals: {
			counts: { team: { minerva: 1 } },
			proposals: [
				{
					kind: "team",
					name: "minerva",
					id: "prop-1",
					state: "pending",
					created_at: 10,
				},
			],
		},
	});
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		assert.ok(row);
		assert.equal(row.querySelectorAll("button button").length, 0);
		assert.equal(
			row.querySelector("[data-entity-rest-cue]")?.textContent,
			"24",
		);
		const reviewBtn = row.querySelector(
			'button[data-proposal-badge="minerva"]',
		);
		const dotBtn = row.querySelector('button[data-entity-exception="failed"]');
		assert.ok(reviewBtn, "team review badge button present");
		assert.ok(dotBtn, "exception dot button present alongside team review");

		await click(dotBtn);
		assert.ok(
			document.querySelector('[data-entity-exception-popover="team:minerva"]'),
		);
		assert.deepEqual(harness.drafts, []);
		// Close popover then click review button.
		await click(dotBtn);
		await click(reviewBtn);
		assert.deepEqual(fixture.navigations, [
			"/agents?kind=team&name=minerva&proposal=prop-1",
		]);
		assert.deepEqual(harness.drafts, []);
	} finally {
		await harness.unmount();
	}
});

test("unresolved origin renders warning dot, opens popover with detail, and Confirm source navigates to resolve route", async () => {
	const harness = await mountSidebar({
		hubLinks: {
			links: [],
			unresolved: [
				{
					kind: "team",
					local_id: TEAM_ID,
					name: "minerva",
					hub_id: "hub-legacy-1",
					reason: "source-unresolved",
					detail: "legacy-scope-ambiguous",
				},
			],
		},
		memberships: [],
		signedIn: true,
		chatCount: 7,
	});
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		assert.ok(row);
		assert.equal(row.querySelector("[data-entity-rest-cue]")?.textContent, "7");
		const dot = row.querySelector('button[data-entity-exception="warning"]');
		assert.ok(dot, "unresolved origin renders warning dot button");

		await click(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		assert.equal(
			popover.querySelector("[data-entity-exception-title]")?.textContent,
			"Source not confirmed",
		);
		assert.equal(
			popover.querySelector("[data-entity-exception-glyph]")?.dataset
				.entityExceptionGlyph,
			"unresolved",
		);
		assert.ok(
			popover.textContent.includes(
				"It was saved before sources were recorded and could belong to the public hub or an organization",
			),
		);
		const confirmButton = [...popover.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("Confirm source"),
		);
		assert.ok(confirmButton, "Confirm source button present");
		await click(confirmButton);
		assert.equal(fixture.navigations.length, 1);
		assert.match(fixture.navigations[0], RESOLVE_TEAM_MINERVA_ROUTE);
	} finally {
		await harness.unmount();
	}
});

test("hubLinkSourceName and HubLinksPanel resolve active memberships without leaking stale tenant_name", async () => {
	const staleLink = orgTeamLink({ tenant_name: "Stale Org" });
	const nullNameLink = orgTeamLink({ tenant_name: null });
	const publicLink = orgTeamLink({ visibility: "public", tenant_id: null });

	assert.equal(hubLinkSourceName(publicLink, []), "Public");
	assert.equal(
		hubLinkSourceName(nullNameLink, [
			{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "active" },
		]),
		"Minerva · Private",
	);
	assert.equal(
		hubLinkSourceName(staleLink, [
			{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "inactive" },
		]),
		"Source unavailable",
	);
	assert.equal(hubLinkSourceName(staleLink, []), "Source unavailable");
	// Standalone callers omitting memberships keep the persisted tenant_name fallback.
	assert.equal(hubLinkSourceName(staleLink), "Stale Org · Private");

	// Mounted HubLinksPanel uses authorized memberships for summary and HubLinkGroup.
	fixture.hubLinks = { links: [nullNameLink], unresolved: [] };
	fixture.memberships = [
		{
			tenant_id: TENANT_ID,
			tenant_name: "Minerva",
			status: "active",
			plan: { status: "active" },
		},
	];
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	queryClient.setQueryData(["radient-user", "user"], {
		account: { id: ACCOUNT_ID },
	});
	settleRadientAuthority(
		queryClient,
		radientAuthorityEpoch(queryClient),
		ACCOUNT_ID,
	);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client: queryClient },
					React.createElement(HubLinksPanel, {
						enabled: true,
						kind: "team",
						localId: TEAM_ID,
						name: "Minerva",
						itemsById: true,
					}),
				),
			);
		});
		await settle(8);
		assert.ok(
			container.textContent.includes("Minerva · Private"),
			`HubLinksPanel should resolve active org name, got: ${container.textContent}`,
		);
		assert.equal(container.textContent.includes("Source unavailable"), false);
	} finally {
		await act(async () => root.unmount());
		queryClient.clear();
		container.remove();
	}
});

/* ---- review round 1 remediation + operator restyle ----------------------- */

const TEAM2_ID = "dddddddd-1111-4222-8333-777777777777";
// What core persists as `last_error`: raw, unscrubbed exception text.
const LEAKY_LAST_ERROR =
	"Traceback (most recent call last):\n  File \"/srv/core/hub.py\", line 88\nrequests.exceptions.ConnectionError: HTTPSConnectionPool(host='hub.internal.minerva', port=443): Max retries exceeded";
const LEAK_MARKERS = ["Traceback", "HTTPSConnectionPool", "hub.internal"];

const LEGACY_FEATURES = { hub_links: 0, hub_items_by_id: 0 };
const legacyUpdates = (items) => ({
	generated_at: "2026-12-16T10:00:00Z",
	credential: "ok",
	settings: { auto_agents: true, auto_teams: true, interval_min: 60 },
	counts: { team: items.length },
	items,
});
const legacyFailedTeam = (overrides = {}) => ({
	kind: "team",
	name: "minerva",
	local_id: TEAM_ID,
	state: "failed",
	error_class: "hub-error",
	last_error: LEAKY_LAST_ERROR,
	last_checked_at: "2026-12-16T09:50:00Z",
	next_retry_at: null,
	...overrides,
});
const MINERVA_MEMBERSHIP = [
	{ tenant_id: TENANT_ID, tenant_name: "Minerva", status: "active" },
];

const dispatch = async (element, event) => {
	assert.ok(element, "expected target element to exist");
	await act(async () => {
		element.dispatchEvent(event);
	});
	await settle(4);
};
// A real pointer click: `detail` is the click count (1), unlike the
// keyboard-synthesized click (`detail: 0`) the `click` helper models.
const pointerClick = (element) =>
	dispatch(
		element,
		new DOM.window.MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			detail: 1,
		}),
	);
const pointerDown = (element) =>
	dispatch(
		element,
		// jsdom ships no PointerEvent; Radix reads only `pointerType`/`button`.
		new (DOM.window.PointerEvent ?? DOM.window.MouseEvent)("pointerdown", {
			bubbles: true,
			cancelable: true,
			button: 0,
			pointerType: "mouse",
		}),
	);
const contextMenu = (element) =>
	dispatch(
		element,
		new DOM.window.MouseEvent("contextmenu", {
			bubbles: true,
			cancelable: true,
			clientX: 10,
			clientY: 10,
		}),
	);
const keyDown = (element, key, init = {}) =>
	dispatch(
		element,
		new DOM.window.KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
			...init,
		}),
	);
const focus = async (element) => {
	await act(async () => element.focus());
	await settle(2);
};
const exceptionPopovers = () =>
	document.querySelectorAll("[data-entity-exception-popover]");
const tooltips = () => document.querySelectorAll('[role="tooltip"]');
const buttonByText = (root, text) =>
	[...root.querySelectorAll("button")].find((btn) =>
		btn.textContent?.includes(text),
	);
const STATE_COLOUR = /\btext-(danger|warning|accent)\b/;
const BORDER_UTILITY =
	/(^|\s)(border|border-[a-z0-9-]+|divide-[a-z0-9-]+)(\s|$)/;

test("R1: legacy last_error never reaches the tooltip, popover, or any attribute", async () => {
	const harness = await mountSidebar({
		features: LEGACY_FEATURES,
		hubUpdates: legacyUpdates([legacyFailedTeam()]),
	});
	try {
		const dot = harness.container.querySelector(
			'[data-entity-row="team:minerva"] button[data-entity-exception="failed"]',
		);
		assert.ok(dot, "legacy failed item draws the failed dot");
		await focus(dot);
		const tip = tooltips();
		assert.ok(tip.length > 0, "control: focusing the dot shows its tooltip");
		for (const marker of LEAK_MARKERS)
			assert.equal(tip[0].textContent.includes(marker), false, marker);

		await pointerClick(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		assert.equal(
			popover.querySelector("[data-entity-exception-reason]")?.textContent,
			"Couldn't reach the hub. A retry is scheduled.",
		);
		assert.match(
			popover.querySelector("[data-entity-exception-meta]")?.textContent ?? "",
			/^Public hub · \S/,
		);
		for (const marker of LEAK_MARKERS) {
			assert.equal(document.body.innerHTML.includes(marker), false, marker);
		}

		// Control for R4: a unique name on the legacy arm may write, by name.
		const retry = buttonByText(popover, "Retry update");
		assert.equal(retry.disabled, false);
		await click(retry);
		const call = fixture.desktopCalls.find((req) => req?.op === "hub.retry");
		assert.ok(call, "unique legacy name retries");
		assert.equal(call.name, "minerva");
	} finally {
		await harness.unmount();
	}
});

test("R4: legacy duplicate-name rows disable Retry and say why", async () => {
	const harness = await mountSidebar({
		features: LEGACY_FEATURES,
		teams: [
			{ id: TEAM_ID, name: "minerva", label: "Minerva" },
			{ id: TEAM2_ID, name: "Minerva", label: "Minerva West" },
		],
		hubUpdates: legacyUpdates([legacyFailedTeam()]),
	});
	try {
		const dot = harness.container.querySelector(
			'[data-entity-row="team:minerva"] button[data-entity-exception="failed"]',
		);
		await pointerClick(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		const retry = buttonByText(popover, "Retry update");
		assert.ok(retry);
		assert.equal(retry.disabled, true, "duplicate legacy name blocks Retry");
		const blocked = popover.querySelector("output[data-hub-legacy-blocked]");
		assert.ok(blocked, "legacy blocked notice is rendered");
		assert.ok(blocked.textContent.includes("Another item has the same name"));
		await click(retry);
		assert.equal(
			fixture.desktopCalls.some((req) => req?.op === "hub.retry"),
			false,
			"no name-addressed write fans out",
		);
	} finally {
		await harness.unmount();
	}
});

test("restyle: no wells or strokes, colour on the glyph only, pointer open focuses the panel", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	try {
		const dot = harness.container.querySelector(
			'button[data-entity-exception="failed"]',
		);
		await pointerClick(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		// No sunken WELLS. The tonal button's own face rests on `bg-sunken`
		// (`button.tsx`), so a <button> is the one element allowed to wear it.
		assert.deepEqual(
			[...popover.querySelectorAll(".bg-sunken")]
				.filter((el) => el.tagName !== "BUTTON")
				.map((el) => el.tagName),
			[],
			"no sunken wells inside the floating panel",
		);
		for (const el of [popover, ...popover.querySelectorAll("*")]) {
			const classes = el.getAttribute("class") ?? "";
			assert.doesNotMatch(classes, BORDER_UTILITY, `stroke on <${el.tagName}>`);
		}
		const glyph = popover.querySelector("[data-entity-exception-glyph]");
		assert.equal(glyph?.dataset.entityExceptionGlyph, "failed");
		assert.match(glyph.getAttribute("class"), /\btext-danger\b/);
		for (const selector of [
			"[data-entity-exception-title]",
			"[data-entity-exception-reason]",
			"[data-entity-exception-meta]",
		]) {
			const el = popover.querySelector(selector);
			assert.ok(el, selector);
			assert.doesNotMatch(el.getAttribute("class"), STATE_COLOUR, selector);
		}
		// The item's name lives in the accessible name, not the visible chrome.
		const [nameId, titleId] = popover
			.getAttribute("aria-labelledby")
			.split(" ");
		assert.equal(document.getElementById(nameId)?.textContent, "Minerva");
		assert.ok(document.getElementById(nameId).classList.contains("sr-only"));
		assert.equal(
			document.getElementById(titleId)?.textContent,
			"The last incoming update didn’t complete.",
		);
		// Pointer open: focus on the panel container, never a ringed button.
		assert.equal(document.activeElement, popover);
		// Actions: quiet Manage, then the ONE tonal primary.
		const actions = [...popover.querySelectorAll("button")].map((btn) =>
			btn.textContent.trim(),
		);
		assert.deepEqual(actions, ["Manage team", "Retry update"]);

		// Keyboard open (Enter/Space synthesize a click with detail 0) lands on
		// the primary action.
		await keyDown(popover, "Escape");
		assert.equal(exceptionPopovers().length, 0);
		await click(dot);
		const reopened = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.equal(
			document.activeElement,
			buttonByText(reopened, "Retry update"),
		);
	} finally {
		await harness.unmount();
	}
});

test("R2 + D3: outside click keeps its focus, Escape returns it to the dot, tooltip never paints over the panel", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	const outside = document.createElement("button");
	outside.textContent = "elsewhere";
	document.body.append(outside);
	try {
		const dot = harness.container.querySelector(
			'button[data-entity-exception="failed"]',
		);
		await focus(dot);
		assert.ok(tooltips().length > 0, "control: focus shows the dot's tooltip");
		await pointerClick(dot);
		assert.equal(exceptionPopovers().length, 1);
		assert.equal(tooltips().length, 0, "no tooltip over the open panel (D3)");

		// Pressing the dot again toggles it shut (pointerdown must not dismiss
		// and the click then reopen it: the dot is the anchor, not a trigger).
		await pointerDown(dot);
		await pointerClick(dot);
		assert.equal(exceptionPopovers().length, 0, "dot toggles the panel shut");
		assert.equal(document.activeElement, dot);

		// Outside pointerdown + focus: focus stays where the person put it (R2).
		await pointerClick(dot);
		assert.equal(exceptionPopovers().length, 1);
		// Browser order: pointerdown, focus, click. This Radix defers an outside
		// primary-button dismissal to the click that completes the press.
		await pointerDown(outside);
		await focus(outside);
		await pointerClick(outside);
		assert.equal(exceptionPopovers().length, 0, "outside press dismisses");
		assert.equal(document.activeElement, outside, "focus not yanked back");

		// Escape: focus returns to the dot, without its tooltip reopening (D3).
		await pointerClick(dot);
		assert.equal(exceptionPopovers().length, 1);
		await keyDown(document.activeElement, "Escape");
		assert.equal(exceptionPopovers().length, 0);
		assert.equal(document.activeElement, dot, "Escape returns focus to dot");
		assert.equal(tooltips().length, 0, "focus return does not reopen tooltip");
	} finally {
		outside.remove();
		await harness.unmount();
	}
});

test("R3: right-click and menu keys on the dot or inside its panel never open the row menu", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	const rowMenu = () => document.querySelector("[data-entity-action-menu]");
	try {
		const row = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		const dot = row.querySelector('button[data-entity-exception="failed"]');
		await contextMenu(dot);
		assert.equal(rowMenu(), null, "right-click on dot");
		await keyDown(dot, "F10", { shiftKey: true });
		assert.equal(rowMenu(), null, "Shift+F10 on dot");
		await keyDown(dot, "ContextMenu");
		assert.equal(rowMenu(), null, "ContextMenu key on dot");
		await keyDown(dot, "Enter");
		await keyDown(dot, " ");
		assert.deepEqual(harness.drafts, [], "Enter/Space never stage a draft");

		await pointerClick(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		const reason = popover.querySelector("[data-entity-exception-reason]");
		await contextMenu(reason);
		assert.equal(rowMenu(), null, "right-click inside the panel");
		await keyDown(popover, "F10", { shiftKey: true });
		await keyDown(popover, "ContextMenu");
		assert.equal(rowMenu(), null, "menu keys inside the panel");
		assert.equal(exceptionPopovers().length, 1, "panel stays open");
		assert.deepEqual(harness.drafts, []);

		// Control: the row itself still opens its menu, and that closes the
		// exception panel (D1: one sidebar panel at a time).
		await contextMenu(row.querySelector("button[data-entity-name]"));
		assert.ok(rowMenu(), "control: right-click on the launcher opens the menu");
		assert.equal(exceptionPopovers().length, 0);
	} finally {
		await harness.unmount();
	}
});

test("R5: retry needs-review routes to detail with the panel closed; info notes render; Manage closes first", async () => {
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	let outcome = "unchanged";
	try {
		fixture.desktopAnswer = (request) =>
			request?.op === "hub.retry"
				? {
						reports: [
							{
								kind: "team",
								name: "minerva",
								local_id: TEAM_ID,
								outcome,
								applied: false,
								classification: "both-changed",
							},
						],
						status: { items: [], credential: "ok" },
					}
				: undefined;
		const dot = harness.container.querySelector(
			'button[data-entity-exception="failed"]',
		);
		await pointerClick(dot);
		let popover = document.querySelector("[data-entity-exception-popover]");
		await click(buttonByText(popover, "Retry update"));
		const note = popover.querySelector("output[data-hub-action-note]");
		assert.ok(note, "info note is rendered, not dropped");
		assert.equal(note.textContent, "Already up to date.");
		assert.equal(popover.querySelector('[role="alert"]'), null);
		assert.deepEqual(fixture.navigations, []);

		outcome = "needs-review";
		await click(buttonByText(popover, "Retry update"));
		assert.deepEqual(fixture.navigations, ["/agents?kind=team&name=minerva"]);
		assert.equal(exceptionPopovers().length, 0, "closed before routing");

		await pointerClick(dot);
		popover = document.querySelector("[data-entity-exception-popover]");
		await click(buttonByText(popover, "Manage team"));
		assert.equal(fixture.navigations.length, 2);
		assert.equal(exceptionPopovers().length, 0, "Manage closes the panel");
	} finally {
		await harness.unmount();
	}
});

test("D1 + D6: one exception panel at a time, a row menu closes it, and its row stays held", async () => {
	const harness = await mountSidebar({
		teams: [
			{ id: TEAM_ID, name: "minerva", label: "Minerva" },
			{ id: TEAM2_ID, name: "atlas", label: "Atlas" },
		],
		hubLinks: {
			links: [
				orgTeamLink(),
				orgTeamLink({
					link_id: "link-atlas-1",
					local_id: TEAM2_ID,
					name: TEAM2_ID,
					hub_id: "hub-team-atlas",
				}),
			],
			unresolved: [],
		},
		memberships: MINERVA_MEMBERSHIP,
	});
	try {
		const rowA = harness.container.querySelector(
			'[data-entity-row="team:minerva"]',
		);
		const rowB = harness.container.querySelector(
			'[data-entity-row="team:atlas"]',
		);
		assert.ok(rowA && rowB);
		await pointerClick(rowA.querySelector("button[data-entity-exception]"));
		assert.equal(exceptionPopovers().length, 1);
		assert.equal(rowA.dataset.menuOpen, "true", "open panel holds its row");
		assert.ok(rowA.classList.contains("bg-row-hover"));

		await click(rowB.querySelector("button[data-entity-exception]"));
		const open = exceptionPopovers();
		assert.equal(open.length, 1, "opening B closes A");
		assert.equal(open[0].dataset.entityExceptionPopover, "team:atlas");
		assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
		assert.equal(rowA.dataset.menuOpen, undefined);
		assert.equal(rowB.dataset.menuOpen, "true");

		await click(rowA.querySelector('[data-entity-menu-button="team:minerva"]'));
		assert.ok(document.querySelector("[data-entity-action-menu]"));
		assert.equal(exceptionPopovers().length, 0, "a row menu closes the panel");
	} finally {
		await harness.unmount();
	}
});

test("D4: a core that cannot take writes disables Retry and says why", async () => {
	const priorVersion = ATTACHED_DAEMON_SNAPSHOT.version;
	ATTACHED_DAEMON_SNAPSHOT.version = "0.1.0";
	const harness = await mountSidebar({
		hubLinks: { links: [orgTeamLink()], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	try {
		await pointerClick(
			harness.container.querySelector('button[data-entity-exception="failed"]'),
		);
		const popover = document.querySelector("[data-entity-exception-popover]");
		assert.equal(buttonByText(popover, "Retry update").disabled, true);
		const why = popover.querySelector("output[data-hub-write-unavailable]");
		assert.ok(why, "disabled write carries its reason");
		assert.match(why.textContent, /Update the Local Operator backend/);
		assert.match(why.getAttribute("class"), /\btext-ink-muted\b/);
	} finally {
		ATTACHED_DAEMON_SNAPSHOT.version = priorVersion;
		await harness.unmount();
	}
});

/*
 * Wave 2 review N1: a direction's `classification` is a merge-shape fact, and
 * `hubReasonText` answered its "This action is paused." fallback for it, so
 * every linked update offer read "Changes are available. / This action is
 * paused." Both the popover reason and the dot's tooltip must name the update.
 */
const PAUSED = "This action is paused.";

async function exceptionCopy(link, tone) {
	const harness = await mountSidebar({
		hubLinks: { links: [link], unresolved: [] },
		memberships: MINERVA_MEMBERSHIP,
	});
	try {
		const dot = harness.container.querySelector(
			`[data-entity-row="team:minerva"] button[data-entity-exception="${tone}"]`,
		);
		assert.ok(dot, `linked team draws the ${tone} dot`);
		await focus(dot);
		const tip = tooltips();
		assert.ok(tip.length > 0, "control: focusing the dot shows its tooltip");
		const tooltip = tip[0].textContent;
		await pointerClick(dot);
		const popover = document.querySelector(
			'[data-entity-exception-popover="team:minerva"]',
		);
		assert.ok(popover);
		return {
			tooltip,
			reason:
				popover.querySelector("[data-entity-exception-reason]")?.textContent ??
				"",
			popover: popover.textContent,
		};
	} finally {
		await harness.unmount();
	}
}

test("N1: an available remote-only update names the update, never the paused fallback", async () => {
	const copy = await exceptionCopy(
		orgTeamLink({
			pull: {
				...idleDirection(),
				state: "available",
				classification: "remote-only",
			},
		}),
		"available",
	);
	assert.equal(copy.reason, "A newer version is on the hub.");
	assert.ok(
		copy.tooltip.includes("A newer version is on the hub."),
		copy.tooltip,
	);
	for (const text of [copy.tooltip, copy.popover])
		assert.equal(text.includes(PAUSED), false, text);
});

test("N1: a both-changed update that needs review says it needs you, never paused", async () => {
	const copy = await exceptionCopy(
		orgTeamLink({
			pull: {
				...idleDirection(),
				state: "available",
				classification: "both-changed",
			},
		}),
		"warning",
	);
	const needsYou =
		"A newer version is on the hub. You changed this too, so it needs you.";
	assert.equal(copy.reason, needsYou);
	assert.ok(copy.tooltip.includes(needsYou), copy.tooltip);
	for (const text of [copy.tooltip, copy.popover])
		assert.doesNotMatch(text, /paused/i, text);
});

test("N1: an unknown baseline update says nothing records the reader's changes", async () => {
	const copy = await exceptionCopy(
		orgTeamLink({
			baseline_state: "adopt-unknown",
			pull: {
				...idleDirection(),
				state: "available",
				classification: "remote-only",
			},
		}),
		"warning",
	);
	const unknown =
		"A newer version is on the hub, and nothing records what you changed. It needs you.";
	assert.equal(copy.reason, unknown);
	assert.ok(copy.tooltip.includes(unknown), copy.tooltip);
	for (const text of [copy.tooltip, copy.popover])
		assert.doesNotMatch(text, /paused/i, text);
});
