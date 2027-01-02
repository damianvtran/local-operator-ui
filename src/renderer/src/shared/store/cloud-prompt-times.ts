import { v5 as nameId } from "uuid";

// A single desktop's last few confirmed presses, not a second catalogue. A
// name UUID is an opaque lookup key (not authorization); only a verified
// account and a session independently returned for it can address a stamp.
const KEY = "lop.cloudPromptSeconds.v1";
const LIMIT = 64;
const OPAQUE =
	/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
let storageRevoked = false;

export function forgetCloudPromptTimes() {
	try {
		window.localStorage.removeItem(KEY);
		storageRevoked = false;
	} catch {
		// A later grant in this process cannot undo a refused removal.
		storageRevoked = true;
	}
}

export function cloudPromptTimes(accountId: string) {
	const scope = nameId(JSON.stringify([KEY, accountId]), nameId.URL);
	const key = (id: string) => nameId(id, scope);
	const times = new Map<string, number>();
	try {
		const record = storageRevoked
			? null
			: JSON.parse(window.localStorage.getItem(KEY) ?? "null");
		if (record && record.scope !== scope) forgetCloudPromptTimes();
		const saved = record?.scope === scope ? record.entries : null;
		if (Array.isArray(saved)) {
			for (const entry of saved.slice(-LIMIT)) {
				if (!Array.isArray(entry)) continue;
				const [id, at] = entry;
				if (
					typeof id === "string" &&
					OPAQUE.test(id) &&
					typeof at === "number" &&
					at > 0 &&
					at <= Date.now() / 1000
				)
					times.set(id, at);
			}
		}
	} catch {
		// Corrupt or unavailable storage is no evidence of activity.
	}
	const save = () => {
		try {
			if (times.size)
				window.localStorage.setItem(
					KEY,
					JSON.stringify({ scope, entries: [...times] }),
				);
			else forgetCloudPromptTimes();
		} catch {
			// Avoid replaying a stale value on restart after a quota failure.
			forgetCloudPromptTimes();
		}
	};
	return {
		get: (id: string) => (times.size ? times.get(key(id)) : undefined),
		confirm(id: string, at: number) {
			const k = key(id);
			times.delete(k);
			times.set(k, at);
			const oldest = times.keys().next();
			if (times.size > LIMIT && !oldest.done) times.delete(oldest.value);
			save();
		},
		// Once the server supplies a real clock (even an earlier one) the
		// local estimate must never win a later cold, legacy-only read.
		forget(id: string) {
			if (times.size && times.delete(key(id))) save();
		},
		retain(ids: string[]) {
			if (!times.size) return;
			const present = new Set(ids.map(key));
			const size = times.size;
			for (const k of times.keys()) if (!present.has(k)) times.delete(k);
			if (size !== times.size) save();
		},
	};
}
