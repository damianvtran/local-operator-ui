#!/usr/bin/env node
/**
 * The Mesh tab's pure half, and the wiring that decides whether it mounts at all.
 *
 * WHAT THIS FILE IS FOR. A mesh tab's interesting behaviour is not "does it draw a
 * box" - a frame shows that - it is the set of claims the tab makes about a mesh
 * the reader cannot see for themselves:
 *
 *   - a device in two networks is ONE node with TWO edges (the plan's § 1), because
 *     collapsing the other way draws the same laptop twice and hides the fact the
 *     view exists to show;
 *   - a poll that changes nothing does not move a node, because the slot assignment
 *     is retained rather than re-solved;
 *   - "unreachable" and "not answered" are DIFFERENT claims, so a missing session
 *     count is never rendered as a zero;
 *   - a sparse row from the backend cannot throw, because the normaliser is the
 *     boundary and one `TypeError` above it replaces the whole window with the
 *     error boundary (the defect PR #498's round-1 review reproduced);
 *   - zooming about the pointer keeps the world point under the pointer invariant,
 *     which is the whole content of "zoom about the cursor" and is invisible to a
 *     single still.
 *
 * HOW EACH PART IS DRIVEN:
 *
 *   - the pure modules are BUNDLED and CALLED (`esbuild` in memory, the shipped TS
 *     paths, no second build) - the same shape `scripts/analytics-rate-format.test.mjs`
 *     uses. They import nothing but each other, so there is no fixture dialect here —
 *     `mesh-approvals` joins them and reaches the renderer's `@shared` seam (the
 *     query client and the desktop API), so the one bundle carries the sibling
 *     harnesses' alias, esbuild being unable to read tsconfig paths;
 *   - the structural-sharing claim uses the REAL `replaceEqualDeep` that React Query
 *     itself applies to a refetch result, rather than a re-implementation of it, so
 *     the invariant is asserted against the mechanism that actually holds it;
 *   - the WIRING invariants are properties of the shipped source rather than of a
 *     function - the route's gate, the nav row's gate, the op classification - so
 *     they are pinned by reading the files and asserting the one expression that
 *     carries each decision. Each pin says what it pins and what would have to come
 *     here instead of quietly dropping it. (No jsdom in this tree, and this change
 *     is not the place to add one - the call `scripts/move-session.test.mjs`
 *     documents.)
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

import { withAbsentLocale } from "./i18n/absent-locale.mjs";

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/mesh/mesh-types";
			export * from "./src/renderer/src/features/mesh/mesh-graph";
			export * from "./src/renderer/src/features/mesh/mesh-reach";
			export * from "./src/renderer/src/features/mesh/mesh-scope";
			export * from "./src/renderer/src/features/mesh/mesh-positions";
			export * from "./src/renderer/src/features/mesh/mesh-sessions";
			export * from "./src/renderer/src/features/mesh/mesh-drop";
			export * from "./src/renderer/src/features/mesh/mesh-drag";
			export * from "./src/renderer/src/features/mesh/mesh-approvals";
export { desktopResult } from "./src/renderer/src/shared/api/local-operator/desktop-api";
export { defaultQueryOptions } from "./src/renderer/src/shared/api/query-client";
export { QueryClient } from "@tanstack/react-query";
 export { t, setLocale, registerCatalogue, clearRegisteredCatalogues, currentLocale } from "./src/i18n";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	/*
	 * THE ONE ALIAS, and it exists because `mesh-approvals` joins this bundle: it (and
	 * the mesh store it reads its key from) import the desktop API and the query client
	 * through the renderer's `@shared` alias, and esbuild cannot read tsconfig paths —
	 * the same note `scripts/aida-rail-marks.test.mjs` carries. Scoped to `@shared` so
	 * every relative specifier in this bundle keeps resolving exactly as it did.
	 */
	alias: {
		"@shared": "./src/renderer/src/shared",
	},
	write: false,
});

const mesh = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/*
 * A SECOND BUNDLE, FOR THE CONTRACT ITSELF. The deadline arithmetic and the endpoint
 * mapping are decisions of the shared contract rather than of the feature, and they
 * are the ones a front end can get wrong invisibly: a transfer left on the 20 s
 * control budget gives up before the route answers, and a wrong path or body key is a
 * 422 that no frame would show.
 */
const contractBundle = await build({
	stdin: {
		contents: `export * from "./src/shared/desktop-contract";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	write: false,
});

mesh.setLocale("en");

const contractRuntime = await import(
	`data:text/javascript;base64,${Buffer.from(contractBundle.outputFiles[0].text).toString("base64")}`
);

const {
	peerList,
	networkTopology,
	meshGraph,
	meshSummary,
	deviceDisplayName,
	deviceIdentityText,
	compactDeviceId,
	deviceStatLine,
	meshNodeCount,
	assignSlots,
	meshGeometry,
	fitTransform,
	keepNodeVisible,
	zoomAbout,
	NODE_WIDTH,
	NODE_HEIGHT,
	NODE_BODY_HEIGHT,
	NODE_CHIP_BAND,
	DEVICE_HEIGHT,
	MIN_FIT_SCALE,
	ROW_GAP,
	PAD,
	SCOPE_OPEN_GAP,
	SCOPE_LEVEL_STEP,
	SCOPE_LEVEL_INSET,
	scopeOpenGap,
	scopeTopClearance,
	scopeStacks,
	openingLevels,
	deviceReach,
	reachWords,
	reachSentence,
	attemptWords,
	deviceActivity,
	REACH_INK,
	NOT_ATTEMPTED_SENTENCES,
	parseEndpoint,
	subnet24,
	prefixGroups,
	prefixWords,
	declaredScope,
	sessionRows,
	transferReceipt,
	meshRefusal,
	CHIP_LIMIT,
	sessionStripeKey,
	sessionsByDevice,
	ownerOf,
	deviceSessionTotal,
	resolveDrop,
	planConfirm,
	moveOptionCaption,
	hoverSentence,
	DRAG_THRESHOLD_PX,
	IDLE_DRAG,
	dragReducer,
	draggedSessionId,
} = mesh;

/* ------------------------------------------------------------------ fixtures */

const DEVICE_A = `d_${"a".repeat(32)}`;
const DEVICE_B = `d_${"b".repeat(32)}`;
const DEVICE_C = `d_${"c".repeat(32)}`;
const DEVICE_D = `d_${"d".repeat(32)}`;
const DEVICE_E = `d_${"e".repeat(32)}`;
const NET_ONE = `n_${"1".repeat(24)}`;
const NET_TWO = `n_${"2".repeat(24)}`;

const member = (device_id, overrides = {}) => ({
	device_id,
	name: "",
	role: "drive",
	capabilities: ["sessions"],
	active: true,
	suspect: false,
	endpoints: [],
	last_seen_at: null,
	reachable: true,
	reason: "",
	// The operator's DECLARED scope, which no backend sends yet: `""` is the shipped
	// state and the `declared` tier's only input (see `mesh-scope.ts`).
	scope: "",
	...overrides,
});

const network = (network_id, members, overrides = {}) => ({
	network_id,
	name: "",
	epoch: 1,
	trust: "active",
	members,
	...overrides,
});

const peer = (device_id, overrides = {}) => ({
	device_id,
	name: "",
	reachable: true,
	unreachable_reason: "",
	last_seen_at: null,
	session_count: 0,
	rtt_ms: null,
	...overrides,
});

/**
 * THE TOPOLOGY THE PLAN MEASURES: five devices across two networks with one device
 * in both, which is the case that separates "one node, two edges" from "two nodes".
 */
const overlapping = () => ({
	topology: networkTopology({
		self_device_id: DEVICE_A,
		networks: [
			network(NET_ONE, [
				member(DEVICE_A),
				member(DEVICE_B, { name: "devon-laptop" }),
				member(DEVICE_C, {
					name: "workshop-mini",
					// The wire's own agreement: a device that is not reachable is not reachable on
					// any membership either (the relay answers both reads from one peer table).
					// A stale membership disagreeing with a fresh peer answer is covered below.
					reachable: false,
					reason: "no route to it",
					last_seen_at: 1_700_000_000,
				}),
			]),
			network(NET_TWO, [
				member(DEVICE_A),
				member(DEVICE_B, { name: "devon-laptop" }),
			]),
		],
	}),
	peers: peerList({
		self_device_id: DEVICE_A,
		peers: [
			peer(DEVICE_B, {
				name: "devon-laptop",
				session_count: 2,
				last_seen_at: 1_700_000_060,
			}),
			peer(DEVICE_C, {
				name: "workshop-mini",
				reachable: false,
				unreachable_reason: "no route to it",
				session_count: 7,
			}),
		],
	}),
});

/* --------------------------------------------------------------- normalisers */

test("a peer row that cannot be keyed or described is dropped, not drawn", () => {
	const list = peerList({
		self_device_id: DEVICE_A,
		degraded: ["peer_sessions_unavailable"],
		peers: [
			// No id: it could not be a section key or a React key.
			peer(""),
			// No reachability answer: every reader of this field makes a claim with
			// it, and neither value means "I do not know".
			{ ...peer(DEVICE_B), reachable: undefined },
			peer(DEVICE_C, { name: "workshop-mini" }),
		],
	});
	assert.deepEqual(
		list.peers.map((row) => row.device_id),
		[DEVICE_C],
		"only the row that answers both questions survives",
	);
	assert.equal(list.self_device_id, DEVICE_A);
	assert.deepEqual(list.degraded, ["peer_sessions_unavailable"]);
});

test("the peer catalogue is deduped by device id, first answer wins", () => {
	const list = peerList({
		peers: [
			peer(DEVICE_B, { name: "devon-laptop", session_count: 2 }),
			// The relay's peer table answers per MEMBERSHIP, so a device in two
			// networks arrives twice; the catalogue is a set of devices.
			peer(DEVICE_B, {
				name: "devon-laptop",
				session_count: 9,
				reachable: false,
			}),
		],
	});
	assert.equal(list.peers.length, 1);
	assert.equal(
		list.peers[0].session_count,
		2,
		"the first entry for a device wins",
	);
});

test("a sparse topology row leaves the normaliser intact rather than throwing", () => {
	const topology = networkTopology({
		networks: [
			// No id: it cannot be a node.
			{ name: "nameless", members: [] },
			network(NET_ONE, [
				// No id: it cannot be a node either.
				{ name: "ghost" },
				// Everything else absent: every field degrades to its empty answer.
				{ device_id: DEVICE_B },
			]),
		],
	});
	assert.equal(topology.networks.length, 1);
	assert.deepEqual(
		topology.networks[0].members.map((entry) => entry.device_id),
		[DEVICE_B],
	);
	const only = topology.networks[0].members[0];
	assert.equal(only.name, "", "a missing name degrades to the empty string");
	assert.equal(
		only.active,
		true,
		"a member that does not say it was revoked IS a member",
	);
	assert.equal(only.suspect, false);
	assert.deepEqual(only.capabilities, []);
	assert.equal(only.last_seen_at, null);
	assert.equal(
		only.reachable,
		true,
		"an unanswered reachability is not a refusal",
	);
});

/* ------------------------------------------------------------------- model */

test("a device in two networks is ONE node with TWO edges", () => {
	const { topology, peers } = overlapping();
	const graph = meshGraph({ topology, peers });
	const devon = graph.devices.filter((device) => device.id === DEVICE_B);
	assert.equal(
		devon.length,
		1,
		"the same laptop is one node, not one per network",
	);
	assert.equal(
		devon[0].memberships.length,
		2,
		"and both memberships stay as facts",
	);
	assert.deepEqual(
		graph.edges
			.filter((edge) => edge.deviceId === DEVICE_B)
			.map((edge) => edge.networkId)
			.sort(),
		[NET_ONE, NET_TWO].sort(),
		"one edge per membership, keyed by network and device",
	);
	assert.equal(
		graph.edges.length,
		5,
		"five memberships across the two networks, five edges",
	);
});

test("the node count is networks plus devices, whatever the session store holds", () => {
	const { topology, peers } = overlapping();
	const graph = meshGraph({ topology, peers });
	assert.equal(graph.networks.length, 2);
	assert.equal(
		graph.devices.length,
		3,
		"three distinct devices, six memberships",
	);
	assert.equal(
		meshNodeCount(graph),
		5,
		"the DOM is bounded by networks + devices - the invariant the canvas's cost rests on",
	);
	/*
	 * The claim that matters is that the bound does NOT move with the number of
	 * conversations: the counts are attributes of a device node, never nodes.
	 */
	const heavier = meshGraph({
		topology,
		peers: peerList({
			self_device_id: DEVICE_A,
			peers: [
				peer(DEVICE_B, { name: "devon-laptop", session_count: 40 }),
				peer(DEVICE_C, { name: "workshop-mini", session_count: 400 }),
			],
		}),
	});
	assert.equal(meshNodeCount(heavier), meshNodeCount(graph));
	assert.equal(
		graph.devices.find((device) => device.id === DEVICE_B).sessionCount,
		2,
		"the count is read from the peer catalogue",
	);
});

test("a device the peer catalogue did not name has an UNKNOWN count, not zero", () => {
	const { topology } = overlapping();
	const graph = meshGraph({ topology, peers: peerList({ peers: [] }) });
	const unnamed = graph.devices.find((device) => device.id === DEVICE_C);
	assert.equal(
		unnamed.sessionCount,
		null,
		"0 would claim a device this app cannot ask holds no conversations",
	);
	assert.equal(
		graph.unmatchedPeers.length,
		0,
		"and the absence of a peer row is not a peer row that failed to join",
	);
});

test("state precedence: self, then a suspected identity, then unreachable", () => {
	const base = {
		topology: networkTopology({ networks: [] }),
		peers: peerList({}),
	};
	const stateOf = (members, selfId, peerRow) => {
		const graph = meshGraph({
			topology: networkTopology({
				self_device_id: selfId,
				networks: [network(NET_ONE, members)],
			}),
			peers: peerList(peerRow ? { peers: [peerRow] } : {}),
		});
		return graph.devices[0]?.state;
	};
	assert.equal(
		stateOf([member(DEVICE_A, { suspect: true, reachable: false })], DEVICE_A),
		"self",
		"this device outranks everything: the question its colour answers is 'which one am I'",
	);
	assert.equal(
		stateOf([member(DEVICE_B, { suspect: true, reachable: true })], DEVICE_A),
		"suspect",
		"a duplicate key is a security fact that matters whether or not it answered",
	);
	assert.equal(
		stateOf([member(DEVICE_B, { reachable: false })], DEVICE_A),
		"unreachable",
	);
	assert.equal(stateOf([member(DEVICE_B)], DEVICE_A), "reachable");
	assert.ok(base, "fixture sanity");
});

test("a peer-link answer overrides stale membership reachability and clears on recovery", () => {
	const topology = networkTopology({
		networks: [network(NET_ONE, [member(DEVICE_B)])],
	});
	const down = meshGraph({
		topology,
		peers: peerList({
			peers: [
				peer(DEVICE_B, {
					reachable: false,
					session_count: null,
					unreachable_reason: "relay timeout",
					last_seen_at: 100,
				}),
			],
		}),
	}).devices[0];
	assert.equal(down.reachable, false);
	assert.equal(down.state, "unreachable");
	assert.equal(down.sessionCount, null);
	assert.equal(mesh.conversationCountLabel(down.sessionCount), "unknown");
	assert.equal(
		mesh.conversationsLinkDown(down, 340),
		"Link down · relay timeout · last seen 4m ago",
	);
	const up = meshGraph({
		topology,
		peers: peerList({
			peers: [
				peer(DEVICE_B, {
					reachable: true,
					session_count: 0,
					last_seen_at: 340,
				}),
			],
		}),
	}).devices[0];
	assert.equal(up.reachable, true);
	assert.equal(mesh.conversationCountLabel(up.sessionCount), "0");
	assert.equal(mesh.conversationsLinkDown(up, 340), null);
});

test("an unreachable device carries the backend's own reason", () => {
	const graph = meshGraph({
		topology: networkTopology({
			networks: [
				network(NET_ONE, [member(DEVICE_B, { reachable: false, reason: "" })]),
			],
		}),
		peers: peerList({
			peers: [
				peer(DEVICE_B, {
					reachable: false,
					unreachable_reason: "no route to it",
				}),
			],
		}),
	});
	const device = graph.devices[0];
	assert.equal(device.state, "unreachable");
	assert.equal(device.reason, "no route to it");
	/*
	 * THE WORD AT NODE WIDTH, THE REASON ON THE SURFACES THAT HAVE ROOM (design review
	 * round 1, D6): the pinned 200 px node printed `unreachable (no route t…`, and the
	 * parenthetical is the only thing that distinguishes one unreachable device from
	 * another - so a short form says the state and the reason lives where it fits.
	 *
	 * THE SHORT FORM IS THE REACH WORD NOW, NOT `unreachable` (mesh redesign, D2/D3). A
	 * device asked and silent is `no answer`; a device nobody dialled is `not asked`; and
	 * the wire cannot tell the two apart without the sentences pinned below. This line is
	 * the one place the OLD word survives in the test, as the failure it used to be.
	 */
	assert.equal(deviceReach(device), "unanswered");
	assert.equal(deviceStatLine(device, 1_700_000_100), "no answer");
	assert.equal(reachWords(deviceReach(device)), "no answer");
	assert.equal(
		reachSentence(device),
		"no answer — no route to it",
		"and the reason is the backend's own sentence, verbatim, where there is room",
	);
});

test("a device nobody dialled is `not asked`, and never `unreachable` (D2)", () => {
	/*
	 * THE HONESTY FIX THIS SLICE EXISTS FOR. The relay reports three different `false`
	 * cases as one boolean plus a glossed sentence - nothing dialled, dialled and silent,
	 * refused before the far device was involved - so the app could not tell "the listing
	 * budget ran out before this member was probed" from "it did not answer", and the
	 * shipped node painted the first one the amber of the second.
	 *
	 * BOTH PRODUCERS ARE FIXTURED HERE, because they are the whole of the closed list:
	 * `relay.NOT_ATTEMPTED_REASON` through the member table, and
	 * `server/utils/desktop_mesh.py`'s relay-down branch. The sentences are spelled the way
	 * `resume.peer_reason_words` hands them over - a `stage: ` prefix loses the stage word
	 * and keeps the sentence - and pinned by name in `mesh-reach.ts`.
	 */
	for (const [name, reason] of [
		[
			"the member table's budget",
			"the listing budget ran out before this member was probed",
		],
		[
			"the relay-down branch",
			"the relay is not running, so no device was asked",
		],
	]) {
		const graph = meshGraph({
			topology: networkTopology({
				networks: [
					network(NET_ONE, [member(DEVICE_B, { reachable: false, reason })]),
				],
			}),
			peers: peerList({}),
		});
		const device = graph.devices[0];
		assert.equal(
			deviceReach(device),
			"not-attempted",
			`${name}: the app's own limit is not the device's failure`,
		);
		assert.equal(reachWords(deviceReach(device)), "not asked");
		assert.equal(
			deviceStatLine(device, 1_700_000_100),
			"not asked",
			"and no surface below it says `unreachable` any more",
		);
		assert.equal(
			meshSummary(graph),
			"1 network · 1 device · 1 not asked",
			"the sentence above the canvas counts it as its own thing (D3)",
		);
	}
	/*
	 * A SENTENCE NOBODY WROTE DOWN FALLS BACK TO `unanswered`, which is the reading that
	 * blames the device least: an unreadable reason is likelier a refusal nobody spelled
	 * than a new way of saying "we never asked". The list is closed on purpose - a
	 * substring scan would read a real refusal as "we never asked" and take the blame for
	 * a device that stayed silent.
	 */
	const other = meshGraph({
		topology: networkTopology({
			networks: [
				network(NET_ONE, [
					member(DEVICE_B, { reachable: false, reason: "the budget ran out" }),
				]),
			],
		}),
		peers: peerList({}),
	});
	assert.equal(deviceReach(other.devices[0]), "unanswered");
	/*
	 * AND THE LIST IS THE RELAY'S OWN SENTENCES, checked rather than trusted: these two
	 * strings are the producers' vocabulary, so a rename upstream reddens this line
	 * instead of quietly reclassifying every member of a budget-exhausted listing.
	 */
	assert.deepEqual([...NOT_ATTEMPTED_SENTENCES].sort(), [
		"the listing budget ran out before this member was probed",
		"the relay is not running, so no device was asked",
	]);
	assert.equal(
		[...Object.entries(REACH_INK)].filter(([, ink]) => ink === "text-warning")
			.length,
		4,
		"the four OBSERVED transport failures spend the warning hue (unanswered, relay down, handshake refused, address unreachable); their distinction is carried in words and glyphs, and no-endpoint/not-a-member/not-attempted/unknown take no hue",
	);
});

test("refused TCP, a timeout and a closed handshake are three states, not one", () => {
	/*
	 * THE INCIDENT'S THREE CASES (mesh link resilience). The backend now publishes
	 * `link_state` plus the per-address `attempts`; before it did, every one of these
	 * arrived as `reachable: false` and one sentence, so the tab told the operator to
	 * look for one problem when there were three. This executes the wire shapes the
	 * three stories photograph.
	 */
	const relayDown = peerList({
		peers: [
			peer(DEVICE_B, {
				reachable: false,
				link_state: "relay_down",
				remote_relay: "not_listening",
				unreachable_reason:
					"unreachable: 99.79.190.164:4097 connect_failed:ConnectionRefusedError",
				attempts: [
					{
						endpoint: "99.79.190.164:4097",
						connected: false,
						detail: "connect_failed:ConnectionRefusedError",
						latency_ms: null,
					},
					{
						endpoint: "172.31.22.23:4097",
						connected: false,
						detail: "connect_failed:TimeoutError",
						latency_ms: null,
					},
				],
			}),
		],
	});
	assert.equal(relayDown.peers[0].link_state, "relay_down");
	assert.equal(relayDown.peers[0].remote_relay, "not_listening");
	assert.deepEqual(
		relayDown.peers[0].attempts.map((attempt) => attempt.detail),
		["connect_failed:ConnectionRefusedError", "connect_failed:TimeoutError"],
		"the per-address evidence survives the normaliser in wire order",
	);
	const relayGraph = meshGraph({
		topology: networkTopology({
			networks: [network(NET_ONE, [member(DEVICE_B, { reachable: false })])],
		}),
		peers: relayDown,
	});
	const relayDevice = relayGraph.devices[0];
	assert.equal(relayDevice.state, "relay_down");
	assert.equal(deviceReach(relayDevice), "relay-down");
	assert.equal(deviceStatLine(relayDevice, 1_700_000_100), "relay not running");
	assert.equal(reachWords(deviceReach(relayDevice)), "relay not running");
	assert.equal(
		attemptWords("connect_failed:ConnectionRefusedError"),
		"nothing listening",
		"the exception class never reaches the screen",
	);
	assert.equal(attemptWords("connect_failed:TimeoutError"), "no answer");
	assert.equal(attemptWords("ok"), "answered");
	assert.equal(attemptWords("bad_endpoint"), "bad address");
	assert.equal(
		attemptWords("connect_failed:gaierror"),
		"could not connect",
		"an open exception family is never printed as a class name",
	);
	assert.equal(attemptWords("some_future_detail"), "some_future_detail");

	const refusedHandshake = peerList({
		peers: [
			peer(DEVICE_C, {
				reachable: false,
				link_state: "handshake_refused",
				remote_relay: "running",
				unreachable_reason: "handshake closed with no reason",
				attempts: [
					{
						endpoint: "99.79.190.164:4097",
						connected: true,
						detail: "ok",
						latency_ms: 41,
					},
				],
			}),
		],
	});
	const handshakeGraph = meshGraph({
		topology: networkTopology({
			networks: [network(NET_ONE, [member(DEVICE_C, { reachable: false })])],
		}),
		peers: refusedHandshake,
	});
	const handshakeDevice = handshakeGraph.devices[0];
	assert.equal(handshakeDevice.state, "handshake_refused");
	assert.equal(deviceReach(handshakeDevice), "handshake-refused");
	assert.equal(
		deviceStatLine(handshakeDevice, 1_700_000_100),
		"handshake refused",
	);
	assert.equal(
		refusedHandshake.peers[0].attempts[0].connected,
		true,
		"the attempt connected; the HANDSHAKE is what closed",
	);
	assert.equal(
		attemptWords(refusedHandshake.peers[0].attempts[0].detail),
		"answered",
		"so the row says `answered`, never `no answer`, under the handshake headline",
	);
	assert.equal(
		attemptWords(relayDown.peers[0].attempts[1].detail),
		"no answer",
		"and an attempt that never connected keeps the opposite word",
	);

	/*
	 * AN OLDER BACKEND HAS NO LINK VOCABULARY, and the client must derive only what
	 * the old boolean supported: `unreachable_legacy`, which maps to the generic
	 * `unreachable` state and the old `no answer` words. It must never guess one of
	 * the new verdicts from the aggregate sentence.
	 */
	const legacy = peerList({
		peers: [
			peer(DEVICE_D, {
				reachable: false,
				unreachable_reason:
					"unreachable: 99.79.190.164:4097 connect_failed:ConnectionRefusedError",
			}),
		],
	});
	assert.equal(legacy.peers[0].link_state, "unreachable_legacy");
	assert.equal(legacy.peers[0].attempts, undefined);
	const legacyGraph = meshGraph({
		topology: networkTopology({
			networks: [network(NET_ONE, [member(DEVICE_D, { reachable: false })])],
		}),
		peers: legacy,
	});
	assert.equal(legacyGraph.devices[0].state, "unreachable");
	assert.equal(
		deviceStatLine(legacyGraph.devices[0], 1_700_000_100),
		"no answer",
		"a legacy row is never presented as a refused connection it did not observe",
	);
});

test("address, no-endpoint and membership verdicts keep their own words", () => {
	/*
	 * THE OTHER THREE VERDICTS the wire can send. `address_unreachable` is a dialled
	 * address that never answered; `no_endpoint` means nothing was dialled; and
	 * `not_a_member` is a membership/access fact. Folding any of them into `no answer`
	 * is the same conflation the relay-down fix exists to remove.
	 */
	for (const [id, linkState, reach, words] of [
		[
			DEVICE_D,
			"address_unreachable",
			"address-unreachable",
			"address unreachable",
		],
		[DEVICE_E, "no_endpoint", "no-endpoint", "no address to dial"],
		[`d_${"f".repeat(32)}`, "not_a_member", "not-a-member", "not a member"],
	]) {
		const graph = meshGraph({
			topology: networkTopology({
				networks: [network(NET_ONE, [member(id, { reachable: false })])],
			}),
			peers: peerList({
				peers: [
					peer(id, {
						reachable: false,
						link_state: linkState,
						unreachable_reason: "",
					}),
				],
			}),
		});
		const device = graph.devices[0];
		assert.equal(deviceReach(device), reach);
		assert.equal(deviceStatLine(device, 1_700_000_100), words);
		assert.equal(reachWords(deviceReach(device)), words);
	}
});

test("the summary names each observed failure class, never one `unreachable`", () => {
	const graph = meshGraph({
		topology: networkTopology({
			networks: [
				network(NET_ONE, [
					member(DEVICE_B, { reachable: false }),
					member(DEVICE_C, { reachable: false }),
					member(DEVICE_D, { reachable: false }),
					member(DEVICE_E, { reachable: false }),
					member(`d_${"f".repeat(32)}`, { reachable: false }),
				]),
			],
		}),
		peers: peerList({
			peers: [
				peer(DEVICE_B, {
					reachable: false,
					link_state: "relay_down",
					remote_relay: "not_listening",
					unreachable_reason: "no answer",
				}),
				peer(DEVICE_C, {
					reachable: false,
					unreachable_reason: "no route to it",
				}),
				peer(DEVICE_D, {
					reachable: false,
					link_state: "address_unreachable",
					unreachable_reason: "",
				}),
				peer(DEVICE_E, {
					reachable: false,
					link_state: "no_endpoint",
					unreachable_reason: "",
				}),
				peer(`d_${"f".repeat(32)}`, {
					reachable: false,
					link_state: "not_a_member",
					unreachable_reason: "",
				}),
			],
		}),
	});
	assert.equal(
		meshSummary(graph),
		"1 network · 5 devices · 1 relay down · 1 address unreachable · 1 no address to dial · 1 not a member · 1 no answer",
		"a mixed failure census names every verdict; none is folded into one `unreachable`",
	);
});

test("a peer the reads disagree about is surfaced rather than silently dropped", () => {
	const graph = meshGraph({
		topology: networkTopology({
			networks: [network(NET_ONE, [member(DEVICE_B)])],
		}),
		// A device the peer catalogue knows and no membership holds.
		peers: peerList({
			peers: [peer(DEVICE_B), peer(DEVICE_C, { session_count: 3 })],
		}),
	});
	assert.deepEqual(
		graph.unmatchedPeers.map((row) => row.device_id),
		[DEVICE_C],
		"the read that named it is not thrown away; the list states it",
	);
});

test("the summary line is a sentence about this mesh, and this device", () => {
	const { topology, peers } = overlapping();
	const graph = meshGraph({ topology, peers });
	assert.equal(
		meshSummary(graph),
		"2 networks · 3 devices · 1 reached · 1 no answer · this device is (unnamed device) d_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"counted by REACH (mesh redesign, D3), so an unanswered device is not filed as a failure it never was",
	);
	/*
	 * A mesh with nothing to count and no self id: the summary claims only what the
	 * reads answered, rather than inventing a device or a zero.
	 */
	const bare = meshGraph({
		topology: networkTopology({
			networks: [network(NET_ONE, [member(DEVICE_B)])],
		}),
		peers: peerList({}),
	});
	assert.equal(
		meshSummary(bare),
		"1 network · 1 device · 1 reached",
		"every device is in exactly one class, so the counts add up to the count they follow",
	);
	/*
	 * A CENSUS, NOT A SELECTION (agent review round 1, U4). The sentence used to read
	 * `2 no answer · 1 not asked · 1 suspected` over six devices: the suspect device was
	 * counted TWICE and `unknown` was counted nowhere, so the counts read as a breakdown
	 * and did not add up. The suspect fact is the overlay it is now (`N of them
	 * suspected`), and every reach class is enumerated.
	 */
	const census = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [
				network(NET_ONE, [
					member(DEVICE_A),
					member(DEVICE_B, {
						suspect: true,
						reachable: false,
						reason: "no route to it",
					}),
					member(DEVICE_C, { reachable: false, reason: "no route to it" }),
					member(DEVICE_D, { reachable: false }),
				]),
			],
		}),
		peers: peerList({}),
	});
	assert.equal(
		meshSummary(census),
		"1 network · 4 devices · 1 of them suspected · 2 no answer · 1 unknown · this device is (unnamed device) d_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"the suspect fact is a qualifier on the census, and `unknown` is named so the six counts can be added up",
	);
});

test("a stat line never claims a heartbeat the wire did not send", () => {
	const graph = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [network(NET_ONE, [member(DEVICE_A), member(DEVICE_B)])],
		}),
		peers: peerList({
			peers: [
				peer(DEVICE_B, { session_count: 2, last_seen_at: 1_700_000_060 }),
				// A device whose stamp is absent: `last_seen_at` is written by a
				// rotation frame, so a healthy mesh usually has none.
			],
		}),
	});
	const self = graph.devices.find((device) => device.id === DEVICE_A);
	const devon = graph.devices.find((device) => device.id === DEVICE_B);
	const unknown = graph.devices.find((device) => device.id === DEVICE_A);
	assert.equal(deviceStatLine(self, 1_700_000_100), "this device");
	assert.equal(
		deviceStatLine(devon, 1_700_000_100),
		"2 conversations · last status frame just now",
		"THE AGE KEEPS THE WIRE'S OWN NOUN (mesh redesign, D4): `last_seen_at` is a rotation stamp, and `seen … ago` was a heartbeat's name on it",
	);
	assert.equal(
		deviceStatLine(unknown, 1_700_000_100),
		"this device",
		"and an absent stamp produces no time claim at all",
	);
});

test("the node draws a rail and a state line, and the sentence moved to its name (D4/D6)", () => {
	/*
	 * THE NODE'S OWN CONTRACT, pinned as source rather than as a rendered sentence, because
	 * what changed is WHICH surface has a reader for the sentence rather than what the
	 * sentence says. `deviceStatLine` is still the one builder (`mesh-graph.ts`), and the
	 * canvas node no longer paints it: the node draws the metric rail - a monospace count at
	 * a fixed x, which is the glance affordance a sentence cannot be - and the state line
	 * under it, while the full sentence stays on the accessible name and the tooltip.
	 */
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	assert.match(
		node,
		/w-3 shrink-0 font-mono text-body-sm text-ink tabular-nums/,
		"the count is monospace in a fixed 12 px column, so comparing devices compares digits in the same place",
	);
	assert.match(
		node,
		/\{device\.sessionCount \?\? "–"\}/,
		"and `null` renders an en dash, never a zero: the node's own page has carried `null` is not `0` since the join was written",
	);
	assert.match(
		node,
		/data-mesh-reach=\{reach\}/,
		"the node states its reach where an evidence rig can read it, from the same value its stripe and its words use",
	);
	assert.match(
		node,
		/\{REACH_DOT\[reach\]\}/,
		"and the dot is a second channel beside the word, so colour is never the only one",
	);
	assert.doesNotMatch(
		node,
		/\{emptyChipWords\(/,
		"the empty chip band's sentence is gone (D6): it spent a whole text row of a 147 px box saying `nothing` beside a count that already said it, and the fact is in the rail above and in the node's accessible name",
	);
	assert.doesNotMatch(
		node,
		/deviceNodeStatLine/,
		"there is no second, node-width rendering of the sentence left to drift from the first",
	);
});

test("member identity quotes real names and keeps absence visually distinct", () => {
	assert.equal(deviceDisplayName({ name: "shared-node" }), '"shared-node"');
	assert.equal(
		deviceDisplayName({ name: "(unnamed device)" }),
		'"(unnamed device)"',
		"a real name cannot impersonate the absent-name state",
	);
	assert.equal(deviceDisplayName({ name: "" }), "(unnamed device)");
	assert.equal(deviceDisplayName({}), "(unnamed device)");
	assert.equal(
		deviceDisplayName({ name: 'a "quoted"\nname' }),
		'"a \\"quoted\\"\\nname"',
		"stored quotes and newlines cannot forge another visual row",
	);
});

test("member identity text always carries the authenticated id", () => {
	const first = { id: DEVICE_A, name: "shared-node" };
	const second = { id: DEVICE_B, name: "shared-node" };
	const firstText = deviceIdentityText(first);
	const secondText = deviceIdentityText(second);
	assert.equal(firstText, `"shared-node" ${DEVICE_A}`);
	assert.equal(secondText, `"shared-node" ${DEVICE_B}`);
	assert.notEqual(
		firstText,
		secondText,
		"equal stored names cannot make summary or action labels interchangeable",
	);
	const graph = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [
				{
					network_id: NET_ONE,
					name: "identity-test-mesh",
					epoch: 1,
					trust: "active",
					members: [first, second].map((device) =>
						member(device.id, { name: device.name }),
					),
				},
			],
		}),
		peers: peerList({ self_device_id: DEVICE_A, peers: [] }),
	});
	assert.ok(
		meshSummary(graph).endsWith(`this device is ${firstText}`),
		"the real summary producer uses that same identity, not the raw stored name",
	);
});

test("compact member ids widen on collisions and fail safe without graph context", () => {
	const displayed = [DEVICE_A, DEVICE_B];
	assert.equal(compactDeviceId(DEVICE_A, displayed), "d_aaaaaaaa…");
	assert.equal(compactDeviceId("d_short", ["d_short"]), "d_short");
	assert.notEqual(
		compactDeviceId(DEVICE_A, displayed),
		compactDeviceId(DEVICE_B, displayed),
	);
	assert.equal(
		compactDeviceId(DEVICE_A),
		DEVICE_A,
		"a caller that cannot see the other ids must not guess at a unique prefix",
	);

	const samePrefix = "d_0123456789abcdef0123456789abcdef";
	const samePrefixOther = "d_0123456789abcdef0123456789abcde0";
	const colliding = [samePrefix, samePrefixOther];
	const compactA = compactDeviceId(samePrefix, colliding);
	const compactB = compactDeviceId(samePrefixOther, colliding);
	assert.notEqual(compactA, compactB);
	assert.equal(compactA, samePrefix);
	assert.equal(compactB, samePrefixOther);

	const widened = ["d_012345678abcdef", "d_012345679abcdef"];
	assert.equal(compactDeviceId(widened[0], widened), "d_012345678…");
	assert.equal(compactDeviceId(widened[1], widened), "d_012345679…");
});

/* --------------------------------------------------------------- positions */

test("slots are assigned once and retained: a poll moves nothing", () => {
	const first = assignSlots(new Map(), [
		{ key: "b", label: "beta" },
		{ key: "a", label: "alpha" },
	]);
	assert.deepEqual(
		[...first.entries()],
		[
			["a", 0],
			["b", 1],
		],
		"a column STARTS in label order",
	);
	// A new device arrives, and a label that sorts first arrives with it: the
	// existing nodes must not move.
	const second = assignSlots(first, [
		{ key: "b", label: "beta" },
		{ key: "a", label: "alpha" },
		{ key: "c", label: "aardvark" },
	]);
	assert.equal(second.get("a"), 0);
	assert.equal(second.get("b"), 1);
	assert.equal(
		second.get("c"),
		2,
		"a new node takes the next free slot rather than sorting under the pointer",
	);
	// One leaves: its slot is freed, and nothing else moves.
	const third = assignSlots(second, [{ key: "b", label: "beta" }]);
	assert.deepEqual([...third.entries()], [["b", 1]]);
	// And the freed slot is the one the next arrival takes.
	const fourth = assignSlots(third, [
		{ key: "b", label: "beta" },
		{ key: "z", label: "zed" },
	]);
	assert.equal(
		fourth.get("z"),
		0,
		"the gap is reused rather than growing the world",
	);
	assert.equal(fourth.get("b"), 1);
});

test("the layout is two centred columns, and the edges know where they end", () => {
	const geometry = meshGeometry({
		networks: new Map([["n1", 0]]),
		devices: new Map([
			["d1", 0],
			["d2", 1],
			["d3", 2],
		]),
	});
	const network = geometry.networks.get("n1");
	const top = geometry.devices.get("d1");
	const bottom = geometry.devices.get("d3");
	assert.ok(network && top && bottom);
	assert.ok(
		network.y > top.y && network.y < bottom.y,
		"one network beside three devices sits in the middle of its fan, not at the top",
	);
	assert.equal(
		bottom.y - top.y,
		2 * (NODE_HEIGHT + ROW_GAP),
		"row spacing is the ramp's, not a number invented per render",
	);
	assert.ok(
		network.x < top.x,
		"networks are the left column and devices the right one",
	);
});

test("zoom keeps the world point under the pointer invariant", () => {
	const start = { k: 1, tx: 12, ty: -30 };
	const pointer = { x: 300, y: 200 };
	const worldBefore = {
		x: (pointer.x - start.tx) / start.k,
		y: (pointer.y - start.ty) / start.k,
	};
	const zoomed = zoomAbout(start, pointer, 2.5);
	const worldAfter = {
		x: (pointer.x - zoomed.tx) / zoomed.k,
		y: (pointer.y - zoomed.ty) / zoomed.k,
	};
	assert.ok(Math.abs(worldBefore.x - worldAfter.x) < 1e-9);
	assert.ok(Math.abs(worldBefore.y - worldAfter.y) < 1e-9);
	assert.equal(zoomed.k, 2.5);
	assert.equal(
		zoomAbout(start, pointer, 99).k,
		3,
		"and the scale is clamped at the top of the range",
	);
	assert.equal(zoomAbout(start, pointer, 0.001).k, 0.25, "and at the bottom");
});

test("the taller node costs one device of `k = 1`, and the fit stops at legibility", () => {
	/*
	 * THE COST OF THE REDESIGN, MEASURED RATHER THAN DISCOVERED (design § 4). `NODE_WIDTH`
	 * is untouched, so `COLUMN_GAP`, `PAD`, `keepNodeVisible`, the edge anchors and the slot
	 * map are all unchanged; what moves is the node's height, and the only thing a height
	 * changes is how many devices fit at full size.
	 *
	 * The viewport is the SHIPPED one rather than a round number: at 1380x900 the canvas well
	 * measures 1284 x 691.3, and `fitTransform` spends 8 % of the smaller ratio as margin
	 * (`* 0.92`), which is where the budget comes from.
	 */
	const viewport = { width: 1284, height: 691.3 };
	const fitFor = (count) =>
		fitTransform(
			meshGeometry({
				networks: new Map([["n1", 0]]),
				devices: new Map(
					Array.from({ length: count }, (_, index) => [`d${index}`, index]),
				),
			}).bounds,
			viewport,
		).k;
	assert.equal(
		DEVICE_HEIGHT,
		NODE_BODY_HEIGHT + NODE_CHIP_BAND,
		"the node's height is still the reservation, and the band is still inside it",
	);
	assert.equal(
		DEVICE_HEIGHT,
		96,
		"200 x 96: width untouched, one body and one band",
	);
	for (const count of [1, 2, 4, 5])
		assert.equal(
			fitFor(count),
			1,
			`${count} devices still render at full size at the shipped window`,
		);
	const six = fitFor(6);
	assert.ok(
		six > 0.9 && six < 0.905,
		`six devices measure ${six.toFixed(5)}, and the 12 px meta renders at ${(six * 12).toFixed(2)} px`,
	);
	/*
	 * THE COST, stated where a future reader will find it: the `k = 1` guarantee moves from
	 * <= 6 devices (72 px node) to <= 5 (96 px node). Six was already a shrink at 0.90344,
	 * and SEVEN is where the floor first binds - seven's own raw fit is 0.77941, which the
	 * round-1 review re-derived after this comment and the PR's cost table both said nine
	 * (agent review round 1, m2: the jump from six to nine hid the rows between). Nine's
	 * raw fit would have been 0.61156, where the 12 px meta renders at 7.34 px - below the
	 * 10 px floor `design-qa`'s `tiny-text` check fails on.
	 */
	for (const count of [7, 8])
		assert.equal(
			fitFor(count),
			MIN_FIT_SCALE,
			`${count} devices are already at the floor (seven's raw fit is 0.77941), not past it`,
		);
	assert.equal(
		fitFor(9),
		MIN_FIT_SCALE,
		"nine devices stop at the legibility floor instead of shrinking to 0.61156, and the graph is panned to be read",
	);
	assert.equal(
		MIN_FIT_SCALE,
		0.8,
		"where the meta is 9.6 px and the label 10.4 px",
	);
});

test("fit centres the world in the viewport and never leaves the scale range", () => {
	const bounds = { width: 464, height: 200 };
	const fitted = fitTransform(bounds, { width: 1000, height: 600 });
	assert.equal(fitted.tx, (1000 - bounds.width * fitted.k) / 2);
	assert.equal(fitted.ty, (600 - bounds.height * fitted.k) / 2);
	assert.ok(fitted.k >= 0.25 && fitted.k <= 3);
	const tiny = fitTransform(bounds, { width: 10, height: 10 });
	assert.equal(
		tiny.k,
		MIN_FIT_SCALE,
		"a viewport smaller than the world stops at the LEGIBILITY floor rather than vanishing: a 7 px meta line is not readable, and the graph it cannot fit is pannable",
	);
	assert.ok(
		tiny.k > 0.25,
		"which is a different floor from the user's own zoom: a reader may still zoom out to 0.25 by hand",
	);
});

test("a row that opens a scope stack reserves the whole stack's band (D2/U3, round 2)", () => {
	/*
	 * THE LABEL'S ROOM IS RESERVED BY THE LAYOUT (design review round 1, D2; UX U3),
	 * because the scope layer cannot draw over the node above it (DOM order: scope ->
	 * edges -> nodes). What was measured without it: `ROW_GAP - SCOPE_ENCLOSURE_PAD`
	 * = 6 px of clear space for a 19.4 px band, so 13.4 px of the label rendered
	 * behind the node above on both palettes; and at 1024x768 the topmost label ran
	 * 4.4 px of a 13.9 px box behind the CANVAS'S own top edge, which no row gap can
	 * fix - hence the top clearance below.
	 *
	 * ROUND 2 PRICED THE STACK (agent review M4): one row can open SEVERAL nested
	 * levels, and the band is per level - `SCOPE_OPEN_GAP` at one, `SCOPE_LEVEL_STEP`
	 * more for each level above it - so two enclosures sharing an opener no longer
	 * overprint their labels on one anchor.
	 */
	const slots = {
		networks: new Map([["n1", 0]]),
		devices: new Map([
			["d0", 0],
			["d1", 1],
			["d2", 2],
		]),
	};
	const plain = meshGeometry(slots);
	const gap = (geometry, upper, lower) =>
		geometry.devices.get(lower).y -
		(geometry.devices.get(upper).y + DEVICE_HEIGHT);
	assert.equal(
		gap(plain, "d0", "d1"),
		ROW_GAP,
		"without a group the pitch is the plain grid, which is what the fit table rebuilds",
	);
	const scoped = meshGeometry(slots, new Map([["d1", 1]]));
	assert.equal(
		gap(scoped, "d0", "d1"),
		SCOPE_OPEN_GAP,
		"a row that opens an enclosure clears the pad, the band and its clearance",
	);
	assert.equal(
		gap(scoped, "d1", "d2"),
		ROW_GAP,
		"and its neighbour keeps the ordinary gap",
	);
	assert.equal(
		scoped.bounds.height - plain.bounds.height,
		SCOPE_OPEN_GAP - ROW_GAP,
		"the world grows by exactly the reservation, so the fit still contains what the label needs",
	);
	const stacked = meshGeometry(slots, new Map([["d1", 2]]));
	assert.equal(
		gap(stacked, "d0", "d1"),
		scopeOpenGap(2),
		"two levels clear one label's band per level (58 = 32 + 26)",
	);
	assert.equal(
		scopeOpenGap(2) - scopeOpenGap(1),
		SCOPE_LEVEL_STEP,
		"and the pitch the frames' staircase draws on is the same number the layout reserves",
	);
	assert.equal(
		stacked.bounds.height - plain.bounds.height,
		scopeOpenGap(2) - ROW_GAP,
		"the world grows by the stack's own reservation, not one label's",
	);
	const top = meshGeometry(slots, new Map([["d0", 1]]));
	assert.equal(
		top.devices.get("d0").y,
		PAD + scopeTopClearance(1),
		"a column whose FIRST row opens one reserves the strip at the world's top edge, where the narrow frame measured the label cut by the canvas itself",
	);
	assert.equal(
		scopeTopClearance(1),
		16,
		"16 world px - the old 8 plus the fit floor's 8, which is 6.4 screen px at k = 0.8 (round-2 M3)",
	);
	assert.equal(
		scopeTopClearance(2),
		42,
		"and a two-level stack's is 42 (58 - 24 + 8)",
	);
	const topStacked = meshGeometry(slots, new Map([["d0", 2]]));
	assert.equal(
		topStacked.devices.get("d0").y,
		PAD + scopeTopClearance(2),
		"the top clearance scales with the stack too, so every level's label stays inside the world",
	);
	const stacks = scopeStacks(
		[
			{
				prefix: "10.88.0",
				tier: "probable",
				words: "same prefix",
				deviceIds: ["d2", "d1"],
			},
		],
		slots.devices,
	);
	assert.deepEqual(
		stacks.map((stack) => stack.deviceId),
		["d1"],
		"and the opener is the group's topmost member, read off the same slot order the canvas draws",
	);
	assert.equal(openingLevels(stacks).get("d1"), 1, "one group, one level");
});

test("two enclosures that share their opener draw as one ordered stack (M4)", () => {
	/*
	 * THE COLLISION THE ROUND-2 REVIEW REPRODUCED: a peer publishing a LAN address and a
	 * tunnel address sits in two groups, and when it is topmost in both their frames' tops
	 * coincided - both labels anchored at (428, 140) in the reviewer's repro. The design
	 * ruling's answer is NEST + STAGGER, and the ORDER is its first half: a group reaching
	 * further down the column wraps the shorter one (larger bottom first), the tier's
	 * gravity breaks a tie, and the prefix breaks that. `scopeStacks` is the one grouping
	 * the layout and the layer both read, so this pins the order the frames draw in.
	 */
	const slots = {
		networks: new Map([["n1", 0]]),
		devices: new Map([
			["d1", 0],
			["d2", 1],
			["d3", 2],
			["d4", 3],
		]),
	};
	const repro = [
		{
			prefix: "10.88.0",
			tier: "probable",
			words: "same prefix",
			deviceIds: ["d1", "d2"],
		},
		{
			prefix: "192.168.1",
			tier: "shared",
			words: "shared with this device",
			deviceIds: ["d1", "d3"],
		},
	];
	const stacks = scopeStacks(repro, slots.devices);
	assert.equal(
		stacks.length,
		1,
		"both groups open at d1: ONE stack, not two frames on one anchor",
	);
	assert.equal(stacks[0].deviceId, "d1");
	assert.deepEqual(
		stacks[0].groups.map((group) => group.prefix),
		["192.168.1", "10.88.0"],
		"outermost first: the group reaching d3 wraps the one reaching d2",
	);
	assert.equal(
		openingLevels(stacks).get("d1"),
		2,
		"and the row it hangs off opens two levels, which the layout prices as 58 px",
	);
	/*
	 * EQUAL BOTTOMS FALL TO THE TIER'S GRAVITY: with every group reaching the same
	 * member, the ruling's order is `declared`, `shared`, `probable` - the authored
	 * claim wraps the computed ones - and the prefix breaks a same-tier tie.
	 */
	const tied = scopeStacks(
		[
			{
				prefix: "10.88.0",
				tier: "probable",
				words: "same prefix",
				deviceIds: ["d1", "d3"],
			},
			{
				prefix: "sim-lab",
				tier: "declared",
				words: "declared",
				deviceIds: ["d1", "d3"],
			},
			{
				prefix: "10.44.0",
				tier: "shared",
				words: "shared with this device",
				deviceIds: ["d1", "d3"],
			},
		],
		slots.devices,
	);
	assert.deepEqual(
		tied[0].groups.map((group) => group.tier),
		["declared", "shared", "probable"],
		"equal bottoms fall to `declared`, `shared`, `probable`",
	);
	const two = scopeStacks(
		[
			...repro,
			{
				prefix: "10.0.0",
				tier: "probable",
				words: "same prefix",
				deviceIds: ["d3", "d4"],
			},
		],
		slots.devices,
	);
	assert.deepEqual(
		two.map((stack) => stack.deviceId),
		["d1", "d3"],
		"and stacks sit in row order, so the layer draws them top to bottom",
	);
});

test("the layer draws the stack as nested rings, and the label anchor is unchanged (M4)", () => {
	const layer = source("src/renderer/src/features/mesh/mesh-scope-layer.tsx");
	assert.match(
		layer,
		/SCOPE_LEVEL_STEP \* outward/,
		"each outer level sits a step higher - the staircase the ruling draws",
	);
	assert.match(
		layer,
		/SCOPE_LEVEL_INSET \* outward/,
		"and stands inset wider the same way, so a parent frame is a ring rather than a repeat",
	);
	assert.match(
		layer,
		/inner \+ SCOPE_LEVEL_INSET/,
		"the bottom edge rings outward by the same inset unless its own members reach further",
	);
	assert.match(
		layer,
		/height: bottoms\[level\] - top,/,
		"and the height is measured between the two solved edges",
	);
	assert.match(
		layer,
		/bottom-full left-1 mb-0\.5/,
		"the label anchor is UNCHANGED: the frames' offsets do the staggering, not a second placement rule",
	);
	assert.match(
		layer,
		/data-mesh-scope-level=\{level\}/,
		"each level is addressable, so a rig can measure the staircase rather than count ink rows",
	);
	const canvas = source("src/renderer/src/features/mesh/mesh-canvas.tsx");
	assert.match(
		canvas,
		/<MeshScopeLayer stacks=\{stacks\} geometry=\{geometry\} \/>/,
		"the canvas hands the layer the same stacks the layout priced - one grouping, two readers",
	);
	assert.match(
		canvas,
		/meshGeometry\(slots, openingLevels\(stacks\)\)/,
		"and the levels the layout reserves come off those stacks",
	);
});

test("the floor-bound fit is TOP-ALIGNED, so the label band stays on screen (M3)", () => {
	/*
	 * THE SECOND CAUSE OF THE CLIPPED LABEL, in the transform rather than the layout: at
	 * the floor the world is taller than the viewport, and CENTRING it cuts it at both
	 * edges - the reviewed `scopes-narrow` frame measured the topmost label's glyph rows
	 * sliced flat at the canvas's own top edge while the overflow it paid for fell on the
	 * blank bottom margin. The fix aligns the overflow to the BOTTOM, where the pan and
	 * the blank pad already reach it.
	 */
	const viewport = { width: 1284, height: 691.3 };
	const boundsFor = (count) =>
		meshGeometry({
			networks: new Map([["n1", 0]]),
			devices: new Map(
				Array.from({ length: count }, (_, index) => [`d${index}`, index]),
			),
		}).bounds;
	const nine = boundsFor(9);
	const fit = fitTransform(nine, viewport);
	assert.equal(fit.k, MIN_FIT_SCALE, "nine devices sit at the floor");
	assert.ok(
		nine.height * fit.k > viewport.height,
		"and at the floor the world is taller than the viewport",
	);
	assert.equal(
		fit.ty,
		0,
		"so the world's top edge - where the reserved label band sits - stays on screen",
	);
	assert.equal(
		fit.tx,
		(viewport.width - nine.width * fit.k) / 2,
		"the horizontal centring is unchanged: a wide world still pans to its overflow",
	);
	const six = boundsFor(6);
	const roomy = fitTransform(six, viewport);
	assert.ok(
		six.height * roomy.k <= viewport.height,
		"a world the fit CAN contain",
	);
	assert.equal(
		roomy.ty,
		(viewport.height - six.height * roomy.k) / 2,
		"still centres vertically",
	);
});

/* ------------------------------------------------- the poll's own invariant */

test("a deep-equal poll hands back the same payload, so a poll re-solves nothing", async () => {
	/*
	 * React Query's `structuralSharing` (on by default) runs the refetch result
	 * through `replaceEqualDeep` and substitutes the PREVIOUS object when the two are
	 * deeply equal. That substitution is what makes the canvas's `useMemo` (keyed on
	 * the payload) skip a re-derivation - so it is asserted against the REAL function
	 * the library applies, not against a copy of its rule.
	 */
	const { replaceEqualDeep } = await import("@tanstack/react-query");
	const payload = () =>
		peerList({
			peers: [peer(DEVICE_B, { name: "devon-laptop", session_count: 2 })],
		});
	const first = payload();
	const second = payload();
	assert.deepEqual(
		first,
		second,
		"two reads of the same mesh answer the same value",
	);
	assert.equal(
		replaceEqualDeep(first, second),
		first,
		"and React Query keeps the FIRST object, which is the reference the memo compares",
	);
	// The negative control: a changed answer must NOT be folded into the old one.
	const changed = peerList({
		peers: [peer(DEVICE_B, { name: "devon-laptop", session_count: 3 })],
	});
	assert.notEqual(replaceEqualDeep(first, changed), first);
});

/* -------------------------------------------------------------- approvals */

/** One wire-shaped approval record, in the frozen §3.5 read shape (`badge_row`). */
const approvalCapture = (fields = {}) => ({
	approval_id: "ap_2v9k4m0q7r1s",
	state: "requested",
	what: {
		connect: true,
		install: true,
		anchor: { key_id: "op_3f8a" },
		unattended: true,
		grant: ["approve"],
		network_id: "n_1",
		role: "drive",
	},
	requested_by: {
		surface: "cli",
		session_id: "0123456789ef",
		device_id: "d_b",
	},
	expires_at: 1_800_000_000,
	device: {
		device_id: "d_b",
		name: "devon-laptop",
		host: "devon-laptop.local",
		user: "damian",
		transport: "ssh",
		host_key_fp: "SHA256:abc",
	},
	...fields,
});

test("an approval read is normalised, never cast: unusable rows drop, every field degrades", () => {
	const { approvalRows } = mesh;
	const rows = approvalRows({
		approvals: [
			approvalCapture(),
			approvalCapture({ approval_id: "" }),
			approvalCapture({ approval_id: "ap_drop", state: "" }),
			"not a record",
		],
	});
	assert.equal(
		rows.length,
		1,
		"a row that cannot be keyed or described is dropped, never drawn as a placeholder",
	);
	const [row] = rows;
	assert.equal(row.approvalId, "ap_2v9k4m0q7r1s");
	assert.equal(
		row.kind,
		"device",
		"the `device` block is what makes a device_onboard row",
	);
	assert.equal(row.where.host, "devon-laptop.local");
	assert.equal(row.what.connect, true);
	assert.deepEqual(row.what.grants, ["approve"]);
	assert.equal(row.requestedBy.surface, "cli");
	assert.equal(row.expiresAt, 1_800_000_000);

	const [machine] = approvalRows({
		approvals: [
			{
				approval_id: "ap_machine1",
				state: "requested",
				machine: { name: "this Mac" },
			},
		],
	});
	assert.equal(
		machine.kind,
		"machine",
		"the `machine` block is what makes a local_authority row",
	);
	assert.equal(machine.where.name, "this Mac");
	assert.equal(
		machine.what.connect,
		false,
		"a missing scope degrades to false, never undefined",
	);
	assert.deepEqual(machine.what.grants, []);
	assert.equal(machine.expiresAt, null);
	assert.equal(machine.requestedBy.sessionId, "");

	assert.equal(
		approvalRows([approvalCapture()]).length,
		1,
		"a bare array is accepted too (a stored or stubbed answer)",
	);
	assert.deepEqual(approvalRows(null), []);
});

test("credential intent consumes authored disclosure, never generic onboarding authority", () => {
	const raw = approvalCapture({
		what: {
			credential_inheritance: { opaque: "signed server-owned scope" },
			anchor: { key_id: "op_fixture" },
		},
		summary: "Let a worker borrow account test-account until revoked.",
		details: [
			"Permission: until revoked",
			"Request window is not permission expiry",
			"Then run: server-authored apply command",
		],
		can_approve_here: false,
		approve_remedy: "Use the server-authored approval command on this machine.",
	});
	const [row] = mesh.approvalRows([raw]);
	assert.equal(row.kind, "credential");
	assert.equal(mesh.approvalSummary(row), raw.summary);
	assert.equal(mesh.approvalHead(row), raw.summary);
	assert.deepEqual(row.details, raw.details);
	assert.notEqual(
		row.details,
		raw.details,
		"the boundary snapshots the disclosure array",
	);
	assert.equal(row.approveRemedy, raw.approve_remedy);
	assert.deepEqual(
		mesh.approvalScopeEntries(row),
		[],
		"signer anchor is not an onboarding grant",
	);
	assert.equal(mesh.approvalWhereLabel(row), null);
	assert.equal(mesh.approvalHostKeyLabel(row), null);
	assert.equal(mesh.canApproveApproval(row), false);
	assert.equal(mesh.canDenyApproval(row.state), true);
	assert.equal(
		mesh.canApproveApproval({ ...row, canApproveHere: true }),
		false,
		"true is not a new signing capability",
	);
});

test("malformed credential extras stay opaque and cannot regain Approve", () => {
	for (const intent of [null, [], false, "opaque", {}]) {
		for (const flag of [undefined, null, false, true, "false", 1, [], {}]) {
			const [row] = mesh.approvalRows([
				approvalCapture({
					what: { credential_inheritance: intent },
					summary: { html: "not text" },
					details: ["one line", { omitted: "not a complete disclosure" }],
					can_approve_here: flag,
					approve_remedy: ["not a command string"],
				}),
			]);
			assert.equal(row.kind, "credential");
			assert.equal(mesh.canApproveApproval(row), false);
			assert.equal(row.summary, undefined);
			assert.equal(
				row.details,
				undefined,
				"do not silently remove a security disclosure line",
			);
			assert.equal(row.approveRemedy, undefined);
			assert.equal(mesh.approvalHead(row), "Credential access request");
		}
	}
	const [plain] = mesh.approvalRows([
		approvalCapture({
			what: { credential_inheritance: {} },
			summary: "<img src=x onerror=alert(1)>",
			details: ["<script>not executable</script>"],
		}),
	]);
	assert.equal(
		plain.summary,
		"<img src=x onerror=alert(1)>",
		"backend text is not HTML to interpret",
	);
	assert.deepEqual(plain.details, ["<script>not executable</script>"]);
});

test("optional restrictions are generic and unknown explicit kinds cannot sign", () => {
	const [legacy] = mesh.approvalRows([approvalCapture()]);
	assert.equal(mesh.canApproveApproval(legacy), true);
	for (const kind of [undefined, "device_onboard", "local_authority"]) {
		const raw = approvalCapture({
			can_approve_here: false,
			approve_remedy: "Use the supported typed workflow.",
		});
		if (kind !== undefined) raw.kind = kind;
		const [row] = mesh.approvalRows([raw]);
		assert.equal(mesh.canApproveApproval(row), false);
		assert.equal(row.approveRemedy, raw.approve_remedy);
		assert.equal(mesh.canDenyApproval(row.state), true);
	}
	for (const kind of ["future_network_intent", "", null, [], {}]) {
		const [row] = mesh.approvalRows([
			approvalCapture({
				kind,
				can_approve_here: true,
				summary: "Backend-only intent",
			}),
		]);
		assert.equal(row.kind, "unknown");
		assert.equal(mesh.canApproveApproval(row), false);
		assert.deepEqual(mesh.approvalScopeEntries(row), []);
	}
	for (const flag of [null, "false", 0, [], {}]) {
		const [row] = mesh.approvalRows([
			approvalCapture({ can_approve_here: flag }),
		]);
		assert.equal(mesh.canApproveApproval(row), false);
	}
});

test("credential states preserve requested-only counts and ordinary Deny transitions", () => {
	const states = ["requested", "approved", "connected", "denied", "expired"];
	const rows = mesh.approvalRows(
		states.map((state, index) =>
			approvalCapture({
				approval_id: `ap_credential${index}`,
				state,
				what: { credential_inheritance: {} },
				can_approve_here: false,
			}),
		),
	);
	assert.equal(mesh.waitingApprovalCount(rows), 1);
	assert.deepEqual(
		rows.map((row) => mesh.isWaitingApproval(row.state)),
		[true, false, false, false, false],
	);
	assert.deepEqual(
		rows.map((row) => mesh.canDenyApproval(row.state)),
		[true, true, false, false, false],
	);
});

/* ------------------------------------------------- typed credential approval */

/*
 * THE TYPED CREDENTIAL ROW, as `desktop_approval.row_fields` serves it for a
 * finite share (`device_onboard` on disk, `what` = the op key plus the anchor).
 * Synthetic ids and digests only: nothing here names a real approval.
 */
const EXACT_WITHDRAWAL = /owner-revoke:different/;
const RETAINED_FENCE = /fence-other/;
const EVIDENCE_RENDER = /typed\.disclosure\.evidence/;
const ORIGINAL_SESSION_ONLY = /only|asked/i;
const REQUEST_DIGEST = `sha256:${"a1".repeat(32)}`;
const DISCLOSURE_DIGEST = `sha256:${"b2".repeat(32)}`;
const finiteShareCapture = (fields = {}, typed = {}) =>
	approvalCapture({
		approval_id: "ap_7f3k9m2q8r5s",
		what: {
			credential_finite_share: { opaque: "server-validated payload" },
			anchor: { key_id: "op_fixture" },
		},
		device: { device_id: "d_recipient", name: "studio-mini" },
		summary: "Restore sharing of 'github' with studio-mini (device scope).",
		details: ["CLI-shaped line"],
		can_approve_here: false,
		approve_remedy:
			"This permission can't be approved in this version of the desktop app.",
		typed_approval: {
			action: "approve-credential",
			operation: "credential_finite_share",
			request_digest: REQUEST_DIGEST,
			disclosure_digest: DISCLOSURE_DIGEST,
			assurance: "file_only",
			unproven_human: true,
			signable_here: true,
			disclosure: {
				version: 1,
				operation: "credential_finite_share",
				approval_id: "ap_7f3k9m2q8r5s",
				credential_key: "github",
				scope: "device",
				owner_device: "d_owner",
				network_id: "n_1",
				recipient: {
					device_id: "d_recipient",
					name: "studio-mini",
					key_fingerprint: "SHA256:fixturefp",
				},
				signing_principal: "op_fixture",
				policy_revision: 3,
				retained_fence: null,
				withdrawals: [
					{ selector: "owner-revoke:1", revision: 2, approval_ref: "" },
				],
				request_window: { created_at: 1, expires_at: 1_800_000_000 },
				grant_lifetime: { kind: "until_revoked" },
				future_logins: false,
				installs_or_joins: false,
			},
			...typed,
		},
		...fields,
	});
const ON = { credentialApprovals: true };

test("a finite-share card is a credential row, headed in plain words from its disclosure", () => {
	const [row] = mesh.approvalRows([finiteShareCapture()]);
	assert.equal(
		row.kind,
		"credential",
		"`credential_finite_share` must not be classified as a device onboarding",
	);
	assert.equal(
		mesh.approvalHead(row),
		"Share your GitHub login with studio-mini",
	);
	assert.equal(
		mesh.approvalSummary(row),
		"Share your GitHub login with studio-mini",
	);
	assert.doesNotMatch(mesh.approvalHead(row), /Onboard/);
	assert.deepEqual(mesh.approvalScopeEntries(row), []);
	assert.deepEqual(mesh.credentialConsequences(row), [
		"Any session on studio-mini can use it.",
		"It lasts until you revoke it.",
		"Future sign-ins are not shared.",
		"Nothing is installed or joined.",
		"Undoes 1 earlier withdrawal of this login for studio-mini.",
	]);
	assert.equal(row.typed.unprovenHuman, true);
	// The typed action alone also classifies, whatever `what` carries.
	const [byAction] = mesh.approvalRows([
		finiteShareCapture({ what: { anchor: { key_id: "op_fixture" } } }),
	]);
	assert.equal(byAction.kind, "credential");
	// A finite share with no typed block (an older backend) keeps the legacy shape.
	const [legacy] = mesh.approvalRows([
		finiteShareCapture({ typed_approval: undefined }),
	]);
	assert.equal(legacy.kind, "credential");
	assert.equal(legacy.typed, undefined);
	assert.equal(mesh.approvalHead(legacy), legacy.summary);
	assert.equal(mesh.canApproveApproval(legacy, ON), false);
});

test("typed Approve needs the feature, `requested`, `signable_here` and well-formed digests", () => {
	const [row] = mesh.approvalRows([finiteShareCapture()]);
	assert.equal(mesh.canApproveApproval(row, ON), true);
	assert.equal(
		mesh.canApproveApproval(row),
		false,
		"no `credential_approvals` feature: no Approve",
	);
	assert.equal(
		mesh.canApproveApproval(row, { credentialApprovals: false }),
		false,
	);
	for (const state of ["approved", "connecting", "failed", "denied"]) {
		const [settled] = mesh.approvalRows([finiteShareCapture({ state })]);
		assert.equal(mesh.canApproveApproval(settled, ON), false, state);
	}
	for (const signable of [false, undefined, "true", 1]) {
		const [refused] = mesh.approvalRows([
			finiteShareCapture({}, { signable_here: signable }),
		]);
		assert.equal(mesh.canApproveApproval(refused, ON), false, `${signable}`);
	}
	for (const typed of [
		{ request_digest: "sha256:abc" },
		{ request_digest: ` ${REQUEST_DIGEST}` },
		{ request_digest: REQUEST_DIGEST.toUpperCase() },
		{ disclosure_digest: "" },
		{ disclosure_digest: undefined },
		{ operation: "credential_unknown" },
		{ action: "approve" },
		{ disclosure: undefined },
		{ disclosure: { operation: "credential_inheritance" } },
	]) {
		const [bad] = mesh.approvalRows([finiteShareCapture({}, typed)]);
		assert.equal(
			mesh.canApproveApproval(bad, ON),
			false,
			JSON.stringify(typed),
		);
		assert.equal(
			mesh.approvalDecisionRequest(bad, "approve", ON),
			null,
			"no request is built for a block that cannot be echoed exactly",
		);
	}
	// `can_approve_here` stays false on the wire; this renderer does not read it
	// for a credential row in either direction.
	const [flagged] = mesh.approvalRows([
		finiteShareCapture({ can_approve_here: true }, { signable_here: false }),
	]);
	assert.equal(mesh.canApproveApproval(flagged, ON), false);
});

test("Approve echoes the row's operation and digests byte for byte, never the bodiless route", () => {
	const raw = finiteShareCapture();
	const [row] = mesh.approvalRows([raw]);
	const request = mesh.approvalDecisionRequest(row, "approve", ON);
	assert.deepEqual(request, {
		op: "approvals.approveCredential",
		approvalId: "ap_7f3k9m2q8r5s",
		operation: "credential_finite_share",
		requestDigest: raw.typed_approval.request_digest,
		disclosureDigest: raw.typed_approval.disclosure_digest,
	});
	assert.equal(
		contractRuntime.desktopRequestSchema.safeParse(request).success,
		true,
	);
	const endpoint = contractRuntime.desktopEndpoint(request);
	assert.equal(endpoint.method, "POST");
	assert.equal(
		endpoint.path,
		"/v1/desktop/approvals/ap_7f3k9m2q8r5s/approve-credential",
	);
	// Exactly the backend model's three fields (extra=forbid), values unchanged.
	assert.equal(
		JSON.stringify(endpoint.body),
		JSON.stringify({
			operation: "credential_finite_share",
			request_digest: REQUEST_DIGEST,
			disclosure_digest: DISCLOSURE_DIGEST,
		}),
	);
	// The bodiless `/approve` is unreachable for any credential row, any flag.
	for (const capabilities of [ON, {}, { credentialApprovals: false }])
		for (const fields of [
			{},
			{ can_approve_here: true },
			{ typed_approval: undefined, can_approve_here: true },
		]) {
			const [credential] = mesh.approvalRows([finiteShareCapture(fields)]);
			const built = mesh.approvalDecisionRequest(
				credential,
				"approve",
				capabilities,
			);
			assert.notEqual(built?.op, "approvals.approve");
		}
	// Deny keeps its own bodiless route, for every kind.
	assert.deepEqual(mesh.approvalDecisionRequest(row, "deny", ON), {
		op: "approvals.deny",
		approvalId: "ap_7f3k9m2q8r5s",
	});
	// The legacy device card is unchanged.
	const [device] = mesh.approvalRows([approvalCapture()]);
	assert.deepEqual(mesh.approvalDecisionRequest(device, "approve"), {
		op: "approvals.approve",
		approvalId: device.approvalId,
	});
	assert.equal(mesh.approvalDecisionRequest(device, "apply", ON), null);
	// The schema refuses a synthesised or malformed echo by name.
	for (const bad of [
		{ ...request, requestDigest: "sha256:short" },
		{ ...request, operation: "credential_other" },
		{ ...request, extra: 1 },
	])
		assert.equal(
			contractRuntime.desktopRequestSchema.safeParse(bad).success,
			false,
		);
	// It waits on the same presence-gated signer as the generic approve.
	assert.equal(
		contractRuntime.desktopRequestDeadlineMs("approvals.approveCredential"),
		195_000,
	);
	assert.equal(
		contractRuntime.desktopRequestDeadlineMs("approvals.applyCredential"),
		20_000,
		"a retry never signs - it keeps the control budget",
	);
});

test("Try again re-sends the same body to apply-credential, only on a retryable outcome", () => {
	const retryable = {
		code: "busy",
		retryable: true,
		reason: "Another change was in progress.",
		remedy:
			"Nothing was changed. Apply the same approved card again in a moment.",
	};
	const [failed] = mesh.approvalRows([
		finiteShareCapture(
			{ state: "failed" },
			{ signable_here: false, apply_outcome: retryable },
		),
	]);
	assert.equal(mesh.canRetryCredentialApply(failed, ON), true);
	assert.equal(mesh.canRetryCredentialApply(failed), false, "feature-gated");
	const request = mesh.approvalDecisionRequest(failed, "apply", ON);
	assert.deepEqual(request, {
		op: "approvals.applyCredential",
		approvalId: "ap_7f3k9m2q8r5s",
		operation: "credential_finite_share",
		requestDigest: REQUEST_DIGEST,
		disclosureDigest: DISCLOSURE_DIGEST,
	});
	const endpoint = contractRuntime.desktopEndpoint(request);
	assert.equal(
		endpoint.path,
		"/v1/desktop/approvals/ap_7f3k9m2q8r5s/apply-credential",
	);
	assert.deepEqual(endpoint.body, {
		operation: "credential_finite_share",
		request_digest: REQUEST_DIGEST,
		disclosure_digest: DISCLOSURE_DIGEST,
	});
	// A permanent outcome offers no retry: it would be a loop with no exit.
	const [permanent] = mesh.approvalRows([
		finiteShareCapture(
			{ state: "failed" },
			{ apply_outcome: { ...retryable, retryable: false } },
		),
	]);
	assert.equal(mesh.canRetryCredentialApply(permanent, ON), false);
	assert.equal(mesh.approvalDecisionRequest(permanent, "apply", ON), null);
	// An `approved` card whose approve answer said "retryable" (no receipt yet).
	const [approved] = mesh.approvalRows([
		finiteShareCapture({ state: "approved" }, { signable_here: false }),
	]);
	assert.equal(mesh.canRetryCredentialApply(approved, ON), false);
	assert.equal(mesh.canRetryCredentialApply(approved, ON, true), true);
	assert.equal(
		mesh.approvalDecisionRequest(approved, "apply", ON, true)?.op,
		"approvals.applyCredential",
	);
	// Never on a waiting card: nothing is signed yet.
	const [waiting] = mesh.approvalRows([finiteShareCapture()]);
	assert.equal(mesh.canRetryCredentialApply(waiting, ON, true), false);
});

test("latest permanent apply refusal overrides an unchanged busy receipt", () => {
	const [row] = mesh.approvalRows([
		finiteShareCapture(
			{ state: "failed" },
			{
				apply_outcome: {
					code: "busy",
					retryable: true,
					reason: "Busy",
					remedy: "Retry",
				},
			},
		),
	]);
	assert.equal(mesh.canRetryCredentialApply(row, ON), true);
	const latest = mesh.approvalRefusal({
		message: "The recipient key changed.",
		detail: {
			apply_outcome: {
				code: "finite_subject_mismatch",
				retryable: false,
				reason: "The recipient key changed.",
				remedy: "Request a new card.",
			},
		},
	});
	assert.equal(latest.retryable, false);
	assert.equal(mesh.canRetryCredentialApply(row, ON, latest.retryable), false);
	assert.equal(
		mesh.approvalDecisionRequest(row, "apply", ON, latest.retryable),
		null,
	);
});

test("no-outcome refusal or local deadline preserves a stored retryable receipt", () => {
	const [row] = mesh.approvalRows([
		finiteShareCapture(
			{ state: "failed" },
			{
				apply_outcome: {
					code: "busy",
					retryable: true,
					reason: "Busy",
					remedy: "Retry",
				},
			},
		),
	]);
	for (const error of [
		{ code: "store_busy", message: "Synthetic store busy." },
		{ code: "deadline_exceeded", message: "May or may not have landed." },
	]) {
		const refusal = mesh.approvalRefusal(error);
		assert.equal(refusal.retryable, undefined);
		assert.equal(
			mesh.canRetryCredentialApply(row, ON, refusal.retryable),
			true,
		);
		assert.equal(
			mesh.approvalDecisionRequest(row, "apply", ON, refusal.retryable)?.op,
			"approvals.applyCredential",
		);
	}
});

test("Details preserves exact same-count withdrawal sets and retained fence", () => {
	const first = finiteShareCapture();
	const second = structuredClone(first);
	second.typed_approval.disclosure.withdrawals[0] = {
		selector: "owner-revoke:different",
		revision: 99,
		approval_ref: "ap_other",
	};
	second.typed_approval.disclosure.retained_fence = {
		id: "fence-other",
		revision: 98,
	};
	const [a, b] = mesh.approvalRows([first, second]);
	assert.equal(
		a.typed.disclosure.withdrawalCount,
		b.typed.disclosure.withdrawalCount,
	);
	assert.notEqual(a.typed.disclosure.evidence, b.typed.disclosure.evidence);
	assert.deepEqual(
		JSON.parse(b.typed.disclosure.evidence),
		second.typed_approval.disclosure,
	);
	assert.match(b.typed.disclosure.evidence, EXACT_WITHDRAWAL);
	assert.match(b.typed.disclosure.evidence, RETAINED_FENCE);
	const source = readFileSync(
		"src/renderer/src/features/mesh/mesh-approvals-tray.tsx",
		"utf8",
	);
	assert.match(source, EVIDENCE_RENDER);
});

test("session scope describes incoming-session-bound borrowing, not the original requester", () => {
	const raw = finiteShareCapture();
	raw.typed_approval.disclosure.scope = "session";
	const [row] = mesh.approvalRows([raw]);
	assert.equal(
		mesh.credentialConsequences(row)[0],
		"Sessions on studio-mini can borrow this login with session-bound access.",
	);
	assert.doesNotMatch(
		mesh.credentialConsequences(row)[0],
		ORIGINAL_SESSION_ONLY,
	);
});

test("apply-phase outcomes become the card's refusal, with their own words and retry signal", () => {
	// The approve answer that SIGNED but did not apply (HTTP 200, `applied.ok: false`).
	const unapplied = mesh.unappliedPhase({
		approval_id: "ap_7f3k9m2q8r5s",
		signed: { ok: true, key_id: "op_fixture" },
		applied: {
			ok: false,
			message: "CLI-shaped text",
			code: "busy",
			retryable: true,
			reason: "Another change was in progress.",
			remedy: "Apply the same approved card again in a moment.",
		},
		state: "approved",
	});
	assert.deepEqual(mesh.approvalRefusal(unapplied), {
		code: "busy",
		sentence:
			"Another change was in progress. Apply the same approved card again in a moment.",
		retryable: true,
	});
	assert.equal(
		mesh.unappliedPhase({ applied: { ok: true, code: "" } }),
		null,
		"a clean apply is not a refusal",
	);
	assert.equal(mesh.unappliedPhase(null), null);
	// The retry's 409 carries `apply_outcome` on the refusal body.
	assert.deepEqual(
		mesh.approvalRefusal({
			code: "consent_conflict",
			message: "CLI-shaped",
			detail: {
				code: "consent_conflict",
				message: "CLI-shaped",
				apply_outcome: {
					code: "consent_conflict",
					retryable: false,
					reason: "Who may use this credential changed.",
					remedy: "Ask for a new approval.",
				},
			},
		}),
		{
			code: "consent_conflict",
			sentence: "Who may use this credential changed. Ask for a new approval.",
			retryable: false,
		},
	);
	// A pre-apply refusal (digest/state) is verbatim, without an authoritative apply outcome.
	assert.deepEqual(
		mesh.approvalRefusal({
			code: "credential_disclosure_changed",
			message: "What this card discloses changed since it was reviewed.",
		}),
		{
			code: "credential_disclosure_changed",
			sentence: "What this card discloses changed since it was reviewed.",
			retryable: undefined,
		},
	);
});

test("the tray and the page route every credential decision through the typed builder", () => {
	const page = readFileSync(
		"src/renderer/src/features/mesh/mesh-page.tsx",
		"utf8",
	);
	assert.match(
		page,
		/desktopFeatureState\(capabilities\.data, "credential_approvals"\) ===\s*"enabled"/,
		"the typed Approve is gated on its own feature key",
	);
	/*
	 * THE CAPABILITY SET the builder is handed, not just its presence: the profile
	 * kind joined the same call, and a row may only reach a route the backend
	 * advertises. Both keys travel together, so neither surface can offer a signed
	 * decision the other kind's key does not cover.
	 */
	assert.match(
		page,
		/approvalDecisionRequest\(\s*row,\s*decision,\s*\{\s*credentialApprovals,\s*profileApprovals\s*\}/,
		"the page builds the request from the row the card drew, with every capability key",
	);
	assert.match(
		page,
		/if \(request\)\s*decideApproval\.mutate\(\{ approvalId, decision, request \}\)/,
	);
	const model = readFileSync(
		"src/renderer/src/features/mesh/mesh-approvals.ts",
		"utf8",
	);
	assert.match(
		model,
		/const answer = await desktopResult<unknown>\(ask\.request\);/,
		"the mutation sends the built request, not one of its own",
	);
	assert.doesNotMatch(
		model,
		/op: "approvals\.approve", approvalId: ask\.approvalId/,
		"the old per-decision request literal is gone",
	);
	const tray = readFileSync(
		"src/renderer/src/features/mesh/mesh-approvals-tray.tsx",
		"utf8",
	);
	assert.match(tray, /canApproveApproval\(row, capabilities\)/);
	assert.match(
		tray,
		/const fileKeyNote = row\.typed\?\.unprovenHuman === true;/,
		"the file-key disclosure is independent of signing availability and feature gating",
	);
	assert.ok(tray.includes('"ui.mesh.approval.file_key_disclosure"'));
	assert.match(tray, /onDecide\(row\.approvalId, "apply"\)/);
	assert.match(
		tray,
		/\(row\.typed\?\.refusalMessage \?\? ""\) \|\|/,
		"the typed refusal sentence is preferred over the CLI remedy",
	);
	const en = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.mesh.json", "utf8"),
	);
	assert.match(
		en["ui.mesh.approval.file_key_disclosure"],
		/key file.*cannot prove a person/,
	);
});

test("a typed card that cannot be signed here says why in the backend's words", () => {
	const [row] = mesh.approvalRows([
		finiteShareCapture(
			{},
			{
				signable_here: false,
				refusal: "credential_assurance_refused",
				refusal_message: "This machine's key cannot sign this permission.",
			},
		),
	]);
	assert.equal(mesh.canApproveApproval(row, ON), false);
	assert.equal(
		row.typed.refusalMessage,
		"This machine's key cannot sign this permission.",
	);
	assert.equal(mesh.canDenyApproval(row.state), true, "Deny stays available");
});

test("an inheritance card is headed from its disclosure and lists what it does not grant", () => {
	const [row] = mesh.approvalRows([
		approvalCapture({
			approval_id: "ap_7f3k9m2q8r6t",
			what: {
				credential_inheritance: { opaque: "server-validated" },
				anchor: { key_id: "op_fixture" },
			},
			can_approve_here: false,
			typed_approval: {
				action: "approve-credential",
				operation: "credential_inheritance",
				request_digest: REQUEST_DIGEST,
				disclosure_digest: DISCLOSURE_DIGEST,
				assurance: "presence",
				unproven_human: false,
				signable_here: true,
				disclosure: {
					operation: "credential_inheritance",
					provider: "github",
					account: "octo",
					org: "",
					recipient: { device_id: "d_worker", name: "worker-1" },
					grant_lifetime: { kind: "until_revoked" },
					future_logins: true,
					copies_credential: false,
					requires_capability: { name: "broker_credential" },
					installs_or_joins: false,
				},
			},
		}),
	]);
	assert.equal(row.kind, "credential");
	assert.equal(
		mesh.approvalHead(row),
		"Let worker-1 use your GitHub account (octo)",
	);
	assert.deepEqual(mesh.credentialConsequences(row), [
		"For any organization on this account.",
		"Your login is not copied to worker-1.",
		"It lasts until you revoke it.",
		"Later sign-ins to this account are covered without asking again.",
		"Nothing is installed or joined.",
		"worker-1 also needs permission to borrow logins, which this does not grant.",
	]);
	assert.equal(mesh.canApproveApproval(row, ON), true);
	assert.equal(row.typed.unprovenHuman, false);
	assert.equal(
		mesh.approvalDecisionRequest(row, "approve", ON)?.operation,
		"credential_inheritance",
	);
});

test("the wait count names `requested` alone; the store's open set is unchanged", () => {
	const {
		approvalRows,
		isOpenApproval,
		isWaitingApproval,
		waitingApprovalCount,
		approvalStateLabel,
	} = mesh;
	const rows = approvalRows({
		approvals: [
			approvalCapture(),
			approvalCapture({ approval_id: "ap_1", state: "approved" }),
			approvalCapture({ approval_id: "ap_2", state: "connecting" }),
			approvalCapture({ approval_id: "ap_3", state: "failed" }),
			approvalCapture({ approval_id: "ap_4", state: "connected" }),
			approvalCapture({ approval_id: "ap_5", state: "denied" }),
			approvalCapture({ approval_id: "ap_6", state: "expired" }),
		],
	});
	/*
	 * THE SPLIT THE OPERATOR ASKED FOR (round, 2026-10-03): "a spent approval is
	 * a record, not a prompt". The count — and the live panel that wears the same
	 * number — names `requested` and nothing else; `approved`/`connecting`/
	 * `failed` stay OPEN in the store's sense (below) but do not weight the
	 * badge, because nothing about them waits on a person. This is the cell that
	 * used to assert 4: the whole flight under "N waiting".
	 */
	assert.equal(
		waitingApprovalCount(rows),
		1,
		"only `requested` waits; an `Approved` chip under a `1 waiting` count was the reported contradiction",
	);
	assert.deepEqual(
		rows.map((row) => isWaitingApproval(row.state)),
		[true, false, false, false, false, false, false],
	);
	assert.equal(
		isWaitingApproval("migrating"),
		false,
		"a state this build has not heard of waits on no one",
	);
	assert.equal(
		isOpenApproval("migrating"),
		false,
		"a state this build has not heard of counts as nothing",
	);
	assert.deepEqual(
		["requested", "approved", "connecting", "failed"].map(isOpenApproval),
		[true, true, true, true],
		"non-terminal is the store's own set (TERMINAL_STATES' complement) and did not move",
	);
	assert.deepEqual(["connected", "denied", "expired"].map(isOpenApproval), [
		false,
		false,
		false,
	]);
	assert.equal(
		approvalStateLabel("migrating"),
		"migrating",
		"and renders verbatim rather than blank",
	);
	assert.equal(approvalStateLabel("requested"), "Waiting for you");
});

test("the decision buttons follow the store's own transition matrix", () => {
	const { canApproveApproval, canDenyApproval } = mesh;
	assert.equal(
		canApproveApproval(mesh.approvalRows([approvalCapture()])[0]),
		true,
		"approve is the answer to `requested` alone",
	);
	for (const state of [
		"approved",
		"connecting",
		"failed",
		"connected",
		"denied",
		"expired",
	]) {
		assert.equal(
			canApproveApproval(mesh.approvalRows([approvalCapture({ state })])[0]),
			false,
			state,
		);
	}
	for (const state of ["requested", "approved", "connecting", "failed"]) {
		assert.equal(canDenyApproval(state), true, state);
	}
	for (const state of ["connected", "denied", "expired"]) {
		assert.equal(canDenyApproval(state), false, state);
	}
});

test("the summary states the ask, and the consequences stay in the CLI's order", () => {
	const {
		approvalRows,
		approvalWhereLabel,
		approvalRequesterLabel,
		approvalScopeEntries,
		approvalHead,
		approvalAnswerWindowLabel,
		approvalSummary,
		approvalSubject,
	} = mesh;
	const [row] = approvalRows({ approvals: [approvalCapture()] });
	assert.equal(
		approvalWhereLabel(row),
		"damian@devon-laptop.local via ssh (devon-laptop)",
	);
	assert.equal(approvalRequesterLabel(row), "asked by cli · session 6789ef");
	/*
	 * THE SCOPES, as ONE list in the CLI's order, each with the clause the
	 * summary joins and the consequence the details show (operator round,
	 * 2026-10-03: "the capability list reads as a list of consequences, not a
	 * wall of chips"). The trust scopes' consequence wording is U2's frozen text,
	 * direction included (R4-1/R4-2/R6-1/R7-1); `connect`/`install`/`join` now
	 * carry consequences too - they are consequences of approving.
	 */
	assert.deepEqual(
		approvalScopeEntries(row).map((entry) => entry.term),
		[
			"connect",
			"install",
			"install operator anchor",
			"join n_1 as drive",
			"trust unattended sessions",
			"grant approve",
		],
	);
	assert.deepEqual(
		approvalScopeEntries(row).map((entry) => entry.consequence),
		[
			"this machine may connect to it over ssh",
			"Local Operator is installed on it",
			"that device can check approvals signed on your machines; nothing there can sign",
			"it joins n_1 as drive",
			"sessions you start on that device run without an approval prompt there",
			"you may approve on that device",
		],
	);
	/*
	 * THE ONE-SENTENCE SUMMARY (operator round, 2026-10-03): every scope the record
	 * carries, as plain clauses, in the same order - trust-bearing scopes
	 * included, the half the chips used to leave to a legend. One sentence, not
	 * always one rendered line: the longest shape wraps at app width (design
	 * round 1, D6), and the last clause follows a SEMICOLON so no clause's verb
	 * can be read as shared with its neighbour ("without an approval prompt and
	 * answer ..." was the garden path D6 measured).
	 */
	assert.equal(
		approvalSummary(row),
		"Onboard devon-laptop: connect over ssh, install Local Operator there, check approvals signed on your machines, join n_1 as drive, run sessions there without an approval prompt; answer approval prompts there.",
	);
	/*
	 * AND THE RECORD ROWS LEAD WITH THE TITLE ALONE (UX round 1, U2): the same
	 * head `approvalSummary` opens with, so a settled row cannot drift from the
	 * sentence that introduced its ask.
	 */
	assert.equal(approvalHead(row), "Onboard devon-laptop");
	/*
	 * The join clause names the network the page already shows, and falls back to
	 * the id only when the mesh read has not landed (UX round 1, U1: the canvas
	 * said `damian-mesh` while the consent chip said `net_1`, two names for one
	 * object on one screen).
	 */
	assert.deepEqual(
		approvalScopeEntries(row, new Map([["n_1", "damian-mesh"]])).map(
			(entry) => entry.term,
		),
		[
			"connect",
			"install",
			"install operator anchor",
			"join damian-mesh as drive",
			"trust unattended sessions",
			"grant approve",
		],
	);
	assert.match(
		approvalSummary(row, new Map([["n_1", "damian-mesh"]])),
		/join damian-mesh as drive/,
	);
	/*
	 * A REPEATED OR REDUNDANT GRANT NEVER DOUBLES A TERM OR WRITES AN
	 * UNGRAMMATICAL CONSEQUENCE (agent review round 5, R5-1). `--grant` is
	 * repeatable and unfiltered, and `step_grants` folds `unattended` in from the
	 * flag as well - so this input is reachable from the CLI, and the list is
	 * keyed by the term it renders.
	 */
	const redundant = {
		what: {
			connect: true,
			unattended: true,
			grants: ["approve", "approve", "unattended", ""],
		},
		where: {},
	};
	assert.deepEqual(
		approvalScopeEntries(redundant).map((entry) => entry.term),
		["connect", "trust unattended sessions", "grant approve"],
	);
	assert.deepEqual(
		approvalScopeEntries(redundant).map((entry) => entry.consequence),
		[
			"this machine may connect to it",
			"sessions you start on that device run without an approval prompt there",
			"you may approve on that device",
		],
	);
	/*
	 * AND THE OTHER REACHABLE SHAPE: `--grant unattended` with the flag FALSE.
	 * The flag's own entry is not drawn then, so the grant is the only place the
	 * capability is stated - and it must not read `you may unattended`.
	 */
	const grantOnly = { what: { grants: ["unattended"] }, where: {} };
	assert.deepEqual(
		approvalScopeEntries(grantOnly).map((entry) => entry.term),
		["trust unattended sessions"],
	);
	/*
	 * THE OTHER NON-VERB IN THE CORE'S GRANTABLE SET (agent review round 6, R6-1):
	 * `CAPABILITY_WORDS["broker_credential"]` is "borrow this device's logins", so
	 * the generic template would have written "you may broker_credential on that
	 * device" - a raw token inside a sentence, on the card that authorises it.
	 */
	const broker = { what: { grants: ["broker_credential"] }, where: {} };
	assert.deepEqual(approvalScopeEntries(broker), [
		{
			term: "borrow logins there",
			clause: "borrow the logins stored there",
			consequence: "your sessions may use the logins stored on that device",
		},
	]);
	/* A VERB token keeps the template, because it is grammatical for a verb. */
	const verb = { what: { grants: ["steer"] }, where: {} };
	assert.deepEqual(approvalScopeEntries(verb), [
		{
			term: "grant steer",
			clause: "steer a running turn there",
			consequence: "you may steer on that device",
		},
	]);
	assert.equal(approvalSubject(row), "devon-laptop");
	// A machine row is about the reader's own machine, by the kind's own definition.
	const [machine] = approvalRows({
		approvals: [{ approval_id: "ap_m", state: "requested", machine: {} }],
	});
	assert.equal(
		approvalSummary(machine),
		"Set up operator authority on this machine.",
		"an authority bootstrap with no scopes is its head, and the head alone",
	);
	assert.equal(
		approvalWhereLabel(machine),
		null,
		"a block that names nothing renders no line",
	);
	// The window rounds UP to the next minute and unit, so the copy never claims less
	// time than is left (the browser consent card's own rule, for the same reason).
	assert.equal(
		approvalAnswerWindowLabel(1_000 + 42 * 60, 1_000),
		"Answer within 42 minutes",
	);
	assert.equal(
		approvalAnswerWindowLabel(1_000 + 30, 1_000),
		"Answer within less than a minute",
	);
	assert.equal(
		approvalAnswerWindowLabel(1_000 + 60, 1_000),
		"Answer within 1 minute",
	);
	assert.equal(
		approvalAnswerWindowLabel(1_000 + 3 * 3_600, 1_000),
		"Answer within 3 hours",
	);
	assert.equal(
		approvalAnswerWindowLabel(999, 1_000),
		null,
		"a passed window says nothing",
	);
	assert.equal(
		approvalAnswerWindowLabel(null, 1_000),
		null,
		"no window says nothing",
	);
});

test("a refused decision carries the authored sentence and its machine code, or says so plainly", () => {
	const { approvalRefusal } = mesh;
	// The desktop plane's refusal (`{code, message}`): both facts travel, the
	// sentence trimmed, so the card can render exactly what the store said.
	assert.deepEqual(
		approvalRefusal({
			code: "approval_signing_unavailable",
			message: " no operator key here ",
		}),
		{
			code: "approval_signing_unavailable",
			sentence: "no operator key here",
			retryable: undefined,
		},
	);
	// The transport's own synthesised deadline sentence is a message without a code.
	assert.deepEqual(approvalRefusal({ message: "may or may not have landed" }), {
		code: "approval_refused",
		sentence: "may or may not have landed",
		retryable: undefined,
	});
	// A failure that carried neither states what the surface knows rather than
	// inventing a cause (the `approvalErrorMessage` fallback's own rule).
	assert.deepEqual(approvalRefusal(null), {
		code: "approval_refused",
		sentence: "The decision could not be answered.",
		retryable: undefined,
	});
});

/* ------------------------------------------------------------------ wiring */

const source = (path) => readFileSync(path, "utf8");

test("the /mesh route is mounted only when the tri-state says enabled", () => {
	const app = source("src/renderer/src/app.tsx");
	assert.match(
		app,
		/const meshState = desktopFeatureState\(capabilities\.data, "peers"\);/,
		"the tri-state is read at the site that decides, so unpaired / below-version / unknown are not collapsed into one reason",
	);
	// Routes are memoized on the derived boolean `meshEnabled = meshState === "enabled"`.
	assert.match(
		app,
		/const meshEnabled = meshState === "enabled";/,
		"meshEnabled derives directly from the tri-state",
	);
	assert.match(
		app,
		/\{(?:meshState === "enabled"|meshEnabled) &&\s*\(?\s*<Route path="\/mesh" element=\{<MeshPage \/>\} \/>\s*\)?\}/,
		"without `features.peers` /mesh falls through to the catch-all like any unknown path - there is no reserved destination",
	);
	assert.match(
		app,
		/const MeshPage = lazy\(\(\) =>\s*import\("@features\/mesh\/mesh-page"\)/,
		"lazy like every other page, so a machine in no mesh never loads the chunk",
	);
});

test("the Mesh rail row is gated on MEMBERSHIP, and the route on the capability", () => {
	/*
	 * The split is deliberate and review round 1 (R1-1) is why it exists: `features.peers`
	 * is advertised by lop on EVERY install, so a key-only row is a rail item on the one
	 * piece of chrome that is always on screen, for a device that is in no mesh. The row
	 * therefore reads the catalogue's emptiness; the route stays on the capability so that
	 * leaving your last network while on the page cannot eject you from the tab (see the
	 * note at the route in `app.tsx`).
	 */
	const nav = source(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
	);
	assert.match(
		nav,
		/const meshPaired =\s*desktopFeatureState\(capabilities\.data, "peers"\) === "enabled";/,
		"the capability is still read as the tri-state, at the site that decides",
	);
	assert.match(
		nav,
		/const meshMembership = useMeshMembership\(meshPaired\);/,
		"and MEMBERSHIP is the second fact, from the hook that owns the rule",
	);
	assert.match(
		nav,
		// `|| pairingOpen` (features.mesh_pairing): a device joining its FIRST network
		// is in no mesh yet, and its open pairing card is what the row leads to.
		/if \(meshMembership === "member" \|\| pairingOpen\) \{\s*destinationItems\.set\("mesh", \{\s*icon: Network,\s*label: t\("ui\.shell\.sidebar_navigation\.mesh"\),\s*path: "\/mesh",/,
		"a row appears only for a device KNOWN to be in a mesh - not for an unknown or empty answer",
	);
	assert.doesNotMatch(
		nav,
		/meshState === "enabled"/,
		"the key-only gate is gone, not merely supplemented",
	);
	assert.match(
		nav,
		/currentView === "mesh"/,
		"and the row's active state follows the route",
	);
	assert.match(
		source("src/renderer/src/shared/hooks/use-route-params.ts"),
		/"mesh"/,
		"`useCurrentView` knows the view, or the row can never light up",
	);
});

test("the palette's destinations are the rail's destinations (R1-3)", () => {
	const palette = source(
		"src/renderer/src/features/command-palette/use-palette-sources.ts",
	);
	assert.match(
		palette,
		/id: "mesh",\s*get name\(\) \{\s*return t\("ui\.command_palette\.use_palette_sources\.mesh"\);\s*\},\s*path: "\/mesh",/,
		"typing `mesh` finds the destination the rail draws",
	);
	/*
	 * ONE memo, and main's Projects gate lives INSIDE it (the fold onto `a9f4b1d7f4`): main
	 * filtered `PAGES` inline at the call site while this branch computed the mesh row in a
	 * memo of its own, and two filters is how the palette, the rail and the route drift
	 * apart. The pin asserts the shape that makes that impossible rather than the shape of
	 * either side's edit - the destination set is computed once and handed on.
	 */
	assert.match(
		palette,
		/\.\.\.\(meshMembership === "member" \? \[MESH_PAGE\] : \[\]\),/,
		"one memo carries the Mesh membership gate",
	);
	assert.match(
		palette,
		/\.\.\.PAGES\.filter\(\(page\) => page\.id !== "projects" \|\| projectsEnabled\),/,
		"and main's Projects gate, inside the same list rather than beside it",
	);
	assert.match(
		palette,
		/\.\.\.\(pluginsEnabled \? \[PLUGINS_PAGE\] : \[\]\),/,
		"the same list gates Plugins instead of building a dead destination",
	);
	assert.match(
		palette,
		/\[meshMembership, pluginsEnabled, projectsEnabled\],/,
		"all three gates can refresh the memoized destination set",
	);
	assert.match(
		palette,
		/\.\.\.buildNavigationItems\(pages\),/,
		"and the navigation rows are built from that one set",
	);
});

test("the membership rule itself, executed rather than read", async () => {
	/*
	 * The rule is bundled and RUN, because the pins above can only say that some gate is
	 * written - and the defect this round fixed was a gate that was written and MEANT the
	 * wrong thing. `mesh-membership.ts` is pure (no React, no query client, no router), so
	 * this is the cheap half of the evidence and the half a future edit cannot fake.
	 */
	const built = await build({
		stdin: {
			contents:
				'export * from "./src/renderer/src/features/mesh/mesh-membership";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
	);
	/*
	 * Case (a) of the review's own list: a daemon too old to carry the key. Nothing may
	 * mount, and nothing is asked.
	 */
	assert.equal(
		mod.meshMembership({ enabled: false, networks: undefined }),
		"unknown",
	);
	/* And a stale answer cannot resurrect it either. */
	assert.equal(
		mod.meshMembership({
			enabled: false,
			networks: { networks: [{ id: "n" }] },
		}),
		"unknown",
	);
	/* No answer yet: unknown, which mounts nothing - no flash of a row that may vanish. */
	assert.equal(
		mod.meshMembership({ enabled: true, networks: undefined }),
		"unknown",
	);
	/* A first read that FAILED is also unknown, and mounts nothing. */
	assert.equal(
		mod.meshMembership({ enabled: true, networks: undefined, error: true }),
		"unknown",
	);
	/* Case (b): the capability is on and the catalogue ANSWERED EMPTY - no row. */
	assert.equal(
		mod.meshMembership({ enabled: true, networks: { networks: [] } }),
		"none",
	);
	/* Case (c): a device in a network. */
	assert.equal(
		mod.meshMembership({
			enabled: true,
			networks: { networks: [{ id: "n" }] },
		}),
		"member",
	);
	/*
	 * A device already known to be in a mesh keeps `member` across a failed REFETCH,
	 * because React Query hands the last good `data` back - so a relay hiccup cannot make
	 * the row disappear under the user. The shape below is that state.
	 */
	assert.equal(
		mod.meshMembership({
			enabled: true,
			networks: { networks: [{ id: "n" }] },
			error: true,
		}),
		"member",
	);
});

test("the two mesh reads are reads: GET, long-budget, and classified as read-only", () => {
	const contract = source("src/shared/desktop-contract.ts");
	/*
	 * The pins match the SEMANTIC bits and let the formatter own the whitespace: an
	 * assertion about indentation is an assertion that breaks when the formatter
	 * reflows, which is exactly what happened to the first draft of this file.
	 */
	assert.match(contract, /z\.literal\("peers\.list"\)/);
	assert.match(contract, /z\.literal\("networks\.list"\)/);
	assert.match(
		contract,
		/case "peers\.list":\s*return \{ path: "\/v1\/desktop\/peers", method: "GET" \};/,
	);
	assert.match(
		contract,
		/case "networks\.list":\s*return \{ path: "\/v1\/desktop\/networks", method: "GET" \};/,
	);
	/*
	 * THE LONG BUDGET IS THE POINT, not a filing choice: the backend's own client
	 * timeout for a listing that dials every peer is 20 s (`LISTING_CLIENT_TIMEOUT_S`),
	 * so an app that gave up on the 20 s control budget would report a failure about a
	 * read that was still working - and the give-up sentence cannot name the cause.
	 */
	assert.match(
		contract,
		/const MESH_READ_OPS: ReadonlySet<string> = new Set\(\[[\s\S]*?"networks\.list",[\s\S]*?"peers\.list",[\s\S]*?\]\);/,
	);
	assert.match(contract, /\.\.\.MESH_READ_OPS,/);
	const readOnly = contract.slice(contract.indexOf("const READ_ONLY_OPS"));
	assert.match(
		readOnly.slice(0, readOnly.indexOf("])")),
		/"networks\.list",[\s\S]*?"peers\.list",/,
		"both are in READ_ONLY_OPS, so a timeout says nothing was read rather than 'it may have reached the server'",
	);
});

test("the three mesh writes exist, and each is gated on the key that owns it", () => {
	const contract = source("src/shared/desktop-contract.ts");
	for (const op of [
		"sessions.transfer",
		"networks.invite",
		"networks.member.remove",
	]) {
		assert.match(
			contract,
			new RegExp(`z\\.literal\\("${op.replace(".", "\\.")}"\\)`),
			`${op} has a caller in this slice and a schema that refuses a misspelt key`,
		);
	}
	const hooks = source(
		"src/renderer/src/shared/api/local-operator/desktop-hooks.ts",
	);
	assert.match(hooks, /\| "peers"/, "the mesh read's key");
	/*
	 * No trailing semicolon is asserted: this key WAS the union's last member until the fold onto
	 * a main that adds `| "aida"` after it, so the pin now matches the member itself. The claim it
	 * carries is unchanged - the transfer is a key of its own, not a version of `peers` - and a
	 * deletion of the member still reddens this line.
	 */
	assert.match(
		hooks,
		/\| "session_transfer"/,
		"the transfer is its OWN key, so a backend that can list peers and cannot move one does not offer a control that 404s",
	);
	/*
	 * The two keys are asked SEPARATELY, and the page is where that shows: gating the
	 * move on `peers` would draw drop targets against a route that refuses.
	 */
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/desktopFeatureState\(capabilities\.data, "session_transfer"\) === "enabled"/,
	);
	assert.match(
		page,
		/desktopFeatureState\(capabilities\.data, "peers"\) === "enabled"/,
	);
});

test("a move's deadline is derived from the route's own bound, not from the control budget", () => {
	const contract = source("src/shared/desktop-contract.ts");
	/*
	 * The published numbers, asserted as numbers: an offload is bounded at 145 s and a
	 * `keep` copy or a recall at 415 s at `wait_s=0` (`move_client_bound_s`). A client
	 * whose own deadline is shorter gives up first and reports its own timeout for a
	 * move the backend was about to answer - the defect this derivation exists for.
	 */
	const terms = contract.slice(contract.indexOf("const MOVE_OP_DEADLINE_S"));
	const offload = /MOVE_OP_DEADLINE_S = (\d+);/.exec(terms);
	const copy = /MOVE_COPY_WAIT_S = (\d+);/.exec(terms);
	const confirm = /MOVE_OFFLOAD_CONFIRM_S = (\d+);/.exec(terms);
	const slack = /MOVE_CONTROL_SLACK_S = (\d+);/.exec(terms);
	const margin = /MOVE_CLIENT_MARGIN_S = (\d+);/.exec(terms);
	for (const [name, hit] of [
		["MOVE_OP_DEADLINE_S", offload],
		["MOVE_COPY_WAIT_S", copy],
		["MOVE_OFFLOAD_CONFIRM_S", confirm],
		["MOVE_CONTROL_SLACK_S", slack],
		["MOVE_CLIENT_MARGIN_S", margin],
	]) {
		assert.ok(hit, `${name} is mirrored from the backend, by name`);
	}
	const base = Number(offload[1]) + Number(slack[1]) + Number(margin[1]);
	assert.equal(base + Number(confirm[1]), 145, "an offload's published bound");
	assert.equal(
		base + Number(copy[1]),
		415,
		"a copy's or a recall's published bound",
	);
	assert.match(
		contract,
		/to === "local"|recall = shape\.to === "local"/,
		"a recall takes the copy's term, not the offload's settle window",
	);
	const transfer = contractRuntime.moveClientBoundMs({
		to: "d_peer",
		keep: false,
		waitS: 0,
	});
	assert.equal(transfer, 145_000);
	assert.equal(
		contractRuntime.moveClientBoundMs({ to: "local", keep: false, waitS: 0 }),
		415_000,
	);
	assert.equal(
		contractRuntime.moveClientBoundMs({ to: "d_peer", keep: true, waitS: 0 }),
		415_000,
	);
	assert.ok(
		contractRuntime.desktopRequestTimeoutMs({
			op: "sessions.transfer",
			sessionId: "a".repeat(12),
			to: "d_peer",
		}) > 145_000,
		"the renderer's own bound is above the transport's, which is above the route's",
	);
	const detail = contractRuntime.desktopRequestDeadlineDetail(
		"sessions.transfer",
		415_000,
	);
	assert.match(detail.message, /unknown/);
	assert.doesNotMatch(detail.message, /Nothing was read/);
	assert.equal(detail.code, "deadline_exceeded");
});

test("the reads poll at the catalogue's cadence and stop when the tab is not mounted", () => {
	const store = source("src/renderer/src/features/mesh/mesh-store.ts");
	assert.match(store, /export const MESH_POLL_MS = 30_000;/);
	/*
	 * The federated sessions read joined the networks read's observer split when
	 * the sidebar's merge made the ambient mount its poller: the interval, the
	 * stale time and the focus leg are all reachable only through a POLLING
	 * observer, and the two non-polling readers (the Mesh tab) cannot be woken
	 * by a mount, a focus or an alt-tab - the R2-1/R3-3 reasoning, now on both
	 * reads. `stamp` is required because the answer must carry a request-start
	 * sequence in the canonical store's scale while this module stays free of
	 * that store's import graph (see the hook's own note).
	 */
	assert.match(
		store,
		/refetchInterval: enabled && poll \? MESH_POLL_MS : false,/,
		"the cadence is reachable only through a polling observer",
	);
	assert.match(
		store,
		/staleTime: poll \? 10_000 : Number\.POSITIVE_INFINITY/,
		"a non-polling reader cannot be woken by a mount or a focus either",
	);
	assert.match(store, /refetchOnWindowFocus: poll,/);
	assert.match(store, /retry: false,/);
	assert.match(
		store,
		/stamp: \(\) => number;[\s\S]{0,140}poll\?: boolean;/,
		"the query function stamps through the caller - the store is not imported here",
	);
	assert.match(
		store,
		/queryKey: meshKeys\.peers,/,
		"the catalogue read is its own query key, deliberately not folded into the session store",
	);
	const catalogue = source(
		"src/renderer/src/features/mesh/peers-catalogue.tsx",
	);
	assert.match(
		catalogue,
		/poll: true,/,
		"the ONE ambient observer owns the interval",
	);
	assert.match(
		catalogue,
		/useMeshSessions\(enabled && membership === "member"/,
		"and it is gated on known membership, not just the capability",
	);
	assert.match(
		source("src/renderer/src/features/mesh/mesh-page.tsx"),
		/poll: false,/,
		"the tab rides it rather than adding a second federated poll",
	);
	/*
	 * The assign-once rule, pinned where it is decided: the memo is keyed on the
	 * columns' identity rather than on the graph, because a new graph reference - which
	 * a deep-equal poll would still produce if the payload were rebuilt - would be a
	 * re-solved layout and a node that moved under the pointer.
	 */
	assert.match(
		store,
		/\}, \[key\]\);/,
		"the slot memo is keyed on the identity, not the graph",
	);
	assert.match(store, /pinned\.current = next;/);
});

test("the approvals surface: its own key, one badge read, two no-body decisions, one long budget", () => {
	const contract = source("src/shared/desktop-contract.ts");
	assert.match(contract, /z\.literal\("approvals\.list"\)/);
	assert.match(contract, /z\.literal\("approvals\.approve"\)/);
	assert.match(contract, /z\.literal\("approvals\.deny"\)/);
	assert.match(
		contract,
		/case "approvals\.list":\s*return \{ path: "\/v1\/desktop\/approvals", method: "GET" \};/,
	);
	assert.equal(
		contractRuntime.desktopEndpoint({
			op: "approvals.approve",
			approvalId: "ap_2v9k4m0q7r1s",
		}).path,
		"/v1/desktop/approvals/ap_2v9k4m0q7r1s/approve",
	);
	assert.equal(
		contractRuntime.desktopEndpoint({
			op: "approvals.deny",
			approvalId: "ap_2v9k4m0q7r1s",
		}).path,
		"/v1/desktop/approvals/ap_2v9k4m0q7r1s/deny",
	);
	/*
	 * THE ID IS CHECKED HERE, by name: it reaches a route path, so a path fragment or
	 * an empty string must be refused by the schema rather than by the daemon's
	 * generic 422 — and the decision routes take NO body (approving is the gesture).
	 */
	assert.equal(
		contractRuntime.desktopRequestSchema.safeParse({
			op: "approvals.approve",
			approvalId: "../config",
		}).success,
		false,
	);
	assert.equal(
		contractRuntime.desktopRequestSchema.safeParse({ op: "approvals.deny" })
			.success,
		false,
	);
	assert.equal(
		contractRuntime.desktopRequestSchema.safeParse({
			op: "approvals.list",
			approvalId: "ap_x",
		}).success,
		false,
		"the list is a bare read; a field it cannot mean is refused here",
	);
	assert.equal(
		contractRuntime.desktopRequestSchema.safeParse({
			op: "approvals.approve",
			approvalId: "ap_2v9k4m0q7r1s",
		}).success,
		true,
	);
	/*
	 * THE GESTURE'S BUDGET IS THE POINT: approve runs the presence-gated signing
	 * call, whose own bound is 180 s (`keyagent.SIGN_TIMEOUT_SECONDS`, mirrored in
	 * the contract), so the control budget would abandon a prompt the operator was
	 * still reading two minutes before the backend itself stops waiting.
	 */
	assert.equal(
		contractRuntime.desktopRequestDeadlineMs("approvals.approve"),
		195_000,
	);
	assert.equal(
		contractRuntime.desktopRequestDeadlineMs("approvals.deny"),
		20_000,
		"a deny never signs — it keeps the control budget",
	);
	assert.equal(
		contractRuntime.desktopRequestDeadlineMs("approvals.list"),
		20_000,
		"the badge read is a cold local scan",
	);
	const detail = contractRuntime.desktopRequestDeadlineDetail(
		"approvals.approve",
		195_000,
	);
	assert.match(
		detail.message,
		/may or may not have landed/,
		"the outcome is unknown, never 'nothing happened'",
	);
	assert.match(detail.message, /refuses a second/);
	assert.doesNotMatch(detail.message, /Nothing was read/);
	assert.match(
		contractRuntime.desktopRequestDeadlineDetail("approvals.list", 20_000)
			.message,
		/Nothing was read/,
		"a read that timed out promises what a read can: nothing was read",
	);
});

test("the Mesh rail badge rides an approvals read that dials nothing, and only where the row can show it", () => {
	const nav = source(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
	);
	assert.match(
		nav,
		/const meshApprovalsEnabled =\s*desktopFeatureState\(capabilities\.data, "approvals"\) === "enabled";/,
		"the tri-state gate, at the site that decides",
	);
	assert.match(
		nav,
		/useMeshApprovals\(\s*meshMembership === "member" && meshApprovalsEnabled,\s*\{ poll: true \},?\s*\)/,
		"the rail POLLS this one read (it dials no peer) and only when a Mesh row exists to carry the badge",
	);
	assert.match(
		nav,
		// Plus the open mesh pairing cards (features.mesh_pairing), which the tray's
		// header counts too - so the two surfaces still cannot disagree.
		/const meshWaiting =\s*waitingApprovalCount\(meshApprovals\.data \?\? \[\]\) \+ pairingCount;/,
		"the badge wears the WAITING count (operator round, 2026-10-03) - the same function the tray's header calls, so the two surfaces cannot disagree",
	);
	assert.match(nav, /attention: meshWaiting,/);
	assert.match(nav, /attentionTag: "nav-mesh-badge",/);
	assert.match(
		nav,
		/attentionName: \(count: number\) =>\s*t\("ui\.shell\.sidebar_navigation\.mesh_waiting",\s*\{\s*count,\s*countText: String\(count\),?\s*\}\),/,
	);
});

test("the Mesh page renders the tray above every state block, off its own read", () => {
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/desktopFeatureState\(capabilities\.data, "approvals"\) === "enabled"/,
	);
	assert.match(
		page,
		/useMeshApprovals\(enabled && approvalsEnabled, \{\s*poll: false,?\s*\}\)/,
		"the page rides the rail's poller through the shared cache entry",
	);
	assert.match(page, /<MeshApprovalsTray/);
	const trayAt = page.indexOf("<MeshApprovalsTray");
	assert.ok(trayAt > 0);
	for (const arm of [
		'{state.kind === "loading" && (',
		'{state.kind === "error" && (',
		'{state.kind === "empty" && (',
		'{state.kind === "ready" && graph && (',
	]) {
		const at = page.indexOf(arm);
		assert.ok(
			at > trayAt,
			`the tray renders above ${arm} - an approval stays visible in every state`,
		);
	}
});

test("a refused decision renders its sentence, and the tray splits waiting from records", () => {
	/*
	 * Agent review round 1, findings 1 and 3. The page must read the mutation's
	 * own error (a refusal rendered nowhere is a dead click), and the tray must
	 * gate every card while one decision is in flight, as the browser tray it
	 * models does - a per-row gate lets a second decision race the cue.
	 */
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/const decisionRefusal = decideApproval\.isError/,
		"the decision's own error is read - the refusal must have a render path",
	);
	assert.match(page, /approvalRefusal\(decideApproval\.error\)/);
	assert.match(
		page,
		/refusal=\{approvals\.decisionRefusal\}/,
		"and the tray receives it through the approvals bundle",
	);
	const tray = source("src/renderer/src/features/mesh/mesh-approvals-tray.tsx");
	assert.match(
		tray,
		/const busy = pending !== null;/,
		"the gate is computed once, for the whole tray",
	);
	assert.match(
		tray,
		/disabled=\{busy\}/,
		"every decision control rides the surface-wide gate",
	);
	assert.match(
		tray,
		/*
		 * The pattern stops at the element, not at a parenthesised group: the
		 * formatter (biome) rewrites `cond && (\n <X />\n)` to `cond && <X />`,
		 * so pinning the parens asserted a shape the codebase never ships and
		 * left Desktop Tests red on the head the round-1 fix produced. The
		 * INTENT is unchanged - the refusal renders while unattached.
		 */
		/refusal && !refusalAttached &&/,
		"a refusal whose record left the live set still renders under the list",
	);
	assert.match(
		tray,
		/data-tour-tag="mesh-approval-consequence"/,
		"a state's gloss is its own labelled row inside the details, not a clause of the provenance line (design round 1, D2)",
	);
	assert.doesNotMatch(
		tray,
		/\{requester && hint && <span> · <\/span>\}/,
		"provenance and consequence no longer share one line and one register",
	);
	/*
	 * THE WAITING/RECORDS SPLIT IS THE SURFACE'S (operator round, 2026-10-03).
	 * These pins hold the expressions that carry it: the live panel filters to
	 * the waiting set, the records list is its complement, and the header count
	 * is that same waiting set - the number the rail badge wears.
	 */
	assert.match(
		tray,
		/isWaitingApproval\(row\.state\) \|\| isAttentionApproval\(row\)/,
		"the live panel draws the waiting set, and only it",
	);
	assert.match(
		tray,
		/!isWaitingApproval\(row\.state\) && !isAttentionApproval\(row\)/,
		"everything else is a record - decided, running, stopped and terminal alike",
	);
	assert.match(
		tray,
		// `+ pairingCount`: open mesh pairing cards wait on the operator too, and the
		// rail badge adds the same number (features.mesh_pairing).
		/t\("ui\.mesh\.mesh_approvals_tray\.waiting_count",\s*\{\s*count: waitingCount \+ pairingCount,?\s*\}\)/,
		"the header counts the waiting set - the same number the rail badge wears",
	);
	/*
	 * THE SETTLED SECTION IS THE READER'S, AND ONLY THE READER'S (operator ask,
	 * 2026-10-13). It used to open ITSELF while a `failed` record was inside —
	 * the store's `failed` is "the state a person should not miss", and a
	 * collapsed section is exactly how it goes missed. The operator's literal
	 * complaint was the reverse: a settled record must not greet the reader
	 * EXPANDED. So the section starts closed in every state, nothing opens it but
	 * the press, and the failure is signalled inside the collapsed summary.
	 *
	 * THE OLD PINS ARE REPLACED RATHER THAN DROPPED, and the negative half is the
	 * important one: `recordsChoice`/`recordsOpen` were the controlled pair whose
	 * default followed the data, so asserting their ABSENCE is what stops the
	 * auto-open from returning through the one expression that carried it.
	 */
	assert.doesNotMatch(
		tray,
		/recordsChoice/,
		"no data-driven default survives beside the reader's own open state",
	);
	assert.doesNotMatch(
		tray,
		/recordsOpen\s*\?\?|\?\? records\.some/,
		"the open state follows the reader's press and nothing else — the auto-open expression is gone",
	);
	assert.match(
		tray,
		/const \[recordsOpen, setRecordsOpen\] = useState\(false\);/,
		"the section starts closed in every state, failed record or not",
	);
	assert.match(
		tray,
		/onOpenChange=\{setRecordsOpen\}/,
		"still controlled, because `refusalAttached` reads the open state the primitive would otherwise own",
	);
	assert.match(
		tray,
		/const recordsSignalled = records\.some\(\(row\) => row\.state === "failed"\);/,
		"a failed record inside is SIGNALLED rather than auto-expanded",
	);
	assert.match(
		tray,
		/className="size-1\.5 rounded-full bg-danger"/,
		"the signal is the app's one 'needs the reader' fill, in the summary the reader can see while the section is shut",
	);
	/*
	 * THE SIGNAL IS WORDS AS WELL AS A DOT (design round 1, D2): the header's own
	 * signal is words (`2 waiting`), so a colour-only dot left a sighted reader
	 * without a name for it. The count is asserted, not just the `text-danger`
	 * class, because the WORDS are what a screen reader reads — the `sr-only`
	 * sentence this replaced is gone, and a bare dot without the text would have
	 * lost the accessible name it carried.
	 */
	assert.match(
		tray,
		/const failedCount = records\.filter\(\(row\) => row\.state === "failed"\)\.length;/,
		"the failed count is derived from the same set the rows are",
	);
	assert.match(
		tray,
		/<span className="text-danger">\s*\{t\("ui\.mesh\.mesh_approvals_tray\.failed_count",\s*\{\s*count: failedCount,?\s*\}\)\}/,
		"and it is stated in words beside the dot, in the row state's own ink",
	);
	/*
	 * THE SECTION SEPARATES ITSELF WHEN A PROMPT SITS ABOVE IT (design round 1,
	 * D1): the waiting list's `divide-y` stops at its last card, so without the
	 * rule the toggle shares the card's rhythm and reads as one more of its rows.
	 * The pin names the CONDITION, because a section that always drew the hairline
	 * would add one to the settled-only panel, which has no card above it.
	 */
	assert.match(
		tray,
		/className=\{cn\(\s*waiting\.length > 0 && "border-hairline border-t pt-3",?\s*\)\}/,
		"the settled section draws its hairline only when a waiting card is above it",
	);
	assert.match(
		tray,
		/t\("ui\.mesh\.mesh_approvals_tray\.settled_approvals"\)/,
		"the section is named for what it holds — 'Records' nested in the prompts' panel was the operator's complaint",
	);
	assert.match(
		tray,
		/<span className="text-ink-dim">\(\{records\.length\}\)<\/span>/,
		"the toggle still carries the count",
	);
	assert.match(
		tray,
		/data-tour-tag="mesh-approvals-records"/,
		"the records list is one labelled region, inside the disclosure",
	);
	/*
	 * A RECORD'S STATE IS TEXT, NOT A CHIP (operator ask, 2026-10-13): the tray was
	 * a bordered card whose every row led with a `Badge`, and six chips down a
	 * settled section read as six calls to action. The register is asserted, not
	 * just the absence of the import, because `stateInk` is what the shipped row
	 * actually paints — the same "only what needs the reader is coloured" rule
	 * `integration-row.tsx`'s status column states.
	 */
	assert.match(
		tray,
		/isAttentionApproval\(row\) \? "text-warning" : stateInk\(row\.state\)/,
	);
	assert.match(tray, /function stateInk\(state: string\): string \{/);
	assert.match(tray, /if \(state === "failed"\) return "text-danger";/);
	assert.doesNotMatch(
		tray,
		/chipVariant|<Badge/,
		"no chip wall, no badge primitive — the state line is plain text in a status ink",
	);
	/*
	 * AND THE PANEL IS NOT A BOX (operator ask, 2026-10-13). The tray was
	 * `rounded-lg border border-hairline bg-surface p-3`, matched to the mesh tab's
	 * own empty-state panel; that panel keeps its border (it stands in for the
	 * canvas region), while a list follows the app's borderless list sections —
	 * `project-todos.tsx`/`project-updates.tsx`, "borderless entries, the chat
	 * page's chrome: hairlines, no box".
	 */
	assert.doesNotMatch(
		tray,
		/rounded-lg border border-hairline bg-surface p-3/,
		"the tray is not a second bordered panel beside the canvas's",
	);
	assert.match(
		tray,
		/data-tour-tag="mesh-approvals-tray"\n\t\t\tclassName="flex flex-col gap-3"/,
		"the tray keeps the page's own gutter and draws no panel",
	);
	/*
	 * WHAT A CARD SAYS, IN ORDER: the plain-language summary, then the controls,
	 * then the details. Pinned as index order because the order IS the
	 * requirement (operator: "a one-line plain-language summary ... before any
	 * detail"; "detail behind a disclosure").
	 */
	const summaryAt = tray.indexOf('data-tour-tag="mesh-approval-summary"');
	const approveAt = tray.indexOf('data-tour-tag="mesh-approval-approve"');
	const detailsAt = tray.indexOf('data-tour-tag="mesh-approval-consequences"');
	assert.ok(summaryAt > 0 && approveAt > 0 && detailsAt > 0);
	assert.ok(
		summaryAt < approveAt && approveAt < detailsAt,
		"summary before controls before details",
	);
	assert.match(
		tray,
		/const head = approvalHead\(row\);/,
		"the record's own title comes from the one builder approvalSummary heads with",
	);
	assert.match(
		tray,
		/\{waiting \? summary : head\}/,
		"the card's first line: the full sentence while it waits, the title alone once settled (UX round 1, U2)",
	);
	assert.match(
		tray,
		/\{!permanentOutcome &&\s*\(waiting \|\| isAttentionApproval\(row\)\) &&\s*remaining && \(/,
		"the countdown prints only while the decision is still the reader's (design round 1, D3 / UX round 1, U3)",
	);
	assert.match(
		tray,
		/data-tour-tag="mesh-approval-stopped-note"/,
		"a stopped runner states on the card what happened and what can be done (UX round 1, U1)",
	);
	assert.match(
		tray,
		/data-tour-tag="mesh-approval-refusal"/,
		"the refusal carries its own tag, which is what the StoppedRefused story's latch and the refused frame's claims key on",
	);
	assert.match(
		tray,
		/approvalScopeEntries\(row, networkNames\)/,
		"the consequences come from the one list, in the CLI's order",
	);
	assert.doesNotMatch(
		tray,
		/approvalScopeTone|approvalScopeLabels|approvalScopeGlosses/,
		"no chips, no tone registers, no gloss list - the summary and consequences replaced them",
	);
	assert.doesNotMatch(
		tray,
		/data-tour-tag="mesh-approvals-resolved"/,
		"the resolved-memory lines are gone: the record itself is in the section now",
	);
	/*
	 * A RECORD'S ONE REMAINING WRITE WEARS ITS CONSEQUENCE: "Deny" only while the
	 * record still waits; "Stop"/"Abandon" once the decision is made - the
	 * contradiction the operator reported was exactly `Approved` beside `Deny`.
	 */
	assert.match(tray, /const waiting = isWaitingApproval\(row\.state\);/);
	assert.match(
		tray,
		/\{waiting\s*\? t\("ui\.mesh\.mesh_approvals_tray\.deny"\)\s*: row\.kind === "credential"\s*\? t\("ui\.mesh\.approval\.cancel_sharing"\)\s*: recordActionLabel\(row\.state\)\}/,
	);
	assert.match(
		tray,
		/return state === "failed"\s*\? t\("ui\.mesh\.mesh_approvals_tray\.abandon"\)\s*: t\("ui\.mesh\.mesh_approvals_tray\.stop"\);/,
	);
	/*
	 * AND THE PAGE ACTUALLY PASSES IT (agent review round 4, R4-4): the tray pin
	 * above proves the clause CAN name the network, while dropping the prop at the
	 * call site silently reverted it to the id with every test still green.
	 */
	assert.match(
		page,
		/networkNames=\{/,
		"the page hands the tray the names it already holds, or the clause silently falls back to the id",
	);
});

test("the page keeps the last good read painted and never zeroes a fact", () => {
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/const staleError =\s*state\.kind === "ready"/,
		"a failed poll over drawn data is a sentence, not a wipe",
	);
	assert.match(
		page,
		/meshReadState\(reads\)/,
		"the four states are decided by the pure machine the unit tests cover",
	);
	const store = source("src/renderer/src/features/mesh/mesh-store.ts");
	assert.match(
		store,
		/return topology\.networks\.length === 0 \? \{ kind: "empty" \} : \{ kind: "ready" \};/,
	);
});

/* --------------------------------------------- the facts the frames taught */

test("one quantity, one number: a network's LIVE members are the device nodes", () => {
	/*
	 * Caught by LOOKING at the first capture of this set, which is why it is a test
	 * now: the network node read "3 devices" beside a summary line reading "4 devices"
	 * on one screen, because the node counted one set of memberships and the summary
	 * counted another. The lane must count the device nodes drawn under it.
	 *
	 * AND A REVOKED MEMBERSHIP IS NOT ONE OF THOSE NODES (the revoked-tombstone
	 * change): the tab drew a tombstone as a peer that had not answered, which is a
	 * claim the wire never made. `memberCount` is the live set, `revokedCount` carries
	 * the tombstones, and `graph.revoked` names each one - so the audit fact survives
	 * while the false impression does not.
	 */
	const graph = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [
				network(NET_ONE, [
					member(DEVICE_A),
					member(DEVICE_B),
					member(DEVICE_C, {
						active: false,
						name: "cloud-node-1",
					}),
				]),
			],
		}),
		peers: peerList({ self_device_id: DEVICE_A, peers: [] }),
	});
	assert.equal(
		graph.networks[0].memberCount,
		2,
		"live members: the nodes drawn",
	);
	assert.equal(graph.networks[0].revokedCount, 1);
	assert.equal(
		graph.devices.length,
		graph.networks[0].memberCount,
		"the node count and the live member count are the same quantity said twice",
	);
	assert.deepEqual(
		graph.revoked.map((member) => [
			member.deviceId,
			member.label,
			member.networkId,
		]),
		[[DEVICE_C, "cloud-node-1", NET_ONE]],
		"the tombstone is an audit row that still names the burned id and its network",
	);
});

test("a revoked membership is an audit row, not a device that failed to answer", () => {
	const graph = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [
				network(NET_ONE, [
					member(DEVICE_A),
					member(DEVICE_C, { active: false, name: "cloud-node-1" }),
				]),
			],
		}),
		peers: peerList({
			self_device_id: DEVICE_A,
			peers: [
				peer(DEVICE_C, {
					name: "cloud-node-1",
					reachable: false,
					unreachable_reason: "no route to it",
					session_count: 0,
				}),
			],
		}),
	});
	assert.equal(
		graph.devices.some((device) => device.id === DEVICE_C),
		false,
		"a tombstone must not be drawn as a device: the id is burned and nothing dials it",
	);
	assert.equal(
		graph.edges.some((edge) => edge.deviceId === DEVICE_C),
		false,
		"and no edge may join it to a network it left",
	);
	/*
	 * THE PEER ROW IS NOT 'UNMATCHED' EITHER. The relay's peer read still names a
	 * tombstone; before this change that row matched the node. Filing it under
	 * `unmatchedPeers` now would claim this device's records lack a device whose
	 * revoked membership is exactly the record of it.
	 */
	assert.equal(
		graph.unmatchedPeers.some((row) => row.device_id === DEVICE_C),
		false,
		"the tombstone's peer row is answered by the revoked membership, not unmatched",
	);
	assert.equal(graph.revoked[0].label, "cloud-node-1");
	assert.equal(graph.revoked[0].role, "drive");

	/*
	 * AND A DEVICE WITH ONE LIVE MEMBERSHIP ELSEWHERE IS A NODE: the membership is per
	 * network, so the node exists for the live one and the revoked one is still filed
	 * as an audit row rather than silently dropped.
	 */
	const mixed = meshGraph({
		topology: networkTopology({
			self_device_id: DEVICE_A,
			networks: [
				network(NET_ONE, [
					member(DEVICE_A),
					member(DEVICE_C, { active: false }),
				]),
				network(NET_TWO, [member(DEVICE_A), member(DEVICE_C)]),
			],
		}),
		peers: peerList({ self_device_id: DEVICE_A, peers: [] }),
	});
	const alive = mixed.devices.find((device) => device.id === DEVICE_C);
	assert.ok(alive, "a live membership keeps the device a node");
	assert.deepEqual(
		alive.memberships.map((membership) => membership.networkId),
		[NET_TWO],
		"the node's memberships are the live ones; a revoked network is not a link",
	);
	assert.deepEqual(
		mixed.revoked.map((member) => [member.deviceId, member.networkId]),
		[[DEVICE_C, NET_ONE]],
		"and the revoked membership is still on the record",
	);
	assert.equal(
		mixed.edges.filter((edge) => edge.deviceId === DEVICE_C).length,
		1,
		"one edge for the one live membership",
	);
});

/* ---------------------------------------------------- the review-round fixes */

test("the fit never enlarges the world past its designed size (D2)", async () => {
	const built = await build({
		stdin: {
			contents:
				'export * from "./src/renderer/src/features/mesh/mesh-positions";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
	);
	const bounds = { x: 0, y: 0, width: 400, height: 200 };
	/* A viewport with room to spare: the fit centres and does NOT scale up. */
	const roomy = mod.fitTransform(bounds, { width: 2000, height: 1200 });
	assert.equal(
		roomy.k,
		1,
		"1.79x is what put a 13px label at 23px in the frames",
	);
	assert.ok(
		roomy.tx > 0 && roomy.ty > 0,
		"and the graph is centred in the room it does not use",
	);
	/* A viewport that is too small still shrinks to fit - unchanged. */
	const tight = mod.fitTransform(bounds, { width: 320, height: 160 });
	assert.ok(tight.k < 1, "the shrink side of the fit is untouched");
	/* And the user's own zoom is not capped by the fit's ceiling. */
	assert.ok(
		mod.MAX_SCALE > mod.MAX_FIT_SCALE,
		"zooming in is still a gesture the reader can make",
	);
});

test("this device is a ring, and the stripe carries REACH (D6, mesh redesign D2)", () => {
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	assert.match(
		node,
		/const STATE_RING: Record<DeviceState, string \| null> = \{\s*self: "ring-2 ring-accent",/,
		"identity is its own channel: a ring no status state can spend",
	);
	assert.match(
		node,
		/const REACH_STRIPE: Record<DeviceReach, string> = \{\s*self: "border-l-hairline",/,
		"and the self stripe is the neutral one a resting node wears, so a green bar cannot read as healthy in a misconfigured graph",
	);
	assert.match(
		node,
		/function nodeStripe\(device: MeshDevice\): string \{\s*return device\.suspect \? "border-l-danger" : REACH_STRIPE\[deviceReach\(device\)\];/,
		"the stripe is keyed on REACH with the suspect overlay on top: a device nobody dialled wears the neutral stripe its words describe, not the amber of a device that stayed silent",
	);
	assert.doesNotMatch(
		node,
		/self: "border-l-accent"/,
		"the accent stripe is gone, not merely joined by a ring",
	);
});

test("the stripe and the refusal read the SAME reachability, from the same copy (U9)", () => {
	/*
	 * TWO PREDICATES, ONE FACT (UX review round 2, U9): `sessionStripeKey` asked the session
	 * ROW's `reachable` - the catalogue's copy - while `resolveDrop` refuses on the OWNER
	 * DEVICE's `reachable`, the graph's copy. Where a row says `reachable: true` for a device
	 * that stopped answering, the chip wore the resting hairline and then refused the drop the
	 * reader had already committed to, which is the one thing a prospective channel must not do.
	 * The predicate now takes the device's own fact, and this executes it - including the row
	 * whose stale copy disagrees, which is the case that was wrong.
	 */
	const staleRow = session({ reachable: false, live_state: "idle" });
	assert.equal(
		sessionStripeKey(staleRow, true),
		"resting",
		"the row's own copy does not drive the stripe; the device's answer does",
	);
	assert.equal(
		sessionStripeKey(session({ live_state: "idle" }), false),
		"attention",
		"an owner that is not answering gets the stripe the drag will act on",
	);
	assert.equal(
		sessionStripeKey(session({ live_state: "busy" }), true),
		"attention",
		"and a turn in flight keeps its own state",
	);
	assert.equal(
		sessionStripeKey(session({ live_state: "idle" }), true),
		"resting",
	);
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	assert.match(
		node,
		/CHIP_STRIPE\[sessionStripeKey\(session, ownerReachable\)\]/,
		"the chip hands it the device's own fact rather than the row's",
	);
	assert.match(node, /ownerReachable=\{device\.reachable\}/);
});
/* --------------------------------------------------------------- slice 2: drops */

/**
 * The fixtures the drop matrix runs on, built through the REAL graph constructor.
 *
 * Hand-built device objects would test `resolveDrop` against a shape only this file
 * believes in; `meshGraph` is what the canvas hands it, so the two cannot drift.
 */
function dropFixture() {
	const topology = networkTopology({
		self_device_id: SELF,
		networks: [
			{
				network_id: NET_HOME,
				name: "damian-mesh",
				epoch: 4,
				trust: "active",
				members: [
					{
						device_id: SELF,
						name: "damians-MacBook-Pro",
						role: "admin",
						capabilities: ["sessions", "transfer"],
						active: true,
						suspect: false,
						endpoints: [],
						last_seen_at: null,
						reachable: true,
						reason: "",
					},
					{
						device_id: PEER,
						name: "devon-laptop",
						role: "drive",
						capabilities: ["sessions", "transfer"],
						active: true,
						suspect: false,
						endpoints: [],
						last_seen_at: null,
						reachable: true,
						reason: "",
					},
					{
						device_id: BURNED,
						name: "old-thinkpad",
						role: "drive",
						capabilities: ["sessions"],
						active: false,
						suspect: false,
						endpoints: [],
						last_seen_at: null,
						reachable: true,
						reason: "",
					},
					{
						device_id: SUSPECT,
						name: "duplicate-key",
						role: "drive",
						capabilities: ["sessions"],
						active: true,
						suspect: true,
						endpoints: [],
						last_seen_at: null,
						reachable: true,
						reason: "",
					},
					{
						device_id: THIRD,
						name: "studio-imac",
						role: "drive",
						capabilities: ["sessions", "transfer"],
						active: true,
						suspect: false,
						endpoints: [],
						last_seen_at: null,
						reachable: true,
						reason: "",
					},
				],
			},
		],
	});
	const peers = peerList({
		self_device_id: SELF,
		peers: [
			{
				device_id: PEER,
				name: "devon-laptop",
				reachable: true,
				unreachable_reason: "",
				last_seen_at: null,
				session_count: 2,
				rtt_ms: null,
			},
		],
	});
	const graph = meshGraph({ topology, peers });
	return {
		graph,
		context: {
			selfDeviceId: graph.selfDeviceId,
			devices: new Map(graph.devices.map((device) => [device.id, device])),
			networks: new Map(graph.networks.map((network) => [network.id, network])),
		},
	};
}

const SELF = `d_${"a".repeat(32)}`;
const PEER = `d_${"b".repeat(32)}`;
const BURNED = `d_${"c".repeat(32)}`;
const SUSPECT = `d_${"d".repeat(32)}`;
const THIRD = `d_${"e".repeat(32)}`;
const NET_HOME = `n_${"1".repeat(24)}`;

const session = (fields = {}) => ({
	id: "0123456789ab",
	name: "Sweep 001",
	mtime: 1,
	locality: "local",
	owner_device: "",
	owner_device_name: "",
	reachable: true,
	unreachable_reason: "",
	live_state: "idle",
	archived: false,
	...fields,
});

const SELF_LABEL = "damians-MacBook-Pro";

const drag = (row, ownerDeviceId, ownerLabel) => ({
	session: row,
	ownerDeviceId,
	ownerLabel,
});

test("the drop matrix: only a valid target accepts, and the verb names the operation", () => {
	const { context } = dropFixture();
	const local = session();
	const remote = session({
		id: "0123456789cd",
		locality: "remote",
		owner_device: PEER,
		owner_device_name: "devon-laptop",
	});
	// The PAYLOAD is what `resolveDrop` takes, not the bare row: a drag knows which
	// device holds the session and what that device is called, and the verdict's
	// sentences are written from those facts.
	const offloadDrag = drag(local, SELF, SELF_LABEL);
	const recallDrag = drag(remote, PEER, "devon-laptop");

	// An offload: this device asks the peer to pull.
	const offload = resolveDrop(
		offloadDrag,
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(offload.kind, "plan");
	assert.equal(offload.plan.to, PEER);
	assert.equal(offload.plan.keep, false);
	assert.equal(offload.plan.verb, 'Move to "devon-laptop" d_bbbbbbbb…');
	assert.equal(offload.alternatives.length, 1);
	assert.equal(
		offload.alternatives[0].keep,
		true,
		"the reversible half is offered",
	);
	assert.equal(offload.alternatives[0].lost, null, "a copy loses nothing");
	assert.equal(
		offload.plan.lost,
		'The copy on this device is deleted once "devon-laptop" d_bbbbbbbb… has it.',
	);

	// A recall: the opposite protocol, through the same route.
	const recall = resolveDrop(
		recallDrag,
		{ kind: "device", deviceId: SELF },
		context,
	);
	assert.equal(recall.kind, "plan");
	assert.equal(recall.plan.to, "local");
	assert.match(recall.plan.verb, /Recall to this device/);
	assert.match(recall.plan.lost, /deleted once this device has it/);

	// A drop where the session already is: nothing happened, and nothing is said.
	assert.equal(
		resolveDrop(offloadDrag, { kind: "device", deviceId: SELF }, context).kind,
		"none",
	);

	// A third device: this desktop is neither end, and the route would refuse it.
	const third = resolveDrop(
		recallDrag,
		{ kind: "device", deviceId: THIRD },
		context,
	);
	assert.equal(third.kind, "refused");
	assert.equal(third.code, "third_device");

	// A lane holds devices, not conversations.
	const lane = resolveDrop(
		offloadDrag,
		{ kind: "network", networkId: NET_HOME },
		context,
	);
	assert.equal(lane.kind, "refused");
	assert.equal(lane.code, "not_a_device");
	assert.match(lane.sentence, /lives on a device/);

	// Ground is not a target either.
	assert.equal(
		resolveDrop(offloadDrag, { kind: "ground" }, context).kind,
		"none",
		"a drop on empty ground is a change of mind, not an error to report",
	);
});

function duplicateDropContext(suspect = false) {
	const graph = meshGraph({
		topology: networkTopology({
			self_device_id: SELF,
			networks: [
				{
					network_id: NET_HOME,
					name: "identity-test-mesh",
					epoch: 1,
					trust: "active",
					members: [
						member(SELF, { name: "studio-mac" }),
						...[PEER, THIRD].map((id) =>
							member(id, {
								name: "shared-node",
								suspect,
								capabilities: ["sessions", "transfer"],
							}),
						),
					],
				},
			],
		}),
		peers: peerList({
			self_device_id: SELF,
			peers: [PEER, THIRD].map((device_id) => ({
				device_id,
				name: "shared-node",
				reachable: true,
				session_count: 1,
			})),
		}),
	});
	return {
		selfDeviceId: graph.selfDeviceId,
		devices: new Map(graph.devices.map((device) => [device.id, device])),
		networks: new Map(graph.networks.map((network) => [network.id, network])),
	};
}

test("duplicate recall sources have distinct destructive loss sentences", () => {
	const context = duplicateDropContext();
	const losses = [PEER, THIRD].map((ownerId) => {
		const remote = session({
			locality: "remote",
			owner_device: ownerId,
			owner_device_name: "shared-node",
		});
		const verdict = resolveDrop(
			// Deliberately supply the old raw label: the resolver must not trust it.
			drag(remote, ownerId, "shared-node"),
			{ kind: "device", deviceId: SELF },
			context,
		);
		assert.equal(verdict.kind, "plan");
		return verdict.plan.lost;
	});
	assert.deepEqual(losses, [
		'The copy on "shared-node" d_bbbbbbbb… is deleted once this device has it.',
		'The copy on "shared-node" d_eeeeeeee… is deleted once this device has it.',
	]);
	assert.notEqual(losses[0], losses[1]);

	for (const file of ["mesh-page.tsx", "mesh-card.tsx", "mesh-canvas.tsx"]) {
		assert.ok(
			!source(`src/renderer/src/features/mesh/${file}`).includes(
				"owner?.label",
			),
			`${file} must not reintroduce the raw owner-label bypass`,
		);
	}
});

test("each move option's caption names the copy its own direction deletes (UX U1)", () => {
	// UX review round 1, U1: the recall dialog's body named the OWNER's copy as
	// deleted while the preselected option said "the copy here is deleted" - here
	// being the device that gains it. Each caption is pinned from a real resolver
	// verdict, so a direction-blind caption cannot pass on either arm.
	const context = duplicateDropContext();
	const recall = resolveDrop(
		drag(
			session({
				locality: "remote",
				owner_device: PEER,
				owner_device_name: "shared-node",
			}),
			PEER,
			"shared-node",
		),
		{ kind: "device", deviceId: SELF },
		context,
	);
	const outbound = resolveDrop(
		drag(session(), SELF, "studio-mac"),
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(recall.kind, "plan");
	assert.equal(outbound.kind, "plan");
	assert.equal(recall.plan.to, "local");
	assert.notEqual(outbound.plan.to, "local");

	const captions = (verdict) =>
		[verdict.plan, ...verdict.alternatives].map((option) => [
			option.keep ? "copy" : "move",
			moveOptionCaption(option),
		]);
	assert.deepEqual(captions(recall), [
		["move", "the copy there is deleted once it arrives here"],
		["copy", "the original stays where it is"],
	]);
	assert.deepEqual(captions(outbound), [
		["move", "the copy here is deleted once it arrives"],
		["copy", "the original stays where it is"],
	]);
	// The recall caption and the body it sits under name the same, remote copy.
	assert.match(
		recall.plan.lost,
		/^The copy on "shared-node" d_bbbbbbbb… is deleted/,
	);

	// The dialog paints the helper, not a second, direction-blind branch.
	const actions = source("src/renderer/src/features/mesh/mesh-actions.tsx");
	assert.match(actions, /\{moveOptionCaption\(option\)\}/);
	assert.ok(
		!actions.includes("ui.mesh.mesh_actions.the_copy_here_is_deleted_once_it"),
		"mesh-actions.tsx must not pick a deletion caption without the plan's direction",
	);
});

test("absent recall owners are named by their full id, not the caller's text", () => {
	// Agent review round 3 F1 / QA round 3 Q-1: an owner the graph does not hold
	// has no graph to prove a short prefix unique, so its full id is what tells two
	// same-named owners apart in the destructive confirmation.
	const context = duplicateDropContext();
	const ABSENT_ONE = `d_${"1".repeat(32)}`;
	const ABSENT_TWO = `d_${"2".repeat(32)}`;
	const lossFor = (ownerId, ownerName, suppliedLabel) => {
		const verdict = resolveDrop(
			drag(
				session({
					locality: "remote",
					owner_device: ownerId,
					owner_device_name: ownerName,
				}),
				ownerId,
				suppliedLabel,
			),
			{ kind: "device", deviceId: SELF },
			context,
		);
		assert.equal(verdict.kind, "plan");
		return verdict.plan.lost;
	};

	assert.equal(context.devices.has(ABSENT_ONE), false);
	assert.equal(context.devices.has(ABSENT_TWO), false);
	const absent = [ABSENT_ONE, ABSENT_TWO].map((ownerId) =>
		lossFor(ownerId, "shared-node", "shared-node"),
	);
	assert.deepEqual(absent, [
		`The copy on "shared-node" ${ABSENT_ONE} is deleted once this device has it.`,
		`The copy on "shared-node" ${ABSENT_TWO} is deleted once this device has it.`,
	]);
	assert.notEqual(absent[0], absent[1]);

	// An empty wire name reads as absence, never as a quoted empty name.
	assert.equal(
		lossFor(ABSENT_ONE, "", ""),
		`The copy on (unnamed device) ${ABSENT_ONE} is deleted once this device has it.`,
	);

	// Caller text that merely LOOKS formatted is not identity: a spoofed label
	// naming another device's id cannot replace the owner's own id.
	assert.equal(
		lossFor(ABSENT_ONE, "shared-node", `"shared-node" ${ABSENT_TWO}`),
		absent[0],
	);

	// Known-owner control: a graph-resident owner keeps the graph-unique compact
	// id, so the absent branch's full id is not leaking into the ordinary case.
	assert.equal(
		lossFor(PEER, "shared-node", `"shared-node" ${ABSENT_TWO}`),
		'The copy on "shared-node" d_bbbbbbbb… is deleted once this device has it.',
	);
});

test("duplicate suspect targets have distinct refusal identities", () => {
	const context = duplicateDropContext(true);
	const sentences = [PEER, THIRD].map((deviceId) => {
		const verdict = resolveDrop(
			drag(session(), SELF, SELF_LABEL),
			{ kind: "device", deviceId },
			context,
		);
		assert.equal(verdict.kind, "refused");
		assert.equal(verdict.code, "suspect_device");
		return verdict.sentence;
	});
	assert.match(sentences[0], /"shared-node" d_bbbbbbbb…/);
	assert.match(sentences[1], /"shared-node" d_eeeeeeee…/);
	assert.notEqual(sentences[0], sentences[1]);
	assert.ok(
		!source("src/renderer/src/features/mesh/mesh-node.tsx").includes(
			"ownerLabel={device.label}",
		),
	);
	assert.ok(
		!source("src/renderer/src/features/mesh/mesh-card.tsx").includes(
			"chipFact(session, device.label",
		),
	);
});

test("a suspect identity refuses the drop before the route is asked, and a burned id is not a device", () => {
	const { context } = dropFixture();
	const payload = drag(session(), SELF, SELF_LABEL);
	const suspect = resolveDrop(
		payload,
		{ kind: "device", deviceId: SUSPECT },
		context,
	);
	assert.equal(
		suspect.code,
		"suspect_device",
		"a duplicated key is a security fact",
	);
	/*
	 * `revoked_membership` WAS THE SECOND CLIENT-LOCAL REFUSAL and is gone with the
	 * tombstone nodes: a revoked id is no longer a target the canvas draws, so a
	 * drop on one cannot happen. If a stale id reaches this model it resolves as
	 * `unknown_device` - the same answer as any identity no membership admits - and
	 * that is the truthful one, not a refusal about a membership the reader cannot
	 * see.
	 */
	const burned = resolveDrop(
		payload,
		{ kind: "device", deviceId: BURNED },
		context,
	);
	assert.equal(burned.code, "unknown_device");
	/*
	 * `suspect_device` is NOT spelled as a move code: `MOVE_REFUSAL_CODES` has no
	 * such entry, so a reader can tell which side decided - the route saying no, or
	 * this app refusing to ask.
	 *
	 * The client-local code is the APP's, and the file says so where it names it: the
	 * alternative - a mirrored copy of the backend's `MOVE_REFUSAL_CODES` - is a list
	 * that drifts silently, and the route is the only thing that owns it.
	 */
	const drop = source("src/renderer/src/features/mesh/mesh-drop.ts");
	assert.match(drop, /this client's/);
	assert.match(drop, /not_a_device/);
});

test("a busy session refuses rather than being interrupted, and offers the wait", () => {
	const { context } = dropFixture();
	const busy = session({ live_state: "busy" });
	const verdict = resolveDrop(
		drag(busy, SELF, SELF_LABEL),
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(verdict.kind, "refused");
	assert.equal(verdict.code, "busy");
	assert.equal(verdict.remedy.kind, "wait");
	assert.equal(
		verdict.remedy.waitS,
		300,
		"the route's own ceiling on waiting inside the request",
	);
	/*
	 * AND THE REFUSAL CARRIES THE MOVE IT REFUSED (agent review round 1, F2). Without it
	 * the notice's "Wait for the turn to finish" had nothing to re-issue: the page read the
	 * plan off a `pendingMove` that this path never set, so the button was drawn and inert
	 * on every path that can produce a `busy` refusal.
	 */
	assert.ok(verdict.plan, "the refusal names the move the remedy re-issues");
	assert.equal(verdict.plan.to, PEER);
	assert.equal(verdict.plan.keep, false);
	assert.match(verdict.plan.verb, /^Move to /);
	assert.match(hoverSentence(verdict), /^Drop will be refused: /);
});

test("the busy remedy is EXECUTED, not merely drawn (agent review round 2, F2)", () => {
	/*
	 * ROUND 1 FIXED THE INERT BUTTON AND ROUND 2 MEASURED THAT NOTHING PRESSED IT. The read
	 * path that makes it work - `moveReport.plan` reaching `run(plan, WAIT_FOR_IDLE_S)` - had
	 * no pin of any kind, and `MoveRefusedBusy`'s own play stops at `findByText` because
	 * pressing the button replaces the notice that row's claim is about. Three things hold it
	 * now: the guard, the notice's own decision to draw the button, and a story whose play
	 * clicks it and asserts the request that went out.
	 */
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/if \(moveReport\?\.kind !== "refused" \|\| !moveReport\.plan\) return;/,
		"the handler refuses to re-issue a move it does not have",
	);
	assert.match(page, /run\(moveReport\.plan, WAIT_FOR_IDLE_S\)/);
	assert.match(
		page,
		/canWait=\{\s*moveReport\.kind === "refused" &&\s*moveReport\.plan !== null\s*\}/,
		"and the same fact is handed to the notice, so the button is drawn only when pressing it acts",
	);
	const actions = source("src/renderer/src/features/mesh/mesh-actions.tsx");
	assert.match(
		actions,
		/refusal\?\.code === "busy" && canWait &&/,
		"the notice owns the decision rather than the code being enough on its own",
	);
	/*
	 * AND THE CLICK IS DRIVEN SOMEWHERE THAT RUNS. The story's play wraps the same bridge the
	 * page uses, presses the button and throws unless exactly one transfer went out carrying
	 * `waitS: 300` - the route's own ceiling. `expectSentence` on the capture row ties the
	 * frame to that outcome, so a regression fails the capture rather than a still.
	 */
	const stories = source(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
	);
	assert.match(stories, /export const MoveBusyWaited: Story = \{/);
	assert.match(
		stories,
		/if \(transfers\[0\]\.waitS !== 300\)/,
		"the re-issue must carry the wait ceiling, not the gesture's default",
	);
	assert.match(
		stories,
		/the busy refusal sends nothing, and the remedy sends ONE move/,
	);
	const rig = source("scripts/capture-evidence.mjs");
	assert.match(
		rig,
		/"mesh-tab--move-busy-waited",/,
		"the executed remedy has its own row",
	);
	assert.match(
		rig,
		/\{ expectSentence: "holds it now" \}/,
		"and that row carries a claim, so it cannot silently photograph the refusal again",
	);
});

test("the asking story photographs the asking state", () => {
	/*
	 * THE SPLIT IS THE FIX, SO THE SPLIT IS PINNED (agent review round 4, R4-3). A
	 * story whose `play` runs on every view is a story whose still is not the state
	 * it is named for - the design round found `approvals-waiting` photographing the
	 * POST-decision registers for exactly that reason. Nothing pinned the split, so
	 * a later edit could move the `play` back and no test would say a word.
	 */
	const stories = source(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
	);
	const story = (name) => {
		const at = stories.indexOf(`export const ${name}: Story = {`);
		assert.notEqual(at, -1, `${name} must exist`);
		const next = stories.indexOf("export const ", at + 10);
		return next === -1 ? stories.slice(at) : stories.slice(at, next);
	};
	assert.doesNotMatch(
		story("ApprovalsWaiting"),
		/play: async/,
		"the asking story must render the ask, not press the button on the way to photographing it",
	);
	assert.match(
		story("ApprovalsDecisionWrites"),
		/play: async/,
		"and the write path keeps its own story, where the play is what it is named for",
	);
});

test("every approvals frame that follows an interaction carries the shutter latch (design round 1, D9)", () => {
	/*
	 * A PLAY'S OWN `await` PROVES THE STATE IN THE BROWSER, BUT NOT TO THE RIG: without
	 * the latch, the generic settle terms can pass mid-play and the shutter opens on a
	 * half-played screen. The repo's documented latch is
	 * `documentElement.dataset.capturePending` (`agent-hub.stories.tsx::holdShutter`),
	 * and the rig holds the shutter while it is set and refuses `data-capture-failed`.
	 * This pins the latch onto every approvals story whose frame follows an interaction,
	 * so the next state of this class cannot silently lose it.
	 */
	const stories = source(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
	);
	const story = (name) => {
		const at = stories.indexOf(`export const ${name}: Story = {`);
		assert.notEqual(at, -1, `${name} must exist`);
		const next = stories.indexOf("export const ", at + 10);
		return next === -1 ? stories.slice(at) : stories.slice(at, next);
	};
	for (const name of [
		"ApprovalsRecordsOpen",
		"ApprovalsStoppedOpen",
		"ApprovalsDecisionWrites",
		"ApprovalRefused",
		"ApprovalsDetailsOpen",
		"ApprovalsStoppedRefused",
	]) {
		assert.match(
			story(name),
			/holdShutter\(/,
			`${name} drives an interaction, so its frame waits on the latch`,
		);
	}
	assert.match(
		stories,
		/const holdShutter = \(until: string, text\?: string\) => \{/,
		"and the helper itself is present, not just its call sites",
	);
	for (const name of [
		"ApprovalsMixed",
		"ApprovalsReadFailure",
		"ApprovalsMachineAuthority",
	]) {
		assert.notEqual(
			stories.indexOf(`export const ${name}: Story = {`),
			-1,
			`${name} must exist - it is the state UX round 1 (U4) found unframed`,
		);
	}
});

test("the wait ceiling is carried from the click to the wire, and the pin fails where it matters (round 3)", () => {
	/*
	 * THE ROUND-3 MAJOR, AND IT WAS ABOUT THE GUARD RATHER THAN THE CODE. The story presses the
	 * button, but its assertions sat INSIDE a retrying `waitFor`, and the capture rig reads the
	 * console for play failures before such a rejection lands - so with the wait dropped anywhere on
	 * the way, the rig reported success and wrote the frame anyway. Reverting either of the two lines
	 * below left this suite green, which is what made that possible.
	 *
	 * Each pin names `waitS` in its message, so the run that goes red says which value stopped
	 * travelling.
	 */
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(
		page,
		/waitS: waitS \?\? plan\.waitS,/,
		"`waitS` must reach the ask from the click that asked for it, falling back to the plan's own ceiling",
	);
	const store = source("src/renderer/src/features/mesh/mesh-store.ts");
	assert.match(
		store,
		/waitS: ask\.waitS \?\? 0,/,
		"and the request must send that `waitS` rather than a constant",
	);
	/*
	 * AND THE ASSERTION MUST NOT BE INSIDE A RETRY. The story waits for the OUTCOME and then checks
	 * once, synchronously, so a wrong `waitS` throws on the spot instead of after a `waitFor`
	 * budget the rig has already stopped watching.
	 */
	const stories = source(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
	);
	assert.match(
		stories,
		/findByText\("Moved"\)[\s\S]{0,1200}const transfers = sent\.filter/,
		"the outcome is awaited first and the `waitS` check runs after it",
	);
	assert.doesNotMatch(
		stories,
		/waitFor\(\(\) => \{[\s\S]{0,80}const transfers = sent\.filter/,
		"and the check is NOT wrapped in a retrying `waitFor`, which is the shape that could not fail",
	);
});

test("the chip's spoken fact reads the reach model, and its stripe the same reachability (U13/Q1)", () => {
	/*
	 * U9 ONE LAYER UP (agent review round 3, U13). The stripe and `resolveDrop` were reconciled onto
	 * the owner DEVICE's reachability, while the chip's `title` and `aria-label` still asked the
	 * session ROW's copy - so in the mismatch a screen reader announced "on this device" beside a
	 * stripe saying the drop will be refused. The name is the version that is read aloud, so it
	 * cannot be the stale one.
	 *
	 * AND THE SENTENCE TAKES THE REACH MODEL'S WORD (agent review round 1, Q1). It still said
	 * `unreachable` for a not-attempted device - the word every drawn surface had just stopped
	 * saying, on the one surface that is READ ALOUD - so the fact now takes `reachWords(ownerReach)`
	 * and the second vocabulary for one state is gone from this file.
	 */
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	assert.match(
		node,
		/export function chipFact\(\s*session: MeshSessionRow,\s*ownerLabel: string,\s*ownerReach: DeviceReach,\s*\)/,
		"`chipFact` takes the device's own reach",
	);
	assert.match(
		node,
		/if \(ownerReach !== "reached" && ownerReach !== "self"\) \{/,
		"and decides on it rather than on `session.reachable`",
	);
	assert.doesNotMatch(
		node,
		/if \(!session\.reachable\) \{/,
		"the row's copy is gone from the sentence",
	);
	assert.match(
		node,
		/const words = reachWords\(ownerReach\)/,
		"the word is the reach model's, not `unreachable`",
	);
	assert.doesNotMatch(
		node,
		/`unreachable\$\{/,
		"and the chip stops saying a word no drawn surface says",
	);
	assert.match(node, /chipFact\(session, ownerLabel, ownerReach\)/);
	const card = source("src/renderer/src/features/mesh/mesh-card.tsx");
	assert.match(
		card,
		/chipFact\(\s*session,\s*deviceIdentityText\(device, deviceIds, true\),\s*deviceReach\(device\),?\s*\)/,
	);
});

test("the renderer sizes its deadline from the REQUEST, and its give-up carries the move's code (F1)", () => {
	const api = source(
		"src/renderer/src/shared/api/local-operator/desktop-api.ts",
	);
	/*
	 * THE CALL SITE, NOT ONLY THE ARITHMETIC. The suite pinned the object form of
	 * `desktopRequestTimeoutMs` while the one shipped caller passed `request.op`, so the
	 * whole-request branch the contract documents was dead code exactly where it mattered:
	 * a transfer got the 20 s control budget against a route that publishes 145-415 s, and
	 * the give-up rejected with no code, so the surface reported a sent move as a refusal
	 * that changed nothing. Both halves are pinned here.
	 */
	assert.match(
		api,
		/withDeadline\(\s*(?:window\.api\.desktop\.request\(request\)|ipcPromise),\s*request(?:,\s*signal(?:,\s*[\s\S]{0,120}?)?)?,?\s*\)/,
		"the request is passed, not its op: the transfer's bound is sized from the request",
	);
	assert.doesNotMatch(
		api,
		/withDeadline\([^)]*request\.op/,
		"the op string is the shape that gave a move the 20 s control budget",
	);
	assert.match(
		api,
		/function withDeadline\(\s*pending: Promise<DesktopResponse>,\s*request: DesktopRequest,(?:\s*signal\?: AbortSignal,)?(?:\s*onTimeout\?: \(\) => void,)?\s*\)/,
		"the parameter is the request, which is what the deadline is derived from",
	);
	assert.match(api, /desktopRequestTimeoutMs\(request\)/);
	assert.match(
		api,
		/const timeoutMs = desktopRequestTimeoutMs\(request\);/,
		"the value the give-up names is the TIMEOUT the timer runs on (agent review round 2, NIT): named `deadlineMs` it read as the smaller deadline while holding the larger timeout",
	);
	assert.match(
		api,
		/desktopRequestDeadlineDetail\(\s*request\.op,\s*timeoutMs,?\s*\)/,
		"the give-up takes the op's own code and sentence from the contract's one authority",
	);
	assert.match(
		api,
		/\}, timeoutMs\);/,
		"ONE VALUE FOR BOTH: the timer that fires and the seconds the sentence quotes are the same variable, so the copy cannot drift from the wait by the deadline's margin",
	);
	assert.match(api, /detail\.code/);
});

test("a move that outran the app's own deadline is unconfirmed, never 'nothing changed' (F1)", () => {
	const refused = meshRefusal({
		code: "deadline_exceeded",
		status: null,
		message: "the app stopped waiting",
	});
	assert.equal(
		refused.unconfirmed,
		true,
		"the request was sent and the outcome is unknown, which is the other instruction entirely",
	);
	assert.equal(refused.code, "deadline_exceeded");
	// The control: a refusal that DID observe the backend stays actionable.
	assert.equal(
		meshRefusal({ code: "not_a_device", status: null, message: "no" })
			.unconfirmed,
		false,
	);
});

test("a keep receipt that omits the new id is refused rather than renamed (F6)", () => {
	const receipt = {
		session_id: "a".repeat(12),
		mode: "keep",
		locality: "remote",
		owner_device: `d_${"b".repeat(32)}`,
		source_retired: false,
		phases: [],
	};
	assert.equal(
		transferReceipt(receipt),
		null,
		"a keep receipt without the minted id cannot say which chip moved or what the undo acts on",
	);
	const moved = transferReceipt({ ...receipt, mode: "move" });
	assert.ok(
		moved,
		"a move's receipt documents new_session_id as equal to the source",
	);
	assert.equal(moved.new_session_id, receipt.session_id);
});

test("confirm by risk: every destructive move confirms, and a live runtime is named", () => {
	const { context } = dropFixture();
	const quiet = resolveDrop(
		drag(session(), SELF, SELF_LABEL),
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(quiet.risky, false);
	const quietConfirm = planConfirm(quiet.plan, quiet.risky);
	assert.ok(quietConfirm, "a move deletes the source's copy, so it confirms");
	assert.doesNotMatch(quietConfirm.body, /running/);

	const live = resolveDrop(
		drag(session({ live_state: "attached" }), SELF, SELF_LABEL),
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(live.risky, true);
	const liveConfirm = planConfirm(live.plan, live.risky);
	assert.match(liveConfirm.body, /running on this device right now/);
	assert.equal(liveConfirm.risky, true);
	assert.equal(
		planConfirm(live.alternatives[0], live.risky),
		null,
		"the copy never confirms: its undo is the erasure of what it made",
	);
});

test("the drag reducer: a press is not a drag until it travels, and nothing outlives its pointer", () => {
	const payload = drag(session(), SELF, "damians-MacBook-Pro");
	let state = dragReducer(IDLE_DRAG, {
		kind: "press",
		payload,
		x: 100,
		y: 100,
		pointerId: 1,
	});
	assert.equal(state.kind, "pressing");
	assert.equal(
		draggedSessionId(state),
		null,
		"a chip is not marked as lifted while it may still be a click",
	);
	state = dragReducer(state, {
		kind: "move",
		x: 102,
		y: 101,
		target: { kind: "device", deviceId: PEER },
	});
	assert.equal(
		state.kind,
		"pressing",
		"under the threshold it is still a click",
	);
	state = dragReducer(state, {
		kind: "move",
		x: 100 + DRAG_THRESHOLD_PX + 1,
		y: 100,
		target: { kind: "device", deviceId: PEER },
	});
	assert.equal(state.kind, "dragging");
	assert.equal(draggedSessionId(state), payload.session.id);
	// A second pointer cannot lift a second chip.
	assert.equal(
		dragReducer(state, {
			kind: "press",
			payload: drag(session({ id: "ffffffffffff" }), SELF, "here"),
			x: 500,
			y: 500,
			pointerId: 2,
		}).payload.session.id,
		payload.session.id,
	);
	// The release settles over the target the pointer was ACTUALLY over.
	const settled = dragReducer(state, { kind: "release" });
	assert.equal(settled.kind, "settling");
	assert.deepEqual(settled.target, { kind: "device", deviceId: PEER });
	assert.equal(dragReducer(settled, { kind: "settled" }).kind, "idle");
	// A press that never travelled is a click, and a cancel never leaves a ghost.
	const pressed = dragReducer(IDLE_DRAG, {
		kind: "press",
		payload,
		x: 1,
		y: 1,
		pointerId: 3,
	});
	assert.equal(dragReducer(pressed, { kind: "release" }).kind, "idle");
	assert.equal(
		dragReducer(
			{
				kind: "dragging",
				payload,
				x: 1,
				y: 1,
				target: { kind: "ground" },
				pointerId: 4,
			},
			{ kind: "cancel" },
		).kind,
		"idle",
	);
});

test("sessions file under the device that holds them, capped, with orphans counted", () => {
	const rows = sessionRows({
		sessions: [
			session({ id: "000000000001", name: "mine" }),
			session({
				id: "000000000002",
				name: "theirs",
				locality: "remote",
				owner_device: PEER,
				owner_device_name: "devon-laptop",
			}),
			session({
				id: "000000000003",
				name: "nobody",
				locality: "remote",
				owner_device: `d_${"f".repeat(32)}`,
				owner_device_name: "vanished",
			}),
		],
	});
	assert.equal(rows.length, 3);
	assert.equal(
		ownerOf(rows[0], SELF),
		SELF,
		"a local row's owner is this device",
	);
	assert.equal(ownerOf(rows[1], SELF), PEER);
	const join = sessionsByDevice(rows, SELF, [SELF, PEER, BURNED]);
	assert.equal(join.byDevice.get(SELF).rows.length, 1);
	assert.equal(join.byDevice.get(PEER).rows.length, 1);
	assert.equal(
		join.byDevice.get(BURNED).rows.length,
		0,
		"every drawn device has an entry, empty or not",
	);
	assert.equal(
		join.orphans,
		1,
		"a row nobody drew is counted, never silently dropped",
	);

	// The cap: a node shows a bounded handful and says how many it is not showing.
	const many = Array.from({ length: CHIP_LIMIT + 5 }, (_, index) =>
		session({ id: String(index).padStart(12, "0"), name: `chat ${index}` }),
	);
	const capped = sessionsByDevice(many, SELF, [SELF]).byDevice.get(SELF);
	assert.equal(capped.shown.length, CHIP_LIMIT);
	assert.equal(capped.hidden, 5);
	assert.equal(capped.rows.length, many.length);
	// And the total prefers the catalogue's count when it is larger than the page.
	assert.equal(deviceSessionTotal(capped, 42), 42);
	assert.equal(deviceSessionTotal(capped, null), many.length);
});

test("the transfer receipt is read as a value, and an unreadable one is not a success", () => {
	const receipt = transferReceipt({
		locality: "remote",
		owner_device: PEER,
		source_retired: true,
		session_id: "0123456789ab",
		new_session_id: "0123456789ab",
		mode: "move",
		phases: [{ phase: "prepared", peer: PEER, progress: 0.25 }],
	});
	assert.equal(receipt.mode, "move");
	assert.equal(receipt.source_retired, true);
	assert.equal(receipt.phases.length, 1);
	assert.equal(
		transferReceipt({ locality: "local" }),
		null,
		"no session id, no claim",
	);
	const refusal = meshRefusal({
		code: "busy",
		message: "a turn is in flight",
		status: 409,
	});
	assert.equal(refusal.unconfirmed, false);
	assert.equal(
		refusal.sentence,
		"a turn is in flight",
		"the route's words, verbatim",
	);
	const unconfirmed = meshRefusal({
		code: "deadline_exceeded",
		message: "the app stopped waiting",
		status: 503,
	});
	assert.equal(unconfirmed.unconfirmed, true);
});

test("the one gesture the protocol refuses is not a drag, and every drag has a menu", () => {
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	// A DEVICE is not draggable: the node's button opens the panel and starts nothing.
	const buttonStart = node.indexOf("data-mesh-device-open=");
	assert.ok(buttonStart > 0, "the node's own button is addressable");
	const deviceButton = node.slice(buttonStart, node.indexOf(">", buttonStart));
	assert.doesNotMatch(
		deviceButton,
		/onPointerDown|onPointerDownCapture|draggable/,
		"a device dragged into a network would promise an add the protocol declines; the invite is an ACTION, and the node's own button starts no drag",
	);
	// The affordance that DOES admit a device, where a reader meets it.
	const card = source("src/renderer/src/features/mesh/mesh-card.tsx");
	assert.match(card, /ui\.mesh\.mesh_actions\.invite_to_a_network/);
	// And every drag outcome is reachable from a menu (the plan's accessibility rule).
	assert.match(card, /export const SessionMoveMenu/);
	assert.match(
		card,
		/data-mesh-session-menu=/,
		"the menu's trigger is addressable",
	);
	const list = source("src/renderer/src/features/mesh/mesh-list.tsx");
	assert.match(
		list,
		/<SessionMoveMenu/,
		"the list carries the same menu per row",
	);
	assert.match(
		list,
		/destinationsWithVerdicts\(/,
		"from the same destination arithmetic, and the same verdict the drag would give it",
	);
});

test("the client's reach word survives both forwarding layers", () => {
	/*
	 * ROUND-2 MAJOR: `resolveDrop` computed `reach`, the notice rendered
	 * `refusal.reach ?? refusal.code`, and both layers in between dropped it - so
	 * a relay-down drag still printed the machine code `unreachable` under a
	 * sentence saying "relay not running". The leaf expression was pinned; the
	 * forwarding was not. Pin both halves: the verdict carries the word, and the
	 * two call sites pass it.
	 */
	const { context } = dropFixture();
	const peer = context.devices.get(PEER);
	context.devices.set(PEER, {
		...peer,
		state: "relay_down",
		reachable: false,
		linkState: "relay_down",
		remoteRelay: "not_listening",
		reason:
			"unreachable: 99.79.190.164:4097 connect_failed:ConnectionRefusedError",
	});
	const verdict = resolveDrop(
		drag(session(), SELF, SELF_LABEL),
		{ kind: "device", deviceId: PEER },
		context,
	);
	assert.equal(verdict.kind, "refused");
	assert.equal(
		verdict.reach,
		"relay not running",
		"the refusal carries the device's own reach word, not the code",
	);
	assert.match(
		source("src/renderer/src/features/mesh/mesh-canvas.tsx"),
		/reach: decided\.reach,/,
		"the canvas forwards it",
	);
	assert.match(
		source("src/renderer/src/features/mesh/mesh-page.tsx"),
		/reach: verdict\.reach,/,
		"the page's own drop path forwards it",
	);
});

test("a refusal is rendered from the receipt rather than paraphrased", () => {
	const actions = source("src/renderer/src/features/mesh/mesh-actions.tsx");
	assert.match(
		actions,
		/\{receipt \? receipt\.verb : refusal\?\.sentence\}/,
		"the route's sentence reaches the screen unchanged",
	);
	assert.match(
		actions,
		/\{refusal\?\.reach \?\? refusal\?\.code\}/,
		"with the client's reach word when it has one (the pre-flight refusal has the device in hand), and the route's code otherwise - so a log still agrees with the machine vocabulary",
	);
	assert.match(actions, /ui\.mesh\.mesh_actions\.wait_for_the_turn_to_finish/);
	/*
	 * THE UNDO'S LABEL IS THE PLAN'S OWN VERB (agent review round 1, F3 / UX U4): the button
	 * said "Erase the copy" while the request it sent was a recall that leaves this device
	 * holding a second copy of the conversation. Pinned as the expression, so a literal
	 * cannot come back beside it.
	 */
	assert.match(actions, /\{receipt\.undo\.verb\}/);
	assert.doesNotMatch(
		actions,
		/>\s*Erase the copy\s*</,
		"the button's label is the plan's verb, and no literal sits beside it",
	);
});

/* ------------------------------------------- the remediation round's invariants */

test("a shrunken viewport brings the selected node back rather than fitting again (D1)", () => {
	/*
	 * THE FIX IS A CLAMP, NOT A RE-FIT: scale is the reader's, and a panel toggle may not
	 * throw away their pan and zoom. Pure, so the property is checkable without pixels - the
	 * measured defect was 26 px of a 200 px node left on screen at 1024x768 with the panel
	 * open, against the same two nodes whole with it closed.
	 */
	const wide = { width: 1072, height: 700 };
	const narrow = { width: 736, height: 700 };
	const box = { x: 600, y: 100, height: 72 };
	const fitted = fitTransform({ width: 1000, height: 600 }, wide);
	const kept = keepNodeVisible(fitted, box, narrow);
	assert.equal(kept.k, fitted.k, "the reader's scale is not touched");
	assert.notEqual(
		kept.tx,
		fitted.tx,
		"the world moves by what the clamp needs",
	);
	const right = kept.tx + (box.x + NODE_WIDTH) * kept.k;
	assert.ok(
		right <= narrow.width - 16 + 0.001,
		`the node's right edge is inside the box (${right.toFixed(1)} <= ${narrow.width - 16})`,
	);
	/*
	 * ALREADY INSIDE IS A NO-OP, and the margin is part of "inside": a node sitting 10 px
	 * from the edge is nudged to the margin, which is the clamp doing its job rather than a
	 * bug to assert around.
	 */
	const inside = { k: 1, tx: 0, ty: 0 };
	assert.deepEqual(
		keepNodeVisible(inside, { x: 100, y: 100, height: 72 }, wide),
		inside,
	);
	assert.equal(
		keepNodeVisible(inside, { x: 4, y: 4, height: 72 }, wide).tx,
		12,
		"a node whose left edge is under the margin is translated BY the difference, so the edge lands on it",
	);
});

test("the chip row fits by construction, so both chips and the control are hittable (Q-1/U2)", () => {
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	/*
	 * THE TWO HALVES OF ONE DEFECT, and both are structural rather than numeric: the chips
	 * SHARE the row (`min-w-0 flex-1`, so no chip can sit outside the box that clips it) and
	 * the `+N more` control is a `shrink-0` CHILD of that same row, so the affordance that
	 * reaches the rest cannot be the thing the row clips. Measured before the fix: chip 0
	 * inside, chip 1 half-clipped, chips 2-3 outside, and the control 315 px past the row's
	 * right edge with `hittable: false`.
	 */
	assert.match(
		node,
		/className="min-w-0 flex-1"/,
		"a chip shares the row rather than overflowing it",
	);
	assert.match(
		node,
		/min-h-6 w-full max-w-32 items-center/,
		"and its button fills that share at the band's own 24 px target height (U7)",
	);
	assert.match(
		node,
		/min-w-0 flex-1 truncate/,
		"with the truncation on the one span that can still ellipsise, because the button had to become a flex row to reach 24 px (U7)",
	);
	assert.match(
		node,
		/<li className="shrink-0">/,
		"the control keeps its own width",
	);
	assert.match(
		node,
		/data-mesh-more=\{device\.id\}/,
		"the +N more control is inside the row that clips",
	);
	assert.equal(
		CHIP_LIMIT,
		2,
		"two chips and the control are what a 195 px row holds; four measured 611 px of content",
	);
});

test("the cap's two chips stay legible, and the title's head survives the truncation (D8/U10; operator report 2026-10-04)", () => {
	/*
	 * THE CONTROL PAYS FOR THE CHIPS (design review round 2, D8). At the cap the row holds two
	 * chips and the overflow control; the control's full `+4 more` label measured 59.4 px of the
	 * row's 171 px content box, which left each chip a **51.8 px box** - of which **37.8 px is
	 * text** (the chip's 12 px of padding and its borders take the rest, and round 3's D15 is
	 * right that the earlier sentence here called that 49 px). Seven characters of a
	 * twenty-one character title, two truncations that read `Swe…` and `Res…`. `+4` costs 27.3 px,
	 * so each chip gets a 67.9 px box and **53 px of text**.
	 */
	const node = source("src/renderer/src/features/mesh/mesh-node.tsx");
	assert.match(
		node,
		/\+\{sessions\.hidden\}/,
		"the control's visible label is the compact one",
	);
	assert.doesNotMatch(
		node,
		/\+\{sessions\.hidden\} more/,
		"and the word that cost the chips 32 px is gone from the row",
	);
	assert.match(
		node,
		/aria-label=\{t\("ui\.mesh\.mesh_node\.show_all_conversations",\s*\{\s*count: sessionTotal,?\s*\}\)\}/,
		"the affordance moves to the accessible name, which costs no width",
	);
	/*
	 * AND THE CHIPS KEEP THE HEAD (operator report, 2026-10-04 - superseding the
	 * left-truncation round 2 chose for series names, D8/U10). The report's chips read
	 * `…BE-OK` and `…2E pull`, the tails of its own titles, and the finding is that they
	 * "identify nothing": a conversation's name is a human title whose identity is
	 * front-loaded, and every other surface that truncates one in this app shows the head.
	 * What that trades away is stated at the span: a series differing only past the visible
	 * head (`Sweep 011` / `Sweep 012` at the cap) shares a prefix on the chip, and the
	 * full name stays one hover (title) and one press (the panel) away.
	 */
	assert.doesNotMatch(
		node,
		/\[direction:rtl\]/,
		"the chip truncates at the END, where the title's identity is not - the left-truncation spelling is gone",
	);
	assert.match(
		node,
		/min-w-0 flex-1 truncate/,
		"and the one span that can still ellipsise carries the head",
	);
	assert.doesNotMatch(
		node,
		/chipDisplayLabel/,
		"and no character count is guessing at what fits",
	);
	assert.match(
		node,
		/title=\{`\$\{chipLabel\(session\)\} · \$\{fact\}`\}/,
		"the full title is still the tooltip, and the accessible name below it",
	);
	/*
	 * AND THE PANEL'S ROW CARRIES THE SAME RECOURSE (design round 1, D2). The row span
	 * truncates too - `Release notes: assembling the 0…` in the round's own fixture - so
	 * "the panel is where its members are told apart" would have failed inside the panel:
	 * a second member of a series reads identically there. The span carries the row's own
	 * `title`, the same contract as the chip's.
	 */
	const card = source("src/renderer/src/features/mesh/mesh-card.tsx");
	assert.match(
		card,
		/<span\s+className="min-w-0 flex-1 truncate text-body-sm text-ink"\s+title=\{chipLabel\(session\)\}/,
		"the panel row's truncating span carries the full name as its title",
	);
});

test("the bottom-scrolled state has its own frame, so the stacking claim is photographed (design round 1, D3)", () => {
	/*
	 * D3'S FIRST ASK: at the operator's scale the device-level sections sit ~6,755 px down
	 * the panel, and every committed frame was top-of-list - the claim that the sections
	 * stack below the catalogue rested on prose. The capture row parks the aside at its
	 * maximum scroll (`scrollToEnd`, which FAILS the capture if nothing scrolls), so the
	 * frame shows the sections themselves.
	 */
	const rig = source("scripts/capture-evidence.mjs");
	assert.match(
		rig,
		/dir: "many-conversations-bottom", scrollToEnd: "\[data-mesh-panel\]"/,
		"the bottom state is captured by parking the panel, and cannot be a second top frame",
	);
});

test("the menu refuses a destination the drag would, before the choice (U3)", () => {
	const card = source("src/renderer/src/features/mesh/mesh-card.tsx");
	// The annotation is the same resolver the drop uses, so menu and drag cannot disagree.
	assert.match(
		card,
		/export function destinationsWithVerdicts/,
		"one resolver for both surfaces",
	);
	assert.match(
		card,
		/refused:\s*verdict\.kind === "refused" && verdict\.code !== "busy"/,
		"a busy destination stays offered, because the wait remedy is only reachable by asking",
	);
	assert.match(card, /disabled=\{Boolean\(destination\.refused\)\}/);
	assert.match(card, /title=\{destination\.refused \?\? undefined\}/);
	// The page and the list both go through it, so neither surface keeps its own copy.
	const page = source("src/renderer/src/features/mesh/mesh-page.tsx");
	assert.match(page, /destinationsWithVerdicts\(graph, session, selfLabel\)/);
	const list = source("src/renderer/src/features/mesh/mesh-list.tsx");
	assert.match(
		list,
		/destinationsWithVerdicts\(\s*graph,\s*session,\s*selfLabel,?\s*\)/,
	);
});

test("a drag's release does not open the panel, and Escape cancels a drag (U1/U5)", () => {
	const canvas = source("src/renderer/src/features/mesh/mesh-canvas.tsx");
	// The flag is set on the ONE transition that makes the gesture a drag, cleared on the
	// next press, and consumed by the chip's click.
	assert.match(canvas, /dragEndedAsDrag\.current = true;/);
	assert.match(canvas, /dragEndedAsDrag\.current = false;/);
	assert.match(canvas, /if \(dragEndedAsDrag\.current\) \{/);
	assert.match(canvas, /case "Escape":/);
	assert.match(
		canvas,
		/dragReducer\(current, \{ kind: "cancel" \}\)/,
		"Escape uses the reducer's own cancel rather than a second way to end a gesture",
	);
	/*
	 * AND THE CANCEL TAKES THE TRAILING CLICK WITH IT (UX review round 2, U8). Round 1's fix
	 * suppressed the click a RELEASE leaves, keyed to the `dragging -> release` transition - and
	 * the cancel path never set it, so a reader who pressed Escape and then let go got the panel
	 * they had cancelled (measured: the panel opened and the canvas fell 1072 -> 736 px, while
	 * the same gesture without the Escape keystroke opened nothing). Both cancel paths now set
	 * the same flag, and the flag stays false for a press that never travelled - which is still
	 * a click and still opens the panel.
	 */
	assert.equal(
		(
			canvas.match(
				/if \(drag\.kind === "dragging"\) dragEndedAsDrag\.current = true;/g,
			) ?? []
		).length,
		2,
		"both cancels - the Escape key and the browser's own pointercancel - suppress the echo",
	);
});

test("Escape closes the panel, and hands focus back to the node that opened it (U5)", () => {
	const card = source("src/renderer/src/features/mesh/mesh-card.tsx");
	/*
	 * The panel had no keyboard exit: measured, `Escape` with focus on its own `Close`
	 * left it open, while the canvas beside it already owns `Escape` for a drag-cancel -
	 * so a keyboard reader had to Tab back out. The listener is on the window (the panel
	 * spans its own controls and the canvas), and the two guards are what keep the key
	 * from being stolen from a surface that already means it.
	 */
	assert.match(card, /if \(event\.key !== "Escape"\) return;/);
	assert.match(
		card,
		/if \(event\.defaultPrevented\) return;/,
		"a drag-cancelled Escape (the canvas preventDefaults it) is not also a panel close",
	);
	assert.match(
		card,
		/\[role="menu"\],\[role="dialog"\]/,
		"and an Escape inside a menu or dialog belongs to that overlay",
	);
	assert.match(
		card,
		/querySelector<HTMLElement>\(`\[data-mesh-device-open="\$\{device\.id\}"\]`\)/,
		"focus goes back to the opener BEFORE the close, while it is still mounted",
	);
	assert.match(card, /window\.addEventListener\("keydown", onKeyDown\)/);
});

/* ------------------------------------------------------- review round 2 (R2-1) */

test("the rail's membership read does not poll: the always-mounted component fans out to nobody", () => {
	/*
	 * R2-1's defect: `useMeshMembership` called `useMeshNetworks(enabled)` with no
	 * options, so the RAIL - mounted on every route by `app.tsx` - inherited this file's
	 * 30 s interval. One poll is `net_peer_ls`, which dials every peer, plus a `net_show`
	 * per network, so a member device fanned out to every peer every 30 seconds for the
	 * life of the window, on any screen. The fix is the `poll: false` observer, and these
	 * four assertions are the pin that keeps it.
	 */
	const store = source("src/renderer/src/features/mesh/mesh-store.ts");
	assert.match(
		store,
		/export function useMeshNetworks\(\s*enabled: boolean,\s*\{ poll = true \}: \{ poll\?: boolean \} = \{\},\s*\)/,
		"the hook takes the cadence as an option rather than hard-coding it",
	);
	assert.match(
		store,
		/useMeshNetworks\(enabled, \{ poll: false \}\)/,
		"and the membership hook - the rail's only reader - asks for the non-polling one",
	);
	assert.match(
		store,
		/refetchInterval: enabled && poll \? MESH_POLL_MS : false/,
		"the 30 s cadence is reachable only through the polling observer",
	);
	assert.match(
		store,
		/staleTime: poll \? 10_000 : Number\.POSITIVE_INFINITY/,
		"the non-polling observer cannot be woken by a mount or a focus either",
	);
	/*
	 * THE FOCUS LEG, which this pin's first version left to a reader's inference (review round 3,
	 * R3-3). `refetchOnWindowFocus` is the branch's THIRD wake-up path: a window that loses and
	 * regains visibility is an ordinary event on a desktop app, and this app's own
	 * `defaultQueryOptions` sets it `true` (`shared/api/query-client.ts`), so a rail that did not
	 * switch it off would be woken by every alt-tab - the same fan-out the interval was.
	 *
	 * THE BEHAVIOUR BEHIND IT, measured rather than asserted here: the reviewer's own probe drove
	 * a `visibilitychange` transition and counted refetches - rail observer 0, page observer 1
	 * (the control), and the rail under a `--defect` regression 1, so the zero is a reading and
	 * not a vacuous pass. This pin holds the wiring that probe validated; the harness in this
	 * session's scratchpad is where the count itself is reproduced.
	 */
	assert.match(
		store,
		/refetchOnWindowFocus: poll,/,
		"the focus leg follows the same observer split as the interval, so the rail cannot be woken by an alt-tab",
	);
	assert.match(
		source("src/renderer/src/shared/api/query-client.ts"),
		/refetchOnWindowFocus: true,/,
		"and the app's own default is the opposite, which is why the rail has to say so itself",
	);
	assert.match(
		source(
			"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
		),
		/const meshMembership = useMeshMembership\(meshPaired\);/,
		"the rail reads membership through that hook, so the pin above is about the rail",
	);
});

test("the keep-in-view margin is SLACK, so an overflowing world loses only what it must (D10)", () => {
	/*
	 * The clamp is right and the margin was spending a neighbour's pixels (design review round 2,
	 * D10). At 1024x768 with the panel open the world is 602 px against a 591 px canvas, so
	 * something must be outside - and the flat 16 px margin spent 16 of those pixels on a device
	 * the reader had not asked about (measured: the network node lost ~23 px, icon included).
	 * Executed here with both margins, so the arithmetic is a reading rather than a comment.
	 */
	const viewport = { width: 1024, height: 768 };
	// A box that overflows the right edge at k=1, which is the state the panel opening creates.
	const box = { x: 900, y: 100, height: 72 };
	const flush = keepNodeVisible({ k: 1, tx: 0, ty: 0 }, box, viewport, 0);
	assert.equal(
		flush.tx + box.x + NODE_WIDTH * flush.k,
		viewport.width,
		"a zero margin lands the clicked node's right edge exactly on the canvas edge",
	);
	const breathing = keepNodeVisible({ k: 1, tx: 0, ty: 0 }, box, viewport, 16);
	assert.equal(
		breathing.tx + box.x + NODE_WIDTH * breathing.k,
		viewport.width - 16,
		"and the margin is what buys the gap, which is only affordable when there is slack",
	);
	const canvas = source("src/renderer/src/features/mesh/mesh-canvas.tsx");
	assert.match(
		canvas,
		/clipWidth: element\.clientWidth,/,
		"the viewport record keeps the clip box as well as the border box (QA round 3, Q-1)",
	);
	assert.match(
		canvas,
		/const clip = \{ width: viewport\.clipWidth, height: viewport\.clipHeight \};/,
		"and the clamp is solved against it: `overflow: hidden` clips at the padding edge, so a node clamped to the border box loses its last pixel",
	);
	assert.match(
		canvas,
		/keepNodeVisible\(\s*current,\s*box,\s*clip,\s*Math\.min\(KEEP_MARGIN_PX, slack\),\s*\)/,
		"both the clamp and its slack read the same box, or the margin is a pixel too generous",
	);
});

test("a token path breaks between its segments, not inside a filename (D11)", () => {
	/*
	 * Both palettes photographed `.../invites/devon-la` / `ptop.token` (design review round 2,
	 * D11): a path split mid-word in the one line this dialog asks a reader to copy, which reads
	 * as two different paths. The break opportunities now sit after the separators, and the
	 * element keeps `break-words` as the fallback for a segment longer than the line.
	 */
	const actions = source("src/renderer/src/features/mesh/mesh-actions.tsx");
	assert.match(actions, /\.split\("\/"\)\s*\.flatMap/);
	assert.match(actions, /<wbr key=\{`path-break-\$\{start\}`\} \/>/);
	/*
	 * AND EACH SEGMENT IS UNBREAKABLE, which the `<wbr>`s alone were not enough for: shot on this
	 * branch's own re-capture, the wrap still fell inside the name (`.../invites/devon-` /
	 * `laptop.token`) because a hyphen is its own break opportunity. The span is what keeps a
	 * file name whole; the `<wbr>` after each slash is what keeps the wrap at a separator.
	 */
	assert.match(actions, /className="whitespace-nowrap"/);
	assert.match(actions, /break-words font-mono text-meta text-ink/);
	assert.doesNotMatch(
		actions,
		/break-all font-mono text-meta text-ink/,
		"`break-all` is what split the filename; it is gone rather than joined by `<wbr>`",
	);
});

/* ----------------------------------------- the canvas's second layer */

/**
 * THE SCOPE LAYER'S THREE TIERS, and the refusal that is easiest to get wrong.
 *
 * A device's published addresses are the only input, and they are weak evidence: two
 * machines on two unrelated WireGuard tunnels share `10.88.0.0/24` while sharing no path
 * at all. So the layer draws a SOLID boundary only where one side of the comparison is an
 * interface this process runs on, a DASHED one where two peers merely agree, and NOTHING
 * otherwise - and an address two devices claim contributes to no group, because that is a
 * data anomaly (a copied config, a stale record) rather than a shared path.
 */
test("the scope layer draws three tiers, and refuses a duplicate address", () => {
	const addresses = {
		self: ["192.168.1.10:4097"],
		wireguard: ["10.88.0.7:4097"],
		wireguardPeer: ["10.88.0.4:4097"],
		lanPeer: ["192.168.1.40:4097"],
		colo: ["203.0.113.9:4097"],
	};
	const build = (overrides = {}) =>
		meshGraph({
			topology: networkTopology({
				self_device_id: DEVICE_A,
				networks: [
					network(NET_ONE, [
						member(DEVICE_A, {
							endpoints: addresses.self,
							...(overrides.self ?? {}),
						}),
						member(DEVICE_B, {
							endpoints: addresses.wireguard,
							...(overrides.b ?? {}),
						}),
						member(DEVICE_C, {
							endpoints: addresses.wireguardPeer,
							...(overrides.c ?? {}),
						}),
						member(DEVICE_D, {
							endpoints: addresses.lanPeer,
							...(overrides.d ?? {}),
						}),
						member(DEVICE_E, {
							endpoints: addresses.colo,
							...(overrides.e ?? {}),
						}),
					]),
				],
			}),
			peers: peerList({ peers: [] }),
		});
	const graph = build();
	const groups = prefixGroups(graph.devices, graph.selfDeviceId);
	const byPrefix = new Map(groups.map((group) => [group.prefix, group]));
	assert.deepEqual(
		[...byPrefix.keys()].sort(),
		["10.88.0", "192.168.1"],
		"two prefixes, and the colo address groups with nothing",
	);
	assert.equal(
		byPrefix.get("10.88.0").tier,
		"probable",
		"two peers agreeing is arithmetic on two published values, not a path",
	);
	assert.equal(byPrefix.get("192.168.1").tier, "shared");
	assert.equal(
		prefixWords(byPrefix.get("10.88.0")),
		"10.88.0.x · same prefix",
		"the label names the TEST, because `10.88.0.x` alone reads as a range the app looked up",
	);
	assert.equal(
		prefixWords(byPrefix.get("192.168.1")),
		"192.168.1.x · shared with this device",
		"and the verified tier's claim is about the machine the reader is sitting at",
	);
	assert.ok(
		groups.every((group) => !group.deviceIds.includes(DEVICE_A)),
		"the self device is the reference rather than a member: it carries the ring, and boxing the reference point draws a boundary around the comparison",
	);
	/*
	 * THE DUPLICATE-ADDRESS REFUSAL, ONE TIER AT A TIME. Two devices publishing one
	 * address cannot both hold it, so the address is dropped and the tier's ONLY evidence
	 * disappears with it.
	 *
	 * THE PROBABLE PAIR IS THE CASE THE OLD FIXTURE DID NOT RUN (agent review round 1,
	 * m3): its override moved C OFF the WireGuard prefix, so `10.88.0.4` was claimed by
	 * nobody and the tier was absent merely because B was left alone - the claim "an
	 * address carried by two devices contributes to no group" was asserted, not exercised.
	 * B and C now both publish the peer's WireGuard address.
	 */
	const doubledProbable = prefixGroups(
		build({
			b: { endpoints: addresses.wireguardPeer },
			c: { endpoints: addresses.wireguardPeer },
		}).devices,
		DEVICE_A,
	);
	assert.equal(
		doubledProbable.filter((group) => group.tier === "probable").length,
		0,
		"an address carried by two devices contributes to no group",
	);
	assert.equal(
		doubledProbable.filter((group) => group.tier === "shared").length,
		1,
		"and the refusal is per-ADDRESS: the LAN group beside the duplicate is untouched",
	);
	/* The shared tier's own evidence: this device and C both publish the LAN peer's address. */
	const doubledShared = prefixGroups(
		build({
			self: { endpoints: addresses.lanPeer },
			c: { endpoints: addresses.lanPeer },
		}).devices,
		DEVICE_A,
	);
	assert.equal(
		doubledShared.filter((group) => group.tier === "shared").length,
		0,
		"the address this device and C both claim supports no boundary",
	);
	/*
	 * THE DECLARED TIER, built now and rendered never: the backend has no scope field, so
	 * this is the client half only - and it takes the operator's own word rather than
	 * guessing a boundary out of arithmetic.
	 */
	const declaredGraph = build({ c: { scope: "aws-vpn" } });
	const declared = prefixGroups(declaredGraph.devices, DEVICE_A);
	const tiers = declared.filter((group) => group.tier === "declared");
	assert.equal(tiers.length, 1);
	assert.equal(prefixWords(tiers[0]), "aws-vpn · declared");
	assert.deepEqual(tiers[0].deviceIds, [DEVICE_C]);
	assert.equal(
		declaredScope(
			declaredGraph.devices.find((device) => device.id === DEVICE_C),
		),
		"aws-vpn",
		"a declared membership is read off the member record and off nothing else",
	);
	assert.equal(
		declaredScope(
			declaredGraph.devices.find((device) => device.id === DEVICE_B),
		),
		"",
		"and a membership nobody declared contributes no declared boundary",
	);
});

test("an endpoint parses only when it is an address this test can be applied to", () => {
	assert.deepEqual(parseEndpoint("10.0.0.4:4097"), {
		host: "10.0.0.4",
		port: 4097,
	});
	assert.deepEqual(parseEndpoint(" 10.0.0.4 "), {
		host: "10.0.0.4",
		port: null,
	});
	/* A bracketed literal parses so its host is readable, and then groups with nothing. */
	assert.deepEqual(parseEndpoint("[::1]:4097"), { host: "::1", port: 4097 });
	assert.equal(subnet24("10.0.0.4"), "10.0.0");
	assert.equal(subnet24("10.88.0.7"), "10.88.0");
	assert.equal(
		subnet24("10.0.0.4:4097"),
		null,
		"a port left attached would group addresses that share nothing: `4:4097` is not an octet",
	);
	assert.equal(subnet24("10.0.0.4.5"), null);
	assert.equal(subnet24("10.0.0.999"), null);
});

test("activity is derived, and says nothing where no read named the device", () => {
	const row = (live_state) => ({
		id: `s_${live_state}`,
		name: "",
		mtime: 0,
		locality: "remote",
		owner_device: DEVICE_B,
		owner_device_name: "cloud-node-1",
		reachable: true,
		unreachable_reason: "",
		live_state,
		archived: false,
	});
	const busy = deviceActivity({ sessionCount: 3 }, [row("idle"), row("busy")]);
	assert.deepEqual(
		busy,
		{ activity: "working", source: "derived" },
		"`busy` in the backend's own vocabulary is the one word that means work is in flight",
	);
	assert.deepEqual(deviceActivity({ sessionCount: 3 }, [row("attached")]), {
		activity: "idle",
		source: "derived",
	});
	assert.deepEqual(
		deviceActivity({ sessionCount: null }, [row("busy")]),
		{ activity: null, source: "none" },
		"a device no read named gets NO state: `idle` there would be the same defect as `0 conversations`",
	);
});

test("the ground is a sibling of the world, and its pitch is not a function of the zoom", () => {
	const canvas = source("src/renderer/src/features/mesh/mesh-canvas.tsx");
	const ground = canvas.indexOf('data-mesh-ground=""');
	const world = canvas.indexOf('data-mesh-world=""');
	assert.ok(
		ground > -1 && world > -1 && ground < world,
		"the ground precedes the world layer",
	);
	assert.match(
		canvas,
		/data-mesh-ground=""[\s\S]*?\/>\n\t*<div\n\t*data-mesh-world=""/,
		"and it SELF-CLOSES, so it cannot be a parent of the world: a texture inside the transformed layer is scaled with the content",
	);
	assert.match(
		canvas,
		/backgroundPosition: `\$\{transform\.tx\}px \$\{transform\.ty\}px`/,
		"it pans with the world, because a field that stayed put would read as content sliding under a sticker",
	);
	assert.ok(
		canvas.indexOf("<MeshScopeLayer") < canvas.indexOf("<MeshEdgeLayer"),
		"and the boundaries are mounted UNDER the edges, so a membership line crosses a frame rather than being clipped by it",
	);
	const css = source("src/renderer/src/styles/index.css");
	assert.match(
		css,
		/\.mesh-ground \{[\s\S]*?background-size: 24px 24px;/,
		"24 px is a viewport length, which is what keeps the pitch identical at every zoom",
	);
	assert.match(
		css,
		/\.mesh-ground \{[\s\S]*?var\(--lo-hairline-strong\)/,
		"and the ink is the strong decorative role: on `hairline` the field measured 1.15-1.23:1 on three of the twelve themes",
	);
});

test("the panel lists the addresses and labels the rotation stamp (D5, D4)", () => {
	const panel = source("src/renderer/src/features/mesh/mesh-card.tsx");
	/*
	 * THE ADDRESSES WERE BEHIND A HOVER (design round's D5): `1 address` plus a tooltip is
	 * reachable by pointer alone, so a keyboard or touch reader never saw one of the wire's
	 * own strings - and the addresses are the only input to the canvas's boundaries, which
	 * makes them the thing a reader needs to CHECK the drawing.
	 */
	assert.match(
		panel,
		/ui\.mesh\.mesh_card\.network_addresses[\s\S]*?font-mono text-body-sm text-ink[\s\S]*?ui\.mesh\.mesh_card\.advertised/,
		"each published address is its own row, in the machine's own voice, and the side that published it is named",
	);
	assert.doesNotMatch(
		panel,
		/addresses"\}\s*<\/span>\s*<\/Tooltip>|content=\{device\.endpoints\.join/,
		"and the count-plus-tooltip rendering is GONE rather than joined by the list",
	);
	/*
	 * THE AGE APPEARS EXACTLY ONCE, UNDER THE NAME THE WIRE'S WRITER GIVES IT. The shipped
	 * header read `3 conversations · seen 9m ago` - a rotation stamp under a heartbeat's
	 * name, printed twice (the design's own frame caught the second copy) - so the header
	 * speaks the reach model and the Status section carries the stamp under its own label.
	 * `never` rather than a date computed from zero is what the `null` case says.
	 */
	assert.match(
		panel,
		/ui\.mesh\.mesh_card\.last_status_frame[\s\S]*?device\.lastSeenAt === null[\s\S]*?ui\.mesh\.mesh_card\.never[\s\S]*?agoSentence\(/,
		"the section names the stamp and prints `never` for a null rather than 1970",
	);
	assert.doesNotMatch(
		panel,
		/seen \$\{|\bseen just now\b/,
		"and no surface says `seen …` any more: one stamp, one noun",
	);
});

// Source pins follow typed messages; their catalogue contract must still say the same English.
// E-M1..3 preserve src/renderer/src/features/mesh/mesh-node.tsx at baseline
// 65708b16a40141a40ddb3a4f12dc4943e2fa67e6, which used these exact fragments:
// · {device.memberships.length} networks (behind the existing >1 guard)
// title={`Showing ${sessions.shown.length} of ${sessionTotal} conversations`}
// aria-label={`Show all ${sessionTotal} conversations`}
// This extraction is not an editorial grammar fix. Identical English ICU arms
// must not restrict another locale's proper singular/full CLDR categories.
test("mesh extraction keeps pinned labels and source-language plural fallback", () => {
	const en = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.mesh.json", "utf8"),
	);
	// The three count pins below gained the `::group-off` skeleton with the
	// count-fidelity fix (a bare numeric sink groups at 1000: `1,000` where the
	// pre-extraction source rendered `1000`); the English words are unchanged.
	assert.equal(
		en["ui.mesh.mesh_node.memberships"],
		"· {count, plural, one {{count, number, ::group-off} networks} other {{count, number, ::group-off} networks}}",
	);
	assert.equal(
		en["ui.mesh.mesh_node.shown_conversations"],
		"Showing {shown, number, ::group-off} of {total, plural, one {{total, number, ::group-off} conversations} other {{total, number, ::group-off} conversations}}",
	);
	assert.equal(
		en["ui.mesh.mesh_node.show_all_conversations"],
		"Show all {count, plural, one {{count, number, ::group-off} conversations} other {{count, number, ::group-off} conversations}}",
	);
	assert.equal(
		en["ui.mesh.mesh_actions.invite_to_a_network"],
		"Invite to a network…",
	);
	assert.equal(
		en["ui.mesh.mesh_actions.wait_for_the_turn_to_finish"],
		"Wait for the turn to finish",
	);
	assert.equal(en["ui.mesh.mesh_card.network_addresses"], "Network addresses");
	assert.equal(en["ui.mesh.mesh_card.advertised"], "advertised");
	assert.equal(en["ui.mesh.mesh_card.last_status_frame"], "Last status frame");
	assert.equal(en["ui.mesh.mesh_card.never"], "never");
	assert.equal(en["ui.mesh.mesh_approvals_tray.deny"], "Deny");
	assert.equal(en["ui.mesh.mesh_approvals_tray.abandon"], "Abandon");
	assert.equal(en["ui.mesh.mesh_approvals_tray.stop"], "Stop");
	assert.equal(
		en["ui.mesh.mesh_approvals_tray.settled_approvals"],
		"Settled approvals",
	);
	let restoreLocale = () => {};
	try {
		/*
		 * Synthetic locale: this arm proves per-key English fallback for ABSENT
		 * messages. Using `fr` coupled the assertion to what fr happened to ship;
		 * tranche 2 legitimately added these keys and expired that premise.
		 * `withAbsentLocale` is the shared form of that probe, so a future
		 * tranche cannot expire it again.
		 */
		restoreLocale = withAbsentLocale(mesh, {
			"ui.mesh.mesh_reach.no_answer": "Fixture no answer",
		});
		assert.equal(mesh.reachWords("unanswered"), "Fixture no answer");
		for (const count of [0, 1, 21, 1000]) {
			assert.equal(
				mesh.t("ui.mesh.mesh_graph.network_count", { count }),
				`${count} ${count === 1 ? "network" : "networks"}`,
			);
			assert.equal(
				mesh.t("ui.mesh.mesh_approvals_tray.waiting_count", { count }),
				`${count} waiting`,
			);
			assert.equal(
				mesh.t("ui.mesh.mesh_node.show_all_conversations", { count }),
				`Show all ${count} conversations`,
			);
			assert.equal(
				mesh.t("ui.mesh.mesh_node.shown_conversations", {
					shown: count,
					total: count,
				}),
				`Showing ${count} of ${count} conversations`,
			);
			assert.equal(
				mesh.t("ui.mesh.mesh_node.memberships", { count }),
				`· ${count} networks`,
			);
			assert.equal(
				mesh.t("ui.mesh.mesh_graph.device_count", { count }),
				`${count} ${count === 1 ? "device" : "devices"}`,
			);
		}
	} finally {
		mesh.clearRegisteredCatalogues();
		restoreLocale();
	}
});

test("nullable counts preserve unknown versus zero and reject timestamp-shaped invalid counts", () => {
	for (const value of [
		null,
		undefined,
		-1,
		1.5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		"2",
	]) {
		assert.equal(mesh.nullableCount(value), null);
	}
	assert.equal(mesh.nullableCount(0), 0);
	assert.equal(mesh.nullableCount(2), 2);
	const [row] = mesh.sessionRows({
		sessions: [
			{
				id: "count-fixture",
				locality: "remote",
				owner_device: DEVICE_B,
				subagents_running: -2,
				subagents_queued: 1.5,
				waiting_on: 2,
				jobs_running: 0,
			},
		],
	});
	assert.equal(row.subagents_running, null);
	assert.equal(row.subagents_queued, null);
	assert.equal(row.waiting_on, 2);
	assert.equal(row.jobs_running, 0);
});

test("reach-state story neighbors distinguish suspect unanswered from not-attempted", () => {
	const oldLaptop = {
		state: "suspect",
		suspect: true,
		reachable: false,
		reason: "no route to it",
		sessionCount: null,
		lastSeenAt: 100,
	};
	assert.equal(mesh.deviceReach(oldLaptop), "unanswered");
	assert.equal(
		mesh.conversationsLinkDown(oldLaptop, 340),
		"Link down · no route to it · last seen 4m ago",
	);
	const buildBox = {
		...oldLaptop,
		state: "unreachable",
		suspect: false,
		reason: mesh.NOT_ATTEMPTED_SENTENCES[0],
	};
	assert.equal(mesh.deviceReach(buildBox), "not-attempted");
	assert.match(mesh.conversationsLinkDown(buildBox, 340), /^not asked/);
	assert.doesNotMatch(mesh.conversationsLinkDown(buildBox, 340), /Link down/);
	const unknown = { ...buildBox, reason: "" };
	assert.equal(mesh.deviceReach(unknown), "unknown");
	assert.equal(mesh.conversationsLinkDown(unknown, 340), "unknown");
});

// This fixture proves client -> real loopback HTTP -> response/error mapping only.
// It is NOT the production backend, signature verification or credential side effects.
test("typed client crosses synthetic loopback HTTP for approve, retry and refusal", async () => {
	const raw = finiteShareCapture();
	const calls = [];
	let state = "requested";
	let applyRefusal = null;
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const posted = JSON.parse(body);
		calls.push({ path: req.url, body: posted });
		res.setHeader("Content-Type", "application/json");
		const exact =
			posted.operation === raw.typed_approval.operation &&
			posted.request_digest === REQUEST_DIGEST &&
			posted.disclosure_digest === DISCLOSURE_DIGEST &&
			Object.keys(posted).sort().join() ===
				"disclosure_digest,operation,request_digest";
		if (!exact) {
			res.writeHead(409);
			res.end(
				JSON.stringify({
					detail: {
						code: "credential_request_changed",
						message: "Synthetic digest mismatch.",
					},
				}),
			);
			return;
		}
		if (req.url.endsWith("/approve-credential")) {
			state = "failed";
			res.end(
				JSON.stringify({
					result: {
						state,
						signed: { ok: true },
						applied: {
							ok: false,
							code: "busy",
							retryable: true,
							reason: "Synthetic busy.",
							remedy: "Retry.",
						},
					},
				}),
			);
		} else if (req.url.endsWith("/apply-credential")) {
			if (applyRefusal) {
				res.writeHead(409);
				res.end(JSON.stringify({ detail: applyRefusal }));
				return;
			}
			state = "connected";
			res.end(JSON.stringify({ result: { state, applied: { ok: true } } }));
		} else {
			res.writeHead(404);
			res.end("{}");
		}
	});
	const previousWindow = globalThis.window;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const base = `http://127.0.0.1:${server.address().port}`;
		globalThis.window = {
			api: {
				desktop: {
					request: async (request) => {
						const ep = contractRuntime.desktopEndpoint(request);
						const response = await fetch(base + ep.path, {
							method: ep.method,
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(ep.body),
						});
						return { status: response.status, body: await response.json() };
					},
				},
			},
		};
		const [row] = mesh.approvalRows([raw]);
		const request = mesh.approvalDecisionRequest(row, "approve", ON);
		const answer = await mesh.desktopResult(request);
		assert.equal(state, "failed");
		const refusal = mesh.approvalRefusal(mesh.unappliedPhase(answer));
		assert.equal(refusal.retryable, true);
		const failed = {
			...row,
			state,
			typed: {
				...row.typed,
				applyOutcome: {
					code: "busy",
					retryable: true,
					reason: "Synthetic busy.",
					remedy: "Retry.",
				},
			},
		};
		const retryRequest = mesh.approvalDecisionRequest(failed, "apply", ON);
		// A pre-apply 409 has no opinion on retryability: keep the stored receipt.
		applyRefusal = { code: "store_busy", message: "Synthetic store busy." };
		await assert.rejects(mesh.desktopResult(retryRequest), (error) => {
			const latest = mesh.approvalRefusal(error);
			assert.equal(error.status, 409);
			assert.equal(latest.sentence, "Synthetic store busy.");
			assert.equal(latest.retryable, undefined);
			assert.equal(
				mesh.canRetryCredentialApply(failed, ON, latest.retryable),
				true,
			);
			return true;
		});
		// An apply-phase 409 is authoritative, even while the stored busy receipt
		// remains unchanged (the backend can refuse before writing a new receipt).
		applyRefusal = {
			code: "finite_subject_mismatch",
			message: "Synthetic key changed.",
			apply_outcome: {
				code: "finite_subject_mismatch",
				retryable: false,
				reason: "Synthetic key changed.",
				remedy: "Request a new card.",
			},
		};
		await assert.rejects(mesh.desktopResult(retryRequest), (error) => {
			const latest = mesh.approvalRefusal(error);
			assert.equal(error.status, 409);
			assert.equal(latest.retryable, false);
			assert.equal(
				mesh.canRetryCredentialApply(failed, ON, latest.retryable),
				false,
			);
			assert.equal(
				mesh.approvalDecisionRequest(failed, "apply", ON, latest.retryable),
				null,
			);
			return true;
		});
		assert.equal(
			state,
			"failed",
			"both refused HTTP retries leave synthetic state unchanged",
		);
		applyRefusal = null;
		await mesh.desktopResult(
			mesh.approvalDecisionRequest(failed, "apply", ON, refusal.retryable),
		);
		assert.equal(state, "connected");
		assert.equal(calls[0].path.endsWith("/approve-credential"), true);
		assert.equal(calls[1].path.endsWith("/apply-credential"), true);
		assert.deepEqual(calls[0].body, calls[1].body);
		await assert.rejects(
			mesh.desktopResult({
				...request,
				requestDigest: `sha256:${"0".repeat(64)}`,
			}),
			(error) =>
				error.code === "credential_request_changed" &&
				error.message === "Synthetic digest mismatch.",
		);
		assert.equal(
			state,
			"connected",
			"refused echo leaves synthetic side effect unchanged",
		);
		assert.equal(
			calls.some((c) => c.path.endsWith("/approve")),
			false,
		);
	} finally {
		if (previousWindow === undefined)
			Reflect.deleteProperty(globalThis, "window");
		else globalThis.window = previousWindow;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("typed fixture lane covers signable/refused/settled assurance and stateful writes", () => {
	const stories = readFileSync(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
		"utf8",
	);
	for (const name of [
		"Pending",
		"Inheritance",
		"Empty",
		"Settled",
		"Multiple",
		"Expanded",
		"Refused",
		"Loading",
		"Signing",
		"RetryFlow",
		"PermanentRefusal",
		"FailedOpen",
		"ApprovedOpen",
	]) {
		assert.ok(stories.includes(`export const TypedCredential${name}`), name);
	}
	assert.ok(stories.includes('request.op === "approvals.approveCredential"'));
	assert.ok(stories.includes('request.op === "approvals.applyCredential"'));
	assert.ok(stories.includes("credential_approvals: 1"));
	assert.ok(stories.includes("request.requestDigest !== typed.request_digest"));
	assert.ok(stories.includes('row.state = failure ? "failed" : "connected"'));
});

// The shipped query policy retries mutations once. This decision MUST override
// it: a signed-but-unapplied result cannot silently replay the human's signature.
test("credential decisions never replay under production mutation retry defaults", async () => {
	assert.equal(mesh.defaultQueryOptions.mutations.retry, 1);
	const client = new mesh.QueryClient({
		defaultOptions: mesh.defaultQueryOptions,
	});
	const previousWindow = globalThis.window;
	let calls = 0;
	globalThis.window = {
		api: {
			desktop: {
				request: async () => {
					calls++;
					return calls === 1
						? {
								status: 200,
								body: {
									result: {
										signed: { ok: true },
										applied: {
											ok: false,
											code: "busy",
											retryable: true,
											reason: "Another change was in progress.",
											remedy: "Try again.",
										},
									},
								},
							}
						: {
								status: 409,
								body: {
									detail: {
										code: "approval_decision_conflict",
										message: "Already signed.",
									},
								},
							};
				},
			},
		},
	};
	try {
		const [row] = mesh.approvalRows([finiteShareCapture()]);
		const mutation = client
			.getMutationCache()
			.build(client, mesh.meshApprovalDecisionOptions());
		await assert.rejects(
			mutation.execute({
				approvalId: row.approvalId,
				decision: "approve",
				request: mesh.approvalDecisionRequest(row, "approve", ON),
			}),
			(error) => {
				assert.equal(mesh.approvalRefusal(error).code, "busy");
				return true;
			},
		);
		assert.equal(
			calls,
			1,
			"no automatic approveCredential replay overwrites the apply outcome",
		);
	} finally {
		client.clear();
		if (previousWindow === undefined)
			Reflect.deleteProperty(globalThis, "window");
		else globalThis.window = previousWindow;
	}
});

test("signed unapplied credentials remain live and consent facts stay visible", () => {
	for (const state of ["approved", "failed"]) {
		const [row] = mesh.approvalRows([finiteShareCapture({ state })]);
		assert.equal(mesh.isAttentionApproval(row), true);
		const visible = mesh.credentialVisibleConsequences(row);
		assert.ok(visible.includes("Any session on studio-mini"));
		assert.ok(visible.includes("until you revoke"));
		assert.ok(visible.includes("Future sign-ins are not shared"));
	}
	for (const state of ["requested", "connected", "denied", "expired"]) {
		const [row] = mesh.approvalRows([finiteShareCapture({ state })]);
		assert.equal(mesh.isAttentionApproval(row), false);
	}
	assert.equal(
		mesh.approvalAnswerWindowLabel(1600, 1000),
		"Answer within 10 minutes",
	);
	assert.equal(mesh.approvalAnswerWindowLabel(1000, 1000), null);
	const source = readFileSync(
		"src/renderer/src/features/mesh/mesh-approvals-tray.tsx",
		"utf8",
	);
	assert.ok(source.includes('data-tour-tag="mesh-approval-critical-facts"'));
	assert.ok(
		source.includes("<output") && source.includes('aria-live="polite"'),
	);
	assert.ok(source.includes("aria-describedby="));
	assert.ok(source.includes("max-h-48 overflow-auto"));
});

test("pre-capture fixes preserve legacy hints, live deadlines and isolated refusal fields", () => {
	const source = readFileSync(
		"src/renderer/src/features/mesh/mesh-approvals-tray.tsx",
		"utf8",
	);
	assert.ok(source.includes("!row.typed &&"));
	assert.ok(source.includes('"ui.mesh.approval.approved_apply_hint"'));
	assert.ok(source.includes("!permanentOutcome &&"));
	assert.ok(source.includes('<bdi dir="auto"'));
	const previous = mesh.currentLocale();
	try {
		mesh.setLocale("ur");
		const parts = mesh.namedApprovalRefusalParts(
			"worker {reason}",
			"Backend refused. {request}",
		);
		assert.deepEqual(
			parts.filter((p) => p.kind !== "literal"),
			[
				{ kind: "request", text: "worker {reason}" },
				{ kind: "reason", text: "Backend refused. {request}" },
			],
		);
	} finally {
		mesh.setLocale(previous);
	}
	const stories = readFileSync(
		"src/renderer/src/features/mesh/mesh-page.stories.tsx",
		"utf8",
	);
	const legacy = stories.slice(
		stories.indexOf("export const CredentialApprovedDetails"),
		stories.indexOf("export const CredentialMultiple"),
	);
	assert.ok(legacy.includes('"Approved, but not applied yet."'));
	assert.ok(legacy.includes('["Shared", "Denied", "Expired"]'));
});

test("refusal delivery focuses once or announces without stealing focus", () => {
	const dom = new JSDOM(
		'<!doctype html><button id="origin">Approve</button><button id="next">Next</button><p id="refusal" tabindex="-1">Refused</p>',
	);
	try {
		const document = dom.window.document;
		const origin = document.getElementById("origin");
		const next = document.getElementById("next");
		const refusalTarget = document.getElementById("refusal");
		const sentence = "This request was refused.";
		origin.focus();
		const focused = mesh.deliverApprovalRefusal({
			document,
			origin,
			target: refusalTarget,
			refusalTarget,
			allowFocus: true,
			sentence,
		});
		assert.equal(document.activeElement, refusalTarget);
		assert.deepEqual(
			focused,
			{ focused: true, announcement: "" },
			"focus and live announcement must not both speak the sentence",
		);
		// A refetch keeps the same focused refusal: no fallback announcement.
		assert.equal(
			mesh.deliverApprovalRefusal({
				document,
				origin: null,
				target: null,
				refusalTarget,
				allowFocus: false,
				sentence,
			}).announcement,
			"",
		);
		// User moved elsewhere while RPC was pending: keep their focus, announce.
		next.focus();
		assert.deepEqual(
			mesh.deliverApprovalRefusal({
				document,
				origin,
				target: refusalTarget,
				refusalTarget,
				allowFocus: true,
				sentence,
			}),
			{ focused: false, announcement: sentence },
		);
		assert.equal(document.activeElement, next);
		// Conflict/expiry removed the owning card; handoff goes to another control.
		origin.focus();
		refusalTarget.remove();
		assert.deepEqual(
			mesh.deliverApprovalRefusal({
				document,
				origin,
				target: next,
				refusalTarget: null,
				allowFocus: true,
				sentence,
			}),
			{ focused: false, announcement: sentence },
		);
		assert.equal(document.activeElement, next);
		// Attempting to focus a disconnected paragraph is not successful delivery.
		origin.focus();
		assert.deepEqual(
			mesh.deliverApprovalRefusal({
				document,
				origin,
				target: refusalTarget,
				refusalTarget,
				allowFocus: true,
				sentence,
			}),
			{ focused: false, announcement: sentence },
		);
	} finally {
		dom.window.close();
	}
});

test("Urdu request starting with a Latin device retains locale direction", () => {
	const previous = mesh.currentLocale();
	try {
		mesh.setLocale("ur");
		const request = mesh.t("ui.mesh.approval.head_inheritance", {
			device: "mac-mini",
			provider: "GitHub",
			account: "acct-42",
		});
		assert.ok(
			/*
			 * The head opens with the device in an FSI...PDI isolate: for an RTL
			 * catalogue the render path wraps every plain-spliced Latin-led value
			 * (`src/i18n/bidi.ts`), so `mac-mini` cannot drag the Urdu sentence
			 * around it. That wrapper is product behaviour, so it is asserted
			 * exactly rather than stripped - a head that lost it is the regression.
			 */
			request.startsWith("\u2068mac-mini\u2069"),
			`the request head carries the isolated device: ${request}`,
		);
		const parts = mesh.namedApprovalRefusalParts(request, "Backend refused.");
		const requestPart = parts.find((part) => part.kind === "request");
		assert.equal(requestPart.text, request);
		assert.equal(
			mesh.approvalRefusalPartDirection(requestPart.kind, "rtl"),
			"rtl",
		);
		assert.equal(mesh.approvalRefusalPartDirection("reason", "rtl"), "auto");
		assert.equal(mesh.approvalRefusalPartDirection("request", "ltr"), "ltr");
	} finally {
		mesh.setLocale(previous);
	}
	assert.equal(
		mesh.approvalAnswerWindowLabel(1600, 1000),
		"Answer within 10 minutes",
	);
	assert.equal(
		mesh.approvalAnswerWindowLabel(1600, 1000, true),
		"This card expires in 10 minutes",
	);
});

test("request direction distinguishes backend summaries from catalogue heads", () => {
	const [legacy] = mesh.approvalRows([
		finiteShareCapture({
			typed_approval: undefined,
			summary: "Share an English backend login",
		}),
	]);
	assert.equal(mesh.approvalHeadUsesBackendSummary(legacy), true);
	assert.equal(
		mesh.approvalRefusalPartDirection(
			"request",
			"rtl",
			mesh.approvalHeadUsesBackendSummary(legacy),
		),
		"auto",
	);
	const [typed] = mesh.approvalRows([finiteShareCapture()]);
	assert.equal(
		mesh.approvalHeadUsesBackendSummary(typed),
		false,
		"typed localized head takes priority over legacy summary",
	);
	assert.equal(
		mesh.approvalRefusalPartDirection(
			"request",
			"rtl",
			mesh.approvalHeadUsesBackendSummary(typed),
		),
		"rtl",
	);
});

test(
	"tray coordinates focus and announcement across settle and refetch",
	{ timeout: 5000 },
	async () => {
		// Existing jsdom/React only; stub visual primitives, NOT the tray/effects or
		// delivery helpers. This is DOM scheduling proof, not a browser/AT capture.
		const dom = new JSDOM(
			'<!doctype html><div id="root"></div><button id="elsewhere">Elsewhere</button>',
			{ pretendToBeVisual: true },
		);
		const channels = [];
		const NativeMessageChannel = globalThis.MessageChannel;
		let renderCount = 0;
		const globals = {
			__meshTrayRenderGuard: () => {
				renderCount++;
				assert.ok(
					renderCount <= 20,
					"tray exceeded 20 renders in one test transition",
				);
			},
			MessageChannel: class extends NativeMessageChannel {
				constructor() {
					super();
					channels.push(this);
				}
			},
			window: dom.window,
			document: dom.window.document,
			navigator: dom.window.navigator,
			HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element,
			Node: dom.window.Node,
			MutationObserver: dom.window.MutationObserver,
			CSS: { escape: (value) => value },
			IS_REACT_ACT_ENVIRONMENT: true,
		};
		const previous = new Map(
			Object.keys(globals).map((key) => [
				key,
				Object.getOwnPropertyDescriptor(globalThis, key),
			]),
		);
		for (const [key, value] of Object.entries(globals))
			Object.defineProperty(globalThis, key, {
				configurable: true,
				writable: true,
				value,
			});
		let root;
		let mounted;
		try {
			const result = await build({
				stdin: {
					contents: `
				export { MeshApprovalsTray } from "./src/renderer/src/features/mesh/mesh-approvals-tray";
				export { approvalRows } from "./src/renderer/src/features/mesh/mesh-approvals";
				export { setLocale } from "./src/i18n";
				export { createElement, act } from "react";
				export { createRoot } from "react-dom/client";
			`,
					resolveDir: process.cwd(),
				},
				bundle: true,
				write: false,
				format: "esm",
				platform: "node",
				jsx: "automatic",
				mainFields: ["module", "main"],
				conditions: ["import"],
				alias: { "@shared": "./src/renderer/src/shared" },
				plugins: [
					{
						name: "dom-primitives",
						setup(builder) {
							// Count REAL tray renders, including internal effect-triggered renders.
							// This injection is test-only and cannot ship in production source.
							builder.onLoad(
								{ filter: /mesh-approvals-tray\.tsx$/ },
								(args) => ({
									loader: "tsx",
									contents: readFileSync(args.path, "utf8").replace(
										"const busy = pending !== null;",
										"globalThis.__meshTrayRenderGuard(); const busy = pending !== null;",
									),
								}),
							);
							builder.onResolve(
								{ filter: /^@shared\/components\/ui(?:\/disclosure)?$/ },
								(args) => ({ path: args.path, namespace: "dom-primitives" }),
							);
							builder.onLoad(
								{ filter: /.*/, namespace: "dom-primitives" },
								() => ({
									resolveDir: process.cwd(),
									loader: "tsx",
									contents: `
					import {useState} from "react";
					export function Button({variant,size,children,...props}){return <button {...props}>{children}</button>}
					export function Skeleton(props){return <div {...props} />}
					export function Input({inputSize,...props}){return <input {...props} />}
					export function Checkbox({checked,onCheckedChange,...props}){return <button role="checkbox" aria-checked={checked} onClick={()=>onCheckedChange?.(!checked)} {...props} />}
					export function Disclosure({summary,children,open,onOpenChange}){
						const [local,setLocal]=useState(false);const expanded=open??local;
						return <section><button onClick={()=>{setLocal(!expanded);onOpenChange?.(!expanded)}}>{summary}</button>{expanded&&children}</section>
					}
				`,
								}),
							);
						},
					},
				],
			});
			mounted = await import(
				`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
			);
			mounted.setLocale("en");
			root = mounted.createRoot(dom.window.document.getElementById("root"));
			const row = () =>
				mounted.approvalRows([
					finiteShareCapture(
						{ state: "failed" },
						{
							signable_here: false,
							apply_outcome: {
								code: "busy",
								retryable: true,
								reason: "Busy.",
								remedy: "Try again.",
							},
						},
					),
				])[0];
			let props = {
				rows: [row()],
				error: null,
				pending: null,
				refusal: null,
				onDecide: () => {},
				onRetry: () => {},
				nowSeconds: 1000,
				credentialApprovals: true,
			};
			const render = async () => {
				renderCount = 0;
				await mounted.act(async () =>
					root.render(mounted.createElement(mounted.MeshApprovalsTray, props)),
				);
				assert.ok(
					renderCount > 0 && renderCount <= 20,
					"expected bounded tray render",
				);
			};
			const start = async () => {
				props = { ...props, rows: [row()], pending: null, refusal: null };
				await render();
				const button = [...document.querySelectorAll("button")].find(
					(button) => button.textContent === "Try again",
				);
				button.focus();
				await mounted.act(async () => button.click());
				props = {
					...props,
					pending: { approvalId: props.rows[0].approvalId, decision: "apply" },
				};
				await render();
			};
			await start();
			const refusal = {
				approvalId: props.rows[0].approvalId,
				code: "busy",
				sentence: "The apply was refused.",
				retryable: true,
			};
			props = { ...props, rows: [row()], pending: null, refusal };
			await render();
			const announcement = () =>
				document.querySelector('[data-tour-tag="mesh-approval-announcement"]')
					.textContent;
			assert.equal(
				document.activeElement.getAttribute("data-tour-tag"),
				"mesh-approval-refusal",
			);
			assert.equal(
				announcement(),
				"",
				"focus effect must run before announcement effect",
			);
			// Same event, card leaves on refetch: content identity retains delivery.
			props = { ...props, rows: [{ ...props.rows[0], state: "expired" }] };
			await render();
			assert.equal(
				announcement(),
				"",
				"refetch must not reannounce an already focused refusal",
			);
			await start();
			const elsewhere = document.getElementById("elsewhere");
			elsewhere.focus();
			props = {
				...props,
				rows: [row()],
				pending: null,
				refusal: { ...refusal },
			};
			await render();
			assert.equal(document.activeElement, elsewhere);
			assert.equal(
				announcement(),
				refusal.sentence,
				"preserved user focus requires the polite fallback",
			);
			// Same-tick success: onDecide replaces the row immediately and NEVER
			// renders pending. Focus must still land on closed history.
			const requested = () => mounted.approvalRows([finiteShareCapture()])[0];
			const renderInstant = () =>
				root.render(mounted.createElement(mounted.MeshApprovalsTray, props));
			props = {
				...props,
				rows: [requested()],
				pending: null,
				refusal: null,
				onDecide: () => {
					props = {
						...props,
						rows: [{ ...props.rows[0], state: "connected" }],
					};
					renderInstant();
				},
			};
			await render();
			const approve = () =>
				[...document.querySelectorAll("button")].find(
					(button) => button.textContent === "Approve",
				);
			approve().focus();
			await mounted.act(async () => approve().click());
			assert.equal(
				document.activeElement.textContent.startsWith("Settled approvals"),
				true,
				"same-tick success focuses history without a pending frame",
			);
			// With another requested card, focus its summary: repeated Enter cannot consent.
			let immediateDecisions = 0;
			const second = { ...requested(), approvalId: "ap_7f3k9m2q8r6t" };
			props = {
				...props,
				rows: [requested(), second],
				onDecide: () => {
					immediateDecisions++;
					props = {
						...props,
						rows: [{ ...props.rows[0], state: "connected" }, second],
					};
					renderInstant();
				},
			};
			await render();
			approve().focus();
			await mounted.act(async () => approve().click());
			assert.equal(
				document.activeElement
					.closest("[data-approval-id]")
					.getAttribute("data-approval-id"),
				second.approvalId,
			);
			assert.equal(
				document.activeElement.getAttribute("data-tour-tag"),
				"mesh-approval-summary",
			);
			assert.equal(immediateDecisions, 1);
			await mounted.act(async () =>
				document.activeElement.dispatchEvent(
					new dom.window.KeyboardEvent("keydown", {
						key: "Enter",
						code: "Enter",
						repeat: true,
						bubbles: true,
					}),
				),
			);
			assert.equal(
				immediateDecisions,
				1,
				"repeated Enter on the next summary cannot decide card B",
			);
			// Already-approved neighbours still receive their explicit apply control.
			const attention = { ...row(), approvalId: second.approvalId };
			props = {
				...props,
				rows: [requested(), attention],
				onDecide: () => {
					props = {
						...props,
						rows: [{ ...props.rows[0], state: "connected" }, attention],
					};
					renderInstant();
				},
			};
			await render();
			approve().focus();
			await mounted.act(async () => approve().click());
			assert.equal(document.activeElement.textContent, "Try again");
			// Same-tick refusal keeps focus on its outcome rather than another control.
			props = {
				...props,
				rows: [requested()],
				refusal: null,
				onDecide: () => {
					props = { ...props, rows: [row()], refusal: { ...refusal } };
					renderInstant();
				},
			};
			await render();
			approve().focus();
			await mounted.act(async () => approve().click());
			assert.equal(
				document.activeElement.getAttribute("data-tour-tag"),
				"mesh-approval-refusal",
			);
			assert.equal(announcement(), "");
			// An expanded settled failed legacy card can have controls, but is NOT
			// the next live card. Completing the only live card must focus its toggle.
			const history = {
				...row(),
				approvalId: "ap_7f3k9m2q8r7v",
				typed: undefined,
			};
			props = {
				...props,
				rows: [requested(), history],
				refusal: null,
				onDecide: () => {
					props = {
						...props,
						rows: [{ ...props.rows[0], state: "connected" }, history],
					};
					renderInstant();
				},
			};
			await render();
			const toggle = [...document.querySelectorAll("button")].find((button) =>
				button.textContent.startsWith("Settled approvals"),
			);
			await mounted.act(async () => toggle.click());
			approve().focus();
			await mounted.act(async () => approve().click());
			assert.equal(
				document.activeElement,
				toggle,
				"expanded history controls cannot capture next-live focus",
			);
			// A stale same-card refusal at click time is not completion of a new try.
			const unchanged = row();
			props = {
				...props,
				rows: [unchanged],
				refusal: { ...refusal, submittedAt: 100 },
				onDecide: () => {},
			};
			await render();
			const retry = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			retry.focus();
			await mounted.act(async () => retry.click());
			props = { ...props, refusal: { ...props.refusal } };
			await render();
			assert.ok(
				document.activeElement === retry,
				"unrelated rerender with old refusal must wait",
			);
			props = {
				...props,
				refusal: {
					...refusal,
					submittedAt: 101,
					sentence: "A new attempt was refused.",
				},
			};
			await render();
			assert.equal(
				document.activeElement.getAttribute("data-tour-tag"),
				"mesh-approval-refusal",
				"new refusal completes the armed attempt",
			);

			// Permanent apply outcomes have no misleading 'yet' or countdown.
			const permanent = row();
			permanent.typed.applyOutcome = {
				code: "finite_subject_mismatch",
				retryable: false,
				reason: "Cannot apply.",
				remedy: "Request a new card.",
			};
			props = { ...props, rows: [permanent], refusal: null };
			await render();
			const permanentCard = document.querySelector(
				'[data-tour-tag="mesh-approval-card"]',
			);
			assert.ok(permanentCard.textContent.includes("Couldn't be applied"));
			assert.equal(
				permanentCard.textContent.includes("This card expires"),
				false,
			);
			// Typed inheritance cannot leak its old terminal remedy when no message exists.
			const malformed = mounted.approvalRows([
				finiteShareCapture(
					{
						what: { credential_inheritance: {} },
						approve_remedy: "Run a terminal command",
					},
					{ signable_here: false, refusal_message: "", disclosure: null },
				),
			])[0];
			props = { ...props, rows: [malformed], refusal: null };
			await render();
			assert.ok(
				document
					.querySelector('[data-tour-tag="mesh-approval-card"]')
					.textContent.includes("This request can't be shown safely here"),
			);
			assert.equal(
				document
					.querySelector('[data-tour-tag="mesh-approval-card"]')
					.textContent.includes("terminal"),
				false,
			);
		} finally {
			if (root) await mounted.act(async () => root.unmount());
			dom.window.close();
			for (const channel of channels) {
				channel.port1.close();
				channel.port2.close();
			}
			for (const [key, descriptor] of previous) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	},
);
