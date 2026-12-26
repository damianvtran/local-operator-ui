/**
 * The human-facing display label for a built-in starter role — never its wire id.
 *
 * WHY THIS MODULE EXISTS. A team member's `role`, a profile's `name`, a hub
 * slot's `role` and a subagent row's `agent_role` are MACHINE STRINGS: they are
 * saved to team definitions, matched by `effectiveFor` and `memberSignature`,
 * addressed by `onOpenAgent(name)` and `profiles.install`, and sent back to the
 * backend. Rendering them verbatim left French and Japanese screens printing
 * `coder` and `reviewer` beside localized chrome. Rendering `t()` into state or
 * onto the wire instead would corrupt every one of those contracts.
 *
 * So this module answers ONLY "what words does a person read for this row?" and
 * fails CLOSED on every doubt. Identity of a starter row requires BOTH:
 *
 *  1. an exact, case-sensitive lowercase seed slug (`SEED_ROLE_LABEL_KEYS`, own
 *     keys only so prototype names like `constructor` never match); AND
 *  2. provenance that says the row IS that seed (`source === "builtin"`, or
 *     `source === "installed"` whose `seed_origin` matches its own name), with
 *     `label` still equal to the shipped English title.
 *
 * Anything else — a custom upload named `coder`, a renamed install (`seed_origin`
 * dropped by the backend), a missing `source`, or a row the operator retitled via
 * `agent(op=update, label=...)` — renders its own `label`/`name` verbatim. User
 * data is never translated.
 *
 * `t()` is called INSIDE the helpers at call time, never captured at module
 * scope, so a locale switch changes the answer. React callers must subscribe via
 * `useI18nLocale()` so the component re-renders when that happens.
 */

import type { ReusableProfile } from "@shared/api/local-operator/profile-hooks";
import { t } from "@shared/i18n";
import type { WithoutParams } from "@shared/i18n";
import { localizeAidaDefaultName } from "@shared/i18n/aida-name";
import { bundledEnglish } from "../../../../../i18n/keys.gen";

/**
 * Canonical seed slug (the registry `name`, matching core `agent_seeds`) to its
 * display-label key in `ui.roles`. Hyphens become underscores in key segments,
 * following `ui.agents.descriptions`.
 *
 * `WithoutParams` guarantees each key exists AND takes no ICU parameters.
 */
export const SEED_ROLE_LABEL_KEYS = {
	aida: "ui.roles.aida",
	architect: "ui.roles.architect",
	coder: "ui.roles.coder",
	"copy-reviewer": "ui.roles.copy_reviewer",
	designer: "ui.roles.designer",
	librarian: "ui.roles.librarian",
	manager: "ui.roles.manager",
	"qa-tester": "ui.roles.qa_tester",
	reviewer: "ui.roles.reviewer",
	scout: "ui.roles.scout",
	"tui-designer": "ui.roles.tui_designer",
	"ux-reviewer": "ui.roles.ux_reviewer",
} as const satisfies Record<string, WithoutParams>;

/** The provenance fields `profileRoleLabel` needs from a registry row. */
export type RoleLabelProfile = {
	name: string;
	source?: string | null;
	seed_origin?: string | null;
	label?: string | null;
};

/**
 * Whether `profile` is still the pristine shipped seed it is named after.
 *
 * `builtin` rows come straight from the seed projection. `installed` rows are
 * only trusted when `seed_origin` names THIS row: the backend drops
 * `seed_origin` on rename, and an upload (`custom`) or absent `source` is never
 * shipped copy.
 */
function hasSeedProvenance(profile: RoleLabelProfile): boolean {
	return (
		profile.source === "builtin" ||
		(profile.source === "installed" &&
			typeof profile.seed_origin === "string" &&
			profile.seed_origin.toLowerCase() === profile.name.toLowerCase())
	);
}

/**
 * The text to PRINT for a profile row. Pure and non-reactive: callers inside
 * components subscribe with `useI18nLocale()`.
 *
 * `aidaName` is the optional persona name read by `useAidaDisplayName()`. A
 * custom persona name (`"Nova"`, `"Sarah"`) always wins for the `aida` seat, in
 * step with `displayNameFor` in `features/aida/use-aida-target.ts`, and a
 * default persona name keeps `localizeAidaDefaultName`'s native-script spelling
 * in `ar`/`ko`/`uk`.
 */
export function profileRoleLabel(
	profile: RoleLabelProfile,
	aidaName?: string,
): string {
	const customLabel = profile.label?.trim() ?? "";
	const fallback = customLabel || profile.name;
	// `Object.hasOwn` needs ES2022; renderer tsconfig lib is ES2020.
	if (
		!Object.prototype.hasOwnProperty.call(SEED_ROLE_LABEL_KEYS, profile.name)
	) {
		return fallback;
	}

	const key = (SEED_ROLE_LABEL_KEYS as Record<string, WithoutParams>)[
		profile.name
	];
	const normalizedAida = aidaName?.trim() ?? "";

	if (profile.name === "aida" && normalizedAida !== "") {
		const defaultAida = localizeAidaDefaultName("Aida");
		/* A non-default persona name is the operator's chosen name for her seat. */
		if (normalizedAida !== "Aida" && normalizedAida !== defaultAida) {
			return normalizedAida;
		}
	}

	if (!hasSeedProvenance(profile)) return fallback;
	if (customLabel && customLabel !== bundledEnglish[key]) return customLabel;

	if (profile.name === "aida") {
		/* Keep native-script default spelling when the default `Aida` came back. */
		return localizeAidaDefaultName(normalizedAida || t(key));
	}
	return t(key);
}

/**
 * The label a team roster may print for one member slot.
 *
 * `member.role` stays untouched on `member` itself. Nested teams (`kind:
 * "team"`) are operator-named and always literal. An agent slot is localized
 * only through a matching registry row's `profileRoleLabel` (matched by
 * case-insensitive `name`, because `teams.effective` and saved rosters may
 * differ in casing); a dangling slug with no matching row renders verbatim.
 */
export function teamMemberLabel(
	member: { role: string; kind?: string },
	agents: readonly ReusableProfile[] | undefined,
): string {
	if (member.kind === "team") return member.role;
	const needle = member.role.toLowerCase();
	const match = (agents ?? []).find((row) => row.name.toLowerCase() === needle);
	return match ? profileRoleLabel(match) : member.role;
}

/**
 * Hover tooltip for a team member's role label.
 *
 * Once a localized label is on screen, the raw slug alone in `title` leaves a
 * non-English reader hovering a clipped label unable to read its full localized
 * form. Follow `agents-page.tsx`'s `tooltipName` rule: `slug · label` when they
 * differ (so the addressable slug stays discoverable beside the localized text),
 * and the bare slug when they already match.
 */
export function teamMemberRoleTitle(
	member: { role: string; kind?: string },
	agents: readonly ReusableProfile[] | undefined,
): string {
	const label = teamMemberLabel(member, agents);
	return label !== member.role ? `${member.role} · ${label}` : member.role;
}

/**
 * Localized label for an exact built-in seed slug when the row carries NO
 * provenance (`SubagentRow.role` = raw `task(agent=...)` `agent_role`, or a
 * non-team hub roster slot), or `null` so the caller prints its raw string.
 *
 * DOCUMENTED EDGE TRADE-OFF: a historical `agent_role` string records only what
 * the caller passed to `task(agent=...)` — there is no `source`, `seed_origin`
 * or `label` to distinguish a pristine starter launch from a custom agent that
 * reused an exact seed slug, or from a run recorded before that role was
 * renamed. We accept resolving exact canonical slugs here because those twelve
 * slugs address the built-in seats on the wire anyway; case variants, renamed
 * slugs and anything outside the twelve stay literal via the `null` return.
 */
export function bareStarterRoleLabel(roleId: string): string | null {
	if (
		typeof roleId !== "string" ||
		!Object.prototype.hasOwnProperty.call(SEED_ROLE_LABEL_KEYS, roleId)
	) {
		return null;
	}
	return t(SEED_ROLE_LABEL_KEYS[roleId as keyof typeof SEED_ROLE_LABEL_KEYS]);
}
