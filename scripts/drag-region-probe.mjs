/**
 * What part of a rectangle a document's `app-region` declarations make WINDOW
 * DRAG REGION, computed in the page from the same inputs Chromium uses.
 *
 * WHY THIS EXISTS. A point inside a frameless window's draggable region is title
 * bar to the OS: a press there moves the window instead of reaching the page,
 * and a double-click zooms it. The operator's report - physical clicks dead
 * anywhere inside a browser tab, a double-click zooming the window, the agent's
 * CDP clicks still landing - is that state over the page rect. No OS pointer is
 * needed to show the hazard: the region is a pure function of layout, and this
 * computes it.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT. It computes the region a document
 * DECLARES, by mirroring the two steps below. It does NOT read the region
 * Electron HOLDS for the webContents (`draggable_region_`,
 * `electron_api_web_contents.cc:2720` at v45.1.0), and the two differ in the
 * way that matters most: Electron keeps the last region any document in the
 * tab reported, so a page that declares nothing can sit under a region an
 * earlier page left behind - a state this probe reads as zero (review round 1).
 * Electron exposes no JS reader for the stored region; its debug log is the
 * only one, and `browser-page-drag-regions-electron.test.mjs` asserts on that
 * log for the tab-page rule. This probe is for what the log cannot say: WHICH
 * elements hold a region, and how much of a given rect they cover - the
 * shell's own layout, where every document is the same live one.
 *
 *   1. Blink walks the layout tree in order and reports one rect per VISIBLE
 *      BOX whose computed `app-region` is `drag` or `no-drag`
 *      (`LocalFrameView::CollectDraggableRegions`,
 *      `LayoutObject::AddDraggableRegions`): the border box in viewport
 *      coordinates, NOT clipped by any ancestor's overflow. The value inherits
 *      (measured, `browser-page-drag-regions-electron.test.mjs`), so every box
 *      under a `drag` element reports its own rect wherever it is laid out.
 *   2. Electron folds that ordered list into a region in which THE LATER RECT
 *      WINS: "a point ends up draggable exactly when the last rect in the list
 *      that contains it is draggable" (`shell/browser/ui/drag_util.cc:29-32`).
 *
 * WHAT IT CANNOT SEE, stated so a zero is not over-read: a `::before`/`::after`
 * box has no rect a script can read. Such boxes are counted
 * (`unmeasuredPseudoBoxes`) when they compute `drag` and are positioned out of
 * their element's flow, which is the only way one reaches outside its owner.
 * And DOM order stands in for layout-tree order; they differ only for top-layer
 * elements, which Blink lays out last and which sit last in `<body>` here too.
 */

/**
 * The area of `clip` that an ordered list of rects leaves draggable, with the
 * later rect winning. Exact, by coordinate compression: every cell between
 * consecutive edges has one winner.
 *
 * @param {{x:number,y:number,w:number,h:number,drag:boolean}[]} ops
 * @param {{x:number,y:number,w:number,h:number}} clip
 * @returns {{area:number, byOp:Map<number,number>}} `byOp`: surviving area per
 *   drag op index - which declarations actually hold the region.
 */
export function lastWinsDragArea(ops, clip) {
	const x0 = clip.x;
	const y0 = clip.y;
	const x1 = clip.x + clip.w;
	const y1 = clip.y + clip.h;
	const clipped = [];
	ops.forEach((op, index) => {
		const left = Math.max(op.x, x0);
		const top = Math.max(op.y, y0);
		const right = Math.min(op.x + op.w, x1);
		const bottom = Math.min(op.y + op.h, y1);
		if (right > left && bottom > top)
			clipped.push({ left, top, right, bottom, drag: op.drag, index });
	});
	const xs = [...new Set(clipped.flatMap((r) => [r.left, r.right]))].sort(
		(a, b) => a - b,
	);
	const ys = [...new Set(clipped.flatMap((r) => [r.top, r.bottom]))].sort(
		(a, b) => a - b,
	);
	let area = 0;
	const byOp = new Map();
	for (let i = 0; i + 1 < xs.length; i++) {
		for (let j = 0; j + 1 < ys.length; j++) {
			const cx = (xs[i] + xs[i + 1]) / 2;
			const cy = (ys[j] + ys[j + 1]) / 2;
			let winner = null;
			for (const r of clipped) {
				if (cx > r.left && cx < r.right && cy > r.top && cy < r.bottom)
					winner = r;
			}
			if (winner?.drag) {
				const cell = (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
				area += cell;
				byOp.set(winner.index, (byOp.get(winner.index) ?? 0) + cell);
			}
		}
	}
	return { area, byOp };
}

/**
 * Runs IN THE PAGE (it is shipped there as source, so it closes over nothing).
 *
 * @param {string | null} clipSelector the element whose rect is asked about;
 *   `null` asks about the viewport.
 * @param {string | null} withoutAttribute an attribute to take off the clip
 *   element for the duration of the read and put back: the "what if the marker
 *   were not there" control, measured on the same layout in the same task.
 */
function dragRegionProbe(clipSelector, withoutAttribute) {
	const target = clipSelector ? document.querySelector(clipSelector) : null;
	if (clipSelector && !target) return { missing: clipSelector };
	const hadAttribute =
		target && withoutAttribute ? target.hasAttribute(withoutAttribute) : false;
	const attributeValue = hadAttribute
		? target.getAttribute(withoutAttribute)
		: null;
	if (hadAttribute) target.removeAttribute(withoutAttribute);
	try {
		const viewport = {
			x: 0,
			y: 0,
			w: document.documentElement.clientWidth || window.innerWidth,
			h: document.documentElement.clientHeight || window.innerHeight,
		};
		const box = target?.getBoundingClientRect();
		const clip = box
			? { x: box.x, y: box.y, w: box.width, h: box.height }
			: viewport;
		const REPLACED = new Set([
			"IMG",
			"VIDEO",
			"CANVAS",
			"IFRAME",
			"EMBED",
			"OBJECT",
			"svg",
		]);
		const describe = (element) => {
			const tag = element.tagName.toLowerCase();
			const id = element.id ? `#${element.id}` : "";
			const marks = [...element.attributes]
				.filter(
					(a) =>
						a.name.startsWith("data-titlebar") || a.name === "data-tour-tag",
				)
				.map((a) => `[${a.name}${a.value ? `="${a.value}"` : ""}]`)
				.join("");
			return `${tag}${id}${marks}`;
		};
		const ops = [];
		const owners = [];
		let unmeasuredPseudoBoxes = 0;
		const consider = (element) => {
			// A pseudo-element can declare a region its element does not, so it is
			// asked about on every element, not only under a `drag` one.
			for (const pseudo of ["::before", "::after"]) {
				const ps = getComputedStyle(element, pseudo);
				if (
					ps.webkitAppRegion === "drag" &&
					ps.content !== "none" &&
					ps.content !== "normal" &&
					ps.display !== "none" &&
					(ps.position === "absolute" || ps.position === "fixed")
				)
					unmeasuredPseudoBoxes += 1;
			}
			const style = getComputedStyle(element);
			const mode = style.webkitAppRegion;
			if (mode !== "drag" && mode !== "no-drag") return;
			// Only a visible BOX reports: no box for `display: none`/`contents`,
			// for a non-replaced inline, or for anything inside an `<svg>`.
			if (style.visibility !== "visible") return;
			if (style.display === "none" || style.display === "contents") return;
			if (style.display === "inline" && !REPLACED.has(element.tagName)) return;
			if (element.ownerSVGElement) return;
			const rect = element.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) return;
			ops.push({
				x: rect.x,
				y: rect.y,
				w: rect.width,
				h: rect.height,
				drag: mode === "drag",
			});
			owners.push(element);
		};
		// Parent before children, a shadow tree right after its host: the order
		// the layout tree is walked in, which is what decides the winner.
		const visit = (root) => {
			for (const element of root.querySelectorAll("*")) {
				consider(element);
				if (element.shadowRoot) visit(element.shadowRoot);
			}
		};
		visit(document);
		const { area, byOp } = lastWinsDragArea(ops, clip);
		const claims = [...byOp.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 6)
			.map(([index, held]) => ({
				element: describe(owners[index]),
				rect: [ops[index].x, ops[index].y, ops[index].w, ops[index].h].map(
					(n) => Math.round(n),
				),
				area: Math.round(held),
			}));
		return {
			clip: [clip.x, clip.y, clip.w, clip.h].map((n) => Math.round(n)),
			clipArea: Math.round(clip.w * clip.h),
			dragArea: Math.round(area),
			dragRects: ops.filter((op) => op.drag).length,
			noDragRects: ops.filter((op) => !op.drag).length,
			claims,
			unmeasuredPseudoBoxes,
		};
	} finally {
		if (hadAttribute) target.setAttribute(withoutAttribute, attributeValue);
	}
}

/**
 * The probe as an expression that evaluates to the function, for
 * `Runtime.evaluate` / `executeJavaScript`:
 * `${DRAG_REGION_PROBE_SOURCE}(selector, attribute)`.
 */
export const DRAG_REGION_PROBE_SOURCE = `(() => { ${lastWinsDragArea.toString()}; return ${dragRegionProbe.toString()}; })()`;
