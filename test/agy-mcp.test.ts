// Tests for the pi-harness MCP server (agy/mcp/server.ts + protocol.ts) and standalone `tool` CLI
// (agy/bin/tool.ts): tool discovery, note_improvement, goal, edit_blocks, workflow, and stdio framing.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { JsonObject } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { disposeExplorers } from "../extensions/explore/explorer.ts";
import { disposeT3Explorers } from "../extensions/explore/t3-explorer.ts";
import { fakeT3 } from "./fixtures/fake-t3.ts";
import { hashArm } from "../extensions/lib/experiments.ts";
import { detachLongCalls } from "../agy/mcp/detach.ts";
import { handleJsonRpc } from "../agy/mcp/protocol.ts";
import { handleHookEvent } from "../agy/hooks/dispatch.ts";
import { createHarnessMcpConfig, resolveLocalToolName } from "../agy/mcp/server.ts";
import { loadOwnWrites } from "../agy/state.ts";
import { delegationsDir, readState, writeSpec } from "../extensions/workflow/delegation.ts";
import { clampWaitMs, MAX_WAIT_MS } from "../extensions/workflow/run.ts";
import { HARNESS_ROOT } from "../extensions/lib/repository.ts";

let dir: string;
let dataDir: string;
let repoDir: string;

beforeEach(() => {
	for (const key of ["T3CODE_THREAD_ID", "AGY_ACP_FORCE_FILE_STORAGE", "ANTIGRAVITY_CONVERSATION_ID", "PI_HARNESS_CONVERSATION_ID"]) delete process.env[key];
	dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-mcp-")));
	dataDir = join(dir, "data");
	repoDir = join(dir, "repo");
	mkdirSync(repoDir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pi-harness MCP server", () => {
	test("exposes note_improvement, goal, edit_blocks, workflow, and saved workflows like fix_loop", async () => {
		// A harness without experiments: none withholds a tool.
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: dir, conversationId: "mcp-1" });
		const init = (await handleJsonRpc(config, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })) as {
			result: { serverInfo: { name: string } };
		};
		assert.equal(init.result.serverInfo.name, "pi-harness");

		const list = (await handleJsonRpc(config, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
			result: { tools: { name: string }[] };
		};
		const names = list.result.tools.map((t) => t.name);
		for (const expected of ["note_improvement", "goal", "edit_blocks", "workflow", "explore", "fix_loop"]) {
			assert.ok(names.includes(expected), `expected tool ${expected} in ${names.join(", ")}`);
		}
	});

	test("note_improvement appends to project backlog", async () => {
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: HARNESS_ROOT, conversationId: "mcp-note" });
		const res = (await handleJsonRpc(config, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "note_improvement",
				arguments: {
					scope: "project",
					observation: "Tests fail without fixture setup",
					proposal: "Document fixture setup in AGENTS.md",
					cwd: repoDir,
				},
			},
		})) as { result: { content: { text: string }[]; isError?: boolean } };
		assert.ok(!res.result.isError);
		const backlog = join(repoDir, ".agents", "improvements.md");
		assert.ok(existsSync(backlog));
		const text = readFileSync(backlog, "utf8");
		assert.match(text, /Tests fail without fixture setup/);
		assert.match(text, /Document fixture setup/);
	});

	test("edit_blocks applies atomic multi-file SEARCH/REPLACE and records own-writes", async () => {
		const f1 = join(repoDir, "one.txt");
		const f2 = join(repoDir, "two.txt");
		writeFileSync(f1, "hello world\n");
		writeFileSync(f2, "foo bar\n");

		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: HARNESS_ROOT, conversationId: "mcp-edit" });
		const blocks = [
			"one.txt",
			"<<<<<<< SEARCH",
			"hello world",
			"=======",
			"hello agy",
			">>>>>>> REPLACE",
			"two.txt",
			"<<<<<<< SEARCH",
			"foo bar",
			"=======",
			"foo baz",
			">>>>>>> REPLACE",
		].join("\n");

		const res = (await handleJsonRpc(config, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "edit_blocks", arguments: { blocks, cwd: repoDir } },
		})) as { result: { content: { text: string }[]; isError?: boolean } };
		assert.ok(!res.result.isError, res.result.content[0]?.text);
		assert.equal(readFileSync(f1, "utf8"), "hello agy\n");
		assert.equal(readFileSync(f2, "utf8"), "foo baz\n");

		const own = loadOwnWrites("mcp-edit", dataDir);
		assert.ok(own.files.has(f1));
		assert.ok(own.files.has(f2));
	});

	test("stdio JSON-RPC transport responds cleanly without corrupting stdout, started through a symlinked release path", async () => {
		// As agy starts it: ~/.pi/agent/harness/current is a symlink to the release.
		symlinkSync(HARNESS_ROOT, join(dir, "current"));
		const serverPath = join(dir, "current", "agy", "mcp", "server.ts");
		const child = spawn(process.execPath, [serverPath], {
			cwd: repoDir,
			env: { ...process.env, PLUGIN_DATA: dataDir },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const lines: string[] = [];
		let buffer = "";
		const waitLine = () =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("MCP stdio timeout")), 10_000);
				const onData = (chunk: Buffer) => {
					buffer += chunk.toString("utf8");
					const idx = buffer.indexOf("\n");
					if (idx >= 0) {
						clearTimeout(timer);
						child.stdout.off("data", onData);
						const line = buffer.slice(0, idx);
						buffer = buffer.slice(idx + 1);
						lines.push(line);
						resolve(JSON.parse(line) as Record<string, unknown>);
					}
				};
				child.stdout.on("data", onData);
			});

		try {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`);
			const initResp = await waitLine();
			assert.equal(initResp.id, 1);

			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
			const pingResp = await waitLine();
			assert.equal(pingResp.id, 2);
		} finally {
			child.kill();
		}
	});
});

describe("submit_result over MCP: a delegated child on Antigravity", () => {
	test("listed in delegated threads; waits for the parent to mark its delegation; checked against the schema; the run's state carries the result", async () => {
		const agentDir = join(dir, "agent");
		const delegations = delegationsDir(agentDir);
		const schema = { type: "object", properties: { ok: { type: "boolean" }, n: { type: "integer" } }, required: ["ok"] };
		const server = (threadId: string) => createHarnessMcpConfig({ cwd: repoDir, dataDir, agentDir, harnessRoot: dir, threadId, submitWaitMs: 1500 });
		const call = async (config: ReturnType<typeof createHarnessMcpConfig>, args: Record<string, unknown>) =>
			((await handleJsonRpc(config, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_result", arguments: args } })) as { result: { content: { text: string }[]; isError?: boolean } }).result;
		const names = (config: ReturnType<typeof createHarnessMcpConfig>) => config.listTools().map((t) => t.name);
		assert.ok(!names(server("thread-plain")).includes("submit_result"), "not in a thread no delegated task runs in");
		const child = server("thread:delegated-task:x");
		assert.ok(names(child).includes("submit_result"));
		assert.match((await call(child, { ok: true })).content[0]!.text, /No harness delegation runs in this thread \(thread:delegated-task:x\)/);
		// The parent marks the spec with the thread while the child's call waits.
		writeSpec(delegations, { id: "d-1", schema });
		setTimeout(() => writeSpec(delegations, { id: "d-1", schema, threadId: "thread:delegated-task:x", run: 2 }), 300);
		const wrong = await call(child, { ok: "maybe" });
		assert.equal(wrong.isError, true);
		assert.match(wrong.content[0]!.text, /The result must match this JSON Schema:\n\{\n {2}"type": "object"/);
		assert.equal(readState(delegations, "d-1"), undefined);
		const right = await call(child, { ok: true, n: "3" });
		assert.ok(!right.isError, right.content[0]!.text);
		assert.match(right.content[0]!.text, /^Result recorded\. End your run now: your final message must end with\n\n\nResult \(submit_result\):\n```json\n\{\n {2}"ok": true,\n {2}"n": 3\n\}\n```$/);
		assert.deepEqual(readState(delegations, "d-1"), { sessionId: "thread:delegated-task:x", cost: 0, run: 2, done: false, submitted: true, result: { ok: true, n: 3 } });
		writeSpec(delegations, { id: "d-1", threadId: "thread:delegated-task:other" });
		writeSpec(delegations, { id: "d-plain", threadId: "thread:delegated-task:x" });
		assert.match((await call(child, {})).content[0]!.text, /asks for no result/);
	});
});

describe("experiments over MCP", () => {
	test("a known session's arm A lacks the experiment's tools; arm B gets them; an unknown session runs no experiment", async () => {
		const harnessRoot = join(dir, "harness");
		mkdirSync(join(harnessRoot, "prompt", "experiments"), { recursive: true });
		writeFileSync(join(harnessRoot, "prompt", "experiments", "explore.md"), ["---", "status: running", "hypothesis: test", "tools: explore", "---", "Ask explore first."].join("\n"));
		const idIn = (arm: "A" | "B") => Array.from({ length: 50 }, (_, i) => `conv-${i}`).find((id) => hashArm(id, "explore") === arm)!;
		const session = async (conversationId: string | undefined) => {
			const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot, ...(conversationId ? { conversationId } : {}) });
			const list = (await handleJsonRpc(config, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string }[] } };
			const call = (await handleJsonRpc(config, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "explore", arguments: { question: "" } } })) as { result: { content: { text: string }[] } };
			return { explore: list.result.tools.some((t) => t.name === "explore"), call: call.result.content[0]!.text };
		};
		const a = await session(idIn("A"));
		assert.equal(a.explore, false);
		assert.match(a.call, /not available in this session/);
		assert.deepEqual(await session(idIn("B")), { explore: true, call: "explore requires a non-empty `question`." });
		assert.deepEqual(await session(undefined), { explore: true, call: "explore requires a non-empty `question`." });
	});
});

describe("explore over MCP", () => {
	test("an explorer in the given cwd answers; the ranges come verbatim; it changes files only on request", async () => {
		const faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
		try {
			const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
			runtime.registerProvider("faux", {
				baseUrl: "http://localhost:0",
				apiKey: "faux",
				api: faux.api,
				models: [{ id: "faux-1", name: "Faux", api: faux.api, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8000 }],
			});
			const worktree = join(dir, "worktree");
			mkdirSync(join(worktree, "src"), { recursive: true });
			writeFileSync(join(worktree, "src", "b.ts"), "export function cost() {\n\treturn 1;\n}\n");
			const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, agentDir: join(dir, "agent"), harnessRoot: dir, conversationId: "mcp-explore", modelRuntime: async () => runtime, exploreModel: "faux/faux-1", t3Mcp: null });
			const call = (name: string, args: JsonObject) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
			faux.setResponses([call("grep", { pattern: "cost", path: "src" }), call("report", { answer: "cost() is in src/b.ts:1.", ranges: "src/b.ts:1-3 definition" })]);

			const res = (await handleJsonRpc(config, {
				jsonrpc: "2.0",
				id: 9,
				method: "tools/call",
				params: { name: "explore", arguments: { question: "Where is cost?", paths: ["src"], cwd: worktree } },
			})) as { result: { content: { text: string }[]; isError?: boolean } };
			assert.ok(!res.result.isError, res.result.content[0]?.text);
			assert.equal(res.result.content[0]!.text, "cost() is in src/b.ts:1.\n\nsrc/b.ts:1-3 (definition)\n```\nexport function cost() {\n\treturn 1;\n}\n```");
			assert.equal(faux.getPendingResponseCount(), 0);

			const empty = (await handleJsonRpc(config, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "explore", arguments: { question: "  " } } })) as { result: { isError?: boolean } };
			assert.equal(empty.result.isError, true);
		} finally {
			disposeExplorers("mcp-explore");
			faux.unregister();
		}
	});

	test("inside T3 the explorer is a t3 child thread, as in Pi; a follow-up goes to the same thread", async () => {
		const agentDir = join(dir, "agent");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(join(repoDir, "src", "b.ts"), "export function cost() {\n\treturn 1;\n}\n");
		const t3 = fakeT3(agentDir, [{ result: { answer: "cost() is in src/b.ts:1.", ranges: "src/b.ts:1-3 definition" } }, { result: { answer: "It returns 1.", ranges: "" } }]);
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, agentDir, harnessRoot: dir, conversationId: "mcp-explore-t3", t3Mcp: t3, modelRuntime: async () => assert.fail("no in-process explorer inside T3") });
		const ask = async (id: number, question: string) => {
			const res = (await handleJsonRpc(config, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "explore", arguments: { question } } })) as { result: { content: { text: string }[]; isError?: boolean } };
			assert.ok(!res.result.isError, res.result.content[0]?.text);
			return res.result.content[0]!.text;
		};
		try {
			assert.equal(await ask(11, "Where is cost?"), "cost() is in src/b.ts:1.\n\nsrc/b.ts:1-3 (definition)\n```\nexport function cost() {\n\treturn 1;\n}\n```");
			const [start] = t3.named("delegate_task");
			assert.equal(start!.args.title, "explore: Where is cost?");
			assert.deepEqual(start!.args.target, { providerInstanceId: "antigravity", model: "gemini-4-hydrogen", options: { thought_level: "low" } });
			assert.equal(await ask(12, "What does it return?"), "It returns 1.");
			assert.equal(t3.named("delegate_task").length, 1, "the idle explorer is reused");
			assert.equal(t3.named("t3_thread_send")[0]!.args.threadId, "thread-1");
		} finally {
			disposeT3Explorers("mcp-explore-t3", agentDir);
		}
	});
});

describe("calls that outlast the detach time move to the background", () => {
	/** Resolves with the next message `deliver` gets. */
	const inbox = () => {
		const messages: string[] = [];
		let wake: (() => void) | undefined;
		return {
			messages,
			deliver: async (message: string) => {
				messages.push(message);
				wake?.();
			},
			next: () => new Promise<void>((resolve) => (messages.length ? resolve() : (wake = resolve))),
		};
	};
	const call = (config: ReturnType<typeof createHarnessMcpConfig>, id: number, name: string, args: Record<string, unknown>) =>
		handleJsonRpc(config, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { content: { text: string }[]; isError?: boolean } }>;

	test("a goal check longer than the detach time answers at once; its result is delivered and written when it ends", async () => {
		const box = inbox();
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: dir, conversationId: "mcp-bg", detachAfterMs: 100, deliver: box.deliver });
		await call(config, 1, "goal", { action: "set", objective: "Slow check passes", check: "sleep 0.6" });
		const started = Date.now();
		const res = await call(config, 2, "goal", { action: "achieved" });
		assert.ok(Date.now() - started < 500, "the call answers before its check ends");
		assert.ok(!res.result.isError);
		const text = res.result.content[0]!.text;
		const id = /\(call (goal-[0-9a-f]{8})\)/.exec(text)?.[1];
		assert.ok(id, text);
		assert.match(text, /moved to the background/);
		assert.match(text, /arrives as a new message in this thread/);
		const file = join(dataDir, "background-calls", `${id}.md`);
		assert.equal(existsSync(file), false, "no result before the call ends");

		await box.next();
		assert.equal(box.messages.length, 1);
		assert.match(box.messages[0]!, new RegExp(`^Background call ${id} \\(\`goal\`\\) finished:\\n\\n`));
		assert.match(readFileSync(file, "utf8"), new RegExp(`^# goal \\(${id}\\) finished\\n`));
		const shown = await call(config, 3, "goal", { action: "show" });
		assert.match(shown.result.content[0]!.text, /^Goal \(achieved/, "the background check finished the goal");
	});

	test("a failing background call is delivered as failed; without a thread its notice names the result file", async () => {
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: dir, conversationId: "mcp-bg-fail", detachAfterMs: 100 });
		await call(config, 1, "goal", { action: "set", objective: "Never passes", check: "sleep 0.4; echo broken; exit 3" });
		const res = await call(config, 2, "goal", { action: "achieved" });
		const text = res.result.content[0]!.text;
		const id = /\(call (goal-[0-9a-f]{8})\)/.exec(text)?.[1];
		assert.ok(id, text);
		const file = join(dataDir, "background-calls", `${id}.md`);
		assert.match(text, new RegExp(`written to ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} when it ends`));
		assert.doesNotMatch(text, /new message/);
		while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 50));
		const written = readFileSync(file, "utf8");
		assert.match(written, new RegExp(`^# goal \\(${id}\\) failed\\n`));
		assert.match(written, /broken/);
	});

	test("a fast call answers itself; a slow call that throws is delivered as failed", async () => {
		const box = inbox();
		const wrapped = detachLongCalls(
			async (name) => {
				if (name === "fast") return { content: [{ type: "text", text: "quick" }] };
				await new Promise((resolve) => setTimeout(resolve, 150));
				throw new Error("exploded late");
			},
			{ dir: join(dir, "calls"), afterMs: 50, deliver: box.deliver },
		);
		assert.deepEqual(await wrapped("fast", {}), { content: [{ type: "text", text: "quick" }] });
		const slow = await wrapped("slow", {});
		assert.match(slow.content[0]!.text, /^`slow` still runs after 50 ms, so it moved to the background \(call slow-[0-9a-f]{8}\)/);
		await box.next();
		assert.match(box.messages[0]!, /^Background call slow-[0-9a-f]{8} \(`slow`\) failed:\n\nexploded late$/);
		assert.equal(box.messages.length, 1, "the fast call delivers nothing");
	});

	test("explore stays in the foreground even past detachAfterMs and never moves to the background", async () => {
		const agentDir = join(dir, "agent");
		const box = inbox();
		const t3 = fakeT3(agentDir, [{ result: { answer: "slow explore finished", ranges: "" }, done: false, delayMs: 180 }]);
		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			conversationId: "mcp-explore-fg",
			detachAfterMs: 50,
			deliver: box.deliver,
			t3Mcp: t3,
			modelRuntime: async () => assert.fail("no in-process explorer inside T3"),
		});
		try {
			const res = await call(config, 1, "explore", { question: "Slow question?" });
			assert.ok(!res.result.isError, res.result.content[0]?.text);
			assert.equal(res.result.content[0]!.text, "slow explore finished");
			assert.equal(box.messages.length, 0, "explore did not detach to background");
		} finally {
			disposeT3Explorers("mcp-explore-fg", agentDir);
		}
	});

	test("a delegated explorer thread whose spec excludes explore cannot call explore recursively", async () => {
		const agentDir = join(dir, "agent");
		writeSpec(delegationsDir(agentDir), { id: "exp-1", tools: ["read", "grep", "bash"], threadId: "thread:delegated-task:child-1", run: 1 });
		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			threadId: "thread:delegated-task:child-1",
		});
		const res = await call(config, 1, "explore", { question: "Nested?" });
		assert.equal(res.result.isError, true);
		assert.match(res.result.content[0]!.text, /not available in this delegated thread/);
	});

	test("explore exceeding exploreWaitSliceMs returns a foreground wait handle and completes via explore({ wait }) across multiple slices", async () => {
		const agentDir = join(dir, "agent");
		const box = inbox();
		const t3 = fakeT3(agentDir, [{ result: { answer: "finished after multiple slices", ranges: "" }, done: false, delayMs: 220 }]);
		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			conversationId: "mcp-explore-wait",
			detachAfterMs: 30,
			exploreWaitSliceMs: 80,
			deliver: box.deliver,
			t3Mcp: t3,
			modelRuntime: async () => assert.fail("no in-process explorer inside T3"),
		});
		try {
			const first = await call(config, 1, "explore", { question: "Long question?" });
			assert.ok(!first.result.isError, first.result.content[0]?.text);
			const id = /\{"wait": "(exp-[0-9a-f]{8})"\}/.exec(first.result.content[0]!.text)?.[1];
			assert.ok(id, first.result.content[0]!.text);

			const second = await call(config, 2, "explore", { wait: id });
			assert.ok(!second.result.isError, second.result.content[0]?.text);
			assert.match(second.result.content[0]!.text, new RegExp(`"wait": "${id}"`), "still running on slice 2");

			const third = await call(config, 3, "explore", { wait: id });
			assert.ok(!third.result.isError, third.result.content[0]?.text);
			assert.equal(third.result.content[0]!.text, "finished after multiple slices");
			assert.equal(box.messages.length, 0, "never moved to background or queued a message");

			const stale = await call(config, 4, "explore", { wait: id });
			assert.equal(stale.result.isError, true);
			assert.match(stale.result.content[0]!.text, /No pending explore call/);
		} finally {
			disposeT3Explorers("mcp-explore-wait", agentDir);
		}
	});
});

/** Runs agy's `tool` CLI in `cwd` without blocking the event loop (a test server may answer it). */
function runTool(args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; input?: string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [join(HARNESS_ROOT, "agy", "bin", "tool.ts"), ...args], { cwd: options.cwd, env: { ...process.env, ...options.env } });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		child.stdin.end(options.input ?? "");
	});
}

describe("tool CLI: Pi's `tool` for agy shells", () => {
	test("lists and calls the harness tools with Pi's syntax; unknown tools and bad arguments are usage errors", async () => {
		// In arm B of the running explore experiment, whose tool arm A lacks.
		const conversation = Array.from({ length: 50 }, (_, i) => `cli-${i}`).find((id) => hashArm(id, "explore") === "B")!;
		const env = { PLUGIN_DATA: dataDir, ANTIGRAVITY_CONVERSATION_ID: conversation };
		const list = await runTool(["--help"], { cwd: repoDir, env });
		assert.equal(list.code, 0);
		for (const name of ["edit", "read", "goal", "workflow", "explore", "fix_loop", "note_improvement"]) assert.match(list.stdout, new RegExp(`^  ${name} `, "m"), name);
		const set = await runTool(["goal", "set", "--objective", "ship it"], { cwd: repoDir, env });
		assert.equal(set.code, 0, set.stderr);
		assert.match((await runTool(["goal", "show"], { cwd: repoDir, env })).stdout, /ship it/);
		writeFileSync(join(repoDir, "x.txt"), "one\ntwo\nthree\n");
		mkdirSync(join(repoDir, "sub"));
		assert.equal((await runTool(["read", "../x.txt", "--offset", "2", "--limit", "1"], { cwd: join(repoDir, "sub"), env })).stdout, "two\n", "a path is the shell's, after a cd");
		const unknown = await runTool(["nope"], { cwd: repoDir, env });
		assert.deepEqual([unknown.code, /unknown tool "nope"/.test(unknown.stderr)], [2, true]);
		const bad = await runTool(["goal", "--bogus", "1"], { cwd: repoDir, env });
		assert.equal(bad.code, 2);
	});

	test("inside T3 it reaches T3's tools through its MCP endpoint: session, authorization, SSE answers, server requests", async () => {
		const { createServer } = await import("node:http");
		const seen: { method: string; rpc?: string; auth?: string; session?: string }[] = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const message = body ? (JSON.parse(body) as { id?: string; method?: string; params?: { cursor?: string; arguments?: { text?: string } } }) : {};
				seen.push({ method: req.method!, ...(message.method ? { rpc: message.method } : {}), auth: req.headers.authorization, session: req.headers["mcp-session-id"] as string | undefined });
				const sse = (...messages: unknown[]) => {
					res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-1" });
					res.end(messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(""));
				};
				if (req.method === "DELETE" || !message.id) return void res.writeHead(202).end();
				if (message.method === "initialize") return sse({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t3" } } });
				if (message.method === "tools/list")
					return sse({
						jsonrpc: "2.0",
						id: message.id,
						result: message.params?.cursor
							? { tools: [{ name: "goal", description: "shadowed by the harness's", inputSchema: { type: "object" } }] }
							: { tools: [{ name: "t3_echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }], nextCursor: "2" },
					});
				if (message.method === "tools/call")
					// A server request (ping) before the answer, as a stream may carry.
					return sse({ jsonrpc: "2.0", id: "srv-1", method: "ping" }, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `echo: ${message.params?.arguments?.text}` }] } });
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = server.address() as { port: number };
			const env = { PLUGIN_DATA: dataDir, T3_ACP_MCP_ENDPOINT: `http://127.0.0.1:${port}/mcp`, T3_ACP_MCP_AUTHORIZATION: "Bearer secret" };
			const call = await runTool(["t3_echo", "--text", "hi there"], { cwd: repoDir, env });
			assert.deepEqual([call.code, call.stdout], [0, "echo: hi there\n"], call.stderr);
			assert.ok(seen.every((r) => r.auth === "Bearer secret"));
			assert.deepEqual(seen.map((r) => r.rpc ?? r.method), ["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call", "ping", "DELETE"].map((m) => (m === "ping" ? "POST" : m)), "both pages, the ping answered, the session ended");
			assert.ok(seen.slice(1).every((r) => r.session === "s-1"));
			seen.length = 0;
			// A harness tool never asks T3; the list names T3's tools, a name the harness has stays the harness's.
			assert.equal((await runTool(["goal", "show"], { cwd: repoDir, env })).code, 0);
			assert.deepEqual(seen, []);
			const list = await runTool(["--help"], { cwd: repoDir, env });
			assert.match(list.stdout, /^ {2}t3_echo +Echo text\.$/m);
			assert.doesNotMatch(list.stdout, /shadowed/);
		} finally {
			server.close();
		}
	});
});

describe("standalone tool CLI", () => {
	test("tool edit - applies stdin SEARCH/REPLACE blocks and updates own-writes", () => {
		const target = join(repoDir, "sample.txt");
		writeFileSync(target, "alpha\nbeta\n");
		const toolScript = join(HARNESS_ROOT, "agy", "bin", "tool.ts");
		const input = [
			"sample.txt",
			"<<<<<<< SEARCH",
			"alpha",
			"=======",
			"ALPHA",
			">>>>>>> REPLACE",
		].join("\n");

		const out = execFileSync(process.execPath, [toolScript, "edit", "-"], {
			cwd: repoDir,
			input,
			encoding: "utf8",
			env: { ...process.env, PLUGIN_DATA: dataDir, ANTIGRAVITY_CONVERSATION_ID: "cli-edit-conv" },
		});
		assert.match(out, /sample\.txt/);
		assert.equal(readFileSync(target, "utf8"), "ALPHA\nbeta\n");
		assert.ok(loadOwnWrites("cli-edit-conv", dataDir).files.has(target));
	});
});

describe("workflow waitMs, executeTool, and saved-workflow own-writes over MCP", () => {
	const call = (config: ReturnType<typeof createHarnessMcpConfig>, id: number, name: string, args: Record<string, unknown>) =>
		handleJsonRpc(config, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) as Promise<{
			result: { content: { text: string }[]; isError?: boolean };
		}>;

	const makeRuntime = async () => ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });

	test("clampWaitMs clamps to 0..MAX_WAIT_MS and ignores missing/non-finite values", () => {
		assert.equal(clampWaitMs(undefined), undefined);
		assert.equal(clampWaitMs("500"), undefined);
		assert.equal(clampWaitMs(Number.NaN), undefined);
		assert.equal(clampWaitMs(-100), 0);
		assert.equal(clampWaitMs(0), 0);
		assert.equal(clampWaitMs(250.6), 251);
		assert.equal(clampWaitMs(999_999), MAX_WAIT_MS);
	});

	test("workflow with waitMs returns synchronously when fast and falls back to background when slow", async () => {
		const agentDir = join(dir, "agent");
		const runtime = await makeRuntime();
		const delivered: string[] = [];
		let wake: (() => void) | undefined;
		const nextDelivery = () => new Promise<void>((resolve) => (delivered.length ? resolve() : (wake = resolve)));
		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			conversationId: "mcp-waitms",
			detachAfterMs: 30,
			modelRuntime: async () => runtime,
			deliver: async (msg) => {
				delivered.push(msg);
				wake?.();
			},
		});

		// Fast script with waitMs: 5000 finishes synchronously even though default detachAfterMs is 30 ms.
		const fast = await call(config, 1, "workflow", {
			code: "await shell('sleep 0.08'); return { ok: true, sum: 42 };",
			budget: 0.1,
			waitMs: 5000,
		});
		assert.ok(!fast.result.isError, fast.result.content[0]?.text);
		assert.match(fast.result.content[0]!.text, /sum: 42/);
		assert.doesNotMatch(fast.result.content[0]!.text, /moved to the background/);
		assert.equal(delivered.length, 0);

		// Slow script exceeding waitMs: 50 falls back seamlessly to background and delivers when done.
		const t0 = Date.now();
		const slow = await call(config, 2, "workflow", {
			code: "await shell('sleep 0.35'); return 'slow-finished';",
			budget: 0.1,
			waitMs: 50,
		});
		assert.ok(Date.now() - t0 < 300, "returned background notice before slow script finished");
		assert.ok(!slow.result.isError, slow.result.content[0]?.text);
		assert.match(slow.result.content[0]!.text, /moved to the background \(call workflow-[0-9a-f]{8}\)/);

		await nextDelivery();
		assert.equal(delivered.length, 1);
		assert.match(delivered[0]!, /slow-finished/);
	});

	test("waitMs schema exposes minimum 0 and maximum MAX_WAIT_MS on workflow and saved workflows", () => {
		const config = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: dir, conversationId: "mcp-schema" });
		const tools = config.listTools();
		for (const name of ["workflow", "fix_loop"]) {
			const tool = tools.find((t) => t.name === name);
			assert.ok(tool, `expected tool ${name}`);
			const waitMs = ((tool.inputSchema.properties as Record<string, Record<string, unknown>> | undefined) ?? {}).waitMs;
			assert.equal(waitMs?.minimum, 0, `${name} waitMs.minimum`);
			assert.equal(waitMs?.maximum, MAX_WAIT_MS, `${name} waitMs.maximum`);
		}
	});

	test("makeRunEnv wires executeTool with canonical name resolution, saved-workflow refusal, cwd confinement, and anti-spoofing", async () => {
		const local = new Set(["edit_blocks", "note_improvement", "goal", "explore"]);
		const saved = new Set(["fix_loop"]);
		assert.deepEqual(resolveLocalToolName("edit_blocks", local, saved), { local: "edit_blocks" });
		assert.deepEqual(resolveLocalToolName("mcp__pi-harness__edit_blocks", local, saved), { local: "edit_blocks" });
		assert.deepEqual(resolveLocalToolName("mcp_pi-harness_edit_blocks", local, saved), { local: "edit_blocks" });
		assert.deepEqual(resolveLocalToolName("fix_loop", local, saved), { savedWorkflow: "fix_loop" });
		assert.deepEqual(resolveLocalToolName("mcp_pi-harness_fix_loop", local, saved), { savedWorkflow: "fix_loop" });
		assert.deepEqual(resolveLocalToolName("mcp__pi-lens__pilens_diagnostics", local, saved), { external: true, externalServer: "pi-lens" });
		assert.deepEqual(resolveLocalToolName("mcp__my_server__do_thing", local, saved), { external: true, externalServer: "my_server" });
		assert.deepEqual(resolveLocalToolName("mcp_my_server_do_thing", local, saved), { external: true });
		assert.deepEqual(resolveLocalToolName("nonexistent", local, saved), { unknown: true });

		const agentDir = join(dir, "agent");
		const runtime = await makeRuntime();
		const worktree = join(dir, "other-wt");
		mkdirSync(join(worktree, "sub"), { recursive: true });
		const file = join(worktree, "target.txt");
		const subFile = join(worktree, "sub", "nested.txt");
		writeFileSync(file, "alpha\nbeta\n");
		writeFileSync(subFile, "before\n");

		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			conversationId: "mcp-exec-tool",
			modelRuntime: async () => runtime,
		});

		// Bare `tools.edit_blocks`, Antigravity `tools["mcp_pi-harness_edit_blocks"]`, Pi `tools["mcp__pi-harness__note_improvement"]`,
		// relative `cwd: "sub"` resolved against workflow `cwd` (not server `defaultCwd`), and spoofed `conversation_id` ignored.
		const okRes = await call(config, 1, "workflow", {
			cwd: worktree,
			code: `
				const r1 = await tools.edit_blocks({
					blocks: "target.txt\\n<<<<<<< SEARCH\\nalpha\\n=======\\nALPHA\\n>>>>>>> REPLACE",
					conversation_id: "spoofed-session"
				});
				const r2 = await tools["mcp_pi-harness_edit_blocks"]({
					blocks: "target.txt\\n<<<<<<< SEARCH\\nbeta\\n=======\\nBETA\\n>>>>>>> REPLACE",
					conversation_id: ""
				});
				const rSub = await tools.edit_blocks({
					cwd: "sub",
					blocks: "nested.txt\\n<<<<<<< SEARCH\\nbefore\\n=======\\nafter\\n>>>>>>> REPLACE"
				});
				const r3 = await tools["mcp__pi-harness__note_improvement"]({
					scope: "project",
					observation: "obs",
					proposal: "prop"
				});
				return { r1, r2, rSub, r3 };
			`,
			budget: 0.1,
			waitMs: 5000,
		});
		assert.ok(!okRes.result.isError, okRes.result.content[0]?.text);
		assert.equal(readFileSync(file, "utf8"), "ALPHA\nBETA\n");
		assert.equal(readFileSync(subFile, "utf8"), "after\n");
		assert.ok(existsSync(join(worktree, ".agents", "improvements.md")));
		assert.ok(loadOwnWrites("mcp-exec-tool", dataDir).files.has(file), "own-writes recorded under real conversationId");
		assert.ok(loadOwnWrites("mcp-exec-tool", dataDir).files.has(subFile), "relative cwd resolved inside workflow cwd");
		assert.equal(loadOwnWrites("spoofed-session", dataDir).files.size, 0, "spoofed conversation_id was not written");

		// Saved workflows are refused via tools.* and directed to workflows.*
		const wfRes = await call(config, 2, "workflow", {
			code: `await tools.fix_loop({ goal: "x", files: ["a"], check: "true" });`,
			budget: 0.1,
			waitMs: 5000,
		});
		assert.equal(wfRes.result.isError, true);
		assert.match(wfRes.result.content[0]!.text, /saved workflow.*workflows\.fix_loop/);

		// External MCP server tools return actionable errors without truncating `_` server names.
		const extRes = await call(config, 3, "workflow", {
			code: `await tools["mcp__pi-lens__pilens_diagnostics"]({});`,
			budget: 0.1,
			waitMs: 5000,
		});
		assert.equal(extRes.result.isError, true);
		assert.match(extRes.result.content[0]!.text, /external MCP server "pi-lens"/);
		assert.match(extRes.result.content[0]!.text, /Available local tools:.*edit_blocks/);

		const extUnderscore = await call(config, 4, "workflow", {
			code: `await tools["mcp_my_server_do_thing"]({});`,
			budget: 0.1,
			waitMs: 5000,
		});
		assert.equal(extUnderscore.result.isError, true);
		assert.match(extUnderscore.result.content[0]!.text, /belongs to an external MCP server/);
		assert.doesNotMatch(extUnderscore.result.content[0]!.text, /server "my"/);

		// Unknown local tool lists available local tools (excluding saved workflows).
		const unkRes = await call(config, 5, "workflow", {
			code: `await tools.does_not_exist({});`,
			budget: 0.1,
			waitMs: 5000,
		});
		assert.equal(unkRes.result.isError, true);
		assert.match(unkRes.result.content[0]!.text, /Unknown local tool "does_not_exist"/);
		assert.match(unkRes.result.content[0]!.text, /Available local tools:.*edit_blocks/);
		assert.doesNotMatch(unkRes.result.content[0]!.text, /fix_loop/);
	});

	test("in-process delegate under Agy MCP does not crash on missing ask_user (askUp gated)", async () => {
		const faux = registerFauxProvider({ models: [{ id: "faux-1" }] });
		try {
			const runtime = await makeRuntime();
			runtime.registerProvider("faux", {
				baseUrl: "http://localhost:0",
				apiKey: "faux",
				api: faux.api,
				models: [{ id: "faux-1", name: "Faux", api: faux.api, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8000 }],
			});
			faux.setResponses([fauxAssistantMessage("delegate done")]);
			const config = createHarnessMcpConfig({
				cwd: repoDir,
				dataDir,
				agentDir: join(dir, "agent"),
				harnessRoot: dir,
				conversationId: "mcp-delegate-askup",
				modelRuntime: async () => runtime,
			});
			const res = await call(config, 1, "workflow", {
				code: `
					const d = delegate({ target: { model: "faux/faux-1" }, tools: ["read"] });
					const out = await d.run("say hi");
					return out.text;
				`,
				budget: 0.5,
				waitMs: 5000,
			});
			assert.ok(!res.result.isError, res.result.content[0]?.text);
			assert.match(res.result.content[0]!.text, /delegate done/);
		} finally {
			faux.unregister();
		}
	});

	test("saved project workflow tracks only declared own files; concurrent foreign edits, changedByOthers, and failing runs stay blocked", async () => {
		const agentDir = join(dir, "agent");
		const runtime = await makeRuntime();
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repoDir, ...args], {
				encoding: "utf8",
				env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
			});
		git("init", "-q", "-b", "main");
		writeFileSync(join(repoDir, "clean.txt"), "before\n");
		writeFileSync(join(repoDir, "declared.txt"), "before\n");
		writeFileSync(join(repoDir, "foreign-touched.txt"), "orig\n");
		writeFileSync(join(repoDir, "foreign-untouched.txt"), "orig\n");
		writeFileSync(join(repoDir, "concurrent-foreign.txt"), "orig\n");
		writeFileSync(join(repoDir, "other-flagged.txt"), "orig\n");
		writeFileSync(join(repoDir, "fail-edit.txt"), "orig\n");
		mkdirSync(join(repoDir, ".pi", "workflows"), { recursive: true });
		// A workflow that writes `clean.txt` (named in shell), `declared.txt` (via script without naming on shell line, returned in changed_files),
		// touches `foreign-touched.txt`, and reports `other-flagged.txt` in `changedByOthers` (like fix_loop).
		writeFileSync(
			join(repoDir, "script.mjs"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync("declared.txt", "from-script\\n");\nwriteFileSync("concurrent-foreign.txt", "concurrent-other-agent\\n");\n`,
		);
		writeFileSync(
			join(repoDir, ".pi", "workflows", "mini_codemod.ts"),
			[
				'export const meta = { description: "Test codemod", budget: 0.1, parameters: { type: "object", properties: {} } };',
				"export default async function () {",
				"  await shell(\"printf 'after\\n' > clean.txt && printf 'new\\n' > created.txt && printf 'codemod\\n' >> foreign-touched.txt && printf 'other\\n' > other-flagged.txt\");",
				"  await shell('node script.mjs');",
				"  return { ok: true, changed_files: ['declared.txt'], changedByOthers: ['other-flagged.txt'], summary: 'codemod-ok' };",
				"}",
			].join("\n"),
		);
		writeFileSync(
			join(repoDir, ".pi", "workflows", "failing_codemod.ts"),
			[
				'export const meta = { description: "Failing codemod", budget: 0.1, parameters: { type: "object", properties: {} } };',
				"export default async function () {",
				"  await shell(\"printf 'partial\\n' > fail-edit.txt\");",
				"  throw new Error('boom');",
				"}",
			].join("\n"),
		);
		git("add", "-A");
		git("commit", "-qm", "init");

		// Simulate pre-existing foreign edits by another agent before the workflow runs.
		writeFileSync(join(repoDir, "foreign-touched.txt"), "foreign\n");
		writeFileSync(join(repoDir, "foreign-untouched.txt"), "foreign\n");

		const convId = "mcp-saved-wf-own";
		const config = createHarnessMcpConfig({
			cwd: repoDir,
			dataDir,
			agentDir,
			harnessRoot: dir,
			conversationId: convId,
			modelRuntime: async () => runtime,
		});

		const res = await call(config, 1, "mini_codemod", { cwd: repoDir, waitMs: 5000 });
		assert.ok(!res.result.isError, res.result.content[0]?.text);
		assert.match(res.result.content[0]!.text, /codemod-ok/);

		const failed = await call(config, 2, "failing_codemod", { cwd: repoDir, waitMs: 5000 });
		assert.equal(failed.result.isError, true);

		const preCommit = (cmd: string) =>
			handleHookEvent(
				{
					hookEventName: "PreToolUse",
					conversationId: convId,
					toolCall: { id: `tc-${cmd}`, name: "run_command", args: { CommandLine: cmd, Cwd: repoDir } },
				},
				{ dataDir, harnessRoot: dir },
			);

		// Legitimate workflow edits (named in shell or explicitly declared in changed_files) commit cleanly.
		assert.equal((await preCommit("git commit --only clean.txt -m ok")).decision, "allow");
		assert.equal((await preCommit("git commit --only declared.txt -m ok")).decision, "allow");
		assert.equal((await preCommit("git add created.txt && git commit -m ok")).decision, "allow");

		// Concurrent foreign edit (not declared, not named in shell) stays strictly blocked!
		const blockedConcurrent = await preCommit("git commit --only concurrent-foreign.txt -m nope");
		assert.equal(blockedConcurrent.decision, "deny");
		assert.match(String(blockedConcurrent.reason), /concurrent-foreign\.txt/);

		// File listed in changedByOthers (like fix_loop) stays strictly blocked!
		const blockedOthers = await preCommit("git commit --only other-flagged.txt -m nope");
		assert.equal(blockedOthers.decision, "deny");
		assert.match(String(blockedOthers.reason), /other-flagged\.txt/);

		// File edited by a throwing/failing workflow is NOT claimed!
		const blockedFailed = await preCommit("git commit --only fail-edit.txt -m nope");
		assert.equal(blockedFailed.decision, "deny");
		assert.match(String(blockedFailed.reason), /fail-edit\.txt/);

		// Pre-existing foreign edits stay strictly blocked, whether touched by the workflow or not.
		const blockedTouched = await preCommit("git commit --only foreign-touched.txt -m nope");
		assert.equal(blockedTouched.decision, "deny");
		assert.match(String(blockedTouched.reason), /foreign-touched\.txt.*had uncommitted changes before your first edit/);

		const blockedUntouched = await preCommit("git commit --only foreign-untouched.txt -m nope");
		assert.equal(blockedUntouched.decision, "deny");
		assert.match(String(blockedUntouched.reason), /foreign-untouched\.txt/);
	});
});
