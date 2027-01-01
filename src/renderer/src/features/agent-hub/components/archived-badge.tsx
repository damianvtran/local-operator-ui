import { Badge } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Archive } from "lucide-react";
import type React from "react";

/** Static marker for rows in the Archived view (and archived detail headers). */
export const ArchivedBadge: React.FC<{ className?: string }> = ({
	className,
}) => {
	useI18nLocale();
	return (
		<Badge
			variant="neutral"
			className={cn("gap-1", className)}
			data-testid="agent-hub-archived-badge"
		>
			<Archive aria-hidden="true" />
			{t("ui.hub.lifecycle.badge.archived")}
		</Badge>
	);
};
