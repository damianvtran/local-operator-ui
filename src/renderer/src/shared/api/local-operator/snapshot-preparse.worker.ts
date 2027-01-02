/**
 * Off-main snapshot parse: the prewarmed snapshot frame is the one large JSON
 * document the renderer parses before a switch paints, and parsing it on the
 * window thread is work the click task pays for. This worker does the single
 * `JSON.parse` (the same parser the window uses, so the parsed value is
 * identical) and returns the frame by structured clone, which the window
 * deserializes when the message lands - on the prewarm path that is before the
 * click, never in the switch commit.
 */
type PreparseRequest = { id: number; raw: string };

self.addEventListener("message", ({ data }: MessageEvent<PreparseRequest>) => {
	const { id, raw } = data;
	try {
		self.postMessage({ id, ok: true, frame: JSON.parse(raw) });
	} catch {
		// The inline path answers a malformed frame exactly as it always has.
		self.postMessage({ id, ok: false });
	}
});
