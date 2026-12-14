import type { HubTeam } from "@shared/api/radient/types";

/**
 * The display name a hub listing paints for a hub KEY.
 *
 * ## Why this exists at all
 *
 * The hub's public documents carry NO label field: a published team or agent is
 * addressed by a lowercase key (`data-quality`, `content-writer`,
 * `mathematician`) and `name` is the only spelling the public wire has. Private
 * team listings may also supply their own catalogue label. Neither scope reads
 * this machine's labels, which can refer to unrelated teams with the same key.
 *
 * ## The derivation, copied from the core runtime
 *
 * `local_operator/display_labels.py` (`default_label`) splits the key on the
 * separators its grammar allows, up-cases each token's first character, and
 * keeps six common INITIALISMS upper-cased (`qa-tester` reading `Qa Tester` is
 * the defect that allowlist closes).
 *
 * ## The divergence from the core's composition, and why
 *
 * The core composes that derivation with a STORED label, and one of its arms
 * falls back to the raw key when the derived form differs from it only in case
 * (`mathematician` stays lowercase there). That arm exists to protect a LOCAL
 * row, whose key is the only spelling anybody ever chose and which has a label
 * field for the case a human does choose — inventing typography for it would be
 * noise.
 *
 * On the Hub, prefer the published label alone when available, otherwise use
 * the derived form even for single-word keys. A lowercase `content` sitting
 * between `Data Quality` and `Support Desk` reads as a defect.
 *
 * ## What "by name" means, because it is narrower than it looks
 *
 * Role slots (`qa-tester`, `manager`) keep their raw spelling even when their
 * keys match a team. Only references to teams in the same private catalogue
 * resolve to their labels. Alerts, confirmations and accessible names use the
 * same display form as the tile. A rename or collision still quotes both exact
 * spellings for comparison with `lop teams list`.
 */

/**
 * Tokens whose display form is upper-case rather than Title Case.
 *
 * Copied from `display_labels.DEFAULT_LABEL_INITIALISMS`, and it stays small
 * for that module's own reason: every entry is a bet on how a token reads, and
 * Title Case remains the rule.
 */
const INITIALISMS = new Set(["qa", "ai", "api", "tui", "ux", "ui"]);

/**
 * The separators the runtime's name grammar allows between tokens.
 *
 * The core matches these with `str.casefold()` where this uses
 * `toLowerCase()`; the two agree on every ASCII key the hub can publish and
 * diverge only outside it (`straße` casefolds to `strasse`), which is recorded
 * rather than papered over because this module's whole value is being the SAME
 * rule as the runtime's (agent review round 1, n1).
 */
const TOKEN_SEPARATORS = /[._-]+/g;

/**
 * A key or a query folded to the shape {@link hubDisplayName} produces.
 *
 * One spelling for searching: the display form separates tokens with spaces, so
 * a reader pasting the hub's own `data-quality` has to find it — normalising the
 * QUERY (rather than matching twice, once per spelling) is what lets the filter
 * read as one rule (agent review round 1, n2).
 */
export const normalizeHubKey = (text: string): string =>
	text.toLowerCase().replace(TOKEN_SEPARATORS, " ");

/**
 * The derived default for a key: `data-quality` -> `Data Quality`.
 *
 * Exported for the tests that pin it token for token against the runtime's
 * module; callers want {@link hubDisplayName}.
 */
export const deriveHubDisplayName = (key: string): string =>
	key
		.split(TOKEN_SEPARATORS)
		.filter(Boolean)
		.map((token) =>
			INITIALISMS.has(token.toLowerCase())
				? token.toUpperCase()
				: token.charAt(0).toUpperCase() + token.slice(1),
		)
		.join(" ");

/** Public listings and the fallback for older organization listings. */
export const hubDisplayName = (key: string): string =>
	deriveHubDisplayName(key);

/** Wire metadata is unvalidated. Never coerce malformed labels into visible text. */
export const orgTeamLabel = (label: unknown): string | undefined =>
	typeof label === "string" ? label.trim() || undefined : undefined;

export const orgTeamDisplayName = (
	team: Pick<HubTeam, "name" | "label">,
): string => orgTeamLabel(team.label) ?? hubDisplayName(team.name);
