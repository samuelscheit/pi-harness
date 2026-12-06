// Real git repositories for the landing system's tests (test/land*.test.ts): a main checkout on
// `main` with `.pi/land.json`, linked worktrees on branches, and for push mode a bare remote.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Every git the code under test starts inherits these: no user configuration, a fixed identity.
const scratch = mkdtempSync(join(tmpdir(), "land-test-home-"));
writeFileSync(join(scratch, "gitconfig"), "");
Object.assign(process.env, {
	GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
});

export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function write(cwd: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
}

/** Write `files` and commit them; the new commit. */
export function commit(cwd: string, files: Record<string, string>, message = `change ${Object.keys(files).join(" ")}`): string {
	write(cwd, files);
	git(cwd, "add", "-A", "--", ...Object.keys(files));
	git(cwd, "commit", "-q", "-m", message);
	return git(cwd, "rev-parse", "HEAD");
}

export interface Fixture {
	root: string;
	/** The main checkout, on main. */
	main: string;
	/** The bare remote (push mode). */
	remote?: string;
	/** A new linked worktree on a new branch from main (push mode: from origin/main). */
	worktree(name: string): string;
	cleanup(): void;
}

export function landRepo(config: Record<string, unknown>, options: { push?: boolean; files?: Record<string, string> } = {}): Fixture {
	const root = mkdtempSync(join(tmpdir(), "land-test-"));
	const main = join(root, "main");
	mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	commit(main, { ".pi/land.json": JSON.stringify(config, null, 2), "README.md": "readme\n", ...options.files }, "initial");
	let remote: string | undefined;
	if (options.push) {
		remote = join(root, "remote.git");
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
		git(main, "remote", "add", "origin", remote);
		git(main, "push", "-q", "origin", "main");
		git(main, "fetch", "-q", "origin");
	}
	return {
		root,
		main,
		remote,
		worktree(name) {
			const path = join(root, "wt", name);
			git(main, "worktree", "add", "-q", "-b", name, path, options.push ? "origin/main" : "main");
			return path;
		},
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

/** Another clone of a push-mode fixture's remote, to push to it as someone else. */
export function clone(fixture: Fixture, name: string): string {
	const path = join(fixture.root, name);
	execFileSync("git", ["clone", "-q", fixture.remote!, path]);
	return path;
}

/** How many fix requests (the fix thread's start and the sends to it) name `thread` as the one whose landing caused a red. */
export const askedAbout = (requests: readonly { message: string }[], thread: string) => requests.filter((request) => request.message.includes(`by thread ${thread})`)).length;
