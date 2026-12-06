// Land a worktree's committed branch on the repository's target branch, in seconds and without any
// test (the user's design, 06.12.2026: the verifier tests the target after the landing and routes a
// red back to the thread that landed it; red is always fixed forward, never reverted).
//
// 1. The checkout must be clean (untracked files are fine) and not inside a rebase or merge.
// 2. Rebase onto the target (local: refs/heads/<target>; push: <remote>/<target> just fetched). A
//    conflict aborts the rebase and returns the conflicting files: the agent resolves them itself.
// 3. Advance the target atomically. Local: `update-ref <new> <old>` (compare-and-swap) under a lock
//    held for that move only, so the checkout that has the target checked out (the main checkout)
//    follows by a two-tree `read-tree -m -u old new`, which keeps its own uncommitted changes; a
//    move that would overwrite one of them is refused before the ref moves. Push: `git push`
//    (the server compares and swaps), then the local target follows when it can fast-forward.
// 4. Where the target moved meanwhile (a race lost), rebase again and retry, up to `maxAttempts`.
// 5. Append the landing to `landings.jsonl` with the thread and session that landed it.
//
// This module is the harness's, loaded from its pinned release (extensions/lib/release.ts): a
// landing never runs, or restarts for, landing code of the repository it lands.

import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { changedPaths, checkedOutAt, checkout, git, isAncestor, lines, operationInProgress, out, revParse, withLock } from "./git.ts";
import { appendLanding, type Landing, readReds } from "./ledger.ts";

export interface Identity {
	thread?: string;
	session?: string;
	sessionFile?: string;
}

export interface LandOptions {
	cwd: string;
	identity?: Identity;
	maxAttempts?: number;
	/** Tests: runs after each rebase, before the move (where another landing can win the race). */
	beforeMove?: (attempt: number) => Promise<void>;
}

export type LandResult =
	| { status: "landed"; landing: Landing; notes: string[]; openReds: number }
	| { status: "conflict"; files: string[]; base: string; target: string; output: string }
	| { status: "nothing"; reason: string }
	| { status: "refused"; reason: string };

type Move = { status: "moved"; note?: string } | { status: "raced" } | { status: "refused"; reason: string };

/**
 * Move `refs/heads/<branch>` from `from` to `to` (a descendant), the checkout that has it checked
 * out along. Under the repository's land lock, held only for this: the ref is compared and swapped,
 * the checkout's index and files follow from `from` to `to`, keeping changes of its own.
 */
export async function moveBranch(cwd: string, commonDir: string, branch: string, from: string, to: string, message: string): Promise<Move> {
	const at = await checkedOutAt(cwd, branch);
	return withLock(join(commonDir, "land.lock"), async () => {
		if ((await revParse(cwd, `refs/heads/${branch}`)) !== from) return { status: "raced" } as const;
		if (at) {
			const dry = await git(at, ["read-tree", "-m", "-u", "-n", from, to], { check: false });
			if (dry.code !== 0)
				return {
					status: "refused",
					reason: `${at} has ${branch} checked out with uncommitted changes to files this landing changes, so it cannot follow: ${(dry.stderr || dry.stdout).trim()}. Whoever owns those changes commits or moves them; then land again.`,
				} as const;
		}
		if ((await git(cwd, ["update-ref", "-m", message, `refs/heads/${branch}`, to, from], { check: false })).code !== 0) return { status: "raced" } as const;
		if (!at) return { status: "moved" } as const;
		const follow = await git(at, ["read-tree", "-m", "-u", from, to], { check: false });
		if (follow.code === 0) return { status: "moved" } as const;
		return {
			status: "moved",
			note: `${branch} moved, but its checkout ${at} did not follow (${(follow.stderr || follow.stdout).trim()}); repair it with: git -C ${at} read-tree -m -u ${from} ${to}`,
		} as const;
	});
}

async function conflicted(top: string): Promise<string[]> {
	return lines(await out(top, ["diff", "--name-only", "--diff-filter=U"]));
}

const firstLines = (text: string, count = 20) => text.trim().split("\n").slice(0, count).join("\n");

export async function land(options: LandOptions): Promise<LandResult> {
	const started = Date.now();
	const { top, gitDir, commonDir } = await checkout(options.cwd);
	const config = loadConfig(top);
	const { target, mode, remote } = config;
	const busy = operationInProgress(gitDir);
	if (busy) return { status: "refused", reason: `${top} is in the middle of ${busy}: finish or abort it first` };
	const dirty = lines((await git(top, ["status", "--porcelain=v1", "--untracked-files=no"])).stdout);
	if (dirty.length)
		return { status: "refused", reason: `${top} has uncommitted changes to tracked files; commit them (or move them aside) first:\n${dirty.slice(0, 15).join("\n")}${dirty.length > 15 ? `\n… ${dirty.length - 15} more` : ""}` };
	const branch = (await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"], { check: false })).stdout.trim() || null;
	if (mode === "local" && branch === target) return { status: "refused", reason: `${top} is on ${target} itself: commit on a branch of your own worktree and land that` };
	const targetRef = mode === "local" ? `refs/heads/${target}` : `refs/remotes/${remote}/${target}`;
	const maxAttempts = options.maxAttempts ?? 8;
	const notes: string[] = [];

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (mode === "push") {
			const fetched = await git(top, ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${target}:${targetRef}`], { check: false });
			if (fetched.code !== 0) return { status: "refused", reason: `git fetch ${remote} ${target} failed: ${firstLines(fetched.stderr || fetched.stdout)}` };
		}
		const base = await revParse(top, targetRef);
		if (!base) return { status: "refused", reason: `${targetRef} does not exist` };
		const head = (await revParse(top, "HEAD"))!;
		if (await isAncestor(top, head, base)) return { status: "nothing", reason: `HEAD ${head.slice(0, 10)} is already on ${target}` };
		if (!(await isAncestor(top, base, head))) {
			const rebase = await git(top, ["-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false", "rebase", "--no-verify", base], { check: false });
			if (rebase.code !== 0) {
				const files = operationInProgress(gitDir) ? await conflicted(top) : [];
				await git(top, ["rebase", "--abort"], { check: false });
				if (files.length) return { status: "conflict", files, base, target, output: firstLines(rebase.stdout + rebase.stderr) };
				return { status: "refused", reason: `git rebase ${base.slice(0, 10)} failed: ${firstLines(rebase.stderr || rebase.stdout)}` };
			}
		}
		const tip = (await revParse(top, "HEAD"))!;
		if (tip === base) return { status: "nothing", reason: `every commit of the branch is already on ${target} (the rebase left none)` };
		await options.beforeMove?.(attempt);
		const message = `land: ${branch ?? "detached HEAD"} from ${top}`;
		let moved: Move;
		if (mode === "local") moved = await moveBranch(top, commonDir, target, base, tip, message);
		else {
			const push = await git(top, ["push", "--porcelain", "--no-verify", remote, `${tip}:refs/heads/${target}`], { check: false });
			const said = push.stdout + push.stderr;
			if (push.code === 0) {
				moved = { status: "moved" };
				await git(top, ["update-ref", targetRef, tip], { check: false });
			} else if (/\[rejected\]|non-fast-forward|fetch first|stale info|cannot lock ref/.test(said)) moved = { status: "raced" };
			else moved = { status: "refused", reason: `git push ${remote} ${target} failed: ${firstLines(said)}` };
		}
		if (moved.status === "raced") continue;
		if (moved.status === "refused") return moved;
		if (moved.note) notes.push(moved.note);
		if (mode === "push") {
			// The local target follows where it can fast-forward (others branch from it).
			const local = await revParse(top, `refs/heads/${target}`);
			if (local && local !== tip) {
				if (await isAncestor(top, local, tip)) {
					const follow = await moveBranch(top, commonDir, target, local, tip, `${message} (following ${remote}/${target})`);
					if (follow.status === "moved" && follow.note) notes.push(follow.note);
					if (follow.status === "refused") notes.push(`local ${target} stays at ${local.slice(0, 10)}: ${follow.reason}`);
				} else notes.push(`local ${target} (${local.slice(0, 10)}) has commits ${remote}/${target} lacks, so it stays; ${remote}/${target} is at ${tip.slice(0, 10)}`);
			}
		}
		const commits = lines(await out(top, ["log", "--reverse", "--format=%H%x09%s", `${base}..${tip}`])).map((line) => {
			const [sha, ...subject] = line.split("\t");
			return { sha: sha!, subject: subject.join("\t") };
		});
		const identity = options.identity ?? {};
		const landing: Landing = {
			time: new Date().toISOString(),
			target,
			mode,
			before: base,
			after: tip,
			commits,
			paths: await changedPaths(top, base, tip),
			worktree: top,
			branch,
			thread: identity.thread ?? null,
			session: identity.session ?? null,
			sessionFile: identity.sessionFile ?? null,
			attempts: attempt,
			ms: Date.now() - started,
		};
		appendLanding(commonDir, landing);
		return { status: "landed", landing, notes, openReds: readReds(commonDir).open.length };
	}
	return { status: "refused", reason: `${target} moved during each of ${maxAttempts} attempts (other landings won every race); land again` };
}

/** The tool's answer to the agent. */
export function describeLanding(result: LandResult): string {
	switch (result.status) {
		case "landed": {
			const { landing, notes, openReds } = result;
			const n = landing.commits.length;
			return [
				`Landed ${n} commit${n === 1 ? "" : "s"} on ${landing.target} (${landing.before.slice(0, 10)}..${landing.after.slice(0, 10)}, ${landing.paths.length + (landing.pathsTruncated ?? 0)} paths) in ${(landing.ms / 1000).toFixed(1)} s${landing.attempts > 1 ? ` after ${landing.attempts - 1} lost race(s)` : ""}.`,
				...notes.map((note) => `Note: ${note}`),
				"You are done with this landing: do not wait for verification and do not run the whole suite. The verifier tests main after the landing; if your commits turn it red, a fix request arrives in this thread as a new message (fix forward, never revert).",
				...(openReds ? [`${landing.target} has ${openReds} open red(s) right now (\`test_changed\` names them); they are not yours unless a fix request says so.`] : []),
			].join("\n");
		}
		case "conflict":
			return `Not landed: rebasing onto ${result.target} (${result.base.slice(0, 10)}) conflicts in:\n${result.files.map((file) => `- ${file}`).join("\n")}\nThe rebase was aborted; your branch is unchanged. Run \`git rebase ${result.target}\`, resolve these files (keep both sides' intent), \`git rebase --continue\`, then land again.`;
		case "nothing":
			return `Nothing to land: ${result.reason}.`;
		case "refused":
			return `Not landed: ${result.reason}`;
	}
}
