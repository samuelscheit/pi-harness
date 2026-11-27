// The work an Antigravity transcript has running (agy/running-work.ts), from its fixed wording.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runningWork } from "../agy/running-work.ts";

const dir = mkdtempSync(join(tmpdir(), "agy-running-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let index = 0;
const step = (type: string, content: string, extra: Record<string, unknown> = {}) => ({ step_index: index++, type, created_at: "2026-11-26T23:50:00Z", content, ...extra });
const planner = (calls: [name: string, args: Record<string, unknown>][]) => step("PLANNER_RESPONSE", "", { tool_calls: calls.map(([name, args]) => ({ name, args })) });
const background = (id: string, description = "cargo test --workspace") => step("GENERIC", `Created At: x\nTool is running as a background task with task id: ${id}\nTask Description: ${description}`);
const delegated = (id: string, title = "Review") => step("MCP_TOOL", `{"taskId":"${id}","childThreadId":"thread:${id}","link":"[${title}](t3-thread://v2/x/thread:${id})"}`);
const delegate = planner([["mcp_t3-code_delegate_task", { title: '"Review"' }]]);

/** The keys running at the end of a transcript of `steps` (objects, or raw lines). */
function keys(...steps: (object | string)[]): string[] {
	const file = join(dir, `t${index++}.jsonl`);
	writeFileSync(file, steps.map((s) => (typeof s === "string" ? s : JSON.stringify(s))).join("\n"));
	return runningWork(file).map((job) => job.key);
}

describe("background commands and timers", () => {
	test("run from their start until their end message", () => {
		assert.deepEqual(keys(background("c/task-1")), ["background c/task-1"]);
		assert.deepEqual(keys(background("c/task-1"), step("SYSTEM_MESSAGE", 'sender=c/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "c/task-1" finished with result: ok')), []);
		assert.deepEqual(keys(background("c/task-1"), step("SYSTEM_MESSAGE", 'content=Task id "c/task-1" failed with result: Command timed out')), []);
		assert.deepEqual(keys(background("c/task-1"), step("SYSTEM_MESSAGE", 'content=Task id "c/task-1" was canceled with result: Step was canceled')), []);
		// A kill of one that already ended (its end message missing) ends it too.
		assert.deepEqual(keys(background("c/task-7379", "sleep 240"), step("GENERIC", "Created At: x\nEncountered error in step execution", { status: "ERROR", error: 'cannot kill task "c/task-7379": task is not running (status: DONE)' })), []);
		assert.deepEqual(keys(background("c/task-1"), background("c/task-2"), step("SYSTEM_MESSAGE", 'content=Task id "c/task-1" finished')), ["background c/task-2"]);
	});

	test("a timer is no running work: it is how the agent waits, and its prompt wakes it", () => {
		assert.deepEqual(keys(background("c/task-770", "Timer: 5m, Prompt: check the delegates")), []);
		assert.deepEqual(keys(background("c/task-1"), background("c/task-770", "Timer: 4m, Prompt: check")), ["background c/task-1"]);
	});

	test("the description is the job's command, its start time from the step", () => {
		const file = join(dir, "described.jsonl");
		writeFileSync(file, JSON.stringify(background("c/task-9", "python3 -I tools/kernel/landing/land.py --budget 900")));
		assert.deepEqual(runningWork(file), [{ key: "background c/task-9", command: "python3 -I tools/kernel/landing/land.py --budget 900", ids: ["c/task-9"], startedAt: Date.parse("2026-11-26T23:50:00Z") }]);
	});
});

describe("delegated tasks", () => {
	test("a delegation's result starts one; T3's wake ends it, also a continuation's by its child thread", () => {
		assert.deepEqual(keys(delegate, delegated("node:a")), ["task node:a"]);
		assert.deepEqual(keys(delegate, delegated("node:a"), step("USER_INPUT", "<USER_REQUEST>\nDelegated task node:a (Review (Neon) — pass 2) [completed]: done\n</USER_REQUEST>")), []);
		assert.deepEqual(keys(delegate, delegated("node:a"), step("USER_INPUT", "Delegated task node:other (Review) in child thread thread:node:a [failed]: error")), []);
		assert.deepEqual(keys(delegate, delegated("node:a"), step("USER_INPUT", "Delegated task node:a reached a terminal state. Use task_status with taskId node:a to read the result.")), []);
		assert.deepEqual(keys(delegate, delegated("node:a"), delegated("node:b"), delegated("node:c"), step("USER_INPUT", "Delegated tasks node:a, node:c reached terminal states. Use task_status with each taskId to read the results.")), ["task node:b"]);
		assert.deepEqual(keys(planner([["mcp_t3-code_t3_thread_send", { message: '"go on"' }]]), delegated("node:continued")), ["task node:continued"]);
	});

	test("a task_status result with a terminal status ends it, and never starts one", () => {
		const status = planner([["mcp_t3-code_task_status", { taskId: '"node:a"' }]]);
		const completed = step("GENERIC", '{"taskId":"node:a","childThreadId":"thread:node:a","link":"[Review](x)","status":"completed","workState":"result_available"}');
		assert.deepEqual(keys(delegate, delegated("node:a"), status, completed), []);
		assert.deepEqual(keys(status, completed), [], "a status read is no start");
		const working = step("GENERIC", '{"taskId":"node:a","childThreadId":"thread:node:a","status":"running","workState":"working"}');
		assert.deepEqual(keys(delegate, delegated("node:a"), status, working), ["task node:a"]);
	});

	test("the agent's task_cancel ends it, direct or through call_mcp_tool", () => {
		assert.deepEqual(keys(delegate, delegated("node:a"), planner([["mcp_t3-code_task_cancel", { taskId: '"node:a"' }]])), []);
		assert.deepEqual(keys(delegate, delegated("node:a"), planner([["call_mcp_tool", { ToolName: '"task_cancel"', Arguments: '{"taskId":"node:a"}' }]])), []);
		assert.deepEqual(keys(delegate, delegated("node:a"), planner([["mcp_t3-code_task_status", { taskId: '"node:a"' }]])), ["task node:a"]);
	});

	test("quoted results start nothing: a file the agent read, the user's message, a compaction's summary", () => {
		for (const type of ["VIEW_FILE", "USER_INPUT", "CHECKPOINT"]) {
			assert.deepEqual(keys(delegate, step(type, '1: {"taskId":"node:a","childThreadId":"thread:node:a"}')), [], type);
		}
	});
});

describe("ends and robustness", () => {
	test("a server restart stops everything agy runs", () => {
		const restart = step("SYSTEM_MESSAGE", "[Notice] All your subagents and background tasks have been stopped due to server restart.");
		assert.deepEqual(keys(background("c/task-1"), delegate, delegated("node:a"), restart), []);
		assert.deepEqual(keys(background("c/task-1"), restart, background("c/task-2")), ["background c/task-2"]);
		assert.deepEqual(keys(step("USER_INPUT", "the server restart notice said: have been stopped due to server restart"), background("c/task-1")), ["background c/task-1"]);
	});

	test("no transcript, an unreadable one or partial lines: what can be read", () => {
		assert.deepEqual(runningWork(undefined), []);
		assert.deepEqual(runningWork(join(dir, "missing.jsonl")), []);
		assert.deepEqual(keys(background("c/task-1"), '{"step_index": 99, "type": "GENER'), ["background c/task-1"]);
		assert.deepEqual(keys(step("GENERIC", "")), []);
	});
});
