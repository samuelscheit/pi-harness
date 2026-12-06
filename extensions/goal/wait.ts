// A goal's `wait`, judged the same for Pi (index.ts, which asks t3 through the session's
// `task_status` tool) and Antigravity (agy/goal-runtime.ts, through T3's MCP endpoint): which
// running job each remaining step names, what t3 says of a delegated child a step names, and
// whether it repeats an idle wait.
//
// t3 starts a new task when a child runs again after its result (woken by its own job, a usage-limit
// continuation, a follow-up a script sent), and its end wakes the session, but no result the session
// saw names it (2026-11-21: `wait` refused such children with "ended already", and agents waited
// with `t3_thread_wait` instead, which t3 ends after 60 min). `task_status` resolves a child's thread
// id to its newest task; `next` says it runs and its completion wakes the caller. A name t3 does not
// know as a task of this thread is no child. Reading a finished task delivers its result, so the line
// carries it.

import { contentText, mcpAnswer, parseObject, str } from "../lib/t3-result.ts";
import { findJob, jobLines, type PendingJob, type ResolvedTask } from "./goal.ts";

export interface ChildLookup {
	task?: ResolvedTask;
	job?: PendingJob;
	line?: string;
}

/** t3's answer to `task_status`: its error flag, its text and its object. */
export interface StatusAnswer {
	isError: boolean;
	text: string;
	data: Record<string, unknown> | undefined;
}

/** Asks t3's `task_status` about a task id or a child's thread; undefined when it cannot be asked. */
export type AskStatus = (taskId: string) => Promise<StatusAnswer | undefined>;

/** A session's `task_status` result as a {@link StatusAnswer}: t3's own data, unwrapped from Pi's MCP result (mcpAnswer). */
export function statusAnswer(result: Parameters<typeof mcpAnswer>[0], isError: boolean): StatusAnswer {
	const answer = mcpAnswer(result);
	const text = (answer?.text ?? contentText([...(result.content ?? [])] as Parameters<typeof contentText>[0])).trim();
	const own = answer ? answer.data : result.structuredContent;
	const structured = own && typeof own === "object" && !Array.isArray(own) ? (own as Record<string, unknown>) : undefined;
	return { isError, text, data: structured ?? parseObject(text) };
}

/** The name a step gives a job, without backticks and a `task`/`thread` prefix. */
export const bareName = (name: string) =>
	name
		.trim()
		.replace(/^`|`$/g, "")
		.trim()
		.replace(/^(task|thread|child)\s+/i, "");

/**
 * Asks t3 about a delegated child a step names (a task id or a child thread id). `known` are the
 * session's delegated tasks (ended ones too), `asked` memoizes questions per query, so two names of
 * one child are one question.
 */
export async function lookUpChild(name: string, known: readonly PendingJob[], ask: AskStatus, asked: Map<string, Promise<StatusAnswer | undefined>>, now = Date.now()): Promise<ChildLookup | undefined> {
	const bare = bareName(name);
	if (bare.length < 6 || /\s/.test(bare)) return undefined;
	const lower = bare.toLowerCase();
	const task = known.filter((job) => job.ids.some((id) => id.toLowerCase() === lower)).at(-1);
	const taskId = task?.key.slice("task ".length);
	// The child's thread, so t3 answers with its newest task, not the one the step names.
	const query = task?.ids.find((id) => id !== taskId && !known.some((other) => other.key === `task ${id}`)) ?? bare;
	if (!asked.has(query)) asked.set(query, ask(query).catch(() => undefined));
	const answer = await asked.get(query)!;
	if (!answer) return undefined;
	if (answer.isError) return task ? { line: `Delegated task ${taskId}: t3 found no task of its child now (${answer.text.slice(0, 300)}).` } : undefined;
	const data = answer.data;
	const newest = str(data?.taskId);
	if (!data || !newest) return undefined;
	const title = /^\[(.+)\]\(/.exec(str(data.link) ?? "")?.[1] ?? task?.command.replace(/^delegated task: /, "");
	if (str(data.next) !== undefined) {
		const ids = [...new Set([str(data.childThreadId), ...(task?.ids ?? []), bare].filter((id): id is string => id !== undefined && id !== newest))];
		return {
			task: { taskId: newest, ids, ...(title ? { title } : {}) },
			job: { key: `task ${newest}`, command: title && title !== "delegated task" ? `delegated task: ${title}` : "delegated task", ids: [newest, ...ids], startedAt: now },
		};
	}
	const why = data.hasPendingQuestion === true ? "it waits on your answer to its question (t3_pending_request)" : data.pendingApproval ? "it waits on an approval" : `its status is ${str(data.status) ?? "unknown"}${str(data.workState) ? ` (${data.workState})` : ""}`;
	const summary = str(data.summary);
	return { line: `Delegated task ${newest}${newest === taskId || !taskId ? "" : ` (the newest of the child of ${taskId})`} does not run, so it will not wake you: ${why}.${summary ? ` Its result: ${summary.length > 1500 ? `${summary.slice(0, 1499)}…` : summary}` : ""}` };
}

/** How long the agent waited on a job without other work, and when to wake it (Pi's nudges). */
export interface WaitRecord {
	/** When the idle waiting on it started. */
	since: number;
	/** The work counter (tool calls other than `goal`) at the last accepted wait on it. */
	work: number;
	/** Wake-ups sent so far for this stretch of waiting. */
	nudges: number;
	nudgeAt: number;
}

export interface WaitInput {
	steps: readonly { step: string; job: string }[];
	reason?: string;
	/** The jobs known to run: background work and delegated tasks whose completion wakes the session. */
	pending: readonly PendingJob[];
	/** Delegated tasks known to have ended, and every delegated task seen (ended ones too). */
	ended: ReadonlySet<string>;
	known: readonly PendingJob[];
	ask: AskStatus;
	/** The jobs waited on so far, by key; updated when the wait is accepted. */
	waits: Map<string, WaitRecord>;
	/** Tool calls other than `goal` so far. */
	work: number;
	now: number;
	/** Idle waiting before the first wake-up. */
	nudgeMs: number;
	/** How a step may name a job, for the refusal. */
	naming: string;
}

export interface AcceptedWait {
	/** The keys of the jobs the steps name. */
	keys: string[];
	/** Every running job, those found through t3 included. */
	jobs: PendingJob[];
	resolved: { step: string; job: string; found: PendingJob }[];
	/** Tasks of `keys` found running only through t3: store them so later checks see them run. */
	tasks: ResolvedTask[];
	/** A job it waited on before without any tool call since, accepted for its `reason`. */
	again: boolean;
}

const minutesText = (ms: number) => {
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`;
};

/**
 * A goal's `wait`, judged: accepted when every remaining step names a running job (a step naming no
 * known job may name a delegated child that runs again: t3 is asked), and not a repeat of a wait on
 * the same job without any tool call since, unless it gives a reason. Waiting is a decision the
 * agent must not repeat without doing anything (the user's rule, given in many sessions: "do not
 * fake being productive by waiting on long running processes"). Refused: `{ error }`.
 */
export async function planWait(input: WaitInput): Promise<AcceptedWait | { error: string }> {
	const { steps, pending, ended, known, waits, work, now } = input;
	const lookups = new Map<string, ChildLookup | undefined>();
	const asked = new Map<string, Promise<StatusAnswer | undefined>>();
	for (const s of steps) {
		const bare = bareName(s.job).toLowerCase();
		if (!findJob(pending, s.job) && !lookups.has(bare)) lookups.set(bare, await lookUpChild(s.job, known, input.ask, asked, now));
	}
	const jobs = pending.map((job) => ({ ...job, ids: [...job.ids] }));
	const tasks: ResolvedTask[] = [];
	for (const lookup of lookups.values()) {
		if (!lookup?.job || !lookup.task) continue;
		const { job, task } = lookup;
		const same = jobs.find((other) => other.key === job.key);
		if (same) same.ids.push(...job.ids.filter((id) => !same.ids.includes(id)));
		else jobs.push(job);
		if (!tasks.some((other) => other.taskId === task.taskId)) tasks.push(task);
	}
	/** What is known of the steps' jobs that do not run: what t3 said of a child, or that a delegated task ended. */
	const endedLines = (named: readonly { job: string }[]) => {
		const lines = new Set<string>();
		for (const s of named) {
			const line = lookups.get(bareName(s.job).toLowerCase())?.line;
			if (line) lines.add(line);
		}
		const gone = [...ended].filter((taskId) => named.some((s) => s.job.includes(taskId) && !lookups.get(bareName(s.job).toLowerCase())?.line));
		if (gone.length) lines.add(`Delegated task ${gone.join(", ")} ended already or no longer wakes you (it waits on a question or approval): its result or request is in the conversation or in task_status.`);
		return [...lines];
	};
	if (jobs.length === 0) return { error: ["No background job or delegated task is running, so nothing will wake you.", ...endedLines(steps), "Continue with the next step, or mark the goal achieved or blocked."].join(" ") };
	if (steps.length === 0) return { error: "wait needs every remaining step, each with the running job it depends on." };
	const named = steps.map((s) => ({ ...s, found: findJob(jobs, s.job) }));
	const unknown = named.filter((s) => !s.found);
	if (unknown.length > 0)
		return {
			error: [
				`These steps name no running job: ${unknown.map((s) => `"${s.step}" (${s.job})`).join(", ")}.`,
				...endedLines(unknown),
				"Running jobs:",
				...jobLines(jobs, now),
				`A step that depends on none of them can be done now: do it. ${input.naming}`,
			].join("\n"),
		};
	const resolved = named.map((s) => ({ step: s.step, job: s.job, found: s.found! }));
	const keys = [...new Set(resolved.map((s) => s.found.key))];
	// Jobs that ended no longer count as waited on.
	for (const key of [...waits.keys()]) if (!jobs.some((job) => job.key === key)) waits.delete(key);
	const idle = keys.filter((key) => waits.get(key)?.work === work);
	const reason = input.reason?.trim();
	if (idle.length > 0 && !reason) {
		const since = Math.min(...idle.map((key) => waits.get(key)!.since));
		return {
			error: [
				`You have been waiting on ${idle.join(", ")} for ${minutesText(now - since)} and made no tool call since your last wait: waiting again is not progress.`,
				"Use the time: do the steps that do not depend on it (assume it succeeds where safe), cut its run time (fewer tests or targets, split, parallel), or start independent work in parallel.",
				"Only if every remaining step still depends on it, call `wait` again with a `reason` saying why nothing else can be done meanwhile.",
			].join("\n"),
		};
	}
	for (const key of keys) {
		const record = waits.get(key);
		// Waiting on it again without work continues the stretch of idle waiting; after work, a new one starts.
		if (record && idle.includes(key)) record.work = work;
		else waits.set(key, { since: now, work, nudges: 0, nudgeAt: now + input.nudgeMs });
	}
	return { keys, jobs, resolved, tasks: tasks.filter((task) => keys.includes(`task ${task.taskId}`)), again: idle.length > 0 };
}
