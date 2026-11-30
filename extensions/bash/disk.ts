// Low free disk space is named in every bash result, and heavy builds are refused while it lasts.
//
// Agents share one disk, and each worktree's build keeps its own target dir (tens of GB for a Rust
// workspace). 2026-11-29: the 1.8 TB shared disk hit 100% twice in one afternoon (211 MiB, then
// 141 MiB free) during agents' cargo builds; builds and tests of every agent failed with "No space
// left on device" and spurious LLVM errors, and nothing told anyone before it happened.
//
// So when the volume a command works on (its working directory, every literal `cd` target) has less
// than the minimum free (default {@link DEFAULT_MIN_FREE_GB} GB, `PI_MIN_FREE_GB`; 0 turns it off),
// the result ends with a warning naming the free space and how to free some, and a heavy build
// (`cargo build`/`check`/`clippy`/`test`/…, `xcodebuild`, `cmake --build`, `swift build`/`test`) is
// refused before it runs. Free space is read with statfs, cached a few seconds per directory.

import { statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { commandsWithDirs, type RunCommand, refusalText } from "./commands.ts";

export const DEFAULT_MIN_FREE_GB = 20;
const GB = 1024 ** 3;
const CACHE_MS = 5_000;

export interface DiskOptions {
	/** Below this many free bytes the disk counts as low; 0 turns the check off. Default `PI_MIN_FREE_GB` (GB) or {@link DEFAULT_MIN_FREE_GB} GB. */
	minFreeBytes?: number;
	/** The volume of `dir` and its free bytes for unprivileged users; undefined when unknown. */
	free?: (dir: string) => Volume | undefined;
}

/** A volume (its device number) and its free bytes. */
export interface Volume {
	device: number;
	free: number;
}

/** The minimum free bytes `PI_MIN_FREE_GB` sets, else the default. */
export function minFreeBytes(env: NodeJS.ProcessEnv = process.env): number {
	const gb = Number(env.PI_MIN_FREE_GB);
	return (env.PI_MIN_FREE_GB !== undefined && env.PI_MIN_FREE_GB.trim() !== "" && Number.isFinite(gb) && gb >= 0 ? gb : DEFAULT_MIN_FREE_GB) * GB;
}

const cache = new Map<string, { at: number; volume: Volume | undefined }>();

/** The volume of `dir` (its nearest existing ancestor) and its free bytes, cached for {@link CACHE_MS}. */
export function volumeOf(dir: string): Volume | undefined {
	const hit = cache.get(dir);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.volume;
	let volume: Volume | undefined;
	for (let at = dir; ; at = dirname(at)) {
		try {
			const stats = statfsSync(at);
			volume = { device: statSync(at).dev, free: stats.bavail * stats.bsize };
			break;
		} catch {
			if (dirname(at) === at) break;
		}
	}
	cache.set(dir, { at: Date.now(), volume });
	return volume;
}

export const formatBytes = (bytes: number) => (bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MiB`);

/** A directory whose volume is low on space, and its free bytes. */
export interface LowDisk {
	dir: string;
	free: number;
}

/** For each volume of `dirs` with less than the minimum free: its first directory of `dirs` and its free bytes. */
export function lowDisks(dirs: readonly string[], { minFreeBytes: min = minFreeBytes(), free = volumeOf }: DiskOptions = {}): LowDisk[] {
	if (min <= 0) return [];
	const low = new Map<number, LowDisk>();
	for (const dir of dirs) {
		const volume = free(dir);
		if (volume !== undefined && volume.free < min && !low.has(volume.device)) low.set(volume.device, { dir, free: volume.free });
	}
	return [...low.values()];
}

const lowText = (low: readonly LowDisk[], min: number) => low.map(({ dir, free }) => `${formatBytes(free)} free on the volume of \`${dir}\` (minimum ${formatBytes(min)}, \`PI_MIN_FREE_GB\`).`).join("\n");

const HOW_TO_FREE =
	"Free space before building: list build dirs with `du -sh <repo-worktrees>/*/target 2>/dev/null | sort -h`, and remove the `target/` (or build dir) of worktrees whose work is landed or abandoned and where no process runs (`lsof +D <dir>` empty, never another agent's active one); `cargo clean` in your own finished worktrees; delete your own large files in `$PI_SCRATCH`.";

/** The warning a bash result gets when a volume the command worked on is low on space; undefined otherwise. */
export function diskWarning(dirs: readonly string[], options: DiskOptions = {}): string | undefined {
	const low = lowDisks(dirs, options);
	if (low.length === 0) return undefined;
	return [`Low disk space: ${lowText(low, options.minFreeBytes ?? minFreeBytes())}`, "Builds near 0 free fail with \"No space left on device\" for every agent on this machine; heavy builds are refused until there is room.", HOW_TO_FREE].join("\n");
}

/** Cargo's options before the subcommand that take the next word as their value. */
const CARGO_VALUED = new Set(["-C", "-Z", "--config", "--color", "--manifest-path"]);
/** Cargo subcommands that compile. */
const CARGO_BUILDS = new Set(["build", "b", "check", "c", "clippy", "test", "t", "bench", "run", "r", "doc", "d", "rustc", "rustdoc", "install", "nextest", "miri", "fix"]);
/** Arguments that make xcodebuild only print information. */
const XCODEBUILD_INFO = new Set(["-version", "-showsdks", "-list", "-showBuildSettings", "-showdestinations", "-showTestPlans", "-help", "-usage", "-license"]);

/** The subcommand of a `cargo` command (after options and a `+toolchain`). */
export function cargoSubcommand(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg.startsWith("+")) continue;
		if (arg.startsWith("-")) {
			if (CARGO_VALUED.has(arg)) i += 1;
			continue;
		}
		return arg;
	}
	return undefined;
}

/** Whether a command is a heavy build: it compiles a project and writes its outputs to disk. */
export function isHeavyBuild({ name, args }: RunCommand): boolean {
	switch (name) {
		case "cargo":
			return CARGO_BUILDS.has(cargoSubcommand(args) ?? "");
		case "cargo-clippy":
		case "cargo-nextest":
			return true;
		case "xcodebuild":
			return !args.some((arg) => XCODEBUILD_INFO.has(arg));
		case "cmake":
			return args.includes("--build");
		case "swift":
			return ["build", "test", "run"].includes(args[0] ?? "");
		default:
			return false;
	}
}

/** Why `source`, run in `cwd`, is refused for a heavy build on a volume low on space; undefined otherwise. */
export function heavyBuildRefusal(source: string, cwd: string, vars: Readonly<Record<string, string | undefined>> = {}, options: DiskOptions = {}): string | undefined {
	const builds = commandsWithDirs(source, cwd, vars).filter(({ command }) => isHeavyBuild(command));
	if (builds.length === 0) return undefined;
	const low = lowDisks(
		builds.map(({ dir }) => dir ?? cwd),
		options,
	);
	if (low.length === 0) return undefined;
	return refusalText(
		"builds while the disk is almost full",
		builds.map(({ command }) => command.text),
		lowText(low, options.minFreeBytes ?? minFreeBytes()),
		"2026-11-29: agents' builds filled the shared disk to 141 MiB free, and every agent's builds and tests failed with \"No space left on device\".",
		HOW_TO_FREE,
	);
}
