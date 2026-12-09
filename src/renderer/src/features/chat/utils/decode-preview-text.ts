/** Text-only in-memory viewers never paint replacement bytes or embedded NULs. */
export function decodePreviewText(bytes: Uint8Array): string | null {
	if (bytes.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}
