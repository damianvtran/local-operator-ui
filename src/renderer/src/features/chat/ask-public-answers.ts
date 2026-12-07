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
