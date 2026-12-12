// The land tool (extensions/land/land.ts), the affected-command rules (affected.ts, config.ts) and
// test_changed (test-changed.ts), on real git repositories (test/fixtures/land-repo.ts).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { affectedCommands, type Checkout } from "../extensions/land/affected.ts";
import { parseConfig } from "../extensions/land/config.ts";
import { installGuard } from "../extensions/land/guard.ts";
import { describeLanding, land } from "../extensions/land/land.ts";
import { holderAlive, holdForLife, processStart, withLock } from "../extensions/land/git.ts";
import { landingOf, readLandings, redPath } from "../extensions/land/ledger.ts";
import { describeTestChanged, testChanged } from "../extensions/land/test-changed.ts";
import { clone, commit, type Fixture, git, landRepo, write } from "./fixtures/land-repo.ts";

let fixture: Fixture | undefined;
afterEach(() => fixture?.cleanup());
const setup = (...args: Parameters<typeof landRepo>) => (fixture = landRepo(...args));
const common = (f: Fixture) => join(f.main, ".git");

describe("affected commands", () => {
	const config = parseConfig(
		JSON.stringify({
			rules: [
				{ match: ["rust/crates/{crate}/**"], run: ["cargo test -p {crate}"] },
				{ match: ["site/**"], exclude: ["site/**/*.md"], items: true, run: ["cd site && bun test {files}"] },
				{ match: ["pkg/**"], run: ["scripts/test-affected.sh --files {files}"] },
				{ match: ["tools/{tool}/**"], run: ["cd tools/{tool} && bun test"] },
				{ match: ["**/*.{lean,olean}", "lake*"], run: "lake build" },
				{ match: ["docs/?.txt"], run: "check-docs" },
				{ match: ["src/Law/**/*.lf"], run: "kernel test {dirs}" },
			],
			everything: { match: ["Cargo.lock", "rust-toolchain.toml"], run: ["cargo test --workspace"] },
		}),
	);
	const all: Checkout = { top: "/", exists: () => true };
	const affected = async (paths: string[], checkout = all) => {
		const result = await affectedCommands(config, paths, checkout);
		return { ...result, commands: result.planned.map((p) => p.command) };
	};

	test("captures one command per distinct crate, in rule order, deduplicated", async () => {
		const { commands, unmatched } = await affected(["rust/crates/a/src/x.rs", "rust/crates/b/lib.rs", "rust/crates/a/Cargo.toml", "src/K.lean", "deep/x/Y.olean", "lakefile.toml"]);
		assert.deepEqual(commands, ["cargo test -p a", "cargo test -p b", "lake build"]);
		assert.deepEqual(unmatched, []);
	});

	test("{files} is the matched files, each shell-quoted, one unit per file; exclude wins over match", async () => {
		const { commands, unmatched, planned } = await affected(["site/a.test.ts", "site/it's.ts", "site/README.md"]);
		assert.deepEqual(commands, [`cd site && bun test 'site/a.test.ts' 'site/it'\\''s.ts'`]);
		assert.deepEqual(unmatched, ["site/README.md"]);
		const template = "cd site && bun test {files}";
		assert.deepEqual(planned[0]!.units, [
			{ key: `${template} @ site/a.test.ts`, command: "cd site && bun test 'site/a.test.ts'", template, path: "site/a.test.ts" },
			{ key: `${template} @ site/it's.ts`, command: `cd site && bun test 'site/it'\\''s.ts'`, template, path: "site/it's.ts" },
		]);
	});

	test("without `items` a rule's command is one unit keyed by its template", async () => {
		const { planned } = await affected(["pkg/a/x.rs", "pkg/b/y.rs"]);
		assert.deepEqual(planned[0]!.units, [{ key: "scripts/test-affected.sh --files {files}", command: "scripts/test-affected.sh --files 'pkg/a/x.rs' 'pkg/b/y.rs'", template: "scripts/test-affected.sh --files {files}" }]);
	});

	test("a capture's folder that no longer exists skips its commands; one that exists is the unit's path", async () => {
		const checkout = { top: "/", exists: (path: string) => path !== "tools/gone" };
		const { planned } = await affected(["tools/gone/package.json", "tools/here/src/x.ts"], checkout);
		assert.deepEqual(
			planned.map((p) => [p.command, p.units[0]!.path]),
			[["cd tools/here && bun test", "tools/here"]],
		);
	});

	test("* stays in one segment, ? is one character, globs are anchored at the root", async () => {
		assert.deepEqual((await affected(["docs/a.txt"])).commands, ["check-docs"]);
		assert.deepEqual((await affected(["docs/ab.txt", "x/docs/a.txt", "rust/crates/a"])).commands, []);
	});

	test("a path matching `everything` adds its commands to the rules'", async () => {
		const result = await affected(["rust/crates/a/x.rs", "Cargo.lock"]);
		assert.deepEqual(result.commands, ["cargo test -p a", "cargo test --workspace"]);
		assert.equal(result.everything, "Cargo.lock");
		assert.deepEqual(result.unmatched, []);
		const nested = await affected(["sub/Cargo.lock"]);
		assert.equal(nested.everything, undefined);
		assert.deepEqual(nested.unmatched, ["sub/Cargo.lock"]);
	});

	test("{dirs} is the matched paths' folders, each once", async () => {
		const { commands } = await affected(["src/Law/BGB/A/x.lf", "src/Law/BGB/A/y.lf", "src/Law/HGB/z.lf"]);
		assert.deepEqual(commands, ["kernel test 'src/Law/BGB/A' 'src/Law/HGB'"]);
	});

	test("deleted files are no items, their existing folders are; a command without items does not run", async () => {
		const gone = new Set(["site/old.ts", "src/Law/Gone/x.lf", "src/Law/Gone"]);
		const checkout = { top: "/", exists: (path: string) => !gone.has(path) };
		const { commands } = await affected(["site/old.ts", "src/Law/BGB/A/removed.lf", "src/Law/Gone/x.lf"], checkout);
		assert.deepEqual(commands, ["kernel test 'src/Law/BGB/A'"]);
	});

	test("{crates}: the crates owning the paths and every crate depending on them, one unit per crate", async () => {
		const f = setup({});
		write(f.main, {
			"rust/Cargo.toml": '[workspace]\nmembers = ["base", "mid", "top", "other"]\nresolver = "2"\n',
			"rust/base/Cargo.toml": '[package]\nname = "base"\nversion = "0.1.0"\nedition = "2021"\n',
			"rust/mid/Cargo.toml": '[package]\nname = "mid"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nbase = { path = "../base" }\n',
			"rust/top/Cargo.toml": '[package]\nname = "top"\nversion = "0.1.0"\nedition = "2021"\n[dev-dependencies]\nmid = { path = "../mid" }\n',
			"rust/other/Cargo.toml": '[package]\nname = "other"\nversion = "0.1.0"\nedition = "2021"\n',
			...Object.fromEntries(["base", "mid", "top", "other"].map((c) => [`rust/${c}/src/lib.rs`, ""])),
		});
		const cargo = parseConfig(JSON.stringify({ rules: [{ match: ["rust/**"], cargo: "rust", items: true, run: "cd rust && cargo test {crates}" }] }));
		const result = await affectedCommands(cargo, ["rust/base/src/lib.rs"], { top: f.main, exists: () => true });
		assert.deepEqual(
			result.planned.map((p) => [p.command, p.units.map((u) => u.command)]),
			[["cd rust && cargo test -p base -p mid -p top", ["cd rust && cargo test -p base", "cd rust && cargo test -p mid", "cd rust && cargo test -p top"]]],
		);
		assert.deepEqual((await affectedCommands(cargo, ["rust/other/src/lib.rs"], { top: f.main, exists: () => true })).planned.map((p) => p.command), ["cd rust && cargo test -p other"]);
		assert.throws(() => parseConfig(JSON.stringify({ rules: [{ match: ["a/**"], run: "x {crates}" }] })), /cargo/);
	});

	test("signatures: a Rust thread id, a line number and the checkout's path do not tell two runs apart", async () => {
		const { signature } = await import("../extensions/land/signature.ts");
		const run = (thread: number, line: number, root: string) => signature(`thread 'case' (${thread}) panicked at ${root}/lexde-cli/tests/daemon_session.rs:${line}:9:\ntest case ... FAILED\ntest result: FAILED. 7 passed; 1 failed; finished in 21.12s`);
		assert.deepEqual(run(22162024, 168, "/Users/u/.pi/agent/land/lf/worktree/rust"), run(918, 170, "/Users/u/.t3/worktrees/lf/t3-x/rust"));
		assert.deepEqual(run(1, 1, "/a/b/rust"), ["test case ... FAILED", "thread 'case' (<n>) panicked at …/tests/daemon_session.rs:<n>:"]);
	});

	test("invalid configurations name their field", () => {
		assert.throws(() => parseConfig("{"), /not JSON/);
		assert.throws(() => parseConfig(JSON.stringify({ mode: "merge" })), /mode must be/);
		assert.throws(() => parseConfig(JSON.stringify({ target: "refs/heads/main" })), /target must be/);
		assert.throws(() => parseConfig(JSON.stringify({ rules: [{ match: ["a/**"] }] })), /rules\[0\] needs match and run/);
		assert.throws(() => parseConfig(JSON.stringify({ rules: [{ match: ["a/{x"], run: "y" }] })), /unclosed/);
		assert.throws(() => parseConfig(JSON.stringify({ rules: [{ match: ["{files}/x"], run: "y" }] })), /reserved/);
		assert.throws(() => parseConfig(JSON.stringify({ rules: [{ match: ["{dirs}/x"], run: "y" }] })), /reserved/);
		assert.throws(() => parseConfig(JSON.stringify({ verifier: { pollSeconds: 0 } })), /pollSeconds/);
		const defaults = parseConfig("{}");
		assert.equal(defaults.target, "main");
		assert.equal(defaults.mode, "local");
		assert.equal(defaults.verifier.fullEveryHours, 24);
	});
});

describe("land, local mode", () => {
	test("rebases onto main, moves main and its checkout, records the landing with its thread", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		const mine = commit(wt, { "a.txt": "a\n" });
		const theirs = commit(f.main, { "b.txt": "b\n" }); // main moved since the branch started
		const result = await land({ cwd: wt, identity: { thread: "thread-1", session: "s-1", sessionFile: "/s.jsonl" } });
		assert.equal(result.status, "landed", describeLanding(result));
		const tip = git(f.main, "rev-parse", "main");
		assert.equal(git(wt, "rev-parse", "HEAD"), tip, "the worktree is the landed commit");
		assert.equal(git(f.main, "rev-parse", "main~1"), theirs);
		assert.notEqual(tip, mine, "rebased");
		assert.equal(readFileSync(join(f.main, "a.txt"), "utf8"), "a\n", "the main checkout's files follow");
		assert.equal(git(f.main, "status", "--porcelain"), "", "the main checkout's index follows");
		const [landing] = readLandings(common(f));
		assert.equal(landing!.thread, "thread-1");
		assert.equal(landing!.session, "s-1");
		assert.equal(landing!.branch, "feature");
		assert.equal(landing!.before, theirs);
		assert.equal(landing!.after, tip);
		assert.deepEqual(landing!.paths, ["a.txt"]);
		assert.deepEqual(landing!.commits, [{ sha: tip, subject: "change a.txt" }]);
		assert.match(describeLanding(result), /do not wait for verification/);
	});

	test("the main checkout keeps its own uncommitted changes to other files", async () => {
		const f = setup({});
		write(f.main, { "README.md": "edited by someone\n", "scratch.txt": "untracked\n" });
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "a\n" });
		assert.equal((await land({ cwd: wt })).status, "landed");
		assert.equal(readFileSync(join(f.main, "README.md"), "utf8"), "edited by someone\n");
		assert.equal(readFileSync(join(f.main, "a.txt"), "utf8"), "a\n");
		assert.equal(git(f.main, "diff", "--cached", "--name-only"), "", "the index is at the new main");
		assert.equal(git(f.main, "diff", "--name-only"), "README.md");
		assert.equal(git(f.main, "ls-files", "--others"), "scratch.txt");
	});

	test("refused, main unmoved, when the main checkout has uncommitted changes to a file the landing changes", async () => {
		const f = setup({});
		const before = git(f.main, "rev-parse", "main");
		write(f.main, { "README.md": "edited by someone\n" });
		const wt = f.worktree("feature");
		commit(wt, { "README.md": "landed\n" });
		const result = await land({ cwd: wt });
		assert.equal(result.status, "refused");
		assert.match(describeLanding(result), /uncommitted changes to files this landing changes/);
		assert.equal(git(f.main, "rev-parse", "main"), before);
		assert.equal(readFileSync(join(f.main, "README.md"), "utf8"), "edited by someone\n");
		assert.equal(existsSync(join(common(f), "land.lock")), false, "the lock is released");
	});

	test("uncommitted changes to tracked files are refused; untracked files are fine", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "a\n" });
		write(wt, { "a.txt": "changed\n" });
		const dirty = await land({ cwd: wt });
		assert.equal(dirty.status, "refused");
		assert.match(describeLanding(dirty), /uncommitted changes[\s\S]*a\.txt/);
		git(wt, "checkout", "--", "a.txt");
		write(wt, { "notes.tmp": "untracked\n" });
		assert.equal((await land({ cwd: wt })).status, "landed");
		assert.equal(existsSync(join(f.main, "notes.tmp")), false, "untracked files stay behind");
	});

	test("a conflict aborts the rebase and names the conflicting files; the branch is unchanged", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		const mine = commit(wt, { "README.md": "mine\n", "ok.txt": "ok\n" });
		commit(f.main, { "README.md": "theirs\n" });
		const before = git(f.main, "rev-parse", "main");
		const result = await land({ cwd: wt });
		assert.equal(result.status, "conflict");
		assert.deepEqual(result.status === "conflict" && result.files, ["README.md"]);
		assert.match(describeLanding(result), /git rebase main/);
		assert.equal(git(wt, "rev-parse", "HEAD"), mine);
		assert.equal(git(wt, "status", "--porcelain"), "");
		assert.equal(existsSync(join(common(f), "worktrees", "feature", "rebase-merge")), false);
		assert.equal(git(f.main, "rev-parse", "main"), before);
		assert.equal(readLandings(common(f)).length, 0);
	});

	test("a lost race (main moved between rebase and swap) rebases again and lands", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		const other = f.worktree("other");
		commit(wt, { "a.txt": "a\n" });
		const result = await land({
			cwd: wt,
			beforeMove: async (attempt) => {
				if (attempt > 1) return;
				commit(other, { "b.txt": "b\n" });
				assert.equal((await land({ cwd: other })).status, "landed");
			},
		});
		assert.equal(result.status, "landed", describeLanding(result));
		assert.equal(result.status === "landed" && result.landing.attempt, 2);
		assert.match(describeLanding(result), /after 1 lost race/);
		assert.deepEqual(git(f.main, "log", "--format=%s", "main").split("\n"), ["change a.txt", "change b.txt", "initial"]);
		assert.equal(git(f.main, "status", "--porcelain"), "");
		assert.deepEqual(
			readLandings(common(f)).map((l) => [l.paths, l.outcome]),
			[
				[["b.txt"], "landed"],
				[["a.txt"], "raced"],
				[["a.txt"], "landed"],
			],
		);
	});

	test("gives up after maxAttempts lost races", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		const other = f.worktree("other");
		commit(wt, { "a.txt": "a\n" });
		let n = 0;
		const result = await land({
			cwd: wt,
			maxAttempts: 3,
			beforeMove: async () => {
				commit(other, { [`b${n++}.txt`]: "b\n" });
				await land({ cwd: other });
			},
		});
		assert.equal(result.status, "refused");
		assert.match(describeLanding(result), /moved during each of 3 attempts/);
	});

	test("parallel landings from many worktrees all land, main linear and its checkout clean", async () => {
		const f = setup({});
		const trees = Array.from({ length: 6 }, (_, i) => {
			const wt = f.worktree(`p${i}`);
			commit(wt, { [`p${i}.txt`]: `${i}\n` });
			return wt;
		});
		const results = await Promise.all(trees.map((cwd) => land({ cwd, maxAttempts: 20 })));
		assert.deepEqual(
			results.map((r) => r.status),
			trees.map(() => "landed"),
		);
		assert.equal(git(f.main, "rev-list", "--count", "main"), "7");
		assert.equal(git(f.main, "rev-list", "--merges", "--count", "main"), "0");
		assert.equal(git(f.main, "status", "--porcelain"), "");
		for (let i = 0; i < 6; i++) assert.equal(readFileSync(join(f.main, `p${i}.txt`), "utf8"), `${i}\n`);
		assert.equal(readLandings(common(f)).filter((l) => l.outcome === "landed").length, 6);
	});

	test("nothing to land, on main itself, in the middle of a rebase, detached HEAD", async () => {
		const f = setup({});
		const wt = f.worktree("feature");
		assert.equal((await land({ cwd: wt })).status, "nothing");
		const onMain = await land({ cwd: f.main });
		assert.equal(onMain.status, "refused");
		assert.match(describeLanding(onMain), /on main itself/);
		// A branch whose only commit is already on main: the rebase drops it.
		const other = f.worktree("dup");
		commit(other, { "same.txt": "x\n" }, "dup");
		git(f.main, "cherry-pick", git(other, "rev-parse", "HEAD"));
		assert.equal((await land({ cwd: other })).status, "nothing");
		// In the middle of a rebase.
		commit(wt, { "README.md": "mine\n" });
		commit(f.main, { "README.md": "theirs\n" });
		assert.throws(() => git(wt, "rebase", "main"));
		const busy = await land({ cwd: wt });
		assert.match(describeLanding(busy), /in the middle of a rebase/);
		git(wt, "rebase", "--abort");
		// Detached HEAD lands too.
		const detached = f.worktree("det");
		git(detached, "checkout", "-q", "--detach");
		commit(detached, { "d.txt": "d\n" });
		const result = await land({ cwd: detached });
		assert.equal(result.status, "landed");
		assert.equal(result.status === "landed" && result.landing.branch, null);
	});

	test("a repository without .pi/land.json is refused clearly", async () => {
		const f = setup({});
		git(f.main, "rm", "-q", ".pi/land.json");
		git(f.main, "commit", "-q", "-m", "no config");
		await assert.rejects(land({ cwd: f.main }), /has no \.pi\/land\.json/);
	});
});

describe("land, push mode", () => {
	test("pushes the rebased branch, retries when someone else pushed, and the local main follows", async () => {
		const f = setup({ mode: "push" }, { push: true });
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "a\n" });
		const elsewhere = clone(f, "elsewhere");
		const result = await land({
			cwd: wt,
			identity: { thread: "t-push" },
			beforeMove: async (attempt) => {
				if (attempt === 1) {
					commit(elsewhere, { "c.txt": "c\n" }, "pushed elsewhere");
					git(elsewhere, "push", "-q", "origin", "main");
				}
			},
		});
		assert.equal(result.status, "landed", describeLanding(result));
		assert.equal(result.status === "landed" && result.landing.attempt, 2);
		const remoteTip = git(f.remote!, "rev-parse", "main");
		assert.deepEqual(git(f.remote!, "log", "--format=%s", "main").split("\n"), ["change a.txt", "pushed elsewhere", "initial"]);
		assert.equal(git(f.main, "rev-parse", "main"), remoteTip, "the local main fast-forwards");
		assert.equal(git(f.main, "rev-parse", "origin/main"), remoteTip);
		assert.equal(readFileSync(join(f.main, "c.txt"), "utf8"), "c\n");
		assert.equal(git(f.main, "status", "--porcelain"), "");
		assert.equal(readLandings(common(f))[0]!.mode, "push");
	});

	test("refuses landing from main itself, lets worktree landings fast-forward past the guard, and keeps a diverged local main", async () => {
		const f = setup({ mode: "push" }, { push: true });
		assert.match(await installGuard(f.main, "main"), /guard installed/);
		// Direct commit on local main is blocked by the guard.
		write(f.main, { "m.txt": "m\n" });
		git(f.main, "add", "m.txt");
		assert.throws(() => git(f.main, "commit", "-qm", "direct on main"), /moves only with `land`/);
		git(f.main, "reset", "-q", "m.txt");
		rmSync(join(f.main, "m.txt"));
		// Landing directly from main is refused even in push mode.
		const onMain = await land({ cwd: f.main });
		assert.equal(onMain.status, "refused");
		assert.match(describeLanding(onMain), /is on main itself/);
		// A worktree landing pushes to origin/main and fast-forwards local main past the guard.
		const wt1 = f.worktree("feature-1");
		commit(wt1, { "ok.txt": "ok\n" });
		const first = await land({ cwd: wt1 });
		assert.equal(first.status, "landed", describeLanding(first));
		assert.equal(git(f.main, "rev-parse", "main"), git(f.remote!, "rev-parse", "main"));
		// Local main moved on purpose (LAND_DIRECT=1) with a commit the remote lacks: a worktree landing leaves it alone and says so.
		write(f.main, { "local-only.txt": "x\n" });
		git(f.main, "add", "local-only.txt");
		execFileSync("git", ["-C", f.main, "commit", "-qm", "local only"], { env: { ...process.env, LAND_DIRECT: "1" } });
		const wt2 = f.worktree("feature-2");
		commit(wt2, { "a.txt": "a\n" });
		const result = await land({ cwd: wt2 });
		assert.equal(result.status, "landed");
		assert.match(describeLanding(result), /local main .* has commits origin\/main lacks/);
	});

	test("a push the remote refuses for another reason is reported, not retried", async () => {
		const f = setup({ mode: "push" }, { push: true });
		mkdirSync(join(f.remote!, "hooks"), { recursive: true });
		writeFileSync(join(f.remote!, "hooks", "pre-receive"), "#!/bin/sh\necho 'policy: no' >&2\nexit 1\n", { mode: 0o755 });
		const wt = f.worktree("feature");
		commit(wt, { "a.txt": "a\n" });
		const result = await land({ cwd: wt });
		assert.equal(result.status, "refused");
		assert.match(describeLanding(result), /git push origin main failed[\s\S]*policy: no/);
	});
});

describe("test_changed", () => {
	test("runs only the commands of this worktree's changes, committed, uncommitted and untracked", async () => {
		const f = setup({
			rules: [
				{ match: ["a/**"], run: "echo ran-a" },
				{ match: ["b/**"], run: "echo ran-b && exit 3" },
				{ match: ["c/**"], run: "echo ran-c" },
				{ match: ["d/**"], run: "echo ran-d" },
			],
		});
		const wt = f.worktree("feature");
		commit(wt, { "a/x.txt": "1\n" });
		commit(f.main, { "c/x.txt": "main's change, not ours\n" });
		write(wt, { "b/new.txt": "untracked\n", "other.md": "x\n" });
		const result = await testChanged({ cwd: wt });
		assert.deepEqual(result.paths, ["a/x.txt", "b/new.txt", "other.md"]);
		assert.deepEqual(
			result.results.map((r) => [r.command, r.ok, r.exitCode]),
			[
				["echo ran-a", true, 0],
				["echo ran-b && exit 3", false, 3],
			],
		);
		assert.match(result.results[1]!.tail!, /ran-b/);
		const text = describeTestChanged(result);
		assert.match(text, /no rule covers 1: other\.md/);
		assert.match(text, /Fix these before landing/);
		const dry = await testChanged({ cwd: wt, dryRun: true });
		assert.deepEqual(dry.results, []);
		assert.match(describeTestChanged(dry, true), /- echo ran-a\n- echo ran-b && exit 3/);
	});

	test("a failure that is an open red of the target is marked known; env applies", async () => {
		const f = setup({ env: { GREETING: "hi there" }, rules: [{ match: ["a/**"], run: ["test \"$GREETING\" = 'hi there'", "false"] }] });
		const wt = f.worktree("feature");
		write(wt, { "a/x": "1" });
		writeFileSync(redPath(common(f)), JSON.stringify({ open: [{ key: "false", command: "false", template: "false", signature: [], dispatch: { state: "sent", attempts: 0, nextAt: 0 } }], closed: [] }));
		const result = await testChanged({ cwd: wt });
		assert.deepEqual(
			result.results.map((r) => [r.ok, r.knownRed]),
			[
				[true, false],
				[false, true],
			],
		);
		assert.match(describeTestChanged(result), /known red on the target[\s\S]*Only known reds of the target fail/);
	});

	test("nothing changed: nothing to test", async () => {
		const f = setup({ rules: [{ match: ["a/**"], run: "true" }] });
		const result = await testChanged({ cwd: f.worktree("feature") });
		assert.match(describeTestChanged(result), /No affected command/);
	});
});

describe("records and locks (review 06.12.2026)", () => {
	test("the landing is recorded before the move: a push the client saw fail is still found by its commits", async () => {
		const f = setup({ mode: "push" }, { push: true });
		const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
		const dir = mkdtempSync(join(tmpdir(), "land-push-"));
		// The push reaches the server, then the connection drops before the client hears back.
		writeFileSync(join(dir, "git"), `#!/bin/sh\n"${real}" "$@"; code=$?\ncase "$*" in *" push "*) echo "fatal: the remote end hung up unexpectedly" >&2; exit 128 ;; esac\nexit $code\n`, { mode: 0o755 });
		const path = process.env.PATH;
		process.env.PATH = `${dir}:${path}`;
		try {
			const wt = f.worktree("feature");
			const sha = commit(wt, { "a.txt": "a\n" });
			const result = await land({ cwd: wt, identity: { thread: "T-lost" } });
			assert.equal(result.status, "refused");
			assert.equal(git(f.remote!, "rev-parse", "main"), sha, "the server has it");
			assert.equal(landingOf(common(f), sha)?.thread, "T-lost");
			assert.equal(landingOf(common(f), sha)?.outcome, "refused");
		} finally {
			process.env.PATH = path;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a pid file whose pid now names another process (or none) is taken over; a live holder's is not", () => {
		const dir = mkdtempSync(join(tmpdir(), "land-pid-"));
		try {
			const file = join(dir, "pid");
			const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
			writeFileSync(file, `${sleeper.pid}\t${processStart(sleeper.pid!)}\tother\n`);
			assert.throws(() => holdForLife(file), /already runs/);
			// The same pid, but a start time of an earlier process: the pid was reused.
			writeFileSync(file, `${sleeper.pid}\tMon Jan  1 00:00:00 2024\tother\n`);
			holdForLife(file);
			assert.equal(readFileSync(file, "utf8").split("\t")[0], String(process.pid));
			sleeper.kill();
			assert.equal(holderAlive(`999999\t\tx`), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("withLock never removes a lock another process took over from it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "land-lock-"));
		try {
			const file = join(dir, "lock");
			let release!: () => void;
			const first = withLock(file, () => new Promise<void>((r) => (release = r)));
			// The first holder looks stale (its process appears gone): a second takes the lock over.
			writeFileSync(file, `999999\t\tstale\n`);
			let inside = false;
			const second = withLock(file, async () => {
				inside = true;
				release();
				await first;
				assert.ok(existsSync(file), "the first holder's release removed the second's lock");
			});
			await second;
			assert.ok(inside);
			assert.equal(existsSync(file), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("commands know who runs them (LAND_RUNNER)", async () => {
		const f = setup({ rules: [{ match: ["a/**"], run: 'test "$LAND_RUNNER" = test_changed' }] });
		const wt = f.worktree("feature");
		write(wt, { "a/x": "1" });
		assert.deepEqual((await testChanged({ cwd: wt })).results.map((r) => r.ok), [true]);
	});
});
