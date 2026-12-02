// Tests for Antigravity lifecycle hooks (agy/hooks/dispatch.ts): SessionStart A/B arms,
// PreToolUse guards (git, commit own-writes, message file, setsid, thread-wait), PostToolUse
// tracking, PreInvocation live rule & goal injection, and Stop goal enforcement.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { HARNESS_ROOT } from "../extensions/lib/repository.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { runGoalAction } from "../agy/goal-runtime.ts";
import { handleHookEvent } from "../agy/hooks/dispatch.ts";
import { handleJsonRpc } from "../agy/mcp/protocol.ts";
import { createHarnessMcpConfig } from "../agy/mcp/server.ts";
import { type T3Mcp, queueToThread } from "../agy/t3-mcp.ts";
import type { AskStatus } from "../extensions/goal/wait.ts";
import { bashParseStats, clearParseCache } from "../extensions/bash/commands.ts";
import { agyConversationId, CONVERSATION_ARG, CONVERSATION_TOOLS, HARNESS_MCP_SERVER, loadGoalState, loadOwnWrites, loadRulesSeen, readAgySessionRecords } from "../agy/state.ts";

let dir: string;
let dataDir: string;
let harnessDir: string;
let repoDir: string;

// The environment of a T3 session, which this suite may run in, decides whose state hooks keep.
const T3_ENV = ["T3CODE_THREAD_ID", "AGY_ACP_FORCE_FILE_STORAGE", "ANTIGRAVITY_CONVERSATION_ID", "PI_HARNESS_CONVERSATION_ID", "GEMINI_HOME", "T3_ACP_MCP_ENDPOINT", "T3_ACP_MCP_AUTHORIZATION"];

beforeEach(() => {
	for (const key of T3_ENV) delete process.env[key];
	dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-hooks-")));
	dataDir = join(dir, "data");
	harnessDir = join(dir, "harness");
	repoDir = join(dir, "repo");
	mkdirSync(join(harnessDir, "prompt", "rules"), { recursive: true });
	mkdirSync(join(harnessDir, "prompt", "experiments"), { recursive: true });
	mkdirSync(repoDir, { recursive: true });
	writeFileSync(join(harnessDir, "prompt", "AGENTS.md"), "# Harness\nBase prompt.\n");
	writeFileSync(join(harnessDir, "prompt", "rules", "r1.md"), "---\nname: r1\n---\nInitial rule.\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function initGitRepo(cwd: string): void {
	execFileSync("git", ["-C", cwd, "init", "-q", "-b", "main"]);
	execFileSync("git", ["-C", cwd, "config", "user.email", "test@test"]);
	execFileSync("git", ["-C", cwd, "config", "user.name", "Test"]);
	writeFileSync(join(cwd, "a.txt"), "one\n");
	writeFileSync(join(cwd, "b.txt"), "two\n");
	execFileSync("git", ["-C", cwd, "add", "-A"]);
	execFileSync("git", ["-C", cwd, "commit", "-qm", "init"]);
}

describe("agy lifecycle hooks", () => {
	test("SessionStart assigns deterministic A/B prompt experiments, logs metadata, and seeds rules", async () => {
		writeFileSync(
			join(harnessDir, "prompt", "experiments", "concise.md"),
			[
				"---",
				"name: concise",
				"status: running",
				"hypothesis: test",
				"---",
				"Keep replies extra concise.",
			].join("\n"),
		);

		const injectedTexts = (res: Record<string, unknown>): string[] => {
			const steps = Array.isArray(res.injectSteps) ? res.injectSteps : [];
			return steps
				.map((s) => (s as { systemMessage?: { systemMessage?: string } })?.systemMessage?.systemMessage)
				.filter((s): s is string => typeof s === "string");
		};

		// Pick a conversationId that hashes to arm B.
		let armBConv = "";
		for (let i = 0; i < 100; i += 1) {
			const conv = `conv-${i}`;
			const res = await handleHookEvent(
				{ hookEventName: "SessionStart", conversationId: conv, workspacePaths: [repoDir], modelName: "gemini-4-neon" },
				{ dataDir, harnessRoot: harnessDir, now: 1_000 },
			);
			if (injectedTexts(res).some((t) => t.includes("Keep replies extra concise."))) {
				armBConv = conv;
				break;
			}
		}
		assert.ok(armBConv, "expected at least one conversationId to get arm B");
		const records = readAgySessionRecords(dataDir);
		const rec = records.get(armBConv);
		assert.ok(rec);
		assert.equal(rec.cwd, repoDir);
		assert.equal(rec.modelName, "gemini-4-neon");
		assert.equal(rec.arms.find((a) => a.experiment === "concise")?.arm, "B");
	});

	test("experiments with tools run only where the MCP server knows the session; settings and restricted ones never", async () => {
		const experiment = (name: string, ...frontmatter: string[]) =>
			writeFileSync(join(harnessDir, "prompt", "experiments", `${name}.md`), ["---", "status: running", "hypothesis: test", ...frontmatter, "---", `Body of ${name}.`].join("\n"));
		experiment("tooly", "tools: explore");
		experiment("tuned", "settings:", "  thinking: high");
		experiment("delegated-only", "sessions: delegated");
		experiment("plain");
		const start = (conversationId: string) => handleHookEvent({ hookEventName: "SessionStart", conversationId, workspacePaths: [repoDir] }, { dataDir, harnessRoot: harnessDir, now: 1 });
		const armsOf = (id: string) => readAgySessionRecords(dataDir).get(id)!.arms.map((a) => a.experiment).sort();
		// The agy CLI alone: the server cannot tell sessions apart.
		await start("cli-1");
		assert.deepEqual(armsOf("cli-1"), ["plain"]);
		// From a T3 thread both know its id.
		process.env.T3CODE_THREAD_ID = "thread-x";
		const res = await start("cli-2");
		assert.deepEqual(armsOf("cli-2"), ["plain", "tooly"]);
		const bodies = ((res.injectSteps ?? []) as { systemMessage: { systemMessage: string } }[]).map((s) => s.systemMessage.systemMessage);
		for (const a of readAgySessionRecords(dataDir).get("cli-2")!.arms) assert.equal(bodies.some((b) => b.includes(`Body of ${a.experiment}.`)), a.arm === "B", `${a.experiment} arm ${a.arm}`);
	});

	test("an ACP session T3 ran no SessionStart for: recorded on its first PreInvocation without arms, its state kept under the T3 thread", async () => {
		writeFileSync(join(harnessDir, "prompt", "experiments", "concise.md"), ["---", "status: running", "hypothesis: test", "---", "Keep replies extra concise."].join("\n"));
		process.env.T3CODE_THREAD_ID = "thread-1";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		// ACP's PreInvocation payload: no SessionStart came before it.
		const payload = { hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 0, conversationId: "acp-session-1", workspacePaths: [repoDir] };
		assert.deepEqual(await handleHookEvent(payload, { dataDir, harnessRoot: harnessDir, now: 5 }), {});
		const record = readAgySessionRecords(dataDir).get("acp-session-1");
		assert.ok(record, "recorded under the Antigravity id, by which metrics find the transcript");
		assert.deepEqual(record.arms, [], "no experiment: nothing delivered its prompt");
		assert.equal(record.cwd, repoDir);
		assert.ok(loadRulesSeen("thread-1", dataDir), "its rules state is the thread's");
		// A second invocation records nothing new.
		await handleHookEvent({ ...payload, invocationNum: 2 }, { dataDir, harnessRoot: harnessDir, now: 6 });
		assert.equal(readAgySessionRecords(dataDir).size, 1);
	});

	test("under ACP an edit completes at the agent's next call, so its own changes commit and foreign ones do not", async () => {
		initGitRepo(repoDir);
		process.env.T3CODE_THREAD_ID = "thread-2";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		const fileA = join(repoDir, "a.txt");
		const opts = { dataDir, harnessRoot: harnessDir };
		// ACP payloads: PreToolUse has the call without an id; PostToolUse names no tool and says step 0.
		await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 3, toolCall: { name: "replace_file_content", args: { TargetFile: fileA } } }, opts);
		writeFileSync(fileA, "agent change\n");
		assert.deepEqual(await handleHookEvent({ hookEventName: "PostToolUse", conversationId: "acp-2", stepIdx: 0, error: "" }, opts), {});
		assert.equal(loadOwnWrites("thread-2", dataDir).pending.size, 1, "not known to be done yet");
		writeFileSync(join(repoDir, "b.txt"), "foreign\n");
		const all = await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "git commit -am all", Cwd: repoDir } } }, opts);
		assert.equal(all.decision, "deny");
		assert.match(String(all.reason), /b\.txt/);
		const own = loadOwnWrites("thread-2", dataDir);
		assert.equal(own.pending.size, 0);
		assert.equal(own.files.get(fileA)?.changes, 1);
		const mine = await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: "git commit -m mine a.txt", Cwd: repoDir } } }, opts);
		assert.equal(mine.decision, "allow");
	});

	test("under T3 an active goal is held at each turn's end by a continuation queued to the thread", async () => {
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		const turnEnd = { hookEventName: "PostInvocation", invocationNum: 1, conversationId: "acp-goal" };
		process.env.T3CODE_THREAD_ID = "thread-g";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		assert.deepEqual(await handleHookEvent(turnEnd, opts), {}, "no goal: nothing to hold");
		await runGoalAction({ action: "set", objective: "Ship the parser" }, { conversationId: "thread-g", cwd: repoDir, dataDir });
		assert.deepEqual(await handleHookEvent(turnEnd, opts), {}, "without T3's endpoint (the agy CLI) Stop holds it");
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		try {
			const held = await handleHookEvent(turnEnd, opts);
			assert.match(String(held.continueWith), /Ship the parser/);
			await runGoalAction({ action: "achieved" }, { conversationId: "thread-g", cwd: repoDir, dataDir });
			assert.deepEqual(await handleHookEvent(turnEnd, opts), {}, "an achieved goal holds nothing");
		} finally {
			delete process.env.T3_ACP_MCP_ENDPOINT;
		}
		const sent: unknown[] = [];
		let closed = false;
		const mcp = { callTool: async (name: string, args: unknown) => (sent.push({ name, args }), { content: [] }), close: async () => void (closed = true) };
		await queueToThread("Keep going.", "the goal's continuation", mcp as unknown as T3Mcp, "thread-g");
		assert.deepEqual(sent, [{ name: "t3_thread_send", args: { threadId: "thread-g", message: "Keep going.", mode: "queue" } }]);
		assert.ok(closed, "its MCP session ends");

		// With `replace`, the same kind of note still queued (paged) is cancelled first; other messages stay.
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		const pages: Record<string, unknown> = {
			first: { items: [{ queuedRunId: "q1", text: "Keep going.\nold" }, { queuedRunId: "q2", text: "the user's words" }], nextCursor: 2 },
			second: { items: [{ queuedRunId: "q3", text: "Keep going.\nolder" }], nextCursor: null },
		};
		const queue = {
			callTool: async (name: string, args: Record<string, unknown>) => {
				calls.push({ name, args });
				if (name === "t3_queue" && args.action === "list") return { content: [{ type: "text" as const, text: JSON.stringify(args.cursor === 2 ? pages.second : pages.first) }] };
				return { content: [] };
			},
			close: async () => undefined,
		};
		await queueToThread("Keep going.\nnew", "the goal's continuation", queue as unknown as T3Mcp, "thread-g", true);
		assert.deepEqual(
			calls.filter((c) => c.args.action !== "list"),
			[
				{ name: "t3_queue", args: { action: "cancel", threadId: "thread-g", queuedRunId: "q1" } },
				{ name: "t3_queue", args: { action: "cancel", threadId: "thread-g", queuedRunId: "q3" } },
				{ name: "t3_thread_send", args: { threadId: "thread-g", message: "Keep going.\nnew", mode: "queue" } },
			],
		);
	});

	test("a conversation's state key: the T3 thread inside T3, though agy gives hooks and commands its own session id", () => {
		const t3 = { T3CODE_THREAD_ID: "thread", T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp" };
		assert.equal(agyConversationId("hook", { ...t3, ANTIGRAVITY_CONVERSATION_ID: "agy" }), "thread", "a hook or command inside T3");
		assert.equal(agyConversationId(undefined, t3), "thread", "an MCP server T3 started: no Antigravity id");
		assert.equal(agyConversationId("hook", { T3CODE_THREAD_ID: "terminal-thread", ANTIGRAVITY_CONVERSATION_ID: "agy" }), "agy", "the agy CLI in a T3 terminal");
		assert.equal(agyConversationId("hook", { T3CODE_THREAD_ID: "thread" }), "thread");
		assert.equal(agyConversationId("hook", { T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp", ANTIGRAVITY_CONVERSATION_ID: "agy" }), "agy", "an endpoint without a thread is not T3's session");
		assert.equal(agyConversationId("hook", {}), "hook");
		assert.equal(agyConversationId(undefined, { PI_HARNESS_CONVERSATION_ID: "pi" }), "pi");
		assert.equal(agyConversationId(undefined, {}), "default");
	});

	test("under T3 the MCP server's edits and goal reach the hooks, which agy runs with its own session id", async () => {
		// Incident 2026-11-27 (phishing_reporter, thread 3f8c988b, agy session 54deca46): files edited
		// with edit_blocks were refused by the commit guard as "not changed by your edit or write
		// tools", and an orchestrator's goal and waits never reached its turn-end hooks.
		initGitRepo(repoDir);
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		process.env.T3CODE_THREAD_ID = "thread-k";
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		const fileA = join(repoDir, "a.txt");
		try {
			// The MCP server as T3 starts it: the thread id and T3's endpoint only.
			const mcp = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: harnessDir, t3Mcp: null });
			const call = async (name: string, args: Record<string, unknown>) =>
				((await handleJsonRpc(mcp, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[]; isError?: boolean } }).result;
			const edited = await call("edit_blocks", { blocks: "a.txt\n<<<<<<< SEARCH\none\n=======\nmine\n>>>>>>> REPLACE\n" });
			assert.ok(!edited.isError, edited.content[0]?.text);
			const set = await call("goal", { action: "set", objective: "Ship the parser" });
			assert.ok(!set.isError, set.content[0]?.text);

			// Hooks and commands: agy adds its own session id.
			process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-k";
			writeFileSync(join(repoDir, "b.txt"), "foreign\n");
			const commit = (command: string) => handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-k", stepIdx: 3, toolCall: { name: "run_command", args: { CommandLine: command, Cwd: repoDir } } }, opts);
			assert.equal((await commit("git commit -m mine a.txt")).decision, "allow", "edit_blocks' own write commits");
			const all = await commit("git commit -am all");
			assert.equal(all.decision, "deny");
			assert.match(String(all.reason), /b\.txt/);
			assert.doesNotMatch(String(all.reason), /a\.txt/);

			const pre = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "agy-k", lastUserInput: "go" }, opts);
			assert.match(JSON.stringify(pre.injectSteps), /Ship the parser/, "the goal is injected");
			assert.match(String((await handleHookEvent({ hookEventName: "PostInvocation", conversationId: "agy-k" }, opts)).continueWith), /Ship the parser/, "and held at the turn's end");
			assert.equal(loadGoalState("agy-k", dataDir).goal, null, "nothing is kept under agy's id");
			assert.ok(loadOwnWrites("thread-k", dataDir).files.has(fileA));
		} finally {
			delete process.env.T3_ACP_MCP_ENDPOINT;
			delete process.env.ANTIGRAVITY_CONVERSATION_ID;
		}
	});

	test("in the agy CLI the hook writes the conversation into the MCP server's edits and goal, which knows none", async () => {
		// Note 2026-11-28 02:21 UTC: agy starts the pi-harness MCP server once, without
		// ANTIGRAVITY_CONVERSATION_ID, so it kept edit_blocks' own writes and the goal under "default".
		initGitRepo(repoDir);
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		const mcp = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: harnessDir, t3Mcp: null });
		// agy: the PreToolUse hook runs first, its `overwrite` is shallow-merged into the call's args.
		const call = async (name: string, args: Record<string, unknown>) => {
			const toolCall = { name: "call_mcp_tool", args: { ServerName: HARNESS_MCP_SERVER, ToolName: name, Arguments: args } };
			process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-c";
			const pre = await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-c", toolCall }, opts);
			delete process.env.ANTIGRAVITY_CONVERSATION_ID;
			assert.equal(pre.decision, "allow");
			const merged = { ...toolCall.args, ...(pre.overwrite as Record<string, unknown> | undefined) };
			return ((await handleJsonRpc(mcp, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: merged.Arguments } })) as { result: { content: { text: string }[]; isError?: boolean } }).result;
		};
		const edited = await call("edit_blocks", { blocks: "a.txt\n<<<<<<< SEARCH\none\n=======\nmine\n>>>>>>> REPLACE\n" });
		assert.ok(!edited.isError, edited.content[0]?.text);
		const set = await call("goal", { action: "set", objective: "Ship the parser" });
		assert.ok(!set.isError, set.content[0]?.text);

		process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-c";
		try {
			writeFileSync(join(repoDir, "b.txt"), "foreign\n");
			const commit = (command: string) => handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-c", stepIdx: 3, toolCall: { name: "run_command", args: { CommandLine: command, Cwd: repoDir } } }, opts);
			assert.equal((await commit("git commit -m mine a.txt")).decision, "allow", "edit_blocks' own write commits");
			assert.match(String((await commit("git commit -am all")).reason), /b\.txt/);
			assert.match(JSON.stringify((await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "agy-c", lastUserInput: "go" }, opts)).injectSteps), /Ship the parser/, "the goal is injected");
			const stop = await handleHookEvent({ hookEventName: "Stop", conversationId: "agy-c" }, opts);
			assert.equal(stop.decision, "continue", "and held at the turn's end");
			assert.match(String(stop.reason), /Ship the parser/);
			assert.equal(loadGoalState("default", dataDir).goal, null, "nothing is kept under default");
			assert.equal(loadOwnWrites("default", dataDir).files.size, 0);
		} finally {
			delete process.env.ANTIGRAVITY_CONVERSATION_ID;
		}
	});

	test("the hook's conversation overwrite: only conversation-keyed pi-harness calls outside T3, in the form agy sent", async () => {
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		const pre = async (args: Record<string, unknown>, conversationId = "agy-o") =>
			(await handleHookEvent({ hookEventName: "PreToolUse", conversationId, toolCall: { name: "call_mcp_tool", args } }, opts)).overwrite;
		const harness = (ToolName: string, Arguments: unknown) => ({ ServerName: HARNESS_MCP_SERVER, ToolName, Arguments });

		for (const tool of CONVERSATION_TOOLS) assert.deepEqual(await pre(harness(tool, { cwd: "x" })), { Arguments: { cwd: "x", [CONVERSATION_ARG]: "agy-o" } }, tool);
		assert.deepEqual(await pre(harness("lexde_codemod", { file: "a.ts" })), { Arguments: { file: "a.ts", [CONVERSATION_ARG]: "agy-o" } }, "saved workflow via call_mcp_tool gets conversation_id");
		assert.deepEqual(
			(await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-o", toolCall: { name: "mcp_pi-harness_workflow", args: { code: "return 1" } } }, opts)).overwrite,
			{ [CONVERSATION_ARG]: "agy-o" },
			"direct mcp_pi-harness_workflow gets conversation_id",
		);
		assert.deepEqual(
			(await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-o", toolCall: { name: "mcp_pi-harness_lexde_codemod", args: { file: "a.ts" } } }, opts)).overwrite,
			{ [CONVERSATION_ARG]: "agy-o" },
			"direct mcp_pi-harness_<saved> gets conversation_id",
		);
		assert.deepEqual(await pre(harness("goal", '{"action":"show"}')), { Arguments: JSON.stringify({ action: "show", [CONVERSATION_ARG]: "agy-o" }) }, "string arguments stay a string");
		assert.deepEqual(await pre(harness("goal", undefined)), { Arguments: { [CONVERSATION_ARG]: "agy-o" } }, "no arguments");
		assert.deepEqual(await pre(harness("goal", { [CONVERSATION_ARG]: "made-up" })), { Arguments: { [CONVERSATION_ARG]: "agy-o" } }, "a model's own id is replaced");
		assert.equal(await pre(harness("goal", { [CONVERSATION_ARG]: "agy-o" })), undefined, "already right: no change notice");
		assert.equal(await pre(harness("submit_result", { ok: true })), undefined, "submit_result keys on threadId, not conversation_id");
		assert.equal(
			(await handleHookEvent({ hookEventName: "PreToolUse", conversationId: "agy-o", toolCall: { name: "mcp_pi-harness_submit_result", args: { ok: true } } }, opts)).overwrite,
			undefined,
			"direct mcp_pi-harness_submit_result is not overwritten",
		);
		assert.equal(await pre({ ServerName: "t3-code", ToolName: "goal", Arguments: {} }), undefined, "another server's tool");

		process.env.T3CODE_THREAD_ID = "terminal-thread";
		process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-t";
		assert.deepEqual(await pre(harness("goal", {})), { Arguments: { [CONVERSATION_ARG]: "agy-t" } }, "the agy CLI in a T3 terminal: its server would key on the terminal's thread");
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		try {
			assert.equal(await pre(harness("goal", {})), undefined, "inside T3 the server keys on the thread already");
		} finally {
			delete process.env.T3_ACP_MCP_ENDPOINT;
			delete process.env.ANTIGRAVITY_CONVERSATION_ID;
		}
	});

	test("the MCP server declares the conversation argument on all conversation-keyed tools including workflow and saved workflows", async () => {
		const mcp = createHarnessMcpConfig({ cwd: repoDir, dataDir, harnessRoot: harnessDir, t3Mcp: null, threadId: "thread:delegated-task:x" });
		const tools = mcp.listTools();
		const declaring = tools
			.filter((tool) => CONVERSATION_ARG in ((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}))
			.map((tool) => tool.name);
		const expected = tools.map((t) => t.name).filter((name) => name !== "submit_result");
		assert.deepEqual(declaring.sort(), expected.sort());
		assert.ok(declaring.includes("workflow"));
		assert.ok(declaring.includes("fix_loop"));
		assert.ok(!declaring.includes("submit_result"));
	});

	test("under T3 a turn's end brings one continuation: PostInvocation or Stop, whichever comes first", async () => {
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		process.env.T3CODE_THREAD_ID = "thread-once";
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		const postInvocation = () => handleHookEvent({ hookEventName: "PostInvocation", conversationId: "acp-once" }, opts);
		const stop = () => handleHookEvent({ hookEventName: "Stop", conversationId: "acp-once", terminationReason: "NO_TOOL_CALL", fullyIdle: true }, opts);
		const nextTurn = (input: string) => handleHookEvent({ hookEventName: "PreInvocation", conversationId: "acp-once", lastUserInput: input }, opts);
		try {
			await runGoalAction({ action: "set", objective: "Ship the parser" }, { conversationId: "thread-once", cwd: repoDir, dataDir });
			await nextTurn("go");
			assert.match(String((await postInvocation()).continueWith), /Ship the parser/, "PostInvocation queues it");
			assert.equal((await stop()).decision, "allow", "Stop does not continue the same end again");
			assert.equal(loadGoalState("thread-once", dataDir).idle, 1);

			await nextTurn("Your goal is still active");
			assert.equal((await stop()).decision, "continue", "Stop first: it continues the run");
			assert.deepEqual(await postInvocation(), {}, "and nothing is queued for that end");
			assert.equal((await stop()).decision, "continue", "a later end of the same turn Stop sees again");
			assert.equal(loadGoalState("thread-once", dataDir).idle, 3);
		} finally {
			delete process.env.T3_ACP_MCP_ENDPOINT;
		}
	});

	test("under T3 without a goal, a turn ends even while background commands run", async () => {
		const opts = { dataDir, harnessRoot: harnessDir, now: Date.parse("2026-11-27T00:00:00Z") };
		const transcript = join(dir, "pending-transcript.jsonl");
		writeFileSync(transcript, JSON.stringify({ step_index: 0, type: "GENERIC", created_at: "2026-11-26T23:50:00Z", content: "Tool is running as a background task with task id: c/task-7148\nTask Description: python3 land.py" }));
		const saved = { thread: process.env.T3CODE_THREAD_ID, endpoint: process.env.T3_ACP_MCP_ENDPOINT };
		process.env.T3CODE_THREAD_ID = "thread-pending";
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		try {
			assert.deepEqual(await handleHookEvent({ hookEventName: "PostInvocation", invocationNum: 1, conversationId: "acp-pending", transcriptPath: transcript }, opts), {});
		} finally {
			for (const [name, value] of [["T3CODE_THREAD_ID", saved.thread], ["T3_ACP_MCP_ENDPOINT", saved.endpoint]] as const) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	describe("goal wait", () => {
		const NEXT = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
		/** T3's task_status: `node:run` runs (child thread:run), `node:done` completed, `thread:asks` waits on a question. */
		const t3Status = (asked: string[]): AskStatus => async (taskId) => {
			asked.push(taskId);
			const data =
				taskId === "node:run" || taskId === "thread:run"
					? { taskId: "node:run", childThreadId: "thread:run", link: "[Fix parser](t3-thread://v2/x/thread:run)", status: "running", workState: "working", next: NEXT }
					: taskId === "node:done"
						? { taskId: "node:done", childThreadId: "thread:done", status: "completed", workState: "result_available", summary: "All green." }
						: taskId === "thread:asks"
							? { taskId: "node:asks", childThreadId: "thread:asks", status: "running", workState: "working", hasPendingQuestion: true }
							: undefined;
			return data ? { isError: false, text: JSON.stringify(data), data } : { isError: true, text: `task_not_found: ${taskId}`, data: undefined };
		};
		const pre = (conv: string, name: string, now = 5_000) => handleHookEvent({ hookEventName: "PreToolUse", conversationId: conv, stepIdx: 1, toolCall: { name, args: {} } }, { dataDir, harnessRoot: harnessDir, now });

		test("under T3 an accepted wait lets the turn end until the next turn; T3 is asked about every task a step names", async () => {
			process.env.T3CODE_THREAD_ID = "thread-w";
			process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
			const conv = "thread-w";
			const turnEnd = { hookEventName: "PostInvocation", invocationNum: 1, conversationId: "acp-w" };
			const opts = { dataDir, harnessRoot: harnessDir, now: 10_000 };
			try {
				const asked: string[] = [];
				const goal = (input: Parameters<typeof runGoalAction>[0]) => runGoalAction(input, { conversationId: conv, cwd: repoDir, dataDir, askStatus: t3Status(asked), underT3: true });
				await goal({ action: "set", objective: "Ship the parser" });
				assert.match(String((await handleHookEvent(turnEnd, opts)).continueWith), /Ship the parser/, "without a wait the goal holds the turn");

				// Note 2: a wait was accepted, yet the turn's end queued "Your goal is still active".
				const accepted = await goal({ action: "wait", steps: [{ step: "Merge the fix", job: "task node:run" }] });
				assert.ok(!accepted.isError, accepted.text);
				assert.match(accepted.text, /"Merge the fix" → task node:run/);
				assert.match(accepted.text, /T3 says task node:run runs now/);
				assert.deepEqual(asked, ["node:run"]);
				assert.match((await goal({ action: "show" })).text, /Waiting this turn on: task node:run/);
				assert.deepEqual(await handleHookEvent(turnEnd, opts), {}, "the accepted wait lets the turn end: no continuation is queued");
				assert.deepEqual(await handleHookEvent(turnEnd, opts), {}, "also when the hook runs twice");

				// The child's completion starts the next turn: the wait is over and the task ended.
				await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "acp-w", lastUserInput: "Delegated task node:run (Fix parser) [completed]: merged" }, opts);
				const state = loadGoalState(conv, dataDir);
				assert.equal(state.waiting, undefined);
				assert.equal(state.delegatedTasks.find((t) => t.taskId === "node:run")?.active, false);
				assert.doesNotMatch((await goal({ action: "show" })).text, /Waiting/);
				assert.match(String((await handleHookEvent(turnEnd, opts)).continueWith), /Ship the parser/, "the woken turn is held again");

				// A step naming the child's thread is resolved to its newest task through T3.
				asked.length = 0;
				await pre(conv, "run_command");
				const byThread = await goal({ action: "wait", steps: [{ step: "Review", job: "thread:run" }] });
				assert.ok(!byThread.isError, byThread.text);
				assert.deepEqual(asked, ["thread:run"]);
			} finally {
				delete process.env.T3_ACP_MCP_ENDPOINT;
			}
		});

		test("under T3 a wait on what does not wake the thread is refused with what T3 said", async () => {
			const asked: string[] = [];
			const goal = (input: Parameters<typeof runGoalAction>[0]) => runGoalAction(input, { conversationId: "conv-refuse", cwd: repoDir, dataDir, askStatus: t3Status(asked), underT3: true });
			assert.match((await goal({ action: "wait", steps: [{ step: "x", job: "task node:run" }] })).text, /No active goal/);
			await goal({ action: "set", objective: "Ship" });
			const pid = await goal({ action: "wait", steps: [{ step: "Read the test log", job: "pid 4242" }] });
			assert.equal(pid.isError, true);
			assert.match(pid.text, /These steps name no running job: "Read the test log" \(pid 4242\)\.\nRunning jobs:\n- background task:/);
			const done = await goal({ action: "wait", steps: [{ step: "Deploy", job: "task node:done" }] });
			assert.equal(done.isError, true);
			assert.match(done.text, /node:done does not run, so it will not wake you: its status is completed \(result_available\)\. Its result: All green\./);
			const asks = await goal({ action: "wait", steps: [{ step: "Deploy", job: "thread:asks" }] });
			assert.match(asks.text, /waits on your answer to its question/);
			const mixed = await goal({ action: "wait", steps: [{ step: "Merge", job: "task node:run" }, { step: "Read the log", job: "pid 4242" }] });
			assert.equal(mixed.isError, true);
			assert.match(mixed.text, /These steps name no running job: "Read the log" \(pid 4242\)/);
			assert.match(mixed.text, /- background task:[\s\S]*agy's own background commands, timers or subagents as `background task`/);
			assert.equal(loadGoalState("conv-refuse", dataDir).waiting, undefined, "nothing refused is recorded as a wait");
			assert.match(String((await handleHookEvent({ hookEventName: "Stop", conversationId: "conv-refuse", terminationReason: "NO_TOOL_CALL" }, { dataDir, harnessRoot: harnessDir })).reason), /goal is still active/);
		});

		test("under T3 a wait and the turn-end hooks agree on agy's background work: the wait names what Stop lists", async () => {
			// Incident 2026-11-27 (native-view-engine orchestrator 54cfa081): with a schedule() timer
			// armed, Stop listed "background task: agy background command or subagent" and blocked the
			// turn, while `goal wait` refused `background task` as no running job under T3.
			process.env.T3CODE_THREAD_ID = "thread-bg";
			process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
			const conv = "thread-bg";
			const opts = { dataDir, harnessRoot: harnessDir, now: 10_000 };
			const postInvocation = () => handleHookEvent({ hookEventName: "PostInvocation", conversationId: "acp-bg" }, opts);
			const stop = (fullyIdle: boolean) => handleHookEvent({ hookEventName: "Stop", conversationId: "acp-bg", terminationReason: "NO_TOOL_CALL", fullyIdle }, opts);
			const nextTurn = (input: string) => handleHookEvent({ hookEventName: "PreInvocation", conversationId: "acp-bg", lastUserInput: input }, opts);
			try {
				const goal = (input: Parameters<typeof runGoalAction>[0]) => runGoalAction(input, { conversationId: conv, cwd: repoDir, dataDir, askStatus: t3Status([]), underT3: true });
				await goal({ action: "set", objective: "Land the review" });
				await nextTurn("go");
				const listed = await stop(false);
				assert.equal(listed.decision, "continue");
				assert.match(String(listed.reason), /- background task: `agy background command, timer or subagent`/);

				await nextTurn("Your goal is still active");
				await pre(conv, "run_command");
				const both = await goal({ action: "wait", steps: [{ step: "Merge the review", job: "task node:run" }, { step: "Fallback wake", job: "background task" }] });
				assert.ok(!both.isError, both.text);
				assert.deepEqual(await postInvocation(), {}, "PostInvocation cannot tell whether agy's work runs: the wait stands");
				assert.equal((await stop(false)).decision, "allow", "Stop: agy's work runs, the wait holds");
				assert.equal((await stop(true)).decision, "continue", "Stop: nothing of agy's runs any more, the wait no longer holds");
				assert.equal(loadGoalState(conv, dataDir).waiting, undefined);

				await nextTurn("Your goal is still active");
				await pre(conv, "run_command");
				assert.ok(!(await goal({ action: "wait", steps: [{ step: "Merge the review", job: "task node:run" }] })).isError);
				assert.deepEqual(await postInvocation(), {});
				assert.equal((await stop(false)).decision, "allow", "a wait on the tasks alone holds while a timer also runs");
			} finally {
				delete process.env.T3_ACP_MCP_ENDPOINT;
			}
		});

		test("an idle re-wait needs a reason; only another tool's call counts as work, also under ACP", async () => {
			const conv = "conv-rewait";
			const goal = (input: Parameters<typeof runGoalAction>[0]) => runGoalAction(input, { conversationId: conv, cwd: repoDir, dataDir, askStatus: t3Status([]), underT3: true });
			const wait = (reason?: string) => goal({ action: "wait", steps: [{ step: "Merge", job: "task node:run" }], ...(reason ? { reason } : {}) });
			await goal({ action: "set", objective: "Ship" });
			assert.ok(!(await wait()).isError);
			// ACP: the goal call's own PostToolUse names no tool, and its PreToolUse names the goal tool.
			await handleHookEvent({ hookEventName: "PostToolUse", conversationId: conv, stepIdx: 0, error: "" }, { dataDir, harnessRoot: harnessDir });
			await pre(conv, "mcp_pi-harness_goal");
			const again = await wait();
			assert.equal(again.isError, true);
			assert.match(again.text, /made no tool call since your last wait: waiting again is not progress/);
			const reasoned = await wait("Everything left needs the merged fix.");
			assert.ok(!reasoned.isError);
			assert.match(reasoned.text, /Your reason to wait again: Everything left needs the merged fix\./);
			await pre(conv, "run_command");
			assert.ok(!(await wait()).isError, "after other work a wait is a new decision");
		});

		test("in the agy CLI a wait names recorded tasks or agy's background work, which Stop confirms", async () => {
			const conv = "conv-cli";
			const transcriptPath = join(dir, "cli-transcript.jsonl");
			writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 7, content: JSON.stringify({ taskId: "task-1", childThreadId: "child-1", next: NEXT }) })}\n`);
			await handleHookEvent(
				{ hookEventName: "PostToolUse", conversationId: conv, transcriptPath, stepIdx: 7, toolCall: { id: "d", name: "call_mcp_tool", args: { ServerName: "t3-code", ToolName: "delegate_task", Arguments: { task: "x", title: "Child X" } } } },
				{ dataDir, harnessRoot: harnessDir, now: 2_000 },
			);
			const goal = (input: Parameters<typeof runGoalAction>[0]) => runGoalAction(input, { conversationId: conv, cwd: repoDir, dataDir, underT3: false });
			const stop = (fullyIdle: boolean) => handleHookEvent({ hookEventName: "Stop", conversationId: conv, terminationReason: "NO_TOOL_CALL", fullyIdle }, { dataDir, harnessRoot: harnessDir, now: 9_000 });
			await goal({ action: "set", objective: "Ship" });
			assert.match(String((await stop(true)).reason), /task task-1: `delegated task: Child X`/, "the continue lists the running task");
			assert.ok(!(await goal({ action: "wait", steps: [{ step: "Merge", job: "Child X" }] })).isError, "a part of its title names it");
			assert.equal((await stop(true)).decision, "allow");

			await handleHookEvent({ hookEventName: "PreInvocation", conversationId: conv, lastUserInput: "go on" }, { dataDir, harnessRoot: harnessDir });
			await pre(conv, "run_command");
			assert.ok(!(await goal({ action: "wait", steps: [{ step: "Read the test log", job: "background task" }] })).isError);
			assert.equal((await stop(false)).decision, "allow", "agy runs background work: the wait holds");
			await pre(conv, "run_command");
			assert.ok(!(await goal({ action: "wait", steps: [{ step: "Read the test log", job: "background task" }] })).isError);
			const ended = await stop(true);
			assert.equal(ended.decision, "continue", "nothing runs any more: the wait no longer holds");
			assert.equal(loadGoalState(conv, dataDir).waiting, undefined);

			const unknown = await goal({ action: "wait", steps: [{ step: "Read the log", job: "pid 4242" }] });
			assert.match(unknown.text, /These steps name no running job[\s\S]*- background task:[\s\S]*`background task`/);
		});

		test("without a goal, a turn ends even while agy's background work runs", async () => {
			const conv = "conv-pending";
			const opts = { dataDir, harnessRoot: harnessDir };
			const stop = (fullyIdle: boolean) => handleHookEvent({ hookEventName: "Stop", conversationId: conv, terminationReason: "NO_TOOL_CALL", fullyIdle }, opts);
			assert.equal((await stop(true)).decision, "allow");
			assert.equal((await stop(false)).decision, "allow");
		});
	});

	test("the dispatcher runs when started through a symlinked release path, as agy starts it", () => {
		symlinkSync(HARNESS_ROOT, join(dir, "current"));
		const out = execFileSync(process.execPath, [join(dir, "current", "agy", "hooks", "dispatch.ts"), "--event", "PreToolUse"], {
			input: JSON.stringify({ conversationId: "link", toolCall: { id: "c", name: "run_command", args: { CommandLine: "git reset --hard", Cwd: repoDir } } }),
			env: { ...process.env, PLUGIN_DATA: dataDir },
			encoding: "utf8",
		});
		assert.equal(JSON.parse(out).decision, "deny");
	});

	test("T3's own helper sessions (no thread) are left alone", async () => {
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		const res = await handleHookEvent(
			{ hookEventName: "PreToolUse", conversationId: "helper", stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: "git reset --hard", Cwd: repoDir } } },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.deepEqual(res, {});
		await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "helper", invocationNum: 1 }, { dataDir, harnessRoot: harnessDir });
		assert.equal(readAgySessionRecords(dataDir).size, 0);
	});

	test("PreToolUse blocks dangerous git commands, message files, and setsid", async () => {
		const conv = "conv-guards";
		const gitReset = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git reset --hard HEAD~1", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(gitReset.decision, "deny");
		assert.match(String(gitReset.reason), /git|reset/i);

		const msgFile = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c2", name: "run_command", args: { CommandLine: "git commit -F /tmp/msg.txt", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(msgFile.decision, "deny");
		assert.match(String(msgFile.reason), /-m|file|heredoc/i);

		const setsid = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c3", name: "run_command", args: { CommandLine: "setsid sleep 10", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(setsid.decision, "deny");
		assert.match(String(setsid.reason), /setsid/i);

		const chain = (CommandLine: string, id: string) =>
			handleHookEvent({ hookEventName: "PreToolUse", conversationId: conv, toolCall: { id, name: "run_command", args: { CommandLine, Cwd: repoDir } } }, { dataDir, harnessRoot: harnessDir });
		const backgrounded = await chain("cd sub && make > log 2>&1 &", "c4");
		assert.equal(backgrounded.decision, "deny");
		assert.match(String(backgrounded.reason), /`&&`\/`\|\|` chain with `&`[^]*`cd sub && \{ make > log 2>&1 & \}`/);
		assert.equal((await chain("cd sub && { make > log 2>&1 & }", "c5")).decision, "allow");
	});

	test("PreToolUse refuses idle waits and polls with Pi's rules and agy's background wording", async () => {
		const decide = (CommandLine: string) =>
			handleHookEvent({ hookEventName: "PreToolUse", conversationId: "conv-wait", toolCall: { id: `w-${CommandLine}`, name: "run_command", args: { CommandLine, Cwd: repoDir } } }, { dataDir, harnessRoot: harnessDir });
		for (const [command, reason] of [
			["sleep 10", /^Not run: this command waits idly in the foreground[^\n]*:\n- `sleep 10`\n/],
			["make && sleep 10 && make test", /- `sleep 10`/],
			["sleep 9; sleep 1", /- `sleep 9`\n- `sleep 1`/],
			["timeout 3000 gh run watch 1 --exit-status; gh run view 1", /- `timeout 3000 gh run watch 1 --exit-status`/],
			["gh pr checks 12 --watch", /- `gh pr checks 12 --watch`/],
			["while true; do gh run view 1; sleep 1; done", /polls GitHub in a loop that sleeps under 60s per iteration/],
			["(while ! gh run view 1 --exit-status; do sleep 9; done) > ci.log 2>&1 &", /polls GitHub/],
			// The agy incidents: polling a land.py job, following its log.
			["while kill -0 4242; do sleep 30; done; tail land.log", /watches a running process[^\n]*:\n- `kill -0 4242`\n- `sleep 30`\n/],
			["until ! ps -p 4242 > /dev/null; do sleep 5; done", /- `ps -p 4242 > \/dev\/null`/],
			["tail -f land.log", /- `tail -f land\.log`/],
			["watch -n 60 'ps aux | grep land.py'", /- `watch -n 60 'ps aux \| grep land\.py'`/],
			["bash -c 'while pgrep -f land.py; do sleep 2; done'", /- `pgrep -f land\.py`/],
			// Waiting for a line or file a producer writes.
			["until grep -q DONE land.log; do sleep 3; done", /waits for a file another process writes[^\n]*:\n- `grep -q DONE land\.log`\n- `sleep 3`\n/],
			["while ! grep -q passed out.txt; do sleep 1; done", /- `grep -q passed out\.txt`/],
			["until [ -s out ]; do sleep 1; done", /- `\[ -s out \]`/],
			["until test -f done.flag; do sleep 5; done", /- `test -f done\.flag`/],
			["until [[ -f done.flag ]]; do sleep 5; done", /- `\[\[ -f done\.flag \]\]`/],
		] as const) {
			const result = await decide(command);
			assert.equal(result.decision, "deny", command);
			assert.match(String(result.reason), reason, command);
			assert.match(String(result.reason), /`command_status`/, "agy's background wording");
			assert.doesNotMatch(String(result.reason), /wakes you with a message/, "not Pi's background wording");
		}
		for (const command of [
			"sleep 9",
			"sleep 4 && make && sleep 5",
			"(sleep 60; ./land.py) > land.log 2>&1 &",
			"./land.py > land.log 2>&1 &",
			"(while kill -0 4242; do sleep 5; done; touch done) &",
			"gh run watch 1 --exit-status > ci.log 2>&1 &",
			"until curl -s localhost:3000; do sleep 1; done",
			"while true; do gh run view 1; sleep 60; done > poll.log 2>&1 &",
			"echo 'sleep 60; tail -f x; while kill -0 1; do sleep 1; done'",
			"git log --grep='sleep 600'",
			"cat <<'EOF' > wait.sh\nsleep 60\ntail -f log\nEOF",
			"tail -n 40 land.log",
			"kill -0 4242 && echo alive",
			"until curl -s localhost:3000; do sleep 1; done",
			"until nc -z localhost 5432; do sleep 1; done",
			"until pg_isready; do sleep 1; done",
			"(until grep -q DONE land.log; do sleep 3; done; touch ready) > /dev/null 2>&1 &",
			"grep -q DONE land.log && echo done",
			"echo 'until [ -s out ]; do sleep 1; done'",
		]) {
			assert.equal((await decide(command)).decision, "allow", command);
		}
	});

	test("PreToolUse + PostToolUse enforce own-writes commit scoping", async () => {
		initGitRepo(repoDir);
		const conv = "conv-own-writes";
		const fileA = join(repoDir, "a.txt");
		const fileB = join(repoDir, "b.txt");

		// Foreign edit to b.txt (not made by this conversation).
		writeFileSync(fileB, "foreign change\n");

		// Agent edits a.txt via replace_file_content.
		assert.equal(
			(
				await handleHookEvent(
					{
						hookEventName: "PreToolUse",
						conversationId: conv,
						toolCall: { id: "edit-1", name: "replace_file_content", args: { TargetFile: fileA } },
					},
					{ dataDir, harnessRoot: harnessDir },
				)
			).decision,
			"allow",
		);
		writeFileSync(fileA, "agent change\n");
		await handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: conv,
				toolCall: { id: "edit-1", name: "replace_file_content", args: { TargetFile: fileA } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);

		// Blanket `git add -A && git commit` must be denied because b.txt has foreign changes.
		const denied = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "commit-1", name: "run_command", args: { CommandLine: "git add -A && git commit -m 'all'", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(denied.decision, "deny");
		assert.match(String(denied.reason), /b\.txt/);

		// Explicitly committing only a.txt is allowed.
		const allowed = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "commit-2", name: "run_command", args: { CommandLine: "git add a.txt && git commit -m 'only a'", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(allowed.decision, "allow");
	});

	test("PreToolUse blocks t3_thread_wait on own delegated child and repeated idle waits", async () => {
		const conv = "conv-tw";
		const transcriptPath = join(dir, "transcript.jsonl");
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({
				step_index: 5,
				type: "CALL_MCP_TOOL",
				content: JSON.stringify({ taskId: "task-1", childThreadId: "child-thread-1", next: "wait for notification" }),
			})}\n`,
		);

		await handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: conv,
				transcriptPath,
				stepIdx: 5,
				toolCall: {
					id: "tc-delegate",
					name: "call_mcp_tool",
					args: { ServerName: "t3-code", ToolName: "delegate_task", Arguments: { task: "do x", title: "Child X" } },
				},
			},
			{ dataDir, harnessRoot: harnessDir, now: 2_000 },
		);

		const waitOnChild = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: {
					id: "tc-wait",
					name: "call_mcp_tool",
					args: { ServerName: "t3-code", ToolName: "t3_thread_wait", Arguments: { threadId: "child-thread-1" } },
				},
			},
			{ dataDir, harnessRoot: harnessDir, now: 3_000 },
		);
		assert.equal(waitOnChild.decision, "deny");
		assert.match(String(waitOnChild.reason), /delegated|end your turn/i);
	});

	test("PreInvocation injects live rule updates and active goals; Stop holds until goal achieved or wait", async () => {
		const conv = "conv-goal";
		await handleHookEvent(
			{ hookEventName: "SessionStart", conversationId: conv, workspacePaths: [repoDir] },
			{ dataDir, harnessRoot: harnessDir, now: 1_000 },
		);

		const injectedText = (res: Record<string, unknown>): string => {
			const steps = Array.isArray(res.injectSteps) ? res.injectSteps : [];
			return steps
				.map((s) => (s as { systemMessage?: { systemMessage?: string } })?.systemMessage?.systemMessage ?? "")
				.join("\n");
		};

		// Modify a rule mid-session: PreInvocation should inject the diff once.
		writeFileSync(join(harnessDir, "prompt", "rules", "r2.md"), "---\nname: r2\n---\nBrand new mid-session rule.\n");
		const pre1 = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: conv, lastUserInput: "keep going" },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.match(injectedText(pre1), /Brand new mid-session rule\./);
		const pre2 = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: conv, lastUserInput: "keep going" },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(pre2.injectSteps, undefined, "unchanged rules should not be re-injected");

		// Set an active goal with a check command.
		await runGoalAction(
			{ action: "set", objective: "Create ok.txt", check: "test -f ok.txt" },
			{ conversationId: conv, cwd: repoDir, dataDir },
		);

		// Stop should force continuation while goal is active.
		const stop1 = await handleHookEvent(
			{ hookEventName: "Stop", conversationId: conv, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(stop1.decision, "continue");
		assert.match(String(stop1.reason), /Create ok\.txt/);

		// Check fails before ok.txt exists.
		const failAchieve = await runGoalAction({ action: "achieved" }, { conversationId: conv, cwd: repoDir, dataDir });
		assert.equal(failAchieve.isError, true);

		// Create ok.txt and mark achieved -> Stop now allows idle.
		writeFileSync(join(repoDir, "ok.txt"), "done\n");
		const okAchieve = await runGoalAction({ action: "achieved" }, { conversationId: conv, cwd: repoDir, dataDir });
		assert.ok(!okAchieve.isError);
		assert.equal(loadGoalState(conv, dataDir).goal?.status, "achieved");

		const stop2 = await handleHookEvent(
			{ hookEventName: "Stop", conversationId: conv, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(stop2.decision, "allow");
	});

	test("PreToolUse parses a 15 KB inline Python heredoc command only once across all guards and finishes in < 500 ms", async () => {
		clearParseCache();
		const line = 'def fn_x(a, b="git reset --hard && setsid sleep 60 && git commit -F /tmp/msg && foo &"):\n    return a + len(b)\n';
		const body = line.repeat(Math.ceil(16_000 / line.length));
		const cmd = `python3 - <<'EOF'\n${body}EOF\n`;
		assert.ok(cmd.length >= 15_000, `expected >= 15 KB command, got ${cmd.length}`);

		const parsesBefore = bashParseStats().parses;
		const t0 = performance.now();
		const res = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-large-heredoc",
				toolCall: { id: "tc-large", name: "run_command", args: { CommandLine: cmd, Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		const elapsedMs = performance.now() - t0;

		assert.equal(res.decision, "allow");
		assert.equal(bashParseStats().parses - parsesBefore, 1, "all 6 PreToolUse bash guards should share a single unbash parse");
		assert.ok(elapsedMs < 500, `expected < 500 ms, took ${elapsedMs.toFixed(1)} ms`);

		// Bounded LRU cache: parsing > 8 distinct commands evicts the oldest entry.
		for (let i = 0; i < 10; i++) {
			await handleHookEvent(
				{
					hookEventName: "PreToolUse",
					conversationId: "conv-large-heredoc",
					toolCall: { id: `tc-evict-${i}`, name: "run_command", args: { CommandLine: `echo item-${i}`, Cwd: repoDir } },
				},
				{ dataDir, harnessRoot: harnessDir },
			);
		}
		const parsesBeforeReplay = bashParseStats().parses;
		const replay = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-large-heredoc",
				toolCall: { id: "tc-large-2", name: "run_command", args: { CommandLine: cmd, Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(replay.decision, "allow");
		assert.equal(bashParseStats().parses - parsesBeforeReplay, 1, "evicted entry re-parses cleanly once");
	});

	test("hook subprocesses never load @earendil-works/pi-coding-agent and skip unused parsers per event", () => {
		const dispatchPath = join(HARNESS_ROOT, "agy", "hooks", "dispatch.ts");
		const probe = (payload: Record<string, unknown>, forbidden: string[]) => {
			const script = `
				import { registerHooks } from "node:module";
				const seen = [];
				registerHooks({
					resolve(specifier, context, next) {
						seen.push(specifier);
						return next(specifier, context);
					},
				});
				const { handleHookEvent } = await import(${JSON.stringify(dispatchPath)});
				const res = await handleHookEvent(${JSON.stringify(payload)}, { dataDir: ${JSON.stringify(dataDir)}, harnessRoot: ${JSON.stringify(harnessDir)}, now: 1_000 });
				console.log(JSON.stringify({ res, seen }));
			`;
			const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
				env: { ...process.env, PLUGIN_DATA: dataDir },
				encoding: "utf8",
			});
			const { res, seen } = JSON.parse(out) as { res: Record<string, unknown>; seen: string[] };
			for (const bad of forbidden) {
				const hit = seen.find((s) => s === bad || s.includes(bad));
				assert.equal(hit, undefined, `${String(payload.hookEventName)} must not load ${bad}, resolved: ${hit}`);
			}
			return res;
		};

		const heavy = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"];
		assert.equal(
			probe({ hookEventName: "PreToolUse", conversationId: "iso-1", toolCall: { id: "c1", name: "run_command", args: { CommandLine: "ls -la", Cwd: repoDir } } }, [...heavy, "yaml"]).decision,
			"allow",
		);
		assert.deepEqual(
			probe({ hookEventName: "PostToolUse", conversationId: "iso-2", stepIdx: 0, error: "" }, [...heavy, "yaml", "unbash"]),
			{},
		);
		assert.equal(
			probe({ hookEventName: "Stop", conversationId: "iso-3", terminationReason: "NO_TOOL_CALL", fullyIdle: true }, [...heavy, "yaml", "unbash"]).decision,
			"allow",
		);
		assert.equal(
			probe({ hookEventName: "PreToolUse", conversationId: "iso-4", toolCall: { id: "c2", name: "call_mcp_tool", args: { ServerName: "pi-harness", ToolName: "goal", Arguments: { action: "show" } } } }, [...heavy, "yaml", "unbash"]).decision,
			"allow",
		);
		probe({ hookEventName: "SessionStart", conversationId: "iso-5", workspacePaths: [repoDir] }, [...heavy, "unbash"]);
		probe({ hookEventName: "PreInvocation", conversationId: "iso-5", lastUserInput: "hi" }, [...heavy, "unbash"]);
	});
});
