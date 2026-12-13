import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { FC } from "react";
import { CATEGORY_ICON_MAP, categoryEntry } from "./agent-tags-and-categories";
type AgentCategoriesSidebarProps = {
	selectedCategory: string | null;
	onSelectCategory: (category: string | null) => void;
	categories: readonly string[];
};
// Never reshuffle categories when paging. Unknown categories follow the hub enum.
const ENUM_ORDER = Object.keys(CATEGORY_ICON_MAP);

const inRailOrder = (categories: readonly string[]) =>
	[...categories].sort((left, right) => {
		const a = ENUM_ORDER.indexOf(left);
		const b = ENUM_ORDER.indexOf(right);
		if (a !== -1 && b !== -1) return a - b;
		if (a !== -1) return -1;
		if (b !== -1) return 1;
		return left.localeCompare(right);
	});
export const AgentCategorySelect: FC<AgentCategoriesSidebarProps> = ({
	selectedCategory,
	onSelectCategory,
	categories,
}) => {
	// Subscribe without resetting the selected backend category filter.
	useI18nLocale();
	const offered = inRailOrder(
		selectedCategory && !categories.includes(selectedCategory)
			? [...categories, selectedCategory]
			: categories,
	);

	return (
		<Select
			value={selectedCategory === null ? "all" : `category:${selectedCategory}`}
			onValueChange={(value) =>
				onSelectCategory(
					value === "all" ? null : value.slice("category:".length),
				)
			}
		>
			<SelectTrigger
				className="w-auto max-w-full"
				aria-label={t("ui.hub.taxonomy.heading")}
				data-testid="agent-hub-category"
				data-tour-tag="agent-hub-category"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="all" data-testid="category-all">
					{t("ui.hub.taxonomy.all")}
				</SelectItem>
				{offered.map((key) => (
					<SelectItem
						key={key}
						value={`category:${key}`}
						data-testid={`category-${key}`}
					>
						{categoryEntry(key).label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
};
