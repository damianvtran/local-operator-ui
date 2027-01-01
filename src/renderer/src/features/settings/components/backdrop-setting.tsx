import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useBackdrops } from "@shared/store/backdrops";
import { useSavedAppearance } from "@shared/themes/use-resolved-appearance";
import { Suspense, useState } from "react";
import {
	type BackdropTarget,
	resolveBackdrop,
} from "../../../../../shared/backdrops";
import { LazyBackdropDialog } from "./backdrop-dialog-lazy";

export function BackdropSetting() {
	const locale = useI18nLocale();
	const [open, setOpen] = useState<BackdropTarget>();
	const saved = useBackdrops();
	const { appearance, savedBase } = useSavedAppearance();
	const percent = new Intl.NumberFormat(locale, { style: "percent" });
	return (
		<div
			data-search-row="appearance.backdrops"
			data-search-terms={[
				t("ui.backdrops.description"),
				t("ui.backdrops.visibility"),
				t("ui.chat.header.new_chat"),
				t("ui.backdrops.chat"),
				t("ui.backdrops.off"),
				t("ui.backdrops.rain"),
				t("ui.backdrops.stars"),
				t("ui.backdrops.custom"),
			].join(" ")}
			className={cn("flex flex-wrap items-center gap-3")}
		>
			<div className={cn("min-w-48 flex-1")}>
				<h3 data-search-label="" className={cn("text-body text-ink")}>
					{t("ui.backdrops.title")}
				</h3>
				<p className={cn("mt-0.5 text-body-sm text-ink-muted")}>
					{t("ui.backdrops.description")}
				</p>
			</div>
			<Button
				type="button"
				data-search-control=""
				variant="secondary"
				aria-haspopup="dialog"
				onClick={() => setOpen("newChat")}
			>
				{t("ui.settings.appearance.editor.customize")}
			</Button>
			<div
				className={cn(
					"flex w-full flex-wrap items-center gap-2 text-body-sm text-ink-muted",
				)}
			>
				{t("ui.backdrops.visibility")}
				{(["newChat", "chat"] as const).map((target) => {
					const current = resolveBackdrop(
						saved,
						target,
						savedBase ?? appearance.themeName,
					);
					const label =
						target === "newChat"
							? t("ui.chat.header.new_chat")
							: t("ui.backdrops.chat");
					return (
						<Button
							key={target}
							type="button"
							size="sm"
							variant="secondary"
							aria-haspopup="dialog"
							onClick={() => setOpen(target)}
						>
							{label}
							<span className={cn("text-ink-muted tabular-nums")}>
								{current.source.kind === "none" || !current.opacity
									? t("ui.backdrops.off")
									: percent.format(current.opacity / 100)}
							</span>
						</Button>
					);
				})}
			</div>
			{open && (
				<Suspense fallback={null}>
					<LazyBackdropDialog
						initialTarget={open}
						onClose={() => setOpen(undefined)}
					/>
				</Suspense>
			)}
		</div>
	);
}
