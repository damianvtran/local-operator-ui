/**
 * THE STREAM NEGOTIATION FLAGS THIS APP LAST ANSWERED FOR ITSELF, so the click
 * path can ask for exactly what the pane is about to ask for.
 *
 * WHY THIS MODULE EXISTS, AND WHY IT IS NOT `desktop-api`'s MODULE STATE. A
 * stream subscription negotiates request flags, and every one of them is the
 * PROJECTION OF ONE ANSWER: the desktop capabilities read (`useDesktopCapabilities`
 * -> `features.*`, through `desktopFeatureEnabled`). Interactive chat panes derive
 * their flags from that same answer.
 *
 * The prewarm (`prewarmSessionStream`) has to send the same flags from the
 * CLICK's task, outside React, before the pane exists. It used to read them off
 * `lastNegotiation` - whatever the previous subscription happened to send - and
 * that is all-`false` until some subscription has already run. So on the FIRST
 * click after app start the prewarm asked for an undeclared stream while the pane
 * asked for a declared one, `takePrewarmedStream` refused (correctly), discarded
 * the connection and opened a second one - the whole benefit of the prewarm,
 * spent, plus a dropped stream nobody consumed. Measured in CI on this PR's own
 * native lane (run 42519743458, `model-uncertainty`): two click-time `/events`
 * attempts, 61 and 69, the first abandoned, and the case's snapshot held by the
 * first connection - `released canonical-sse was dropped/unconsumed`.
 *
 * THE RULE THIS MODULE ENFORCES: the prewarm's flags are the PANE'S flags, so
 * they are recorded from the capabilities answer where that answer ARRIVES
 * (`useDesktopCapabilities`'s query), not read back from an unrelated request.
 * A capability read that never arrived leaves this empty, and the prewarm then
 * asks undeclared - exactly what the pane passes when it has no answer either
 * (`desktopFeatureEnabled(undefined, ...)` is `false`), so the two still agree.
 *
 * WHY A LEAF MODULE. `desktop-hooks.ts` (the producer) imports `desktop-api.ts`
 * (for `desktopResult`), so `desktop-api.ts` cannot import the producer back
 * without a module cycle. This module imports neither and is imported by both,
 * which is the only direction that stays acyclic.
 */

/** The request flags a session-stream subscription negotiates. */
export type StreamCapabilityFlags = {
	openFrame: boolean;
	journalOrder: boolean;
	peerJournalSource: boolean;
	/** Unlike read-side query negotiation, a strict POST needs backend support. */
	inlineUi?: boolean;
	/** Dependent read opt-in; recorded only when the inline-ui gate is also true. */
	inlineUiProviderLogin?: boolean;
	/** `features.condensed_history >= 1`: server-projected collapsed spans + lazy expand. */
	condensedHistory?: boolean;
	/**
	 * Whether the connected server advertises `receipt_surface`: its
	 * `POST /v1/desktop/interactions/receipt` model accepts the optional
	 * `surface` label. Absent (an older server keeps `extra="forbid"`) means
	 * the renderer sends the receipt WITHOUT that field, exactly today's body,
	 * rather than a 422 that would drop the whole receipt.
	 */
	receiptSurface?: boolean;
	/**
	 * Whether the connected server advertises `receipt_kind`: its
	 * `POST /v1/desktop/interactions/receipt` model accepts the closed `kind`,
	 * the bounded `joinId` (settings-intent request UUID / answer intent id) and
	 * the `ackMs`/`confirmedMs` stamps. Absent (an older server keeps
	 * `extra="forbid"`) means the renderer sends NO pick/answer receipt at all
	 * -- today's exact open receipt and nothing new.
	 */
	receiptKind?: boolean;
};

let recorded: StreamCapabilityFlags | null = null;

/**
 * Record the flags implied by one capabilities answer.
 *
 * Called ONLY where that answer is produced (see this module's note), so a value
 * read here is an answer this app actually received rather than a guess about
 * what some request once sent. A later answer replaces an earlier one: the read
 * is re-negotiated on an interval precisely because the plane can open, shut or
 * be replaced, and the newest answer is the one the pane will derive from.
 *
 * `null` states that this app holds NO answer - the state before the first
 * capabilities read, and the state a cleared query cache returns to. Recorded as
 * `null` rather than as all-`false` so a reader can tell the two apart, and so a
 * test can isolate a case instead of inheriting the previous one's answer.
 */
export function recordStreamCapabilityFlags(
	flags: StreamCapabilityFlags | null,
): void {
	if (flags === null) {
		recorded = null;
		return;
	}
	recorded = {
		openFrame: flags.openFrame === true,
		journalOrder: flags.journalOrder === true,
		peerJournalSource: flags.peerJournalSource === true,
		...(flags.inlineUi === true ? { inlineUi: true } : {}),
		...(flags.inlineUi === true && flags.inlineUiProviderLogin === true
			? { inlineUiProviderLogin: true }
			: {}),
		...(flags.condensedHistory === true ? { condensedHistory: true } : {}),
		...(flags.receiptSurface === true ? { receiptSurface: true } : {}),
		...(flags.receiptKind === true ? { receiptKind: true } : {}),
	};
}

/**
 * Those flags, or `null` when this app has received no capabilities answer yet.
 *
 * `null` rather than all-`false` so a caller can tell "the answer says no" from
 * "there is no answer" - the prewarm treats both as "do not negotiate", but the
 * adoption diagnostic reports which one it was.
 */
export function recordedStreamCapabilityFlags(): StreamCapabilityFlags | null {
	return recorded;
}
