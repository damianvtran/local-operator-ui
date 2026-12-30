import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { relative, resolve } from "node:path";
import { after } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/* Reuses reviewer e5's exact corrected rollback witness (retained entry
 * 4db25e80537b4f6b8bf1652667d2c7a5), based on the 7cf4626d51 fixture.
 * Page, auth/user query, membership, commissionAccountRead, API parsers and
 * shipped singleton QueryClient are REAL. Only preload transport and unrelated
 * sidebar decoration are fixtures. No optimistic-send implementation is added.
 * Controlled transport proves app-code isolation, not native/JWT atomic reads. */
const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;

/*
 * THE DESKTOP BRIDGE, INERT. The page mounts the shared composer, whose mount
 * registers the global dictation chord (`use-speech-to-text-manager.ts` reads
 * `window.electron.ipcRenderer`), so a DOM probe needs the preload surface to
 * exist. A call that answers nothing is the honest stand-in for a bridge this rig
 * does not have - `agents-composer-mount.test.mjs` states the same stub.
 */
dom.window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => ({}),
	},
};
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
for (const name of [
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"MutationObserver",
	"DocumentFragment",
	"CustomEvent",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"HTMLButtonElement",
	/* Radix menus read these globals while opening and positioning. */
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
])
	globalThis[name] = dom.window[name];
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.DOMRect ??= dom.window.DOMRect;
dom.window.Element.prototype.hasPointerCapture ??= () => false;
dom.window.Element.prototype.setPointerCapture ??= () => {};
dom.window.Element.prototype.releasePointerCapture ??= () => {};
globalThis.getComputedStyle = dom.window.getComputedStyle;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());
const SIDEBAR = /chat\/components\/chat-sidebar$/;
const ANY = /.*/;
const SOURCE = /\/src\/.*\.(?:tsx?|json)$/;
const laneSource = resolve(
	"src/renderer/src/features/team-bridge/team-bridge-pending-sends.ts",
);
// Re-pinned when `PendingSend` gained its captured `mentions` field (a type-only
// import and property; the lane code the observer hooks is unchanged).
const laneHash =
	"16ba46b7d74205a219b0d19c9b86297aa485a31fc1a7261b1757d4f598e529d6";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const laneAttempts = [];
let laneObserverError = false;
let laneLoads = 0;
let transformedLaneHash;
// Keep the exact job promise even when auth revocation clears its lane map.
// Observers cannot alter the job or expose lane keys, errors or message data.
// Adding observers can still change microtask order; this is instrumented proof.
globalThis[Symbol.for("teamBridgeTestTrackLane")] = (run) => {
	try {
		const attempt = { id: laneAttempts.length + 1, run, state: "pending" };
		laneAttempts.push(attempt);
		void run
			.then(
				() => {
					attempt.state = "fulfilled";
				},
				() => {
					attempt.state = "rejected";
				},
			)
			.catch(() => {
				laneObserverError = true;
			});
	} catch {
		laneObserverError = true;
	}
};
const role = readFileSync(
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"utf8",
).match(/export const rowCurrent =\s*("[^"]+")/)?.[1];
assert.ok(role);
const bundle = await build({
	stdin: {
		contents: `import React from 'react';
 import {Link,useNavigate} from 'react-router-dom';
 import {useRadientUserQuery} from './src/renderer/src/shared/hooks/use-radient-user-query';
 import {useTeamBridgeNavItem} from './src/renderer/src/features/team-bridge/team-bridge-nav';
 export {commissionAccountRead,radientUserKeys} from './src/renderer/src/shared/hooks/use-radient-user-query';
 export {queryClient} from './src/renderer/src/shared/api/query-client';
 export {TeamBridgeApi} from './src/renderer/src/shared/api/local-operator/team-bridge-api';
 export {desktopRequestSchema, desktopEndpoint} from './src/shared/desktop-contract';
 export function AuthPrincipal({receiptNav}){const auth=useRadientUserQuery();const nav=useTeamBridgeNavItem(true);const attention=nav?.attention??0;const output=React.createElement('output',{'data-nav-attention':true},String(attention));return React.createElement(React.Fragment,null,React.createElement('output',{'data-auth-principal':auth.user?.account?.id??'unresolved'},auth.user?.account?.id??'unresolved'),receiptNav&&nav?React.createElement(Link,{to:nav.path,'aria-label':attention?nav.attentionName(attention):nav.label,'data-nav-receipt':true},output):output);}
 export {recorded as toasts, recordedOptions as toastOptions, dismissed as toastDismissals} from 'sonner';
 export {TeamBridgePage} from './src/renderer/src/features/team-bridge/team-bridge-page';
 import {useTeamBridgeNotifications} from './src/renderer/src/features/team-bridge/use-team-bridge-notifications';
 export function ShellWatcher(){const navigate=useNavigate();useTeamBridgeNotifications(true,navigate);return null;}
 export {teamBridgeKeys} from './src/renderer/src/features/team-bridge/use-team-bridge';
 export {organizationOptions} from './src/renderer/src/features/team-bridge/team-bridge-model';
 export {writeViewMemory} from './src/renderer/src/features/team-bridge/team-bridge-view-memory';
 export {teamBridgeOpeningLanding} from './src/renderer/src/features/team-bridge/team-bridge-landing';
 export {teamBridgeViewingConversation} from './src/renderer/src/features/team-bridge/team-bridge-viewing';
 export {resetTeamBridgePrefetch} from './src/renderer/src/features/team-bridge/team-bridge-prefetch';
 export {QueryClient,QueryClientProvider} from '@tanstack/react-query';
 export {MemoryRouter, useLocation} from 'react-router-dom';
 export {usePendingSends, resetPendingSendsForTest} from './src/renderer/src/features/team-bridge/team-bridge-pending-sends';
 export {resetHeldRailScrollForTest} from './src/renderer/src/features/team-bridge/team-bridge-rail-scroll';
 export {LeftSidebarHostContext} from './src/renderer/src/shared/components/navigation/left-sidebar-host';
 export {stageMentions, stagedMentions} from './src/renderer/src/features/team-bridge/mentions/mention-outbox';
 export {requestTeamBridgeComposerFocus, teamBridgeComposerFocusPending, clearTeamBridgeComposerFocusRequest} from './src/renderer/src/features/team-bridge/team-bridge-composer-focus';
 export {handCaretToComposer} from './src/renderer/src/features/chat/composer-caret';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	external: ["@tanstack/react-query", "react", "react-dom"],
	// Vite's `import.meta.env` is read at IMPORT time by the app's config loader,
	// which the shared composer's chain pulls in (`load-config.ts`): bundling for
	// node leaves it undefined and the module throws before a single assertion runs
	// (`browser-chrome.test.mjs` records the same trap). The URL is dead on purpose.
	define: { "import.meta.env": "__viteEnv" },
	/*
	 * CJS output supplies `require` itself and Module._compile wraps this text as
	 * CJS. An ESM `import` banner therefore makes Node 24 classify the whole
	 * generated file as ESM, so `module.exports` throws before any assertions run.
	 * Only Vite's env shim belongs here.
	 */
	banner: { js: "const __viteEnv = {};" },
	// The page mounts the SHARED composer now, which pulls the brand mark (.png).
	// Bundling it keeps this container probe on the real component tree; a `dataurl`
	// rather than a file keeps the fixture asset-free.
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	tsconfig: "tsconfig.app.json",
	write: false,
	metafile: true,
	plugins: [
		{
			name: "unrelated-boundaries",
			setup(b) {
				// Exact, isolated RED control: compile only changed source files from the
				// original release ref; never replace files in this or another worktree.
				const baselineRef = process.env.TEAM_BRIDGE_AUTH_BASELINE;
				const baseline = new Map();
				if (baselineRef) {
					assert.equal(baselineRef, "39164868fc15bd7971a1df625ef99e53c209e08f");
					const git = (...args) =>
						execFileSync("git", args, { encoding: "utf8" });
					const paths = git("diff", "--name-only", baselineRef, "--", "src")
						.trim()
						.split("\n")
						.filter(Boolean);
					const baseFiles = new Set(
						git("ls-tree", "-r", "--name-only", baselineRef, "--", "src")
							.trim()
							.split("\n"),
					);
					for (const path of paths.filter((item) => baseFiles.has(item)))
						baseline.set(path, git("show", `${baselineRef}:${path}`));
				}
				// Compose baseline selection and the exact observer in ONE loader: an
				// earlier generic onLoad must not silently bypass the tracker.
				b.onLoad({ filter: SOURCE }, ({ path }) => {
					let contents = baseline.get(relative(process.cwd(), path));
					if (resolve(path) === laneSource) {
						laneLoads += 1;
						assert.equal(laneLoads, 1, "lane source must load exactly once");
						contents ??= readFileSync(path, "utf8");
						assert.equal(
							hash(contents),
							laneHash,
							"actual loaded lane source must match pinned bytes",
						);
						const needle = "\treturn run;\n}\n\n/** A draft lane";
						assert.equal(
							contents.split(needle).length,
							2,
							"lane hook must match exactly once",
						);
						contents = contents.replace(
							needle,
							`\tglobalThis[Symbol.for("teamBridgeTestTrackLane")](run);\n${needle}`,
						);
						transformedLaneHash = hash(contents);
					}
					if (contents === undefined) return;
					return {
						contents,
						loader: path.endsWith(".tsx")
							? "tsx"
							: path.endsWith(".json")
								? "json"
								: "ts",
					};
				});
				// sonner is the toast manager's one edge. The shipped manager (dedupe,
				// transport-text rewrite) runs for real and lands here, so a test can read
				// exactly what a person would be shown.
				b.onResolve({ filter: /^sonner$/ }, () => ({
					path: "sonner-recorder",
					namespace: "fixture",
				}));
				// OPT-IN (TEAM_BRIDGE_PLAIN_MENUS=1): Radix's dropdown costs ~330 s to OPEN
				// under jsdom (floating-ui + aria-hidden walks over the whole page), so a
				// suite that must click through a menu swaps in a plain-DOM one with the same
				// parts. It is an edge like the transport: the page, its handlers and the
				// dialogs they open are the shipped ones; only the popup's positioning is
				// replaced. The real menu is exercised in a browser (Storybook captures).
				if (process.env.TEAM_BRIDGE_PLAIN_MENUS === "1")
					b.onResolve({ filter: /components\/ui\/dropdown-menu$/ }, () => ({
						path: "plain-dropdown-menu",
						namespace: "fixture",
					}));
				b.onResolve({ filter: SIDEBAR }, () => ({
					path: "sidebar",
					namespace: "fixture",
				}));
				b.onLoad({ filter: ANY, namespace: "fixture" }, ({ path }) => ({
					loader: "js",
					contents:
						path === "sonner-recorder"
							? `export const recorded=[],recordedOptions=[],dismissed=[];
const push=(m,options)=>{recorded.push(String(m));recordedOptions.push(options);return options?.id??recorded.length;};
export const toast=Object.assign((m)=>push(m),{error:push,success:push,info:push,warning:push,loading:push,dismiss:(id)=>{dismissed.push(id);},message:push});
export const Toaster=()=>null;`
							: path === "plain-dropdown-menu"
								? `import React from "react";
const Ctx=React.createContext(null);
export const DropdownMenu=({children})=>{const [open,setOpen]=React.useState(false);return React.createElement(Ctx.Provider,{value:{open,setOpen}},children);};
export const DropdownMenuTrigger=({children,asChild})=>{const c=React.useContext(Ctx);const child=React.Children.only(children);return React.cloneElement(child,{onClick:(e)=>{child.props.onClick?.(e);c.setOpen(!c.open);}});};
export const DropdownMenuContent=({children})=>{const c=React.useContext(Ctx);return c.open?React.createElement("div",{role:"menu"},children):null;};
export const DropdownMenuItem=({children,onSelect,onClick})=>{const c=React.useContext(Ctx);return React.createElement("div",{role:"menuitem",onClick:(e)=>{onClick?.(e);onSelect?.(e);c.setOpen(false);}},children);};
const Pass=({children})=>React.createElement(React.Fragment,null,children);
const Radio=React.createContext(null);
export const DropdownMenuRadioGroup=({children,onValueChange})=>React.createElement(Radio.Provider,{value:onValueChange},children);
export const DropdownMenuRadioItem=({children,value,onSelect})=>{const pick=React.useContext(Radio);return React.createElement(DropdownMenuItem,{onSelect:(e)=>{onSelect?.(e);pick?.(value);}},children);};
export const DropdownMenuGroup=Pass,DropdownMenuPortal=Pass,DropdownMenuSub=Pass,DropdownMenuSubTrigger=Pass,DropdownMenuSubContent=Pass,DropdownMenuCheckboxItem=DropdownMenuItem,DropdownMenuLabel=Pass,DropdownMenuSeparator=()=>null,DropdownMenuShortcut=Pass;`
								: `export const rowCurrent=${role};`,
				}));
			},
		},
	],
});
assert.equal(laneLoads, 1, "the actual lane source must be instrumented once");
assert.ok(transformedLaneHash, "the transformed source must be identified");
assert.ok(
	Object.keys(bundle.metafile.inputs).some(
		(path) => resolve(path) === laneSource,
	),
	"bundle must include the intended lane source",
);
assert.ok(
	bundle.outputFiles[0].text.includes("teamBridgeTestTrackLane"),
	"bundle must contain the observer marker",
);
const laneBuildIdentity = {
	source: laneHash,
	transformed: transformedLaneHash,
	bundle: hash(bundle.outputFiles[0].text),
};
const compiled = new Module(
	`${process.cwd()}/scripts/pending-owner-container-runtime.cjs`,
);
compiled.filename = `${process.cwd()}/scripts/pending-owner-container-runtime.cjs`;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const ui = compiled.exports;
const now = "2026-10-23T12:00:00Z";
const person = (id) => ({
	account_id: id,
	kind: "human",
	display_label: id,
	state: "active",
	role: "member",
});
const conversation = (id = "bcv_shared") => ({
	id,
	tenant_id: "org_shared",
	kind: "group",
	name: "Shared thread",
	visibility: "private",
	agent_capable: false,
	status: "open",
	created_by: "acct_a",
	last_message_at: now,
	latest_seq: 0,
	members: [person("acct_a"), person("acct_b")],
	last_read_seq: 0,
	unread_count: 0,
	muted: false,
});
const reply = (result) => ({ status: 200, body: { result } });
/* The `attachments` mode's hub capability and its one 1x1 PNG (a drop yields a
   path; the send reads these bytes through `readFile` when it binds them). */
const IMAGE_CAPABILITY = {
	enabled: true,
	max_count: 4,
	max_bytes: 5 * 1024 * 1024,
	max_pixels: 16_777_216,
	mime_types: ["image/png", "image/jpeg"],
};
const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
let droppedSeq = 0;
const delay = () =>
	act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
async function until(predicate, label) {
	for (let i = 0; i < 150; i++) {
		if (predicate()) return;
		await delay();
	}
	assert.fail(`timed out: ${label}`);
}
/*
 * THE SHELL'S HOSTED COLUMN, opt-in (`hostedRail`). In the app the rail is
 * portaled into a host `div` the shell publishes through
 * `LeftSidebarHostContext`; the host is React state set by a ref callback, so
 * on the commit that mounts the route the host is still null and
 * `InLeftSidebarHost` renders NOTHING - the rail arrives a commit later. Leaving
 * the route unmounts the host with it, as the shell's swap does. A suite that
 * needs that first rail-less commit (QA round 1, Q2) asks for this; every other
 * suite keeps the inline rail it always had.
 */
function HostedRail({ children }) {
	const [host, setHost] = React.useState(null);
	const slot = React.useMemo(() => ({ host }), [host]);
	return React.createElement(
		ui.LeftSidebarHostContext.Provider,
		{ value: slot },
		React.createElement("div", { ref: setHost, "data-test-route-host": "" }),
		children,
	);
}
function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
/* INSTANT-OPEN OPTIONS (tb-instant-open). Every one of them defaults to the
 * behaviour the existing suites already rely on, so this fixture keeps proving
 * the same things for them:
 *   path        - the route the page mounts at; the default deep link is the
 *                 `?tenant=&conversation=` one, and a cold open omits both.
 *   tenants     - the hub's own tenant list. Two orgs by default; ONE is the
 *                 single-organization cold open the scope decision is about.
 *   memberships - the `GET /v1/me/memberships` rows (empty by default), e.g.
 *                 one marked `is_home` to model the default private org
 *                 (RFC v2.4 Amendment A).
 *   membershipsGate - holds that read open, so a test can observe the page
 *                 while the hub tenants are known and the default org is not
 *                 (agent review round 1, M1 on ui#1970).
 *   surfaceState- the hub's surface class, so an ineligible account can be
 *                 modelled (`A` is plan_required).
 *   seed        - runs after the shipped client is cleared and BEFORE the first
 *                 render, i.e. it primes exactly the cache a previously mounted
 *                 shell watcher would have left behind.
 *   waitReady   - false when the scenario holds the gate open on purpose.
 *   statusGate  - replaces the fixture's own null status gate, so a caller can
 *                 hold the eligibility verdict open from before the first render.
 *   statusState - the runtime's `state` ("ready" by default); with
 *   statusError   `statusError` ({ code }) it models a refused verdict such as
 *                 `unavailable` or a throttled `rate_limited` one.
 *   statusFor     `(request) => response` replaces the status answer outright,
 *                 e.g. a 503 transport refusal so a cached answer's background
 *                 refetch fails while its data stays in cache.
 *   sendMentions- advertises `team_bridge_send_mentions`, so the composer's
 *                 @-mentions are serialised onto the wire (off by default).
 *   attachments - advertises the hub's image capability and answers the
 *                 preload's file calls (`getPathForFile`, `readFile`) and the
 *                 media relay's upload, so a dropped picture takes the page's
 *                 REAL awaited picture path. Off by default: the other suites'
 *                 request shapes predate it. `fixture.mediaGate` holds the
 *                 upload open; `fixture.uploadStarts` counts
 *                 uploads begun and `fixture.uploads` each one answered.
 *   watcher     - also mounts the shell's notification watcher
 *                 (`useTeamBridgeNotifications`) beside the route, with the
 *                 preload `teamBridge` bridge the shell has (banners land in
 *                 `fixture.banners`). It owns the background warm of the
 *                 landing conversation. Off by default: no other suite expects
 *                 the watcher's reads.
 * The remaining holds are installed on the returned fixture by the scenario that
 * needs them: `fixture.listGate` (the conversation list) and `fixture.unreadGate`
 * (the account unread aggregate).
 */
async function mount({
	empty = false,
	lifecycle = null,
	path = null,
	initialEntries = null,
	tenants = null,
	memberships = [],
	membershipsGate = null,
	surfaceState = "D",
	seed = null,
	waitReady = true,
	statusGate = null,
	statusState = "ready",
	statusError = null,
	sendMentions = false,
	attachments = false,
	hostedRail = false,
	watcher = false,
	receiptNav = false,
	// Render the tree inside <React.StrictMode>, as the app's own renderer root
	// does (src/renderer/src/main.tsx). StrictMode renders every update twice
	// from committed state, which exposes state kept in refs written during
	// render (ui#1970 review round 4, R4-1). Off by default so no other suite's
	// frame counts move.
	strict = false,
} = {}) {
	// A revoked attempt can outlive its cleared lane and store entry. A later
	// fixture must not reset shared state while that earlier job can still run.
	assert.equal(laneObserverError, false, "an earlier lane observer failed");
	assert.equal(
		laneAttempts.some((entry) => entry.state === "pending"),
		false,
		"a previous fixture still owns a pending lane",
	);
	localStorage.clear();
	// Each mount is a fresh app launch. Team Bridge keeps the reader's scope for
	// the app session in `sessionStorage` (RFC v2.4 Amendment A), so leaving it
	// set would carry one test's scope into the next test's "launch". A
	// leave-and-return inside one test does not come through here, so it still
	// sees the session scope, as the app does.
	dom.window.sessionStorage.clear();
	const laneStart = laneAttempts.length;
	const fixture = {
		account: "acct_a",
		tenant: "org_shared",
		surfaceState,
		tenants,
		memberships,
		membershipsGate,
		refuse: true,
		calls: [],
		messages: new Map(),
		createGate: null,
		postGate: null,
		mediaGate: null,
		uploadStarts: 0,
		uploads: [],
		empty,
		generation: "A",
		enabled: true,
		readOnly: false,
		ownerGuard: 1,
		authGate: null,
		statusGate,
		statusState,
		statusError,
		// `(request) => response` answers `team_bridge.status` when set, so a
		// suite can fail a refetch while a seeded answer stays in cache.
		statusFor: null,
		listGate: null,
		historyGate: null,
		// Holds the account unread read so a test can observe the refreshing state.
		unreadGate: null,
		// `(request, owner) => answer` for `team_bridge.unread`, or null.
		unreadFor: null,
		refuseHistory: new Set(),
		/* ARCHIVE SCENARIO (review round 1, U1). `lifecycle` rows, when set, REPLACE the
		   single group the other suites use: the live list answers the open ones and
		   the archived list (`status=archived`) the archived ones, exactly as agent-server
		   does. `historyByConversation` answers per-id history; `notAMember` names ids
		   whose history is refused with the server's typed 403. `lifecycleCalls` records
		   every archive/unarchive/delete the page makes. */
		lifecycle,
		historyByConversation: new Map(),
		notAMember: new Set(),
		// Conversation ids whose history the hub rate-limits (429 `rate_limited`).
		rateLimited: new Set(),
		lifecycleCalls: [],
		deleteFailure: null,
		lifecycleFailure: null,
		/* FIRST-SEND SCENARIO (QA Q1 on #1531). `created`, when an array, makes a
		   create answer the conversation the request ASKED for (its kind and members)
		   and keeps it, so the list carries it on the next read, as the hub does. The
		   default (null) keeps the fixed `created-<generation>` answer older suites
		   assert on. `away` renders the shell WITHOUT the page: leaving Team Bridge for
		   another route unmounts the container while module state (lanes, pending
		   rows) and the shared QueryClient live on. */
		created: null,
		// A create receipt can be malformed or name another tenant; tests must
		// prove the view never treats either as authority to retain another scope.
		createReceiptTenant: undefined,
		createListTenant: undefined,
		createReceipts: [],
		away: false,
		listFor: null,
		joinFor: null,
		banners: [],
	};
	window.api = {
		...(attachments
			? {
					getPathForFile: () => `/fixtures/dropped-${++droppedSeq}.png`,
					readFile: async () => ({ success: true, data: PNG_BASE64 }),
				}
			: {}),
		desktop: {
			...(watcher
				? {
						teamBridge: {
							setAuthority: async () => undefined,
							notify: async (request) => {
								fixture.banners.push(request);
								return { shown: true };
							},
							onOpen: () => () => undefined,
							pendingOpen: async () => null,
						},
					}
				: {}),
			...(attachments
				? {
						media: async (request) => {
							fixture.uploadStarts += 1;
							if (fixture.mediaGate) await fixture.mediaGate.promise;
							const id = `batt_${fixture.uploads.length + 1}`;
							fixture.uploads.push({ id, request });
							return {
								status: 201,
								kind: "json",
								body: {
									result: {
										attachment: {
											id,
											mime: "image/png",
											size: 67,
											width: 1,
											height: 1,
										},
									},
								},
							};
						},
					}
				: {}),
			request: async (request) => {
				// The fake server captures ownership at dispatch, just as an authenticated
				// request does. A late A reply must not silently become B's server history.
				const owner = fixture.account;
				const tenant = fixture.tenant;
				const generation = fixture.generation;
				const ownerKey = JSON.stringify([owner, tenant]);
				fixture.calls.push({ owner, tenant, ...request });
				switch (request.op) {
					case "capabilities":
						return reply({
							desktop_available: true,
							features: {
								radient: 1,
								team_bridge_conversations: 1,
								team_bridge_threads: 1,
								team_bridge_reactions: 1,
								team_bridge_conversation_owner_guard: fixture.ownerGuard,
								/* Opt-in: only the mention suites type an `@`, and the other
								   suites' request shapes predate the field. */
								...(sendMentions ? { team_bridge_send_mentions: 1 } : {}),
								/* Opt-in like mentions: only a suite that seeds
								   `ownerAuditConversations` draws the read-only history rail. */
								...(fixture.ownerAuditConversations
									? { team_bridge_owner_audit: 1 }
									: {}),
							},
						});
					case "radient.request":
						if (request.control.operation === "account" && fixture.authGate)
							await fixture.authGate.promise;
						if (
							request.control.operation === "memberships.list" &&
							fixture.membershipsGate
						)
							await fixture.membershipsGate.promise;
						return reply({
							data: {
								result:
									request.control.operation === "account"
										? {
												account: {
													id: owner,
													name: owner,
													email: `${owner}@fixture.invalid`,
												},
												identity: {},
											}
										: { memberships: fixture.memberships },
							},
						});
					case "team_bridge.status":
						if (fixture.statusGate) await fixture.statusGate.promise;
						if (fixture.statusFor) return fixture.statusFor(request);
						return reply({
							capability: 1,
							state: fixture.statusState,
							read_only: fixture.readOnly,
							account_id: owner,
							tenant_id: tenant,
							surface_state: fixture.surfaceState,
							visibility: {
								settings: true,
								inbox: true,
								account_door: true,
								onboarding: false,
							},
							update_required: false,
							local: {
								enabled: fixture.enabled,
								onboarding: "done",
								session: "present",
							},
							status: {
								...(attachments ? { attachments: IMAGE_CAPABILITY } : {}),
								tenants: fixture.tenants ?? [
									{
										tenant_id: "org_shared",
										tenant_name: "Shared",
										eligible: true,
										endpoint: null,
									},
									{
										tenant_id: "org_other",
										tenant_name: "Other",
										eligible: true,
										endpoint: null,
									},
								],
							},
							consent: null,
							error: fixture.statusError,
						});
					case "team_bridge.conversations.list":
						if (fixture.listGate) await fixture.listGate.promise;
						/* PER-SCOPE ROWS (view restore): a scenario that needs each organization
						   to answer its own list - and the account read to answer the union -
						   supplies them here; every older suite leaves it null. */
						if (fixture.listFor) return reply(fixture.listFor(request));
						if (fixture.lifecycle) {
							const wanted = request.status ?? "open";
							return reply({
								conversations: fixture.lifecycle.filter(
									(row) => row.status === wanted,
								),
							});
						}
						return reply({
							conversations: [
								...(fixture.empty
									? []
									: [{ ...conversation(), tenant_id: tenant }]),
								...(fixture.created ?? []).filter(
									(row) => row.created_by === owner,
								),
							],
						});
					case "team_bridge.conversations.join":
						return fixture.joinFor ? fixture.joinFor(request) : reply({});
					case "team_bridge.conversations.lifecycle": {
						fixture.lifecycleCalls.push({
							op: request.action,
							id: request.conversation_id,
						});
						if (fixture.lifecycleFailure)
							return fixture.lifecycleFailure(request);
						for (const row of fixture.lifecycle ?? [])
							if (row.id === request.conversation_id)
								row.status = request.action === "archive" ? "archived" : "open";
						return reply({ id: request.conversation_id });
					}
					case "team_bridge.conversations.delete":
						fixture.lifecycleCalls.push({
							op: request.op,
							id: request.conversation_id,
						});
						if (fixture.deleteFailure) return fixture.deleteFailure(request);
						fixture.lifecycle = (fixture.lifecycle ?? []).filter(
							(row) => row.id !== request.conversation_id,
						);
						return reply({ deleted: true });
					/* The chief-of-staff history's own read; answered only when a suite
					   seeds rows (see the `team_bridge_owner_audit` capability above). */
					case "team_bridge.owner_audit.conversations":
						return reply({
							conversations: (fixture.ownerAuditConversations ?? []).map(
								(row) => ({ ...row, tenant_id: request.tenant_id }),
							),
							has_more: false,
							next_cursor: null,
						});
					case "team_bridge.owner_audit.messages":
						return reply({
							messages:
								fixture.ownerAuditMessages?.get(request.conversation_id) ?? [],
							has_more: false,
							next_before_seq: null,
						});
					case "team_bridge.owner_audit.replies": {
						if (fixture.ownerAuditReplies)
							return reply(fixture.ownerAuditReplies(request));
						const rows =
							fixture.ownerAuditMessages?.get(request.conversation_id) ?? [];
						const root = rows.find((row) => row.id === request.message_id);
						if (!root) return { status: 404, body: { detail: "Not found" } };
						return reply({
							root,
							replies: [],
							has_more: false,
							order: request.order ?? "asc",
						});
					}
					case "team_bridge.directory":
						if (fixture.directoryMembers)
							return reply({ members: fixture.directoryMembers });
						return reply({
							members: ["Peer", "Other peer"].map((name, index) => ({
								account_id: `acct_peer_${index}`,
								display_label: name,
								role: "member",
								bridge_enabled: true,
								bridge_state: "active",
							})),
						});
					case "team_bridge.unread":
						if (fixture.unreadGate) await fixture.unreadGate.promise;
						/* Per-test unread (account aggregate and per-tenant rows), so the
						   watcher's `latest_seq` refresh can be driven; absent, the
						   org-less default below. */
						if (fixture.unreadFor)
							return reply(fixture.unreadFor(request, owner));
						return reply({
							total: owner === "acct_a" ? 7 : 2,
							organizations: [],
							conversations: [],
						});
					case "team_bridge.messages.list": {
						if (fixture.historyGate) await fixture.historyGate.promise;
						/*
						 * THE ROUTE THE PAGE ACTUALLY CALLS: `limit` and `before_seq` are
						 * honoured over the conversation's rows, and every read is recorded
						 * with its cursor. A deep-link walk asks for page after page, and
						 * a stub that ignored the cursor would answer every one of them
						 * with the same first page - which is how a walk bug stays
						 * invisible (agent review round 3, M3-a).
						 */
						const rows =
							fixture.historyByConversation.get(request.conversation_id) ??
							fixture.messages.get(ownerKey) ??
							[];
						const limit = Number(request.limit ?? rows.length) || rows.length;
						const ascending = [...rows].sort((a, b) => a.seq - b.seq);
						const end =
							request.before_seq === undefined
								? ascending.length
								: ascending.findIndex((row) => row.seq >= request.before_seq);
						const upto = end === -1 ? ascending.length : end;
						const start = Math.max(0, upto - limit);
						fixture.calls.push({
							op: "team_bridge.messages.list",
							conversation_id: request.conversation_id,
							before_seq: request.before_seq ?? null,
							limit,
						});
						if (fixture.rateLimited.has(request.conversation_id))
							return {
								status: 429,
								body: {
									detail: { code: "rate_limited", retry_after_seconds: 5 },
								},
							};
						if (fixture.notAMember.has(request.conversation_id))
							return {
								status: 403,
								body: {
									detail: { code: "not_a_member", text: "Not a member" },
								},
							};
						if (fixture.refuseHistory.has(owner))
							return {
								status: 404,
								body: { detail: "Conversation unavailable to this account" },
							};
						return reply({
							messages: ascending.slice(start, upto),
							has_more: start > 0,
						});
					}
					case "team_bridge.conversations.create":
						if (fixture.createGate) await fixture.createGate.promise;
						if (fixture.created) {
							const row = {
								...conversation(
									`created-${generation}-${fixture.created.length + 1}`,
								),
								tenant_id: tenant,
								kind: request.kind,
								created_by: owner,
								members: [
									person(owner),
									...request.members.map((member) => ({
										...person(member.account_id),
										...member,
									})),
								],
							};
							// The transport receipt and subsequent list may disagree; keep
							// them independently controllable instead of testing a fallback.
							fixture.created.push(
								fixture.createListTenant === undefined
									? row
									: { ...row, tenant_id: fixture.createListTenant },
							);
							const receipt = { ...row };
							if (fixture.createReceiptTenant === null)
								receipt.tenant_id = undefined;
							else if (fixture.createReceiptTenant !== undefined)
								receipt.tenant_id = fixture.createReceiptTenant;
							fixture.createReceipts.push(receipt);
							return reply(receipt);
						}
						return reply({
							...conversation(`created-${generation}`),
							tenant_id: tenant,
						});
					case "team_bridge.messages.send":
						if (fixture.postGate) await fixture.postGate.promise;
						if (fixture.refuse)
							return { status: 503, body: { detail: "transport refused" } };
						fixture.messages.set(ownerKey, [
							{
								id: `msg_${owner}`,
								conversation_id: request.conversation_id,
								seq: 1,
								sender: person(owner),
								body: request.body,
								origin: "human",
								created_at: now,
								client_ref: request.client_ref,
							},
						]);
						/* The hub answers a send with the STORED message; the first-send
						   scenario needs that shape (the optimistic row binds to it), the
						   older suites keep the bare id they were written against. */
						if (fixture.created)
							return reply(fixture.messages.get(ownerKey)[0]);
						return reply({ id: `msg_${owner}` });
					/* A thread read answers its root out of the scenario's history, so a
					   reopened thread pane renders rather than erroring (view restore). */
					case "team_bridge.messages.replies": {
						const root = (
							fixture.historyByConversation.get(request.conversation_id) ?? []
						).find((row) => row.id === request.message_id);
						if (!root) return reply({});
						return reply({ root, replies: [], has_more: false });
					}
					case "team_bridge.read":
						return reply({
							conversation_id: request.conversation_id,
							last_read_seq: request.seq ?? 0,
							unread_count: 0,
							muted: false,
						});
					/* The page reads the speech probe for its composer's microphone
					   (`useRadientCredentialProbe`), whose connectivity gate reads the
					   config's hosting provider. The catch-all's `{}` has no `values`,
					   which the real backend always sends, so it is answered here with
					   the shape `connectivity-banner-notice.test.mjs` stubs. */
					case "config.get":
						return reply({ values: { hosting: "local" } });
					/* APPROVALS (ui#1954). A suite installs `fixture.approvals` (keyed by
					   op) to answer the requests routes; without it these fall to the
					   catch-all exactly as before, so no other suite's shapes move. */
					case "team_bridge.requests.list":
					case "team_bridge.decisions.list":
					case "team_bridge.requests.authorize":
					case "team_bridge.requests.decide":
						if (fixture.approvals?.[request.op])
							return fixture.approvals[request.op](request);
						return reply({});
					default:
						return reply({});
				}
			},
		},
	};
	const host = document.createElement("div");
	document.body.append(host);
	const reactRoot = createRoot(host);
	const root = strict
		? {
				render: (element) =>
					reactRoot.render(
						React.createElement(React.StrictMode, null, element),
					),
				unmount: () => reactRoot.unmount(),
			}
		: reactRoot;
	const client = ui.queryClient;
	client.clear();
	seed?.({ client, ui, fixture });
	const ownedQueries = new Set();
	const stopTracking = client
		.getQueryCache()
		.subscribe((event) => ownedQueries.add(event.query));
	const frames = [];
	const currentLocation = { pathname: "", search: "" };
	function LocationObserver() {
		const loc = ui.useLocation();
		currentLocation.pathname = loc.pathname;
		currentLocation.search = loc.search;
		return null;
	}
	const render = () =>
		root.render(
			React.createElement(
				ui.QueryClientProvider,
				{ client },
				React.createElement(
					ui.MemoryRouter,
					{
						initialEntries: initialEntries ?? [
							path ??
								(empty || lifecycle
									? "/team-bridge?tenant=org_shared"
									: "/team-bridge?tenant=org_shared&conversation=bcv_shared"),
						],
					},
					React.createElement(
						React.Profiler,
						{
							id: "owner-boundary",
							// A final DOM assertion misses an effect-only reset leaking for one commit.
							// The profiler observes every committed production tree before passive effects.
							onRender: () => {
								const liveAccount = client.getQueryData(
									ui.radientUserKeys.user(),
								)?.account?.id;
								const status = client.getQueryData(
									ui.teamBridgeKeys.statusFor
										? ui.teamBridgeKeys.statusFor(liveAccount)
										: ui.teamBridgeKeys.status,
								);
								frames.push({
									account: status?.account_id,
									auth: client.getQueryData(ui.radientUserKeys.user())?.account
										?.id,
									tenant: status?.tenant_id,
									selectedId:
										host
											.querySelector(
												'[data-conversation-id][aria-current="page"]',
											)
											?.getAttribute("data-conversation-id") ?? null,
									/* The switcher's title in this commit (ui#1970 QA Q1): a
									   commit is what paints, so a scope that reaches one here is
									   a scope the reader saw, however briefly. */
									scopeTitle:
										host
											.querySelector('button[aria-label^="Organization: "]')
											?.getAttribute("aria-label") ?? null,
									nav: host.querySelector("[data-nav-attention]")?.textContent,
									text: host.textContent,
									draft: host.querySelector("textarea")?.value ?? "",
								});
							},
						},
						React.createElement(
							React.Fragment,
							null,
							React.createElement(LocationObserver),
							React.createElement(ui.AuthPrincipal, { receiptNav }),
							watcher ? React.createElement(ui.ShellWatcher) : null,
							fixture.away
								? null
								: hostedRail
									? React.createElement(
											HostedRail,
											null,
											React.createElement(ui.TeamBridgePage),
										)
									: React.createElement(ui.TeamBridgePage),
						),
					),
				),
			),
		);
	await act(async () => render());
	if (waitReady)
		await until(
			() =>
				empty || lifecycle
					? host.textContent.includes("Peer")
					: host.querySelector("textarea"),
			"production container ready",
		);
	return {
		host,
		fixture,
		client,
		frames,
		location: () => ({ ...currentLocation }),
		laneBuildIdentity,
		laneAttempts: () => laneAttempts.slice(laneStart),
		laneObserverFailed: () => laneObserverError,
		render,
		async changeAuth(accountId) {
			fixture.account = accountId;
			fixture.generation = accountId === "acct_a" ? "A" : "B";
			await act(async () => ui.commissionAccountRead(client));
			await act(async () =>
				client.invalidateQueries({ queryKey: ui.teamBridgeKeys.status }),
			);
			await delay();
		},
		/* Leave Team Bridge (another route) and come back: the page unmounts and a
		   fresh one mounts, exactly as the router does, with the shell kept. */
		async leave() {
			fixture.away = true;
			await act(async () => render());
		},
		async back() {
			fixture.away = false;
			await act(async () => render());
		},
		async close() {
			// Held transport must settle before unmount; otherwise old continuations
			// can leak into the next test after its singleton store has been reset.
			fixture.authGate?.resolve();
			fixture.statusGate?.resolve();
			fixture.listGate?.resolve();
			fixture.historyGate?.resolve();
			fixture.unreadGate?.resolve();
			fixture.createGate?.resolve();
			fixture.postGate?.resolve();
			fixture.mediaGate?.resolve();
			const errors = [];
			const attemptCleanup = async (fn) => {
				try {
					await fn();
				} catch (error) {
					errors.push(error);
				}
			};
			try {
				await until(
					() =>
						laneAttempts
							.slice(laneStart)
							.every((entry) => entry.state !== "pending") &&
						!laneObserverError,
					"observed lane attempts settle before unmount",
				);
			} catch (error) {
				errors.push(error);
			} finally {
				// Attempt every teardown step even if the lane or an earlier step failed.
				await attemptCleanup(() => act(async () => root.unmount()));
				await attemptCleanup(() => act(async () => client.cancelQueries()));
				await attemptCleanup(delay);
				await attemptCleanup(async () => {
					for (const mutation of client.getMutationCache().getAll())
						mutation.destroy();
				});
				await attemptCleanup(async () => client.clear());
				await attemptCleanup(delay);
				await attemptCleanup(async () => {
					for (const query of ownedQueries) query.destroy();
				});
				await attemptCleanup(async () => stopTracking());
				await attemptCleanup(async () => host.remove());
			}
			// Never discard a still-running job just to make the next test look clean.
			if (
				laneAttempts
					.slice(laneStart)
					.every((entry) => entry.state !== "pending")
			)
				laneAttempts.splice(laneStart);
			if (errors.length)
				throw new AggregateError(errors, "owner fixture cleanup failed");
		},
	};
}
async function type(host, body) {
	const field = host.querySelector("textarea");
	assert.ok(field);
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			window.HTMLTextAreaElement.prototype,
			"value",
		).set.call(field, body);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}
async function send(host) {
	const button = [...host.querySelectorAll("button")].find((b) =>
		["Send", "Send message"].includes(b.getAttribute("aria-label")),
	);
	assert.ok(
		button && !button.disabled,
		JSON.stringify({
			buttons: [...host.querySelectorAll("button")].map((b) => [
				b.textContent,
				b.getAttribute("aria-label"),
				b.disabled,
			]),
			field: host.querySelector("textarea")?.value,
			text: host.textContent,
		}),
	);
	await act(async () => button.click());
}

export { mount, ui, type, send, until, delay, deferred, PNG_BASE64 };
