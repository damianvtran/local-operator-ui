/**
 * @file settings-target.ts
 * @description
 * WHERE A REQUEST TO OPEN SETTINGS LANDS, as pure data (no React, no i18n, no
 * icons) so `node:test` can exercise every rule directly.
 *
 * ## Why this exists
 *
 * Settings used to be a route (`/settings?section=…&setting=…`), so every
 * entry point spoke in URLs and the page parsed `location.search`. Settings is
 * now a dialog over whatever view the operator is on (the route underneath
 * never changes), so an entry point asks the dialog store with a
 * `SettingsTarget` instead. The URL vocabulary is NOT retired:
 *
 *  - the palette, the slash pickers and the provider-error guidance still build
 *    `/settings…` strings (their tests pin those strings), and their executors
 *    hand them to `parseSettingsHref` instead of the router;
 *  - a stale `#/settings…` hash, a story or a capture rig that navigates to
 *    the old route is caught by the URL shim, which parses it here too.
 *
 * So this module is the ONE place a legacy section id becomes a panel id.
 *
 * ## Panels vs. legacy sections
 *
 * A PANEL is a rail destination in the dialog (one is shown at a time). A
 * legacy SECTION id is the old page's `?section=` value and is still the
 * `data-search-section` value on each block, because the settings search index
 * and its annotation tests are built on those ids. `LEGACY_SECTION_PANEL` maps
 * every section id (and every panel id, to itself) to the panel holding it.
 */

/*
 * NO IMPORTS, on purpose. Every entry point in the app reaches this module
 * through the dialog store, so anything it imported would ride into the
 * import graph of the voice controller, the Team Bridge page, the palette...
 * and into every test that bundles one of them with a stubbed `@shared/i18n`.
 * The one fact it needs from the settings tree - which section a registry key
 * renders in (`promoted-setting-sections.ts`, which reaches i18n and the sound
 * model) - is therefore PASSED IN (`sectionForKey` below) rather than imported.
 */

/** Every rail destination, in rail order. */
export const SETTINGS_PANEL_IDS = [
	"general",
	"appearance",
	"notifications",
	"voice",
	"shortcuts",
	"models",
	"instructions",
	"integrations",
	"agent-messages",
	"account",
	"computer",
	"advanced",
	"imports",
	"privacy",
	"about",
] as const;

export type SettingsPanelId = (typeof SETTINGS_PANEL_IDS)[number];

/** The panel Settings opens on when nothing names one. */
export const DEFAULT_SETTINGS_PANEL: SettingsPanelId = "general";

/**
 * What an entry point asks for. Every field is optional: `openSettings()` with
 * nothing reopens the last panel the operator looked at.
 */
export type SettingsTarget = {
	/** A panel id OR a legacy `?section=` id (resolved through the alias table). */
	panel?: string;
	/** In-memory only, never parsed from a URL: a member pressed Review on this offer. */
	guardReview?: {
		scope: string;
		tenant: string;
		approvalId: string | null;
		terminalProof?: string;
	};
	/** A registry key to reveal and focus (`?setting=`). */
	setting?: string;
	/** The Advanced (backend registry) filter text (`?filter=`). */
	filter?: string;
	/** A provider id to open in the Models panel's provider grid (`?provider=`). */
	provider?: string;
	/** The MCP argument, verbatim, for the Plugins panel (`?mcp=`). */
	mcp?: string;
	/** Use the home catalogue, not the last chat's workspace overlay. */
	mcpHome?: boolean;
};

/**
 * Legacy section id → panel id. Panel ids map to themselves so either spelling
 * resolves. Every `data-search-section` value the dialog renders MUST appear
 * here (pinned by `scripts/settings-target.test.mjs`), or a search jump to it
 * could not switch to the panel that holds it.
 */
export const LEGACY_SECTION_PANEL: Readonly<Record<string, SettingsPanelId>> = {
	...Object.fromEntries(SETTINGS_PANEL_IDS.map((id) => [id, id])),
	// The old page's section ids.
	speech: "voice",
	keyboard: "shortcuts",
	providers: "models",
	"search-providers": "models",
	"model-settings": "models",
	radient: "account",
	backend: "advanced",
	updates: "about",
	// Blocks that moved out of General into their own homes.
	"system-prompt": "instructions",
	configuration: "about",
	// Keep `integrations` as the internal ID for old links and the tour.
	plugins: "integrations",
};

/** The panel a legacy section (or panel) id lives in, or `null` if unknown. */
export function panelForSection(
	id: string | null | undefined,
): SettingsPanelId | null {
	if (!id) return null;
	return Object.prototype.hasOwnProperty.call(LEGACY_SECTION_PANEL, id)
		? (LEGACY_SECTION_PANEL[id] as SettingsPanelId)
		: null;
}

/**
 * Which panel a target lands on.
 *
 * Precedence follows how specific each field is: a `setting` key names one row
 * (its panel is decided by `PROMOTED_SETTING_SECTIONS`, the same map the
 * palette's per-key hint reads, so the two cannot disagree); then an explicit
 * `panel`; then `provider` (Models) and `mcp` (Integrations); a bare `filter`
 * only makes sense in Advanced. With none of those the last panel is kept.
 *
 * `visible` names the panels this build actually shows (agent messages and
 * privacy are conditional). A target that resolves to a hidden panel lands on
 * General, the same answer the old page gave a link to an absent section.
 */
export function resolveSettingsPanel(
	target: SettingsTarget | undefined,
	previous: SettingsPanelId,
	visible?: (id: SettingsPanelId) => boolean,
	/**
	 * The legacy section a registry key renders in. Defaults to `backend`
	 * (every key the page does not promote is an Advanced row); the app
	 * passes `sectionForSettingKey` through the store.
	 */
	sectionForKey: (key: string) => string = () => "backend",
): SettingsPanelId {
	const resolved = resolveRaw(target, previous, sectionForKey);
	if (visible && !visible(resolved)) return DEFAULT_SETTINGS_PANEL;
	return resolved;
}

function resolveRaw(
	target: SettingsTarget | undefined,
	previous: SettingsPanelId,
	sectionForKey: (key: string) => string,
): SettingsPanelId {
	if (!target) return previous;
	if (target.setting) {
		return panelForSection(sectionForKey(target.setting)) ?? "advanced";
	}
	if (target.panel) {
		return panelForSection(target.panel) ?? DEFAULT_SETTINGS_PANEL;
	}
	if (target.provider) return "models";
	if (target.mcp) return "integrations";
	if (target.filter) return "advanced";
	return previous;
}

/** The old route's path. Kept only for the shim and the string builders. */
export const SETTINGS_PATH = "/settings";

function splitHref(href: string): { pathname: string; search: string } {
	// A hash-router href may arrive with its `#`; the path is what follows it.
	const bare = href.startsWith("#") ? href.slice(1) : href;
	const queryAt = bare.indexOf("?");
	return queryAt === -1
		? { pathname: bare, search: "" }
		: { pathname: bare.slice(0, queryAt), search: bare.slice(queryAt) };
}

/** True when `href` points at the Settings route (with or without a query). */
export function isSettingsHref(href: string | null | undefined): boolean {
	if (typeof href !== "string") return false;
	const { pathname } = splitHref(href);
	return pathname === SETTINGS_PATH || pathname === "/plugins";
}

/**
 * A `/settings?…` href (or a bare `?…` search string) as a target. Unknown
 * params are ignored; empty values are dropped so `?filter=` means no filter.
 */
export function parseSettingsHref(href: string): SettingsTarget {
	const { pathname, search } = splitHref(href);
	const query = pathname.startsWith("?") ? pathname : search;
	const params = new URLSearchParams(query);
	const target: SettingsTarget = {};
	const section = pathname === "/plugins" ? "plugins" : params.get("section");
	if (section) target.panel = section;
	for (const key of ["setting", "filter", "provider", "mcp"] as const) {
		const value = params.get(key);
		if (value) target[key] = value;
	}
	return target;
}

/** The inverse of `parseSettingsHref`, for the shim's tests and stories. */
export function settingsHref(target: SettingsTarget = {}): string {
	const params = new URLSearchParams();
	if (target.panel) params.set("section", target.panel);
	for (const key of ["setting", "filter", "provider", "mcp"] as const) {
		const value = target[key];
		if (value) params.set(key, value);
	}
	const query = params.toString();
	return query ? `${SETTINGS_PATH}?${query}` : SETTINGS_PATH;
}
