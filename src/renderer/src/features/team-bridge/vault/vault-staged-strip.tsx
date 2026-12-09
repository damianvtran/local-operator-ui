import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	ChevronRight,
	CreditCard,
	FileText,
	KeyRound,
	Lock,
	X,
} from "lucide-react";
import type { FC } from "react";
import type { VaultItemKind } from "../../../../../shared/team-bridge-contract";
import type { StagedVaultItem } from "./use-team-bridge-vault-items";
import {
	cleanOptionalVaultName,
	formatPaymentCardDisplayName,
	formatPaymentCardMaskedLast4,
	formatVaultItemDisplayName,
	normalizeVaultItemKind,
} from "./vault-pill-model";

function StagedKindIcon({ kind }: { kind?: VaultItemKind }) {
	if (kind === "payment_card") {
		return (
			<CreditCard
				size={15}
				aria-hidden="true"
				className="shrink-0 text-accent"
			/>
		);
	}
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
 * `TeamBridgeFilesStrip`. Bounded vertically (`max-h-36 overflow-y-auto`) so up
 * to 10 staged items never crush the transcript/thread pane, displays metadata
 * only (label + kind), exposes full truncated names via both `title` and native
 * `<details>` disclosure, and keeps a fixed action aria-label so untrusted
 * names never leak into accessible action names.
 */
export const TeamBridgeVaultStrip: FC<{
	items: readonly StagedVaultItem[];
	onRemove: (key: string) => void;
	disabled?: boolean;
}> = ({ items, onRemove, disabled = false }) => {
	useI18nLocale();
	if (items.length === 0) return null;
	const disambiguateUnnamed =
		items.filter((item) => cleanOptionalVaultName(item.name) === null).length >
		1;
	return (
		<div className="px-3.5 pt-2">
			<ul
				aria-label={t("ui.teamBridge.vault.staged.list_label")}
				data-vault-staged-strip=""
				className="flex max-h-36 flex-wrap gap-2 overflow-y-auto p-0.5 -m-0.5"
			>
				{items.map((item) => {
					const normalizedKind =
						item.kind !== undefined
							? normalizeVaultItemKind(item.kind)
							: undefined;
					const maskedLast4 =
						normalizedKind === "payment_card"
							? formatPaymentCardMaskedLast4(item.last4)
							: null;
					const displayName =
						normalizedKind === "payment_card"
							? formatPaymentCardDisplayName({
									name: item.name,
									itemId: item.item_id,
									disambiguateUnnamed,
									hasLast4: maskedLast4 !== null,
								})
							: formatVaultItemDisplayName({
									name: item.name,
									itemId: item.item_id,
									disambiguateUnnamed,
								});
					const chipTitle = maskedLast4
						? `${displayName} · ${maskedLast4}`
						: displayName;
					return (
						<li
							key={item.key}
							data-vault-staged-chip={item.item_id}
							className="flex max-w-64 min-w-0 items-center gap-2 rounded-md border border-control bg-sunken px-2.5 py-1.5"
						>
							<StagedKindIcon kind={normalizedKind} />
							<div className="min-w-0 flex-1">
								{/* Native disclosure + title so both pointer and keyboard readers
								    can inspect long shared-prefix names before sending.
								    D3: separator `·` sits OUTSIDE `dir="ltr"` so RTL keeps it
								    between name and `•••• last4`.
								    D7: `items-baseline` aligns 11px last4 with 13px name, and
								    `group-open/vault-name:flex-wrap` lets expanded long names
								    use the full chip width cleanly. */}
								<details className="group/vault-name">
									<summary className="flex min-h-5 cursor-pointer list-none items-baseline gap-1 rounded-sm focus-visible:-outline-offset-2! group-open/vault-name:flex-wrap [&::-webkit-details-marker]:hidden">
										<ChevronRight
											size={12}
											aria-hidden="true"
											className="shrink-0 self-center text-ink-muted group-open/vault-name:rotate-90"
										/>
										<bdi
											title={chipTitle}
											className="block min-w-0 flex-1 truncate text-body-sm font-medium text-ink leading-snug group-open/vault-name:basis-[calc(100%-1rem)] group-open/vault-name:whitespace-normal group-open/vault-name:break-words"
										>
											{displayName}
										</bdi>
										{maskedLast4 && (
											<>
												<span
													aria-hidden="true"
													data-vault-staged-sep=""
													className="shrink-0 text-meta-sm text-ink-muted leading-snug group-open/vault-name:hidden"
												>
													{"·"}
												</span>
												<span
													dir="ltr"
													data-vault-staged-last4={item.last4}
													className="shrink-0 font-mono text-meta-sm text-ink-muted tabular-nums leading-snug group-open/vault-name:ps-4"
												>
													{maskedLast4}
												</span>
											</>
										)}
									</summary>
								</details>
								{normalizedKind && (
									<span className="block truncate ps-4 text-meta-sm text-ink-muted leading-snug">
										{t("ui.teamBridge.vault.pill.kind", {
											kind: normalizedKind,
										})}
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
