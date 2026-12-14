import type { HubTeam, HubTeamRow } from "@shared/api/radient/types";
import { normalizeHubKey, orgTeamLabel } from "../display-name";

// These are public listing identities, not display names or publisher-supplied tags.
// Never fill a missing recommendation with a namesake or a different scope's row.
const RECOMMENDED_IDS = [
	"01d2117f-7b78-4687-bcca-249ff10c18ea", // Software development
	"0e24b36d-4520-428d-8840-64e3d031942d", // Knowledge work
	"4aa70138-52f0-4ea2-baac-21fe75e85011", // Delivery
	"c4997b8f-2110-4efd-a200-e33c1285b56d", // Content
];

export function publicTeamGroups(teams: HubTeamRow[]) {
	const other = new Map(teams.map((team) => [team.id, team]));
	const recommended: HubTeamRow[] = [];
	for (const id of RECOMMENDED_IDS) {
		const team = other.get(id);
		if (team) {
			recommended.push(team);
			other.delete(id);
		}
	}
	return [
		{ heading: "ui.hub.pages.teams.recommended", rows: recommended },
		{ heading: "ui.hub.pages.teams.more", rows: Array.from(other.values()) },
	] as const;
}

export function matchingTeams<T extends HubTeam>(
	teams: T[],
	search: string,
	scope: "org" | "public" = "public",
) {
	const query = normalizeHubKey(search.trim());
	return query
		? teams.filter((team) =>
				[
					team.name,
					scope === "org" && orgTeamLabel(team.label),
					team.description,
					team.manager,
					...team.members.map(({ role }) => role),
				].some((field) => field && normalizeHubKey(field).includes(query)),
			)
		: teams;
}
