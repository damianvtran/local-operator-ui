import { Button } from "@shared/components/ui/button";
import { Textarea } from "@shared/components/ui/textarea";
import { t } from "@shared/i18n";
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
 * IME composition's Enter is the composition's, never a save. Esc cancels. The
 * thread pane's own Esc handler skips events from inside `[data-message-editor]`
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
 * as the latest version: the person sees what their next save replaces.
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
		const line = Number.parseFloat(style?.lineHeight ?? "") || 21;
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
	 * ADOPT ON CONFLICT ONLY. After `edit_conflict` the owner re-reads history,
	 * so `message` arrives at the newer revision; that revision becomes the
	 * next save's `expected_revision` in the same commit that draws its body.
	 * Outside a conflict a moved `message` is ignored (see the docblock).
	 */
	const shownRevision = teamBridgeEditExpectedRevision(message);
	const shownBody = message.body ?? "";
	useEffect(() => {
		if (failure !== "conflict" || shownRevision === base.revision) return;
		setBase({ revision: shownRevision, body: shownBody });
		setLatest(shownBody);
	}, [failure, shownRevision, shownBody, base.revision]);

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
		try {
			await onSave(draft, { expectedRevision: base.revision, clientRef });
			if (mounted.current) onClose();
		} catch (error) {
			if (mounted.current) setFailure(messageEditFailure(error));
		} finally {
			if (mounted.current) setPending(false);
		}
	};
	const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (!pending) onClose();
			return;
		}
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

	return (
		/* `pb-5` clears the next row's hover toolbar, which overhangs 16px above
		   its own row (`-top-4` in the toolbar) and otherwise covered Save (UX
		   round 1, U4). */
		<div
			data-message-editor=""
			aria-busy={pending || undefined}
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
				onKeyDown={onKeyDown}
				readOnly={pending}
				dir="auto"
				aria-label={label}
				aria-describedby={describedBy}
				aria-invalid={failure ? true : undefined}
				className="min-h-16 resize-none text-[14px]"
			/>
			{failure && (
				<p id={errorId} role="alert" className="text-[12px] text-danger">
					{messageEditFailureCopy(failure)}
				</p>
			)}
			{failure === "conflict" && latest !== null && (
				<figure
					id={latestId}
					data-message-edit-latest=""
					className="m-0 min-w-0 border-hairline border-s-2 ps-3"
				>
					<figcaption className="text-[12px] text-ink-dim">
						{t("ui.teamBridge.messageEdit.latest_label")}
					</figcaption>
					<blockquote
						dir="auto"
						className="m-0 whitespace-pre-wrap break-words text-[14px] text-ink-muted"
					>
						{latest}
					</blockquote>
				</figure>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<p
					id={hintId}
					className="min-w-0 flex-1 text-[12px] text-ink-dim leading-snug"
				>
					<span>{t("ui.teamBridge.messageEdit.key_hint")}</span>{" "}
					<span>{t("ui.teamBridge.messageEdit.no_notify_hint")}</span>
				</p>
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
					{pending
						? t("ui.teamBridge.messageEdit.saving")
						: t("ui.teamBridge.messageEdit.save")}
				</Button>
			</div>
		</div>
	);
}
