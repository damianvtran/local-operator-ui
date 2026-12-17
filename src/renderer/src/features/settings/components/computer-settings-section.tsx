/**
 * Settings -> Computer: OS permissions setup and user-managed app block list.
 *
 * After system permission setup (Screen Recording is optional for
 * screenshots), agents can use any app on the
 * computer except apps explicitly blocked here and built-in non-overridable
 * protected security surfaces (password managers, Keychain, System Settings,
 * OS security/consent prompts, and password fields).
 *
 * Edits persist via main-process IPC (`getBlocklist` / `addBlockedApp` /
 * `removeBlockedApp`) to `<config_dir>/computer-use-policy.json` (0600) and
 * hot-reload immediately in the native Swift/Rust companions.
 */

import { Badge, Button, Input, Label, Table } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Monitor, ShieldCheck } from "lucide-react";
import type { FC, RefObject } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
	type ComputerAppEntry,
	type ComputerBlocklistSnapshot,
	computerAppIdMatchForms,
	isForbiddenComputerAppId,
	isHardDeniedComputerApp,
	normalizeComputerAppId,
	stripInvisibleFormatChars,
} from "../../../../../shared/computer-use";
import { ComputerPermissionHandoffCard } from "../../computer/components/computer-permission-handoff-card";
import { SettingsSection } from "./settings-section";

const MAX_SUGGESTIONS = 8;
// The combobox and its interactive table must advertise the same popup type.
const PICKER_ROLE = "grid";
const CUSTOM_APP_ID = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+$/u;

export function resolveBlocklistErrorMessage(
	errorCode: string | null | undefined,
	context: "load" | "save" = "save",
): string {
	if (errorCode === "hard_denied_surface") {
		return t("ui.computer.settings.blocklist.error_hard_denied");
	}
	if (errorCode === "invalid_app_id") {
		return t("ui.computer.settings.blocklist.error_invalid");
	}
	if (
		errorCode === "policy_denied" ||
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
	const hits = availableApps.filter(
		(app) => comparableAppText(app.name) === query,
	);
	return hits.length === 1 ? hits[0] : undefined;
}

export function filterAvailableBlocklistApps(
	availableApps: readonly ComputerAppEntry[],
	_blockedSet: ReadonlySet<string>,
	rawQuery: string,
	limit = MAX_SUGGESTIONS,
): ComputerAppEntry[] {
	const query = comparableAppText(rawQuery);
	if (!query) return [];
	const results: ComputerAppEntry[] = [];
	for (const app of availableApps) {
		const id = normalizeComputerAppId(app.appId);
		if (!id || isForbiddenComputerAppId(app.appId)) continue;
		if (comparableAppText(app.name).includes(query) || id.includes(query))
			results.push(app);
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
	const resultsId = useId();
	const customId = useId();
	const [snapshot, setSnapshot] = useState<ComputerBlocklistSnapshot | null>(
		null,
	);
	const [query, setQuery] = useState("");
	const [custom, setCustom] = useState("");
	const [expanded, setExpanded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [confirmReset, setConfirmReset] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const [resetDone, setResetDone] = useState(false);
	const focusSearch = useRef(false);
	const search = useRef<HTMLInputElement>(null);
	const rows = useRef<HTMLUListElement>(null);
	const {
		blockedApps = [],
		availableApps = [],
		hardDeniedApps = [],
	} = snapshot ?? {};
	const hasInvalid = blockedApps.some(isForbiddenComputerAppId);
	const paused = hasInvalid || Boolean(snapshot?.error);
	const blocked = new Set(blockedApps.flatMap(computerAppIdMatchForms));
	const protectedIds = new Set(hardDeniedApps.flatMap(computerAppIdMatchForms));
	const isProtected = (id: string) =>
		isHardDeniedComputerApp(id) ||
		computerAppIdMatchForms(id).some((form) => protectedIds.has(form));
	const isBlocked = (id: string) =>
		computerAppIdMatchForms(id).some((form) => blocked.has(form));
	const matches = filterAvailableBlocklistApps(availableApps, blocked, query);
	const exact = findAppByExactName(availableApps, query);
	const showResults = Boolean(comparableAppText(query));
	const canAdd = exact && !isProtected(exact.appId) && !isBlocked(exact.appId);
	const byId = new Map(
		availableApps.map((app) => [normalizeComputerAppId(app.appId), app]),
	);
	const duplicateName = (app: ComputerAppEntry) =>
		!findAppByExactName(availableApps, app.name);

	const reload = useCallback(async (refused?: string) => {
		setBusy(true);
		setError(null);
		setConfirmReset(false);
		try {
			const next = await window.api.computer.getBlocklist();
			if (!Array.isArray(next?.blockedApps)) throw new Error();
			// A policy refusal is persistent even if a subsequent read races
			// with a different service state. Only a deliberate retry clears it.
			setSnapshot(refused && !next.error ? { ...next, error: refused } : next);
		} catch {
			setSnapshot({
				error: "load_failed",
				blockedApps: [],
				availableApps: [],
				hardDeniedApps: [],
			});
		} finally {
			setBusy(false);
		}
	}, []);
	useEffect(() => {
		void reload();
	}, [reload]);
	useEffect(() => {
		if (busy || !focusSearch.current) return;
		focusSearch.current = false;
		if (hasInvalid)
			rows.current
				?.querySelector<HTMLButtonElement>("button:not(:disabled)")
				?.focus();
		else search.current?.focus();
	}, [busy, hasInvalid]);

	const mutate = async (id: string, remove: boolean) => {
		const invalid = isForbiddenComputerAppId(id);
		if (busy || (paused && !(remove && invalid))) return;
		if (!invalid && isProtected(id)) {
			setError(t("ui.computer.settings.blocklist.error_hard_denied"));
			return;
		}
		if (!remove && isBlocked(id)) {
			setError(t("ui.computer.settings.blocklist.already_blocked"));
			return;
		}
		setError(null);
		setAnnouncement("");
		setBusy(true);
		try {
			const api = window.api.computer;
			const res = remove
				? await api.removeBlockedApp(id)
				: await api.addBlockedApp(normalizeComputerAppId(id));
			if (!res.ok) {
				if (
					res.errorCode?.startsWith("policy_") &&
					res.errorCode !== "policy_write_failed"
				) {
					if (res.errorCode === "policy_changed") {
						await reload();
						setError(t("ui.computer.settings.blocklist.error_save"));
					} else await reload(res.errorCode);
				} else setError(resolveBlocklistErrorMessage(res.errorCode));
				return;
			}
			const app = stripInvisibleFormatChars(
				byId.get(normalizeComputerAppId(id))?.name ?? id,
			);
			setSnapshot({
				blockedApps: res.blockedApps,
				availableApps,
				hardDeniedApps,
			});
			setQuery("");
			setCustom("");
			setExpanded(false);
			setAnnouncement(
				invalid
					? t("ui.computer.settings.blocklist.status_removed")
					: remove
						? t("ui.computer.settings.blocklist.status_unblocked", { app })
						: t("ui.computer.settings.blocklist.status_blocked", { app }),
			);
			focusSearch.current = true;
		} catch {
			setError(t("ui.computer.settings.blocklist.error_save"));
		} finally {
			setBusy(false);
		}
	};
	const recover = async (revision: string) => {
		setBusy(true);
		setConfirmReset(false);
		try {
			if (await window.api.computer.resetBlocklist(revision)) {
				setResetDone(true);
				await reload();
				return;
			}
		} catch {
			/* Keep the paused snapshot until a fresh read succeeds. */
		}
		setBusy(false);
		setError(t("ui.computer.settings.blocklist.reset_failed"));
	};
	const showFolder = async () => {
		const opened = await window.api.computer
			.showBlocklistFolder()
			.catch(() => false);
		setError(opened ? null : t("ui.computer.settings.blocklist.folder_failed"));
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
					<ComputerPermissionHandoffCard
						embedded
						paused={!snapshot || paused}
						requiredPermissions={["accessibility"]}
					/>
				</div>

				{/* Subsection 2: User-managed app block list */}
				<div
					data-search-row="computer.blocklist"
					className="flex flex-col gap-4 border-t border-hairline pt-6"
				>
					{paused && (
						<div
							className="flex flex-col gap-2 rounded-lg border border-hairline bg-sunken p-3"
							data-computer-blocklist-paused=""
						>
							<p
								role="alert"
								className="text-body-sm text-danger"
								data-computer-blocklist-error=""
							>
								{hasInvalid
									? t("ui.computer.settings.blocklist.error_malformed")
									: resolveBlocklistErrorMessage(snapshot?.error, "load")}
							</p>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									size="sm"
									disabled={busy}
									data-computer-blocklist-retry=""
									onClick={() => void reload()}
								>
									{t("ui.computer.settings.blocklist.retry_button")}
								</Button>
								{snapshot?.error?.startsWith("policy_") && (
									<Button
										size="sm"
										variant="tonal"
										onClick={() => void showFolder()}
									>
										{t("ui.computer.settings.blocklist.show_folder")}
									</Button>
								)}
								{snapshot?.resetRevision && !confirmReset && (
									<Button
										variant="tonal"
										size="sm"
										disabled={busy}
										data-computer-blocklist-reset=""
										onClick={() => setConfirmReset(true)}
									>
										{t("ui.computer.settings.blocklist.reset_button")}
									</Button>
								)}
							</div>
							{confirmReset && snapshot?.resetRevision && (
								<div className="flex flex-wrap gap-2 text-body-sm text-ink">
									<p>{t("ui.computer.settings.blocklist.reset_warning")}</p>
									<Button
										size="sm"
										variant="tonal"
										onClick={() => setConfirmReset(false)}
									>
										{t("ui.computer.settings.blocklist.reset_cancel")}
									</Button>
									<Button
										size="sm"
										disabled={busy}
										data-computer-blocklist-confirm=""
										onClick={() => {
											if (snapshot.resetRevision)
												void recover(snapshot.resetRevision);
										}}
									>
										{t("ui.computer.settings.blocklist.reset_confirm")}
									</Button>
								</div>
							)}
						</div>
					)}
					{resetDone && (
						<div className="flex flex-wrap items-center gap-2 text-body-sm text-ink">
							<output>{t("ui.computer.settings.blocklist.reset_done")}</output>
							<Button
								size="sm"
								variant="link"
								onClick={() => void showFolder()}
							>
								{t("ui.computer.settings.blocklist.show_folder")}
							</Button>
						</div>
					)}
					{snapshot && !paused && (
						<>
							<form
								data-computer-blocklist-form=""
								className="flex flex-col gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									if (canAdd) void mutate(exact.appId, false);
								}}
							>
								<Label htmlFor={searchInputId}>
									{t("ui.computer.settings.blocklist.search_label")}
								</Label>
								<div className="flex flex-wrap items-center gap-2">
									<Input
										ref={search}
										id={searchInputId}
										role="combobox"
										aria-haspopup={PICKER_ROLE}
										aria-controls={showResults ? resultsId : undefined}
										aria-expanded={showResults}
										autoComplete="off"
										disabled={busy}
										data-search-control=""
										data-computer-blocklist-input=""
										value={query}
										placeholder={t(
											"ui.computer.settings.blocklist.search_placeholder",
										)}
										className="min-w-0 flex-1"
										onChange={(e) => {
											setQuery(e.target.value);
											setError(null);
										}}
										onKeyDown={(e) => {
											if (e.key === "Escape" && showResults) {
												e.preventDefault();
												e.stopPropagation();
												setQuery("");
											}
											if (e.key === "ArrowDown" && showResults) {
												e.preventDefault();
												document
													.getElementById(resultsId)
													?.querySelector<HTMLButtonElement>(
														"button:not(:disabled)",
													)
													?.focus();
											}
										}}
									/>
									<Button
										type="submit"
										size="md"
										variant="primary"
										disabled={busy || !canAdd}
										data-computer-blocklist-add=""
									>
										{t("ui.computer.settings.blocklist.add_button")}
									</Button>
								</div>
								{showResults && (
									<Table
										id={resultsId}
										role={PICKER_ROLE}
										aria-label={t(
											"ui.computer.settings.blocklist.suggestions_heading",
										)}
										className="w-full table-fixed rounded-lg border border-hairline bg-sunken"
									>
										<tbody>
											{!matches.length && (
												<tr>
													<td
														className="text-body-sm text-ink-muted"
														data-computer-blocklist-no-matches=""
													>
														{t("ui.computer.settings.blocklist.no_matches")}
													</td>
												</tr>
											)}
											{matches.map((app) => {
												const name = stripInvisibleFormatChars(app.name);
												const id = normalizeComputerAppId(app.appId);
												return (
													<tr key={id} data-computer-blocklist-suggestion={id}>
														<td className="flex flex-wrap items-center gap-2 rounded-md px-2 py-1">
															<Monitor
																size={20}
																aria-hidden="true"
																className="shrink-0 text-ink-dim"
															/>
															<div className="min-w-0 flex-1 text-body-sm text-ink [overflow-wrap:anywhere]">
																<bdi>{name}</bdi>
																{duplicateName(app) && (
																	<div>
																		<bdi
																			dir="ltr"
																			className="font-mono text-meta text-ink-muted"
																		>
																			{app.appId}
																		</bdi>
																	</div>
																)}
															</div>
															{isProtected(id) ? (
																<Badge variant="outline">
																	{t(
																		"ui.computer.settings.blocklist.protected_heading",
																	)}
																</Badge>
															) : isBlocked(id) ? (
																<Badge variant="outline">
																	{t(
																		"ui.computer.settings.blocklist.already_blocked",
																	)}
																</Badge>
															) : (
																<>
																	{app.running && (
																		<Badge variant="outline">
																			{t(
																				"ui.computer.settings.blocklist.running_badge",
																			)}
																		</Badge>
																	)}
																	<Button
																		type="button"
																		size="sm"
																		variant="tonal"
																		disabled={busy}
																		data-computer-blocklist-pick={id}
																		data-settings-escape-owner=""
																		aria-label={t(
																			"ui.computer.settings.blocklist.block_aria",
																			{ app: name },
																		)}
																		onKeyDown={(e) => {
																			if (e.key === "Escape") {
																				e.preventDefault();
																				e.stopPropagation();
																				setQuery("");
																				search.current?.focus();
																			}
																		}}
																		onClick={() =>
																			void mutate(app.appId, false)
																		}
																	>
																		{t(
																			"ui.computer.settings.blocklist.add_button",
																		)}
																	</Button>
																</>
															)}
														</td>
													</tr>
												);
											})}
										</tbody>
									</Table>
								)}
							</form>
							<Disclosure
								summary={t("ui.computer.settings.blocklist.add_custom_toggle")}
								open={expanded}
								onOpenChange={setExpanded}
							>
								<form
									className="flex flex-col gap-2 py-2"
									onSubmit={(event) => {
										event.preventDefault();
										if (
											isForbiddenComputerAppId(custom) ||
											!CUSTOM_APP_ID.test(custom)
										) {
											setError(
												t("ui.computer.settings.blocklist.error_invalid"),
											);
											return;
										}
										void mutate(custom, false);
									}}
								>
									<Label htmlFor={customId}>
										{t("ui.computer.settings.blocklist.custom_label")}
									</Label>
									<div className="flex flex-wrap items-center gap-2">
										<Input
											id={customId}
											value={custom}
											dir="ltr"
											data-computer-blocklist-custom=""
											className="min-w-0 flex-1 font-mono"
											disabled={busy}
											placeholder={t(
												"ui.computer.settings.blocklist.add_custom_placeholder",
											)}
											onChange={(e) => {
												setCustom(e.target.value);
												setError(null);
											}}
											onKeyDown={(e) => {
												if (e.key === "Escape") {
													e.preventDefault();
													e.stopPropagation();
													setExpanded(false);
													search.current?.focus();
												}
											}}
										/>
										<Button type="submit" size="md" disabled={busy || !custom}>
											{t("ui.computer.settings.blocklist.add_button")}
										</Button>
									</div>
								</form>
							</Disclosure>
						</>
					)}
					{error && (
						<p
							role="alert"
							className="text-body-sm text-danger"
							data-computer-blocklist-error=""
						>
							{error}
						</p>
					)}
					<output
						aria-live="polite"
						aria-atomic="true"
						className="sr-only"
						data-computer-blocklist-status=""
					>
						{announcement}
					</output>
					<div className="flex flex-col gap-1">
						<h3 className="flex items-center gap-2 text-heading text-ink">
							{t("ui.computer.settings.blocklist.heading")}
							{snapshot && (!paused || hasInvalid) && (
								<span
									className="text-body-sm font-normal tabular-nums text-ink-muted"
									data-computer-blocklist-count=""
								>
									{blockedApps.length}
								</span>
							)}
						</h3>
						{!paused && (
							<p className="text-body-sm text-ink-muted">
								{t("ui.computer.settings.blocklist.description")}
							</p>
						)}
					</div>
					{!snapshot ? (
						<p className="text-body-sm text-ink-muted">
							{t("ui.computer.settings.blocklist.loading")}
						</p>
					) : blockedApps.length === 0 ? (
						!paused && (
							<p
								data-computer-blocklist-empty=""
								className="text-body-sm text-ink-muted"
							>
								{t("ui.computer.settings.blocklist.empty")}
							</p>
						)
					) : (
						<ul ref={rows} className="flex flex-col gap-1">
							{blockedApps.map((id, index) => {
								const invalid = isForbiddenComputerAppId(id);
								const app = invalid
									? undefined
									: byId.get(normalizeComputerAppId(id));
								const name = stripInvisibleFormatChars(app?.name ?? id);
								return (
									<li
										key={`${id}:${blockedApps.slice(0, index).filter((value) => value === id).length}`}
										data-computer-blocklist-item={id}
										className="flex flex-wrap items-center gap-2 rounded-lg bg-sunken px-3 py-2"
									>
										<Monitor
											size={20}
											aria-hidden="true"
											className="shrink-0 text-ink-dim"
										/>
										<div className="min-w-0 flex-1 text-body-sm text-ink [overflow-wrap:anywhere]">
											{app && <bdi>{name}</bdi>}
											{(!app || duplicateName(app)) && (
												<div>
													<bdi dir="ltr" className="font-mono text-meta">
														{app ? id : name}
													</bdi>
												</div>
											)}
											{invalid ? (
												<>
													<Badge variant="warning">
														{t(
															"ui.computer.settings.blocklist.invalid_entry_badge",
														)}
													</Badge>
													<p className="text-meta text-ink-muted">
														{t(
															"ui.computer.settings.blocklist.invalid_entry_help",
														)}
													</p>
												</>
											) : (
												!app && (
													<p className="text-meta text-ink-muted">
														{t("ui.computer.settings.blocklist.unknown_app")}
													</p>
												)
											)}
										</div>
										{!invalid && isProtected(id) ? (
											<Badge variant="outline">
												{t("ui.computer.settings.blocklist.protected_heading")}
											</Badge>
										) : (
											<Button
												size="sm"
												variant="tonal"
												disabled={busy || (paused && !invalid)}
												data-computer-blocklist-remove={id}
												aria-label={
													invalid
														? t(
																"ui.computer.settings.blocklist.remove_invalid_aria",
																{ number: String(index + 1) },
															)
														: t("ui.computer.settings.blocklist.remove_aria", {
																app: name,
															})
												}
												onClick={() => void mutate(id, true)}
											>
												{invalid
													? t("ui.computer.settings.blocklist.remove_invalid")
													: t("ui.computer.settings.blocklist.remove_button")}
											</Button>
										)}
									</li>
								);
							})}
						</ul>
					)}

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
