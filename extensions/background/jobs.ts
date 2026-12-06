// Background jobs: the session state and messages of tool calls that moved to the background
// (index.ts), of processes bash calls left running (../bash/leftovers.ts) and of workflow runs
// (../workflow); work.ts reports them to the host as items and stops them (/jobs).
//
// The state lives in process state, not in an extension instance: a harness release reloads the
// extensions while jobs run, and a job's end must reach the reloaded instance's API.

import { writeFileSync } from "node:fs";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { BackgroundToolCallEnd, BackgroundWorkItem, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Leftovers, Named } from "../bash/leftovers.ts";

export const JOB_MESSAGE_TYPE = "background-job";
/** Lines of output so far shown when a call moves to the background; the log has the rest. */
const TAIL_LINES = 20;
/** Least time between two writes of a job's log. */
const LOG_EVERY_MS = 1000;

/** Why a call moved to the background: it ran too long, a message arrived, or its tool always runs there. */
export type DetachReason = "time" | "message" | "start";

export interface Job {
	callId: string;
	toolName: string;
	/** The arguments as the model wrote them. */
	input: Record<string, unknown>;
	startedAt: number;
	/** Its process group, when its tool runs one ({@link setProcessGroupOf}: bash). */
	pgid?: number;
	log: string;
	/** Stops the call: at the session's end, or with /jobs stop. */
	controller: AbortController;
	/** /jobs stop stopped it (a workflow's run is stopped through `workflow { stop }`, not this controller). */
	stopped?: boolean;
}

/** A workflow run of the session, while it runs (../workflow). */
export interface Run {
	id: string;
	/** The saved workflow's name, or `inline`. */
	name: string;
	/** The tool call that runs it: the model's, or a nested one. */
	callId: string;
	startedAt: number;
	url: string;
	/** Stops it through `workflow { stop }`; resolves to what happened. */
	stop: () => Promise<string>;
}

export interface SessionJobs {
	/** Foreground calls that can still move to the background, by call id. */
	foreground: Map<string, (reason: DetachReason) => void>;
	/** Calls running in the background: every one counts as pending background work. */
	jobs: Map<string, Job>;
	/** Processes ended bash calls left running (../bash/leftovers.ts). */
	leftovers: Leftovers;
	/** Processes left in a call's group that were not its jobs, by `pid:pgid`: named once, never adopted (../bash/leftovers.ts). */
	named: Map<string, Named>;
	/** Workflow runs, by id. */
	runs: Map<string, Run>;
	/** The check for the leftovers' end, while there are any. */
	poll: NodeJS.Timeout | undefined;
	/** The API of the extension instance loaded last: the one a job's end reports through (none during a reload). */
	api: ExtensionAPI | undefined;
	/**
	 * The session's result does not wait for its jobs: a delegated child submitted its run's result
	 * (../workflow/child.ts), so t3 delivers it while they run on. Their ends still wake the session.
	 */
	released: boolean;
	/** The items as reported last (without `released`), tracked and woken. */
	reported: BackgroundWorkItem[];
	/** Ended jobs whose end message has not been answered yet, by item id. */
	woken: Map<string, Woken>;
	/** How many runs the session started: a run started after an end message was sent has seen it or never will. */
	agentRuns: number;
}

/** An ended job's item, still reported while the turn its end message wakes has not settled (work.ts `wake`). */
export interface Woken {
	/** The item as it was reported last. */
	item: BackgroundWorkItem;
	/** The session's runs started (`agentRuns`) when its end message was sent. */
	sentAfterRuns: number;
	/** Whether its end message entered the conversation. */
	seen: boolean;
}

/** The process group a call of one tool runs in, if any. */
export type ProcessGroupOf = (sessionId: string, callId: string) => number | undefined;

/** How soon a call of one tool moves to the background, from its input, in ms; undefined: the default. */
export type DetachAfterOf = (input: Record<string, unknown>) => number | undefined;

const state = globalThis as { __harnessJobs?: Map<string, SessionJobs>; __harnessProcessGroups?: Map<string, ProcessGroupOf>; __harnessDetachAfter?: Map<string, DetachAfterOf> };

/**
 * A session's jobs. The state outlives the extension instance that made it (a harness release
 * reloads extensions while jobs run), so a field a newer release added is filled in on first use.
 */
export function sessionJobs(sessionId: string): SessionJobs {
	const all = (state.__harnessJobs ??= new Map());
	const fresh: SessionJobs = {
		foreground: new Map(),
		jobs: new Map(),
		leftovers: new Map(),
		named: new Map(),
		runs: new Map(),
		poll: undefined,
		api: undefined,
		released: false,
		reported: [],
		woken: new Map(),
		agentRuns: 0,
	};
	const jobs = all.get(sessionId);
	if (!jobs) {
		all.set(sessionId, fresh);
		return fresh;
	}
	for (const key of Object.keys(fresh) as (keyof SessionJobs)[]) if (!(key in jobs)) Object.assign(jobs, { [key]: fresh[key] });
	return jobs;
}

/** Forget a session's state (its end). */
export function dropSession(sessionId: string): void {
	state.__harnessJobs?.delete(sessionId);
}

/** Set how the process group of a call of `toolName` is found (the extension loaded last wins). */
export function setProcessGroupOf(toolName: string, find: ProcessGroupOf): void {
	(state.__harnessProcessGroups ??= new Map()).set(toolName, find);
}

export const processGroupOf = (toolName: string, sessionId: string, callId: string): number | undefined => state.__harnessProcessGroups?.get(toolName)?.(sessionId, callId);

/** Set how soon a call of `toolName` moves to the background, from its input (bash: its `timeout`; the extension loaded last wins). */
export function setDetachAfterOf(toolName: string, find: DetachAfterOf): void {
	(state.__harnessDetachAfter ??= new Map()).set(toolName, find);
}

export const detachAfterOf = (toolName: string, input: Record<string, unknown>): number | undefined => state.__harnessDetachAfter?.get(toolName)?.(input);

export const textOf = (result: Pick<AgentToolResult<unknown>, "content"> | undefined) =>
	(result?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");

const tail = (text: string, lines: number) => {
	const all = text.trimEnd().split("\n");
	return all.length > lines ? `[… ${all.length - lines} earlier lines in the log]\n${all.slice(-lines).join("\n")}` : all.join("\n");
};

export const minutes = (ms: number) => {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

export const clip = (text: string, max: number) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * A call's arguments in a line: a `command` argument as is (bash's, also with its `timeout`), a lone
 * string argument as is, else JSON. A bash call with a timeout read `bash: {"command":"cd …` in t3's
 * list of background work and in its end message (2026-11-16).
 */
export function argsText(input: Record<string, unknown>): string {
	if (typeof input.command === "string") return input.command;
	const values = Object.values(input);
	return values.length === 1 && typeof values[0] === "string" ? values[0] : JSON.stringify(input);
}

/** A call in a line: the tool and its arguments. */
export const callLabel = (toolName: string, input: Record<string, unknown>): string => `\`${toolName}\` call \`${clip(argsText(input), 200)}\``;

/** The tool result of a call that moved to the background. */
export function detachedText(job: Job, reason: DetachReason, output: string, now: number): string {
	const stop = job.pgid === undefined ? "" : ` (process group ${job.pgid}; stop it with \`kill -- -${job.pgid}\`)`;
	const where = `Its latest output is in ${job.log}.`;
	const after = "When it ends, its result reaches you as a new message, also after your turn has ended: do not wait or poll for it. Continue with the work that does not depend on it; end your turn only when every remaining step depends on it.";
	if (reason === "start") return [`\`${job.toolName}\` always runs in the background: the call started and keeps running${stop}. ${where}`, after, ...(output.trim() ? [tail(output, TAIL_LINES)] : [])].join("\n\n");
	const why = reason === "time" ? `It still ran after ${minutes(now - job.startedAt)}, so the call` : "A new message arrived while it ran, so the call";
	return [
		`${why} moved to the background and keeps running${stop}. ${where}`,
		after,
		output.trim() ? `Output so far:\n${tail(output, TAIL_LINES)}` : "No output so far.",
	].join("\n\n");
}

export type Outcome = { result: AgentToolResult<unknown> & { isError?: boolean } } | { error: unknown };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * How a job's call ended, for the host's view of the call (`tool_execution_background_end`): its
 * result as the tool gave it, a thrown error as its message; stopped when /jobs stop or the
 * session's end stopped it.
 */
export function callEnd(job: Pick<Job, "controller" | "stopped">, outcome: Outcome): BackgroundToolCallEnd {
	const stopped = job.stopped === true || job.controller.signal.aborted;
	const end = "error" in outcome ? { result: { content: [{ type: "text" as const, text: errorText(outcome.error) }], details: {} }, isError: true } : { result: outcome.result, isError: outcome.result.isError === true };
	return stopped ? { ...end, stopped } : end;
}

/** The message a job's end sends: its call, how it ended and its result as the tool gives it. */
export function finishedText(job: Pick<Job, "callId" | "toolName" | "input" | "startedAt">, outcome: Outcome, now: number): string {
	const took = minutes(now - job.startedAt);
	const head = `Your background ${callLabel(job.toolName, job.input)} (call ${job.callId})`;
	if ("error" in outcome) return `${head} failed after ${took}:\n\n${errorText(outcome.error)}`;
	const exit = (outcome.result as { structuredContent?: { exit_code?: number } }).structuredContent?.exit_code;
	const code = exit === undefined ? "" : ` with exit code ${exit}`;
	const status = outcome.result.isError ? `failed${code}` : "finished";
	return `${head} ${status} after ${took}:\n\n${textOf(outcome.result) || "(no output)"}`;
}

/** A job's end message: its text, with images when its result has any. */
export type EndContent = string | (ImageContent | { type: "text"; text: string })[];

/** The content of a job's end message: its text, and the images of its result. */
export function finishedContent(text: string, outcome: Outcome): EndContent {
	const images = "result" in outcome ? outcome.result.content.filter((c): c is ImageContent => c.type === "image") : [];
	return images.length ? [{ type: "text", text }, ...images] : text;
}

/** A call's latest output; once opened, written to its log at most every `LOG_EVERY_MS`. */
export class OutputLog {
	latest: AgentToolResult<unknown> | undefined;
	private path: string | undefined;
	private writtenAt = 0;
	private timer: NodeJS.Timeout | undefined;

	/** Keep `result` as the latest output; whether the log takes it (else the caller shows it). */
	update(result: AgentToolResult<unknown>): boolean {
		this.latest = result;
		if (this.path === undefined) return false;
		this.timer ??= setTimeout(() => this.write(), Math.max(0, LOG_EVERY_MS - (Date.now() - this.writtenAt)));
		return true;
	}

	open(path: string): void {
		this.path = path;
		this.write();
	}

	write(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.path === undefined) return;
		this.writtenAt = Date.now();
		const full = (this.latest?.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
		try {
			writeFileSync(this.path, (full ? `[latest output; all of it: ${full}]\n` : "") + textOf(this.latest));
		} catch {
			// The session ended and took its log directory: nothing reads this log any more.
		}
	}
}
