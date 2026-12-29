import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Suspense, lazy, useState } from "react";

const BackdropDialog = lazy(async () => ({
	default: (await import("./backdrop-dialog")).BackdropDialog,
}));

export function BackdropSetting() {
	useI18nLocale();
	const [open, setOpen] = useState(false);
	return (
		<div
			data-search-row="appearance.backdrops"
			data-search-terms={[
				t("ui.backdrops.description"),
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
				onClick={() => setOpen(true)}
			>
				{t("ui.settings.appearance.editor.customize")}
			</Button>
			{open && (
				<Suspense fallback={null}>
					<BackdropDialog onClose={() => setOpen(false)} />
				</Suspense>
			)}
		</div>
	);
}
