import { pluginArtwork } from "@assets/plugin-logos";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useAppearanceIsDark } from "@shared/themes/use-resolved-appearance";
import { ExternalLink, Plug } from "lucide-react";
import type { ComponentPropsWithoutRef, Ref } from "react";
import type { DesktopPlugin } from "../../../../shared/desktop-control-contract";
import { pluginCategoryIcon } from "./plugins-icons";
import { pluginDescriptionKey, pluginDocsUrl } from "./plugins-model";

// Catalog and configured tiles wrap translated text without a fixed height.
export const wrapPluginAction =
	"h-auto min-h-7 max-w-full whitespace-normal break-words py-1 text-start";

export function localizedPluginSummary(id: string) {
	const key = pluginDescriptionKey(id);
	return key ? t(key) : undefined;
}

export function PluginDocsLink({
	plugin,
	compact = false,
	className,
}: { plugin: DesktopPlugin; compact?: boolean; className?: string }) {
	const docsUrl = pluginDocsUrl(plugin.docs_url);
	if (!docsUrl) return null;
	const label = t("ui.plugins.setup_instructions");
	return (
		<Button
			asChild
			variant="ghost"
			size={compact ? "icon-sm" : "sm"}
			className={cn(compact ? "-my-0.5 shrink-0" : wrapPluginAction, className)}
		>
			<a
				href={docsUrl}
				target="_blank"
				rel="noopener noreferrer"
				title={compact ? label : undefined}
				aria-label={compact ? `${label} ${plugin.name}` : undefined}
			>
				<ExternalLink aria-hidden="true" />
				{compact ? null : label}
			</a>
		</Button>
	);
}

function PluginMark({ plugin }: { plugin?: DesktopPlugin }) {
	const dark = useAppearanceIsDark();
	// Only discovery supplies a plugin. Never look up art using a configured
	// server's name, endpoint or other data that can be edited or imported.
	const src = plugin && pluginArtwork(plugin.id, dark ? "dark" : "light");
	const Icon = plugin ? pluginCategoryIcon(plugin) : Plug;
	return (
		<span
			aria-hidden="true"
			data-plugin-mark={src ? "image" : "neutral"}
			className="flex size-6 shrink-0 items-center justify-center"
		>
			{src ? (
				<img
					src={src}
					alt=""
					width={24}
					height={24}
					className="size-full object-contain"
				/>
			) : (
				<Icon className="size-5 text-ink-muted" />
			)}
		</span>
	);
}

export function PluginTile({
	plugin,
	showMark = true,
	tileRef,
	children,
	className,
	...props
}: ComponentPropsWithoutRef<"li"> & {
	plugin?: DesktopPlugin;
	/** Grouped accounts share the header visually, never its provider identity. */
	showMark?: boolean;
	tileRef?: Ref<HTMLLIElement>;
}) {
	return (
		<li
			ref={tileRef}
			data-plugin-id={plugin?.id}
			tabIndex={-1}
			className={cn(
				"flex min-w-0 items-start gap-3 border-hairline border-b py-4",
				className,
			)}
			{...props}
		>
			{showMark && <PluginMark plugin={plugin} />}
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</div>
		</li>
	);
}
