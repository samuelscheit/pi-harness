// Refusal of a cargo target dir inside another git worktree (extensions/bash/target-dir.ts).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { foreignTargets, targetDirRefusal, worktreeOf } from "../extensions/bash/target-dir.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();

let root: string;
/** The main worktree. */
let a: string;
/** A linked worktree of the same repository. */
let b: string;
/** A directory in no repository. */
let plain: string;
/** A submodule-like checkout inside `a` (its `.git` file points into `.git/modules/`). */
let sub: string;
/** A worktree nested inside `a`'s directory. */
let nested: string;

before(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "target-dir-")));
	a = join(root, "a");
	mkdirSync(a);
	git(a, "init", "-q", "-b", "main");
	writeFileSync(join(a, "Cargo.toml"), "");
	git(a, "add", "Cargo.toml");
	git(a, "commit", "-q", "-m", "one");
	b = join(root, "b");
	git(a, "worktree", "add", "-q", b);
	nested = join(a, ".worktrees", "n");
	git(a, "worktree", "add", "-q", nested);
	plain = join(root, "plain");
	mkdirSync(plain);
	sub = join(a, "vendor", "sub");
	mkdirSync(sub, { recursive: true });
	writeFileSync(join(sub, ".git"), "gitdir: ../../.git/modules/sub\n");
	symlinkSync(b, join(root, "b-link"));
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("worktreeOf", () => {
	test("main and linked worktrees, nested ones, submodules, missing paths, symlinks, none", () => {
		assert.equal(worktreeOf(join(a, "src", "x")), a);
		assert.equal(worktreeOf(a), a);
		assert.equal(worktreeOf(join(b, "target", "debug")), b);
		assert.equal(worktreeOf(join(nested, "target")), nested);
		assert.equal(worktreeOf(join(sub, "target")), a, "a submodule is part of its superproject");
		assert.equal(worktreeOf(join(root, "b-link", "target")), b);
		assert.equal(worktreeOf(join(plain, "target")), undefined);
	});
});

describe("refused: a target dir in another worktree", () => {
	for (const [name, command, cwd] of [
		["an env prefix", () => `CARGO_TARGET_DIR=${b}/target cargo build`, () => a],
		["env wrapper", () => `env CARGO_TARGET_DIR=${b}/target cargo test -p x`, () => a],
		["nohup and timeout", () => `CARGO_TARGET_DIR=${b}/target nohup timeout 600 cargo check`, () => a],
		["a relative path", () => "CARGO_TARGET_DIR=../b/target cargo build", () => a],
		["export in a chain", () => "export CARGO_TARGET_DIR=../b/target && cargo clippy --workspace", () => a],
		["a plain assignment, then cargo", () => `CARGO_TARGET_DIR="${b}/target"; cargo build`, () => a],
		["export, then a script (no cargo)", () => `export CARGO_TARGET_DIR=${b}/target; ./scripts/test.sh`, () => a],
		["an env prefix on a script", () => `CARGO_TARGET_DIR=${b}/target ./scripts/build.sh`, () => a],
		["--target-dir", () => `cargo build --target-dir ${b}/target`, () => a],
		["--target-dir=", () => `cargo +nightly test --target-dir=${b}/target -- --nocapture`, () => a],
		["after cd", () => `cd ${b} && CARGO_TARGET_DIR=${a}/target cargo build`, () => plain],
		["a relative cd", () => "cd ../b && cargo build --target-dir ../a/target", () => a],
		["--manifest-path names the workspace", () => `cargo build --manifest-path ${a}/Cargo.toml --target-dir ${b}/target`, () => plain],
		["a variable", () => 'CARGO_TARGET_DIR="$OTHER/target" cargo build', () => a],
		["~", () => "CARGO_TARGET_DIR=~/target cargo build", () => a],
		["$PI_SCRATCH-like variable in a land worktree", () => 'cd "$LAND" && cargo test', () => a],
		["bash -c", () => `bash -c 'CARGO_TARGET_DIR=${b}/target cargo build'`, () => a],
		["the main worktree's target from a nested worktree", () => `CARGO_TARGET_DIR=${a}/target cargo build`, () => nested],
		["a nested worktree's target from the main one", () => `CARGO_TARGET_DIR=${nested}/target cargo build`, () => a],
		["a symlink into another worktree", () => `CARGO_TARGET_DIR=${root}/b-link/target cargo build`, () => a],
		["cargo outside every worktree into one", () => `cargo build --target-dir ${b}/target`, () => plain],
	] as const) {
		test(name, () => {
			const vars = { OTHER: b, HOME: b, LAND: b, CARGO_TARGET_DIR: undefined };
			const source = command();
			const text = name.startsWith("$PI_SCRATCH") ? targetDirRefusal(`export CARGO_TARGET_DIR=${a}/target; ${source}`, cwd(), vars) : targetDirRefusal(source, cwd(), vars);
			assert.ok(text, `refused: ${source}`);
			assert.match(text, /^Not run: this command points cargo's target dir into another git worktree:\n- `/);
			assert.match(text, /same `-Cmetadata` hash/);
			assert.match(text, /`cp -c -R <other worktree>\/target <new target dir>`/);
		});
	}

	test("names the target, both worktrees and a target dir of the build's own worktree", () => {
		const text = targetDirRefusal(`CARGO_TARGET_DIR=${b}/target cargo build`, a)!;
		assert.ok(text.includes(`- \`${b}/target\` is in worktree \`${b}\`; the build runs in worktree \`${a}\`.`), text);
		assert.ok(text.includes(`\`${a}/target\` (cargo's default)`), text);
	});

	test("a build outside every worktree is named so", () => {
		const text = targetDirRefusal(`cargo build --target-dir ${b}/target`, plain)!;
		assert.ok(text.includes("the build runs outside every git worktree"), text);
	});

	test("an export is checked against each cargo after it, where each runs", () => {
		const found = foreignTargets(`export CARGO_TARGET_DIR=${b}/target; cd ${b} && cargo build; cd ${a} && cargo build`, plain);
		assert.equal(found.length, 1);
		assert.equal(found[0]!.buildTree, a);
		assert.ok(found[0]!.command.includes("export CARGO_TARGET_DIR"));
	});
});

describe("allowed", () => {
	for (const [name, command, cwd] of [
		["the worktree's own target", () => `CARGO_TARGET_DIR=${a}/target-2 cargo build`, () => a],
		["a relative target in the same worktree", () => "CARGO_TARGET_DIR=target/bench cargo bench", () => a],
		["a target outside every worktree", () => `CARGO_TARGET_DIR=${plain}/target cargo build`, () => a],
		["a scratch target", () => 'CARGO_TARGET_DIR="$PI_SCRATCH/target-a" cargo build', () => a],
		["cd into the target's worktree first", () => `cd ${b} && CARGO_TARGET_DIR=${b}/target cargo build`, () => a],
		["an export resolved where cargo runs", () => `export CARGO_TARGET_DIR=target-x; cd ${b} && cargo build`, () => a],
		["a submodule's target", () => `CARGO_TARGET_DIR=${sub}/target cargo build`, () => a],
		["--manifest-path of the target's worktree", () => `cargo build --manifest-path ${b}/Cargo.toml --target-dir ${b}/target`, () => a],
		["an unknown value", () => "CARGO_TARGET_DIR=$(pwd)/../b/target cargo build", () => a],
		["an unknown variable", () => 'CARGO_TARGET_DIR="$UNSET/target" cargo build', () => a],
		["an unknown directory", () => `cd "$(mktemp -d)" && cargo build --target-dir ${b}/target`, () => a],
		["an export outside every worktree with no cargo", () => `export CARGO_TARGET_DIR=${b}/target`, () => plain],
		["unset before cargo", () => `export CARGO_TARGET_DIR=${b}/target; unset CARGO_TARGET_DIR; cargo build`, () => a],
		["quoted text", () => `echo "CARGO_TARGET_DIR=${b}/target cargo build"; git commit -m 'cargo build --target-dir ${b}/target'`, () => a],
		["a test binary's own --target-dir after --", () => `cargo test -- --target-dir ${b}/target`, () => a],
		["another variable", () => `CARGO_HOME=${b}/cargo cargo build`, () => a],
	] as const) {
		test(name, () => {
			const source = command();
			assert.equal(targetDirRefusal(source, cwd(), { PI_SCRATCH: join(tmpdir(), "pi-scratch", "s") }), undefined, source);
		});
	}
});
