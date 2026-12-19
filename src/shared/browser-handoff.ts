/** An ask can name an embedded tab's identity, but never its drive capability or a destination URL. */
export type BrowserHandoff = { surface: string; origin: string; key: string };

/** Which renderer surface may spend the reservation on layout. Never a URL. */
export type BrowserHandoffSlot = "canvas" | "route";

export type BrowserHandoffRequest = {
	sequence: number;
	slot: BrowserHandoffSlot;
	sessionId: string;
	proof: BrowserHandoff;
	expectedSelection: number;
	expectedFence: number;
	automatic: boolean;
	expiresAt?: number;
};

export type BrowserHandoffReservation = {
	sequence: number;
	slot: BrowserHandoffSlot;
	nonce: string;
};

/** Read-only correlation for page controls, NOT a navigation or permission grant. */
export type BrowserPresentationIdentity = {
	generation: number;
	tabId: number | null;
	origin: string | null;
};

const HANDOFF_KEY = /^[0-9a-f]+$/;

export function browserHandoffOrigin(url: string): string | null {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:"
			? parsed.origin
			: null;
	} catch {
		return null;
	}
}

export function parseBrowserHandoff(
	value: unknown,
): (BrowserHandoff & { tabId: number }) | null {
	if (typeof value !== "object" || value === null) return null;
	const { surface, origin, key } = value as Partial<BrowserHandoff>;
	if (typeof surface !== "string" || !surface.startsWith("ui:")) return null;
	const tabId = Number(surface.slice(3));
	// Round-trip rather than normalizing aliases like `ui:01`, `ui:+1`, a
	// suffixed nonce, or numbers that would lose precision at the IPC boundary.
	if (!Number.isSafeInteger(tabId) || tabId <= 0 || surface !== `ui:${tabId}`)
		return null;
	if (typeof origin !== "string" || browserHandoffOrigin(origin) !== origin)
		return null;
	if (typeof key !== "string" || key.length !== 64 || !HANDOFF_KEY.test(key))
		return null;
	return { surface, tabId, origin, key };
}
