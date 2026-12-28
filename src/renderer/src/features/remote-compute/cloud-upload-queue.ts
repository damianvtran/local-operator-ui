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

export const MAX_CLOUD_UPLOAD_FILE_BYTES = 4 * 1024 * 1024;

const queues = new Map<string, File[]>();

export function queueCloudDraftUploads(
	key: string,
	files: readonly File[],
): number {
	const current = queues.get(key) ?? [];
	const accepted = files.filter((f) => f.size <= MAX_CLOUD_UPLOAD_FILE_BYTES);
	queues.set(key, [...current, ...accepted]);
	return accepted.length;
}

export function peekQueuedCloudUploads(key: string): readonly File[] {
	return queues.get(key) ?? [];
}

export function takeQueuedCloudUploads(key: string): File[] {
	const items = queues.get(key) ?? [];
	queues.delete(key);
	return items;
}

export function clearQueuedCloudUploads(key: string): void {
	queues.delete(key);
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
	const idx = q.indexOf(file);
	if (idx !== -1) q.splice(idx, 1);
	if (q.length === 0) queues.delete(key);
}
