// Review of 81fe1b6ef5: failing tests that demonstrate bugs in the bash guard rewrites and the commit guard.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { chainRewrite } from "../extensions/bash/chain.ts";
import { commandChanged, commitRefusal, dropSessionFiles, writtenFiles, sessionFiles } from "../extensions/bash/commit.ts";
import { gateRefusal, gateRewrite } from "../extensions/bash/gate.ts";
import { rewriteCommand } from "../extensions/bash/rewrite.ts";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "review-81fe-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bash = (command: string) => spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8", timeout: 20_000 });

describe("P1 gate rewrite: a masked pipeline inside `$(…)` becomes an arithmetic expansion `$(( … ))`", () => {
	test("x=$(check | tail) && git commit: the rewrite must still run the check (and not abort the shell)", () => {
		writeFileSync(join(dir, "check"), "#!/bin/sh\necho ran > ran.txt; exit 1\n", { mode: 0o755 });
		const source = "x=$(./check | tail -1) && echo COMMITTED; echo AFTER";
		assert.ok(gateRefusal(source.replace("echo COMMITTED", "git commit -am x")), "the original is a masked gate");
		const out = rewriteCommand(source.replace("echo COMMITTED", "git commit -am x"), [gateRewrite]).command.replace("git commit -am x", "echo COMMITTED");
		const run = bash(out);
		assert.doesNotMatch(run.stderr, /arithmetic/, `rewritten to ${JSON.stringify(out)}: ${run.stderr}`);
		assert.match(run.stdout, /AFTER/, "the statement after it still runs");
		assert.equal(readFileSync(join(dir, "ran.txt"), "utf8"), "ran\n", "the check ran");
	});

	test("(check | tail) && git commit: `((` is an arithmetic command, the check never runs", () => {
		writeFileSync(join(dir, "check"), "#!/bin/sh\necho ran > ran.txt; exit 0\n", { mode: 0o755 });
		const out = rewriteCommand("(./check | tail -1) && git commit -am x", [gateRewrite]).command.replace("git commit -am x", "echo COMMITTED");
		const run = bash(out);
		assert.match(run.stdout, /COMMITTED/, `rewritten to ${JSON.stringify(out)}: ${run.stderr}`);
	});
});

describe("P1 chain rewrite changes what the command does", () => {
	test("a single `cd x && long &` moves the commands after it into x", () => {
		mkdirSync(join(dir, "web"));
		const source = "cd web && sleep 0 > /dev/null 2>&1 & pwd > fg.txt; wait";
		const before = (bash(source), readFileSync(join(dir, "fg.txt"), "utf8"));
		rmSync(join(dir, "fg.txt"), { force: true });
		const out = chainRewrite(source);
		if (out === undefined) return; // refused: fine
		bash(out.command);
		const after = (() => {
			try {
				return readFileSync(join(dir, "fg.txt"), "utf8");
			} catch {
				return readFileSync(join(dir, "web", "fg.txt"), "utf8");
			}
		})();
		assert.equal(after, before, `rewritten to ${JSON.stringify(out.command)}: \`pwd\` after the chain ran in another directory`);
	});

	test("a watchdog `sleep N && kill $PID &` runs its sleep in the foreground: the work after it starts N s late (N >= 10: refused as a foreground wait the agent never wrote)", () => {
		const source = "sleep 30 & PID=$!; sleep 2 && kill $PID & echo work starts at $SECONDS; wait";
		const out = chainRewrite(source);
		if (out === undefined) return;
		const original = bash(source);
		const rewritten = bash(out.command);
		assert.equal(rewritten.stdout, original.stdout, `rewritten to ${JSON.stringify(out.command)}: the job is dead when the next command runs`);
	});

	test("`cd $d && job &` in a loop: the second `cd` is relative to the first", () => {
		mkdirSync(join(dir, "a"));
		mkdirSync(join(dir, "b"));
		const source = "for d in a b; do cd $d && touch built & done; wait";
		const out = chainRewrite(source);
		if (out === undefined) return;
		bash(out.command);
		assert.ok(spawnSync("test", ["-f", join(dir, "b", "built")]).status === 0, `rewritten to ${JSON.stringify(out.command)}: b was never built (cd b ran inside a)`);
	});
});

describe("P1 commit guard: a command that only names a file claims another agent's change made while it ran", () => {
	let repo: string;
	const session = `review-${Math.random()}`;
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
	beforeEach(() => {
		repo = realpathSync(mkdtempSync(join(tmpdir(), "commit-guard-")));
		git("init", "-q");
		writeFileSync(join(repo, "a.ts"), "a\n");
		git("add", "-A");
		git("commit", "-qm", "init");
	});
	afterEach(() => {
		dropSessionFiles(session);
		rmSync(repo, { recursive: true, force: true });
	});

	for (const command of ["cat a.ts", "git diff a.ts", "npx vitest run a.ts", "sleep 600; wc -l a.ts"]) {
		test(command, () => {
			const files = sessionFiles(session);
			const before = writtenFiles(command, repo, {}, files);
			// Another agent edits a.ts while the command runs (a test run, or a call moved to the background).
			writeFileSync(join(repo, "a.ts"), "another agent's work\n");
			commandChanged(files, before);
			assert.ok(commitRefusal(files, "git commit -am mine", repo), "a.ts is another agent's change, but the commit now runs");
		});
	}
});

describe("P3 gate: inspectors that run checks or report failures by status", () => {
	for (const command of ["find . -name '*.test.ts' -exec node --test {} + | tail -3 && git commit -am x", "git diff --check | cat && git commit -am x", "git diff --cached --exit-code --check | tail -1 && git commit -m x"]) {
		test(command, () => assert.ok(gateRefusal(command) || gateRewrite(command), "the check's failure is masked by the filter and the commit runs"));
	}
});
