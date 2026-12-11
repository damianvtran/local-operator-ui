import {
	getOrgTeamSubscription,
	setOrgTeamSubscription,
} from "@shared/api/radient/team-subscription-api";
import { Button, Switch } from "@shared/components/ui";
import { radientAuthoritySnapshot } from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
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
type Intent = { enabled: boolean; requestId: string };
type Attempt = { intent: Intent } & (
	| { status: "pending"; previous: boolean; retrying: boolean }
	| { status: "error"; error: unknown; denied: boolean; uncertain: boolean }
);

/** Mounted only for an eligible, selected organization on a capable backend. */
export function OrgTeamSubscription({
	accountId,
	tenantId,
	authorityToken,
}: {
	accountId: string;
	tenantId: string;
	authorityToken: string;
}) {
	const client = useQueryClient();
	const key = ["org-team-subscription", authorityToken, tenantId] as const;
	const scopedRead = { queryKey: key, exact: true } as const;
	const scopedWrite = { mutationKey: key, exact: true } as const;
	const writeKey = [writeKeyPrefix, authorityToken, tenantId] as const;
	// Keep only the outstanding intent, independent of a mounted mutation
	// observer or its GC timer. Scope changes must not turn a lost reply into a
	// fresh, opposite write; a receipt retry is the only ack for that intent.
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
			const enabled = await forCurrentAccount(() =>
				getOrgTeamSubscription(accountId, tenantId),
			);
			// A re-entry read may supersede a definite denial, but not an uncertain
			// write or a denial that arrived after this read was commissioned.
			signal.throwIfAborted();
			if (
				prior?.status === "error" &&
				prior.denied &&
				client.getQueryData(writeKey) === prior
			)
				client.setQueryData<Attempt | null>(
					writeKey,
					prior.uncertain ? { ...prior, denied: false } : null,
				);
			return enabled;
		},
		// Explicit scope entry is a new read, including after a cached denial.
		// Window focus, reconnect and ordinary renders must not repeat it.
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retryOnMount: true,
		retry: false,
	});
	const write = useMutation({
		mutationKey: key,
		mutationFn: ({ enabled, requestId }: Intent) =>
			forCurrentAccount(() =>
				setOrgTeamSubscription(accountId, tenantId, enabled, requestId),
			),
		retry: false,
		onSuccess: async (confirmed) => {
			// A GET sent during a pending save can carry the old value. Cancel it
			// before publishing the ack to the original scope's cache.
			await client.cancelQueries(scopedRead);
			if (currentAccount()) {
				client.setQueryData(key, confirmed);
				client.setQueryData(writeKey, null);
			} else client.removeQueries({ queryKey: writeKey, exact: true });
		},
		onError: (error, intent) => {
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
	const switchRef = useRef<HTMLButtonElement>(null);
	const [retryFocused, setRetryFocused] = useState(false);
	const enabled = saving ? attempt.previous : read.data;
	const busy = saving || write.isPending || read.isFetching;
	const failedWrite = attempt?.status === "error";
	const failed = read.isError || failedWrite;
	useEffect(() => {
		// A keyboard user who retries lands on the restored switch rather than
		// the document body. Never steal focus if they moved away while waiting.
		if (retryFocused && !busy && !failed && enabled !== undefined)
			switchRef.current?.focus();
	}, [retryFocused, busy, failed, enabled]);

	if (
		orgRefusalFromError(read.error) ||
		(!read.isError && failedWrite && attempt.denied)
	)
		return null;

	const submit = (intent: Intent) => {
		if (
			busy ||
			read.isError ||
			enabled === undefined ||
			!currentAccount() ||
			client.isMutating(scopedWrite) ||
			client.isFetching(scopedRead) ||
			client.getQueryData(writeKey) !== attempt
		)
			return;
		client.setQueryData<Attempt>(writeKey, {
			status: "pending",
			intent,
			previous: enabled,
			retrying: failedWrite,
		});
		write.mutate(intent);
	};
	const status =
		saving || write.isPending
			? t("ui.common.forms.editable_field.saving")
			: read.isFetching || read.isPending
				? t("ui.hub.teams.subscription.loading")
				: read.isError
					? t("ui.hub.teams.subscription.load_failed")
					: failedWrite
						? t("ui.hub.teams.subscription.save_failed")
						: null;
	return (
		<div
			className="grid min-w-0 max-w-xl shrink-0 grid-cols-[minmax(0,1fr)_2.25rem] items-start gap-x-3 px-1"
			data-testid="org-team-subscription"
		>
			<div>
				<p id={`${id}-label`} className="font-medium text-body text-ink">
					{t("ui.hub.teams.subscription.label")}
				</p>
				<p id={`${id}-description`} className="text-meta text-ink-muted">
					{t("ui.hub.teams.subscription.description")}
				</p>
			</div>
			{enabled !== undefined && (
				<Switch
					ref={switchRef}
					checked={enabled}
					aria-labelledby={`${id}-label`}
					aria-describedby={`${id}-description`}
					// A native disabled button loses focus on press while saving.
					// Keep it focusable but guard activation until the result arrives.
					aria-disabled={busy || failed || undefined}
					className="mt-0.5"
					onCheckedChange={(next) => {
						if (!failed && next !== enabled)
							submit({ enabled: next, requestId: crypto.randomUUID() });
					}}
				/>
			)}
			<div className="col-span-full flex flex-wrap items-center gap-x-2">
				<output
					className={cn(
						"text-meta",
						failed && !busy ? "text-danger" : "text-ink-muted",
					)}
				>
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
