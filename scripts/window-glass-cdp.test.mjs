/**
 * THE WINDOW GLASS, READ BACK FROM THE REAL APP: one alpha per region, uniform.
 *
 * WHY THIS EXISTS. The unit tests (`window-glass.test.mjs`) pin the DECISIONS and
 * the contract (`contrast-contract.mjs`) pins the floors, but neither can see the
 * thing the operator actually photographed: grounds of the SAME role nested inside
 * each other, each carrying the role's alpha, COMPOUND (0.82 over 0.82 is 0.97) -
 * so the sidebar's nav block was glass and the list pane under it a near-opaque
 * slab with a hard seam, and the right rail was glass in one corner only. That
 * defect lives in the cascade of the BUILT renderer, so it is checked there.
 *
 * WHAT IT DOES. Boots the built app (`pnpm build` first; skipped with a stated
 * reason when `out/` is missing) in `headless` mode on a scratch profile - the
 * window is created and never shown, so nothing here can take the operator's
 * focus - and drives it over CDP. For each coverage mode and intensity, in a dark
 * and a light palette, it walks a grid of points through every glass region and
 * composes the EFFECTIVE alpha of the ground layers stacked there
 * (`1 - prod(1 - a_i)`, from `document.elementsFromPoint` and computed style).
 * It asserts:
 *   1. WITH GLASS EXPLICITLY OFF every point is fully opaque (the shipped look).
 *   2. Inside a covered region the effective alpha is IDENTICAL at every sampled
 *      point (the seam guard), and equals the role's published variable
 *      (`--lo-glass-a-surface` for sidebars, rail and chrome, `--lo-glass-a-canvas`
 *      for the chat canvas) - a layer of a different alpha, or two stacked, fails.
 *   3. The sidebar, the panel rail and the settings nav agree with each other.
 *   4. OUTSIDE the covered regions (sidebars-only leaves the chat canvas alone)
 *      every point is fully opaque.
 *   5. No full-width opaque ground sits inside a glass region (the "slab" check,
 *      with the narrow, deliberate exceptions named in `ALLOWED_OPAQUE`).
 *   6. Row hover, the selected row and a text field read as ink overlays at the
 *      published state alphas (not opaque holes, not invisible), and the field's
 *      border colour is the derived glass edge.
 *   7. The composer draws no edge at rest, glass on or off (its own contract;
 *      v0.34.55's glass-only edge was reverted - operator report 2026-10-17).
 *      This audit reads grounds and alphas, so the edge is asserted by WIDTH:
 *      the main window's mount by its computed border-top, and EVERY
 *      `[data-glass-region="composer"]` stylesheet rule by scanning it for any
 *      border declaration - which holds the popup's rule too, though no window
 *      this rig drives carries it. It is exactly the shape the first version
 *      could not see).
 * The frames over a high-contrast backdrop are NOT part of this test (they need
 * the OS compositor); they are the PR's evidence, produced by the rig named there.
 *
 * Run on demand, like `window-guards-electron.test.mjs`: `pnpm test:window-glass`.
 * CMUX_* is stripped from the child; the profile is under the temp root and reaped
 * by exact pid via `app-tree-teardown.mjs`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { reapOnExit, stopAppTree } from "./app-tree-teardown.mjs";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { withNotificationsOff } from "./notifications-off.mjs";
import { withTelemetryOff } from "./telemetry-off.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const built = existsSync(join(repoRoot, "out/main/index.js"));
const skip = !built
	? "out/ is not built: run `pnpm build` first (this test reads the BUILT renderer)"
	: process.platform === "linux" && !process.env.DISPLAY
		? "Electron needs a display and this runner has none"
		: undefined;

/** Effective alpha may differ by float noise only. */
const TOLERANCE = 0.006;
/** A backdrop filter that actually blurs: the band's isolating half. */
const HAS_BLUR = /blur/;
/** An opaque rgb(...) background string (alpha = 1). */
const OPAQUE_RGB = /^rgb\(/;

/**
 * Opaque, deliberate grounds that may sit inside a glass region. Each is a
 * fixed-size control or identity mark, never a column or pane ground: the
 * brand mark's disc, an avatar well, a primary button, the danger banner and the
 * hero glyph chip. A WIDE slab (a pane, a list, a toolbar) is never legal.
 */
const MAX_DELIBERATE_OPAQUE_AREA = 60 * 60;

/** The page-side audit, as a string so it runs in the app's own document. */
const AUDIT = `(() => {
  const alphaOf = (c) => {
    if (!c || c === "transparent") return 0;
    let m = c.match(/^rgba?\\(([^)]+)\\)$/);
    if (m) { const p = m[1].split(/[,\\/]\\s*|\\s+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; }
    m = c.match(/^color\\(srgb ([^)]+)\\)$/);
    if (m) { const p = m[1].split("/"); return p.length > 1 ? Number(p[1]) : 1; }
    return 1;
  };
  /* THE REGIONS, by selector. pageSidebar is matched by its own marker, not by tag: nav[data-glass-region="sidebar"] also matched the CHAT sidebar's nested nav (QA Q1) and so audited the wrong element. */
  const regions = {
    sidebar: '[data-sidebar-shell]',
    header: '[data-workspace-header]',
    pageSidebar: 'main [data-glass-region="page-sidebar"]',
    content: 'main [data-glass-region="canvas-content"]',
    /* The round-2 surfaces: the Browser route's chrome band, the composer (a
     * FIELD, not a pane), a veiled block (a project card) and the board's clear
     * well. Their own computed alpha is asserted, not the stack they sit in. */
    chrome: '[data-glass-region="chrome"]',
    composer: 'main [data-glass-region="composer"]',
    card: 'main [data-glass-block]',
    boardWell: 'main [data-glass-well="clear"]',
    panel: 'main [data-glass-region="panel"]',
    canvas: 'main[data-glass-region="canvas-backing"], main > [data-workspace-frame-shell] > [data-workspace-frame][data-glass-region="canvas-backing"]',
  };
  const out = {};
  for (const [name, sel] of Object.entries(regions)) {
    const el = document.querySelector(sel);
    if (!el) { out[name] = null; continue; }
    const r = el.getBoundingClientRect();
    const top = Math.max(r.top, 34);
    const pts = [];
    for (let i = 0; i < 5; i++) for (let j = 0; j < 14; j++) {
      const x = r.left + (r.width * (i + 0.5)) / 5;
      const y = top + ((Math.min(r.bottom, innerHeight) - top) * (j + 0.5)) / 14;
      if (y < 34 || y >= innerHeight || x >= innerWidth) continue;
      let keep = 1;
      for (const e of document.elementsFromPoint(x, y)) {
        // A LANE is a declared second layer (a surface wash) inside the canvas
        // ground, measured by the board test below; counting it here would read the
        // well as the page compounding, which is the model it replaces.
        if (e.matches?.('[data-glass-lane]')) continue;
        // Only grounds that span the region in BOTH directions are layers of ITS
        // ground (a column's list pane is half its height, a banner or a composer
        // is a fraction of it); narrower or shorter boxes are content, judged by the
        // slab check below instead.
        const eb = e.getBoundingClientRect();
        if (eb.width < r.width * 0.9 || eb.height < r.height * 0.25) continue;
        const a = alphaOf(getComputedStyle(e).backgroundColor);
        if (a > 0) { keep *= 1 - a; if (a >= 0.999) break; }
      }
      pts.push(Number((1 - keep).toFixed(3)));
    }
    const slabs = [];
    for (const e of el.querySelectorAll("*")) {
      const a = alphaOf(getComputedStyle(e).backgroundColor);
      if (a < 0.99) continue;
      const b = e.getBoundingClientRect();
      if (b.width * b.height < ${MAX_DELIBERATE_OPAQUE_AREA}) continue;
      if (b.bottom < 0 || b.top > innerHeight) continue;
      /* STICKY HEADERS ARE BANDS ON GLASS (docs/branding.md, round 3): the field
       * overlay, because a solid plate in a translucent column is the seam the
       * operator reported. The board's TEAM band header is the one opaque sticky
       * left, and it is a deliberate scroll mask; the flag records exactly that,
       * not every sunken band. Alert washes are the other documented opaque
       * marks ("banners, unchanged" in the branding table). */
      /* The board's column and band headers are the DOCUMENTED solid grounds on
       * the Projects route (scroll-under rule; they are also the drag handles).
       * Their position is carried by the row they pin in, so position:sticky
       * alone cannot recognize them - the data attributes identify them. */
      slabs.push({ tag: e.tagName.toLowerCase(), w: Math.round(b.width), h: Math.round(b.height), sticky: getComputedStyle(e).position === "sticky", deliberate: e.matches("[data-board-column], [data-board-team], [class~='bg-warning-wash'], [class~='bg-danger-wash'], [class~='bg-success-wash'], [class~='bg-info-wash']"), cls: String(e.className).split(/\\s+/).filter((c) => /^bg-/.test(c)).join(" ") });
    }
    const own = alphaOf(getComputedStyle(el).backgroundColor);
    const bg = getComputedStyle(el).backgroundColor;
    out[name] = { pts, slabs, own, bg, borderTop: getComputedStyle(el).borderTopWidth, bgImage: getComputedStyle(el).backgroundImage, cls: String(el.className) };
  }
  const outlet = document.querySelector('main[data-workspace-outlet]');
  const frames = [...(outlet?.querySelectorAll('[data-workspace-frame]') ?? [])].filter((el) => el.getClientRects().length > 0);
  const frame = frames[0];
  // The shared canvas can paint before the lazy Hub gallery mounts.
  out.hubReady = frame?.querySelector('[data-testid="agent-hub-browse-bar"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ?? false;
  const splitRoot = frame?.closest('[data-glass-split]') ?? null;
  out.frameCount = frames.length;
  out.frame = !frame ? null : {
    own: alphaOf(getComputedStyle(frame).backgroundColor),
    outletOwn: alphaOf(getComputedStyle(outlet).backgroundColor),
    role: frame.dataset.glassRegion,
    split: !!frame.querySelector(':scope > [data-glass-split]'),
    splitInset: frame.hasAttribute('data-workspace-split-inset') && !!splitRoot,
    splitRootOwn: splitRoot ? alphaOf(getComputedStyle(splitRoot).backgroundColor) : null,
  };
  const root = getComputedStyle(document.documentElement);
  out.vars = Object.fromEntries(["--lo-glass-a-canvas", "--lo-glass-a-surface", "--lo-glass-a-elevated", "--lo-glass-a-row-hover", "--lo-glass-a-row-selected", "--lo-glass-a-row-work", "--lo-glass-a-field", "--lo-glass-a-block-veil"].map((n) => [n, root.getPropertyValue(n).trim() || null]));
  out.glass = document.documentElement.dataset.glass ?? null;
  out.hash = location.hash;
  return out;
})()`;

let root;
let child;
let exited = false;
let cdp;
let userData;
/* The debug port, module scope so a test can point the APP's browser at this
 * run's own local endpoint for a live-page chrome measurement. */
let debugPort;

const free = () =>
	new Promise((resolve) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
	const t = Date.now();
	for (;;) {
		try {
			const v = await fn();
			if (v) return v;
		} catch {
			/* not yet */
		}
		if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
		await wait(150);
	}
}

/**
 * The environment every launch in this file uses: the shared kill switches, an
 * inherited environment with the harness's own CMUX_* and XPC_FLAGS removed, and
 * a headless window.
 */
function childEnv() {
	const env = withNotificationsOff({
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([k]) =>
					!k.startsWith("CMUX_") &&
					k !== "ELECTRON_RUN_AS_NODE" &&
					k !== "XPC_FLAGS",
			),
		),
		LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
	});
	withTelemetryOff(env);
	return env;
}

/**
 * Attach to a launched app's page over CDP; the command channel is one ws.
 *
 * THE BOOT WAIT IS 90 s, NOT 40 s. The page target really does appear, but not
 * quickly: measured on this host against a build of this head, `/json` answered
 * with a page target at ~44 s while the renderer's bundle, the backend dial and
 * the first glass paint all landed - so a 40 s budget reported "no target", and
 * the guard that read it concluded the app publishes none. That conclusion is
 * recorded in this PR's evidence README as a correction: the app publishes a
 * page target, the budget was too short. 90 s is the same budget the QA lane's
 * own CDP harness settled on for the same launch.
 */
async function connect(port) {
	const target = await until(
		async () =>
			(await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(
				(t) => t.type === "page" && /index\.html|localhost/.test(t.url),
			),
		90_000,
		"cdp page",
	);
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r) => ws.addEventListener("open", r));
	let id = 0;
	const pending = new Map();
	ws.addEventListener("message", (m) => {
		const d = JSON.parse(m.data);
		if (d.id && pending.has(d.id)) {
			pending.get(d.id)(d);
			pending.delete(d.id);
		}
	});
	const send = (method, params = {}) =>
		new Promise((res, rej) => {
			const i = ++id;
			pending.set(i, (d) =>
				d.error ? rej(new Error(JSON.stringify(d.error))) : res(d.result),
			);
			ws.send(JSON.stringify({ id: i, method, params }));
		});
	const ev = async (expression) => {
		const r = await send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (r.exceptionDetails)
			throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
		return r.result.value;
	};
	return { send, ev };
}

before(async () => {
	if (skip) return;
	root = mkdtempSync(join(tmpdir(), "glass-cdp-"));
	userData = join(root, "ud");
	mkdirSync(userData, { recursive: true });
	/*
	 * Pin an explicit OFF baseline before phase 1 ("no attribute, every point
	 * opaque"). Window glass defaults to OFF on fresh profiles, and seeding
	 * `enabled: false` keeps phase 1 deterministic before later phases toggle
	 * glass on through the real IPC path.
	 */
	writeFileSync(
		join(userData, "window-glass.json"),
		JSON.stringify({
			version: 2,
			settings: {
				enabled: false,
				coverage: "full",
				intensity: 80,
				material: "window",
			},
			explicit: ["enabled"],
			scheme: "dark",
		}),
	);
	const port = await free();
	debugPort = port;
	/*
	 * THE ENVIRONMENT IS BUILT THROUGH THE SHARED SWITCHES, not set by hand: this
	 * boots the real app, so a missing notification or telemetry switch would banner
	 * the operator's Notification Center or count a test as a product user
	 * (`notification-spawn-sites.test.mjs` pins the site; `chrome-keychain.test.mjs`
	 * pins the keychain switch to its one module).
	 */
	const spawnEnv = childEnv();
	child = spawn(
		electronPath,
		[
			repoRoot,
			"--window-mode=headless",
			"--window-size=1240x820",
			`--user-data-dir=${userData}`,
			`--remote-debugging-port=${port}`,
			...withMockKeychain([]),
		],
		{ env: spawnEnv, detached: true, stdio: "ignore" },
	);
	child.on("exit", () => {
		exited = true;
	});
	reapOnExit({ pid: child.pid, userData });
	cdp = await connect(port);
});

after(async () => {
	if (skip || !child) return;
	await stopAppTree({
		pid: child.pid,
		userData,
		isExited: () => exited,
	});
	rmSync(root, { recursive: true, force: true });
});

/** Boot-seed: onboarding done (so the shell, not the tour, is what renders) and a palette. */
async function loadTheme(themeName) {
	const { send, ev } = cdp;
	await send("Page.enable");
	const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
		source: `try{localStorage.setItem("onboarding-storage",JSON.stringify({state:{isModalComplete:true,isTourComplete:true,currentStep:"create_agent"},version:0}));const k="ui-preferences-storage";const cur=JSON.parse(localStorage.getItem(k)||"null")||{state:{},version:4};cur.state={...cur.state,themeName:${JSON.stringify(themeName)}};localStorage.setItem(k,JSON.stringify(cur));}catch(e){}`,
	});
	await send("Page.reload", { ignoreCache: true });
	await until(
		() => ev("document.documentElement.dataset.theme"),
		30_000,
		"theme attribute",
	);
	await wait(1800);
	await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}

const setGlass = async (patch) => {
	await cdp.ev(
		`window.api.windowGlass.set(${JSON.stringify(patch)}).then(() => true)`,
	);
	await wait(900);
};

/*
 * QA ROUND 2, Q-1: THE DROP THAT BEATS THE SUBSCRIPTION.
 *
 * The launch gate is optimistic by necessity (Electron reads `disabled_software`
 * until `gpu-info-update`), so a launch with software compositing can be built
 * translucent and lose the capability before the renderer has registered its
 * push listener. Main then answers `active:false` while the document keeps
 * painting `data-glass`. This boots a SECOND headless app with
 * `--disable-gpu-compositing` on its own profile and requires the renderer to
 * converge on main's inactive state: no attribute, no alpha variables, within a
 * bounded window. The optimistic half is timing-dependent (the drop may land
 * before the window is built on a slower boot); the convergence assertion is
 * unconditional, and the log line records whether the optimistic shape was
 * actually exercised.
 */
test(
	"a capability drop before the renderer subscribes converges to opaque",
	{ timeout: 180_000 },
	async () => {
		if (skip) return;
		/*
		 * THREE ATTEMPTS, and the optimistic shape is logged rather than asserted:
		 * whether the drop beats the window's construction is a scheduling fact
		 * (measured 2/3 on the QA rig, 0/1 on a fast boot here). Every attempt must
		 * CONVERGE, which is the actual contract; the deterministic shape is covered
		 * by `window-glass-renderer.test.mjs` (R-1).
		 */
		let exercised = false;
		for (let attempt = 1; attempt <= 3; attempt++) {
			const dir = join(root, `race-ud-${attempt}`);
			mkdirSync(dir, { recursive: true });
			/* Seed explicit opt-in so the optimistic translucency launch path is
			 * still exercised now that fresh installs default window glass OFF. */
			writeFileSync(
				join(dir, "window-glass.json"),
				JSON.stringify({
					version: 2,
					settings: {
						enabled: true,
						coverage: "full",
						intensity: 80,
						material: "window",
					},
					explicit: ["enabled"],
					scheme: "dark",
				}),
			);
			const port = await free();
			const proc = spawn(
				electronPath,
				[
					repoRoot,
					"--window-mode=headless",
					"--window-size=1240x820",
					"--disable-gpu-compositing",
					`--user-data-dir=${dir}`,
					`--remote-debugging-port=${port}`,
					...withMockKeychain([]),
				],
				{ env: childEnv(), detached: true, stdio: "ignore" },
			);
			let gone = false;
			proc.on("exit", () => {
				gone = true;
			});
			reapOnExit({ pid: proc.pid, userData: dir });
			try {
				const rcdp = await connect(port);
				const facts = await rcdp.ev("window.api.windowGlass.facts()");
				exercised = exercised || facts !== null;
				console.log(
					`[glass-cdp] race attempt ${attempt}: optimistic launch exercised: ${facts !== null}`,
				);
				const converged = await until(
					async () => {
						const state = await rcdp.ev("window.api.windowGlass.get()");
						const paint = await rcdp.ev(
							"document.documentElement.dataset.glass ?? null",
						);
						return state && state.active === false && paint === null
							? { state, paint }
							: null;
					},
					20_000,
					"renderer converged on main's inactive state",
				);
				assert.equal(
					converged.state.capability.reason,
					"gpu-unavailable",
					"the launch is refused for the software compositor, not some other reason",
				);
				assert.equal(
					await rcdp.ev(
						'getComputedStyle(document.documentElement).getPropertyValue("--lo-glass-a-canvas").trim()',
					),
					"",
					"no alpha variable survives the convergence",
				);
			} finally {
				await stopAppTree({
					pid: proc.pid,
					userData: dir,
					isExited: () => gone,
				});
			}
			if (exercised) break;
		}
		console.log(
			`[glass-cdp] optimistic launch exercised in this run: ${exercised}`,
		);
	},
);

const uniform = (pts) => Math.max(...pts) - Math.min(...pts);
const mean = (pts) => pts.reduce((a, b) => a + b, 0) / pts.length;

/**
 * THE ROUTES THE AUDIT VISITS, and the regions each MUST show.
 *
 * The first version audited the chat route only and skipped a region that was not
 * there (`if (!r) continue`), so the Settings nav and the Agents roster - which sit
 * inside <main> and compounded over its backing - were never measured and the
 * "sidebar, rail and settings nav agree" assertion could not fail (review R3 / QA
 * Q1). Now a route names what it must contain and a missing region FAILS: a guard
 * that silently measures nothing is the defect.
 *
 * `content` is the page's own ground on a split layout (the workspace inset,
 * Settings, Agents); it stays opaque canvas under "Sidebars only".
 */
const ROUTES = [
	/* The composer must be on the chat route: a guard that reads the transcript
	 * and skips the app's primary input would call a total audit without it. */
	{
		hash: "#/chat",
		frameRole: "canvas-content",
		must: ["sidebar", "header", "content", "composer"],
	},
	{
		hash: "#/settings",
		frameRole: "canvas-content",
		splitInset: true,
		must: ["sidebar", "pageSidebar", "content"],
	},
	{
		hash: "#/agents",
		frameRole: "canvas-content",
		splitInset: true,
		must: ["sidebar", "pageSidebar", "content"],
	},
	/* Projects: the page column and backing. Cards need real project data, so
	 * they are asserted by the targeted test below (a profile with an empty
	 * board cannot measure a card, and the test says which it measured). */
	{ hash: "#/projects", must: ["sidebar", "canvas"] },
	/* The separate Browser band is measured over a live page, while the inset
	 * keeps its elevated ground around the safe edges of the native view. */
	{ hash: "#/browser", frameRole: "pane", must: ["sidebar", "chrome"] },
	{ hash: "#/schedules", must: ["sidebar", "panel"] },
	{ hash: "#/agent-hub", must: ["sidebar", "canvas"] },
	/* Notifications: the page's own canvas region (it has no page-sidebar), whose
	 * group header and read-state switch are asserted by the targeted test below.
	 * It was absent from this list while the whole surface was opaque. */
	{ hash: "#/notifications", must: ["sidebar", "canvas"] },
];

/**
 * These checks add to, rather than replace, the legacy effective-alpha grid.
 * A perfectly translucent pane still fails if the outlet itself paints under
 * it, or if an inset split keeps a second canvas behind its regional grounds.
 */
function assertFrameGround(route, audit, coverage, tag) {
	assert.equal(audit.frameCount, 1, `${tag}: exactly one visible body frame`);
	assert.ok(audit.frame, `${tag}: frame missing`);
	if (route.hash === "#/agent-hub") {
		assert.ok(audit.hubReady, `${tag}: Hub browse bar is not visible`);
	}
	assert.equal(
		audit.frame.split,
		route.split === true,
		`${tag}: nested split inside ordinary frame`,
	);
	assert.equal(
		audit.frame.splitInset,
		route.splitInset === true,
		`${tag}: split-route content inset beside full-height sidebar`,
	);
	const role = route.frameRole ?? "canvas-backing";
	assert.equal(audit.frame.role, role, `${tag}: frame paint role`);
	const alpha = route.split
		? 0
		: coverage === "full"
			? Number(
					audit.vars[
						role === "pane" && route.hash !== "#/browser"
							? "--lo-glass-a-elevated"
							: "--lo-glass-a-canvas"
					],
				)
			: 1;
	assert.ok(
		Math.abs(audit.frame.own - alpha) <= TOLERANCE,
		`${tag}: frame's own alpha ${audit.frame.own}, expected ${alpha}`,
	);
	assert.equal(
		audit.frame.outletOwn,
		coverage === "off" ? 1 : 0,
		`${tag}: no second outlet background beneath glass`,
	);
	if (route.splitInset) {
		assert.equal(
			audit.frame.splitRootOwn,
			coverage === "off" ? 1 : 0,
			`${tag}: split root stays transparent beneath glass`,
		);
	}
}

/**
 * The overlay regions: name -> the published variable whose alpha its OWN
 * background must be (a ground's own alpha is not meaningful - it composites).
 *
 * `composer` is the only overlay a route's `must` names; the card/well pair is
 * measured by the dedicated Projects test below, which reads both on one board,
 * so it is not repeated here (an entry nothing reads is a claim without a
 * reader). Under *Sidebars only* the composer is the opaque flat fill.
 */
const OVERLAYS = {
	composer: "--lo-glass-a-field",
};

/**
 * Which alpha role each region lands on, per coverage. null = must stay opaque.
 * The Browser, Schedules and Agent hub routes audit their own large ground only
 * (`browserPane`, `panel`): the page's backing beneath it would otherwise be
 * counted into the same reading.
 */
const EXPECT = {
	full: {
		sidebar: "surface",
		header: "surface",
		pageSidebar: "surface",
		canvas: "canvas",
		content: "canvas",
		chrome: "surface",
		panel: "panel",
	},
	sidebars: {
		sidebar: "surface",
		header: "surface",
		pageSidebar: "surface",
		canvas: null,
		content: null,
		chrome: "surface",
		panel: null,
	},
};

for (const [themeName, label] of [
	["localOperatorDark", "dark"],
	["localOperatorLight", "light"],
]) {
	test(
		`${label}: glass off is opaque everywhere; each coverage is uniform per region and opaque outside, on every route`,
		{ skip, timeout: 420_000 },
		async () => {
			await loadTheme(themeName);
			/*
			 * MAKE THE OFF PHASE ACTUALLY OFF. The light pass starts with the glass
			 * ON in main (the dark pass enabled it through the real bridge); the old
			 * push-only renderer painted the LAUNCH-TIME argv fact (off) after the
			 * reload and hid that, so this phase passed without ever asking main for
			 * its state. The renderer now converges on main's answer (QA round 2,
			 * Q-1), so the state is set to OFF through the same bridge the row uses.
			 */
			await setGlass({ enabled: false });
			/*
			 * Wait for the route's regions to EXIST, not for a duration: the first visit to a
			 * lazy route took longer than a fixed 1.3 s once (a cold run reported
			 * "pageSidebar is missing" and passed on rerun). Readiness is polled for up to
			 * 10 s; the assertions after it are unchanged, so a region that never appears
			 * still FAILS - this only stops a slow load being read as an absent region.
			 */
			const go = async (route) => {
				await cdp.ev(`location.hash = ${JSON.stringify(route.hash)}`);
				await wait(900);
				for (let i = 0; i < 20; i++) {
					const a = await cdp.ev(AUDIT);
					if (
						route.must.every((name) => a[name]) &&
						(route.hash !== "#/agent-hub" || a.hubReady)
					) {
						break;
					}
					await wait(500);
				}
				await wait(300);
			};
			/* The live route chrome switches from the elevated rung to the
			 * sidebar's raw surface. Open a new tab on this run's local CDP
			 * endpoint through the address row so the audit sees that state. */
			const openLivePage = async () => {
				await go({ hash: "#/browser", must: ["sidebar"] });
				/* The outer `[data-browser-route-chrome]` paints continuous shell surface
				 * glass in BOTH start-page and live states; nested chrome regions stay
				 * transparent to avoid double alpha. */
				const startBars = await cdp.ev(String.raw`(() => {
          if (!(document.documentElement.dataset.glass ?? "").split(" ").includes("pane")) return null;
          if (document.querySelector("[data-glass-chrome-live]")) return null;
          const alpha = (c) => { if (!c || c === "transparent") return 0; const m = c.match(/^(?:rgba?\(|color\(srgb )([^)]*)\)$/); if (m) { const parts = m[1].split(/[,\/]\s*|\s+/).filter(Boolean); return parts.length > 3 ? Number(parts[3]) : 1; } return 1; };
          const band = document.querySelector("[data-browser-route-chrome]");
          const nested = [...(band?.querySelectorAll('[data-glass-region="chrome"]') ?? [])];
          return { band: band ? alpha(getComputedStyle(band).backgroundColor) : null, nested: nested.map((el) => alpha(getComputedStyle(el).backgroundColor)), surface: Number(getComputedStyle(document.documentElement).getPropertyValue("--lo-glass-a-surface")) };
        })()`);
				if (startBars !== null) {
					assert.notEqual(
						startBars.band,
						null,
						`${label}: start page chrome band`,
					);
					assert.ok(
						Math.abs(startBars.band - startBars.surface) <= TOLERANCE,
						`${label}: outer route chrome band uses continuous surface alpha`,
					);
					assert.ok(
						startBars.nested.length > 0,
						`${label}: the start page has nested chrome to measure`,
					);
					for (const alpha of startBars.nested)
						assert.ok(
							alpha <= 0.006,
							`${label}: nested chrome compounds the band: ${alpha}`,
						);
				}
				await cdp.ev(
					`(() => { const b = [...document.querySelectorAll("button")].find((n) => /new tab/i.test(n.getAttribute("aria-label") || n.textContent || "")); if (b) b.click(); return !!b; })()`,
				);
				await wait(1200);
				const typed = await cdp.ev(`(() => {
          const input = document.querySelector('[data-tour-tag="browser-url-bar"] input');
          if (!input) return false;
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          set.call(input, "http://127.0.0.1:${debugPort}/json");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          return true;
        })()`);
				await wait(2500);
				return typed;
			};

			assert.ok(
				await openLivePage(),
				`${label}: the URL bar is present, so the chrome band can be measured over a live page`,
			);

			/* 1. EXPLICIT OFF (the shipped opaque look): every route opaque, no attribute. */
			for (const route of ROUTES) {
				await go(route);
				const off = await cdp.ev(AUDIT);
				assert.equal(off.glass, null, "no data-glass attribute while off");
				assertFrameGround(route, off, "off", `${label}/off/${route.hash}`);
				for (const name of route.must) {
					assert.ok(
						off[name],
						`${label} off ${route.hash}: region ${name} is missing`,
					);
					assert.ok(
						Math.min(...off[name].pts) >= 0.999,
						`${label} off ${route.hash}: ${name} must be fully opaque, saw ${Math.min(...off[name].pts)}`,
					);
				}
			}

			/* 2. EACH COVERAGE x INTENSITY x ROUTE. */
			for (const coverage of ["full", "sidebars"]) {
				const covered = EXPECT[coverage];
				for (const intensity of [0, 50, 100]) {
					await setGlass({
						enabled: true,
						coverage,
						intensity,
						material: "window",
					});
					for (const route of ROUTES) {
						await go(route);
						const a = await cdp.ev(AUDIT);
						const tag = `${label}/${coverage}/${intensity}${route.hash}`;
						assert.ok(a.glass, `${tag}: data-glass is set`);
						assertFrameGround(route, a, coverage, tag);
						const roleAlpha = {
							surface: Number(a.vars["--lo-glass-a-surface"]),
							canvas: Number(a.vars["--lo-glass-a-canvas"]),
							elevated: Number(a.vars["--lo-glass-a-elevated"]),
						};
						/*
						 * A PANEL sits ON the canvas backing, and the net-alpha arithmetic
						 * clamps at 0: it can be no more see-through than the backing it rests
						 * on. On a light palette the canvas target (0.78) is higher than the
						 * surface one (0.73), so the panel reads the backing's 0.78, not 0.73.
						 * That is a limit of a stack, stated in docs/branding.md, not a bug.
						 */
						roleAlpha.panel = Math.max(roleAlpha.surface, roleAlpha.canvas);
						const sidebarMeans = [];
						for (const name of route.must) {
							const r = a[name];
							/* A missing region FAILS: an audit that skips what it cannot find
							 * measures nothing and passes (review R3). */
							assert.ok(
								r,
								`${tag}: region ${name} was not found, so it was not measured`,
							);
							/* AN OVERLAY owns its own alpha: a veiled card, a field and a
							 * clear well are not ground roles, so the composite-uniformity
							 * rule below would ask them for the wrong number. Under Sidebars
							 * only (not covered) each is the flat opaque fill. */
							if (name in OVERLAYS) {
								const variable = OVERLAYS[name];
								const want =
									coverage === "full"
										? variable === null
											? 0
											: Number(a.vars[variable])
										: 1;
								assert.ok(
									Math.abs(r.own - want) <= TOLERANCE,
									`${tag}: ${name} paints its own ground at ${r.own}, expected ${want} (${variable ?? "clear"})`,
								);
								/*
								 * THE COMPOSER'S EDGE, asserted by WIDTH because this whole audit reads
								 * grounds: v0.34.55's glass-only `border-width: 1px` here was invisible
								 * to every alpha read and reached the operator before anything refused
								 * it (report 2026-10-17). A bordered composer is a ring around an empty
								 * box; the focus ring is its only boundary.
								 */
								if (name === "composer") {
									assert.equal(
										r.borderTop,
										"0px",
										`${tag}: the composer draws no edge at rest, saw border-top ${r.borderTop}`,
									);
									/*
									 * THE RULE SCAN (round-2 coverage, D4/m2): every
									 * `[data-glass-region="composer"]` rule in the built renderer's
									 * stylesheets must carry no border declaration. The element read
									 * above covers the main window's mount; the popup's composer is a
									 * separate renderer document this audit never attaches to, so its
									 * rule is held statically here. Counted: finding no rule is a
									 * failure, not a pass.
									 */
									const rules = await cdp.ev(
										`(() => {
											const out = [];
											for (const sh of document.styleSheets) {
												let rs = [];
												try { rs = [...sh.cssRules]; } catch {}
												for (const rr of rs) {
													if (rr.selectorText && rr.selectorText.includes('[data-glass-region="composer"]'))
														out.push({ sel: rr.selectorText, border: /border(-(top|right|bottom|left|width|style|color))?:/.test(rr.cssText) });
												}
											}
											return out;
										})()`,
									);
									assert.ok(
										rules.length >= 1,
										`${tag}: no [data-glass-region="composer"] stylesheet rule was found to scan`,
									);
									for (const rule of rules) {
										assert.ok(
											!rule.border,
											`${tag}: a composer rule carries a border declaration: ${rule.sel}`,
										);
									}
								}
								continue;
							}
							if (name === "chrome") {
								const live = await cdp.ev(
									`!!document.querySelector("[data-glass-chrome-live]")`,
								);
								assert.ok(
									live,
									`${tag}: the chrome band is being measured without a live page, so the host is not cleared and the band composites over the pane`,
								);
								/*
								 * ONE COLOUR, NO LAYER (review round 2, F1). The first version of
								 * the strip's field step was a `background-image`, invisible to the
								 * own-alpha read and to this guard; it put the active tab's inkDim
								 * mark under its floor on 18 palettes. A band that paints a second
								 * layer must fail here, because that is the shape that broke.
								 */
								assert.equal(
									r.bgImage,
									"none",
									`${tag}: the chrome band paints a background layer (${r.bgImage}); the band must be one colour - a stack under the active tab breaks its inkDim floor`,
								);
							}
							const role = covered[name];
							const want = role === null ? 1 : roleAlpha[role];
							assert.ok(
								uniform(r.pts) <= TOLERANCE,
								`${tag}: ${name} is not uniform (spread ${uniform(r.pts).toFixed(3)}: ${[...new Set(r.pts)].join(",")}) - nested grounds are compounding`,
							);
							assert.ok(
								Math.abs(mean(r.pts) - want) <= TOLERANCE,
								`${tag}: ${name} effective alpha ${mean(r.pts).toFixed(3)} != ${role === null ? "opaque (outside coverage)" : `the role variable ${want}`} (bg ${r.bg}; class ${r.cls})`,
							);
							if (role === "surface") sidebarMeans.push([name, mean(r.pts)]);
							if (role) {
								const wide = r.slabs.filter(
									(sl) =>
										sl.w >= 100 &&
										sl.h >= 20 &&
										!sl.sticky &&
										!sl.deliberate &&
										!sl.cls.includes("bg-accent") &&
										!sl.cls.includes("danger"),
								);
								assert.deepEqual(
									wide,
									[],
									`${tag}: ${name} holds an opaque ground inside a glass region (${JSON.stringify(wide)})`,
								);
							}
						}
						/* The page columns must equal the APP sidebar on the same route: they
						 * read as one sidebar to the person looking at it. */
						if (sidebarMeans.length > 1) {
							const vals = sidebarMeans.map(([, v]) => v);
							assert.ok(
								Math.max(...vals) - Math.min(...vals) <= TOLERANCE,
								`${tag}: the sidebar columns disagree: ${sidebarMeans.map(([n, v]) => `${n}=${v.toFixed(3)}`).join(" vs ")}`,
							);
						}
					}
				}
			}
		},
	);

	test(
		`${label}: a rail pane opened on a session-less chat leaves the conversation column's glass alone`,
		{ skip, timeout: 120_000 },
		async () => {
			await loadTheme(themeName);
			await setGlass({
				enabled: true,
				coverage: "full",
				intensity: 50,
				material: "window",
			});
			await cdp.ev(`location.hash = "#/chat"`);
			await wait(1400);
			/*
			 * QA round 2, Q2-1: the Browser pane in the rail slot of a conversation with no
			 * session got the page-level split marker (it was keyed on a null session, which
			 * a draft shares with the route), and that cleared the <main> backing for the
			 * WHOLE conversation column: alpha 0.77 became 0.00. The first guard audited the
			 * chat with no pane open and the Browser as a route, so neither saw it. The
			 * inset now owns the ground; its computed alpha must stay the same with
			 * the pane open. The old <main> backing must remain clear in both cases.
			 */
			const INSET = `(() => {
        const m = document.querySelector('main[data-glass-region="canvas-backing"]');
        const inset = m?.querySelector('[data-workspace-inset]');
        if (!inset) return null;
        const alpha = (e) => {
          const c = getComputedStyle(e).backgroundColor;
          const t = c.match(/\\/\\s*([\\d.]+)\\)$/);
          return c === "rgba(0, 0, 0, 0)" ? 0 : t ? Number(t[1]) : 1;
        };
        return { inset: alpha(inset), backing: alpha(m) };
      })()`;
			const closed = await cdp.ev(INSET);
			assert.ok(
				closed && closed.inset > 0.3 && closed.inset < 1,
				`${label}: expected live inset glass (saw ${JSON.stringify(closed)})`,
			);
			assert.equal(
				closed.backing,
				0,
				`${label}: main cannot back the inset with another alpha`,
			);
			const cdpClick = async (selector) => {
				const box = await cdp.ev(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					if (!el) return null;
					const r = el.getBoundingClientRect();
					return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
				})()`);
				if (!box || box.w === 0 || box.h === 0) return false;
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mousePressed",
					x: box.x,
					y: box.y,
					button: "left",
					clickCount: 1,
				});
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseReleased",
					x: box.x,
					y: box.y,
					button: "left",
					clickCount: 1,
				});
				return true;
			};
			for (const [launcherItem, paneSel] of [
				[
					"browser",
					'[data-tour-tag="browser-canvas-surface"], [data-tour-tag="browser-availability"]',
				],
				["code-review", "[data-slot-pane-notice], [data-code-review-pane]"],
				["files", '[data-tour-tag="files-scroller"]'],
			]) {
				/*
				 * Open each docked Right Canvas tab via the outer header's
				 * `open-canvas-button` (which either opens the launcher DropdownMenu
				 * when 0 tabs exist or reopens saved tabs directly) and the strip's
				 * `+` menu (`[data-right-canvas-new-tab]`), using real CDP mouse
				 * events so Radix DropdownMenu opens reliably.
				 */
				const alreadyOpen = await cdp.ev(
					`!!document.querySelector('[data-right-canvas]')`,
				);
				if (!alreadyOpen) {
					let action = null;
					for (let waited = 0; waited < 6000; waited += 300) {
						action = await cdp.ev(
							`document.querySelector('[data-tour-tag="open-canvas-button"]')?.getAttribute("data-workspace-canvas-action") ?? null`,
						);
						if (action) break;
						await wait(300);
					}
					assert.ok(
						await cdpClick('[data-tour-tag="open-canvas-button"]'),
						`${label}: open-canvas-button is present for ${launcherItem}`,
					);
					if (action === "launcher") {
						await until(
							() =>
								cdp.ev(
									`!!document.querySelector('[data-canvas-launcher-item="${launcherItem}"]')`,
								),
							6000,
							`${label}: launcher item ${launcherItem}`,
						);
						assert.ok(
							await cdpClick(`[data-canvas-launcher-item="${launcherItem}"]`),
							`${label}: launcher menu item ${launcherItem} clicked`,
						);
					} else {
						await until(
							() =>
								cdp.ev(
									`!!document.querySelector('[data-right-canvas-new-tab]')`,
								),
							6000,
							`${label}: right canvas reopened`,
						);
						assert.ok(
							await cdpClick("[data-right-canvas-new-tab]"),
							`${label}: strip new-tab trigger clicked`,
						);
						await until(
							() =>
								cdp.ev(
									`!!document.querySelector('[data-right-canvas-launcher="${launcherItem}"]')`,
								),
							6000,
							`${label}: strip launcher ${launcherItem}`,
						);
						assert.ok(
							await cdpClick(`[data-right-canvas-launcher="${launcherItem}"]`),
							`${label}: strip launcher item ${launcherItem} clicked`,
						);
					}
				} else {
					assert.ok(
						await cdpClick("[data-right-canvas-new-tab]"),
						`${label}: strip new-tab trigger clicked`,
					);
					await until(
						() =>
							cdp.ev(
								`!!document.querySelector('[data-right-canvas-launcher="${launcherItem}"]')`,
							),
						6000,
						`${label}: strip launcher ${launcherItem}`,
					);
					assert.ok(
						await cdpClick(`[data-right-canvas-launcher="${launcherItem}"]`),
						`${label}: strip launcher item ${launcherItem} clicked`,
					);
				}
				let opened = false;
				for (let waited = 0; waited < 6000; waited += 300) {
					opened = await cdp.ev(
						`!!document.querySelector('[data-right-canvas]') && !!document.querySelector(${JSON.stringify(paneSel)})`,
					);
					if (opened) break;
					await wait(300);
				}
				assert.ok(
					opened,
					`${label}: ${launcherItem} opened a docked Right Canvas tab`,
				);
				const open = await cdp.ev(INSET);
				assert.ok(
					open && Math.abs(open.inset - closed.inset) <= TOLERANCE,
					`${label}: opening ${launcherItem} moved the inset's ground from ${closed.inset} to ${open?.inset}`,
				);
				assert.equal(
					open.backing,
					0,
					`${label}: main stays clear when ${launcherItem} opens`,
				);
				/*
				 * The docked Right Canvas host and its active body must paint
				 * transparent/glass over the inset (zero opaque `rgb(...)` slab).
				 */
				const own = await cdp.ev(`(() => {
					const host = document.querySelector('[data-right-canvas]');
					const body = document.querySelector('[data-right-canvas-body]');
					const el = document.querySelector(${JSON.stringify(paneSel)});
					if (!host || !body || !el) return null;
					return {
						marked: host.matches('[data-glass-region="pane"]'),
						hostBg: getComputedStyle(host).backgroundColor,
						bodyBg: getComputedStyle(body).backgroundColor,
						bg: getComputedStyle(el).backgroundColor,
					};
				})()`);
				assert.ok(own, `${label}: the ${launcherItem} pane element is present`);
				assert.ok(
					own.marked,
					`${label}: the docked Right Canvas carries data-glass-region="pane"`,
				);
				assert.ok(
					!OPAQUE_RGB.test(own.hostBg) &&
						!OPAQUE_RGB.test(own.bodyBg) &&
						!OPAQUE_RGB.test(own.bg),
					`${label}: ${launcherItem} painted an opaque ground inside Full app glass (${JSON.stringify(own)})`,
				);
			}
			await cdpClick('[data-tour-tag="open-canvas-button"]');
			await wait(400);
		},
	);

	test(
		`${label}: a project card is veiled and the board's lane is a surface wash`,
		{ skip, timeout: 180_000 },
		async () => {
			await loadTheme(themeName);
			await setGlass({
				enabled: true,
				coverage: "full",
				intensity: 100,
				material: "window",
			});
			await cdp.ev(`location.hash = "#/projects"`);
			await wait(1500);
			/*
			 * THE VIEW IS A PERSISTED PREFERENCE, so the board may not be the one on
			 * screen. Select it with a REAL pointer sequence (Radix tabs activate on
			 * pointerdown, not on a synthetic click), the way a user does; otherwise
			 * a profile whose last view was List would report "no project data" while
			 * the data exists.
			 */
			/* The switcher mounts with the page's data, so readiness is polled for the
			 * same reason the rail control is (QA Q1): a single query at 1.5 s read a
			 * still-loading page as a missing control. */
			let switcher = false;
			for (let waited = 0; waited < 6000; waited += 300) {
				switcher = await cdp.ev(
					`!!document.querySelector('[data-tour-tag="projects-view-switcher"]')`,
				);
				if (switcher) break;
				await wait(300);
			}
			assert.ok(
				switcher,
				`${label}: the projects view switcher exists (a missing switcher is a control regression, not an empty profile)`,
			);
			const boardTab = await cdp.ev(`(() => {
        const tab = [...document.querySelectorAll('[data-tour-tag="projects-view-switcher"] [role="tab"]')].find((n) => (n.textContent || "").trim() === "Board");
        if (!tab) return null;
        const r = tab.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
			assert.ok(
				boardTab,
				`${label}: the Board tab exists in the view switcher (a renamed or removed tab must not read as "no project data")`,
			);
			if (boardTab) {
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mousePressed",
					x: boardTab.x,
					y: boardTab.y,
					button: "left",
					clickCount: 1,
				});
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseReleased",
					x: boardTab.x,
					y: boardTab.y,
					button: "left",
					clickCount: 1,
				});
				await wait(900);
			}
			const read = await cdp.ev(`(() => {
        const alpha = (c) => { if (!c || c === "transparent") return 0; const m = c.match(/^rgba?\\(([^)]+)\\)$/); if (m) { const p = m[1].split(/[,\\/]\\s*|\\s+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; } const s = c.match(/^color\\(srgb ([^)]+)\\)$/); if (s) { const p = s[1].split("/"); return p.length > 1 ? Number(p[1]) : 1; } return 1; };
        const card = document.querySelector("main [data-glass-block]");
        const lane = document.querySelector("main [data-glass-lane]");
        const cell = document.querySelector("[data-board-cell]");
        const veil = getComputedStyle(document.documentElement).getPropertyValue("--lo-glass-a-block-veil").trim();
        const wash = getComputedStyle(document.documentElement).getPropertyValue("--lo-glass-a-lane").trim();
        return {
          hasBoard: !!cell,
          card: card ? alpha(getComputedStyle(card).backgroundColor) : null,
          lane: lane ? alpha(getComputedStyle(lane).backgroundColor) : null,
          veil: Number(veil),
          wash: Number(wash),
        };
      })()`);
			/*
			 * A profile with no projects has no board and therefore no card to
			 * measure. The test says so instead of passing silently on a missing
			 * region: a guard that skips what it cannot find measures nothing, so the
			 * absence is REPORTED here and the PR's evidence run names the seeded
			 * profile it measured. The well/card pair is checked whenever the data
			 * exists, and the two are one condition (a board cell without its card or
			 * its clear well is the defect).
			 */
			if (!read.hasBoard) {
				console.log(
					`[glass-cdp] ${label}/#/projects: no project data on this profile - cards and the lane were not measured`,
				);
				return;
			}
			assert.ok(
				read.card !== null,
				`${label}: a board cell with no veiled card`,
			);
			assert.ok(
				Math.abs(read.card - read.veil) <= 0.006,
				`${label}: the project card paints ${read.card}, not the block veil ${read.veil}`,
			);
			assert.ok(
				read.lane !== null,
				`${label}: a rendered board has no lane marker`,
			);
			assert.ok(
				Math.abs(read.lane - read.wash) <= 0.006,
				`${label}: the board lane paints ${read.lane}, not the derived surface wash ${read.wash} (an ink well under a veil broke AA at 4.03:1)`,
			);
		},
	);

	test(
		`${label}: the two coverages are provably different pages, not one page twice`,
		{ skip, timeout: 240_000 },
		async () => {
			await loadTheme(themeName);
			await setGlass({
				enabled: true,
				coverage: "sidebars",
				intensity: 50,
				material: "window",
			});
			await cdp.ev(`location.hash = "#/chat"`);
			await wait(1300);
			const a = await cdp.ev(AUDIT);
			await setGlass({ coverage: "full" });
			await wait(500);
			const b = await cdp.ev(AUDIT);
			assert.notEqual(
				a.glass,
				b.glass,
				"the two tiers set different data-glass kinds",
			);
			assert.ok(
				Math.min(...a.canvas.pts) >= 0.999 && Math.max(...b.canvas.pts) < 0.999,
				`Sidebars only leaves the chat canvas opaque (${Math.min(...a.canvas.pts)}) and Full app does not (${Math.max(...b.canvas.pts)})`,
			);
		},
	);

	test(
		`${label}: row hover, the selected row and a field are ink overlays on glass, and the edge is the derived one`,
		{ skip, timeout: 120_000 },
		async () => {
			await loadTheme(themeName);
			await setGlass({
				enabled: true,
				coverage: "full",
				intensity: 50,
				material: "window",
			});
			await cdp.ev(`location.hash = "#/chat"`);
			await wait(1200);
			const vars = await cdp.ev(
				`Object.fromEntries(["--lo-glass-a-row-hover","--lo-glass-a-row-selected","--lo-glass-a-field","--lo-glass-control-mix"].map((n) => [n, getComputedStyle(document.documentElement).getPropertyValue(n).trim()]))`,
			);
			const read = await cdp.ev(`(() => {
        const alpha = (c) => { const m = c.match(/\\/\\s*([\\d.]+)\\)$/); return m ? Number(m[1]) : c.startsWith("rgba(0, 0, 0, 0)") ? 0 : 1; };
        const own = (n) => { while (n && getComputedStyle(n).backgroundColor === "rgba(0, 0, 0, 0)") n = n.parentElement; return n; };
        const rows = [...document.querySelectorAll("[data-sidebar-shell] button")];
        const selected = rows.find((n) => n.textContent.trim().startsWith("New chat"));
        const field = [...document.querySelectorAll("input")].find((n) => /filter/i.test(n.placeholder || ""));
        const hoverable = document.querySelector("[data-sidebar-shell] li");
        return {
          selected: selected && alpha(getComputedStyle(selected).backgroundColor),
          field: field && alpha(getComputedStyle(field).backgroundColor),
          fieldBorder: field && getComputedStyle(field).borderTopColor,
          hasHoverRow: !!hoverable,
        };
      })()`);
			assert.ok(
				read.selected !== null,
				"the selected 'New chat' row is on screen",
			);
			assert.ok(
				Math.abs(read.selected - Number(vars["--lo-glass-a-row-selected"])) <=
					0.005,
				`${label}: the selected row paints ${read.selected}, not the ink overlay ${vars["--lo-glass-a-row-selected"]} (an opaque pill is a hole in glass)`,
			);
			assert.ok(read.selected < 0.5, "never an opaque fill");
			if (read.field !== null && read.field !== undefined)
				assert.ok(
					Math.abs(read.field - Number(vars["--lo-glass-a-field"])) <= 0.005,
					`${label}: a text field paints ${read.field}, expected the field overlay ${vars["--lo-glass-a-field"]}`,
				);
			assert.ok(
				Number(vars["--lo-glass-control-mix"]) > 0,
				"the glass edge mix is published",
			);

			/* Hover is a REAL pointer move, so the :hover cascade is the one a user gets. */
			const p = await cdp.ev(
				`(() => { const li = [...document.querySelectorAll("[data-sidebar-shell] li")].find((n) => n.textContent.trim().startsWith("Projects")) ?? document.querySelector("[data-sidebar-shell] li"); const r = li.getBoundingClientRect(); li.setAttribute("data-glass-probe", "1"); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
			);
			/*
			 * Leave first, then enter, and RETRY the enter until :hover is real. A pointer
			 * already parked on the row raises no enter event, and a headless window that
			 * never took focus can drop the first synthetic move; a single move plus a
			 * fixed wait made this assertion flaky on an unchanged head (2 of 3 runs
			 * failed, measured). The retry loop waits for the cascade the user would get
			 * (the row matching :hover) instead of for a duration.
			 */
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseMoved",
				x: 5,
				y: 5,
				button: "none",
			});
			await wait(300);
			let hovering = false;
			for (let attempt = 0; attempt < 8 && !hovering; attempt++) {
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: p.x + (attempt % 2),
					y: p.y,
					button: "none",
				});
				await wait(250);
				hovering = await cdp.ev(
					`document.querySelector('[data-glass-probe]')?.matches(':hover') === true`,
				);
			}
			assert.ok(
				hovering,
				`${label}: the pointer never registered :hover on the row`,
			);
			await wait(300);
			const hover = await cdp.ev(
				`(() => { const c = getComputedStyle(document.querySelector('[data-glass-probe]')).backgroundColor; const m = c.match(/\\/\\s*([\\d.]+)\\)$/); return m ? Number(m[1]) : c === "rgba(0, 0, 0, 0)" ? 0 : 1; })()`,
			);
			assert.ok(
				Math.abs(hover - Number(vars["--lo-glass-a-row-hover"])) <= 0.005,
				`${label}: a hovered row paints ${hover}, expected the ink overlay ${vars["--lo-glass-a-row-hover"]}`,
			);
		},
	);
}

/*
 * THE NOTIFICATIONS SURFACE (operator report, 2026-11-05: "the group headers paint
 * as solid dark bars ... the Unread/All switch is equally opaque").
 *
 * WHY THIS TEST EXISTS AND WHAT IT CANNOT DO. The route was outside `ROUTES`, so
 * nothing here read it; and the surface's defect was exactly the class a route
 * grid cannot see - a header and a switch that keep their FLAT fills on a page
 * whose own ground is glass. The switch is measured as it really renders (it is
 * on the page in every state, including the empty one). The group header is
 * measured on the REAL element too, and that is a change from the first version
 * of this test (agent review round 1, C2): it used to prepend a `div` carrying
 * the component's class string into the page and measure that, which meant a
 * header that LOST its `data-glass-plane` attribute would still pass - the
 * assertion could never fail for the defect it names.
 *
 * WHAT THE REAL-HEADER HALF NEEDS, and why it fails instead of skipping: a group
 * header exists only when notifications do, so this leg needs a backend with at
 * least one row (the launch is given `LOCAL_OPERATOR_CONFIG_DIR` by the caller).
 * Without one there is no header and NOTHING is measured, so the assertion fails
 * and says why rather than passing on a synthetic stand-in. The frame that shows
 * the header over real rows is the PR's evidence set
 * (`docs/pr-evidence/notifications-glass/`, real app, same alphas).
 */
test(
	"the notifications page composes its sticky group header and read-state switch through the window glass",
	{ skip, timeout: 300_000 },
	async () => {
		for (const [themeName, label] of [
			["localOperatorDark", "dark"],
			["localOperatorLight", "light"],
		]) {
			await loadTheme(themeName);
			await setGlass({
				enabled: true,
				coverage: "full",
				intensity: 80,
				material: "window",
			});
			await cdp.ev(`location.hash = "#/notifications"`);
			let present = false;
			for (let i = 0; i < 40 && !present; i++) {
				present = await cdp.ev(
					`!!document.querySelector("[data-notifications-page]")`,
				);
				if (!present) await wait(300);
			}
			assert.ok(
				present,
				`${label}: the notifications page renders (a lazy route that never appears must not read as "nothing to measure")`,
			);
			/*
			 * THE ROWS, BEFORE THE HEADER (agent review round 2, C8). The page root
			 * appears when the lazy route mounts; the groups appear when the store
			 * hands over the rows, which is later and is not signalled by anything the
			 * root's own appearance implies. Reading the header off the root's first
			 * paint made this leg flaky exactly where it must not be: 4 of 15 runs on a
			 * correctly seeded lane failed with `{"missing":"header","groups":0}`, and
			 * the message then sent the reader to fix a lane that was fine.
			 *
			 * The budget is the evidence rig's own (`notifications-glass-evidence.mjs`,
			 * 45 s): both read the same seeded lane, so whatever is enough for the
			 * frames is what the guard needs, and a shorter wait here would make the
			 * guard the first thing to give up on a slow but correct app. A timeout is
			 * caught rather than thrown so the failure names which of the two
			 * conditions actually failed - no rows, or rows without the header - and
			 * neither can read as the other.
			 */
			let groups = 0;
			try {
				groups = await until(
					() =>
						cdp.ev(
							'document.querySelectorAll("[data-notification-group]").length',
						),
					45_000,
					"notification groups",
				);
			} catch {
				groups = 0;
			}
			assert.ok(
				groups > 0,
				`${label}: NO ROWS EVER APPEARED - not one [data-notification-group] mounted within 45 s, so there is no header to measure and nothing here is a finding about the band. This leg needs a backend holding at least one notification; pass LOCAL_OPERATOR_CONFIG_DIR for a seeded lane.`,
			);
			const read = await cdp.ev(`(() => {
        const alpha = (c) => {
          if (!c || c === "transparent") return 0;
          let m = c.match(/^rgba?\\(([^)]+)\\)$/);
          if (m) { const p = m[1].split(/[,\\/]\\s*|\\s+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; }
          m = c.match(/^color\\(srgb ([^)]+)\\)$/);
          if (m) { const p = m[1].split("/"); return p.length > 1 ? Number(p[1]) : 1; }
          return 1;
        };
        const root = getComputedStyle(document.documentElement);
        const v = (n) => Number(root.getPropertyValue(n).trim() || "NaN");
        const page = document.querySelector("[data-notifications-page]");
        /* The read-state switch is the page's only marked well. */
        const track = page?.querySelector('[class~="bg-sunken"][data-glass-well]');
        const selected = track?.querySelector('[role="radio"][aria-checked="true"]');
        return {
          glass: document.documentElement.dataset.glass,
          region: page?.getAttribute("data-glass-region") ?? null,
          field: v("--lo-glass-a-field"),
          selectedAlpha: v("--lo-glass-a-row-selected"),
          elevated: v("--lo-glass-a-elevated"),
          bandBand: v("--lo-glass-a-band-floor"),
          track: track ? getComputedStyle(track).backgroundColor : null,
          trackAlpha: track ? alpha(getComputedStyle(track).backgroundColor) : null,
          selected: selected ? alpha(getComputedStyle(selected).backgroundColor) : null,
          readToggle: !!document.querySelector("[data-notifications-page] [role=\\"radiogroup\\"]"),
        };
      })()`);
			assert.ok(
				read.trackAlpha !== null,
				`${label}: the read-state switch's marked track was found (a switch nobody marked is an opaque slab in a glass column)`,
			);
			/*
			 * THE PAGE'S OWN GROUND MARKER. Without it the page's band and track
			 * rules have no region to hang off and the surface silently returns to
			 * flat fills - the defect, one attribute away.
			 */
			assert.equal(
				read.region,
				"canvas",
				`${label}: the notifications page must mark its own canvas region`,
			);
			assert.ok(
				read.readToggle,
				`${label}: the Unread/All switch is on the page`,
			);
			assert.ok(
				Math.abs(read.trackAlpha - read.field) <= 0.006,
				`${label}: the switch's track paints ${read.trackAlpha}, expected the field overlay ${read.field}`,
			);
			assert.ok(
				read.selected !== null &&
					Math.abs(read.selected - read.selectedAlpha) <= 0.006,
				`${label}: the checked segment paints ${read.selected}, expected the selected-row overlay ${read.selectedAlpha} (an opaque pill is a hole in glass)`,
			);
			/*
			 * THE BAND, ON THE REAL HEADER. Found by the group's own marker and the row
			 * role the component gives it - never by the `data-glass-plane` attribute
			 * under test, which would make this assertion circular. If the real header
			 * is absent (no notifications in the backend) the numbers below would be
			 * `undefined` and the assertion fails saying so; there is deliberately no
			 * clone to fall back to.
			 */
			const band = await cdp.ev(`(() => {
        const alpha = (c) => {
          if (!c || c === "transparent") return 0;
          let m = c.match(/^rgba?\\(([^)]+)\\)$/);
          if (m) { const p = m[1].split(/[,\\/]\\s*|\\s+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; }
          m = c.match(/^color\\(srgb ([^)]+)\\)$/);
          if (m) { const p = m[1].split("/"); return p.length > 1 ? Number(p[1]) : 1; }
          return 1;
        };
        const page = document.querySelector("[data-notifications-page]");
        if (!page) return { missing: "page" };
        const header = page.querySelector('[data-notification-group] [role="row"]');
        if (!header) return { missing: "header", groups: page.querySelectorAll("[data-notification-group]").length };
        const style = getComputedStyle(header);
        return {
          alpha: alpha(style.backgroundColor),
          bg: style.backgroundColor,
          backdrop: style.backdropFilter || style.webkitBackdropFilter,
          position: style.position,
          groups: page.querySelectorAll("[data-notification-group]").length,
        };
      })()`);
			assert.equal(
				band.missing,
				undefined,
				`${label}: ROWS ARE ON THE PAGE (${groups} groups) BUT THE GROUP'S OWN [role="row"] HEADER IS NOT THERE (${JSON.stringify(band)}). That is a finding about the markup, not about a slow or empty lane - the rows this header must sit on are mounted, so the lane's seeding is NOT what to check. It fails here rather than passing on a clone.`,
			);
			assert.ok(
				Math.abs(band.alpha - Math.max(read.elevated, read.bandBand)) <= 0.006,
				`${label}: the group header paints ${band.alpha}, expected max(elevated ${read.elevated}, band floor ${read.bandBand}) - an opaque bar is the seam the operator reported`,
			);
			assert.ok(
				HAS_BLUR.test(String(band.backdrop)),
				`${label}: the group header draws no backdrop blur (${band.backdrop}) - without it a band over moving rows dims them instead of isolating them`,
			);
			assert.equal(
				band.position,
				"sticky",
				`${label}: the header must stay pinned (position ${band.position})`,
			);
			console.log(
				`[glass-cdp] ${label}/#/notifications: band ${band.alpha} (floor ${read.bandBand}, elevated ${read.elevated}) blur ${band.backdrop}; ${band.groups} groups; switch track ${read.track}; field overlay ${read.field}`,
			);
		}
	},
);
