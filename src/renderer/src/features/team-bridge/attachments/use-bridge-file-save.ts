import { useLayoutEffect, useRef, useState } from "react";
import { downloadBlob } from "../../chat/utils/image-actions";
import {
	type BridgeFileDescriptor,
	fileSaveFailure,
	fileSaveName,
	fileView,
} from "./attachment-model";

export type ReadBridgeFile = (
	file: BridgeFileDescriptor,
) => Promise<Uint8Array>;

type SavePhase =
	| "idle"
	| "saving"
	| "failed"
	| "too_large"
	| "unavailable"
	| "expired";

/** The Save flow keeps its own read and hands opaque bytes to the OS dialog.
 * Neither a preview nor its decoded state authorizes a later disk write. */
export function useBridgeFileSave(
	file: BridgeFileDescriptor,
	index: number,
	readFile: ReadBridgeFile | undefined,
	onRefused?: () => void,
	onDetachedReadRefused?: () => void,
) {
	const [phase, setPhase] = useState<SavePhase>("idle");
	// A second press can arrive before React commits the busy state.
	const inFlight = useRef(false);
	const live = useRef(true);
	useLayoutEffect(() => {
		live.current = true;
		return () => {
			live.current = false;
		};
	}, []);
	const view =
		phase === "unavailable" || phase === "expired" ? phase : fileView(file);
	const offersSave =
		view === "available" && Boolean(readFile) && phase !== "too_large";
	const save = async () => {
		if (
			!readFile ||
			inFlight.current ||
			phase === "too_large" ||
			phase === "unavailable" ||
			phase === "expired"
		)
			return;
		// The retention deadline can pass while the button is still on screen.
		const current = fileView(file);
		if (current !== "available") {
			onRefused?.();
			setPhase(current);
			return;
		}
		inFlight.current = true;
		setPhase("saving");
		try {
			const bytes = await readFile(file);
			if (!live.current) return;
			downloadBlob(
				new Blob([bytes as BlobPart], { type: "application/octet-stream" }),
				fileSaveName(file, index),
			);
			setPhase("idle");
		} catch (error) {
			if (!live.current && !onDetachedReadRefused) return;
			const receipt = error as { status?: unknown; code?: unknown } | null;
			const outcome = fileSaveFailure(
				typeof receipt?.status === "number" ? receipt.status : null,
				receipt?.code,
			);
			// A source may outlive its Save button. An opted-in owner can still
			// retire that binding, without reviving local state or writing to disk.
			if (outcome !== "failed")
				(live.current ? onRefused : onDetachedReadRefused)?.();
			if (live.current) setPhase(outcome);
		} finally {
			inFlight.current = false;
		}
	};
	return { phase, view, offersSave, save };
}
