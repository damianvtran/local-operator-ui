import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { FileText, KeyRound, Lock, X } from "lucide-react";
import type { FC } from "react";
import type { VaultItemKind } from "../../../../../shared/team-bridge-contract";
import type { StagedVaultItem } from "./use-team-bridge-vault-items";

function StagedKindIcon({ kind }: { kind?: VaultItemKind }) {
	if (kind === "api_key" || kind === "token") {
		return (
			<KeyRound size={15} aria-hidden="true" className="shrink-0 text-accent" />
		);
	}
	if (kind === "note") {
		return (
			<FileText size={15} aria-hidden="true" className="shrink-0 text-accent" />
		);
	}
	return <Lock size={15} aria-hidden="true" className="shrink-0 text-accent" />;
}

/**
 * Removable staged Vault item chips above the Team Bridge composer, mirroring
 * `TeamBridgeFilesStrip`. Displays metadata only (label + kind), never secret
 * material, and keeps a fixed action aria-label so untrusted names never leak
 * into accessible action names.
 */
export const TeamBridgeVaultStrip: FC<{
	items: readonly StagedVaultItem[];
	onRemove: (key: string) => void;
	disabled?: boolean;
}> = ({ items, onRemove, disabled = false }) => {
	useI18nLocale();
	if (items.length === 0) return null;
	return (
		<div className="px-3.5 pt-2">
			<ul
				aria-label={t("ui.teamBridge.vault.staged.list_label")}
				data-vault-staged-strip=""
				className="flex flex-wrap gap-2"
			>
				{items.map((item) => {
					const displayName =
						item.name?.trim() || t("ui.teamBridge.vault.pill.fallback_name");
					return (
						<li
							key={item.key}
							data-vault-staged-chip={item.item_id}
							className="flex max-w-64 min-w-0 items-center gap-2 rounded-md border border-control bg-sunken px-2.5 py-1.5"
						>
							<StagedKindIcon kind={item.kind} />
							<div className="min-w-0 flex-1">
								<bdi className="block truncate text-body-sm font-medium text-ink leading-tight">
									{displayName}
								</bdi>
								{item.kind && (
									<span className="block truncate text-meta-sm text-ink-muted leading-tight">
										{t("ui.teamBridge.vault.pill.kind", { kind: item.kind })}
									</span>
								)}
							</div>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								disabled={disabled}
								aria-label={t("ui.teamBridge.vault.staged.remove")}
								onClick={() => onRemove(item.key)}
							>
								<X size={14} aria-hidden="true" />
							</Button>
						</li>
					);
				})}
			</ul>
		</div>
	);
};
