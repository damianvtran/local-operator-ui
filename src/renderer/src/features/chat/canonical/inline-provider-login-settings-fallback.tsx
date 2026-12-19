import { openSettings } from "@features/settings/settings-dialog-store";
import type { SettingsTarget } from "@features/settings/settings-target";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Plug, SlidersHorizontal } from "lucide-react";
import { useId } from "react";
import type { InlineProviderLogin } from "./inline-ui-parts";

export const providerLoginSettingsTarget = (
	kind: InlineProviderLogin["target"]["kind"],
): SettingsTarget =>
	kind === "mcp_plugin"
		? { panel: "integrations", mcpHome: true }
		: { panel: "models" };

/** Unknown or unsafe targets get a destination, never fabricated provider identity. */
export function InlineProviderLoginSettingsFallback({
	kind,
}: {
	kind: InlineProviderLogin["target"]["kind"];
}) {
	useI18nLocale();
	const titleId = useId();
	const descriptionId = useId();
	const integrations = kind === "mcp_plugin";
	const Icon = integrations ? Plug : SlidersHorizontal;
	return (
		<section
			aria-labelledby={titleId}
			aria-describedby={descriptionId}
			data-lo-inline-ui="provider-login"
			data-provider-login-fallback={kind}
			className={cn(
				"@container/providerlogin min-w-0 rounded-md border border-hairline p-3 text-start",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 flex-col gap-3 @min-[400px]/providerlogin:flex-row @min-[400px]/providerlogin:items-center",
				)}
			>
				<div className={cn("flex min-w-0 flex-1 items-start gap-3")}>
					<span
						aria-hidden="true"
						data-provider-login-icon=""
						className={cn("flex size-8 shrink-0 items-center justify-center")}
					>
						<Icon className="size-8 shrink-0 text-ink-muted" />
					</span>
					<div className="min-w-0 flex-1">
						<h3
							id={titleId}
							className={cn(
								"wrap-anywhere text-heading font-semibold text-ink",
							)}
						>
							{integrations
								? t("ui.settings.navigation.settings_sidebar.integrations")
								: t(
										"ui.settings.navigation.settings_dialog.panel.models.label",
									)}
						</h3>
						<p
							id={descriptionId}
							className={cn(
								"mt-1 wrap-anywhere text-body-sm leading-[1.6] text-ink-muted",
							)}
						>
							{integrations
								? t("ui.plugins.intro")
								: t(
										"ui.settings.navigation.settings_dialog.panel.models.description",
									)}
						</p>
					</div>
				</div>
				<div
					data-provider-login-action=""
					className={cn(
						"self-start ps-11 @min-[400px]/providerlogin:self-center @min-[400px]/providerlogin:ps-0",
					)}
				>
					<Button
						type="button"
						variant="outline"
						size="md"
						onClick={() => openSettings(providerLoginSettingsTarget(kind))}
						className={cn(
							"max-w-full whitespace-normal text-start focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2!",
						)}
					>
						{t("ui.chat.voice.open_settings")}
					</Button>
				</div>
			</div>
		</section>
	);
}
