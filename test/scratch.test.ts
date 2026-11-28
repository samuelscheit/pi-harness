// `PI_SCRATCH` (extensions/bash/scratch.ts): the session's own scratch directory in every shell.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { SCRATCH_ROOT, withScratch } from "../extensions/bash/scratch.ts";

const root = mkdtempSync(join(tmpdir(), "scratch-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

describe("withScratch", () => {
	test("sets the session's directory and creates it, private to the user", () => {
		const env = withScratch({ PI_SESSION_ID: "01abc", PATH: "/bin" }, root);
		assert.equal(env.PI_SCRATCH, join(root, "01abc"));
		assert.equal(env.PATH, "/bin");
		const stat = statSync(env.PI_SCRATCH!);
		assert.ok(stat.isDirectory());
		assert.equal(stat.mode & 0o777, 0o700);
	});

	test("the same path in every command of a session; files in it stay", () => {
		const first = withScratch({ PI_SESSION_ID: "s1" }, root).PI_SCRATCH!;
		writeFileSync(join(first, "gate.log"), "kept");
		const second = withScratch({ PI_SESSION_ID: "s1" }, root).PI_SCRATCH!;
		assert.equal(second, first);
		assert.equal(statSync(join(second, "gate.log")).size, 4);
	});

	test("each session its own; never a `tmp.*` name", () => {
		const a = withScratch({ PI_SESSION_ID: "a" }, root).PI_SCRATCH!;
		const b = withScratch({ PI_SESSION_ID: "b" }, root).PI_SCRATCH!;
		assert.notEqual(a, b);
		assert.doesNotMatch(SCRATCH_ROOT, /\/tmp\.[^/]*$/);
		assert.match(SCRATCH_ROOT, /pi-scratch$/);
	});

	test("an id with path characters stays one directory under the root", () => {
		const dir = withScratch({ PI_SESSION_ID: "../x/y" }, root).PI_SCRATCH!;
		assert.equal(dir, join(root, "..%2Fx%2Fy"));
	});

	test("another session's inherited PI_SCRATCH is replaced, or dropped without a session id", () => {
		assert.equal(withScratch({ PI_SESSION_ID: "mine", PI_SCRATCH: "/other" }, root).PI_SCRATCH, join(root, "mine"));
		assert.deepEqual(withScratch({ PI_SCRATCH: "/other", HOME: "/h" }, root), { HOME: "/h" });
		assert.deepEqual(withScratch({ PI_SESSION_ID: "" }, root), { PI_SESSION_ID: "" });
	});

	test("the input is not changed", () => {
		const env = { PI_SESSION_ID: "z", PI_SCRATCH: "/other" };
		withScratch(env, root);
		assert.deepEqual(env, { PI_SESSION_ID: "z", PI_SCRATCH: "/other" });
	});

	test("a root that cannot hold directories leaves the variable unset instead of failing the shell", () => {
		const file = join(root, "a-file");
		writeFileSync(file, "");
		assert.deepEqual(withScratch({ PI_SESSION_ID: "q", PI_SCRATCH: "/other" }, file), { PI_SESSION_ID: "q" });
	});
});