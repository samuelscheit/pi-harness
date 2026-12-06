// Re-review of 47526358c9 (fixes for the review of 81fe1b6ef5): failing tests for bugs the fixes left or introduced.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { chainRewrite } from "../extensions/bash/chain.ts";
import { ungatedRewrite } from "../extensions/bash/checks.ts";
import { commandChanged, commitRefusal, dropSessionFiles, sessionFiles, writtenFiles } from "../extensions/bash/commit.ts";
import { jobsFile, killAfterSeconds, readJobs, recordLine } from "../extensions/bash/index.ts";

let dir: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "review-4752-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bash = (command: string) => spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8", timeout: 20_000 });

describe("P2 chain rewrite: the subshell changes what the command does", () => {
	test("under `set -e` a failed setup now ends the whole command (the original and 81fe's form ran on)", () => {
		const source = "set -e; cd missing 2>/dev/null && sleep 0 & echo after";
		const out = chainRewrite(source);
		assert.ok(out, "rewritten");
		const original = bash(source);
		const rewritten = bash(out.command);
		assert.equal(rewritten.stdout, original.stdout, `rewritten to ${JSON.stringify(out.command)}: the statement after the chain no longer runs`);
		assert.equal(rewritten.status, original.status);
	});

	test("a `timeout` job (own process group) started from the subshell is not in the shell's job table, so it is never adopted and never wakes the agent", { skip: spawnSync("sh", ["-c", "timeout 1 true"]).status !== 0 && "no timeout(1)" }, () => {
		const source = "cd . && timeout 5 sleep 1.37 > /dev/null 2>&1 &";
		const out = chainRewrite(source);
		assert.ok(out, "rewritten");
		const file = join(dir, "group");
		bash(`${recordLine(file)}${out.command}`);
		const pid = Number(execFileSync("pgrep", ["-f", "^timeout 5 sleep 1.37$"], { encoding: "utf8" }).trim().split("\n")[0]);
		try {
			// leftovers.ts adopts a job outside the call's group only by its pid in the shell's job table.
			assert.ok(readJobs(jobsFile(file))?.has(pid), `rewritten to ${JSON.stringify(out.command)}: the timeout job (pid ${pid}, its own group) is missing from the job table`);
		} finally {
			spawnSync("kill", [String(pid)]);
		}
	});
});

describe("P3 chain rewrite: setups that ran in parallel run one after another", () => {
	test("`for d in …; do cd . && ./install && ./build & done` installs serially (3 × 1 s instead of 1 s)", () => {
		writeFileSync(join(dir, "install"), "#!/bin/sh\nperl -e 'select undef, undef, undef, 1'\n", { mode: 0o755 });
		const source = "for d in a b c; do cd . && ./install && true > /dev/null & done; echo $SECONDS";
		const out = chainRewrite(source);
		if (out === undefined) return;
		const original = bash(source).stdout.trim();
		const rewritten = bash(out.command).stdout.trim();
		assert.equal(rewritten, original, `rewritten to ${JSON.stringify(out.command)}: the loop took ${rewritten} s, not ${original} s`);
	});
});

describe("P3 chain rewrite: `${!}` uses the job table too", () => {
	test("`cd . && job & PID=${!}` is rewritten, and PID no longer names the job", () => {
		const out = chainRewrite("cd . && sleep 0 & PID=${!}; echo $PID");
		assert.equal(out, undefined, `rewritten to ${JSON.stringify(out?.command)}: \${!} is the subshell's, empty in the shell`);
	});
});

describe("P2 ungated rewrite: `|| exit $?` still skips the cleanup of jobs started outside the top level", () => {
	for (const source of [
		"{ sleep 30 > /dev/null 2>&1 & }\nPID=$!\nnpm test\ngit commit -am x\nkill $PID",
		"for i in 1 2; do sleep 30 > /dev/null 2>&1 & done\nnpm test\ngit commit -am x\nkill $(jobs -p)",
		"srv() { sleep 30 > /dev/null 2>&1 & }\nsrv\nnpm test\ngit commit -am x\nkill %1",
	]) {
		test(JSON.stringify(source), () => {
			const out = ungatedRewrite(source);
			assert.ok(out === undefined || !/\|\| exit \$\?/.test(out.command), `rewritten to ${JSON.stringify(out?.command)}: a failed check exits before the \`kill\` after the publish`);
		});
	}
});

describe("commit guard: write positions", () => {
	let repo: string;
	const session = `review-4752-${Math.random()}`;
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
	beforeEach(() => {
		repo = realpathSync(mkdtempSync(join(tmpdir(), "commit-guard-")));
		git("init", "-q");
		writeFileSync(join(repo, "a.ts"), "a\n");
		writeFileSync(join(repo, "package.json"), "{}\n");
		git("add", "-A");
		git("commit", "-qm", "init");
	});
	afterEach(() => {
		dropSessionFiles(session);
		rmSync(repo, { recursive: true, force: true });
	});

	// P2: the "names the file counts as wrote it" hole of 81fe1b6ef5, still open for inline interpreter code that only reads.
	for (const [command, read] of [[`node -e "console.log(require('./package.json').name)"`, "package.json"], [`python3 -c "print(open('a.ts').read())"`, "a.ts"], ["python3 - <<'EOF'\nimport json\nprint(json.load(open('package.json')))\nEOF", "package.json"]] as const) {
		test(`a read-only one-liner claims another agent's edit made while it ran: ${JSON.stringify(command)}`, () => {
			const files = sessionFiles(session);
			const before = writtenFiles(command, repo, {}, files);
			// Another agent edits the file the one-liner only reads, while it runs.
			writeFileSync(join(repo, read), "another agent's work\n");
			commandChanged(files, before);
			assert.ok(commitRefusal(files, "git commit -am mine", repo), "the other agent's edit is taken into the commit");
		});
	}

	// P3: claimed by 81fe1b6ef5 (it named the file), a false refusal again now.
	for (const command of ["npx prettier --write a.ts", "gofmt -w a.ts", "sort -o a.ts a.ts", "curl -so a.ts https://example.invalid", "> a.ts", "echo x >& a.ts"]) {
		test(`a command that writes the file it names is the session's change: ${JSON.stringify(command)}`, () => {
			assert.ok(writtenFiles(command, repo).has(join(repo, "a.ts")), "a.ts is not counted as written");
		});
	}

	test("P3 `cp -t dest a b` claims the source b (only read), not the destinations", () => {
		const written = [...writtenFiles("mkdir -p d; cp -t d a.ts package.json", repo).keys()];
		assert.ok(!written.includes(join(repo, "package.json")), `claimed ${JSON.stringify(written)}`);
	});
});

describe("P3 kill timer", () => {
	test("a large model `timeout` overflows setTimeout (max 2^31-1 ms), which then fires at once and kills the call", () => {
		const seconds = killAfterSeconds(250_000, false)!;
		assert.ok(seconds * 1000 <= 2 ** 31 - 1, `killed after ${seconds} s: setTimeout fires after 1 ms`);
	});
});
