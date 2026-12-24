/**
 * The subtle export cluster every inline data visual carries in its top-right
 * corner: revealed on hover and focus-within (and always on touch, where hover
 * does not exist), never shifting layout and never lifting — hover is a
 * colour step per the design contract.
 *
 * WHY SHARED. Charts (PNG image + Markdown data) and tables (Markdown, CSV,
 * JSON) expose the same affordance and the same feedback convention as the
 * shared `CopyButton`: the icon steps to a check for two seconds on success,
 * and a failure raises the app's error toast instead of silently copying
 * nothing.
 */
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import { Check, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

export type InlineVisualAction = {
	id: string;
	/** Accessible name and tooltip text (already localized). */
	label: string;
	icon: LucideIcon;
	run: () => Promise<void> | void;
	/** Toast text when `run` rejects; falls back to the shared copy failure. */
	failureMessage?: string;
	/** "none" skips the success check (for state-changing controls, not copies). */
	feedback?: "check" | "none";
};

/** A stateful toolbar control (e.g. the table search toggle), not a copy action. */
export type InlineVisualToggle = {
	id: string;
	label: string;
	icon: LucideIcon;
	pressed: boolean;
	onToggle: () => void;
};

export function InlineVisualToolbar({
	actions,
	toggles = [],
	className,
}: {
	actions: readonly InlineVisualAction[];
	toggles?: readonly InlineVisualToggle[];
	className?: string;
}) {
	useI18nLocale();
	const [copied, setCopied] = useState<string | null>(null);
	useEffect(() => {
		if (!copied) return undefined;
		const timer = setTimeout(() => setCopied(null), 2000);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<div
			data-lo-visual-toolbar=""
			className={cn(
				"pointer-events-none absolute end-0 top-0 z-10 flex items-center gap-0.5 rounded-sm bg-canvas/90 p-0.5 opacity-0 transition-opacity duration-[120ms] motion-reduce:transition-none",
				"focus-within:pointer-events-auto focus-within:opacity-100 group-hover/inline:pointer-events-auto group-hover/inline:opacity-100 group-focus-within/inline:pointer-events-auto group-focus-within/inline:opacity-100",
				"[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
				className,
			)}
		>
			{toggles.map((toggle) => {
				const Icon = toggle.icon;
				return (
					<Tooltip key={toggle.id} content={toggle.label}>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							data-lo-visual-toggle={toggle.id}
							aria-label={toggle.label}
							aria-pressed={toggle.pressed}
							className={toggle.pressed ? "bg-accent-wash text-ink" : undefined}
							onClick={toggle.onToggle}
						>
							<Icon aria-hidden="true" />
						</Button>
					</Tooltip>
				);
			})}
			{actions.map((action) => {
				const Icon = action.icon;
				const isCopied = copied === action.id;
				return (
					<Tooltip
						key={action.id}
						content={isCopied ? t("ui.common.actions.copied") : action.label}
					>
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							data-lo-visual-action={action.id}
							aria-label={
								isCopied ? t("ui.common.actions.copied") : action.label
							}
							onClick={async () => {
								try {
									await action.run();
									if (action.feedback !== "none") setCopied(action.id);
								} catch {
									showErrorToast(
										action.failureMessage ?? t("ui.common.actions.copy_failed"),
									);
								}
							}}
						>
							{isCopied ? (
								<Check aria-hidden="true" />
							) : (
								<Icon aria-hidden="true" />
							)}
						</Button>
					</Tooltip>
				);
			})}
		</div>
	);
}
