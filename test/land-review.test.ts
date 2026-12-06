// The defects of the review of the landing system (06.12.2026, reviewed code 81fe1b6ef5), each
// demonstrated by a test that failed there. Real git repositories (test/fixtures/land-repo.ts), real
// commands, a fake T3.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Dispatcher } from "../extensions/land/dispatch.ts";
import { land } from "../extensions/land/land.ts";
import { readReds } from "../extensions/land/ledger.ts";
import { testChanged } from "../extensions/land/test-changed.ts";
import { type VerifierDeps, Verifier } from "../extensions/land/verifier.ts";
import { runShell } from "../extensions/lib/process.ts";
import { askedAbout, clone, commit, type Fixture, git, landRepo, write } from "./fixtures/land-repo.ts";

let fixture: Fixture | undefined;
const cleanups: (() => void)[] = [];
afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	for (const fn of cleanups.splice(0)) fn();
});

/**
 * Put a `git` first on PATH that runs the real one and then, after a command matching `when`, runs
 * `then` (a shell snippet): another process acting in the main checkout at exactly that moment.
 */
function interposeGit(when: string, then: string): void {
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const dir = mkdtempSync(join(tmpdir(), "land-review-git-"));
	writeFileSync(join(dir, "git"), `#!/bin/sh\n"${real}" "$@"\ncode=$?\ncase "$*" in *"${when}"*) ${then} ;; esac\nexit $code\n`);
	chmodSync(join(dir, "git"), 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	cleanups.push(() => {
		process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
}

describe("land, local mode: the main checkout following", () => {
	test("P0: another git cannot take the main checkout's index.lock while main moves, so the checkout never lags", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "old\n" } }));
		const lock = join(f.main, ".git", "index.lock");
		const took = join(f.root, "took");
		// Any `git status`/`git add` of an agent or of T3's poller in the main checkout takes index.lock
		// for a moment, exclusively; here one tries right after the compare-and-swap.
		interposeGit("update-ref -m land:", `( set -C; : > '${lock}' ) 2>/dev/null && { : > '${took}'; rm -f '${lock}'; }`);
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "new\n" });
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed");
		assert.equal(existsSync(took), false, "the other git got the index lock in the middle of the move");
		assert.equal(git(f.main, "rev-parse", "main"), git(wt, "rev-parse", "HEAD"));
		assert.equal(git(f.main, "status", "--porcelain"), "");
		assert.equal(readFileSync(join(f.main, "a.txt"), "utf8"), "new\n");
		assert.equal(existsSync(lock), false, "the lock is released");
	});

	test("P0: an index.lock another git holds when the move starts is waited for; one that stays refuses, main unmoved", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "old\n" } }));
		const lock = join(f.main, ".git", "index.lock");
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "new\n" });
		writeFileSync(lock, "");
		const release = setTimeout(() => unlinkSync(lock), 1_000);
		assert.equal((await land({ cwd: wt })).status, "landed");
		clearTimeout(release);
		assert.equal(git(f.main, "status", "--porcelain"), "");

		const wt2 = f.worktree("second");
		commit(wt2, { "a.txt": "newer\n" });
		const before = git(f.main, "rev-parse", "main");
		writeFileSync(lock, "");
		const result = await land({ cwd: wt2 });
		unlinkSync(lock);
		assert.equal(result.status, "refused");
		assert.match(JSON.stringify(result), /holds the index/);
		assert.equal(git(f.main, "rev-parse", "main"), before);
		assert.equal(readFileSync(join(f.main, "a.txt"), "utf8"), "new\n");
	});

	test("P3: a main checkout in the middle of rebasing main refuses the landing instead of being left behind", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "a\n" } }));
		commit(f.main, { "a.txt": "local\n" }, "local commit in the main checkout");
		const other = f.worktree("other");
		git(other, "reset", "-q", "--hard", "HEAD~1");
		commit(other, { "a.txt": "theirs\n" });
		git(f.main, "branch", "-q", "side", git(other, "rev-parse", "HEAD"));
		assert.throws(() => git(f.main, "rebase", "side"));
		const wt = f.worktree("feature");
		commit(wt, { "b.txt": "b\n" });
		const result = await land({ cwd: wt });
		git(f.main, "rebase", "--abort");
		assert.equal(result.status, "refused");
		assert.match(JSON.stringify(result), /in the middle of rebasing main/);
	});

	test("P3: ignored files where a landing adds tracked ones are moved aside, not overwritten", async () => {
		const f = (fixture = landRepo({}, { files: { ".gitignore": ".env\n" } }));
		writeFileSync(join(f.main, ".env"), "SECRET=1\n");
		const wt = f.worktree("feature");
		writeFileSync(join(wt, ".env"), "TEMPLATE=\n");
		git(wt, "add", "-f", ".env");
		git(wt, "commit", "-qm", "track .env");
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed");
		assert.match(JSON.stringify(result), /moved aside: \.env → \.env\.land-backup-/);
		const backup = readdirSync(f.main).find((name) => name.startsWith(".env.land-backup-"))!;
		assert.equal(readFileSync(join(f.main, backup), "utf8"), "SECRET=1\n");
		assert.equal(readFileSync(join(f.main, ".env"), "utf8"), "TEMPLATE=\n");
	});

	test("P3: the configuration is the target's, not the landing branch's own", async () => {
		const f = (fixture = landRepo({}));
		const wt = f.worktree("feature");
		commit(wt, { ".pi/land.json": JSON.stringify({ target: "elsewhere" }), "a.txt": "a\n" });
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed", JSON.stringify(result));
		assert.equal(git(f.main, "show", "main:a.txt"), "a");
	});

	test("P0: an edit in the main checkout between the dry run and the follow leaves it half-moved", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "old\n" } }));
		interposeGit("update-ref -m land:", `printf 'mine\\n' > '${join(f.main, "a.txt")}'`);
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "new\n" });
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed");
		// Index at the old main, HEAD at the new one: the landing shows as a staged revert.
		assert.equal(git(f.main, "diff", "--cached", "--name-only"), "", "the index stayed at the old main under the moved HEAD");
	});
});

describe("land: rebasing the agent's branch", () => {
	test("P2: a merge commit's own changes (an evil merge, a conflict resolution) are dropped by the linearizing rebase", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "a\n" } }));
		const wt = f.worktree("feature");
		commit(wt, { "mine.txt": "1\n" });
		// main moves; the agent merges it and adds a change in the merge commit.
		const other = f.worktree("other");
		commit(other, { "theirs.txt": "1\n" });
		assert.equal((await land({ cwd: other })).status, "landed");
		git(wt, "merge", "--no-ff", "--no-commit", "main");
		writeFileSync(join(wt, "fixup.txt"), "made in the merge\n");
		git(wt, "add", "fixup.txt");
		git(wt, "commit", "-qm", "merge main, adapt");
		// main moves again, so land rebases.
		const third = f.worktree("third");
		commit(third, { "later.txt": "1\n" });
		assert.equal((await land({ cwd: third })).status, "landed");
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed");
		assert.match(git(f.main, "ls-tree", "--name-only", "main"), /fixup\.txt/, "the merge commit's change was silently lost");
	});
});

describe("land, push mode", () => {
	test("P2: a concurrent fetch holding refs/remotes/<remote>/<target>.lock refuses the landing instead of retrying", async () => {
		const f = (fixture = landRepo({ mode: "push" }, { push: true }));
		const someone = clone(f, "someone");
		commit(someone, { "theirs.txt": "1\n" });
		git(someone, "push", "-q", "origin", "main");
		// The verifier (every pollSeconds) or another agent's land fetches the same ref right now.
		const wt = f.worktree("feature");
		commit(wt, { "mine.txt": "1\n" });
		const lock = join(f.main, ".git", "refs", "remotes", "origin", "main.lock");
		writeFileSync(lock, "");
		const release = setTimeout(() => unlinkSync(lock), 1_500);
		const result = await land({ cwd: wt });
		clearTimeout(release);
		try {
			unlinkSync(lock);
		} catch {}
		assert.equal(result.status, "landed", JSON.stringify(result));
	});
});

// ---------------------------------------------------------------------------------------------
// The verifier

interface Harness {
	f: Fixture;
	sends: { thread: string; message: string }[];
	starts: { message: string }[];
	verifier(): Promise<Verifier>;
	landAs(thread: string, change: (wt: string) => void): Promise<string>;
}

const scripts = {
	// Fails naming every m/*.flag that says bad: one command, several independent failures.
	"multi.sh": 'fail=0; for f in m/*.flag; do grep -q bad "$f" && { echo "$f is bad"; fail=1; }; done; exit $fail\n',
	// A linter given files (like `lexde-kernel lint {files}`): a missing file is an error (exit 2).
	"lint.sh": 'for f; do test -f "$f" || { echo "no such file or directory: $f"; exit 2; }; grep -q bad "$f" && { echo "$f is bad"; exit 1; }; done; exit 0\n',
	// A test runner given folders (like `lexde-kernel test {dirs}`).
	"dirs.sh": 'for d; do grep -rq bad "$d" && { echo "$d has a bad file"; exit 1; }; done; exit 0\n',
};

function harness(rules: unknown[], files: Record<string, string> = {}): Harness {
	const sends: Harness["sends"] = [];
	const starts: Harness["starts"] = [];
	const config = { rules, verifier: {} as Record<string, unknown> };
	const f = (fixture = landRepo(config, { files: { ...scripts, ...files } }));
	config.verifier.worktree = join(f.root, "verifier");
	commit(f.main, { ".pi/land.json": JSON.stringify(config) }, "verifier worktree");
	const dispatch: Dispatcher = {
		send: async (thread, message) => (sends.push({ thread, message }), "sent"),
		start: async (_project, message) => (starts.push({ message }), `new-${starts.length}`),
		notify: async () => {},
	};
	const deps: VerifierDeps = {
		run: (command, cwd, { timeoutMs }) => runShell(command, { cwd, timeoutMs }),
		dispatch,
		now: () => new Date(2026, 11, 6, 14, 0).getTime(),
		load: () => 1,
		log: () => {},
	};
	let n = 0;
	return {
		f,
		sends,
		starts,
		async verifier() {
			const v = new Verifier(f.main, deps);
			await v.init();
			return v;
		},
		async landAs(thread, change) {
			const wt = f.worktree(`w${n++}`);
			change(wt);
			git(wt, "add", "-A");
			git(wt, "commit", "-qm", `${thread}'s change`);
			const result = await land({ cwd: wt, identity: { thread } });
			assert.equal(result.status, "landed", JSON.stringify(result));
			return git(f.main, "rev-parse", "main");
		},
	};
}

const put = (files: Record<string, string>) => (wt: string) => write(wt, files);
/** The fix requests naming `thread`'s landing as a red's cause (the fix thread's start and the sends to it). */
const asked = (h: Harness, thread: string) => askedAbout([...h.starts, ...h.sends], thread);

describe("verifier: attribution", () => {
	test("P1: a second breakage of a command that is already red is never attributed (the open red masks it)", async () => {
		const h = harness([{ match: ["m/**"], run: "sh multi.sh" }], { "m/1.flag": "ok", "m/2.flag": "ok" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "m/1.flag": "bad" }));
		await v.tick();
		assert.equal(asked(h, "T1"), 1, "T1's red is asked to be fixed");

		// T2 breaks the same command another way. Its own test_changed calls that "known red, not yours".
		const wt2 = h.f.worktree("t2-check");
		commit(wt2, { "m/2.flag": "bad" });
		const own = await testChanged({ cwd: wt2 });
		const t2Says = own.results.map((r) => `${r.command}: ${r.ok ? "pass" : r.knownRed ? "known red (not yours)" : "FAIL"}`).join("; ");

		await h.landAs("T2", put({ "m/2.flag": "bad" }));
		await v.tick();
		// T1 fixes its part: the command still fails, now only because of T2.
		await h.landAs("T1", put({ "m/1.flag": "ok" }));
		await v.tick();
		assert.equal(readReds(join(h.f.main, ".git")).open.length, 1, "main is still red");
		assert.ok(
			asked(h, "T2") > 0,
			`nobody tells T2 it broke main; T2's own test_changed said: ${t2Says}; the red stays attributed to T1, who already fixed its part`,
		);
	});

	test("P1: commands with {dirs}/{files} make a new red per file set: every later landing in a red folder spawns a new fix thread", async () => {
		const h = harness([{ match: ["d/**"], run: "sh dirs.sh {dirs}" }], { "d/A/x": "ok", "d/B/z": "ok", "d/C/v": "ok" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "d/A/x": "bad" }));
		await v.tick();
		await h.landAs("T2", put({ "d/A/y": "fine", "d/B/z": "fine" }));
		await v.tick();
		await h.landAs("T3", put({ "d/A/w": "fine", "d/C/v": "fine" }));
		await v.tick();
		const reds = readReds(join(h.f.main, ".git")).open;
		assert.deepEqual(
			{ reds: reds.map((r) => r.command), newThreads: h.starts.length },
			{ reds: ["sh dirs.sh 'd/A'"], newThreads: 1 },
			"one breakage (T1's) became several reds and new-thread fix requests 'since before the verified range'",
		);
	});

	test("P1: deleting a file a {files}/{dirs} rule names opens no red and asks nobody to undo it", async () => {
		const h = harness([{ match: ["c/**"], run: "sh lint.sh {files}" }], { "c/x.lf": "ok", "c/y.lf": "ok" });
		const v = await h.verifier();
		await v.tick();
		// test_changed in the deleting worktree already fails ("Fix these before landing").
		const wt = h.f.worktree("delete-check");
		git(wt, "rm", "-q", "c/x.lf");
		const own = await testChanged({ cwd: wt });
		await h.landAs("T1", (w) => git(w, "rm", "-q", "c/x.lf"));
		await v.tick();
		await h.landAs("T2", put({ "c/y.lf": "still ok" }));
		await v.tick();
		assert.deepEqual(
			{ testChanged: own.results.map((r) => [r.command, r.ok]), reds: readReds(join(h.f.main, ".git")).open.map((r) => r.command), fixRequests: h.sends.length },
			// The deleted file is no item: nothing to lint, nothing that fails.
			{ testChanged: [], reds: [], fixRequests: 0 },
		);
	});

	test("P2: one landing that breaks several commands sends one fix request per command to the same thread", async () => {
		const h = harness([{ match: ["m/**"], run: ["sh multi.sh", "sh multi.sh # lint", "sh multi.sh # types"] }], { "m/1.flag": "ok" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "m/1.flag": "bad" }));
		await v.tick();
		assert.deepEqual([h.starts.length, h.sends.length, asked(h, "T1")], [1, 0, 1], "one culprit, one fix request (listing its failing commands)");
	});
});

describe("verifier: restart safety", () => {
	test("P2: killed between opening a red and saving its outbox, the fix request is lost for good", async () => {
		const h = harness([{ match: ["m/**"], run: "sh multi.sh" }], { "m/1.flag": "ok" });
		const first = await h.verifier();
		await first.tick();
		await h.landAs("T1", put({ "m/1.flag": "bad" }));
		// The process dies right after land-red.json got the red, before land-verifier.json got the outbox.
		(first as any).dispatchFix = async () => {
			throw new Error("killed: launchd restarted the verifier");
		};
		await assert.rejects(first.tick(), /killed/);
		const second = await h.verifier();
		await second.tick();
		await second.tick();
		const [red] = readReds(join(h.f.main, ".git")).open;
		assert.ok(red, "the red is open");
		assert.ok(asked(h, "T1") > 0, "but its fix request never goes out (status shows 'fix request pending' forever)");
	});
});
