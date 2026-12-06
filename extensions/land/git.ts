// Git for the landing system: an async runner that never throws on a non-zero exit unless asked,
// the facts of a checkout, and the one short lock around moving a branch (land.ts, `moveBranch`).

import { spawn } from "node:child_process";
import { closeSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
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
export async function checkedOutAt(cwd: string, branch: string): Promise<string | undefined> {
	let path: string | undefined;
	for (const line of lines(await out(cwd, ["worktree", "list", "--porcelain"]))) {
		if (line.startsWith("worktree ")) path = line.slice(9);
		else if (line === `branch refs/heads/${branch}`) return path;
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

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/**
 * Run `fn` holding the lock file `path` (created exclusively, holding the pid). A lock whose process
 * is gone, or older than `staleMs`, is taken over; waits at most `waitMs` for a live one.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, { staleMs = 10 * 60_000, waitMs = 120_000 } = {}): Promise<T> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			const fd = openSync(path, "wx");
			writeSync(fd, `${process.pid}\n`);
			closeSync(fd);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let holder: string;
			let stale = false;
			try {
				holder = readFileSync(path, "utf8");
				const pid = Number.parseInt(holder, 10);
				stale = (Number.isFinite(pid) && !alive(pid)) || Date.now() - statSync(path).mtimeMs > staleMs;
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
		try {
			unlinkSync(path);
		} catch {}
	}
}
