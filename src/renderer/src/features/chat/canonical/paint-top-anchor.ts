/**
 * Whether the cached paint allows the transcript column to keep its top anchor.
 * The column also checks current history and render-window coverage.
 *
 * The cache rule: a pane
 * showing a CACHED FRAGMENT (`PaintedConversation.complete` false) must not
 * top-anchor until it has applied history. The owner can answer with live
 * metadata before that; the connection's freshness doesn't place the rows. In
 * the normal `flex-col` scroller, a short complete conversation naturally sits
 * at the top while a partial tail uses `mt-auto` to absorb leftover height and
 * sit at the bottom; `mt-auto` resolves to zero the moment the content
 * overflows. Without withholding top-anchoring on an incomplete fragment, the
 * fragment sits at the top and the taller page that replaces it overflows, so
 * every row drops to the bottom in one frame. Measured on a built renderer:
 * first visible row +200.6 px, last row +212.6 px, 26/26 and 16/16 runs at
 * 500/700 KB tool results, 0 px on 120-350 KB results and on genuinely short
 * conversations.
 *
 * A complete paint or no cached coverage claim leaves the choice to the pane.
 * The stream clears the claim with applied history.
 */
export function paintKeepsTopAnchor(complete?: boolean | null): boolean {
	return complete !== false;
}
