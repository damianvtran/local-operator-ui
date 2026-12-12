/**
 * @file upload-agent-dialog.tsx
 * @description The publish confirmation: what leaves the machine, what the hub refused, and what to do next.
 *
 * Three things happen here, and they are the three the hub contract asks of this
 * surface (§6.2-§6.4).
 *
 * **What is published is stated, not implied.** The old consent list named
 * "Conversation history", "Execution history", "Learnings and memory" and
 * "Current plan (if any)" — four things the backend has stripped from a published
 * archive for some time (contract D-1). The dialog was describing a leak that no
 * longer happens, which is the single most misleading string in this flow: an
 * author reading it cannot tell whether publishing is safe, and one who knows it
 * is stale cannot tell what the dialog is worth. The list now says what a
 * publication IS — an instruction set — and says plainly what does not leave.
 *
 * **The refusals are separate, and each gets its own next step.** A name somebody
 * else holds, a name the built-ins reserve, instructions the reviewer refused, a
 * review that could not run at all, a document the validator refused, a listing
 * that belongs to another account — all of those used to arrive as one prose
 * toast. They are rendered IN this dialog (not as a toast) because the owner of
 * the surface is the user's next action, and because the toast manager collapses
 * two messages that share a sentence inside five seconds, which is how two
 * different refusals arrive as one.
 *
 * **What can be checked locally is checked before submitting** (§6.3): the
 * document's own rules, the built-ins' reserved names, and — live, as the user
 * types — whether the hub already holds the name. Submit is disabled while a
 * local rule is broken, and it says why, because a disabled button with no
 * explanation is the failure the branding contract's "disabled changes colour,
 * never opacity" exists to expose.
 */

import { useMembershipsQuery } from "@features/agent-hub/hooks/use-memberships-query";
import { planBlockedOrgs, usableOrgs } from "@features/agent-hub/org-access";
import {
	orgSurfaceNotice,
	orgSurfaceReady,
} from "@features/agent-hub/org-surface-gate";
import { subscribeUrlFor } from "@features/team-bridge-trial/team-bridge-trial-model";
import type {
	PublicationDocumentOverride,
	PublishedListing,
} from "@shared/api/local-operator/agents-api";
import { userFacingMessage } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { desktopFeatureEnabled } from "@shared/api/local-operator/desktop-hooks";
import { useHubLinks } from "@shared/api/local-operator/hub-link-hooks";
import { publicationPolicyAcknowledged } from "@shared/api/local-operator/hub-publication";
import { useProfiles } from "@shared/api/local-operator/profile-hooks";
import { isPublicationError } from "@shared/api/local-operator/publication-errors";
import { RadientAuthButtons } from "@shared/components/auth/radient-auth-buttons";
import {
	BaseDialog,
	PrimaryButton,
	SecondaryButton,
} from "@shared/components/common/base-dialog";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Checkbox,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui";
import { useAgentSystemPrompt } from "@shared/hooks/use-agent-system-prompt";
import { usePairingCause } from "@shared/hooks/use-pairing-cause";
import { t, userTextDir } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	usePublishedListing,
	usePublishedListingsStore,
} from "@shared/store/published-listings-store";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import type { FC } from "react";
import {
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import { useAgentNameAvailability } from "../hooks/use-agent-name-availability";
import { usePublishAgent } from "../hooks/use-publish-agent";
import {
	PUBLICATION_ACTION_LABEL,
	type PublicationAction,
	type PublicationFailure,
	publicationTreatment,
} from "../utils/publication-failure";
import {
	isReservedBuiltinName,
	publicationIssues,
	toolsFromAgentTags,
} from "../utils/publication-validation";
import {
	HubInitialPolicyFields,
	newHubPolicy,
} from "./hub-initial-policy-fields";
import {
	HubLinkPolicyControls,
	hubLinkSourceName,
} from "./hub-link-policy-controls";

/**
 * Props for the UploadAgentDialog component.
 *
 * The dialog owns the whole publish decision, including the request: three
 * surfaces mount it (the agents page header, the agent list's row menu, and the
 * legacy agent settings page), and every one of them used to wire its own handler
 * — one of which published nothing at all and silently closed. One component
 * with one implementation is the only version of this that cannot disagree with
 * itself.
 */
type UploadAgentDialogProps = {
	/** Whether the dialog is open */
	open: boolean;
	/** Callback when the dialog is closed */
	onClose: () => void;
	/** The local agent being published, or null when nothing is selected */
	agent: {
		id: string;
		name: string;
		description: string;
		tags?: string[];
	} | null;
	/** Whether the user is authenticated with Radient */
	isAuthenticated: boolean;
	/** Optional callback for after successful sign-in via the dialog */
	onSignInSuccess?: () => void;
	/** Called when the hub accepts a publication, with its result */
	onPublished?: (listing: PublishedListing, republished: boolean) => void;
};

/** A publication the hub accepted, as the dialog reports it. */
type PublishedOutcome = {
	name: string;
	hubAgentId: string | null;
	republished: boolean;
	/**
	 * The organization it landed in, or `null` for the public hub.
	 *
	 * Carried into the receipt because the success panel is the only place that says
	 * where the document went: a receipt that said "on the hub" for a publication
	 * no reader outside one organization can see would overstate its reach, which is
	 * exactly the thing the intro paragraph takes care to state.
	 */
	orgName: string | null;
	/** Remote publication and durable local identity/policy are separate receipts. */
	localPolicies: "complete" | "pending" | null;
};

/**
 * The dialog's title, as one whole catalogue message per state.
 *
 * WHY A FUNCTION RATHER THAN THE TERNARY INLINE. Three things decide the sentence
 * — whether the publication has been ANSWERED, whether it went into an
 * organization or the public hub, and whether an existing listing is being
 * updated — and every arm is user-facing prose with a name inside it. Keeping the
 * choice here means the locale test renders the same sentence the dialog paints,
 * instead of a second copy of the branch it would have to keep in step. Each arm
 * is ONE message with its name (and, for an organization, its destination) as an
 * ICU placeholder, so a target language can put the verb, the name and the
 * destination in its own order.
 */
export function publishDialogTitle({
	agentName,
	published,
	targetIsOrg,
	targetDisplayName,
	hasListing,
}: {
	agentName: string;
	published: PublishedOutcome | null;
	targetIsOrg: boolean;
	targetDisplayName: string;
	hasListing: boolean;
}): string {
	if (published) {
		if (published.orgName) {
			return t("ui.agents.upload.title.published_org", {
				name: agentName,
				destination: published.orgName,
			});
		}
		return published.republished
			? t("ui.agents.upload.title.republished", { name: agentName })
			: t("ui.agents.upload.title.published_public", { name: agentName });
	}
	if (targetIsOrg) {
		return t("ui.agents.upload.title.publish_org", {
			name: agentName,
			destination: targetDisplayName,
		});
	}
	return hasListing
		? t("ui.agents.upload.title.update_listing", { name: agentName })
		: t("ui.agents.upload.title.publish_public", { name: agentName });
}

/** The picker's value for the public hub — the one value no tenant id can be. */
const PUBLIC_TARGET = "public";

export const UploadAgentDialog: FC<UploadAgentDialogProps> = ({
	open,
	onClose,
	agent,
	isAuthenticated,
	onSignInSuccess,
	onPublished,
}) => {
	const [agreedToTerms, setAgreedToTerms] = useState(false);
	// The name is editable, and it is the field every name refusal points at: a
	// taken name has exactly one useful next step, and it is this control.
	const [name, setName] = useState("");
	const [failure, setFailure] = useState<PublicationFailure | null>(null);
	const [published, setPublished] = useState<PublishedOutcome | null>(null);
	// Whether the sign-in control the `hub_unauthorized` refusal offers is open.
	const [reauthenticating, setReauthenticating] = useState(false);
	const nameInput = useRef<HTMLInputElement>(null);
	const resultRegion = useRef<HTMLDivElement>(null);
	const navigate = useNavigate();
	const publish = usePublishAgent();
	const locale = useI18nLocale();
	const [initialPolicy, setInitialPolicy] = useState(newHubPolicy);
	const publicationRequest = useRef<{ tuple: string; id: string } | null>(null);
	const nameSeed = useRef<{ open: boolean; id: string | null }>({
		open: false,
		id: null,
	});
	const listing = usePublishedListing(agent?.id ?? null);

	/*
	 * WHERE THE PUBLICATION GOES (design §8.4): the public hub, or one organization
	 * the viewer may publish into.
	 *
	 * The memberships read is enabled only while this dialog is OPEN and the viewer
	 * is signed in — the dialog is mounted by three surfaces that stay mounted when
	 * it is closed, so an unconditional read would ask about organizations for a
	 * dialog nobody opened.
	 */
	/*
	 * WHETHER THE ORG TARGET MAY BE OFFERED AT ALL (agent review round 1, M2).
	 *
	 * The capability gates the read itself: a backend without `radient_org` answers
	 * these operations with a masked 422, and attempting one would produce a
	 * sentence about a malformed call. `orgSurfaceReady` is the same predicate the
	 * hub page uses, and the sentence below the picker comes from the same module —
	 * one condition, one statement.
	 */
	const capabilities = useDesktopCapabilities();
	const linksEnabled = desktopFeatureEnabled(capabilities.data, "hub_links");
	const links = useHubLinks(open && linksEnabled);
	const pairingCause = usePairingCause();
	const orgState = desktopFeatureState(capabilities.data, "radient_org");
	const orgReady = orgSurfaceReady(orgState);
	const orgNotice = isAuthenticated
		? /* `?? null`: no answer yet owes the same nothing as no cause (the hook's three states). */
			orgSurfaceNotice(orgState, pairingCause ?? null)
		: null;
	const { memberships, isError: membershipsFailed } = useMembershipsQuery({
		enabled: open && isAuthenticated && orgReady,
	});
	const publishTargets = useMemo(() => usableOrgs(memberships), [memberships]);
	const blockedTargets = useMemo(
		() => planBlockedOrgs(memberships),
		[memberships],
	);
	const [targetTenant, setTargetTenant] = useState<string>(PUBLIC_TARGET);
	const targetIsOrg = targetTenant !== PUBLIC_TARGET;
	const origins = (links.data?.links ?? []).filter(
		(link) => link.kind === "agent" && link.local_id === agent?.id,
	);
	const targetLink = origins.find(
		(link) =>
			link.visibility === (targetIsOrg ? "org" : "public") &&
			link.tenant_id === (targetIsOrg ? targetTenant : null),
	);
	const otherOrigin = origins.find(
		(link) => link.link_id !== targetLink?.link_id,
	);
	const unresolvedOrigin = links.data?.unresolved.some(
		(row) => row.kind === "agent" && row.local_id === agent?.id,
	);
	const targetOrganization = publishTargets.find(
		(org) => org.tenant_id === targetTenant,
	);
	const policySource = !targetIsOrg
		? t("ui.hub.links.source_public")
		: targetOrganization?.tenant_name
			? t("ui.hub.links.source_private", {
					organization: targetOrganization.tenant_name,
				})
			: t("ui.hub.links.source_unavailable");
	/*
	 * The unnamed fallback is a translated name, not the English literal it used
	 * to be: an organization whose tenant_name the backend did not return rendered
	 * "this organization" inside every locale's sentence (ru produced «в
	 * организацию this organization»).
	 *
	 * It is its own key rather than the hub's scope.org_unnamed because it stands
	 * in a NAME slot, not a noun-phrase slot: six of the seven sentences that
	 * receive it (intro.org, not_leaving.org, title.published_org,
	 * receipt.title_org, published.org_listed, title.publish_org) already supply
	 * the noun and its case — ru says «в организацию {destination}» — so an
	 * inflected value like the accusative «эту организацию» renders «в
	 * организацию эту организацию». Hence ru carries the name-shaped idiom
	 * «без названия». scope.org_unnamed is the hub status fragment's noun phrase
	 * («в хабе этой организации») and cannot serve this slot. The seventh
	 * receiver, ui.hub.subscriptions.enable_private, supplies no noun of its own
	 * and reads «в без названия» for an unnamed org; that mismatch belongs to
	 * that frame, not to this value.
	 */
	const targetDisplayName =
		publishTargets.find((org) => org.tenant_id === targetTenant)?.tenant_name ||
		t("ui.agents.upload.target.org_unnamed");

	// Generated rather than a literal: three surfaces mount this dialog and two
	// can be in the tree at once, so a fixed id would make one label toggle the
	// other dialog's checkbox.
	const termsCheckboxId = useId();
	const nameInputId = useId();

	const { data: instructions } = useAgentSystemPrompt(
		open && agent ? agent.id : "",
	);
	const { data: profiles } = useProfiles(open);

	/*
	 * Seeded from the agent rather than from the store: the store remembers which
	 * LISTING this row was published as, and the name the user edits is the one
	 * that will be published now.
	 */
	useEffect(() => {
		// Definition polling is not a new dialog or permission to erase typing.
		if (
			open &&
			(!nameSeed.current.open || nameSeed.current.id !== (agent?.id ?? null))
		)
			setName(agent?.name ?? "");
		nameSeed.current = { open, id: agent?.id ?? null };
	}, [open, agent?.id, agent?.name]);

	useEffect(() => {
		if (!open) {
			setAgreedToTerms(false);
			setFailure(null);
			setPublished(null);
			setReauthenticating(false);
			/*
			 * The target resets with everything else. It is not a preference: it is a
			 * decision about THIS publication, and carrying "Minerva" into the next
			 * dialog would make the second press of a memorised button publish somewhere
			 * the user did not choose this time.
			 */
			setTargetTenant(PUBLIC_TARGET);
			setInitialPolicy(newHubPolicy());
			publicationRequest.current = null;
		}
	}, [open]);

	const builtinNames = useMemo(
		() =>
			(profiles ?? [])
				.filter((profile) => profile.source === "builtin")
				.map((profile) => profile.name),
		[profiles],
	);

	const reserved = isReservedBuiltinName(name, builtinNames);
	const availability = useAgentNameAvailability(name, open && isAuthenticated);

	/*
	 * The blocked-field list, extended rather than replaced: it was the dialog's
	 * one mechanism for "this cannot be submitted and here is why", and the
	 * document rules plus the locally-known reservation are more of the same
	 * question. The hub's own answers (a name it already holds, a rule it cites)
	 * come back as a treatment below instead, because they arrive with a code and a
	 * different next step.
	 */
	// Only the reserved-name branch resolves catalogue copy here. Keep it fresh
	// across language switches without remounting the dialog or resetting a draft;
	// publicationIssues' ordinary rule text remains a separate literal path.
	// biome-ignore lint/correctness/useExhaustiveDependencies: locale invalidates publicationTreatment's resolved body.
	const issues = useMemo(() => {
		const list = publicationIssues({
			name,
			description: agent?.description ?? "",
			// `null` while the body is still loading, which is not a violation.
			instructions: instructions ?? null,
			tools: toolsFromAgentTags(agent?.tags),
		});
		if (reserved) {
			// The same sentence the hub's `name_reserved_builtin` refusal gets, taken
			// from the treatment table rather than written twice.
			list.unshift({
				field: "name",
				message: publicationTreatment(
					{ code: "name_reserved_builtin", message: "" },
					{ name, hubAgentId: null },
				).body,
			});
		}
		return list;
	}, [name, agent?.description, agent?.tags, instructions, reserved, locale]);

	const treatment = failure
		? publicationTreatment(failure, {
				name,
				hubAgentId: listing?.hubAgentId ?? null,
			})
		: null;

	const submitting = publish.isPending;

	/**
	 * Publish this agent, as a new listing unless the app remembers one for it.
	 *
	 * `asNewListing` OVERRIDES that memory, and it exists because the memory can
	 * be STALE: a listing that was delisted, or that belongs to another account,
	 * turns every later attempt into a republish of a row the user cannot address,
	 * and it is only this app's persisted note that made the attempt an update in
	 * the first place. The escape is offered on exactly those refusals, and it has
	 * to send the request the store's presence would otherwise prevent — reading
	 * the store again here would undo the action that was just pressed.
	 */
	const submit = async (options?: { asNewListing?: boolean }) => {
		if (
			!agent ||
			submitting ||
			issues.length > 0 ||
			(targetIsOrg && !targetOrganization)
		)
			return;
		setFailure(null);
		/*
		 * A confirmed origin is scoped authority; public listing memory is not.
		 * Reuse the exact existing org/public link, never a public ID in an org
		 * request. Unlinked legacy public calls retain their remembered listing.
		 */
		const hubAgentId = options?.asNewListing
			? null
			: (targetLink?.hub_id ??
				(targetIsOrg ? null : (listing?.hubAgentId ?? null)));
		/*
		 * Captured BEFORE the request. The accepted-publication path writes the
		 * store on the way back, so a receipt that read it afterwards would report
		 * "update" whatever actually happened — which is the title defect this
		 * value's one reader exists to remove.
		 */
		const republishing = Boolean(hubAgentId);
		if (linksEnabled && (!links.isSuccess || otherOrigin || unresolvedOrigin))
			return;
		try {
			/*
			 * Only the name is overridden. Everything else in the document is read
			 * from the local row by the backend, which is where the instruction body
			 * actually lives — a second copy of it here is a second thing that can
			 * drift out of step with what the author wrote.
			 */
			const document: PublicationDocumentOverride = { name: name.trim() };
			const tuple = JSON.stringify({
				agent: agent.id,
				document,
				hubAgentId,
				target: targetTenant,
				policy: targetLink ? null : initialPolicy,
			});
			const operation =
				publicationRequest.current?.tuple === tuple
					? publicationRequest.current
					: { tuple, id: crypto.randomUUID() };
			publicationRequest.current = operation;
			const response = await publish.mutateAsync({
				agentId: agent.id,
				document,
				hubAgentId,
				...(linksEnabled
					? {
							policy: targetLink
								? {
										requestId: operation.id,
										...(targetLink.remote_revision && republishing
											? { expectedRemoteRevision: targetLink.remote_revision }
											: {}),
									}
								: { requestId: operation.id, ...initialPolicy },
						}
					: {}),
				target: targetIsOrg
					? { visibility: "org", tenantId: targetTenant }
					: undefined,
			});
			const result = response.result;
			const outcome: PublishedOutcome = {
				name: result?.name ?? name.trim(),
				hubAgentId: result?.agent_id ?? null,
				republished: republishing,
				orgName: targetIsOrg ? targetDisplayName : null,
				localPolicies: result?.local_link_receipt
					? publicationPolicyAcknowledged(result)
						? "complete"
						: "pending"
					: linksEnabled
						? "pending"
						: null,
			};
			setPublished(outcome);
			// Only when the hub returned a listing to point at: there is nothing to
			// report about a publication whose own result the wire did not carry.
			if (result) onPublished?.(result, outcome.republished);
		} catch (error) {
			// The refusal stays in the dialog. `isPublicationError` is the typed half;
			// anything else keeps whatever sentence the transport authored, which is
			// what an older backend's prose is. The exception path is untyped;
			// the catalogue sentence is its fallback failure body.
			setFailure(
				isPublicationError(error)
					? {
							code: error.code,
							message: error.message,
							details: error.details,
						}
					: {
							message: userFacingMessage(
								error,
								t("ui.agents.upload.failure.publish_fallback"),
							),
						},
			);
		}
	};

	const runAction = (action: PublicationAction) => {
		switch (action) {
			case "focus-name":
				/*
				 * The refusal is cleared — it is about a name the user is about to change,
				 * and leaving it up while they type would keep answering the previous
				 * question — but the VALUE IS KEPT AND SELECTED. Clearing it made this
				 * dialog report "Name must not be empty." immediately afterwards, a failure
				 * the app caused, drawn as the user's; selecting the text is what typing
				 * over it needs, which is what the clear was for.
				 */
				setFailure(null);
				requestAnimationFrame(() => {
					nameInput.current?.focus();
					nameInput.current?.select();
				});
				break;
			case "update-listing": {
				// The refusal's own id first — it names the row the hub just said it holds —
				// and the remembered one as the fallback the treatment's gate also accepts.
				const existing =
					failure?.details?.existing_agent_id ?? listing?.hubAgentId;
				if (existing) {
					onClose();
					navigate(`/agent-hub/${existing}`);
				}
				break;
			}
			case "install-builtin": {
				const builtin =
					failure?.details?.builtin_name ?? availability.builtinName;
				if (builtin) {
					onClose();
					/*
					 * The reusable-PROFILE surface, which is where the Install control is.
					 * Not `/agents/<name>`: that route's param resolves through an id-keyed
					 * lookup (`GET /v1/agents/<param>`), and a built-in's name is not its
					 * id, so the name landed on that page's "No agent selected" empty state
					 * — an action that navigated somewhere and offered nothing.
					 */
					navigate(`/agents?kind=agent&name=${encodeURIComponent(builtin)}`);
				}
				break;
			}
			case "edit-instructions":
			case "edit-agent":
				// The instruction body, the description and the rest of the document are
				// edited on the agent's own page; this dialog has no field for them, and
				// inventing one would be a second editor with its own save path.
				if (agent) {
					onClose();
					navigate(`/agents/${agent.id}`);
				}
				break;
			case "publish-as-new":
				/*
				 * The escape from a remembered listing this account cannot address.
				 * Dropping the record is what makes the next attempt a publication of a NEW
				 * listing rather than an update of a row the user cannot reach; it is a
				 * deliberate press, so nothing is published that was not asked for.
				 */
				if (agent) usePublishedListingsStore.getState().forget(agent.id);
				void submit({ asNewListing: true });
				break;
			case "sign-in":
				// The remedy is a control this dialog already owns — the credential the
				// hub refused is the one the Radient sign-in replaces; the refusal state
				// simply had no way to reach it.
				setReauthenticating(true);
				break;
			case "refresh-hub":
				onClose();
				navigate("/agent-hub", { state: { hubView: "agents" } });
				break;
			case "retry":
				void submit();
				break;
			case "open-console":
				// The organization the refused publish was aimed at, so the console
				// opens on the plan page for THAT organization. The dialog stays
				// open: the reader comes back to Retry once the plan is active.
				openConsolePage(subscribeUrlFor(targetIsOrg ? targetTenant : null));
				break;
		}
	};

	const agentName = agent?.name ?? "";
	/*
	 * The title describes the action, and once the action has been ANSWERED it
	 * describes what happened: a receipt is not a question about updating. WHY it is
	 * not derived from `listing` alone: an accepted publication writes
	 * `published-listings-store` while this dialog is still open, so a first publish
	 * flipped its own headline to "Update the Agent Hub listing …" above a panel
	 * saying the listing was CREATED — and the two states became impossible to tell
	 * apart from their own frames.
	 */
	const title = publishDialogTitle({
		agentName,
		published,
		targetIsOrg,
		targetDisplayName,
		hasListing: Boolean(listing),
	});

	/*
	 * Where focus goes when a RESULT renders, and why it goes to a SINK.
	 *
	 * WHAT WAS WRONG. Radix moves focus into the dialog container as the panel
	 * opens, and this dialog's own submit button leaves the DOM the moment an
	 * outcome replaces the form. Blink then resolves the focus that element was
	 * holding DURING that mutation, and the target it picks is not fixed: sometimes
	 * the container, sometimes the newly rendered action row. So the result states
	 * drew the theme's 2px accent ring around whatever won — a ring pointing at
	 * something nobody can use, the accent spent twice in the light themes — and
	 * left Enter doing nothing.
	 *
	 * WHY NOT "FOCUS THE PRIMARY ACTION", which is the obvious repair and the one
	 * this change shipped first. It does pin WHERE focus goes (a layout effect runs
	 * after the mutations and before the paint, so it beats the engine's fixup), but
	 * it does NOT pin whether the ring is DRAWN. `:focus-visible` for a
	 * programmatically focused element is decided from the engine's last-interaction
	 * modality — the app cannot set that, and in this rig a synthetic click does not
	 * set it deterministically — so the same code photographed a ringed primary
	 * action on one theme-pass and a bare one on the next. Measured: two
	 * twelve-theme passes of `published`, 1-2 themes flipping between exactly two
	 * hashes, the difference confined to the footer's action row (`204x72+604+520`,
	 * max delta 13/255, sub-perceptual, which is why a `-fuzz 5%` comparison had
	 * called it clean). A frame that records the engine's modality guess is not
	 * reproducible evidence.
	 *
	 * SO THE RING IS REMOVED INSTEAD, on a region that is not a control, and the
	 * panel's own container is silenced with it (`dialogProps` on the primitive
	 * below). The sink is a plain container: it carries `outline-none`, which is the
	 * stylesheet's own sanctioned case ("focus is moved there programmatically and a
	 * ring would be noise" — `styles/index.css`), and it is the only thing focused in
	 * these states, so no ring can appear wherever the engine's heuristic lands. The
	 * actions stay reachable in one Tab press, which is where their own rings come
	 * from.
	 *
	 * Keyed on the two pieces of state rather than on the derived treatment: the
	 * treatment object is rebuilt on every render, so an effect on it would steal
	 * focus back from the user while they type.
	 */
	useLayoutEffect(() => {
		if (!failure && !published) return;
		resultRegion.current?.focus();
	}, [failure, published]);

	const actions = published ? (
		<>
			<SecondaryButton
				onClick={onClose}
				data-tour-tag="upload-agent-dialog-cancel-button"
			>
				{t("ui.common.actions.close")}
			</SecondaryButton>
			{published.hubAgentId && (
				<PrimaryButton
					onClick={() => {
						onClose();
						navigate(`/agent-hub/${published.hubAgentId}`);
					}}
				>
					{t("ui.agents.upload.action.open_listing")}
				</PrimaryButton>
			)}
		</>
	) : treatment ? (
		<>
			<SecondaryButton
				onClick={onClose}
				data-tour-tag="upload-agent-dialog-cancel-button"
			>
				{t("ui.common.actions.close")}
			</SecondaryButton>
			{treatment.actions.map((action, index) =>
				// The first action is the primary: the order is the contract's, and it
				// puts the one step that resolves the refusal first.
				index === 0 ? (
					<PrimaryButton
						key={action}
						onClick={() => runAction(action)}
						disabled={submitting}
					>
						{PUBLICATION_ACTION_LABEL[action]}
					</PrimaryButton>
				) : (
					<SecondaryButton
						key={action}
						onClick={() => runAction(action)}
						disabled={submitting}
					>
						{PUBLICATION_ACTION_LABEL[action]}
					</SecondaryButton>
				),
			)}
		</>
	) : (
		<>
			<SecondaryButton
				onClick={onClose}
				data-tour-tag="upload-agent-dialog-cancel-button"
			>
				{t("ui.common.actions.cancel")}
			</SecondaryButton>
			{/*
			 * The pre-flight block names fields this dialog has NO control for (the
			 * description, the instruction body), so the block gets a route with them:
			 * the agent's own page holds both. Without it the state was a list of
			 * problems above a disabled button and nothing to do about them — the same
			 * defect the refusal treatments now answer for the fields they name.
			 */}
			{issues.some((issue) => issue.field !== "name") && (
				<SecondaryButton
					onClick={() => {
						if (agent) {
							onClose();
							navigate(`/agents/${agent.id}`);
						}
					}}
				>
					{t("ui.agents.upload.action.edit_agent")}
				</SecondaryButton>
			)}
			{isAuthenticated && (
				<PrimaryButton
					data-testid="publish-submit"
					onClick={() => void submit()}
					disabled={
						(targetIsOrg && !targetOrganization) ||
						!agreedToTerms ||
						issues.length > 0 ||
						!name.trim() ||
						submitting ||
						(linksEnabled &&
							(!links.isSuccess || !!otherOrigin || !!unresolvedOrigin))
					}
				>
					{/*
					 * `listing && !targetIsOrg`: a remembered public listing never becomes an
					 * update of an org target, because an org publication is always a NEW
					 * document (the remembered id is a public listing's, and the submit path
					 * drops it — see `submit`). A label promising an update on a press that
					 * creates would be the receipt's own defect, one control earlier.
					 */}
					{submitting
						? t("ui.agents.upload.action.publishing")
						: listing && !targetIsOrg
							? t("ui.agents.upload.action.update_listing")
							: t("ui.agents.upload.action.publish")}
				</PrimaryButton>
			)}
		</>
	);

	return (
		<BaseDialog
			open={open}
			onClose={onClose}
			title={title}
			maxWidth="sm"
			fullWidth
			actions={actions}
			dataTourTag="upload-agent-dialog"
			/*
			 * The container is a focus SINK, not a control: Radix moves focus onto it as
			 * the panel opens, and it is the element that holds focus in every pre-submit
			 * state. A ring around the whole panel is a ring around something nobody can
			 * use — the defect design round 1 filed as D5 — and, because `:focus-visible`
			 * for a programmatically focused element is decided by the engine's
			 * last-interaction modality, whether that ring is DRAWN flips between
			 * otherwise-identical passes. That is what made `pre-validation-blocked`'s
			 * frames unreproducible even after the result states were pinned.
			 *
			 * Scoped to this dialog through `dialogProps` rather than changed in
			 * `BaseDialog`, deliberately: the primitive is shared with five other dialogs
			 * whose frames this change does not re-take, and a shared visual change would
			 * silently invalidate them. `outline-none` here is the stylesheet's own
			 * sanctioned case for it ("focus is moved there programmatically and a ring
			 * would be noise"), and it is why the container keeps `tabIndex` and the
			 * focus trap: only the ring goes.
			 */
			dialogProps={{ className: "outline-none" }}
		>
			{/*
			 * The result region is also the focus SINK for a refusal or a receipt: see
			 * the layout effect above for why focus is moved here rather than onto the
			 * action, and `styles/index.css` for the `outline-none` case it is the
			 * sanctioned example of. In the pre-submit states the sink is not focusable
			 * and the ring belongs to the name field, which is where Radix puts focus.
			 */}
			<div
				ref={resultRegion}
				tabIndex={failure || published ? -1 : undefined}
				className={cn(
					"flex flex-col gap-4",
					(failure || published) && "outline-none",
				)}
			>
				{!isAuthenticated ? (
					<div className="flex flex-col items-center gap-6 text-center">
						<p className="text-body text-ink">
							{t("ui.agents.upload.sign_in.needed")}
						</p>
						<RadientAuthButtons
							titleText={t("ui.agents.upload.sign_in.title_continue")}
							descriptionText=""
							onSignInSuccess={onSignInSuccess}
						/>
					</div>
				) : published ? (
					/*
					 * `aria-live` alone rather than `role="status"`: the role asks for an
					 * `<output>` element, which this callout is not (it is the shared
					 * Alert), and the polite live region is the part that actually
					 * announces the outcome. Polite rather than `alert` because this
					 * confirms work that is already done instead of interrupting it —
					 * the same reasoning `working-line.tsx` records for its own region.
					 */
					<Alert variant="success" aria-live="polite">
						<AlertTitle>
							{published.orgName
								? t("ui.agents.upload.receipt.title_org", {
										destination: published.orgName,
									})
								: published.republished
									? t("ui.agents.upload.receipt.title_updated")
									: t("ui.agents.upload.receipt.title_hub")}
						</AlertTitle>
						<AlertDescription>
							{published.orgName
								? t("ui.agents.upload.published.org_listed", {
										name: published.name,
										destination: published.orgName,
									})
								: published.republished
									? t("ui.agents.upload.published.republished", {
											name: published.name,
										})
									: t("ui.agents.upload.published.listed", {
											name: published.name,
										})}
						</AlertDescription>
						<AlertDescription className="text-ink-muted">
							{t("ui.agents.upload.sign_in.nothing_left")}
						</AlertDescription>
					</Alert>
				) : treatment && failure ? (
					/*
					 * `role="alert"` here rather than on the Alert primitive: this node
					 * MOUNTS in response to the user submitting, which is the case the
					 * primitive's own comment says belongs to the caller.
					 */
					<Alert variant={treatment.variant} role="alert">
						<AlertTitle>{treatment.headline}</AlertTitle>
						<AlertDescription>{treatment.body}</AlertDescription>
						{treatment.note && (
							<AlertDescription className="text-ink-muted">
								{treatment.note}
							</AlertDescription>
						)}
					</Alert>
				) : null}

				{treatment && reauthenticating && (
					/*
					 * The `hub_unauthorized` remedy. This is the sign-in control rather than
					 * the signed-out panel above because the two facts are different: the app's
					 * own `isAuthenticated` can be true while the hub refuses the credential
					 * this machine presents, which is exactly when the backend emits that code.
					 */
					<div className="flex flex-col items-center gap-6 text-center">
						<p className="text-body text-ink">
							{t("ui.agents.upload.sign_in.reauthenticate")}
						</p>
						<RadientAuthButtons
							titleText={t("ui.agents.upload.sign_in.title_again")}
							descriptionText=""
							onSignInSuccess={() => {
								// The refusal was about the credential, so it stops being the question
								// on screen the moment a new one is in hand.
								setReauthenticating(false);
								setFailure(null);
								onSignInSuccess?.();
							}}
						/>
					</div>
				)}

				{published?.localPolicies === "pending" && (
					<p role="alert" className="text-body-sm text-warning">
						{t("ui.hub.skills.policy_pending")}
					</p>
				)}
				{!published && linksEnabled && (
					<div className="flex flex-col gap-3">
						{links.isLoading ? (
							<p className="text-meta text-ink-muted">
								{t("ui.hub.links.loading")}
							</p>
						) : links.error ? (
							<p role="alert" className="text-body-sm text-warning">
								{t("ui.hub.links.load_failed")}
							</p>
						) : otherOrigin ? (
							<p className="text-body-sm text-warning">
								{t("ui.hub.subscriptions.source_separation", {
									currentSource: hubLinkSourceName(otherOrigin),
									newSource: policySource,
								})}
							</p>
						) : unresolvedOrigin ? (
							<p className="text-body-sm text-warning">
								{t("ui.hub.links.source_unavailable")}
							</p>
						) : targetLink ? (
							<HubLinkPolicyControls link={targetLink} />
						) : (
							<HubInitialPolicyFields
								value={initialPolicy}
								onChange={setInitialPolicy}
								source={policySource}
								item={name || agentName}
								visibility={targetIsOrg ? "org" : "public"}
								organization={targetIsOrg ? targetDisplayName : null}
								destinationKey={`${targetTenant}:${agent?.id ?? ""}`}
								canEnableAutoPush={false}
								disabled={submitting || !links.isSuccess}
							/>
						)}
					</div>
				)}
				{!published && !treatment && (
					<>
						<p className="text-body text-ink">
							{targetIsOrg
								? t("ui.agents.upload.intro.org", {
										destination: targetDisplayName,
									})
								: t("ui.agents.upload.intro.public")}
						</p>
						<ul className="list-disc space-y-1 ps-5 text-body text-ink-muted">
							<li>{t("ui.agents.upload.list.name")}</li>
							<li>{t("ui.agents.upload.list.instructions")}</li>
							<li>{t("ui.agents.upload.list.surface")}</li>
						</ul>
						<p className="text-body text-ink">
							{targetIsOrg
								? t("ui.agents.upload.not_leaving.org", {
										destination: targetDisplayName,
									})
								: t("ui.agents.upload.not_leaving.public")}
						</p>

						{/*
						 * THE PUBLICATION TARGET (design §8.4).
						 *
						 * Rendered only when the viewer has SOME organization relationship to show —
						 * one they may publish into, or one whose plan blocks it. A viewer with
						 * neither sees no new control at all: a picker holding one option is a
						 * control that cannot change anything, and the public hub is what the dialog
						 * published to before this change.
						 *
						 * A BLOCKED organization is shown DISABLED rather than omitted, with the
						 * upgrade hint beside the control. Omitting it would leave a member whose
						 * team plan lapsed with no sign the organization exists at all — the state
						 * §8.4 names — and a member whose organization is simply absent from a list
						 * cannot tell that from an organization they were never in.
						 *
						 * THE TWO SENTENCES BESIDE NO PICKER exist because "no pointer" and "the read
						 * failed" are different facts (agent review round 1, m1): `membershipsFailed`
						 * with no cached rows used to render the picker's own failure line NOWHERE,
						 * because that line lived inside this gate. The capability absence is the
						 * third (M2) and it comes first: a backend that predates the org operations
						 * cannot be retried into answering them.
						 */}
						{publishTargets.length > 0 || blockedTargets.length > 0 ? (
							<div className="flex flex-col gap-1.5">
								<Label htmlFor={`${termsCheckboxId}-target`}>
									{t("ui.agents.upload.target.label")}
								</Label>
								<Select
									value={targetTenant}
									onValueChange={(value) => {
										setTargetTenant(value);
										setInitialPolicy(newHubPolicy());
										publicationRequest.current = null;
									}}
								>
									<SelectTrigger
										id={`${termsCheckboxId}-target`}
										className="w-full"
										data-testid="publish-target"
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value={PUBLIC_TARGET}>
											{t("ui.hub.pages.scope.public")}
										</SelectItem>
										{publishTargets.map((org) => (
											<SelectItem key={org.tenant_id} value={org.tenant_id}>
												{org.tenant_name || t("ui.hub.pages.scope.org_label")}
											</SelectItem>
										))}
										{blockedTargets.map((org) => (
											/*
											 * The reason rides the ITEM's label rather than a tooltip: a Radix
											 * disabled item takes no pointer events, so a tooltip on it would be
											 * unreachable by exactly the reader it is for.
											 */
											<SelectItem
												key={org.tenant_id}
												value={org.tenant_id}
												disabled
											>
												{org.tenant_name || t("ui.hub.pages.scope.org_label")}{" "}
												{t("ui.agents.upload.target.upgrade")}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<p
									className="text-meta text-ink-muted"
									data-testid="publish-target-hint"
								>
									{blockedTargets.length > 0
										? t("ui.agents.upload.target.blocked_hint", {
												count: blockedTargets.length,
												org:
													blockedTargets[0].tenant_name ||
													t("ui.hub.pages.scope.org_unnamed"),
											})
										: t("ui.agents.upload.target.visibility_hint_public")}
									{/*
									 * The hint says the plan is activated in the Radient console;
									 * this is the way there (onboarding audit U4). With exactly one
									 * blocked organization the link opens that organization's plan
									 * page; with several it opens the console's own chooser, because
									 * guessing one of them would open the wrong organization.
									 */}
									{blockedTargets.length > 0 ? (
										<>
											{" "}
											<Button
												variant="link"
												size="sm"
												data-testid="publish-target-console-link"
												onClick={() =>
													openConsolePage(
														subscribeUrlFor(
															blockedTargets.length === 1
																? blockedTargets[0].tenant_id
																: null,
														),
													)
												}
											>
												{PUBLICATION_ACTION_LABEL["open-console"]}
											</Button>
										</>
									) : null}
								</p>
							</div>
						) : orgNotice ? (
							<p
								className="text-meta text-ink-muted"
								data-testid="publish-target-unavailable"
							>
								{orgNotice}
							</p>
						) : membershipsFailed ? (
							<p
								className="text-meta text-ink-muted"
								data-testid="publish-target-failed"
							>
								{t("ui.agents.upload.target.orgs_unread")}
							</p>
						) : null}

						{issues.length > 0 && (
							// The one boundary inside the dialog: this list has to read as a
							// blocker rather than as more body copy, and it is what disables
							// the submit button.
							<Alert variant="danger">
								<AlertTitle>
									{t("ui.agents.upload.error.cannot_publish")}
								</AlertTitle>
								<ul className="list-disc space-y-1 ps-5">
									{issues.map((issue) => (
										<li key={`${issue.field}:${issue.message}`}>
											{issue.message}
										</li>
									))}
								</ul>
							</Alert>
						)}

						<div className="flex flex-col gap-1.5">
							<Label htmlFor={nameInputId}>
								{t("ui.agents.upload.field.name_label")}
							</Label>
							<Input
								id={nameInputId}
								// A typed name: direction from its own text, not the locale.
								dir={userTextDir(name)}
								ref={nameInput}
								value={name}
								onChange={(event) => setName(event.target.value)}
								autoComplete="off"
								spellCheck={false}
								aria-invalid={issues.some((issue) => issue.field === "name")}
								aria-describedby={`${nameInputId}-hint`}
							/>
							<p
								id={`${nameInputId}-hint`}
								className="text-meta text-ink-muted"
							>
								{/*
								 * No word about spaces. The hub is mid-relaxation on exactly that rule
								 * and stores names spelled the way a person spells them, so a hint
								 * promising "no spaces" would state a rule the server does not have
								 * — and a reader who believed it would stop typing the name they
								 * wanted. The separators and the cap are the rules that hold.
								 */}
								{t("ui.agents.upload.field.name_hint")}
							</p>
							{/*
							 * SUPPRESSED FOR AN ORG TARGET, and the reason is a namespace fact
							 * rather than a layout one: the availability route the hook calls is the
							 * hub's PUBLIC name check (§4.4's org check is per-tenant), so its answer is
							 * about names held on the public hub. Rendering "that name is taken" under a
							 * picker set to an organization would refuse a name the organization is free
							 * to use — a courtesy check stating a rule that does not apply.
							 */}
							{!targetIsOrg && availabilityLine(availability)}
						</div>

						<div className="flex gap-3">
							{/* The box is centred in the first line of the consent text
							    rather than nudged with a margin, so it stays aligned if the
							    copy rewraps. */}
							<span className="flex h-5 shrink-0 items-center">
								<Checkbox
									id={termsCheckboxId}
									name="termsAgreement"
									// A stable hook for the stories that have to SUBMIT to reach
									// a refusal: the states this dialog exists for cannot be
									// photographed without pressing the two controls that get
									// there.
									data-testid="publish-consent"
									checked={agreedToTerms}
									onCheckedChange={(checked) =>
										setAgreedToTerms(checked === true)
									}
								/>
							</span>
							<Label
								htmlFor={termsCheckboxId}
								className="block font-normal text-body text-ink"
							>
								{t("ui.agents.upload.terms.lead")}{" "}
								{/* An anchor is interactive content, so clicking it does not
								    also toggle the checkbox the label owns. */}
								<a
									href="https://radienthq.com/terms"
									target="_blank"
									rel="noopener noreferrer"
									className="text-accent underline-offset-4 hover:text-accent-hover hover:underline"
								>
									{t("ui.agents.upload.terms.link")}
								</a>{" "}
								{t("ui.agents.upload.terms.tail")}
							</Label>
						</div>
					</>
				)}

				{(published || treatment) && agentName && (
					// The refusal is about this agent, and the dialog's own title is the
					// only other place that says which one — worth restating once the
					// title has scrolled out of the reader's attention.
					<p className="text-meta text-ink-muted">
						{t("ui.agents.upload.availability.agent_label")} {agentName}
					</p>
				)}
			</div>
		</BaseDialog>
	);
};

/**
 * What the hub says about the name being typed, or nothing at all.
 *
 * Deliberately never a semantic ink, and never a reason to disable submit on its
 * own: `taken` and `reserved` come from a courtesy check that can be a second
 * stale, and a client gate built on a stale answer blocks a publication the hub
 * would accept. The refusal that counts arrives from the publication itself,
 * where it comes with a code and a next step. What this line buys is that the
 * author usually finds out before submitting.
 */
const availabilityLine = (availability: {
	state: string;
	builtinName: string | null;
}) => {
	switch (availability.state) {
		case "checking":
			return (
				<p className="text-meta text-ink-muted">
					{t("ui.agents.upload.availability.checking")}
				</p>
			);
		case "available":
			/*
			 * "Looks free", not "is free". The availability route deliberately does
			 * not consult the seconds-long reservations a publish holds, so a name can
			 * read as free here and still come back `name_claim_in_flight` on submit —
			 * the expected shape of the two answers, and the submit's is the
			 * authoritative one. A promise of "free" here would make that refusal read
			 * as a bug.
			 */
			return (
				<p className="text-meta text-ink-muted">
					{t("ui.agents.upload.availability.free")}
				</p>
			);
		case "taken":
			return (
				<p className="text-meta text-ink">
					{t("ui.agents.upload.availability.taken")}
				</p>
			);
		case "reserved":
			/*
			 * The field line holds only what it uniquely holds: the built-in's canonical
			 * spelling — the one the author has to type — and that the reservation is the
			 * HUB's rather than this app's opinion. The refusal itself is the alert above,
			 * which already says that a built-in's name cannot be published; restating it
			 * here put one fact on screen twice, 40px apart, and made a courtesy line
			 * outrank the alert's refusal ink in the slot's own register (§9).
			 */
			return (
				<p className="text-meta text-ink-muted">
					{availability.builtinName
						? t("ui.agents.upload.availability.reserved_named", {
								name: availability.builtinName,
							})
						: t("ui.agents.upload.availability.reserved_unnamed")}
				</p>
			);
		default:
			// "unknown" renders nothing: an unanswered courtesy check is not a refusal,
			// and a sentence saying so would put a warning on a name that is probably
			// fine.
			return null;
	}
};

/** Re-exported so a story can build the same dialog with mocked inputs. */
export type { UploadAgentDialogProps };
