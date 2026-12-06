// `PI_SCRATCH` (extensions/bash/scratch.ts): the session's own scratch directory in every shell, and
// the environment every command the model writes gets (extensions/bash/shell-env.ts).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SCRATCH_ROOT, scratchDir, withScratch } from "../extensions/bash/scratch.ts";
import { agentShellEnv, sessionCommandEnv } from "../extensions/bash/shell-env.ts";

const root = mkdtempSync(join(tmpdir(), "scratch-test-"));
const made: string[] = [];
after(() => {
	rmSync(root, { recursive: true, force: true });
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("withScratch", () => {
	test("sets the session's directory and creates it, private to the user", () => {
		const env = withScratch({ PI_SESSION_ID: "01abc", PATH: "/bin" }, { root });
		assert.equal(env.PI_SCRATCH, join(root, "01abc"));
		assert.equal(env.PATH, "/bin");
		const stat = statSync(env.PI_SCRATCH!);
		assert.ok(stat.isDirectory());
		assert.equal(stat.mode & 0o777, 0o700);
	});

	test("the same path in every command of a session; files in it stay", () => {
		const first = withScratch({ PI_SESSION_ID: "s1" }, { root }).PI_SCRATCH!;
		writeFileSync(join(first, "gate.log"), "kept");
		const second = withScratch({ PI_SESSION_ID: "s1" }, { root }).PI_SCRATCH!;
		assert.equal(second, first);
		assert.equal(statSync(join(second, "gate.log")).size, 4);
	});

	test("each session its own; never a `tmp.*` name", () => {
		const a = withScratch({ PI_SESSION_ID: "a" }, { root }).PI_SCRATCH!;
		const b = withScratch({ PI_SESSION_ID: "b" }, { root }).PI_SCRATCH!;
		assert.notEqual(a, b);
		assert.doesNotMatch(SCRATCH_ROOT, /\/tmp\.[^/]*$/);
		assert.match(SCRATCH_ROOT, /pi-scratch$/);
	});

	test("an id with path characters stays one directory under the root", () => {
		const dir = withScratch({ PI_SESSION_ID: "../x/y" }, { root }).PI_SCRATCH!;
		assert.equal(dir, join(root, "..%2Fx%2Fy"));
	});

	test("another session's inherited PI_SCRATCH is replaced, or dropped without a session id", () => {
		assert.equal(withScratch({ PI_SESSION_ID: "mine", PI_SCRATCH: "/other" }, { root }).PI_SCRATCH, join(root, "mine"));
		assert.deepEqual(withScratch({ PI_SCRATCH: "/other", HOME: "/h" }, { root }), { HOME: "/h" });
		assert.deepEqual(withScratch({ PI_SESSION_ID: "" }, { root }), { PI_SESSION_ID: "" });
	});

	test("`id` names another session's directory; the session id itself stays", () => {
		const env = withScratch({ PI_SESSION_ID: "resumer", PI_SCRATCH: "/other" }, { id: "starter", root });
		assert.deepEqual(env, { PI_SESSION_ID: "resumer", PI_SCRATCH: join(root, "starter") });
		assert.equal(withScratch({}, { id: "no-session", root }).PI_SCRATCH, join(root, "no-session"), "also without a session of its own");
		assert.equal(withScratch({ PI_SESSION_ID: "own" }, { id: undefined, root }).PI_SCRATCH, join(root, "own"), "an undefined id is the env's own");
	});

	test("the input is not changed", () => {
		const env = { PI_SESSION_ID: "z", PI_SCRATCH: "/other" };
		withScratch(env, { root });
		assert.deepEqual(env, { PI_SESSION_ID: "z", PI_SCRATCH: "/other" });
	});

	test("a root that cannot hold directories leaves the variable unset instead of failing the shell", () => {
		const file = join(root, "a-file");
		writeFileSync(file, "");
		assert.deepEqual(withScratch({ PI_SESSION_ID: "q", PI_SCRATCH: "/other" }, { root: file }), { PI_SESSION_ID: "q" });
	});
});

describe("the environment of a command the model wrote", () => {
	const id = `scratch-test-${process.pid}`;
	made.push(scratchDir(id), scratchDir(`${id}-starter`));

	test("agentShellEnv: git config and the session's scratch directory, or another session's", () => {
		const env = agentShellEnv({ PI_SESSION_ID: id, PATH: "/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
		assert.equal(env.PI_SCRATCH, scratchDir(id));
		assert.ok(statSync(env.PI_SCRATCH!).isDirectory());
		assert.equal(env.GIT_CONFIG_COUNT, "2");
		assert.equal(env.GIT_CONFIG_KEY_0, "a.b", "the user's entries stay");
		assert.equal(env.GIT_CONFIG_KEY_1, "core.fsmonitor");
		assert.equal(agentShellEnv({ PI_SESSION_ID: id }, `${id}-starter`).PI_SCRATCH, scratchDir(`${id}-starter`));
		assert.equal(agentShellEnv({ PI_SCRATCH: "/inherited" }).PI_SCRATCH, undefined, "no session: no scratch, not an inherited one");
	});

	test("sessionCommandEnv: the session's PI_* variables, never another session's inherited ones", () => {
		const sessionManager = SessionManager.inMemory(root);
		const saved = { ...process.env };
		Object.assign(process.env, { PI_SESSION_ID: "outer", PI_SESSION_FILE: "/outer.jsonl", PI_SCRATCH: "/outer", PI_MODEL: "outer-model" });
		try {
			const env = sessionCommandEnv({ sessionManager, model: { provider: "faux", id: "faux-1" } as never, thinkingLevel: "high" });
			assert.equal(env.PI_SESSION_ID, sessionManager.getSessionId());
			assert.equal(env.PI_SESSION_FILE, undefined, "an in-memory session has no file; the outer one's is gone");
			assert.equal(env.PI_PROVIDER, "faux");
			assert.equal(env.PI_MODEL, "faux-1");
			assert.equal(env.PI_REASONING_LEVEL, "high");
			assert.equal(env.PI_SCRATCH, scratchDir(sessionManager.getSessionId()));
			made.push(env.PI_SCRATCH!);
			assert.equal(env[`GIT_CONFIG_KEY_${Number(env.GIT_CONFIG_COUNT) - 1}`], "core.fsmonitor");
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			Object.assign(process.env, saved);
		}
	});
});
