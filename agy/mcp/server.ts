#!/usr/bin/env node
// `pi-harness` MCP server for Antigravity (`agy`).
//
// Exposes the harness's core tools over stdio JSON-RPC 2.0 by importing the same TypeScript
// modules Pi runs:
// - `note_improvement` (extensions/improvements/index.ts)
// - `goal`             (agy/goal-runtime.ts -> extensions/goal/goal.ts)
// - `edit_blocks`      (agy/edit-runtime.ts -> extensions/bash/edit-blocks.ts)
// - `workflow`         (extensions/workflow/run.ts, stop.ts, steer.ts, render.ts)
// - `explore`          (extensions/explore `askExplorer`, as in Pi: inside T3 a t3 child thread, else the in-process Haiku explorer)
// - `submit_result`    in a t3 thread a harness delegation runs in (extensions/workflow/delegation.ts):
//                      the child's result, checked against the delegation's schema, for its parent
// - saved workflows    (workflows/*.ts + <repo>/.pi/workflows/*.ts, e.g. fix_loop)
//
// A call that outlasts 2 minutes moves to the background (./detach.ts), except WAITING_TOOLS (e.g. `explore`).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { stringify } from "yaml";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { captureWorktreeBaseline, recordWorktreeChanges } from "../../extensions/bash/commit.ts";
import { EDIT_BLOCKS_HELP } from "../../extensions/bash/edit-blocks.ts";
import { RESULT_HEADING } from "../../extensions/workflow/child.ts";
import { delegationsDir, readState, SUBMIT_TOOL, specOfThread, writeState } from "../../extensions/workflow/delegation.ts";
import { askExplorer, DEFAULT_BUDGET, EXPLORE_DESCRIPTION, EXPLORE_PARAMETERS, EXPLORE_TOOL, exploreQuestion, exploreText } from "../../extensions/explore/index.ts";
import { selectRanges } from "../../extensions/explore/ranges.ts";
import { MAX_OBJECTIVE } from "../../extensions/goal/goal.ts";
import { appendNote, backlogPath, formatNote } from "../../extensions/improvements/index.ts";
import { HARNESS_ROOT, SOURCE_ROOT } from "../../extensions/lib/repository.ts";
import { runState, sweepRuns } from "../../extensions/workflow/journal.ts";
import { HARNESS_WORKFLOWS, loadWorkflows, projectWorkflowsDir, savedRun } from "../../extensions/workflow/library.ts";
import { phaseStatus } from "../../extensions/workflow/render.ts";
import { clampWaitMs, INLINE_FILE, MAX_WAIT_MS, type ResumeRequest, type RunEnv, resumeWorkflow, runWorkflow, type ToolOutcome, workflowOwnPaths } from "../../extensions/workflow/run.ts";
import { steerRun } from "../../extensions/workflow/steer.ts";
import { lockHeld, stopRun } from "../../extensions/workflow/stop.ts";
import { T3, T3_PREFIX, t3CallVia } from "../../extensions/workflow/t3.ts";
import { applyEditBlocks } from "../edit-runtime.ts";
import { type GoalActionInput, runGoalAction } from "../goal-runtime.ts";
import { queueToThread, T3Mcp } from "../t3-mcp.ts";

/**
 * The harness's t3 caller (extensions/workflow/t3.ts `T3`) over `T3Mcp`, as Pi builds it from its
 * session's `mcp__t3-code__*` tools: so agy's MCP server runs `explore` as the same t3 child thread.
 */
function mcpT3(client: Pick<T3Mcp, "callTool">): T3 {
	return new T3(
		t3CallVia(async (name, args) => {
			const value = await client.callTool(name.slice(T3_PREFIX.length), args);
			const text = (value.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			return { isError: value.isError === true, text, value };
		}),
	);
}
import { detachLongCalls } from "./detach.ts";
import { isEntry } from "../entry.ts";
import { agyArms, withheldTools } from "../experiments.ts";
import { agyConversationId, CONVERSATION_ARG, CONVERSATION_TOOLS, HARNESS_MCP_SERVER, loadOwnWrites, pluginDataDir, readAgySessionRecords, saveOwnWrites, sharedConversationId, underT3 } from "../state.ts";
import { type McpCallResult, type McpServerConfig, type McpToolDefinition, serveStdio } from "./protocol.ts";

const WORKFLOW_API = readFileSync(new URL("../../extensions/workflow/api.d.ts", import.meta.url), "utf8").split("// ---\n")[1]?.trim() ?? "";

export interface HarnessMcpOptions {
	cwd?: string;
	agentDir?: string;
	dataDir?: string;
	harnessRoot?: string;
	conversationId?: string;
	modelRuntime?: () => Promise<ModelRuntime>;
	/** The explorer's model (tests). */
	exploreModel?: string;
	/** The t3 thread this server's agent runs in; default `T3CODE_THREAD_ID`. */
	threadId?: string;
	/** How long submit_result waits for the parent to mark its delegation with the thread (tests). */
	submitWaitMs?: number;
	/** How long a call stays in the foreground before it moves to the background (tests). */
	detachAfterMs?: number;
	/** How long a foreground `explore` call waits before returning a `wait` handle to stay under Antigravity's 180 s MCP limit (tests). */
	exploreWaitSliceMs?: number;
	/** Hands a background call's result to the agent; default: queued to its T3 thread, inside T3. */
	deliver?: (message: string) => Promise<void>;
	/** T3's MCP endpoint, where `explore` starts its explorer as a t3 child thread; default inside T3 (`T3Mcp.fromEnv`); null or outside T3: in-process. */
	t3Mcp?: Pick<T3Mcp, "callTool"> | null;
}

const SUBMIT_WAIT_MS = 30_000;
/** Foreground wait slice for `explore` over MCP: 15 s under Antigravity's hardcoded 180 s MCP deadline. */
export const EXPLORE_WAIT_SLICE_MS = 165_000;
/** How long a finished `explore` result is kept if the caller never returns with `wait`. */
const EXPLORE_RESULT_TTL_MS = 10 * 60_000;

/** t3 names the threads of delegated tasks so: only there can a harness delegation run. */
const DELEGATED_THREAD = "thread:delegated-task:";

/** A tool's JSON schema with the optional `cwd` every pi-harness MCP tool takes. */
const withCwd = (schema: Record<string, unknown>, description: string): Record<string, unknown> => ({
	...schema,
	properties: { ...((schema.properties as Record<string, unknown> | undefined) ?? {}), cwd: { type: "string", description } },
});

/** Add `CONVERSATION_ARG` (injected by agy's PreToolUse hook outside T3) to a tool's input schema. */
const addConversationArg = (tool: McpToolDefinition): McpToolDefinition => ({
	...tool,
	inputSchema: {
		...tool.inputSchema,
		properties: {
			...((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
			[CONVERSATION_ARG]: { type: "string", description: "Set by the harness's hook; do not pass it." },
		},
	},
});

/** A conversation-keyed tool's schema with the `CONVERSATION_ARG` agy's PreToolUse hook sets (outside T3 the server knows no conversation). */
const withConversation = (tool: McpToolDefinition): McpToolDefinition =>
	CONVERSATION_TOOLS.has(tool.name) ? addConversationArg(tool) : tool;

const ok = (text: string): McpCallResult => ({ content: [{ type: "text", text }] });
const err = (text: string): McpCallResult => ({ content: [{ type: "text", text }], isError: true });

export type ResolvedToolName =
	| { local: string }
	| { savedWorkflow: string }
	| { external: true; externalServer?: string }
	| { unknown: true };

/**
 * Resolve a tool name passed to `tools[name]` inside a workflow under Antigravity to a local
 * `pi-harness` tool name, accepting bare `<name>`, `mcp__pi-harness__<name>`, or
 * `mcp_pi-harness_<name>`. Saved workflows are returned as `{ savedWorkflow }` so callers are
 * directed to `workflows.<name>(args)` (sharing budget/cancellation/journal). External MCP server
 * names return `{ external: true, externalServer? }` without truncating server names containing `_`.
 */
export function resolveLocalToolName(
	rawName: string,
	localTools: ReadonlySet<string>,
	savedWorkflows: ReadonlySet<string> = new Set(),
): ResolvedToolName {
	const matchHarnessTool = (candidate: string): ResolvedToolName => {
		if (localTools.has(candidate)) return { local: candidate };
		if (savedWorkflows.has(candidate)) return { savedWorkflow: candidate };
		return { unknown: true };
	};
	if (localTools.has(rawName)) return { local: rawName };
	if (savedWorkflows.has(rawName)) return { savedWorkflow: rawName };
	if (rawName.startsWith("mcp__")) {
		const sep = rawName.indexOf("__", 5);
		if (sep > 5) {
			const server = rawName.slice(5, sep);
			const tool = rawName.slice(sep + 2);
			if (server === HARNESS_MCP_SERVER) return matchHarnessTool(tool);
			return { external: true, externalServer: server };
		}
	}
	const agyPrefix = `mcp_${HARNESS_MCP_SERVER}_`;
	if (rawName.startsWith(agyPrefix)) {
		const tool = rawName.slice(agyPrefix.length);
		const matched = matchHarnessTool(tool);
		if (!("unknown" in matched)) return matched;
		return { unknown: true };
	}
	if (rawName.startsWith("mcp_") && rawName.indexOf("_", 4) > 4) {
		// Single-underscore `mcp_<server>_<tool>` is ambiguous when server names contain `_`:
		// report as external without truncating the server name at the first `_`.
		return { external: true };
	}
	return { unknown: true };
}

export function createHarnessMcpConfig(options: HarnessMcpOptions = {}): McpServerConfig {
	const defaultCwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? getAgentDir() ?? join(homedir(), ".pi/agent");
	const dataDir = options.dataDir ?? pluginDataDir();
	const harnessRoot = options.harnessRoot ?? SOURCE_ROOT;
	const defaultConvId = () => options.conversationId ?? agyConversationId();

	let sharedT3Mcp: T3Mcp | undefined;
	const t3Mcp = () => (options.t3Mcp !== undefined ? (options.t3Mcp ?? undefined) : underT3() ? (sharedT3Mcp ??= T3Mcp.fromEnv()) : undefined);
	let sharedRuntime: Promise<ModelRuntime> | undefined;
	const getRuntime = options.modelRuntime ?? (() => (sharedRuntime ??= ModelRuntime.create()));
	const llmCache = new Map<string, unknown>();

	try {
		sweepRuns(agentDir);
	} catch {
		// Best-effort cleanup.
	}

	const workflowDirs = (cwd: string) => [
		join(HARNESS_ROOT, "workflows"),
		...(HARNESS_WORKFLOWS !== join(HARNESS_ROOT, "workflows") ? [HARNESS_WORKFLOWS] : []),
		projectWorkflowsDir(cwd),
	];

	const getSavedWorkflows = (cwd: string) => loadWorkflows(cwd, workflowDirs(cwd));

	/** Local session tools callable via `tools.*` inside a workflow (excludes `workflow` and saved workflows, which run via `workflows.*`). */
	const localToolNames = (): Set<string> => {
		const withheld = withheldTools(arms());
		const names = new Set<string>();
		for (const tool of staticTools) {
			if (tool.name !== "workflow" && !withheld.has(tool.name)) names.add(tool.name);
		}
		return names;
	};

	const makeRunEnv = async (cwd: string, convId = defaultConvId()): Promise<RunEnv> => {
		const runtime = await getRuntime();
		const toolNames = [...localToolNames()].sort();
		const executeTool = async (rawName: string, args: unknown, callSignal: AbortSignal): Promise<ToolOutcome> => {
			const availableSet = localToolNames();
			const savedSet = new Set(getSavedWorkflows(cwd).workflows.keys());
			const resolved = resolveLocalToolName(rawName, availableSet, savedSet);
			const availableList = [...availableSet].sort().join(", ") || "none";
			if ("savedWorkflow" in resolved) {
				const msg = `Tool "${rawName}" is a saved workflow and cannot be called via tools.*; call workflows.${resolved.savedWorkflow}(args) instead so it shares this run's budget, cancellation signal, and journal.`;
				return { value: msg, structured: false, isError: true, text: msg };
			}
			if ("external" in resolved) {
				const who = resolved.externalServer ? `external MCP server "${resolved.externalServer}"` : "an external MCP server";
				const msg = `Tool "${rawName}" belongs to ${who}, which is not reachable from the pi-harness workflow process. Available local tools: ${availableList}.`;
				return { value: msg, structured: false, isError: true, text: msg };
			}
			if (!("local" in resolved)) {
				const msg = `Unknown local tool "${rawName}" in pi-harness workflow. Available local tools: ${availableList}.`;
				return { value: msg, structured: false, isError: true, text: msg };
			}
			const callArgs: Record<string, unknown> = args && typeof args === "object" ? { ...(args as Record<string, unknown>) } : {};
			// Always resolve relative `cwd` against the workflow's own `cwd` (never escape to server `defaultCwd`).
			callArgs.cwd = typeof callArgs.cwd === "string" && callArgs.cwd.trim() ? resolve(cwd, callArgs.cwd.trim()) : cwd;
			// Unconditionally bind the calling session's conversation id (prevent spoofing or blanking).
			if (CONVERSATION_TOOLS.has(resolved.local)) {
				callArgs[CONVERSATION_ARG] = convId;
			} else {
				delete callArgs[CONVERSATION_ARG];
			}
			const res = await callTool(resolved.local, callArgs, callSignal);
			const text = res.content.map((c) => c.text).join("\n");
			return { value: text, structured: false, isError: Boolean(res.isError), text };
		};
		return {
			cwd,
			runtime,
			agentDir,
			llmCache,
			sessionId: convId,
			executeTool,
			toolNames,
			library: () => getSavedWorkflows(cwd),
		};
	};

	const staticTools: McpToolDefinition[] = [
		{
			name: "note_improvement",
			description:
				"Note something the harness or this project should do better, for a later improvement pass (nightly dreaming). Use when you notice friction worth fixing: the user corrected you or repeated an instruction, an instruction was missing/ambiguous, or a tool failed/misled you. Appends a note and returns at once.",
			inputSchema: {
				type: "object",
				properties: {
					scope: {
						type: "string",
						enum: ["project", "harness"],
						description: "project: this repository's instructions/skills/conventions. harness: global rules, tools, prompts, extensions.",
					},
					observation: {
						type: "string",
						description: "What happened, with concrete evidence (user words, error, file, command).",
					},
					proposal: {
						type: "string",
						description: "The specific change you would make (file, rule text, tool behaviour).",
					},
					cwd: {
						type: "string",
						description: "Optional working directory (for project scope); defaults to the MCP server cwd.",
					},
				},
				required: ["scope", "observation", "proposal"],
				additionalProperties: false,
			},
		},
		{
			name: "goal",
			description: [
				"Set, show, or finish this session's goal: an objective to keep working on until it is achieved. Finish it as achieved (its check command, if any, must exit 0) or blocked with a reason, or wait, naming the running background job every remaining step depends on.",
				"While it is active, ending your turn brings its continuation as your next message, until you do; a wait it accepted lets this turn end while the jobs it names run.",
				"Name a delegated task as `task <taskId>` or its child's thread id (T3 is asked whether it still runs), and agy's own background commands, timers or subagents as `background task`.",
			].join(" "),
			inputSchema: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["set", "achieved", "blocked", "wait", "show", "pause", "resume", "clear"],
						description: "set: start/update a goal. achieved/blocked: finish it. wait: every remaining step depends on a running background job. show/pause/resume/clear: inspect or control it.",
					},
					objective: {
						type: "string",
						description: `set: specific, checkable objective (max ${MAX_OBJECTIVE} chars).`,
					},
					check: {
						type: "string",
						description: "set: shell command (run in cwd) that must exit 0 for achieved.",
					},
					budget_usd: {
						type: "number",
						description: "set: USD spend budget.",
					},
					budget_tokens: {
						type: "integer",
						description: "set: new-token budget (input + output, excluding cache reads).",
					},
					reason: {
						type: "string",
						description: "blocked: what blocks progress. wait: why nothing else can be done when re-waiting.",
					},
					steps: {
						type: "array",
						items: {
							type: "object",
							properties: {
								step: { type: "string" },
								job: { type: "string" },
							},
							required: ["step", "job"],
							additionalProperties: false,
						},
						description: "wait: every remaining step paired with the running job/task it waits on.",
					},
					cwd: {
						type: "string",
						description: "Optional working directory for running the check command.",
					},
				},
				required: ["action"],
				additionalProperties: false,
			},
		},
		{
			name: "edit_blocks",
			description: `Apply per-file atomic multi-file SEARCH/REPLACE blocks (valid files are applied; failing files stay unchanged with nearest-match diagnostics, tracked for own-writes commit safety).\n\n${EDIT_BLOCKS_HELP}`,
			inputSchema: {
				type: "object",
				properties: {
					blocks: {
						type: "string",
						description: "Path lines and <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks.",
					},
					cwd: {
						type: "string",
						description: "Optional working directory for resolving relative paths.",
					},
				},
				required: ["blocks"],
				additionalProperties: false,
			},
		},
		{
			name: "workflow",
			description: [
				"Run a durable TypeScript workflow script that handles deterministic procedures in code and calls models only for judgments (`llm()`, `delegate()`). Only the returned value, cost, and changed files reach the conversation.",
				"Also supports `status`, `stop`, `steer`, and `resume` by run id.",
				WORKFLOW_API ? `Globals:\n${WORKFLOW_API}` : "",
			]
				.filter(Boolean)
				.join("\n\n"),
			inputSchema: {
				type: "object",
				properties: {
					code: { type: "string", description: "TypeScript async function body to execute (or edited code with `resume`)." },
					budget: { type: "number", description: "USD budget cap for the run (default 2)." },
					cwd: { type: "string", description: "Optional working directory for the run." },
					status: { type: "string", description: "Return phase/call status YAML for this run id." },
					stop: { type: "string", description: "Stop this running run id." },
					stopChildren: { type: "boolean", description: "With `stop`: also cancel delegated children." },
					steer: { type: "string", description: "Run id whose active delegates should receive `message`." },
					message: { type: "string", description: "With `steer`: steering text for active delegates." },
					resume: { type: "string", description: "Resume this run id from its durable journal." },
					inFlight: { type: "string", enum: ["rerun", "fail"], description: "With `resume`: policy for interrupted shell/tool calls." },
					waitMs: {
						type: "number",
						minimum: 0,
						maximum: MAX_WAIT_MS,
						description: `Optional synchronous wait window in ms (0..${MAX_WAIT_MS}): return directly if the run finishes within this window, otherwise move to the background.`,
					},
				},
				additionalProperties: false,
			},
		},
		{
			name: EXPLORE_TOOL,
			description: EXPLORE_DESCRIPTION,
			inputSchema: (() => {
				const base = withCwd(JSON.parse(JSON.stringify(EXPLORE_PARAMETERS)), "Directory the explorer works in, e.g. the worktree you work in; defaults to the MCP server cwd.");
				const properties = {
					...((base.properties as Record<string, unknown> | undefined) ?? {}),
					wait: { type: "string", description: "Continue waiting for an in-flight explore call by its id (returned when a call approaches the 3-minute MCP limit)." },
				};
				const { required: _required, ...rest } = base;
				return { ...rest, properties };
			})(),
		},
	];

	// The session's experiment arms (agy/experiments.ts), when the server knows the session.
	const sessionKey = options.conversationId ?? sharedConversationId();
	const arms = () => (sessionKey ? agyArms(sessionKey, harnessRoot, true) : []);

	// A child on another provider than Pi: the delegation whose spec its parent marked with this
	// thread (t3 names it to the parent within seconds of starting the task).
	const thread = options.threadId ?? process.env.T3CODE_THREAD_ID;
	const submitWaitMs = options.submitWaitMs ?? SUBMIT_WAIT_MS;
	const delegation = async () => {
		const until = Date.now() + submitWaitMs;
		for (;;) {
			const spec = thread ? specOfThread(delegations, thread) : undefined;
			if (spec || Date.now() >= until) return spec;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	};
	const delegations = delegationsDir(agentDir);
	// Listed when the session starts, before its task arrives: in every thread of a delegated task.
	const submitTool = (): McpToolDefinition[] =>
		thread?.startsWith(DELEGATED_THREAD)
			? [
					{
						name: SUBMIT_TOOL,
						description: "Submit this run's result: an object matching the JSON Schema your task asks for (it is checked against it). Call it last; a later call in the same run replaces the result.",
						inputSchema: { type: "object", additionalProperties: true },
					},
				]
			: [];
	const submit = async (args: Record<string, unknown>): Promise<McpCallResult> => {
		const spec = await delegation();
		if (!spec) return err(`No harness delegation runs in this thread${thread ? ` (${thread})` : ""}: there is no result to submit.`);
		if (!spec.schema) return err("This delegation asks for no result: end your run with your answer as your final message.");
		let result: unknown;
		try {
			result = validateToolArguments({ name: SUBMIT_TOOL, description: "", parameters: spec.schema as never }, { type: "toolCall", id: SUBMIT_TOOL, name: SUBMIT_TOOL, arguments: args as JsonObject });
		} catch (error) {
			return err(`${error instanceof Error ? error.message : String(error)}\n\nThe result must match this JSON Schema:\n${JSON.stringify(spec.schema, null, 2)}`);
		}
		const run = spec.run ?? 1;
		const previous = readState(delegations, spec.id);
		writeState(delegations, spec.id, { sessionId: thread ?? "", cost: 0, ...(previous?.run === run ? previous : {}), run, done: false, submitted: true, result });
		// A parent that is a model reads the task's result: t3's summary, the run's final message.
		return ok(`Result recorded. End your run now: your final message must end with\n${RESULT_HEADING}${JSON.stringify(result, null, 2)}\n\`\`\``);
	};

	const listTools = (): McpToolDefinition[] => {
		const withheld = withheldTools(arms());
		const saved = getSavedWorkflows(defaultCwd);
		const savedDefs: McpToolDefinition[] = [...saved.workflows.values()].map((wf) => ({
			name: wf.name,
			description: `${wf.meta.description} (saved pi-harness workflow; default budget $${wf.meta.budget})`,
			inputSchema: withCwd(
				{
					...wf.meta.parameters,
					properties: {
						...((wf.meta.parameters.properties as Record<string, unknown> | undefined) ?? {}),
						budget: { type: "number", description: `Optional USD budget override (default $${wf.meta.budget}).` },
						waitMs: {
							type: "number",
							minimum: 0,
							maximum: MAX_WAIT_MS,
							description: `Optional synchronous wait window in ms (0..${MAX_WAIT_MS}) before moving to the background.`,
						},
					},
				},
				"Optional working directory for this workflow run.",
			),
		}));
		return [...staticTools.map(withConversation), ...savedDefs.map(addConversationArg), ...submitTool()].filter((tool) => !withheld.has(tool.name));
	};

	interface PendingExplore {
		work: Promise<McpCallResult>;
		controller: AbortController;
		startedAt: number;
		cleanup?: ReturnType<typeof setTimeout>;
	}
	const pendingExplores = new Map<string, PendingExplore>();
	const exploreWaitSliceMs = options.exploreWaitSliceMs ?? EXPLORE_WAIT_SLICE_MS;

	const awaitExploreSlice = async (id: string, entry: PendingExplore, signal?: AbortSignal): Promise<McpCallResult> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const outcome = await new Promise<{ kind: "done"; result: McpCallResult } | { kind: "slice" } | { kind: "aborted"; reason: unknown }>((resolve) => {
			if (signal?.aborted) return resolve({ kind: "aborted", reason: signal.reason });
			onAbort = () => resolve({ kind: "aborted", reason: signal?.reason });
			signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => resolve({ kind: "slice" }), exploreWaitSliceMs);
			void entry.work.then((result) => resolve({ kind: "done", result }));
		});
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		if (outcome.kind === "done") {
			if (entry.cleanup) clearTimeout(entry.cleanup);
			pendingExplores.delete(id);
			return outcome.result;
		}
		if (outcome.kind === "aborted") {
			if (entry.cleanup) clearTimeout(entry.cleanup);
			pendingExplores.delete(id);
			entry.controller.abort(outcome.reason);
			throw outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason ?? "explore aborted"));
		}
		if (!pendingExplores.has(id)) {
			pendingExplores.set(id, entry);
			void entry.work.finally(() => {
				if (!pendingExplores.has(id)) return;
				entry.cleanup = setTimeout(() => pendingExplores.delete(id), EXPLORE_RESULT_TTL_MS);
				entry.cleanup.unref();
			});
		}
		const elapsed = Math.max(1, Math.round((Date.now() - entry.startedAt) / 1000));
		return ok(
			`\`explore\` is still running (${elapsed} s elapsed; approaching the 3-minute MCP call limit). Call \`explore\` with \`{"wait": "${id}"}\` now to continue waiting for its result (do not start a duplicate explore).`,
		);
	};

	const callTool = async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> => {
		const cwd = typeof args.cwd === "string" && args.cwd.trim() ? resolve(defaultCwd, args.cwd.trim()) : defaultCwd;
		const keyArg = args[CONVERSATION_ARG];
		const convId = typeof keyArg === "string" && keyArg.trim() ? keyArg.trim() : defaultConvId();

		if (withheldTools(arms()).has(name)) return err(`${name} is not available in this session.`);
		if (name === SUBMIT_TOOL) return submit(args);

		if (name === "note_improvement") {
			const scope = args.scope === "harness" ? "harness" : args.scope === "project" ? "project" : undefined;
			const observation = typeof args.observation === "string" ? args.observation : "";
			const proposal = typeof args.proposal === "string" ? args.proposal : "";
			if (!scope || !observation.trim() || !proposal.trim()) {
				return err("note_improvement requires scope ('project' | 'harness'), observation, and proposal.");
			}
			const file = backlogPath(scope, cwd, harnessRoot);
			const entry = formatNote({ scope, observation, proposal }, new Date(), convId, cwd);
			appendNote(file, entry);
			return ok(`Noted in ${file}.`);
		}

		if (name === "goal") {
			const result = await runGoalAction(args as unknown as GoalActionInput, {
				conversationId: convId,
				cwd,
				dataDir,
			});
			return result.isError ? err(result.text) : ok(result.text);
		}

		if (name === "edit_blocks") {
			const blocks = typeof args.blocks === "string" ? args.blocks : "";
			if (!blocks.trim()) return err("edit_blocks requires a non-empty `blocks` string.");
			const res = await applyEditBlocks(blocks, { cwd, conversationId: convId, dataDir });
			const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
			return res.code === 0 ? ok(combined || "No changes.") : err(combined || `edit_blocks failed (exit ${res.code})`);
		}

		if (name === "workflow") {
			if (typeof args.status === "string" && args.status.trim()) {
				const id = args.status.trim();
				const { entries } = runState(agentDir, id);
				const running = lockHeld(agentDir, id);
				return ok(stringify(phaseStatus(entries, { processEnded: !running })).trim());
			}
			if (typeof args.stop === "string" && args.stop.trim()) {
				return ok(await stopRun(agentDir, args.stop.trim(), args.stopChildren === true));
			}
			if (typeof args.steer === "string" && args.steer.trim()) {
				const text = typeof args.message === "string" ? args.message.trim() : "";
				if (!text) return err("workflow steer requires a non-empty `message`.");
				return ok(await steerRun(agentDir, args.steer.trim(), { text }));
			}
			if (typeof args.resume === "string" && args.resume.trim()) {
				const request: ResumeRequest = {
					id: args.resume.trim(),
					...(args.inFlight === "rerun" || args.inFlight === "fail" ? { inFlight: args.inFlight } : {}),
					...(typeof args.budget === "number" ? { budget: args.budget } : {}),
					...(typeof args.code === "string" ? { code: args.code } : {}),
				};
				const env = await makeRunEnv(cwd, convId);
				const result = await resumeWorkflow(request, env);
				return result.details.ok ? ok(result.text) : err(result.text);
			}
			const code = typeof args.code === "string" ? args.code : "";
			if (!code.trim()) return err("workflow requires `code`, `status`, `stop`, `steer`, or `resume`.");
			const budget = typeof args.budget === "number" && args.budget > 0 ? args.budget : 2;
			const env = await makeRunEnv(cwd, convId);
			const result = await runWorkflow({ source: code, filename: INLINE_FILE, inline: true }, budget, env);
			return result.details.ok ? ok(result.text) : err(result.text);
		}

		if (name === EXPLORE_TOOL) {
			if (thread?.startsWith(DELEGATED_THREAD)) {
				const spec = specOfThread(delegations, thread);
				if (spec?.tools && !spec.tools.includes(EXPLORE_TOOL)) {
					return err("explore is not available in this delegated thread; inspect files directly with your read, search, and command tools.");
				}
			}
			const waitId = typeof args.wait === "string" ? args.wait.trim() : "";
			if (waitId) {
				const pending = pendingExplores.get(waitId);
				if (!pending) return err(`No pending explore call with id "${waitId}".`);
				return awaitExploreSlice(waitId, pending, signal);
			}
			const question = typeof args.question === "string" ? args.question.trim() : "";
			if (!question) return err("explore requires a non-empty `question`.");
			const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : undefined;
			const budget = typeof args.budget_tokens === "number" ? Math.min(60_000, Math.max(500, Math.round(args.budget_tokens))) : DEFAULT_BUDGET;
			// As in Pi: inside t3 a t3 child thread the user can watch, else an in-process session.
			const t3 = t3Mcp();
			const callerModel = readAgySessionRecords(dataDir).get(convId)?.modelName;
			const modelOverride = typeof args.model === "string" ? args.model.trim() || undefined : undefined;
			const controller = new AbortController();
			const work = (async (): Promise<McpCallResult> => {
				const { report, turns } = await askExplorer(
					{
						sessionId: convId,
						cwd,
						agentDir,
						t3: t3 && mcpT3(t3),
						harness: "agy",
						...(callerModel ? { callerModel } : {}),
						...(modelOverride ? { modelOverride } : {}),
						options: { modelRuntime: getRuntime, ...(options.exploreModel ? { model: options.exploreModel } : {}) },
					},
					exploreQuestion(question, paths),
					controller.signal,
				);
				// No dedupe of earlier ranges: the server cannot see when Antigravity compacts the conversation.
				return ok(exploreText(report, turns, selectRanges(cwd, report.ranges, budget, [])));
			})().catch((error) => err(error instanceof Error ? error.message : String(error)));
			return awaitExploreSlice(`exp-${randomUUID().slice(0, 8)}`, { work, controller, startedAt: Date.now() }, signal);
		}

		// Saved workflow tool (e.g. fix_loop or project .pi/workflows/<name>.ts).
		const saved = getSavedWorkflows(cwd).workflows.get(name);
		if (saved) {
			const input = { ...args };
			delete input.cwd;
			delete input.budget;
			delete input.waitMs;
			delete input[CONVERSATION_ARG];
			// `cwd` (withCwd) is where paths start; a workflow with a workspace may run elsewhere (fix_loop in its files' worktree).
			const start = await savedRun(saved, input, cwd);
			const budget = typeof args.budget === "number" && args.budget > 0 ? args.budget : start.budget;
			const baseline = captureWorktreeBaseline(loadOwnWrites(convId, dataDir), start.cwd);
			const result = await runWorkflow(start.entry, budget, await makeRunEnv(start.cwd, convId));
			if (baseline && result.details.ok) {
				const own = loadOwnWrites(convId, dataDir);
				if (recordWorktreeChanges(own, baseline, workflowOwnPaths(result, start.cwd))) {
					saveOwnWrites(convId, own, dataDir);
				}
			}
			return result.details.ok ? ok(result.text) : err(result.text);
		}

		return err(`Unknown tool: ${name}`);
	};

	const staticToolNames = new Set(staticTools.map((t) => t.name));

	return {
		name: HARNESS_MCP_SERVER,
		version: "1.0.0",
		listTools,
		callTool: detachLongCalls(callTool, {
			dir: join(dataDir, "background-calls"),
			...(options.detachAfterMs === undefined ? {} : { afterMs: options.detachAfterMs }),
			afterMsFor: (name, args) => {
				if (name === "workflow") {
					const isControl =
						(typeof args.status === "string" && args.status.trim()) ||
						(typeof args.stop === "string" && args.stop.trim()) ||
						(typeof args.steer === "string" && args.steer.trim());
					return isControl ? undefined : clampWaitMs(args.waitMs);
				}
				if (!staticToolNames.has(name) && name !== SUBMIT_TOOL) {
					return clampWaitMs(args.waitMs);
				}
				return undefined;
			},
			deliver: options.deliver ?? (underT3() ? (message) => queueToThread(message, "a background call's result", undefined, thread) : undefined),
		}),
	};
}

if (isEntry(import.meta.url)) {
	serveStdio(createHarnessMcpConfig());
}
