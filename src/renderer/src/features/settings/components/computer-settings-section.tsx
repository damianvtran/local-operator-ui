/**
 * Settings -> Computer: OS permissions setup and user-managed app block list.
 *
 * Blanket access model: once the human grants OS permissions (Accessibility,
 * Screen Recording) to Local Operator Computer, agents can use any app on the
 * computer except apps explicitly blocked here and built-in non-overridable
 * protected security surfaces (password managers, Keychain, System Settings,
 * OS security/consent prompts, and password fields).
 *
 * Edits persist via main-process IPC (`getBlocklist` / `addBlockedApp` /
 * `removeBlockedApp`) to `<config_dir>/computer-use-policy.json` (0600) and
 * hot-reload immediately in the native Swift/Rust companions.
 */

import { Badge, Button, Input, Label } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Monitor, ShieldCheck } from "lucide-react";
import type { FC, FormEvent, RefObject } from "react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
	type ComputerAppEntry,
	type ComputerBlocklistMutationResult,
	isForbiddenComputerAppId,
	isHardDeniedComputerApp,
	normalizeComputerAppId,
	stripInvisibleFormatChars,
} from "../../../../../shared/computer-use";
import { ComputerPermissionHandoffCard } from "../../computer/components/computer-permission-handoff-card";
import { SettingsSection } from "./settings-section";

const MAX_SUGGESTIONS = 8;

export function resolveBlocklistErrorMessage(
	errorCode: string | null | undefined,
	context: "load" | "save" = "save",
): string {
	if (errorCode === "hard_denied_surface") {
		return t("ui.computer.settings.blocklist.error_hard_denied");
	}
	if (errorCode === "invalid_app_id" || errorCode === "policy_denied") {
		return t("ui.computer.settings.blocklist.error_invalid");
	}
	if (
		errorCode === "policy_corrupt" ||
		errorCode === "policy_symlink" ||
		errorCode === "policy_unreadable"
	) {
		return t("ui.computer.settings.blocklist.error_corrupt");
	}
	return context === "load"
		? t("ui.computer.settings.blocklist.error_load")
		: t("ui.computer.settings.blocklist.error_save");
}

/**
 * The form of a display name, or of what was typed, that the two are compared
 * in. Invisible format characters are removed from BOTH sides: WhatsApp's name
 * on macOS is `"\u200eWhatsApp"`, so without this typing `WhatsApp` matches
 * nothing, and the text is then stored as an app id that blocks no app. The
 * query is stripped as well so that pasting the name, mark included, still
 * finds the app instead of being refused as an invalid id.
 */
export function comparableAppText(text: string): string {
	return stripInvisibleFormatChars(text).trim().toLowerCase();
}

/** The available app whose display name is exactly `rawQuery`, if any. */
export function findAppByExactName(
	availableApps: readonly ComputerAppEntry[],
	rawQuery: string,
): ComputerAppEntry | undefined {
	const query = comparableAppText(rawQuery);
	if (query.length === 0) return undefined;
	return availableApps.find((app) => comparableAppText(app.name) === query);
}

export function filterAvailableBlocklistApps(
	availableApps: readonly ComputerAppEntry[],
	blockedSet: ReadonlySet<string>,
	rawQuery: string,
	limit = MAX_SUGGESTIONS,
): ComputerAppEntry[] {
	const query = comparableAppText(rawQuery);
	const results: ComputerAppEntry[] = [];
	for (const app of availableApps) {
		const normId = normalizeComputerAppId(app.appId);
		if (!normId || isHardDeniedComputerApp(normId)) continue;
		if (query.length === 0) {
			if (blockedSet.has(normId)) continue;
			results.push(app);
		} else if (
			comparableAppText(app.name).includes(query) ||
			normId.includes(query)
		) {
			results.push(app);
		}
		if (results.length >= limit) break;
	}
	return results;
}

export interface ComputerSettingsSectionProps {
	sectionRef?: RefObject<HTMLDivElement>;
}

export const ComputerSettingsSection: FC<ComputerSettingsSectionProps> = ({
	sectionRef,
}) => {
	useI18nLocale();
	const searchInputId = useId();
	const [blockedApps, setBlockedApps] = useState<string[]>([]);
	const [availableApps, setAvailableApps] = useState<ComputerAppEntry[]>([]);
	const [query, setQuery] = useState("");
	const [loading, setLoading] = useState(true);
	const [mutating, setMutating] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	const loadBlocklist = useCallback(async () => {
		const api = window.api?.computer;
		if (!api?.getBlocklist) {
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			const snap = await api.getBlocklist();
			setBlockedApps(Array.isArray(snap.blockedApps) ? snap.blockedApps : []);
			setAvailableApps(
				Array.isArray(snap.availableApps) ? snap.availableApps : [],
			);
			if (snap.error) {
				setErrorMessage(resolveBlocklistErrorMessage(snap.error, "load"));
			} else {
				setErrorMessage(null);
			}
		} catch {
			setErrorMessage(t("ui.computer.settings.blocklist.error_load"));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadBlocklist();
	}, [loadBlocklist]);

	const blockedSet = useMemo(
		() => new Set(blockedApps.map((id) => normalizeComputerAppId(id))),
		[blockedApps],
	);

	const availableByNormId = useMemo(() => {
		const map = new Map<string, ComputerAppEntry>();
		for (const entry of availableApps) {
			const key = normalizeComputerAppId(entry.appId);
			if (key && !map.has(key)) {
				map.set(key, entry);
			}
		}
		return map;
	}, [availableApps]);

	const matchingApps = useMemo(
		() => filterAvailableBlocklistApps(availableApps, blockedSet, query),
		[availableApps, blockedSet, query],
	);

	const trimmedQuery = query.trim();
	const normalizedQuery = normalizeComputerAppId(trimmedQuery);
	const exactNameMatch = useMemo(
		() => findAppByExactName(availableApps, query),
		[availableApps, query],
	);
	const resolvedSubmitAppId = exactNameMatch
		? normalizeComputerAppId(exactNameMatch.appId)
		: normalizedQuery;
	const canSubmitCustom =
		resolvedSubmitAppId.length > 0 && !blockedSet.has(resolvedSubmitAppId);

	const applyMutationResult = useCallback(
		(res: ComputerBlocklistMutationResult, clearQueryOnSuccess: boolean) => {
			if (Array.isArray(res.blockedApps)) {
				setBlockedApps(res.blockedApps);
			}
			if (res.ok) {
				setErrorMessage(null);
				if (clearQueryOnSuccess) {
					setQuery("");
				}
			} else {
				setErrorMessage(resolveBlocklistErrorMessage(res.errorCode));
			}
		},
		[],
	);

	const handleAddApp = async (targetAppId: string, clearQuery: boolean) => {
		const api = window.api?.computer;
		if (!api?.addBlockedApp || mutating) return;
		// The same rule main applies and core reads the file by; refusing here
		// only saves the round trip, main is what enforces it.
		if (isForbiddenComputerAppId(targetAppId)) {
			setErrorMessage(t("ui.computer.settings.blocklist.error_invalid"));
			return;
		}
		const normalized = normalizeComputerAppId(targetAppId);
		if (!normalized) {
			setErrorMessage(t("ui.computer.settings.blocklist.error_invalid"));
			return;
		}
		if (isHardDeniedComputerApp(normalized)) {
			setErrorMessage(t("ui.computer.settings.blocklist.error_hard_denied"));
			return;
		}
		setMutating(true);
		setErrorMessage(null);
		try {
			const res = await api.addBlockedApp(normalized);
			applyMutationResult(res, clearQuery);
		} catch {
			setErrorMessage(t("ui.computer.settings.blocklist.error_save"));
		} finally {
			setMutating(false);
		}
	};

	const handleRemoveApp = async (targetAppId: string) => {
		const api = window.api?.computer;
		if (!api?.removeBlockedApp || mutating) return;
		setMutating(true);
		setErrorMessage(null);
		try {
			const res = await api.removeBlockedApp(targetAppId);
			applyMutationResult(res, false);
		} catch {
			setErrorMessage(t("ui.computer.settings.blocklist.error_save"));
		} finally {
			setMutating(false);
		}
	};

	const handleFormSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (!trimmedQuery || mutating) return;
		// If the query matches one exact friendly app name, prefer its bundle ID.
		void handleAddApp(exactNameMatch?.appId ?? trimmedQuery, true);
	};

	return (
		<SettingsSection
			title={t("ui.settings.navigation.settings_dialog.panel.computer.label")}
			icon={Monitor}
			description={t(
				"ui.settings.navigation.settings_dialog.panel.computer.description",
			)}
			sectionRef={sectionRef}
			searchSection="computer"
			searchSectionLabel={t(
				"ui.settings.navigation.settings_dialog.panel.computer.label",
			)}
		>
			<div className="flex flex-col gap-6" data-computer-settings-section="">
				{/* Subsection 1: OS permissions setup */}
				<div
					data-search-row="computer.permissions"
					className="flex flex-col gap-3"
				>
					<div className="flex flex-col gap-1">
						<h3 className="text-heading text-ink">
							{t("ui.computer.settings.permissions.heading")}
						</h3>
						<p className="max-w-2xl text-body-sm text-ink-muted">
							{t("ui.computer.settings.permissions.description")}
						</p>
					</div>
					<ComputerPermissionHandoffCard
						requiredPermissions={["accessibility", "screen_recording"]}
					/>
				</div>

				{/* Subsection 2: User-managed app block list */}
				<div
					data-search-row="computer.blocklist"
					className="flex flex-col gap-4 border-t border-hairline pt-6"
				>
					<div className="flex flex-col gap-1">
						<h3 className="text-heading text-ink">
							{t("ui.computer.settings.blocklist.heading")}
						</h3>
						<p className="max-w-2xl text-body-sm text-ink-muted">
							{t("ui.computer.settings.blocklist.description")}
						</p>
					</div>

					<form
						onSubmit={handleFormSubmit}
						className="flex flex-col gap-2"
						data-computer-blocklist-form=""
					>
						<Label
							htmlFor={searchInputId}
							className="text-body-sm font-medium text-ink"
						>
							{t("ui.computer.settings.blocklist.search_label")}
						</Label>
						<div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
							<Input
								id={searchInputId}
								type="text"
								value={query}
								disabled={mutating}
								data-search-control=""
								data-computer-blocklist-input=""
								placeholder={t(
									"ui.computer.settings.blocklist.search_placeholder",
								)}
								className="min-w-0 flex-1"
								onChange={(event) => {
									setQuery(event.target.value);
									if (errorMessage) setErrorMessage(null);
								}}
							/>
							<Button
								type="submit"
								variant="primary"
								size="sm"
								data-computer-blocklist-add=""
								disabled={!canSubmitCustom || mutating}
								className="shrink-0"
							>
								{t("ui.computer.settings.blocklist.add_button")}
							</Button>
						</div>
					</form>

					{errorMessage && (
						<p
							role="alert"
							data-computer-blocklist-error=""
							className="min-w-0 text-meta text-danger [overflow-wrap:anywhere]"
						>
							{errorMessage}
						</p>
					)}

					{/* Searchable picker of running & installed apps */}
					{(matchingApps.length > 0 || trimmedQuery.length > 0) && (
						<div
							className="flex flex-col gap-1.5"
							data-computer-blocklist-suggestions=""
						>
							<p className="text-meta text-ink-dim">
								{t("ui.computer.settings.blocklist.suggestions_heading")}
							</p>
							{matchingApps.length > 0 ? (
								<ul className="max-h-56 divide-y divide-hairline overflow-y-auto rounded-lg border border-hairline bg-surface">
									{matchingApps.map((app) => {
										const normId = normalizeComputerAppId(app.appId);
										const isAlreadyBlocked = blockedSet.has(normId);
										return (
											<li
												key={normId}
												data-computer-blocklist-suggestion={normId}
												className="flex items-center justify-between gap-3 px-3 py-2"
											>
												<div className="flex min-w-0 flex-1 flex-col gap-0.5">
													<div className="flex min-w-0 items-center gap-2">
														<span className="truncate text-body-sm font-medium text-ink">
															{app.name}
														</span>
														{app.running && (
															<Badge variant="outline" className="shrink-0">
																{t(
																	"ui.computer.settings.blocklist.running_badge",
																)}
															</Badge>
														)}
													</div>
													<span
														dir="ltr"
														className="truncate font-mono text-meta text-ink-muted"
													>
														{app.appId}
													</span>
												</div>
												{isAlreadyBlocked ? (
													<Badge variant="outline" className="shrink-0">
														{t(
															"ui.computer.settings.blocklist.already_blocked",
														)}
													</Badge>
												) : (
													<Button
														type="button"
														variant="secondary"
														size="sm"
														disabled={mutating}
														aria-label={t(
															"ui.computer.settings.blocklist.block_aria",
															{ app: app.name },
														)}
														data-computer-blocklist-pick={normId}
														className="shrink-0"
														onClick={() => {
															void handleAddApp(app.appId, false);
														}}
													>
														{t("ui.computer.settings.blocklist.add_button")}
													</Button>
												)}
											</li>
										);
									})}
								</ul>
							) : (
								<p
									data-computer-blocklist-no-matches=""
									className="text-meta text-ink-muted"
								>
									{t("ui.computer.settings.blocklist.no_matches")}
								</p>
							)}
						</div>
					)}

					{/* Currently blocked apps list */}
					<div className="flex flex-col gap-2" data-computer-blocklist-list="">
						{loading ? (
							<p className="text-body-sm text-ink-muted">
								{t("ui.computer.settings.blocklist.loading")}
							</p>
						) : blockedApps.length === 0 ? (
							<div
								data-computer-blocklist-empty=""
								className="rounded-lg border border-hairline bg-sunken px-3.5 py-3 text-body-sm text-ink-muted"
							>
								{t("ui.computer.settings.blocklist.empty")}
							</div>
						) : (
							<ul className="divide-y divide-hairline rounded-lg border border-hairline bg-surface">
								{blockedApps.map((appId) => {
									const normId = normalizeComputerAppId(appId);
									const matched = availableByNormId.get(normId);
									const displayName = matched?.name ?? null;
									const ariaTarget = displayName ?? appId;
									return (
										<li
											key={normId}
											data-computer-blocklist-item={normId}
											className="flex items-center justify-between gap-3 px-3.5 py-2.5"
										>
											<div className="flex min-w-0 flex-1 flex-col gap-0.5">
												{displayName ? (
													<>
														<span className="truncate text-body-sm font-medium text-ink">
															{displayName}
														</span>
														<span
															dir="ltr"
															className="min-w-0 font-mono text-meta text-ink-muted [overflow-wrap:anywhere]"
														>
															{appId}
														</span>
													</>
												) : (
													<span
														dir="ltr"
														className="min-w-0 font-mono text-body-sm text-ink [overflow-wrap:anywhere]"
													>
														{appId}
													</span>
												)}
											</div>
											<Button
												type="button"
												variant="secondary"
												size="sm"
												disabled={mutating}
												aria-label={t(
													"ui.computer.settings.blocklist.remove_aria",
													{ app: ariaTarget },
												)}
												data-computer-blocklist-remove={normId}
												className="shrink-0"
												onClick={() => {
													void handleRemoveApp(appId);
												}}
											>
												{t("ui.computer.settings.blocklist.remove_button")}
											</Button>
										</li>
									);
								})}
							</ul>
						)}
					</div>

					{/* Quiet Always protected callout */}
					<div
						data-computer-blocklist-protected=""
						className={cn(
							"flex items-start gap-2.5 rounded-lg border border-hairline bg-sunken px-3.5 py-3",
						)}
					>
						<ShieldCheck
							size={16}
							className="mt-0.5 shrink-0 text-ink-dim"
							aria-hidden="true"
						/>
						<div className="flex min-w-0 flex-1 flex-col gap-0.5">
							<p className="text-body-sm font-medium text-ink">
								{t("ui.computer.settings.blocklist.protected_heading")}
							</p>
							<p className="text-meta text-ink-muted">
								{t("ui.computer.settings.blocklist.protected_description")}
							</p>
						</div>
					</div>
				</div>
			</div>
		</SettingsSection>
	);
};
