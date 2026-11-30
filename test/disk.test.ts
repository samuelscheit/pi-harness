// Low free disk space: the warning a bash result gets and the refusal of heavy builds (extensions/bash/disk.ts).

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { commandsIn } from "../extensions/bash/commands.ts";
import { cargoSubcommand, DEFAULT_MIN_FREE_GB, diskWarning, formatBytes, heavyBuildRefusal, isHeavyBuild, lowDisks, minFreeBytes, type Volume, volumeOf } from "../extensions/bash/disk.ts";

const GB = 1024 ** 3;
let root: string;
before(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "disk-")));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** `/full/…` is on a volume with 141 MiB free, `/roomy/…` on one with 500 GB. */
const volumes = (dir: string): Volume | undefined => (dir.startsWith("/full") ? { device: 1, free: 141 * 1024 ** 2 } : dir.startsWith("/roomy") ? { device: 2, free: 500 * GB } : undefined);
const options = { minFreeBytes: 20 * GB, free: volumes };

describe("the minimum", () => {
	test("PI_MIN_FREE_GB sets it in GB; 0 turns it off; anything else is the default", () => {
		assert.equal(minFreeBytes({}), DEFAULT_MIN_FREE_GB * GB);
		assert.equal(minFreeBytes({ PI_MIN_FREE_GB: "50" }), 50 * GB);
		assert.equal(minFreeBytes({ PI_MIN_FREE_GB: "0.5" }), 0.5 * GB);
		assert.equal(minFreeBytes({ PI_MIN_FREE_GB: "0" }), 0);
		for (const bad of ["", " ", "-1", "lots", "NaN", "Infinity"]) assert.equal(minFreeBytes({ PI_MIN_FREE_GB: bad }), DEFAULT_MIN_FREE_GB * GB, bad);
		assert.deepEqual(lowDisks(["/full"], { minFreeBytes: 0, free: volumes }), []);
	});

	test("bytes read as GB, or MiB below 1 GB", () => {
		assert.equal(formatBytes(141 * 1024 ** 2), "141 MiB");
		assert.equal(formatBytes(19.94 * GB), "19.9 GB");
	});
});

describe("free space", () => {
	test("the real volume of a directory, of a path not made yet, and cached", () => {
		const volume = volumeOf(root);
		assert.ok(volume && volume.free > 0 && Number.isInteger(volume.device));
		assert.equal(volumeOf(join(root, "not", "made"))?.device, volume.device);
		assert.equal(volumeOf(root), volume, "a second read within seconds is the cached one");
	});

	test("one entry per low volume, the first directory naming it", () => {
		assert.deepEqual(lowDisks(["/roomy/a", "/full/a", "/full/b", "/unknown"], options), [{ dir: "/full/a", free: 141 * 1024 ** 2 }]);
	});
});

describe("the warning", () => {
	test("names the free space, the minimum, and how to free space", () => {
		const text = diskWarning(["/roomy", "/full/wt"], options)!;
		assert.match(text, /^Low disk space: 141 MiB free on the volume of `\/full\/wt` \(minimum 20\.0 GB, `PI_MIN_FREE_GB`\)\.\n/);
		assert.match(text, /No space left on device/);
		assert.match(text, /remove the `target\/` \(or build dir\) of worktrees whose work is landed/);
	});

	test("none with room, or when free space cannot be told", () => {
		assert.equal(diskWarning(["/roomy/a"], options), undefined);
		assert.equal(diskWarning(["/unknown"], options), undefined);
	});
});

describe("heavy builds", () => {
	const heavy = (source: string) => commandsIn(source).some(isHeavyBuild);
	test("cargo's compiling subcommands, after options and a toolchain", () => {
		for (const command of ["cargo build", "cargo b -p x", "cargo +nightly check", "cargo --locked clippy --workspace", "cargo -Z unstable-options test", "cargo --config x=1 t", "cargo --manifest-path a/Cargo.toml run", "cargo nextest run", "cargo bench", "cargo doc", "cargo install ripgrep", "cargo-clippy"]) {
			assert.equal(heavy(command), true, command);
		}
		for (const command of ["cargo fmt", "cargo metadata", "cargo tree", "cargo clean", "cargo --version", "cargo", "cargo update"]) assert.equal(heavy(command), false, command);
		assert.equal(cargoSubcommand(["+stable", "--color", "always", "build"]), "build");
	});

	test("xcodebuild unless it only prints, cmake --build, swift build/test/run", () => {
		for (const command of ["xcodebuild -scheme App build", "xcodebuild test", "xcodebuild", "cmake --build build -j8", "swift build", "swift test"]) assert.equal(heavy(command), true, command);
		for (const command of ["xcodebuild -version", "xcodebuild -list", "xcodebuild -showBuildSettings", "cmake -S . -B build", "swift --version", "swift package resolve", "make", 'echo "cargo build"']) assert.equal(heavy(command), false, command);
	});

	test("refused on a low volume, in chains, behind wrappers, after cd, with the free space named", () => {
		for (const [command, cwd] of [
			["cargo build", "/full/wt"],
			["cd /full/wt && cargo test", "/roomy"],
			["nohup cargo clippy > log 2>&1 &", "/full"],
			["bash -c 'cd /full && xcodebuild test'", "/roomy"],
			["echo start; cmake --build build", "/full"],
		] as const) {
			const text = heavyBuildRefusal(command, cwd, {}, options);
			assert.ok(text, command);
			assert.match(text, /^Not run: this command builds while the disk is almost full:\n- `/);
			assert.match(text, /141 MiB free on the volume of `\/full/);
			assert.match(text, /du -sh/);
		}
	});

	test("allowed with room, for light commands, and off", () => {
		assert.equal(heavyBuildRefusal("cargo build", "/roomy", {}, options), undefined);
		assert.equal(heavyBuildRefusal("cd /roomy && cargo build", "/full", {}, options), undefined, "the build runs on the roomy volume");
		assert.equal(heavyBuildRefusal("cargo fmt && du -sh target && rm -rf target", "/full", {}, options), undefined, "freeing space runs");
		assert.equal(heavyBuildRefusal("cargo build", "/full", {}, { ...options, minFreeBytes: 0 }), undefined);
	});
});
