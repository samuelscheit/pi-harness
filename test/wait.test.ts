// Refusal of a command that waits idly in the foreground (extensions/bash/wait.ts).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commandsIn, startsSubshellJobs } from "../extensions/bash/commands.ts";
import { fastGhPolls, filePolls, foregroundWaits, PI_WAIT_HINT, processPolls, sleepSeconds, sleptSeconds, type WaitHint, waitRefusal } from "../extensions/bash/wait.ts";

describe("refused: a foreground wait", () => {
	for (const [command, waits] of [
		// The incidents of 2026-11-17.
		["timeout 3000 gh run watch 44057234072 > /dev/null 2>&1; gh run view 44057234072 --json conclusion -q .conclusion", ["timeout 3000 gh run watch 44057234072 > /dev/null 2>&1"]],
		["cd wt && timeout 3000 gh run watch 44110107319 --exit-status > /tmp/x.log 2>&1; echo exit=$?", ["timeout 3000 gh run watch 44110107319 --exit-status > /tmp/x.log 2>&1"]],
		["gh pr merge 521 --merge; sleep 20; R=$(gh run list --branch main --limit 1)", ["sleep 20"]],
		["(bun mockup > /tmp/r3-mockup.log 2>&1 &) ; sleep 100; tail -25 /tmp/r3-mockup.log", ["sleep 100"]],
		["sleep 20; cat job.log", ["sleep 20"]],
		// CI watches, wherever they run in the foreground.
		["gh run watch", ["gh run watch"]],
		["gh run watch 1 --exit-status && echo ok", ["gh run watch 1 --exit-status"]],
		["gh pr checks 12 --watch", ["gh pr checks 12 --watch"]],
		["gh pr checks --watch --fail-fast -i 30", ["gh pr checks --watch --fail-fast -i 30"]],
		["/opt/homebrew/bin/gh run watch 1", ["/opt/homebrew/bin/gh run watch 1"]],
		["env GH_REPO=a/b nohup gh run watch 1", ["env GH_REPO=a/b nohup gh run watch 1"]],
		["gh run watch 1 | tail -5", ["gh run watch 1"]],
		["x=$(gh run watch 1 --exit-status); echo $x", ["gh run watch 1 --exit-status"]],
		["bash -c 'gh run watch 1'", ["gh run watch 1"]],
		["sh -lc \"cd repo && gh run watch 1\"", ["gh run watch 1"]],
		["eval 'gh run watch 1'", ["gh run watch 1"]],
		["(gh run watch 1)", ["gh run watch 1"]],
		["{ gh run watch 1; }", ["gh run watch 1"]],
		["f() { gh run watch \"$1\"; }; f 1", ['gh run watch "$1"']],
		["job & gh run watch 1", ["gh run watch 1"]],
		["if gh run watch 1 --exit-status; then git push; fi", ["gh run watch 1 --exit-status"]],
		// Sleeps of 10 s or more, summed over arguments and over the command.
		["sleep 10", ["sleep 10"]],
		["sleep 10s", ["sleep 10s"]],
		["sleep 0.2m", ["sleep 0.2m"]],
		["sleep 1m", ["sleep 1m"]],
		["sleep 1h", ["sleep 1h"]],
		["sleep 1d", ["sleep 1d"]],
		["sleep .5m", ["sleep .5m"]],
		["sleep infinity", ["sleep infinity"]],
		["sleep 5 5", ["sleep 5 5"]],
		["sleep 5; echo a; sleep 5", ["sleep 5", "sleep 5"]],
		["timeout 30 sleep 60", ["timeout 30 sleep 60"]],
		["bash -c 'sleep 30'", ["sleep 30"]],
		["echo $(sleep 15; date)", ["sleep 15"]],
		// A loop that polls every 10 s or more: per iteration.
		["until gh run view 1 --json status -q .status | grep -q completed; do sleep 30; done", ["sleep 30"]],
		["while true; do sleep 5; curl -s x; sleep 5; done", ["sleep 5", "sleep 5"]],
		["for i in 1 2 3; do sleep 10; done", ["sleep 10"]],
		["while sleep 15; do check; done", ["sleep 15"]],
		// A loop's own sleeps are counted apart from those outside it.
		["sleep 9; until ready; do sleep 1; done", []],
		["sleep 9; sleep 1; until ready; do sleep 1; done", ["sleep 9", "sleep 1"]],
	] as const) {
		test(JSON.stringify(command), () => assert.deepEqual(foregroundWaits(command), waits));
	}
});

describe("allowed", () => {
	for (const command of [
		// In a background job.
		"gh run watch 1 --exit-status > ci.log 2>&1 &",
		"nohup gh run watch 1 > ci.log 2>&1 &",
		"(sleep 20; gh run watch \"$(gh run list --limit 1 --json databaseId -q '.[0].databaseId')\" --exit-status) > ci.log 2>&1 &",
		"{ sleep 20; gh run watch 1; } > ci.log 2>&1 &",
		"bash -c 'sleep 60; gh run watch 1' > ci.log 2>&1 &",
		"cd repo && git push && (gh run watch 1 > ci.log 2>&1 &) ; echo next",
		"gh run watch 1 > a.log 2>&1 & gh pr checks 2 --watch > b.log 2>&1 & echo started",
		"sleep 30 &",
		"coproc sleep 60",
		"if true; then sleep 60; fi &",
		"while true; do sleep 60; poll; done > poll.log 2>&1 &",
		// Short sleeps, readiness loops.
		"sleep 9",
		"sleep 9.9",
		"sleep 0.15m",
		"sleep 2 && curl -s localhost:3000",
		"sleep 4 4",
		"until curl -s localhost:3000; do sleep 1; done",
		"for i in $(seq 30); do curl -s x && break; sleep 2; done",
		"npm run dev > dev.log 2>&1 & until curl -s localhost:3000; do sleep 0.5; done; npm test",
		// Not a literal duration.
		"sleep $DELAY",
		"sleep \"$n\"",
		"sleep --help",
		// Other gh commands.
		"gh pr checks 12",
		"gh pr checks 12 -w",
		"gh run view 44057234072 --json conclusion -q .conclusion",
		"gh run list --branch main --limit 1",
		"gh run view 1 --log-failed | tail -50",
		"gh watch",
		// Text that only names the commands.
		"echo 'gh run watch 1' \"sleep 60\"",
		"grep -rn 'gh run watch' docs",
		"cat <<'EOF'\ngh run watch 1\nsleep 60\nEOF",
		"git commit -m 'feat: refuse gh run watch and sleep 60' a.ts",
		"# sleep 60\necho ok",
		"",
	]) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(foregroundWaits(command), []);
			assert.equal(waitRefusal(command), undefined);
		});
	}
});

describe("sleep durations", () => {
	for (const [args, seconds] of [
		[["10"], 10],
		[["0.5"], 0.5],
		[["1.5m"], 90],
		[["2h"], 7200],
		[["1d"], 86_400],
		[["5", "5s", "0.1m"], 16],
		[["infinity"], Number.POSITIVE_INFINITY],
		[[], 0],
		[["$n"], undefined],
		[["10x"], undefined],
		[["-5"], undefined],
	] as const) {
		test(JSON.stringify(args), () => assert.equal(sleepSeconds(args), seconds));
	}
});

describe("where commands run", () => {
	test("background and loop are set for the commands under `&` and in loops, also through scripts", () => {
		const found = commandsIn("a; b &\n(c; d) &\n{ e; } & f\nwhile g; do h; done\nbash -c 'i' &\nfor x in 1; do bash -c 'j'; done");
		const where = Object.fromEntries(found.map((c) => [c.name, [c.background ?? false, c.loop?.type]]));
		assert.deepEqual(where, {
			a: [false, undefined],
			b: [true, undefined],
			c: [true, undefined],
			d: [true, undefined],
			e: [true, undefined],
			f: [false, undefined],
			g: [false, "While"],
			h: [false, "While"],
			bash: [false, "For"],
			i: [true, undefined],
			j: [false, "For"],
		});
	});

	test("jobs started in a subshell of the command's shell, which its job table does not list", () => {
		const subshell = ["(ci.sh > log 2>&1 &)", "( a & ) ; echo started", "x=$(sleep 1 & echo $!)", "cat <(sleep 1 &)", "{ sleep 1 & } | cat", "(a && b &)", "if true; then (a &); fi", "( ( a & ) )", "(coproc x)", "cd d && (bun run e2e > e2e.log 2>&1; echo $? > done) &\n(sleep 9 &)"];
		const shell = ["sleep 1 &", "( sleep 1 ) &", "a | b &", "{ sleep 1 & }", "f() { a & }; f", "bash -c 'sleep 1 &'", 'echo "(a &)"', "echo $( (a) )", "( a; b ) & wait", "(a; b)", "a | b", "", "(((", "echo 'unterminated"];
		for (const command of subshell) assert.equal(startsSubshellJobs(command), true, command);
		for (const command of shell) assert.equal(startsSubshellJobs(command), false, command);
	});
});

describe("message", () => {
	test("names the waits, says why and what to do instead", () => {
		const text = waitRefusal("timeout 3000 gh run watch 1 --exit-status; sleep 5; sleep 5")!;
		assert.match(text, /^Not run: this command waits idly in the foreground \(CI watch, or 10s or more of sleep: `sleep`, or a `python -c`\/`perl -e`\/`node -e` one-liner that sleeps\):\n- `timeout 3000 gh run watch 1 --exit-status`\n- `sleep 5`\n/);
		assert.equal(text.match(/- `sleep 5`/g)?.length, 1, "the same command is listed once");
		assert.match(text, /2026-11-17/);
		assert.match(text, /`gh run watch <id> --exit-status > ci\.log 2>&1 &`/);
		assert.match(text, /collect all CI failures and fix them in one pass at the end/);
		assert.match(text, /\(sleep 20; gh run watch "\$\(gh run list/);
		assert.match(text, /until curl -s localhost:3000; do sleep 1; done/);
	});
});

describe("refused: a loop polling gh faster than once a minute", () => {
	const pollNote = /^Not run: this command polls GitHub in a loop that sleeps under 60s per iteration:/;
	for (const [command, gh] of [
		// The incident: a background loop on a run's status.
		['while [ "$(gh run view 123 --json status -q .status)" != completed ]; do sleep 9; done > ci.log 2>&1 &', ['gh run view 123 --json status -q .status']],
		['(while [ "$(gh run view 123 --json status -q .status)" != completed ]; do sleep 9; done; echo done) > ci.log 2>&1 &', ['gh run view 123 --json status -q .status']],
		["nohup bash -c 'until gh run list --limit 1 | grep -q completed; do sleep 5; done' > ci.log 2>&1 &", ["gh run list --limit 1"]],
		// Foreground, below the 10 s foreground limit too.
		["until gh pr checks 12 | grep -qv pending; do sleep 5; done", ["gh pr checks 12"]],
		["while true; do gh api repos/a/b/actions/runs; sleep 30; done &", ["gh api repos/a/b/actions/runs"]],
		["for i in $(seq 50); do gh pr view 1 --json state; sleep 59; done &", ["gh pr view 1 --json state"]],
		["while gh run view 1 --exit-status >/dev/null; do sleep 0.5; done", ["gh run view 1 --exit-status >/dev/null"]],
		["until timeout 20 gh api rate_limit; do sleep 2; sleep 3; done &", ["timeout 20 gh api rate_limit"]],
		["env GH_REPO=a/b gh run view 1; while true; do /opt/homebrew/bin/gh run view 1; sleep 20; done &", ["/opt/homebrew/bin/gh run view 1"]],
		// gh in an inner loop, the sleep in the outer one.
		["while true; do for r in 1 2; do gh run view $r; done; sleep 10; done &", ["gh run view $r"]],
		["while sleep 30; do gh api user; done &", ["gh api user"]],
	] as const) {
		test(command, () => {
			const polls = fastGhPolls(command);
			assert.deepEqual(polls.flatMap((p) => p.gh), gh);
			assert.match(waitRefusal(command)!, pollNote);
			assert.match(waitRefusal(command)!, /gh run watch <id> --exit-status > ci\.log 2>&1 &/);
		});
	}

	test("a loop over several gh commands lists each once; a foreground long wait is reported beside it", () => {
		const text = waitRefusal("while true; do gh run view 1; gh run list; gh run view 1; sleep 20; done &\nsleep 30")!;
		assert.match(text, /- `gh run view 1`\n- `gh run list`\n/);
		assert.match(text, /^Not run: this command waits idly in the foreground[^]*\n\nNot run: this command polls GitHub/);
	});
});

describe("allowed: gh in loops", () => {
	for (const command of [
		"while true; do gh run view 1; sleep 60; done > poll.log 2>&1 &",
		"while true; do gh run view 1; sleep 1m; done &",
		"while true; do gh run view 1; sleep 30; sleep 30; done &",
		"while true; do gh run view 1; sleep 120; done &",
		// Not a loop, or no sleep, or a sleep that is not in the gh loop.
		"gh run view 1; sleep 5; gh run view 1",
		"for r in 1 2 3; do gh run view $r --log-failed | tail -5; done",
		"while read id; do gh run view $id; done < ids",
		"until curl -s localhost:3000; do sleep 1; done; gh run view 1",
		"for i in 1 2; do sleep 1; done; gh run list",
		"gh run view 1 & while true; do sleep 1; done",
		// A sleep that is not literal is not counted.
		"while true; do gh run view 1; sleep $n; done &",
		// Text, not commands.
		"while true; do echo 'gh run view 1'; sleep 5; done",
		"while true; do grep gh notes; sleep 5; done",
		"git commit -m 'refuse while gh api; do sleep 5; done'",
		"cat <<'EOF'\nwhile true; do gh api x; sleep 5; done\nEOF",
		"# while true; do gh api x; sleep 5; done",
		"until nc -z localhost 80; do sleep 2; done; gh run watch 1 --exit-status > ci.log 2>&1 &",
	]) {
		test(command, () => assert.equal(fastGhPolls(command).length, 0));
	}
});

describe("refused: watching a running process in the foreground", () => {
	for (const [command, watches] of [
		// Liveness loops, whatever the sleep.
		["while kill -0 $pid; do sleep 1; done", ["kill -0 $pid", "sleep 1"]],
		["while kill -0 \"$PID\" 2>/dev/null; do sleep 0.5; done; cat land.log", ['kill -0 "$PID" 2>/dev/null', "sleep 0.5"]],
		["while kill -s 0 123; do sleep 2; done", ["kill -s 0 123", "sleep 2"]],
		["until ! ps -p 4242 > /dev/null; do sleep 5; done", ["ps -p 4242 > /dev/null", "sleep 5"]],
		["while ps aux | grep -q '[l]and.py'; do sleep 3; done", ["ps aux", "sleep 3"]],
		["while pgrep -f land.py >/dev/null; do sleep $n; done", ["pgrep -f land.py >/dev/null", "sleep $n"]],
		["while pidof node; do sleep 1; done", ["pidof node", "sleep 1"]],
		["while true; do kill -0 $p || break; sleep 2; done", ["kill -0 $p", "sleep 2"]],
		["./land.py > land.log 2>&1 & p=$!; while kill -0 $p; do sleep 1; tail -1 land.log; done", ["kill -0 $p", "sleep 1"]],
		["cd repo && while kill -0 1; do sleep 1; done && echo done", ["kill -0 1", "sleep 1"]],
		["bash -c 'while kill -0 1; do sleep 1; done'", ["kill -0 1", "sleep 1"]],
		["timeout 600 bash -c 'until ! pgrep land; do sleep 4; done'", ["pgrep land", "sleep 4"]],
		// The process check in an inner loop, the sleep in the outer.
		["while true; do for p in 1 2; do kill -0 $p; done; sleep 1; done", ["kill -0 $p", "sleep 1"]],
		// Following a log, rerunning a command.
		["tail -f land.log", ["tail -f land.log"]],
		["tail -F land.log", ["tail -F land.log"]],
		["tail -fn 20 land.log", ["tail -fn 20 land.log"]],
		["tail -n 20 -f land.log | grep -m1 DONE", ["tail -n 20 -f land.log"]],
		["tail --follow=name land.log", ["tail --follow=name land.log"]],
		["timeout 300 tail -f land.log", ["timeout 300 tail -f land.log"]],
		["watch -n 5 'gh run list'", ["watch -n 5 'gh run list'"]],
		["watch ls", ["watch ls"]],
	] as const) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(processPolls(command), watches);
			assert.match(waitRefusal(command)!, /^Not run: this command watches a running process instead of waiting on it/m);
		});
	}
});

describe("allowed: process checks and logs that do not watch", () => {
	for (const command of [
		"kill -0 $pid && echo alive",
		"ps -p 4242; tail -20 land.log",
		"pgrep -f land.py || ./land.py > land.log 2>&1 &",
		"tail -n 50 land.log",
		"tail -100 land.log | grep -i error",
		"tail -c 200 out.bin",
		"tail -- -f",
		"./land.py > land.log 2>&1 & wait",
		"wait $pid; echo $?",
		// In a background job.
		"(while kill -0 $pid; do sleep 5; done; echo finished > done.txt) &",
		"tail -f land.log > copy.log 2>&1 &",
		"nohup watch -n 60 date > w.log 2>&1 &",
		// A loop with a process check but no sleep, or a sleep loop without one.
		"for p in $(pgrep node); do kill -0 $p && echo $p; done",
		"until curl -s localhost:3000; do sleep 1; done",
		"for i in 1 2 3; do sleep 1; done; ps -p 1",
		// Text, not commands.
		"echo 'while kill -0 $p; do sleep 1; done'",
		"git commit -m 'refuse tail -f and watch'",
		"cat <<'EOF'\nwhile kill -0 1; do sleep 1; done\ntail -f x\nEOF",
		"# watch -n 1 ls",
		"npm run watch -- --help > /dev/null &",
		"gh run watch 1 --exit-status > ci.log 2>&1 &",
	]) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(processPolls(command), []);
			assert.equal(waitRefusal(command), undefined);
		});
	}
});

describe("edge cases across the refusals", () => {
	for (const [command, refused] of [
		["sleep 9", false],
		["sleep 10", true],
		["sleep 9 && sleep 1", true],
		["sleep 4 && make && sleep 5", false],
		["make && sleep 10 && make test", true],
		["(sleep 60; gh run watch 1) &", false],
		["(sleep 60; x) & echo next", false],
		["(sleep 60; x)", true],
		["echo 'sleep 60'", false],
		['echo "sleep 60; gh run watch 1"', false],
		["grep -rn 'sleep 600' .", false],
		["git commit -m \"don't sleep 60\"", false],
		["cat <<'EOF' > s.sh\nsleep 60\ngh run watch 1\nEOF", false],
		["cat <<EOF\nsleep 60\nEOF", false],
		["bash <<'EOF'\nsleep 60\nEOF", false],
		["while true; do gh run view 1; sleep 1; done", true],
		["for i in 1 2; do gh pr view 1; sleep 1; done", true],
		["until gh run view 1 --exit-status; do sleep 1; done &", true],
		["while true; do gh run view 1; sleep 60; done &", false],
	] as const) {
		test(JSON.stringify(command), () => assert.equal(waitRefusal(command) !== undefined, refused));
	}
});

describe("hint", () => {
	test("every refusal says what a background job does in the agent that runs it", () => {
		const hint: WaitHint = { background: "HINT-SENTENCE." };
		for (const command of ["sleep 30", "while true; do gh api x; sleep 5; done &", "tail -f x.log"]) {
			assert.match(waitRefusal(command, hint)!, /HINT-SENTENCE\./);
			assert.doesNotMatch(waitRefusal(command, hint)!, /wakes you with a message/);
			assert.match(waitRefusal(command)!, new RegExp(PI_WAIT_HINT.background.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		}
	});
});

describe("refused: waiting for a file another process writes", () => {
	for (const [command, polls] of [
		// A line in a log.
		["until grep -q DONE build.log; do sleep 3; done", ["grep -q DONE build.log", "sleep 3"]],
		["while ! grep -q 'Listening on' server.log; do sleep 1; done", ["grep -q 'Listening on' server.log", "sleep 1"]],
		["until grep -qE 'passed|failed' out.txt; do sleep 0.5; done && cat out.txt", ["grep -qE 'passed|failed' out.txt", "sleep 0.5"]],
		["until grep -q -e DONE -e FAIL log; do sleep 2; done", ["grep -q -e DONE -e FAIL log", "sleep 2"]],
		["until grep -qe DONE log; do sleep 2; done", ["grep -qe DONE log", "sleep 2"]],
		["until grep --regexp=DONE log; do sleep 2; done", ["grep --regexp=DONE log", "sleep 2"]],
		["until grep -m 1 DONE log; do sleep 2; done", ["grep -m 1 DONE log", "sleep 2"]],
		["until grep -q DONE < log; do sleep 2; done", ["grep -q DONE < log", "sleep 2"]],
		["until rg -q DONE log; do sleep 2; done", ["rg -q DONE log", "sleep 2"]],
		["while true; do grep -q DONE log && break; sleep 3; done", ["grep -q DONE log", "sleep 3"]],
		["for i in $(seq 100); do grep -q DONE log && break; sleep 5; done", ["grep -q DONE log", "sleep 5"]],
		["./build.sh > build.log 2>&1 & until grep -q DONE build.log; do sleep $n; done", ["grep -q DONE build.log", "sleep $n"]],
		["cd repo && until grep -q DONE log; do sleep 1; done && echo ok", ["grep -q DONE log", "sleep 1"]],
		["bash -c 'until grep -q DONE log; do sleep 1; done'", ["grep -q DONE log", "sleep 1"]],
		// A file appearing or filling.
		["until [ -s out ]; do sleep 1; done", ["[ -s out ]", "sleep 1"]],
		["while [ ! -f done.flag ]; do sleep 2; done", ["[ ! -f done.flag ]", "sleep 2"]],
		["until test -f done.flag; do sleep 5; done", ["test -f done.flag", "sleep 5"]],
		["until [[ -s out ]]; do sleep 1; done", ["[[ -s out ]]", "sleep 1"]],
		["until [[ -e a && -e b ]]; do sleep 1; done", ["[[ -e a && -e b ]]", "sleep 1"]],
		["while [[ ! -d dist ]]; do sleep 1; done", ["[[ ! -d dist ]]", "sleep 1"]],
		["until [ out -nt src ]; do sleep 1; done", ["[ out -nt src ]", "sleep 1"]],
	] as const) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(filePolls(command), polls);
			assert.match(waitRefusal(command)!, /^Not run: this command waits for a file another process writes, in a loop that sleeps/m);
		});
	}
});

describe("allowed: file checks that do not wait, service probes", () => {
	for (const command of [
		// Readiness probes of a service.
		"until curl -s localhost:3000; do sleep 1; done",
		"until curl -s localhost:3000/health | grep -q ok; do sleep 1; done",
		"until nc -z localhost 5432; do sleep 1; done",
		"until pg_isready -h localhost; do sleep 1; done",
		"until docker info > /dev/null 2>&1; do sleep 1; done",
		"until [ -S /var/run/docker.sock ]; do sleep 1; done",
		"until redis-cli ping | grep -q PONG; do sleep 1; done",
		// One check, no loop or no sleep.
		"grep -q DONE build.log && echo done",
		"[ -s out ] || ./build.sh > out",
		"[[ -f done.flag ]] && cat result",
		"test -f done.flag",
		"while read -r line; do grep -q \"$line\" known.txt || echo \"$line\"; done < new.txt",
		"for f in *.log; do grep -c ERROR \"$f\"; done",
		"until [ -s out ]; do ./make-out.sh; done",
		// A sleeping loop without a file check.
		"until [ \"$n\" -ge 3 ]; do n=$((n+1)); sleep 1; done",
		"until [[ $x == ready ]]; do sleep 1; x=ready; done",
		"while true; do echo tick | grep -q tick; sleep 1; break; done",
		"until grep; do sleep 1; done",
		// In a background job.
		"(until grep -q DONE build.log; do sleep 3; done; echo done > ready.txt) &",
		"until [ -s out ]; do sleep 1; done > /dev/null 2>&1 &",
		"nohup bash -c 'until test -f flag; do sleep 1; done; ./next.sh' > next.log 2>&1 &",
		// Text, not commands.
		"echo 'until grep -q DONE log; do sleep 3; done'",
		"git commit -m 'refuse until [ -s out ]; do sleep 1; done'",
		"cat <<'EOF'\nuntil grep -q DONE log; do sleep 3; done\nuntil [[ -f x ]]; do sleep 1; done\nEOF",
		"# until test -f flag; do sleep 1; done",
	]) {
		test(JSON.stringify(command), () => {
			assert.deepEqual(filePolls(command), []);
			assert.equal(waitRefusal(command), undefined);
		});
	}

	test("`[[ … ]]` counts as the command `[[` with its expression's words, where it runs", () => {
		const [test1, test2] = commandsIn("until [[ ! -s out && ( $a == b || -e c ) ]]; do sleep 1; done; [[ -f x ]] &").filter((c) => c.name === "[[");
		assert.deepEqual(test1!.args, ["!", "-s", "out", "&&", "(", "$a", "==", "b", "||", "-e", "c", ")"]);
		assert.equal(test1!.loop?.type, "While");
		assert.deepEqual([test2!.text, test2!.background], ["[[ -f x ]]", true]);
	});

	test("the message names the producer as what to wait on and keeps service probes", () => {
		const text = waitRefusal("until grep -q DONE build.log; do sleep 3; done", { background: "HINT." })!;
		assert.match(text, /^Not run: [^\n]*:\n- `grep -q DONE build\.log`\n- `sleep 3`\nWhen the producer dies/);
		assert.match(text, /Wait on the producer itself[^\n]*HINT\. Then read the file once\./);
		assert.match(text, /until nc -z localhost 5432/);
	});
});

describe("an interpreter one-liner that sleeps counts as sleep", () => {
	// The incident of 2026-11-12: CI polled with a Python sleep, which no `sleep` rule saw.
	const incident = `cd repo; until [ "$(gh run view 43268424420 --json status --jq .status 2>/dev/null)" = completed ]; do python3 -c 'import time; time.sleep(50)'; done; gh run view 43268424420 --json conclusion`;
	test("the incident: a foreground wait and a fast gh poll", () => {
		assert.deepEqual(foregroundWaits(incident), ["python3 -c 'import time; time.sleep(50)'"]);
		assert.deepEqual(fastGhPolls(incident).map((p) => p.seconds), [50]);
		assert.match(waitRefusal(incident)!, /one-liner that sleeps/);
	});
	for (const [command, seconds] of [
		["python3 -c 'import time; time.sleep(50)'", 50],
		["python -c 'from time import sleep; sleep(12.5)'", 12.5],
		["python3.12 -Ic 'import time; time.sleep(10)'", 10],
		["/usr/bin/python3 -c 'import time; time.sleep(5); time.sleep(5)'", 10],
		["perl -e 'sleep 30'", 30],
		["perl -E 'sleep(30); say 1'", 30],
		["ruby -e 'sleep 15'", 15],
		["node -e 'setTimeout(() => {}, 20000)'", 20],
		["node --eval 'setTimeout(function () { process.exit(0) }, 60000)'", 60],
		["bun -e 'await Bun.sleep(15000)'", 15],
		["timeout 100 python3 -c 'import time; time.sleep(90)'", 90],
	] as const) {
		test(command, () => {
			const [run] = commandsIn(command).filter((c) => c.name !== "timeout");
			assert.equal(sleptSeconds(run!), seconds);
			assert.deepEqual(foregroundWaits(command), [command]);
		});
	}
	for (const command of [
		// Short, not literal, not a one-liner, or not run in the foreground.
		"python3 -c 'import time; time.sleep(0.5)'",
		"python3 -c 'import time; time.sleep(n)'",
		"node -e 'setTimeout(done, 500)'",
		"python3 -c 'print(sum(range(10)))'",
		"python3 sleep.py 50",
		"python3 -m http.server 8000 &",
		"python3 -c 'import time; time.sleep(50)' > out.log 2>&1 &",
		"perl -ne 'print if /sleep 50/' log",
		"echo 'time.sleep(50)'",
		"node script.js --sleep 50000",
		"rg -n 'time.sleep(50)' src",
		"python3 - <<'PY'\nimport time; time.sleep(50)\nPY",
	]) {
		test(`allowed: ${command}`, () => assert.deepEqual(foregroundWaits(command), []));
	}
	test("a non-literal one-liner sleep still makes a loop a poll", () => {
		assert.equal(filePolls("until [ -s out.json ]; do python3 -c 'import time; time.sleep(t)'; done").length, 2);
		assert.equal(processPolls("while kill -0 $pid; do perl -e 'sleep 1'; done").length, 2);
		assert.deepEqual(filePolls("until curl -s localhost:3000; do python3 -c 'import time; time.sleep(1)'; done"), []);
	});
});

describe("cached parse preserves fresh per-occurrence loop identity", () => {
	test("duplicate bash -c gh poll loops are still refused and never bypass POLL_LIMIT_S by summing sleeps", () => {
		const cmd = "bash -c 'while true; do gh pr list; sleep 35; done' & bash -c 'while true; do gh pr list; sleep 35; done'";
		const polls = fastGhPolls(cmd);
		assert.equal(polls.length, 2);
		assert.deepEqual(polls.map((p) => p.seconds), [35, 35]);
		assert.match(waitRefusal(cmd)!, /polls GitHub in a loop that sleeps under 60s per iteration/);
	});

	test("duplicate bash -c 5s readiness loops do not falsely trigger SLEEP_LIMIT_S", () => {
		const cmd = "bash -c 'until curl -s localhost:3000; do sleep 5; done' && bash -c 'until curl -s localhost:3000; do sleep 5; done'";
		assert.deepEqual(foregroundWaits(cmd), []);
		assert.equal(waitRefusal(cmd), undefined);
	});
});
