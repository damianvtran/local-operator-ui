import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type React from "react";

export type ArchivedFilterValue = "active" | "archived";

/**
 * The shared Active | Archived segmented control rendered on every Agent Hub
 * section. A segmented `aria-pressed` group like the scope chips, so the two
 * axes read as the same idiom; `data-testid` is `agent-hub-archived-<section>`.
 */
export const ArchivedFilter: React.FC<{
	section: string;
	value: ArchivedFilterValue;
	onChange: (value: ArchivedFilterValue) => void;
}> = ({ section, value, onChange }) => {
	useI18nLocale();
	return (
		<fieldset
			className="m-0 min-w-0 border-0 p-0"
			data-testid={`agent-hub-archived-${section}`}
		>
			<legend className="sr-only">{t("ui.hub.lifecycle.filter.legend")}</legend>
			<div
				data-glass-well=""
				className="flex flex-wrap gap-0.5 rounded-md bg-sunken p-0.5"
			>
				{(
					[
						{ value: "active", label: "ui.hub.lifecycle.filter.active" },
						{ value: "archived", label: "ui.hub.lifecycle.filter.archived" },
					] as const
				).map((option) => (
					<Button
						key={option.value}
						variant="ghost"
						size="sm"
						aria-pressed={value === option.value}
						onClick={() => onChange(option.value)}
						data-testid={`agent-hub-archived-${section}-${option.value}`}
						className={cn(
							value === option.value && "bg-surface text-ink hover:bg-surface",
						)}
					>
						{t(option.label)}
					</Button>
				))}
			</div>
		</fieldset>
	);
};
