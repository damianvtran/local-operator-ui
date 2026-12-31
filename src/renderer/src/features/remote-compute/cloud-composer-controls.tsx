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
	useState,
} from "react";
import { providerBrandLabel } from "../chat/pickers/destination-pickers";
import { PickerHost, type PickerOption } from "../chat/pickers/picker-host";
import { effortDisplay } from "../chat/session-status/session-model";
import {
	type CloudDuration,
	type CloudPick,
	type CloudSelection,
	advanceCloudDuration,
	cloudComposerFrontend,
	cloudEffortChoices,
	cloudSettings,
	cloudTeamOptions,
	queueCloudPick,
	settleCloudPick,
	unsupportedCloudEffort,
} from "./cloud-composer";
import { cloudCall } from "./remote-compute-store";

type Choice = CloudSelection["kind"];
type Picker = {
	kind: Choice;
	generation: number;
	sessionId: string;
	anchor?: HTMLElement;
};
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

import type { CloudCards } from "./cloud-requests";

export function useCloudComposer(
	sessionId: string | undefined,
	projection: Record<string, unknown> | null,
	turnRunning: boolean,
	requests?: CloudCards,
) {
	const locale = useI18nLocale();
	const summary = useCanonicalSessionsStore((s) =>
		sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const bare = sessionId ? cloudUpstreamSessionId(sessionId) : null;
	const running = Boolean(bare && summary?.status === "running");
	const [picker, setPicker] = useState<Picker | null>(null);
	const [queue, setQueue] = useState<CloudPick[]>([]);
	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const pending = queue[0];
	const liveQueue = running && pending?.sessionId === sessionId ? queue : [];
	const modelPick = liveQueue.find((item) => item.kind === "model")?.change;
	const effortPick = liveQueue.find((item) => item.kind === "effort")?.change;
	const active =
		picker?.generation === generation &&
		picker.sessionId === sessionId &&
		running
			? picker
			: null;
	const query = useQuery({
		queryKey: ["desktop", "cloud-settings", sessionId, generation],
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
						requests,
					)
				: null,
		[sessionId, summary, projection, duration, query.data, requests],
	);
	const selected = frontend?.selected_model;
	const efforts = cloudEffortChoices(selected, modelPick, query.data);
	const unsupported = unsupportedCloudEffort(pending, selected);
	const team = frontend?.active_team;
	const teams = useMemo(() => {
		void locale;
		return cloudTeamOptions(query.data?.teams ?? [], team);
	}, [query.data?.teams, team, locale]);
	const current = pending?.sessionId === sessionId ? pending?.change : null;
	const open = useCallback(
		(kind: Choice, anchor?: HTMLElement) => {
			if (!sessionId || !running) return;
			setPicker((prev) =>
				prev && prev.sessionId === sessionId && prev.kind === kind
					? null
					: { kind, sessionId, generation, anchor },
			);
			if (query.isError || query.isStale) void query.refetch();
		},
		[
			sessionId,
			generation,
			running,
			query.isError,
			query.isStale,
			query.refetch,
		],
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
		if (
			!running ||
			!bare ||
			sessionId !== pending.sessionId ||
			pending.generation !== generation ||
			generation !== useCanonicalSessionsStore.getState().cloudAccessGeneration
		) {
			setQueue([]);
			return;
		}
		if (confirmed) {
			// A confirmed local team now exists on the runner.
			if ("teamSource" in pending.change) void query.refetch();
			setQueue((prev) => settleCloudPick(prev, pending, true));
			return;
		}
		// Only this queue head can post. Appending another choice preserves
		// its identity, so fast clicks and token frames cannot replay a write.
		let disposed = false;
		const reject = () => {
			if (
				disposed ||
				generation !==
					useCanonicalSessionsStore.getState().cloudAccessGeneration
			)
				return;
			disposed = true;
			if (pending.kind === "model")
				setPicker((prev) => (prev?.kind === "effort" ? null : prev));
			setQueue((prev) => settleCloudPick(prev, pending, false));
			showErrorToast(t("ui.chat.settings_intents.row_failed"));
		};
		// A quick choice made against advertised levels may no longer be
		// valid when the runner confirms the model. Keep independent picks.
		if (unsupported) {
			reject();
			return;
		}
		const timeout = setTimeout(reject, 15000);
		void cloudCall<{ ok: boolean }>({
			op: "cloud_sessions.set_settings",
			sessionId: bare,
			requestId: pending.requestId,
			...pending.change,
		}).then((response) => {
			if (response?.ok !== true) reject();
		}, reject);
		return () => {
			disposed = true;
			clearTimeout(timeout);
		};
	}, [
		pending,
		generation,
		confirmed,
		unsupported,
		running,
		bare,
		sessionId,
		query.refetch,
	]);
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
					current: !modelPick && level === selected?.reasoning_effort,
				});
		} else if (active?.kind === "team") {
			if (team)
				options.push({
					value: "",
					label: t("ui.chat.header_identity.no_team"),
				});
			options.push(...teams);
		}
		return {
			options,
			providers: Array.from(providers, (id) => ({
				id,
				label: providerBrandLabel(id),
			})),
		};
	}, [active, query.data, selected, efforts, modelPick, team, teams, locale]);
	const pick = (value: string) => {
		const option = options.find((row) => row.value === value);
		if (!bare || !active || !option) return;
		close();
		if (option.current) return;
		let selection: CloudSelection;
		if (active.kind === "team") {
			const source = query.data?.teams.find(
				(row) => row.name === value,
			)?.source;
			// Only the deliberate, origin-labelled local picker choice carries
			// this signal. Neither detach nor opening the picker transfers data.
			selection = {
				kind: "team",
				change:
					source === "local"
						? { team: value, teamSource: "local" }
						: { team: value },
			};
		} else if (active.kind === "effort")
			selection = { kind: "effort", change: { effort: value } };
		else {
			const model = query.data?.models.find(
				(candidate) => candidate.selector === value,
			);
			if (!model) return;
			selection = {
				kind: "model",
				change: { provider: model.provider, modelId: model.modelId },
			};
		}
		const job = {
			...selection,
			sessionId: active.sessionId,
			generation: active.generation,
			requestId: crypto.randomUUID(),
		};
		setQueue((prev) => queueCloudPick(prev, job));
	};
	const kind = active?.kind;
	const loading = kind === "effort" ? efforts === undefined : query.isLoading;
	const unavailable =
		kind !== "effort" &&
		(query.isError || (!options.length && query.data?.degraded));
	return {
		frontend,
		cost: summary?.cost,
		onCommand: running ? onCommand : undefined,
		openTeam: running ? openTeam : undefined,
		activeTeamLabel: teams.find((row) => row.current)?.label || team,
		pendingTeam: liveQueue.some((item) => item.kind === "team"),
		pendingModel: modelPick
			? { provider: modelPick.provider, model_id: modelPick.modelId }
			: null,
		pendingEffort: effortPick?.effort ?? null,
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
									context:
										kind === "effort" && modelPick
											? modelPick.modelId
											: selected?.model_id,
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
					busy={liveQueue.some((item) => item.kind === kind)}
					onPick={pick}
				/>
			) : null,
	};
}
