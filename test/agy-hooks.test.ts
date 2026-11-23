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
import { handleHookEvent, queueContinuation } from "../agy/hooks/dispatch.ts";
import type { T3Mcp } from "../agy/t3-mcp.ts";
import { loadGoalState, loadOwnWrites, loadRulesSeen, readAgySessionRecords } from "../agy/state.ts";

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
	test("SessionStart assigns deterministic A/B prompt experiments, logs metadata, and seeds rules", () => {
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
			const res = handleHookEvent(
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

	test("experiments with tools run only where the MCP server knows the session; settings and restricted ones never", () => {
		const experiment = (name: string, ...frontmatter: string[]) =>
			writeFileSync(join(harnessDir, "prompt", "experiments", `${name}.md`), ["---", "status: running", "hypothesis: test", ...frontmatter, "---", `Body of ${name}.`].join("\n"));
		experiment("tooly", "tools: explore");
		experiment("tuned", "settings:", "  thinking: high");
		experiment("delegated-only", "sessions: delegated");
		experiment("plain");
		const start = (conversationId: string) => handleHookEvent({ hookEventName: "SessionStart", conversationId, workspacePaths: [repoDir] }, { dataDir, harnessRoot: harnessDir, now: 1 });
		const armsOf = (id: string) => readAgySessionRecords(dataDir).get(id)!.arms.map((a) => a.experiment).sort();
		// The agy CLI alone: the server cannot tell sessions apart.
		start("cli-1");
		assert.deepEqual(armsOf("cli-1"), ["plain"]);
		// From a T3 thread both know its id.
		process.env.T3CODE_THREAD_ID = "thread-x";
		const res = start("cli-2");
		assert.deepEqual(armsOf("cli-2"), ["plain", "tooly"]);
		const bodies = ((res.injectSteps ?? []) as { systemMessage: { systemMessage: string } }[]).map((s) => s.systemMessage.systemMessage);
		for (const a of readAgySessionRecords(dataDir).get("cli-2")!.arms) assert.equal(bodies.some((b) => b.includes(`Body of ${a.experiment}.`)), a.arm === "B", `${a.experiment} arm ${a.arm}`);
	});

	test("an ACP session T3 ran no SessionStart for: recorded on its first PreInvocation without arms, its state kept under the T3 thread", () => {
		writeFileSync(join(harnessDir, "prompt", "experiments", "concise.md"), ["---", "status: running", "hypothesis: test", "---", "Keep replies extra concise."].join("\n"));
		process.env.T3CODE_THREAD_ID = "thread-1";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		// ACP's PreInvocation payload: no SessionStart came before it.
		const payload = { hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 0, conversationId: "acp-session-1", workspacePaths: [repoDir] };
		assert.deepEqual(handleHookEvent(payload, { dataDir, harnessRoot: harnessDir, now: 5 }), {});
		const record = readAgySessionRecords(dataDir).get("acp-session-1");
		assert.ok(record, "recorded under the Antigravity id, by which metrics find the transcript");
		assert.deepEqual(record.arms, [], "no experiment: nothing delivered its prompt");
		assert.equal(record.cwd, repoDir);
		assert.ok(loadRulesSeen("thread-1", dataDir), "its rules state is the thread's");
		// A second invocation records nothing new.
		handleHookEvent({ ...payload, invocationNum: 2 }, { dataDir, harnessRoot: harnessDir, now: 6 });
		assert.equal(readAgySessionRecords(dataDir).size, 1);
	});

	test("under ACP an edit completes at the agent's next call, so its own changes commit and foreign ones do not", () => {
		initGitRepo(repoDir);
		process.env.T3CODE_THREAD_ID = "thread-2";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		const fileA = join(repoDir, "a.txt");
		const opts = { dataDir, harnessRoot: harnessDir };
		// ACP payloads: PreToolUse has the call without an id; PostToolUse names no tool and says step 0.
		handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 3, toolCall: { name: "replace_file_content", args: { TargetFile: fileA } } }, opts);
		writeFileSync(fileA, "agent change\n");
		assert.deepEqual(handleHookEvent({ hookEventName: "PostToolUse", conversationId: "acp-2", stepIdx: 0, error: "" }, opts), {});
		assert.equal(loadOwnWrites("thread-2", dataDir).pending.size, 1, "not known to be done yet");
		writeFileSync(join(repoDir, "b.txt"), "foreign\n");
		const all = handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 4, toolCall: { name: "run_command", args: { CommandLine: "git commit -am all", Cwd: repoDir } } }, opts);
		assert.equal(all.decision, "deny");
		assert.match(String(all.reason), /b\.txt/);
		const own = loadOwnWrites("thread-2", dataDir);
		assert.equal(own.pending.size, 0);
		assert.equal(own.files.get(fileA)?.changes, 1);
		const mine = handleHookEvent({ hookEventName: "PreToolUse", conversationId: "acp-2", stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: "git commit -m mine a.txt", Cwd: repoDir } } }, opts);
		assert.equal(mine.decision, "allow");
	});

	test("under T3 an active goal is held at each turn's end by a continuation queued to the thread", async () => {
		const opts = { dataDir, harnessRoot: harnessDir, now: 1_000 };
		const turnEnd = { hookEventName: "PostInvocation", invocationNum: 1, conversationId: "acp-goal" };
		process.env.T3CODE_THREAD_ID = "thread-g";
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		assert.deepEqual(handleHookEvent(turnEnd, opts), {}, "no goal: nothing to hold");
		await runGoalAction({ action: "set", objective: "Ship the parser" }, { conversationId: "thread-g", cwd: repoDir, dataDir });
		assert.deepEqual(handleHookEvent(turnEnd, opts), {}, "without T3's endpoint (the agy CLI) Stop holds it");
		process.env.T3_ACP_MCP_ENDPOINT = "http://127.0.0.1:1/mcp";
		try {
			const held = handleHookEvent(turnEnd, opts);
			assert.match(String(held.continueWith), /Ship the parser/);
			await runGoalAction({ action: "achieved" }, { conversationId: "thread-g", cwd: repoDir, dataDir });
			assert.deepEqual(handleHookEvent(turnEnd, opts), {}, "an achieved goal holds nothing");
		} finally {
			delete process.env.T3_ACP_MCP_ENDPOINT;
		}
		const sent: unknown[] = [];
		let closed = false;
		const mcp = { callTool: async (name: string, args: unknown) => (sent.push({ name, args }), { content: [] }), close: async () => void (closed = true) };
		await queueContinuation("Keep going.", mcp as unknown as T3Mcp, "thread-g");
		assert.deepEqual(sent, [{ name: "t3_thread_send", args: { threadId: "thread-g", message: "Keep going.", mode: "queue" } }]);
		assert.ok(closed, "its MCP session ends");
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

	test("T3's own helper sessions (no thread) are left alone", () => {
		process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		const res = handleHookEvent(
			{ hookEventName: "PreToolUse", conversationId: "helper", stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: "git reset --hard", Cwd: repoDir } } },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.deepEqual(res, {});
		handleHookEvent({ hookEventName: "PreInvocation", conversationId: "helper", invocationNum: 1 }, { dataDir, harnessRoot: harnessDir });
		assert.equal(readAgySessionRecords(dataDir).size, 0);
	});

	test("PreToolUse blocks dangerous git commands, message files, and setsid", () => {
		const conv = "conv-guards";
		const gitReset = handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git reset --hard HEAD~1", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(gitReset.decision, "deny");
		assert.match(String(gitReset.reason), /git|reset/i);

		const msgFile = handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c2", name: "run_command", args: { CommandLine: "git commit -F /tmp/msg.txt", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(msgFile.decision, "deny");
		assert.match(String(msgFile.reason), /-m|file|heredoc/i);

		const setsid = handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "c3", name: "run_command", args: { CommandLine: "setsid sleep 10", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(setsid.decision, "deny");
		assert.match(String(setsid.reason), /setsid/i);
	});

	test("PreToolUse + PostToolUse enforce own-writes commit scoping", () => {
		initGitRepo(repoDir);
		const conv = "conv-own-writes";
		const fileA = join(repoDir, "a.txt");
		const fileB = join(repoDir, "b.txt");

		// Foreign edit to b.txt (not made by this conversation).
		writeFileSync(fileB, "foreign change\n");

		// Agent edits a.txt via replace_file_content.
		assert.equal(
			handleHookEvent(
				{
					hookEventName: "PreToolUse",
					conversationId: conv,
					toolCall: { id: "edit-1", name: "replace_file_content", args: { TargetFile: fileA } },
				},
				{ dataDir, harnessRoot: harnessDir },
			).decision,
			"allow",
		);
		writeFileSync(fileA, "agent change\n");
		handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: conv,
				toolCall: { id: "edit-1", name: "replace_file_content", args: { TargetFile: fileA } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);

		// Blanket `git add -A && git commit` must be denied because b.txt has foreign changes.
		const denied = handleHookEvent(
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
		const allowed = handleHookEvent(
			{
				hookEventName: "PreToolUse",
				conversationId: conv,
				toolCall: { id: "commit-2", name: "run_command", args: { CommandLine: "git add a.txt && git commit -m 'only a'", Cwd: repoDir } },
			},
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(allowed.decision, "allow");
	});

	test("PreToolUse blocks t3_thread_wait on own delegated child and repeated idle waits", () => {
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

		handleHookEvent(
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

		const waitOnChild = handleHookEvent(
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
		handleHookEvent(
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
		const pre1 = handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: conv, lastUserInput: "keep going" },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.match(injectedText(pre1), /Brand new mid-session rule\./);
		const pre2 = handleHookEvent(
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
		const stop1 = handleHookEvent(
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

		const stop2 = handleHookEvent(
			{ hookEventName: "Stop", conversationId: conv, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
			{ dataDir, harnessRoot: harnessDir },
		);
		assert.equal(stop2.decision, "allow");
	});
});
