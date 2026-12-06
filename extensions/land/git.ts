// Git for the landing system: an async runner that never throws on a non-zero exit unless asked,
// the facts of a checkout, and the one short lock around moving a branch (land.ts, `moveBranch`).

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, linkSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface Run {
	code: number;
	stdout: string;
	stderr: string;
}

/** Run git in `cwd`; with `check` (default) a non-zero exit throws with git's message. */
export function git(cwd: string, args: readonly string[], options: { check?: boolean; input?: string; env?: Record<string, string> } = {}): Promise<Run> {
	const { check = true, input, env } = options;
	return new Promise((resolve, reject) => {
		const child = spawn("git", ["-C", cwd, ...args], { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env } });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", reject);
		child.on("close", (code) => {
			const run = { code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
			if (check && run.code !== 0) reject(new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${(run.stderr || run.stdout).trim()}`));
			else resolve(run);
		});
		if (child.stdin) {
			// git may exit before it reads its input: the write's EPIPE is not an error of the command.
			child.stdin.on("error", () => {});
			child.stdin.end(input);
		}
	});
}

export const out = async (cwd: string, args: readonly string[]) => (await git(cwd, args)).stdout.trim();
export const lines = (text: string) => text.split("\n").filter(Boolean);

/** The commit a revision names, or undefined when it names none. */
export async function revParse(cwd: string, rev: string): Promise<string | undefined> {
	const run = await git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { check: false });
	return run.code === 0 ? run.stdout.trim() : undefined;
}

export const isAncestor = async (cwd: string, ancestor: string, descendant: string) => (await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], { check: false })).code === 0;

export const changedPaths = async (cwd: string, from: string, to: string) => lines(await out(cwd, ["diff", "--name-only", "--no-renames", from, to]));

export interface Checkout {
	/** The top level of the checkout. */
	top: string;
	/** Its own git dir (`.git/worktrees/<name>` for a linked worktree). */
	gitDir: string;
	/** The repository's common git dir, where the landing keeps its records. */
	commonDir: string;
	/** The checkout of the repository that is not a linked worktree. */
	mainCheckout: string;
}

export async function checkout(cwd: string): Promise<Checkout> {
	const [top, gitDir, commonDir] = lines(await out(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]));
	const first = lines(await out(cwd, ["worktree", "list", "--porcelain"]))[0]!;
	return { top: top!, gitDir: gitDir!, commonDir: commonDir!, mainCheckout: first.replace(/^worktree /, "") };
}

/** The checkout that has `refs/heads/<branch>` checked out, if one has. */
export interface CheckedOut {
	path: string;
	/** Its own git dir (the common dir for the main checkout). */
	gitDir: string;
	/** It is in the middle of rebasing the branch (git lists it as detached then). */
	rebasing: boolean;
}

/** The checkout that has `refs/heads/<branch>` checked out, or is rebasing it, if one has. */
export async function checkedOutAt(cwd: string, commonDir: string, branch: string): Promise<CheckedOut | undefined> {
	const ref = `refs/heads/${branch}`;
	const read = (file: string) => {
		try {
			return readFileSync(file, "utf8").trim();
		} catch {
			return undefined;
		}
	};
	const pathOf = (gitDir: string) => (gitDir === commonDir ? dirname(commonDir) : dirname(read(join(gitDir, "gitdir")) ?? gitDir));
	const gitDirs = [commonDir, ...(() => {
		try {
			return readdirSync(join(commonDir, "worktrees")).map((name) => join(commonDir, "worktrees", name));
		} catch {
			return [];
		}
	})()];
	for (const gitDir of gitDirs)
		if (read(join(gitDir, "rebase-merge", "head-name")) === ref || read(join(gitDir, "rebase-apply", "head-name")) === ref) return { path: pathOf(gitDir), gitDir, rebasing: true };
	let path: string | undefined;
	for (const line of lines(await out(cwd, ["worktree", "list", "--porcelain"]))) {
		if (line.startsWith("worktree ")) path = line.slice(9);
		else if (line === `branch ${ref}`) {
			const gitDir = (await out(path!, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
			return { path: path!, gitDir, rebasing: false };
		}
	}
	return undefined;
}

/** What a checkout is in the middle of (a rebase, a merge, …), if anything. */
export function operationInProgress(gitDir: string): string | undefined {
	const exists = (name: string) => {
		try {
			statSync(`${gitDir}/${name}`);
			return true;
		} catch {
			return false;
		}
	};
	if (exists("rebase-merge") || exists("rebase-apply")) return "a rebase";
	if (exists("MERGE_HEAD")) return "a merge";
	if (exists("CHERRY_PICK_HEAD")) return "a cherry-pick";
	if (exists("REVERT_HEAD")) return "a revert";
	return undefined;
}

/** When process `pid` started (`ps`), to tell it from a later process that got the same pid. */
export function processStart(pid: number): string | undefined {
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

let ownStart: string | undefined;
/** The holder line of this process: pid, start time, and a token of this hold. */
export const holderLine = (token: string) => `${process.pid}\t${(ownStart ??= processStart(process.pid) ?? "")}\t${token}\n`;

/** Whether the process a holder line names still runs (the same process: its start time matches). */
export function holderAlive(line: string): boolean {
	const [pid, start] = line.split("\t");
	const n = Number.parseInt(pid ?? "", 10);
	if (!Number.isFinite(n)) return false;
	try {
		process.kill(n, 0); // cheap: most dead holders end here, without spawning `ps`
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	const now = processStart(n);
	return now !== undefined && (!start || now === start);
}

/** Create `path` exclusively with this process's holder line; false when it exists. */
export function tryHold(path: string, token: string): boolean {
	try {
		const fd = openSync(path, "wx");
		writeSync(fd, holderLine(token));
		closeSync(fd);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

/** Remove `path` only while it is still this hold's (a waiter may have taken over a stale lock). */
export function release(path: string, token: string): void {
	try {
		if (readFileSync(path, "utf8").split("\t")[2]?.trim() === token) unlinkSync(path);
	} catch {}
}

/**
 * Run `fn` holding the lock file `path` (created exclusively: pid, start time, token). A lock whose
 * process is gone (or is another process with a reused pid), or older than `staleMs`, is taken over;
 * waits at most `waitMs` for a live one.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, { staleMs = 10 * 60_000, waitMs = 120_000 } = {}): Promise<T> {
	const deadline = Date.now() + waitMs;
	const token = randomUUID();
	for (;;) {
		if (tryHold(path, token)) break;
		{
			let holder: string;
			let stale = false;
			try {
				holder = readFileSync(path, "utf8");
				stale = !holderAlive(holder) || Date.now() - statSync(path).mtimeMs > staleMs;
			} catch {
				continue; // Released between the open and the read.
			}
			if (stale) {
				// Moved aside, not deleted: a waiter that saw the same stale lock may have taken it over
				// meanwhile, and its fresh lock is put back.
				const aside = `${path}.stale-${process.pid}-${Date.now()}`;
				try {
					renameSync(path, aside);
					if (readFileSync(aside, "utf8") !== holder) linkSync(aside, path);
					unlinkSync(aside);
				} catch {}
				continue;
			}
			if (Date.now() > deadline) throw new Error(`the lock ${path} is held by another process for more than ${Math.round(waitMs / 1000)} s`);
			await sleep(25);
		}
	}
	try {
		return await fn();
	} finally {
		release(path, token);
	}
}

/**
 * Hold `path` for this process's lifetime (the verifier's pid file); throws while another live
 * process holds it. A holder that is gone, or whose pid now names a later process, is replaced.
 */
export function holdForLife(path: string): void {
	const token = randomUUID();
	for (let tries = 0; !tryHold(path, token); tries++) {
		let holder = "";
		try {
			holder = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		if (holderAlive(holder)) throw new Error(`a verifier already runs for this repository (${holder.split("\t")[0]}, ${path})`);
		if (tries > 5) throw new Error(`cannot take ${path} over`);
		const aside = `${path}.stale-${process.pid}`;
		try {
			renameSync(path, aside);
			if (readFileSync(aside, "utf8") !== holder) linkSync(aside, path);
			unlinkSync(aside);
		} catch {}
	}
	process.on("exit", () => release(path, token));
}

/**
 * Hold a lock file of git's (`index.lock`) the way git does: created exclusively, never taken over
 * from git (git removes its own). It holds `holder` (a holder line: git never reads another
 * process's lock, and a landing killed while holding it is recognised by its line, land.ts
 * `recoverMoves`). Waits up to `waitMs` while another git holds it; undefined when it stays held.
 */
export async function holdGitLock(path: string, holder: string, waitMs = 10_000): Promise<(() => void) | undefined> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const fd = openSync(path, "wx");
			writeSync(fd, holder);
			closeSync(fd);
			return () => removeIfHeld(path, holder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (Date.now() > deadline) return undefined;
			await sleep(20);
		}
	}
}

/** Remove `path` while it still holds `holder`. */
export function removeIfHeld(path: string, holder: string): void {
	try {
		if (readFileSync(path, "utf8") === holder) unlinkSync(path);
	} catch {}
}
