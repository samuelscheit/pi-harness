// Background calls: no tool call the model makes blocks the agent for long.
//
// Bash commands that ran 37 and 40 minutes (12.11.2026) moved to the background first. Other tools
// blocked without limit: on one day, child agents sat in `workflow` calls of 233, 76 and 62 minutes,
// a 19-minute `fix_loop` and several 5-minute `delegate_task` waits (about 7 hours), and the user's
// messages could not reach them.
//
// Every tool call the model makes (Pi's `pi.wrapToolExecution`: built-in, extension and MCP tools;
// not calls a tool makes through `ctx.executeTool`, whose caller needs the result) moves to the
// background, without being stopped, once it runs `DETACH_AFTER_MS` or as soon as a user message
// arrives while it runs. The tool returns at once with the output so far and a log of the latest
// output. The call keeps running and, when it ends, its normal result (images included) reaches the
// session as a message that starts a run if the session is idle. While jobs run, the session
// reports background work (`pi.setBackgroundWork`, one item per job: work.ts), so t3 keeps it
// loaded, keeps a delegated child's run open and lists each job; an ended job stays reported until
// the turn its end message woke has settled (work.ts `wake`). `/jobs` lists the running jobs and
// `/jobs stop <n>` stops one.
//
// The host's view of the call follows it: the call tells Pi it moved (`moveToBackground`), so its
// `tool_execution_end` says `background: true` and t3 keeps its item running, and its real end
// reaches the host as `tool_execution_background_end` (failed, completed or stopped, with its
// result) before its end message wakes the session. t3 showed every such call "completed" with the
// "moved to the background" text for good, also a workflow that failed after 1 s (2026-12-06,
// thread f4714d9a: `ReferenceError: process is not defined`).
//
// Some tools (`BACKGROUND_TOOLS`: `workflow`) run long as a rule and their caller rarely needs the
// result before other work: a model's call of one moves to the background at its first progress
// update (which names what it started, e.g. a workflow's run and live view), at the latest after
// START_GRACE_MS; one that ends sooner returns its result directly. `foregroundCall` names calls of
// such a tool that answer at once (`workflow { show }`).
// Their nested calls (a script's, or `tool workflow …` in bash) stay in the foreground of their
// caller, which needs the result; `tool workflow … &` in bash makes one a job of its own.
//
// Some tools (`WAITING_TOOLS`) never move. A call of `ask_user` waits for the person directing the
// agent, up to its own `wait_minutes`, and a user message arriving meanwhile is its answer. Moved
// after 2 minutes, every question would get 2 minutes; moved by the user's message, the message
// could no longer answer it. A call of `explore` is short (its explorer is stopped after a bounded
// number of turns), its result is what the caller needs next, and only a result recorded as the
// call's own keeps its ranges deduplicated and its explorer's session linked. The wrapper runs them
// untouched; the turn's abort still stops them.
//
// The turn's abort stops a call in the foreground, not one in the background. A background call
// stops at the session's end (its AbortSignal), not on a harness reload: its end reaches the
// reloaded extension (jobs.ts keeps the state in process state).

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	callEnd,
	type DetachReason,
	detachedText,
	dropSession,
	finishedContent,
	finishedText,
	type Job,
	type Outcome,
	OutputLog,
	detachAfterOf,
	processGroupOf,
	sessionJobs,
	textOf,
} from "./jobs.ts";
import { clampWaitMs } from "../workflow/run.ts";
import { endedWorkId, jobsText, liveNamed, reportWork, settleWoken, stopItem, wake, workItems } from "./work.ts";

/** How long a call runs in the foreground before it moves to the background. */
export const DETACH_AFTER_MS = 2 * 60_000;

/** How long a call of a background tool may stay in the foreground at its start: until its first update, or it ends (a refusal answers at once). */
export const START_GRACE_MS = 5_000;

/** Tools whose calls the model makes run in the background from their start. */
export const BACKGROUND_TOOLS: readonly string[] = ["workflow"];

/** Tools whose calls stay in the foreground however long they run; see the header. */
export const WAITING_TOOLS: readonly string[] = ["ask_user", "explore"];

/** Calls of a background tool that answer at once and stay in the foreground: `workflow { show }` renders a page, `workflow { stop }` stops a run. */
export const foregroundCall = (toolName: string, input: Record<string, unknown>) => toolName === "workflow" && (input.show !== undefined || input.stop !== undefined);

/** The reason background calls stop at the session's end; a workflow stopped by it can be resumed. */
export class SessionEnded extends Error {
	constructor() {
		super("the session ended");
		this.name = "SessionEnded";
	}
}

export const BACKGROUND_GUIDELINE = (detachAfterMs: number) =>
	`No tool call except a waiting \`ask_user\` blocks you for more than ${detachAfterMs / 60_000} minutes: a call still running then, or when the user sends a message, moves to the background and keeps running, and its result reaches you as a new message when it ends, also after your turn. \`workflow\` always starts in the background. To start other work in the background at once: \`cmd > log 2>&1 &\` in bash, \`tool <name> … > out 2>&1 &\` in bash for any tool, or \`delegate_task\` in async mode. Never wait for background work with sleep or poll loops (\`until grep …; do sleep …; done\`): its end wakes you. While it runs, continue with the steps that do not depend on it, assuming it succeeds where that is safe; end your turn only when every remaining step depends on it, with one line naming what you wait for.`;

export interface BackgroundOptions {
	/** Foreground time before a call moves to the background. */
	detachAfterMs?: number;
	/** Tools that run in the background from their start; default {@link BACKGROUND_TOOLS}. */
	backgroundTools?: readonly string[];
	/** Directory for job logs; default a per-process directory in the system temp dir. */
	logRoot?: string;
}

const killProcess = (pid: number) => {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// Already gone.
	}
};

export default function background(pi: ExtensionAPI, options: BackgroundOptions = {}) {
	const detachAfterMs = options.detachAfterMs ?? DETACH_AFTER_MS;
	const backgroundTools = new Set(options.backgroundTools ?? BACKGROUND_TOOLS);
	const logRoot = options.logRoot ?? join(tmpdir(), "pi-harness-jobs", String(process.pid));
	const logDir = (sessionId: string) => {
		const dir = join(logRoot, encodeURIComponent(sessionId));
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		return dir;
	};

	pi.registerCommand("jobs", {
		description: "List this session's background work: /jobs; stop one: /jobs stop <number>",
		getArgumentCompletions: (prefix) => ("stop".startsWith(prefix) ? [{ value: "stop", label: "stop" }] : null),
		handler: async (args, ctx) => {
			const jobs = sessionJobs(ctx.sessionManager.getSessionId());
			const [action, which, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			try {
				if (action === undefined) return ctx.ui.notify(jobsText(workItems(jobs), await liveNamed(jobs), Date.now()), "info");
				if (action !== "stop" || which === undefined || rest.length) return ctx.ui.notify("Usage: /jobs (list) | /jobs stop <number>", "warning");
				ctx.ui.notify(await stopItem(workItems(jobs), which), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const jobs = sessionJobs(ctx.sessionManager.getSessionId());
		jobs.api = pi;
		reportWork(jobs);
	});

	// A reload: this instance goes stale, so jobs report through the reloaded one (its
	// session_start). Any other end of the session: nothing is left to report to, so its background
	// calls and the processes bash calls left stop.
	pi.on("session_shutdown", (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const jobs = sessionJobs(id);
		jobs.api = undefined;
		if (event.reason === "reload") return;
		for (const job of jobs.jobs.values()) job.controller.abort(new SessionEnded());
		for (const pid of jobs.leftovers.keys()) killProcess(pid);
		clearInterval(jobs.poll);
		dropSession(id);
		rmSync(join(logRoot, encodeURIComponent(id)), { recursive: true, force: true });
	});

	// An ended job is reported until the session answered its end message (work.ts `settleWoken`).
	pi.on("agent_start", (_event, ctx) => {
		sessionJobs(ctx.sessionManager.getSessionId()).agentRuns++;
	});
	pi.on("message_end", (event, ctx) => {
		const id = endedWorkId(event.message);
		const woken = id === undefined ? undefined : sessionJobs(ctx.sessionManager.getSessionId()).woken.get(id);
		if (woken) woken.seen = true;
	});
	pi.on("agent_settled", (_event, ctx) => settleWoken(sessionJobs(ctx.sessionManager.getSessionId())));

	// A message arriving during a run: every foreground call moves to the background, so the agent
	// reads the message after this tool call instead of after the call.
	pi.on("input", (event, ctx) => {
		if (event.streamingBehavior === undefined || event.source === "extension") return;
		for (const detach of sessionJobs(ctx.sessionManager.getSessionId()).foreground.values()) detach("message");
	});

	pi.wrapToolExecution(async (execution, ctx) => {
		const { toolCallId: callId, toolName, input, signal } = execution;
		if (WAITING_TOOLS.includes(toolName)) return execution.execute(signal, execution.onUpdate);
		const sessionId = ctx.sessionManager.getSessionId();
		const jobs = sessionJobs(sessionId);

		// The call gets its own signal: the turn's abort reaches it only while it is in the foreground.
		const controller = new AbortController();
		const forward = () => controller.abort(signal?.reason);
		if (signal?.aborted) controller.abort(signal.reason);
		else signal?.addEventListener("abort", forward, { once: true });

		const startedAt = Date.now();
		const output = new OutputLog();
		let detach!: (reason: DetachReason) => void;
		const detached = new Promise<DetachReason>((resolve) => (detach = resolve));
		jobs.foreground.set(callId, detach);
		// A background tool's call moves at its first update (which names what it started), at the latest after START_GRACE_MS.
		// When `workflow` is called with `waitMs > 0`, wait up to that window in the foreground so fast
		// deterministic runs finish in the same turn, then fall back to the background job on timeout.
		const isForegroundControl = foregroundCall(toolName, input);
		const waitMs = toolName === "workflow" && !isForegroundControl ? clampWaitMs(input.waitMs) : undefined;
		const atStart = backgroundTools.has(toolName) && !isForegroundControl && !(waitMs !== undefined && waitMs > 0);
		// A tool can move sooner from its input (bash: its `timeout`), never later than the limit.
		const sooner = detachAfterOf(toolName, input);
		const timer = atStart
			? setTimeout(() => detach("start"), START_GRACE_MS)
			: setTimeout(() => detach("time"), waitMs !== undefined && waitMs > 0 ? waitMs : Math.min(detachAfterMs, sooner ?? detachAfterMs));
		// In the foreground, updates reach the tool's display; in the background, the log.
		const update: AgentToolUpdateCallback = (partial) => {
			if (!output.update(partial)) execution.onUpdate(partial);
			if (atStart) detach("start");
		};
		const run: Promise<Outcome> = execution.execute(controller.signal, update).then(
			(result) => ({ result }),
			(error: unknown) => ({ error }),
		);
		const first = await Promise.race([run, detached]);
		clearTimeout(timer);
		jobs.foreground.delete(callId);
		signal?.removeEventListener("abort", forward);
		if (typeof first === "object") {
			if ("error" in first) throw first.error;
			return first.result;
		}

		// In the background from here: the turn's abort no longer stops it.
		const job: Job = {
			callId,
			toolName,
			input,
			startedAt,
			pgid: processGroupOf(toolName, sessionId, callId),
			log: join(logDir(sessionId), `${encodeURIComponent(callId)}.log`),
			controller,
		};
		output.open(job.log);
		jobs.jobs.set(callId, job);
		reportWork(jobs);
		const moved = execution.moveToBackground();
		void run.then((outcome) => {
			// The log ends with the final output, also when a throttled write is still pending.
			if ("result" in outcome) output.update(outcome.result);
			output.write();
			moved.end(callEnd(job, outcome));
			if (!jobs.jobs.delete(callId)) return;
			wake(jobs, [{ id: callId, content: finishedContent(finishedText(job, outcome, Date.now()), outcome), what: `the end of ${callId}` }]);
		});
		return { content: [{ type: "text", text: detachedText(job, first, textOf(output.latest), Date.now()) }], details: output.latest?.details } satisfies AgentToolResult<unknown>;
	});
}
