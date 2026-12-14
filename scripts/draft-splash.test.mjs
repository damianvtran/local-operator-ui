import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

/*
 * The composer band on a NEW CHAT: what decides whether it is still waiting.
 *
 * The operator's report was a stuck draft splash - on a fresh New chat the band
 * rendered the hydration skeleton and its "Loading conversation…" line forever,
 * instead of the greeting and the suggestion chips. The cause was one read:
 * `chat-content.tsx` gave the composer `!canonical.view.hydrated`, and on a New
 * chat the pane is a staged DRAFT, `useCanonicalSessionStream(undefined, false)`
 * early-returns without subscribing, so no page can ever be applied and
 * `hydrated` stays false for as long as the pane is open. The composer was
 * therefore told "still loading" forever, which is the one state in which it
 * may show neither the greeting nor a transcript (design D22).
 *
 * WHAT IS ASSERTED, AND WITH WHICH INSTRUMENT. Two halves, because they fail
 * differently and neither instrument can see the other's half:
 *
 *   1. The decision itself, against the SHIPPED hook, rendered with
 *      `renderToStaticMarkup`. This is the real module through the app's own
 *      aliases; SSR renders it without running its effects, which is exactly
 *      right here - the claim is about what a session-less handle says, and the
 *      draft's defining property is that its effect does NOT run.
 *      `awaitingHydration` is the composed fact the composer now reads, and the
 *      case that matters is the first one: a session-less pane owes no page.
 *      The raw `hydrated` field is asserted too, so that a later attempt to
 *      "fix" this by redefining it there fails here rather than silently
 *      changing what every other reader of that field is told.
 *
 *   2. The wiring, on the SOURCE of `chat-content.tsx`, because the composer
 *      cannot be rendered in isolation - `MessageInput` needs a message list, a
 *      dispatcher and the canonical store, which is the argument
 *      `composer-readings.test.mjs` records for asserting its row half on the
 *      source as well. What a rendered composer would prove is only that its
 *      `isHydrating` prop picks its branch; the defect was which fact was passed
 *      into that prop, and that is a fact about one JSX expression. The
 *      EXPRESSION is evaluated against handle-shaped probes rather than
 *      compared to source text, so a semantics-preserving reformat does not
 *      redden it (code review round 1, N4).
 *
 *   3. The PANE's half of the same screen, on the same two instruments and for
 *      the same reason. `transcript-pane.ts`'s hold was keyed on `hydrated`,
 *      which a pane with NO session answers "no" to forever, so a New chat held
 *      `Loading conversation…` and its shimmer rows above the splash this branch
 *      restores - two contradictory claims on one screen, and the half the
 *      operator would still read as a stuck loader that was never fixed. The
 *      rule now takes the handle's composed fact too, so this file runs the same
 *      probe twice: once as the composer's prop expression, once as the value
 *      handed to the pane's own rule, with the SHIPPED functions deciding what
 *      the pane then claims.
 *
 *   4. OUT OF SCOPE HERE: the composer band's suggestion STACK and its
 *      containment (design round 1, D1) is asserted in
 *      `suggestion-stack.test.mjs`. A separate file on purpose: these four cases
 *      are red on the tree before this branch, which is what makes them a guard,
 *      and a rule this branch ADDS would make that tree stop at resolution
 *      instead of failing its assertions.
 *
 * ONE THING THIS TEST DOES NOT REACH: a real session whose page HAS landed, i.e.
 * the settled empty conversation, which is the other half of the composed rule
 * (`!hydrated`). `hydrated` only turns true when a stream delivers a page, and
 * that transition is already pinned where it happens, on the same hook, in
 * `session-load-recovery.test.mjs` ("an empty applied page IS a claim the app
 * may make", `hydrated === true`). Re-mounting a transport fixture here would
 * be a second copy of that harness asserting the same transition, and the
 * settled frame is captured instead: docs/evidence/draft-splash/.
 */

const SESSION = "7c9e6679-7425";
/** A `sessions.draft` minted id: the same 12-hex shape a session id has. */
const DRAFT_ID = "c9fc2c68b834";

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { renderToStaticMarkup } from "react-dom/server";
			import { useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
			/*
			 * Renders the hook ONCE and hands back the handle it returned. The
			 * probe renders nothing on purpose: the handle is the whole subject.
			 */
			export const handleFor = (sessionId, enabled, isSession) => {
				let handle = null;
				const Probe = () => {
					handle = useCanonicalSessionStream(sessionId, enabled, isSession);
					return null;
				};
				renderToStaticMarkup(createElement(Probe));
				return handle;
			};
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// React stays external so the bundle shares ONE copy with this file's own
	// imports (the composer-readings.test.mjs argument: two copies give the
	// component a different React than the renderer uses, and every render
	// throws on an invalid hook call).
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

// Written to a real file rather than imported as a data: URL: React DOM's
// server build resolves its own CJS entry at import time, which a data: URL
// has no base path for.
const bundlePath = new URL("./_draft-splash.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { handleFor } = await import(bundlePath.href);
await unlink(bundlePath);

/**
 * The composer's own property, stated once so the assertions read as claims
 * about the band rather than about a field.
 */
const waits = (handle) => handle.awaitingHydration;

test("a session-less draft owes no page, so the band may assert the greeting", () => {
	// The New chat pane, exactly as `chat-page.tsx` builds it: `sessionId` is
	// undefined while a draft is staged, so `enabled` is false and the stream
	// deliberately opens nothing.
	const draft = handleFor(undefined, false);

	assert.equal(
		draft.hydrated,
		false,
		"a draft has no stream, so no page is ever applied - this is the fact that used to be read as 'still loading'",
	);
	assert.equal(
		waits(draft),
		false,
		"a pane with no session has no page coming; waiting on one is the stuck skeleton the operator reported",
	);
	assert.equal(
		draft.subscriptionId,
		null,
		"the draft's stream stays off - the fix is about what the composer claims, never about opening a transport before a session exists",
	);
});

test("a real session whose page has not landed still waits", () => {
	// A cold conversation: the stream is opening and no page has arrived yet.
	// `hydrated` is false here too, and the difference between this and the
	// draft is the whole point of the composed rule.
	const cold = handleFor(SESSION, true);

	assert.equal(cold.hydrated, false);
	assert.equal(
		waits(cold),
		true,
		"an unread conversation must keep the skeleton rather than paint the greeting over rows that may exist (design D7)",
	);
});

test("a session with its stream deliberately off does not wait forever", () => {
	// No product call site does this today, and that is why the term is in the
	// rule: a caller that holds the stream off on purpose would otherwise strand
	// the composer in a wait that cannot end, because `hydrated` cannot turn
	// true without a subscription. The trade runs the other way too - such a
	// caller is asserting there is nothing to wait FOR, so it must not read the
	// band's empty-conversation state out of this field (the field's docstring
	// says so; code review round 1, M1).
	const held = handleFor(SESSION, false);

	assert.equal(
		waits(held),
		false,
		"a stream that is not running owes no page, so the wait is claimed only when there is something to wait FOR",
	);
});

test("the composer is given the composed fact, not the raw one", () => {
	/*
	 * The wiring half: the prop's own expression, EVALUATED against handle-shaped
	 * probes rather than compared to source text. The claim is which fact reaches
	 * `isHydrating`, and a `Boolean(...)` wrap, parentheses, optional chaining or
	 * a reordered ternary all make that same claim - requiring one exact string
	 * made a semantics-preserving reformat red (code review round 1, N4).
	 *
	 * The first probe is the one that tells the two rules apart: a draft has
	 * nothing applied AND nothing owed, and that is the state `!hydrated` got
	 * wrong. A probe where `hydrated` and `awaitingHydration` agree cannot fail
	 * the old expression, so the probes are chosen to disagree in that direction.
	 */
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const prop = source.match(/isHydrating=\{([\s\S]*?)\}/);
	assert.ok(
		prop,
		"chat-content.tsx no longer passes `isHydrating` to the composer at all - this guard is aimed at that expression",
	);
	const expression = prop[1];

	const probes = [
		// A New chat staged as a draft: no page applied, and none owed.
		{ view: { hydrated: false, awaitingHydration: false } },
		// A cold session whose page is still in flight (design D7): still waits.
		{ view: { hydrated: false, awaitingHydration: true } },
		// A settled conversation: nothing owed.
		{ view: { hydrated: true, awaitingHydration: false } },
		// No handle at all.
		null,
	];
	const expected = probes.map(
		(probe) => probe?.view.awaitingHydration ?? false,
	);

	let actual;
	try {
		actual = probes.map((probe) =>
			runInNewContext(`(${expression})`, { canonical: probe }),
		);
	} catch (error) {
		assert.fail(
			`the composer's \`isHydrating\` expression could not be evaluated with only a \`canonical\` handle in scope (${error.message}) - this guard reads that expression off the source, so it has to be re-aimed at whatever now carries the fact`,
		);
	}

	assert.deepEqual(
		actual,
		expected,
		"the composer's loading state is the session handle's own claim that a page is owed; feeding it anything else is how a New chat came to wait on a page that does not exist",
	);
	assert.doesNotMatch(
		expression,
		/\.hydrated\b/,
		"`hydrated` answers 'has an authoritative page been applied for this session', which is false forever on a pane that has no session - the composer must not read it directly (use the handle's composed field). Asserted on the prop's own expression, not file-wide: a later legitimate reader of that field elsewhere in this file is not this defect (code review round 1, N4).",
	);
});

/*
 * THE PANE'S HALF OF THE SAME SCREEN.
 *
 * The composer band and the transcript pane sit above and below one another, and
 * after this branch's band fix a New chat showed BOTH claims at once: the
 * restored greeting and its chips from the band, and `Loading conversation…` with
 * its shimmer rows from the pane. The pane's rule asked `hydrated`, which a pane
 * with no session answers "no" to forever, so it held for as long as a New chat
 * was open - the same defect the band had, in the other half of the column.
 *
 * Same two instruments, aimed at the pane: the shipped `handleFor` above for the
 * composition, and the SHIPPED rule functions for what the pane then claims. The
 * rule's own matrix (every combination of status, failure, owed and records) is
 * `session-switch.test.mjs`; what is asserted here is the pair of facts that
 * matrix cannot see - that the composed value for a session-less draft is
 * `false`, and that `chat-content.tsx` hands the pane that value rather than the
 * raw field.
 */
const paneBundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/canonical/transcript-pane";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { transcriptPaneCollapses, transcriptPaneHoldsPlaceholder } =
	await import(
		`data:text/javascript;base64,${Buffer.from(paneBundle.outputFiles[0].text).toString("base64")}`
	);

test("a New chat's draft leaves the pane with nothing to claim", () => {
	// The acceptance bar, on the SHIPPED handle feeding the SHIPPED rule: a
	// session-less draft owes no page, so nothing above the composer may claim to
	// be loading - no placeholder, and the pane yields the column to the band.
	const draft = handleFor(undefined, false);
	const view = {
		status: "connecting",
		failure: null,
		awaitingHydration: waits(draft),
		recordCount: 0,
	};

	assert.equal(
		view.awaitingHydration,
		false,
		"a draft has no stream, so no page is ever owed for it",
	);
	assert.equal(
		transcriptPaneHoldsPlaceholder(view),
		false,
		"the pane held `Loading conversation…` over the splash the band had restored - the operator's report in its second surface",
	);
	assert.equal(
		transcriptPaneCollapses(view),
		true,
		"the pane kept the column's free height, so the splash could not have it",
	);
});

test("a draft that HOLDS a stream owes no page either: the subscription is a bridge, not a conversation", () => {
	/*
	 * The draft pre-engage gives the pane a stream before any session exists
	 * (`sessions.draft`'s minted id, subscribed to keep the warm alive), so the
	 * pane the first test above describes now has `enabled: true` with an id -
	 * the state that falsifies the sentence "a draft has neither". Unfixed, the
	 * pane held `Loading conversation…` over its empty state for the draft's
	 * first ~200 ms (UX round 1, U1). The third input is the caller's answer
	 * that this id is a DRAFT's; the SAME id read as a session's keeps waiting,
	 * which is what makes the term the discriminator rather than the id's shape.
	 */
	const bridged = handleFor(DRAFT_ID, true, false);
	assert.equal(
		waits(bridged),
		false,
		"a bridge subscription is not a page anyone is waiting for; the empty state stays the pane's claim",
	);
	assert.equal(
		waits(handleFor(DRAFT_ID, true)),
		true,
		"and the term is what discriminates: the same id as a session's is a page still owed",
	);
	// The pane's rule, on the bridged draft's own composed fact: nothing to hold.
	const view = {
		status: "connecting",
		failure: null,
		awaitingHydration: waits(bridged),
		recordCount: 0,
	};
	assert.equal(
		transcriptPaneHoldsPlaceholder(view),
		false,
		"so the skeleton never flashes between the first keystroke and the draft's first frame",
	);
	assert.equal(
		transcriptPaneCollapses(view),
		true,
		"and the splash keeps the column while the user types",
	);
});

test("a cold session whose page is in flight still holds the pane, and stops holding when its own rows land", () => {
	// The other half of the same rule, unchanged by this repair (design D7), read
	// off the SHIPPED handle so the two claims are one line apart: the segment a
	// real cold session is entitled to, and the row that ends it. `stale: false`
	// is the row that ends it, and so does `stale: true` since the cached-paint
	// hold was retired (see `session-switch.test.mjs`'s cached table): any record
	// ends the hold, and the caption says which rows are the window's memory.
	const cold = handleFor(SESSION, true);
	const owed = waits(cold);
	const paneView = (recordCount) => ({
		status: "live",
		failure: null,
		awaitingHydration: owed,
		recordCount,
		stale: false,
	});

	assert.equal(owed, true, "a cold session's page has not landed yet");
	assert.equal(
		transcriptPaneHoldsPlaceholder(paneView(0)),
		true,
		"an unread conversation with nothing to paint must keep its loading claim, or the screen says nothing at all while the read is in flight",
	);
	assert.equal(
		transcriptPaneHoldsPlaceholder(paneView(2)),
		false,
		"rows are the conversation's own content; the hold must end on them",
	);
	assert.equal(
		transcriptPaneCollapses(paneView(2)),
		false,
		"a pane with rows never collapses out of the layout",
	);
});

test("a sessionless send in flight holds the pane, and the band reads the same fact", () => {
	/*
	 * THE PRE-SESSION WAIT, WHICH IS THE STATE THIS CHANGE ADDS: a send is
	 * painted under the draft's own key while `sessions.create` is still in
	 * flight, so the pane has something to show before its conversation exists.
	 *
	 * Two readers, one fact. The pane's term is `admittedSend` - fed from the
	 * same latch the band reads as `canonical.starting` (`chat-page.tsx` derives
	 * both from the pending-send registry) - and the claim is that both say
	 * "not empty" for it: the pane keeps the scroller so the wait line has
	 * height to paint in, and the band yields the splash, because a conversation
	 * with a message on its way is not one to greet. The state they must NOT be
	 * in is the pre-change pair: band centred AND pane collapsed, with the
	 * message in neither surface.
	 */
	const draft = handleFor(undefined, false);
	const view = {
		status: "connecting",
		failure: null,
		awaitingHydration: waits(draft),
		recordCount: 0,
		admittedSend: true,
	};
	assert.equal(
		transcriptPaneHoldsPlaceholder(view),
		false,
		"the claim is the wait line, not a page nobody is owed",
	);
	assert.equal(
		transcriptPaneCollapses(view),
		false,
		"the pane must grow for the rung: collapsed, the wait line is in the DOM with no height (the measured dead air)",
	);

	// The band's own half of the agreement, on its shipped expression. No
	// braces nest inside it, so the first `}` closes the prop.
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const prop = source.match(/messages=\{([\s\S]*?)\}/);
	assert.ok(
		prop,
		"chat-content.tsx no longer passes `messages` to the band - this guard is aimed at that expression",
	);
	const expression = prop[1];
	const probes = [
		// A sessionless send in flight: the widened fact, in the state the old
		// band read as empty because no record had landed yet.
		{
			canonical: { starting: true, view: { transcript: { records: [] } } },
			aidaWakeActive: false,
		},
		// The same draft before the press: still empty, the band may greet.
		{
			canonical: { starting: false, view: { transcript: { records: [] } } },
			aidaWakeActive: false,
		},
		// An empty Aida wake conversation: the splash yields while Aida wakes.
		{
			canonical: { starting: false, view: { transcript: { records: [] } } },
			aidaWakeActive: true,
		},
	];
	const scope = {
		canonicalSpeaking: () => false,
		gone: false,
		CANONICAL_NONEMPTY: "content",
		EMPTY_MESSAGES: "empty",
		messages: [],
	};
	let actual;
	try {
		actual = probes.map((probe) =>
			runInNewContext(`(${expression})`, { ...scope, ...probe }),
		);
	} catch (error) {
		assert.fail(
			`the band's \`messages\` expression could not be evaluated with a handle and its helpers in scope (${error.message}) - re-aim this guard at whatever now carries the fact`,
		);
	}
	assert.deepEqual(
		actual,
		["content", "empty", "content"],
		"the band counts an admitted send or active Aida wake as content: the splash yields for both, and an otherwise empty draft still greets",
	);
});

test("the pane is given the composed fact, not the raw one", () => {
	// `chat-content.tsx`'s own prop expression, EVALUATED against handle-shaped
	// probes rather than compared to source text, for the reason the composer's
	// guard above records. A draft's `hydrated` and `awaitingHydration` disagree,
	// which is what makes the first probe able to fail the old expression.
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const prop = source.match(/awaitingHydration=\{([\s\S]*?)\}/);
	assert.ok(
		prop,
		"chat-content.tsx no longer passes `awaitingHydration` to the transcript pane at all - this guard is aimed at that expression",
	);
	const expression = prop[1];

	const probes = [
		// A New chat staged as a draft: no page applied, and none owed.
		{ view: { hydrated: false, awaitingHydration: false } },
		// A cold session whose page is still in flight (design D7): still waits.
		{ view: { hydrated: false, awaitingHydration: true } },
		// A settled conversation: nothing owed.
		{ view: { hydrated: true, awaitingHydration: false } },
	];
	/*
	 * No null probe here, unlike the composer's: that prop is written as a ternary
	 * because the band renders on the canonical path AND the legacy one, while this
	 * pane is rendered only inside the `canonical ?` branch of the same JSX. A null
	 * probe would assert a state the call site cannot reach, and would invite a
	 * defensive `canonical?.` that hides a real regression.
	 */
	const expected = probes.map(
		(probe) => probe?.view?.awaitingHydration ?? false,
	);

	let actual;
	try {
		actual = probes.map((probe) =>
			runInNewContext(`(${expression})`, { canonical: probe }),
		);
	} catch (error) {
		assert.fail(
			`the pane's \`awaitingHydration\` expression could not be evaluated with only a \`canonical\` handle in scope (${error.message}) - this guard reads that expression off the source, so it has to be re-aimed at whatever now carries the fact`,
		);
	}

	assert.deepEqual(
		actual,
		expected,
		"the pane's hold is the session handle's own claim that a page is owed, the same value the band below it reads; feeding it the raw `hydrated` field is how a New chat came to hold a loader over its own splash",
	);
	assert.doesNotMatch(
		expression,
		/\.hydrated\b/,
		"`hydrated` answers 'has an authoritative page been applied for this session', which is false forever on a pane that has no session - the pane must not read it directly (use the handle's composed field). Asserted on the prop's own expression, not file-wide.",
	);
});

test("a HELD cross-session filter claims loading rather than nothing (design round 1, D1)", () => {
	/*
	 * The measured defect: with the hide setting ON, a seeded window and a stalled
	 * settings answer, the page applied at ~t0+240 ms while the rows it governs
	 * were withheld - so the pane had records, painted none of them, and made NO
	 * claim at all until the answer landed at ~t0+947 ms. On the frame it read as
	 * an EMPTY CONVERSATION rather than a loading one (0 rows, no loading line,
	 * the rail painted over the blank).
	 *
	 * Held rows are the placeholder's own case, and the sixth input says so
	 * explicitly: the pane HAS the records and is deliberately not painting them.
	 * The alternating arms below are the same view with the hold lifted and with
	 * the two facts that outrank every claim in this module.
	 */
	const held = {
		status: "live",
		failure: null,
		awaitingHydration: false,
		recordCount: 2,
		filterHeld: true,
	};
	assert.equal(
		transcriptPaneHoldsPlaceholder(held),
		true,
		"a pane withholding rows it holds must claim the load, not nothing",
	);
	assert.equal(
		transcriptPaneCollapses(held),
		false,
		"and it keeps the column, because the placeholder it paints needs the height",
	);

	const settled = { ...held, filterHeld: false };
	assert.equal(
		transcriptPaneHoldsPlaceholder(settled),
		false,
		"the same pane with the filter settled claims nothing and paints its rows",
	);
	assert.equal(
		transcriptPaneCollapses(settled),
		false,
		"and it does not collapse either: it has rows of its own",
	);

	assert.equal(
		transcriptPaneHoldsPlaceholder({ ...held, admittedSend: true }),
		false,
		"a send this pane admitted outranks the hold, as it outranks the placeholder",
	);
	assert.equal(
		transcriptPaneHoldsPlaceholder({
			...settled,
			recordCount: 0,
			awaitingHydration: true,
		}),
		true,
		"and the pre-existing term is untouched: a page still owed with nothing to scroll still holds",
	);

	/*
	 * AND THE HOLD NEEDS SOMETHING TO WITHHOLD (agent review round 2, R7): an empty
	 * pane with no page owed used to collapse from its first paint, and a term that
	 * held the placeholder for `filterHeld` alone would have it paint "Loading
	 * conversation…" and then collapse when the hold released - a state change the
	 * reader had no reason to see. Nothing withheld, no claim.
	 */
	const empty = { ...held, recordCount: 0, awaitingHydration: false };
	assert.equal(
		transcriptPaneHoldsPlaceholder(empty),
		false,
		"a held filter over an empty conversation, with no page owed, claims nothing",
	);
	assert.equal(
		transcriptPaneCollapses(empty),
		true,
		"and the pane yields the column, exactly as it did before the hold existed",
	);
});
