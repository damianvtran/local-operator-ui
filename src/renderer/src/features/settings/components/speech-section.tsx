import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * The Speech voicing group: how the assistant sounds when it speaks aloud.
 *
 * WHY THIS SURFACE EXISTS. The daemon owns seven settings that shape a spoken
 * reply (`speech.voice.*`: gender, tone, expressiveness, pace, language, accent
 * and free-text delivery instructions), and until now the only way a reader met
 * them was inside the whole 112-row Backend registry, where they are seven
 * `[redacted]` rows among twenty sections — a reader tuning how the assistant
 * SOUNDS had to know the keys' names to find them. The daemon's own registry
 * makes the case for a section rather than scattered keys ("they are one object
 * — the descriptor — and a user tuning how the assistant sounds is doing one
 * thing"), and this group is that section on the desktop side.
 *
 * WHAT IT IS NOT. It is not a second editor with its own wire: the rows are
 * SELECTED from the same `/v1/settings` projection the Backend section reads
 * (one query key, so one cache entry and one refetch), rendered by the same row
 * component, and written through the same `settings.edit`/`settings.reset` ops.
 * And it offers NO credential field of any kind: a voice provider's key is a row
 * in the daemon's own encrypted credential store, reached by `/login <provider>`
 * (the cascade's rungs read PERSISTED rows only), so a field here would be a
 * second home for a secret and a second thing that could disagree with the
 * cascade that actually serves a synthesis.
 *
 * WHAT IT ADDS. Two things the registry cannot state for a reader:
 *
 *   1. AVAILABILITY — `GET /v1/tts/paths`, the resolver's report: which rung
 *      would serve, every rung's availability with the daemon's own sentence for
 *      it, and `servable`. This is the same read the speak control's gate is
 *      built on, so a reader asking "why did nothing come out?" gets the answer
 *      where they are standing rather than a tooltip on a transcript.
 *   2. THE REMEDY — when nothing can speak, the reader is told which act changes
 *      that, in the same classification the disabled control renders from
 *      (`useRadientCredentialProbe` → `speechBlock` → `speechSettingsNote`). One
 *      reading, two sentences: the tooltip is written for a reader on a
 *      transcript and so names the destination, while this group can name the
 *      exact route (`/login radient`).
 *
 * The rows stay EDITABLE in every one of those states, deliberately: these are
 * the daemon's settings on a `live` scope, a synthesis works through whichever
 * rung is available, and disabling a control the backend would happily store
 * would only stop a reader preparing for a sign-in they are about to make.
 */

import { pairingCardCopy } from "@shared/api/local-operator/backend-error";
import type {
	BackendSetting,
	BackendSettings,
} from "@shared/api/local-operator/desktop-api";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	type DesktopFeatureState,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { ErrorBoundary } from "@shared/components/common/error-boundary";
import { Spinner } from "@shared/components/common/spinner";
import { Alert, Button } from "@shared/components/ui";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { usePairingCause } from "@shared/hooks/use-pairing-cause";
import { useSpeechPaths } from "@shared/hooks/use-speech-paths";
import { speechSettingsNote } from "@shared/lib/speech-gate";
import { useQuery } from "@tanstack/react-query";
import { AudioLines, RotateCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FC, RefObject } from "react";
import type { FallbackProps } from "react-error-boundary";
import type { SpeechProvider } from "../../../../../shared/desktop-control-contract";
import { tierFor } from "../backend-settings-tiers";
import {
	parseVoicePathResolution,
	speechAvailability,
	speechPathName,
	speechVoiceRows,
} from "../speech-settings-model";
import { BackendSettingRow } from "./backend-setting-row";
import {
	type SettingDraft,
	draftFromSetting,
	editOutcome,
} from "./backend-settings-drafts";
import { backendSettingsKeys } from "./backend-settings-section";
import { InfoGrid, InfoItem, SettingsSection } from "./settings-section";
import { SpeechProviderSetting } from "./speech-provider-setting";
import { VoiceKeepReadingSetting } from "./voice-keep-reading-setting";
import { VoiceLockCard } from "./voice-lock-card";
import { VoiceSwitchSetting } from "./voice-switch-setting";
import { VoiceVolumeSetting } from "./voice-volume-setting";

type SpeechSectionProps = {
	/** Scroll target for the settings sidebar. */
	sectionRef?: RefObject<HTMLDivElement>;
	/** Take the person to the Providers section for a provider that is not ready. */
	onOpenProviders?: (provider: SpeechProvider) => void;
};

/**
 * What the group says about a backend that does not serve voicing at all.
 *
 * Two absences, and they are not one sentence. `below-version` is the durable
 * one and names its own remedy: the surface arrived after the daemon installed
 * here, so updating it is the act that changes anything (the same imperative the
 * skills and references surfaces use). `unpaired` and `unknown` are pairing
 * facts, and the sentence for those comes from the pairing table rather than
 * from here, so this surface cannot disagree with the compatibility banner about
 * what is wrong with the server.
 */
const BACKEND_OLDER_SENTENCE =
	"ui.settings.speech.speech_section.copy_backend_older_sentence";

/**
 * What the group says when the report is missing, whether the request failed or
 * answered with another shape.
 *
 * ONE string for the arms that render it — the failed request, the unparseable
 * 200, and the panel's own error boundary — because from the reader's side they
 * are one fact: the availability could not be read. A second wording for the
 * middle arm would be a distinction only this file can see.
 */
/**
 * The failed read's sentence, EXPORTED because two consumers outside this file
 * must not carry their own copy of it: the story's shutter latch waits for it
 * before the frame is taken (design review round 1, D1), and the rendered lane
 * asserts it. A reworded sentence that was duplicated in either place would
 * either photograph the wrong arm or assert a string nothing renders.
 *
 * Exported as its KEY, resolved where it is compared and rendered: a
 * module-scope `t()` froze the import-time locale (review round 1, nit).
 */
export const UNAVAILABLE_SENTENCE_KEY =
	"ui.settings.speech.speech_section.copy_unavailable_sentence";

/**
 * The panel's local boundary: a subtree that crashes becomes one honest
 * sentence rather than a dead route.
 *
 * WHY IT SITS AROUND THE PANEL AND NOT AROUND THE GROUP. The identified throw
 * was in this subtree's own mapping (QA round 1, Q2) and there is no boundary
 * nearer than the app root, so a render error here took the whole Settings page
 * with it. Wrapping the ROWS as well would be worse rather than safer: an
 * unrelated row defect would then hide seven editable settings the reader can
 * still use, and those rows are the shared row component the Backend section
 * already renders under the same exposure — so this boundary is exactly as wide
 * as the surface it repairs.
 *
 * THE FALLBACK IS RENDERED, NOT MERELY STATED (agent review round 2, follow-up b).
 * A boundary latches: without a way out, one crash in this subtree left the panel
 * saying it could not read availability for the rest of the route's life, even
 * after a good answer had arrived. So it takes `fallbackRender` rather than a
 * node — the shared boundary only hands `FallbackProps` to the render form — and
 * gives the reader the button the built-in fallback has, beside the sentence this
 * surface owns.
 */
const PanelFallback = ({ resetErrorBoundary }: FallbackProps) => {
	useI18nLocale();
	return (
		<Alert variant="warning">
			<div className="flex flex-col items-start gap-3">
				<span>{t(UNAVAILABLE_SENTENCE_KEY)}</span>
				<Button variant="secondary" onClick={resetErrorBoundary}>
					<RotateCw aria-hidden="true" />
					{t("ui.settings.speech.speech_section.try_again")}
				</Button>
			</div>
		</Alert>
	);
};

/** Which of the group's four renderings a feature state admits. */
function groupState(state: DesktopFeatureState): "ready" | "older" | "pairing" {
	if (state === "enabled") return "ready";
	if (state === "below-version") return "older";
	return "pairing";
}

export const SpeechSection: FC<SpeechSectionProps> = ({
	sectionRef,
	onOpenProviders,
}) => {
	useI18nLocale();
	const capabilities = useDesktopCapabilities();
	const pairingCause = usePairingCause();
	const featureState = desktopFeatureState(capabilities.data, "tts");
	const state = groupState(featureState);

	/*
	 * The SAME registry read the Backend settings section takes, under the same
	 * query key: one cache entry, one refetch after a write, and a reader moving
	 * between the two destinations never sees two answers about one registry.
	 */
	const settingsQuery = useQuery({
		queryKey: backendSettingsKeys.all,
		queryFn: () => desktopResult<BackendSettings>({ op: "settings.list" }),
		enabled: state === "ready",
		staleTime: 10_000,
	});

	const pathsQuery = useSpeechPaths(state === "ready");

	/*
	 * THE ACCOUNT TRANSITION IS THE ONE REFRESH THIS READ ALLOWED ITSELF.
	 *
	 * Availability is a statement about persisted credentials, and signing in or
	 * out moves it — the group is normally open WHILE that happens (a reader
	 * reads the reason here, runs `/login radient`, and comes back). Both
	 * branches of the probe are watched, the legacy key included, because either
	 * one lights the Radient rung. The alternatives are both wrong for this
	 * surface: an interval spends a credential-store probe (and on the canonical
	 * destination an OAuth round trip) on a page nobody is looking at, and no
	 * refresh at all leaves the panel describing the account the reader had
	 * before they fixed it.
	 */
	const { hasRadientApiKey, hasRadientSession, speechBlock } =
		useRadientCredentialProbe();
	const accountReading = `${hasRadientSession}:${hasRadientApiKey}`;
	const previousAccountReading = useRef(accountReading);
	const refetchPaths = pathsQuery.refetch;
	useEffect(() => {
		if (previousAccountReading.current === accountReading) return;
		previousAccountReading.current = accountReading;
		void refetchPaths();
	}, [accountReading, refetchPaths]);

	const settings = settingsQuery.data;
	const voiceRows = useMemo(
		() => speechVoiceRows(settings?.settings ?? []),
		[settings],
	);

	/* ----------------------------------------------------------- the drafts */

	const [drafts, setDrafts] = useState<Record<string, SettingDraft>>({});
	const [savingKeys, setSavingKeys] = useState<Record<string, boolean>>({});
	const [errors, setErrors] = useState<Record<string, string | null>>({});

	/*
	 * Seeded from the server on arrival, and re-seeded only for a row that is no
	 * longer dirty — the asymmetry the Backend section's own seeding states: a
	 * refetch must never overwrite what the reader typed, and a draft that
	 * already equals the server's value has to follow the server or a successful
	 * save would leave the row reading as unsaved forever.
	 */
	useEffect(() => {
		if (!settings) return;
		setDrafts((current) => {
			let changed = false;
			const next = { ...current };
			for (const setting of speechVoiceRows(settings.settings).rows) {
				const existing = current[setting.key];
				if (existing && existing.value !== draftFromSetting(setting).value) {
					continue;
				}
				const seeded = draftFromSetting(setting);
				if (
					existing &&
					existing.value === seeded.value &&
					existing.cascadeBase === seeded.cascadeBase
				) {
					continue;
				}
				next[setting.key] = seeded;
				changed = true;
			}
			return changed ? next : current;
		});
	}, [settings]);

	const markSaving = (key: string, saving: boolean) =>
		setSavingKeys((current) => ({ ...current, [key]: saving }));

	const setError = (key: string, error: string | null) =>
		setErrors((current) => ({ ...current, [key]: error }));

	const saveRow = async (setting: BackendSetting) => {
		const draft = drafts[setting.key];
		if (!draft) return;
		const outcome = editOutcome(setting, draft);
		if (!outcome.ok) {
			setError(setting.key, outcome.error);
			return;
		}
		markSaving(setting.key, true);
		setError(setting.key, null);
		try {
			await desktopResult(outcome.request);
			markSaving(setting.key, false);
			const refreshed = await settingsQuery.refetch();
			const fresh = refreshed.data?.settings.find(
				(candidate) => candidate.key === setting.key,
			);
			if (fresh) {
				setDrafts((current) => {
					const live = current[setting.key];
					const untouched =
						live &&
						live.value === draft.value &&
						live.cascadeBase === draft.cascadeBase;
					if (!untouched) return current;
					return { ...current, [setting.key]: draftFromSetting(fresh) };
				});
			}
		} catch (error) {
			markSaving(setting.key, false);
			setError(
				setting.key,
				error instanceof Error
					? error.message
					: t(
							"ui.settings.speech.speech_section.the_setting_could_not_be_saved",
						),
			);
		}
	};

	const resetRow = async (setting: BackendSetting) => {
		markSaving(setting.key, true);
		setError(setting.key, null);
		try {
			await desktopResult({ op: "settings.reset", key: setting.key });
			setDrafts((current) => ({
				...current,
				[setting.key]: draftFromSetting({
					...setting,
					value: setting.default,
					is_default: true,
				}),
			}));
			markSaving(setting.key, false);
			await settingsQuery.refetch();
		} catch (error) {
			markSaving(setting.key, false);
			setError(
				setting.key,
				error instanceof Error
					? error.message
					: t(
							"ui.settings.speech.speech_section.the_setting_could_not_be_reset",
						),
			);
		}
	};

	/* ------------------------------------------------- the availability read */

	/*
	 * THE PAYLOAD IS VALIDATED BEFORE IT IS BELIEVED. `desktopResult` casts, so a
	 * 200 that is not a `VoicePathResolution` arrives here as one — and this is the
	 * seam that decides the reader sees "could not be read" rather than a
	 * `TypeError` inside render (QA round 1, Q2). A validated-`null` is treated
	 * exactly like a failed read below, and never as "nothing is available".
	 */
	const resolution = useMemo(
		() => parseVoicePathResolution(pathsQuery.data),
		[pathsQuery.data],
	);
	const availability = resolution ? speechAvailability(resolution) : null;
	/** The read ANSWERED, and what it answered was not this route's shape. */
	const payloadUnreadable = pathsQuery.isSuccess && resolution === null;

	/*
	 * The load failure both the registry and the capabilities read can produce,
	 * worded by the pairing table for the cause main published — the same
	 * authority the Backend section's card uses, so two surfaces cannot describe
	 * one daemon differently.
	 */
	const loadError = (capabilities.data ? null : capabilities.error) ?? null;
	const settingsError = settingsQuery.error;

	const title = t("ui.settings.speech.speech_section.speech_voicing");
	const description = t(
		"ui.settings.speech.speech_section.how_the_assistant_sounds_when_it_speaks_aloud",
	);

	if (state === "pairing") {
		const { sentence } = pairingCardCopy(
			pairingCause ?? null,
			t(
				"ui.settings.speech.speech_section.speech_settings_could_not_be_loaded",
			),
			loadError,
		);
		return (
			<SettingsSection
				title={title}
				icon={AudioLines}
				description={description}
				sectionRef={sectionRef}
			>
				<div className="flex flex-col gap-6">
					<Alert variant="warning">{sentence}</Alert>
					{/* The switch is the person's, not the backend's: it stays reachable. */}
					<VoiceSwitchSetting />
				</div>
			</SettingsSection>
		);
	}

	if (state === "older") {
		return (
			<SettingsSection
				title={title}
				icon={AudioLines}
				description={description}
				sectionRef={sectionRef}
			>
				<div className="flex flex-col gap-6">
					<Alert variant="warning">{t(BACKEND_OLDER_SENTENCE)}</Alert>
					<VoiceSwitchSetting />
				</div>
			</SettingsSection>
		);
	}

	if (settingsError || !settings) {
		const { sentence, remedy } = pairingCardCopy(
			pairingCause ?? null,
			t(
				"ui.settings.speech.speech_section.speech_settings_could_not_be_loaded",
			),
			settingsError,
		);
		return (
			<SettingsSection
				title={title}
				icon={AudioLines}
				description={description}
				sectionRef={sectionRef}
			>
				<div className="flex flex-col gap-6">
					<Alert variant="warning">
						<div className="flex items-center justify-between gap-3">
							<span>{sentence}</span>
							{remedy && (
								<Button
									variant="secondary"
									size="sm"
									className="shrink-0"
									onClick={() => {
										void settingsQuery.refetch();
									}}
								>
									{t("ui.settings.speech.speech_section.retry")}
								</Button>
							)}
						</div>
					</Alert>
					<VoiceSwitchSetting />
				</div>
			</SettingsSection>
		);
	}

	/*
	 * The note is rendered on the state that needs a remedy — nothing can speak —
	 * and not on the state where the account read is merely quiet: availability,
	 * not the account, is what decides whether the reader hears anything, and a
	 * machine served by a stored provider key speaks perfectly well to a signed-out
	 * Radient account. That is also the one combination a "sign-in required"
	 * notice would get wrong.
	 */
	const inert = availability
		? !availability.servable
		: /* No answer yet: the one reading that is already a definite statement without
			 * one is the local server being down, which the connectivity gate owns. Any
			 * other silence is the check's, and is rendered as such above rather than as a
			 * claim about speech. */
			speechBlock === "offline";

	/*
	 * The serving rung, and whether the resolution's own sentence would REPEAT it
	 * (design review round 1, D2).
	 *
	 * For a servable resolution the daemon's `reason` IS the serving rung's reason —
	 * the story models that, and it is what the resolver does — so rendering both
	 * printed one sentence twice within about fifty pixels, with only the rung's name
	 * line between them. The panel's line is the one that goes: it is always the
	 * sentence immediately below it in the list, while the reverse is not true (on
	 * `nothing-available` the resolution's sentence is the one that names both
	 * remedies, and no rung carries it).
	 */
	const servingRung = availability
		? (availability.rungs.find((rung) => rung.path === availability.serving) ??
			null)
		: null;

	return (
		<SettingsSection
			title={title}
			icon={AudioLines}
			description={description}
			sectionRef={sectionRef}
			searchSection="speech"
			searchSectionLabel={t(
				"ui.settings.navigation.settings_sidebar.speech_voicing",
			)}
			searchIgnore="speech rows are registry keys read from the daemon's own selection"
		>
			<div className="flex flex-col gap-6">
				{/*
				 * WHO SPEAKS comes first: it decides which provider every line below is
				 * about, and hands-free voice (the switch right after it) cannot start
				 * without one. The switch is the person's own setting, held by main; it sits
				 * here, beside the voice controls, rather than under Appearance.
				 */}
				<SpeechProviderSetting onOpenProviders={onOpenProviders} />
				<VoiceSwitchSetting />
				<VoiceVolumeSetting />
				<VoiceKeepReadingSetting />
				<VoiceLockCard
					settings={settings.settings}
					hasRadientSession={hasRadientSession}
					onSettingsChanged={() => settingsQuery.refetch()}
				/>
				<section className="flex flex-col gap-3">
					{pathsQuery.isPending && (
						<p className="flex items-center gap-2 text-body-sm text-ink-muted">
							<Spinner />
							{speechSettingsNote("checking")}
						</p>
					)}

					{/*
					 * Two ways the report can be missing, and the reader is owed the same
					 * sentence for both: the request failed, or it answered with something that
					 * is not this route's shape. `!availability` keeps the arm off when a
					 * refetch has already succeeded beside a stale failure.
					 */}
					{(pathsQuery.isError || payloadUnreadable) &&
						!availability &&
						/* The offline arm is stated by the note below, from the connectivity
						 * gate's own reading: an outage is not a failure of this read, and a
						 * surface that reported it as one would name the wrong cause and offer a
						 * Retry that cannot work. */
						speechBlock !== "offline" && (
							<Alert variant="warning">
								<div className="flex items-center justify-between gap-3">
									<span>
										{t(UNAVAILABLE_SENTENCE_KEY)}{" "}
										{pathsQuery.error instanceof Error
											? pathsQuery.error.message
											: ""}
									</span>
									{/*
									 * The affordance the registry read's failure already carries, and for
									 * the same reason (UX review round 1, U2): a transient failure - a
									 * timeout, the story's own 500, a daemon restarted mid-read - had no
									 * way out of it. This read is `staleTime: Infinity` with no
									 * focus/reconnect refetch, so without this the reader was dead-ended
									 * until they left Settings, while the read that failed beside it (the
									 * registry, in this same component) offers `Retry`.
									 */}
									<Button
										variant="secondary"
										size="sm"
										className="shrink-0"
										onClick={() => {
											void pathsQuery.refetch();
										}}
									>
										{t("ui.settings.speech.speech_section.retry")}
									</Button>
								</div>
							</Alert>
						)}

					{/*
					 * `resetKeys` is the half of the reset that works without a press: the
					 * panel renders from exactly this payload, so a fresh answer has to clear
					 * a crash the previous one caused. Without it the boundary latches and
					 * only leaving the route repairs it.
					 */}
					<ErrorBoundary
						fallbackRender={(props) => <PanelFallback {...props} />}
						resetKeys={[pathsQuery.dataUpdatedAt]}
					>
						{availability && (
							<>
								<InfoGrid>
									<InfoItem
										label={t(
											"ui.settings.speech.speech_section.speaks_through",
										)}
										value={
											availability.serving
												? speechPathName(availability.serving)
												: t("ui.settings.speech.speech_section.nothing_yet")
										}
									/>
									<InfoItem
										label={t("ui.settings.speech.speech_section.availability")}
										value={
											availability.servable
												? t("ui.settings.speech.speech_section.ready")
												: t("ui.settings.speech.speech_section.no_provider")
										}
									/>
								</InfoGrid>
								{/*
								 * The daemon's own sentence, verbatim. It names what is missing
								 * (or what was found) in the register its resolver wrote it in, and
								 * restating it here in this file's words would be the second opinion
								 * about one cascade that the whole voicing family avoids.
								 * Skipped when the serving rung's line already says it (design review
								 * round 1, D2): the repeat was one sentence twice, not emphasis.
								 */}
								{availability.reason &&
									availability.reason !== servingRung?.reason && (
										<p className="text-body-sm text-ink-muted">
											{availability.reason}
										</p>
									)}
								{/*
								 * Every rung, in cascade order, because that order IS the answer to
								 * "which provider will this use, and why not the one above it" — the
								 * question a reader with one provider configured asks first.
								 */}
								<ul className="flex flex-col gap-1">
									{/*
									 * The rung that would SERVE takes the stronger ink (`text-ink`) and the
									 * others the muted one (`text-ink-muted`) (design review round 1, D4). The
									 * answer to "which one will speak" was carried only by the word `not` inside
									 * the faintest ink in the list, so a scanning reader had three negations to
									 * parse.
									 *
									 * IT IS A COLOUR STEP, NOT A WEIGHT ONE, AND IT IS NOT GUARANTEED ACROSS ALL
									 * 59 PALETTES (design review round 2, D6, measured). `--color-ink` is a colour
									 * variable and no `font-*` utility is applied to these lines, so the glyph
									 * coverage is identical between them: alpha-normalised ink mass for the same
									 * name is 219.1 serving against 219.1 non-serving in dark, i.e. the weight did
									 * not change. The step size is palette-dependent - dE00(ink, ink-muted) falls
									 * to 2.01 in `catppuccinFrappe`, with 8 palettes at or under 2.3 and 17 under
									 * 5 - and in those the serving rung's name is NOT distinguishable by
									 * brightness. What carries the state in every palette is the text itself
									 * (`(available)` / `(not available)`), and every ink clears its own contrast
									 * floor everywhere, so this is an enhancement with a stated limit rather than
									 * a legibility fix. A weight or a mark on the serving rung is recorded, not
									 * taken here, because it moves the pixels of the two servable states.
									 */}
									{availability.rungs.map((rung) => (
										<li
											key={rung.path}
											className="flex flex-col gap-0.5 text-body-sm"
										>
											<span
												className={
													rung.path === availability.serving
														? "text-ink"
														: "text-ink-muted"
												}
											>
												{rung.name}
												<span
													className={
														rung.path === availability.serving
															? "text-ink-muted"
															: "text-ink-dim"
													}
												>
													{" "}
													{rung.available
														? t("ui.settings.speech.speech_section.available")
														: t(
																"ui.settings.speech.speech_section.not_available",
															)}
												</span>
											</span>
											<span className="text-meta text-ink-dim">
												{rung.reason}
											</span>
										</li>
									))}
								</ul>
							</>
						)}
					</ErrorBoundary>
				</section>

				{inert && (
					<Alert variant="warning">{speechSettingsNote(speechBlock)}</Alert>
				)}

				<div className="flex flex-col gap-1">
					{voiceRows.rows.map((setting) => (
						<BackendSettingRow
							key={setting.key}
							setting={setting}
							draft={drafts[setting.key] ?? draftFromSetting(setting)}
							tier={tierFor(setting)}
							saving={Boolean(savingKeys[setting.key])}
							error={errors[setting.key] ?? null}
							onDraftChange={(draft) =>
								setDrafts((current) => ({ ...current, [setting.key]: draft }))
							}
							onSave={() => {
								void saveRow(setting);
							}}
							onReset={() => {
								void resetRow(setting);
							}}
						/>
					))}
				</div>

				{/*
				 * The registry answered but does not carry a voicing key: this app is
				 * ahead of the daemon it is talking to, which is the one state in which
				 * the group would otherwise render a SHORTER list than it means to, and
				 * be read as a complete one. Named per key rather than counted, so the
				 * reader (and the next agent) can see which row moved.
				 */}
				{voiceRows.missing.length > 0 && (
					<p className="text-meta text-ink-dim">
						{t("ui.settings.speech.speech_section.missing_voice_rows", {
							count: voiceRows.missing.length,
							rows: voiceRows.missing.join(", "),
						})}
					</p>
				)}
			</div>
		</SettingsSection>
	);
};
