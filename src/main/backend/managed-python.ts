import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { promisify } from "node:util";
import BUNDLED_RUNTIME_LAYOUT from "../../shared/bundled-runtime-layout.json";
/*
 * The phase vocabulary, read from `src/shared` - the tree both builds compile.
 * This module EMITS the milestones and the setup window RENDERS them, so the
 * contract cannot live in either half: `src/main` is not on the renderer's
 * program and `src/renderer` is not on this one.
 */
import type { InstallPhase } from "../../shared/install-progress";
import { withPythonBytecodeCache } from "../python-bytecode-cache";

const execute = promisify(execFile);

/*
 * The install-phase sink, and why it is a module-level registration rather than
 * a parameter on `prepareManagedPython`.
 *
 * The phases this module owns are not all at its entry point: `python` belongs
 * to `prepareRuntime`, which is reached from `publishGeneration` on both the
 * prepare and the update path, and `verify` belongs to `smokeEnvironment`, which
 * only `publishGeneration` calls. Threading a reporter down through both would
 * put a UI concern into the signature of every function between them; a sink
 * registered once by the one process that has a window to paint leaves them
 * alone.
 *
 * The DEFAULT IS NOTHING, and that is load-bearing: the app-owned update path
 * calls `updateManagedPython` with no window to tell, and a marker printed there
 * would be noise in a log rather than progress on a screen. With no sink
 * registered, `reportInstallPhase` is a no-op.
 */
let installPhaseSink: ((phase: InstallPhase) => void) | null = null;

/** Give the install phases somewhere to go. Every caller may register. */
export function setInstallPhaseSink(
	sink: ((phase: InstallPhase) => void) | null,
): void {
	installPhaseSink = sink;
}

function reportInstallPhase(phase: InstallPhase): void {
	installPhaseSink?.(phase);
}

/*
 * Every pattern this module matches with lives here rather than inline: they run
 * on import (the managed-root and selection readers) and beside each filesystem
 * walk, and Biome's `useTopLevelRegex` is right that re-creating them per call is
 * work the module does once per process instead.
 */
/** A path that is inside an `.app` bundle, which no managed Python may be. */
const APP_BUNDLE_PATH = /\.app(?:\/|$)/i;
/** A CPython bytecode cache file, which the seed must not carry. */
const BYTECODE_EXTENSION = /\.py[co]$/;
/** `otool -l`'s per-command separator, used to read load commands one at a time. */
const OTOOL_LOAD_COMMAND = /Load command \d+/;
/** The load commands that name a dependency, as opposed to `LC_ID_DYLIB`. */
const LC_LOAD_COMMAND_KIND =
	/cmd LC_(?:LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD|LOAD_UPWARD)_DYLIB\b/;
/** The install name inside one of those commands. */
const DYLIB_INSTALL_NAME = /\n\s*name (.+?) \(offset/;
/** A runtime identity is a sha256, so anything else is a corrupt pointer. */
const RUNTIME_ID = /^[a-f0-9]{64}$/;
/** `home = <path>` in a venv's `pyvenv.cfg`. */
const PYVENV_HOME = /^home\s*=\s*(.+)$/m;
/** A preparation lock is a bare pid, which is what `shlock` writes. */
const LOCK_OWNER = /^\s*\d+\s*$/;
/** A legacy in-bundle interpreter path, in a launcher or a shebang. */
const LEGACY_BUNDLE_PYTHON_PATH =
	/\.app\/Contents\/Resources\/python(?:_aarch64)?\//;
export const PYTHON_SEED_NAMESPACE =
	BUNDLED_RUNTIME_LAYOUT.python.seedNamespace;
/**
 * The Mach-O magics, from the layout definition rather than inline here.
 *
 * They moved because a second reader needs exactly this set: the seed-pruning
 * step clears the execute bit on every file under the seed that is NOT one of
 * these (`scripts/prune-python-seed.mjs`), and the release gate holds the
 * packaged seed to the same predicate. A "which files are executable code
 * objects" question answered by two hand-kept lists is the drift review R10 /
 * QA Q2 cost a release; the app, the pack step and the gate now read one list.
 */
const MACH_O_MAGICS = new Set<string>(BUNDLED_RUNTIME_LAYOUT.machOMagics);
const FORMAT = 1;
const READY = "environment-ready.json";
const OVERNIGHT_RETAINED = "overnight-retained.json";
const POINTER = "selected-environment.json";

export interface ManagedPythonOptions {
	support: string;
	resources: string;
	packaged: boolean;
	arch: string;
}
interface ManifestEntry {
	path: string;
	mode: number;
	kind: "directory" | "file" | "symlink";
	value?: string;
}
export interface RuntimeManifest {
	format: number;
	platform: "darwin";
	arch: string;
	entries: ManifestEntry[];
}
export interface ManagedSelection {
	format: number;
	runtimeId: string;
	runtime: string;
	venv: string;
	backendVersion: string;
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return (
		rel === "" ||
		(!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
	);
}
function outsideApp(path: string): void {
	if (!isAbsolute(path) || APP_BUNDLE_PATH.test(path)) {
		throw new Error(
			`Managed Python must live outside every application bundle: ${path}`,
		);
	}
}
function realDirectory(path: string): void {
	const stat = fs.lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink())
		throw new Error(`Not a private directory: ${path}`);
}
function isCache(path: string): boolean {
	return (
		path.split("/").includes("__pycache__") || BYTECODE_EXTENSION.test(path)
	);
}

/** Hash the FINAL signed bytes, not the download version or a pre-signing digest.
 * Relative links stay relative when copied. A link escaping the seed, a hardlink,
 * or a special file would let another tree change a supposedly private runtime.
 * Cache files may appear in the external runtime; they are not signed seed bytes.
 */
export function runtimeManifest(
	root: string,
	arch: string,
	allowCaches = false,
): RuntimeManifest {
	if (!["arm64", "x64"].includes(arch))
		throw new Error(`Unsupported Python architecture: ${arch}`);
	realDirectory(root);
	const realRoot = fs.realpathSync(root);
	const entries: ManifestEntry[] = [
		{ path: ".", mode: fs.lstatSync(root).mode & 0o777, kind: "directory" },
	];
	function walk(directory: string): void {
		for (const name of fs.readdirSync(directory).sort()) {
			const path = join(directory, name);
			const rel = relative(root, path).split(sep).join("/");
			if (allowCaches && isCache(rel)) continue;
			const stat = fs.lstatSync(path);
			const mode = stat.mode & 0o777;
			if (stat.isSymbolicLink()) {
				const target = fs.readlinkSync(path);
				if (
					isAbsolute(target) ||
					!inside(root, resolve(dirname(path), target)) ||
					!inside(realRoot, fs.realpathSync(path))
				) {
					throw new Error(`Python seed link escapes its runtime: ${rel}`);
				}
				entries.push({ path: rel, mode, kind: "symlink", value: target });
			} else if (stat.isDirectory()) {
				entries.push({ path: rel, mode, kind: "directory" });
				walk(path);
			} else if (stat.isFile() && (allowCaches || stat.nlink === 1)) {
				// Backend process branding legitimately links the external executable
				// into venvs (including transient atomic-replace aliases). Link count
				// is not integrity after provisioning: hash/mode/signatures are.
				// Seed and staging still reject links and copy independence is proven.
				entries.push({
					path: rel,
					mode,
					kind: "file",
					value: createHash("sha256")
						.update(fs.readFileSync(path))
						.digest("hex"),
				});
			} else {
				throw new Error(
					`Python seed contains a hardlink or special file: ${rel}`,
				);
			}
		}
	}
	walk(root);
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { format: FORMAT, platform: "darwin", arch, entries };
}
export function runtimeId(manifest: RuntimeManifest): string {
	return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

/**
 * The identity of a Python tree: the bytes it was SIGNED with.
 *
 * ONE definition, and that is the point. Bytecode caches are derived data, never
 * a signed byte, so they are excluded everywhere - and there used not to be a
 * "everywhere": the id published at provisioning was computed with caches
 * COUNTED, while every later comparison recomputed the tree's id with caches
 * IGNORED. On a seed carrying even one `.pyc` no comparison could ever hold, so
 * the published selection became permanently unusable and the user was told the
 * runtime had CHANGED (QA Q1). The seed's completeness and structure are
 * asserted separately by `runtimeManifest` without `allowCaches`, which is what
 * rejects a hardlink, a special file or an escaping link.
 */
export function runtimeIdentity(root: string, arch: string): string {
	return runtimeId(runtimeManifest(root, arch, true));
}

/**
 * The first entry two manifests disagree about, in the order a reader can act on.
 *
 * Exists so a mismatch names the file rather than the verdict: "the runtime has
 * changed" sends nobody anywhere, while "`lib/python3.12/os.py` does not match
 * the seed" says which tree is wrong (QA Q1).
 */
function firstDifference(
	expected: RuntimeManifest,
	actual: RuntimeManifest,
): string {
	const expectedByPath = new Map(expected.entries.map((e) => [e.path, e]));
	const actualByPath = new Map(actual.entries.map((e) => [e.path, e]));
	for (const [path, entry] of expectedByPath) {
		const other = actualByPath.get(path);
		if (!other) return `${path} is missing`;
		if (other.kind !== entry.kind)
			return `${path} is a ${other.kind}, not a ${entry.kind}`;
		if ((other.value ?? "") !== (entry.value ?? ""))
			return `${path} does not match the seed`;
	}
	for (const path of actualByPath.keys())
		if (!expectedByPath.has(path)) return `${path} was added`;
	return "the two trees differ in a way this message cannot name";
}
export function managedPythonRoot(options: ManagedPythonOptions): string {
	outsideApp(options.support);
	return join(
		options.support,
		"managed-python",
		options.packaged ? "packaged" : "dev",
	);
}
function seedPath(options: ManagedPythonOptions): string {
	// The names come from the layout definition the release gate, the pack hook and
	// the heal's predicate also read, so the seed's spelling cannot drift from any
	// of them again (review R10 / QA Q2).
	return options.packaged
		? join(options.resources, PYTHON_SEED_NAMESPACE, options.arch)
		: join(
				options.resources,
				(
					BUNDLED_RUNTIME_LAYOUT.python.checkoutSeedNames as Record<
						string,
						string
					>
				)[options.arch],
			);
}
function pythonPath(runtime: string): string {
	return join(runtime, "bin", "python3");
}

/** Nested Mach-O signatures travel with the copy. Never sign, repair or execute
 * the seed here. Reject absolute non-system load dependencies: a complete copy
 * must not quietly retain a dependency on the replaced application.
 */
async function verifyMachO(
	root: string,
	manifest: RuntimeManifest,
): Promise<void> {
	let binaries = 0;
	for (const entry of manifest.entries) {
		if (entry.kind !== "file") continue;
		const path = join(root, entry.path);
		const fd = fs.openSync(path, "r");
		const magic = Buffer.alloc(4);
		try {
			fs.readSync(fd, magic, 0, 4, 0);
		} finally {
			fs.closeSync(fd);
		}
		if (!MACH_O_MAGICS.has(magic.toString("hex"))) continue;
		binaries++;
		await execute("/usr/bin/codesign", ["--verify", "--strict", path], {
			timeout: 30_000,
		});
		const { stdout } = await execute("/usr/bin/otool", ["-l", path], {
			timeout: 30_000,
		});
		// LC_ID_DYLIB is the library's install name, NOT a dependency. Standalone
		// Python uses /install/... there while consumers load it via @executable_path.
		for (const command of stdout.split(OTOOL_LOAD_COMMAND)) {
			if (!LC_LOAD_COMMAND_KIND.test(command)) continue;
			const dependency = DYLIB_INSTALL_NAME.exec(command)?.[1];
			if (
				dependency &&
				isAbsolute(dependency) &&
				!dependency.startsWith("/usr/lib/") &&
				!dependency.startsWith("/System/Library/")
			) {
				throw new Error(
					`Python runtime has an external load dependency: ${dependency}`,
				);
			}
		}
	}
	if (binaries === 0)
		throw new Error("Python seed contains no signed Mach-O binaries");
}

/*
 * A runtime is addressed as `runtimes/<seed identity>-<uuid>`, one directory per
 * PROVISIONING GENERATION rather than one per seed.
 *
 * Why the generation in the name: the alternative is one directory per seed, and
 * then a runtime whose bytes no longer match its identity can only be repaired by
 * writing over a tree a live backend may be executing. The seeded path baked that
 * in - `prepareRuntime` threw "the runtime has changed" and left the app with a
 * published selection that could never be used again, while the installer offered
 * a Retry button that re-threw forever and nothing told the user to delete the
 * directory (review R8). With a generation in the name, a runtime that is missing,
 * unreadable or no longer the published bytes is simply not a candidate: nothing
 * is overwritten, the old bytes stay exactly where they were, and a fresh copy is
 * published beside it. It is the same shape `environments/<id>-<uuid>` already
 * had.
 */
export function runtimesRoot(options: ManagedPythonOptions): string {
	return join(managedPythonRoot(options), "runtimes");
}
export function environmentsRoot(options: ManagedPythonOptions): string {
	return join(managedPythonRoot(options), "environments");
}
/**
 * Whether the runtime a published selection names is still one a repair reuses.
 *
 * Why the caller has to ask: the pre-copy reap protects the path it is given, and
 * protecting a runtime `prepareRuntime` will NOT reuse is what makes a full disk
 * unrecoverable - the repair needs ~47 MB for the copy, the reap reclaims nothing
 * while an unusable tree of the same size sits protected, and every retry fails
 * the same way (QA round 3, Q1). This is the same test `prepareRuntime` applies,
 * so protection cannot drift from the reuse it is meant to preserve.
 *
 * Compared against the SEED's identity rather than the pointer's own `runtimeId`:
 * an app update replaces the seed, and a runtime copied from the previous one is
 * no longer what a repair would reuse even though its own bytes still match what
 * was published then.
 */
function publishedRuntimeIsReusable(
	options: ManagedPythonOptions,
	published: ManagedSelection,
): boolean {
	try {
		return (
			runtimeIdentity(published.runtime, options.arch) ===
			runtimeIdentity(seedPath(options), options.arch)
		);
	} catch {
		// An unreadable seed or runtime is not reusable. `prepareRuntime` runs the
		// strict walk next, which is what raises the error naming what is wrong.
		return false;
	}
}

/** The generation-name shape this module writes, and the only one it will reap. */
const GENERATION_NAME = /^[a-f0-9]{64}-[0-9a-f-]{8,}$/;

/**
 * A runtime generation of this seed that still hashes to `id`, if one is there.
 *
 * The identity is the whole test: a generation carrying extra cache files still
 * matches (caches are not signed bytes), and one whose bytes were changed does
 * not - it is skipped rather than refused, which is what makes a corrupted
 * runtime recoverable.
 */
function usableRuntimeGeneration(
	options: ManagedPythonOptions,
	id: string,
): string | null {
	let names: string[];
	try {
		names = fs.readdirSync(runtimesRoot(options));
	} catch {
		return null;
	}
	for (const name of names.sort()) {
		if (!name.startsWith(`${id}-`)) continue;
		const candidate = join(runtimesRoot(options), name);
		try {
			if (runtimeIdentity(candidate, options.arch) === id) return candidate;
		} catch {
			/* Not a readable runtime tree; not a candidate. */
		}
	}
	return null;
}

async function prepareRuntime(
	options: ManagedPythonOptions,
): Promise<{ runtime: string; id: string }> {
	const seed = seedPath(options);
	// The strict walk first: it is what rejects a hardlink, a special file or a
	// link escaping the seed, and it enumerates every file the copy must contain.
	const manifest = runtimeManifest(seed, options.arch);
	const id = runtimeIdentity(seed, options.arch);
	const existing = usableRuntimeGeneration(options, id);
	if (existing) return { runtime: existing, id };
	// Only when the copy is actually about to happen: a machine with a reusable
	// generation is not "preparing Python", and a phase announced for work that
	// is skipped is the one kind of progress a user notices is untrue (they wait
	// and then watch the step finish instantly, on every launch).
	reportInstallPhase("python");
	await verifyMachO(seed, manifest);
	const root = runtimesRoot(options);
	await mkdir(root, { recursive: true, mode: 0o700 });
	realDirectory(root);
	if (
		!inside(fs.realpathSync(managedPythonRoot(options)), fs.realpathSync(root))
	)
		throw new Error("Runtime directory escaped its managed root");
	const runtime = join(root, `${id}-${randomUUID()}`);
	const staging = await mkdtemp(join(root, ".preparing-"));
	// ditto copies the complete signed runtime, preserving relative symlinks and
	// modes. The private staging tree is never executed or selected, even on failure.
	await execute("/usr/bin/ditto", ["--noacl", seed, staging], {
		timeout: 120_000,
	});
	// ditto preserves descendants but leaves an existing mkdtemp root at 0700.
	// Match the seed root before hashing; the parent remains private at 0700.
	fs.chmodSync(staging, fs.lstatSync(seed).mode & 0o777);
	if (runtimeIdentity(staging, options.arch) !== id)
		throw new Error("The Python runtime copy did not match its signed seed");
	for (const entry of manifest.entries) {
		if (entry.kind !== "file") continue;
		const source = fs.statSync(join(seed, entry.path));
		const copied = fs.statSync(join(staging, entry.path));
		if (source.dev === copied.dev && source.ino === copied.ino)
			throw new Error(`Runtime copy shares a seed inode: ${entry.path}`);
	}
	await verifyMachO(staging, manifest);
	await rename(staging, runtime);
	return { runtime, id };
}

/**
 * A published selection, as a verdict rather than an exception.
 *
 * Why not an exception, which is what this used to be: `prepareManagedPython`
 * short-circuits on `managedSelectionReady`, and that read the selection FIRST -
 * so once a pointer existed, a runtime or environment that had gone missing, or
 * one whose bytes no longer matched, threw out of the read and made the re-copy
 * arm unreachable. Every retry walked the same path, the dialog offered a Retry
 * button that could not succeed, and the only recovery was deleting
 * `selected-environment.json` by hand - for states a backup restore, a disk
 * cleaner or a cautious `rm -rf` of an old runtime reach without asking
 * (review R8). "Not usable" is a verdict the caller acts on; it is not an error.
 */
export type ManagedSelectionState =
	| { kind: "ready"; selection: ManagedSelection }
	/** Nothing usable is published; preparing one is the answer. */
	| { kind: "unprepared"; detail: string }
	/**
	 * What was published is gone, unreadable or not the published bytes.
	 *
	 * `published` is the record the pointer names, whatever is wrong with it, and
	 * exactly one caller needs it: the reaper has to know what a repair can still
	 * reuse. "Not the published bytes" is not the same statement as "stale" - a
	 * downgrade, or any two generations copied from two seeds, leaves the SELECTED
	 * generation older by mtime than one that is not selected, and the retention
	 * rule is about what is selected rather than what is newest (review round 2,
	 * N4). Required rather than optional, for the same reason: a verdict that could
	 * be built without it lets a call site lose that protection silently, which is
	 * the bug class N4 was (review round 3).
	 */
	| { kind: "missing"; detail: string; published: ManagedSelection };

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Every structural rule the pointer must satisfy before anything is trusted. */
function selectionIsWellFormed(
	root: string,
	selection: ManagedSelection,
): boolean {
	return (
		selection.format === FORMAT &&
		RUNTIME_ID.test(selection.runtimeId) &&
		selection.runtime === join(root, "runtimes", selection.runtimeId)
	);
}

/**
 * The generation-keyed counterpart of the check above.
 *
 * The pointer names one generation, so the path must be inside `runtimes/` and
 * carry the identity it claims - the same shape the environment path is held to.
 */
function selectionMatchesGeneration(
	root: string,
	selection: ManagedSelection,
): boolean {
	return (
		selection.format === FORMAT &&
		RUNTIME_ID.test(selection.runtimeId) &&
		dirname(selection.runtime) === join(root, "runtimes") &&
		GENERATION_NAME.test(basename(selection.runtime)) &&
		selection.runtime.startsWith(
			join(root, "runtimes", `${selection.runtimeId}-`),
		) &&
		dirname(selection.venv) === join(root, "environments") &&
		selection.venv.startsWith(
			join(root, "environments", `${selection.runtimeId}-`),
		)
	);
}

export function inspectManagedSelection(
	options: ManagedPythonOptions,
): ManagedSelectionState {
	const root = managedPythonRoot(options);
	const pointer = join(root, POINTER);
	let raw: string;
	try {
		raw = fs.readFileSync(pointer, "utf8");
	} catch {
		return {
			kind: "unprepared",
			detail: `No environment is published for this instance (${pointer})`,
		};
	}
	let selection: ManagedSelection;
	try {
		selection = JSON.parse(raw) as ManagedSelection;
	} catch {
		return {
			kind: "unprepared",
			detail: `The published environment pointer is not readable: ${pointer}`,
		};
	}
	if (
		!selectionIsWellFormed(root, selection) &&
		!selectionMatchesGeneration(root, selection)
	)
		return {
			kind: "unprepared",
			detail: `The published environment pointer does not describe a managed environment: ${pointer}`,
		};
	/*
	 * Every "not usable" answer carries the record the pointer names, so the one
	 * caller that acts on the verdict can protect what a repair is about to reuse
	 * (review round 2, N4). Built here rather than at each site: this is a verdict
	 * with a reason, and the reason is the only part that differs between them.
	 */
	const missing = (detail: string): ManagedSelectionState => ({
		kind: "missing",
		detail,
		published: selection,
	});
	for (const [what, path] of [
		["Python runtime", selection.runtime],
		["environment", selection.venv],
	] as const) {
		try {
			realDirectory(path);
		} catch (error) {
			return missing(
				`The selected ${what} is not there any more (${path}): ${describe(error)}`,
			);
		}
	}
	try {
		const ready = JSON.parse(
			fs.readFileSync(join(selection.venv, READY), "utf8"),
		);
		if (JSON.stringify(ready) !== JSON.stringify(selection))
			return missing(
				`The selected environment does not match the record published with it: ${selection.venv}`,
			);
	} catch (error) {
		return missing(
			`The selected environment is not complete (${selection.venv}): ${describe(error)}`,
		);
	}
	if (!fs.existsSync(join(selection.venv, "bin", "local-operator")))
		return missing(
			`The selected environment has no backend installed: ${selection.venv}`,
		);
	let home: string | undefined;
	try {
		home = PYVENV_HOME.exec(
			fs.readFileSync(join(selection.venv, "pyvenv.cfg"), "utf8"),
		)?.[1]?.trim();
	} catch (error) {
		return missing(
			`The selected environment has no readable pyvenv.cfg (${selection.venv}): ${describe(error)}`,
		);
	}
	if (home !== join(selection.runtime, "bin"))
		return missing(
			`The selected environment does not belong to its external Python runtime (${selection.venv} names ${home ?? "no runtime"})`,
		);
	let identity: string;
	try {
		identity = runtimeIdentity(selection.runtime, options.arch);
	} catch (error) {
		return missing(
			`The selected Python runtime could not be read (${selection.runtime}): ${describe(error)}`,
		);
	}
	if (identity !== selection.runtimeId) {
		let reason: string;
		try {
			reason = firstDifference(
				runtimeManifest(seedPath(options), options.arch, true),
				runtimeManifest(selection.runtime, options.arch, true),
			);
		} catch {
			reason = "the two trees could not be compared";
		}
		return missing(
			`The selected Python runtime is no longer the runtime that was published (${reason}); a fresh runtime will be published beside it`,
		);
	}
	return { kind: "ready", selection };
}

/**
 * The published selection, or null when there is not a usable one.
 *
 * Kept for the callers that only want a path, and now built on the verdict: a
 * broken selection answers null instead of throwing, which is what lets the
 * preparation path repair it (review R8).
 */
export function readManagedSelection(
	options: ManagedPythonOptions,
): ManagedSelection | null {
	const state = inspectManagedSelection(options);
	return state.kind === "ready" ? state.selection : null;
}

/**
 * Whether the published selection can be used right now.
 *
 * Deliberately cheap, and deliberately not a signature audit: the identity in the
 * pointer already pins the runtime's bytes, the generation is never mutated after
 * it is published, and `verifyMachO`'s per-Mach-O `codesign`+`otool` pair cost
 * ~100 subprocesses on a path `index.ts` awaited BEFORE creating the window -
 * measured at 2214/2262 ms for a 50-Mach-O tree (review R11). Mach-O verification
 * is a property of provisioning, where it runs against the seed and against the
 * staged copy this process is about to publish - and NOT against a reused
 * generation, which `usableRuntimeGeneration` accepts on its identity alone. That
 * is sufficient rather than a gap: a reused generation is byte-identical to a
 * staged copy that `verifyMachO` passed over, which is what the identity hash
 * asserts, and this sentence used to claim a per-generation signature pass that
 * does not happen (review round 2, N6). A tree that no longer hashes to what was
 * published is refused by the identity check below whatever its signatures say.
 */
export async function managedSelectionReady(
	options: ManagedPythonOptions,
): Promise<boolean> {
	return inspectManagedSelection(options).kind === "ready";
}

/** How long a preparation may hold the lock before another gives up on it. Also
 * the age at which an abandoned staging tree is no longer possibly live: the
 * reaper runs INSIDE the lock, so a `.preparing-*` tree older than this cannot
 * belong to a preparation anything is still running. */
const PREPARATION_LOCK_MS = 120_000;

/** The utility the preparation lock is taken with. macOS-only, and named here so
 * the refusal below can say which file is missing. */
const PREPARATION_LOCK_TOOL = "/usr/bin/shlock";

/** The error codes a failed SPAWN carries, as opposed to a lost race: `execFile`
 * cannot find the file, or the host refused to run it. */
function isSpawnFailure(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT" || code === "EACCES" || code === "EPERM";
}

/**
 * Turn a lock tool that cannot even START into a refusal, never contention.
 *
 * WHY: `locked`'s retry loop exists for ONE condition - another preparation
 * holds the lock, which `shlock` reports by running and exiting non-zero. A tool
 * that fails TO SPAWN fails identically on every attempt, so the loop spent the
 * whole `PREPARATION_LOCK_MS` (two minutes) retrying a permanent fault and then
 * reported "blocked by an existing lock record", naming a record that never
 * existed. The two are distinguishable: a spawn failure carries a `code` of
 * `ENOENT`/`EACCES`/`EPERM`, while a lost race carries the tool's own exit code.
 *
 * Measured on ubuntu-latest, which has no `/usr/bin/shlock` AND where the desktop
 * suite fakes `darwin` to drive this path: "a rejected macOS headless preparation
 * reaches the app failure terminal" waited its full 8 s bound (8008 ms on
 * ubuntu-latest) for a terminal the preparation had not reached, because the
 * first-run attempt was parked in that loop; reproducing the same stall here
 * took 9178 ms. A real macOS host acquires the lock in milliseconds.
 *
 * Exported so the classification is exercisable on a host that HAS the tool - the
 * same reason `runtimeManifest`/`inspectManagedSelection` are exported.
 */
export function refuseUnavailableLockTool(error: unknown): void {
	if (!isSpawnFailure(error)) return;
	throw new Error(
		`Managed Python preparation needs ${PREPARATION_LOCK_TOOL}, which this host cannot run.`,
	);
}

/**
 * Reclaim what a previous preparation left behind, inside this root and bounded.
 *
 * Why: every failed-and-retried setup left its `.preparing-*` staging tree (the
 * successful path renames it, a failure does not), every pip failure left an
 * `environments/<id>-<uuid>` behind, and every Python revision the seed changes
 * added a new ~47 MB runtime while the one before it stayed forever. Nothing
 * owned any of them, and there was no stated bound (review R12).
 *
 * The retention rule, deliberately narrow: the SELECTED generation and the most
 * recently modified other generation in each root survive, so a restart or a
 * rollback mid-switch still has something to fall back to; a staging tree older
 * than the lock deadline is abandoned by construction.
 *
 * `keep` is required rather than defaulted, and the type is the point: a
 * keep-less call's only survivor is the newest generation in the root, which is
 * not necessarily the selected one, so such a call can delete the generation a
 * repair was about to reuse and turn a recoverable state into a re-copy of the
 * seed (review round 2, N4). Every caller states what it protects; a caller with
 * nothing published passes an empty object deliberately.
 *
 * What a caller may protect is "what the repair can still USE", not "what is
 * published": the two differ exactly when the published tree is itself broken, and
 * protecting that is what stops this reclaiming the space the repair's own copy
 * needs (QA round 3, Q1).
 *
 * THE ONE CALLER THAT PROTECTS A PUBLISHED ENVIRONMENT IS AN UPDATE, and it is a
 * different question rather than an exception: what it protects is the generation
 * being superseded, which is both the rollback and the tree every running process
 * is reading. Reclaiming THAT as if it were a broken repair target would delete the
 * environment a serving daemon has open, which is the failure this whole layout
 * exists to prevent - so `publishGeneration` passes it as a survivor.
 *
 * Only names this module
 * writes are ever considered - `[0-9a-f]{64}-<uuid>` and `.preparing-*` - so a
 * file an operator or a future version put here is left alone, and nothing
 * outside `managedPythonRoot` is read, walked or removed. Never a machine-wide
 * sweep, never a path we did not create.
 */
type RetainedGenerations = {
	/**
	 * Runtime generations that must survive.
	 *
	 * A LIST rather than one path, because "the newest generation that is not
	 * named" is not always the right second survivor. An update names the runtime
	 * it reused AND the one the environment it superseded still names, since those
	 * can be different trees; and a half-written generation left by a failed
	 * attempt is NEWER than the rollback, so a caller that named one path would
	 * watch the reaper keep the debris and delete the tree it promised to keep.
	 */
	runtime?: readonly string[];
	/** Environment generations that must survive, on the same rule as above. */
	venv?: readonly string[];
};

/** Standalone reclamation acquires the same whole-preparation transaction. */
export async function reapSupersededGenerations(
	options: ManagedPythonOptions,
	keep: RetainedGenerations,
	now = Date.now(),
): Promise<string[]> {
	return locked(managedPythonRoot(options), async (held) =>
		reapOwnedGenerations(options, keep, now, held),
	);
}

function reapOwnedGenerations(
	options: ManagedPythonOptions,
	keep: RetainedGenerations,
	now: number,
	held: PreparationTransaction,
): string[] {
	assertPreparation(held, managedPythonRoot(options));
	const removed: string[] = [];
	const retained = overnightRetained(options);
	if (!retained) return removed;
	for (const [root, kept] of [
		[runtimesRoot(options), keep.runtime],
		[environmentsRoot(options), keep.venv],
	] as const) {
		let names: string[];
		try {
			names = fs.readdirSync(root);
		} catch {
			continue;
		}
		const survivors = new Set([...(kept ?? []), ...retained]);
		const generations: Array<{ path: string; mtimeMs: number }> = [];
		for (const name of names) {
			const path = join(root, name);
			if (name.startsWith(".preparing-")) {
				try {
					if (now - fs.statSync(path).mtimeMs < PREPARATION_LOCK_MS) continue;
					fs.rmSync(path, { recursive: true, force: true });
					removed.push(path);
				} catch {
					/* Left for the next start rather than reported as removed. */
				}
				continue;
			}
			if (!GENERATION_NAME.test(name) || survivors.has(path)) continue;
			try {
				generations.push({ path, mtimeMs: fs.statSync(path).mtimeMs });
			} catch {
				/* Not a readable generation. */
			}
		}
		generations.sort((a, b) => b.mtimeMs - a.mtimeMs);
		// One previous generation, and only one: the bound is the point.
		if (generations.length > 0) survivors.add(generations[0].path);
		for (const generation of generations.slice(1)) {
			try {
				fs.rmSync(generation.path, { recursive: true, force: true });
				removed.push(generation.path);
			} catch {
				/* Left for the next start rather than reported as removed. */
			}
		}
	}
	return removed;
}

/** Deletion is opt-out only for known generations protected by an overnight
 * promotion, not every manual install. No timeout can prove a detached worker
 * or relay unloaded a previous environment. If receipts cannot be read, retain.
 */
function overnightRetained(options: ManagedPythonOptions): Set<string> | null {
	const path = join(managedPythonRoot(options), OVERNIGHT_RETAINED);
	try {
		const value: unknown = JSON.parse(fs.readFileSync(path, "utf8"));
		if (
			!Array.isArray(value) ||
			!value.every(
				(p: unknown) =>
					typeof p === "string" &&
					GENERATION_NAME.test(basename(p)) &&
					[
						join(runtimesRoot(options), basename(p)),
						join(environmentsRoot(options), basename(p)),
					].includes(p),
			)
		)
			return null;
		return new Set(value);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? new Set()
			: null;
	}
}

// App-only updates have no backend publish transaction, but a repair in the
// successor app can still run the reaper. Use the same ownership and receipt.
export async function retainManagedOvernightPredecessors(
	options: ManagedPythonOptions,
	expectedVenv: string,
): Promise<boolean> {
	return locked(managedPythonRoot(options), async (held) => {
		if (readManagedSelection(options)?.venv !== expectedVenv) return false;
		await retainOvernightPredecessors(options, held);
		return true;
	});
}

/** Snapshot only paths that held a ready environment; failed build debris is
 * not a process reference. The independent relay is not covered by the core's
 * session/serve census, so absence from that census must not allow deletion.
 * The caller checks the existing measured disk floor before staging and again
 * before spending the stop; on insufficient space automation defers.
 */
async function retainOvernightPredecessors(
	options: ManagedPythonOptions,
	held: PreparationTransaction,
): Promise<void> {
	const root = managedPythonRoot(options);
	assertPreparation(held, root);
	const retained = overnightRetained(options);
	if (!retained)
		throw new Error("Overnight generation retention is unreadable");
	realDirectory(environmentsRoot(options));
	for (const entry of await readdir(environmentsRoot(options), {
		withFileTypes: true,
	})) {
		if (!GENERATION_NAME.test(entry.name)) continue;
		if (!entry.isDirectory())
			throw new Error("Unexpected entry in managed environments");
		const venv = join(environmentsRoot(options), entry.name);
		let ready: string;
		try {
			ready = await readFile(join(venv, READY), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const selection: ManagedSelection = JSON.parse(ready);
		if (!selectionMatchesGeneration(root, selection) || selection.venv !== venv)
			throw new Error(
				"Overnight generation retention cannot identify an older environment",
			);
		retained.add(selection.venv);
		retained.add(selection.runtime);
	}
	const temporary = join(root, `.overnight-retained-${randomUUID()}.json`);
	await writeFile(temporary, `${JSON.stringify([...retained])}\n`, {
		flag: "wx",
		mode: 0o600,
	});
	await rename(temporary, join(root, OVERNIGHT_RETAINED));
}

/** Only use OS process liveness for the small preparation lock, never for backend
 * discovery or killing. macOS shlock uses atomic links and reclaims dead owners;
 * a crashed preparation leaves an unselected generation, not a retargeted venv.
 * In-process serialization also matters: two callers have the same OS PID.
 * shlock does not attest birth identity: a reused/live unrelated PID refuses
 * until it exits or the bounded wait expires. The token below fences root and
 * inode ownership in this process, not kernel exclusion of noncooperators.
 */
interface PreparationTransaction {
	readonly root: string;
	readonly lock: string;
	readonly device: number;
	readonly inode: number;
}
const activePreparations = new WeakSet<PreparationTransaction>();

function assertPreparation(held: PreparationTransaction, root: string): void {
	if (!activePreparations.has(held) || held.root !== fs.realpathSync(root))
		throw new Error(
			"Managed Python mutation requires its owned preparation transaction",
		);
	const current = fs.lstatSync(held.lock);
	if (
		current.isSymbolicLink() ||
		current.dev !== held.device ||
		current.ino !== held.inode ||
		fs.readFileSync(held.lock, "utf8").trim() !== String(process.pid)
	)
		throw new Error(
			"Managed Python preparation ownership changed; retry after it settles",
		);
}

let preparation: Promise<unknown> = Promise.resolve();
async function locked<T>(
	root: string,
	work: (held: PreparationTransaction) => Promise<T>,
): Promise<T> {
	// The managed seed/shlock authority is macOS-only. Production startup uses
	// the existing legacy installer off Darwin; a direct API must refuse before
	// creating a root or waiting two minutes for a native command that is absent.
	if (process.platform !== "darwin")
		throw new Error(
			"Managed Python preparation requires macOS. Use this platform's existing backend installer; no changes were made.",
		);
	const previous = preparation;
	let release = () => {};
	preparation = new Promise<void>((done) => {
		release = done;
	});
	await previous;
	const path = join(root, "preparation.lock");
	let acquired = false;
	let held: PreparationTransaction | null = null;
	try {
		await mkdir(root, { recursive: true, mode: 0o700 });
		realDirectory(root);
		outsideApp(fs.realpathSync(root));
		const deadline = Date.now() + PREPARATION_LOCK_MS;
		while (!acquired) {
			if (
				fs.existsSync(path) &&
				(fs.lstatSync(path).isSymbolicLink() ||
					!LOCK_OWNER.test(fs.readFileSync(path, "utf8")))
			)
				throw new Error("Unrecognized preparation lock was preserved");
			try {
				await execute(
					PREPARATION_LOCK_TOOL,
					["-p", String(process.pid), "-f", path],
					{ timeout: 5_000 },
				);
				acquired = true;
			} catch (error) {
				// A tool that cannot start is a permanent fault on this host; retrying it
				// only spends the deadline before naming a lock record that is not there.
				refuseUnavailableLockTool(error);
				if (Date.now() >= deadline)
					throw new Error(
						"Backend preparation is blocked by an existing lock record. Wait and retry.",
					);
				await new Promise((done) => setTimeout(done, 250));
			}
		}
		const owner = fs.lstatSync(path);
		held = {
			root: fs.realpathSync(root),
			lock: path,
			device: owner.dev,
			inode: owner.ino,
		};
		activePreparations.add(held);
		assertPreparation(held, root);
		return await work(held);
	} finally {
		try {
			if (acquired && held && fs.existsSync(path)) {
				const owner = fs.lstatSync(path);
				if (
					!owner.isSymbolicLink() &&
					owner.dev === held.device &&
					owner.ino === held.inode &&
					fs.readFileSync(path, "utf8").trim() === String(process.pid)
				)
					fs.unlinkSync(path);
			}
		} finally {
			// A disappeared/unreadable lock must not strand every subsequent
			// caller behind the process-local promise, even when cleanup throws.
			if (held) activePreparations.delete(held);
			release();
		}
	}
}

const IMPORT_PROBE = `import sys, sysconfig, os, json, encodings, webbrowser, _ssl, _sqlite3
paths = [sys._base_executable, sys.base_prefix, sysconfig.get_path('stdlib'), encodings.__file__, webbrowser.__file__] + sys.path
paths += [getattr(m, '__file__', '') for m in (_ssl, _sqlite3)]
assert all('.app/' not in os.path.realpath(p).lower() for p in paths if p), paths
print(json.dumps({'base_executable': sys._base_executable, 'base_prefix': sys.base_prefix, 'paths': paths}))`;

const DEPENDENCY_PROBE = `import importlib.metadata as md, re, sys
try:
    from packaging.requirements import Requirement
    from packaging.utils import canonicalize_name
except ImportError:
    sys.exit(0)

installed = {}
for dist in md.distributions():
    name = dist.metadata.get("Name")
    ver = dist.version
    if name and ver:
        installed[canonicalize_name(name)] = (name, ver)

issues = []
for dist in md.distributions():
    dist_name = dist.metadata.get("Name")
    dist_ver = dist.version
    if not dist_name:
        continue
    for req_str in (dist.requires or []):
        try:
            req = Requirement(req_str)
        except Exception:
            continue
        if req.marker:
            if re.search(r"\\bextra\\b", str(req.marker)):
                continue
            try:
                if not req.marker.evaluate():
                    continue
            except Exception:
                continue
        key = canonicalize_name(req.name)
        if key not in installed:
            issues.append(f"{dist_name} {dist_ver} requires {req.name}{req.specifier}, which is not installed")
        elif req.specifier:
            inst_name, inst_ver = installed[key]
            try:
                if not req.specifier.contains(inst_ver, prereleases=True):
                    issues.append(f"{dist_name} {dist_ver} has requirement {req.name}{req.specifier}, but you have {inst_name} {inst_ver}")
            except Exception:
                continue

if issues:
    unique = sorted(set(issues))
    summary = "; ".join(unique[:10])
    if len(unique) > 10:
        summary += f"; ... and {len(unique) - 10} more"
    sys.stderr.write(f"Backend dependency conflict detected: {summary}\\n")
    sys.exit(1)`;

/** Bound on stderr retained from the smoke child so noisy logs never grow memory unboundedly. */
const SMOKE_STDERR_MAX_BYTES = 16 * 1024;
/**
 * Consecutive HTTP 5xx responses from `/health` that prove the server is
 * listening and crashing on every request rather than still booting — fail fast
 * instead of hanging the full 60 s deadline (e.g. broken transitive package like
 * `opentelemetry-api 1.46.0` breaking `fastapi 0.165.1`).
 */
const SMOKE_CONSECUTIVE_5XX_LIMIT = 3;

/** Smoke the actual backend before publishing readiness. Its HOME and every
 * backend state directory are synthetic, even on a real user's machine; only
 * the owned child is terminated. This is not adoption of a pre-existing server.
 */
async function smokeEnvironment(
	venv: string,
	env: NodeJS.ProcessEnv,
): Promise<string> {
	const python = join(venv, "bin", "python");
	await execute(python, ["-I", "-B", "-c", IMPORT_PROBE], {
		env,
		timeout: 30_000,
	});
	const { stdout: version } = await execute(
		python,
		[
			"-I",
			"-B",
			"-c",
			"import importlib.metadata; print(importlib.metadata.version('local-operator'))",
		],
		{ env, timeout: 30_000 },
	);
	try {
		await execute(python, ["-I", "-B", "-c", DEPENDENCY_PROBE], {
			env,
			timeout: 30_000,
		});
	} catch (error) {
		const err = error as {
			stderr?: string | Buffer;
			stdout?: string | Buffer;
			message?: string;
		};
		const stderr = err.stderr?.toString().trim() ?? "";
		const stdout = err.stdout?.toString().trim() ?? "";
		const detail = stderr || stdout || err.message || String(error);
		throw new Error(
			detail.startsWith("Backend dependency conflict detected:")
				? detail
				: `Backend dependency check failed: ${detail}`,
		);
	}
	const home = await mkdtemp(join(tmpdir(), "local-operator-backend-smoke-"));
	let child: ReturnType<typeof spawn> | null = null;
	try {
		// An allowlist, not HOME layered over ambient state overrides or API keys.
		const isolated = withPythonBytecodeCache(
			{
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				HOME: home,
				TMPDIR: home,
				LANG: "en_US.UTF-8",
				TERM: "xterm-256color",
				LOCAL_OPERATOR_HOME: join(home, ".local-operator"),
				LOCAL_OPERATOR_CONFIG_DIR: join(home, "config"),
				XDG_CONFIG_HOME: join(home, "config"),
				XDG_CACHE_HOME: join(home, "cache"),
				XDG_DATA_HOME: join(home, "data"),
			},
			home,
		);
		const socket = createServer();
		await new Promise<void>((done, reject) => {
			socket.once("error", reject);
			socket.listen(0, "127.0.0.1", done);
		});
		const address = socket.address();
		if (!address || typeof address === "string")
			throw new Error("Could not allocate backend smoke port");
		await new Promise<void>((done) => socket.close(() => done()));
		child = spawn(
			join(venv, "bin", "local-operator"),
			["serve", "--host", "127.0.0.1", "--port", String(address.port)],
			{ env: isolated, stdio: ["ignore", "ignore", "pipe"] },
		);
		let failed: Error | null = null;
		child.on("error", (error) => {
			failed = error;
		});
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		const stderrStream = child.stderr;
		stderrStream?.on("data", (chunk: Buffer | string) => {
			const buf =
				typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			if (buf.length === 0) return;
			stderrChunks.push(buf);
			stderrBytes += buf.length;
			// Trim only the excess bytes from the oldest chunk(s) so a small trailing
			// log line (e.g. a 72 B uvicorn access line) never evicts an entire prior
			// multi-KiB traceback chunk.
			while (stderrBytes > SMOKE_STDERR_MAX_BYTES && stderrChunks.length > 0) {
				const excess = stderrBytes - SMOKE_STDERR_MAX_BYTES;
				const head = stderrChunks[0];
				if (excess >= head.length) {
					stderrChunks.shift();
					stderrBytes -= head.length;
				} else {
					stderrChunks[0] = head.subarray(excess);
					stderrBytes -= excess;
				}
			}
		});
		const stderrClosed = stderrStream
			? new Promise<void>((done) => {
					stderrStream.once("end", done);
					stderrStream.once("close", done);
					stderrStream.once("error", done);
				})
			: Promise.resolve();
		const readStderrTail = (): string => {
			if (stderrChunks.length === 0) return "";
			const joined = Buffer.concat(stderrChunks);
			const bounded =
				joined.length > SMOKE_STDERR_MAX_BYTES
					? joined.subarray(joined.length - SMOKE_STDERR_MAX_BYTES)
					: joined;
			return bounded.toString("utf8").trim();
		};
		const deadline = Date.now() + 60_000;
		let consecutiveServerErrors = 0;
		let lastHealthStatus: number | null = null;
		while (Date.now() < deadline) {
			if (failed) throw failed;
			if (child.exitCode !== null) {
				await Promise.race([
					stderrClosed,
					new Promise((done) => setTimeout(done, 250)),
				]);
				const stderrTail = readStderrTail();
				throw new Error(
					stderrTail
						? `Backend smoke exited with ${child.exitCode}\n${stderrTail}`
						: `Backend smoke exited with ${child.exitCode}`,
				);
			}
			try {
				const response = await fetch(
					`http://127.0.0.1:${address.port}/health`,
					{ signal: AbortSignal.timeout(1_000) },
				);
				if (response.ok) return version.trim();
				lastHealthStatus = response.status;
				if (response.status >= 500) {
					consecutiveServerErrors += 1;
					if (consecutiveServerErrors >= SMOKE_CONSECUTIVE_5XX_LIMIT) {
						// Give stderr a short beat to flush the final request's traceback.
						await new Promise((done) => setTimeout(done, 50));
						const stderrTail = readStderrTail();
						const base = `The prepared backend did not become healthy; the previous selection was preserved (GET /health returned HTTP ${response.status} ${consecutiveServerErrors} times consecutively)`;
						throw new Error(stderrTail ? `${base}\n${stderrTail}` : base);
					}
				} else {
					consecutiveServerErrors = 0;
				}
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.startsWith(
						"The prepared backend did not become healthy",
					)
				) {
					throw error;
				}
				/* Not listening yet; the total deadline is bounded above. */
				consecutiveServerErrors = 0;
			}
			await new Promise((done) => setTimeout(done, 200));
		}
		const stderrTail = readStderrTail();
		const statusNote =
			lastHealthStatus !== null
				? ` (last GET /health status: HTTP ${lastHealthStatus})`
				: "";
		const base = `The prepared backend did not become healthy; the previous selection was preserved${statusNote}`;
		throw new Error(stderrTail ? `${base}\n${stderrTail}` : base);
	} finally {
		if (child && child.exitCode === null && child.pid) {
			child.kill("SIGTERM");
			const running = child;
			await Promise.race([
				new Promise((done) => running.once("exit", done)),
				new Promise((done) => setTimeout(done, 5_000)),
			]);
			if (running.exitCode === null) running.kill("SIGKILL");
		}
		try {
			fs.rmSync(home, { recursive: true, force: true });
		} catch {
			/* Best-effort cleanup of the synthetic smoke home directory. */
		}
	}
}

export async function prepareManagedPython(
	options: ManagedPythonOptions,
	install: (venv: string, python: string) => Promise<boolean>,
): Promise<ManagedSelection> {
	return locked(managedPythonRoot(options), async (held) => {
		/*
		 * The verdict, not an exception, and this is what makes a broken install
		 * recoverable: a published selection whose runtime or environment is gone,
		 * unreadable or no longer the published bytes answers `missing`, and the
		 * answer is a FRESH generation published beside it - never an overwrite of
		 * whatever is there. `unprepared` (nothing published yet) takes the same
		 * path. Before this, the read threw and the re-copy below was unreachable, so
		 * every retry re-threw and the only recovery was deleting the pointer by hand
		 * (review R8).
		 */
		const state = inspectManagedSelection(options);
		if (state.kind === "ready") return state.selection;
		const superseded = state.kind === "missing" ? state.detail : null;
		// `unprepared` has no pointer at all, so there is nothing published to keep.
		const published = state.kind === "missing" ? state.published : null;
		return publishGeneration(
			options,
			install,
			published,
			superseded,
			false,
			held,
		);
	});
}

/**
 * Publish ONE generation, inside the preparation lock: the body both entry
 * points run.
 *
 * One body rather than two, because the difference between them is entirely in
 * the DECISION that got here - `prepareManagedPython` publishes when nothing
 * usable is published, `updateManagedPython` when what is published is behind
 * the release the app means to run - and everything after the decision is the
 * same steps in an order that is load-bearing: reclaim, reuse an identity-
 * matching runtime, install into a NEW pathname, smoke it, write its readiness,
 * flip the pointer atomically, and only then reap. A second copy of that
 * sequence is how the two would come to disagree about when a pointer may move,
 * which is the one thing in this module that must not vary.
 *
 * The pointer is written LAST and only after the smoke passed, which is what
 * makes a failed update safe by construction rather than by recovery: a
 * generation that never became healthy is a directory beside the published one,
 * and the pointer still names the tree every running process loaded. The
 * leftover is reclaimed by the same retention rule as any other superseded
 * generation; nothing here deletes a path this call did not create.
 */
async function publishGeneration(
	options: ManagedPythonOptions,
	install: (venv: string, python: string) => Promise<boolean>,
	published: ManagedSelection | null,
	superseded: string | null,
	/**
	 * Whether `published` is a ROLLBACK an update must keep, or the unusable
	 * selection a repair may reclaim.
	 *
	 * The distinction is the difference between the two entry points, and getting it
	 * wrong in one direction deletes the generation the serving daemon has open while
	 * getting it wrong in the other keeps the broken tree a disk-full repair needs to
	 * reclaim. So it is a parameter the caller must state, not a default.
	 */
	keepPublished: boolean,
	held: PreparationTransaction,
	authorizeOvernight?: (staged: ManagedSelection) => Promise<boolean>,
): Promise<ManagedSelection> {
	const root = managedPythonRoot(options);
	assertPreparation(held, root);
	/*
	 * Reclaim BEFORE the copy, which is worth ~47 MB on the disk-full path this
	 * branch writes user copy for - and protect only what the repair can still
	 * USE. The published RUNTIME, while its bytes still hash to the seed, is the
	 * tree `prepareRuntime` reuses, so protecting it is what lets a state that
	 * only lost its environment repair with no copy at all (review N4). An
	 * identity-broken runtime is NOT protected: the repair copies the seed
	 * instead, so protecting it only competes with its own copy for space, which
	 * on a full disk made the state unrecoverable (QA round 3, Q1). The
	 * published ENVIRONMENT is not protected on a REPAIR either - a repair always
	 * creates a new one at a new path, so nothing there is reusable, and the
	 * retention rule already keeps that root's newest generation as the fallback.
	 * `unprepared` has nothing published at all.
	 *
	 * AN UPDATE IS THE OTHER CASE, and `keepPublished` is how it says so: the
	 * environment it supersedes is the rollback AND the tree a serving daemon has
	 * open, so both the environment and the runtime it names are survivors here. The
	 * disk-full argument above does not apply to it - it reuses the runtime it already
	 * has, so there is no copy to make room for.
	 */
	if (!authorizeOvernight)
		reapOwnedGenerations(
			options,
			{
				runtime:
					published &&
					(keepPublished || publishedRuntimeIsReusable(options, published))
						? [published.runtime]
						: [],
				venv: keepPublished && published ? [published.venv] : [],
			},
			Date.now(),
			held,
		);
	const { runtime, id } = await prepareRuntime(options);
	await mkdir(environmentsRoot(options), { recursive: true, mode: 0o700 });
	realDirectory(environmentsRoot(options));
	// This is the FINAL venv pathname. Never rename an installed venv: pip
	// entrypoints and activation scripts embed absolute paths into their bytes.
	const venv = join(environmentsRoot(options), `${id}-${randomUUID()}`);
	let promoted = false;
	try {
		if (!(await install(venv, pythonPath(runtime))))
			throw new Error(
				"Backend preparation did not complete. Your previous environment and data were preserved.",
			);
		const env = withPythonBytecodeCache({ ...process.env }, options.support);
		/*
		 * `verify`, reported before the probe rather than after it, because a phase
		 * marker is a transition: this one says "the environment is built and what
		 * happens next is the check", and the check is the step the user is then
		 * waiting on. Announcing it afterwards would paint a step as in progress for
		 * the exact interval nothing is happening in it.
		 */
		reportInstallPhase("verify");
		const backendVersion = await smokeEnvironment(venv, env);
		const selection: ManagedSelection = {
			format: FORMAT,
			runtimeId: id,
			runtime,
			venv,
			backendVersion,
		};
		const bytes = `${JSON.stringify(selection)}\n`;
		if (authorizeOvernight) await retainOvernightPredecessors(options, held);
		const ready = join(venv, READY);
		await writeFile(ready, bytes, { flag: "wx", mode: 0o600 });
		const temporary = join(root, `.selection-${randomUUID()}.json`);
		try {
			await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
			// All staging, including the candidate receipt and pointer file, finished
			// before the caller asks the old daemon to go. The lock fences a manual
			// publisher, and a refused/unknown stop can never move the pointer.
			if (authorizeOvernight && !(await authorizeOvernight(selection)))
				throw new OvernightPromotionDeferred();
			assertPreparation(held, root);
			await rename(temporary, join(root, POINTER));
			promoted = true;
		} catch (error) {
			if (authorizeOvernight) {
				// Readiness was written by this attempt, but this path never published.
				// Leave the candidate tree to the existing debris reclamation rule.
				await Promise.allSettled([unlink(ready), unlink(temporary)]);
			}
			throw error;
		}
		// Only now, with the new generation published, is it safe to reclaim what
		// this one replaces: the pointer names the survivor. WHAT IS NAMED HERE IS BOTH
		// GENERATIONS on an update - the one that just went live and the one it
		// superseded - because the superseded one is the rollback this path promises to
		// leave on disk, and it is not reliably "the newest other": a failed attempt's
		// half-written generation is newer than it, and a bad build has to have
		// something to fall back to.
		if (!authorizeOvernight)
			reapOwnedGenerations(
				options,
				{
					runtime:
						keepPublished && published
							? [runtime, published.runtime]
							: [runtime],
					venv: keepPublished && published ? [venv, published.venv] : [venv],
				},
				Date.now(),
				held,
			);
		if (superseded)
			console.warn(
				`Replaced an unusable managed Python selection: ${superseded}`,
			);
		return selection;
	} catch (error) {
		if (authorizeOvernight && !promoted) {
			// This unique environment was never published. Repeated core deferrals
			// must not accumulate full environments each five-minute tick.
			try {
				fs.rmSync(venv, { recursive: true, force: true });
			} catch {
				// Leave failed cleanup to the existing bounded staging reaper.
			}
		}
		throw error;
	}
}

/**
 * The backend version the published environment records, or null when none is
 * usable.
 *
 * Exported because the version the environment was PREPARED with is the only
 * number that answers "which build is published here", and the update check has
 * to be able to name it: `managedSelectionReady` answers a different question
 * ("is a usable generation published"), and reading that as "this environment is
 * up to date" is precisely the conflation this pair exists to end.
 */
export function publishedBackendVersion(
	options: ManagedPythonOptions,
): string | null {
	return readManagedSelection(options)?.backendVersion ?? null;
}

/**
 * Whether the published environment already satisfies the version the app means
 * to run.
 *
 * THE READINESS COMPARISON, in one place. `managedSelectionReady` is a
 * structural verdict - a runtime that hashes to its seed and an environment that
 * answers its readiness file - and a generation that was prepared three releases
 * ago satisfies every one of its terms. So a control that asked only that
 * question reported "nothing to do" over an environment that was three releases
 * behind the release the app itself was offering, and pressing it again produced
 * a byte-identical screen: the same verdict, the same numbers, nothing compared.
 *
 * `isNewer` is the APP's ordering rather than one written here. The app has
 * exactly one comparator for its update decisions (`UpdateService.isNewerVersion`),
 * it is deliberately permissive about the four-part releases the backend has
 * published, and a second ordering in this module would be a second answer to
 * "which of these is newer" - the shape of disagreement this change exists to
 * remove.
 *
 * A target nobody could read is not a version to move to, so it answers true:
 * nothing is compared, and no generation is published on a guess. An
 * environment whose own version could not be read answers false, because "we
 * could not read it" is not evidence that it is current.
 */
export function managedSelectionSatisfies(
	options: ManagedPythonOptions,
	target: string | null,
	isNewer: (candidate: string, subject: string) => boolean,
): boolean {
	if (!target) return true;
	const published = publishedBackendVersion(options);
	if (published === null) return false;
	return !isNewer(target, published);
}

/** What `updateManagedPython` did, in the terms its caller has to report. */
export type ManagedUpdateOutcome = {
	/** The generation the pointer names once this returns. */
	selection: ManagedSelection;
	/**
	 * Whether the pointer MOVED - i.e. whether a new generation was published.
	 *
	 * False is the honest answer for a press that found the published generation
	 * already at the target: nothing was installed, and a caller that reported
	 * "updated" here would be claiming an install it did not perform.
	 */
	replaced: boolean;
	/**
	 * The generation the new one supersedes, still on disk as the rollback.
	 *
	 * Null when nothing was replaced, and also when nothing was published before
	 * (a first preparation has no predecessor to keep).
	 */
	previous: ManagedSelection | null;
};

/**
 * Publish a NEW generation for the release the app means to run, keeping the
 * published one on disk as the rollback.
 *
 * This is the update half of this module, and the reason it exists is the shape
 * of the failure it replaces. The app's previous update path ran
 * `pip install --upgrade` inside the PUBLISHED venv, with every session runtime
 * and the daemon importing from it - an in-place rewrite of a live tree, which
 * is the incident `docs/design-install-generations.md` was written about, one
 * level down. Here the new build lands at a pathname nothing is reading, is
 * smoked there, and only a passing smoke moves the pointer.
 *
 * The caller supplies the target and the ordering, so this module never invents
 * one; `install` is handed the NEW venv and its interpreter, exactly as the
 * start-up path's callback is, which is what keeps a single installer rather
 * than one per entry point.
 */
export class OvernightPromotionDeferred extends Error {}

export async function updateManagedPython(
	options: ManagedPythonOptions,
	install: (venv: string, python: string) => Promise<boolean>,
	decision: {
		/** The release the app means to run, or null when it knows none. */
		target: string | null;
		isNewer: (candidate: string, subject: string) => boolean;
		overnight?: {
			expectedVenv: string;
			authorize: (staged: ManagedSelection) => Promise<boolean>;
		};
	},
): Promise<ManagedUpdateOutcome> {
	return locked(managedPythonRoot(options), async (held) => {
		const state = inspectManagedSelection(options);
		const published = state.kind === "ready" ? state.selection : null;
		if (
			decision.overnight &&
			published?.venv !== decision.overnight.expectedVenv
		)
			throw new OvernightPromotionDeferred();
		if (
			published &&
			managedSelectionSatisfies(options, decision.target, decision.isNewer)
		)
			return { selection: published, replaced: false, previous: null };
		const previous =
			published ?? (state.kind === "missing" ? state.published : null);
		const selection = await publishGeneration(
			options,
			install,
			previous,
			state.kind === "missing" ? state.detail : null,
			true,
			held,
			decision.overnight?.authorize,
		);
		return { selection, replaced: true, previous };
	});
}

/** A PATH entry can still be the legacy managed venv. Inspect the resolved
 * launcher/shebang rather than treating `which` as proof of independence.
 * Nothing here runs or repairs that interpreter, even if its bundle is gone.
 */
export function isLegacyManagedCommand(
	command: string,
	support: string,
): boolean {
	const legacy = [
		join(support, "local-operator-venv"),
		join(support, "local-operator-venv-dev"),
	];
	const candidates = [command];
	try {
		candidates.push(fs.realpathSync(command));
	} catch {
		/* Broken legacy links must not become globals. */
	}
	try {
		candidates.push(fs.readFileSync(command, "utf8").slice(0, 4096));
	} catch {
		/* An unreadable command is not evidence of a managed launcher. */
	}
	return candidates.some(
		(candidate) =>
			legacy.some((path) => candidate.includes(`${path}/`)) ||
			LEGACY_BUNDLE_PYTHON_PATH.test(candidate),
	);
}
