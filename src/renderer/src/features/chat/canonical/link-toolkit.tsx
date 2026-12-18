/**
 * The toolbar a link raises on the canonical transcript: Copy, Open in canvas,
 * Open in default app, Open folder, and Quote.
 *
 * WHICH OPEN A TARGET GETS IS `link-actions.ts`'s MATRIX, not this file's
 * business, and the canvas half of it is why there are two opens at all: a path
 * this app has a viewer for opens in the pane's own canvas by default, and the OS
 * gets a press of its own (`Open in default app`) so the reader who wanted
 * Preview or Numbers can still say so. A directory, a `.zip` and every surface
 * with no pane keep the single `Open` they had.
 *
 * QUOTE IS ON IT IN BOTH STATES, and that is round 2's decision rather than a
 * widening for its own sake (UX round 2, U4). The state it used to wait for - a
 * highlight wholly inside the link - turned out to be unreachable with a mouse in
 * every instrument this project can drive: Chromium starts no text selection from
 * a `mousedown` on an `<a href>`, with or without `draggable={false}`, so the
 * three `selection-in-link*` frames were shot through the DOM's own `Selection`
 * API and showed a state no pointer reader could produce. A `Quote` that only
 * appears for that highlight is dead UI for most readers, and the operator's ask
 * is the buttons AND quote "in all cases on hover or select" - so Quote is on the
 * hover state too, trailing (see `link-actions.ts`'s model for why it leads when
 * there IS a highlight and trails when there is not), and a press quotes the
 * link's own text when there is nothing highlighted. A highlight inside the link
 * still wins over the whole-link text: the press reads the selection first.
 *
 * SPEAK RIDES BESIDE QUOTE, through the same shared control the other speech
 * surfaces render (`speak-control.tsx`; the speak-aloud round). This toolbar is
 * where "read this highlight aloud" lives when the highlight lies wholly inside
 * a link - the turn's own `QuoteToolkit` does not mount for that state (the row's
 * one-control rule), so without a Speak here the state would have no speech
 * affordance at all. It speaks what a Quote press would stage, read at press
 * time for the same reasons: the highlight when there is one, the link's own
 * text on the hover arm (`use-quote-press.ts` documents that fallback).
 *
 * ONE OBJECT, TWO TOOLBARS, ONE LOOK. The shell is deliberately the same one the
 * turn's Quote control wears - the same `bg-elevated` ground, `border-hairline`
 * edge, `rounded-md` radius, `h-8` height, `px-1` padding, the same
 * `QUOTE_TOOLKIT_ATTR` and the same 8px clearance from what it acts on - because
 * two floating toolbars that look different is a defect rather than a style
 * choice, and because both are the same affordance: a small group that says what
 * can be done to the thing under the reader's hand.
 *
 * WHAT IT IS ABOUT, AND WHY IT KNOWS. The subject is the ANCHOR ELEMENT, handed
 * in by the row (`use-link-subject.ts`), which is what makes "one toolbar at a
 * time" a property of the row's state rather than of five links agreeing with
 * each other. The target and its kind are then read off that element's own
 * attributes - the same decoded value the anchor's href and its click handler
 * use (`link-actions.ts`'s module header says which layer decodes) - so Copy and
 * Open act on the string the reader's own press would.
 *
 * WHAT THE READER SEES UNDERLINED IS NOT ALWAYS THAT STRING, and the earlier
 * version of this comment claimed otherwise (round 1, review N1). For a bare
 * path they are the same characters. For a DETECTED `file://` URL they are not:
 * the anchor's visible text is the URL the agent wrote, and the target is the
 * path it names, which is exactly what makes the link worth pressing. The label
 * therefore names the path's BASENAME (`Actions for report.xlsx`) rather than
 * repeating either spelling, and the strip's note carries the full path when it
 * has something to explain.
 *
 * IT IS PLACED BY THE SAME FUNCTION AS THE QUOTE CONTROL, against the link's own
 * boxes rather than the highlight's, through the same hook. That is why the
 * toolbar sits 8px above the link it belongs to - immediately, unmistakably
 * attached to one target rather than to the row - and it is the reason a link
 * whose first line has scrolled off screen takes its toolbar away with it
 * (`placeQuoteControl` answers `null` there, and `visibility: hidden` is what the
 * shell does with that answer).
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It does not offer Open or Open folder for a
 * path that is not there, and it says so instead (`link-actions.ts`'s matrix): a
 * press that silently does nothing is the failure the whole matrix exists to
 * remove. It does not mount at all when the subject is not a target this app
 * opens, and it does not mount for a target the classifier called `other`, so a
 * `mailto:` link keeps exactly the behaviour it had.
 *
 * THE PANE COMES FROM THE CONTEXT, NOT FROM A PROP (`canvas-pane.tsx`), and so
 * does the anchor's own press: one mechanism, so the button and the click on the
 * link under it cannot disagree about where a document goes. `conversationId`
 * stays a prop because it is a different question - the key a staged quote is
 * filed under - and publishing it here as well would be two sources of one value.
 */

import { FloatingToolbar } from "@shared/components/common/floating-toolbar";
import {
	SpeakButton,
	useSpeakControl,
	useSpeakDismissal,
} from "@shared/components/common/speak-control";
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { clipForSpeech } from "@shared/lib/speech-clip";
import { useSpeechBindingFor } from "@shared/lib/speech-target";
import { cn } from "@shared/lib/utils";
import {
	fetchSpeechFor,
	selectionSpeechKey,
	useSpeechStore,
} from "@shared/store/speech-store";
import {
	AppWindow,
	Check,
	Copy,
	ExternalLink,
	File as FileIcon,
	FolderOpen,
	MessageSquarePlus,
	PanelRightOpen,
	Quote,
} from "lucide-react";
import type { FC } from "react";
import {
	Fragment,
	useCallback,
	useEffect,
	useLayoutEffect,
	useState,
} from "react";
import { v4 as uuidv4 } from "uuid";
import { openDraftSideConversation } from "../side-conversations";
import { useCanvasPane } from "../utils/canvas-pane";
import {
	LINK_TARGET_PATH_ATTR,
	type LinkActionId,
	type LinkKind,
	type ProbedTarget,
	canvasActionFor,
	linkToolbarModel,
	probeStateFor,
	probeTarget,
} from "../utils/link-actions";
import {
	copyTarget,
	openLocalTarget,
	openTarget,
	revealLocalTarget,
} from "../utils/link-open";
import { opensInCanvas } from "../utils/open-in-canvas";
import { QUOTE_TOOLKIT_ATTR, quoteSelectionIn } from "./quote-model";
import type { SideConversationSelectionTarget } from "./quote-toolkit";
import { useFloatingControl } from "./use-floating-control";
import { useHighlightText } from "./use-highlight-text";
import { LINK_TOOLBAR_ATTR } from "./use-link-subject";
import { useQuotePress } from "./use-quote-press";

const linkLiveCounts = new WeakMap<Element, number>();

type LinkToolkitProps = {
	/** The conversation the staged quote is filed under; see `quote-toolkit.tsx`. */
	conversationId: string;
	/** The turn element this link lives in: the frame the toolbar is placed in. */
	turnRef: { readonly current: HTMLElement | null };
	/** The link the toolbar is about. Its identity, not an href. */
	subject: Element;
	/** The reader's highlight lies wholly inside `subject`. */
	quoteAvailable: boolean;
	/** Clear the row's subject, for Escape. */
	onDismiss: () => void;
	/** Side-conversation launch target when enabled for this session (shown only when `quoteAvailable` is true). */
	sideConversation?: SideConversationSelectionTarget;
};

export const LinkToolkit: FC<LinkToolkitProps> = ({
	conversationId,
	turnRef,
	subject,
	quoteAvailable,
	onDismiss,
	sideConversation,
}) => {
	useI18nLocale();
	const target = subject.getAttribute(LINK_TARGET_PATH_ATTR) ?? "";
	const kind = (subject.getAttribute("data-lo-kind") ?? "file") as LinkKind;
	/*
	 * The pane this transcript is in, or `null` on every surface that has none
	 * (a story, the run panel's child reader, the legacy message rows). The whole
	 * canvas half of this toolbar hangs off that one answer, and it is the SAME
	 * answer the anchor's own press reads (`canvas-pane.tsx`), so the button and
	 * the click under it cannot disagree about where a document goes.
	 */
	const pane = useCanvasPane();
	/*
	 * What a Quote press stages when the reader has NOT highlighted this link:
	 * the link's own visible text, which is the agent's own words for a bare path
	 * and the URL it wrote for a detected `file://` one. Stable per subject so the
	 * press callback is not rebuilt on every render of a row that repaints per
	 * delta.
	 */
	const linkText = useCallback(
		() => (subject.textContent ?? "").trim() || null,
		[subject],
	);
	const handleQuote = useQuotePress(conversationId, turnRef, linkText);
	const handleStartSideConversation = useCallback(() => {
		if (!sideConversation || !quoteAvailable) return;
		const selection = quoteSelectionIn(turnRef.current);
		const text = selection?.text ?? null;
		if (!text) return;
		const sourceRecordId =
			turnRef.current
				?.closest("[data-record-id]")
				?.getAttribute("data-record-id") ?? undefined;
		openDraftSideConversation(
			sideConversation.rootId,
			sideConversation.parentId,
			{
				id: uuidv4(),
				text,
				sourceRecordId,
			},
		);
		window.getSelection()?.removeAllRanges();
		onDismiss();
	}, [sideConversation, quoteAvailable, turnRef, onDismiss]);
	/*
	 * The selection's Speak control, offered beside Quote in both states. The key
	 * is the text the press would act on - the highlight when one is inside this
	 * link, the link's own text otherwise - clipped before it is hashed, so the
	 * key, the cache entry and the request describe the same characters. The
	 * press re-reads the highlight (`getText`), keeping a re-drag honest.
	 */
	const { text: highlight } = useHighlightText(turnRef);
	const speak = useSpeechStore((state) => state.speak);
	/*
	 * THE SCOPE IS NOT THE TARGET. `conversationId` keys the cache; the daemon
	 * synthesises against the conversation's ROLE AGENT, and it reaches that
	 * agent as a REGISTRY ID (`@shared/lib/speech-target` carries the argument) -
	 * so the press resolves the catalogue's BINDING, the agent's display name, to
	 * that id. `null` is a conversation with no binding, which speaks through the
	 * agent-less route.
	 */
	const speechBinding = useSpeechBindingFor(conversationId);
	const speakText = highlight ?? linkText();
	const speakKey =
		speakText === null
			? null
			: selectionSpeechKey(conversationId, clipForSpeech(speakText).text);
	/*
	 * The dismissal contract (UX round 1, U1): when this key goes away - the
	 * highlight cleared (the subject falls back to the link's own text), or the
	 * whole toolbar unmounted - the audio that key owns goes with it; this
	 * toolbar is that audio's only Stop.
	 */
	useSpeakDismissal(speakKey);
	const speakControl = useSpeakControl({
		key: speakKey,
		speechSessionId: conversationId,
		getText: () => quoteSelectionIn(turnRef.current)?.text ?? linkText(),
		play: ({ text }) =>
			speak(
				selectionSpeechKey(conversationId, text),
				fetchSpeechFor(speechBinding, text),
			),
	});
	const [copied, setCopied] = useState(false);
	/*
	 * The probe's answer, or `null` while nothing is known. Seeded from the cache
	 * so a second hover on the same link paints the right matrix on its first
	 * frame instead of flashing the optimistic one.
	 */
	const [probe, setProbe] = useState<ProbedTarget>(
		() => probeStateFor(target) ?? null,
	);
	const { controlRef, placement } = useFloatingControl({
		turnRef,
		visible: true,
		// The link's own boxes: one per line when the link wraps, in document
		// order, which is exactly what the placement takes.
		lines: () => {
			const rects = subject.getClientRects();
			return Array.from(rects, (rect) => ({
				top: rect.top,
				left: rect.left,
				right: rect.right,
				bottom: rect.bottom,
			}));
		},
		/*
		 * THE SUBJECT IS THE MEASURE KEY. This component is mounted at a stable JSX
		 * position inside its row, so pointing at another link in the same turn
		 * RE-RENDERS it with a new subject instead of mounting a new one - and
		 * without this key the placement kept the first link's coordinates while the
		 * contents followed the second (round 1, design D1).
		 */
		measureKey: subject,
		/*
		 * A link can sit anywhere in a paragraph, so the strip is placed BELOW the
		 * link whenever the link does not begin on the row's first line, where the
		 * 8px-above placement would cover the line before it (round 1, design D2,
		 * UX U6: 128px of the very path this change exists to make usable).
		 */
		belowWhenOffFirstLine: true,
	});

	/*
	 * LIVENESS IS LEARNED ON REVEAL, ONCE PER PATH PER SESSION.
	 *
	 * The row re-renders per delta while a turn streams, so probing per row would
	 * be a stat storm, and `probe-files` caps its batch at 64 paths. The cache is
	 * `link-actions.ts`'s, keyed by the spelling the transcript wrote; this effect
	 * only asks when nothing is cached, and writes the answer into the cache so
	 * the next reveal is free.
	 *
	 * No probe bridge at all (Storybook, browser development) leaves the state
	 * `null`, which the model reads as "offer everything": with no way to stat,
	 * disabling Open would be the app guessing that a path the reader can see
	 * does not exist.
	 */
	useEffect(() => {
		const known = probeStateFor(target);
		setProbe(known ?? null);
		setCopied(false);
		if (known !== undefined) return;
		let live = true;
		void probeTarget(target, window.api?.probeFiles).then(() => {
			if (live) setProbe(probeStateFor(target) ?? null);
		});
		return () => {
			live = false;
		};
	}, [target]);

	/*
	 * Two facts, asked once and read twice: the matrix chooses between the canvas
	 * and the OS with them, and the icon map below chooses the canvas mark with the
	 * same answer (`canvasActionFor` applies the matrix's own rules about
	 * directories and known-missing paths, so the two cannot drift).
	 *
	 * `kind === "file"` is part of the fact rather than a repetition of the
	 * caller's own state: `viewerFor` routes by the last path segment, so a URL
	 * like `https://example.com/paper.pdf` has a viewer and would answer `true` -
	 * which would put `PanelRightOpen` on a button whose label is `Open in
	 * browser`, for as long as the probe is unanswered (a URL is never probed) and
	 * permanently on a surface with no probe bridge. The press itself is already
	 * right (a URL browses before any canvas question is asked), so this guard is
	 * only about the mark agreeing with the label beside it.
	 */
	const canOpenInCanvas = kind === "file" && opensInCanvas(pane, target);
	const canvasAction = canvasActionFor({
		target,
		isDirectory: probe?.exists === true && !probe.isFile,
		probe,
		canOpenInCanvas,
	});
	const model = linkToolbarModel({
		kind,
		target,
		probe,
		quotable: quoteAvailable,
		canOpenInCanvas,
	});
	const rendersToolbar = Boolean(model && target);
	// Publish a direct attribute on `[data-lo-transcript-content]` before paint
	// only when a toolbar will actually render, so `styles/index.css` hides
	// fallback/row toolbars without ancestor `:has()` subtree invalidation.
	useLayoutEffect(() => {
		if (!rendersToolbar) return;
		const content = turnRef.current?.closest("[data-lo-transcript-content]");
		if (!content) return;
		const next = (linkLiveCounts.get(content) ?? 0) + 1;
		linkLiveCounts.set(content, next);
		if (next === 1) content.setAttribute("data-lo-link-toolbar-live", "");
		return () => {
			const remaining = (linkLiveCounts.get(content) ?? 1) - 1;
			if (remaining <= 0) {
				linkLiveCounts.delete(content);
				content.removeAttribute("data-lo-link-toolbar-live");
			} else {
				linkLiveCounts.set(content, remaining);
			}
		};
	}, [turnRef, rendersToolbar]);
	/*
	 * Nothing to offer means nothing on screen. `linkToolbarModel` answers `null`
	 * for a target this app does not open, and the row's own subject rule means
	 * this component is usually not mounted at all; the guard covers the case
	 * where the two disagree rather than trusting them to.
	 */
	if (!model || !target) return null;

	const handleCopy = async () => {
		if (await copyTarget(target)) setCopied(true);
	};

	const handleOpen = async () => {
		/*
		 * The canvas first when the app can show this path, and the OS after it: the
		 * pane's own refusal is the fallback's whole reason to exist (a version with
		 * no viewer for these bytes, a read that failed, a file deleted between the
		 * probe and this press), and answering that refusal with nothing would be the
		 * silent no-op this matrix exists to remove.
		 *
		 * `canvasAction` rather than `canOpenInCanvas` is the test, so the press
		 * follows the LABEL the reader read: a directory named `notes.md` has a viewer
		 * by extension and is never offered the canvas (`canvasActionFor`'s veto), and
		 * its lone `Open` must be the OS's rather than a canvas that would refuse it.
		 */
		if (kind === "url") {
			await openTarget(kind, target);
			return;
		}
		if (pane && canvasAction && (await pane.openInCanvas(target))) return;
		/*
		 * A press that failed is the one thing that can make the cached answer
		 * wrong - the file was deleted between the probe and the press, or it
		 * appeared after a probe said it was missing - so the cache is dropped and
		 * the matrix is re-derived on the next reveal rather than repeating it.
		 */
		if (!(await openTarget(kind, target))) setProbe(null);
	};

	/*
	 * The OS hand-off as its own action, for the reader who wants Preview or
	 * Numbers rather than the app's viewer. It reports its failure the same way
	 * `Open` does, cache drop included, because it is the same press stopped one
	 * step earlier.
	 */
	const handleOpenDefaultApp = async () => {
		if (!(await openLocalTarget(target))) setProbe(null);
	};

	const handleOpenFolder = async () => {
		if (!(await revealLocalTarget(target))) setProbe(null);
	};

	/*
	 * One icon and one press per action id, chosen by the id the MODEL published
	 * rather than by a second list of buttons here: the matrix decides what is
	 * offered (and whether Open folder is offered at all), and this file decides
	 * only what each offer looks like. A hard-coded button list here would be a
	 * second place that has to agree with the matrix, which is the shape of defect
	 * § 9 is about one level up.
	 */
	const icons: Record<LinkActionId, React.ReactNode> = {
		quote: <Quote />,
		copy: copied ? <Check /> : <Copy />,
		/*
		 * The canvas mark is the PANEL the document opens into - the right-hand dock
		 * is this app's canvas, and `PanelRightOpen` is that panel with its content
		 * still arriving. The OS's own mark is a window, which is what `Open in
		 * default app` produces. Both are on screen together for a canvas-openable
		 * file, so they have to read as two different places rather than two
		 * versions of one.
		 *
		 * ONE EXCEPTION, named because someone will find it: the canvas's OWN chrome
		 * marks this same action with `FileUp` (the viewer's `Open in default app`
		 * control), which is the mark for "hand this file on" at the point where the
		 * document is already on screen. Here the strip is offering two
		 * DESTINATIONS before either has been chosen, so the window - the other
		 * place - is the mark that distinguishes them; changing the chrome's is not
		 * this change's to make.
		 */
		open: canvasAction ? (
			<PanelRightOpen />
		) : kind === "url" ? (
			<ExternalLink />
		) : (
			<FileIcon />
		),
		"open-default": <AppWindow />,
		"open-folder": <FolderOpen />,
	};
	const presses: Record<LinkActionId, () => void> = {
		quote: handleQuote,
		copy: () => {
			void handleCopy();
		},
		open: () => {
			void handleOpen();
		},
		"open-default": () => {
			void handleOpenDefaultApp();
		},
		"open-folder": () => {
			void handleOpenFolder();
		},
	};

	return (
		<FloatingToolbar
			{...{ [QUOTE_TOOLKIT_ATTR]: "", [LINK_TOOLBAR_ATTR]: "" }}
			ref={controlRef}
			label={model.label}
			className={cn("absolute z-20", !placement && "invisible")}
			style={
				placement ? { top: placement.top, left: placement.left } : undefined
			}
			/*
			 * ESCAPE HIDES THE TOOLBAR AND HANDS FOCUS BACK to the link it was about,
			 * which is the keyboard reader's only way out once Tab has walked into
			 * the buttons: without the hand-back, Escape would drop them at the top
			 * of the document. An Escape something else has already answered is not
			 * this control's to answer as well (`defaultPrevented`), and the app has
			 * its own Escape.
			 */
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				/*
				 * `defaultPrevented` IS NOT THE GUARD HERE, and that is measured rather
				 * than assumed. A tooltip layer listens on `document` in the CAPTURE
				 * phase and answers Escape for its own subject, which leaves the event
				 * `defaultPrevented: true` before this handler sees it - so the old
				 * guard made the toolbar immune to its own documented dismissal, and a
				 * keyboard reader who had tabbed into the buttons had no way out at all
				 * (round 1, UX U2). An Escape whose target is inside THIS toolbar is
				 * unambiguously this toolbar's, so it is answered whatever another layer
				 * did with the key first; the hover-raised case (focus elsewhere) is
				 * answered by `use-link-subject.ts`, which owns the subject.
				 */
				/*
				 * THE HIGHLIGHT GOES FIRST when one is what raised this toolbar, because
				 * clearing only the row's subject would leave the reader looking at a
				 * toolbar that comes straight back: the subject is recomputed from the
				 * live highlight, and a highlight inside this link IS the subject. This
				 * is the same thing the turn's Quote control does on Escape, and the
				 * operator's ask - that the strip goes away "instead of sticking
				 * around" - is what it is for.
				 */
				window.getSelection()?.removeAllRanges();
				const anchor = subject as HTMLElement;
				event.preventDefault();
				onDismiss();
				anchor.focus?.();
			}}
		>
			{model.actions.map((action) => (
				<Fragment key={action.id}>
					<Tooltip
						/*
						 * "Copied" is the press's own answer, and it replaces the label rather
						 * than sitting beside it: the transcript's Copy control does the same,
						 * and a pressed control that looks identical to an unpressed one is how
						 * a reader presses it twice.
						 */
						content={
							action.id === "copy" && copied
								? t("ui.common.actions.copied")
								: action.label
						}
						side={placement?.placement === "below" ? "bottom" : "top"}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={
								action.id === "copy" && copied
									? t("ui.common.actions.copied")
									: action.label
							}
							className="text-ink-dim hover:bg-accent-wash hover:text-accent"
							onClick={presses[action.id]}
						>
							{icons[action.id]}
						</Button>
					</Tooltip>
					{/*
					 * Start side conversation (when highlighted) and Speak ride
					 * immediately after Quote, matching QuoteToolkit's action order:
					 * with a highlight they lead the strip (acting on the selection),
					 * without one Speak trails with Quote on the link.
					 */}
					{action.id === "quote" && (
						<>
							{quoteAvailable && sideConversation && (
								<Tooltip
									content={t(
										"ui.chat.transcript_copy.selection.start_side_conversation",
									)}
									side={placement?.placement === "below" ? "bottom" : "top"}
								>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t(
											"ui.chat.transcript_copy.selection.start_side_conversation",
										)}
										className="text-ink-dim hover:bg-accent-wash hover:text-accent"
										onClick={handleStartSideConversation}
									>
										<MessageSquarePlus aria-hidden="true" />
									</Button>
								</Tooltip>
							)}
							<SpeakButton
								control={speakControl}
								side={placement?.placement === "below" ? "bottom" : "top"}
							/>
						</>
					)}
				</Fragment>
			))}
			{/*
			 * The reason, when there is one, in the strip rather than behind a
			 * disabled button: the reader is told the path names nothing on screen,
			 * where a disabled control only says "not for you". Truncated to keep
			 * the strip a strip, with the whole sentence as the accessible name and
			 * the tooltip so nothing is lost.
			 */}
			{model.note && (
				<span
					className="max-w-56 truncate ps-1 text-ink-dim text-meta"
					title={model.noteTitle ?? model.note}
				>
					{model.note}
				</span>
			)}
		</FloatingToolbar>
	);
};
