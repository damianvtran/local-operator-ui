/**
 * Fixed page program for the agent presence overlay: the pointer, its glyphs,
 * the click burst and the intent label an agent-driven tab shows.
 *
 * WHY IT IS DRAWN INSIDE THE PAGE. A native sibling view would swallow clicks
 * exactly where the agent points and is an opaque box on Windows and Linux;
 * restacking the page under a host view needs the app window rebuilt. Painted in
 * the page it is compositor-smooth, correct under scroll and zoom, identical on
 * every platform, and it appears in a recording — which is the point of showing
 * it on a tab nobody is watching.
 *
 * WHAT THE PAGE CAN AND CANNOT SEE. It runs in the host's isolated world, never
 * the page's own. It appends ONE element to `<html>` (outside `<body>`, so it is
 * in no `body.innerText`), `aria-hidden`, with a CLOSED shadow root whose
 * reference lives only in this closure. Everything after the install — position,
 * glyph, label — is a change to nodes INSIDE that root, so a page's
 * `MutationObserver` sees the install and nothing else. A page can therefore tell
 * that one unknown, inert `<div>` exists. It cannot read the label or follow the
 * pointer.
 *
 * WHY THE LABEL IS CSS GENERATED CONTENT AND NEVER A TEXT NODE. Measured on
 * Electron 45.1 (spike S1): with the label as a text node in the closed root,
 * page script could not reach it through `shadowRoot`, `innerText`, `outerHTML`
 * or `getHTML()`, but `window.find("<guess>")` matched it and
 * `getSelection().toString()` then returned it — a read of the model's words by
 * the page. Generated content (`::before { content: attr(data-t) }`) is not text
 * in the document: `find()` does not match it and it cannot be selected. The
 * attribute it reads lives on a node inside the closed root. The same property
 * keeps the person's own find-in-page from matching "Clicking".
 *
 * WHY NO `<style>` AND NO `style=""`: a page may ship
 * `Content-Security-Policy: style-src 'none'`. A constructable stylesheet and
 * CSSOM property writes are not subject to it (measured: zero violations). No
 * `innerHTML` either — a Trusted Types page refuses it — so every node is built
 * with the DOM API.
 *
 * SELF-HEALING: every `apply` carries the FULL state and first makes sure the
 * host node is still attached, re-attaching it if the page removed it. A page
 * that removes it again on the very next push is left alone for the rest of the
 * document (`dead`), so the host never fights a page's own DOM policing.
 *
 * BOUNDARY: the caller supplies DATA only — numbers, colours and already
 * localized strings — never source. It dispatches no event of its own, moves no
 * focus, issues no request and has `pointer-events: none`, so it can neither
 * receive a person's input nor be hit by `elementsFromPoint`.
 *
 * THE ONE THING A PAGE CAN OBSERVE AFTER THE INSTALL: entering the top layer
 * makes the browser fire `beforetoggle` / `toggle` at the node, and a capturing
 * listener on the document sees them. They carry no position and no text, but
 * they do say "the agent did something", so the node is re-raised only when
 * `raiseSeq` moves - which the host does for a command that ACTS on the page
 * and never for a read (agent review round 1, m2). A read stays as invisible
 * to the page as it was before the overlay existed.
 */

/** Everything constant for one install: `presence/constants.ts`, as data. */
export interface PresencePageConfig {
	schemes: Record<
		"light" | "dark",
		{
			fill: string;
			key: string;
			accent: string;
			pillBg: string;
			pillFg: string;
		}
	>;
	pillShadow: string;
	luminanceThreshold: number;
	burstMinContrast: number;
	moveEase: string;
	appearMs: number;
	morphThinkingMs: number;
	morphToolMs: number;
	morphEase: string;
	glyphFade: {
		outMs: number;
		toolInMs: number;
		arrowInMs: number;
		dotsInMs: number;
	};
	disc: {
		ms: number;
		ease: string;
		scale: readonly number[];
		opacity: readonly number[];
	};
	ring: {
		ms: number;
		ease: string;
		scale: readonly number[];
		opacity: readonly number[];
		borderPx: number;
	};
	ring2: {
		ms: number;
		delayMs: number;
		ease: string;
		scale: readonly number[];
		opacity: readonly number[];
		borderPx: number;
	};
	burstBasePx: number;
	burstTotalMs: number;
	press: { scale: number; ms: number };
	reducedAckMs: number;
	dots: { ms: number; staggerMs: number; opacity: readonly number[] };
	keys: { ms: number; staggerMs: number; opacity: readonly number[] };
	wheel: { ms: number; translateYPx: number; opacity: readonly number[] };
	pillIn: {
		opacityMs: number;
		transformMs: number;
		ease: string;
		risePx: number;
	};
	pillOutMs: number;
	labelSwap: { ms: number; fromOpacity: number; risePx: number };
	schemeMs: number;
	escalateThinkingMs: number;
	escalateThinkingElapsedMs: number;
	escalateExecutingMs: number;
}

/** A label template: literal text and the two values the page fills in. */
export type PresenceSegment = { t: string } | { v: "intent" | "duration" };

/** One push. Always the whole state. */
export interface PresencePageState {
	active: boolean;
	leaving: boolean;
	fadeMs: number;
	x: number;
	y: number;
	glyph: "arrow" | "dots" | "keys" | "scroll";
	clickSeq: number;
	moveMs: number;
	raiseSeq: number;
	scrollDirection: "up" | "down" | "left" | "right";
	executing: boolean;
	/** The pill never escalates to an elapsed wording while holding. */
	waiting: boolean;
	/** How long the current stretch has run, by the host's clock. */
	elapsedMs: number;
	/** `pageZoomFactor`: glyph and pill are counter-scaled to a constant size. */
	zoom: number;
	/** Hide for a capture; the answer resolves once the hide has painted. */
	hidden: boolean;
	locale: string;
	/** The model's intent, verbatim, or "". */
	intent: string;
	/** The host's localized label for this action. */
	label: string;
	/** Changes when the label's KEY changes (not on an elapsed tick). */
	labelId: string;
	thinking: string;
	thinkingElapsed: PresenceSegment[];
	workingElapsed: PresenceSegment[];
	intentElapsed: PresenceSegment[];
}

export interface PresencePageAnswer {
	ok: boolean;
	/** The page gave up for this document (see SELF-HEALING). */
	dead?: boolean;
	/** `prefers-reduced-motion: reduce`: the host skips its glide wait. */
	reduced: boolean;
	scheme: "light" | "dark";
}

export interface PresencePageApi {
	apply(
		state: PresencePageState,
	): PresencePageAnswer | Promise<PresencePageAnswer>;
	measure(): Record<string, unknown>;
}

export function presencePage(config: PresencePageConfig): PresencePageApi {
	const scope = globalThis as unknown as { __lopPresence?: PresencePageApi };
	if (scope.__lopPresence) return scope.__lopPresence;

	const SVG = "http://www.w3.org/2000/svg";
	const c = config;
	const reducedQuery = matchMedia("(prefers-reduced-motion: reduce)");
	const darkQuery = matchMedia("(prefers-color-scheme: dark)");

	// ---- stylesheet ----------------------------------------------------------

	const vars = (name: "light" | "dark"): string => {
		const s = c.schemes[name];
		return `--fill:${s.fill};--key:${s.key};--accent:${s.accent};--pill-bg:${s.pillBg};--pill-fg:${s.pillFg};`;
	};
	const paint = `fill ${c.schemeMs}ms linear, stroke ${c.schemeMs}ms linear`;
	// Liveness delays. Keys light one at a time in the order a hand would not
	// (k1,k6,k3,k5,k8,k2,k7,k4), so the loop reads as typing, not a sweep.
	//
	// EACH DELAY IS WRITTEN AT THE STATE RULE'S OWN SPECIFICITY, AFTER IT. The
	// state rule turns the loop on with the `animation` shorthand, and a
	// shorthand resets every longhand it covers, `animation-delay` included.
	// A bare `.d2{animation-delay}` loses to it (0,1,0 against 0,3,0), which is
	// how every dot and every key came to pulse in unison (design review round
	// 1, D1; `browser-presence-page-electron.test.mjs` reads the computed
	// delays).
	const keyOrder = [1, 6, 3, 5, 8, 2, 7, 4];
	const keyDelays = keyOrder
		.map(
			(k, i) =>
				`.w[data-state="keys"] .k${k}{animation-delay:${i * c.keys.staggerMs}ms}`,
		)
		.join("");
	const dotDelays = [1, 2, 3, 4]
		.map(
			(d, i) =>
				`.w[data-state="dots"] .d${d}{animation-delay:${i * c.dots.staggerMs}ms}`,
		)
		.join("");
	const css = `
.w{all:initial;position:absolute;inset:0;display:block;overflow:hidden;direction:ltr;pointer-events:none;
  -webkit-user-select:none;user-select:none;
  font:500 12px/22px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  ${vars("light")}--burst:var(--fill);--z:1;--x:0px;--y:0px;--move:0ms;--fade:${c.appearMs}ms;--room:260px;
  opacity:0;transition:opacity var(--fade) ease-out}
.w[data-scheme="dark"]{${vars("dark")}}
.w[data-on="1"]{opacity:1}
.w[data-hidden="1"]{display:none}
.c{position:absolute;left:0;top:0;width:0;height:0;transform-origin:0 0;
  transform:translate(var(--x),var(--y)) scale(var(--z));
  transition:transform var(--move) ${c.moveEase}}
.box{position:absolute;left:0;top:0;width:64px;height:64px;margin:-32px 0 0 -32px;
  transition:margin ${c.morphToolMs}ms ${c.morphEase}}
.w[data-state="arrow"] .box{margin:-23.4px 0 0 -23.4px}
.w[data-state="dots"] .box{transition-duration:${c.morphThinkingMs}ms}
svg{position:absolute;left:0;top:0;width:64px;height:64px;overflow:visible}
.g{opacity:0;transform:scale(.6);transform-origin:12px 12px;
  transition:opacity ${c.glyphFade.outMs}ms linear,transform ${c.morphToolMs}ms ${c.morphEase}}
.g.arrow,.press{transform-origin:3.4px 3.4px}
.g.dots{transform:none;transition:opacity ${c.glyphFade.outMs}ms linear}
.w[data-state="arrow"] .g.arrow,.w[data-state="keys"] .g.keys,.w[data-state="scroll"] .g.scroll{
  opacity:1;transform:none;transition:opacity ${c.glyphFade.toolInMs}ms linear,transform ${c.morphToolMs}ms ${c.morphEase}}
.w[data-state="arrow"] .g.arrow{transition:opacity ${c.glyphFade.arrowInMs}ms linear,transform ${c.morphToolMs}ms ${c.morphEase}}
.w[data-state="dots"] .g.dots{opacity:1;transition:opacity ${c.glyphFade.dotsInMs}ms linear}
.f{fill:var(--fill);stroke:var(--key);stroke-linejoin:round;transition:${paint}}
.s{fill:none;stroke:var(--key);stroke-linecap:round;stroke-linejoin:round;transition:${paint}}
.s2{fill:none;stroke:var(--fill);stroke-linecap:round;stroke-linejoin:round;transition:${paint}}
.d{transform-box:fill-box;transform-origin:center;transform:translate(var(--tx),var(--ty)) scale(.2);
  transition:transform ${c.morphThinkingMs}ms ${c.morphEase},${paint}}
.d1{--tx:4.5px;--ty:4.5px}.d2{--tx:-4.5px;--ty:4.5px}.d3{--tx:-4.5px;--ty:-4.5px}.d4{--tx:4.5px;--ty:-4.5px}
.w[data-state="dots"] .d{transform:none;animation:lop-dot ${c.dots.ms}ms ease-in-out infinite}
${dotDelays}
.k{opacity:${c.keys.opacity[0]}}
.w[data-state="keys"] .k{animation:lop-key ${c.keys.ms}ms linear infinite}
${keyDelays}
.rot{transform-origin:12px 12px}
.w[data-dir="up"] .rot{transform:rotate(180deg)}
.w[data-dir="left"] .rot{transform:rotate(90deg)}
.w[data-dir="right"] .rot{transform:rotate(-90deg)}
.w[data-state="scroll"] .wheel{animation:lop-wheel ${c.wheel.ms}ms ease-in-out infinite}
.w[data-state="scroll"] .chev{animation:lop-chev ${c.wheel.ms}ms ease-in-out infinite}
.fx{position:absolute;left:7.4px;top:7.4px;width:${c.burstBasePx}px;height:${c.burstBasePx}px;border-radius:50%;
  box-sizing:border-box;opacity:0}
.fx.disc{background:var(--burst);animation:lop-disc ${c.disc.ms}ms ${c.disc.ease} forwards}
.fx.ring{border:${c.ring.borderPx}px solid var(--burst);animation:lop-ring ${c.ring.ms}ms ${c.ring.ease} forwards}
.fx.ring2{border:${c.ring2.borderPx}px solid var(--burst);animation:lop-ring2 ${c.ring2.ms}ms ${c.ring2.ease} ${c.ring2.delayMs}ms forwards}
.pill{position:absolute;left:46px;top:31px;height:22px;padding:0 9px;box-sizing:border-box;border-radius:999px;
  max-width:min(260px,var(--room));display:flex;white-space:nowrap;overflow:hidden;
  font:inherit;font-variant-numeric:tabular-nums;letter-spacing:0;text-transform:none;
  background:var(--pill-bg);color:var(--pill-fg);box-shadow:${c.pillShadow};
  opacity:0;transform:translateY(${c.pillIn.risePx}px);
  transition:opacity ${c.pillOutMs}ms ease-out,transform ${c.pillIn.transformMs}ms ${c.pillIn.ease},
    background-color ${c.schemeMs}ms linear,color ${c.schemeMs}ms linear}
.w[data-pill="1"] .pill{opacity:1;transform:none;transition-duration:${c.pillIn.opacityMs}ms,${c.pillIn.transformMs}ms,${c.schemeMs}ms,${c.schemeMs}ms}
.w[data-side="left"] .pill{left:auto;right:46px}
.w[data-v="above"] .pill{top:3px}
.t{flex:none;white-space:pre}
.t.shrink{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.t::before{content:attr(data-t)}
@keyframes lop-dot{0%{opacity:${c.dots.opacity[0]}}30%{opacity:${c.dots.opacity[1]}}100%{opacity:${c.dots.opacity[0]}}}
@keyframes lop-key{0%{opacity:${c.keys.opacity[0]}}6%{opacity:${c.keys.opacity[1]}}13%{opacity:${c.keys.opacity[0]}}100%{opacity:${c.keys.opacity[0]}}}
@keyframes lop-wheel{0%{transform:translateY(0);opacity:${c.wheel.opacity[0]}}70%{transform:translateY(${c.wheel.translateYPx}px);opacity:${c.wheel.opacity[1]}}100%{transform:translateY(0);opacity:${c.wheel.opacity[0]}}}
@keyframes lop-chev{0%{opacity:.3}70%{opacity:1}100%{opacity:.3}}
@keyframes lop-disc{from{transform:scale(${c.disc.scale[0]});opacity:${c.disc.opacity[0]}}to{transform:scale(${c.disc.scale[1]});opacity:${c.disc.opacity[1]}}}
@keyframes lop-ring{from{transform:scale(${c.ring.scale[0]});opacity:${c.ring.opacity[0]}}to{transform:scale(${c.ring.scale[1]});opacity:${c.ring.opacity[1]}}}
@keyframes lop-ring2{from{transform:scale(${c.ring2.scale[0]});opacity:${c.ring2.opacity[0]}}to{transform:scale(${c.ring2.scale[1]});opacity:${c.ring2.opacity[1]}}}
@keyframes lop-ack{from{opacity:var(--ack)}to{opacity:0}}
@media (prefers-reduced-motion: reduce){
  .w,.c,.box,.g,.d,.f,.s,.s2,.pill{transition:none!important}
  .d,.k,.wheel,.chev{animation:none!important}
  .k{opacity:1}
  .fx.ring2{display:none}
  .fx.disc{--ack:.28;transform:scale(1);animation:lop-ack ${c.reducedAckMs}ms steps(1,end) forwards}
  .fx.ring{--ack:1;transform:scale(1);animation:lop-ack ${c.reducedAckMs}ms steps(1,end) forwards}
}
@media (forced-colors: active){
  .w,.w[data-scheme="dark"]{--fill:CanvasText;--key:Canvas;--accent:Highlight;--burst:Highlight!important;--pill-bg:Canvas;--pill-fg:CanvasText}
  .pill{border:1px solid CanvasText;box-shadow:none}
}`;

	// ---- nodes ---------------------------------------------------------------

	const svgNode = (
		tag: string,
		attrs: Record<string, string>,
		children: Element[] = [],
	): Element => {
		const node = document.createElementNS(SVG, tag);
		for (const name of Object.keys(attrs)) node.setAttribute(name, attrs[name]);
		for (const child of children) node.appendChild(child);
		return node;
	};
	const div = (className: string): HTMLDivElement => {
		const node = document.createElement("div");
		node.className = className;
		return node;
	};

	// Artwork: Lucide's own drawings (mouse-pointer-2, keyboard, mouse; ISC),
	// which are this app's icon system — not the reference's path data.
	const press = svgNode("g", { class: "press" }, [
		svgNode("g", { transform: "scale(.85)" }, [
			svgNode("path", {
				class: "f",
				"stroke-width": "1.76",
				d: "M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z",
			}),
		]),
	]);
	const dot = (n: number, cx: string, cy: string): Element =>
		svgNode("circle", {
			class: `f d d${n}`,
			"stroke-width": "1",
			r: "3",
			cx,
			cy,
		});
	const key = (n: number, d: string): Element =>
		svgNode("path", { class: `s k k${n}`, "stroke-width": "2", d });
	const svg = svgNode(
		"svg",
		{ viewBox: "-20 -20 64 64", "aria-hidden": "true" },
		[
			svgNode("g", { class: "g arrow" }, [press]),
			svgNode("g", { class: "g dots" }, [
				dot(1, "7.5", "7.5"),
				dot(2, "16.5", "7.5"),
				dot(3, "16.5", "16.5"),
				dot(4, "7.5", "16.5"),
			]),
			svgNode("g", { class: "g keys" }, [
				svgNode("rect", {
					class: "f",
					"stroke-width": "1.5",
					x: "2",
					y: "4",
					width: "20",
					height: "16",
					rx: "2",
				}),
				key(1, "M6 8h.01"),
				key(2, "M10 8h.01"),
				key(3, "M14 8h.01"),
				key(4, "M18 8h.01"),
				key(5, "M8 12h.01"),
				key(6, "M12 12h.01"),
				key(7, "M16 12h.01"),
				key(8, "M7 16h10"),
			]),
			svgNode("g", { class: "g scroll" }, [
				svgNode("g", { class: "rot" }, [
					svgNode(
						"g",
						{ transform: "translate(12 12) scale(.8) translate(-12 -12)" },
						[
							svgNode("rect", {
								class: "f",
								"stroke-width": "1.875",
								x: "5",
								y: "2",
								width: "14",
								height: "20",
								rx: "7",
							}),
							svgNode("path", {
								class: "s wheel",
								"stroke-width": "2.5",
								d: "M12 6v4",
							}),
						],
					),
					// The chevron in both tones: the neutral under the fill, so it holds on
					// a background the sample could not see.
					svgNode("g", { class: "chev" }, [
						svgNode("path", {
							class: "s",
							"stroke-width": "3",
							d: "M9.5 22 L12 24 L14.5 22",
						}),
						svgNode("path", {
							class: "s2",
							"stroke-width": "1.5",
							d: "M9.5 22 L12 24 L14.5 22",
						}),
					]),
				]),
			]),
		],
	);

	const wrapper = div("w");
	const cursor = div("c");
	const box = div("box");
	const fx = div("fxs");
	const pill = div("pill");
	box.appendChild(svg);
	box.appendChild(fx);
	box.appendChild(pill);
	cursor.appendChild(box);
	wrapper.appendChild(cursor);

	const host = document.createElement("div");
	host.setAttribute("aria-hidden", "true");
	// Every attribute is set BEFORE the node is attached, so the page's
	// observers see one mutation - the node arriving - and no attribute writes.
	host.setAttribute("popover", "manual");
	// CSSOM writes with `important`: the page's own stylesheet must not be able
	// to restyle, resize or re-enable pointer events on this node.
	const hostStyle: Record<string, string> = {
		all: "initial",
		position: "fixed",
		inset: "0",
		width: "auto",
		height: "auto",
		"max-width": "none",
		"max-height": "none",
		margin: "0",
		border: "0",
		padding: "0",
		background: "none",
		display: "block",
		overflow: "hidden",
		contain: "strict",
		"pointer-events": "none",
		"z-index": "2147483647",
	};
	for (const name of Object.keys(hostStyle))
		host.style.setProperty(name, hostStyle[name], "important");
	const root = host.attachShadow({ mode: "closed" });
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(css);
	root.adoptedStyleSheets = [sheet];
	root.appendChild(wrapper);

	// ---- top layer -----------------------------------------------------------

	/** `popover="manual"` puts the node in the top layer, above a page's modal
	 * `<dialog>`. Where it is unsupported or refused the fixed, max-z-index node
	 * is the fallback, silently. */
	const raise = (): void => {
		try {
			if (!host.hasAttribute("popover")) host.setAttribute("popover", "manual");
			if (host.matches(":popover-open")) host.hidePopover();
			host.showPopover();
		} catch {
			host.removeAttribute("popover");
		}
	};

	/** Consecutive pushes that found the node removed by the page. */
	let strikes = 0;
	let dead = false;
	const ensureAttached = (): boolean => {
		if (dead) return false;
		const parent = document.documentElement;
		if (!parent) return false;
		if (host.isConnected && host.parentNode === parent) {
			strikes = 0;
			return true;
		}
		strikes += 1;
		if (strikes > 2) {
			// The first strike is the install itself; a second is one removal, which
			// is repaired; a third in a row is a page that polices its own DOM.
			dead = true;
			return false;
		}
		parent.appendChild(host);
		raise();
		return true;
	};

	// ---- colour --------------------------------------------------------------

	let probe: OffscreenCanvasRenderingContext2D | null | undefined;
	const RGB = /^rgba?\(([^)]+)\)$/;
	const SEPARATORS = /[\s,/]+/;
	/** Any CSS colour to [r, g, b, a]. `rgb()` is parsed directly; every other
	 * syntax (`oklch`, `color()`, …) is painted into one pixel and read back. */
	const rgba = (value: string): number[] | null => {
		const match = RGB.exec(value.trim());
		if (match) {
			const parts = match[1].trim().split(SEPARATORS).map(Number);
			if (parts.length >= 3 && parts.every((n) => Number.isFinite(n)))
				return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
		}
		try {
			if (probe === undefined)
				probe = new OffscreenCanvas(1, 1).getContext("2d", {
					willReadFrequently: true,
				});
			if (!probe) return null;
			probe.clearRect(0, 0, 1, 1);
			probe.fillStyle = "rgba(0,0,0,0)";
			probe.fillStyle = value;
			probe.fillRect(0, 0, 1, 1);
			const px = probe.getImageData(0, 0, 1, 1).data;
			return [px[0], px[1], px[2], px[3] / 255];
		} catch {
			return null;
		}
	};
	const channel = (v: number): number => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	const luminance = (colour: number[]): number =>
		0.2126 * channel(colour[0]) +
		0.7152 * channel(colour[1]) +
		0.0722 * channel(colour[2]);
	const contrast = (a: number, b: number): number =>
		(Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
	const backgroundOf = (element: Element | null): number[] | null => {
		if (!element) return null;
		const colour = rgba(getComputedStyle(element).backgroundColor);
		return colour && colour[3] >= 0.5 ? colour : null;
	};
	/**
	 * The page colour UNDER a point: the first opaque-enough background walking
	 * up from the topmost element there. Sampled at the pointer's destination and
	 * not from `<body>`, because a dark header over a light body is the common
	 * case, not an edge.
	 */
	const sampleAt = (x: number, y: number): number[] | null => {
		let element: Element | null = null;
		try {
			element = document.elementsFromPoint(x, y)[0] ?? null;
		} catch {
			element = null;
		}
		for (let step = 0; element && step < 12; step += 1) {
			const found = backgroundOf(element);
			if (found) return found;
			element = element.parentElement;
		}
		return (
			backgroundOf(document.body) ?? backgroundOf(document.documentElement)
		);
	};

	const DARK_SCHEME = /\bdark\b/;
	const LIGHT_SCHEME = /\blight\b/;
	const canvasIsDark = (): boolean => {
		const root = document.documentElement;
		const declared = root ? getComputedStyle(root).colorScheme : "";
		if (!DARK_SCHEME.test(declared)) return false;
		return !LIGHT_SCHEME.test(declared) || darkQuery.matches;
	};

	let scheme: "light" | "dark" = "light";
	let sampledAt = "";
	const applyScheme = (x: number, y: number): void => {
		const at = `${Math.round(x)},${Math.round(y)},${location.href}`;
		if (at === sampledAt) return;
		sampledAt = at;
		const sampled = sampleAt(x, y);
		// NOTHING PAINTED A BACKGROUND HERE, so what shows is the canvas - and the
		// canvas is white unless the PAGE opted into a dark colour scheme. The
		// person's own `prefers-color-scheme` alone does not darken a page that
		// never asked for it (measured: on a dark-mode machine a page with no
		// styles at all is white), so it only decides for a page that declares
		// both schemes.
		const pageLuminance = sampled ? luminance(sampled) : canvasIsDark() ? 0 : 1;
		scheme = pageLuminance >= c.luminanceThreshold ? "light" : "dark";
		const tones = c.schemes[scheme];
		const accent = rgba(tones.accent);
		// The burst wears the accent only where the accent is visible; between the
		// two it drops to the neutral, so a mid-grey page still gets a 3:1 ring.
		const useAccent =
			accent !== null &&
			contrast(luminance(accent), pageLuminance) >= c.burstMinContrast;
		wrapper.dataset.scheme = scheme;
		wrapper.style.setProperty("--burst", useAccent ? tones.accent : tones.fill);
	};

	// ---- label ---------------------------------------------------------------

	let current: PresencePageState | null = null;
	/** `performance.now()` at which the current stretch began. */
	let since = 0;
	let rendered = "";
	let labelId = "";
	let ticker: ReturnType<typeof setInterval> | null = null;
	const RTL = /[\u0591-\u07ff\ufb1d-\ufdfd\ufe70-\ufefc]/;
	const LTR =
		/[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0900-\u097f\u4e00-\u9fff]/;

	const duration = (ms: number, locale: string): string => {
		const seconds = Math.max(0, Math.floor(ms / 1000));
		try {
			return new Intl.NumberFormat(locale || undefined, {
				style: "unit",
				unit: "second",
				unitDisplay: "narrow",
			}).format(seconds);
		} catch {
			return String(seconds);
		}
	};

	/** The spans the pill should hold now: [text, shrinks]. */
	const segmentsNow = (s: PresencePageState): [string, boolean][] => {
		const elapsed = performance.now() - since;
		const fill = (template: PresenceSegment[]): [string, boolean][] => {
			const out: [string, boolean][] = [];
			for (const segment of template) {
				const shrinks = "v" in segment && segment.v === "intent";
				const text =
					"t" in segment
						? segment.t
						: segment.v === "intent"
							? s.intent
							: duration(elapsed, s.locale);
				if (!text) continue;
				const last = out[out.length - 1];
				// Only the intent may be ellipsised: the elapsed time must stay
				// visible on exactly the long-running steps it exists for.
				if (last && !last[1] && !shrinks) last[0] += text;
				else out.push([text, shrinks]);
			}
			return out;
		};
		const plain = s.intent || s.label;
		if (s.waiting) return s.label ? [[s.label, true]] : [];
		if (s.executing) {
			if (elapsed >= c.escalateExecutingMs)
				return fill(s.intent ? s.intentElapsed : s.workingElapsed);
			return plain ? [[plain, true]] : [];
		}
		if (elapsed >= c.escalateThinkingElapsedMs) return fill(s.thinkingElapsed);
		if (elapsed >= c.escalateThinkingMs)
			return s.thinking ? [[s.thinking, true]] : [];
		return plain ? [[plain, true]] : [];
	};

	const renderLabel = (): void => {
		const s = current;
		if (!s) return;
		const segments = s.active && !s.leaving ? segmentsNow(s) : [];
		const signature = JSON.stringify(segments);
		if (signature !== rendered) {
			rendered = signature;
			// Reuse spans in place: a ticking second is a text change, not a
			// re-mount, so nothing animates and nothing flashes.
			while (pill.childElementCount > segments.length)
				pill.lastElementChild?.remove();
			while (pill.childElementCount < segments.length)
				pill.appendChild(document.createElement("span"));
			let all = "";
			segments.forEach((segment, index) => {
				const span = pill.children[index];
				span.className = segment[1] ? "t shrink" : "t";
				// The text is an ATTRIBUTE read by `::before`, never a text node
				// (see the module comment).
				span.setAttribute("data-t", segment[0]);
				all += segment[0];
			});
			// `dir="auto"` cannot see generated content, so the first strong
			// character decides, as it would have.
			const rtlAt = all.search(RTL);
			const ltrAt = all.search(LTR);
			pill.setAttribute(
				"dir",
				rtlAt >= 0 && (ltrAt < 0 || rtlAt < ltrAt) ? "rtl" : "ltr",
			);
		}
		wrapper.dataset.pill = segments.length ? "1" : "0";
	};

	// ---- geometry ------------------------------------------------------------

	const place = (s: PresencePageState): void => {
		const z = s.zoom > 0 ? 1 / s.zoom : 1;
		const width = window.innerWidth;
		const height = window.innerHeight;
		const hot = s.glyph === "arrow" ? 23.4 : 32;
		const left = s.x > width - 300 && s.x > width / 2;
		// Room to the viewport edge on the chosen side, less an 8px gutter, in the
		// pill's own (pre-scale) pixels.
		const room = left
			? (s.x - (hot - 18) * z - 8) / z
			: (width - (s.x + (46 - hot) * z) - 8) / z;
		wrapper.dataset.side = left ? "left" : "right";
		wrapper.dataset.v = s.y > height - 40 ? "above" : "below";
		wrapper.style.setProperty("--room", `${Math.max(40, Math.floor(room))}px`);
		wrapper.style.setProperty("--z", String(z));
		wrapper.style.setProperty(
			"--move",
			`${reducedQuery.matches ? 0 : s.moveMs}ms`,
		);
		wrapper.style.setProperty("--x", `${s.x}px`);
		wrapper.style.setProperty("--y", `${s.y}px`);
	};

	// ---- click burst ---------------------------------------------------------

	let clickSeq = -1;
	let burstTimer: ReturnType<typeof setTimeout> | null = null;
	const burst = (): void => {
		// One burst alive at a time: a new click replaces the previous one.
		while (fx.firstChild) fx.firstChild.remove();
		if (burstTimer !== null) clearTimeout(burstTimer);
		for (const kind of ["disc", "ring", "ring2"])
			fx.appendChild(div(`fx ${kind}`));
		burstTimer = setTimeout(
			() => {
				while (fx.firstChild) fx.firstChild.remove();
				burstTimer = null;
			},
			reducedQuery.matches ? c.reducedAckMs + 20 : c.burstTotalMs,
		);
		if (reducedQuery.matches) return;
		try {
			press.animate(
				[
					{ transform: "scale(1)" },
					{ transform: `scale(${c.press.scale})` },
					{ transform: "scale(1)" },
				],
				{ duration: c.press.ms * 2, easing: "ease-out" },
			);
		} catch {
			// The acknowledgement is the burst; the press is a nicety.
		}
	};

	// ---- apply ---------------------------------------------------------------

	const painted = (): Promise<void> =>
		new Promise((resolve) => {
			let settled = false;
			const done = (): void => {
				if (settled) return;
				settled = true;
				resolve();
			};
			// Two frames: the first commits the style change, the second has drawn
			// it. Capped, because a view nobody is presenting may not be ticking.
			requestAnimationFrame(() => requestAnimationFrame(done));
			setTimeout(done, 120);
		});

	let raised = -1;
	const apply = (
		s: PresencePageState,
	): PresencePageAnswer | Promise<PresencePageAnswer> => {
		const answer = (): PresencePageAnswer => ({
			ok: !dead,
			...(dead ? { dead: true } : {}),
			reduced: reducedQuery.matches,
			scheme,
		});
		if (!s.active && !current?.active && !host.isConnected) {
			// Nothing to show and nothing installed: do not touch the page at all.
			current = s;
			return answer();
		}
		if (!ensureAttached()) return answer();
		const previous = current;
		current = s;
		if (s.raiseSeq !== raised) {
			if (raised !== -1) raise();
			raised = s.raiseSeq;
		}
		since = performance.now() - Math.max(0, s.elapsedMs);
		wrapper.dataset.hidden = s.hidden ? "1" : "0";
		if (s.active) applyScheme(s.x, s.y);
		place(s);
		// No glyph at all once it is off the page, so no liveness loop keeps
		// running under an invisible overlay.
		wrapper.dataset.state = s.active ? s.glyph : "off";
		wrapper.dataset.dir = s.scrollDirection;
		wrapper.style.setProperty(
			"--fade",
			`${s.active && !s.leaving ? c.appearMs : s.fadeMs}ms`,
		);
		if (s.active && !previous?.active && !reducedQuery.matches) {
			// First paint of an appearance: commit the starting position and the
			// zero opacity before turning on, so it fades in where it is rather
			// than sliding in from the corner.
			void wrapper.offsetWidth;
		}
		wrapper.dataset.on = s.active && !s.leaving ? "1" : "0";
		if (clickSeq === -1) clickSeq = s.clickSeq;
		else if (s.clickSeq !== clickSeq) {
			clickSeq = s.clickSeq;
			if (s.active && !s.leaving) burst();
		}
		renderLabel();
		if (s.labelId !== labelId) {
			const first = labelId === "";
			labelId = s.labelId;
			if (!first && wrapper.dataset.pill === "1" && !reducedQuery.matches) {
				try {
					pill.animate(
						[
							{
								opacity: c.labelSwap.fromOpacity,
								transform: `translateY(${c.labelSwap.risePx}px)`,
							},
							{ opacity: 1, transform: "none" },
						],
						{ duration: c.labelSwap.ms, easing: c.pillIn.ease },
					);
				} catch {
					// A label that swaps without the ramp is still the right label.
				}
			}
		}
		if (s.active && !s.leaving) {
			if (ticker === null) ticker = setInterval(renderLabel, 1000);
		} else if (ticker !== null) {
			clearInterval(ticker);
			ticker = null;
		}
		return s.hidden ? painted().then(answer) : answer();
	};

	/** Geometry and computed style, for the host's own proofs. Reachable only
	 * from this isolated world. */
	const measure = (): Record<string, unknown> => {
		const rect = (element: Element): Record<string, number> => {
			const r = element.getBoundingClientRect();
			return {
				x: r.x,
				y: r.y,
				width: r.width,
				height: r.height,
				right: r.right,
				bottom: r.bottom,
			};
		};
		const cursorRect = cursor.getBoundingClientRect();
		const pillStyle = getComputedStyle(pill);
		const wrapperStyle = getComputedStyle(wrapper);
		const running = (root as unknown as { getAnimations(): Animation[] })
			.getAnimations()
			.filter((animation) => animation.playState === "running")
			.map((animation) => {
				const timing = animation.effect?.getComputedTiming();
				const target = (animation.effect as KeyframeEffect | null)?.target;
				return {
					name: (animation as CSSAnimation).animationName ?? "",
					infinite: timing?.iterations === Number.POSITIVE_INFINITY,
					target:
						target instanceof Element
							? (target.getAttribute("class") ?? "")
							: "",
				};
			});
		return {
			attached: host.isConnected,
			dead,
			topLayer: host.matches(":popover-open"),
			state: wrapper.dataset.state ?? "",
			on: wrapper.dataset.on ?? "",
			hidden: wrapper.dataset.hidden ?? "",
			side: wrapper.dataset.side ?? "",
			v: wrapper.dataset.v ?? "",
			scheme,
			opacity: Number(wrapperStyle.opacity),
			hotspot: { x: cursorRect.x, y: cursorRect.y },
			box: rect(box),
			pill: rect(pill),
			pillShown: wrapper.dataset.pill === "1",
			pillText: Array.from(
				pill.children,
				(span) => span.getAttribute("data-t") ?? "",
			),
			pillFontSize: pillStyle.fontSize,
			pillLetterSpacing: pillStyle.letterSpacing,
			pillTextTransform: pillStyle.textTransform,
			pillDirection: pillStyle.direction,
			pillBackground: pillStyle.backgroundColor,
			pillColor: pillStyle.color,
			fill: wrapperStyle.getPropertyValue("--fill").trim(),
			burst: wrapperStyle.getPropertyValue("--burst").trim(),
			bursts: fx.childElementCount,
			viewport: { width: window.innerWidth, height: window.innerHeight },
			reduced: reducedQuery.matches,
			running,
			// The liveness stagger as the browser computed it, in class order
			// (d1-d4, k1-k8): a stylesheet can state a delay and still lose it
			// to a shorthand, so the test reads what applies.
			delays: Array.from(root.querySelectorAll(".d,.k"), (node) => ({
				target: node.getAttribute("class") ?? "",
				delay: getComputedStyle(node).animationDelay,
				name: getComputedStyle(node).animationName,
			})),
			glyphOpacity: Array.from(root.querySelectorAll(".g"), (node) => ({
				target: node.getAttribute("class") ?? "",
				opacity: Number(getComputedStyle(node).opacity),
				transition: getComputedStyle(node).transitionDuration,
			})),
		};
	};

	const api: PresencePageApi = { apply, measure };
	scope.__lopPresence = api;
	return api;
}
