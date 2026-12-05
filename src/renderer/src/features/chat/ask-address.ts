/**
 * THE FULL ADDRESS OF AN ASK: origin / session / ask id.
 *
 * Core guarantees an ask id only WITHIN one session (four hex digits), so a bare
 * `ask_id` is not an identity: two conversations - or a mesh mirror and the local
 * index - can each hold an `a-0012`. Every lookup and handler that touches the
 * submission store therefore carries this address up to the row it acts on, and
 * only a surface that genuinely shows ONE conversation may fall back to the bare
 * id. Split into its own module so `ask-queue.ts` (which paints outcomes) and
 * `ask-submission-rows.ts` (which keys records) share one definition without a
 * cycle.
 */

/** The three fields an address is read from (a `PendingAsk` has all three). */
type AddressedRow = {
	origin?: unknown;
	ask_id: string;
	session_id?: string | null;
};

/**
 * The origin of every ask this app can answer today: the paired backend's own
 * index. A row that names another origin (a mesh mirror) keys under that name, so
 * two devices' `a-0001` in one session id space can never share a record.
 */
export const ASK_LOCAL_ORIGIN = "local";

export type AskSubmissionTarget = {
	origin: string;
	sessionId: string;
	askId: string;
};

export const askSubmissionKey = (target: AskSubmissionTarget): string =>
	JSON.stringify([target.origin, target.sessionId, target.askId]);

/** The origin a row belongs to, for the key above. */
export const askRowOrigin = (row: {
	origin?: unknown;
	[key: string]: unknown;
}): string =>
	typeof row.origin === "string" && row.origin.length > 0
		? row.origin
		: ASK_LOCAL_ORIGIN;

/** The store address of a row, for a surface that knows which session it reads. */
export const askSubmissionTarget = (
	row: { origin?: unknown; ask_id: string },
	sessionId: string,
): AskSubmissionTarget => ({
	origin: askRowOrigin(row),
	sessionId,
	askId: row.ask_id,
});

/**
 * The address a row carries ON ITS OWN, or `null` for a row that names no
 * session (a single conversation's frame, where the session is the context).
 */
export const askRowAddress = (row: AddressedRow): AskSubmissionTarget | null =>
	typeof row.session_id === "string" && row.session_id.length > 0
		? askSubmissionTarget(row, row.session_id)
		: null;

/**
 * The key an outcomes map holds a row's record under: the full address for a row
 * that names its session, the bare ask id otherwise. A cross-conversation surface
 * (the fleet pane) stores shared records under the first form only, so a record
 * can never be read by a different conversation's row that happens to share the
 * id; a single-conversation surface keeps the bare form it always had.
 */
export const askOutcomeKey = (row: AddressedRow): string => {
	const address = askRowAddress(row);
	return address === null ? row.ask_id : askSubmissionKey(address);
};

/**
 * One row's record out of an outcomes map: its full address first, then the bare
 * id (the single-conversation form, and the card's own not-yet-shared acts).
 */
export const askOutcomeOf = <T>(
	outcomes: Readonly<Record<string, T | undefined>> | undefined,
	row: AddressedRow,
): T | undefined => {
	if (outcomes === undefined) return undefined;
	const address = askRowAddress(row);
	if (address !== null) {
		const exact = outcomes[askSubmissionKey(address)];
		if (exact !== undefined) return exact;
	}
	return outcomes[row.ask_id];
};

/** The same lookup over a `Map` filed by `askOutcomeKey` (the fleet's conversation labels). */
export const askLabelOf = <T>(
	labels: ReadonlyMap<string, T>,
	row: AddressedRow,
): T | undefined => labels.get(askOutcomeKey(row)) ?? labels.get(row.ask_id);
