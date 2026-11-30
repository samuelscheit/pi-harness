// Refusal of removing a git lock a live git may hold (extensions/bash/lock-removal.ts).

import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FRESH_MS, heldLocks, inGitDir, lockRemovalRefusal } from "../extensions/bash/lock-removal.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();

let root: string;
let repo: string;
let worktreeGitDir: string;
let bare: string;
const touch = (path: string, ageMs: number) => {
	writeFileSync(path, "");
	const at = (Date.now() - ageMs) / 1000;
	utimesSync(path, at, at);
};
/** No process holds anything; every lock was modified `ageMs` ago. */
const nobody = { holders: () => [] };

before(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "lock-removal-")));
	repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "a"), "1");
	git(repo, "add", "a");
	git(repo, "commit", "-q", "-m", "one");
	git(repo, "worktree", "add", "-q", join(root, "wt"));
	worktreeGitDir = join(repo, ".git", "worktrees", "wt");
	bare = join(root, "b.git");
	execFileSync("git", ["init", "-q", "--bare", bare]);
	writeFileSync(join(repo, "Cargo.lock"), "");
	mkdirSync(join(repo, "dir.lock"));
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("which files are git locks", () => {
	test("files in a .git dir, a worktree's git dir and a bare repository; not the work tree's", () => {
		assert.equal(inGitDir(join(repo, ".git", "index.lock")), true);
		assert.equal(inGitDir(join(repo, ".git", "refs", "heads", "main.lock")), true);
		assert.equal(inGitDir(join(worktreeGitDir, "index.lock")), true);
		assert.equal(inGitDir(join(bare, "refs", "heads", "main.lock")), true);
		assert.equal(inGitDir(join(bare, "HEAD.lock")), true);
		assert.equal(inGitDir(join(repo, "Cargo.lock")), false);
		assert.equal(inGitDir(join(root, "wt", "x.lock")), false);
	});
});

describe("refused: a fresh or held git lock", () => {
	const lock = () => join(repo, ".git", "index.lock");
	for (const [name, command, cwd] of [
		["plain", "rm .git/index.lock", () => repo],
		["-f and --", "rm -f -- .git/index.lock", () => repo],
		["absolute", () => `rm '${lock()}'`, () => root],
		["the incident's chain", () => `L=${lock()}; lsof $L; ls $L && rm $L`, () => root],
		["after cd", "cd repo/.git && rm -f index.lock", () => root],
		["a glob", "rm -f .git/*.lock", () => repo],
		["a variable", 'rm -f "$R/.git/index.lock"', () => root],
		["~", "rm ~/.git/index.lock", () => root],
		["behind sudo", "sudo rm -f .git/index.lock", () => repo],
		["unlink", "unlink .git/index.lock", () => repo],
		["bash -c", "bash -c 'rm .git/index.lock'", () => repo],
		["in a loop", "for f in a; do rm .git/index.lock; done", () => repo],
	] as const) {
		test(name, () => {
			touch(lock(), 1_000);
			const source = typeof command === "function" ? command() : command;
			const vars = { R: repo, HOME: repo };
			const text = lockRemovalRefusal(source, cwd(), vars, nobody);
			assert.ok(text, `refused: ${source}`);
			assert.match(text, /^Not run: this command removes a git lock file that a running git may hold:\n- `/);
			assert.ok(text.includes(`- \`${lock()}\`: modified 1 s ago`), text);
			assert.ok(existsSync(lock()), "the check removes nothing");
		});
	}

	test("a held lock names each holder's pid and command line, also when old", async () => {
		const path = join(repo, ".git", "HEAD.lock");
		touch(path, 10 * FRESH_MS);
		// A real holder: lsof sees the file open in this process.
		const holder: ChildProcess = spawn("sh", ["-c", `exec 3<'${path}'; echo ready; exec sleep 30`], { stdio: ["ignore", "pipe", "ignore"] });
		try {
			await new Promise((ready) => holder.stdout!.once("data", ready));
			const text = lockRemovalRefusal("rm .git/HEAD.lock", repo);
			assert.ok(text);
			assert.match(text, new RegExp(`- \`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\`: held by pid ${holder.pid} \\(\`sleep 30\`\\)`));
		} finally {
			holder.kill();
		}
	});

	test("a worktree's index.lock and a bare repository's ref lock", () => {
		touch(join(worktreeGitDir, "index.lock"), 0);
		mkdirSync(join(bare, "refs", "heads"), { recursive: true });
		touch(join(bare, "refs", "heads", "main.lock"), 0);
		const { locks, commands } = heldLocks(`rm ${join(worktreeGitDir, "index.lock")} && cd ${bare} && rm refs/heads/main.lock`, root, {}, nobody);
		assert.deepEqual(
			locks.map((l) => l.path),
			[join(worktreeGitDir, "index.lock"), join(bare, "refs", "heads", "main.lock")],
		);
		assert.equal(commands.length, 2);
	});

	test("lsof failing counts as possibly held", () => {
		touch(join(repo, ".git", "config.lock"), 10 * FRESH_MS);
		const text = lockRemovalRefusal("rm .git/config.lock", repo, {}, { holders: () => undefined });
		assert.ok(text?.includes("`lsof` could not tell whether a process holds it"));
	});

	test("only the held one of several is named", () => {
		touch(join(repo, ".git", "a.lock"), 10 * FRESH_MS);
		touch(join(repo, ".git", "b.lock"), 0);
		const { locks } = heldLocks("rm .git/a.lock .git/b.lock", repo, {}, nobody);
		assert.deepEqual(
			locks.map((l) => l.path),
			[join(repo, ".git", "b.lock")],
		);
	});
});

describe("allowed", () => {
	before(() => touch(join(repo, ".git", "stale.lock"), FRESH_MS + 5_000));
	for (const [name, command] of [
		["a stale lock: old and held by no process", "rm .git/stale.lock"],
		["Cargo.lock", "rm Cargo.lock"],
		["a missing lock", "rm -f .git/missing.lock"],
		["a directory named *.lock", "rm -rf .git/../dir.lock"],
		["quoted text", 'echo "rm .git/index.lock"; git commit -m "rm .git/index.lock"'],
		["an unknown directory", 'cd "$(git rev-parse --git-dir)" && rm index.lock'],
		["an unknown variable", "rm $UNSET/.git/index.lock"],
		["another command", "cat .git/index.lock; ls .git/*.lock"],
	] as const) {
		test(name, () => {
			touch(join(repo, ".git", "index.lock"), 0);
			assert.equal(lockRemovalRefusal(command, repo, {}, nobody), undefined);
		});
	}

	test("a stale lock is removed for real", () => {
		const path = join(repo, ".git", "stale.lock");
		assert.ok(statSync(path).mtimeMs < Date.now() - FRESH_MS);
		assert.equal(lockRemovalRefusal("rm .git/stale.lock", repo), undefined, "real lsof finds no holder");
	});
});
