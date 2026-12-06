// The landing system's records, in the repository's common git dir so every checkout shares them:
// - `landings.jsonl`: one line per landing (land.ts), so a red found later is routed to the thread
//   and session that landed its culprit;
// - `land-red.json`: the reds open on the target (verifier.ts writes, `test_changed` reads, so an
//   agent does not chase a red that is not its own), with the last ones closed.

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./git.ts";

export interface Landing {
	time: string;
	target: string;
	mode: "local" | "push";
	/** The target before and after the landing: the landing brought `before..after`. */
	before: string;
	after: string;
	commits: { sha: string; subject: string }[];
	paths: string[];
	pathsTruncated?: number;
	worktree: string;
	branch: string | null;
	/** The T3 thread that landed (T3CODE_THREAD_ID), to send a fix request to. */
	thread: string | null;
	session: string | null;
	sessionFile: string | null;
	attempts: number;
	ms: number;
}

export interface Culprit {
	sha: string;
	subject: string;
	landing?: Pick<Landing, "time" | "thread" | "session" | "sessionFile" | "worktree" | "branch" | "after">;
}

export interface Red {
	command: string;
	kind: "affected" | "full";
	/** When the verifier first saw it, and at which target commit. */
	since: string;
	seenAt: string;
	/** The commit it fails at most recently. */
	lastSeen: string;
	/** The first commit that fails (bisected), or null where it failed before the verified range. */
	culprit: Culprit | null;
	/** The last commit known to pass. */
	lastGood: string | null;
	output: string;
	/** Where the fix request went: a thread (the landing's or a new one), once delivered. */
	dispatched?: { at: string; thread: string; via: "landing-thread" | "new-thread" };
	closed?: { at: string; sha: string };
}

export interface RedFile {
	open: Red[];
	closed: Red[];
}

const MAX_PATHS = 2_000;
const MAX_CLOSED = 30;

export const landingsPath = (commonDir: string) => join(commonDir, "landings.jsonl");
export const redPath = (commonDir: string) => join(commonDir, "land-red.json");

export function writeJsonAtomic(path: string, value: unknown): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(temporary, path);
}

export function readJson<T>(path: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/** One line, one write: appends of parallel landings do not interleave. */
export function appendLanding(commonDir: string, landing: Landing): void {
	const record = landing.paths.length > MAX_PATHS ? { ...landing, paths: landing.paths.slice(0, MAX_PATHS), pathsTruncated: landing.paths.length - MAX_PATHS } : landing;
	appendFileSync(landingsPath(commonDir), `${JSON.stringify(record)}\n`);
}

export function readLandings(commonDir: string): Landing[] {
	let text: string;
	try {
		text = readFileSync(landingsPath(commonDir), "utf8");
	} catch {
		return [];
	}
	const landings: Landing[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			landings.push(JSON.parse(line) as Landing);
		} catch {
			// A torn line (a crash mid-write) is skipped, not fatal.
		}
	}
	return landings;
}

/** The newest landing that brought the commit `sha`. */
export function landingOf(commonDir: string, sha: string): Landing | undefined {
	return readLandings(commonDir)
		.reverse()
		.find((landing) => landing.commits.some((commit) => commit.sha === sha));
}

export const readReds = (commonDir: string): RedFile => {
	const file = readJson<Partial<RedFile>>(redPath(commonDir), {});
	return { open: file.open ?? [], closed: file.closed ?? [] };
};

function writeReds(commonDir: string, file: RedFile): void {
	writeJsonAtomic(redPath(commonDir), { open: file.open, closed: file.closed.slice(-MAX_CLOSED) });
}

/** Change the reds under their lock (the verifier and a close by hand both write them); `fn`'s value is returned. */
export function updateReds<T>(commonDir: string, fn: (file: RedFile) => T): Promise<T> {
	return withLock(join(commonDir, "land-red.lock"), async () => {
		const file = readReds(commonDir);
		const value = fn(file);
		writeReds(commonDir, file);
		return value;
	});
}
