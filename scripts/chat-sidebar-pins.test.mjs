/**
 * The `Pinned chats` section, executable: the partition, the capability gate, and
 * the pin press's failure path.
 *
 *     node --test scripts/chat-sidebar-pins.test.mjs
 *
 * The operator's ask was "hovering a conversation row reveals a pin icon; clicking
 * pins the conversation; pinned conversations appear in a Pinned chats section
 * above Active Chats; and the state must be the BACKEND's pinned state so pinning
 * in the TUI pins in the app and vice versa."
 *
 * WHAT THIS FILE CAN AND CANNOT PROVE, because the split is the whole reason for
 * its shape. The sidebar cannot be rendered in isolation - it reads the router,
 * the canonical-sessions store and the desktop capability hooks - and this
 * repository's desktop suite has no DOM harness, so:
 *
 *   - the PARTITION is exercised for real, by bundling `chat-sections.ts` and
 *     calling it (it is a pure module precisely so this is possible);
 *   - the CAPABILITY GATE is read off the shipped source, in the idiom
 *     `chat-sidebar-selection.test.mjs` established, because "no slot and no
 *     reveal at all" is a fact about the JSX that mounts the control;
 *   - the PRESS is driven against the real store, with only the transport faked,
 *     because the optimistic write, the reconcile and the revert are the store's
 *     own code.
 *
 * What is NOT here, and is deliberately elsewhere: that the section renders, that
 * the reveal happens under a real pointer, and that a pin made in the terminal
 * shows up here. Those are claims about pixels and about two processes sharing one
 * file, and they are answered by the frames and the round trip recorded in the PR
 * (a green assertion about a class string is not evidence that anything moved).
 *
 * NO COMMENT SCANNER HERE, unlike its neighbour, and the reason is that this file
 * never reads a class literal out of a slice that a comment could sit inside: the
 * anchors below are code-only strings (`data-session-pin`, `{pinsEnabled && (`),
 * and a future comment that lands between an anchor and what it reads makes the
 * assertion FAIL loudly rather than pass on a note.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { IntlMessageFormat } from "intl-messageformat";

const ROOT = process.cwd();
const SIDEBAR = "src/renderer/src/features/chat/components/chat-sidebar.tsx";
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");
/**
 * Comments stripped, so a rule can never be satisfied by prose about the rule.
 *
 * The distinction became load-bearing with the row's acts: the class names the reveal
 * used to be written with (`pointer-events-none`, `opacity-0`) are named in the comment
 * that records why they came off, so a test reading the raw file would find them and
 * believe them.
 */
const code = (relative) =>
	read(relative)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");

/*
 * `packages: "external"` keeps bare specifiers bare, so the bundle is written to
 * a real file rather than handed to `import()` as a `data:` URL: nothing resolves
 * a bare specifier from a data URL. From `node_modules/.cache/` it resolves what
 * this process resolves - the same `chat-sections.ts` the renderer ships.
 */
const bundleInto = async (name, contents, extra = {}) => {
	const bundle = await build({
		stdin: { contents, resolveDir: ROOT },
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "external",
		write: false,
		...extra,
	});
	mkdirSync(join(ROOT, "node_modules/.cache/chat-sidebar-pins"), {
		recursive: true,
	});
	const file = join(
		ROOT,
		"node_modules/.cache/chat-sidebar-pins",
		`${name}.mjs`,
	);
	writeFileSync(file, bundle.outputFiles[0].text);
	return {
		module: await import(pathToFileURL(file).href),
		text: bundle.outputFiles[0].text,
	};
};

const { module: sections } = await bundleInto(
	"sections",
	'export { pinnedRows, unpinnedRows } from "./src/renderer/src/features/chat/chat-sections";',
);
const { pinnedRows, unpinnedRows } = sections;

/** A catalogue row, in the field names the sidebar reads. */
const row = (session_id, over = {}) => ({
	session_id,
	title: `Chat ${session_id}`,
	binding: { agent: null, team: null },
	...over,
});

const ids = (rows) => rows.map((item) => item.session_id);

test("split mode partitions the list: pinned rows move, nothing is copied", () => {
	const rows = [
		row("aaaaaaaaaaaa", { active: true, pinned: true }),
		row("bbbbbbbbbbbb", { active: true }),
		row("cccccccccccc"),
	];
	const pinned = pinnedRows(rows, true);
	const rest = unpinnedRows(rows, true);
	assert.deepEqual(ids(pinned), ["aaaaaaaaaaaa"]);
	assert.deepEqual(ids(rest), ["bbbbbbbbbbbb", "cccccccccccc"]);
	/*
	 * The claim is a PARTITION: every row is in exactly one half. A lift-and-copy
	 * would pass both assertions above and paint one conversation twice in one
	 * scroll region, which is why the set equality is asserted rather than left to
	 * the two lists agreeing today.
	 */
	assert.equal(pinned.length + rest.length, rows.length);
	assert.deepEqual(new Set([...ids(pinned), ...ids(rest)]), new Set(ids(rows)));
});

test("flat mode draws the same partition, not a second copy", () => {
	const rows = [row("aaaaaaaaaaaa", { pinned: true }), row("bbbbbbbbbbbb")];
	assert.deepEqual(ids(unpinnedRows(rows, true)), ["bbbbbbbbbbbb"]);
});

test("zero pins means no section at all", () => {
	// Not "an empty section with a heading" and not "an empty slot": the section is
	// mounted on `pinned.length > 0`, and this is the input that decides it.
	assert.deepEqual(
		pinnedRows([row("aaaaaaaaaaaa"), row("bbbbbbbbbbbb")], true),
		[],
	);
});

test("a filter that excludes a pinned row leaves it out of both halves", () => {
	/*
	 * The component applies the search BEFORE the partition, so the pinned half is
	 * `matching ∩ pinned`. A pinned row the filter excluded must not be kept
	 * "because it is pinned" - it is simply absent from the list it was filtered
	 * out of.
	 */
	const filtered = [row("bbbbbbbbbbbb")];
	assert.deepEqual(pinnedRows(filtered, true), []);
	assert.deepEqual(ids(unpinnedRows(filtered, true)), ["bbbbbbbbbbbb"]);
});

test("a pinned row stays in its agent's group, because groups are the other axis", () => {
	/*
	 * Sections and agent groups are two axes, and this panel already draws one
	 * conversation in two places on two axes. So the claim is not "a pinned row is
	 * in the Pinned section" (the tests above hold that) but "the group view was
	 * never partitioned", and it is asserted as the DECISION rather than as a
	 * count: the entity helper reads `matching`, while only the two section lists
	 * read the partitioned halves.
	 */
	const owned = row("aaaaaaaaaaaa", {
		pinned: true,
		binding: { agent: "coder", team: null },
	});
	const catalogue = [owned, row("bbbbbbbbbbbb")];
	const pinned = pinnedRows(catalogue, true);
	const rest = unpinnedRows(catalogue, true);
	// The child is in the pinned half and out of the section half, and the group's
	// own view is `matching` - which the partition never writes to, so its badge
	// (`children().length`) cannot move either.
	assert.deepEqual(ids(pinned), ["aaaaaaaaaaaa"]);
	assert.deepEqual(ids(rest), ["bbbbbbbbbbbb"]);
	assert.equal(catalogue.length, 2, "the partition copies nothing");
	const children = catalogue.filter(
		(item) => !item.binding.team && item.binding.agent === "coder",
	);
	assert.deepEqual(
		ids(children),
		["aaaaaaaaaaaa"],
		"the group view is `matching`, so a pinned child is still drawn under its agent",
	);

	const source = read(SIDEBAR);
	const childrenAt = source.indexOf("const children = (");
	assert.ok(childrenAt > 0, "the entity helper is where this file says it is");
	const childrenBody = source.slice(
		childrenAt,
		source.indexOf("\n\tconst pinned = ", childrenAt),
	);
	assert.ok(
		childrenBody.includes("matching.filter"),
		"the entity helper filters the UNPARTITIONED list",
	);
	assert.ok(
		!childrenBody.includes("rest.filter"),
		"...and not the section half, which would lift a pinned chat out of its group",
	);
	// Accepts `useMemo(() => pinnedRows(...))` and `useMemo(() => unpinnedRows(...))`.
	assert.match(
		source,
		/const pinned = useMemo\(\s*\(\) => pinnedRows\(matching, pinsEnabled\),\s*\[matching, pinsEnabled\],?\s*\);/,
		"the Pinned section draws `matching ∩ pinned`",
	);
	assert.match(
		source,
		/const rest = useMemo\(\s*\(\) => unpinnedRows\(matching, pinsEnabled\),\s*\[matching, pinsEnabled\],?\s*\);/,
		"and every section below it draws the complement",
	);
});

test("the partition is a filter: the catalogue's own order, untouched", () => {
	/*
	 * The wire carries no rank or timestamp beside `pinned`, and the partition must
	 * not invent one: the TUI's `★ Pinned` section is drawn in the catalogue's
	 * order too, so a re-sort HERE would present one list in two orders across two
	 * surfaces. Deliberately un-sorted input - newest pin first would put `dddd`
	 * ahead of `aaaaaaaaaaaa`.
	 *
	 * WHAT CHANGED WITH ISSUE #693, and what did not. The SECTION can now be arranged
	 * by hand - that is the whole of the change - and the arrangement is applied
	 * DOWNSTREAM of this function, over its output, by
	 * `orderPinnedRows(pinned, view.pins)` (`chat-pin-order.ts` carries the rules and
	 * `scripts/sidebar-pin-order.test.mjs` drives them). So the two claims here are
	 * both still live and they are the boundary the change had to keep: this
	 * partition re-sorts nothing, and the permutation is the VIEW's - a desktop-local
	 * preference the terminal never sees - rather than a rank invented for the wire.
	 */
	const rows = [
		row("aaaaaaaaaaaa", { pinned: true }),
		row("bbbbbbbbbbbb"),
		row("cccccccccccc", { pinned: true }),
		row("dddddddddddd", { pinned: true }),
	];
	assert.deepEqual(ids(pinnedRows(rows, true)), [
		"aaaaaaaaaaaa",
		"cccccccccccc",
		"dddddddddddd",
	]);
	assert.deepEqual(ids(unpinnedRows(rows, true)), ["bbbbbbbbbbbb"]);
	/*
	 * And the boundary, read off the shipped source rather than described: the
	 * partition the section draws FROM is this module's own call, and the list it
	 * RENDERS is that call's output permuted - two calls, so an order can never be
	 * smuggled back into the partition (and the entity lists, which read the
	 * unpartitioned list, cannot inherit one either).
	 */
	const source = read(SIDEBAR);
	assert.match(
		source,
		/const pinned = useMemo\(\s*\(\) => pinnedRows\(matching, pinsEnabled\),\s*\[matching, pinsEnabled\],?\s*\);/,
		"the section's partition is still the catalogue's own order passed through",
	);
	assert.match(
		source,
		/const orderedPinned = useMemo\(\s*\(\) => orderPinnedRows\(pinned, view\.pins\),\s*\[pinned, view\.pins\],?\s*\);/,
		"and the reader's arrangement is a second call over its output",
	);
});

test("with the capability absent the partition does not run, so no row is lost", () => {
	/*
	 * The fail-closed half, and the one that is not cosmetic. A capability that
	 * withdrew between an optimistic press and the next list read would leave
	 * `pinned: true` on a row; if `unpinnedRows` partitioned it out while the pin
	 * slot was gone too, the row would be drawn NOWHERE and there would be no
	 * control left to explain why.
	 */
	const rows = [row("aaaaaaaaaaaa", { pinned: true }), row("bbbbbbbbbbbb")];
	assert.deepEqual(pinnedRows(rows, false), []);
	const rest = unpinnedRows(rows, false);
	assert.equal(rest, rows, "the withdrawn path must be a pass-through");
	assert.deepEqual(ids(rest), ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
});

test("the pin slot is mounted inside the capability gate, and nowhere else", () => {
	const source = read(SIDEBAR);
	/*
	 * Exactly one slot in the panel: a second one would be a second place the
	 * affordance could mount outside the gate, which is the failure this asserts
	 * against.
	 */
	/*
	 * `data-session-pin` FOLLOWED BY A NEWLINE, which is the JSX attribute and not
	 * every mention of its name: the panel also SELECTS the attribute - the
	 * move-anchoring effect puts focus back on the row's own control after a pin moves
	 * it - and a bare-string search found that selector first, which is how this file
	 * came to read the conversation button's classes as the slot's.
	 */
	assert.equal(
		source.split("data-session-pin\n").length - 1,
		1,
		"the sidebar declares one session pin control",
	);
	/*
	 * THE GATE IS A BRANCH AROUND THE WHOLE ROW, not a guard around the control, and the
	 * branch renders MAIN'S BOX (design round 8, D1). With no `session_pins` the row is
	 * main's wrapper around the conversation button and nothing else: no slot, no `group`
	 * (an absent control is the only thing that reads one) and no `data-session-row` (this
	 * branch's hook for a state only a pin can produce). It used to return a bare button,
	 * which stopped being main's row when main's `ce5fd9578` gave the row its box - and a
	 * button alone has no flex parent to grow in, so the withdrawn button shrink-to-fit
	 * its words (138.3 / 210.7 / 179.0 / 165.6px against main's 264px, measured on the two
	 * trees). The assertions are positional, and the one that matters is the identity: the
	 * box the withdrawn branch renders is the SAME literal the enabled branch does.
	 */
	/*
	 * TWO CAPABILITIES NOW SHARE THIS ROW, so the fail-closed branch is entered when
	 * NEITHER is advertised rather than when the pins are absent alone (the archive
	 * work, which added the second per-row control). With the pins present and only
	 * the archive withdrawn, the row is this branch's own box, class list included -
	 * which is what keeps the archive branch's withdrawn pair byte-identical to this
	 * one's panel.
	 */
	const withdrawnAt = source.indexOf("if (!menuEnabled) {");
	assert.ok(
		withdrawnAt > 0,
		"the session row has a fail-closed branch on the pair of per-row capabilities",
	);
	// The branch's own closing brace at this indent, rather than the next `;`: the return
	// carries `{row.session_id}` and `{rowButton}` in braces of their own.
	const branchEnd = source.indexOf("\n\t\t}\n", withdrawnAt);
	assert.ok(branchEnd > withdrawnAt, "the fail-closed branch is a block");
	const withdrawnBranch = source.slice(withdrawnAt, branchEnd);
	assert.ok(
		withdrawnBranch.includes("rowBoxStyle"),
		"the withdrawn branch renders the row's box rather than the bare button: a button with no flex parent shrink-to-fits its words, which is D1",
	);
	assert.ok(
		withdrawnBranch.includes("{rowButton}"),
		"the withdrawn branch returns the conversation button itself",
	);
	assert.ok(
		!withdrawnBranch.includes("data-session-pin"),
		"the withdrawn branch mounts no pin at all",
	);
	assert.ok(
		!withdrawnBranch.includes("group") &&
			!withdrawnBranch.includes("data-session-row"),
		"the withdrawn branch adds no hover group and no pin-state hook: with no control mounted, both would be hooks nothing reads",
	);
	const slotAt = source.indexOf("data-session-pin\n");
	/*
	 * The control moved into the shared `controls` constant when the archive
	 * work added the second per-row control, so the box the enabled branch renders
	 * and the slot are no longer contiguous: the assertions below are about ORDER
	 * (the box, then the slot, then the wrapper that carries it), not adjacency.
	 */
	assert.ok(
		source.slice(branchEnd).includes("rowBoxStyle"),
		"the enabled branch renders the SAME named box: the two paths share one literal so the withdrawn one cannot drift off main's row again",
	);
	assert.ok(
		slotAt > branchEnd,
		"the pin is mounted only in the branch the capability gate opens",
	);
	// The JSX attribute, not the name: the move-anchoring effect SELECTS
	// `[data-session-row="…"]` too, and that mention sits above the gate.
	const wrapperAt = source.indexOf("data-session-row={row.session_id}");
	assert.ok(
		wrapperAt > branchEnd,
		"the hover wrapper belongs to the enabled branch",
	);
	/*
	 * AND THE SLOT IS RENDERED INSIDE IT. The control is no longer written inline in
	 * the wrapper's children: with two per-row controls the archive work extracted the
	 * pair into one `controls` constant the wrapper renders, so the placement to assert
	 * is that the wrapper renders that constant and the constant holds the slot.
	 */
	const controlsAt = source.indexOf("const controls = (");
	assert.ok(
		controlsAt > 0 && controlsAt < slotAt,
		"the slot is declared inside the shared `controls` constant",
	);
	assert.ok(
		source
			.slice(wrapperAt, source.indexOf("</div>", wrapperAt))
			.includes("{controls}"),
		"the enabled branch's wrapper renders the shared controls, so the slot is inside it",
	);
	/*
	 * The wrapper carries the row's current-row ground as well as the hover group -
	 * the pin slot is a SIBLING of the conversation button, so a ground painted only
	 * inside the button stops at the slot's edge and leaves the pin outside the row
	 * it says is current (review round 1, M1). The same string on the wrapper is what
	 * makes that assertion reachable from here, and `chat-sidebar-selection.test.mjs`
	 * resolves the expression itself.
	 */
	// `{rowButton}` AFTER the wrapper: the withdrawn branch above renders the same
	// expression, so a search from the top of the file finds that one and slices nothing.
	const wrapperClasses = source.slice(
		wrapperAt,
		source.indexOf("{rowButton}", wrapperAt),
	);
	/*
	 * The predicate's NAME is the one main's row declares (`current`, read once and
	 * shared by the wrapper and the button). The fold re-pointed this branch's pin
	 * onto main's row body, so the wrapper here wears main's spelling rather than the
	 * `isCurrent` this branch's own row used; the assertion is about the ground
	 * reaching the slot, and it has to name whatever the shipped row calls it.
	 */
	assert.match(
		wrapperClasses,
		/current && rowCurrent/,
		"the row's box wears the current-row ground, so it spans the pin slot",
	);
	/*
	 * AND THE CONTROL IS WITHHELD WHERE IT COULD NOT ACT, which is a different fact
	 * from the capability: `pinned` is always present on a catalogue row from a
	 * pins-capable backend, but a row synthesized from a search hit whose backend does
	 * not describe the pin state has no `pinned` at all - and that row is rebuilt from
	 * the wire hit on every render, so a press there would be a no-op the user reads as
	 * a failure. The gate is asserted on the shipped expression, in this file's idiom.
	 */
	assert.match(
		source.slice(slotAt - 300, slotAt),
		/\{row\.pinned !== undefined && \(/,
		"the pin control is mounted only on a row whose pin state is known",
	);
	/*
	 * ...and the section that draws the pinned rows is behind the same value: a
	 * backend without the pin store must not render a heading over rows it cannot
	 * be asked about.
	 */
	/*
	 * THE VIEW'S OWN SWITCH JOINS THE GATE (the sidebar view popover, 2026-09-25):
	 * the section is drawn when the reader has not hidden it AND there is
	 * something to draw. It is an `&&` chain rather than a nested branch so the
	 * capability gate is still the branch AROUND THE WHOLE SECTION - which is what
	 * this assertion exists for, and a `pinnedShown` that swallowed it would leave
	 * a heading over rows a backend cannot be asked about.
	 */
	assert.match(
		source,
		/*
		 * `\b<section` rather than `<section>` (issue #697): the section now carries its
		 * own anchors - the drag indicator's containing block and the
		 * `data-chat-section="pinned"` marker the evidence rigs scope by - so the open tag
		 * has attributes between its name and its bracket. What this assertion is about is
		 * unchanged and is still the whole of it: the gate is the branch AROUND the
		 * element, and a `pinnedShown` that swallowed it would leave the heading standing.
		 */
		/pinnedShown &&[\s\S]{0,80}pinned\.length > 0 && \(\s*<section\b/,
		"the pinned section is no longer gated by the pin capability",
	);
});

test("a repeat press is dropped only when it lands on a DIFFERENT conversation", () => {
	const source = read(SIDEBAR);
	/*
	 * WHAT THIS ENCODES, and why it replaced the disarm. QA round 1 (U3) found that a pin
	 * press re-orders the panel under a stationary pointer, so a repeat press lands on a row
	 * the reader never pointed at. The first instrument was a disarm: after any press the
	 * reveal went inert until the pointer moved again - and QA round 2 (Qr2-1) found what
	 * that cost, because a reader who pins a row and presses its glyph again to unpin it is
	 * pressing the SAME control, at coordinates that had not changed, and the disarm dropped
	 * the gesture the panel invites.
	 *
	 * The guard is therefore about identity: a pointer press repeating the last one inside
	 * the wobble slop is dropped when the control under it belongs to a DIFFERENT session,
	 * and honoured when it is the same one. Both halves are asserted here, plus the two facts
	 * that make it safe: the decision is taken before anything is written, and the keyboard
	 * (which carries no pointer position) is never dropped.
	 */
	assert.match(
		source,
		/const dropRepeatPress = \(/,
		"the repeat-press decision must be one named function",
	);
	assert.match(
		source,
		/last\.sessionId !== sessionId/,
		"only a DIFFERENT conversation's control may be dropped",
	);
	assert.match(
		source,
		/Math\.hypot\(pointer\.x - last\.x, pointer\.y - last\.y\) <= PIN_PRESS_SLOP_PX/,
		"the repeat must be judged by the wobble slop, not by any movement at all",
	);
	const handlerAt = source.indexOf("dropRepeatPress(");
	const writeAt = source.indexOf("setSessionPin(row.session_id, !pinned, {");
	assert.ok(
		handlerAt !== -1 && writeAt !== -1 && handlerAt < writeAt,
		"the guard must run before the write, or it guards nothing",
	);
	assert.match(
		source,
		/event\.detail === 0\s*\?\s*null\s*:/,
		"a keyboard press carries no pointer position and must never be dropped",
	);
	assert.ok(
		!/setTimeout\(\s*\(\)\s*=>\s*setRevealArmed/.test(source),
		"the guard must not be a timer: nothing re-arms under a parked pointer",
	);
});

test("a keyboard press cannot disarm the parked-pointer guard", () => {
	const source = read(SIDEBAR);
	/*
	 * Review round 5: the keyboard branch used to CLEAR the repeat record, and clearing it
	 * leaves the guard with nothing to compare against - so a pointer press on the row that
	 * slid under a parked pointer would act, which is the hazard the guard exists for. That
	 * half of the fix had no instrument, and re-adding the line left the suite green (21/21).
	 *
	 * A scrape is the right instrument for this one because the property IS the absence of a
	 * statement: the record describes the last POINTER press, and a keyboard activation has no
	 * position to record. The behavioural half - a keyboard press, then a pointer repeat - is
	 * asserted in `--scene pins-search`.
	 */
	const branch = source.slice(
		source.indexOf("if (pointer === null) {"),
		source.indexOf("if (last !== null) {"),
	);
	assert.notEqual(branch.length, 0, "the keyboard branch must exist");
	assert.ok(
		!/lastPinPress\.current\s*=\s*null/.test(branch),
		`the keyboard branch must not clear the pointer record, or the guard is disarmed for the next pointer press:\n${branch}`,
	);
});

test("a hidden reveal is absent from the layout, and the reveal is what makes it operable", () => {
	const source = code(SIDEBAR);
	const at = source.indexOf("data-session-pin\n");
	const block = source.slice(at, at + 4200);
	/*
	 * An affordance the reader cannot see must not be the thing a press lands on (QA round 1,
	 * U3), and this is now a property of LAYOUT rather than a pairing someone has to keep in
	 * step: the unpinned control is `display: none`, and an element that is not displayed
	 * cannot receive a press at all (design D3). The `pointer-events-none` pairing that used to
	 * carry this is gone with the `opacity` reveal it belonged to, which is why the assertion
	 * below asks for the display switch instead of for the class that used to prevent the
	 * press. The pinned glyph is the STATE rather than a reveal, so it is displayed and
	 * operable unconditionally, and its repeat-press hazard is the guard's job.
	 */
	assert.ok(
		block.includes("hidden") &&
			block.includes("group-data-[session-hover-intent]:flex") &&
			block.includes("group-has-[:focus-visible]:flex"),
		"the reveal must be a display switch: hidden at rest, flex once the pointer has dwelt or a keyboard focus is inside",
	);
	assert.ok(
		!block.includes("pointer-events-none"),
		"`display: none` is what makes the hidden control inert now; a pointer-events pairing left beside it would be a second, weaker rule",
	);
	/*
	 * Read as CLASS TOKENS rather than as a whitespace-exact substring (review round 3, NIT 3):
	 * the old assertion broke on a re-indent and could pass with the token in the wrong branch,
	 * while the sibling test above parses the class list, which is the form this file already
	 * uses for the same question.
	 */
	const branchMatch = /\n\s*pinned\n/.exec(block);
	const branchStart = branchMatch ? branchMatch.index : -1;
	const pinnedBranch =
		branchStart === -1
			? ""
			: block.slice(branchStart, block.indexOf(": cn(", branchStart));
	assert.ok(
		!pinnedBranch.includes("hidden"),
		"the pinned glyph must be DISPLAYED at rest at every width - it is the state",
	);
	assert.ok(
		pinnedBranch.includes("flex"),
		"the pinned branch must state the display it is drawn with",
	);
	assert.ok(
		/"(?:[^"]*\s)?text-ink(?:\s[^"]*)?"/.test(pinnedBranch),
		"the pinned branch carries the visible ink role",
	);
});

test("the unpinned reveal is a display switch and cannot reflow the row it is not in", () => {
	const source = code(SIDEBAR);
	// The JSX attribute (newline-terminated), never the effect's selector - see the
	// note on the count above.
	const anchor = source.indexOf("data-session-pin\n");
	const open = source.indexOf("cn(", anchor);
	const classes = source.slice(open + "cn(".length, source.indexOf(")}", open));
	const values = [...classes.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)].map(
		(match) => match[1] ?? match[2] ?? match[3],
	);
	const tokens = values.flatMap((value) => value.split(/\s+/));
	assert.ok(
		tokens.includes("size-6") && tokens.includes("shrink-0"),
		`the control's own box is declared on the control itself: ${classes}`,
	);
	/*
	 * THE REVEAL MOVES DISPLAY AND NOTHING ELSE, and the two halves of that are both
	 * deliberate (design D3):
	 *
	 *  - the base is `hidden` rather than `flex`, because `hidden` and `flex` are two display
	 *    utilities of EQUAL SPECIFICITY - a class list carrying both is decided by the
	 *    stylesheet's order rather than by the pointer, which is the cascade bug this
	 *    repository already shipped once.
	 *  - nothing lifts, scales or translates on hover, and there is no `width` transition:
	 *    the box is not reserved at rest at all, so the row has nothing to reflow around, and
	 *    the old rule that protected that reservation ("the reveal is `opacity` and
	 *    `pointer-events` only, so the reveal cannot reflow the row") is superseded rather
	 *    than broken - what moves is the title's clip, at the moment the controls exist.
	 */
	assert.ok(
		tokens.includes("hidden"),
		`the unpinned control must be out of the layout at rest: ${classes}`,
	);
	for (const forbidden of [
		"opacity-0",
		"w-0",
		"scale-100",
		"translate-x-0",
		"rotate-0",
		"transition-opacity",
	]) {
		assert.ok(
			!tokens.includes(forbidden),
			`the pin's reveal declares no \`${forbidden}\`: ${classes}`,
		);
	}
	assert.ok(
		!tokens.some((token) => /^(scale|translate|rotate)-/.test(token)),
		`the reveal scales, translates or rotates: ${classes}`,
	);
	assert.ok(
		tokens.includes("group-data-[session-hover-intent]:flex") &&
			tokens.includes("group-has-[:focus-visible]:flex"),
		`the reveal is a pointer-dwell / keyboard-focus display step: ${classes}`,
	);
	/*
	 * AND THE REST HALF STATES `hidden` AND NOT A BARE `flex`, which is the cascade rule
	 * read off the branch rather than off the whole class list: the PINNED branch legitimately
	 * declares `flex` (the mark is the state, D4), so the assertion is about the unpinned
	 * one - the element's base plus the inner `cn` that is its rest state.
	 *
	 * THE ONE `flex` THE REST HALF MAY CARRY IS THE MENU HOLD, and it is GUARDED: while
	 * this row's context menu is open the reveal is state rather than pointer state (the
	 * menu's portal is modal, so the pointer cannot hold the group states), and the glyph
	 * comes back as `menuOpen && "flex text-ink-muted"` - one display value per evaluated
	 * list, because `cn`'s tailwind-merge resolves the pair and the guard is what keeps the
	 * statement conditional rather than a tie. A bare `"flex"` here is the cascade bug this
	 * test exists for.
	 */
	const rest = classes.slice(classes.indexOf(": cn("));
	const restTokens = rest
		? [...rest.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)]
				.map((match) => match[1] ?? match[2] ?? match[3])
				.flatMap((value) => value.split(/\s+/))
		: [];
	const bareFlex = [...rest.matchAll(/(?<!menuOpen && )"flex(?:\s|")/g)];
	assert.equal(
		bareFlex.length,
		0,
		`the rest state must not state a bare \`flex\` beside the variant's own - the only sanctioned one is the guarded \`menuOpen && "flex ..."\` hold: ${classes}`,
	);
	assert.ok(
		restTokens.includes("hidden"),
		`the rest state must be out of the layout: ${classes}`,
	);
});

test("a press on a conversation the store does not hold carries the row it acted on", () => {
	const source = read(SIDEBAR);
	/*
	 * The press has to carry enough of the row for the store to hold it: `searchChats`
	 * rebuilds a hit-only row from the answer on every render, so a press that does not hand
	 * the row over cannot be undone from the control that made it (Qr2-1's first mechanism).
	 * The behaviour above is what matters; this says the call site keeps the seed.
	 */
	assert.match(
		source,
		/setSessionPin\(row\.session_id, !pinned, \{/,
		"the press must carry the row's seed so a store that does not hold it can",
	);
});
test("the pinned mark is drawn at rest at every width, and is not inside a display switch (design D1/D4)", () => {
	const source = read(SIDEBAR);
	/*
	 * THE DEFECT THIS EXISTS FOR, measured rather than argued: at the 240px clamp minimum
	 * a PINNED row carried no pin at all - the mark lived inside the wrapper the old
	 * container query hid, so its box read `0x0` and nothing was painted, in both
	 * palettes (`docs/evidence/sidebar-row-space/rest-240/*.png`). The panel states as a
	 * rule that a pin's state must read without hovering; at its narrowest width the
	 * shipped build broke it.
	 *
	 * THE FIX IS STRUCTURAL: the mark is DISPLAYED in the pinned branch (`flex`, never
	 * `hidden`), and the wrapper it lives in is `flex` whenever the row is pinned. The
	 * driver asserts the drawn box at all three widths, which is the half a source read
	 * cannot carry; this is the cheap half, and it fails loudly if either the control or
	 * the wrapper ever becomes a display switch again.
	 */
	const at = source.indexOf("data-session-pin\n");
	/*
	 * THE SEARCH STARTS AT THE CLASS LIST, NOT AT THE ATTRIBUTE (i18n wave A).
	 * The accessible name became a `pinned` ternary of the same shape as the
	 * display decision, and it sits ABOVE the class list, so a search from the
	 * attribute alone finds the NAME's branch, slides to the first `: cn(` after
	 * it - the UNPINNED branch's - and reads that branch's `hidden` as a display
	 * switch on the pinned one. The anchor is therefore the class attribute
	 * itself, which is where the decision this test is about lives; `notEqual`
	 * below still fails loudly if the branch stops being drawn.
	 *
	 * THE WINDOW IS 5200 RATHER THAN 4200 (UX round 2, U2), and the reason is prose
	 * rather than structure: the control now carries a block comment explaining why
	 * it left the Tab ring, which sits between the CLASS attribute this search
	 * anchors on and the `pinned` ternary this reads. A window that no longer
	 * REACHES the branch fails the `notEqual` below rather than passing quietly, so
	 * widening it cannot hide a control that stopped being drawn - it only has to
	 * reach the branch the assertions are about.
	 *
	 * THE BRANCH'S END IS READ FROM THE SOURCE, NOT FROM THE WINDOW (issue #693).
	 * The window's job is to bound where the SEARCH STARTS, and using it as a bound
	 * on where a slide ENDS is what made this test fail the day the unpin's
	 * forget-write (the `forgetPinnedOrder` block, in this control's own handler)
	 * pushed the `: cn(` marker past 5200 chars: the slice then ran to -1 and the
	 * assertion read an empty-ish string, which is a FALSE POSITIVE about the mark
	 * rather than a real finding. Absolute offsets from the same anchor cannot drift
	 * apart that way.
	 */
	const classAt = source.indexOf("className={cn(", at);
	assert.notEqual(classAt, -1, "the pin's class list must exist");
	const block = source.slice(classAt, classAt + 5200);
	const branchMatch = /\n\s*pinned\n/.exec(block);
	assert.notEqual(branchMatch, null, "the pin's pinned branch must exist");
	const pinnedBranchText = source.slice(
		classAt + branchMatch.index,
		source.indexOf(": cn(", classAt + branchMatch.index),
	);
	assert.ok(
		pinnedBranchText.includes("flex"),
		`the pinned mark must be displayed: ${pinnedBranchText}`,
	);
	assert.ok(
		!pinnedBranchText.includes("hidden"),
		`the pinned mark must never be display-switched away: ${pinnedBranchText}`,
	);
	/*
	 * The slice ends where the press begins, read from the source rather than
	 * carried as an offset: the attributes this reads (the name, `aria-pressed`)
	 * all precede `onClick`, and a fixed window would start missing them the day
	 * a comment is added above them - the precise class of false positive this
	 * handler's own comments have caused before.
	 */
	const control = source.slice(at, source.indexOf("onClick=", at));
	/*
	 * THE STATE IS THE ONLY THING THE PRESS REPORTS, and the label is the ACTION.
	 * Both are catalogue copy since i18n wave A, so the pin is the KEY and its
	 * argument rather than the English sentence: `pins.pin_label`/`unpin_label`
	 * carry the row's own title as `{ title }`, and `aria-pressed` - not the
	 * name - is what says whether the row is pinned. The composed English is
	 * checked beside it, so a catalogue entry that loses the subject (or its
	 * quotation marks) is a finding here rather than a silent reword.
	 */
	assert.match(
		control,
		/aria-label=\{\s*pinned\s*\?\s*t\("ui\.chat\.sidebar\.pins\.unpin_label",\s*\{\s*title:\s*label\s*\}\)\s*:\s*t\("ui\.chat\.sidebar\.pins\.pin_label",\s*\{\s*title:\s*label\s*\}\)\s*\}/,
		"the pin's accessible name no longer asks the catalogue for the action, with the row's title",
	);
	assert.ok(
		control.includes("aria-pressed={pinned}"),
		"the pin's state left aria-pressed, so the label would have to carry it again",
	);
	const sidebarCopy = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.chat.sidebar.json", "utf8"),
	);
	for (const [key, expected] of [
		["ui.chat.sidebar.pins.pin_label", "Pin “Sweep 001”"],
		["ui.chat.sidebar.pins.unpin_label", "Unpin “Sweep 001”"],
	]) {
		assert.equal(
			new IntlMessageFormat(sidebarCopy[key], "en").format({
				title: "Sweep 001",
			}),
			expected,
			`${key} no longer composes to a sentence that names its subject`,
		);
	}
	const pairWrapper = code(SIDEBAR).slice(
		code(SIDEBAR).indexOf("data-session-control-pair"),
	);
	assert.match(
		pairWrapper.slice(0, 400),
		/(?:pinned \|\| menuOpen)\s*\?\s*"flex"\s*:\s*"hidden group-data-\[session-hover-intent\]:flex group-has-\[\:focus-visible\]:flex"/,
		"the pair wrapper must be displayed on a pinned row or while its menu hold is on, and revealed on an unpinned one",
	);
});

/*
 * The press, against the REAL store with only the transport faked.
 *
 * `localStorage` is the store's persistence (zustand's `persist`), and
 * `desktopResult` is the network - everything else here is the shipped module, so
 * the optimistic write, the reconcile against the answer and the revert are all
 * the code under test rather than a restatement of it.
 */
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};
globalThis.__pinRequest = async () => {
	throw new Error("the test did not arm the transport");
};

const storeBundle = await build({
	stdin: {
		contents:
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";' +
			/*
			 * The error class comes out of THE SAME BUNDLE as the store, and that is
			 * not a shortcut. `userFacingMessage` reads `instanceof
			 * DesktopControlError`, so an error built from a second copy of
			 * `desktop-api.ts` - a separate bundle, a separate module instance - is
			 * not recognised, and the failure silently degrades to no sentence at
			 * all. Throwing from here is the only way this test can be about the
			 * store's copy rule rather than about that accident.
			 */
			' export { DesktopControlError } from "@shared/api/local-operator/desktop-api";',
		resolveDir: ROOT,
	},
	alias: {
		"@features": `${ROOT}/src/renderer/src/features`,
		"@shared": `${ROOT}/src/renderer/src/shared`,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	// NOT `packages: "external"`, unlike the two bundles above: this one is
	// imported from a `data:` URL, which resolves no bare specifier - `zustand`
	// has to be inside it. The two above are written to real files under
	// `node_modules/.cache/`, where the process's own resolution applies.
	write: false,
	plugins: [
		{
			name: "pin-transport",
			setup(builder) {
				builder.onResolve(
					{ filter: /@shared\/api\/local-operator\/desktop-api/ },
					() => ({ path: "transport", namespace: "pin-transport" }),
				);
				builder.onLoad({ filter: /.*/, namespace: "pin-transport" }, () => ({
					contents: `export {DesktopControlError, UserFacingError, userFacingMessage} from ${JSON.stringify(
						`${ROOT}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
					)}
export const desktopResult = request => globalThis.__pinRequest(request);`,
					loader: "js",
					resolveDir: ROOT,
				}));
				// The store's contract with the transcript hook is three no-op calls,
				// and this file is not testing the echo.
				builder.onResolve(
					{ filter: /@shared\/hooks\/use-canonical-session/ },
					() => ({ path: "echo", namespace: "echo-fixture" }),
				);
				builder.onLoad({ filter: /.*/, namespace: "echo-fixture" }, () => ({
					contents: `export const echoPendingUser = () => undefined;
export const retractPendingUser = () => undefined;
export const retractLocalEcho = () => "retracted";
export const peekLocalEcho = () => "unseen";
export const paintPendingSend = () => undefined;
export const settlePendingSend = () => undefined;
export const hasPendingSend = () => false;
export const movePendingSendIdentity = () => undefined;
export const replacePendingSendText = () => undefined;
export const discardPendingSends = () => undefined;
export const pendingSendForView = () => null;
export const discardPendingEchoes = () => undefined;`,
					loader: "js",
					resolveDir: ROOT,
				}));
			},
		},
	],
});
const { useCanonicalSessionsStore: store, DesktopControlError } = await import(
	`data:text/javascript;base64,${Buffer.from(storeBundle.outputFiles[0].text).toString("base64")}`
);

// The real error classes, because the store's copy rules read their actual
// behaviour (`instanceof`) rather than a message string.
const PINNED = "0f1e2d3c4b5a";
const TITLE = "Retention sweep notes";

const seed = (over = {}) => {
	store.setState({
		pinFailure: null,
		sessions: [
			{
				session_id: PINNED,
				title: TITLE,
				binding: { agent: null, team: null },
				updated_at: 1_760_000_000,
				...over,
			},
		],
	});
};

const held = () => store.getState().sessions[0].pinned;

test("a press outranks a page whose request predates it, and settles under one that does not", async () => {
	/*
	 * QA round 2's Qr2-1 and round 4's Qr4-1/M1, asserted as BEHAVIOUR through the shipped
	 * store with only the transport faked (review round 3, MINOR 3; round 4, m1 - the earlier
	 * version of this test asserted the fact and left the ROW unasserted, so deleting the
	 * row guards left every case green).
	 *
	 * The currency is per-REQUEST, so the ordering is exercised the way concurrency makes it
	 * happen: a page is asked for, a press lands while it is in flight, and the page then
	 * arrives. A write newer than the REQUEST that produced an answer outranks it - for the
	 * fact and for the row - and a write older than it is settled by it.
	 */
	const OUTSIDE = "e79ebe96485c";
	const OTHER = "0a1b2c3d4e5f";
	let resolvePage = null;
	const page = () =>
		new Promise((resolve) => {
			resolvePage = resolve;
		});
	store.setState({
		sessions: [],
		pinFacts: {},
		pinFailure: null,
		answerSeq: 0,
	});
	globalThis.__pinRequest = (request) =>
		request.op === "sessions.list"
			? page()
			: Promise.resolve({ session_id: OUTSIDE, pinned: true });

	/*
	 * 2. A PAGE ASKED FOR BEFORE THE PRESS, arriving after it. This is the ordering
	 * concurrency produces, and the one the guard is about: its answer cannot carry this
	 * conversation, and before the guard it took the row away AND left the older `pinned` on
	 * anything it did carry - which is the regression QA measured on the real path.
	 */
	const inFlight = store.getState().fetchSessions();

	// 1. the press holds a conversation the store does not list, title and all
	assert.equal(
		await store.getState().setSessionPin(OUTSIDE, true, {
			title: "Sweep 001",
			updated_at: 1_789_639_020,
		}),
		true,
	);
	const afterPress = store
		.getState()
		.sessions.find((row) => row.session_id === OUTSIDE);
	assert.deepEqual(
		[afterPress?.pinned, afterPress?.title],
		[true, "Sweep 001"],
		"the press must hold the row, with what a row needs to be drawn",
	);
	assert.equal(
		store.getState().pinFacts[OUTSIDE].pinned,
		true,
		"and the fact that outlives it",
	);

	resolvePage({
		sessions: [
			{ id: OTHER, name: "A listed chat", mtime: 1_789_000_000, pinned: false },
		],
	});
	await inFlight;
	assert.equal(
		store.getState().sessions.find((row) => row.session_id === OUTSIDE)?.pinned,
		true,
		"a page whose request predates the press must not drop the row it cannot carry",
	);

	/*
	 * 3. A PAGE ASKED FOR AFTER THE PRESS settles the whole pinned set: the row goes, and so
	 * does the FACT. That is the contract the list route now keeps - it appends every pinned
	 * conversation below the page's newest rows, so absence from a newer page means the
	 * conversation is unpinned or GONE - and it is what stops a deleted conversation being
	 * resurrected from this client's memory (round 5, item 2).
	 */
	globalThis.__pinRequest = async (request) =>
		request.op === "sessions.list"
			? {
					sessions: [
						{
							id: OTHER,
							name: "A listed chat",
							mtime: 1_789_000_000,
							pinned: false,
						},
					],
				}
			: { session_id: OUTSIDE, pinned: true };
	await store.getState().fetchSessions();
	assert.equal(
		store.getState().sessions.some((row) => row.session_id === OUTSIDE),
		false,
		"the newer page is the authority on membership",
	);
	assert.equal(
		store.getState().pinFacts[OUTSIDE],
		undefined,
		"and on the pinned set as a whole: a conversation it no longer carries is not resurrected from this client's memory",
	);
});

test("two presses in flight on one row settle in the order they were made", async () => {
	/*
	 * Review round 4, m2. A pin and an unpin on the same control can be in flight together -
	 * the transport is one request either way, and the reader can press again while the first
	 * answer is outstanding. Each write takes the sequence current at its own press, so the
	 * row follows the LATER press whatever order the answers come back in; without the stamp
	 * each handler applied whatever answer it was handed, and the slower one won.
	 */
	const ROW = "1f2e3d4c5b6a";
	const pending = [];
	store.setState({
		sessions: [
			{
				session_id: ROW,
				title: "A row with two presses",
				updated_at: 1_789_000_000,
				pinned: false,
			},
		],
		pinFacts: {},
		pinFailure: null,
		answerSeq: 0,
	});
	globalThis.__pinRequest = (request) =>
		new Promise((resolve) => pending.push({ request, resolve }));
	const pinned = () =>
		store.getState().sessions.find((row) => row.session_id === ROW)?.pinned;

	const first = store.getState().setSessionPin(ROW, true);
	const second = store.getState().setSessionPin(ROW, false);
	assert.equal(pinned(), false, "the optimistic write is the last press's");
	assert.equal(pending.length, 2, "two presses, two requests");

	// the FIRST press's answer lands last, carrying the state the later press replaced
	pending[1].resolve({ session_id: ROW, pinned: false });
	await second;
	assert.equal(pinned(), false, "the later press's answer is applied");
	pending[0].resolve({ session_id: ROW, pinned: true });
	await first;
	assert.equal(
		pinned(),
		false,
		"the superseded press's answer must not settle the row on a state the reader has since inverted",
	);
});

test("the currency orders the FACT and the ROW it speaks about", async () => {
	const OUTSIDE = "e79ebe96485c";
	let resolvePin = null;
	store.setState({
		sessions: [],
		pinFacts: {},
		pinFailure: null,
		answerSeq: 0,
	});
	globalThis.__pinRequest = () =>
		new Promise((resolve) => {
			resolvePin = resolve;
		});
	/*
	 * The answer that predates the press is a request TAKEN BEFORE IT - which is what this
	 * sequence is, and what the press then stamps itself with (`setSessionPin` stamps with the
	 * sequence current at its own moment).
	 */
	const beforePress = store.getState().beginAnswer();
	const press = store.getState().setSessionPin(OUTSIDE, true, {
		title: "Sweep 001",
		updated_at: 1_789_639_020,
	});
	resolvePin({ session_id: OUTSIDE, pinned: true });
	await press;
	const row = () =>
		store.getState().sessions.find((item) => item.session_id === OUTSIDE);

	// an answer asked for BEFORE the press must not reach the fact or the row
	store
		.getState()
		.applySearchAnswer(beforePress, [{ id: OUTSIDE, pinned: false }]);
	assert.deepEqual(
		[store.getState().pinFacts[OUTSIDE]?.pinned, row()?.pinned],
		[true, true],
		"an answer older than the press must move neither the fact nor the row",
	);

	// an answer asked for AFTER it settles BOTH, which is how a pin removed on the other
	// surface stops reading pinned - on the fact and on the row the press inserted
	const afterPress = store.getState().beginAnswer();
	store
		.getState()
		.applySearchAnswer(afterPress, [{ id: OUTSIDE, pinned: false }]);
	assert.deepEqual(
		[store.getState().pinFacts[OUTSIDE], row()?.pinned],
		[undefined, false],
		"a newer answer must supersede the fact and settle the row",
	);

	// an answer that says nothing about an id is not a claim
	store.setState({ pinFacts: { [OUTSIDE]: { pinned: true, at: 0 } } });
	store
		.getState()
		.applySearchAnswer(store.getState().beginAnswer(), [{ id: OUTSIDE }]);
	assert.equal(
		store.getState().pinFacts[OUTSIDE]?.pinned,
		true,
		"an answer without a pin state is not a claim",
	);
});

test("a press writes the row first, then sends the desired state", async () => {
	seed({ pinned: false });
	let seen = null;
	let onTheWire = null;
	globalThis.__pinRequest = async (request) => {
		onTheWire = request;
		seen = held();
		return { session_id: PINNED, pinned: true };
	};
	const ok = await store.getState().setSessionPin(PINNED, true);
	assert.equal(ok, true);
	/*
	 * The optimistic write is asserted INSIDE the transport, which is the only
	 * place the "before the answer" state exists: after the await, the reconcile
	 * has already run and a test that reads the row then cannot tell the two apart.
	 */
	assert.equal(seen, true, "the row moved before the request was sent");
	assert.deepEqual(onTheWire, {
		op: "sessions.pin",
		sessionId: PINNED,
		pinned: true,
	});
	assert.equal(held(), true);
	assert.equal(store.getState().pinFailure, null);
});

test("the answer is what the row holds, even when it disagrees", async () => {
	seed({ pinned: false });
	globalThis.__pinRequest = async () => ({
		session_id: PINNED,
		pinned: false,
	});
	await store.getState().setSessionPin(PINNED, true);
	assert.equal(
		held(),
		false,
		"a backend that refused the move is the authority, not the optimistic write",
	);
});

test("a 404 reverts the row and says so", async () => {
	seed({ pinned: false });
	globalThis.__pinRequest = async () => {
		throw new DesktopControlError(404, "No such session.");
	};
	const ok = await store.getState().setSessionPin(PINNED, true);
	assert.equal(ok, false);
	assert.equal(held(), false, "the row is put back where it was");
	assert.deepEqual(store.getState().pinFailure, {
		sessionId: PINNED,
		pinned: true,
		title: TITLE,
		detail: "No such session.",
	});
});

test("a failed unpin leaves the row pinned, not silently unpinned", async () => {
	seed({ pinned: true });
	globalThis.__pinRequest = async () => {
		throw new DesktopControlError(503, "Unavailable.");
	};
	await store.getState().setSessionPin(PINNED, false);
	assert.equal(held(), true, "the glyph must not stay dark on a refused unpin");
	assert.equal(store.getState().pinFailure?.pinned, false);
});

test("a runtime exception carries no sentence of its own", async () => {
	seed({ pinned: false });
	globalThis.__pinRequest = async () => {
		throw new TypeError("fetch failed");
	};
	await store.getState().setSessionPin(PINNED, true);
	/*
	 * `userFacingMessage` refuses to render a non-authored message, and the empty
	 * detail is what makes the panel's own sentence the whole statement rather than
	 * a stack-trace fragment posted beside it.
	 */
	assert.equal(store.getState().pinFailure?.detail, "");
});

test("the next press retires the previous failure", async () => {
	seed({ pinned: false });
	globalThis.__pinRequest = async () => {
		throw new DesktopControlError(404, "No such session.");
	};
	await store.getState().setSessionPin(PINNED, true);
	assert.notEqual(store.getState().pinFailure, null);
	globalThis.__pinRequest = async () => ({ session_id: PINNED, pinned: true });
	await store.getState().setSessionPin(PINNED, true);
	assert.equal(store.getState().pinFailure, null);
});

/*
 * THE PINNED SET IS THE HEAD ANSWER'S TO SETTLE, and a SCOPE answer is not a head
 * answer (paged catalogue, design §4.2).
 *
 * Why this is a test rather than a comment: the settle rule rests on the list
 * route APPENDING every pinned conversation below the page's newest rows, so
 * absence from a newer page means "the conversation is unpinned or gone". That
 * argument holds for the unscoped head - the route applies it there - and it does
 * NOT hold for a page that was asked about ONE team. A scope answer that settled
 * the facts wholesale would erase a pin made on any conversation outside that
 * team: its glyph, its Pinned-section membership and its `heldRows` row would all
 * vanish at the moment an unrelated group was expanded.
 */
test("a scope page neither settles nor hides a pin made outside it", async () => {
	const LISTED = "1a2b3c4d5e6f";
	const TEAM_ROW = "9f8e7d6c5b4a";
	const HEAD_ROW = "aaaaaaaaaaaa";
	store.setState({
		sessions: [],
		scopes: {},
		counts: null,
		head: {
			tailIds: [],
			nextCursor: null,
			complete: false,
			loading: false,
			error: null,
			at: 0,
		},
		pinFacts: {},
		pinFailure: null,
		answerSeq: 0,
		forgotten: {},
		archiveFacts: {},
	});
	globalThis.__pinRequest = async (request) => {
		if (request.op !== "sessions.list")
			return { session_id: LISTED, pinned: true };
		if (request.scope_kind === "team")
			return {
				sessions: [
					{ id: TEAM_ROW, name: "A team chat", mtime: 1, pinned: false },
				],
				truncated: false,
				next_cursor: null,
			};
		return {
			sessions: [
				{ id: HEAD_ROW, name: "Only the head", mtime: 2, pinned: false },
			],
			truncated: true,
			next_cursor: "p2",
		};
	};

	await store.getState().fetchSessions(50, true);
	await store.getState().fetchScopePage("team", "lopdev");
	assert.equal(
		await store.getState().setSessionPin(LISTED, true, {
			title: "Outside the page",
		}),
		true,
	);
	const before = store.getState().pinFacts[LISTED];

	// A re-read of the team, whose rows have nothing to do with that pin.
	await store.getState().fetchScopePage("team", "lopdev");
	assert.deepEqual(
		store.getState().pinFacts[LISTED],
		before,
		"a scope answer is silent about the pinned set, and silence is not a claim",
	);
	assert.equal(
		store.getState().sessions.some((row) => row.session_id === LISTED),
		true,
		"and the row the press inserted is still in the store",
	);
});
