import { useEffect, useState, useSyncExternalStore } from "react";
import {
	type Backdrop,
	type BackdropTarget,
	type Backdrops,
	parseBackdrops,
	resolveBackdrop,
} from "../../../../shared/backdrops";

/**
 * Keep local files out of the hot preferences JSON. IndexedDB commits the
 * settings and their media together, so quota errors and an interrupted write
 * never replace a working background with a reference to a missing file.
 * Only the three visible assignments can own media, never a history of uploads.
 */
const STORE = "backdrops";
const SETTINGS = "settings";
const assetKey = (id: string) => `asset:${id}`;
export const BACKDROP_MIME = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"video/mp4",
	"video/webm",
];
export const MAX_BACKDROP_BYTES = 50_000_000;

// Do not trust a file extension or an attachment's declared MIME. In particular,
// an SVG, HTML document or playlist is not a self-contained raster or video.
export async function checkBackdropHeader(
	file: Blob,
): Promise<"image" | "video"> {
	if (
		!file.size ||
		file.size > MAX_BACKDROP_BYTES ||
		!BACKDROP_MIME.includes(file.type)
	)
		throw new Error("unsupported media");
	const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
	const header = String.fromCharCode(...bytes);
	const matches: Record<string, boolean> = {
		"image/png": header.startsWith("\x89PNG\r\n\x1a\n"),
		"image/jpeg": header.startsWith("\xff\xd8\xff"),
		"image/gif": header.startsWith("GIF87a") || header.startsWith("GIF89a"),
		"image/webp": header.startsWith("RIFF") && header.slice(8) === "WEBP",
		"video/mp4": header.slice(4, 8) === "ftyp",
		"video/webm": header.startsWith("\x1a\x45\xdf\xa3"),
	};
	if (!matches[file.type]) throw new Error("invalid media signature");
	return file.type.startsWith("image/") ? "image" : "video";
}

/** Probe the actual renderer codec, not just the container. A video with only
 * an audio track can load metadata successfully but won't paint a frame. */
export async function validateBackdropFile(
	file: Blob,
): Promise<"image" | "video"> {
	const type = await checkBackdropHeader(file);
	const src = URL.createObjectURL(file);
	const video = type === "video" ? document.createElement("video") : null;
	try {
		const [width, height] = await new Promise<[number, number]>(
			(resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error("media decode stalled")),
					15_000,
				);
				const done = (w: number, h: number) => {
					clearTimeout(timer);
					resolve([w, h]);
				};
				if (video) {
					video.muted = true;
					video.preload = "auto";
					video.onloadeddata = () => done(video.videoWidth, video.videoHeight);
					video.onerror = () => done(0, 0);
					video.src = src;
				} else {
					const image = new Image();
					image.onload = () => done(image.naturalWidth, image.naturalHeight);
					image.onerror = () => done(0, 0);
					image.src = src;
				}
			},
		);
		if (!width || !height || width * height > 32_000_000)
			throw new Error("invalid media dimensions");
		return type;
	} finally {
		video?.removeAttribute("src");
		video?.load();
		URL.revokeObjectURL(src);
	}
}

async function openDatabase(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open("lo-backdrops", 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function read(key: string): Promise<unknown> {
	const db = await openDatabase();
	try {
		return await new Promise((resolve, reject) => {
			const request = db.transaction(STORE).objectStore(STORE).get(key);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	} finally {
		db.close();
	}
}

const listeners = new Set<() => void>();
let snapshot: Backdrops = {};
const publish = (next: Backdrops) => {
	snapshot = next;
	for (const notify of listeners) notify();
};

const reload = async () => {
	const before = snapshot;
	try {
		const stored = await read(SETTINGS);
		if (before === snapshot) publish(parseBackdrops(stored) ?? {});
	} catch {
		// Storage may be disabled. Keep theme defaults usable and surface
		// a write failure in the editor if the user tries to save.
	}
};
const channel =
	typeof window !== "undefined" && window.BroadcastChannel
		? new window.BroadcastChannel("lo-backdrops")
		: undefined;
if (channel) channel.onmessage = reload;
let started = false;
function subscribe(notify: () => void) {
	listeners.add(notify);
	if (!started) {
		started = true;
		void reload();
	}
	return () => {
		listeners.delete(notify);
	};
}
const getSnapshot = () => snapshot;
export const useBackdrops = () =>
	useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

export type BackdropDestination = BackdropTarget | "both";
export type VisibilityProposal = {
	mode: "visibility";
	target: BackdropDestination;
} & ({ opacity: number } | { delta: number } | { reset: true });

// A relative change is per surface. A theme assignment must remain a theme
// reference, not the internal scene that happens to be visible right now.
export function visibilityChanges(
	current: Backdrops,
	theme: string,
	proposal: VisibilityProposal,
) {
	const targets: BackdropTarget[] =
		proposal.target === "both" ? ["newChat", "chat"] : [proposal.target];
	return targets.map((target) => {
		const previous = current[target];
		const from = resolveBackdrop(current, target, theme);
		const value: Backdrop | null =
			"reset" in proposal
				? null
				: {
						source: previous?.source ?? { kind: "theme" },
						opacity:
							"opacity" in proposal
								? proposal.opacity
								: Math.min(100, Math.max(0, from.opacity + proposal.delta)),
					};
		return {
			target,
			previous,
			from,
			value,
			to: resolveBackdrop(value ? { [target]: value } : {}, target, theme),
		};
	});
}

type ReviewedVisibility = { changes: ReturnType<typeof visibilityChanges> };
const mediaIds = (settings: Backdrops) =>
	new Set(
		Object.values(settings).flatMap(({ source }) =>
			source.kind === "media" ? [source.id] : [],
		),
	);

/** A single file can outlive one of its assignments when chats are unlinked. */
export function updateBackdrops(
	current: Backdrops,
	target: BackdropDestination,
	value: Backdrop | ReviewedVisibility | null,
) {
	const next = { ...current };
	const targets: BackdropTarget[] =
		target === "both" ? ["newChat", "chat"] : [target];
	for (const key of targets) {
		let entry: Backdrop | null;
		if (value && "changes" in value) {
			const change = value.changes.find((item) => item.target === key);
			// Never apply a reviewed delta to a replacement made by another window.
			if (
				!change ||
				JSON.stringify(change.previous) !== JSON.stringify(current[key])
			)
				throw new Error("background changed");
			entry = change.value;
		} else entry = value;
		if (entry) next[key] = entry;
		else delete next[key];
	}
	const checked = parseBackdrops(next);
	if (!checked) throw new Error("invalid backdrop");
	const keep = mediaIds(checked);
	return {
		settings: checked,
		removed: [...mediaIds(current)].filter((id) => !keep.has(id)),
	};
}

/** Only pass a file when replacing media. Existing assignments retain their
 * opaque id when editing visibility or tiling, even if the original moved. */
export async function saveBackdrop(
	target: BackdropDestination,
	backdrop: Backdrop | ReviewedVisibility | null,
	file?: Blob,
): Promise<void> {
	let value = backdrop;
	let media: Blob | undefined;
	if (file) {
		if (
			!backdrop ||
			!("source" in backdrop) ||
			backdrop.source.kind !== "media" ||
			file.size > MAX_BACKDROP_BYTES
		)
			throw new Error("invalid upload");
		// Detach native File references before storage. Keep neither a path nor a filename.
		media = new Blob([await file.arrayBuffer()], { type: file.type });
		const type = await validateBackdropFile(media);
		value = {
			...backdrop,
			source: { ...backdrop.source, id: crypto.randomUUID(), type },
		};
	}
	const db = await openDatabase();
	try {
		const committed = await new Promise<Backdrops>((resolve, reject) => {
			// Read within the same write transaction to preserve concurrent edits
			// to other targets from a second desktop window.
			const transaction = db.transaction(STORE, "readwrite");
			const store = transaction.objectStore(STORE);
			const request = store.get(SETTINGS);
			transaction.onabort = () =>
				reject(transaction.error ?? new Error("write aborted"));
			request.onsuccess = () => {
				try {
					const current = parseBackdrops(request.result) ?? {};
					const { settings, removed } = updateBackdrops(current, target, value);
					if (value && "source" in value && value.source.kind === "media") {
						if (media) store.put(media, assetKey(value.source.id));
						else if (!mediaIds(current).has(value.source.id))
							throw new Error("missing media");
					}
					for (const id of removed) store.delete(assetKey(id));
					store.put(settings, SETTINGS);
					transaction.oncomplete = () => resolve(settings);
				} catch (error) {
					transaction.abort();
					reject(error);
				}
			};
		});
		publish(committed);
		channel?.postMessage(null);
	} finally {
		db.close();
	}
}

/** Never show a previous target's media while a new blob is being read. */
export function useBackdropURL(id?: string): string | undefined {
	const [asset, setAsset] = useState<{ id: string; url: string }>();
	useEffect(() => {
		if (!id) return;
		let disposed = false;
		let url: string | undefined;
		void read(assetKey(id))
			.then((blob) => {
				if (
					disposed ||
					!(blob instanceof Blob) ||
					blob.size > MAX_BACKDROP_BYTES ||
					!BACKDROP_MIME.includes(blob.type)
				)
					return;
				url = URL.createObjectURL(blob);
				setAsset({ id, url });
			})
			.catch(() => {
				/* A missing asset leaves the plain theme visible. */
			});
		return () => {
			disposed = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [id]);
	return asset && asset.id === id ? asset.url : undefined;
}
