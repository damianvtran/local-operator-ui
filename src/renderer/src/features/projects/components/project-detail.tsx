import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * One project's detail screen (`/projects/:projectId`).
 *
 * WHAT IT OWNS: the reads/writes for one project (via the hooks module), the
 * delete / start-session dialogs, and the wiring of every block to its ops.
 * Since the inline-edit slice (operator, 2026-09-30) the RECORD'S FIELDS are
 * edited in place by `project-editors.tsx` — the edit dialog and its Edit
 * button retired — and this file's remaining job is the one write door they
 * share (`commitFields`), the pane wrapper that carries the shared save
 * announcement, and the section composition.
 *
 * THE REFUSALS ARE TOASTS for the row-level acts (milestone toggle, link,
 * unlink, quick-send) and IN-FIELD for a refused field save (the inline
 * editor holds the attempted value and this screen's editors show the
 * backend's sentence beside it) — the distinction
 * `delete-conversation-dialog.tsx` states: a refusal that arrives while a
 * dialog is up belongs to that dialog, and one that arrives from a row control
 * has no dialog to inhabit, so the toast is the honest surface.
 *
 * TITLE-FIRST, KEY-SECOND: the heading is the display name (`title`, falling
 * back to `name` — the backend's own precedence), and when a title is set the
 * addressing key sits under it in the machine voice. Every route, verb and
 * filename still addresses the project by `name`; this screen decides only
 * what a reader sees first. AND IT WRAPS: a long title is never ellipsised
 * (operator, 2026-09-30) — the header carries the whole title the author gave
 * the project, because a clipped one is exactly how the title "did not show
 * up as the main ticket title".
 *
 * THE PROGRESS SECTION IS CONDITIONAL, and the condition states a rule: a
 * project whose history has entries shows them in the feed, whose newest entry
 * IS the current progress (the store keeps `progress` and the log's tail in
 * step). The separate "Progress" block renders only for a row with no history
 * — a record written before the log existed — so the current pointer is
 * never lost and never drawn twice.
 *
 * QUICK-SEND GOES THROUGH THE CHAT'S OWN ADMISSION PATH (`admitChatDraft`):
 * the message is a normal user message with the composer's own receipts,
 * busy-resend and `steer` semantics. The strip is the door and this screen
 * owns the outcome's words; nothing here talks to the transport directly.
 *
 * START-SESSION creates a canonical session on the target the picker chose,
 * links it, seeds its composer with an editable prompt and lands on the
 * session through `openConversation` (the one owner of a switch's URL write) —
 * the prompt is deliberately NOT auto-sent.
 */

import { refusalRemedy } from "@features/chat/chat-temporary";
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useTeamLabelFor } from "@shared/api/local-operator/profile-hooks";
import { Spinner } from "@shared/components/common/spinner";
import { InlineEditPane } from "@shared/components/inline-edit";
import { Alert, Button } from "@shared/components/ui";
import {
	admitChatDraft,
	paneDraftKey,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { showErrorToast, showSuccessToast } from "@shared/utils/toast-manager";
import { ArrowLeft, Trash2 } from "lucide-react";
import type { FC } from "react";
import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BridgeMentionsEnabled } from "../../chat/components/bridge-mention-pill";
import { openConversation } from "../../chat/open-conversation";
import { encodeAttachments } from "../../chat/utils/attachment-encode";
import {
	fileOverflowRefusal,
	imageOverflowRefusal,
	unreadableAttachmentRefusal,
} from "../../chat/utils/attachment-read";
import { messageBudgetRefusal } from "../../chat/utils/message-budget";
import {
	useDeleteProject,
	useLinkProjectSession,
	useProjectDetail,
	useRemoveProjectMilestone,
	useSetProjectMilestone,
	useUnlinkProjectSession,
	useUpdateProject,
} from "../hooks/use-projects-queries";
import { ProjectMarkdown } from "../project-markdown";
import {
	milestoneSummaryLabel,
	progressLine,
	projectDisplayName,
	sessionLabel,
	sessionTargetLabel,
	startSessionPrompt,
} from "../project-model";
import { ProjectDeleteDialog } from "./project-delete-dialog";
import {
	type CommitProjectFields,
	ProjectDescriptionBlock,
	ProjectHeaderIdentity,
	ProjectStatusField,
} from "./project-editors";
import { ProjectLinks } from "./project-links";
import { ProjectMilestones } from "./project-milestones";
import { ProjectProperties } from "./project-properties";
import { ProjectRequestUpdateButton } from "./project-request-update-button";
import {
	ProjectStartSessionDialog,
	type StartSessionSelection,
} from "./project-start-session";
import { ProjectTodos } from "./project-todos";
import { ProjectUpdates } from "./project-updates";

/**
 * The daemon's own category for a row that is gone, read off `detail.code` in
 * the 404 body. The route answers it for a key no row holds - including one
 * deleted between the list read and this page's own fetch - and the page maps
 * exactly this one to a crafted sentence (design round 1, D2).
 */
const PROJECT_NOT_FOUND_CODE = "project_not_found";

/**
 * The detail screen hosted OUTSIDE the Projects route — today the chat
 * canvas's Projects view (operator, 2026-11-15: "essentially the same project
 * details view component ... with the difference being that we don't need the
 * component that sends a message to the agent since we're already viewing the
 * chat").
 *
 * WHY A PROP AND NOT A COPY: the canvas must show the identical record —
 * fields, milestones, update history, attachments and their lightbox — and a
 * second composition of these blocks is exactly the drift the operator's
 * "the same component" rules out. So the host changes only what assumes the
 * `/projects` route:
 *  - `onBack` replaces the `All projects` navigation (the header link, the
 *    error state's escape, and the landing after a delete), because leaving
 *    the chat for the Projects tab is not what "back" means inside the canvas;
 *  - the quick-send family (`ProjectQuickSend` and each linked row's message
 *    button) is omitted, because the conversation's own composer is on screen.
 * Every other block renders through the same code path as the route.
 */
export type ProjectDetailEmbedding = {
	/** Returns to the host's list (the canvas's linked projects). */
	onBack: () => void;
	/** The back link's label, already localized by the host. */
	backLabel: string;
	/**
	 * Move keyboard focus to the back link once the record renders (canvas
	 * round-1 U3): the host swaps its list for this screen, so the row that had
	 * focus unmounts and focus would otherwise fall to <body>. Once per mount,
	 * so a refetch or an inline save never yanks focus back to the top.
	 */
	focusOnMount?: boolean;
};

type ProjectDetailScreenProps = {
	projectKey: string;
	nowMs: number;
	/** Set when hosted outside the Projects route; see {@link ProjectDetailEmbedding}. */
	embedded?: ProjectDetailEmbedding;
};

export const ProjectDetailScreen: FC<ProjectDetailScreenProps> = ({
	projectKey,
	nowMs,
	embedded,
}) => {
	useI18nLocale();
	const navigate = useNavigate();
	/* The one "leave this record" door: the route's list, or the host's. */
	const goBack = () => {
		if (embedded) embedded.onBack();
		else void navigate("/projects");
	};
	const backLabel =
		embedded?.backLabel ?? t("ui.projects.project_detail.all_projects");
	const focusedOnMount = useRef(false);
	const wantsFocus = embedded?.focusOnMount === true;
	const backLinkRef = useCallback(
		(node: HTMLButtonElement | null) => {
			if (!node || !wantsFocus || focusedOnMount.current) return;
			focusedOnMount.current = true;
			node.focus();
		},
		[wantsFocus],
	);
	const capabilities = useDesktopCapabilities();
	/*
	 * The team the `Managed by` line names, read the way every other human-read
	 * surface reads it (round 1, R1-3/D5): the same catalogue and gate as
	 * `teamDisplayName`, so this page cannot name a team differently from the
	 * start-session picker on top of it. A slug with no resolvable row renders
	 * as itself.
	 */
	const teamLabelFor = useTeamLabelFor(
		desktopFeatureEnabled(capabilities.data, "team_catalogue"),
	);
	const detail = useProjectDetail(projectKey, true);
	// Pre-log `project.progress` shares `project-updates.tsx`'s provenance gate:
	// only a known local reporting session activates `bridge://` chips;
	// `"operator"`, `""`, remote, and unknown reporters stay plain text.
	const localProgressReporter = useCanonicalSessionsStore((state) => {
		const reporter = detail.data?.project.progress_reported_by;
		return Boolean(
			reporter &&
				state.sessionsById[reporter]?.locality === "local" &&
				state.placementFacts[reporter]?.locality !== "remote",
		);
	});
	const update = useUpdateProject();
	const remove = useDeleteProject();
	const setMilestone = useSetProjectMilestone();
	const removeMilestone = useRemoveProjectMilestone();
	const link = useLinkProjectSession();
	const unlink = useUnlinkProjectSession();
	const [deleting, setDeleting] = useState(false);
	const [starting, setStarting] = useState(false);

	const busy =
		update.isPending ||
		remove.isPending ||
		setMilestone.isPending ||
		removeMilestone.isPending ||
		link.isPending ||
		unlink.isPending;

	if (detail.isLoading) {
		return (
			<div className="flex justify-center py-16">
				<Spinner label={t("ui.projects.project_detail.loading_project")} />
			</div>
		);
	}

	if (detail.isError || !detail.data) {
		/*
		 * A MISSING ROW IS SAID IN THE APP'S OWN WORDS (design round 1, D2). The
		 * daemon's refusal for a row that is gone is `no such project` - lowercase,
		 * no next step - and passing it through made the state read as a defect of
		 * this page rather than as a fact about the row. The category is declared
		 * on the wire (`detail.code`), so it is read rather than matched against a
		 * sentence; anything else keeps the transport's own words, the same
		 * passthrough the list uses, now with the same way back (`Try again`, the
		 * list's own recovery, design round 1 D5 there).
		 */
		const gone =
			detail.error instanceof DesktopControlError &&
			(detail.error.code === PROJECT_NOT_FOUND_CODE ||
				detail.error.status === 404);
		return (
			<div className="mx-auto flex w-full max-w-200 flex-col items-start gap-4">
				<Alert variant="danger" className="w-full">
					{gone
						? t(
								"ui.projects.project_detail.this_project_could_not_be_found_it_may_have_been_deleted",
							)
						: detail.error instanceof Error && detail.error.message
							? detail.error.message
							: t("ui.projects.project_detail.the_project_could_not_be_read")}
				</Alert>
				<div className="flex items-center gap-2">
					{/*
					 * THE PAIR MATCHES IN SIZE (design round 2, D5): `Try again` was a
					 * `size="sm"` control beside the default-size escape the page has
					 * always drawn, and a one-step height mismatch between two adjacent
					 * recoveries reads built-by-hand - hierarchy here belongs to the
					 * variant, not to the height. The list's own `Try again` keeps its
					 * `sm` size: it stands alone there, with nothing to mismatch.
					 */}
					<Button variant="secondary" onClick={() => void detail.refetch()}>
						{t("ui.projects.project_detail.try_again")}
					</Button>
					<Button variant="secondary" onClick={goBack}>
						<ArrowLeft className="rtl:-scale-x-100" />
						{backLabel}
					</Button>
				</div>
			</div>
		);
	}

	const { project, links } = detail.data;
	const displayName = projectDisplayName(project);
	/*
	 * THE ONE WRITE DOOR for every field editor on this screen: the record's
	 * own key and the caller's fields object, straight into
	 * `useUpdateProject` - which is what makes a field's save a partial PATCH
	 * by construction rather than by discipline. A plain function, not a
	 * `useCallback`: it is created after the early returns, and a hook cannot
	 * live there; nothing downstream memoises on its identity.
	 */
	const commitFields: CommitProjectFields = (fields, options) =>
		update.mutateAsync({
			key: project.id,
			fields,
			...(options?.forceDone === true ? { forceDone: true } : {}),
		});
	/*
	 * THE TEAM'S HUMAN NAME (the team-labels lane, `69d088ec52`, carried through
	 * this slice's restructure): the Properties Team row DISPLAYS the
	 * catalogue's label - resolved through the same `useTeamLabelFor` hook and
	 * feature gate every other human-read surface uses, so this page cannot
	 * name a team differently from the start-session picker on top of it - while
	 * the field still EDITS the raw slug the wire stores. The header's
	 * `Managed by` line, this resolution's original site, retired with the
	 * inline-edit slice; the row below is where it moved.
	 */
	const teamLabel = project.team ? teamLabelFor(project.team) : null;
	const milestoneSummary = milestoneSummaryLabel(
		project.milestones.filter((item) => item.completed_at !== null).length,
		project.milestones.length,
	);

	/**
	 * One quick-send, through the composer's own admission path.
	 *
	 * The draft key is resolved the way the chat pane resolves it
	 * (`paneDraftKey`), so a session that already has a row carrying a claim
	 * gets that row rather than a second one beside it — the same
	 * one-row-per-conversation rule every send obeys. `null` back from the
	 * admission means nothing was sent (a send is already in flight for that
	 * row); that is said rather than silently swallowed.
	 *
	 * THE IMAGE HALF RUNS HERE, the way it runs in the chat's send and the
	 * mini's (both encode the attachments before they admit): the strip hands
	 * over the pasted attachments, and this screen — which owns the words —
	 * refuses an unreadable file or an over-budget payload before admission,
	 * while the strip still holds the draft (issue #790), then admits the
	 * images beside the text. The attachment list travels into the admission
	 * too: it is the payload identity `payloadMatchesClaim` compares, and two
	 * image-only sends with an empty list would read as one message replayed.
	 */
	const quickSend = async (
		sessionId: string,
		text: string,
		mode: "prompt" | "steer",
		attachments: string[],
	): Promise<boolean> => {
		const store = useCanonicalSessionsStore.getState();
		const key = paneDraftKey(null, sessionId, store.drafts);
		if (!key) return false;
		try {
			const { images, files, failures, overflow, fileOverflow } =
				await encodeAttachments(attachments, text, {
					remoteOwned: remoteOwnedId(
						store.sessions,
						store.placementFacts,
						sessionId,
					),
				});
			const unreadableRefusal = unreadableAttachmentRefusal(failures);
			if (unreadableRefusal) {
				showErrorToast(unreadableRefusal);
				return false;
			}
			const overflowRefusal = imageOverflowRefusal(overflow);
			if (overflowRefusal) {
				showErrorToast(overflowRefusal);
				return false;
			}
			const fileOverflowMessage = fileOverflowRefusal(fileOverflow);
			if (fileOverflowMessage) {
				showErrorToast(fileOverflowMessage);
				return false;
			}
			const budgetRefusal = messageBudgetRefusal(text, images);
			if (budgetRefusal) {
				showErrorToast(budgetRefusal);
				return false;
			}
			const admitted = await admitChatDraft(
				key,
				{
					text,
					attachments,
					images,
					mode,
					cwd: store.cwd,
					...(files.length ? { files } : {}),
				},
				sessionId,
			);
			if (admitted === null) {
				showErrorToast(
					t(
						"ui.projects.project_detail.that_session_already_has_a_message_going_out_try_again_in_a_momen",
					),
				);
				return false;
			}
			const row = links.find((item) => item.session_id === sessionId);
			showSuccessToast(
				t("ui.projects.project_detail.sent_to_value1", {
					value1: String(row ? sessionLabel(row) : sessionId),
				}),
			);
			return true;
		} catch (error) {
			showErrorToast(
				error instanceof Error && error.message
					? error.message
					: t("ui.projects.project_detail.the_message_was_not_sent"),
			);
			return false;
		}
	};

	/** Create, link, pre-fill, land — in that order, each step's failure named. */
	const startSession = async (selection: StartSessionSelection) => {
		const store = useCanonicalSessionsStore.getState();
		const target =
			selection.kind === "plain"
				? undefined
				: { kind: selection.kind, name: selection.name };
		const id = await store.createSession(store.cwd || "~", target);
		if (!id) {
			/* The store answered without an id and without a throw: nothing to open. */
			throw new Error(
				store.error ??
					t("ui.projects.project_detail.the_session_could_not_be_started"),
			);
		}
		/*
		 * THE PROMPT IS SEEDED BEFORE THE LINK, so a linking failure cannot
		 * cost the operator the draft the button exists to prepare.
		 */
		useConversationInputStore
			.getState()
			.setCurrentInput(id, startSessionPrompt(project));
		let linkFailure: string | null = null;
		try {
			await link.mutateAsync({ key: project.id, sessionId: id });
		} catch (error) {
			linkFailure =
				error instanceof Error && error.message
					? error.message
					: t("ui.projects.project_detail.the_link_was_refused");
		}
		if (linkFailure) {
			showErrorToast(
				t(
					"ui.projects.project_detail.session_started_but_linking_it_failed_linkfailure",
					{ linkFailure: String(linkFailure) },
				),
			);
		} else {
			const withTarget = target
				? t("ui.projects.project_detail.with_value1", {
						value1: String(sessionTargetLabel(target)),
					})
				: "";
			showSuccessToast(
				t(
					"ui.projects.project_detail.session_started_withtarget_and_linked_to_displayname",
					{ withTarget: String(withTarget), displayName: String(displayName) },
				),
			);
		}
		await openConversation(navigate, id);
	};

	return (
		/*
		 * THE COLUMN IS THE CONTENT, NOT THE SCROLLER (operator, 2026-09-30). The
		 * scroll region is the page's own view (`projects-page.tsx` wraps this
		 * screen), so the column here is only a centred measurement - and it is
		 * the page that reserves the gutter, which is why nothing in this file
		 * names the scrollbar.
		 *
		 * THE PANE WRAPPER IS THE ARIA BOUNDARY of the inline editing on this
		 * screen: one live region for its transient save acknowledgements, no
		 * matter how many fields save while a reader works (note § 2.6; see
		 * `@shared/components/inline-edit`).
		 */
		<InlineEditPane>
			<div className="mx-auto flex w-full max-w-200 flex-col gap-8">
				<header className="flex flex-col gap-4">
					<button
						ref={backLinkRef}
						type="button"
						onClick={goBack}
						className="flex w-fit items-center gap-1.5 text-body-sm text-ink-muted hover:text-ink"
					>
						<ArrowLeft className="size-4 rtl:-scale-x-100" />
						{backLabel}
					</button>

					{/*
					 * EMBEDDED, THE ACTIONS SIT UNDER THE TITLE (canvas round-1 D2). In the
					 * chat canvas the content box is ~448px, and the non-wrapping actions
					 * cluster (Request update + Delete, ~244px) left the title ~188px, so a
					 * two-word name broke beside the buttons. Stacking gives the title the
					 * full measure; the route keeps its side-by-side row unchanged.
					 */}
					<div
						className={
							embedded
								? "flex flex-col items-start gap-3"
								: "flex flex-wrap items-start justify-between gap-4"
						}
					>
						<div
							className={
								embedded
									? "flex w-full min-w-0 flex-wrap items-start gap-x-3 gap-y-2"
									: "flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2"
							}
						>
							{/*
							 * THE IDENTITY BLOCK: the h1 and, under it, whichever of the
							 * title/key pair is not the heading (`project-editors.tsx` owns
							 * the full rule). It wraps and never clips, the operator's own
							 * 2026-09-30 requirement for a long title; the chips beside it
							 * flow as the row wraps.
							 */}
							<ProjectHeaderIdentity project={project} commit={commitFields} />
							<ProjectStatusField project={project} commit={commitFields} />
						</div>
						<div className="flex shrink-0 items-center gap-2">
							{/*
							 * THE ACTIONS CLUSTER, left to right: the sibling lane's
							 * "Request update" secondary button (landed; its component owns
							 * the capability gate and the request states), then Delete.
							 * Edit retired with the inline edits - every field edits in
							 * place now. The column is NON-WRAPPING and shrink-0 (design
							 * round 1, D1's own words): the status cluster beside the title
							 * can widen while it edits or while a refusal shows, and the
							 * LEFT column (flex-1) absorbs that instead of these two
							 * buttons wrapping to a second line and dragging the header's
							 * whole geometry with them.
							 */}
							<ProjectRequestUpdateButton project={project} />
							<Button
								variant="secondary"
								onClick={() => setDeleting(true)}
								data-tour-tag="project-delete"
							>
								<Trash2 />
								{t("ui.projects.project_detail.delete")}
							</Button>
						</div>
					</div>
				</header>

				<ProjectDescriptionBlock project={project} commit={commitFields} />

				<ProjectProperties
					project={project}
					nowMs={nowMs}
					commit={commitFields}
					teamLabel={teamLabel}
				/>

				{/*
				 * THE PRE-LOG PROGRESS, and only when there is a reading to show: an
				 * empty one would land beside the feed's own empty state and say
				 * "nothing yet" twice (design round 1, D3) - the feed's line is the more
				 * informative of the two, so it is the one that stays.
				 */}
				{project.updates.length === 0 && project.progress && (
					<section className="flex flex-col gap-2">
						<h2 className="text-title text-ink">
							{t("ui.projects.project_detail.progress")}
						</h2>
						<BridgeMentionsEnabled.Provider value={localProgressReporter}>
							<ProjectMarkdown className="text-body">
								{project.progress}
							</ProjectMarkdown>
						</BridgeMentionsEnabled.Provider>
						<p className="text-meta text-ink-muted">
							{progressLine(project, nowMs)}
						</p>
					</section>
				)}

				<ProjectMilestones
					milestones={project.milestones}
					summary={milestoneSummary}
					busy={busy}
					onToggle={(name, completedFlag) => {
						void setMilestone
							.mutateAsync({ key: project.id, name, completed: completedFlag })
							.catch((error: unknown) => {
								showErrorToast(
									error instanceof Error && error.message
										? error.message
										: t(
												"ui.projects.project_detail.the_milestone_was_not_updated",
											),
								);
							});
					}}
					onRemove={(name) => {
						void removeMilestone
							.mutateAsync({ key: project.id, name })
							.catch((error: unknown) => {
								showErrorToast(
									error instanceof Error && error.message
										? error.message
										: t(
												"ui.projects.project_detail.the_milestone_was_not_removed",
											),
								);
							});
					}}
					onAdd={(name, targetDate) => {
						void setMilestone
							.mutateAsync({ key: project.id, name, targetDate })
							.catch((error: unknown) => {
								showErrorToast(
									error instanceof Error && error.message
										? error.message
										: t(
												"ui.projects.project_detail.the_milestone_was_not_added",
											),
								);
							});
					}}
				/>

				<ProjectLinks
					projectKey={project.id}
					links={links}
					busy={busy}
					onStartSession={() => setStarting(true)}
					/* Omitted in the chat canvas: its own composer is the door. */
					onQuickSend={embedded ? undefined : quickSend}
					onLink={(sessionId) => {
						void link
							.mutateAsync({ key: project.id, sessionId })
							.catch((error: unknown) => {
								/*
								 * THE KEEP-AND-LINK REMEDY LIVES ON THE PICKER'S LINK (review
								 * R1-1): the picker offers no temporary chat, but one marked on
								 * another surface after the list read still answers 409
								 * `session_temporary`, and the toast then offers the press that
								 * can succeed. A start-session link never needs it: that
								 * session is created here, and never temporary.
								 */
								const remedy = refusalRemedy(
									error instanceof DesktopControlError ? error.code : undefined,
									"link",
								);
								showErrorToast(
									error instanceof Error && error.message
										? error.message
										: t(
												"ui.projects.project_detail.the_session_was_not_linked",
											),
									remedy === "keep_and_link"
										? {
												action: {
													label: t("ui.chat.dialogs.keep_and_link"),
													onClick: () => {
														void useCanonicalSessionsStore
															.getState()
															.setSessionTemporary(sessionId, false)
															.then((kept) => {
																if (kept.ok)
																	void link.mutateAsync({
																		key: project.id,
																		sessionId,
																	});
															});
													},
												},
											}
										: undefined,
								);
							});
					}}
					onUnlink={(sessionId) => {
						void unlink
							.mutateAsync({ key: project.id, sessionId })
							.catch((error: unknown) => {
								showErrorToast(
									error instanceof Error && error.message
										? error.message
										: t(
												"ui.projects.project_detail.the_session_was_not_unlinked",
											),
								);
							});
					}}
				/>

				<ProjectTodos links={links} />

				<ProjectUpdates updates={project.updates} nowMs={nowMs} />

				<ProjectDeleteDialog
					open={deleting}
					projectName={project.name}
					onClose={() => setDeleting(false)}
					onConfirm={async (typedName) => {
						await remove.mutateAsync({
							key: project.id,
							confirmedName: typedName,
						});
						goBack();
					}}
				/>

				<ProjectStartSessionDialog
					open={starting}
					onClose={() => setStarting(false)}
					onStart={startSession}
					teamsEnabled={desktopFeatureEnabled(
						capabilities.data,
						"team_catalogue",
					)}
					profilesEnabled={desktopFeatureEnabled(
						capabilities.data,
						"profile_catalogue",
					)}
				/>
			</div>
		</InlineEditPane>
	);
};
