import { Button } from "@shared/components/ui/button";
import { Textarea } from "@shared/components/ui/textarea";
import { t } from "@shared/i18n";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import {
	type TeamBridgeMessageEditFailure,
	messageEditFailure,
	messageEditFailureCopy,
	teamBridgeEditSaveable,
} from "./team-bridge-message-edit-model";

/**
 * The inline editor that replaces a row's body while the author edits it.
 *
 * KEYS. Enter saves and Shift+Enter adds a newline, as the composer does; an
 * IME composition's Enter is the composition's, never a save. Esc cancels and
 * is consumed here, so it does not also close the thread pane around the row.
 *
 * A PLAIN FIELD. No mention autocomplete: an edit never notifies anyone new
 * (the hub fans out no event for it, hub §6), so offering @-completion would
 * promise a notification the edit cannot send. The hint under the field says
 * so in words.
 *
 * A REFUSAL KEEPS THE DRAFT. On `edit_conflict` someone (the author, in another
 * window) saved a newer revision; the owner re-reads history so the next save
 * names the revision now on screen, and the typed words stay in the field.
 * Every other refusal is worded and the draft stays too; only Cancel or a
 * landed save closes the editor.
 */
export function TeamBridgeMessageEditor({
	message,
	onSave,
	onClose,
}: {
	message: TeamBridgeMessage;
	/** Resolves once the hub accepted the edit and history has been re-read. */
	onSave: (body: string) => Promise<unknown>;
	onClose: () => void;
}) {
	const [draft, setDraft] = useState(message.body ?? "");
	const [pending, setPending] = useState(false);
	const [failure, setFailure] = useState<TeamBridgeMessageEditFailure | null>(
		null,
	);
	const field = useRef<HTMLTextAreaElement>(null);
	const mounted = useRef(true);
	const hintId = useId();
	const errorId = useId();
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
	const saveable = !pending && teamBridgeEditSaveable(message, draft);

	const save = async () => {
		if (!saveable) return;
		setPending(true);
		setFailure(null);
		try {
			await onSave(draft);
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

	return (
		<div data-message-editor="" className="flex min-w-0 flex-col gap-1.5 py-1">
			<Textarea
				ref={field}
				rows={Math.min(8, Math.max(2, draft.split("\n").length))}
				value={draft}
				onChange={(event) => {
					setDraft(event.target.value);
					if (failure !== "conflict") setFailure(null);
				}}
				onKeyDown={onKeyDown}
				readOnly={pending}
				dir="auto"
				aria-label={t("ui.teamBridge.messageEdit.action")}
				aria-describedby={failure ? `${hintId} ${errorId}` : hintId}
				aria-invalid={failure ? true : undefined}
				className="min-h-16 text-[14px]"
			/>
			{failure && (
				<p id={errorId} role="alert" className="text-[12px] text-danger">
					{messageEditFailureCopy(failure)}
				</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<p
					id={hintId}
					className="min-w-0 flex-1 text-[12px] text-ink-dim leading-snug"
				>
					{t("ui.teamBridge.messageEdit.no_notify_hint")}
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
					{t("ui.teamBridge.messageEdit.save")}
				</Button>
			</div>
		</div>
	);
}
