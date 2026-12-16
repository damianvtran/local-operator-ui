// Only resolve shipped artwork. The Hub supplies names and categories, never
// image URLs; Vite bundles just this directory for offline and private use.
const teamArt = new Set([
	"business-operations",
	"content",
	"data-quality",
	"data-science",
	"delivery-team",
	"engineering-platform",
	"financial-analysis",
	"investigations",
	"knowledge-work",
	"local-operator-development",
	"market-research",
	"marketing",
	"presentations",
	"product-design",
	"software-development",
	"support-desk",
]);
const skillArt = new Set([
	"browser-qa",
	"code-review",
	"data-analysis",
	"design-qa",
	"engineering-principles",
	"financial-analysis",
	"frontend-design",
	"responding-to-review",
	"scheduling",
	"skill-authoring",
	"systematic-debugging",
	"test-driven-development",
	"verification-before-completion",
	"writing",
]);
const categories = new Map(
	Object.entries({
		investment: "financial-analysis",
		accounting: "financial-analysis",
		healthcare: "brain",
		legal: "scales",
		software: "software-development",
		security: "verification-before-completion",
		role_play: "theatre",
		personal_assistance: "scheduling",
		education: "graduation",
		marketing: "megaphone",
		sales: "briefcase",
		research: "investigations",
		analysis: "data-analysis",
		management: "delivery-team",
		social_media: "camera",
		other: "globe",
	}),
);

export function hubArt(
	kind: "team" | "agent" | "skill",
	name: string,
	category?: string,
) {
	const key =
		(kind === "team" && teamArt.has(name)) ||
		(kind === "skill" && skillArt.has(name))
			? name
			: (categories.get(category ?? "") ??
				(kind === "team"
					? "briefcase"
					: kind === "skill"
						? "skill-authoring"
						: "globe"));
	return import.meta.url && new URL(`../art/${key}.webp`, import.meta.url).href;
}
