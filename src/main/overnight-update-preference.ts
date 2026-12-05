import { randomUUID } from "node:crypto";
import {
	lstatSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const FILE = "automatic-overnight-updates.json";

/** Absence alone means first-run default. Disk or format failures do not. */
export function readOvernightUpdatePreference(
	userData: string,
): boolean | null {
	const path = join(userData, FILE);
	try {
		const info = lstatSync(path);
		if (!info.isFile()) return null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? true : null;
	}
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof value === "boolean" ? value : null;
	} catch {
		return null;
	}
}

export function writeOvernightUpdatePreference(
	userData: string,
	value: unknown,
): boolean {
	if (typeof value !== "boolean") return false;
	const temporary = join(userData, `.${FILE}-${randomUUID()}`);
	let created = false;
	try {
		// The old checkbox choice survives a failed save or crash. In particular
		// replacing false must not briefly look like an absent file (default on).
		writeFileSync(temporary, `${JSON.stringify(value)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		created = true;
		renameSync(temporary, join(userData, FILE));
		return true;
	} catch {
		if (created) {
			try {
				unlinkSync(temporary);
			} catch {
				// A uniquely named scratch file is not a published preference.
			}
		}
		return false;
	}
}
