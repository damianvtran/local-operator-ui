/**
 * Runtime bidi isolation for right-to-left catalogues.
 *
 * THE FAULT THIS REMOVES. In a `dir=rtl` paragraph (Urdu today) a Latin token
 * that begins with a neutral sigil paints with the sigil on the wrong side:
 * `/model` reads `model/`, `$name` reads `name$`, and a value-fed
 * `/move <path>` reads `<move <path/`; `⌘Z` reads `Z⌘`. The cause is the
 * Unicode bidi algorithm, not the text: a neutral (`/`, `$`, `<`, `⌘`) sitting
 * between RTL text (or the paragraph start) and a Latin letter resolves to the
 * embedding direction (rule N2), so the sigil lands on the RTL side. Measured
 * with `fribidi --rtl` by the ur translation audits
 * (`i18n/receipts/*-s3a-ur-*.json`, `*-s3b-ur-*.json`: UR-1, UR-1b, UR-2, B1-1,
 * B1-3, B1-4, B1-5).
 *
 * WHY IT IS FIXED HERE AND NOT IN THE CATALOGUE. The ur catalogue values are
 * gated against U+200E and U+2066-2069 (`scripts/i18n/ur-activation.test.mjs`)
 * so a translator never has to reason about invisible controls, and a sigil
 * that arrives inside a placeholder VALUE is not in the catalogue at all.
 * `translate()` is the one seam every message passes through, so the controls
 * are added there, only for a message that an RTL catalogue answered.
 *
 * THREE STEPS, ALL ONLY FOR AN RTL-ANSWERED MESSAGE:
 *
 * 1. `isolateArguments` wraps each string argument that is a Latin-led,
 *    code-ish token (a path, a command, a key chord, a name) in FSI...PDI
 *    (U+2068/U+2069), so its internal order is its own and its neighbours
 *    cannot reorder it. FSI, not LRI: the first strong character picks the
 *    direction, which is LTR for every value this selects.
 * 2. `isolateSigils` wraps a LITERAL `/`, `$` or `@` that opens a Latin word in
 *    LRI...PDI (U+2066/U+2069) when the nearest strong character before it is
 *    RTL or there is none. LRI and not the LRM the audits first proposed: an
 *    LRM at the start of a string is a strong LTR character and would flip a
 *    `dir=auto` container to LTR for the whole sentence, while an isolate is
 *    skipped by the first-strong scan. The same LRI precedent is
 *    `shared/i18n/isolate-ltr.ts`.
 * 3. `isolateNumberUnits` wraps a number and its Latin unit symbol (`10 MB`)
 *    in one LRI...PDI under the same gate, so the pair does not paint `MB 10`
 *    (see its own note below).
 *
 * LTR LOCALES ARE UNTOUCHED. `translate()` calls neither function unless the
 * catalogue that answered is RTL, so every en/fr/es/zh-CN/ru/vi/hi string is
 * byte-identical to before (pinned by `scripts/i18n/bidi-isolation.test.mjs`,
 * which renders every key of every LTR catalogue through both paths).
 */

import { TYPE } from "@formatjs/icu-messageformat-parser";
import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";

import { type TextDirection, textDirectionFor } from "./direction";
import { currentLocale } from "./locale";

const FSI = "\u2068";
const LRI = "\u2066";
const PDI = "\u2069";

/** Hebrew, Arabic, Syriac, Thaana, NKo, Arabic presentation forms, and the RTL supplementary blocks. */
const RTL_CHAR =
	/[\u0590-\u08FF\u200F\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** Any explicit bidi control: a value that already carries one is the caller's own isolation. */
const BIDI_CONTROL = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/**
 * A Latin letter, or one of the modifier-key glyphs a shortcut chord is spelled
 * with (`⌘ ⌃ ⌥ ⇧`). Digits alone are NOT enough: a bare number is neutral-safe
 * after RTL text and isolating every count would add controls that change
 * nothing.
 */
const LATIN_OR_KEYGLYPH = /[A-Za-z\u2318\u2303\u2325\u21E7]/;

/**
 * A currency symbol paired with digits (e.g. `$500.00`, `€49.00`, `£10.00`,
 * `¥500`) without an ISO Latin code. After RTL text, UBA Rule W2 promotes EN
 * digits to AN and breaks Rule W5 (ET+EN), flipping `$500.00` to `500.00$`
 * unless isolated (UR-1 / D3 on PR #2283).
 */
const CURRENCY_AMOUNT = /\p{Sc}.*\p{Nd}|\p{Nd}.*\p{Sc}/u;

/**
 * The argument names a message uses as a PLAIN `{name}` splice.
 *
 * Arguments that also drive `select`, `plural`, `number`, `date` or `time` are
 * excluded: `{hasCap, select, yes {...}}` matches the VALUE `"yes"`, and a value
 * wrapped in FSI would silently fall through to `other`. The walk descends into
 * select/plural options and tags because a plain `{cap}` inside a select branch
 * is the common case (`ui.chat.ask_queue.rail.open`).
 */
export function plainArgumentNames(
	ast: readonly MessageFormatElement[],
): Set<string> {
	const plain = new Set<string>();
	const structural = new Set<string>();
	const walk = (elements: readonly MessageFormatElement[]): void => {
		for (const element of elements) {
			switch (element.type) {
				case TYPE.argument:
					plain.add(element.value);
					break;
				case TYPE.number:
				case TYPE.date:
				case TYPE.time:
					structural.add(element.value);
					break;
				case TYPE.select:
				case TYPE.plural:
					structural.add(element.value);
					for (const option of Object.values(element.options)) {
						walk(option.value);
					}
					break;
				case TYPE.tag:
					walk(element.children);
					break;
				default:
					break;
			}
		}
	};
	walk(ast);
	for (const name of structural) plain.delete(name);
	return plain;
}

/** Whether a value is a Latin-led token or symbol+digit currency amount needing isolation in RTL copy. */
export function needsIsolation(value: string): boolean {
	return (
		value !== "" &&
		(LATIN_OR_KEYGLYPH.test(value) || CURRENCY_AMOUNT.test(value)) &&
		!RTL_CHAR.test(value) &&
		!BIDI_CONTROL.test(value)
	);
}

/**
 * `params` with each qualifying plain-splice string wrapped in FSI...PDI.
 * Non-string values (counts, dates) and everything not named in `names` pass
 * through by identity, so the plural/select machinery sees what it always saw.
 */
export function isolateArguments(
	params: Record<string, unknown>,
	names: ReadonlySet<string>,
): Record<string, unknown> {
	if (names.size === 0) return params;
	let wrapped: Record<string, unknown> | undefined;
	for (const name of names) {
		const value = params[name];
		if (typeof value === "string" && needsIsolation(value)) {
			wrapped ??= { ...params };
			wrapped[name] = `${FSI}${value}${PDI}`;
		}
	}
	return wrapped ?? params;
}

/** A sigil that opens a Latin command/variable/mention token. */
const SIGIL = /[/$@]/;

/**
 * A Latin word as a command, variable name or PATH: `goal`, `btw`,
 * `export-all`, `a.b`, `/Users/eren/Documents/image.png`, `@scope/pkg`.
 *
 * `/` and `:` belong in the separator class because ONE token must become ONE
 * isolate. A separator left out of this class splits the token into several
 * adjacent LRI runs, and adjacent isolates in an RTL paragraph are ordered
 * right-to-left: `/Users`, `/eren`, `/Documents`, `/image.png` painted
 * `/image.png/Documents/eren/Users` (review round 1, M1, on
 * `ui.canvas.insert_image_dialog.users_eren_documents_image_png`). A URL is
 * unaffected - `https` is a strong LTR character before the first `/`, so the
 * `lastStrong !== "L"` gate already skips it.
 */
const LATIN_WORD = /^[A-Za-z][A-Za-z0-9_]*(?:[/.:-][A-Za-z0-9_]+)*/;

/** A decimal digit, weak in the bidi algorithm even inside the Arabic block. */
const DIGIT = /\p{Nd}/u;

/** Any letter: strong, and left-to-right once `RTL_CHAR` has been ruled out. */
const LETTER = /\p{L}/u;

const isOpener = (char: string): boolean =>
	char === LRI || char === FSI || char === "\u2067";

/** Index just past the PDI that closes the isolate opened at `start`. */
function isolateEnd(text: string, start: number): number {
	let depth = 0;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index] as string;
		if (isOpener(char)) depth += 1;
		else if (char === PDI) {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
	}
	return text.length;
}

/**
 * Wrap each literal sigil-led Latin token that would paint reversed in LRI...PDI.
 *
 * A token qualifies when a `/`, `$` or `@` is followed by a Latin letter or by
 * an FSI/LRI-isolated value (`/{name}` after `isolateArguments`) AND the nearest
 * strong character before it, ignoring neutrals and ignoring the content of any
 * isolate (an isolate is one neutral to its surroundings), is RTL or absent. A
 * token after Latin text (`Enter /goal`) already resolves left-to-right and is
 * left alone, as are `https://host`, `a/b` and `TCP/IP`, so the output only
 * differs where the unmodified string was wrong.
 */
export function isolateSigils(text: string): string {
	let out = "";
	// null: no strong character yet, so the paragraph (RTL here) decides.
	let lastStrong: "L" | "R" | null = null;
	let index = 0;
	while (index < text.length) {
		const char = text[index] as string;
		if (isOpener(char)) {
			const end = isolateEnd(text, index);
			out += text.slice(index, end);
			index = end;
			continue;
		}
		if (SIGIL.test(char) && lastStrong !== "L") {
			const next = text[index + 1] ?? "";
			let end = -1;
			if (isOpener(next)) end = isolateEnd(text, index + 1);
			else {
				const word = LATIN_WORD.exec(text.slice(index + 1));
				if (word) end = index + 1 + word[0].length;
			}
			if (end !== -1) {
				out += `${LRI}${text.slice(index, end)}${PDI}`;
				index = end;
				continue;
			}
		}
		// Digits are weak even inside the Arabic block (U+0660-06F9): they never
		// decide which side a neutral falls on, so they are skipped like punctuation.
		if (DIGIT.test(char)) {
			/* weak */
		} else if (RTL_CHAR.test(char)) lastStrong = "R";
		else if (LETTER.test(char)) lastStrong = "L";
		out += char;
		index += 1;
	}
	return out;
}

/*
 * A NUMBER AND ITS LATIN UNIT (`10 MB`, `64 KB`, `{size} KiB`, `{height} px`).
 *
 * THE FAULT. After Urdu text a European digit run resolves as an Arabic number
 * (rule W2) and the Latin unit after it is its own LTR run, so the paragraph
 * orders the two right-to-left: the avatar hint's `زیادہ سے زیادہ 10 MB۔` painted
 * `MB 10` (design review on UI #1952; `fribidi --rtl` reproduces it). Neither
 * step above reaches it: the pair is LITERAL catalogue text, or a number
 * argument (never isolated, see `needsIsolation`) next to a literal unit.
 *
 * THE FIX: one LRI...PDI around the whole pair, so it is one left-to-right
 * token to its neighbours - the same one-token-one-isolate rule as a path.
 *
 * WHY AN ALLOWLIST OF UNITS rather than "any Latin word after a number": a
 * catalogue also says `1Password`, `4o` and `{count} PR`, and the defect is
 * specifically a measurement's symbol. These are the symbols the ur catalogues
 * actually carry after a number (KB, MB, KiB, MiB, px, measured by scanning
 * `src/i18n/catalogues/ur/*.json`) plus their siblings in the same family, so a
 * new size limit in GB is covered without a code change.
 *
 * Gated like `isolateSigils`: only when the nearest strong character before the
 * number is RTL or absent - after Latin text the pair already paints in order,
 * and leaving it alone keeps the output identical wherever it was not wrong.
 */
/*
 * A RANGE AND A SIGN ARE PART OF THE TOKEN (review round 1, R1-2): matching from
 * the last number alone isolated only `20 MB` in `10–20 MB` and left the `-` of
 * `-5 px` outside the isolate, so the range's first end and the sign still
 * resolved against the Urdu around them. The optional
 * sign and the optional `<number><dash>` prefix keep the whole measurement in
 * one LRI...PDI. Only an RTL-answered catalogue reaches this pass (see
 * `messages.ts`), so LTR output stays byte-identical.
 */
const SIGN = /[-+\u2212]/u;
const NUMBER_PART = String.raw`[-+\u2212]?\p{Nd}+(?:[.,\u066B\u066C]\p{Nd}+)*`;
const NUMBER_UNIT = new RegExp(
	String.raw`^${NUMBER_PART}(?:[ \u00A0\u202F]?[\u2013\u2212-][ \u00A0\u202F]?${NUMBER_PART})?[ \u00A0\u202F]?(?:[KMGTP]i?B|kB|B|px)(?![\p{L}\p{Nd}])`,
	"u",
);

/** Wrap each number + Latin unit pair that would paint reversed in LRI...PDI. */
export function isolateNumberUnits(text: string): string {
	let out = "";
	let lastStrong: "L" | "R" | null = null;
	let index = 0;
	while (index < text.length) {
		const char = text[index] as string;
		if (isOpener(char)) {
			const end = isolateEnd(text, index);
			out += text.slice(index, end);
			index = end;
			continue;
		}
		// A digit that continues a word or a number (`v2`, `1.5`) is not the
		// start of a measurement; only one that starts a token is tried.
		const previous = index > 0 ? (text[index - 1] as string) : "";
		// A sign opens a measurement only when a digit follows it (`-5 px`);
		// a dash before a space or a word is punctuation.
		const opensNumber =
			DIGIT.test(char) ||
			(SIGN.test(char) && DIGIT.test(text[index + 1] ?? ""));
		if (
			opensNumber &&
			lastStrong !== "L" &&
			!LETTER.test(previous) &&
			!DIGIT.test(previous)
		) {
			const pair = NUMBER_UNIT.exec(text.slice(index));
			if (pair) {
				out += `${LRI}${pair[0]}${PDI}`;
				index += pair[0].length;
				continue;
			}
		}
		if (DIGIT.test(char)) {
			/* weak */
		} else if (RTL_CHAR.test(char)) lastStrong = "R";
		else if (LETTER.test(char)) lastStrong = "L";
		out += char;
		index += 1;
	}
	return out;
}

/*
 * THE THIRD KIND OF STRING: one the CODE renders, with no catalogue value
 * anywhere in the path. A slash-command row paints `/{label}` as a literal in
 * JSX, so it never passes through `translate()` and neither step above can
 * reach it; the footer of that same panel paints `/help` from an ICU value and
 * is already correct, which is the tell that the row was the odd one out.
 *
 * WHY A WHOLE RUN AND NOT ONE ISOLATE PER TOKEN. `isolateSigils` decides token
 * by token, and its output is only right when the tokens are separated by
 * strong Latin text. The palette paints a RUN of them - the command word, then
 * its aliases joined by spaces - and ADJACENT ISOLATES IN AN RTL PARAGRAPH ARE
 * ORDERED RIGHT-TO-LEFT, so per-token wrapping reverses the run instead of
 * fixing it. Measured with fribidi 1.0.16 (`fribidi --rtl`): `/help /h` paints
 * `help /h/` bare, `/h /help` when each token carries its own isolate, and
 * `/help /h` when the run carries ONE. The run is the unit that reads as one
 * token to the user, which is the same reason a path is one isolate inside
 * `LATIN_WORD` above.
 */

/**
 * One isolate around a code-rendered sigil run (`/help`, `/help /h`).
 *
 * LRI, not FSI: the run is a command word by construction - always Latin - so
 * the first-strong scan has nothing to decide, and LRI states the intent. An
 * empty run is returned as it is rather than becoming a bare pair of controls.
 *
 * `dir` is the ACTIVE writing direction, and every other direction returns the
 * input by identity: the en source locale stays byte-identical to what it
 * painted before, which is what keeps `dir` out of the callers' business and
 * the LTR parity assertion in `rtl-code-tokens.test.mjs` true.
 */
export function isolateSigilRun(text: string, dir: TextDirection): string {
	return dir === "rtl" && text !== "" ? `${LRI}${text}${PDI}` : text;
}

/**
 * One isolate around a VALUE the app does not author - an ask's question, a
 * transcript payload - painted inside RTL copy.
 *
 * FSI, like the value step above and for the same reason: the app cannot know
 * whether the daemon's text is Latin or Arabic, so the value's own first strong
 * character has to decide. What this fixes is punctuation that BELONGS to the
 * value: a Latin question ending in `?` paints `?Which environment ...` in an
 * RTL paragraph (`fribidi --rtl`), because the `?` is a neutral resolving to
 * the paragraph's direction; inside the isolate it stays with the sentence.
 */
export function isolateValue(text: string, dir: TextDirection): string {
	return dir === "rtl" && text !== "" ? `${FSI}${text}${PDI}` : text;
}

/**
 * A formatted clock or date (`12:05 AM`, `2026-11-05 15:42:01`) painted as an
 * element of RTL copy, isolated in the LIVE locale's direction.
 *
 * WHY. Once the clock follows the locale (S16d) a Urdu window still prints a
 * Latin-digit stamp, and a bare `12:05 AM` in a `dir=rtl` row resolves the
 * trailing `AM` against the paragraph direction and paints `AM 12:05` (QA r1
 * Q1; the detected-update line and the resume meta jumble the same way). The
 * stamps in question are NOT arguments of `t()`, so `isolateArguments` never
 * sees them; each is wrapped here at its render site.
 *
 * LTR LOCALES ARE UNTOUCHED: `isolateValue` returns the input by identity for
 * every direction but `rtl`, so English and the six other LTR locales stay
 * byte-identical. It reads the locale at CALL time and does not subscribe; every
 * caller already re-renders on a language switch through `useI18nLocale()`.
 */
export function isolateClock(text: string): string {
	return isolateValue(text, textDirectionFor(currentLocale()));
}
