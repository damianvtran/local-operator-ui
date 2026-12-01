import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The agent presence overlay's state machine (src/main/browser/presence/state.ts)
 * and its constants, host-free: the presentation is a pure function of method
 * calls and a clock handed in, so every transition is asserted without Electron.
 * What a real page does with the snapshot is `browser-presence-page-electron`'s.
 */
async function moduleAt(contents) {
	const result = await build({
		stdin: { contents, resolveDir: process.cwd(), loader: "ts" },
		bundle: true,
		write: false,
		platform: "node",
		format: "esm",
		logLevel: "silent",
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
	);
}

const {
	TabPresence,
	moveDurationFor,
	presentationFor,
	sanitizeIntent,
	hostLabel,
	constants,
	palettes,
} = await moduleAt(
	[
		'export * from "./src/main/browser/presence/state";',
		'export * as constants from "./src/main/browser/presence/constants";',
		'export * as palettes from "./src/renderer/src/shared/themes/palettes/local-operator";',
	].join("\n"),
);

const begun = (method, params = {}, intent = "") => {
	const presence = new TabPresence(0);
	presence.begin(method, intent, params, 0);
	return presence;
};

test("a glide's duration is the clamped distance, and no distance is no glide", () => {
	// 0.45 ms/px clamped to 120-220: the reference's own curve.
	assert.equal(moveDurationFor(0), 0);
	assert.equal(moveDurationFor(100), 120);
	assert.equal(moveDurationFor(267), 120);
	assert.equal(moveDurationFor(489), 220);
	assert.equal(moveDurationFor(2000), 220);
	// Between the clamps it is proportional.
	assert.equal(moveDurationFor(400), 180);
	assert.equal(constants.MOVE_AWAIT_MAX_MS, constants.MOVE_MS_MAX);
});

test("every acting and reading method has a presentation; bookkeeping verbs have none", () => {
	const table = {
		click: ["clicking", "arrow", "clicking"],
		download: ["clicking", "arrow", "clicking"],
		select: ["clicking", "arrow", "selecting"],
		type: ["typing", "keys", "typing"],
		setvalue: ["typing", "keys", "typing"],
		hover: ["browsing", "arrow", "hovering"],
		hit_test: ["browsing", "arrow", "hovering"],
		snapshot: ["loading", "dots", "reading"],
		read: ["loading", "dots", "reading"],
		screenshot: ["loading", "dots", "reading"],
		query: ["loading", "dots", "reading"],
		styles: ["loading", "dots", "reading"],
		ancestors: ["loading", "dots", "reading"],
		upload: ["loading", "dots", "uploading"],
	};
	for (const [method, [phase, glyph, key]] of Object.entries(table)) {
		const p = presentationFor(method, {});
		assert.deepEqual(
			[p.phase, p.glyph, p.label.key],
			[phase, glyph, key],
			method,
		);
	}
	for (const method of [
		"tabs",
		"logs",
		"network_start",
		"record_start",
		"close",
		"request_access",
	])
		assert.equal(presentationFor(method, {}), null, method);
});

test("press names the last key of a chord; scroll and goto name where", () => {
	assert.deepEqual(presentationFor("press", { key: "Control+Shift+K" }).label, {
		key: "pressing_key",
		params: { key: "K" },
	});
	assert.deepEqual(
		presentationFor("press", { key: "Control++" }).label.params,
		{ key: "+" },
	);
	assert.equal(presentationFor("press", {}).label.key, "pressing");
	assert.equal(
		presentationFor("scroll", { direction: "up" }).label.key,
		"scrolling_up",
	);
	assert.equal(
		presentationFor("scroll", { direction: "top" }).label.key,
		"scrolling_up",
	);
	assert.equal(
		presentationFor("scroll", { x: -300, y: 10 }).label.key,
		"scrolling_left",
	);
	assert.equal(presentationFor("scroll", {}).label.key, "scrolling_down");
	assert.deepEqual(
		presentationFor("goto", { url: "https://www.example.com/a/b" }).label,
		{
			key: "opening_host",
			params: { host: "example.com" },
		},
	);
	assert.equal(
		presentationFor("goto", {
			url: "https://a-very-long-subdomain.example.com/",
		}).label.key,
		"opening_page",
	);
	assert.equal(hostLabel("not a url at all"), "");
});

test("the model's intent is flattened, stripped of control and bidi characters, and clipped", () => {
	assert.equal(
		sanitizeIntent("  Open\n the\tbilling  page "),
		"Open the billing page",
	);
	assert.equal(sanitizeIntent("safe\u202eevil\u2066x\u0007"), "safe evil x");
	assert.equal(sanitizeIntent(42), "");
	const long = sanitizeIntent("x".repeat(200));
	assert.equal(Array.from(long).length, constants.INTENT_MAX_CHARS + 1);
	assert.ok(long.endsWith("\u2026"));
});

test("the intent also loses the Arabic letter mark and every zero-width character", () => {
	// Agent review round 1, nit: U+061C reorders like the marks already
	// stripped, and U+200B-200D / U+2060 pad a sentence invisibly.
	assert.equal(
		sanitizeIntent("Open\u061cthe\u061c billing page"),
		"Open the billing page",
		"a bidi mark becomes a space, like the others",
	);
	const zeroWidth = ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"];
	for (const char of zeroWidth) {
		const name = `U+${char.codePointAt(0).toString(16)}`;
		const out = sanitizeIntent(`Open the bil${char}ling${char} page`);
		assert.equal(out.includes(char), false, name);
		// Deleted, not spaced: it had no width, so the word is whole again.
		assert.equal(out, "Open the billing page", name);
	}
	assert.equal(
		sanitizeIntent(`\u061c${zeroWidth.join("")}`),
		"",
		"nothing but those is nothing",
	);
	// What must survive: ordinary text in other scripts.
	assert.equal(
		sanitizeIntent("Ouvrir la page \u00e9t\u00e9"),
		"Ouvrir la page \u00e9t\u00e9",
	);
	assert.equal(
		sanitizeIntent("\u6253\u5f00\u8d26\u5355"),
		"\u6253\u5f00\u8d26\u5355",
	);
});

test("only a command that acts moves raiseSeq; a read begins without it", () => {
	// Agent review round 1, m2: the page re-raises its top-layer node when
	// raiseSeq moves, and a page can observe that. A read must not cause it.
	const presence = new TabPresence(0);
	const start = presence.snapshot().raiseSeq;
	assert.equal(presence.begin("snapshot", "", {}, 10), true);
	presence.end(20);
	assert.equal(presence.begin("read", "", {}, 30, false), true);
	presence.end(40);
	assert.equal(presence.snapshot().raiseSeq, start);
	assert.equal(presence.begin("click", "", {}, 50, true), true);
	assert.equal(presence.snapshot().raiseSeq, start + 1);
});

test("a pointed action appears as dots, travels as the arrow, then wears its own glyph", () => {
	const presence = begun("type", {}, "Fill in the email");
	let s = presence.snapshot();
	assert.equal(s.active, true);
	assert.equal(s.glyph, "dots", "no point yet: no arrow claiming a place");
	assert.deepEqual(
		[s.x, s.y],
		[constants.DEFAULT_POINT.x, constants.DEFAULT_POINT.y],
	);
	assert.equal(s.intent, "Fill in the email");
	// 70,60 -> 370,460 is 500px: clamped to the ceiling.
	assert.equal(presence.moveTo(370, 460), 220);
	s = presence.snapshot();
	assert.deepEqual(
		[s.glyph, s.phase, s.moveDurationMs],
		["arrow", "browsing", 220],
	);
	presence.arrive();
	assert.deepEqual(
		[presence.snapshot().glyph, presence.snapshot().phase],
		["keys", "typing"],
	);
});

test("an action with no point keeps the dots and never bursts; a tool glyph needs none", () => {
	const click = begun("click");
	click.arrive();
	click.burst();
	assert.equal(click.snapshot().glyph, "dots");
	assert.equal(
		click.snapshot().clickSeq,
		0,
		"no ring for a target with no point",
	);
	const scroll = begun("scroll", { direction: "up" });
	scroll.arrive();
	assert.equal(scroll.snapshot().glyph, "scroll");
	assert.equal(scroll.snapshot().scrollDirection, "up");
});

test("a click bursts once per click, as the arrow", () => {
	const presence = begun("click");
	presence.moveTo(200, 200);
	presence.arrive();
	presence.burst();
	assert.deepEqual(
		[presence.snapshot().clickSeq, presence.snapshot().glyph],
		[1, "arrow"],
	);
});

test("after a command the glyph lingers, then thinks, then leaves 15 s later, inactive 260 ms after that", () => {
	const presence = begun("click");
	presence.moveTo(200, 200);
	presence.arrive();
	presence.end(1_000);
	assert.equal(
		presence.activity(),
		"acting",
		"the linger still reads as acting",
	);
	assert.equal(presence.nextDeadline(), 1_000 + constants.LINGER_CLICK_MS);
	assert.equal(presence.tick(1_000 + constants.LINGER_CLICK_MS), true);
	let s = presence.snapshot();
	assert.deepEqual(
		[s.phase, s.glyph, s.label.key],
		["thinking", "dots", "thinking"],
	);
	assert.equal(presence.activity(), "thinking");
	// Idle is counted from the command's end.
	const idleAt = 1_000 + constants.IDLE_AFTER_LAST_COMMAND_MS;
	assert.equal(presence.nextDeadline(), idleAt);
	assert.equal(presence.tick(idleAt - 1), false);
	assert.equal(presence.tick(idleAt), true);
	s = presence.snapshot();
	assert.deepEqual(
		[s.leaving, s.fadeMs, s.active],
		[true, constants.LEAVE_FADE_MS, true],
	);
	assert.equal(presence.activity(), "idle");
	assert.equal(
		presence.nextDeadline(),
		idleAt + constants.INACTIVE_AFTER_LEAVE_MS,
	);
	assert.equal(
		presence.tick(idleAt + constants.INACTIVE_AFTER_LEAVE_MS - 1),
		false,
	);
	assert.equal(presence.tick(idleAt + constants.INACTIVE_AFTER_LEAVE_MS), true);
	assert.equal(presence.snapshot().active, false);
	assert.equal(presence.nextDeadline(), null);
	assert.equal(constants.INACTIVE_AFTER_LEAVE_MS, 260);
	assert.equal(constants.IDLE_AFTER_LAST_COMMAND_MS, 15_000);
});

test("a read ends straight in thinking, with no linger", () => {
	const presence = begun("snapshot");
	presence.end(500);
	assert.equal(presence.snapshot().phase, "thinking");
	assert.equal(presence.activity(), "thinking");
});

test("a new command cancels a leave in progress", () => {
	const presence = begun("snapshot");
	presence.end(0);
	presence.tick(constants.IDLE_AFTER_LAST_COMMAND_MS);
	assert.equal(presence.snapshot().leaving, true);
	presence.begin("click", "", {}, 16_000);
	assert.deepEqual(
		[presence.snapshot().leaving, presence.snapshot().active],
		[false, true],
	);
	assert.equal(
		presence.tick(17_000),
		false,
		"the old inactive deadline is gone",
	);
	assert.equal(presence.snapshot().active, true);
});

test("a hold shows the waiting dots without the model's words, and restores the action", () => {
	const presence = begun("click", {}, "Press submit");
	presence.moveTo(200, 200);
	presence.hold(true, 10);
	let s = presence.snapshot();
	assert.deepEqual(
		[s.phase, s.glyph, s.label.key, s.intent],
		["waiting", "dots", "waiting", ""],
	);
	assert.equal(presence.activity(), "waiting");
	presence.hold(false, 600);
	s = presence.snapshot();
	assert.deepEqual(
		[s.phase, s.glyph, s.intent],
		["browsing", "arrow", "Press submit"],
	);
});

test("a hold before any command brings the pointer up, and goes back to thinking", () => {
	const presence = new TabPresence(0);
	presence.hold(true, 100);
	assert.deepEqual(
		[presence.snapshot().active, presence.activity()],
		[true, "waiting"],
	);
	presence.hold(false, 5_100);
	assert.equal(presence.activity(), "thinking");
	// It then leaves on the ordinary idle clock, so a refused command does not
	// strand a pointer on the page.
	assert.equal(
		presence.nextDeadline(),
		5_100 + constants.IDLE_AFTER_LAST_COMMAND_MS,
	);
});

test("under takeover the pointer leaves fast and accepts nothing until it is unfrozen", () => {
	const presence = begun("click");
	presence.moveTo(200, 200);
	presence.setFrozen(true, 1_000);
	let s = presence.snapshot();
	assert.deepEqual([s.leaving, s.fadeMs], [true, constants.TAKEOVER_FADE_MS]);
	assert.equal(constants.TAKEOVER_FADE_MS, 120);
	assert.equal(presence.activity(), "idle");
	// Frozen: every setter is ignored.
	assert.equal(presence.begin("click", "x", {}, 1_010), false);
	assert.equal(presence.moveTo(500, 500), 0);
	presence.burst();
	presence.hold(true, 1_020);
	s = presence.snapshot();
	assert.deepEqual([s.x, s.y, s.clickSeq, s.phase], [200, 200, 0, "done"]);
	// ...except the deactivation the leave already scheduled.
	assert.equal(presence.tick(presence.nextDeadline()), true);
	assert.equal(presence.snapshot().active, false);
	// Handing back draws nothing by itself; the next command does.
	presence.setFrozen(false, 2_000);
	assert.equal(presence.snapshot().active, false);
	assert.equal(presence.begin("click", "", {}, 2_100), true);
	assert.equal(presence.snapshot().active, true);
});

test("the overlay's ten colours are the brand palettes' own roles", () => {
	// A palette edit must not drift the overlay silently: each literal is pinned
	// to the role it was taken from (DESIGN-RULINGS 3.2).
	const light = palettes.localOperatorLight;
	const dark = palettes.localOperatorDark;
	const role = (theme, name) => {
		const found = JSON.stringify(theme).match(
			new RegExp(`"${name}":"(#[0-9a-fA-F]{6})"`),
		);
		assert.ok(found, `${name} is a role of the palette`);
		return found[1].toLowerCase();
	};
	assert.deepEqual(constants.PRESENCE_SCHEMES.light, {
		fill: role(light, "ink"),
		key: role(light, "elevated"),
		accent: role(light, "accent"),
		pillBg: role(dark, "surface"),
		pillFg: role(dark, "inkMuted"),
	});
	assert.deepEqual(constants.PRESENCE_SCHEMES.dark, {
		fill: role(dark, "ink"),
		key: role(dark, "sunken"),
		accent: role(dark, "accent"),
		pillBg: role(light, "surface"),
		pillFg: role(light, "inkMuted"),
	});
});

test("the reference's blue ships nowhere in the overlay", () => {
	for (const file of [
		"src/main/browser/presence/constants.ts",
		"src/main/browser/actions/page-programs/presence.ts",
	]) {
		const source = readFileSync(file, "utf8").toLowerCase();
		assert.ok(!source.includes("3367f6") && !source.includes("8ab4f8"), file);
	}
});

test("the burst ends at 930 ms and the constants keep their documented values", () => {
	assert.equal(
		constants.BURST_RING2.delayMs + constants.BURST_RING2.ms,
		constants.BURST_TOTAL_MS,
	);
	assert.equal(constants.BURST_TOTAL_MS, 930);
	assert.deepEqual(
		[
			constants.MOVE_MS_MIN,
			constants.MOVE_MS_MAX,
			constants.MORPH_THINKING_MS,
			constants.MORPH_TOOL_MS,
		],
		[120, 220, 650, 320],
	);
	assert.equal(constants.HUMAN_KEY_QUIET_MS, 1_000);
	assert.equal(constants.HUMAN_HOLD_MAX_MS, 5_000);
});
