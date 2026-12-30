import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE PEERS-INCLUSIVE ANSWER, LANDED IN THE CANONICAL CATALOGUE.
 *
 * WHAT THIS SUITE IS FOR, in one line: the sidebar's own poll must never carry
 * `include_peers` (it dials every peer's relay on the sidebar's timer), so the
 * federated answer arrives from its own ambient read and LANDS through
 * `settlePeerCatalogue` - and that action's rules are what this file executes:
 *
 *   1. remote rows upsert into the catalogue through the store's own merge
 *      (`mergeRow`), so the sidebar paints them like any other row;
 *   2. a placement fact the answer SPEAKS about settles to the wire's pair,
 *      with the request's currency (`beginAnswer`) so a create or a move that
 *      landed while the read was in flight is not undone by it;
 *   3. a held remote row is pruned ONLY against a read that can speak - another
 *      row from the same owner that the answer DID carry proves the owner
 *      answered, while an owner with no rows at all (the relay's silence) proves
 *      nothing and the cached row stays;
 *   4. an id that moved HOME stops wearing the remote mark in the same write.
 *
 * The store is bundled with esbuild and driven against a fake transport, the
 * same shape `chat-device-placement.test.mjs` uses for the same store; nothing
 * here needs React, a query client or a DOM.
 */
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

/** Every request the store issued; `settlePeerCatalogue` itself issues none. */
const calls = [];
let answer = async () => ({ sessions: [], truncated: false });
globalThis.__canonicalRequest = async (request) => {
	calls.push(request);
	return answer(request);
};
globalThis.__canonicalEcho = () => {};

/* The fixture's filter regexes, at TOP LEVEL: the repository's lint contract for
 * `scripts/` treats an inline literal as a per-call allocation. */
const DESKTOP_API_IMPORT_RE = /@shared\/api\/local-operator\/desktop-api/;
const ECHO_HOOK_IMPORT_RE = /@shared\/hooks\/use-canonical-session/;
const CONVERSATION_INPUT_STORE_RE =
	/^@shared\/store\/conversation-input-store$/;
const OPTIONAL_QUERY_CLIENT_RE = /^@shared\/hooks\/use-optional-query-client$/;
const I18N_ENTRY = /^@shared\/i18n$/;
const MESH_STORE_IMPORT_RE = /(?:^\.\/|mesh\/)mesh-store$/;
const CANONICAL_STORE_ALIAS_RE = /^@shared\/store\/canonical-sessions-store$/;
const DESKTOP_HOOKS_ALIAS_RE = /^@shared\/api\/local-operator\/desktop-hooks$/;
const OTHER_SURFACES_STUB_RE =
	/^@features\/(aida\/use-aida-(?:missed-messages|target)|browser\/hooks\/use-browser-attention|mesh\/mesh-approvals|notifications\/notifications-api)$|^@shared\/api\/local-operator\/profile-proposal-hooks$/;
const ANY_MODULE_RE = /.*/;

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/shared/store/canonical-sessions-store";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
	plugins: [
		{
			name: "peer-catalogue-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_IMPORT_RE }, () => ({
					path: "transport",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: ECHO_HOOK_IMPORT_RE }, () => ({
					path: "echo",
					namespace: "echo-fixture",
				}));
				builder.onResolve({ filter: CONVERSATION_INPUT_STORE_RE }, () => ({
					path: `${process.cwd()}/src/renderer/src/shared/store/conversation-input-store.ts`,
				}));
				builder.onResolve({ filter: OPTIONAL_QUERY_CLIENT_RE }, () => ({
					path: `${process.cwd()}/src/renderer/src/shared/hooks/use-optional-query-client.ts`,
				}));
				/*
				 * THE I18N CORE, resolved to its REAL file and to the CORE rather than the
				 * renderer door: the store's draft-selection model paints catalogue copy now,
				 * so this bundle reaches `@shared/i18n` where it never did before, and the door
				 * pulls `desktop-hooks` - a query client this node harness has no use for -
				 * while `t`, `currentLocale` and `formatList` are the framework-free module's
				 * own exports. Same seam `chat-sidebar-scope-paging.test.mjs` uses, and for the
				 * same reason.
				 */
				builder.onResolve({ filter: I18N_ENTRY }, () => ({
					path: `${process.cwd()}/src/i18n/index.ts`,
				}));
				builder.onLoad(
					{ filter: ANY_MODULE_RE, namespace: "echo-fixture" },
					() => ({
						contents:
							"export const echoPendingUser = () => {};\nexport const retractPendingUser = () => {};\nexport const retractLocalEcho = () => 'retracted';\nexport const peekLocalEcho = () => 'unseen';\nexport const paintPendingSend = () => undefined;\nexport const settlePendingSend = () => undefined;\nexport const hasPendingSend = () => false;\nexport const movePendingSendIdentity = () => undefined;\nexport const replacePendingSendText = () => undefined;\nexport const discardPendingSends = () => undefined;\nexport const pendingSendForView = () => null;\nexport const discardPendingEchoes = () => {};",
						loader: "js",
					}),
				);
				builder.onLoad({ filter: ANY_MODULE_RE, namespace: "fixture" }, () => ({
					contents: `export {DesktopControlError, UserFacingError, userFacingMessage} from ${JSON.stringify(
						`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
					)}
export const desktopResult = request => globalThis.__canonicalRequest(request);`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});
const storeBundlePath = new URL(
	`./_peers-store-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(storeBundlePath, bundle.outputFiles[0].text);
let module;
try {
	module = await import(storeBundlePath.href);
} finally {
	await unlink(storeBundlePath).catch(() => undefined);
}
const {
	useCanonicalSessionsStore: store,
	placementHeldIds,
	selectInitialCataloguePending,
} = module;

/*
 * A THIRD BUNDLE for the real `PeersCatalogueSync` component and `useFleetAsks`,
 * wired to the SAME canonical store module instance (via globalThis bridge) and
 * a recording `./mesh-store` double so every startup gate transition is tested
 * against real React effects and timers without needing a live daemon.
 */
globalThis.__peersSyncCanonicalStore = {
	useCanonicalSessionsStore: store,
	selectInitialCataloguePending,
};
globalThis.__peersSyncMeshCalls = {
	membership: [],
	peers: [],
	networks: [],
	sessions: [],
	peersRefetches: 0,
	networksRefetches: 0,
	membershipValue: "member",
};
globalThis.__peersSyncCapabilities = {
	data: {
		desktop_available: true,
		features: { peers: 1, session_catalogue: 2 },
	},
	isPending: false,
};
const syncBundle = await build({
	stdin: {
		contents: `
			export {
				PeersCatalogueSync,
				PEERS_CATALOGUE_STARTUP_SAFETY_MS,
				shouldWaitForLocalCatalogue,
			} from "./src/renderer/src/features/mesh/peers-catalogue";
			export {
				shouldEnableSidebarAsks,
				useFleetAsks,
			} from "./src/renderer/src/features/chat/fleet-asks";
			export { ChatDeviceNotice } from "./src/renderer/src/features/chat/device/chat-device-notice";
			export { useChatDeviceStore } from "./src/renderer/src/features/chat/device/chat-device-store";
			export { useOtherSurfacesAttention } from "./src/renderer/src/shared/components/navigation/use-other-surfaces-attention";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
	plugins: [
		{
			name: "peers-sync-fixture",
			setup(builder) {
				builder.onResolve({ filter: CANONICAL_STORE_ALIAS_RE }, () => ({
					path: "canonical-store",
					namespace: "sync-fixture",
				}));
				builder.onResolve({ filter: MESH_STORE_IMPORT_RE }, () => ({
					path: "mesh-store",
					namespace: "sync-fixture",
				}));
				builder.onResolve({ filter: DESKTOP_HOOKS_ALIAS_RE }, () => ({
					path: "desktop-hooks",
					namespace: "sync-fixture",
				}));
				builder.onResolve({ filter: OTHER_SURFACES_STUB_RE }, () => ({
					path: "other-surfaces-stubs",
					namespace: "sync-fixture",
				}));
				builder.onResolve({ filter: DESKTOP_API_IMPORT_RE }, () => ({
					path: "desktop-api",
					namespace: "sync-fixture",
				}));
				builder.onLoad(
					{ filter: ANY_MODULE_RE, namespace: "sync-fixture" },
					(args) => {
						if (args.path === "canonical-store") {
							return {
								contents: `
									export const useCanonicalSessionsStore = globalThis.__peersSyncCanonicalStore.useCanonicalSessionsStore;
									export const selectInitialCataloguePending = globalThis.__peersSyncCanonicalStore.selectInitialCataloguePending;
								`,
								loader: "js",
							};
						}
						if (args.path === "mesh-store") {
							return {
								contents: `
									export function useMeshMembership(enabled) {
										globalThis.__peersSyncMeshCalls.membership.push(Boolean(enabled));
										return enabled ? globalThis.__peersSyncMeshCalls.membershipValue : "unknown";
									}
									export function useMeshPeers(enabled) {
										globalThis.__peersSyncMeshCalls.peers.push(Boolean(enabled));
										return {
											data: undefined,
											refetch: () => {
												globalThis.__peersSyncMeshCalls.peersRefetches += 1;
												return Promise.resolve();
											},
										};
									}
									export function useMeshNetworks(enabled) {
										globalThis.__peersSyncMeshCalls.networks.push(Boolean(enabled));
										return {
											data: undefined,
											refetch: () => {
												globalThis.__peersSyncMeshCalls.networksRefetches += 1;
												return Promise.resolve();
											},
										};
									}
									export function useMeshSessions(enabled) {
										globalThis.__peersSyncMeshCalls.sessions.push(Boolean(enabled));
										return { data: undefined };
									}
									export function useMeshTransfer() {
										return { mutateAsync: async () => ({}) };
									}
									export const INVITE_ROLES = [];
									export const useTransferPreflight = () => ({ data: undefined });
								`,
								loader: "js",
							};
						}
						if (args.path === "desktop-hooks") {
							return {
								contents: `
									export const desktopKeys = {
										capabilities: ["desktop", "capabilities"],
										settings: ["desktop", "settings"],
									};
									export function desktopFeatureState(capabilities, feature, minimumVersion = 1) {
										if (!capabilities) return "unknown";
										if (!capabilities.desktop_available) return "unpaired";
										return (capabilities.features?.[feature] ?? 0) >= minimumVersion ? "enabled" : "below-version";
									}
									export function desktopFeatureEnabled(capabilities, feature, minimumVersion = 1) {
										return desktopFeatureState(capabilities, feature, minimumVersion) === "enabled";
									}
									export function useDesktopCapabilities() {
										return globalThis.__peersSyncCapabilities;
									}
								`,
								loader: "js",
							};
						}
						if (args.path === "other-surfaces-stubs") {
							return {
								contents: `
									export const useAidaMissedMessages = () => 0;
									export const useAidaTarget = () => ({ data: undefined });
									export const useBrowserAttention = () => ({ count: 0 });
									export const useMeshApprovals = () => ({ data: [] });
									export const waitingApprovalCount = () => 0;
									export const useNotificationsCount = () => ({ data: undefined });
									export const useProfileProposals = () => ({ data: undefined });
								`,
								loader: "js",
							};
						}
						return {
							contents: `
								export {
									DESKTOP_REFUSAL_PLACEHOLDER,
									DesktopControlError,
									UserFacingError,
									isDeadlineExceeded,
									isServerUnreachable,
									isServerUpdateStalledError,
									isServerUpdatingError,
									userFacingMessage,
								} from ${JSON.stringify(
									`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
								)};
								export const desktopResult = (request) => globalThis.__canonicalRequest(request);
							`,
							loader: "js",
							resolveDir: process.cwd(),
						};
					},
				);
			},
		},
	],
});
const syncBundlePath = new URL(
	`./_peers-sync-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(syncBundlePath, syncBundle.outputFiles[0].text);
let syncMod;
try {
	syncMod = await import(syncBundlePath.href);
} finally {
	await unlink(syncBundlePath).catch(() => undefined);
}
const {
	PeersCatalogueSync,
	PEERS_CATALOGUE_STARTUP_SAFETY_MS,
	shouldWaitForLocalCatalogue,
	shouldEnableSidebarAsks,
	useFleetAsks,
	ChatDeviceNotice,
	useChatDeviceStore,
	useOtherSurfacesAttention,
	QueryClient,
	QueryClientProvider,
} = syncMod;

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const prevGlobals = {
	window: globalThis.window,
	document: globalThis.document,
	HTMLElement: globalThis.HTMLElement,
	Element: globalThis.Element,
	Node: globalThis.Node,
	IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
};
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	HTMLElement: dom.window.HTMLElement,
	Element: dom.window.Element,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
after(() => {
	dom.window.close();
	Object.assign(globalThis, prevGlobals);
});

/*
 * A SECOND BUNDLE, the read's own normaliser: `mesh-types.ts` imports the
 * store's row TYPE only, so it bundles with nothing behind it and its widening
 * (the fields the sidebar's row reads) is executable here too.
 */
const typesBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/mesh/mesh-types"; export * from "./src/renderer/src/features/mesh/peer-presence";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const meshTypes = await import(
	`data:text/javascript;base64,${Buffer.from(typesBundle.outputFiles[0].text).toString("base64")}`
);

function reset() {
	calls.length = 0;
	answer = async () => ({ sessions: [], truncated: false });
	store.setState({
		sessions: [],
		drafts: {},
		scopes: {},
		head: {
			pageIds: [],
			tailIds: [],
			nextCursor: null,
			tailCursor: null,
			tailStarted: false,
			complete: false,
			loading: false,
			error: null,
			at: 0,
		},
		pinFacts: {},
		archiveFacts: {},
		placementFacts: {},
		peerDeviceFacts: {},
		peerDeviceSnapshotAt: 0,
		forgotten: {},
		activeSessionId: null,
		answerSeq: 0,
		loading: false,
		catalogueError: null,
		catalogueTransportFailed: false,
		truncated: false,
		error: null,
	});
}

/** A canonical row, as the store holds it. */
const row = (id, over = {}) => ({
	session_id: id,
	title: `Chat ${id}`,
	updated_at: 1,
	...over,
});

/** A row as the federated (peers-inclusive) answer carries it. */
const remoteRow = (id, over = {}) =>
	row(id, {
		locality: "remote",
		owner_device: "d_node",
		owner_device_name: "cloud-node-1",
		reachable: true,
		unreachable_reason: "",
		status: { code: "idle", label: "Idle" },
		...over,
	});

const localRow = (id, over = {}) =>
	row(id, { locality: "local", owner_device: "", ...over });

/** Land one answer the way the ambient sync does. */
const land = (rows, requestedAt) =>
	store.getState().settlePeerCatalogue(rows, requestedAt);

const factOf = (id) => store.getState().placementFacts[id];
const ids = () => store.getState().sessions.map((item) => item.session_id);

test("a federated answer lists its remote rows beside the local ones", () => {
	reset();
	store.setState({ sessions: [row("aaaaaaaaaaaa")] });
	const stamp = store.getState().beginAnswer();
	land([localRow("aaaaaaaaaaaa"), remoteRow("bbbbbbbbbbbb")], stamp);

	assert.deepEqual(
		ids(),
		["aaaaaaaaaaaa", "bbbbbbbbbbbb"],
		"the remote row is appended in the answer's own order",
	);
	const remote = store.getState().sessions[1];
	assert.equal(remote.locality, "remote");
	assert.equal(remote.owner_device, "d_node");
	assert.equal(remote.owner_device_name, "cloud-node-1");
	assert.deepEqual(remote.status, { code: "idle", label: "Idle" });
	assert.equal(
		factOf("bbbbbbbbbbbb")?.locality,
		"remote",
		"the row is held by a fact, so a plain page cannot drop it",
	);
	assert.deepEqual(placementHeldIds(store.getState().placementFacts), [
		"bbbbbbbbbbbb",
	]);
});

test("a second answer refreshes the held row rather than duplicating it", () => {
	reset();
	const first = store.getState().beginAnswer();
	land([remoteRow("bbbbbbbbbbbb")], first);
	const second = store.getState().beginAnswer();
	land([remoteRow("bbbbbbbbbbbb", { title: "Renamed on the peer" })], second);
	assert.deepEqual(ids(), ["bbbbbbbbbbbb"], "one row, not two");
	assert.equal(store.getState().sessions[0].title, "Renamed on the peer");
});

test("a fact the answer speaks about settles to the wire's pair", () => {
	reset();
	store.setState({ sessions: [row("cccccccccccc")] });
	store.getState().settlePlacement("cccccccccccc", {
		locality: "remote",
		owner_device: "d_stale",
	});
	const stamp = store.getState().beginAnswer();
	land([remoteRow("cccccccccccc")], stamp);

	assert.equal(
		factOf("cccccccccccc")?.owner_device,
		"d_node",
		"the wire's own device replaced the stale pair",
	);
});

test("a fact written after the request started is left alone", () => {
	reset();
	store.setState({ sessions: [row("cccccccccccc")] });
	/*
	 * The request's own stamp first, THEN a write - which is exactly the create
	 * or move landing while the read is in flight: its fact is newer than the
	 * question and the answer must not undo it.
	 */
	const stamp = store.getState().beginAnswer();
	store.getState().settlePlacement("cccccccccccc", {
		locality: "remote",
		owner_device: "d_created",
	});
	land([localRow("cccccccccccc")], stamp);

	assert.equal(
		factOf("cccccccccccc")?.owner_device,
		"d_created",
		"the newer fact survives an answer whose question predates it",
	);
	assert.equal(factOf("cccccccccccc")?.locality, "remote");
});

test("an id that moved home stops wearing the mark in the same write", () => {
	reset();
	store.setState({ sessions: [row("dddddddddddd", { locality: "remote" })] });
	store.getState().settlePlacement("dddddddddddd", {
		locality: "remote",
		owner_device: "d_node",
	});
	const stamp = store.getState().beginAnswer();
	land([localRow("dddddddddddd")], stamp);

	assert.equal(
		store.getState().sessions[0].locality,
		"local",
		"the row merged the wire's own local pair",
	);
	assert.equal(factOf("dddddddddddd")?.locality, "local");
	assert.deepEqual(
		placementHeldIds(store.getState().placementFacts),
		[],
		"a local fact protects nothing, which is the drop rule",
	);
});

test("an owner that answered without the id drops the row", () => {
	reset();
	store.setState({
		sessions: [row("eeeeeeeeeeee", { locality: "remote" })],
	});
	store.getState().settlePlacement("eeeeeeeeeeee", {
		locality: "remote",
		owner_device: "d_node",
	});
	const stamp = store.getState().beginAnswer();
	/*
	 * The answer carries ANOTHER row from the same device and not this one: the
	 * device answered (its rows are only ever contributed by a reachable peer),
	 * so the absence is the owner's own statement that the conversation is gone.
	 */
	land([remoteRow("ffffffffffff")], stamp);

	assert.deepEqual(ids(), ["ffffffffffff"], "the deleted-on-peer row is gone");
	assert.equal(factOf("eeeeeeeeeeee"), undefined, "and its fact with it");
});

test("no prune against an owner that was silent", () => {
	reset();
	store.setState({
		sessions: [row("eeeeeeeeeeee", { locality: "remote" })],
	});
	store.getState().settlePlacement("eeeeeeeeeeee", {
		locality: "remote",
		owner_device: "d_node",
	});
	const stamp = store.getState().beginAnswer();
	/*
	 * A local row only: the relay contributes NO rows for a peer that did not
	 * answer, so this answer says nothing about `d_node` and the cached row
	 * stays - the switch-off case must not read as a deletion.
	 */
	land([localRow("aaaaaaaaaaaa")], stamp);

	assert.ok(
		ids().includes("eeeeeeeeeeee"),
		"a silent owner proves nothing about its rows",
	);
	assert.equal(factOf("eeeeeeeeeeee")?.locality, "remote");
});

test("an answer older than the fact never prunes it", () => {
	reset();
	store.setState({
		sessions: [
			row("eeeeeeeeeeee", { locality: "remote" }),
			row("ffffffffffff", { locality: "remote" }),
		],
	});
	const stale = store.getState().beginAnswer();
	store.getState().settlePlacement("eeeeeeeeeeee", {
		locality: "remote",
		owner_device: "d_node",
	});
	/*
	 * Now the answer whose question predates that write lands, carrying another
	 * `d_node` row and not this one: the fact is newer than the read, so the
	 * read's silence about the id is not evidence.
	 */
	land([remoteRow("ffffffffffff")], stale);
	assert.ok(
		ids().includes("eeeeeeeeeeee"),
		"a fact newer than the answer's request is never pruned",
	);
});

test("the normaliser carries the fields the sidebar's row reads", () => {
	const [remote] = meshTypes.sessionRows({
		sessions: [
			{
				id: "bbbbbbbbbbbb",
				name: "Remote: deployment notes",
				mtime: 1791223667.8,
				locality: "remote",
				owner_device: "d_node",
				owner_device_name: "cloud-node-1",
				reachable: false,
				unreachable_reason: "link down 4m ago",
				archived: false,
				pinned: false,
				created_at: 1791220000,
				status: { code: "approval", label: "Approval needed" },
				binding: { agent: null, team: "docs-pod" },
				opened_by: { agent: "coder", label: "Chat", session: "aaaa00000001" },
				subagents_running: 2,
				subagents_queued: null,
			},
		],
	});
	assert.equal(remote.locality, "remote");
	assert.equal(remote.reachable, false);
	assert.equal(remote.unreachable_reason, "link down 4m ago");
	assert.deepEqual(remote.status, {
		code: "approval",
		label: "Approval needed",
	});
	assert.deepEqual(remote.binding, { agent: null, team: "docs-pod" });
	assert.deepEqual(remote.opened_by, {
		agent: "coder",
		label: "Chat",
		session: "aaaa00000001",
	});
	assert.equal(remote.created_at, 1791220000);
	assert.equal(remote.subagents_running, 2);
	assert.equal(remote.subagents_queued, null);

	const canonical = meshTypes.toCatalogueRow(remote);
	assert.equal(canonical.session_id, "bbbbbbbbbbbb");
	assert.equal(canonical.title, "Remote: deployment notes");
	assert.equal(canonical.updated_at, 1791223667.8);
	assert.equal(canonical.locality, "remote");
	assert.deepEqual(canonical.status, remote.status);

	const sparse = meshTypes.sessionRows({
		sessions: [
			{
				id: "bbbbbbbbbbbb",
				name: "",
				mtime: 1,
				locality: "remote",
				status: "not-an-object",
			},
		],
	});
	assert.equal(
		"status" in sparse[0],
		false,
		"an object that did not arrive is omitted, not invented",
	);
	assert.equal("binding" in sparse[0], false);
});

test("device facts override held reachable rows, preserve slot/status, and clear on recovery", () => {
	reset();
	const original = remoteRow("presence-fixture");
	const first = store.getState().beginAnswer();
	land([original], first);
	const downAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([], downAt, {
		d_node: {
			reachable: false,
			last_seen_at: 100,
			reason: "relay timeout",
			at: downAt,
		},
	});
	let held = store.getState().sessions[0];
	assert.equal(held.session_id, original.session_id);
	assert.deepEqual(held.status, original.status);
	assert.equal(held.link_down, true);
	assert.equal(held.reachable, false);
	assert.equal(held.last_seen_at, 100);
	assert.equal(held.link_down_reason, "relay timeout");
	// A late old peer answer and stale session reachable=true cannot revive the link.
	store.getState().settlePeerCatalogue([original], first, {
		d_node: {
			reachable: true,
			last_seen_at: 90,
			reason: null,
			at: first,
		},
	});
	assert.equal(store.getState().sessions[0].link_down, true);
	const recoveredAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([original], recoveredAt, {
		d_node: {
			reachable: true,
			last_seen_at: 200,
			reason: null,
			at: recoveredAt,
		},
	});
	held = store.getState().sessions[0];
	assert.equal(held.link_down, false);
	assert.equal(held.reachable, true);
	assert.equal(held.link_down_reason, null);
	assert.deepEqual(held.status, original.status);
});

test("peer device map rejects late answers and never mutates local or unknown-owner rows", () => {
	const down = {
		reachable: false,
		last_seen_at: 100,
		reason: "timeout",
		at: 3,
	};
	const up = { reachable: true, last_seen_at: 200, reason: null, at: 4 };
	const held = { d_node: down };
	const stale = meshTypes.mergePeerDeviceFacts(held, {
		d_node: { ...up, at: 2 },
	});
	assert.equal(stale.d_node, down);
	assert.equal(held.d_node, down);
	const recovered = meshTypes.mergePeerDeviceFacts(stale, { d_node: up });
	assert.equal(recovered.d_node, up);
	const local = localRow("local-fixture");
	assert.equal(meshTypes.applyPeerDeviceFact(local, held), local);
	const unknown = remoteRow("unknown-fixture", { owner_device: "unknown" });
	assert.equal(meshTypes.applyPeerDeviceFact(unknown, held), unknown);
});

test("peer-only refresh and a replayed old session answer cannot resurrect a real deletion", async () => {
	reset();
	const original = remoteRow("delete-peer-fixture");
	const at = store.getState().beginAnswer();
	land([original], at);
	const deleted = await store.getState().deleteSession(original.session_id);
	assert.deepEqual(deleted, { ok: true });
	assert.equal(calls.at(-1).op, "sessions.delete");
	assert.equal(store.getState().sessions.length, 0);
	const peersAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue(
		[],
		0,
		{
			d_node: {
				reachable: false,
				last_seen_at: 100,
				reason: "timeout",
				at: peersAt,
			},
		},
		peersAt,
	);
	assert.equal(store.getState().sessions.length, 0);
	land([original], at);
	assert.equal(store.getState().sessions.length, 0);
	assert.ok(store.getState().forgotten[original.session_id]);
});

test("an old remote upsert never overwrites a newer local placement", () => {
	reset();
	const original = remoteRow("moved-home-fixture");
	const at = store.getState().beginAnswer();
	land([original], at);
	store.getState().settlePlacement(original.session_id, {
		locality: "local",
		owner_device: "",
	});
	land([original], at);
	assert.equal(
		store.getState().placementFacts[original.session_id].locality,
		"local",
	);
	assert.equal(store.getState().sessions[0].locality, "local");
});

test("complete peer snapshots prune removed devices and order absence against late answers", () => {
	reset();
	const original = remoteRow("removed-device-fixture");
	const at = store.getState().beginAnswer();
	land([original], at);
	const downAt = store.getState().beginAnswer();
	const down = {
		reachable: false,
		last_seen_at: 100,
		reason: "timeout",
		at: downAt,
	};
	store.getState().settlePeerCatalogue([], 0, { d_node: down }, downAt);
	assert.equal(store.getState().sessions[0].link_down, true);
	const removedAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([], 0, {}, removedAt);
	assert.deepEqual(store.getState().peerDeviceFacts, {});
	assert.equal(store.getState().sessions.length, 0);
	store.getState().settlePeerCatalogue([], 0, { d_node: down }, downAt);
	assert.deepEqual(store.getState().peerDeviceFacts, {});
	assert.equal(store.getState().peerDeviceSnapshotAt, removedAt);
	const recoveryAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue(
		[],
		0,
		{
			d_node: {
				reachable: true,
				last_seen_at: 200,
				reason: null,
				at: recoveryAt,
			},
		},
		recoveryAt,
	);
	land([original], store.getState().beginAnswer());
	assert.equal(store.getState().sessions[0].link_down, false);
	assert.equal(store.getState().sessions[0].reachable, true);
});

test("removal lapses a held link mark even when a newer placement protects its row", () => {
	reset();
	land([remoteRow("protected-removal")], store.getState().beginAnswer());
	const downAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue(
		[],
		0,
		{
			d_node: {
				reachable: false,
				last_seen_at: 100,
				reason: "timeout",
				at: downAt,
			},
		},
		downAt,
	);
	const removalAt = store.getState().beginAnswer();
	store.getState().settlePlacement("protected-removal", {
		locality: "remote",
		owner_device: "d_node",
	});
	store.getState().settlePeerCatalogue([], 0, {}, removalAt);
	assert.equal(store.getState().sessions.length, 1);
	assert.equal(store.getState().sessions[0].link_down, false);
	assert.equal(store.getState().sessions[0].peer_reach, "unknown");
});

test("a relay redial verdict softens link-down to reconnecting, then escalates", () => {
	reset();
	const original = remoteRow("redial-fixture");
	land([original], store.getState().beginAnswer());
	const graceAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([], graceAt, {
		d_node: {
			reachable: false,
			last_seen_at: 100,
			reason: "timeout",
			redial_state: "reconnecting",
			at: graceAt,
		},
	});
	let held = store.getState().sessions[0];
	assert.equal(held.link_down, true, "every link-down guard still holds");
	assert.equal(held.link_reconnecting, true);
	assert.equal(held.last_seen_at, 100);
	const downAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([], downAt, {
		d_node: {
			reachable: false,
			last_seen_at: 100,
			reason: "timeout",
			redial_state: "down",
			at: downAt,
		},
	});
	held = store.getState().sessions[0];
	assert.equal(held.link_down, true);
	assert.equal(held.link_reconnecting, false);
	// An older backend sends no verdict: link-down stays loud, as before.
	const legacyAt = store.getState().beginAnswer();
	store.getState().settlePeerCatalogue([], legacyAt, {
		d_node: {
			reachable: false,
			last_seen_at: 100,
			reason: "timeout",
			at: legacyAt,
		},
	});
	assert.equal(store.getState().sessions[0].link_reconnecting, false);
});

test("selectInitialCataloguePending covers Frame-1, in-flight, empty success, populated success, routine refresh, and first-head failure", async () => {
	reset();
	// 1. Frame-1 mount before ChatSidebar's effect sets loading=true.
	assert.equal(selectInitialCataloguePending(store.getState()), true);

	// 2. First head read in flight (`loading=true`, `head.at=0`).
	let releaseFirst;
	answer = async () => {
		await new Promise((resolve) => {
			releaseFirst = resolve;
		});
		return { sessions: [], truncated: false };
	};
	const emptyFlight = store.getState().fetchSessions(50, false, "ensure");
	assert.equal(store.getState().loading, true);
	assert.equal(selectInitialCataloguePending(store.getState()), true);

	// 3. Empty-store success commits `head.at > 0` and settles pending -> false.
	releaseFirst();
	await emptyFlight;
	assert.ok(store.getState().head.at > 0);
	assert.equal(store.getState().sessions.length, 0);
	assert.equal(selectInitialCataloguePending(store.getState()), false);

	// 4. Populated success commits `head.at > 0` and stays false during routine refreshes.
	reset();
	answer = async () => ({
		sessions: [
			{
				id: "populated0001",
				name: "Populated chat",
				mtime: 100,
			},
		],
		truncated: false,
	});
	await store.getState().fetchSessions(50, false, "refresh");
	assert.ok(store.getState().head.at > 0);
	assert.equal(selectInitialCataloguePending(store.getState()), false);

	let releaseRoutine;
	answer = async () => {
		await new Promise((resolve) => {
			releaseRoutine = resolve;
		});
		return { sessions: [], truncated: false };
	};
	const routineFlight = store.getState().fetchSessions(50, false, "refresh");
	assert.equal(store.getState().loading, true);
	assert.equal(
		selectInitialCataloguePending(store.getState()),
		false,
		"routine refreshes after the first head must not re-engage the startup gate",
	);
	releaseRoutine();
	await routineFlight;

	// 5. Failed first head sets `catalogueError !== null` and settles pending -> false.
	reset();
	answer = async () => {
		throw new Error("catalogue unavailable");
	};
	await store.getState().fetchSessions(50, false, "refresh");
	assert.equal(store.getState().head.at, 0);
	assert.ok(store.getState().catalogueError);
	assert.equal(selectInitialCataloguePending(store.getState()), false);
});

test("PeersCatalogueSync gates all 3 ambient mesh hooks until initial catalogue settles, honors waitForLocalCatalogue=false, and fires safety valve", async (t) => {
	assert.equal(PEERS_CATALOGUE_STARTUP_SAFETY_MS, 5_000);
	assert.equal(
		shouldWaitForLocalCatalogue({
			waitForLocalCatalogue: true,
			initialPending: true,
			safetyExpired: false,
		}),
		true,
	);
	assert.equal(
		shouldWaitForLocalCatalogue({
			waitForLocalCatalogue: false,
			initialPending: true,
			safetyExpired: false,
		}),
		false,
	);
	assert.equal(
		shouldWaitForLocalCatalogue({
			waitForLocalCatalogue: true,
			initialPending: true,
			safetyExpired: true,
		}),
		false,
	);

	const clearMeshCalls = () => {
		globalThis.__peersSyncMeshCalls.membership.length = 0;
		globalThis.__peersSyncMeshCalls.peers.length = 0;
		globalThis.__peersSyncMeshCalls.sessions.length = 0;
		globalThis.__peersSyncMeshCalls.membershipValue = "member";
	};

	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	// Frame-1 startup: head.at=0, loading=false -> all 3 mesh hooks suppressed.
	reset();
	clearMeshCalls();
	await act(async () => {
		root.render(
			React.createElement(PeersCatalogueSync, {
				enabled: true,
				waitForLocalCatalogue: true,
				startupSafetyMs: 40,
			}),
		);
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), false);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), false);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), false);

	// While local head is actively loading, safety timer is cleared and mesh stays gated.
	await act(async () => {
		store.setState({ loading: true });
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 65));
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), false);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), false);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), false);

	// First local head commits -> all 3 ambient mesh hooks release immediately.
	await act(async () => {
		store.setState({
			loading: false,
			head: { ...store.getState().head, at: 1 },
		});
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), true);

	// Routine refresh (`loading=true` with `head.at > 0`) keeps mesh running.
	await act(async () => {
		store.setState({ loading: true });
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), true);

	// Failed first head (`catalogueError !== null`) also releases all 3 mesh hooks.
	await act(async () => root.render(null));
	reset();
	clearMeshCalls();
	await act(async () => {
		root.render(
			React.createElement(PeersCatalogueSync, {
				enabled: true,
				waitForLocalCatalogue: true,
				startupSafetyMs: 5_000,
			}),
		);
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), false);
	await act(async () => {
		store.setState({ catalogueError: "daemon unreachable" });
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), true);

	// Older backend (`waitForLocalCatalogue=false`) never waits on Frame 1.
	await act(async () => root.render(null));
	reset();
	clearMeshCalls();
	await act(async () => {
		root.render(
			React.createElement(PeersCatalogueSync, {
				enabled: true,
				waitForLocalCatalogue: false,
			}),
		);
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), true);

	// Standalone route with no ChatSidebar (`head.at=0, loading=false`): safety
	// valve fires after `startupSafetyMs` and releases all 3 mesh hooks.
	await act(async () => root.render(null));
	reset();
	clearMeshCalls();
	await act(async () => {
		root.render(
			React.createElement(PeersCatalogueSync, {
				enabled: true,
				waitForLocalCatalogue: true,
				startupSafetyMs: 30,
			}),
		);
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), false);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 60));
	});
	assert.equal(globalThis.__peersSyncMeshCalls.membership.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.sessions.at(-1), true);
});

test("useFleetAsks honors optional enabled flag so startup can defer asks.list until initial catalogue settles", async (t) => {
	reset();
	answer = async (request) => {
		if (request.op === "asks.list") return { asks: [] };
		return { sessions: [], truncated: false };
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const Harness = ({ enabled }) => {
		const asks = useFleetAsks(enabled);
		return React.createElement(
			"span",
			{ "data-asks-count": "true" },
			asks.rows === null ? "pending" : String(asks.rows.length),
		);
	};
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	});

	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Harness, { enabled: false }),
			),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.equal(
		calls.filter((req) => req.op === "asks.list").length,
		0,
		"asks.list must not fire while enabled=false",
	);

	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Harness, { enabled: true }),
			),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	assert.equal(
		calls.filter((req) => req.op === "asks.list").length,
		1,
		"asks.list fires once enabled transitions to true",
	);
	assert.equal(container.querySelector("[data-asks-count]").textContent, "0");
});

test("shouldEnableSidebarAsks holds asks.list on Frame 1 before capabilities resolve and releases on settle, error, or below-version", async (t) => {
	reset();
	answer = async (request) => {
		if (request.op === "asks.list") return { asks: [] };
		return { sessions: [], truncated: false };
	};
	// Pure startup transitions:
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "unknown",
			capabilitiesPending: true,
			initialPending: false,
		}),
		false,
		"Frame 1 before capabilities resolves must hold asks.list",
	);
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "enabled",
			capabilitiesPending: false,
			initialPending: true,
		}),
		false,
		"once capabilities resolves with session_catalogue v2, hold until initial head settles",
	);
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "enabled",
			capabilitiesPending: false,
			initialPending: false,
		}),
		true,
		"initial local head settled -> release asks.list",
	);
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "unknown",
			capabilitiesPending: false,
			initialPending: false,
		}),
		true,
		"capabilities fetch error -> release asks.list immediately",
	);
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "below-version",
			capabilitiesPending: false,
			initialPending: false,
		}),
		true,
		"older backend without session_catalogue v2 -> release asks.list immediately",
	);
	assert.equal(
		shouldEnableSidebarAsks({
			catalogueState: "unpaired",
			capabilitiesPending: false,
			initialPending: false,
		}),
		true,
		"unpaired desktop -> do not wedge asks.list gate",
	);

	// Drive real useFleetAsks across pre-capabilities -> ready+pending -> settled.
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const Harness = ({ catalogueState, capabilitiesPending }) => {
		const initialPending = store(
			(s) => catalogueState === "enabled" && selectInitialCataloguePending(s),
		);
		useFleetAsks(
			shouldEnableSidebarAsks({
				catalogueState,
				capabilitiesPending,
				initialPending,
			}),
		);
		return null;
	};
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	});

	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Harness, {
					catalogueState: "unknown",
					capabilitiesPending: true,
				}),
			),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.equal(
		calls.filter((req) => req.op === "asks.list").length,
		0,
		"no asks.list while capabilities is pending",
	);

	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client },
				React.createElement(Harness, {
					catalogueState: "enabled",
					capabilitiesPending: false,
				}),
			),
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.equal(
		calls.filter((req) => req.op === "asks.list").length,
		0,
		"still no asks.list once capabilities resolves while head.at === 0",
	);

	await act(async () => {
		store.setState({ head: { ...store.getState().head, at: 1 } });
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	assert.equal(
		calls.filter((req) => req.op === "asks.list").length,
		1,
		"asks.list fires once initial local head settles",
	);
});

test("ChatDeviceNotice disables mesh reads when no move notice is active and enables them with Check again when active", async (t) => {
	reset();
	useChatDeviceStore.setState({ moves: {} });
	globalThis.__peersSyncMeshCalls.peers.length = 0;
	globalThis.__peersSyncMeshCalls.networks.length = 0;
	globalThis.__peersSyncMeshCalls.peersRefetches = 0;
	globalThis.__peersSyncMeshCalls.networksRefetches = 0;

	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		useChatDeviceStore.setState({ moves: {} });
	});

	// Cold open / ordinary chat without an active move: both mesh reads disabled.
	await act(async () => {
		root.render(React.createElement(ChatDeviceNotice, { sessionId: "s1" }));
	});
	assert.equal(container.innerHTML, "");
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), false);
	assert.equal(globalThis.__peersSyncMeshCalls.networks.at(-1), false);

	// Active refused move notice: both mesh reads enable and Check again refetches.
	await act(async () => {
		useChatDeviceStore.getState().refuseMove("s1", {
			from: "local",
			to: "d_peer",
			name: "build-box",
			keep: false,
			canWait: false,
			plan: null,
			refusal: {
				code: "unreachable",
				sentence: "Peer unreachable",
				unconfirmed: false,
			},
		});
	});
	assert.equal(globalThis.__peersSyncMeshCalls.peers.at(-1), true);
	assert.equal(globalThis.__peersSyncMeshCalls.networks.at(-1), true);
	const buttons = [...container.querySelectorAll("button")];
	const recheckBtn = buttons.find((btn) =>
		btn.textContent?.toLowerCase().includes("check"),
	);
	assert.ok(recheckBtn, "refused notice renders Check again button");
	await act(async () => {
		recheckBtn.click();
	});
	assert.equal(globalThis.__peersSyncMeshCalls.peersRefetches, 1);
	assert.equal(globalThis.__peersSyncMeshCalls.networksRefetches, 1);
});

test("useOtherSurfacesAttention gates useMeshMembership behind initial catalogue settlement", async (t) => {
	reset();
	globalThis.__peersSyncMeshCalls.membership.length = 0;
	globalThis.__peersSyncCapabilities = {
		data: {
			desktop_available: true,
			features: { peers: 1, session_catalogue: 2 },
		},
		isPending: false,
	};

	const Harness = () => {
		useOtherSurfacesAttention();
		return null;
	};
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	await act(async () => {
		root.render(React.createElement(Harness));
	});
	assert.equal(
		globalThis.__peersSyncMeshCalls.membership.at(-1),
		false,
		"useOtherSurfacesAttention holds useMeshMembership while head.at === 0",
	);

	await act(async () => {
		store.setState({ head: { ...store.getState().head, at: 1 } });
	});
	assert.equal(
		globalThis.__peersSyncMeshCalls.membership.at(-1),
		true,
		"useOtherSurfacesAttention releases useMeshMembership once initial head commits",
	);

	// Older backend without session_catalogue v2 releases immediately even at head.at === 0.
	await act(async () => root.render(null));
	reset();
	globalThis.__peersSyncMeshCalls.membership.length = 0;
	globalThis.__peersSyncCapabilities = {
		data: { desktop_available: true, features: { peers: 1 } },
		isPending: false,
	};
	await act(async () => {
		root.render(React.createElement(Harness));
	});
	assert.equal(
		globalThis.__peersSyncMeshCalls.membership.at(-1),
		true,
		"older backend without session_catalogue v2 never waits",
	);
});
