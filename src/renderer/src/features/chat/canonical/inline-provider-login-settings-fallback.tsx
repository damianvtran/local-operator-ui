import { openSettings } from "@features/settings/settings-dialog-store";
import type { SettingsTarget } from "@features/settings/settings-target";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { Plug, SlidersHorizontal } from "lucide-react";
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
	const integrations = kind === "mcp_plugin";
	const Icon = integrations ? Plug : SlidersHorizontal;
	return (
		<section
			data-provider-login-fallback={kind}
			className={cn(
				"@container/providerlogin flex min-w-0 flex-col gap-3 rounded-md border border-hairline p-3 text-start @min-[400px]/providerlogin:flex-row @min-[400px]/providerlogin:items-center",
			)}
		>
			<Icon aria-hidden="true" className="size-8 shrink-0 text-ink-muted" />
			<div className="min-w-0 flex-1">
				<h3 className="text-heading font-semibold text-ink">
					{integrations
						? t("ui.settings.navigation.settings_sidebar.integrations")
						: t("ui.settings.navigation.settings_dialog.panel.models.label")}
				</h3>
				<p className="mt-1 wrap-anywhere text-body-sm leading-[1.6] text-ink-muted">
					{integrations
						? t("ui.plugins.intro")
						: t(
								"ui.settings.navigation.settings_dialog.panel.models.description",
							)}
				</p>
			</div>
			<Button
				type="button"
				variant="outline"
				size="md"
				onClick={() => openSettings(providerLoginSettingsTarget(kind))}
			>
				{t("ui.chat.voice.open_settings")}
			</Button>
		</section>
	);
}
