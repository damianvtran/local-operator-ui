/**
 * Stage A has no activation approval route. Core's legacy queue projects this
 * reserved field only for its Team Integrations activation question; other
 * Team Integration asks can use the same id without the field. Its presence
 * on that id is enough to deny, even if the payload is malformed. The value
 * is presentation data, never authority to route or approve an action.
 */
export function isDisabledActivationAsk(questions: unknown): boolean {
	return (
		Array.isArray(questions) &&
		questions.some(
			(question: unknown) =>
				typeof question === "object" &&
				question !== null &&
				"id" in question &&
				question.id === "team_integration" &&
				// The renderer targets ES2020, which does not declare Object.hasOwn.
				Object.prototype.hasOwnProperty.call(question, "activation_fallback"),
		)
	);
}
