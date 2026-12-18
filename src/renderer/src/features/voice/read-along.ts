/**
 * THE READING HIGHLIGHT'S MAP: which part of the card's text each spoken piece is.
 *
 * The server speaks a summary in pieces (`/voice/text` `segments`: the first is
 * one sentence, the rest up to 200 characters; joined they equal the cleaned
 * text) and the page reports when each piece STARTS. The card shows the
 * paragraph as the agent wrote it, with its markdown, while the pieces are the
 * server's CLEANED words (emphasis marks dropped, a link reduced to its label,
 * code and URLs replaced by a short word). So the pieces cannot be cut out of the
 * card by length; they are FOUND in it, by their letters and digits alone.
 *
 * THE RULE: each piece's first letters and digits are searched for, in order,
 * in the card's letters and digits. A piece that opens with a word the card does
 * not have (a link or code spoken as a placeholder) is looked for by its first
 * word instead, but only past the letters the pieces before it have used. A
 * piece that still cannot be found (the truncation tail is not in the card at
 * all) gets no part of its own: the one before it keeps the stretch, so the
 * parts always tile the whole text and never overlap. Pure and cheap: no timing, no estimate, no network.
 *
 * `null` means "draw no highlight": fewer than two pieces (nothing to move
 * between), or a text the pieces do not appear in at all.
 */

/** One stretch of the card, in the order it is read. */
export type ReadPart = {
	/** The words, without the whitespace that follows them. */
	text: string;
	/** The whitespace after the words, left unstyled so a wash never ends in a gap. */
	gap: string;
};

export type ReadAlong = {
	parts: ReadPart[];
	/** Which part each piece starts in (several pieces can share one part). */
	partOfPiece: number[];
};

/** Letters and digits long enough to find a piece without matching an earlier one. */
const PROBE = 24;
const WORD = /[\p{L}\p{N}]/u;
const FIRST_WORD = /[\p{L}\p{N}]+/u;
/** A first word shorter than this is too common to find a piece by. */
const MIN_WORD = 3;
/**
 * How much of the letters before a piece must have gone by before its first word
 * is looked for: the card holds at least this share of what the server cleaned
 * (a URL spoken as "link" is shorter, code spoken as a phrase can be longer).
 */
const SLACK = 0.7;

/**
 * Scripts written without spaces: the server cuts their text at its 200
 * character limit, so a piece can begin in the middle of a run of letters.
 */
const UNSPACED =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Whether the card's character at `index` starts a word: the one before it is
 * not a letter or digit (so "so it works" is not found inside "also it works"),
 * or either side is a script with no spaces, where any place can start a piece.
 */
function beginsWord(display: string, index: number): boolean {
	if (index === 0) return true;
	const before = display.charAt(index - 1);
	if (!WORD.test(before)) return true;
	const here = String.fromCodePoint(display.codePointAt(index) ?? 0);
	return UNSPACED.test(before) || UNSPACED.test(here);
}

/** The first run of letters and digits of `text`, folded the way `lettersOf` does. */
function firstWord(text: string): string {
	const match = text.match(FIRST_WORD);
	return match ? lettersOf(match[0]).folded : "";
}

function lettersOf(text: string): { folded: string; at: number[] } {
	let folded = "";
	const at: number[] = [];
	let i = 0;
	for (const char of text) {
		if (WORD.test(char)) {
			const lower = char.toLowerCase();
			folded += lower;
			// One entry per UTF-16 unit of `lower`, so `folded.indexOf` maps back.
			for (let k = 0; k < lower.length; k += 1) at.push(i);
		}
		i += char.length;
	}
	return { folded, at };
}

export function readAlong(
	display: string,
	pieces: readonly string[],
): ReadAlong | null {
	if (pieces.length < 2 || display === "") return null;
	const shown = lettersOf(display);
	/** The first match of `needle` from `from` that begins a word of the card. */
	const findWord = (needle: string, from: number): number => {
		let at = shown.folded.indexOf(needle, from);
		while (at >= 0 && !beginsWord(display, shown.at[at] ?? 0))
			at = shown.folded.indexOf(needle, at + 1);
		return at;
	};
	const starts: (number | null)[] = [0];
	// The last piece that was found: where it began in the card's letters, and
	// how many letters the pieces from it up to (not including) the next hold.
	let anchor = 0;
	let since = lettersOf(pieces[0] ?? "").folded.length;
	let found = 0;
	for (let k = 1; k < pieces.length; k += 1) {
		const own = lettersOf(pieces[k] ?? "").folded;
		// Never inside the stretch the pieces before it have not used up: a short
		// piece that repeats a phrase from the one before would match there.
		const from = Math.max(anchor + 1, anchor + Math.floor(since * SLACK));
		let hit = own === "" ? -1 : findWord(own.slice(0, PROBE), from);
		if (hit < 0 && own !== "") {
			// The piece opens with a word the card does not have (a link or code
			// the server spoke as a placeholder): look for its first word instead.
			const word = firstWord(pieces[k] ?? "");
			if (word.length >= MIN_WORD) hit = findWord(word, from);
		}
		if (hit < 0) {
			starts.push(null);
			since += own.length;
			continue;
		}
		starts.push(shown.at[hit] ?? null);
		anchor = hit;
		since = own.length;
		found += 1;
	}
	// Nothing after the first piece was found: the card is not these words.
	if (found === 0) return null;
	const bounds: number[] = [];
	const partOfPiece: number[] = [];
	for (const start of starts) {
		if (
			start !== null &&
			(bounds.length === 0 || start > bounds[bounds.length - 1])
		)
			bounds.push(start);
		partOfPiece.push(Math.max(0, bounds.length - 1));
	}
	if (bounds.length < 2) return null;
	bounds[0] = 0;
	const parts: ReadPart[] = bounds.map((from, n) => {
		const slice = display.slice(from, bounds[n + 1] ?? display.length);
		const text = slice.trimEnd();
		return { text, gap: slice.slice(text.length) };
	});
	return { parts, partOfPiece };
}

/** What a part is doing now: already read, being read, or still to come. */
export type ReadState = "done" | "now" | "next";

/** The state of one part when piece `index` is the one playing (-1: none yet). */
export function readStateOf(
	map: ReadAlong,
	part: number,
	index: number,
): ReadState {
	if (index < 0) return "next";
	const current =
		map.partOfPiece[Math.min(index, map.partOfPiece.length - 1)] ?? 0;
	return part < current ? "done" : part === current ? "now" : "next";
}
