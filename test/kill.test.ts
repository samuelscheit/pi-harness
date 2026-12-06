// Refusal of killing processes by name (extensions/bash/kill.ts).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { killRefusal, killRewrite, killsByName } from "../extensions/bash/kill.ts";

describe("refused: kill by name", () => {
	for (const [command, kills] of [
		['pkill -f "kernel serve" -P 1', ['pkill -f "kernel serve" -P 1']],
		["pkill node", ["pkill node"]],
		["pkill -9 -f vite", ["pkill -9 -f vite"]],
		["killall node", ["killall node"]],
		["killall -9 Dock", ["killall -9 Dock"]],
		["sudo pkill -f x", ["sudo pkill -f x"]],
		["/usr/bin/pkill -f x", ["/usr/bin/pkill -f x"]],
		["env A=1 nohup pkill x", ["env A=1 nohup pkill x"]],
		["cd x && pkill -f server; echo done", ["pkill -f server"]],
		["pkill -f a || true", ["pkill -f a"]],
		["echo $(pkill -f a)", ["pkill -f a"]],
		["bash -c 'pkill -f a'", ["pkill -f a"]],
		["eval 'killall x'", ["killall x"]],
		["for n in a b; do pkill $n; done", ["pkill $n"]],
		["if pgrep x; then pkill x; fi", ["pkill x"]],
		["pkill -f a &", ["pkill -f a"]],
		["f() { killall x; }; f", ["killall x"]],
		["pgrep -f x | xargs kill; killall5 -9", ["killall5 -9"]],
		["skill -9 -u bob", ["skill -9 -u bob"]],
		["pkill a; killall b", ["pkill a", "killall b"]],
		// Limits that limit nothing: launchd's children are every orphan on the machine.
		["pkill -P 1 x", ["pkill -P 1 x"]],
		["pkill -P1 -f x", ["pkill -P1 -f x"]],
		["pkill -P 5,1 x", ["pkill -P 5,1 x"]],
		["pkill -P 0 x", ["pkill -P 0 x"]],
		["pkill -g 1 x", ["pkill -g 1 x"]],
		["pkill --parent=1 x", ["pkill --parent=1 x"]],
		["pkill -P '' x", ["pkill -P '' x"]],
		// `-P` after `--` is the pattern; other filters limit to a user, not to the session.
		["pkill -- -P 4", ["pkill -- -P 4"]],
		["pkill -u bob x", ["pkill -u bob x"]],
		["pkill -HUP x", ["pkill -HUP x"]],
	] as const) {
		test(command, () => {
			assert.deepEqual(killsByName(command), kills);
			assert.match(killRefusal(command)!, /^Not run: this command kills processes by name or command line:\n.*kill <pid>/s);
		});
	}
});

describe("allowed", () => {
	for (const command of [
		"kill 123",
		"kill -9 123 456",
		"kill $(pgrep -f 'my own')",
		"pgrep -fl kernel",
		"grep pkill notes.md",
		'echo "pkill -f x" "killall y"',
		"echo 'killall node'",
		"cat <<'EOF'\npkill -f x\nEOF",
		"# pkill x in a comment",
		"git commit -m 'refuse pkill and killall'",
		"git commit -F - <<'EOF'\nfix: pkill -f is refused\nEOF",
		"ls pkill-notes killall.txt",
		"mypkill x",
		"cat killall",
		// Limited to the children of pids or to process groups (2026-12-06: 55 of 72 refusals were `pkill -P <pid>`).
		"pkill -P 33771 2>/dev/null; kill 33771 2>/dev/null",
		"kill $p; pkill -P $p 2>/dev/null",
		"pkill -9 -P 4",
		"pkill -TERM -P 4,5 x",
		"pkill -fP 77 x",
		"pkill -P77 x",
		"pkill -f -P 9 'kernel serve'",
		"pkill -g 0 x",
		'pkill -g "$$,42" -f x',
		"pkill --parent 9 x",
		"pkill --pgroup=9 x",
		"sudo pkill -P 4",
	]) {
		test(command, () => assert.equal(killRefusal(command), undefined));
	}
});

describe("rewritten: an unlimited pkill gets the session's process groups", () => {
	for (const [command, rewritten] of [
		['pkill -f "heavy.py kernel-test --mb 8000" 2>/dev/null; ps', 'pkill -g "$$,7,9" -f "heavy.py kernel-test --mb 8000" 2>/dev/null; ps'],
		// BSD pkill takes a signal only as its first argument.
		["pkill -9 -f x", 'pkill -9 -g "$$,7,9" -f x'],
		["pkill -SIGKILL x", 'pkill -SIGKILL -g "$$,7,9" x'],
		["sudo /usr/bin/pkill -TERM -f x && echo ok", 'sudo /usr/bin/pkill -TERM -g "$$,7,9" -f x && echo ok'],
		["pkill a; pkill -f b", 'pkill -g "$$,7,9" a; pkill -g "$$,7,9" -f b'],
		["out=$(pkill -f x)", 'out=$(pkill -g "$$,7,9" -f x)'],
		["pkill -u bob x", 'pkill -g "$$,7,9" -u bob x'],
	] as const) {
		test(command, () => {
			const out = killRewrite(command, [7, 9, 7])!;
			assert.equal(out.command, rewritten);
			assert.equal(killRefusal(out.command), undefined);
			assert.match(out.note, /^Rewritten before it ran: `pkill` got `-g "\$\$,7,9"`, so it matched only processes of this command's process group and of the jobs/);
		});
	}

	for (const command of ["killall node", "skill -9 -u bob", "bash -c 'pkill -f a'", "pkill -f x -P 1", "pkill -g 1 x", "pkill a; killall b", "kill 1"]) {
		test(`not rewritten: ${command}`, () => assert.equal(killRewrite(command, [7]), undefined));
	}

	test("the rewritten pkill kills the command's own process of that name and not one in another group", { skip: process.platform === "win32" }, async () => {
		const marker = `pk-${process.pid}-${Date.now()}`;
		// Another agent's process: its own group, the same command line.
		const other = spawn("bash", ["-c", `exec -a ${marker} sleep 30`], { detached: true, stdio: "ignore" });
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			const command = `bash -c 'exec -a ${marker} sleep 30' & sleep 0.3; pkill -f ${marker}; wait $!; echo "own ended: $?"`;
			const { command: rewritten } = killRewrite(command, [])!;
			const run = spawnSync("bash", ["-c", rewritten], { encoding: "utf8", detached: true } as never);
			assert.match(run.stdout, /own ended: 143/, run.stderr);
			assert.equal(spawnSync("kill", ["-0", String(other.pid)]).status, 0, "the other group's process still runs");
		} finally {
			other.kill("SIGKILL");
		}
	});
});
