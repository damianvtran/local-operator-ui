import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { InlineProviderLogin } from "./inline-ui-parts";

/**
 * Reserves the card's hairline frame while the lazy host chunk or its census
 * queries settle, preventing a layout jump in the transcript. Deliberately free
 * of plugin/provider imports so the transcript bundle stays isolated.
 */
export function InlineProviderLoginPlaceholder({
	kind,
}: {
	kind: InlineProviderLogin["target"]["kind"];
}) {
	useI18nLocale();
	return (
		<section
			aria-busy="true"
			data-lo-inline-ui="provider-login"
			data-provider-login-placeholder=""
			className={cn(
				"@container/providerlogin min-h-[96px] min-w-0 rounded-md border border-hairline p-3 text-start",
			)}
		>
			<span className="sr-only">
				{kind === "mcp_plugin"
					? t("ui.plugins.loading")
					: t("ui.providers.provider_grid.loading_providers")}
			</span>
			<div
				aria-hidden="true"
				className={cn(
					"flex min-w-0 flex-col gap-3 @min-[400px]/providerlogin:flex-row @min-[400px]/providerlogin:items-center",
				)}
			>
				<div className="flex min-w-0 flex-1 items-start gap-3">
					<span className="size-8 shrink-0 rounded-md bg-elevated" />
					<div className="min-w-0 flex-1">
						<div className="h-4 w-28 max-w-full rounded bg-elevated" />
						<div className="mt-2 h-3.5 w-52 max-w-full rounded bg-elevated" />
						<div className="mt-2 h-3 w-24 max-w-full rounded bg-elevated" />
					</div>
				</div>
				<div className="self-start ps-11 @min-[400px]/providerlogin:self-center @min-[400px]/providerlogin:ps-0">
					<div className="h-9 w-24 rounded-md bg-elevated" />
				</div>
			</div>
		</section>
	);
}
