// Re-review of the landing system's fixes (446495cf2d, cee6b4c401; 06.12.2026). Each test shows a
// defect still there: real git repositories, real commands, a fake T3. All of them fail on cee6b4c401.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Dispatcher } from "../extensions/land/dispatch.ts";
import { land } from "../extensions/land/land.ts";
import { readReds } from "../extensions/land/ledger.ts";
import { testChanged } from "../extensions/land/test-changed.ts";
import { type VerifierDeps, Verifier } from "../extensions/land/verifier.ts";
import { runShell } from "../extensions/lib/process.ts";
import { askedAbout, commit, type Fixture, git, landRepo, write } from "./fixtures/land-repo.ts";

let fixture: Fixture | undefined;
afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

const LAND = resolve(import.meta.dirname, "../extensions/land/land.ts");

/**
 * Land `wt` in a child process that is SIGKILLed (a T3 restart, an OOM kill) from the main ref's
 * reference-transaction hook: in state `prepared` (files and private index moved, ref not yet
 * swapped; the hook then aborts the swap) or `committed` (ref swapped, index not yet renamed).
 */
function landKilledAt(f: Fixture, wt: string, state: "prepared" | "committed"): void {
	const hook = join(f.main, ".git", "hooks", "reference-transaction");
	mkdirSync(join(f.main, ".git", "hooks"), { recursive: true });
	writeFileSync(hook, `#!/bin/sh\n[ "$1" = "${state}" ] || exit 0\ngrep -q ' refs/heads/main$' || exit 0\nkill -9 "$LAND_PID"\nexit ${state === "prepared" ? 1 : 0}\n`);
	chmodSync(hook, 0o755);
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", `process.env.LAND_PID = String(process.pid); const { land } = await import(${JSON.stringify(LAND)}); await land({ cwd: ${JSON.stringify(wt)} });`], {
		encoding: "utf8",
	});
	assert.equal(child.signal, "SIGKILL", `the land process was to be killed mid-move: ${child.stderr}`);
	execFileSync("rm", [hook]);
}

describe("land: a land process killed in the middle of the move", () => {
	for (const state of ["prepared", "committed"] as const)
		test(`P1: killed at ${state}: the next landing finishes or undoes the move, then lands; the checkout ends consistent and unlocked`, async () => {
			const f = (fixture = landRepo({}, { files: { "a.txt": "old\n", "gone.txt": "g\n" } }));
			write(f.main, { "local.txt": "someone's uncommitted work\n" });
			const wt = f.worktree("feature");
			commit(wt, { "a.txt": "new\n", "added.txt": "added\n" });
			git(wt, "rm", "-q", "gone.txt");
			git(wt, "commit", "-qm", "remove gone.txt");
			const landing = git(wt, "rev-parse", "HEAD");
			landKilledAt(f, wt, state);
			// No consistent state exists at either kill point (files, index and ref cannot move at once):
			// the journal and the holder line in index.lock let the next move repair it.
			assert.ok(existsSync(join(f.main, ".git", "land-move.json")), "the move's journal is left");

			const wt2 = f.worktree("second");
			commit(wt2, { "b.txt": "b\n" });
			const next = await land({ cwd: wt2 });
			assert.equal(next.status, "landed", JSON.stringify(next).slice(0, 300));
			assert.match(JSON.stringify(next), state === "committed" ? /finished the interrupted move/ : /undid the interrupted move/);
			assert.equal(git(f.main, "status", "--porcelain"), "?? local.txt");
			assert.equal(existsSync(join(f.main, ".git", "index.lock")), false);
			assert.equal(existsSync(join(f.main, ".git", "land-move.json")), false);
			assert.equal(readFileSync(join(f.main, "b.txt"), "utf8"), "b\n");
			const landed = state === "committed";
			assert.equal(git(f.main, "branch", "--contains", landing, "--list", "main") !== "", landed);
			assert.equal(readFileSync(join(f.main, "a.txt"), "utf8"), landed ? "new\n" : "old\n");
			assert.equal(existsSync(join(f.main, "added.txt")), landed);
			assert.equal(existsSync(join(f.main, "gone.txt")), !landed);
		});
});

describe("land: the main checkout's files", () => {
	test("P2: stale stat info in the main checkout's index (a file touched, same content) refuses the landing as an uncommitted change", async () => {
		const f = (fixture = landRepo({}, { files: { "a.txt": "old\n" } }));
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "new\n" });
		const later = new Date(Date.now() + 5_000);
		utimesSync(join(f.main, "a.txt"), later, later); // a formatter or build rewrote it unchanged
		const result = await land({ cwd: wt });
		assert.equal(result.status, "landed", JSON.stringify(result).slice(0, 300));
	});

	test("P2: an ignored directory where the landing adds a tracked file is deleted with its backup", async () => {
		const f = (fixture = landRepo({}, { files: { ".gitignore": "out/\n" } }));
		mkdirSync(join(f.main, "out"));
		writeFileSync(join(f.main, "out", "data.bin"), "precious\n");
		const wt = f.worktree("feature");
		commit(wt, { out: "now a file\n" });
		assert.equal((await land({ cwd: wt })).status, "landed");
		const found = execFileSync("find", [f.main, "-name", "*data.bin*"], { encoding: "utf8" }).trim();
		assert.notEqual(found, "", "out/data.bin and the out/data.bin.land-backup-… it was renamed to are both gone");
	});

	test("P2: an ignored file where the landing adds a directory is deleted without a backup", async () => {
		const f = (fixture = landRepo({}, { files: { ".gitignore": "local\n" } }));
		writeFileSync(join(f.main, "local"), "my notes\n");
		const wt = f.worktree("feature");
		mkdirSync(join(wt, "local"));
		writeFileSync(join(wt, "local", "README"), "r\n");
		git(wt, "add", "-f", "local/README");
		git(wt, "commit", "-qm", "a folder named local");
		assert.equal((await land({ cwd: wt })).status, "landed");
		const found = execFileSync("find", [f.main, "-maxdepth", "1", "-name", "local*", "-type", "f"], { encoding: "utf8" }).trim();
		assert.notEqual(found, "", "the ignored file `local` is gone, no local.land-backup-…");
	});
});

// ---------------------------------------------------------------------------------------------
// The verifier

interface Harness {
	f: Fixture;
	sends: { thread: string; message: string }[];
	starts: { message: string }[];
	announced: string[];
	verifier(): Promise<Verifier>;
	landAs(thread: string, change: (wt: string) => void): Promise<string>;
}

const scripts = {
	// Fails naming the line of a/x.txt that says bad, like a compiler (`file:line: error: …`).
	"lines.sh": 'n=$(grep -n bad a/x.txt | cut -d: -f1 | head -1); [ -z "$n" ] && exit 0; echo "a/x.txt:$n: error: bad value"; exit 1\n',
	// Fails naming the file by its absolute path, like most test runners' stack traces. The fixture
	// lives in the temp dir, which signature.ts blanks; live checkouts do not (~/.pi/agent/land/<repo>/worktree
	// for the verifier, ~/.t3/worktrees/… for agents): the path is mapped to such a home path.
	"abs.sh": 'grep -q bad a/x.txt || exit 0; echo "$(pwd | sed "s|.*/land-test-[^/]*/|/Users/me/|")/a/x.txt: error: bad value"; exit 1\n',
	// A failing server test: what fails is stable, its ephemeral port is not.
	"port.sh": 'grep -q bad a/x.txt || exit 0; echo "a/x.txt is bad"; echo "Error: connect ECONNREFUSED 127.0.0.1:$$"; exit 1\n',
	// Fails naming every bad flag (a type checker's error per use).
	"many.sh": 'fail=0; for f in m/*.flag; do grep -q bad "$f" && { echo "error: $f is bad"; fail=1; }; done; exit $fail\n',
	// A package's tests given files (like `test-affected.sh --files {files}`): a file's package is its folder.
	"pkg.sh": 'for f; do d=$(dirname "$f"); grep -rq bad "$d" && { echo "test $d::suite ... FAILED"; exit 1; }; done; exit 0\n',
	// A linter given files.
	"lint.sh": 'for f; do grep -q bad "$f" && { echo "$f is bad"; exit 1; }; done; exit 0\n',
	"multi.sh": 'fail=0; for f in m/*.flag; do grep -q bad "$f" && { echo "$f is bad"; fail=1; }; done; exit $fail\n',
	"check.sh": 'grep -rq bad "$1" && { echo "$1 is bad"; exit 1; }; exit 0\n',
};

function harness(rules: unknown[], files: Record<string, string> = {}, verifier: Record<string, unknown> = {}): Harness {
	const sends: Harness["sends"] = [];
	const starts: Harness["starts"] = [];
	const announced: string[] = [];
	const config = { rules, verifier: { ...verifier } as Record<string, unknown> };
	const f = (fixture = landRepo(config, { files: { ...scripts, ...files } }));
	config.verifier.worktree = join(f.root, "verifier");
	commit(f.main, { ".pi/land.json": JSON.stringify(config) }, "verifier worktree");
	const dispatch: Dispatcher = {
		send: async (thread, message) => (sends.push({ thread, message }), "sent"),
		start: async (_project, message) => (starts.push({ message }), `new-${starts.length}`),
		notify: async (_title, text) => void announced.push(text),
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
		announced,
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
const reds = (h: Harness) => readReds(join(h.f.main, ".git"));
/** The fix requests naming `thread`'s landing as a red's cause (the fix thread's start and the sends to it). */
const asked = (h: Harness, thread: string) => askedAbout([...h.starts, ...h.sends], thread);

describe("verifier: failure signatures", () => {
	test("P1: a landing that only shifts the line of an open red's error closes it as fixed and reopens it without culprit (a new fix thread)", async () => {
		const h = harness([{ match: ["a/**"], run: "sh lines.sh" }], { "a/x.txt": "ok\n" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "a/x.txt": "ok\nbad\n" }));
		await v.tick();
		assert.equal(asked(h, "T1"), 1);
		// T2 adds a header line: T1's error moves from line 2 to line 3, nothing else changes.
		await h.landAs("T2", put({ "a/x.txt": "header\nok\nbad\n" }));
		await v.tick();
		assert.deepEqual(
			{ toT1: asked(h, "T1"), toT2: asked(h, "T2"), newThreads: h.starts.length, open: reds(h).open.length, closed: reds(h).closed.length, green: h.announced.filter((a) => a.startsWith("GREEN")).length },
			{ toT1: 1, toT2: 0, newThreads: 1, open: 1, closed: 0, green: 0 },
			"the line number is part of the signature: T1's red closes as fixed (GREEN) and a new one opens for the same breakage",
		);
	});

	test("P1: test_changed calls an open red the agent's own when the output names the checkout's path", async () => {
		const h = harness([{ match: ["a/**"], run: "sh abs.sh" }], { "a/x.txt": "ok\n", "a/y.txt": "ok\n" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "a/x.txt": "bad\n" }));
		await v.tick();
		assert.equal(reds(h).open.length, 1);
		const wt = h.f.worktree("t2-check");
		commit(wt, { "a/y.txt": "fine\n" });
		const own = await testChanged({ cwd: wt });
		assert.deepEqual(
			own.results.map((r) => [r.ok, r.knownRed]),
			[[false, true]],
			"the verifier's checkout path is in the red's signature, the agent's worktree path in its own: never equal, so 'Fix these before landing'",
		);
	});

	test("P1: a failure line that differs on every run (an ephemeral port) closes and reopens the red every round, re-sending its fix request", async () => {
		const h = harness([{ match: ["a/**"], run: "sh port.sh" }, { match: ["b/**"], run: "sh check.sh b" }], { "a/x.txt": "ok\n", "b/y.txt": "ok\n" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "a/x.txt": "bad\n" }));
		await v.tick();
		assert.equal(asked(h, "T1"), 1);
		await h.landAs("T2", put({ "b/y.txt": "fine\n" }));
		await v.tick();
		await h.landAs("T3", put({ "b/y.txt": "fine again\n" }));
		await v.tick();
		assert.deepEqual(
			{ toT1: asked(h, "T1"), open: reds(h).open.length, closed: reds(h).closed.length, green: h.announced.filter((a) => a.startsWith("GREEN")).length },
			{ toT1: 1, open: 1, closed: 0, green: 0 },
		);
	});

	test("P2: past 50 signature lines a new breakage pushes an open red's lines out: it closes as fixed and its culprit is asked again", async () => {
		const flags = (prefix: string, n: number, value: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m/${prefix}${String(i).padStart(2, "0")}.flag`, value]));
		const h = harness([{ match: ["m/**"], run: "sh many.sh" }], { ...flags("a", 50, "ok"), ...flags("z", 60, "ok") });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put(flags("z", 60, "bad")));
		await v.tick();
		assert.equal(asked(h, "T1"), 1);
		await h.landAs("T2", put(flags("a", 50, "bad")));
		await v.tick();
		assert.deepEqual({ toT1: asked(h, "T1"), toT2: asked(h, "T2"), closed: reds(h).closed.length }, { toT1: 1, toT2: 1, closed: 0 });
	});
});

describe("verifier: items", () => {
	test("P1: {files} items of a package-level command: an innocent landing touching another file of a red package gets the blame or a new thread", async () => {
		const h = harness([{ match: ["d/**"], run: "sh pkg.sh {files}" }], { "d/A/x": "ok", "d/A/y": "ok" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "d/A/x": "bad" }));
		await v.tick();
		assert.equal(asked(h, "T1"), 1);
		await h.landAs("T2", put({ "d/A/y": "fine" })); // an existing file of the red package
		await v.tick();
		await h.landAs("T3", put({ "d/A/new": "fine" })); // a new file there
		await v.tick();
		// Without `"items": true` the rule is one unit: the red is the template's, the same failure of
		// another file set is known, nobody else is blamed.
		assert.deepEqual(
			{ toT2: asked(h, "T2"), toT3: asked(h, "T3"), newThreads: h.starts.length, open: reds(h).open.map((r) => r.key) },
			{ toT2: 0, toT3: 0, newThreads: 1, open: ["sh pkg.sh {files}"] },
		);
	});

	test("P1: a failing verifier.prepare fails every item of every command: one red and one new thread each", async () => {
		const h = harness([{ match: ["c/**"], run: "sh lint.sh {files}" }], { "c/x": "ok", "c/y": "ok", "c/z": "ok" }, { prepare: "test -x /nonexistent/codegen-tool" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "c/x": "1", "c/y": "1", "c/z": "1" }));
		await v.tick();
		assert.deepEqual({ open: reds(h).open.length, newThreads: h.starts.length }, { open: 1, newThreads: 1 }, "the environment's one failure (prepare) became a red per item");
	});

	test("P1: a capture's folder that a landing deletes (`cd tools/{tool}`) opens a red asking for it back", async () => {
		const h = harness([{ match: ["tools/{tool}/**"], run: "cd tools/{tool} && test -f package.json" }], { "tools/x/package.json": "{}", "tools/y/package.json": "{}" });
		const v = await h.verifier();
		await v.tick();
		const wt = h.f.worktree("delete-check");
		git(wt, "rm", "-rq", "tools/x");
		const own = await testChanged({ cwd: wt });
		await h.landAs("T1", (w) => git(w, "rm", "-rq", "tools/x"));
		await v.tick();
		assert.deepEqual({ testChanged: own.results.filter((r) => !r.ok).map((r) => r.command), reds: reds(h).open.map((r) => r.command) }, { testChanged: [], reds: [] });
	});

	test("P1: a landing that breaks a Cargo.toml stops the verifier ({crates}: cargo metadata throws every tick); no red, nobody told", async () => {
		const crate = (name: string, deps = "") => ({ [`rust/${name}/Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${deps}`, [`rust/${name}/src/lib.rs`]: "" });
		const h = harness([{ match: ["rust/**"], cargo: "rust", run: "cd rust && echo {crates}" }], {
			"rust/Cargo.toml": '[workspace]\nmembers = ["base", "top"]\nresolver = "2"\n',
			...crate("base"),
			...crate("top", '[dependencies]\nbase = { path = "../base" }\n'),
		});
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T1", put({ "rust/base/Cargo.toml": "[package\nname = " }));
		let error: unknown;
		try {
			await v.tick();
		} catch (e) {
			error = e;
		}
		assert.deepEqual(
			{ threw: error ? String(error).slice(0, 80) : null, toT1: asked(h, "T1") },
			{ threw: null, toT1: 1 },
			"the round throws before it runs anything: `verified` never advances, every later landing goes unverified",
		);
	});
});

describe("verifier: requests", () => {
	test("P1: a culprit committed without land that breaks two commands starts two fix threads for one commit", async () => {
		const h = harness([{ match: ["m/**"], run: ["sh multi.sh", "sh multi.sh # types"] }], { "m/1.flag": "ok" });
		const v = await h.verifier();
		await v.tick();
		commit(h.f.main, { "m/1.flag": "bad" }, "a direct commit on main");
		await v.tick();
		assert.equal(h.starts.length, 1, "one culprit, one thread (requests are grouped by culprit only when it has a landing thread)");
	});
});

describe("land + verifier: first-parent history", () => {
	test("P2: a branch that merged main fast-forwards main onto its own first-parent line; the verifier then blames it for another landing's break", async () => {
		const h = harness([{ match: ["m/**"], run: "sh multi.sh" }], { "m/0.flag": "ok", "m/1.flag": "ok" });
		const v = await h.verifier();
		await v.tick();
		await h.landAs("T0", put({ "m/0.flag": "fine" }));
		await v.tick(); // passes: a known good point
		const a = h.f.worktree("agent-a");
		commit(a, { "m/a.flag": "ok" }, "A's innocent change");
		const broke = await h.landAs("T1", put({ "m/1.flag": "bad" }));
		git(a, "merge", "-q", "--no-edit", "main"); // the agent brings main in, as many do
		const result = await land({ cwd: a, identity: { thread: "A" } });
		assert.equal(result.status, "landed");
		await v.tick();
		const firstParent = git(h.f.main, "rev-list", "--first-parent", "main").split("\n");
		assert.deepEqual(
			{ t1OnFirstParent: firstParent.includes(broke), toT1: asked(h, "T1"), toA: asked(h, "A") },
			{ t1OnFirstParent: true, toT1: 1, toA: 0 },
		);
	});
});
