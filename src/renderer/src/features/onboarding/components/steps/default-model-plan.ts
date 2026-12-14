/**
 * @file default-model-plan.ts
 * @description
 * What the default-model step SHOWS and WRITES, as one pure decision.
 *
 * ## Why it is a separate function
 *
 * The step's rule was only ever in the component, so the three mutants a review
 * round tried -- never write the shown provider, never report that a model is
 * still needed, and finish anyway -- all survived the whole suite (review round 2
 * R2-M3). The rule is not about React: given what is configured, what the user
 * just connected and what this Local Operator can list, there is exactly one thing
 * Continue should write and one reason it may not be pressable. Splitting it out
 * makes both halves assertable without a renderer, the same split `sign-in-flow.ts`
 * uses.
 *
 * ## The two failures it exists for
 *
 * - A released backend applies no defaults on sign-in, so `hosting` is empty while
 *   the step displays the provider the user just connected. Displaying it without
 *   WRITING it let setup finish with no hosting at all, and the first message
 *   failed with the backend's stale default (code round 1 M2, QA Q3, UX U1).
 * - A step that waited for a model pick this Local Operator cannot offer would be a
 *   dead end rather than a guard, so the block is reported only when a catalogue
 *   exists to pick from.
 */

import type { DefaultModelChoice } from "@features/providers/default-model-choice";
import { t } from "@shared/i18n";

export type DefaultModelPlanInput = {
	/** What `chooseDefaultModel` decided, or null while either read is loading. */
	choice: DefaultModelChoice | null;
	/** `config.hosting`, as the app currently holds it. */
	hosting: string | null;
	/** `config.model`. */
	model: string | null;
	/**
	 * Local hosting selection the user switched to when its cached catalogue was
	 * empty, before they picked or typed a model ID for it.
	 */
	pendingHosting?: string | null;
	/** True when either the provider census or `/v1/config` failed to load. */
	loadFailed?: boolean;
	/** The providers this Local Operator can list at least one model for. */
	catalogue: { ready: boolean; failed?: boolean; providers: readonly string[] };
};

export type DefaultModelPlan = {
	/** The provider the step must DISPLAY, and the one Continue writes. */
	shownProvider: string;
	/** What Continue writes first, or null when there is nothing to write. */
	write: { hosting: string; model_name?: string } | null;
	/** Why Continue must stay disabled, or null when the step is ready. */
	block: string | null;
	/**
	 * A model is owed and this Local Operator can list none for the provider, so the
	 * step has to say that rather than wait for a pick that cannot happen.
	 */
	noCatalogue: boolean;
	/** The model the picker must SHOW, whatever the source it came from. */
	modelToWrite: string;
};

/** The reason shown under a disabled Continue on this step. */
export const PICK_A_MODEL_KEY =
	"ui.onboarding.default_model.block.pick_a_model" as const;

/**
 * The reason while the catalogue is still being fetched.
 *
 * WHY IT IS NOT THE NO-CATALOGUE SENTENCE: "your Local Operator can't list these
 * models" is a claim about the BACKEND, and it was made on a released backend that
 * was serving seven DeepSeek models at the time -- nothing had asked it yet, because
 * the list is fetched on picker mount and no picker was mounted (QA round 3 Q3-3,
 * UX round 3 U9). Waiting says what is true while we ask.
 */
export const LOADING_MODELS_KEY =
	"ui.onboarding.default_model.block.loading_models" as const;

export function planDefaultModelWrite(
	input: DefaultModelPlanInput,
): DefaultModelPlan {
	const { choice, hosting, model, pendingHosting, loadFailed, catalogue } =
		input;
	if (loadFailed) {
		return {
			shownProvider: "",
			write: null,
			block: t("ui.onboarding.default_model.error.load_failed"),
			noCatalogue: false,
			modelToWrite: "",
		};
	}
	const pendingDiffers = Boolean(
		pendingHosting && (pendingHosting !== hosting || !model),
	);
	/*
	 * The provider the step shows is any pending local switch first, then the
	 * configured one when there is one, and otherwise the provider the choice
	 * names -- `choose` and `proposed` are exactly the two kinds that know which
	 * provider the user just connected.
	 */
	const shownProvider =
		pendingHosting ??
		hosting ??
		(choice && (choice.kind === "choose" || choice.kind === "proposed")
			? choice.provider.id
			: "");
	const chosenModel = pendingDiffers ? "" : (model ?? "");
	const suggestedModel =
		!pendingDiffers && choice?.kind === "proposed" ? choice.model.id : "";
	const modelToWrite = chosenModel || suggestedModel;
	const catalogueHasModels =
		catalogue.ready &&
		Boolean(shownProvider) &&
		catalogue.providers.includes(shownProvider);
	/*
	 * A model is owed when the user switched to a model-less hosting, when the
	 * choice is a pick (`choose`), or when the backend said it applied defaults
	 * but reported no model with them (`applied` without one).
	 */
	const needsModel =
		!modelToWrite &&
		(pendingDiffers ||
			choice?.kind === "choose" ||
			(choice?.kind === "applied" && !choice.model));

	/*
	 * AND NOTHING IS WRITTEN FOR A PROVIDER THIS LOCAL OPERATOR CANNOT NAME A MODEL
	 * FOR -- where "cannot name one" is the MODEL, not the choice. The rule is written
	 * on `modelToWrite` here as well as on `needsModel`, because the two are not the
	 * same set: `{choice: null, hosting: "openrouter", model: null}` is a configured
	 * hosting with no model, and reading the rule off `needsModel` alone left that one
	 * shape executing as `{hosting: "openrouter", model_name: ""}` (review round 5,
	 * R5-m1 -- the docblock promised the rule the code did not implement on every path). A hosting on its own is not a configuration, it is the failure: on a
	 * released backend the first run's OpenRouter connect left `hosting: openrouter,
	 * model_name: ''` through this very function, and the first message then reached
	 * no completion endpoint at all (UX round 4, U14 -- the third round this class
	 * came back, which is why the write is now a single expression with one way to be
	 * null rather than a spread that could be empty).
	 */
	const write =
		shownProvider && !needsModel && modelToWrite
			? { hosting: shownProvider, model_name: modelToWrite }
			: null;

	return {
		shownProvider,
		write,
		block: needsModel
			? catalogueHasModels
				? t(PICK_A_MODEL_KEY)
				: catalogue.ready
					? null
					: catalogue.failed
						? null
						: t(LOADING_MODELS_KEY)
			: null,
		/*
		 * Only a READY catalogue that lists nothing for this provider can say the
		 * models are unavailable; before that the honest state is "not asked yet".
		 */
		noCatalogue: needsModel && catalogue.ready && !catalogueHasModels,
		modelToWrite,
	};
}
