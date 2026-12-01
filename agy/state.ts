// Shared persistent state for the Antigravity (`agy`) harness target.
//
// Unlike Pi extensions (which live in a single long-running process), `agy` lifecycle hooks run as
// short-lived subprocesses and MCP tools run in a separate stdio server process. Both share a
// single state directory (`PLUGIN_DATA`, or `~/.pi/agent/agy-data`) with atomic file writes so
// own-writes tracking, active goals, thread-wait guards, A/B experiment arms and session metadata
// stay consistent across hooks, MCP tools, the `tool` CLI and the metrics indexer.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Arm } from "../extensions/lib/experiments.ts";
import type { Goal } from "../extensions/goal/goal.ts";
import type { WaitRecord } from "../extensions/goal/wait.ts";

/** Directory holding all persistent agy harness state. */
export function pluginDataDir(): string {
	return process.env.PLUGIN_DATA || process.env.PI_HARNESS_AGY_DATA || join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "agy-data");
}

/**
 * Inside a T3 thread (`agy acp`): T3 starts the session with its thread id and its MCP endpoint, and
 * every process of the session inherits both (hooks, the agent's commands, the MCP servers T3
 * starts for it). A T3 terminal carries the thread id alone.
 */
export const underT3 = (env: NodeJS.ProcessEnv = process.env) => Boolean(env.T3CODE_THREAD_ID && env.T3_ACP_MCP_ENDPOINT);

/**
 * The conversation id every process of the session knows from its environment, if any. Inside T3
 * the thread id: agy also gives hooks and commands `ANTIGRAVITY_CONVERSATION_ID` (its own session
 * id, which changes when T3 rebuilds the session), but not the MCP servers T3 starts, so keying on
 * it split the state (hooks' commit guard and goal hold on one key, `edit_blocks` and `goal` on the
 * other). Elsewhere agy's id, or the thread id inherited from a T3 terminal.
 */
export function sharedConversationId(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (underT3(env)) return env.T3CODE_THREAD_ID;
	return env.ANTIGRAVITY_CONVERSATION_ID || env.T3CODE_THREAD_ID || undefined;
}

/** The key of a conversation's state (own-writes, goal, thread-wait, calls): the same in hooks, the MCP server and the `tool` CLI. */
export function agyConversationId(hookConversationId?: string, env: NodeJS.ProcessEnv = process.env): string {
	return sharedConversationId(env) || hookConversationId || env.PI_HARNESS_CONVERSATION_ID || "default";
}

/** The pi-harness MCP server's name: its key in agy's MCP config and in its MCP handshake. */
export const HARNESS_MCP_SERVER = "pi-harness";

/** The argument that carries the conversation key into the pi-harness MCP tools of `CONVERSATION_TOOLS`. */
export const CONVERSATION_ARG = "conversation_id";

/**
 * pi-harness MCP tools that key what they do on the conversation: `goal` (goal state), `edit_blocks`
 * (own-writes for the commit guard), `note_improvement` (the note's session), `explore` (its
 * session). Outside T3, agy starts the MCP server once without the conversation's id in its
 * environment, so the PreToolUse hook writes the hooks' key into these calls as `CONVERSATION_ARG`.
 */
export const CONVERSATION_TOOLS: ReadonlySet<string> = new Set(["goal", "edit_blocks", "note_improvement", "explore", "workflow"]);

/** Safe filename component derived from an arbitrary conversation id. */
export function safeId(id: string): string {
	const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "_");
	return cleaned || "default";
}

/** Read a JSON file if it exists and parses cleanly; otherwise return `fallback`. */
export function readJsonFile<T>(file: string, fallback: T): T {
	if (!existsSync(file)) return fallback;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/** Atomically write JSON via a same-directory temp file + rename. */
export function writeJsonAtomic(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${process.hrtime.bigint()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`);
	renameSync(tmp, file);
}

/** Append one JSONL record to `file`. */
export function appendJsonl(file: string, record: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(record)}\n`);
}

// --- Own-writes file records (extensions/bash/commit.ts) ---

export interface SerializedFileRecord {
	last: string | null;
	foreign?: string;
	changes: number;
}

export interface SerializedPending {
	path: string;
	before: string | null;
	clean: boolean;
	changes: number | undefined;
}

export interface SerializedSessionFiles {
	files: [string, SerializedFileRecord][];
	pending: [string, SerializedPending][];
}

export interface SessionFilesLike {
	files: Map<string, SerializedFileRecord>;
	pending: Map<string, SerializedPending>;
}

export const ownWritesPath = (conversationId: string, dataDir = pluginDataDir()) =>
	join(dataDir, "own-writes", `${safeId(conversationId)}.json`);

export function loadOwnWrites(conversationId: string, dataDir = pluginDataDir()): SessionFilesLike {
	const raw = readJsonFile<SerializedSessionFiles>(ownWritesPath(conversationId, dataDir), { files: [], pending: [] });
	return {
		files: new Map(Array.isArray(raw.files) ? raw.files : []),
		pending: new Map(Array.isArray(raw.pending) ? raw.pending : []),
	};
}

export function saveOwnWrites(conversationId: string, state: SessionFilesLike, dataDir = pluginDataDir()): void {
	const serialized: SerializedSessionFiles = {
		files: [...state.files.entries()],
		pending: [...state.pending.entries()],
	};
	writeJsonAtomic(ownWritesPath(conversationId, dataDir), serialized);
}

// --- Goal state (extensions/goal/goal.ts) ---

export interface AgyGoalState {
	goal: Goal | null;
	/** Transcript token count (input + output) when this goal was set, for incremental spend tracking. */
	baselineTokens: number;
	/** Forced continues in a row without a non-goal tool call. */
	idle: number;
	/** Whether the loop guard already stopped forcing for this stretch. */
	notified: boolean;
	/** The jobs a `wait` accepted this turn names; the next turn (PreInvocation) clears it. */
	waiting?: string[];
	/**
	 * The hook that held this turn's end (PreInvocation clears it). Under T3 both PostInvocation
	 * (queues the continuation to the thread) and Stop (continues the run) see a turn's end; only
	 * the first holds it, so one end brings one continuation.
	 */
	heldBy?: "Stop" | "PostInvocation";
	/** Tool calls other than `goal` started so far (PreToolUse): a wait compares it to tell whether anything was done since the last one. */
	work: number;
	/** The jobs waited on, by key: since when it waits on each without other work. */
	waits: Record<string, WaitRecord>;
	/** Hash of the last goal prompt section injected by PreInvocation. */
	injectedHash?: string;
	/** Last `lastUserInput` seen, to detect when the user replied to a blocked goal. */
	lastUserInput?: string;
	/** Delegated tasks seen: from delegate_task results (the agy CLI) and from waits T3 confirmed; active until their completion message. */
	delegatedTasks: { taskId: string; threadId?: string; title?: string; active: boolean; startedAt: number }[];
}

export const freshGoalState = (): AgyGoalState => ({
	goal: null,
	baselineTokens: 0,
	idle: 0,
	notified: false,
	work: 0,
	waits: {},
	delegatedTasks: [],
});

export const goalStatePath = (conversationId: string, dataDir = pluginDataDir()) =>
	join(dataDir, "goals", `${safeId(conversationId)}.json`);

export function loadGoalState(conversationId: string, dataDir = pluginDataDir()): AgyGoalState {
	const raw = readJsonFile<Partial<AgyGoalState>>(goalStatePath(conversationId, dataDir), {});
	return {
		...freshGoalState(),
		...raw,
		waits: raw.waits && typeof raw.waits === "object" ? raw.waits : {},
		delegatedTasks: Array.isArray(raw.delegatedTasks) ? raw.delegatedTasks : [],
	};
}

export function saveGoalState(conversationId: string, state: AgyGoalState, dataDir = pluginDataDir()): void {
	writeJsonAtomic(goalStatePath(conversationId, dataDir), state);
}

// --- Thread-wait guard state (extensions/thread-wait/wait.ts) ---

export interface TrackedChild {
	taskId: string;
	threadId: string;
	title?: string;
}

export interface TimedOutThreadWait {
	threadId: string;
	environmentId?: string;
	runId?: string;
	until: boolean;
	at: number;
	note?: string;
}

export interface ThreadWaitState {
	children: TrackedChild[];
	timedOut: TimedOutThreadWait[];
}

export const threadWaitPath = (conversationId: string, dataDir = pluginDataDir()) =>
	join(dataDir, "thread-waits", `${safeId(conversationId)}.json`);

export function loadThreadWaitState(conversationId: string, dataDir = pluginDataDir()): ThreadWaitState {
	const raw = readJsonFile<Partial<ThreadWaitState>>(threadWaitPath(conversationId, dataDir), {});
	return {
		children: Array.isArray(raw.children) ? raw.children : [],
		timedOut: Array.isArray(raw.timedOut) ? raw.timedOut : [],
	};
}

export function saveThreadWaitState(conversationId: string, state: ThreadWaitState, dataDir = pluginDataDir()): void {
	writeJsonAtomic(threadWaitPath(conversationId, dataDir), state);
}

// --- Rules-seen state (live mid-session rule propagation) ---

export interface RulesSeenState {
	hash: string;
	/** Per-section hashes so PreInvocation can inject only changed/added sections. */
	sections: Record<string, string>;
}

export const rulesSeenPath = (conversationId: string, dataDir = pluginDataDir()) =>
	join(dataDir, "rules-seen", `${safeId(conversationId)}.json`);

export function loadRulesSeen(conversationId: string, dataDir = pluginDataDir()): RulesSeenState | undefined {
	const path = rulesSeenPath(conversationId, dataDir);
	if (!existsSync(path)) return undefined;
	return readJsonFile<RulesSeenState | undefined>(path, undefined);
}

export function saveRulesSeen(conversationId: string, state: RulesSeenState, dataDir = pluginDataDir()): void {
	writeJsonAtomic(rulesSeenPath(conversationId, dataDir), state);
}

// --- Session metadata & experiment arm log (for extensions/metrics/agy.ts) ---

export interface AgySessionRecord {
	conversationId: string;
	cwd: string;
	workspacePaths: string[];
	modelName?: string;
	transcriptPath?: string;
	harnessCommit?: string;
	rulesHash?: string;
	arms: { experiment: string; arm: Arm; forced: boolean; assignedAt: number }[];
	startedAt: number;
}

export const sessionsLogPath = (dataDir = pluginDataDir()) => join(dataDir, "sessions.jsonl");

export function recordAgySession(record: AgySessionRecord, dataDir = pluginDataDir()): void {
	appendJsonl(sessionsLogPath(dataDir), record);
}

/** Read all recorded agy session metadata entries keyed by `conversationId` (latest entry merges arms). */
export function readAgySessionRecords(dataDir = pluginDataDir()): Map<string, AgySessionRecord> {
	const map = new Map<string, AgySessionRecord>();
	const file = sessionsLogPath(dataDir);
	if (!existsSync(file)) return map;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as AgySessionRecord;
			if (!entry.conversationId) continue;
			const prev = map.get(entry.conversationId);
			if (!prev) {
				map.set(entry.conversationId, entry);
			} else {
				const armByName = new Map(prev.arms.map((a) => [a.experiment, a]));
				for (const a of entry.arms ?? []) armByName.set(a.experiment, a);
				map.set(entry.conversationId, {
					...prev,
					...entry,
					cwd: entry.cwd || prev.cwd,
					arms: [...armByName.values()],
				});
			}
		} catch {
			// Ignore truncated trailing line.
		}
	}
	return map;
}
