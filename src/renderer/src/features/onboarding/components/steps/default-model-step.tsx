/**
 * Default Model Step Component
 *
 * Step 2 of 3: the model new chats use. It CONFIRMS rather than asks (design
 * audit § 5): a sign-in on a current backend has already written the default
 * (`defaults_applied`), so the step shows that choice with a "Change". On an
 * older backend, or when several providers are connected, it preselects the
 * connected provider's backend suggestion and Continue writes it.
 *
 * The data source is the census plus the config (`chooseDefaultModel`), never
 * the legacy `/v1/credentials` key list: OAuth sign-ins are not in that list,
 * which is how this step came to say "No providers with credentials yet" to a
 * user who had just signed in (design D5, UX U2).
 */

import {
	type DefaultModelChoice,
	chooseDefaultModel,
} from "@features/providers/default-model-choice";
import {
	brandOf,
	modelDisplayName,
} from "@features/providers/provider-catalog";
import { useDefaultModel } from "@features/providers/use-provider-status";
import { useDesktopProviders } from "@shared/api/local-operator/desktop-hooks";
import { Spinner } from "@shared/components/common/spinner";
import { HostingSelect } from "@shared/components/hosting/hosting-select";
import { ModelSelect } from "@shared/components/hosting/model-select";
import { Alert, AlertDescription, Button } from "@shared/components/ui";
import { useModels } from "@shared/hooks/use-models";
import { useUpdateConfig } from "@shared/hooks/use-update-config";
import { t } from "@shared/i18n";
import { useModelsStore } from "@shared/store/models-store";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { planDefaultModelWrite } from "./default-model-plan";

/**
 * The step's content, as a pure function of the choice, so a story (and a
 * test) can render every answer without a backend.
 */
export const DefaultModelSummary: FC<{
	choice: DefaultModelChoice;
	onChange: () => void;
}> = ({ choice, onChange }) => {
	if (choice.kind === "none") {
		return (
			<Alert variant="neutral">
				{t("ui.onboarding.default_model.none_connected")}
			</Alert>
		);
	}
	if (choice.kind === "choose") {
		return (
			<p className="text-body-sm text-ink-muted">
				{t("ui.onboarding.default_model.connected_pick", {
					brand: brandOf(choice.provider),
				})}
			</p>
		);
	}
	const name =
		choice.kind === "applied"
			? (modelDisplayName(choice.provider, choice.model) ??
				t("ui.onboarding.default_model.fallback_name", {
					brand: choice.provider ? brandOf(choice.provider) : choice.hosting,
				}))
			: choice.model.name;
	const brand =
		choice.kind === "applied"
			? choice.provider
				? brandOf(choice.provider)
				: choice.hosting
			: brandOf(choice.provider);
	return (
		<div className="flex flex-col gap-1" data-default-model={choice.kind}>
			<p className="text-heading text-ink">{name}</p>
			<p className="text-ink-dim text-meta">
				{brand} ·{" "}
				{choice.kind === "applied"
					? t("ui.onboarding.default_model.tag.applied")
					: t("ui.onboarding.default_model.tag.suggested")}
			</p>
			<div className="pt-2">
				<Button variant="secondary" size="sm" onClick={onChange}>
					{t("ui.onboarding.default_model.change")}
				</Button>
			</div>
		</div>
	);
};

type DefaultModelStepProps = {
	/**
	 * Registers the action Continue must run first, so a PROPOSED default is
	 * written when the user accepts it rather than the moment the step renders
	 * (a render that writes config is a surprise a Back press cannot undo).
	 */
	onBeforeContinue?: (run: (() => Promise<void>) | null) => void;
	/**
	 * Reports what the step still needs before Continue can mean anything, so the
	 * footer can say it and disable the button. Null when the step is ready: a
	 * step the user can walk past with nothing chosen lands them in a chat that
	 * cannot run (QA round 1 Q3, UX U1).
	 */
	onBlockReason?: (reason: string | null) => void;
};

export const DefaultModelStep: FC<DefaultModelStepProps> = ({
	onBeforeContinue,
	onBlockReason,
}) => {
	const providers = useDesktopProviders(true);
	const config = useDefaultModel();
	const updateConfig = useUpdateConfig();
	const [editing, setEditing] = useState(false);
	/**
	 * Local hosting selection when the user switches to a provider whose cached
	 * model catalogue is empty so `HostingSelect` doesn't silently snap back
	 * before they type or refresh a model ID.
	 */
	const [pendingHosting, setPendingHosting] = useState<string | null>(null);

	const loadFailed = (providers.isError && !providers.data) || config.isError;
	const choice =
		loadFailed || providers.isLoading || config.isLoading
			? null
			: chooseDefaultModel(providers.data ?? [], config);
	/*
	 * The catalogue this Local Operator can offer for a provider, from the same
	 * store the picker below reads: a released backend publishes one for most
	 * providers, and where it does not the step says so instead of waiting for a
	 * pick that cannot happen.
	 */
	/*
	 * The step fetches the catalogue ITSELF. Nothing else does on this path:
	 * `ModelsInitializer` runs with `autoFetch: false`, and the list is loaded when a
	 * picker MOUNTS -- so a first visit said the backend could not list models it was
	 * serving, and a connect that ran before any picker mounted wrote a `hosting` with
	 * no model beside it (QA round 3 Q3-3, UX round 3 U9).
	 */
	const { refreshModels } = useModels();
	/*
	 * ONCE, on mount. `refreshModels` is a useCallback whose own identity moves with
	 * the state its dependencies read, so depending on it re-runs this effect after
	 * the fetch it just made and loops ("Maximum update depth exceeded", measured by
	 * rendering this step). One fetch per visit is what this needs: the store keeps
	 * the result, and the step re-renders from it.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: a fetch on mount; see above
	useEffect(() => {
		void refreshModels();
	}, []);
	const modelsReady = useModelsStore((state) => state.isInitialized);
	const modelsLoading = useModelsStore((state) => state.isLoading);
	const modelsError = useModelsStore((state) => state.error);
	const storeModels = useModelsStore((state) => state.models);
	const catalogueProviders = useMemo(() => {
		const ids = new Set<string>();
		for (const model of storeModels) ids.add(model.provider);
		return [...ids];
	}, [storeModels]);

	/*
	 * One decision, in `default-model-plan.ts`: the provider this step SHOWS, what
	 * Continue WRITES, and whether it may be pressed. It is a pure function so the
	 * three mutants a review round tried against this exact rule -- never write the
	 * shown provider, never report the block, finish anyway -- have a test that
	 * fails (review round 2 R2-M3). A backend that applies no defaults on sign-in
	 * (every released one) is why the shown provider must be the written one: setup
	 * finishing with an empty `hosting` is a chat that cannot run (QA Q3, UX U1).
	 */
	const plan = useMemo(
		() =>
			planDefaultModelWrite({
				choice,
				hosting: config.hosting,
				model: config.model,
				catalogue: {
					ready: modelsReady,
					failed: Boolean(modelsError),
					providers: catalogueProviders,
				},
			}),
		[
			choice,
			config.hosting,
			config.model,
			modelsReady,
			modelsError,
			catalogueProviders,
		],
	);
	const { shownProvider, write, block, noCatalogue, modelToWrite } = plan;
	const activeHosting = pendingHosting ?? shownProvider;
	const activeModel =
		pendingHosting && pendingHosting !== config.hosting ? "" : modelToWrite;
	const modelsFetchFailed = !modelsReady && Boolean(modelsError);
	/*
	 * The model this Local Operator can name for a provider, in the same preference
	 * order the plan uses: what the catalogue marks recommended first, then its own
	 * first row. `undefined` means it can name none, and the field writes nothing.
	 */
	const preferredModelForHosting = useCallback(
		(providerId: string): string | undefined => {
			const rows = useModelsStore
				.getState()
				.models.filter((model) => model.provider === providerId);
			return rows.find((model) => model.info?.recommended)?.id ?? rows[0]?.id;
		},
		[],
	);
	const shownRow =
		(providers.data ?? []).find((row) => row.id === activeHosting) ?? null;

	// Registered from an effect, never during render: the parent holds it in a
	// ref and runs it when Continue is pressed, so what the step SHOWS is what
	// Continue WRITES.
	useEffect(() => {
		onBeforeContinue?.(
			write
				? async () => {
						await updateConfig.mutateAsync(write);
					}
				: null,
		);
		return () => onBeforeContinue?.(null);
	}, [onBeforeContinue, write, updateConfig.mutateAsync]);

	useEffect(() => {
		if (!onBlockReason) return undefined;
		onBlockReason(block);
		return () => onBlockReason(null);
	}, [onBlockReason, block]);

	if (loadFailed) {
		return (
			<div className="onboarding-glass flex flex-col gap-3 p-5">
				<Alert variant="danger">
					<AlertDescription className="flex flex-col gap-3">
						<span>{t("ui.onboarding.default_model.error.load_failed")}</span>
						<div>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => {
									void providers.refetch();
									void config.refetch();
								}}
							>
								{t("ui.onboarding.default_model.error.retry")}
							</Button>
						</div>
					</AlertDescription>
				</Alert>
			</div>
		);
	}

	if (choice === null) {
		return (
			<div className="onboarding-glass flex items-center justify-center gap-3 py-8">
				<Spinner size="sm" />
				<p className="text-body-sm text-ink-muted">
					{t("ui.onboarding.default_model.loading")}
				</p>
			</div>
		);
	}

	const editor = (
		<div className="flex flex-col gap-4">
			<HostingSelect
				value={activeHosting}
				/*
				 * Save `{ hosting, model_name }` atomically whenever a preferred model
				 * is cached; when the chosen provider has no cached catalogue yet
				 * (Ollama / OpenRouter / newly connected), hold the selection locally
				 * and let the user pick/type a model below instead of silently reverting.
				 */
				onSave={async (value) => {
					const preferred = preferredModelForHosting(value);
					if (!preferred) {
						setPendingHosting(value);
						setEditing(true);
						return;
					}
					setPendingHosting(null);
					await updateConfig.mutateAsync({
						hosting: value,
						model_name: preferred,
					});
				}}
				filterByCredentials={true}
				allowCustom={false}
				allowDefault={false}
				emptyHelperText={t("ui.onboarding.default_model.empty_helper")}
			/>
			<ModelSelect
				value={activeModel}
				/*
				 * The provider being SHOWN, not the one that happens to be saved:
				 * on a released backend nothing is saved yet, and an empty id is
				 * what made the picker say "Select a hosting provider first"
				 * directly under a filled provider field (code round 1 M2).
				 */
				hostingId={activeHosting}
				onSave={async (value) => {
					// Write both hosting and model_name together so config never ends up
					// with a mismatched hosting/model pair.
					const targetHosting = activeHosting || shownProvider;
					await updateConfig.mutateAsync(
						targetHosting
							? { hosting: targetHosting, model_name: value }
							: { model_name: value },
					);
					setPendingHosting(null);
				}}
				allowCustom={true}
				allowDefault={false}
			/>
		</div>
	);

	/*
	 * ONE glass panel (stage refresh, spec § 5.2): the stage's header already
	 * carries the step's sentence (`ui.onboarding.default_model.intro`), so the
	 * body is just the choice, on the same inset surface the sign-in step uses.
	 */
	return (
		<div className="onboarding-glass flex flex-col gap-5 p-5">
			{modelsFetchFailed ? (
				<Alert variant="warning">
					<AlertDescription className="flex flex-col gap-3">
						<span>{t("ui.onboarding.default_model.error.models_failed")}</span>
						<div>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								disabled={modelsLoading}
								onClick={() => void refreshModels()}
							>
								{t("ui.onboarding.default_model.error.retry_models")}
							</Button>
						</div>
					</AlertDescription>
				</Alert>
			) : null}
			{noCatalogue ? (
				/*
				 * THE SENTENCE SAYS WHAT CONTINUE WILL DO, because what it does is the
				 * finding: with no model this Local Operator can name, the write is
				 * refused outright, so finishing here leaves no default at all -- and
				 * "pick one in Settings once it can" read as though it had (UX round 4,
				 * U14: `hosting: openrouter, model_name: ''` and a first message that
				 * never reached a completion endpoint).
				 */
				<div className="flex flex-col gap-2">
					<p className="text-ink-dim text-meta">
						{t("ui.onboarding.default_model.nothing_saved", {
							brand: shownRow
								? brandOf(shownRow)
								: t("ui.onboarding.default_model.provider_fallback"),
						})}
					</p>
					<div className="flex flex-wrap items-center gap-3">
						<p className="text-ink-muted text-meta">
							{t("ui.onboarding.default_model.custom_hint")}
						</p>
						<Button
							type="button"
							variant="secondary"
							size="sm"
							disabled={modelsLoading}
							onClick={() => void refreshModels()}
						>
							{t("ui.onboarding.default_model.refresh_models")}
						</Button>
					</div>
				</div>
			) : null}
			{editing ||
			choice.kind === "choose" ||
			modelsFetchFailed ||
			pendingHosting !== null ? (
				editor
			) : (
				<DefaultModelSummary
					choice={choice}
					onChange={() => setEditing(true)}
				/>
			)}
		</div>
	);
};
