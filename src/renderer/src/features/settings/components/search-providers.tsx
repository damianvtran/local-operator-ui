import { ProviderRowHeader, RowList } from "@features/providers/provider-row";
import { Spinner } from "@shared/components/common/spinner";
import { Button, Input } from "@shared/components/ui";
import { useUpdateCredential } from "@shared/hooks/use-update-credential";
import { t } from "@shared/i18n";
import { ExternalLink } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { SearchProviderControl } from "../../../../../shared/search-providers";
import {
	SEARCH_CREDENTIALS,
	type SearchCredential,
} from "./credential-manifest";
import { signInProgress } from "./integrations/integration-sign-in-dialog";
import { searchKeyMatches, useSearchProviders } from "./use-search-providers";

type ProviderState = ReturnType<typeof useSearchProviders>;
type Editor = "key" | "remove_key" | "logout";

function SearchProviderRow({
	credential,
	state,
}: { credential: SearchCredential; state: ProviderState }) {
	const { providerId, brand, name } = credential;
	const row = state.data?.providers.find((entry) => entry.id === providerId);
	const legacyKey = state.keys?.find((key) =>
		searchKeyMatches(credential, key),
	);
	const stored = row?.key_stored ?? Boolean(legacyKey);
	const operation = state.data?.operations.find(
		(op) => op.name === providerId && op.status === "running",
	);
	const progress =
		operation?.action === "login"
			? signInProgress(brand, operation, true)
			: null;
	const latest = state.data?.operations.find((op) => op.name === providerId);
	const failure =
		latest?.status !== "failed" || operation
			? null
			: latest.action === "logout" && row?.oauth_signed_in
				? t("ui.providers.provider_grid.sign_out_did_not_complete")
				: latest.action === "login" && !row?.oauth_signed_in
					? t("ui.settings.integrations.search_providers.sign_in_failed")
					: null;
	const [editor, setEditor] = useState<Editor | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState("");
	const keyInput = useRef<HTMLInputElement>(null);
	const cancel = useRef<HTMLButtonElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const returnFocus = useRef(false);
	const update = useUpdateCredential({ successToasts: false });
	const id = useId();
	const busy = update.isPending || state.pending;
	const actionLabel = (action: string) =>
		t("ui.providers.provider_grid.row_action", { action, brand });
	const keyAction =
		editor === "key"
			? t("ui.providers.provider_grid.close")
			: stored
				? t("ui.providers.stored_key.replace")
				: t("ui.providers.provider_catalog.add_key");
	const signIn = t("ui.providers.provider_catalog.sign_in");
	const signOut = t("ui.providers.provider_grid.sign_out");
	const remove = t("ui.providers.stored_key.remove");

	useEffect(() => {
		if (editor === "key") keyInput.current?.focus();
		else if (editor) cancel.current?.focus();
		else if (returnFocus.current && !busy) {
			returnFocus.current = false;
			trigger.current?.focus();
		}
	}, [editor, busy]);

	function edit(next: Editor | null) {
		setDraft("");
		setError(null);
		setEditor(next);
		returnFocus.current = !next;
	}

	async function save() {
		if (!draft.trim() || busy) return;
		setError(null);
		try {
			await update.mutateAsync({
				key: row?.key_name ?? legacyKey ?? credential.key,
				value: draft.trim(),
			});
			await state.refresh();
			edit(null);
		} catch {
			setError(t("ui.onboarding.search.row.save_failed"));
		} finally {
			// Discard React Query's mutation variables as well as the editor value.
			update.reset();
		}
	}

	async function run(request: SearchProviderControl) {
		setError(null);
		try {
			await state.control(request);
			if (editor) edit(null);
		} catch {
			// Never put a transport exception, URL or echoed value in the search index.
			setError(
				request.action === "remove_key"
					? t("ui.providers.stored_key.remove_failed")
					: request.action === "logout"
						? t("ui.providers.provider_grid.sign_out_did_not_complete")
						: t("ui.settings.integrations.search_providers.sign_in_failed"),
			);
		}
	}

	return (
		<li
			data-search-row={`search.${providerId}`}
			data-search-terms={`${name} ${credential.key}`}
		>
			<ProviderRowHeader
				id={providerId}
				brand={brand}
				wrapActions
				identity={
					<>
						<span id={id} data-search-label className="text-body text-ink">
							{brand}
						</span>
						<output className="flex flex-wrap gap-x-2 text-ink-muted text-meta">
							{row?.oauth_signed_in && (
								<span>{t("ui.providers.provider_grid.connected")}</span>
							)}
							{stored && (
								<span>{t("ui.providers.provider_catalog.api_key_saved")}</span>
							)}
							{row?.key_from_env && (
								<span>
									{t("ui.settings.integrations.search_providers.environment")}
								</span>
							)}
							{!row?.oauth_signed_in &&
								!stored &&
								!row?.key_from_env &&
								(row?.oauth_supported
									? t("ui.providers.provider_labels.sign_in_or_api_key")
									: t("ui.providers.provider_catalog.paste_an_api_key"))}
						</output>
					</>
				}
			>
				<div
					data-search-control
					className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
				>
					{operation ? (
						<>
							<Spinner size="sm" />
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={busy}
								aria-label={actionLabel(t("ui.common.actions.cancel"))}
								onClick={() =>
									void run({ action: "cancel", operation_id: operation.id })
								}
							>
								{t("ui.common.actions.cancel")}
							</Button>
						</>
					) : (
						row?.oauth_supported && (
							<Button
								type="button"
								variant={row.oauth_signed_in ? "ghost" : "secondary"}
								size="sm"
								aria-label={actionLabel(row.oauth_signed_in ? signOut : signIn)}
								disabled={busy || !!editor}
								onClick={() =>
									row.oauth_signed_in
										? edit("logout")
										: void run({ action: "login", provider: providerId })
								}
							>
								{row.oauth_signed_in ? signOut : signIn}
							</Button>
						)
					)}
					<Button
						ref={trigger}
						type="button"
						variant="secondary"
						size="sm"
						disabled={
							busy ||
							!!operation ||
							(!!editor && editor !== "key") ||
							(!row && !state.keys)
						}
						aria-expanded={editor === "key"}
						aria-label={actionLabel(keyAction)}
						onClick={() => edit(editor === "key" ? null : "key")}
					>
						{keyAction}
					</Button>
					{row?.key_stored && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={busy || !!editor || !!operation}
							aria-label={actionLabel(remove)}
							onClick={() => edit("remove_key")}
						>
							{remove}
						</Button>
					)}
				</div>
			</ProviderRowHeader>
			{progress && (
				<output className="flex flex-wrap items-baseline gap-x-2 px-4 pb-3 text-body-sm text-ink-muted">
					{progress.message}
					{progress.link && (
						<a
							className="text-accent underline underline-offset-2"
							href={progress.link}
							target="_blank"
							rel="noopener noreferrer"
						>
							{t(
								"ui.settings.integrations.integration_sign_in_dialog.open_the_sign_in_page",
							)}
						</a>
					)}
				</output>
			)}
			{editor && (
				<form
					data-settings-escape-owner=""
					className="flex flex-col gap-2 border-hairline border-t bg-surface px-4 py-4"
					aria-labelledby={id}
					onKeyDown={(event) => {
						if (event.key !== "Escape") return;
						event.stopPropagation();
						event.preventDefault();
						if (!busy) edit(null);
					}}
					onSubmit={(event) => {
						event.preventDefault();
						if (busy) return;
						if (editor === "key") void save();
						else if (row)
							void run({
								action: editor,
								provider: providerId,
								confirmed: true,
							});
					}}
				>
					{editor === "key" ? (
						<Input
							ref={keyInput}
							type="password"
							aria-label={name}
							placeholder={t("ui.onboarding.search.row.placeholder")}
							autoComplete="off"
							spellCheck={false}
							value={draft}
							readOnly={busy}
							onChange={(event) => {
								setDraft(event.target.value);
								setError(null);
							}}
						/>
					) : (
						<p className="text-body-sm text-ink">
							{editor === "logout"
								? t(
										"ui.settings.integrations.search_providers.logout_confirm",
										{ name: brand },
									)
								: t("ui.providers.stored_key.remove_confirm")}
						</p>
					)}
					<div className="flex flex-wrap items-center justify-end gap-2">
						{editor === "key" && (
							<a
								className="me-auto inline-flex items-center gap-1 text-accent text-meta underline-offset-4 hover:underline"
								href={credential.url}
								target="_blank"
								rel="noopener noreferrer"
							>
								{t("ui.onboarding.search.row.get_your", { name })}
								<ExternalLink size={12} aria-hidden="true" />
							</a>
						)}
						<Button
							ref={cancel}
							type="button"
							variant="ghost"
							size="sm"
							disabled={busy}
							onClick={() => edit(null)}
						>
							{t("ui.common.actions.cancel")}
						</Button>
						<Button
							type="submit"
							size="sm"
							disabled={busy || (editor === "key" ? !draft.trim() : !row)}
						>
							{busy && <Spinner size="sm" />}
							{editor === "key"
								? t("ui.onboarding.search.row.save")
								: editor === "logout"
									? signOut
									: t("ui.providers.stored_key.remove_yes")}
						</Button>
					</div>
				</form>
			)}
			{(error || failure) && (
				<p role="alert" className="px-4 pb-3 text-danger text-meta">
					{error ?? failure}
				</p>
			)}
		</li>
	);
}

/** Labels remain mounted in hidden panels so Settings search can index them.
 * Key drafts, in contrast, belong only to this visit to Providers. */
export function SearchProviders({ active }: { active: boolean }) {
	const state = useSearchProviders(active);
	return (
		<div className="flex min-w-0 flex-col gap-2">
			{(state.accountError || state.keyError) && (
				<div
					role="alert"
					className="flex flex-wrap items-center gap-2 text-body-sm text-ink-muted"
				>
					{state.accountError && (
						<span>
							{t(
								"ui.settings.integrations.search_providers.accounts_unavailable",
							)}
						</span>
					)}
					{state.keyError && (
						<span>
							{t("ui.settings.integrations.search_providers.keys_unavailable")}
						</span>
					)}
					<Button
						type="button"
						variant="secondary"
						size="sm"
						onClick={() => {
							if (state.accountError) void state.retryAccounts();
							if (state.keyError) void state.retryKeys();
						}}
					>
						{t("ui.providers.provider_grid.retry")}
					</Button>
				</div>
			)}
			<RowList label={t("ui.settings.integrations.search_providers.title")}>
				{SEARCH_CREDENTIALS.map((credential) => (
					<SearchProviderRow
						key={`${credential.key}:${active}`}
						credential={credential}
						state={state}
					/>
				))}
			</RowList>
		</div>
	);
}
