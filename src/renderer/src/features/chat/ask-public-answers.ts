/** Only a single public, authored answer is a chat message. In particular,
 * a missing option list is not an empty list: old receipts cannot distinguish
 * a typed answer from a button. Keep mixed/grouped replies on their card. */
export function typedAskAnswer(
	questions: readonly {
		id: string;
		question: string;
		secret?: boolean;
		options?: readonly { label: string }[];
	}[],
	answers: Record<string, string[]>,
): string | undefined {
	if (questions.length !== 1) return;
	const [question] = questions;
	const ids = Object.keys(answers);
	if (
		question.secret !== false ||
		!question.id ||
		!question.question?.trim() ||
		!Array.isArray(question.options) ||
		ids.length !== 1 ||
		ids[0] !== question.id
	)
		return;
	const values = answers[question.id];
	if (!Array.isArray(values) || values.length !== 1) return;
	const [text] = values;
	if (typeof text !== "string" || !text.trim()) return;
	for (const option of question.options) {
		if (typeof option?.label !== "string" || !option.label.trim()) return;
		if (option.label.trim() === text.trim()) return;
	}
	return text;
}

/** Core's credential key separator (`_credential_key_shape`): any non-alphanumeric. */
const KEY_SEPARATOR = /[^A-Za-z0-9]+/;

/** Derive only cells a surface may paint, copy, or hold as transcript records.
 * A submitted secret is the raw value; the owner writes only `[KEY]`. Normalize
 * at the view boundary as well so no renderer path trusts a secret-shaped cell. */
export const askPaintableAnswers = (
	questions: readonly { id: string; secret?: boolean }[],
	answers: Record<string, string[]>,
): Record<string, string[]> => {
	const secrets = new Set(
		questions.filter((question) => question.secret === true).map((q) => q.id),
	);
	return Object.fromEntries(
		Object.entries(answers).map(([id, cell]) => {
			if (!secrets.has(id)) return [id, [...cell]];
			const key = id
				.split(KEY_SEPARATOR)
				.filter(Boolean)
				.join("_")
				.toUpperCase();
			return [id, cell.length === 0 ? [] : [`[${key}]`]];
		}),
	);
};
