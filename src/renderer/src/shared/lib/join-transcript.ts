const TRAILING_SPACE = /\s$/;
const LEADING_SPACE = /^\s/;

/** Keep dictated words separate from the typed draft without normalizing any
 * whitespace the writer supplied. Thread replies need the same boundary rule
 * as chat, but not chat's input store or its global preferences. */
export const joinTranscript = (draft: string, text: string): string => {
	if (!text) return draft;
	if (!draft) return text;
	if (TRAILING_SPACE.test(draft) || LEADING_SPACE.test(text))
		return draft + text;
	return `${draft} ${text}`;
};
