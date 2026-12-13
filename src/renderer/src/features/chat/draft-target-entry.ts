import type { ChatTarget } from "@shared/api/local-operator/profile-hooks";

type DraftTargets = Readonly<Record<string, { target?: ChatTarget }>>;
const ALTERNATE_SLOT = /^draft:alternate:\d+:/;
const stableKey = (target: ChatTarget) => `draft:${target.kind}:${target.name}`;

export function sameDraftTarget(
	left: ChatTarget | undefined,
	right: ChatTarget | undefined,
): boolean {
	return left?.kind === right?.kind && left?.name === right?.name;
}

/**
 * Find the slot opened by a team/agent row. A legacy stable key can outlive
 * its original recipient now that a draft keeps its identity when retargeted.
 * Reserve another slot rather than repurposing that draft or its older history
 * entries. Reopen that slot even if the original has since been cleared.
 */
export function targetDraftEntryKey(
	drafts: DraftTargets,
	target: ChatTarget,
): string {
	const stable = stableKey(target);
	if (sameDraftTarget(drafts[stable]?.target, target)) return stable;

	for (const [key, draft] of Object.entries(drafts)) {
		if (
			sameDraftTarget(draft.target, target) &&
			key.replace(ALTERNATE_SLOT, "draft:") === stable
		)
			return key;
	}
	if (!drafts[stable]) return stable;

	let index = 1;
	let key = `draft:alternate:${index}:${target.kind}:${target.name}`; // i18n: ignore persisted draft key, not UI copy
	while (drafts[key]) {
		index++;
		key = `draft:alternate:${index}:${target.kind}:${target.name}`;
	}
	return key;
}

/** UUIDs and misaddressed slots need their own sidebar row without a scan. */
export function isTargetDraftEntry(drafts: DraftTargets, key: string): boolean {
	const target = drafts[key]?.target;
	return (
		!!target &&
		key.replace(ALTERNATE_SLOT, "draft:") === stableKey(target) &&
		targetDraftEntryKey(drafts, target) === key
	);
}
