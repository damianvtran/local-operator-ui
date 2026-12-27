/**
 * Drawer remediation matrix, called ONLY by notifications-app-scene on its
 * sanctioned GitHub-hosted macOS foreground desktop. This is not a second browser
 * or a local launcher. Its proxy forwards to the scene's real isolated core; fault
 * switches delay/refuse transport, never manufacture a successful write receipt.
 * SSE passes through unchanged. The ask lane may wrap this URL in its own proxy.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Three digits in any of the three digit families the shipped locales print: Latin,
 * Arabic-Indic and Extended Arabic-Indic (Urdu). Module level so the poll below does
 * not rebuild the literal on every tick. */
const THREE_DIGITS = /[0-9\u0660-\u0669\u06F0-\u06F9]{3}/;
async function until(check, label, ms = 30_000) {
	const deadline = Date.now() + ms;
	let last;
	do {
		last = await check();
		if (last) return last;
		await pause(100);
	} while (Date.now() < deadline);
	throw new Error(`${label}: timed out (${JSON.stringify(last)})`);
}

/** The title `revise()` writes: the one rendered sign that the revised revision arrived. */
export const REVISED_TITLE = "New revision: still needs reading";

/**
 * WAIT FOR THE REVISED ROW TO BE RENDERED BEFORE PRESSING "MARK READ" ON IT.
 *
 * The partial-receipt step revises a row behind the drawer's back (`revise()`, a
 * keyed notify = same id, revision + 1) while list reads are held. The drawer's
 * Mark read names the rows AS RENDERED, id + revision (`tokensOf`,
 * drawer-updates.tsx `markAllRead`), and core refuses a stale one as
 * `stale_revision` - both by design. The drawer learns the new revision only from
 * the feed frame's list refetch (or the 30 s interval), and every optimistic write
 * cancels in-flight list reads (`beginOptimisticWrite`), so the Undo and its retry
 * that follow can each throw that refetch away.
 *
 * Run 44677507218 (PR #2001) pressed the final Mark read while the drawer still drew
 * "Drawer update 11" at revision 1: the refetch that would have carried revision 2
 * was in flight and cancelled by the click itself, so core skipped the row and the
 * "last unread empty state" wait timed out. Passing run 44669960961 sent revision 2
 * only because that refetch happened to land first. The press is correct product
 * behaviour (the operator had not seen revision 2); the scene was racing the
 * refresh. So the scene waits for what the product guarantees - the revised title
 * on screen - and never weakens the refusal or retries the press.
 */
export async function untilRevisionRendered(cdp, id, wait = until) {
	const probe = `(()=>{const row=document.querySelector('[data-drawer-update="'+CSS.escape(${JSON.stringify(id)})+'"]');return Boolean(row&&row.textContent.includes(${JSON.stringify(REVISED_TITLE)}))})()`;
	return wait(() => cdp.evaluate(probe), "revised revision rendered");
}

/**
 * WAIT OUT EVERY UNDO TOAST BEFORE A PRESS IN THE TOAST'S CORNER.
 *
 * Each row write answers with a sonner "Marked 1 read · Undo"-style toast for
 * `UNDO_WINDOW_MS` (6 s, notifications-model.ts), drawn over the bottom-right of the
 * drawer - over the row ✕ the concurrent-dismiss step presses next. `click()` then
 * spent ~51 probes (~5.6 s, on passing runs too) reading "another element is on
 * top" and pressed in the instant the toast left, while the list was still moving
 * (runs 44570955816, 44603062498). Waiting for the fact the press needs - no toast
 * element in the DOM - is deterministic, not a sleep: the bound is `until`'s 30 s,
 * five times the 6 s window. A toast that never leaves is itself the failure, and
 * the timeout names its text.
 */
export const TOASTS_GONE = `!document.querySelector('[data-sonner-toast]')`;
export async function untilToastsGone(cdp, label, wait = until) {
	try {
		return await wait(() => cdp.evaluate(TOASTS_GONE), label);
	} catch (error) {
		const left = await cdp
			.evaluate(
				`[...document.querySelectorAll('[data-sonner-toast]')].map(e=>e.textContent)`,
			)
			.catch(() => null);
		throw new Error(
			`${error.message} - toasts still drawn: ${JSON.stringify(left)}`,
		);
	}
}

/**
 * A foreground chat now reads its observed revisions after a dwell. That write
 * is real and wanted: only after its receipt can the same revisions be marked
 * unread for manual triage without racing the reader. A reload starts a new
 * visit, and a keyed revision earns its own dwell even within the same visit.
 */
export async function restoreDrawerUnread(
	cdp,
	patches,
	since,
	items,
	wait = until,
) {
	const read = await wait(
		() => patches.slice(since).find(({ request }) => request.op === "read"),
		"foreground session read",
	);
	assert.equal(read.status, 200, "session read status");
	assert.deepEqual(
		new Set(read.request.ids),
		new Set(items),
		"session read tokens",
	);
	assert.deepEqual(
		read.receipt.result.skipped,
		[],
		"session read skipped tokens",
	);
	const expected = items.map(({ id }) => id).sort();
	assert.deepEqual(
		[...read.receipt.result.changed].sort(),
		expected,
		"session read changes",
	);
	const unread = await cdp.evaluate(
		`window.api.desktop.request({op:'notifications.read',verb:'unread',target:{items:${JSON.stringify(items)}}})`,
	);
	assert.equal(unread.status, 200, "drawer unread setup status");
	assert.deepEqual(
		unread.body.result.skipped,
		[],
		"drawer unread setup skipped tokens",
	);
	assert.deepEqual(
		[...unread.body.result.changed].sort(),
		expected,
		"drawer unread setup changes",
	);
}

/** Faults are opt-in and session-scoped; the original scene's negatives stay real. */
export async function prepareDrawerRemediation({
	base,
	config,
	token,
	coreStore,
}) {
	const created = await fetch(`${base}/v1/desktop/sessions`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ request_id: crypto.randomUUID(), cwd: config }),
	});
	assert.ok(created.ok, `drawer session create status ${created.status}`);
	const body = await created.json();
	const session = body.result?.session_id;
	assert.equal(
		typeof session,
		"string",
		"core must return the actual created session id",
	);
	const seedRows = JSON.parse(
		coreStore(
			config,
			[
				"import json",
				"from local_operator.notifications.store import NotificationStore",
				`store = NotificationStore(${JSON.stringify(config)})`,
				"rows = []",
				"for i in range(12):",
				`    out = store.notify(${JSON.stringify(session)}, key=f'drawer-{i}', title=f'Drawer update {i}: detailed verification of the notification read-state receipt and its history', body_md='Synthetic CI notification; no model turn.', priority='normal')`,
				"    rows.append({'id':out.item_id,'revision':out.revision})",
				"store.apply('read', ids=[(row['id'],row['revision']) for row in rows[:2]])",
				"print(json.dumps(rows))",
			].join("\n"),
		),
	);
	const ids = new Set(seedRows.map((row) => row.id));
	const state = {
		enabled: false,
		holdReads: false,
		holdPatch: false,
		failReads: false,
		failNextPatch: false,
		patches: [],
		releases: [],
	};
	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url, base);
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			const isList =
				req.method === "GET" &&
				url.pathname === "/v1/desktop/notifications" &&
				url.searchParams.get("session_id") === session;
			let payload;
			if (
				req.method === "PATCH" &&
				url.pathname === "/v1/desktop/notifications"
			) {
				try {
					payload = JSON.parse(bytes.toString());
				} catch {
					/* Forward malformed input untouched. */
				}
			}
			const ownPatch =
				state.enabled &&
				payload &&
				(payload.ids?.some((item) => ids.has(item.id)) ||
					payload.target?.items?.some((item) => ids.has(item.id)) ||
					payload.session_id === session);
			if (state.enabled && isList && state.failReads) {
				res.writeHead(503, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ detail: "CI drawer transport unavailable" }));
				return;
			}
			if (
				(state.enabled && isList && state.holdReads) ||
				(ownPatch && state.holdPatch)
			)
				await new Promise((resolve) => state.releases.push(resolve));
			if (ownPatch && state.failNextPatch) {
				state.failNextPatch = false;
				res.writeHead(409, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						detail: "CI refused inverse before forwarding; no mutation",
					}),
				);
				return;
			}
			const upstream = httpRequest(
				url,
				{ method: req.method, headers: { ...req.headers, host: url.host } },
				(answer) => {
					res.writeHead(answer.statusCode, answer.headers);
					if (ownPatch) {
						const parts = [];
						answer.on("data", (part) => parts.push(part));
						answer.on("end", () => {
							const raw = Buffer.concat(parts).toString();
							let receipt;
							try {
								receipt = JSON.parse(raw);
							} catch {
								receipt = { unparsed: true };
							}
							state.patches.push({
								status: answer.statusCode,
								request: payload,
								receipt,
							});
						});
					}
					answer.pipe(res);
				},
			);
			res.once("close", () => upstream.destroy());
			upstream.on("error", () => {
				if (!res.headersSent) res.writeHead(502);
				res.end();
			});
			res.on("close", () => upstream.destroy());
			upstream.end(bytes);
		} catch (error) {
			if (!res.headersSent) res.writeHead(502);
			res.end(String(error.message));
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		session,
		seedRows,
		state,
		apiUrl: `http://127.0.0.1:${server.address().port}`,
		release() {
			state.holdReads = false;
			state.holdPatch = false;
			for (const release of state.releases.splice(0)) release();
		},
		close() {
			state.enabled = false;
			for (const release of state.releases.splice(0)) release();
			server.closeAllConnections();
			server.close();
		},
		readFromOtherSurface(row) {
			return coreStore(
				config,
				[
					"from local_operator.notifications.store import NotificationStore",
					`s=NotificationStore(${JSON.stringify(config)})`,
					`s.apply('read', ids=[(${JSON.stringify(row.id)}, ${row.revision})])`,
				].join("\n"),
			);
		},
		rows() {
			return JSON.parse(
				coreStore(
					config,
					[
						"import json",
						"from local_operator.notifications.store import NotificationStore",
						`s=NotificationStore(${JSON.stringify(config)})`,
						`print(json.dumps([s.get(i) for i in ${JSON.stringify(seedRows.map((r) => r.id))}], default=str))`,
					].join("\n"),
				),
			);
		},
		/*
		 * THE NARROW STEP'S THREE-DIGIT COUNT (design round 1, D7). The seeded twelve
		 * rows cannot reach three digits without holding every write for 95 presses.
		 * Written through the pinned core's own store - a real row in the same table a
		 * forwarding write would reach, never a manufactured receipt - so the badge is
		 * counting rows that exist.
		 *
		 * WHY ONE CONVERSATION AND NOT SEVERAL. This count is the DRAWER's own tab
		 * label, and that label is one conversation's unread walk
		 * (`useSessionUnreadUpdates` -> `readSessionUnreadCount(sessionId)` in
		 * notifications-api.ts): rows raised on other conversations move the fleet
		 * reel and the page pill, never this number. Measured against the pinned
		 * store: 42 rows on three other conversations left this conversation's walk
		 * at 122. So a fleet-wide seed cannot satisfy this assertion, and the three
		 * digits have to form in the conversation under test.
		 *
		 * WHY HOURLY BATCHES. The store refuses a 31st NEW item from one conversation
		 * in a rolling hour (`NEW_ITEMS_PER_HOUR`, store.py:101) - a product guard
		 * that is honoured here, never raised or bypassed. A real conversation does
		 * not reach 100 + unread in one hour: it reaches them over hours. So the
		 * backlog is stamped in hourly batches (`now` is the store's own public
		 * argument for the row's time), oldest first, each batch under what the guard
		 * still allows: a burst of 31 at one stamp is still refused, and so is a
		 * batch that would overfill an hour on top of the rows this conversation
		 * already raised.
		 *
		 * Oldest first because the guard's window is `created_at > stamp - 1h` with
		 * no upper edge: a backdated batch also counts rows raised LATER, so writing
		 * the newer batches first would leave the older ones no allowance at all.
		 * Batches are more than an hour apart so a batch's own rows fall outside the
		 * next batch's window, and keys stay distinct within the conversation so no
		 * row collapses into an earlier one.
		 */
		seedUnread(count) {
			/* Under the 30/hour cap with room for the twelve rows this conversation
			 * already raised inside the hour. */
			const batchSize = 16;
			const spacing = 60 * 60 * 1000 + 120 * 1000;
			const batches = Math.ceil(count / batchSize);
			return JSON.parse(
				coreStore(
					config,
					[
						"import json, time",
						"from local_operator.notifications.store import NotificationStore",
						`store = NotificationStore(${JSON.stringify(config)})`,
						`batch_size = ${batchSize}`,
						`batches = ${batches}`,
						`spacing = ${spacing}`,
						"start = int(time.time() * 1000)",
						"seeded = 0",
						"for batch in range(batches, 0, -1):",
						"    stamp = start - batch * spacing",
						"    for index in range(batch_size):",
						`        store.notify(${JSON.stringify(session)}, key=f"backlog-{batch}-{index}", title=f"Narrow width update {batch}.{index}", body_md="Synthetic CI notification; no model turn.", priority="normal", now=stamp)`,
						"        seeded += 1",
						"print(json.dumps({",
						'    "seeded": seeded,',
						'    "batches": batches,',
						'    "batchSize": batch_size,',
						'    "spacingMs": spacing,',
						"}))",
					].join("\n"),
				),
			);
		},
		revise(row) {
			return coreStore(
				config,
				[
					"from local_operator.notifications.store import NotificationStore",
					`s=NotificationStore(${JSON.stringify(config)})`,
					`r=s.get(${JSON.stringify(row.id)})`,
					`s.notify(${JSON.stringify(session)},key=r['key'],title=${JSON.stringify(REVISED_TITLE)},body_md='Concurrent keyed update',priority='normal')`,
				].join("\n"),
			);
		},
	};
}

/**
 * Where a control can actually be hit, and why it cannot when it cannot.
 *
 * `click()` used to click the element's CENTRE and read "not the top hit at the
 * centre" as "not there", so a control that is drawn, present and reachable but
 * partly under another layer timed out with a bare `null`. That is not evidence
 * about the product: the narrow 200 %/RTL step died on it and wrote none of its
 * frames (agent review round 1, R1-1; design round 1, D7). This probe scrolls the
 * control into view and samples points of its own box - centre first, then inset
 * points inside the viewport - and answers the first point the element really
 * owns. When it owns none, the answer carries the MEASUREMENT instead: the rect,
 * the CSS viewport, and the element that is actually on top.
 *
 * The scroll is INSTANT and the rect is read in the same evaluate as the scroll, so
 * the box answered here is the box at rest. `scrollIntoView` with the default
 * behaviour inherits `scroll-behavior` and can still be travelling when the rect is
 * read, which answers a point the control is about to leave.
 */
const hittablePoint = (selector) => `(()=>{
	const e=document.querySelector(${JSON.stringify(selector)});
	if(!e) return {present:false};
	e.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
	const r=e.getBoundingClientRect();
	const vw=window.innerWidth,vh=window.innerHeight;
	const round=(n)=>Math.round(n*10)/10;
	const rect={x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height)};
	const viewport={width:vw,height:vh};
	const left=Math.max(r.left,0),right=Math.min(r.right,vw);
	const top=Math.max(r.top,0),bottom=Math.min(r.bottom,vh);
	const describe=(node)=>node?{tag:node.tagName,cls:String(node.className??'').slice(0,140),data:Object.assign({},node.dataset)}:null;
	if(r.width<=0||r.height<=0) return {present:true,rect,viewport,reason:'zero-sized'};
	if(right-left<=0||bottom-top<=0)
		return {present:true,rect,viewport,reason:'outside the viewport',onTop:describe(document.elementFromPoint(vw/2,vh/2))};
	const xs=[(left+right)/2,left+(right-left)*0.35,left+(right-left)*0.65];
	const ys=[(top+bottom)/2,top+(bottom-top)*0.35,top+(bottom-top)*0.65];
	for(const y of ys) for(const x of xs){
		const hit=document.elementFromPoint(x,y);
		if(hit&&(e===hit||e.contains(hit))) return {present:true,x,y,rect,viewport};
	}
	return {present:true,rect,viewport,reason:'another element is on top',onTop:describe(document.elementFromPoint((left+right)/2,(top+bottom)/2))};
})()`;

/*
 * INVARIANT: the point pressed is the point measured, and both belong to the control.
 *
 * The hover pause is not optional - the row action is `opacity-0` until its row is
 * really hovered - but 250 ms is long enough for the layout under a STALE point to
 * change on its own. The drawer's tab strip is `flex-wrap`, so when an asynchronous
 * three-digit badge lands the labels wrap, the strip grows and every tab below or
 * beside it moves. The old code measured before that pause and pressed after it,
 * pressing whatever had drifted under the stale point: on the macOS native leg the
 * Updates tab became the Asks tab, the drawer stayed on Asks, and the next wait died
 * as `drawer controls: timed out` with focus still on Asks (round 5, both attempts,
 * one of them on a docked LTR path this branch does not touch).
 *
 * So: wait for a point, hover it, pause for the reveal, then RE-LOCATE and RE-MEASURE
 * with nothing between the measurement and the press but the move itself, and press
 * the FRESH coordinates. A fresh probe that owns no point FAILS with that answer - it
 * is not retried and not softened, because a control that genuinely cannot be hit at
 * this viewport must never be clicked into a pass.
 */
/**
 * PROVE THE PRESS LANDED: arm a one-shot pointerdown recorder in the SAME evaluate
 * that takes the fresh point, so nothing but the CDP move separates measuring from
 * pressing, then read which element the press actually reached.
 *
 * Re-measuring (above) narrows the stale-point window but cannot close it: CDP input
 * is dispatched after the evaluate returns, and the page may relayout in between. On
 * run 44603062498 the concurrent-dismiss press measured the row's ✕ and then landed
 * on the empty `data-ask-drawer="session"` surface after the list shifted - no
 * dismiss PATCH was sent, and the lane died 30 s later as the unrelated-looking
 * `optimistic dismiss: timed out`. A recorder installed at window CAPTURE phase is
 * the first listener on every pointer path, so it sees the true target before any
 * product handler can stop propagation. A miss fails here, naming the selector and
 * what was hit; it is never retried, because re-pressing could double-fire a
 * control whose first press did land on a moved neighbour.
 *
 * The pressed node may be a re-render of the measured one under the same selector,
 * so either node owning the target counts as a hit.
 */
export const armedPoint = (selector) => `(()=>{
	const p=${hittablePoint(selector)};
	if(!p||typeof p.x!=='number') return p;
	const sel=${JSON.stringify(selector)};
	const armed=document.querySelector(sel);
	const prior=window.__lopPress;
	if(prior&&prior.listener) window.removeEventListener('pointerdown',prior.listener,true);
	const record={selector:sel,fired:false,hit:false,target:null};
	record.listener=(ev)=>{
		const t=ev.target;
		const now=document.querySelector(sel);
		record.fired=true;
		record.hit=Boolean(t&&((armed&&(armed===t||armed.contains(t)))||(now&&(now===t||now.contains(t)))));
		record.target=t?{tag:t.tagName,cls:String(t.className??'').slice(0,140),data:Object.assign({},t.dataset)}:null;
		window.removeEventListener('pointerdown',record.listener,true);
	};
	window.addEventListener('pointerdown',record.listener,true);
	window.__lopPress=record;
	return p;
})()`;
const pressRecord = `(()=>{const r=window.__lopPress;if(!r) return null;if(r.listener) window.removeEventListener('pointerdown',r.listener,true);window.__lopPress=null;return {selector:r.selector,fired:r.fired,hit:r.hit,target:r.target}})()`;

/* `hoverMs` is a parameter only so the narrow tests can skip the real hover delay. */
export async function click(cdp, selector, { hoverMs = 250 } = {}) {
	let box;
	try {
		box = await until(async () => {
			const probed = await cdp.evaluate(hittablePoint(selector));
			return probed && typeof probed.x === "number"
				? { x: probed.x, y: probed.y }
				: null;
		}, `click ${selector}`);
	} catch {
		/* The measurement, not a bare timeout - the thing R1-1 needed and did not get. */
		const diagnosis = await cdp
			.evaluate(hittablePoint(selector))
			.catch(() => null);
		throw new Error(
			`click ${selector}: no point of the control is hittable - ${JSON.stringify(diagnosis)}`,
		);
	}
	await cdp.send("Input.dispatchMouseEvent", {
		type: "mouseMoved",
		button: "none",
		x: box.x,
		y: box.y,
	});
	await pause(hoverMs); // The row action is revealed by this real hover, not activated while opacity=0.
	/* Fresh geometry, taken now and pressed now. Anything measured before the pause is
	 * a claim about a layout that may no longer exist. The move to the fresh point is
	 * safe in between because hover changes these controls' opacity, never their box. */
	const fresh = await cdp.evaluate(armedPoint(selector));
	if (!fresh || typeof fresh.x !== "number") {
		throw new Error(
			`click ${selector}: no point of the control is hittable immediately before the press - ${JSON.stringify(fresh)}`,
		);
	}
	const press = { x: fresh.x, y: fresh.y };
	await cdp.send("Input.dispatchMouseEvent", {
		type: "mouseMoved",
		button: "none",
		...press,
	});
	for (const type of ["mousePressed", "mouseReleased"])
		await cdp.send("Input.dispatchMouseEvent", {
			type,
			button: type === "mouseMoved" ? "none" : "left",
			clickCount: 1,
			...press,
		});
	const landed = await cdp.evaluate(pressRecord);
	if (!landed?.fired || !landed.hit)
		throw new Error(
			`press missed ${selector}: pressed ${JSON.stringify(press)} measured as ${JSON.stringify(fresh.rect)}, pointerdown ${landed?.fired ? `reached ${JSON.stringify(landed.target)}` : "was never recorded"}`,
		);
}
const stateOf = (cdp) =>
	cdp.evaluate(`(()=>({
 rows:[...document.querySelectorAll('[data-drawer-update]')].map(e=>({id:e.dataset.drawerUpdate,unread:e.hasAttribute('data-unread')})),
 unread:document.querySelector('[data-drawer-read-view="unread"]')?.textContent,
 selected:document.querySelector('[data-drawer-read-view][aria-checked="true"]')?.dataset.drawerReadView,
 badge:document.querySelector('a[href="#/notifications"]')?.textContent,
 empty:document.querySelector('[data-drawer-empty]')?.textContent,
 focus:document.activeElement?.outerHTML.slice(0,250),
 focusedRow:document.activeElement?.closest('[data-drawer-update]')?.dataset.drawerUpdate,
 focusedAction:document.activeElement?.dataset.rowAction,
 theme:document.documentElement.dataset.theme,dir:document.documentElement.dir,
 viewport:{width:window.innerWidth,height:window.innerHeight},
 glass:document.documentElement.dataset.glass,
 covered:[...document.querySelectorAll('[data-tour-tag="chat-column"], [data-ask-covered-content]')].map(e=>({tag:e.hasAttribute('data-ask-covered-content')?'fleet-covered':'chat-column',inert:Boolean(e.closest('[inert]'))})),
 bounds:[...document.querySelectorAll('[data-drawer-read-view], [data-drawer-updates], [data-ask-drawer], [data-ask-scrim], [data-tour-tag="ask-fleet-slot"], [data-tour-tag="fleet-pane-row"], [data-tour-tag="ask-drawer-slot"], [data-tour-tag="pane-row"], [data-panel-rail-host]')].map(e=>{const r=e.getBoundingClientRect();const name=e.dataset.drawerReadView??e.dataset.askDrawer??(e.hasAttribute('data-ask-scrim')?'scrim':e.hasAttribute('data-drawer-updates')?'updates':e.dataset.tourTag??(e.hasAttribute('data-panel-rail-host')?'rail':'unknown'));return {selector:name,x:r.x,y:r.y,width:r.width,height:r.height,scrollWidth:e.scrollWidth,clientWidth:e.clientWidth,scrollLeft:e.scrollLeft,mode:e.dataset.askMode,glass:e.hasAttribute('data-glass-region')}})
}))()`);

/*
 * THE PANE'S OWN BOX, IN EVERY FRAME THE MATRIX CAPTURES (design review round 2,
 * D8). The narrow axis asserted its segments and its viewport and never the pane,
 * so a frame whose drawer hung 24 CSS px outside a 500 px window passed the narrow
 * step - and because the pane was never measured, the two captures of that one
 * state could disagree with nothing in the scene to say which was right. A pane is
 * inside the window or it is a defect, at every width and in both directions, so
 * this is asserted on the way into the receipt rather than in one leg.
 *
 * FOUR CLAIMS, each with its own message because each fails for its own reason:
 *   1. the drawer's border box lies fully inside the viewport horizontally;
 *   2. nothing inside it spills sideways (scrollWidth == clientWidth);
 *   3. an OVERLAY pane is flush with its pinning row's inline end - it covers
 *      the row it is pinned to, so a gap or an overhang means the pane was placed
 *      by something other than the row (asserted unconditionally, including after
 *      PR #2282 retired the right PanelRail);
 *   4. the row it is pinned to is not scrolled - the mechanism that moved it, since
 *      an `overflow-hidden` row keeps a horizontal range from the conversation's
 *      480 px floor inside a narrower row and a `scrollIntoView` inside it spends
 *      it. Both `fleet-pane-row` (`chat-layout.tsx`) and `pane-row`
 *      (`chat-content.tsx`) now clip rather than scroll, so this is the assertion
 *      that fails if either clip is ever reverted to `hidden`.
 */
export function assertPaneBox(state, label) {
	const viewport = state.viewport;
	const drawer = state.bounds.find(
		(box) => box.selector === "fleet" || box.selector === "session",
	);
	const scope = drawer?.selector;
	const paneSelector = scope === "fleet" ? "ask-fleet-slot" : "ask-drawer-slot";
	const rowSelector = scope === "fleet" ? "fleet-pane-row" : "pane-row";
	const pane = state.bounds.find((box) => box.selector === paneSelector);
	assert.ok(
		pane && drawer,
		`${label}: the drawer slot (${paneSelector}) and the drawer's own box must both be in the receipt`,
	);
	for (const box of [pane, drawer])
		assert.ok(
			box.x >= -0.5 && box.x + box.width <= viewport.width + 0.5,
			`${label}: the ${box.selector} box must lie fully within the viewport horizontally - x ${box.x} w ${box.width} ends at ${box.x + box.width} in a ${viewport.width}px viewport`,
		);
	for (const box of [pane, drawer])
		assert.ok(
			box.scrollWidth <= box.clientWidth + 1,
			`${label}: the ${box.selector} box must not spill its own content - scrollWidth ${box.scrollWidth} > clientWidth ${box.clientWidth}`,
		);
	const row = state.bounds.find((box) => box.selector === rowSelector);
	assert.ok(
		row,
		`${label}: the ${rowSelector} pinning row must be in the receipt`,
	);
	assert.equal(
		row.scrollLeft,
		0,
		`${label}: the row the pane is pinned to (${rowSelector}) must not be scrolled - scrollLeft ${row.scrollLeft} translates the pinned overlay out of the window`,
	);
	if (rowSelector !== "pane-row") {
		const innerRow = state.bounds.find((box) => box.selector === "pane-row");
		if (innerRow)
			assert.equal(
				innerRow.scrollLeft,
				0,
				`${label}: the inner pane-row must not be scrolled - scrollLeft ${innerRow.scrollLeft}`,
			);
	}
	/*
	 * THE COVERED CONTENT IS INERT EXACTLY WHILE THE SHEET IS UP (review round 1,
	 * M1/m5), read through ANCESTORS: the fleet mount inerts its `display: contents`
	 * wrapper (`[data-ask-covered-content]`), so `.inert` on the chat column itself
	 * is false while `e.closest('[inert]')` is true for BOTH `fleet-covered` and
	 * `chat-column` inside it. A docked pane leaves both live.
	 */
	const covered = state.covered ?? [];
	const expectedCovered =
		scope === "fleet"
			? covered.filter(
					(box) => box.tag === "fleet-covered" || box.tag === "chat-column",
				)
			: covered.filter((box) => box.tag === "chat-column");
	const primaryCovered = scope === "fleet" ? "fleet-covered" : "chat-column";
	assert.ok(
		expectedCovered.some((box) => box.tag === primaryCovered),
		`${label}: ${primaryCovered} must be in the receipt for ${scope} scope`,
	);
	for (const box of expectedCovered) {
		assert.equal(
			box.inert,
			pane.mode === "overlay",
			`${label}: ${box.tag} must be inert exactly while the sheet is up - got ${box.inert} in ${pane.mode}`,
		);
	}
	if (pane.mode !== "overlay") return;
	/*
	 * THE SHEET'S OWN GEOMETRY (2026-11-03), on every overlay frame: it never draws
	 * wider than the row it is pinned to, and the strip it leaves is the scrim -
	 * present exactly while there is a strip to press, and covering the ROW (the
	 * sidebar is outside it). A sheet that filled the row again would be the
	 * `inset-0` cover the operator reported.
	 */
	assert.ok(
		pane.width <= row.width + 0.5,
		`${label}: the sheet must not draw wider than its row - pane ${pane.width}, row ${row.width}`,
	);
	const scrim = state.bounds.find((box) => box.selector === "scrim");
	const strip = row.width - pane.width;
	if (strip > 0.5) {
		assert.ok(
			scrim,
			`${label}: an overlay sheet that leaves ${strip}px of conversation must draw the scrim that closes it`,
		);
		assert.ok(
			Math.abs(scrim.width - row.width) <= 0.5,
			`${label}: the scrim covers the pane ROW, not the window - scrim ${scrim.width}, row ${row.width}`,
		);
	} else {
		assert.equal(
			scrim,
			undefined,
			`${label}: no strip means no scrim - a 0px press target would be invisible`,
		);
	}
	/*
	 * THE GROUND IS OPAQUE. The sheet is the one drawer presentation drawn over the
	 * transcript, and the glass marker is a translucent ground: it drops the marker
	 * so `bg-elevated` paints.
	 */
	const drawerBoxes = state.bounds.filter(
		(box) => box.selector === "session" || box.selector === "fleet",
	);
	for (const drawerBox of drawerBoxes)
		assert.equal(
			drawerBox.glass,
			false,
			`${label}: the overlay drawer must not wear the glass region marker (selector ${drawerBox.selector})`,
		);
	/*
	 * THE SHEET IS PINNED TO ITS ROW'S INLINE END on every overlay frame —
	 * asserted unconditionally even with the right PanelRail retired (#2282). When
	 * a rail is present on a mount, only the 8px inset frame gutter may separate
	 * the row from the rail.
	 */
	const INSET_GUTTER_PX = 8;
	const paneEdge = state.dir === "rtl" ? pane.x : pane.x + pane.width;
	const rowEdge = state.dir === "rtl" ? row.x : row.x + row.width;
	assert.ok(
		Math.abs(paneEdge - rowEdge) <= 0.5,
		`${label}: an overlay pane must sit flush with its row's inline end - pane inline end ${paneEdge}, row inline end ${rowEdge} (dir ${state.dir})`,
	);
	const rail = state.bounds.find((box) => box.selector === "rail");
	if (!rail || rail.width === 0) return;
	const railEdge = state.dir === "rtl" ? rail.x + rail.width : rail.x;
	const gutter = Math.abs(rowEdge - railEdge);
	assert.ok(
		gutter <= 0.5 || Math.abs(gutter - INSET_GUTTER_PX) <= 0.5,
		`${label}: only the inset frame's ${INSET_GUTTER_PX}px gutter may separate the pane row from the rail - row inline end ${rowEdge}, rail inner edge ${railEdge}, gap ${gutter} (dir ${state.dir})`,
	);
}

/**
 * Open the right-slot Asks/Updates drawer through the real conversation header
 * overflow menu (`[data-conversation-actions]` -> `[role="menuitem"][data-header-all-asks]`).
 *
 * PR #2282 retired `[data-tour-tag="ask-pane-trigger"]` and kept `FleetAskDrawer`
 * in `ChatLayout` as the host of the conversation `Updates` tab. Guarding on an
 * already-mounted drawer prevents toggling it closed while `currentSessionId`
 * hydrates `[data-drawer-tab="updates"]`.
 */
export async function openDrawerViaHeaderMenu(
	cdp,
	{
		selectUpdates = false,
		drawerLabel = "ask drawer",
		wait = until,
		press = click,
	} = {},
) {
	await wait(
		() =>
			cdp.evaluate(
				`Boolean(document.querySelector('[data-drawer-tab="updates"], [data-ask-drawer], [data-conversation-actions]'))`,
			),
		"conversation header actions",
	);
	if (
		!(await cdp.evaluate(
			`Boolean(document.querySelector('[data-drawer-tab="updates"], [data-ask-drawer]'))`,
		))
	) {
		if (
			!(await cdp.evaluate(
				`Boolean(document.querySelector('[role="menuitem"][data-header-all-asks]'))`,
			))
		)
			await press(cdp, "[data-conversation-actions]");
		await wait(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[role="menuitem"][data-header-all-asks]'))`,
				),
			"header all-asks menu item",
		);
		await press(cdp, '[role="menuitem"][data-header-all-asks]');
		await wait(
			() =>
				cdp.evaluate(`Boolean(document.querySelector('[data-ask-drawer]'))`),
			drawerLabel,
		);
	}
	if (selectUpdates) {
		await wait(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[data-drawer-tab="updates"]'))`,
				),
			"drawer updates tab",
		);
		if (
			!(await cdp.evaluate(
				`document.querySelector('[data-drawer-tab="updates"]')?.getAttribute('aria-selected') === 'true'`,
			))
		)
			await press(cdp, '[data-drawer-tab="updates"]');
		await wait(
			() =>
				cdp.evaluate(
					`document.querySelector('[data-drawer-tab="updates"]')?.getAttribute('aria-selected') === 'true'`,
				),
			"drawer updates tab selected",
		);
	}
}

/**
 * Close the shell-mounted `FleetAskDrawer` (`[data-ask-drawer]`) before handing
 * the window back to `#/notifications`.
 *
 * `FleetAskDrawer` lives in `ChatLayout` across routes (`chat-layout.tsx`), so
 * navigating straight to `#/notifications` leaves a 640px docked drawer open
 * beside the reel, squeezing `NotificationsPage` and breaking the caller's
 * downstream negative controls. Uses the real close-X pointer gesture first,
 * falling back to `Escape` and direct button activation if error teardown left
 * an obstruction over the button, then waits for `[data-ask-drawer]` to unmount.
 */
export async function closeFleetDrawerBeforeHandover(
	cdp,
	{ wait = until, press = click } = {},
) {
	if (
		!(await cdp.evaluate(
			`Boolean(document.querySelector('[data-ask-drawer]'))`,
		))
	) {
		return false;
	}
	try {
		await press(cdp, '[data-tour-tag="close-asks-button"]');
	} catch {
		if (typeof cdp.send === "function") {
			for (const type of ["keyDown", "keyUp"]) {
				await cdp
					.send("Input.dispatchKeyEvent", {
						type,
						key: "Escape",
						code: "Escape",
						windowsVirtualKeyCode: 27,
						nativeVirtualKeyCode: 27,
					})
					.catch(() => {});
			}
		}
		await cdp
			.evaluate(
				`(() => { const button = document.querySelector('[data-tour-tag="close-asks-button"]'); if (button) button.click(); return Boolean(button); })()`,
			)
			.catch(() => {});
	}
	await wait(
		() => cdp.evaluate(`!document.querySelector('[data-ask-drawer]')`),
		"ask drawer closed before handover",
	);
	return true;
}

/** Uses actual UI actions, real foreground guard, real HTTP receipts and store readback. */
export async function runDrawerRemediationScene({
	cdp,
	nodeCdp,
	fixture,
	screenshot,
	out,
}) {
	const receipt = { matrix: [], frames: [], transport: fixture.state.patches };
	/* One owner for the window geometry, so the zoom a step says it used is the one
	 * the receipt's own viewport measurement proves. Sets content size BEFORE zoom
	 * so dropping from 2x to 1x at a narrow width (e.g. 900x900 in m5) never flashes
	 * through a wider 1x layout that would trigger sidebar-yield docking. */
	const zoomTo = (factor, width = 1000, height = 900) =>
		nodeCdp.evaluate(
			`(()=>{const e=process.mainModule.require('electron');const w=e.BrowserWindow.getAllWindows()[0];w.setContentSize(${width},${height});w.webContents.setZoomFactor(${factor});return {zoom:w.webContents.getZoomFactor(),size:w.getContentSize()}})()`,
		);
	const capture = async (label) => {
		const state = await stateOf(cdp);
		assertPaneBox(state, `drawer-${label}`);
		const frame = await screenshot(cdp, `drawer-${label}`);
		receipt.frames.push({ label, state, ...frame });
		return state;
	};
	const ready = () =>
		until(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[data-drawer-read-view]'))`,
				),
			"drawer controls",
		);
	const open = async () => {
		await cdp.evaluate(
			`(location.hash=${JSON.stringify(`#/chat/${fixture.session}`)})`,
		);
		await openDrawerViaHeaderMenu(cdp, { selectUpdates: true });
	};
	/*
	 * HAND THE REEL BACK DRAWN, NOT MERELY REQUESTED (review round 6, R6-1).
	 *
	 * This lane ends by putting the app on the notifications route for the next
	 * negative control, which measures `[data-notification-row]` as its first act.
	 * A hash assignment resolves when the string is assigned - not when the router
	 * has rendered the page, its two list queries have answered or React has
	 * committed rows - so returning on the assignment alone handed that control a
	 * document with no reel in it, and a settle race was reported as a row that had
	 * left the list. The route restore is therefore not complete until a row is in
	 * the document.
	 *
	 * A budget, never a retry: nothing here can hide a reel that stays empty - the
	 * wait fails by name, with the page state that it failed on, and the row's own
	 * presence is the condition rather than a sleep long enough to usually work.
	 */
	const settleBackToReel = async () => {
		await cdp.evaluate(`(location.hash='#/notifications')`);
		try {
			return await until(
				() =>
					cdp.evaluate(
						`(() => { const rows = document.querySelectorAll('[data-notification-row]').length; const drawerOpen = Boolean(document.querySelector('[data-ask-drawer]')); const dir = document.documentElement.dir; return location.hash === '#/notifications' && rows > 0 && !drawerOpen && dir === 'ltr' ? { hash: location.hash, rows, drawerOpen, dir } : null; })()`,
					),
				"the notifications reel drawn after the route restore",
			);
		} catch (error) {
			/* Name what was on screen, so the artifact answers this without a rerun. */
			const seen = await cdp
				.evaluate(
					`(() => ({ hash: location.hash, rows: document.querySelectorAll('[data-notification-row]').length, drawerOpen: Boolean(document.querySelector('[data-ask-drawer]')), dir: document.documentElement.dir, alert: Boolean(document.querySelector('[role="alert"]')) }))()`,
				)
				.catch(() => null);
			throw new Error(
				`${error.message} - the page held ${JSON.stringify(seen)}`,
			);
		}
	};
	/* Declared out here because the lane fails on it AFTER the `finally` has run: see
	 * the tail of this function. */
	let handoverError = null;
	try {
		fixture.state.enabled = true;
		// Reload the first theme from the reel: a warm-up visit to this chat could
		// already consume its ten unread rows before the first measured visit.
		const unreadSeeds = fixture.seedRows.slice(2);
		for (const theme of ["localOperatorDark", "localOperatorLight"]) {
			const visit = fixture.state.patches.length;
			// Reload the isolated profile through the SAME persistence seam as Settings;
			// editing CSS attributes alone would not exercise the app's theme providers.
			await cdp.evaluate(
				`(()=>{const k='ui-preferences-storage';const p=JSON.parse(localStorage.getItem(k)||'{"state":{},"version":0}');p.state.themeName=${JSON.stringify(theme)};localStorage.setItem(k,JSON.stringify(p));location.reload();return true})()`,
			);
			await pause(1500);
			await open();
			await ready();
			await restoreDrawerUnread(cdp, fixture.state.patches, visit, unreadSeeds);
			await until(async () => {
				const { rows, unread } = await stateOf(cdp);
				return (
					rows.length === unreadSeeds.length &&
					unread?.endsWith(String(unreadSeeds.length))
				);
			}, "unread rows and count drawn after session read");
			const before = await capture(`${theme}-populated`);
			assert.equal(
				before.theme,
				theme,
				"frame palette must be the app's actual theme",
			);
			assert.ok(before.rows.length > 0, "populated drawer precondition");
			const id = before.rows[0].id;
			fixture.state.holdPatch = true;
			await click(cdp, `[data-drawer-update="${id}"] [data-row-action="read"]`);
			await until(
				async () => !(await stateOf(cdp)).rows.some((row) => row.id === id),
				"first click optimistic removal",
				3000,
			);
			const firstClick = await capture(`${theme}-first-click`);
			/*
			 * D4: THE READ SEGMENT MUST NOT MOVE WHEN THE COUNT LOSES A DIGIT. The badge
			 * inside Unread widened its own segment by a digit as the count left two
			 * digits, pushing Read 7.7 px sideways on the first click of a triage run -
			 * the click this frame is of. Measured, not asserted from the class list.
			 */
			const readBefore = before.bounds.find((box) => box.selector === "read");
			const readAfter = firstClick.bounds.find(
				(box) => box.selector === "read",
			);
			assert.ok(
				readBefore && readAfter,
				"both frames must record the Read segment",
			);
			assert.ok(
				Math.abs(readBefore.x - readAfter.x) <= 0.5,
				`the Read segment held its x on the click: ${readBefore.x} -> ${readAfter.x}`,
			);
			/* Read the actual state fields: `focused` never existed, so the earlier
			 * assertion failed even when Chromium correctly focused the next row.
			 * Keep the row identity and action explicit: tab/other-action focus is a
			 * failed handoff, not evidence that some element retained focus. */
			assert.equal(
				firstClick.focusedRow,
				firstClick.rows[0].id,
				"removing the focused row must hand keyboard position to a remaining row",
			);
			assert.equal(
				firstClick.focusedAction,
				"read",
				"focus must land on the remaining row's read control, not another target",
			);
			fixture.release();
			await until(
				() =>
					fixture.rows().find((row) => row.id === id)?.read_rev >=
					fixture.rows().find((row) => row.id === id)?.revision,
				"store read receipt",
			);
			await pause(350);
			await capture(`${theme}-settled-read-undo`);
			await click(cdp, '[data-drawer-read-view="read"]');
			await until(
				async () => (await stateOf(cdp)).rows.some((row) => row.id === id),
				"Read history contains changed row",
			);
			await capture(`${theme}-history`);
			const beforeUnread = fixture.state.patches.length;
			await click(cdp, `[data-drawer-update="${id}"] [data-row-action="read"]`);
			await until(
				async () => !(await stateOf(cdp)).rows.some((row) => row.id === id),
				"mark unread removes Read row",
			);
			// Optimistic removal alone cannot seed the next reload's dwell.
			await until(
				() =>
					fixture.state.patches
						.slice(beforeUnread)
						.some(
							({ request, receipt }) =>
								request.op === "unread" && receipt.result?.changed.includes(id),
						),
				"row unread receipt before leaving history",
			);
			await click(cdp, '[data-drawer-read-view="unread"]');
			receipt.matrix.push({
				surface: theme,
				command: "row read then unread",
				result: "PASS",
				store: fixture.rows().find((row) => row.id === id),
			});
		}
		// Concurrent external read while a UI dismiss is in flight. The producer
		// uses core's real store; only the failed dismiss is a native user gesture.
		const concurrent = fixture.seedRows[2];
		await untilToastsGone(cdp, "undo toast cleared before dismiss");
		fixture.state.holdPatch = true;
		await click(
			cdp,
			`[data-drawer-update="${concurrent.id}"] [data-row-action="dismiss"]`,
		);
		await until(
			async () =>
				!(await stateOf(cdp)).rows.some((row) => row.id === concurrent.id),
			"optimistic dismiss",
		);
		fixture.readFromOtherSurface(concurrent);
		fixture.state.failNextPatch = true;
		fixture.release();
		await pause(500);
		await click(cdp, '[data-drawer-read-view="read"]');
		await until(
			async () =>
				(await stateOf(cdp)).rows.some((row) => row.id === concurrent.id),
			"failed dismiss retains independently read history",
		);
		const concurrentRow = fixture
			.rows()
			.find((row) => row.id === concurrent.id);
		assert.ok(concurrentRow.read_rev >= concurrentRow.revision);
		assert.equal(concurrentRow.dismissed_at, null);
		await capture("concurrent-read-dismiss-refusal");
		receipt.matrix.push({
			surface: "concurrent external read / rejected native dismiss",
			result: "PASS",
			store: concurrentRow,
		});
		await click(cdp, '[data-drawer-read-view="unread"]');
		// Stale content revision while list reads are delayed: the PATCH is real and
		// must accept the other rows while refusing this one, not invent a compact tally.
		const before = await stateOf(cdp);
		const stale = fixture.seedRows.find((row) => row.id === before.rows[0].id);
		fixture.state.holdReads = true;
		fixture.revise(stale);
		const prior = fixture.state.patches.length;
		await click(cdp, "[data-drawer-mark-all-read]");
		await until(
			() => fixture.state.patches.length > prior,
			"partial HTTP receipt",
		);
		const partial = fixture.state.patches.at(-1);
		const result = partial.receipt.result;
		assert.ok(
			result?.skipped?.some((row) => row.id === stale.id),
			"real stale token must be refused",
		);
		await until(
			async () => (await stateOf(cdp)).rows.some((row) => row.id === stale.id),
			"skipped row restored",
		);
		/* ONE frame here, not a pair (design review round 2, D10). The two used to be
		 * `partial-receipt-first` and `partial-receipt-settled`; they were the same
		 * BYTES (sha256 98f8430f1980d5f6e5064441d755dd337c19d008f4e4eaf4e6643322dcb45a53)
		 * and their receipt states were equal too, so the second one could not support
		 * the settled claim it was named for. What it was there to show - the skipped row
		 * coming back - is asserted by the `until` above and carried in the matrix's own
		 * `http` entry, which is a stronger statement than a duplicate frame. */
		await capture("partial-receipt");
		const afterPartial = fixture.state.patches.length;
		receipt.matrix.push({
			surface: "partial receipt",
			result: "PASS",
			http: partial,
		});
		// The receipt's real Undo button is reached with trusted input. Refuse the
		// inverse once at transport, then retry the same frozen tokens through the toast.
		fixture.state.failNextPatch = true;
		await click(cdp, "[data-sonner-toast] [data-button]");
		await until(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[data-sonner-toast][data-type="error"] [data-button]'))`,
				),
			"Undo error with retry",
		);
		await capture("undo-refused-retry");
		// Only now let the new revision reach the reader: its dwell must never
		// consume the one-shot refusal intended for the inverse above.
		fixture.release();
		await click(cdp, '[data-sonner-toast][data-type="error"] [data-button]');
		await until(
			async () => (await stateOf(cdp)).rows.length > 1,
			"retry restored accepted rows",
		);
		receipt.matrix.push({ surface: "Undo refusal and retry", result: "PASS" });
		// Radio arrows and focused-row removal: dispatch keys, don't call a handler.
		await click(cdp, '[data-drawer-read-view="unread"]');
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "ArrowRight",
			code: "ArrowRight",
			windowsVirtualKeyCode: 39,
		});
		await cdp.send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "ArrowRight",
			code: "ArrowRight",
			windowsVirtualKeyCode: 39,
		});
		assert.equal((await stateOf(cdp)).selected, "read");
		await click(cdp, '[data-drawer-read-view="unread"]');
		/* The row revised in the partial-receipt step must be drawn at its new
		 * revision before this press, or the press names revision 1 and is refused
		 * (see `untilRevisionRendered`). */
		await restoreDrawerUnread(cdp, fixture.state.patches, afterPartial, [
			{ id: stale.id, revision: stale.revision + 1 },
		]);
		await untilRevisionRendered(cdp, stale.id);
		await click(cdp, "[data-drawer-mark-all-read]");
		await until(
			async () => Boolean((await stateOf(cdp)).empty),
			"last unread empty state",
		);
		await capture("empty");
		// A cold page-one read proves loading/error, rather than photographing stale
		// populated content and naming it loading. Only this session's GET is faulted.
		fixture.state.holdReads = true;
		await cdp.evaluate("location.reload()");
		await pause(1500);
		await open();
		await until(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[data-drawer-loading]'))`,
				),
			"loading state",
		);
		await capture("loading");
		fixture.state.failReads = true;
		fixture.release();
		await pause(1000);
		await cdp.evaluate("location.reload()");
		await pause(1500);
		await open();
		await until(
			() =>
				cdp.evaluate(
					`Boolean(document.querySelector('[data-drawer-load-error]'))`,
				),
			"error state",
			45000,
		);
		await capture("error");
		fixture.state.failReads = false;
		await click(cdp, "[data-drawer-load-error] button");
		await ready();
		// Real zoom and persisted backend locale; no fake RTL DOM attribute. On an
		// unsupported pinned core this FAILS explicitly, never claims a rendered axis.
		const locale = await cdp.evaluate(
			`window.api.desktop.request({op:'settings.edit',key:'language',value:'ur'})`,
		);
		assert.ok(
			locale.status >= 200 && locale.status < 300,
			"core must accept Urdu setting for RTL evidence",
		);
		/*
		 * A THREE-DIGIT COUNT AT THIS WIDTH (design round 1, D7). Seeded through the
		 * fixture's own window - its proxy is still attached and the app just answered
		 * a read - so the badge the frame shows is the server's count of real rows.
		 * The backlog is dated across hours (see `seedUnread`): the store's hourly
		 * new-item cap is the product's own, and a conversation that carries three
		 * digits of unread reached them over hours, not in one burst.
		 */
		// The transcript observes the first 100-row session page on entry. Leave
		// three digits beyond it: the badge walks every unread page, while the
		// reader only marks observed revisions, even across the dark reload.
		const sessionPageSize = 100;
		const backlog = fixture.seedUnread(sessionPageSize + 100);
		assert.ok(
			backlog.seeded >= 100,
			`the drawer's conversation must carry at least 100 backlog rows: ${JSON.stringify(backlog)}`,
		);
		/*
		 * OPEN AT 1x, THEN ZOOM THE OPEN PANE.
		 *
		 * The reload used to happen AFTER the 2x zoom, so the reopen had to click a
		 * control inside a 500x450 CSS-px window the rig could not reach - and the step
		 * then wrote no frame at all (agent review round 1, R1-1; design round 1, D7).
		 * Page zoom only shrinks the viewport in CSS pixels: the layout the frames show
		 * is the same layout, and the reachability probe below still measures whether
		 * the strip's own control is hittable at 200 % in RTL. That is the product
		 * claim; "the app's post-reload reopen works at 2x" is not this pane's to
		 * prove, and asking for it here cost the entire narrow axis.
		 */
		await cdp.evaluate("location.reload()");
		await pause(1500);
		await open();
		await ready();
		await zoomTo(2);
		/*
		 * THE DISCRIMINATING MEASUREMENT, IN THE RECEIPT. "Drawn" and "hittable" are
		 * different claims and the failing step conflated them: this names the point it
		 * can hit, or the element that is on top when it cannot.
		 */
		const hit = await cdp.evaluate(
			`(${hittablePoint('[data-drawer-tab="updates"]')})`,
		);
		const hittable = typeof hit.x === "number";
		receipt.matrix.push({
			surface: "narrow 200% RTL reachability",
			result: hittable ? "PASS" : "FAIL",
			measurement: {
				viewport: hit.viewport,
				rect: hit.rect,
				reason: hit.reason,
				onTop: hit.onTop,
				point: hittable ? { x: hit.x, y: hit.y } : null,
			},
		});
		assert.ok(
			hittable,
			`the Updates tab must stay hittable at 200% in RTL: ${JSON.stringify(hit)}`,
		);
		await until(
			async () => THREE_DIGITS.test((await stateOf(cdp)).unread ?? ""),
			"three-digit unread count",
			60_000,
		);
		await click(cdp, '[data-drawer-read-view="read"]');
		await pause(350);
		const narrow = await capture("narrow-200-rtl-history");
		assert.equal(narrow.dir, "rtl");
		assert.ok(
			narrow.viewport.width <= 520 && narrow.viewport.height <= 470,
			`the narrow frame must be rendered at the zoomed viewport, got ${JSON.stringify(narrow.viewport)}`,
		);
		assert.ok(
			narrow.bounds
				.filter((box) => box.selector === "unread" || box.selector === "read")
				.every((box) => box.scrollWidth <= box.clientWidth + 1),
			"radio labels/counts clipped",
		);
		assert.match(
			narrow.unread ?? "",
			THREE_DIGITS,
			`the narrow frame must carry a three-digit count: ${narrow.unread}`,
		);
		receipt.matrix.push({
			surface: "narrow 200% RTL",
			result: "PASS",
			geometry: narrow.bounds,
			count: narrow.unread,
			/* How the count reached three digits, so the artifact answers it. */
			backlog,
		});
		/* Back to 1x for the reload that repaints through the app's own theme
		 * persistence, then the same zoom-the-open-pane order as above - in the DARK
		 * theme, because the pair was two captures of ONE theme (design review round 2,
		 * D9): this leg asked for the light theme again, so the second capture could not
		 * show anything the first did not, and "both themes are still rendered" had no
		 * capture behind half of it. The theme each capture lands on is asserted below,
		 * so a frame cannot be named for a theme it does not show. */
		await zoomTo(1);
		await cdp.evaluate(
			`(()=>{const key='ui-preferences-storage';const prefs=JSON.parse(localStorage.getItem(key));prefs.state.themeName='localOperatorDark';localStorage.setItem(key,JSON.stringify(prefs));location.reload();return true})()`,
		);
		await pause(1500);
		await open();
		await ready();
		await zoomTo(2);
		await click(cdp, '[data-drawer-read-view="read"]');
		const darkNarrow = await capture("dark-narrow-200-rtl-history");
		assert.equal(
			narrow.theme,
			"localOperatorLight",
			`the first narrow frame is the light one: ${narrow.theme}`,
		);
		assert.equal(
			darkNarrow.theme,
			"localOperatorDark",
			`the second narrow frame must be the dark half of the pair, got ${darkNarrow.theme}`,
		);
		assert.equal(darkNarrow.dir, "rtl", "the dark narrow frame must stay RTL");
		for (const [half, frame] of [
			["light", narrow],
			["dark", darkNarrow],
		])
			assert.ok(
				frame.viewport.width <= 520 && frame.viewport.height <= 520,
				`the ${half} capture of the theme pair must be at the zoomed viewport, got ${JSON.stringify(frame.viewport)}`,
			);
		/*
		 * m5 - THE INERT LIFECYCLE, ON THE REAL DOM (review round 1). The frame above
		 * was captured with the sheet open; close it with its own X and the covered
		 * content must be live again, then widen the window and reopen: DOCKED, and
		 * still live. `capture` asserts the covered flag against the mode on every
		 * frame, so the two states are checked by the same rule the frames carry.
		 */
		const sheetUp = await stateOf(cdp);
		const activeSlot = (state) =>
			state.bounds.find(
				(box) =>
					box.selector === "ask-fleet-slot" ||
					box.selector === "ask-drawer-slot",
			);
		assert.equal(
			activeSlot(sheetUp)?.mode,
			"overlay",
			"the inert round starts from the sheet's overlay frame",
		);
		/* Fleet scope inerts `[data-ask-covered-content]` (`fleet-covered`), which
		 * encloses `chat-column` so both report `inert === true` via `closest('[inert]')`. */
		const coveredUp = (sheetUp.covered ?? []).filter(
			(box) => box.tag === "fleet-covered" || box.tag === "chat-column",
		);
		assert.ok(
			coveredUp.some((box) => box.tag === "fleet-covered") &&
				coveredUp.some((box) => box.tag === "chat-column"),
			"the inert round needs both fleet-covered and chat-column in the receipt",
		);
		for (const box of coveredUp)
			assert.equal(
				box.inert,
				true,
				`${box.tag} must be inert while the sheet is up`,
			);
		/* Back to 1x at 900x900 before pressing X: with PANEL_RAIL_WIDTH_PX = 0,
		 * 1000x900 crosses the 936px sidebar-yield threshold (sidebar yields to 56px,
		 * rowW = 944px >= 880px -> docked) and would clear `inert` before X is clicked.
		 * Resizing to 900x900 BEFORE resetting zoom to 1 keeps the drawer in overlay
		 * throughout (colW = 260, rowW = 640 -> overlay, scrimmed, inert === true). */
		await zoomTo(1, 900, 900);
		await until(
			() => cdp.evaluate("Math.abs(window.innerWidth - 900) <= 10"),
			"900px 1x overlay viewport",
		);
		await pause(300);
		const beforeClose = await stateOf(cdp);
		assert.ok(
			beforeClose.viewport.width < 936,
			`m5 must stay below the 936px sidebar-yield threshold before closing, got ${JSON.stringify(beforeClose.viewport)}`,
		);
		assert.equal(
			activeSlot(beforeClose)?.mode,
			"overlay",
			"at 900x900 @ 1x the drawer must remain in overlay immediately before clicking close X",
		);
		const coveredBeforeClose = (beforeClose.covered ?? []).filter(
			(box) => box.tag === "fleet-covered" || box.tag === "chat-column",
		);
		assert.ok(
			coveredBeforeClose.some((box) => box.tag === "fleet-covered") &&
				coveredBeforeClose.some((box) => box.tag === "chat-column"),
			"the pre-close inert check needs both fleet-covered and chat-column in the receipt",
		);
		for (const box of coveredBeforeClose)
			assert.equal(
				box.inert,
				true,
				`${box.tag} must still be inert immediately before clicking close X`,
			);
		await click(cdp, '[data-tour-tag="close-asks-button"]');
		await until(
			() => cdp.evaluate(`!document.querySelector('[data-ask-drawer]')`),
			"ask drawer closed",
		);
		const coveredClosed = ((await stateOf(cdp)).covered ?? []).filter(
			(entry) => entry.tag === "fleet-covered" || entry.tag === "chat-column",
		);
		assert.ok(
			coveredClosed.some((box) => box.tag === "fleet-covered") &&
				coveredClosed.some((box) => box.tag === "chat-column"),
			"the closed inert check needs both fleet-covered and chat-column in the receipt",
		);
		for (const box of coveredClosed)
			assert.equal(
				box.inert,
				false,
				`${box.tag} must be live again once the sheet closes`,
			);
		await zoomTo(1, 1500, 900);
		await until(
			() => cdp.evaluate("window.innerWidth >= 1200"),
			"1500px docked viewport",
		);
		await pause(300);
		await openDrawerViaHeaderMenu(cdp, {
			drawerLabel: "ask drawer reopened docked",
		});
		const dockedFrame = await capture("inert-docked");
		assert.equal(
			activeSlot(dockedFrame)?.mode,
			"docked",
			"a 1500px window must dock the drawer, so the round proves the mode flip",
		);
		const coveredDocked = (dockedFrame.covered ?? []).filter(
			(box) => box.tag === "fleet-covered" || box.tag === "chat-column",
		);
		assert.ok(
			coveredDocked.some((box) => box.tag === "fleet-covered") &&
				coveredDocked.some((box) => box.tag === "chat-column"),
			"the docked inert check needs both fleet-covered and chat-column in the receipt",
		);
		for (const box of coveredDocked)
			assert.equal(
				box.inert,
				false,
				`${box.tag} must stay live when the drawer reopens docked`,
			);
		receipt.result = "PASS";
	} catch (error) {
		receipt.result = "FAIL";
		receipt.error = String(error.stack ?? error);
		/* A red step must leave pixels and geometry behind: the frames this lane could
		 * not reach are why the round after R1-1 had nothing to read. */
		try {
			receipt.failureState = await stateOf(cdp);
			receipt.failureFrame = await screenshot(cdp, "drawer-failure-state");
		} catch {}
		throw error;
	} finally {
		fixture.release();
		fixture.state.failReads = false;
		fixture.state.enabled = false;
		writeFileSync(
			join(out, "drawer-remediation.json"),
			JSON.stringify(receipt, null, 2),
		);
		// Leave the original off-screen/blur negatives on their original reel,
		// LTR direction, and 1380x900 scale, with the shell-mounted FleetAskDrawer closed.
		await cdp
			.evaluate(
				`window.api.desktop.request({op:'settings.edit',key:'language',value:'en'})`,
			)
			.catch(() => {});
		await zoomTo(1, 1380, 900).catch(() => {});
		try {
			await until(
				() => cdp.evaluate(`document.documentElement.dir === 'ltr'`),
				"LTR direction restored before handover",
				15_000,
			);
			await closeFleetDrawerBeforeHandover(cdp);
			receipt.handover = await settleBackToReel();
		} catch (error) {
			handoverError = error;
			receipt.handover = { error: String(error?.message ?? error) };
			receipt.result = "FAIL";
		}
		/* The write above is the crash-safe early copy; this one carries the handover
		 * it could not know about yet, so the artifact matches the outcome the run had. */
		writeFileSync(
			join(out, "drawer-remediation.json"),
			JSON.stringify(receipt, null, 2),
		);
	}
	/* Reached only when the scene itself did not throw, so a handover that never
	 * landed fails the lane without cancelling the error that explains a red one:
	 * a `throw` inside the `finally` would overwrite it, and the linter refuses that
	 * form for exactly this reason. */
	if (handoverError) throw handoverError;
}
