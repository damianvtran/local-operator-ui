/**
 * Whether the transcript column keeps its TOP anchor for the pane it is about
 * to paint.
 *
 * THE RULE, in one place because two files have to agree about it: a pane
 * showing a CACHED FRAGMENT (`PaintedConversation.complete` false) must not
 * top-anchor until it has applied history. The owner can answer with live
 * metadata before that; the connection's freshness doesn't place the rows. The
 * column's top anchor is `mb-auto` in a `flex-col-reverse` scroller, which
 * absorbs the scroller's leftover height so a conversation shorter than the pane
 * sits at the top; it resolves to zero the moment the content overflows. A
 * fragment under that anchor is pushed to the top, and the taller page that
 * replaces it overflows, so the margin disappears and every row drops to the
 * bottom in one frame. Measured on a built renderer: first visible row +200.6 px,
 * last row +212.6 px, 26/26 and 16/16 runs at 500/700 KB tool results, 0 px on
 * 120-350 KB results and on genuinely short conversations.
 *
 * A complete paint or a pane with no cached coverage claim keeps the normal
 * short-conversation anchor. The stream clears the claim with applied history.
 */
export function paintKeepsTopAnchor(complete?: boolean | null): boolean {
	return complete !== false;
}
