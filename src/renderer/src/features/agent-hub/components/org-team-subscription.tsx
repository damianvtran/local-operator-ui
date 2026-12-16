import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import {
	type OrgAutoSync,
	type OrgAutoSyncWrite,
	getOrgAutoSync,
	getOrgTeamSubscription,
	setOrgAutoSync,
	setOrgTeamSubscription,
} from "@shared/api/radient/team-subscription-api";
import { Button, Checkbox, Switch } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { radientAuthoritySnapshot } from "@shared/hooks/radient-account-authority";
import { formatList, t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import {
	skipToken,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { orgRefusalFromError } from "../org-access";

const writeKeyPrefix = "org-team-subscription-write";
type Preference = boolean | OrgAutoSync;
// Keep the original precondition with the request ID: a remount may already
// show newer data when an uncertain write is retried.
type Intent = { preference: boolean | OrgAutoSyncWrite; requestId: string };
type Attempt =
	| { status: "changed" }
	| {
			status: "pending";
			intent: Intent;
			previous: Preference;
			retrying: boolean;
	  }
	| {
			status: "error";
			intent: Intent;
			error: unknown;
			denied: boolean;
			uncertain: boolean;
	  };

function AutoSyncSelector({
	selection,
	locked,
	onChange,
}: {
	selection: OrgAutoSync;
	locked: boolean;
	onChange: (next: OrgAutoSync) => void;
}) {
	const id = useId();
	const kinds = [
		["team", t("ui.hub.pages.tab.teams")],
		["agent", t("ui.hub.pages.tab.agents")],
		["skill", t("ui.hub.skills.title")],
	] as const;
	const selected = kinds.filter(([kind]) => selection[kind]);
	const all = selected.length === kinds.length;
	const none = selected.length === 0;
	const updatesLocked = locked || none;
	const summary = all
		? t("ui.hub.auto_sync.everything")
		: none
			? t("ui.hub.subscriptions.configured_off")
			: formatList(selected.map(([, label]) => label));
	return (
		<Disclosure
			triggerClassName="min-h-8 w-fit max-w-full rounded-sm text-body-sm text-ink-muted hover:text-ink"
			chevronClassName="text-ink-dim"
			summary={
				<span className="min-w-0 text-start">
					<span className="font-medium text-ink">
						{t("ui.hub.auto_sync.label")}
					</span>
					{" · "}
					{summary}
					{!none && (
						<>
							{" · "}
							{selection.subscribe
								? t("ui.hub.auto_sync.with_updates")
								: t("ui.hub.auto_sync.new_only")}
						</>
					)}
				</span>
			}
		>
			<p id={`${id}-description`} className="text-meta text-ink-muted">
				{t("ui.hub.auto_sync.description")}
			</p>
			<fieldset
				className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1"
				aria-describedby={`${id}-description`}
			>
				<legend className="sr-only">{t("ui.hub.auto_sync.label")}</legend>
				{kinds.map(([kind, label]) => (
					<label
						key={kind}
						htmlFor={`${id}-${kind}`}
						className={cn(
							"flex min-h-8 items-center gap-2 text-body-sm",
							locked ? "text-ink-disabled" : "cursor-pointer text-ink",
						)}
					>
						<Checkbox
							id={`${id}-${kind}`}
							aria-label={label}
							checked={selection[kind]}
							aria-disabled={locked || undefined}
							data-disabled={locked ? "" : undefined}
							onCheckedChange={(checked) => {
								if (
									!locked &&
									typeof checked === "boolean" &&
									checked !== selection[kind]
								)
									onChange({ ...selection, [kind]: checked });
							}}
						/>
						{label}
					</label>
				))}
				<div className="flex flex-wrap items-center">
					{[true, false].map((enable) => {
						const disabled = locked || (enable ? all : none);
						return (
							<Button
								key={String(enable)}
								size="sm"
								variant="ghost"
								aria-disabled={disabled || undefined}
								className="aria-disabled:text-ink-disabled aria-disabled:hover:bg-transparent"
								onClick={() => {
									if (!disabled)
										onChange({
											...selection,
											team: enable,
											agent: enable,
											skill: enable,
										});
								}}
							>
								{enable
									? t("ui.hub.auto_sync.select_all")
									: t("ui.hub.auto_sync.clear_all")}
							</Button>
						);
					})}
				</div>
			</fieldset>
			<div className="pt-1">
				<label
					htmlFor={`${id}-subscribe`}
					className={cn(
						"flex min-h-8 w-fit items-center gap-2 text-body-sm",
						updatesLocked ? "text-ink-disabled" : "cursor-pointer text-ink",
					)}
				>
					<Checkbox
						id={`${id}-subscribe`}
						aria-label={t("ui.hub.auto_sync.subscribe")}
						aria-describedby={`${id}-subscribe-help`}
						checked={selection.subscribe}
						disabled={none}
						aria-disabled={updatesLocked || undefined}
						data-disabled={updatesLocked ? "" : undefined}
						onCheckedChange={(checked) => {
							if (
								!updatesLocked &&
								typeof checked === "boolean" &&
								checked !== selection.subscribe
							)
								onChange({ ...selection, subscribe: checked });
						}}
					/>
					{t("ui.hub.auto_sync.subscribe")}
				</label>
				<p
					id={`${id}-subscribe-help`}
					className="ps-6 text-meta text-ink-muted"
				>
					{none
						? t("ui.hub.auto_sync.subscribe_disabled")
						: t("ui.hub.auto_sync.subscribe_help")}
				</p>
			</div>
		</Disclosure>
	);
}

/** Mounted only for an eligible, selected organization on a capable backend. */
export function OrgTeamSubscription({
	autoSync,
	accountId,
	tenantId,
	authorityToken,
}: {
	autoSync: boolean;
	accountId: string;
	tenantId: string;
	authorityToken: string;
}) {
	const client = useQueryClient();
	// A capability change must not reuse a legacy boolean as a selection or
	// retry a teams-only receipt against the new contract.
	const mode = autoSync ? "org-auto-sync" : "org-team-subscription";
	const key = [mode, authorityToken, tenantId] as const;
	const scopedRead = { queryKey: key, exact: true } as const;
	const scopedWrite = { mutationKey: key, exact: true } as const;
	const writeKey = [writeKeyPrefix, authorityToken, tenantId, mode] as const;
	// Keep the outstanding intent or conflict notice independent of a mounted
	// mutation observer or its GC timer. Scope changes must not turn a lost
	// reply into a fresh, opposite write; only a receipt can ack that intent.
	const { data: attempt } = useQuery<Attempt | null>({
		queryKey: writeKey,
		queryFn: skipToken,
		gcTime: Number.POSITIVE_INFINITY,
	});
	const saving = attempt?.status === "pending";
	const currentAccount = () =>
		radientAuthoritySnapshot(client) === authorityToken;
	const forCurrentAccount = async <T,>(request: () => Promise<T>) => {
		// Core checks the displayed account against its credential. Also fence the
		// reply locally so it can't survive a renderer epoch change, even A→B→A.
		if (!currentAccount()) throw new Error("Radient account authority changed");
		const result = await request();
		if (!currentAccount()) throw new Error("Radient account authority changed");
		return result;
	};
	const read = useQuery({
		queryKey: key,
		queryFn: async ({ signal }) => {
			const prior = client.getQueryData<Attempt | null>(writeKey);
			const preference = await forCurrentAccount<Preference>(() =>
				autoSync
					? getOrgAutoSync(accountId, tenantId)
					: getOrgTeamSubscription(accountId, tenantId),
			);
			// Re-entry can supersede a conflict notice or definite denial, but not
			// an uncertain write or a notice newer than this read.
			signal.throwIfAborted();
			if (
				(prior?.status === "changed" ||
					(prior?.status === "error" && prior.denied)) &&
				client.getQueryData(writeKey) === prior
			)
				client.setQueryData<Attempt | null>(
					writeKey,
					prior.status === "error" && prior.uncertain
						? { ...prior, denied: false }
						: null,
				);
			return preference;
		},
		// Explicit scope entry is a new read, including after a cached denial.
		// Window focus, reconnect and ordinary renders must not repeat it.
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retryOnMount: true,
		retry: false,
	});
	const finishWrite = async (confirmed?: Preference) => {
		// A GET sent during a save may predate the write. Neither a conflict nor
		// a replayed receipt tells us what's current: keep the controls locked
		// through a fresh GET. If that fails, Retry must read, not write again.
		await client.cancelQueries(scopedRead);
		const pending = client.getQueryData<Attempt>(writeKey);
		if (currentAccount()) {
			if (
				confirmed === undefined ||
				(autoSync && pending?.status === "pending" && pending.retrying)
			)
				await client.refetchQueries(scopedRead);
			else client.setQueryData(key, confirmed);
		}
		if (currentAccount())
			client.setQueryData<Attempt | null>(
				writeKey,
				confirmed === undefined ? { status: "changed" } : null,
			);
		else client.removeQueries({ queryKey: writeKey, exact: true });
	};
	const write = useMutation({
		mutationKey: key,
		mutationFn: ({ preference, requestId }: Intent) =>
			forCurrentAccount<Preference>(() =>
				typeof preference === "boolean"
					? setOrgTeamSubscription(accountId, tenantId, preference, requestId)
					: setOrgAutoSync(accountId, tenantId, preference, requestId),
			),
		retry: false,
		onSuccess: (confirmed) => finishWrite(confirmed),
		onError: (error, intent) => {
			if (
				autoSync &&
				error instanceof DesktopControlError &&
				error.status === 409 &&
				error.code === "org_auto_sync_changed"
			)
				return finishWrite();
			if (!currentAccount()) {
				client.removeQueries({ queryKey: writeKey, exact: true });
				return;
			}
			const denied = Boolean(orgRefusalFromError(error));
			const pending = client.getQueryData<Attempt>(writeKey);
			client.setQueryData<Attempt>(writeKey, {
				status: "error",
				intent,
				error,
				denied,
				// Membership is checked before receipt replay. A definitive denial
				// on Retry cannot say whether the original attempt took effect.
				uncertain:
					!denied || (pending?.status === "pending" && pending.retrying),
			});
		},
	});
	useEffect(() => {
		// Retention is only for this credential epoch, never another login's
		// errors or request IDs. A returning account gets a fresh observed epoch.
		if (radientAuthoritySnapshot(client) === authorityToken)
			client.removeQueries({
				queryKey: [writeKeyPrefix],
				predicate: (query) => query.queryKey[1] !== authorityToken,
			});
	}, [authorityToken, client]);
	const id = useId();
	const rowRef = useRef<HTMLDivElement>(null);
	const [retryFocused, setRetryFocused] = useState(false);
	const confirmed = saving ? attempt.previous : read.data;
	const reading = read.isFetching || (autoSync && read.isPaused);
	const busy = saving || write.isPending || reading;
	const failedWrite = attempt?.status === "error";
	const failed = read.isError || failedWrite;
	useEffect(() => {
		// A keyboard user who retries lands on the restored control rather than
		// the document body. Never steal focus if they moved away while waiting.
		if (retryFocused && !busy && !failed && confirmed !== undefined)
			rowRef.current
				?.querySelector<HTMLButtonElement>(
					'button[aria-expanded], [role="switch"]',
				)
				?.focus();
	}, [retryFocused, busy, failed, confirmed]);

	if (
		orgRefusalFromError(read.error) ||
		(!read.isError && failedWrite && attempt.denied)
	)
		return null;

	const submit = (intent: Intent) => {
		// A refetch can finish just before React paints its result. A checkbox
		// built from that previous frame would submit a superseded snapshot.
		const latest = client.getQueryState<Preference>(key);
		if (
			busy ||
			read.isError ||
			confirmed === undefined ||
			!currentAccount() ||
			client.isMutating(scopedWrite) ||
			latest?.status !== "success" ||
			latest.fetchStatus !== "idle" ||
			latest.data !== confirmed ||
			client.getQueryData(writeKey) !== attempt
		)
			return;
		client.setQueryData<Attempt>(writeKey, {
			status: "pending",
			intent,
			previous: confirmed,
			retrying: failedWrite,
		});
		write.mutate(intent);
	};
	const status =
		saving || write.isPending
			? t("ui.common.forms.editable_field.saving")
			: reading || read.isPending
				? autoSync
					? t("ui.hub.auto_sync.loading")
					: t("ui.hub.teams.subscription.loading")
				: read.isError
					? autoSync
						? t("ui.hub.auto_sync.load_failed")
						: t("ui.hub.teams.subscription.load_failed")
					: failedWrite
						? t("ui.hub.teams.subscription.save_failed")
						: null;
	return (
		<div
			ref={rowRef}
			className={cn(
				"min-w-0 max-w-xl shrink-0 px-1",
				!autoSync &&
					"grid grid-cols-[minmax(0,1fr)_2.25rem] items-start gap-x-3",
			)}
			data-testid={mode}
		>
			{autoSync ? (
				typeof confirmed === "object" && (
					<AutoSyncSelector
						selection={confirmed}
						locked={busy || failed}
						onChange={(preference) =>
							submit({
								preference: { ...preference, expected: confirmed },
								requestId: crypto.randomUUID(),
							})
						}
					/>
				)
			) : (
				<>
					<div>
						<p id={`${id}-label`} className="font-medium text-body text-ink">
							{t("ui.hub.teams.subscription.label")}
						</p>
						<p id={`${id}-description`} className="text-meta text-ink-muted">
							{t("ui.hub.teams.subscription.description")}
						</p>
					</div>
					{typeof confirmed === "boolean" && (
						<Switch
							checked={confirmed}
							aria-labelledby={`${id}-label`}
							aria-describedby={`${id}-description`}
							// A native disabled button loses focus on press while saving.
							// Keep it focusable but guard activation until the result arrives.
							aria-disabled={busy || failed || undefined}
							className="mt-0.5"
							onCheckedChange={(next) => {
								if (!failed && next !== confirmed)
									submit({ preference: next, requestId: crypto.randomUUID() });
							}}
						/>
					)}
				</>
			)}
			<div className="col-span-full flex flex-wrap items-center gap-x-2">
				<output
					className={cn(
						"text-meta",
						failed && !busy ? "text-danger" : "text-ink-muted",
					)}
				>
					{attempt?.status === "changed" && (
						<span className="block">
							{t("ui.hub.subscriptions.policy_changed")}
						</span>
					)}
					{status}
				</output>
				{(failed || retryFocused) && (
					<Button
						variant="ghost"
						size="sm"
						aria-disabled={busy || !failed || undefined}
						onFocus={() => setRetryFocused(true)}
						onBlur={() => setRetryFocused(false)}
						onClick={() => {
							if (busy) return;
							if (read.isError) void read.refetch({ cancelRefetch: false });
							else if (failedWrite) submit(attempt.intent);
						}}
					>
						{t("ui.common.actions.retry_again")}
					</Button>
				)}
			</div>
		</div>
	);
}
