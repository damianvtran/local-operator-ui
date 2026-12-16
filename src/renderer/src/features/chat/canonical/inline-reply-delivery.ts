import type { MessageInputProps } from "@shared/components/composer/message-input";
import { recordsSubmittedMessage } from "@shared/hooks/use-message-input";
import { useEffect, useRef, useState } from "react";
import type {
	ComposeInlineReply,
	InlineReply,
	PromptDraft,
} from "./inline-ui-context";

type PromptReply = Extract<InlineReply, { kind: "prompt" }>;

export function savePrompt(reply: PromptReply, draft: PromptDraft | null) {
	reply.sheet.setState((state) => {
		const promptDrafts = new Map(state.promptDrafts);
		if (draft) promptDrafts.set(reply.index, draft);
		else promptDrafts.delete(reply.index);
		return { promptDrafts };
	});
}

export function acceptInlineReply(reply: InlineReply) {
	if (reply.kind === "prompt") {
		savePrompt(reply, null);
		reply.onAccepted();
	}
	reply.sheet.setState({
		sending: false,
		rowOwned: false,
		sent: true,
		dismissed: false,
	});
}

// The store owns the payload and its delivery classification. Retain only the
// link back to this pane's answer sheet, never a serializable draft callback.
// A retry is identified by its echo id, not by equality of the generated text.
type Row = { id: string; reply: InlineReply };
export function useInlineReplyRows(
	identity: string,
	recordId: string | undefined,
	pending: boolean,
	delivered: boolean,
) {
	const endpoint = useRef<ComposeInlineReply>(null);
	const [rows, setRows] = useState(() => new Map<string, Row>());
	const row = rows.get(identity);
	const current = row && row.id === recordId ? row : undefined;
	const hold = (id: string, reply: InlineReply) => {
		// A different failed card can replace the pane's one unsettled claim.
		if (row && row.reply !== reply)
			row.reply.sheet.setState({ rowOwned: false });
		setRows((before) => new Map(before).set(identity, { id, reply }));
	};
	useEffect(() => {
		// A reconnect may prove delivery without a second press. Conversely a
		// different send can supersede this claim: that is not proof of delivery.
		if (!row || pending || (current && !delivered)) return;
		if (current && delivered) acceptInlineReply(row.reply);
		else row.reply.sheet.setState({ rowOwned: false });
		setRows((before) => {
			if (before.get(identity) !== row) return before;
			const after = new Map(before);
			after.delete(identity);
			return after;
		});
	}, [identity, row, current, pending, delivered]);
	const retry = async (
		send: MessageInputProps["onSendMessage"],
		text: string,
		attachments: string[],
	) => {
		if (!current || pending || !current.reply.sheet.getState().rowOwned) return;
		const { reply } = current;
		// Still the ordinary admission door, including the Ask/aside checks.
		// A second refusal leaves the original receipt as the only retry owner.
		const result = await send(
			text,
			attachments,
			undefined,
			text,
			undefined,
			undefined,
			{
				inlineReply: true,
				inlineSource: reply,
			},
		);
		if (recordsSubmittedMessage(result)) acceptInlineReply(reply);
	};
	const edit = () => {
		if (
			!current ||
			pending ||
			!current.reply.sheet.getState().rowOwned ||
			!endpoint.current?.(current.reply)
		)
			return false;
		current.reply.sheet.setState({ rowOwned: false, dismissed: false });
		return true;
	};
	return { endpoint, hold, current, retry, edit };
}
