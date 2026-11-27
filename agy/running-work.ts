// The work an Antigravity conversation has running, read from its transcript: background commands
// (`run_command` that went async, timers) and tasks delegated through T3 (`delegate_task`).
//
// Under T3 (`agy acp`) no hook names a tool and the Stop hook runs only when the session closes, so
// neither `fullyIdle` nor PostToolUse tells what runs when a turn ends; the transcript does. Without
// it, coordinators ended turn after turn "Waiting for `…/task-7148` (Wave A2 landing) to finish
// before pushing, cleaning up Wave A2, and launching Wave B4" or "As soon as `ordinal:6` finishes,
// I'll launch Pass 2" while finished work waited (2026-11-25/27: "this wait time is unacceptable",
// "you are unnecessarily delaying work, land now, and let it work in the background").
//
// Starts and ends, each from the transcript's fixed wording:
// - background command: "Tool is running as a background task with task id: <id>" (its
//   "Task Description: …" is the command), ended by its message to the agent (`sender=<id>`,
//   `Task id "<id>" finished|failed|was canceled`) or by a kill that finds it no longer running.
//   A timer ("Task Description: Timer: 5m, Prompt: …") is none: it is how the agent waits, its
//   prompt wakes it, and counting it made every new timer a job the agent "was not told about"
//   (2026-11-27: a coordinator polling a delegate every 5 minutes got 41 notes queued to its thread);
// - delegated task: the result `{"taskId":"<id>","childThreadId":…}` of a `delegate_task` or
//   `t3_thread_send` call, ended by T3's wake "Delegated task <id> (<title>) [<status>]" or
//   "…reached a terminal state", by a `task_status` result with a terminal status, or by the
//   agent's `task_cancel` of it;
// - all of them end at "All your subagents and background tasks have been stopped due to server
//   restart": T3's delegated children run on the same agy server and wait to be revived by a message.

import { readFileSync } from "node:fs";
import type { PendingJob } from "../extensions/goal/goal.ts";

interface Step {
	type?: string;
	content?: unknown;
	created_at?: string;
	error?: unknown;
	tool_calls?: { name?: string; args?: Record<string, unknown> }[];
}

const BACKGROUND_START = /Tool is running as a background task with task id: (\S+)(?:\s+Task Description: ([^\n]*))?/g;
const BACKGROUND_END = /Task id "([^"]+)" (?:finished|failed|was canceled)|\bsender=(\S+) priority=|cannot kill task "([^"]+)": task is not running/g;
const TIMER = /^Timer: /;
const DELEGATED_START = /"taskId":"([^"]+)","childThreadId":"([^"]*)"(?:,"link":"\[((?:[^\]\\]|\\.)*)\])?/g;
// "Delegated task <id> (<title>) in child thread <thread> [completed]": a continuation's wake names a
// task id of its own, so its child thread ends the task too.
const DELEGATED_END = /Delegated task (\S+) (?:\(.*?\) )?(?:in child thread (\S+) )?\[[a-z_]+\]|Delegated task (\S+) reached a terminal state|Delegated tasks (\S+(?:, \S+)*) reached terminal states/g;
const TASK_ID = /"taskId":"([^"]+)"/g;
const TERMINAL = /"(?:status|latestTerminalStatus)":"(?:completed|failed|cancell?ed|interrupted)"|"workState":"result_available"/;
const RESTART = "have been stopped due to server restart";
/** Steps that show text without being a tool's own result (a file the agent read, the user's quote). */
const QUOTING = new Set(["VIEW_FILE", "USER_INPUT", "CHECKPOINT"]);

/** The background commands and delegated tasks still running at the end of the transcript at `transcriptPath`. */
export function runningWork(transcriptPath: string | undefined): PendingJob[] {
	if (!transcriptPath) return [];
	let lines: string[];
	try {
		lines = readFileSync(transcriptPath, "utf8").split("\n");
	} catch {
		return [];
	}
	const running = new Map<string, PendingJob>();
	const end = (ids: Iterable<string | undefined>) => {
		const ended = new Set(ids);
		for (const [key, job] of running) if (key.startsWith("task ") && job.ids.some((id) => ended.has(id))) running.delete(key);
	};
	// The tool calls whose results the next steps are: only a delegation's result starts a task.
	let calls = "";
	for (const line of lines) {
		let step: Step;
		try {
			step = JSON.parse(line) as Step;
		} catch {
			continue;
		}
		const text = typeof step.content === "string" ? step.content : "";
		const at = step.created_at ? Date.parse(step.created_at) : undefined;
		const startedAt = at !== undefined && Number.isFinite(at) ? { startedAt: at } : {};
		if (step.type === "SYSTEM_MESSAGE" && text.includes(RESTART)) running.clear();
		for (const [, id, description] of text.matchAll(BACKGROUND_START)) {
			if (TIMER.test(description?.trim() ?? "")) continue;
			running.set(`background ${id}`, { key: `background ${id}`, command: description?.trim() || "agy background command", ids: [id!], ...startedAt });
		}
		const errorText = typeof step.error === "string" ? `${text}\n${step.error}` : text;
		for (const [, task, sender, killed] of errorText.matchAll(BACKGROUND_END)) running.delete(`background ${task ?? sender ?? killed}`);
		if (step.type === "PLANNER_RESPONSE") calls = (step.tool_calls ?? []).map((call) => `${call.name} ${JSON.stringify(call.args ?? {})}`).join("\n");
		else if (!QUOTING.has(step.type ?? "") && /task_status/.test(calls) && TERMINAL.test(text)) end([...text.matchAll(TASK_ID)].map(([, id]) => id));
		else if (!QUOTING.has(step.type ?? "") && /delegate_task|thread_send/.test(calls)) {
			for (const [, id, thread, title] of text.matchAll(DELEGATED_START)) {
				const key = `task ${id}`;
				const since = running.get(key)?.startedAt;
				running.set(key, { key, command: title ? `delegated task: ${title.replace(/\\(.)/g, "$1")}` : "delegated task", ids: thread ? [id!, thread] : [id!], ...(since === undefined ? startedAt : { startedAt: since }) });
			}
		}
		for (const [, one, thread, terminal, many] of text.matchAll(DELEGATED_END)) end([one, thread, terminal, ...(many?.split(", ") ?? [])]);
		for (const call of step.tool_calls ?? []) {
			const args = JSON.stringify(call.args ?? {});
			if (/task_cancel/.test(`${call.name} ${args}`)) end([...args.matchAll(/taskId\W+(node:[^"\\]+)/g)].map(([, id]) => id));
		}
	}
	return [...running.values()];
}
