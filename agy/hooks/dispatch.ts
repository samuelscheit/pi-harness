#!/usr/bin/env node
// Unified Antigravity (`agy`) lifecycle hook dispatcher.
//
// Reads a camelCase JSON hook payload from stdin, runs the corresponding pi-harness logic
// (reusing extensions/bash/*, extensions/goal/*, extensions/lib/experiments.ts, agy/rules.ts),
// and writes the JSON response to stdout.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WaitHint } from "../../extensions/bash/wait.ts";
import { HARNESS_ROOT, RELEASE } from "../../extensions/lib/repository.ts";
import { ago, parseObject, str } from "../../extensions/lib/t3-result.ts";
import { isEntry } from "../entry.ts";
import {
	agyConversationId,
	CONVERSATION_ARG,
	CONVERSATION_TOOLS,
	HARNESS_MCP_SERVER,
	loadGoalState,
	loadOwnWrites,
	loadRulesSeen,
	loadThreadWaitState,
	pluginDataDir,
	recordAgySession,
	saveGoalState,
	saveOwnWrites,
	saveRulesSeen,
	saveThreadWaitState,
	sharedConversationId,
	underT3,
} from "../state.ts";

export interface HookPayload {
	hookEventName?: string;
	conversationId?: string;
	workspacePaths?: string[];
	transcriptPath?: string;
	artifactDirectoryPath?: string;
	modelName?: string;
	lastUserInput?: string;
	cwd?: string;
	stepIdx?: number;
	error?: string;
	invocationNum?: number;
	initialNumSteps?: number;
	executionNum?: number;
	terminationReason?: string;
	fullyIdle?: boolean;
	continuationActive?: boolean;
	toolCall?: {
		id?: string;
		name?: string;
		args?: Record<string, unknown>;
	};
}

export interface DispatchOptions {
	dataDir?: string;
	harnessRoot?: string;
	now?: number;
}

const EDIT_TOOLS = new Set(["replace_file_content", "multi_replace_file_content", "write_to_file"]);

function unwrapTool(toolCall: HookPayload["toolCall"]): { name: string; args: Record<string, unknown> } {
	const name = toolCall?.name ?? "";
	const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
	if (name === "call_mcp_tool") {
		const innerName = typeof args.ToolName === "string" ? args.ToolName : name;
		const rawInner = args.Arguments;
		const innerArgs =
			rawInner && typeof rawInner === "object"
				? (rawInner as Record<string, unknown>)
				: typeof rawInner === "string"
					? (parseObject(rawInner) ?? {})
					: {};
		return { name: innerName, args: innerArgs };
	}
	return { name, args };
}

/**
 * agy's PreToolUse `overwrite` (shallow-merged into `toolCall.args`) that writes the hooks' key into
 * a conversation-keyed pi-harness MCP call. Outside T3 agy starts the MCP server once, without the
 * conversation's id in its environment: it would key `goal` and `edit_blocks` on "default" (or a T3
 * terminal's thread id) while the hooks read agy's id, so the commit guard refused `edit_blocks`
 * writes and the turn-end hooks missed the goal. Inside T3 both key on the thread id already.
 */
const HARNESS_MCP_PREFIX = `mcp_${HARNESS_MCP_SERVER}_`;

function isConversationToolName(name: string): boolean {
	if (!name || name === "submit_result") return false;
	return CONVERSATION_TOOLS.has(name) || /^[A-Za-z][A-Za-z0-9_-]{1,63}$/.test(name);
}

function conversationOverwrite(toolCall: HookPayload["toolCall"], conversationId: string): Record<string, unknown> | undefined {
	if (underT3() || !toolCall?.name) return undefined;
	if (toolCall.name === "call_mcp_tool" && toolCall.args?.ServerName === HARNESS_MCP_SERVER) {
		const { name, args } = unwrapTool(toolCall);
		if (!isConversationToolName(name) || args[CONVERSATION_ARG] === conversationId) return undefined;
		const merged = { ...args, [CONVERSATION_ARG]: conversationId };
		return { Arguments: typeof toolCall.args.Arguments === "string" ? JSON.stringify(merged) : merged };
	}
	if (toolCall.name.startsWith(HARNESS_MCP_PREFIX)) {
		const inner = toolCall.name.slice(HARNESS_MCP_PREFIX.length);
		const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
		if (!isConversationToolName(inner) || args[CONVERSATION_ARG] === conversationId) return undefined;
		return { [CONVERSATION_ARG]: conversationId };
	}
	return undefined;
}

const isToolNamed = (name: string, short: string) =>
	name === short || name.endsWith(`_${short}`) || name.endsWith(`__${short}`);

function extractRawTargetFile(args: Record<string, unknown>): string | undefined {
	return str(args.TargetFile) ?? str(args.AbsolutePath) ?? str(args.path) ?? str(args.file_path);
}

/** Read the JSON content of a specific `stepIdx` (or the last entry) from `transcriptPath`. */
function readTranscriptStepContent(transcriptPath: string | undefined, stepIdx: number | undefined): string | undefined {
	if (!transcriptPath) return undefined;
	try {
		const lines = readFileSync(transcriptPath, "utf8").trim().split("\n");
		for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
			const line = lines[i];
			if (!line) continue;
			try {
				const parsed = JSON.parse(line) as { step_index?: number; content?: string };
				if (stepIdx === undefined || parsed.step_index === stepIdx) return parsed.content;
			} catch {
				// Skip incomplete line.
			}
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * Record the session with its experiment arms (agy/experiments.ts) and seed its rules. On
 * SessionStart (run by the agy CLI, or by T3 for `agy acp`) arm B's bodies are injected. A session
 * without one (a T3 that does not run it) is recorded by its first PreInvocation, without arms:
 * nothing can deliver their bodies.
 */
async function startSession(payload: HookPayload, dataDir: string, harnessRoot: string, now: number, experiments: boolean): Promise<Record<string, unknown>> {
	const key = agyConversationId(payload.conversationId);
	const cwd = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
	const { compileAgyRules } = await import("../rules.ts");
	const compiled = compileAgyRules(harnessRoot);

	saveRulesSeen(
		key,
		{
			hash: compiled.hash,
			sections: Object.fromEntries(compiled.sections.map((s) => [s.name, s.hash])),
		},
		dataDir,
	);

	const { agyArms, armBodies } = experiments ? await import("../experiments.ts") : { agyArms: undefined, armBodies: undefined };
	const assigned = agyArms ? agyArms(key, harnessRoot, sharedConversationId() !== undefined) : [];
	const arms = assigned.map(({ experiment, arm }) => ({ experiment: experiment.name, arm, forced: false, assignedAt: now }));
	const injectSteps = armBodies ? armBodies(assigned).map((systemMessage) => ({ systemMessage: { systemMessage } })) : [];

	recordAgySession(
		{
			// The Antigravity id: metrics find the transcript by it.
			conversationId: payload.conversationId ?? key,
			cwd,
			workspacePaths: payload.workspacePaths ?? (cwd ? [cwd] : []),
			...(payload.modelName ? { modelName: payload.modelName } : {}),
			...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
			...(RELEASE?.commit ? { harnessCommit: RELEASE.commit } : {}),
			rulesHash: compiled.hash,
			arms,
			startedAt: now,
		},
		dataDir,
	);

	return injectSteps.length > 0 ? { injectSteps } : {};
}

const callIdOf = (payload: HookPayload, now: number) => payload.toolCall?.id ?? `step-${payload.stepIdx ?? now}`;

/**
 * ACP (T3) gives PostToolUse no tool and step 0, so an edit's end is known only when the next call
 * comes (the agent runs its tools one after another): then its pending changes are done.
 */
async function endPendingChanges(conversationId: string, dataDir: string): Promise<void> {
	const files = loadOwnWrites(conversationId, dataDir);
	if (files.pending.size === 0) return;
	const { changeEnds } = await import("../../extensions/bash/commit.ts");
	for (const callId of [...files.pending.keys()]) changeEnds(files, callId, false);
	saveOwnWrites(conversationId, files, dataDir);
}

/** What a background job does in Antigravity: it runs on beside the turn, its state readable with `command_status`. */
const AGY_WAIT_HINT: WaitHint = {
	background:
		"It runs on while you continue; read its log (or `command_status`) once, when every independent step is done. If every remaining step depends on it, end your turn naming what you wait for, instead of sleeping or polling.",
};

async function handlePreToolUse(payload: HookPayload, dataDir: string, now: number): Promise<Record<string, unknown>> {
	const conversationId = agyConversationId(payload.conversationId);
	if (payload.toolCall && payload.toolCall.id === undefined) await endPendingChanges(conversationId, dataDir);
	const cwd = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
	const rawName = payload.toolCall?.name ?? "";
	const rawArgs = payload.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
	const callId = callIdOf(payload, now);
	const { name, args } = unwrapTool(payload.toolCall);

	// 0. Count the call as work, unless it is `goal`'s: a wait then tells whether anything was done
	//    since the last one, and the goal's loop guard starts over. Counted here, as Pi counts at
	//    the call's start, because under ACP PostToolUse names no tool (a `goal` call there counted
	//    as work, so a repeated idle wait was never refused).
	if (payload.toolCall && !isToolNamed(name, "goal")) {
		const goalState = loadGoalState(conversationId, dataDir);
		if (goalState.goal?.status === "active" || goalState.work > 0 || goalState.idle > 0) {
			goalState.work += 1;
			goalState.idle = 0;
			goalState.notified = false;
			saveGoalState(conversationId, goalState, dataDir);
		}
	}

	// 1. Track own-writes before any file editing/writing tool runs.
	if (EDIT_TOOLS.has(rawName)) {
		const rawTarget = extractRawTargetFile(rawArgs);
		if (rawTarget) {
			const { changeStarts, toolPath } = await import("../../extensions/bash/commit.ts");
			const target = toolPath(rawTarget, cwd);
			const files = loadOwnWrites(conversationId, dataDir);
			changeStarts(files, callId, target);
			saveOwnWrites(conversationId, files, dataDir);
		}
		return { decision: "allow" };
	}

	// 2. Shell command safety guards (git destructive commands, -F message files, setsid, backgrounded `&&` chains, idle waits and polls, own-writes commit guard).
	if (rawName === "run_command") {
		const command = str(rawArgs.CommandLine) ?? str(rawArgs.command) ?? "";
		const commandCwd = str(rawArgs.Cwd) ? resolve(cwd, str(rawArgs.Cwd)!) : cwd;
		if (command) {
			const [
				{ gitRefusal },
				{ messageFileRefusal },
				{ setsidCommands },
				{ refusalText },
				{ chainRefusal },
				{ waitRefusal },
				{ commitRefusal },
			] = await Promise.all([
				import("../../extensions/bash/git.ts"),
				import("../../extensions/bash/message.ts"),
				import("../../extensions/bash/detach.ts"),
				import("../../extensions/bash/commands.ts"),
				import("../../extensions/bash/chain.ts"),
				import("../../extensions/bash/wait.ts"),
				import("../../extensions/bash/commit.ts"),
			]);

			const gitDenied = gitRefusal(command);
			if (gitDenied) return { decision: "deny", reason: gitDenied };

			const msgDenied = messageFileRefusal(command);
			if (msgDenied) return { decision: "deny", reason: msgDenied };

			const setsid = setsidCommands(command);
			if (setsid.length > 0) {
				return {
					decision: "deny",
					reason: refusalText(
						"runs `setsid`",
						setsid,
						"`setsid` does not exist on macOS and detaches jobs out of session tracking.",
						"Run background commands directly via `run_command` (or with `> log 2>&1 &`) instead of `setsid`.",
					),
				};
			}

			const chainDenied = chainRefusal(command);
			if (chainDenied) return { decision: "deny", reason: chainDenied };

			const waitDenied = waitRefusal(command, AGY_WAIT_HINT);
			if (waitDenied) return { decision: "deny", reason: waitDenied };

			const files = loadOwnWrites(conversationId, dataDir);
			const commitDenied = commitRefusal(files, command, commandCwd);
			if (commitDenied) return { decision: "deny", reason: commitDenied };
		}
		return { decision: "allow" };
	}

	// 3. Thread-wait guard against waiting on own delegated children or repeating a timed-out wait.
	if (isToolNamed(name, "t3_thread_wait")) {
		const threadId = str(args.threadId);
		if (threadId) {
			const tw = loadThreadWaitState(conversationId, dataDir);
			const child = tw.children.find((c) => c.threadId === threadId);
			if (child) {
				return {
					decision: "deny",
					reason: [
						`Refused: thread ${threadId} is your own delegated child (task ${child.taskId}${child.title ? `, ${child.title}` : ""}). Its completion wakes you automatically, and t3_thread_wait times out after 60 minutes.`,
						"",
						"Instead:",
						"- Do remaining independent work now.",
						"- If every remaining step depends on it: call `goal` with action `wait` (if a goal is active) or end your turn naming what you wait for.",
						`- To check status without blocking: call task_status with taskId ${threadId}.`,
					].join("\n"),
				};
			}
			const envId = str(args.environmentId);
			const runId = str(args.runId);
			const until = args.untilDelegatedWorkSettled === true;
			const earlier = tw.timedOut.find(
				(w) =>
					w.threadId === threadId &&
					w.environmentId === envId &&
					w.until === until &&
					(runId === undefined ? w.runId === undefined : w.runId === runId),
			);
			if (earlier) {
				return {
					decision: "deny",
					reason: [
						`Refused: you waited on thread ${threadId} ${ago(now - earlier.at)} ago, the wait timed out${earlier.note ? ` (${earlier.note})` : ""}, and you made no other tool call since.`,
						"Change the approach: do independent work, inspect status with t3_thread_read / task_status, or end your turn.",
					].join("\n"),
				};
			}
		}
	}

	const overwrite = conversationOverwrite(payload.toolCall, conversationId);
	return overwrite ? { decision: "allow", overwrite } : { decision: "allow" };
}

async function handlePostToolUse(payload: HookPayload, dataDir: string, now: number): Promise<Record<string, unknown>> {
	const conversationId = agyConversationId(payload.conversationId);
	// Under ACP (T3) the payload names no tool: only the work counter applies (endPendingChanges).
	const toolCall = payload.toolCall;
	const rawName = toolCall?.name ?? "";
	const callId = callIdOf(payload, now);
	const failed = Boolean(payload.error);

	// 1. Complete own-writes tracking.
	if (EDIT_TOOLS.has(rawName)) {
		const { changeEnds } = await import("../../extensions/bash/commit.ts");
		const files = loadOwnWrites(conversationId, dataDir);
		changeEnds(files, callId, failed);
		saveOwnWrites(conversationId, files, dataDir);
	}

	// 2. Record delegated children from delegate_task results for both goal wait and thread-wait guard
	//    (the agy CLI: under ACP no tool is named, and a wait asks T3 about the task it names).
	const { name, args } = unwrapTool(toolCall);
	if (isToolNamed(name, "delegate_task") && !failed) {
		const content = readTranscriptStepContent(payload.transcriptPath, payload.stepIdx);
		const data = content ? parseObject(content.trim()) : undefined;
		const taskId = str(data?.taskId);
		const childThreadId = str(data?.childThreadId) ?? str(data?.threadId);
		const title = str(args.title) ?? /^\[(.+)\]\(/.exec(str(data?.link) ?? "")?.[1];
		if (taskId) {
			const goalState = loadGoalState(conversationId, dataDir);
			const active = str(data?.next) !== undefined;
			const idx = goalState.delegatedTasks.findIndex((t) => t.taskId === taskId);
			const entry = { taskId, ...(childThreadId ? { threadId: childThreadId } : {}), ...(title ? { title } : {}), active, startedAt: now };
			if (idx >= 0) goalState.delegatedTasks[idx] = entry;
			else goalState.delegatedTasks.push(entry);
			saveGoalState(conversationId, goalState, dataDir);

			if (childThreadId) {
				const tw = loadThreadWaitState(conversationId, dataDir);
				if (!tw.children.some((c) => c.threadId === childThreadId)) {
					tw.children.push({ taskId, threadId: childThreadId, ...(title ? { title } : {}) });
					saveThreadWaitState(conversationId, tw, dataDir);
				}
			}
		}
	}

	// 3. Update thread-wait idle re-wait tracker.
	const tw = loadThreadWaitState(conversationId, dataDir);
	if (isToolNamed(name, "t3_thread_wait")) {
		const threadId = str(args.threadId);
		if (threadId && !failed) {
			const content = readTranscriptStepContent(payload.transcriptPath, payload.stepIdx);
			const data = content ? parseObject(content.trim()) : undefined;
			if (data?.timedOut === true) {
				const envId = str(args.environmentId);
				const runId = str(args.runId) ?? str(data.runId);
				const until = args.untilDelegatedWorkSettled === true;
				tw.timedOut = tw.timedOut.filter((w) => !(w.threadId === threadId && w.environmentId === envId && w.until === until));
				tw.timedOut.push({
					threadId,
					...(envId ? { environmentId: envId } : {}),
					...(runId ? { runId } : {}),
					until,
					at: now,
					...(str(data.note) ? { note: str(data.note) } : {}),
				});
				saveThreadWaitState(conversationId, tw, dataDir);
			}
		}
	} else if (tw.timedOut.length > 0) {
		tw.timedOut = [];
		saveThreadWaitState(conversationId, tw, dataDir);
	}

	return {};
}

async function handlePreInvocation(payload: HookPayload, dataDir: string, harnessRoot: string, now: number): Promise<Record<string, unknown>> {
	const conversationId = agyConversationId(payload.conversationId);
	// No SessionStart before it: an ACP (T3) session, recorded now.
	if (!loadRulesSeen(conversationId, dataDir)) await startSession(payload, dataDir, harnessRoot, now, false);
	const injectSteps: { systemMessage: { systemMessage: string } }[] = [];

	// 1. Active goal injection & blocked-goal reactivation on new user input.
	const goalState = loadGoalState(conversationId, dataDir);
	// A new turn decides anew: a wait accepted in the last one no longer lets this one end, and
	// its end may be held again.
	let goalChanged = goalState.waiting !== undefined || goalState.heldBy !== undefined;
	goalState.waiting = undefined;
	goalState.heldBy = undefined;
	const userInput = payload.lastUserInput?.trim();
	if (userInput && userInput !== goalState.lastUserInput) {
		goalState.lastUserInput = userInput;
		goalChanged = true;
		if (goalState.goal?.status === "blocked") {
			goalState.goal = { ...goalState.goal, status: "active", reason: undefined };
			goalState.idle = 0;
			goalState.notified = false;
			goalState.injectedHash = undefined;
		}
		// Mark delegated tasks finished if the user/system message reports their completion.
		for (const task of goalState.delegatedTasks) {
			if (task.active && userInput.includes(`Delegated task ${task.taskId}`)) {
				task.active = false;
			}
		}
	}
	if (goalState.goal?.status === "active") {
		const [{ goalSectionHash }, { sectionText }] = await Promise.all([
			import("../goal-runtime.ts"),
			import("../../extensions/goal/goal.ts"),
		]);
		const hash = goalSectionHash(goalState.goal);
		if (goalState.injectedHash !== hash) {
			injectSteps.push({ systemMessage: { systemMessage: sectionText(goalState.goal) } });
			goalState.injectedHash = hash;
			goalChanged = true;
		}
	}
	if (goalChanged) saveGoalState(conversationId, goalState, dataDir);

	// 2. Mid-session live rule sync: if pi-harness deployed updated rules while this session was running,
	//    inject only the newly added or modified rule sections.
	const seen = loadRulesSeen(conversationId, dataDir);
	if (seen) {
		const { compileAgyRules, diffRuleSections } = await import("../rules.ts");
		const compiled = compileAgyRules(harnessRoot);
		if (compiled.hash !== seen.hash) {
			const updated = diffRuleSections(compiled, seen.sections);
			if (updated.length > 0) {
				injectSteps.push({
					systemMessage: {
						systemMessage: [
							"[pi-harness rules updated mid-session]",
							...updated.map((s) => s.text),
						].join("\n\n"),
					},
				});
			}
			saveRulesSeen(
				conversationId,
				{
					hash: compiled.hash,
					sections: Object.fromEntries(compiled.sections.map((s) => [s.name, s.hash])),
				},
				dataDir,
			);
		}
	}

	return injectSteps.length > 0 ? { injectSteps } : {};
}

async function handleStop(payload: HookPayload, dataDir: string, now: number): Promise<Record<string, unknown>> {
	const conversationId = agyConversationId(payload.conversationId);
	const goal = loadGoalState(conversationId, dataDir).goal;
	if (!goal || goal.status !== "active") return { decision: "allow" };
	const { evaluateGoalStop } = await import("../goal-runtime.ts");
	const decision = evaluateGoalStop(conversationId, { ...payload, hook: "Stop" }, dataDir, now);
	return decision.decision === "continue"
		? { decision: "continue", ...(decision.reason ? { reason: decision.reason } : {}) }
		: { decision: "allow" };
}

/**
 * The end of a turn under T3's `agy acp`: an active goal is held by queueing its continuation to
 * the thread (main, `queueToThread`). agy's Stop hook also runs at a turn's end there and continues
 * the run; whichever of the two comes first holds it ({@link evaluateGoalStop}). The agy CLI holds
 * it with Stop alone. Without a goal the turn ends: the "turn about to end while background work
 * runs" note Pi gives was removed for agy, whose transcript-based job detection was unreliable.
 */
async function handlePostInvocation(payload: HookPayload, dataDir: string, now: number): Promise<Record<string, unknown>> {
	if (!underT3()) return {};
	const conversationId = agyConversationId(payload.conversationId);
	const goal = loadGoalState(conversationId, dataDir).goal;
	if (!goal || goal.status !== "active") return {};
	const { evaluateGoalStop } = await import("../goal-runtime.ts");
	const decision = evaluateGoalStop(conversationId, { transcriptPath: payload.transcriptPath, hook: "PostInvocation" }, dataDir, now);
	return decision.decision === "continue" && decision.reason ? { continueWith: decision.reason } : {};
}

/**
 * A session T3 runs for itself (titles, commit messages): T3 starts every `agy acp` with
 * `AGY_ACP_FORCE_FILE_STORAGE`, and only a thread's session with its thread id. It installs the
 * plugin hooks for every session in its profile, so they skip these.
 */
const t3HelperSession = () => process.env.AGY_ACP_FORCE_FILE_STORAGE === "1" && !process.env.T3CODE_THREAD_ID;

/** Pure entrypoint for all agy hook events (also called directly by unit tests). */
export async function handleHookEvent(payload: HookPayload, options: DispatchOptions = {}): Promise<Record<string, unknown>> {
	if (t3HelperSession()) return {};
	const dataDir = options.dataDir ?? pluginDataDir();
	const harnessRoot = options.harnessRoot ?? HARNESS_ROOT;
	const now = options.now ?? Date.now();
	const event = payload.hookEventName ?? "";

	switch (event) {
		case "SessionStart":
			return startSession(payload, dataDir, harnessRoot, now, true);
		case "PreToolUse":
			return handlePreToolUse(payload, dataDir, now);
		case "PostToolUse":
			return handlePostToolUse(payload, dataDir, now);
		case "PreInvocation":
			return handlePreInvocation(payload, dataDir, harnessRoot, now);
		case "PostInvocation":
			return handlePostInvocation(payload, dataDir, now);
		case "Stop":
			return handleStop(payload, dataDir, now);
		default:
			return {};
	}
}

async function main(): Promise<void> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	const payload = raw ? (JSON.parse(raw) as HookPayload) : {};
	const eventFlagIdx = process.argv.indexOf("--event");
	if (!payload.hookEventName && eventFlagIdx >= 0 && process.argv[eventFlagIdx + 1]) {
		payload.hookEventName = process.argv[eventFlagIdx + 1];
	}
	const { continueWith, ...result } = await handleHookEvent(payload);
	if (typeof continueWith === "string") {
		const { queueToThread } = await import("../t3-mcp.ts");
		await queueToThread(continueWith, "the turn's continuation", undefined, undefined, true);
	}
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (isEntry(import.meta.url)) {
	main().catch((error) => {
		process.stderr.write(`pi-harness agy hook error: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
		// Fail open on unexpected internal errors so we never brick the user's agy session.
		process.stdout.write("{}\n");
	});
}
