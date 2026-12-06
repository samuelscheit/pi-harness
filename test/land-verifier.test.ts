// The land verifier (extensions/land/verifier.ts) on real git repositories, landing with the real
// land tool: coalescing, flake reruns, bisect attribution to the landing's thread, dispatch with its
// fallback, backoff and cap, closing reds, restart resume, the whole suite when idle or at night, push
// mode and the sparse checkout. Commands run for real (small shell scripts); T3 is a fake.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { installGuard, uninstallGuard } from "../extensions/land/guard.ts";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Dispatcher } from "../extensions/land/dispatch.ts";
import { land } from "../extensions/land/land.ts";
import { readReds } from "../extensions/land/ledger.ts";
import { runShell } from "../extensions/lib/process.ts";
import { readState, type VerifierDeps, Verifier } from "../extensions/land/verifier.ts";
import { clone, commit, type Fixture, git, landRepo, write } from "./fixtures/land-repo.ts";

let fixture: Fixture | undefined;
afterEach(() => fixture?.cleanup());

const CHECK = 'test "$(cat "$1/state" 2>/dev/null || echo ok)" = ok || { echo "$1 is $(cat "$1/state")"; exit 1; }';

interface Harness {
	f: Fixture;
	calls: { command: string; sha: string; background: boolean }[];
	sends: { thread: string; message: string }[];
	starts: { project: string; message: string; title: string; base: string; model: string }[];
	t3: { sendOk: boolean; startId: string | undefined; sendThrows?: boolean };
	clock: { now: number; load: number };
	failNextRun: { value: boolean };
	/** Runs before each command (a landing in the middle of a run, a flaky result). */
	onRun: { fn?: (command: string, sha: string) => Promise<void> | void };
	verifier(): Promise<Verifier>;
	/** Commit `files` in a fresh worktree and land it as `thread`; the landed commit. */
	landAs(thread: string, files: Record<string, string>): Promise<string>;
}

function harness(extra: Record<string, unknown> = {}, options: { push?: boolean; files?: Record<string, string> } = {}): Harness {
	const calls: Harness["calls"] = [];
	const sends: Harness["sends"] = [];
	const starts: Harness["starts"] = [];
	const t3: Harness["t3"] = { sendOk: true, startId: "new-thread-1" };
	const clock = { now: new Date(2026, 11, 6, 14, 0).getTime(), load: 0.9 };
	const failNextRun = { value: false };
	const onRun: Harness["onRun"] = {};
	const config = {
		rules: [
			{ match: ["a/**"], run: "sh check.sh a" },
			{ match: ["b/**"], run: "sh check.sh b" },
			{ match: ["flaky/**"], run: "sh flaky.sh" },
		],
		full: ["sh check.sh full"],
		verifier: { idleLoad: 0.5, idleMinutes: 10, fullEveryHours: 24, nightlyHour: 3, fix: { provider: "pi", model: "anthropic/claude-opus-5-5" } },
		...extra,
	};
	const f = landRepo(config, { push: options.push, files: { "check.sh": CHECK, "flaky.sh": "test -f flaked-marker && exit 0; touch flaked-marker; exit 1\n", ...options.files } });
	fixture = f;
	(config.verifier as Record<string, unknown>).worktree = join(f.root, "verifier");
	// The worktree path is per fixture: commit it so the verifier (which reads the target's config) sees it.
	commit(f.main, { ".pi/land.json": JSON.stringify(config) }, "verifier worktree");
	if (options.push) git(f.main, "push", "-q", "origin", "main");
	const dispatch: Dispatcher = {
		send: async (thread, message) => {
			if (t3.sendThrows) throw new Error("T3 went away");
			if (!t3.sendOk) return false;
			sends.push({ thread, message });
			return true;
		},
		start: async (project, message, title, base, fix) => {
			if (!t3.startId) return undefined;
			starts.push({ project, message, title, base, model: `${fix.provider} ${fix.model}` });
			return t3.startId;
		},
		notify: async () => {},
	};
	const deps: VerifierDeps = {
		run: async (command, cwd, { timeoutMs, background }) => {
			if (failNextRun.value) {
				failNextRun.value = false;
				throw new Error("killed: the process died");
			}
			const sha = git(cwd, "rev-parse", "HEAD");
			calls.push({ command, sha, background });
			await onRun.fn?.(command, sha);
			return runShell(command, { cwd, timeoutMs });
		},
		dispatch,
		now: () => clock.now,
		load: () => clock.load,
		log: () => {},
	};
	let n = 0;
	return {
		f,
		calls,
		sends,
		starts,
		t3,
		clock,
		failNextRun,
		onRun,
		async verifier() {
			const v = new Verifier(f.main, deps);
			await v.init();
			return v;
		},
		async landAs(thread, files) {
			const wt = f.worktree(`w${n++}`);
			commit(wt, files, `${thread}: ${Object.keys(files).join(" ")}`);
			const result = await land({ cwd: wt, identity: { thread, session: `session-${thread}` } });
			assert.equal(result.status, "landed");
			return git(f.main, "rev-parse", "main");
		},
	};
}

const common = (h: Harness) => join(h.f.main, ".git");
const tip = (h: Harness) => git(h.f.main, "rev-parse", h.f.remote ? "origin/main" : "main");

describe("verifier", () => {
	test("first start is the baseline; a round coalesces every landing since into one run at the newest commit", async () => {
		const h = harness();
		const v = await h.verifier();
		assert.equal(await v.tick(), "started");
		assert.equal(h.calls.length, 0);
		await h.landAs("T1", { "a/1.txt": "1" });
		await h.landAs("T2", { "b/1.txt": "1" });
		const newest = await h.landAs("T3", { "docs/x.md": "1" });
		assert.equal(await v.tick(), "round");
		assert.deepEqual(
			h.calls.map((c) => [c.command, c.sha, c.background]),
			[
				["sh check.sh a", newest, false],
				["sh check.sh b", newest, false],
			],
		);
		assert.equal(readState(common(h)).verified, newest);
		assert.equal(readState(common(h)).round, undefined);
		assert.equal(await v.tick(), "idle", "nothing moved, the machine is busy");
		assert.equal(h.calls.length, 2);
		assert.deepEqual(readReds(common(h)).open, []);
	});

	test("a red is rerun once, bisected to its landing, sent to the landing's thread with the culprit's diff, and closed by a fix", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		const c1 = await h.landAs("T1", { "a/1.txt": "fine" });
		const c2 = await h.landAs("T2", { "a/state": "bad" });
		const c3 = await h.landAs("T3", { "a/2.txt": "fine" });
		await v.tick();
		const runsOfA = h.calls.filter((c) => c.command === "sh check.sh a").map((c) => c.sha);
		// Twice at the tip (the rerun), the baseline (not known to pass), the bisection (c1 passes,
		// c2 fails), then the confirmation (c2 fails again, c1 passes again).
		assert.deepEqual(runsOfA, [c3, c3, git(h.f.main, "rev-parse", `${c1}~1`), c1, c2, c2, c1]);
		const [red] = readReds(common(h)).open;
		assert.equal(red!.command, "sh check.sh a");
		assert.equal(red!.culprit!.sha, c2);
		assert.equal(red!.culprit!.landing!.thread, "T2");
		assert.equal(red!.culprit!.landing!.session, "session-T2");
		assert.equal(red!.lastGood, c1);
		assert.match(red!.output, /a is bad/);
		assert.deepEqual([red!.dispatch.state, red!.dispatch.thread, red!.dispatch.via], ["sent", "T2", "landing-thread"]);
		const fix = h.sends.find((s) => s.thread === "T2")!;
		assert.match(fix.message, /found main red since .*which your landing brought.*: `sh check\.sh a` fails at /);
		assert.match(fix.message, /never revert/);
		assert.match(fix.message, /a is bad/);
		assert.match(fix.message, /\+\+\+ b\/a\/state/);
		assert.deepEqual(
			h.sends.map((s) => s.thread),
			["T2"],
			"only the landing's thread hears of it (no orchestrator thread)",
		);
		assert.equal(git(v.worktree, "rev-parse", "HEAD"), c3, "the checkout is back at the tip after bisecting");

		// Another landing elsewhere: the open red runs again, stays open, is not sent twice.
		const c4 = await h.landAs("T4", { "b/1.txt": "1" });
		await v.tick();
		assert.equal(h.sends.filter((s) => s.thread === "T2").length, 1);
		assert.equal(readReds(common(h)).open[0]!.lastSeen, c4);

		// The fix forward closes it.
		const fixed = await h.landAs("T2", { "a/state": "ok" });
		await v.tick();
		assert.deepEqual(readReds(common(h)).open, []);
		const closed = readReds(common(h)).closed.at(-1)!;
		assert.equal(closed.closed!.sha, fixed);
		assert.equal(h.sends.length, 1);
		assert.equal(readState(common(h)).passedAt["sh check.sh a"], fixed);
	});

	test("a failure that passes on the rerun is a flake: recorded, no red", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "flaky/x": "1" });
		await v.tick();
		assert.equal(h.calls.filter((c) => c.command === "sh flaky.sh").length, 2);
		assert.deepEqual(readReds(common(h)).open, []);
		assert.equal(readState(common(h)).flakes.length, 1);
		assert.equal(h.sends.length, 0);
	});

	test("a landing thread that cannot receive gets a new thread in the project instead, on the configured fix model", async () => {
		const h = harness();
		h.t3.sendOk = false;
		const v = await h.verifier();
		await v.tick();
		await h.landAs("gone-thread", { "a/state": "bad" });
		await v.tick();
		assert.equal(h.starts.length, 1);
		assert.equal(h.starts[0]!.project, realpathSync(h.f.main));
		assert.equal(h.starts[0]!.base, "main");
		assert.match(h.starts[0]!.message, /gone-thread, could not take this request/);
		assert.match(h.starts[0]!.title, /^Fix red main: sh check\.sh a/);
		assert.equal(h.starts[0]!.model, "pi anthropic/claude-opus-5-5");
		assert.deepEqual(
			[readReds(common(h)).open[0]!.dispatch.via, readReds(common(h)).open[0]!.dispatch.thread],
			["new-thread", "new-thread-1"],
		);
		// Later rounds never start another thread for the same red.
		await h.landAs("T5", { "a/x": "1" });
		await v.tick();
		assert.equal(h.starts.length, 1);
	});

	test("while T3 refuses, the fix request backs off up to an hour, for as long as it takes, and goes out once T3 takes it", async () => {
		const h = harness();
		h.t3.sendOk = false;
		h.t3.startId = undefined;
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/state": "bad" });
		await v.tick();
		const dispatch = () => readReds(common(h)).open[0]!.dispatch;
		assert.deepEqual([dispatch().state, dispatch().attempts, dispatch().nextAt - h.clock.now], ["pending", 1, 30_000]);
		await v.tick(); // within the backoff: not tried again
		assert.equal(dispatch().attempts, 1);
		h.clock.now += 31_000;
		await v.tick();
		assert.deepEqual([dispatch().attempts, dispatch().nextAt - h.clock.now], [2, 60_000]);
		h.t3.sendOk = true;
		h.clock.now += 61_000;
		assert.equal(await v.tick(), "idle");
		assert.deepEqual([dispatch().state, dispatch().thread], ["sent", "T1"]);
		assert.equal(h.sends.filter((s) => s.thread === "T1").length, 1);

		// A red T3 refuses for hours (a long T3 outage): never given up, retried hourly.
		h.t3.sendOk = false;
		await h.landAs("T2", { "b/state": "bad" });
		await v.tick();
		for (let i = 0; i < 9; i++) {
			h.clock.now += 3_600_000;
			await v.tick();
		}
		const red = () => readReds(common(h)).open.find((r) => r.command === "sh check.sh b")!;
		assert.deepEqual([red().dispatch.state, red().dispatch.attempts, red().dispatch.nextAt - h.clock.now], ["pending", 10, 3_600_000]);
		h.t3.sendOk = true;
		h.clock.now += 3_600_000;
		await v.tick();
		assert.deepEqual([red().dispatch.state, red().dispatch.thread], ["sent", "T2"]);
	});

	test("a fix request for a red closed before it could be sent is dropped", async () => {
		const h = harness();
		h.t3.sendOk = false;
		h.t3.startId = undefined;
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/state": "bad" });
		await v.tick();
		await h.landAs("T1", { "a/state": "ok" });
		await v.tick();
		h.t3.sendOk = true;
		h.clock.now += 3_600_000;
		await v.tick();
		assert.equal(h.sends.filter((s) => s.thread === "T1").length, 0);
		assert.deepEqual(readReds(common(h)).open, []);
	});

	test("restart: a round killed midway runs again in a new process, and a red is opened and sent once", async () => {
		const h = harness();
		const first = await h.verifier();
		await first.tick();
		const before = readState(common(h)).verified;
		await h.landAs("T1", { "a/state": "bad" });
		h.failNextRun.value = true;
		await assert.rejects(first.tick(), /killed/);
		assert.equal(readState(common(h)).verified, before, "the round did not finish");
		assert.ok(readState(common(h)).round, "the round in progress is on disk");

		// Killed after the red was opened, while sending it.
		h.t3.sendThrows = true;
		const second = await h.verifier();
		await assert.rejects(second.tick(), /T3 went away/);
		assert.equal(readReds(common(h)).open.length, 1);

		h.t3.sendThrows = false;
		const third = await h.verifier();
		await third.tick();
		assert.equal(readReds(common(h)).open.length, 1);
		assert.equal(h.sends.filter((s) => s.thread === "T1").length, 1);
		assert.equal(readState(common(h)).verified, tip(h));
		assert.equal(readState(common(h)).round, undefined);
	});

	test("a red that fails before the verified range has no culprit and goes to a new thread", async () => {
		const h = harness({}, { files: { "a/state": "bad" } });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/other.txt": "innocent" });
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.equal(red!.culprit, null);
		assert.equal(red!.lastGood, null);
		assert.equal(h.sends.filter((s) => s.thread === "T1").length, 0, "the innocent landing is not blamed");
		assert.equal(h.starts.length, 1);
		assert.match(h.starts[0]!.message, /with no culprit: it already failed before the commits the verifier checked/);
	});

	test("the whole suite runs in the background once the machine has been idle long enough, then not again for a day", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		const fulls = () => h.calls.filter((c) => c.command === "sh check.sh full");
		assert.equal(await v.tick(), "idle");
		h.clock.load = 0.1;
		assert.equal(await v.tick(), "idle", "idle only just began");
		h.clock.now += 5 * 60_000;
		assert.equal(await v.tick(), "idle");
		h.clock.load = 0.8; // busy again: idleness starts over
		await v.tick();
		h.clock.load = 0.1;
		await v.tick();
		h.clock.now += 11 * 60_000;
		assert.equal(await v.tick(), "full");
		assert.deepEqual(
			fulls().map((c) => c.background),
			[true],
		);
		assert.equal(readState(common(h)).full?.ok, true);
		h.clock.now += 60 * 60_000;
		assert.equal(await v.tick(), "idle", "not due again within a day");
		// A day later at night, busy or not.
		h.clock.load = 0.9;
		h.clock.now = new Date(2026, 11, 8, 3, 30).getTime();
		assert.equal(await v.tick(), "full");
		assert.equal(fulls().length, 2);
	});

	test("a red of the whole suite is bisected from the last full run and rechecked when idle on a newer commit", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		h.clock.load = 0.1;
		await v.tick();
		h.clock.now += 11 * 60_000;
		assert.equal(await v.tick(), "full");
		const breaker = await h.landAs("T9", { "full/state": "bad" });
		await h.landAs("T10", { "docs/y.md": "1" });
		await v.tick(); // the round: no affected command for full/ or docs/
		h.clock.now += 25 * 3_600_000;
		assert.equal(await v.tick(), "full");
		const [red] = readReds(common(h)).open;
		assert.equal(red!.kind, "full");
		assert.equal(red!.culprit!.sha, breaker);
		assert.equal(red!.culprit!.landing!.thread, "T9");
		// Not every tick reruns it; a newer commit does, when quiet.
		const count = h.calls.length;
		assert.equal(await v.tick(), "idle");
		assert.equal(h.calls.length, count);
		await h.landAs("T9", { "full/state": "ok" });
		await v.tick(); // round
		assert.equal(await v.tick(), "full");
		assert.deepEqual(readReds(common(h)).open, []);
	});

	test("push mode: the verifier fetches the remote and verifies what anyone pushed", async () => {
		const h = harness({ mode: "push" }, { push: true });
		const v = await h.verifier();
		await v.tick();
		const elsewhere = clone(h.f, "elsewhere");
		commit(elsewhere, { "a/state": "bad" }, "pushed by hand");
		git(elsewhere, "push", "-q", "origin", "main");
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.equal(red!.culprit!.subject, "pushed by hand");
		assert.equal(red!.culprit!.landing, undefined, "no landing record: a new thread gets it");
		assert.equal(h.starts[0]!.base, "origin/main");
	});

	test("setup runs once when the checkout is made, prepare at every commit; a failing prepare is one red that blocks the round", async () => {
		const h = harness({}, { files: { "prepare.sh": 'test "$(cat a/state 2>/dev/null)" != broken-gen || { echo gen failed; exit 1; }\necho >> ../prepared.log\n' } });
		const config = JSON.parse(git(h.f.main, "show", "main:.pi/land.json"));
		config.verifier.setup = "echo >> ../setup.log";
		config.verifier.prepare = "sh prepare.sh";
		commit(h.f.main, { ".pi/land.json": JSON.stringify(config) }, "setup and prepare");
		const v = await h.verifier();
		await v.tick();
		const c1 = await h.landAs("T1", { "a/x": "1" });
		await v.tick();
		const log = (name: string) => readFileSync(join(v.worktree, "..", name), "utf8").split("\n").length - 1;
		assert.equal(log("setup.log"), 1);
		assert.equal(log("prepared.log"), 1);
		await h.landAs("T2", { "a/state": "broken-gen" });
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.deepEqual([red!.key, red!.command], ["verifier.prepare", "sh prepare.sh"]);
		assert.equal(red!.culprit!.landing!.thread, "T2");
		assert.match(red!.output, /gen failed/);
		assert.equal(red!.lastGood, c1);
		assert.equal(log("setup.log"), 1, "setup ran once");
		assert.equal(h.calls.filter((c) => c.command === "sh check.sh a" && c.sha !== c1).length, 0, "no command ran where prepare failed");
		assert.equal(readState(common(h)).verified, c1, "the round waits");
		assert.equal(await v.tick(), "blocked", "and is not retried until the target moves");
		const fixed = await h.landAs("T2", { "a/state": "ok" });
		assert.equal(await v.tick(), "round");
		assert.deepEqual(readReds(common(h)).open, []);
		assert.equal(readState(common(h)).verified, fixed);
	});

	test("the verifier's checkout is sparse like the main checkout", async () => {
		const h = harness({}, { files: { "a/x": "1", "b/x": "1" } });
		git(h.f.main, "sparse-checkout", "set", "--cone", "a", ".pi");
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/y": "1" });
		await v.tick();
		assert.ok(existsSync(join(v.worktree, "a", "x")));
		assert.equal(existsSync(join(v.worktree, "b", "x")), false);
		assert.equal(readFileSync(join(v.worktree, "a", "y"), "utf8"), "1");
	});
});

describe("verifier: hardening (review 06.12.2026)", () => {
	test("an open red that fails the same way runs once per round, not twice", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/state": "bad" });
		await v.tick();
		const c2 = await h.landAs("T2", { "b/x": "1" });
		await v.tick();
		assert.equal(h.calls.filter((c) => c.command === "sh check.sh a" && c.sha === c2).length, 1);
	});

	test("a bisection that does not reproduce (a flaky step) blames nobody and says so", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		const c1 = await h.landAs("T1", { "a/1.txt": "fine" });
		await h.landAs("T2", { "a/state": "bad" });
		let flaked = false;
		h.onRun.fn = (command, sha) => {
			// One spurious failure at c1: the untracked file is gone after the next checkout (git clean).
			if (command === "sh check.sh a" && sha === c1 && !flaked) {
				flaked = true;
				writeFileSync(join(v.worktree, "a", "state"), "flaky");
			}
		};
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.equal(red!.culprit, null);
		assert.match(red!.note!, /did not reproduce/);
		assert.equal(h.sends.filter((s) => s.thread === "T1").length, 0, "T1 is not blamed for a flake");
		assert.equal(h.starts.length, 1);
		assert.match(h.starts[0]!.message, /did not reproduce/);
	});

	test("the whole suite yields to a round when the target moves, then finishes the remaining commands", async () => {
		const h = harness({ full: ["sh check.sh full", "sh check.sh full2"] });
		const v = await h.verifier();
		await v.tick();
		let landed = false;
		h.onRun.fn = async (command) => {
			if (command === "sh check.sh full" && !landed) {
				landed = true;
				await h.landAs("T7", { "a/x": "1" });
			}
		};
		h.clock.now = new Date(2026, 11, 7, 3, 30).getTime(); // night
		assert.equal(await v.tick(), "full");
		assert.deepEqual(readState(common(h)).fullCycle?.done, ["sh check.sh full"]);
		assert.equal(h.calls.filter((c) => c.command === "sh check.sh full2").length, 0, "yielded before the next command");
		assert.equal(await v.tick(), "round");
		assert.equal(await v.tick(), "full");
		assert.deepEqual(
			["sh check.sh full", "sh check.sh full2"].map((command) => h.calls.filter((c) => c.command === command).length),
			[1, 1],
		);
		assert.equal(readState(common(h)).fullCycle, undefined);
		assert.equal(readState(common(h)).full?.sha, tip(h));
	});

	test("a culprit committed to main without land is named as such and gets one fix thread", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		commit(h.f.main, { "a/state": "bad" }, "a direct commit on main");
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.match(red!.culprit!.unlanded!, /main moved without `land`: "commit: a direct commit on main"/);
		assert.equal(h.sends.length, 0);
		assert.equal(h.starts.length, 1);
		assert.match(h.starts[0]!.message, /without `land`/);
		await h.landAs("T2", { "a/y": "1" });
		await v.tick();
		assert.equal(h.starts.length, 1, "one thread per red, not one per landing");
	});

	test("an invalid .pi/land.json on the target is a red of its own that blocks the rounds until it is fixed", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { ".pi/land.json": "{ not json" });
		await v.tick();
		const config = readReds(common(h)).open.find((red) => red.key === ".pi/land.json")!;
		assert.equal(config.culprit!.landing!.thread, "T1");
		assert.match(h.sends.find((s) => s.thread === "T1")!.message, /not JSON/);
		// Blocked: what lands meanwhile is checked once the configuration is fixed.
		const broke = await h.landAs("T2", { "a/state": "bad" });
		await v.tick();
		assert.equal(readReds(common(h)).open.some((red) => red.command === "sh check.sh a"), false);
		await h.landAs("T1", { ".pi/land.json": git(h.f.main, "show", "main~2:.pi/land.json") });
		await v.tick();
		assert.equal(readReds(common(h)).open.some((red) => red.key === ".pi/land.json"), false);
		const red = readReds(common(h)).open.find((r) => r.command === "sh check.sh a")!;
		assert.equal(red.culprit!.sha, broke);
	});
});

describe("guard and recovery (re-review 06.12.2026)", () => {
	test("the guard refuses a direct commit on main, lets land through, and routes a LAND_DIRECT culprit's red to its thread", async () => {
		const h = harness();
		assert.match(await installGuard(h.f.main, "main"), /guard installed/);
		const before = git(h.f.main, "rev-parse", "main");
		write(h.f.main, { "a/state": "bad" });
		git(h.f.main, "add", "a/state");
		assert.throws(() => git(h.f.main, "commit", "-qm", "straight onto main"), /moves only with `land`/);
		assert.equal(git(h.f.main, "rev-parse", "main"), before);
		git(h.f.main, "reset", "-q", "a/state");
		rmSync(join(h.f.main, "a", "state"));
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/x": "1" }); // land passes the guard
		await v.tick();
		// On purpose, from a thread: allowed, logged, and the fix request goes there.
		write(h.f.main, { "a/state": "bad" });
		git(h.f.main, "add", "a/state");
		execFileSync("git", ["-C", h.f.main, "commit", "-qm", "on purpose"], { env: { ...process.env, LAND_DIRECT: "1", T3CODE_THREAD_ID: "T-direct" } });
		await v.tick();
		const [red] = readReds(common(h)).open;
		assert.match(red!.culprit!.unlanded!, /moved directly \(LAND_DIRECT\)/);
		assert.equal(h.sends.filter((s) => s.thread === "T-direct").length, 1);
		assert.equal(h.starts.length, 0);
		await uninstallGuard(h.f.main);
		assert.equal(existsSync(join(h.f.main, ".git", "hooks", "reference-transaction")), false);
	});

	test("a command killed because the verifier stops opens no red", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", { "a/state": "bad" });
		h.onRun.fn = () => {
			throw new Error("stopped");
		};
		await assert.rejects(v.tick(), /stopped/);
		assert.deepEqual(readReds(common(h)).open, []);
		h.onRun.fn = undefined;
		await v.tick();
		assert.equal(readReds(common(h)).open.length, 1, "the restarted round finds it");
	});

	test("the verifier's tick repairs a move a killed landing left, without waiting for the next landing", async () => {
		const h = harness();
		const v = await h.verifier();
		await v.tick();
		const common_ = common(h);
		const from = git(h.f.main, "rev-parse", "main");
		const wt = h.f.worktree("killed");
		commit(wt, { "a/x": "1" });
		const to = git(wt, "rev-parse", "HEAD");
		// What a land killed right after the compare-and-swap leaves: ref moved, index and files old,
		// the journal, and index.lock holding a dead holder's line.
		const holder = `999999\t\tdead\n`;
		git(h.f.main, "update-ref", "refs/heads/main", to, from);
		writeFileSync(join(common_, "land-move.json"), JSON.stringify({ holder, branch: "main", path: h.f.main, gitDir: common_, from, to, scratch: join(common_, "index.land-dead") }));
		writeFileSync(join(common_, "index.lock"), holder);
		await v.tick();
		assert.equal(git(h.f.main, "status", "--porcelain"), "");
		assert.equal(readFileSync(join(h.f.main, "a", "x"), "utf8"), "1");
		assert.equal(existsSync(join(common_, "index.lock")), false);
		assert.equal(existsSync(join(common_, "land-move.json")), false);
	});
});
