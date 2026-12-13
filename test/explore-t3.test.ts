// The explore tool inside t3 (extensions/explore/t3-explorer.ts): the explorer is a t3 delegated task.
// A fake t3 stands in for the MCP bridge: delegate_task and t3_thread_send "run" the child by
// writing its delegation state (as the child extension does), so the whole path from the tool's
// execute to the rendered ranges runs for real.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EXPLORER_TOOLS } from "../extensions/explore/explorer.ts";
import explore, { type ExploreDetails } from "../extensions/explore/index.ts";
import { disposeT3Explorers, NATIVE_INSTRUCTIONS, T3_SYSTEM } from "../extensions/explore/t3-explorer.ts";
import { delegationsDir, parseMarker, readSpec } from "../extensions/workflow/delegation.ts";
import { T3_DELEGATE } from "../extensions/workflow/t3.ts";
import { type ChildRun, type FakeT3Options, fakeT3 as fakeT3In } from "./fixtures/fake-t3.ts";

let dir: string;
let repo: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "explore-t3-")));
	repo = join(dir, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	writeFileSync(join(repo, "src", "b.ts"), "export function cost() {\n\treturn 1;\n}\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fakeT3 = (runs: ChildRun[], options?: FakeT3Options) => fakeT3In(dir, runs, options);

/** The explore tool as registered, and a context for it inside t3 (or outside, without delegate_task). */
function exploreTool() {
	let tool: { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: ExploreDetails }> } | undefined;
	const pi = { registerTool: (t: never) => (tool = t), on: () => undefined, getActiveTools: () => [] } as unknown as ExtensionAPI;
	explore(pi, { agentDir: dir, modelRuntime: async () => assert.fail("no in-process explorer inside t3") });
	return tool!;
}

const context = (executeTool: unknown, entries: unknown[] = []) => ({
	cwd: repo,
	tools: [{ name: T3_DELEGATE }, { name: "read" }],
	executeTool,
	sessionManager: { getSessionId: () => "caller", getSessionFile: () => undefined, getSessionDir: () => dir, getBranch: () => [], getEntries: () => entries },
});

const run = (tool: ReturnType<typeof exploreTool>, ctx: unknown, question: string, signal?: AbortSignal) => tool.execute("call", { question }, signal, undefined, ctx);

afterEach(() => disposeT3Explorers("caller", dir));

describe("explore in t3", () => {
	test("the explorer starts as a pi child task; its result renders as ranges; a follow-up goes to the same thread", async () => {
		const t3 = fakeT3([
			{ result: { answer: "cost() is in src/b.ts:1.", ranges: "src/b.ts:1-3 definition" }, wrote: [join(repo, "src/new.ts")] },
			{ result: { answer: "It returns 1.", ranges: "src/b.ts:1-3" } },
		]);
		const tool = exploreTool();
		const ctx = context(t3.executeTool);
		const first = await run(tool, ctx, "Where is cost defined?\nmore");
		assert.equal(first.content[0]!.text, "cost() is in src/b.ts:1.\n\n[The explorer changed: src/new.ts]\n\nsrc/b.ts:1-3 (definition)\n```\nexport function cost() {\n\treturn 1;\n}\n```");
		assert.deepEqual(first.details.childSessions, ["child-session"]);
		assert.equal(first.details.explorer, "t3://thread-1");
		assert.equal(first.details.turns, 1);
		const [start] = t3.named("delegate_task");
		assert.equal(start!.args.title, "explore: Where is cost defined?");
		assert.deepEqual(start!.args.target, { providerInstanceId: "pi", model: "anthropic/claude-haiku-5-5", options: { thinking: "low" } });
		assert.equal(start!.args.schema, undefined, "the spec is prepared already: t3 gets no harness keys");
		const spec = readSpec(delegationsDir(dir), parseMarker(String(start!.args.task))!.id)!;
		assert.equal(spec.system, T3_SYSTEM);
		assert.deepEqual(spec.tools, EXPLORER_TOOLS);
		assert.deepEqual(Object.keys((spec.schema as { properties: object }).properties), ["answer", "ranges"]);

		const second = await run(tool, ctx, "And what does it return?");
		assert.equal(t3.named("delegate_task").length, 1, "the idle explorer is reused");
		const [send] = t3.named("t3_thread_send");
		assert.equal(send!.args.threadId, "thread-1");
		assert.match(String(send!.args.message), /run 2\n\nAnd what does it return\?$/);
		assert.equal(second.details.explorer, first.details.explorer);
		assert.deepEqual(second.details.childSessions, [], "linked once");
		assert.deepEqual(second.details.changed, [], "changes are per run");
	});

	test("malformed range lines are sent back once; still malformed, they are dropped", async () => {
		const t3 = fakeT3([{ result: { answer: "x", ranges: "src/b.ts the file" } }, { result: { answer: "fixed", ranges: "src/b.ts:2-2 return\nnot a range" } }]);
		const out = await run(exploreTool(), context(t3.executeTool), "q");
		const [send] = t3.named("t3_thread_send");
		assert.match(String(send!.args.message), /These lines are not ranges .*"src\/b\.ts the file"/);
		assert.equal(out.details.turns, 2);
		assert.equal(out.content[0]!.text, "fixed\n\nsrc/b.ts:2-2 (return)\n```\n\treturn 1;\n```");
	});

	test("a ranges field leaked into the answer is read as the ranges", async () => {
		const t3 = fakeT3([{ result: { answer: 'ok</answer>\n<parameter name="ranges">src/b.ts:1-1 sig', ranges: "" } }]);
		const out = await run(exploreTool(), context(t3.executeTool), "q");
		assert.equal(out.content[0]!.text, "ok\n\nsrc/b.ts:1-1 (sig)\n```\nexport function cost() {\n```");
	});

	test("a failed child run is an error and its explorer is dropped: the next question starts a new task", async () => {
		const t3 = fakeT3([{ error: "the request failed: overloaded" }, { result: { answer: "fine", ranges: "" } }]);
		const tool = exploreTool();
		const ctx = context(t3.executeTool);
		await assert.rejects(run(tool, ctx, "q"), /The explorer failed: the request failed: overloaded/);
		assert.equal(t3.named("task_cancel").length, 1, "the failed task is stopped");
		const out = await run(tool, ctx, "q2");
		assert.equal(out.content[0]!.text, "fine");
		assert.equal(t3.named("delegate_task").length, 2);
	});

	test("an aborted call cancels the task and frees the pool slot", async () => {
		const t3 = fakeT3([{ hang: true }, { result: { answer: "next", ranges: "" } }]);
		const tool = exploreTool();
		const ctx = context(t3.executeTool);
		const controller = new AbortController();
		const pending = run(tool, ctx, "q", controller.signal);
		for (let i = 0; !t3.named("t3_thread_wait").length; i++) {
			if (i > 400) assert.fail(`no wait: ${JSON.stringify(t3.calls.map((c) => c.name))}`);
			await new Promise((r) => setTimeout(r, 5));
		}
		controller.abort(new Error("stopped"));
		await assert.rejects(pending, /stopped/);
		assert.deepEqual(t3.named("task_cancel").map((c) => c.args.taskId), ["task-1"]);
		const out = await run(tool, ctx, "q2");
		assert.equal(out.content[0]!.text, "next");
		assert.equal(t3.named("delegate_task").length, 2, "the aborted thread is not reused");
	});

	test("outside t3 the in-process explorer runs", async () => {
		const tool = exploreTool();
		const ctx = { ...context(() => assert.fail("no t3 call")), tools: [{ name: "read" }] };
		await assert.rejects(run(tool, ctx, "q"), /no in-process explorer inside t3/);
	});

	test("routes by caller model and supports per-call model override with separate pools", async () => {
		const t3 = fakeT3([
			{ result: { answer: "from openai route", ranges: "" } },
			{ result: { answer: "from agy override", ranges: "" } },
		]);
		const tool = exploreTool();
		const ctx = { ...context(t3.executeTool), model: { provider: "openai", id: "gpt-5.4" } };
		const first = await tool.execute("call-1", { question: "q1" }, undefined, undefined, ctx);
		assert.equal(first.content[0]!.text, "from openai route");
		const second = await tool.execute("call-2", { question: "q2", model: "antigravity/gemini-4-hydrogen" }, undefined, undefined, ctx);
		assert.equal(second.content[0]!.text, "from agy override");
		const starts = t3.named("delegate_task");
		assert.equal(starts.length, 2, "different model targets use separate pool entries");
		assert.deepEqual(starts[0]!.args.target, { providerInstanceId: "pi", model: "gateway/gpt-6-luna", options: { thinking: "low" } });
		assert.deepEqual(starts[1]!.args.target, { providerInstanceId: "antigravity", model: "gemini-4-hydrogen", options: { thought_level: "low" } });
	});

	test("native (non-Pi) explorer receives inlined instructions, records threadId/run, accepts submit_result with done:false, and falls back to summary", async () => {
		const t3 = fakeT3([
			{ result: { answer: "submitted answer", ranges: "src/b.ts:1-3 def" }, done: false },
			{ noState: true, summary: "plain text fallback answer" },
		]);
		const tool = exploreTool();
		const ctx = context(t3.executeTool);
		const first = await tool.execute("call-1", { question: "Where is cost?", model: "antigravity/gemini-4-hydrogen" }, undefined, undefined, ctx);
		assert.equal(first.content[0]!.text, "submitted answer\n\nsrc/b.ts:1-3 (def)\n```\nexport function cost() {\n\treturn 1;\n}\n```");
		const [start] = t3.named("delegate_task");
		assert.ok(String(start!.args.task).includes(NATIVE_INSTRUCTIONS), "native explorer gets inlined instructions and schema on run 1");
		const spec = readSpec(delegationsDir(dir), parseMarker(String(start!.args.task))!.id)!;
		assert.equal(spec.threadId, "thread-1", "spec records child threadId for submit_result");
		assert.equal(spec.run, 1);

		const second = await tool.execute("call-2", { question: "Follow-up?", model: "antigravity/gemini-4-hydrogen" }, undefined, undefined, ctx);
		assert.equal(second.content[0]!.text, "plain text fallback answer");
		const updatedSpec = readSpec(delegationsDir(dir), spec.id)!;
		assert.equal(updatedSpec.run, 2);
	});

	test("resolves disabled default provider to enabled instance via orchestrator_capabilities, shares pool across aliases, and supports codex", async () => {
		const capabilities = {
			inheritedProviderInstanceId: "pi",
			providers: [
				{
					providerInstanceId: "antigravity",
					driverKind: "antigravity",
					models: [],
					canRunChildTask: false,
					canRunCrossProviderChildTask: false,
					constraints: ["Provider instance is disabled."],
				},
				{
					providerInstanceId: "antigravity_yunite",
					driverKind: "antigravity",
					models: [{ id: "gemini-4-hydrogen", options: [{ id: "thought_level", values: ["low", "medium", "high"] }] }],
					canRunChildTask: true,
					canRunCrossProviderChildTask: true,
					constraints: [],
				},
				{
					providerInstanceId: "codex",
					driverKind: "codex",
					models: [{ id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"] }] }],
					canRunChildTask: true,
					canRunCrossProviderChildTask: true,
					constraints: [],
				},
				{
					providerInstanceId: "pi",
					driverKind: "pi",
					models: [{ id: "anthropic/claude-haiku-5-5", options: [{ id: "thinking", values: ["low", "medium"] }] }],
					canRunChildTask: true,
					canRunCrossProviderChildTask: true,
					constraints: [],
				},
			],
		};
		const t3 = fakeT3(
			[
				{ result: { answer: "from yunite 1", ranges: "" }, done: false },
				{ result: { answer: "from yunite 2", ranges: "" }, done: false },
				{ noState: true, summary: "from codex plain text" },
			],
			{ capabilities },
		);
		const tool = exploreTool();
		const ctx = context(t3.executeTool);

		const first = await tool.execute("call-1", { question: "q1", model: "antigravity/gemini-4-hydrogen" }, undefined, undefined, ctx);
		assert.equal(first.content[0]!.text, "from yunite 1");

		// Alias `agy/gemini-4-hydrogen` resolves to the same `antigravity_yunite:gemini-4-hydrogen` pool and reuses the warm thread.
		const second = await tool.execute("call-2", { question: "q2", model: "agy/gemini-4-hydrogen" }, undefined, undefined, ctx);
		assert.equal(second.content[0]!.text, "from yunite 2");

		const third = await tool.execute("call-3", { question: "q3", model: "codex/gpt-6.2-sol" }, undefined, undefined, ctx);
		assert.equal(third.content[0]!.text, "from codex plain text");

		const starts = t3.named("delegate_task");
		assert.equal(starts.length, 2, "antigravity + agy share one thread; codex starts its own");
		assert.deepEqual(starts[0]!.args.target, {
			providerInstanceId: "antigravity_yunite",
			model: "gemini-4-hydrogen",
			options: { thought_level: "low" },
		});
		assert.deepEqual(starts[1]!.args.target, {
			providerInstanceId: "codex",
			model: "gpt-6.2-sol",
			options: { reasoningEffort: "low" },
		});
		assert.equal(t3.named("t3_thread_send").length, 1, "second call reused the antigravity_yunite thread");
	});
});
