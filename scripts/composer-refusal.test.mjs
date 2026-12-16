import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import { contractSource } from "./contrast-contract-source.mjs";

/*
 * THE REFUSAL CONTRACT: a composer that will not take input must refuse the
 * KEYSTROKE without dropping the caret, and it must refuse the keystroke itself
 * rather than trusting the attribute to.
 *
 * `isInputDisabled` in `readOnly` is what stops the edit: a browser applies no edit
 * to a read-only field and fires no `input` event, so `onChange` never runs.
 * What it does NOT stop is `keydown` - so without the guard at the top of
 * `handleComposerKeyDown`, Enter submits from a box the app has just told the
 * user refuses input, and on the `unavailable` arm it submits a message for a
 * conversation this machine does not have. That pairing is the whole change, and
 * the source scan below is what keeps the two halves from being separated by a
 * later edit that looks like a tidy-up.
 *
 * WHY A SOURCE SCAN AND NOT A BROWSER RUN: the browser half is not assertable
 * here and is not this file's business. jsdom provably cannot see the defect -
 * it reports no blur when a focused control becomes `disabled`, so the focus
 * loss this change removes is invisible to it - and the behaviour that matters
 * (a refused box keeps the caret, its selection and its text) needs a real
 * engine: the renderer driver's scenes and QA's pass on the built app.
 * `scripts/credential-composer.test.mjs` carries what jsdom CAN prove - the
 * attributes on the mounted composer, and the refused Enter.
 */

// The source pin now names keys; execute the real fallback too so a key with
// changed English cannot pass merely because the pointer handler stayed put.
const copyBundle = await build({
	stdin: {
		contents: 'export { t, setLocale } from "./src/i18n";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const copy = await import(
	`data:text/javascript;base64,${Buffer.from(copyBundle.outputFiles[0].text).toString("base64")}`
);
copy.setLocale("en");

const read = (path) => readFileSync(path, "utf8");

/** The source with its comments blanked, so prose about a token is not the token. */
const code = (path) =>
	read(path)
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

const COMPOSER =
	"src/renderer/src/shared/components/composer/message-input.tsx";
const STACK =
	"src/renderer/src/features/chat/components/measured-suggestion-stack.tsx";
const MISSING_NOTICE =
	"src/renderer/src/features/chat/missing-session-notice.ts";
const TRANSCRIPT =
	"src/renderer/src/features/chat/canonical/canonical-transcript.tsx";
const CARET = "src/renderer/src/features/chat/composer-caret.ts";
const CHIP_LAYER =
	"src/renderer/src/features/chat/components/credential-chip-layer.tsx";

/* ------------------------------------------------------------------ */
/* The refusal contract                                                 */
/* ------------------------------------------------------------------ */

const RE_COMPOSER_READ_ONLY =
	/readOnly=\{\s*isInputDisabled \|\| inline\.review \|\| inline\.sending\s*\}/;
const RE_FORM_SUBMIT =
	/const handleSubmit = \(e: FormEvent\) => \{\s*e\.preventDefault\(\);\s*runSubmit\(\);/;
const RE_GUARDED_SUBMIT =
	/^const runSubmit[^{}]+\{\s*if \(isInputDisabled\) return false;[\s\S]*?if \(inline\.active\) \{\s*if \(!dictated\) void inline\.submit\(\);[\s\S]*?submitCapture\(\)/;
const RE_REFUSED_SLOT =
	/refused:\s*isInputDisabled\s*\|\|\s*sendRefused\s*\|\|\s*Boolean\(\s*inline\.active && \(inlineDictating \|\| inline\.sending \|\| serverOffline\),?\s*\),/;
const RE_DICTATION_GUARD =
	/!isInputDisabled &&\s*!isRecording &&\s*!isTranscribing &&\s*!inlineSpeechBlocked &&\s*canEnableRecordingFeature/;

test("the composer's textarea refuses input with `readOnly`, never `disabled`", () => {
	const source = code(COMPOSER);
	assert.match(
		source,
		RE_COMPOSER_READ_ONLY,
		"the refusal attribute: a disabled control cannot refuse a keystroke without dropping the caret, and on the unavailable arm it never gets it back",
	);
	assert.doesNotMatch(
		source,
		/disabled=\{isInputDisabled\}/,
		"`disabled` on the composer is the defect: it blurs the field on the way in and makes the reader's own words unselectable",
	);
	assert.match(
		source,
		/aria-disabled=\{isInputDisabled \|\| undefined\}/,
		"with the native attribute gone, the refusal has to reach a screen reader another way - and absent, not `false`, while the box works",
	);
});

test("the refused state still steps colour, in the read-only variant", () => {
	/*
	 * Two assertions, one per utility, rather than one match on the literal
	 * adjacency of the two (review round 1, NIT 2): the contract is that BOTH
	 * variants carry an ink step, and the string order they happen to be written
	 * in is not part of it. A reordering that keeps both - the shape a formatter
	 * or a class-sorting plugin produces - used to fail a test about a colour that
	 * had not changed.
	 */
	const source = code(COMPOSER);
	assert.match(
		source,
		/read-only:text-ink-disabled/,
		"branding § 6: a control that refuses changes COLOUR, never opacity - the box's own text",
	);
	assert.match(
		source,
		/read-only:placeholder:text-ink-disabled/,
		"and the empty refusal's only sentence is painted at the same step; a placeholder left at the working ink is the loudest thing in the state that has just gone quiet",
	);
});

test("every path that TYPES INTO or SUBMITS the composer answers to the refusal", () => {
	/*
	 * THE COVERAGE THE COMMENT USED TO CLAIM (review round 1, MAJOR 2; design
	 * round 1, D3; UX round 1, U2). `readOnly` closes exactly one path - the
	 * textarea's own edit - and every OTHER path a TYPE or SUBMIT gesture can
	 * reach is a separate handler that had no notion of the refusal: a press on a
	 * `type="submit"` control (`handleSubmit`, the form's, which a click reaches
	 * with no keydown to refuse), the slash popup's pick (`applyPlan`), the
	 * dictation button and the speech-to-text manager's own gate (both write
	 * into the box), and paste - which `readOnly` newly made REACHABLE,
	 * because a read-only textarea is still a paste target and neither branch
	 * below is an edit the attribute can suppress.
	 *
	 * "TYPES INTO OR SUBMITS" IS DELIBERATELY NARROWER THAN "MUTATES" (review
	 * round 2, MINOR 3). Three writers into this box are NOT covered and must not
	 * be read as covered: the composer alert's Restore and Discard (the reader's
	 * own explicit intent over the words the refusal is holding) and the
	 * store-to-box adoption effect (the draft-identity family the PR excludes by
	 * design). None of the three is a type or submit gesture, none submits, and
	 * a refusal that swallowed them would destroy the text the state exists to
	 * keep - so the claim here is the narrower one, and it is true of every path
	 * it names.
	 *
	 * Each is pinned where it lives, so a later edit that adds a path or drops a
	 * term has to come here and say so.
	 *
	 * ONE PATH JOINED THAT LIST AFTER THIS FILE WAS WRITTEN, and it is the reason
	 * the chip's clear has a test of its own below: the credential chip's `x`
	 * (`clearCredential`) is a control painted OVER the textarea, so `disabled`
	 * used to make its region inert by accident and `readOnly` makes it pressable
	 * in a refused composer. It writes into the buffer through `applyCapture` and
	 * discards the payload the marker cites, i.e. it is a path a press reaches and
	 * `readOnly` cannot suppress, so it carries the predicate like the rest.
	 */
	const source = code(COMPOSER);

	const submit = source.slice(
		source.indexOf("const runSubmit = (dictated = false)"),
		source.indexOf("const runSubmitRef ="),
	);
	assert.match(submit, RE_FORM_SUBMIT);
	assert.match(
		submit,
		RE_GUARDED_SUBMIT,
		"`handleSubmit` runs `submitCapture`/`applyPlan`/`submitMessage` and has no keydown of its own to refuse: without this guard a click submits for a conversation this machine does not have and clears the reader's sentence",
	);

	const paste = source.slice(
		source.indexOf(
			"const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>)",
		),
	);
	const pasteGuard = paste.indexOf("if (isInputDisabled) return;");
	assert.notEqual(
		pasteGuard,
		-1,
		"a refused box takes no paste - both branches write",
	);
	assert.ok(
		pasteGuard < paste.indexOf("event.clipboardData"),
		"the guard is ahead of the first READ of the payload, because both branches below it write (`applyCapture`, `addAttachment`) and `readOnly` cannot suppress either - it is not an edit to the textarea's value",
	);

	const pick = source.slice(
		source.indexOf("const handleSlashPick = useCallback("),
	);
	const pickGuard = pick.indexOf("if (isInputDisabled) return;");
	assert.notEqual(
		pickGuard,
		-1,
		"the popup is a SIBLING of the textarea, so `readOnly` cannot close it - the click has to refuse for itself",
	);
	assert.ok(
		pickGuard < pick.indexOf("completionFor("),
		"and it refuses before the pick writes the completion anywhere",
	);

	/*
	 * The Send control's `disabled` is the SLOT ROLE's (`composer-slots.ts`), and the
	 * refusal reaches the role as the pair `isInputDisabled || sendRefused`, so the
	 * pin is on both halves: the control reads the role, the role is fed the refusal.
	 */
	assert.match(
		source,
		/type="submit"[\s\S]{0,400}?disabled=\{!slotB\.enabled\}/,
		"the Send control disables on its slot role",
	);
	assert.match(
		source,
		RE_REFUSED_SLOT,
		"and the role is told about the refusal",
	);
	assert.match(
		source,
		/type="submit"[\s\S]{0,400}?disabled=\{!slotB\.enabled\}/,
		"the Send control carries the refusal itself, so the band does not offer a live primary action beside a box that takes nothing - and so the first control a refused keyboard user reaches is not the destructive one",
	);
	/*
	 * THE DICTATION GATE, AND THE TERMS IT NO LONGER CARRIES (the in-flight
	 * dictation change): `isLoading` used to be a term on the mic button and in
	 * the manager's own gate, and it closed dictation for the whole
	 * admit-to-first-answer window while the box itself stayed writable. The
	 * refusal term is what this assertion is about, and it is the one that keeps
	 * the hold path from writing into a box the app has told the user takes
	 * nothing; `isRecording`/`isTranscribing` are the state terms beside it.
	 */
	assert.match(
		source,
		/if \(isInputDisabled \|\| !canEnableRecordingFeature\) return;/,
		"dictation writes the transcript into the box, so its start refuses with the composer's own predicate",
	);
	assert.match(
		source,
		RE_DICTATION_GUARD,
		"and the speech-to-text manager's gate refuses with it too - the hold path reaches the composer around the button, and this is the whole predicate it answers to",
	);
});

test("every control the refusal disables keeps the caret on a press, and only while it refuses", () => {
	assert.equal(copy.t("ui.chat.composer.start_recording"), "Start recording");
	assert.equal(copy.t("ui.chat.composer.attach_file"), "Attach file");
	/*
	 * QA round 3, Q-1: the refusal's `disabled` term is on the Send control, the
	 * dictation control and the attach control, and a press on ANY of them takes
	 * the browser's `mousedown` default, which for a control that cannot take focus
	 * is "move the caret to `document.body`". The suppression therefore belongs on
	 * each of them, not on the two a measurement happened to land on: QA measured
	 * the ATTACH control taking the caret to `body` (`attachPress active=body
	 * isComposer=false`, text intact, no message op) while the fix guarded Send and
	 * the mic.
	 *
	 * THE SECOND HALF IS THE ASSERTION THAT MATTERS, and it is the one a later
	 * tidy-up deletes. A BLANKET suppression passes every assertion above it and
	 * breaks a property the refusal never claimed: a press on inert background must
	 * still clear the caret, and a live control has to be exactly what it was. So
	 * the handler's body is pinned as `isInputDisabled`-gated and carrying exactly
	 * one `preventDefault` - the reviewer's four mutations (remove the props, swap
	 * `onPointerDown` for `onMouseDown`, make the handler unconditional) fail here.
	 *
	 * `onPointerDown` RATHER THAN `onMouseDown` is pinned rather than explained: a
	 * disabled form control dispatches no mouse events at all, so the slash rows'
	 * technique fixes nothing on these controls.
	 */
	const source = code(COMPOSER);

	for (const [control, pattern] of [
		[
			"the Send control",
			/type="submit"[\s\S]{0,240}?onPointerDown=\{holdCaretOnSendPress\}/,
		],
		[
			"the dictation control",
			/onPointerDown=\{holdCaretOnRefusedPress\}[\s\S]{0,240}?aria-label=\{t\("ui\.chat\.composer\.start_recording"\)\}/,
		],
		[
			"the attach control",
			/onPointerDown=\{holdCaretOnRefusedPress\}[\s\S]{0,240}?aria-label=\{t\("ui\.chat\.composer\.attach_file"\)\}/,
		],
	]) {
		assert.match(
			source,
			pattern,
			`${control} is disabled by the refusal, so its press is one that clears the caret to \`body\``,
		);
	}
	assert.doesNotMatch(
		source,
		/onMouseDown=\{holdCaretOnRefusedPress\}/,
		"a disabled control dispatches no mousedown, so `onMouseDown` is inert here twice over",
	);

	/*
	 * The chips carry the same `isInputDisabled` term inside `suggestionsDisabled`,
	 * and the stack renders on `bandCentred` = `messages.length === 0` - which is
	 * independent of the refusal - so the suppression is WIRED THROUGH rather than
	 * argued unreachable. Guarding the predicate is the decision: QA measured an
	 * empty `controls.chips` on the `view.missing` arm alone, and a guard whose
	 * absence rests on one arm stops guarding the day another arm draws a chip.
	 * The handler is pinned as optional and caller-gated, because a component that
	 * suppressed the press whenever its OWN `disabled` prop was true would silently
	 * widen the refusal to every caller's reason for disabling a chip - including
	 * the composer holding a draft, which is a control disabled for its own reason.
	 */
	assert.match(
		source,
		/onRefusedPress=\{holdCaretOnRefusedPress\}/,
		"the chips are disabled by the same predicate, so the suppression reaches them",
	);
	const stack = code(STACK);
	assert.match(
		stack,
		/onRefusedPress\?: \(event: PointerEvent<HTMLButtonElement>\) => void;/,
		"the stack takes the suppression from its caller instead of deciding for itself",
	);
	assert.match(
		stack,
		/disabled=\{disabled \|\| hidden\}\s*\n\s*onPointerDown=\{onRefusedPress\}/,
		"and puts it on the CHIP: on the stack container it would also swallow an inert press inside the stack, which has to go on clearing the caret",
	);

	const from = source.indexOf("const holdCaretOnRefusedPress = useCallback(");
	assert.ok(from > -1, "the suppression has to still be one `useCallback`");
	const handler = source.slice(
		from,
		source.indexOf("[isInputDisabled],", from),
	);
	assert.match(
		handler,
		/if \(isInputDisabled\) event\.preventDefault\(\);/,
		"the handler's body IS the gate - an unconditional `event.preventDefault()` swallows the inert-background press the refusal does not claim",
	);
	assert.equal(
		(handler.match(/preventDefault/g) ?? []).length,
		1,
		"one `preventDefault`, and it is the gated one: a second, ungated call is the blanket trap",
	);
	/*
	 * AND THE SEND CONTROL HAS A HANDLER OF ITS OWN, because its disabling terms
	 * include two the shared gate does not cover (UX round 7, U27). Pinned as ONE
	 * gated `preventDefault` plus the same sentence the key raises: blanket, and the
	 * empty box's own press is swallowed with it; silent, and it is the U27 defect
	 * again (a press refused with no feedback that also took the caret).
	 */
	const sendFrom = source.indexOf("const holdCaretOnSendPress = useCallback(");
	assert.ok(sendFrom > -1, "the Send control's own press handler has to exist");
	const sendHandler = source.slice(
		sendFrom,
		source.indexOf(
			"[isInputDisabled, sendRefused, explainRefusedSend],",
			sendFrom,
		),
	);
	assert.match(
		sendHandler,
		/if \(!isInputDisabled && !sendRefused\) return;/,
		"its gate is exactly the terms the control is disabled by, and nothing else",
	);
	assert.equal(
		(sendHandler.match(/preventDefault/g) ?? []).length,
		1,
		"one `preventDefault`: a second, ungated call is the blanket trap one control over",
	);
	assert.match(
		sendHandler,
		/if \(sendRefused && !isInputDisabled\) explainRefusedSend\(\);/,
		"and the refusal that used to be silent says why, through the same call the key makes - withheld only where the key is silent too",
	);
});

test("the chip's clear control refuses with the composer it sits on", () => {
	/*
	 * A PATH THE REFUSAL'S OWN BASE NEWLY MADE REACHABLE (this branch's reconciling
	 * commit, on #308's `readOnly`): the chip is painted OVER the textarea, so while
	 * the refusal was `disabled` the whole region was inert and no control inside it
	 * could be pressed. `readOnly` keeps the box focusable, which makes the chip's
	 * `x` pressable in a state where every writer is refused - and it is a writer:
	 * it splices the marker out of the buffer through `applyCapture` and drops the
	 * payload the marker cites, which is a value only the operator can supply again.
	 *
	 * THREE PINS, because the halves fail differently. The CALL SITE is what any
	 * state can reach (a chip over a restored draft), so the gate has to be there;
	 * the layer must DRAW NOTHING for a nulled clear rather than a pressable control
	 * that does nothing; and the guard inside the handler is the half that holds if a
	 * future caller passes the handler through without the gate.
	 */
	const source = code(COMPOSER);
	assert.match(
		source,
		/onClear=\{isInputDisabled \? null : clearCredential\}/,
		"the chip layer is given no clear control while the composer refuses: the clear writes into the box and discards a value, so it answers to the same predicate as every other writer",
	);
	const layer = code(CHIP_LAYER);
	assert.match(
		layer,
		/onClear === null/,
		"and the layer draws no `x` for a chip whose clear is nulled, rather than a pressable control whose verb cannot run",
	);
	const from = source.indexOf("const clearCredential = useCallback(");
	assert.ok(from > -1, "the clear has to still be one `useCallback`");
	const handler = source.slice(
		from,
		source.indexOf("clearCitedCredential(", from),
	);
	assert.match(
		handler,
		/if \(isInputDisabled\) return;/,
		"and the handler asks the refusal itself, ahead of reading the payload it is about to destroy",
	);
});

test("the refused box says WHY, by pointing at the pane's own sentence", () => {
	/*
	 * UX round 1, U3: a screen reader in the refused box heard the value and
	 * "read-only, disabled" and never the reason - the pane's statement of the
	 * state is a `<p>` in the transcript with no programmatic tie to the control,
	 * and the placeholder that carries the short form is painted and announced
	 * only while the box is EMPTY, which is exactly the state this PR makes
	 * focusable and filled. The tie is a SHARED CONSTANT, because the two ends
	 * live in components that must not import each other.
	 */
	const source = code(COMPOSER);
	assert.match(
		source,
		/unavailable \? MISSING_SESSION_NOTICE_ID : null/,
		"the composer describes itself with the pane's refusal sentence while the pane is missing",
	);
	assert.match(
		source,
		/credentialNotice \? CREDENTIAL_NOTICE_ID : null/,
		"joined with the credential notice rather than replacing it: the two states can coincide",
	);

	/*
	 * NIT-2: these three read SOURCE, so they go through `code()` like the pins
	 * above — a commented copy of any of these tokens used to satisfy them.
	 */
	const notice = code(MISSING_NOTICE);
	const named = notice.match(
		/export const MISSING_SESSION_NOTICE_ID = "([^"]+)"/,
	);
	assert.ok(named, "the id has to be named once, in a leaf, for both ends");
	assert.match(
		code(TRANSCRIPT),
		/id=\{MISSING_SESSION_NOTICE_ID\}/,
		"and the transcript has to actually paint it on the sentence, or the reference resolves to nothing",
	);
	assert.ok(
		named[1].startsWith("lo-"),
		`the id stays in the app's namespace: ${named[1]}`,
	);
});

test("a refused box takes the caret from a gesture and not from an unprompted focus grab", () => {
	/*
	 * UX round 1, U4: the caret's destination used to depend on the DOOR - the
	 * palette's close-time restore hands it to the box (deliberately: the box
	 * holds the reader's words), while the composer's own mount self-focus bails
	 * on the refusal. Stated as a rule rather than left accidental: a
	 * GESTURE-DRIVEN restore may land in a box that refuses input, an UNPROMPTED
	 * grab may not. Both halves are pinned, because either one alone is the
	 * door-dependence again.
	 */
	const source = code(COMPOSER);
	assert.match(
		source,
		/if \(isInputDisabled \|\| dictating\) return;/,
		"the mount self-focus keeps its refusal gate: pulling the caret into a box the app has just declared inert is the silent steal, and it is what would take the caret out of the transcript when a refusal lands mid-read",
	);
	/*
	 * AND THE OPT-OUT MAY NOT SHORT-CIRCUIT THE DICTATION HAND-BACK (operator,
	 * 2026-10-08). The projects strip now passes `autoFocus={false}` because its
	 * composer is a secondary interaction on a long page - and the naive shape of
	 * that opt-out, a single `if (!autoFocus) return;` ahead of the rest, would
	 * leave the caret on the mic control when a take ends, where Enter re-triggers
	 * a recording instead of sending. The two spellings are pinned separately, so
	 * collapsing them into one arm fails here rather than in a browser.
	 */
	assert.match(
		source,
		/const dictationEnded = wasDictatingRef\.current && !dictating;/,
		"the end of a take has to stay an edge of its own, not a by-product of the host's answer",
	);
	assert.match(
		source,
		/if \(!autoFocus && !dictationEnded\) return;/,
		"and the opt-out may only skip the claim, never the hand-back",
	);
	assert.match(
		source,
		/wasDictatingRef\.current = dictating;/,
		"and the previous render's answer must be WRITTEN, not only compared: deleting this write leaves both strings above in place while the falling edge never fires on the next render, so the hand-back silently becomes dead code that only the behavioural arm can catch (agent review round 1, NIT-1)",
	);
	assert.match(
		code(CARET),
		/if \(!field \|\| field\.disabled\) return false;/,
		"and the gesture's hand-off still refuses only a DISABLED field - `readOnly` is not a bail, or the destination composer of every pick onto a missing conversation would be skipped in favour of the rail",
	);
});

test("the key handler refuses the keystroke BEFORE its Enter branch", () => {
	const source = code(COMPOSER);
	const from = source.indexOf("const handleComposerKeyDown = useCallback(");
	assert.ok(from > -1, "the composer's key handler is gone");
	const bodyEnd = source.indexOf("handleKeyDown(event);", from);
	const body = source.slice(from, bodyEnd);
	const guard = body.indexOf("if (isInputDisabled) return;");
	/*
	 * THE ENTER BRANCH, via the one predicate since S2. The handler no longer
	 * writes `event.key === "Enter"` — `sendKeyOf` is the branch — so the pin
	 * looks for the predicate call. The order the pin exists for is unchanged:
	 * the refusal stands before the branch that sends.
	 */
	const enter = body.indexOf("sendKeyOf(");
	assert.notEqual(
		guard,
		-1,
		"a readOnly textarea still fires keydown, so without this guard Enter submits from a box the app says refuses input",
	);
	assert.ok(
		enter > -1 && guard < enter,
		"the guard has to come first: after the Enter branch it is dead code",
	);
	/*
	 * And the guard's predicate is a DEPENDENCY of the handler, so a state change
	 * rebuilds it: a guard reading a value captured at first render refuses on the
	 * panel's first state and never again.
	 */
	const deps = source.slice(bodyEnd, source.indexOf("const ", bodyEnd));
	assert.match(deps, /isInputDisabled,/);
});

test("the refusal predicate is declared before the handler whose deps name it", () => {
	/*
	 * A dependency array is evaluated DURING the render that builds the handler,
	 * so a `const` declared below it is in the temporal dead zone and the whole
	 * component throws. The predicate is therefore hoisted deliberately, and a
	 * later tidy that moves it back beside the render that paints it has to
	 * come here.
	 *
	 * THE PREDICATE'S TERMS ARE PINNED HERE, because every door above answers to
	 * THIS expression and a term that moved out of it would leave the guards
	 * above refusing on a stale read. `unavailable` and `isBusy` are the base's
	 * two; `secretAnswerPending` is the secret ask's (`secretAnswer` on the
	 * props), and it is deliberately a TERM of this predicate rather than a
	 * fourth guard beside the others: the composer must refuse typing, paste,
	 * dictation, the slash popup, the chips and the form's own submit TOGETHER
	 * while a credential question waits, and that togetherness is exactly what
	 * this one expression buys (see the dedicated case below for why the box
	 * must not take the credential at all).
	 */
	const source = code(COMPOSER);
	/*
	 * ALL FOUR TERMS BY NAME. The fourth is the HOST's — the page's own blocked
	 * state arriving through the one prop-gated seam (`hostNotice.blocksInput`) —
	 * and it is a term of this predicate rather than a guard beside it for the
	 * same reason `secretAnswerPending` is: the box, the popups and the form's
	 * submit refuse together. Whitespace is tolerated because the declaration
	 * wraps; a MISSING term is not, and a regex that matched any expression
	 * would stop pinning the thing this case exists for.
	 */
	const declared = source.search(
		/const isInputDisabled =\s*unavailable\s*\|\|\s*isBusy\s*\|\|\s*secretAnswerPending\s*\|\|\s*Boolean\(hostNotice\?\.blocksInput\);/,
	);
	const handler = source.indexOf("const handleComposerKeyDown = useCallback(");
	assert.ok(declared > -1 && handler > -1);
	assert.ok(
		declared < handler,
		"`isInputDisabled` must be declared above the handler that lists it",
	);
});

test("the secret gate's term refuses the box, and the box points at the dock's field", () => {
	/*
	 * THE SECRET ASK'S CLOSURE, as the composer's half of it. A `secret: true`
	 * gate is answered from the dock's masked field
	 * (`trace/question-dock.tsx`), and THIS box must not be the credential's way
	 * in: in a real browser a `readOnly` textarea fires no `input` event at all,
	 * so `onChange` never runs and the draft write the hook performs inside it
	 * never happens — which is what keeps a credential out of the persisted
	 * draft store and the recall log, and out of clear text on screen while it
	 * is typed.
	 *
	 * The three pins below are the halves that can be asserted here: the term
	 * (derived from the prop, so only the page's own gate reading can turn it
	 * on), its membership in the ONE refusal predicate every writer and
	 * submitter already answers to, and the placeholder's own arm — read BEFORE
	 * `inputDisabled`'s, because "Agent is busy" over a parked secret question
	 * is false about the state and would leave the reader hunting for an input
	 * that is actually one card above. The browser half (no input event on a
	 * readOnly field; no keystroke taken) is a real-engine fact that neither
	 * jsdom nor this scan can see; `scripts/credential-composer.test.mjs`
	 * carries the jsdom-provable half of the state, and QA drives the engine.
	 */
	const source = code(COMPOSER);
	assert.match(
		source,
		/secretAnswer\?: boolean;/,
		"the prop is declared, so the page's reading has somewhere to land",
	);
	assert.match(
		source,
		/const secretAnswerPending = Boolean\(secretAnswer\);/,
		"the term is derived from the prop rather than read ad hoc",
	);
	assert.match(
		source,
		/const isInputDisabled =\s*unavailable\s*\|\|\s*isBusy\s*\|\|\s*secretAnswerPending\s*\|\|\s*Boolean\(hostNotice\?\.blocksInput\);/,
		"and it joins the one predicate every writer and submitter answers to — with the host's own term beside it",
	);
	assert.match(
		source,
		/composerPlaceholder\(\{[\s\S]{0,240}?secretAnswer: secretAnswerPending,\s*\n\s*inputDisabled: isInputDisabled,/,
		"the placeholder order hands the term to the sentence chooser ahead of the busy arm",
	);
	const placeholder = code(
		"src/renderer/src/shared/hooks/use-message-input.ts",
	);
	assert.match(
		placeholder,
		/if \(state\.secretAnswer\) return t\(COMPOSER_PLACEHOLDER\.secretAnswer\);/,
		"and the chooser itself reads it",
	);
	assert.ok(
		placeholder.indexOf("state.secretAnswer") <
			placeholder.indexOf("state.inputDisabled") &&
			placeholder.indexOf("state.inputDisabled") <
				placeholder.indexOf("state.awaitingAnswer"),
		"the secret arm sits after `unavailable` and before `inputDisabled`/`awaitingAnswer`",
	);
});

test("the contrast contract knows this state exists", () => {
	/*
	 * `AGENTS.md`: green output about a component nobody listed is not evidence
	 * about that component. So the row is pinned, AND the exemption the row
	 * depends on is pinned in the loop that consumes it - a listed row that
	 * silently asserts nothing is the same defect one level down.
	 */
	const source = contractSource();
	assert.match(
		source,
		/name: "composer \(read-only\)"/,
		"the read-only composer needs its own CONTROLS row",
	);
	assert.match(
		source,
		/name: "composer \(read-only\)"[\s\S]{0,400}?ink: "inkDisabled"/,
		"the row's ink is the floor-exempt disabled role - the state has to READ as a refusal",
	);
	assert.match(
		source,
		/!EXEMPT_INK\.has\(c\.ink\)/,
		"the CONTROLS loop has to honour the exempt ink, or the row above asserts nothing",
	);
});
