/**
 * In-memory queue of files staged on an unborn cloud draft.
 *
 * WHY NOT IN THE PERSISTED DRAFT STORE: `File` handles cannot be serialised to
 * localStorage, and persisting base64 blobs there would blow the quota. Queued
 * files live for the lifetime of this window and are drained by
 * `createCloudSessionForDraft` immediately after `cloud_sessions.create` and
 * BEFORE the first `/steer` prompt is sent, so the runner's workspace holds the
 * uploaded files before the model reads its first turn.
 */

// Desktop transport caps `contentBase64` at 6,000,000 chars (P4/P3 allow up to
// 25 MiB server-side; this stricter client subset guarantees every P7 upload fits
// the 6 MB base64 budget: 4 MiB -> 5,592,408 base64 chars).
export const MAX_CLOUD_UPLOAD_FILE_BYTES = 4 * 1024 * 1024;

export type CloudUploadItemStatus = "queued" | "uploading" | "failed" | "done";

export type CloudUploadItem = {
	id: string;
	file: File;
	name: string;
	path: string;
	size: number;
	status: CloudUploadItemStatus;
	/** Safe machine refusal code only (never server prose). */
	code?: string;
	/** Rejected at intake (>4 MiB or 0-byte): listed visibly, never auto-uploaded. */
	intake?: boolean;
};

const queues = new Map<string, CloudUploadItem[]>();
const listeners = new Set<() => void>();
let queueVersion = 0;

export function cloudUploadQueueVersion(): number {
	return queueVersion;
}

function emitQueueChange(): void {
	queueVersion += 1;
	for (const listener of [...listeners]) listener();
}

export function subscribeCloudUploadQueue(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/**
 * Stage files on a draft (or live session key) with per-file status tracking.
 * Files over the 25 MiB ceiling are NOT silently dropped: they are returned in
 * `rejected` (or exposed via {@link rejectedUploadCount}) so the caller can show
 * an inline size error. Same-leaf collisions get a numeric suffix so one upload
 * never overwrites another in `uploads/`.
 */
export function stageCloudUploadFiles(
	key: string,
	files: readonly File[],
): {
	accepted: number;
	items: CloudUploadItem[];
	rejected: File[];
	skippedEmpty: number;
} {
	const current = queues.get(key) ?? [];
	const usedPaths = new Set(current.map((item) => item.path));
	const acceptedItems: CloudUploadItem[] = [];
	const rejected: File[] = [];
	const rejectedItems: CloudUploadItem[] = [];
	let skippedEmpty = 0;
	for (const file of files) {
		const isTooBig = file.size > MAX_CLOUD_UPLOAD_FILE_BYTES;
		const isEmpty = file.size === 0;
		if (isTooBig || isEmpty) {
			if (isTooBig) rejected.push(file);
			if (isEmpty) skippedEmpty += 1;
			// Keep intake-refused files visible as non-draining failed rows with their
			// real name + size so the user sees WHAT was skipped and can remove it
			// (designer M3: never silently drop oversize or 0-byte selections).
			rejectedItems.push({
				id:
					globalThis.crypto?.randomUUID?.() ??
					`up-${Date.now()}-${Math.random().toString(36).slice(2)}`,
				file,
				name: file.name,
				path: cloudUploadRelativePath(file.name),
				size: file.size,
				status: "failed",
				intake: true,
				code: isEmpty ? "empty_file" : "invalid_size",
			});
			continue;
		}
		const basePath = cloudUploadRelativePath(file.name);
		let path = basePath;
		if (usedPaths.has(path)) {
			const leaf = basePath.slice("uploads/".length);
			let n = 2;
			while (usedPaths.has(`uploads/${n}-${leaf}`)) n += 1;
			path = `uploads/${n}-${leaf}`; // i18n: ignore workspace upload path, not copy
		}
		usedPaths.add(path);
		acceptedItems.push({
			id:
				globalThis.crypto?.randomUUID?.() ??
				`up-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			file,
			name: file.name,
			path,
			size: file.size,
			status: "queued",
		});
	}
	queues.set(key, [...current, ...acceptedItems, ...rejectedItems]);
	emitQueueChange();
	return {
		accepted: acceptedItems.length,
		items: acceptedItems,
		rejected,
		skippedEmpty,
	};
}

export function cloudUploadItems(key: string): readonly CloudUploadItem[] {
	return queues.get(key) ?? [];
}

export function markCloudUploadItem(
	key: string,
	id: string,
	status: CloudUploadItemStatus,
	code?: string,
): void {
	const q = queues.get(key);
	if (!q) return;
	let changed = false;
	const next = q.map((item) => {
		if (item.id !== id) return item;
		changed = true;
		return {
			...item,
			status,
			code: status === "failed" ? code : undefined,
		};
	});
	if (changed) {
		queues.set(key, next);
		emitQueueChange();
	}
}

export function removeCloudUploadItem(key: string, id: string): void {
	const q = queues.get(key);
	if (!q) return;
	const next = q.filter((item) => item.id !== id);
	if (next.length === 0) queues.delete(key);
	else queues.set(key, next);
	emitQueueChange();
}

// Backwards-compatible draft queue helpers (drain + existing unit suites).
export function queueCloudDraftUploads(
	key: string,
	files: readonly File[],
): number {
	return stageCloudUploadFiles(key, files).accepted;
}

export function peekQueuedCloudUploads(key: string): readonly File[] {
	return (queues.get(key) ?? [])
		.filter((item) => !item.intake && item.status !== "done")
		.map((item) => item.file);
}

export function takeQueuedCloudUploads(key: string): File[] {
	const items = (queues.get(key) ?? [])
		.filter((item) => !item.intake)
		.map((item) => item.file);
	queues.delete(key);
	emitQueueChange();
	return items;
}

export function clearQueuedCloudUploads(key: string | null): void {
	// A workspace picker may stage files without an admission or draft row.
	if (key === null) queues.clear();
	else queues.delete(key);
	emitQueueChange();
}

/** Browser File -> bare base64 (no `data:...;base64,` prefix). */
export async function fileToBase64(file: File): Promise<string> {
	const buf = await file.arrayBuffer();
	const bytes = new Uint8Array(buf);
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

/** Splits an arbitrary upload filename into a safe relative path under uploads/. */
export function cloudUploadRelativePath(name: string): string {
	const leaf = name.split(/[\\/]/).pop() || "upload";
	const cleaned =
		leaf.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "") || "upload";
	return `uploads/${cleaned}`; // i18n: ignore workspace relative path segment, not copy
}

/**
 * Remove ONE staged upload only after its upload request succeeded.
 * Keeps failed/unattempted files queued so a retry resumes without dropping files.
 */
export function removeQueuedCloudUpload(key: string, file: File): void {
	const q = queues.get(key);
	if (!q) return;
	const next = q.filter((item) => item.file !== file);
	if (next.length === 0) queues.delete(key);
	else queues.set(key, next);
	emitQueueChange();
}
