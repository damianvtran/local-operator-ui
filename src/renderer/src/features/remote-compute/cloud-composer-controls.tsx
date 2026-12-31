/**
 * Keep normal desktop pickers, but resolve and apply their choices exclusively
 * on the current workspace. A local provider connection or team is neither
 * proof of availability nor permission to copy it into cloud compute.
 */
import { cloudUpstreamSessionId } from "@shared/cloud-types";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQuery } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { providerBrandLabel } from "../chat/pickers/destination-pickers";
import { PickerHost, type PickerOption } from "../chat/pickers/picker-host";
import { effortDisplay } from "../chat/session-status/session-model";
import {
	type CloudDuration,
	advanceCloudDuration,
	cloudComposerFrontend,
	cloudSettings,
} from "./cloud-composer";
import { cloudCall } from "./remote-compute-store";

type Choice = "model" | "effort" | "team";
type Picker = { kind: Choice; sessionId: string; anchor?: HTMLElement };
type Change =
	| { provider: string; modelId: string }
	| { effort: string }
	| { team: string; teamSource?: "local" };
const emptyDuration: CloudDuration = { banked: 0, startedAt: null };

/** Only the turn edges need to repaint the clock. Token frames reuse its anchor. */
function useCloudDuration(
	sessionId: string | undefined,
	streaming: boolean,
	phaseAge: unknown,
) {
	const [state, setState] = useState({ sessionId, time: emptyDuration });
	const time = state.sessionId === sessionId ? state.time : emptyDuration;
	useLayoutEffect(() => {
		const next = advanceCloudDuration(
			time,
			streaming,
			phaseAge,
			Date.now() / 1000,
		);
		if (next !== time || sessionId !== state.sessionId)
			setState({ sessionId, time: next });
	}, [sessionId, state.sessionId, time, streaming, phaseAge]);
	return time;
}

export function useCloudComposer(
	sessionId: string | undefined,
	projection: Record<string, unknown> | null,
	turnRunning: boolean,
) {
	const locale = useI18nLocale();
	const summary = useCanonicalSessionsStore((s) =>
		sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const bare = sessionId ? cloudUpstreamSessionId(sessionId) : null;
	const running = Boolean(bare && summary?.status === "running");
	const [picker, setPicker] = useState<Picker | null>(null);
	const [pending, setPending] = useState<{
		sessionId: string;
		change: Change;
	} | null>(null);
	const active = picker?.sessionId === sessionId && running ? picker : null;
	const query = useQuery({
		queryKey: ["desktop", "cloud-settings", sessionId],
		enabled: running,
		queryFn: async () =>
			cloudSettings(
				await cloudCall({
					op: "cloud_sessions.settings",
					sessionId: bare as string,
				}),
			),
		staleTime: 30_000,
		retry: false,
	});
	const duration = useCloudDuration(
		sessionId,
		Boolean(sessionId && turnRunning && projection?.streaming === true),
		projection?.activity_started_s,
	);
	const frontend = useMemo(
		() =>
			sessionId
				? cloudComposerFrontend(
						sessionId,
						summary,
						projection,
						duration,
						query.data,
					)
				: null,
		[sessionId, summary, projection, duration, query.data],
	);
	const selected = frontend?.selected_model;
	const efforts = selected?.reasoning_efforts;
	const team = frontend?.active_team;
	const current = pending?.sessionId === sessionId ? pending?.change : null;
	const open = useCallback(
		(kind: Choice, anchor?: HTMLElement) => {
			if (!sessionId || !running) return;
			setPicker((prev) =>
				prev && prev.sessionId === sessionId && prev.kind === kind
					? null
					: { kind, sessionId, anchor },
			);
			if (query.isError || query.isStale) void query.refetch();
		},
		[sessionId, running, query.isError, query.isStale, query.refetch],
	);
	const onCommand = useCallback(
		({ name }: { name: string }, anchor?: HTMLElement) => {
			if (name === "model" || name === "effort" || name === "team")
				open(name, anchor);
		},
		[open],
	);
	const openTeam = useCallback(() => open("team"), [open]);
	const close = () => setPicker(null);
	// A successful PATCH acknowledges routing, not application. Only the
	// runner's projection changes current marks or clears the pending paint.
	const request = useRef<typeof pending>(null);
	const confirmed =
		current &&
		("modelId" in current
			? selected?.provider === current.provider &&
				selected.model_id === current.modelId
			: "effort" in current
				? selected?.reasoning_effort === current.effort
				: team === current.team);
	useEffect(() => {
		if (picker && !active) setPicker(null);
	}, [picker, active]);
	useEffect(() => {
		if (!pending) return;
		if (confirmed || !running || sessionId !== pending.sessionId) {
			// The team now exists remotely. Refresh before it can be selected
			// again under the old local origin.
			if (confirmed && "teamSource" in pending.change) void query.refetch();
			request.current = null;
			setPending(null);
			return;
		}
		const timeout = setTimeout(() => {
			request.current = null;
			setPending(null);
			showErrorToast(t("ui.chat.settings_intents.row_failed"));
		}, 15000);
		return () => clearTimeout(timeout);
	}, [confirmed, running, sessionId, pending, query.refetch]);
	useEffect(
		() => () => {
			request.current = null;
		},
		[],
	);
	const { options, providers } = useMemo(() => {
		void locale;
		const options: PickerOption[] = [];
		const providers = new Set<string>();
		if (active?.kind === "model") {
			for (const model of query.data?.models ?? []) {
				const vendor = providerBrandLabel(model.vendor);
				const route = providerBrandLabel(model.provider);
				providers.add(model.vendor);
				options.push({
					value: model.selector,
					label: model.name,
					current:
						model.provider === selected?.provider &&
						model.modelId === selected?.model_id,
					routeLabel: model.vendor,
					keywords: [model.selector, model.vendor],
					model: {
						provider: model.vendor,
						providerName: route,
					},
					ariaContext: vendor === route ? route : `${vendor} · ${route}`,
				});
			}
		} else if (active?.kind === "effort") {
			for (const level of efforts ?? [])
				options.push({
					value: level,
					label: effortDisplay(level),
					current: level === selected?.reasoning_effort,
				});
		} else if (active?.kind === "team") {
			if (team)
				options.push({
					value: "",
					label: t("ui.chat.header_identity.no_team"),
				});
			for (const row of query.data?.teams ?? [])
				options.push({
					value: row.name,
					label: row.label,
					description: row.description,
					meta:
						row.source === "local"
							? t("ui.chat.device.label.this_device")
							: t("ui.chat.cloud_session.row.name"),
					current: row.name === team,
					keywords: [row.name],
				});
		}
		return {
			options,
			providers: Array.from(providers, (id) => ({
				id,
				label: providerBrandLabel(id),
			})),
		};
	}, [active, query.data, selected, efforts, team, locale]);
	const pick = async (value: string) => {
		const option = options.find((row) => row.value === value);
		if (!bare || !active || request.current || !option) return;
		close();
		if (option.current) return;
		let change: Change;
		if (active.kind === "team") {
			const source = query.data?.teams.find(
				(row) => row.name === value,
			)?.source;
			// Only the deliberate, origin-labelled local picker choice carries
			// this signal. Neither detach nor opening the picker transfers data.
			change =
				source === "local"
					? { team: value, teamSource: "local" }
					: { team: value };
		} else if (active.kind === "effort") change = { effort: value };
		else {
			const model = query.data?.models.find(
				(candidate) => candidate.selector === value,
			);
			if (!model) return;
			change = { provider: model.provider, modelId: model.modelId };
		}
		const job = { sessionId: active.sessionId, change };
		request.current = job;
		setPending(job);
		try {
			const response = await cloudCall<{ ok: boolean }>({
				op: "cloud_sessions.set_settings",
				sessionId: bare,
				requestId: crypto.randomUUID(),
				...change,
			});
			if (response?.ok !== true) throw new Error();
		} catch {
			if (request.current !== job) return;
			request.current = null;
			setPending(null);
			showErrorToast(t("ui.chat.settings_intents.row_failed"));
		}
	};
	const kind = active?.kind;
	const loading = kind !== "effort" && query.isLoading;
	const unavailable =
		kind !== "effort" &&
		(query.isError || (!options.length && query.data?.degraded));
	return {
		frontend,
		cost: summary?.cost,
		onCommand: running ? onCommand : undefined,
		openTeam: running ? openTeam : undefined,
		pendingTeam: Boolean(current && "team" in current),
		pendingModel:
			current && "modelId" in current
				? { provider: current.provider, model_id: current.modelId }
				: null,
		pendingEffort: current && "effort" in current ? current.effort : null,
		picker:
			active && kind ? (
				<PickerHost
					key={kind}
					open
					onClose={close}
					title={
						kind === "model"
							? t("ui.chat.pickers.models.title")
							: kind === "effort"
								? t("ui.chat.pickers.effort.title")
								: t("ui.chat.pickers.destination_pickers.team")
					}
					quick={
						kind === "team"
							? undefined
							: {
									kind,
									anchor: active.anchor,
									context: selected?.model_id,
									modelProviders: providers,
									onCloseOutside: close,
								}
					}
					options={options}
					searchPlaceholder={
						kind === "model"
							? t("ui.chat.pickers.models.search_models_or_providers")
							: undefined
					}
					loading={loading}
					loadError={unavailable ? t("ui.chat.slash.list.load_failed") : null}
					emptyText={
						kind === "effort"
							? t(
									"ui.chat.pickers.destination_pickers.effort_is_not_adjustable_on_this_model",
								)
							: kind === "team"
								? t(
										"ui.chat.pickers.destination_pickers.no_teams_are_registered",
									)
								: t(
										"ui.chat.pickers.destination_pickers.no_models_are_signed_in_yet",
									)
					}
					busy={Boolean(current)}
					onPick={pick}
				/>
			) : null,
	};
}
