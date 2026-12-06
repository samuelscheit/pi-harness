// Refusal of a trailing `&` that backgrounds a whole `&&`/`||` chain (extensions/bash/chain.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { backgroundedChains, chainRefusal, chainRewrite } from "../extensions/bash/chain.ts";

describe("rewritten: only the last command of a backgrounded chain goes to the background", () => {
	for (const [command, rewritten] of [
		["cd /repo && (long job > log 2>&1; echo EXIT $? >> log) & echo started", "cd /repo && { (long job > log 2>&1; echo EXIT $? >> log) & }; echo started"],
		["cd x && make > log 2>&1 &\nsed -n 1,5p a.txt", "cd x && { make > log 2>&1 & };\nsed -n 1,5p a.txt"],
		["a && b || c &", "a && b || { c & };"],
		["a && b &\nc && d & # both", "a && { b & };\nc && { d & }; # both"],
		// A heredoc of the chain stays below its line; the edit runs in the foreground.
		["cd x && tool edit - <<'EOF' && (timeout 1500 ./run > log 2>&1) &\na.ts\nEOF\nls", "cd x && tool edit - <<'EOF' && { (timeout 1500 ./run > log 2>&1) & };\na.ts\nEOF\nls"],
		["out=$(cd x && make &)", "out=$(cd x && { make & };)"],
		["{ cd x && make & }", "{ cd x && { make & }; }"],
		["( cd x && make & )", "( cd x && { make & }; )"],
		["if true; then cd x && make & fi", "if true; then cd x && { make & }; fi"],
		// One chain changes directory, the other does not.
		["cd a && x &\nb && y &", "cd a && { x & };\nb && { y & };"],
	] as const) {
		test(JSON.stringify(command), () => {
			const out = chainRewrite(command)!;
			assert.equal(out.command, rewritten);
			assert.equal(chainRefusal(out.command), undefined);
			const syntax = spawnSync("bash", ["-n", "-c", out.command], { encoding: "utf8" });
			assert.equal(syntax.status, 0, `bash parses it: ${syntax.stderr}`);
			assert.match(out.note, /^Rewritten before it ran: `.*` → `.*`: a trailing `&` puts the whole `&&` chain in the background, so only its last command went there/);
		});
	}

	for (const command of [
		// Parallel jobs in other directories: a `cd` in the foreground would move the next one.
		"cd a && make & cd b && make &",
		"cd a && x &\npushd b && y &",
		// A script of another shell keeps its own positions.
		"bash -c 'cd x && make &'",
		"eval 'cd x && make &'",
		"a && { b & }",
		"( a && b ) &",
		"",
	]) {
		test(`not rewritten: ${JSON.stringify(command)}`, () => assert.equal(chainRewrite(command), undefined));
	}

	test("the setup runs in the foreground: the next command is in the directory the chain went to, and the job still runs in the background", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "chain-")));
		try {
			const { command } = chainRewrite(`cd ${dir} && sleep 0.3 &\npwd; jobs | wc -l`)!;
			const run = spawnSync("bash", ["-c", command], { encoding: "utf8" });
			assert.deepEqual(run.stdout.split("\n").map((l) => l.trim()), [dir, "1", ""]);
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
