// Refusal of a trailing `&` that backgrounds a whole `&&`/`||` chain (extensions/bash/chain.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { backgroundedChains, chainRefusal, chainRewrite } from "../extensions/bash/chain.ts";

describe("rewritten: the setup of a backgrounded chain runs in the foreground, in a subshell", () => {
	for (const [command, rewritten] of [
		["cd /repo && (long job > log 2>&1; echo EXIT $? >> log) & echo started", " ( cd /repo && { (long job > log 2>&1; echo EXIT $? >> log) & }; { __pi_jobs; } 2>/dev/null || : ) || :; echo started"],
		["cd x && make > log 2>&1 &\nsed -n 1,5p a.txt", " ( cd x && { make > log 2>&1 & }; { __pi_jobs; } 2>/dev/null || : ) || :;\nsed -n 1,5p a.txt"],
		["a && b || c &", " ( a && b || { c & }; { __pi_jobs; } 2>/dev/null || : ) || :;"],
		["a && b &\nc && d & # both", " ( a && { b & }; { __pi_jobs; } 2>/dev/null || : ) || :;\n ( c && { d & }; { __pi_jobs; } 2>/dev/null || : ) || :; # both"],
		// A heredoc of the chain stays below its line; the edit runs in the foreground.
		["cd x && tool edit - <<'EOF' && (./run > log 2>&1) &\na.ts\nEOF\nls", " ( cd x && tool edit - <<'EOF' && { (./run > log 2>&1) & }; { __pi_jobs; } 2>/dev/null || : ) || :;\na.ts\nEOF\nls"],
		// `$(` and `(` before it stay a substitution and a subshell, not `$((`/`((`.
		["out=$(cd x && make &)", "out=$( ( cd x && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :;)"],
		["( cd x && make & )", "(  ( cd x && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :; )"],
		["{ cd x && make & }", "{  ( cd x && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :; }"],
		["if true; then cd x && make & fi", "if true; then  ( cd x && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :; fi"],
		// Parallel jobs in other directories: each `cd` stays in its own subshell.
		["cd a && make & cd b && make &", " ( cd a && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :;  ( cd b && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :;"],
		["for d in a b; do cd $d && make & done", "for d in a b; do  ( cd $d && { make & }; { __pi_jobs; } 2>/dev/null || : ) || :; done"],
	] as const) {
		test(JSON.stringify(command), () => {
			const out = chainRewrite(command)!;
			assert.equal(out.command, rewritten);
			assert.equal(chainRefusal(out.command), undefined);
			const syntax = spawnSync("bash", ["-n", "-c", out.command], { encoding: "utf8" });
			assert.equal(syntax.status, 0, `bash parses it: ${syntax.stderr}`);
			assert.match(out.note, /^Rewritten before it ran: `.*` → `\( .* \) \|\| :`: a trailing `&` puts the whole `&&` chain in the background, so only its last command went there; .* in a subshell, so a `cd` there did not move the rest/s);
		});
	}

	for (const command of [
		// The job table: a subshell's job is not the shell's (review of 81fe1b6ef5).
		"cd web && sleep 0 > /dev/null 2>&1 & pwd > fg.txt; wait",
		"cd x && server & PID=$!; curl localhost",
		"cd . && sleep 0 & PID=${!}; echo $PID",
		"cd x && make & jobs",
		"cd x && make & kill %1",
		// A setup that waits or runs a check would delay what follows.
		"sleep 30 & PID=$!; sleep 2 && kill $PID & echo work",
		"sleep 2 && kill 123 & echo work",
		"cd x && cargo build && ./server & echo started",
		"while true; do sleep 1; done && x &",
		// In a loop the setup ran in parallel per iteration: only a quick one (cd, mkdir, export) runs in the foreground.
		"for d in a b c; do cd . && ./install && ./build & done",
		// A script of another shell keeps its own positions.
		"bash -c 'cd x && make &'",
		"eval 'cd x && make &'",
		"a && { b & }",
		"( a && b ) &",
		"",
	]) {
		test(`not rewritten: ${JSON.stringify(command)}`, () => assert.equal(chainRewrite(command), undefined));
	}

	test("the commands after the chain run where they did before, the setup's errors show, and the job runs in the background", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "chain-")));
		try {
			mkdirSync(join(dir, "web"));
			const run = (command: string) => spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8" });
			const { command } = chainRewrite("cd web && sleep 0.3 > /dev/null 2>&1 & pwd; cd missing && sleep 1 &")!;
			const out = run(command);
			assert.equal(out.stdout, `${dir}\n`, "pwd ran where it ran before, not in web");
			assert.match(out.stderr, /cd: missing: No such file or directory/, "the failing setup's error shows in the result");
			// The loop builds both directories.
			mkdirSync(join(dir, "a"));
			mkdirSync(join(dir, "b"));
			run(`${chainRewrite("for d in a b; do cd $d && touch built & done")!.command}\nsleep 0.3`);
			assert.ok(existsSync(join(dir, "a", "built")) && existsSync(join(dir, "b", "built")));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("refused: a trailing & on a chain", () => {
	for (const [command, chains] of [
		[
			'cd X && D=$(mktemp -d) && git worktree add -q "$D/wt" HEAD && cd "$D/wt" && ( long job ) > log &',
			[['cd X && D=$(mktemp -d) && git worktree add -q "$D/wt" HEAD && cd "$D/wt" && ( long job ) > log', 'cd X && D=$(mktemp -d) && git worktree add -q "$D/wt" HEAD && cd "$D/wt" && { ( long job ) > log & }']],
		],
		["a && b &", [["a && b", "a && { b & }"]]],
		["a || b &", [["a || b", "a || { b & }"]]],
		["a && b || c &", [["a && b || c", "a && b || { c & }"]]],
		["cd x && make > log 2>&1 &", [["cd x && make > log 2>&1", "cd x && { make > log 2>&1 & }"]]],
		["cd x && make &> log &", [["cd x && make &> log", "cd x && { make &> log & }"]]],
		["cd x && a |& tee log &", [["cd x && a |& tee log", "cd x && { a |& tee log & }"]]],
		["a && b & c", [["a && b", "a && { b & }"]]],
		["echo start; a && b &", [["a && b", "a && { b & }"]]],
		["a && b &\nc && d &", [["a && b", "a && { b & }"], ["c && d", "c && { d & }"]]],
		["cd x && tool workflow --code x > out 2>&1 &", [["cd x && tool workflow --code x > out 2>&1", "cd x && { tool workflow --code x > out 2>&1 & }"]]],
		["( cd x && make & )", [["cd x && make", "cd x && { make & }"]]],
		["{ cd x && make & }", [["cd x && make", "cd x && { make & }"]]],
		["f() { cd x && make & }; f", [["cd x && make", "cd x && { make & }"]]],
		["if true; then cd x && make & fi", [["cd x && make", "cd x && { make & }"]]],
		["out=$(cd x && make &)", [["cd x && make", "cd x && { make & }"]]],
		["bash -c 'cd x && make &'", [["cd x && make", "cd x && { make & }"]]],
		["eval 'cd x && make &'", [["cd x && make", "cd x && { make & }"]]],
		["! a && b &", [["! a && b", "! a && { b & }"]]],
	] as const) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(
				backgroundedChains(command).map((c) => [c.text, c.fix]),
				chains,
			);
			assert.match(chainRefusal(command)!, /^Not run: this command ends an `&&`\/`\|\|` chain with `&`, which puts the whole chain in the background/);
		});
	}
});

describe("allowed", () => {
	for (const command of [
		"",
		"sleep 30 &",
		"cmd > log 2>&1 &",
		"tool x > out 2>&1 &",
		"a & b",
		"a & b & wait",
		"a && b; c &",
		"a && b\nc &",
		"a && b",
		"a && b 2>&1",
		"a && b &> log",
		"a && b >& log",
		"a |& b &",
		"a | b &",
		"setup && { long > log 2>&1 & }",
		"setup || { long & }",
		"( a && b ) > log 2>&1 &",
		"( a && b ) &",
		"{ a && b; } > log 2>&1 &",
		"x && ( a && b ) &&  y",
		"echo 'a && b &'",
		'echo "a && b &"',
		"cat <<'EOF'\na && b &\nEOF",
		"cat <<EOF\na && b &\nEOF",
		"# a && b &\necho ok",
		"git commit -m 'run a && b &' && git push",
		"while true; do a && b; done &",
		"[ -f x ] && echo yes || echo no",
		"a &&\n  b; c &",
	]) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(backgroundedChains(command), []);
			assert.equal(chainRefusal(command), undefined);
		});
	}
});

describe("the refusal", () => {
	test("lists each chain with its &, says why, and shows the grouped fix for this command and the explicit subshell", () => {
		const text = chainRefusal("cd x && make > log 2>&1 &\na || b &")!;
		assert.equal(
			text,
			[
				"Not run: this command ends an `&&`/`||` chain with `&`, which puts the whole chain in the background, not only its last command:",
				"- `cd x && make > log 2>&1 &`",
				"- `a || b &`",
				"Its first commands (a `cd`, a setup step) then run in the background job too: what follows does not wait for them, a `cd` there does not move it, and a failing step ends the job at once with its error only in the job's log.",
				"To background only the last command, group it: `setup && { long > log 2>&1 & }` (here `cd x && { make > log 2>&1 & }`). To run the whole chain in the background on purpose, make it explicit: `( a && b ) > log 2>&1 &`.",
			].join("\n"),
		);
	});

	test("the same chain twice is listed once; a long fix is clipped", () => {
		const long = `cd x && ${"y".repeat(300)} &`;
		const text = chainRefusal(`${long}\n${long}`)!;
		assert.equal(text.split("\n").filter((l) => l.startsWith("- ")).length, 1);
		assert.ok(/\(here `([^`]*)`\)/.exec(text)![1]!.length <= 160);
	});
});
