import { Button } from "@shared/components/ui/button";
import { Textarea } from "@shared/components/ui/textarea";
import { t, userTextDir } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import {
	type TeamBridgeMessageEditFailure,
	type TeamBridgeMessageEditReceipt,
	messageEditFailure,
	messageEditFailureCopy,
	teamBridgeEditExpectedRevision,
	teamBridgeEditSaveable,
	teamBridgeEditTerminalFailure,
} from "./team-bridge-message-edit-model";

/* The field grows with its text up to this many lines, then scrolls (design
   round 1, D2): enough for a typical correction without pushing Save out of
   a 26rem thread pane. */
const MAX_ROWS = 8;

/**
 * The inline editor that replaces a row's body while the author edits it.
 *
 * KEYS. Enter saves and Shift+Enter adds a newline, as the composer does; an
 * IME composition's Enter is the composition's, never a save. Esc cancels from
 * anywhere inside the editor, Save and Cancel included (UX round 2, U13): the
 * hint promises it, and the pane no longer closes on it there. The thread
 * pane's own Esc handler skips events from inside `[data-message-editor]`
 * (`team-bridge-thread-focus.ts`), because it is a native listener on the pane
 * and runs before React's delegated `onKeyDown` could stop it.
 *
 * A PLAIN FIELD. No mention autocomplete: an edit never notifies anyone new
 * (the hub fans out no event for it, hub §6), so offering @-completion would
 * promise a notification the edit cannot send. The hint under the field says
 * so in words.
 *
 * THE REVISION IS THE ONE THE PERSON OPENED (review round 1, M1). The editor
 * records `expected_revision` and its body at mount; a history refresh while
 * the field is open (poll, stream, refetch on focus) never moves it, so a
 * newer revision saved elsewhere is answered by the hub's `edit_conflict`
 * rather than overwritten unseen. Only on that conflict does the editor adopt
 * the newer revision, and only together with drawing its body under the alert
 * as the latest version: the person sees what their next save replaces. It
 * adopts ONCE per conflict (review round 2, M3): a revision that arrives while
 * the person merges is not swapped in, so their next save names the one on
 * screen and meets its own conflict.
 *
 * A REFUSAL KEEPS THE DRAFT. Every refusal is worded and the typed words stay;
 * only Cancel or a landed save closes the editor. `edit_window_closed` and
 * `edit_not_permitted` cannot succeed on a retry, so Save stays disarmed after
 * them until the text changes.
 */
export function TeamBridgeMessageEditor({
	message,
	label,
	onSave,
	onClose,
}: {
	message: TeamBridgeMessage;
	/** The field's accessible name: whose message, from when. */
	label: string;
	/** Resolves once the hub accepted the edit and history has been re-read. */
	onSave: (
		body: string,
		receipt: TeamBridgeMessageEditReceipt,
	) => Promise<unknown>;
	onClose: () => void;
}) {
	const [draft, setDraft] = useState(message.body ?? "");
	const [base, setBase] = useState(() => ({
		revision: teamBridgeEditExpectedRevision(message),
		body: message.body ?? "",
	}));
	/* The newer body adopted after a conflict, drawn under the alert. */
	const [latest, setLatest] = useState<string | null>(null);
	/* Armed by an `edit_conflict` until its re-read shows a newer revision,
	   then spent: one adoption per conflict (M3). */
	const [awaitingLatest, setAwaitingLatest] = useState(false);
	const [pending, setPending] = useState(false);
	const [failure, setFailure] = useState<TeamBridgeMessageEditFailure | null>(
		null,
	);
	/*
	 * ONE IDEMPOTENCY KEY PER ATTEMPTED TEXT. Minted on the first save of a
	 * draft and reused when the same draft is saved again against the same
	 * revision (a retry after a failure whose answer may have been lost, which
	 * the hub then deduplicates). A changed draft, or a revision adopted after a
	 * conflict, is a different request and gets a new key.
	 */
	const receipt = useRef<{
		draft: string;
		revision: number;
		clientRef: string;
	} | null>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const mounted = useRef(true);
	const hintId = useId();
	const errorId = useId();
	const latestId = useId();
	useEffect(() => {
		mounted.current = true;
		const node = field.current;
		if (node) {
			node.focus();
			// The caret at the end, where a correction usually starts.
			node.setSelectionRange(node.value.length, node.value.length);
		}
		return () => {
			mounted.current = false;
		};
	}, []);
	/*
	 * AUTOSIZE FROM THE RENDERED HEIGHT, NOT THE NEWLINE COUNT (design D2, UX
	 * U7): a long paragraph wraps to more lines than it has `\n`s, and a field
	 * sized by `\n` clipped the wrapped tail. Reset to auto, read scrollHeight,
	 * cap at MAX_ROWS lines; past the cap the field scrolls.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: the field's scrollHeight follows `draft`; the effect reads it from the DOM.
	useLayoutEffect(() => {
		const node = field.current;
		if (!node) return;
		const view = node.ownerDocument.defaultView;
		const style = view?.getComputedStyle(node);
		const line = Number.parseFloat(style?.lineHeight ?? "") || 22.4;
		const px = (value: string | undefined) =>
			Number.parseFloat(value ?? "") || 0;
		// border-box sizing: `scrollHeight` already includes the padding, not
		// the border.
		const padding = px(style?.paddingTop) + px(style?.paddingBottom);
		const border = px(style?.borderTopWidth) + px(style?.borderBottomWidth);
		node.style.height = "auto";
		const cap = line * MAX_ROWS + padding + border;
		const wanted = node.scrollHeight + border;
		node.style.height = `${Math.min(wanted, cap)}px`;
		node.style.overflowY = wanted > cap ? "auto" : "hidden";
	}, [draft]);
	/*
	 * ADOPT ONCE PER CONFLICT. After `edit_conflict` the owner re-reads history,
	 * so `message` arrives at the newer revision; that revision becomes the
	 * next save's `expected_revision` in the same commit that draws its body,
	 * and the adoption is spent. Any other move of `message` (outside a
	 * conflict, or after this one was adopted) is ignored (see the docblock).
	 */
	const shownRevision = teamBridgeEditExpectedRevision(message);
	const shownBody = message.body ?? "";
	useEffect(() => {
		if (!awaitingLatest || shownRevision === base.revision) return;
		setAwaitingLatest(false);
		setBase({ revision: shownRevision, body: shownBody });
		setLatest(shownBody);
	}, [awaitingLatest, shownRevision, shownBody, base.revision]);

	const saveable =
		!pending &&
		!(failure && teamBridgeEditTerminalFailure(failure)) &&
		teamBridgeEditSaveable({ ...message, body: base.body }, draft);

	const save = async () => {
		if (!saveable) return;
		const prior = receipt.current;
		const clientRef =
			prior && prior.draft === draft && prior.revision === base.revision
				? prior.clientRef
				: crypto.randomUUID();
		receipt.current = { draft, revision: base.revision, clientRef };
		setPending(true);
		setFailure(null);
		// A previous conflict's quote is not this attempt's latest version.
		setLatest(null);
		setAwaitingLatest(false);
		try {
			await onSave(draft, { expectedRevision: base.revision, clientRef });
			if (mounted.current) onClose();
		} catch (error) {
			if (!mounted.current) return;
			const next = messageEditFailure(error);
			setFailure(next);
			if (next === "conflict") setAwaitingLatest(true);
		} finally {
			if (mounted.current) setPending(false);
		}
	};
	const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		if (!pending) onClose();
	};
	const onFieldKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (
			event.key === "Enter" &&
			!event.shiftKey &&
			!event.nativeEvent.isComposing
		) {
			event.preventDefault();
			void save();
		}
	};
	const describedBy = [
		hintId,
		failure ? errorId : null,
		failure === "conflict" && latest !== null ? latestId : null,
	]
		.filter(Boolean)
		.join(" ");
	/* The conflict copy says the latest version is shown below; until a newer
	   revision is actually drawn (a lagging re-read, or a row without a
	   revision) that is untrue, so the generic save failure stands in (m4). */
	const failureCopy =
		failure === "conflict" && latest === null
			? messageEditFailureCopy("failed")
			: failure && messageEditFailureCopy(failure);

	return (
		/* `pb-5` clears the next row's hover toolbar, which overhangs 16px above
		   its own row (`-top-4` in the toolbar) and otherwise covered Save (UX
		   round 1, U4). */
		<div
			data-message-editor=""
			aria-busy={pending || undefined}
			onKeyDown={onEditorKeyDown}
			className="flex min-w-0 flex-col gap-1.5 pt-1 pb-5"
		>
			<Textarea
				ref={field}
				rows={2}
				value={draft}
				onChange={(event) => {
					setDraft(event.target.value);
					if (failure !== "conflict") setFailure(null);
				}}
				onKeyDown={onFieldKeyDown}
				readOnly={pending}
				dir="auto"
				aria-label={label}
				aria-describedby={describedBy}
				aria-invalid={failure ? true : undefined}
				className="min-h-16 resize-none text-body-sm leading-[1.6]"
			/>
			{failure && (
				<p id={errorId} role="alert" className="text-meta text-danger">
					{failureCopy}
				</p>
			)}
			{failure === "conflict" && latest !== null && (
				/* The whole figure takes the quoted text's direction (design round
				   2, D10), so the bar and caption stay at the edge the text starts
				   from, as a row body's blocks do. The caption sits in a `<bdi>`,
				   which `dir=auto` skips, so the translated label never decides;
				   an empty quote has no strong character and inherits the locale. */
				<figure
					id={latestId}
					data-message-edit-latest=""
					dir={userTextDir(latest)}
					className="m-0 min-w-0 border-hairline border-s-2 ps-3"
				>
					<figcaption className="text-meta text-ink-dim">
						<bdi>{t("ui.teamBridge.messageEdit.latest_label")}</bdi>
					</figcaption>
					<blockquote className="m-0 whitespace-pre-wrap break-words text-body-sm leading-[1.6] text-ink-muted">
						{latest}
					</blockquote>
				</figure>
			)}
			<div className="flex flex-wrap items-center gap-2">
				{/* A 12rem floor (design round 2, D9): where the hint would drop
				    below it beside the buttons (ru, ur in the 26rem pane) the
				    buttons wrap to their own row, kept at the end by `ms-auto`,
				    instead of squeezing the hint into a 5-6 line column. */}
				<p
					id={hintId}
					className="min-w-0 grow basis-48 text-meta text-ink-dim leading-snug"
				>
					<span>{t("ui.teamBridge.messageEdit.key_hint")}</span>{" "}
					<span>{t("ui.teamBridge.messageEdit.no_notify_hint")}</span>
				</p>
				{/* One group, so a wrap never strands Save on its own row (design
				    round 3, D12); `ms-auto` keeps the pair at the end edge. */}
				<div className="ms-auto flex shrink-0 items-center gap-2">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={onClose}
						disabled={pending}
						data-message-edit-cancel=""
					>
						{t("ui.teamBridge.messageEdit.cancel")}
					</Button>
					<Button
						type="button"
						variant="primary"
						size="sm"
						onClick={() => void save()}
						disabled={!saveable}
						data-message-edit-save=""
					>
						{/* Both labels share one grid cell, so the button is as wide as the
						    longer one in every locale and Cancel does not shift when the
						    label swaps (design round 3, D11). The inactive label is
						    `invisible` and `aria-hidden`, so the accessible name stays the
						    active label. */}
						<span className="grid">
							<span
								aria-hidden={pending || undefined}
								className={cn(
									"col-start-1 row-start-1 text-center",
									pending && "invisible",
								)}
							>
								{t("ui.teamBridge.messageEdit.save")}
							</span>
							<span
								aria-hidden={!pending || undefined}
								className={cn(
									"col-start-1 row-start-1 text-center",
									!pending && "invisible",
								)}
							>
								{t("ui.teamBridge.messageEdit.saving")}
							</span>
						</span>
					</Button>
				</div>
			</div>
		</div>
	);
}
