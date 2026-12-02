/**
 * The agent presence overlay's page program against the REAL runtime.
 *
 * The state machine and the arbiter are tested host-free
 * (`browser-presence-state.test.mjs`, `browser-presence-arbiter.test.mjs`). What
 * those cannot say is anything about a browser: whether a page with a strict
 * Content-Security-Policy still gets a styled overlay, whether page script can
 * read the model's words out of it, where the pointer and the label actually
 * land. This runs the SHIPPED program (`PRESENCE_PAGE_SOURCE`, with the shipped
 * `PRESENCE_PAGE_CONFIG`) in the pinned Electron and measures those.
 *
 * THE REGRESSION THIS EXISTS FOR (spike S1, 2026-12-01): with the label as a
 * text node inside the closed shadow root, `window.find("<guess>")` matched it
 * and `getSelection().toString()` returned it - page script reading the agent's
 * intent. The label is CSS generated content for that reason, and the
 * `findIntent` / `selectAll` assertions below are what keep it that way.
 *
 * WHY IT IS NOT IN `pnpm test:desktop`: like the session-cookie and
 * window-guards suites it boots Electron, which needs a display. Run it with
 * `pnpm test:browser-presence`. It shows no window and takes no focus: one
 * `BrowserWindow({ show: false, focusable: false })`, no Dock tile, its own
 * user-data-dir.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { build } from "esbuild";
// The mock-keychain switch has one spelling in the tree, and the scan in
// chrome-keychain.test.mjs fails on a second: a scenario that typed the flag by
// hand would keep passing an outdated one the day the switch changes, and the
// Electron it boots under a scratch HOME would then raise a Keychain prompt on
// the operator's desktop.
import { MOCK_KEYCHAIN_SWITCH } from "./chrome-keychain.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const scenario = join(here, "browser-presence-page-electron-scenario.cjs");

const skip =
	process.platform === "linux" && !process.env.DISPLAY
		? "Electron needs a display and this runner has none"
		: undefined;

let root;
let result;

/** WCAG relative luminance and contrast, for the colour floors. */
const channel = (v) => {
	const s = v / 255;
	return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const NUMBERS = /[\d.]+/g;
const rgb = (colour) =>
	colour.startsWith("#")
		? [1, 3, 5].map((i) => Number.parseInt(colour.slice(i, i + 2), 16))
		: colour.match(NUMBERS).slice(0, 3).map(Number);
const luminance = (colour) => {
	const [r, g, b] = rgb(colour);
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};
const contrast = (a, b) => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};

before(async () => {
	if (skip) return;
	root = mkdtempSync(join(tmpdir(), "lo-presence-page-"));
	const bundlePath = join(root, "bundle.cjs");
	await build({
		stdin: {
			contents: [
				'export { PRESENCE_PAGE_SOURCE } from "./src/main/browser/actions/page-programs.gen";',
				'export { PRESENCE_PAGE_CONFIG } from "./src/main/browser/presence/page-config";',
				'export { PresenceController } from "./src/main/browser/presence/controller";',
				'export { HumanArbiter } from "./src/main/browser/presence/arbiter";',
				'export { presenceTexts } from "./src/main/browser/presence/labels";',
			].join("\n"),
			resolveDir: repoRoot,
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile: bundlePath,
		logLevel: "silent",
	});
	const outPath = join(root, "result.json");
	// The session variables this machine's other sessions use are NOT inherited:
	// the scenario gets a scratch HOME and nothing that names a live workspace.
	const env = {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) =>
					!name.startsWith("CMUX_") &&
					!name.startsWith("LOP_") &&
					!name.startsWith("LOCAL_OPERATOR_") &&
					name !== "ELECTRON_RUN_AS_NODE",
			),
		),
		HOME: join(root, "home"),
		PP_BUNDLE: bundlePath,
		PP_OUT: outPath,
		LOCAL_OPERATOR_UI_TELEMETRY: "off",
	};
	await new Promise((resolve, reject) => {
		const child = spawn(
			electronPath,
			[
				scenario,
				`--user-data-dir=${join(root, "profile")}`,
				MOCK_KEYCHAIN_SWITCH,
			],
			{ env, stdio: ["ignore", "pipe", "pipe"] },
		);
		let err = "";
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`the scenario timed out\n${err.slice(-2000)}`));
		}, 120_000);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else
				reject(new Error(`the scenario exited ${code}\n${err.slice(-2000)}`));
		});
	});
	result = JSON.parse(readFileSync(outPath, "utf8"));
});

after(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

test("the scenario ran to the end", { skip }, () => {
	assert.deepEqual(result.errors, []);
});

test(
	"a strict CSP page still gets a styled overlay, with no violation",
	{ skip },
	() => {
		assert.deepEqual(
			result.cspViolations,
			[],
			"no CSP violation from the overlay",
		);
		assert.equal(result.install.ok, true);
		assert.equal(result.styles.pillFontSize, "12px");
		assert.equal(result.styles.pillBackground, "rgb(38, 34, 28)");
		assert.equal(result.styles.topLayer, true, "the node is in the top layer");
		assert.equal(result.styles.pill.height, 22);
	},
);

test(
	"page script cannot read the label or the model's intent",
	{ skip },
	() => {
		for (const probe of [result.probeLabel, result.probeIntent]) {
			assert.equal(probe.hostCount, 1, "exactly one node was added to <html>");
			assert.equal(probe.shadowRoot, "null", "the shadow root is closed");
			assert.equal(probe.hostChildren, 0, "the host has no light-DOM children");
			assert.equal(probe.innerText, false);
			assert.equal(probe.textContent, false);
			assert.equal(probe.outerHTML, false);
			assert.equal(probe.getHTML, false);
			// The S1 regression: a text node in the closed root was readable this way.
			assert.deepEqual(probe.findIntent, { hit: false, selected: "" });
			assert.deepEqual(probe.findLabel, { hit: false, selected: "" });
			assert.equal(probe.selectAll, false);
			assert.equal(probe.isolatedGlobal, "undefined");
			assert.notEqual(
				probe.hitAtPointer,
				"DIV",
				"hit testing skips the overlay",
			);
		}
		assert.deepEqual(result.probeIntent.hostAttributes, [
			"aria-hidden",
			"popover",
			"style",
		]);
	},
);

test("a page sees the install and nothing after it", { skip }, () => {
	// One childList record on <html> for the append. Position, glyph, label,
	// burst, hide and show are all inside the closed root.
	assert.deepEqual(result.mutationsAtInstall, ["childList:HTML"]);
	assert.deepEqual(
		result.mutationsAfterPushes,
		result.mutationsAtInstall,
		"later pushes mutate nothing a page can observe",
	);
});

test(
	"hidden for a capture is pixel-identical to no overlay at all",
	{ skip },
	() => {
		assert.equal(result.hiddenState, "1");
		assert.equal(result.hiddenEqualsBaseline, true);
		assert.equal(
			result.shownDiffersFromBaseline,
			true,
			"the control: shown differs",
		);
	},
);

test(
	"a removed node is re-attached once, then the page is left alone",
	{ skip },
	() => {
		assert.equal(result.heal.removed, true);
		assert.equal(result.heal.afterOneRemoval.ok, true);
		assert.equal(result.heal.attached, true);
		assert.equal(result.heal.afterThirdRemoval.dead, true);
		assert.equal(
			result.heal.hostCountAtEnd,
			0,
			"it stopped re-adding the node",
		);
	},
);

test(
	"the hotspot is on the point and the label stays inside the viewport",
	{ skip },
	() => {
		assert.equal(result.geometry.length, 24, "3 sizes x 4 corners x 2 glyphs");
		for (const row of result.geometry) {
			const where = `${row.size} ${row.glyph} at ${row.target}`;
			assert.ok(
				Math.abs(row.hotspot.x - row.target[0]) <= 1,
				`${where}: hotspot x`,
			);
			assert.ok(
				Math.abs(row.hotspot.y - row.target[1]) <= 1,
				`${where}: hotspot y`,
			);
			assert.equal(row.pill.height, 22, `${where}: one line`);
			assert.ok(row.pill.x >= 4, `${where}: left ${row.pill.x}`);
			assert.ok(row.pill.y >= 4, `${where}: top ${row.pill.y}`);
			assert.ok(
				row.pill.right <= row.viewport.w - 4,
				`${where}: right ${row.pill.right}`,
			);
			assert.ok(
				row.pill.bottom <= row.viewport.h - 4,
				`${where}: bottom ${row.pill.bottom}`,
			);
			// The elapsed suffix is its own unshrinkable span, so a long intent cannot
			// ellipsise it away.
			assert.match(row.pillText.at(-1), /12/, `${where}: the duration is kept`);
			// A page that restyles <html> does not restyle the label.
			assert.equal(row.fontSize, "12px", where);
			assert.ok(["normal", "0px"].includes(row.letterSpacing), where);
			assert.equal(row.textTransform, "none", where);
		}
	},
);

test(
	"the scheme follows the page under the pointer, not the body",
	{ skip },
	() => {
		assert.equal(result.header.over, "dark", "over the dark header");
		assert.equal(result.header.below, "light", "over the light body");
	},
);

test(
	"colour floors hold on white, both mid-greys and near-black",
	{ skip },
	() => {
		const expected = {
			ffffff: { scheme: "light", accent: true },
			"7c7c7c": { scheme: "light", accent: false },
			"7b7b7b": { scheme: "dark", accent: false },
			"0b0c0f": { scheme: "dark", accent: true },
		};
		for (const row of result.solids) {
			const page = `#${row.bg}`;
			assert.equal(row.scheme, expected[row.bg].scheme, page);
			assert.ok(
				contrast(row.pillColor, row.pillBackground) >= 7,
				`${page}: label ink`,
			);
			assert.ok(
				contrast(row.pillBackground, page) >= 3.6,
				`${page}: label ground`,
			);
			assert.ok(contrast(row.fill, page) >= 3.6, `${page}: glyph fill`);
			assert.ok(contrast(row.burst, page) >= 3, `${page}: burst`);
			assert.equal(
				row.burst !== row.fill,
				expected[row.bg].accent,
				`${page}: accent or neutral`,
			);
		}
	},
);

test(
	"one liveness loop at a time, none in the label, none once off",
	{ skip },
	() => {
		const family = (targets) => [
			...new Set(
				targets.map(
					(t) =>
						t.split(" ").find((c) => ["d", "k", "wheel", "chev"].includes(c)) ??
						t,
				),
			),
		];
		assert.deepEqual(family(result.liveness.dots), ["d"]);
		assert.deepEqual(family(result.liveness.keys), ["k"]);
		assert.deepEqual(family(result.liveness.scroll).sort(), ["chev", "wheel"]);
		assert.deepEqual(result.liveness.arrow, []);
		assert.equal(result.off.opacity, 0);
		assert.equal(result.off.infinite, 0);
	},
);

test("one burst alive at a time, gone within its budget", { skip }, () => {
	assert.equal(result.burst.during, 3, "disc, ring, ring 2");
	assert.equal(
		result.burst.replaced,
		3,
		"a new click replaces the previous burst",
	);
	assert.equal(result.burst.after, 0);
});

test(
	"reduced motion: the pointer jumps, nothing loops, a click is still marked",
	{ skip },
	() => {
		assert.equal(result.reduced.answer.reduced, true);
		assert.deepEqual(result.reduced.jumped, { x: 400, y: 300 });
		assert.ok(
			result.reduced.ack.bursts >= 2,
			"a static disc and ring are shown",
		);
		assert.equal(result.reduced.ack.infinite, 0);
		assert.equal(result.reduced.afterAck, 0, "and removed");
		assert.equal(result.reduced.dotsInfinite, 0);
	},
);

test(
	"glyph and label keep their on-screen size at 50% and 200% zoom",
	{ skip },
	() => {
		for (const row of result.zoom) {
			assert.ok(
				Math.abs(row.pillScreenHeight - 22) <= 1,
				`zoom ${row.zoom}: label`,
			);
			assert.ok(
				Math.abs(row.boxScreenWidth - 64) <= 1,
				`zoom ${row.zoom}: glyph box`,
			);
			assert.ok(
				Math.abs(row.hotspot.x - 100) <= 2 && Math.abs(row.hotspot.y - 80) <= 2,
			);
		}
	},
);

test(
	"a node in an in-process child frame has top-level content quads (S4)",
	{ skip },
	() => {
		assert.ok(Math.abs(result.frame.centre[0] - result.frame.expected[0]) <= 2);
		assert.ok(Math.abs(result.frame.centre[1] - result.frame.expected[1]) <= 2);
	},
);

test(
	"the thinking dots and the keyboard keys are staggered, not pulsing in unison",
	{ skip },
	() => {
		// Design review round 1, D1: the state rule's `animation` shorthand reset
		// every per-dot delay to 0s, so the whole glyph sank to opacity 0.2
		// together. These are the delays the browser COMPUTED, in class order.
		const ms = (entries) =>
			entries.map((entry) => Math.round(Number.parseFloat(entry.delay) * 1000));
		assert.deepEqual(
			result.stagger.dots.map((entry) => entry.target),
			["f d d1", "f d d2", "f d d3", "f d d4"],
		);
		assert.deepEqual(ms(result.stagger.dots), [0, 350, 700, 1050]);
		assert.ok(
			result.stagger.dots.every((entry) => entry.name === "lop-dot"),
			"measured while the loop is running",
		);
		// Keys light one at a time in the order k1,k6,k3,k5,k8,k2,k7,k4.
		const order = [1, 6, 3, 5, 8, 2, 7, 4];
		const expected = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => order.indexOf(k) * 90);
		assert.deepEqual(expected, [0, 450, 180, 630, 270, 90, 540, 360]);
		assert.deepEqual(
			result.stagger.keys.map((entry) => entry.target),
			[1, 2, 3, 4, 5, 6, 7, 8].map((k) => `s k k${k}`),
		);
		assert.deepEqual(ms(result.stagger.keys), expected);
		assert.ok(result.stagger.keys.every((entry) => entry.name === "lop-key"));
	},
);

test(
	"the arrow is opaque within the shortest glide, and the dots leave on the tool glyphs' out time",
	{ skip },
	() => {
		// Design review round 1, D6: 224 ms in and 455 ms out left the arrow at
		// opacity .54 on arrival with the dots still showing under the burst.
		assert.equal(result.glyphFade.arrowIn.split(",")[0].trim(), "0.12s");
		assert.equal(result.glyphFade.dotsOut.split(",")[0].trim(), "0.192s");
		assert.equal(result.glyphFade.dotsIn.split(",")[0].trim(), "0.455s");
		assert.equal(result.glyphFade.arrowOut.split(",")[0].trim(), "0.192s");
	},
);

test(
	"an agent's reads fire no event a page can observe; only a command that acts re-raises the node",
	{ skip },
	() => {
		// Agent review round 1, m2: every command re-raised the top-layer node,
		// so a capturing `toggle` listener counted 9 events across 3 snapshots.
		assert.equal(result.toggles.topLayer, true, "the node is in the top layer");
		assert.ok(
			result.toggles.install.length > 0,
			"the listener sees the install (so a zero below means something)",
		);
		assert.deepEqual(result.toggles.threeSnapshots, []);
		assert.deepEqual(result.toggles.otherReads, []);
		assert.equal(
			result.toggles.shownDuringReads,
			"1",
			"and the reads were being shown the whole time",
		);
		assert.ok(
			result.toggles.threeClicks.length >= 3,
			`three clicks re-raise three times: ${result.toggles.threeClicks.length} events`,
		);
	},
);
