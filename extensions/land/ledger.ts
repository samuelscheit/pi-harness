// The landing system's records, in the repository's common git dir so every checkout shares them:
// - `landings.jsonl`: one line per landing attempt, written before the target moves (an intent: a
//   land killed after the move, or a push the server took while the client saw an error, is still
//   recorded), then a line with its outcome. A red's culprit is mapped to the landing whose commits
//   contain it, so its fix request names the thread, session and branch that landed it;
// - `land-red.json`: the reds open on the target (verifier.ts writes, `test_changed` reads, so an
//   agent does not chase a red that is not its own), with the last ones closed. A red carries the
//   state of its fix request, written with it in one atomic write: the verifier dying between
//   opening a red and queueing its request cannot lose the request (review 06.12.2026, P2).

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./git.ts";

export interface Landing {
	id: string;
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
	/** The T3 thread that landed (T3CODE_THREAD_ID), named in a fix request it caused. */
	thread: string | null;
	session: string | null;
	sessionFile: string | null;
	attempt: number;
	/** Absent while the move runs; the move's result once known. */
	outcome?: "landed" | "raced" | "refused";
	ms?: number;
}

export interface Culprit {
	sha: string;
	subject: string;
	landing?: Pick<Landing, "time" | "thread" | "session" | "sessionFile" | "worktree" | "branch" | "after">;
	/** No landing brought it: how it reached the target (the target's reflog entry, or "pushed elsewhere"). */
	unlanded?: string;
}

export interface Dispatch {
	state: "pending" | "sent";
	attempts: number;
	/** Not before this time (ms): failed deliveries back off. */
	nextAt: number;
	/** The fix thread it went to (verifier.ts: one for all open reds). */
	thread?: string;
	at?: string;
}

export interface Red {
	id: string;
	/** The unit it is a red of (affected.ts): the command, or the command's template and item. */
	key: string;
	/** The command that reproduces it. */
	command: string;
	/** Its rule's command template (captures filled): the reds of one template know each other's lines. */
	template: string;
	/** The unit's file or folder: at a commit without it, the unit passes. */
	path?: string;
	kind: "affected" | "full";
	/** The failure lines that are this red's (signature.ts): a new line is a new breakage, a red whose lines are gone is closed. */
	signature: string[];
	since: string;
	seenAt: string;
	/** The commit it fails at most recently. */
	lastSeen: string;
	/** The first commit that fails (bisected), or null where it failed before the range or the bisection did not reproduce. */
	culprit: Culprit | null;
	/** The last commit known to pass. */
	lastGood: string | null;
	output: string;
	note?: string;
	dispatch: Dispatch;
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

export function appendOutcome(commonDir: string, id: string, outcome: NonNullable<Landing["outcome"]>, ms: number): void {
	appendFileSync(landingsPath(commonDir), `${JSON.stringify({ id, outcome, ms })}\n`);
}

/** The landing records, each with its outcome once one was written. */
export function readLandings(commonDir: string): Landing[] {
	let text: string;
	try {
		text = readFileSync(landingsPath(commonDir), "utf8");
	} catch {
		return [];
	}
	const byId = new Map<string, Landing>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let record: Partial<Landing>;
		try {
			record = JSON.parse(line);
		} catch {
			continue; // A torn line (a crash mid-write) is skipped, not fatal.
		}
		const known = record.id === undefined ? undefined : byId.get(record.id);
		if (known && record.commits === undefined) Object.assign(known, { outcome: record.outcome, ms: record.ms });
		else if (record.commits) byId.set(record.id ?? `line-${byId.size}`, record as Landing);
	}
	return [...byId.values()];
}

/**
 * The landing that brought commit `sha`: the newest record whose commits contain it. Its outcome
 * does not matter: the commit being on the target proves the move happened (a push the client saw fail).
 */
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

/** The one fix thread: where the open reds' requests went (the newest, should they differ). None while no red is open. */
export const fixThread = (open: readonly Red[]): string | undefined =>
	open
		.filter((red) => red.dispatch.state === "sent" && red.dispatch.thread)
		.sort((a, b) => (a.dispatch.at ?? "").localeCompare(b.dispatch.at ?? ""))
		.at(-1)?.dispatch.thread;

/** Change the reds under their lock (the verifier and a close by hand both write them); `fn`'s value is returned. */
export function updateReds<T>(commonDir: string, fn: (file: RedFile) => T): Promise<T> {
	return withLock(join(commonDir, "land-red.lock"), async () => {
		const file = readReds(commonDir);
		const value = fn(file);
		writeReds(commonDir, file);
		return value;
	});
}

/** Whether a failure of a command of `templates` with these signature lines is entirely open reds of the target (someone else's). */
export function knownRed(file: RedFile, templates: readonly string[], lines: readonly string[]): boolean {
	const own = file.open.filter((red) => templates.includes(red.template));
	if (!own.length) return false;
	const known = new Set(own.flatMap((red) => red.signature));
	// A red of a command that fails without saying why has no signature: it covers whatever it prints.
	return own.some((red) => !red.signature.length) || lines.every((line) => known.has(line));
}
