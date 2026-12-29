/**
 * LEAVING TEAM BRIDGE AND COMING BACK RESTORES WHERE THE READER WAS, through the
 * REAL container (operator report: "when switching back to the team bridge, it
 * doesn't remember which channel/message/group etc I had selected and always
 * defaults back to general").
 *
 * ROOT CAUSE UNDER TEST. `TeamBridgePage` is a route element, so leaving it for
 * another route unmounts it; `target` restarted at `null` and the one-shot
 * landing effect chose #general. The fix reads a persisted per-account,
 * per-scope record in the page's initialisers. Every case here mounts the
 * shipped page (container, hooks, React Query, contract parsers) through
 * `fixtures/team-bridge-auth-owner-page.mjs`; only the preload transport is a
 * fixture. `leave()`/`back()` unmount and remount the page with the shell and
 * the QueryClient kept, exactly as the router does. "Restart" is a fresh mount
 * with the QueryClient cleared and only `localStorage` carried over.
 *
 * NO #GENERAL FLASH is asserted on the Profiler's committed frames, not the
 * final DOM: a restore that painted #general for one commit and then corrected
 * would pass a final-state check.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
process.env.TEAM_BRIDGE_PLAIN_MENUS = "1";
const { delay, mount, ui, until } = await import(
	"./fixtures/team-bridge-auth-owner-page.mjs"
);

const now = "2026-10-23T12:00:00Z";
const person = (id, kind = "human") => ({
	account_id: id,
	kind,
	display_label: id,
	state: "active",
	role: "member",
});
const row = (id, tenant, patch = {}) => ({
	id,
	tenant_id: tenant,
	kind: "channel",
	name: id,
	visibility: "tenant",
	agent_capable: true,
	status: "open",
	created_by: "acct_a",
	last_message_at: now,
	latest_seq: 0,
	members: [person("acct_a")],
	member: true,
	last_read_seq: 0,
	unread_count: 0,
	muted: false,
	...patch,
});
const general = (tenant) =>
	row(`gen_${tenant}`, tenant, { name: "general", builtin: "general" });
const ORGS = {
	org_shared: [
		general("org_shared"),
		row("launch_shared", "org_shared", { name: "launch" }),
		row("grp_shared", "org_shared", {
			kind: "group",
			visibility: "private",
			name: "Design crew",
		}),
		row("dm_peer", "org_shared", {
			kind: "dm",
			visibility: "private",
			name: undefined,
			members: [person("acct_a"), person("acct_peer_0")],
		}),
	],
	org_other: [
		general("org_other"),
		row("launch_other", "org_other", { name: "ops" }),
	],
};
const msg = (conversation, seq) => ({
	id: `msg_${conversation}_${seq}`,
	conversation_id: conversation,
	seq,
	sender: person("acct_b"),
	body: `line ${seq} of ${conversation}`,
	origin: "human",
	created_at: now,
});

const ERROR_COPY = /could not be loaded|not open to you|unavailable/i;

/* Each organization answers its own rows; the account read answers the union. */
function scenario(app, { orgs = ORGS } = {}) {
	const fixture = app.fixture ?? app;
	fixture.listFor = (request) => ({
		conversations:
			request.status === "archived"
				? []
				: request.scope === "account"
					? Object.values(orgs).flat()
					: (orgs[request.tenant_id] ?? []),
	});
	for (const rows of Object.values(orgs))
		for (const conversation of rows)
			fixture.historyByConversation.set(conversation.id, [
				msg(conversation.id, 1),
				msg(conversation.id, 2),
			]);
}

const selected = (app) =>
	app.host
		.querySelector('[aria-current="page"][data-conversation-id]')
		?.getAttribute("data-conversation-id") ??
	(app.host
		.querySelector('[aria-current="page"][data-team-bridge-person]')
		?.getAttribute("data-team-bridge-person")
		? `person:${app.host
				.querySelector('[aria-current="page"][data-team-bridge-person]')
				.getAttribute("data-team-bridge-person")}`
		: null) ??
	(app.host
		.querySelector('[aria-current="page"][data-team-bridge-chief]')
		?.getAttribute("data-team-bridge-chief")
		? `chief:${app.host
				.querySelector('[aria-current="page"][data-team-bridge-chief]')
				.getAttribute("data-team-bridge-chief")}`
		: null);

const click = async (element, label) => {
	assert.ok(element, `not found: ${label}`);
	await act(async () => element.click());
};
const pick = (app, id) =>
	click(
		app.host.querySelector(`[data-conversation-id="${id}"]`),
		`rail row ${id}`,
	);

/* Mount in one organization, with the scenario rows, settled on the landing. */
async function open({ path = "/team-bridge?tenant=org_shared", orgs } = {}) {
	const app = await mount({ lifecycle: [], path, waitReady: false });
	scenario(app, { orgs });
	await act(async () =>
		app.client.invalidateQueries({ queryKey: ["team-bridge"] }),
	);
	await until(() => selected(app) !== null, "a conversation is selected");
	return app;
}

/* Leave for another route and come back, recording every committed frame. */
async function roundTrip(app) {
	await app.leave();
	const from = app.frames.length;
	await app.back();
	return from;
}

/* Every frame committed since `from` that shows a selection at all. */
const selections = (app, from) =>
	app.frames
		.slice(from)
		.map((frame) => frame.selectedId)
		.filter((id) => id !== null);

/*
 * "Restart": unmount, drop every in-memory cache, keep only `localStorage`, and
 * mount a fresh page with no deep link - which is what relaunching the app does.
 */
async function restart(app, { orgs } = {}) {
	const saved = { ...localStorage };
	await app.close();
	const next = await mount({
		lifecycle: [],
		path: "/team-bridge",
		waitReady: false,
		seed: ({ fixture }) => {
			for (const [key, value] of Object.entries(saved))
				localStorage.setItem(key, value);
			scenario(fixture, { orgs });
		},
	});
	return next;
}

test("a channel stays selected across leave and return, with no #general frame", async () => {
	const app = await open();
	try {
		assert.equal(
			selected(app),
			"gen_org_shared",
			"first open lands on #general",
		);
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		const from = await roundTrip(app);
		await until(() => selected(app) === "launch_shared", "launch restored");
		assert.deepEqual(
			[...new Set(selections(app, from))],
			["launch_shared"],
			"every committed frame after return shows the restored channel",
		);
	} finally {
		await app.close();
	}
});

test("a private group and a person DM are restored", async () => {
	const app = await open();
	try {
		await pick(app, "grp_shared");
		await until(() => selected(app) === "grp_shared", "group selected");
		await roundTrip(app);
		await until(() => selected(app) === "grp_shared", "group restored");

		const personRow = await (async () => {
			await until(
				() => app.host.querySelector('[data-team-bridge-person="acct_peer_0"]'),
				"person row listed",
			);
			return app.host.querySelector('[data-team-bridge-person="acct_peer_0"]');
		})();
		await click(personRow, "person row");
		await until(() => selected(app) === "person:acct_peer_0", "DM selected");
		const from = await roundTrip(app);
		await until(() => selected(app) === "person:acct_peer_0", "DM restored");
		assert.ok(
			!selections(app, from).includes("gen_org_shared"),
			"#general never painted on the way back",
		);
	} finally {
		await app.close();
	}
});

test("an agent DM (chief of staff) target is restored", async () => {
	const app = await open();
	try {
		// The fixture directory carries no agents, so the chief target is seeded
		// as the page itself would have written it, then the page is reopened.
		await app.leave();
		const stored = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"));
		stored.acct_a.scopes.org_shared = {
			target: { type: "chief", accountId: "acct_peer_0" },
		};
		localStorage.setItem("lo.teamBridge.view.v1", JSON.stringify(stored));
		const from = app.frames.length;
		await app.back();
		await delay();
		await delay();
		// The directory answered and the peer is a member, so the target holds
		// (no chief row draws without an agent; the landing never ran either).
		assert.ok(
			!selections(app, from).includes("gen_org_shared"),
			"the remembered agent target was not replaced by #general",
		);
		const view = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))
			.acct_a.scopes.org_shared;
		assert.deepEqual(view.target, { type: "chief", accountId: "acct_peer_0" });
	} finally {
		await app.close();
	}
});

test("Drafts quick view and an open thread pane are restored", async () => {
	const app = await open();
	try {
		await click(
			[...app.host.querySelectorAll("button")].find(
				(b) => b.textContent.trim() === "Drafts",
			),
			"Drafts",
		);
		await until(
			() =>
				app.host.querySelector('[aria-current="page"]')?.textContent.trim() ===
				"Drafts",
			"drafts open",
		);
		await roundTrip(app);
		await until(
			() =>
				[...app.host.querySelectorAll('[aria-current="page"]')].some(
					(b) => b.textContent.trim() === "Drafts",
				),
			"drafts restored",
		);

		// Thread pane: seed a remembered thread on #launch and come back.
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		await app.leave();
		const stored = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"));
		stored.acct_a.scopes.org_shared.thread = {
			tenantId: "org_shared",
			conversationId: "launch_shared",
			rootId: "msg_launch_shared_1",
		};
		localStorage.setItem("lo.teamBridge.view.v1", JSON.stringify(stored));
		await app.back();
		await until(
			() =>
				app.host.querySelector(
					'aside[aria-label="Thread"], [data-thread-close]',
				),
			"thread pane reopened",
		);
		assert.equal(selected(app), "launch_shared");
	} finally {
		await app.close();
	}
});

test("the composer draft survives leaving and returning", async () => {
	const app = await open();
	try {
		await pick(app, "launch_shared");
		await until(() => app.host.querySelector("textarea"), "composer mounted");
		const field = app.host.querySelector("textarea");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(field, "half-written thought");
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		await roundTrip(app);
		await until(
			() =>
				app.host.querySelector("textarea")?.value === "half-written thought",
			"draft restored in the restored conversation",
		);
		assert.equal(selected(app), "launch_shared");
	} finally {
		await app.close();
	}
});

test("a reader scrolled up returns to the same message; at the bottom returns to newest", async () => {
	const app = await open();
	try {
		await pick(app, "launch_shared");
		await until(
			() => app.host.querySelector('[data-message-id="msg_launch_shared_2"]'),
			"history rendered",
		);
		/* The TIMELINE's viewport: the rail is a ScrollArea too, and comes first. */
		const viewport = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		/* jsdom has no layout: give the viewport and rows a geometry so the
		   anchor arithmetic has something real to read. Row 1 at the top. */
		Object.defineProperty(viewport, "scrollHeight", {
			configurable: true,
			value: 2000,
		});
		Object.defineProperty(viewport, "clientHeight", {
			configurable: true,
			value: 400,
		});
		viewport.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
		const rowOne = app.host.querySelector(
			'[data-message-id="msg_launch_shared_1"]',
		);
		rowOne.getBoundingClientRect = () => ({ top: -20, bottom: 80 });
		await act(async () => {
			viewport.scrollTop = 100;
			viewport.dispatchEvent(new window.Event("scroll"));
		});
		await app.leave();
		const view = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))
			.acct_a.scopes.org_shared;
		assert.deepEqual(view.scroll, {
			messageId: "msg_launch_shared_1",
			offset: -20,
			targetKey: "conversation:launch_shared",
		});
		await app.back();
		await until(() => selected(app) === "launch_shared", "launch restored");

		// At the newest message: the record says "newest" (null), not a row.
		await until(
			() => app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"restored history rendered",
		);
		const fresh = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		Object.defineProperty(fresh, "scrollHeight", {
			configurable: true,
			value: 2000,
		});
		Object.defineProperty(fresh, "clientHeight", {
			configurable: true,
			value: 400,
		});
		await act(async () => {
			fresh.scrollTop = 1600;
			fresh.dispatchEvent(new window.Event("scroll"));
		});
		await app.leave();
		assert.equal(
			JSON.parse(localStorage.getItem("lo.teamBridge.view.v1")).acct_a.scopes
				.org_shared.scroll,
			null,
		);
	} finally {
		await app.close();
	}
});

// Same 5-minute policy as CONVERSATION_SCROLL_TTL_MS (pinned in
// paint-cache-anchor.test.mjs); kept literal here so this page suite bundles nothing extra.
const SCROLL_TTL_MS = 5 * 60 * 1000;

test("a reader scrolled up over 5 minutes ago returns to newest and stays pinned to bottom growth", async () => {
	const app = await open();
	const proto = window.Element.prototype;
	const saved = {
		scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
		clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
		scrollTop: Object.getOwnPropertyDescriptor(proto, "scrollTop"),
		rect: Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect"),
	};
	const savedResize = globalThis.ResizeObserver;
	const savedWindowResize = window.ResizeObserver;
	let contentHeight = 5000;
	// Scroll phase reads row 1 at top -20 so onScroll records offset -20. On
	// return, -1002.5 makes a restored anchor compute 4600 + (-1002.5 - (-20)) =
	// 3617.5: a fractional write no integer bottom-pin or layout spacer produces.
	let rowOneTop = -20;
	const scrollWrites = [];
	const observers = new Set();
	class RecordingResizeObserver {
		constructor(callback) {
			this.callback = callback;
			this.targets = new Set();
			observers.add(this);
		}
		observe(target) {
			this.targets.add(target);
		}
		unobserve(target) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
			observers.delete(this);
		}
	}
	const isViewport = (el) =>
		Boolean(el?.hasAttribute?.("data-radix-scroll-area-viewport"));
	const rect = (top, height) => ({
		top,
		bottom: top + height,
		height,
		left: 0,
		right: 800,
		width: 800,
		x: 0,
		y: top,
		toJSON: () => ({}),
	});
	const restoreDom = () => {
		for (const [key, descriptor] of [
			["scrollHeight", saved.scrollHeight],
			["clientHeight", saved.clientHeight],
			["scrollTop", saved.scrollTop],
			["getBoundingClientRect", saved.rect],
		]) {
			if (descriptor) Object.defineProperty(proto, key, descriptor);
		}
		globalThis.ResizeObserver = savedResize;
		if (savedWindowResize) window.ResizeObserver = savedWindowResize;
	};
	try {
		await pick(app, "launch_shared");
		await until(
			() => app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"history rendered",
		);

		Object.defineProperty(proto, "scrollHeight", {
			configurable: true,
			get() {
				return isViewport(this)
					? contentHeight
					: saved.scrollHeight.get.call(this);
			},
		});
		Object.defineProperty(proto, "clientHeight", {
			configurable: true,
			get() {
				return isViewport(this) ? 400 : saved.clientHeight.get.call(this);
			},
		});
		Object.defineProperty(proto, "scrollTop", {
			configurable: true,
			get() {
				return isViewport(this)
					? (this.__ttlTestScrollTop ?? 0)
					: saved.scrollTop.get.call(this);
			},
			set(value) {
				if (!isViewport(this)) {
					saved.scrollTop.set.call(this, value);
					return;
				}
				// Clamp like a browser so toBottom() lands at scrollHeight - clientHeight.
				const clamped = Math.max(
					0,
					Math.min(value, this.scrollHeight - this.clientHeight),
				);
				this.__ttlTestScrollTop = clamped;
				scrollWrites.push(clamped);
			},
		});
		Object.defineProperty(proto, "getBoundingClientRect", {
			configurable: true,
			value() {
				if (isViewport(this)) return rect(0, 400);
				if (this.dataset?.messageId === "msg_launch_shared_1")
					return rect(rowOneTop, 100);
				return saved.rect.value.call(this);
			},
		});
		globalThis.ResizeObserver = RecordingResizeObserver;
		window.ResizeObserver = RecordingResizeObserver;

		// Scroll up and let the page's own onScroll record the anchor.
		const firstViewport = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		await act(async () => {
			firstViewport.scrollTop = 100;
			firstViewport.dispatchEvent(new window.Event("scroll"));
		});
		// The page coalesces scroll writes on a 250 ms debounce (`delay` in the
		// fixture is a single tick and ignores arguments), so poll until it lands.
		await until(() => {
			try {
				return (
					JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))?.acct_a
						?.scopes?.org_shared?.scroll?.messageId === "msg_launch_shared_1"
				);
			} catch {
				return false;
			}
		}, "scrolled position persisted before leave");
		const recorded = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))
			.acct_a.scopes.org_shared;
		assert.deepEqual(recorded.scroll, {
			messageId: "msg_launch_shared_1",
			offset: -20,
			targetKey: "conversation:launch_shared",
		});
		assert.equal(typeof recorded.scrollSavedAt, "number");

		// Positive control: an unexpired scrollSavedAt on the SAME geometry writes
		// the anchor position 3617.5 (from bottom 4600 + (-1002.5 - (-20))).
		await app.leave();
		rowOneTop = -1002.5;
		contentHeight = 5000;
		scrollWrites.length = 0;
		await app.back();
		await until(
			() =>
				selected(app) === "launch_shared" &&
				app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"fresh return history rendered",
		);
		await delay();
		assert.ok(
			scrollWrites.includes(3617.5),
			`fresh position restores its row offset (expected write 3617.5, got ${JSON.stringify(scrollWrites)})`,
		);

		// Expired return: leave (keeping the remembered anchor), then backdate
		// scrollSavedAt in localStorage past CONVERSATION_SCROLL_TTL_MS.
		await app.leave();
		const stored = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"));
		assert.notEqual(
			stored.acct_a.scopes.org_shared.scroll,
			null,
			"the remembered row is still recorded; only its clock expires",
		);
		stored.acct_a.scopes.org_shared.scrollSavedAt =
			Date.now() - SCROLL_TTL_MS - 1000;
		localStorage.setItem("lo.teamBridge.view.v1", JSON.stringify(stored));
		contentHeight = 5000;
		scrollWrites.length = 0;
		await app.back();
		await until(
			() =>
				selected(app) === "launch_shared" &&
				app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"expired return history rendered",
		);
		await delay();
		await delay();
		const viewport = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		assert.ok(
			!scrollWrites.includes(3617.5),
			`expired position never restores the old anchor write (got ${JSON.stringify(scrollWrites)})`,
		);
		assert.ok(
			scrollWrites.includes(4600),
			"the mount pinned to bottom (5000 - 400 = 4600)",
		);
		assert.equal(
			viewport.scrollTop,
			4600,
			"expired remembered position lands and stays at the bottom, never the old row",
		);

		// Growth/resize follows the bottom ONLY if the expired restore did not
		// call timeline.hold(): pinned -> toBottom() clamps 5400 to 5400 - 400.
		contentHeight = 5400;
		scrollWrites.length = 0;
		await act(async () => {
			for (const observer of [...observers])
				if (observer.targets.has(viewport))
					observer.callback([{ target: viewport }], observer);
		});
		assert.equal(
			viewport.scrollTop,
			5000,
			"timeline was not held away from bottom: growth keeps it at newest (5400 - 400)",
		);
		assert.ok(
			scrollWrites.includes(5000),
			"the resize observer re-pinned the tail",
		);
	} finally {
		restoreDom();
		await app.close();
	}
});

test("unrelated reportView saves and unmount flush keep the onScroll measurement time", async () => {
	const app = await open();
	try {
		await pick(app, "launch_shared");
		await until(
			() => app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"history rendered",
		);
		const viewport = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		Object.defineProperty(viewport, "scrollHeight", {
			configurable: true,
			value: 2000,
		});
		Object.defineProperty(viewport, "clientHeight", {
			configurable: true,
			value: 400,
		});
		viewport.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
		const rowOne = app.host.querySelector(
			'[data-message-id="msg_launch_shared_1"]',
		);
		rowOne.getBoundingClientRect = () => ({ top: -20, bottom: 80 });

		let beforeScroll = 0;
		let afterScroll = 0;
		await act(async () => {
			beforeScroll = Date.now();
			viewport.scrollTop = 100;
			viewport.dispatchEvent(new window.Event("scroll"));
			afterScroll = Date.now();
		});
		// Advance Date.now ONLY around microtask-only work (no `until` or timer
		// waits): a reportView that stamped its own write time would write this
		// jumped clock, whereas the scroll's own clock stays in [before, after].
		const realNow = Date.now.bind(Date);
		const jumped = afterScroll + 60_000;
		Date.now = () => jumped;
		try {
			await click(
				[...app.host.querySelectorAll("button")].find(
					(b) => b.textContent.trim() === "Drafts",
				),
				"Drafts quick view",
			);
			await app.leave();
		} finally {
			Date.now = realNow;
		}
		const view = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))
			.acct_a.scopes.org_shared;
		assert.deepEqual(view.scroll, {
			messageId: "msg_launch_shared_1",
			offset: -20,
			targetKey: "conversation:launch_shared",
		});
		assert.ok(
			view.scrollSavedAt >= beforeScroll && view.scrollSavedAt <= afterScroll,
			`scrollSavedAt (${view.scrollSavedAt}) is the scroll measurement time [${beforeScroll}, ${afterScroll}], not report/flush time (${jumped})`,
		);
	} finally {
		await app.close();
	}
});

test("R2: quickView toggle within <250ms of scroll captures scrollAnchor before ScrollArea detaches", async () => {
	const app = await open();
	try {
		await pick(app, "launch_shared");
		await until(
			() => app.host.querySelector('[data-message-id="msg_launch_shared_1"]'),
			"history rendered",
		);
		const viewport = app.host
			.querySelector('[data-message-id="msg_launch_shared_1"]')
			.closest("[data-radix-scroll-area-viewport]");
		// Mirror real Chromium geometry: once `<ScrollArea>` detaches on a quickView
		// toggle, `isConnected` becomes false and layout getters collapse to 0.
		Object.defineProperty(viewport, "scrollHeight", {
			configurable: true,
			get: () => (viewport.isConnected ? 2000 : 0),
		});
		Object.defineProperty(viewport, "clientHeight", {
			configurable: true,
			get: () => (viewport.isConnected ? 400 : 0),
		});
		viewport.getBoundingClientRect = () =>
			viewport.isConnected
				? { top: 0, bottom: 400, height: 400 }
				: { top: 0, bottom: 0, height: 0 };
		const rowOne = app.host.querySelector(
			'[data-message-id="msg_launch_shared_1"]',
		);
		rowOne.getBoundingClientRect = () =>
			rowOne.isConnected
				? { top: -20, bottom: 80, height: 100 }
				: { top: 0, bottom: 0, height: 0 };

		await act(async () => {
			viewport.scrollTop = 100;
			viewport.dispatchEvent(new window.Event("scroll"));
		});
		// Immediately switch to Drafts before the 250ms debounce or rAF settles.
		await click(
			[...app.host.querySelectorAll("button")].find(
				(b) => b.textContent.trim() === "Drafts",
			),
			"Drafts quick view",
		);
		const view = JSON.parse(localStorage.getItem("lo.teamBridge.view.v1"))
			.acct_a.scopes.org_shared;
		assert.deepEqual(
			view.scroll,
			{
				messageId: "msg_launch_shared_1",
				offset: -20,
				targetKey: "conversation:launch_shared",
			},
			"quickView toggle flushes scrollAnchor while viewport is still connected",
		);
	} finally {
		await app.close();
	}
});

const switcher = (app) =>
	app.host.querySelector('button[aria-label^="Organization:"]');

async function chooseOrganization(app, label) {
	await click(switcher(app), "switcher");
	await click(
		[...app.host.querySelectorAll('[role="menuitem"]')].find((item) =>
			item.textContent.trim().startsWith(label),
		),
		`menu ${label}`,
	);
}

test("each organization, and All organizations, remembers its own conversation", async () => {
	/* No `?tenant=`: that parameter pins the scope by contract (a deep link
	   outranks everything), and the real sidebar opens the bare route. Two
	   organizations and nothing stored open in the union. */
	const app = await open({ path: "/team-bridge" });
	try {
		const choose = (label) => chooseOrganization(app, label);
		assert.equal(switcher(app).textContent.trim(), "All organizations");
		await choose("Shared");
		await until(() => selected(app) === "gen_org_shared", "shared: default");
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "shared: launch");
		await choose("Other");
		await until(() => selected(app) === "gen_org_other", "other: default");
		await pick(app, "launch_other");
		await until(() => selected(app) === "launch_other", "other: ops");
		await choose("All organizations");
		await until(
			() => switcher(app).textContent.trim() === "All organizations",
			"union shown",
		);
		await until(
			() => app.host.querySelector('[data-conversation-id="grp_shared"]'),
			"union rows",
		);
		await pick(app, "grp_shared");
		await until(() => selected(app) === "grp_shared", "union: group");

		await choose("Shared");
		await until(() => selected(app) === "launch_shared", "shared restored");
		await choose("Other");
		await until(() => selected(app) === "launch_other", "other restored");
		await choose("All organizations");
		await until(() => selected(app) === "grp_shared", "union restored");
		// Leaving in the union returns to the union and its own conversation.
		await roundTrip(app);
		await until(() => selected(app) === "grp_shared", "union after return");
		assert.equal(switcher(app).textContent.trim(), "All organizations");
	} finally {
		await app.close();
	}
});

test("a remembered conversation that no longer exists falls back to #general silently", async () => {
	const app = await open();
	try {
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		await app.leave();
		// The channel is deleted (or access lost) while the reader is away.
		const orgs = {
			...ORGS,
			org_shared: ORGS.org_shared.filter((row) => row.id !== "launch_shared"),
		};
		scenario(app, { orgs });
		await act(async () =>
			app.client.invalidateQueries({ queryKey: ["team-bridge"] }),
		);
		await app.back();
		await until(
			() => selected(app) === "gen_org_shared",
			"fell back to #general",
		);
		assert.doesNotMatch(
			app.host.textContent,
			ERROR_COPY,
			"no error surfaced for the fallback",
		);
		// The fallback is now what is remembered.
		await roundTrip(app);
		await until(() => selected(app) === "gen_org_shared", "fallback persisted");
	} finally {
		await app.close();
	}
});

test("a notification click wins over the saved selection and becomes the saved one", async () => {
	const app = await open();
	let saved;
	try {
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		await app.leave();
		saved = { ...localStorage };
	} finally {
		await app.close();
	}
	/* The click arrives as the deep link both notification paths navigate to
	   (`teamBridgeOpenPath`), with the saved record already on disk. */
	const clicked = await mount({
		lifecycle: [],
		path: "/team-bridge?tenant=org_shared&conversation=grp_shared",
		waitReady: false,
		seed: ({ fixture }) => {
			for (const [key, value] of Object.entries(saved))
				localStorage.setItem(key, value);
			scenario(fixture);
		},
	});
	try {
		await until(() => selected(clicked) === "grp_shared", "click target");
		assert.ok(
			!selections(clicked, 0).includes("launch_shared"),
			"the saved selection never painted over the click",
		);
		await roundTrip(clicked);
		await until(
			() => selected(clicked) === "grp_shared",
			"the click target is the new saved selection",
		);
	} finally {
		await clicked.close();
	}
});

test("a person link (the command palette's door) selects that person's row, over the saved selection", async () => {
	/*
	 * `?tenant=&person=` (`team-bridge-deep-link.ts`) opens the way a click on the
	 * person's rail row does: the PERSON is selected and the pane shows the DM
	 * they already share. Nothing is created by the link - the DM in the fixture
	 * already exists, and a person with none would open an empty draft - and the
	 * saved selection never paints first, the rule a conversation link keeps.
	 */
	const app = await open();
	let saved;
	try {
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		await app.leave();
		saved = { ...localStorage };
	} finally {
		await app.close();
	}
	const linked = await mount({
		lifecycle: [],
		path: "/team-bridge?tenant=org_shared&person=acct_peer_0",
		waitReady: false,
		seed: ({ fixture }) => {
			for (const [key, value] of Object.entries(saved))
				localStorage.setItem(key, value);
			scenario(fixture);
		},
	});
	try {
		await until(
			() => selected(linked) === "person:acct_peer_0",
			"the linked person is selected",
		);
		assert.ok(
			!selections(linked, 0).includes("launch_shared"),
			"the saved selection never painted over the link",
		);
		await roundTrip(linked);
		await until(
			() => selected(linked) === "person:acct_peer_0",
			"the linked person is the new saved selection",
		);
	} finally {
		await linked.close();
	}
});

test("the selection in an explicitly chosen organization persists across an app restart", async () => {
	let app = await open({ path: "/team-bridge" });
	try {
		// A deep link only chooses the current session's rail. Use the actual
		// switcher to persist a choice when both orgs are eligible.
		await chooseOrganization(app, "Shared");
		await until(
			() => app.host.querySelector('[data-team-bridge-person="acct_peer_0"]'),
			"person row listed",
		);
		await click(
			app.host.querySelector('[data-team-bridge-person="acct_peer_0"]'),
			"person row",
		);
		await until(() => selected(app) === "person:acct_peer_0", "DM selected");
		const before = selected(app);
		app = await restart(app);
		await until(() => selected(app) !== null, "restarted page landed");
		assert.equal(selected(app), before, "same conversation after restart");
		assert.equal(
			switcher(app).getAttribute("aria-label"),
			"Organization: Shared",
		);
		assert.ok(
			!selections(app, 0).includes("gen_org_shared"),
			"no #general frame on the restarted open",
		);
	} finally {
		await app.close();
	}
});

/*
 * REVIEW ROUND 1, R4. With storage refusing the view write (private mode, a
 * full quota), the in-memory carry is the click's ONLY record. It used to be
 * dropped as soon as an owner with an account mounted, so a later auth
 * remount (`key={account.token}`) restored the pre-click view. The carry now
 * survives until a write actually lands.
 */
test("a notification click survives an auth remount when storage refuses the write", async () => {
	const app = await open();
	let saved;
	try {
		await pick(app, "launch_shared");
		await until(() => selected(app) === "launch_shared", "launch selected");
		await app.leave();
		saved = { ...localStorage };
	} finally {
		await app.close();
	}
	const setItem = Object.getPrototypeOf(localStorage).setItem;
	const clicked = await mount({
		lifecycle: [],
		path: "/team-bridge?tenant=org_shared&conversation=grp_shared",
		waitReady: false,
		seed: ({ fixture }) => {
			for (const [key, value] of Object.entries(saved))
				localStorage.setItem(key, value);
			scenario(fixture);
			Object.getPrototypeOf(localStorage).setItem = function (key, value) {
				if (key === "lo.teamBridge.view.v1")
					throw new Error("QuotaExceededError");
				return setItem.call(this, key, value);
			};
		},
	});
	try {
		await until(() => selected(clicked) === "grp_shared", "click target");
		await clicked.changeAuth("acct_a");
		await until(() => selected(clicked) !== null, "remounted owner landed");
		assert.equal(
			selected(clicked),
			"grp_shared",
			"the click is still the view after the auth remount",
		);
	} finally {
		Object.getPrototypeOf(localStorage).setItem = setItem;
		await clicked.close();
	}
});

/* ------------------------------------------------------------------ *
 * The command palette's door, round 1 (#1673): m1 and U1
 * ------------------------------------------------------------------ */

const composerField = (app) =>
	app.host.querySelector("textarea:not([disabled])");

/* Mount on a palette link the way a pick from another route arrives. */
/*
 * `settled`: the account read already answered, as it has in a window where
 * the palette is open. Without it the fixture's first account read lands after
 * mount and remounts the container (`key={account.token}`), and that remount's
 * fresh refs are a different path from the one a palette pick takes.
 */
async function openLink(
	path,
	{ request = true, before, settled = false } = {},
) {
	if (request) ui.requestTeamBridgeComposerFocus();
	const app = await mount({
		lifecycle: [],
		path,
		waitReady: false,
		seed: ({ fixture, client }) => {
			if (settled)
				client.setQueryData(ui.radientUserKeys.user(), {
					account: {
						id: "acct_a",
						name: "acct_a",
						email: "acct_a@fixture.invalid",
					},
					identity: {},
				});
			scenario(fixture);
		},
	});
	before?.(app);
	return app;
}

test("a person link to someone not in the directory falls back to the default view (m1)", async () => {
	/*
	 * The palette's roster can be stale by the time the page reads it. A link to
	 * an account the organization's directory does not hold used to land on an
	 * "Untitled" pane with nothing to send to; it is now checked exactly like a
	 * stale remembered target, and the page lands where a cold open would.
	 */
	const app = await openLink(
		"/team-bridge?tenant=org_shared&person=acct_removed",
		{ request: false, settled: true },
	);
	try {
		await until(
			() => selected(app) === "gen_org_shared",
			"fell back to the organization's landing",
		);
		// Measured on the reverted page: the composer read "Message this
		// conversation", a pane addressed to nobody.
		assert.equal(
			composerField(app)?.getAttribute("aria-label"),
			"Message general",
		);
		assert.ok(
			!selections(app, 0).includes("person:acct_removed"),
			"no row for the unknown account was ever selected",
		);
	} finally {
		await app.close();
	}
	// The KNOWN person still holds (the positive case above, re-checked here so
	// a validation that refused everyone would fail this test too).
	const known = await openLink(
		"/team-bridge?tenant=org_shared&person=acct_peer_0",
		{ request: false, settled: true },
	);
	try {
		await until(
			() => selected(known) === "person:acct_peer_0",
			"the known person holds",
		);
		await delay();
		await delay();
		assert.equal(selected(known), "person:acct_peer_0");
	} finally {
		await known.close();
	}
});

test("a palette pick from another route puts the caret in the opened conversation's composer (U1)", async () => {
	/*
	 * Door A: the rail's Search button. Door B: Cmd+K from a text box, which the
	 * sidebar swap has unmounted by the time Team Bridge is up, so focus is on
	 * the body. Both arrive here as a page mounting on the link with a pending
	 * request and the caret either on a button or on nothing.
	 */
	for (const door of ["search-button", "body"]) {
		const button = document.createElement("button");
		document.body.append(button);
		if (door === "search-button") button.focus();
		const app = await openLink(
			"/team-bridge?tenant=org_shared&conversation=launch_shared",
		);
		try {
			await until(() => selected(app) === "launch_shared", "launch selected");
			await until(
				() =>
					composerField(app) !== null &&
					document.activeElement === composerField(app),
				`${door}: the composer holds the caret`,
			);
			assert.equal(ui.teamBridgeComposerFocusPending(), false, "one-shot");
		} finally {
			button.remove();
			await app.close();
		}
	}
});

test("a person pick lands the caret in that person's composer too (U1)", async () => {
	const app = await openLink(
		"/team-bridge?tenant=org_shared&person=acct_peer_0",
	);
	try {
		await until(
			() => selected(app) === "person:acct_peer_0",
			"the person is selected",
		);
		await until(
			() =>
				composerField(app) !== null &&
				document.activeElement === composerField(app),
			"the person's composer holds the caret",
		);
	} finally {
		await app.close();
	}
});

test("no pick, no grab: an ordinary open and a reader typing elsewhere keep their caret (U1)", async () => {
	// No request: a plain open (rail click, cold start) never moves the caret.
	ui.clearTeamBridgeComposerFocusRequest();
	const plain = await openLink(
		"/team-bridge?tenant=org_shared&conversation=launch_shared",
		{ request: false },
	);
	try {
		await until(() => composerField(plain) !== null, "composer up");
		await delay();
		assert.notEqual(document.activeElement, composerField(plain));
	} finally {
		await plain.close();
	}
	// A request, but the reader is typing in another field: it is dropped.
	const elsewhere = document.createElement("input");
	document.body.append(elsewhere);
	elsewhere.focus();
	const busy = await openLink(
		"/team-bridge?tenant=org_shared&conversation=launch_shared",
	);
	try {
		await until(() => composerField(busy) !== null, "composer up");
		await delay();
		assert.equal(
			document.activeElement,
			elsewhere,
			"the reader's field kept it",
		);
		assert.equal(ui.teamBridgeComposerFocusPending(), false, "request dropped");
	} finally {
		elsewhere.remove();
		await busy.close();
	}
});

test("the palette's close-time restore can name and focus the bridge composer (U1, on-route door)", async () => {
	/*
	 * A pick made ON Team Bridge reuses the mounted composer; the palette's close
	 * then asks the shared registry (`handCaretToComposer`). Before this change
	 * the bridge composer never registered, so the call answered false and the
	 * caret went to the rail.
	 */
	ui.clearTeamBridgeComposerFocusRequest();
	const app = await openLink(
		"/team-bridge?tenant=org_shared&conversation=launch_shared",
		{ request: false },
	);
	try {
		await until(() => composerField(app) !== null, "composer up");
		document.body.focus();
		let landed = false;
		await act(async () => {
			landed = ui.handCaretToComposer();
		});
		assert.equal(landed, true);
		assert.equal(document.activeElement, composerField(app));
	} finally {
		await app.close();
	}
});
