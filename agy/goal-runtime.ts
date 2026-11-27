// Goal action execution and transcript spend computation for Antigravity (`agy`).
//
// Shared by the `pi-harness` MCP server (`goal` tool), the `tool goal` CLI, and the `Stop` /
// `PreInvocation` lifecycle hooks so goal state stays identical everywhere.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
	budgetLimitText,
	continueText,
	describeGoal,
	type Goal,
	MAX_OBJECTIVE,
	overBudget,
	type PendingJob,
	pendingNote,
	sectionText,
	type Spend,
} from "../extensions/goal/goal.ts";
import { CHECK_TIMEOUT_MS, MAX_IDLE_CONTINUES, WAIT_NUDGE_MS } from "../extensions/goal/index.ts";
import { type AskStatus, planWait, statusAnswer } from "../extensions/goal/wait.ts";
import { runShell } from "../extensions/lib/process.ts";
import { runningWork } from "./running-work.ts";
import { T3Mcp } from "./t3-mcp.ts";
import { type AgyGoalState, loadGoalState, pluginDataDir, saveGoalState } from "./state.ts";

const CHECK_TAIL = 4000;
const tail = (text: string, max: number) => (text.length > max ? `[…]\n${text.slice(-max)}` : text);

export const goalSectionHash = (goal: Goal): string =>
	createHash("sha256").update(sectionText(goal)).digest("hex").slice(0, 16);

/** Total new tokens (input + output, excluding cache reads) recorded in an `agy` transcript.jsonl. */
export function transcriptNewTokens(transcriptPath: string | undefined): number {
	if (!transcriptPath || !existsSync(transcriptPath)) return 0;
	let tokens = 0;
	try {
		for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const step = JSON.parse(line) as { type?: string; input_tokens?: number; output_tokens?: number };
				if (step.type !== "PLANNER_RESPONSE") continue;
				if (typeof step.input_tokens === "number") tokens += step.input_tokens;
				if (typeof step.output_tokens === "number") tokens += step.output_tokens;
			} catch {
				// Partial line while transcript is being written.
			}
		}
	} catch {
		return 0;
	}
	return tokens;
}

export function goalSpend(state: AgyGoalState, transcriptPath?: string): Spend {
	const current = transcriptNewTokens(transcriptPath);
	const tokens = Math.max(0, current - state.baselineTokens);
	return { usd: 0, tokens };
}

export interface GoalActionInput {
	action: "set" | "achieved" | "blocked" | "wait" | "show" | "pause" | "resume" | "clear";
	objective?: string;
	check?: string;
	budget_usd?: number;
	budget_tokens?: number;
	reason?: string;
	steps?: { step: string; job: string }[];
	set_by?: "user" | "agent";
}

export interface GoalActionOptions {
	conversationId: string;
	cwd: string;
	transcriptPath?: string;
	dataDir?: string;
	signal?: AbortSignal;
	/** How `wait` asks T3 about a delegated task (tests); default T3's MCP endpoint, when inside a T3 thread. */
	askStatus?: AskStatus;
	/** Whether the session runs in a T3 thread (tests); default from the environment ({@link underT3}). */
	underT3?: boolean;
}

export interface GoalActionResult {
	text: string;
	isError?: boolean;
}

export async function runGoalAction(input: GoalActionInput, options: GoalActionOptions): Promise<GoalActionResult> {
	const dataDir = options.dataDir ?? pluginDataDir();
	const state = loadGoalState(options.conversationId, dataDir);
	const spent = goalSpend(state, options.transcriptPath);

	switch (input.action) {
		case "show": {
			const waiting = state.goal?.status === "active" && state.waiting?.length ? `\nWaiting this turn on: ${state.waiting.join(", ")}. Ending the turn is fine; the job's end wakes you.` : "";
			return { text: `${describeGoal(state.goal ?? undefined, spent)}${waiting}` };
		}

		case "clear":
			state.goal = null;
			state.idle = 0;
			state.notified = false;
			state.waiting = undefined;
			state.injectedHash = undefined;
			saveGoalState(options.conversationId, state, dataDir);
			return { text: "Goal cleared." };

		case "pause":
			if (!state.goal) return { text: "No goal is set.", isError: true };
			state.goal = { ...state.goal, status: "paused" };
			saveGoalState(options.conversationId, state, dataDir);
			return { text: `Goal paused.\n${describeGoal(state.goal, spent)}` };

		case "resume":
			if (!state.goal) return { text: "No goal is set.", isError: true };
			state.goal = { ...state.goal, status: "active", reason: undefined };
			state.idle = 0;
			state.notified = false;
			state.waiting = undefined;
			saveGoalState(options.conversationId, state, dataDir);
			return { text: `Goal resumed.\n${describeGoal(state.goal, spent)}` };

		case "set": {
			const objective = input.objective?.trim();
			if (!objective) return { text: "action `set` requires a non-empty `objective`.", isError: true };
			if (objective.length > MAX_OBJECTIVE) return { text: `objective exceeds ${MAX_OBJECTIVE} characters.`, isError: true };
			const setBy = input.set_by ?? "agent";
			const sameObjective = state.goal?.objective === objective;
			if (setBy === "agent" && state.goal && state.goal.setBy === "user" && (state.goal.status === "active" || state.goal.status === "paused") && !sameObjective) {
				return { text: "A user-set goal is already active or paused; finish or wait on it rather than replacing it.", isError: true };
			}
			const budget =
				input.budget_usd !== undefined || input.budget_tokens !== undefined
					? { ...(input.budget_usd !== undefined ? { usd: input.budget_usd } : {}), ...(input.budget_tokens !== undefined ? { tokens: input.budget_tokens } : {}) }
					: sameObjective
						? state.goal?.budget
						: undefined;
			const next: Goal = {
				id: sameObjective && state.goal ? state.goal.id : randomUUID(),
				objective,
				...(input.check?.trim() ? { check: input.check.trim() } : sameObjective && state.goal?.check ? { check: state.goal.check } : {}),
				...(budget ? { budget } : {}),
				status: "active",
				setBy: sameObjective && state.goal ? state.goal.setBy : setBy,
			};
			if (!sameObjective) state.baselineTokens = transcriptNewTokens(options.transcriptPath);
			state.goal = next;
			state.idle = 0;
			state.notified = false;
			state.waiting = undefined;
			saveGoalState(options.conversationId, state, dataDir);
			return { text: `Goal set.\n${describeGoal(next, goalSpend(state, options.transcriptPath))}` };
		}

		case "achieved": {
			if (!state.goal || state.goal.status !== "active") {
				return { text: "No active goal to mark achieved.", isError: true };
			}
			if (state.goal.check) {
				const checkResult = await runShell(state.goal.check, {
					cwd: options.cwd,
					timeoutMs: CHECK_TIMEOUT_MS,
					signal: options.signal,
				});
				if (checkResult.exitCode !== 0) {
					const output = tail(checkResult.output.trim(), CHECK_TAIL);
					return {
						text: [
							`Goal check \`${state.goal.check}\` failed (${checkResult.timedOut ? "timed out" : `exit ${checkResult.exitCode ?? "signal"}`}). The goal stays active.`,
							output ? `\nOutput:\n${output}` : "",
						].join("\n"),
						isError: true,
					};
				}
			}
			state.goal = { ...state.goal, status: "achieved" };
			state.idle = 0;
			state.waiting = undefined;
			saveGoalState(options.conversationId, state, dataDir);
			return { text: `Goal achieved.\n${describeGoal(state.goal, spent)}` };
		}

		case "blocked": {
			if (!state.goal || state.goal.status !== "active") {
				return { text: "No active goal to mark blocked.", isError: true };
			}
			const reason = input.reason?.trim();
			if (!reason) return { text: "action `blocked` requires a `reason` explaining what is needed.", isError: true };
			state.goal = { ...state.goal, status: "blocked", reason };
			state.idle = 0;
			state.waiting = undefined;
			saveGoalState(options.conversationId, state, dataDir);
			return { text: `Goal marked blocked: ${reason}\nYour turn may now end; the next user message will reactivate the goal.` };
		}

		case "wait": {
			if (!state.goal || state.goal.status !== "active") {
				return { text: "No active goal to wait on.", isError: true };
			}
			const now = Date.now();
			const t3 = options.askStatus === undefined && underT3() ? T3Mcp.fromEnv() : undefined;
			const ask: AskStatus = options.askStatus ?? (t3 ? async (taskId) => statusAnswer(await t3.callTool("task_status", { taskId })) : async () => undefined);
			const known = state.delegatedTasks.map(taskJob);
			const waits = new Map(Object.entries(state.waits));
			const reason = input.reason?.trim();
			const plan = await planWait({
				steps: input.steps ?? [],
				...(reason ? { reason } : {}),
				pending: waitablePending(state, options.underT3 ?? underT3()),
				ended: new Set(state.delegatedTasks.filter((t) => !t.active).map((t) => t.taskId)),
				known,
				ask,
				waits,
				work: state.work,
				now,
				nudgeMs: WAIT_NUDGE_MS,
				naming: (options.underT3 ?? underT3())
					? "Name each delegated task as `task <taskId>` or its child's thread id. In T3 only a delegated task's completion wakes an Antigravity thread; the end of a background command does not, so run commands you need in the foreground or delegate them."
					: "Name each delegated task as `task <taskId>` or its child's thread id, and agy's own background commands or subagents as `background task`.",
			}).finally(() => t3?.close());
			if ("error" in plan) return { text: plan.error, isError: true };
			for (const task of plan.tasks) {
				const entry = { taskId: task.taskId, ...(task.ids[0] ? { threadId: task.ids[0] } : {}), ...(task.title ? { title: task.title } : {}), active: true, startedAt: now };
				const idx = state.delegatedTasks.findIndex((t) => t.taskId === task.taskId);
				if (idx >= 0) state.delegatedTasks[idx] = { ...entry, startedAt: state.delegatedTasks[idx]!.startedAt };
				else state.delegatedTasks.push(entry);
			}
			state.waits = Object.fromEntries(waits);
			state.waiting = plan.keys;
			state.idle = 0;
			saveGoalState(options.conversationId, state, dataDir);
			return {
				text: `Waiting is fine: every remaining step depends on a running job (${plan.resolved.map((s) => `"${s.step}" → ${s.found.key}`).join("; ")}).${plan.tasks.length ? ` T3 says ${plan.tasks.map((t) => `task ${t.taskId}`).join(", ")} runs now; its completion wakes you.` : ""}${reason && plan.again ? ` Your reason to wait again: ${reason}` : ""} End your turn now: the goal does not hold it, and the job's end wakes you with its result.`,
			};
		}
	}
}

/** Inside a T3 thread (`agy acp`): T3's MCP endpoint holds the goal's continuation and answers task_status. */
export const underT3 = (env: NodeJS.ProcessEnv = process.env) => Boolean(env.T3CODE_THREAD_ID && env.T3_ACP_MCP_ENDPOINT);

/** agy's own background work (its background commands, subagents): the Stop hook knows it runs (`fullyIdle: false`). */
export const AGY_BACKGROUND: PendingJob = { key: "background task", command: "agy background command or subagent", ids: ["background", "background task"] };

const taskJob = (t: AgyGoalState["delegatedTasks"][number]): PendingJob => ({
	key: `task ${t.taskId}`,
	command: t.title ? `delegated task: ${t.title}` : "delegated task",
	ids: [t.taskId, ...(t.threadId ? [t.threadId] : [])],
	startedAt: t.startedAt,
});

/**
 * The jobs a wait may name without asking T3. Under T3 none: its ACP hooks name no tool, so the
 * conversation's tasks are not recorded as they start and end, and each task a step names is asked
 * about (`task_status`). In the agy CLI the tasks PostToolUse recorded, and agy's own background
 * work, which only its Stop hook can confirm.
 */
function waitablePending(state: AgyGoalState, t3: boolean): PendingJob[] {
	if (t3) return [];
	return [...state.delegatedTasks.filter((t) => t.active).map(taskJob), AGY_BACKGROUND];
}

export interface StopDecision {
	decision: "continue" | "allow";
	reason?: string;
}

/** Decide in the `Stop` hook whether an active goal must keep the agent going. */
export function evaluateGoalStop(
	conversationId: string,
	payload: { terminationReason?: string; fullyIdle?: boolean; continuationActive?: boolean; transcriptPath?: string },
	dataDir = pluginDataDir(),
	now = Date.now(),
): StopDecision {
	const terminal = payload.terminationReason;
	if (terminal && terminal !== "NO_TOOL_CALL") return { decision: "allow" };

	const state = loadGoalState(conversationId, dataDir);
	const goal = state.goal;
	if (!goal || goal.status !== "active") {
		// Without a goal the turn may end, but not silently while work runs the agent was not told about
		// since the user's last message: its background commands and delegated tasks (the transcript),
		// else agy's own background work as its Stop hook reports it (Pi's pendingNote).
		const jobs = runningWork(payload.transcriptPath);
		if (payload.fullyIdle === false && !jobs.some((job) => job.key.startsWith("background "))) jobs.push(AGY_BACKGROUND);
		const told = state.told ?? [];
		const pending = pendingNote(jobs, told, now);
		if (pending.told.join("\n") !== told.join("\n")) {
			state.told = pending.told;
			saveGoalState(conversationId, state, dataDir);
		}
		return pending.note ? { decision: "continue", reason: pending.note } : { decision: "allow" };
	}

	const spent = goalSpend(state, payload.transcriptPath);
	if (overBudget(goal, spent)) {
		state.goal = { ...goal, status: "budget-limited" };
		state.idle = 0;
		state.waiting = undefined;
		saveGoalState(conversationId, state, dataDir);
		return { decision: "continue", reason: budgetLimitText(state.goal, spent) };
	}

	// A wait accepted this turn holds while every job it names runs: a task until its completion
	// message, agy's own background work while its Stop hook says so. The next turn decides anew
	// (PreInvocation clears it), as Pi's next run does.
	const runs = (key: string) => (key === AGY_BACKGROUND.key ? payload.fullyIdle === false : state.delegatedTasks.some((t) => t.active && `task ${t.taskId}` === key));
	if (state.waiting && state.waiting.length > 0 && state.waiting.every(runs)) return { decision: "allow" };
	state.waiting = undefined;

	if (state.idle >= MAX_IDLE_CONTINUES) {
		state.notified = true;
		saveGoalState(conversationId, state, dataDir);
		return { decision: "allow" };
	}

	state.idle += 1;
	saveGoalState(conversationId, state, dataDir);

	const jobs: PendingJob[] = [...state.delegatedTasks.filter((t) => t.active).map(taskJob), ...(payload.fullyIdle === false ? [AGY_BACKGROUND] : [])];
	return { decision: "continue", reason: continueText(goal, spent, jobs, now) };
}
