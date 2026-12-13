// A fake t3 for explorers that run as t3 children (extensions/explore/t3-explorer.ts): it records the
// calls, and delegate_task and t3_thread_send "run" the child by writing its delegation state into
// `agentDir`, as the child's harness does, so the whole path from the caller to the report runs for real.

import { delegationsDir, parseMarker, writeState } from "../../extensions/workflow/delegation.ts";
import { T3_PREFIX } from "../../extensions/workflow/t3.ts";

/** What the child does for a run: its submitted result, files it wrote, or an error; `hang` never ends the run. */
export type ChildRun = {
	result?: Record<string, unknown>;
	wrote?: string[];
	error?: string;
	hang?: boolean;
	/** Write `done: false` (as Antigravity's `submit_result` does) or omit state file when `noState: true`. */
	done?: boolean;
	noState?: boolean;
	summary?: string;
	status?: string;
	delayMs?: number;
};

export interface Call {
	name: string;
	args: Record<string, unknown>;
}

export interface FakeT3Options {
	/** Optional `orchestrator_capabilities` payload returned when tools query T3 providers. */
	capabilities?: Record<string, unknown>;
}

/** Each started or sent run takes the next scripted child run. `executeTool` is a Pi session's (`mcp__t3-code__<name>`). */
export function fakeT3(agentDir: string, runs: ChildRun[], fakeOptions: FakeT3Options = {}) {
	const calls: Call[] = [];
	let threads = 0;
	const hang = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
	let current: ChildRun = {};
	const play = (message: string) => {
		const marker = parseMarker(message)!;
		const step = runs.shift() ?? { error: "unscripted run" };
		current = step;
		if (step.hang === true || step.noState === true) return;
		writeState(delegationsDir(agentDir), marker.id, {
			sessionId: "child-session",
			cost: 0,
			run: marker.run,
			done: step.done ?? true,
			...(step.result ? { submitted: true, result: step.result } : {}),
			...(step.wrote ? { wrote: step.wrote } : {}),
			...(step.error ? { error: step.error } : {}),
		});
	};
	const executeTool = async (name: string, args: unknown, options?: { signal?: AbortSignal }) => {
		const bare = name.slice(T3_PREFIX.length);
		const a = args as Record<string, unknown>;
		calls.push({ name: bare, args: a });
		const data = (value: Record<string, unknown>) => ({ result: { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value }, isError: false });
		switch (bare) {
			case "orchestrator_capabilities":
				if (fakeOptions.capabilities) return data(fakeOptions.capabilities);
				throw new Error(`unexpected ${name}`);
			case "delegate_task": {
				threads++;
				play(String(a.task));
				if (current.delayMs) await new Promise((resolve) => setTimeout(resolve, current.delayMs));
				const target = (a.target && typeof a.target === "object" ? a.target : {}) as { providerInstanceId?: unknown };
				return data({
					taskId: `task-${threads}`,
					childThreadId: `thread-${threads}`,
					link: `t3://thread-${threads}`,
					childRunId: "run-1",
					...(typeof target.providerInstanceId === "string" ? { providerInstanceId: target.providerInstanceId } : {}),
					status: current.hang ? "running" : (current.status ?? "completed"),
					waitTimedOut: current.hang === true,
				});
			}
			case "t3_thread_send":
				play(String(a.message));
				if (current.delayMs) await new Promise((resolve) => setTimeout(resolve, current.delayMs));
				return data({ runId: `run-${calls.length}` });
			case "t3_thread_wait":
				if (current.hang) await hang(options?.signal);
				return data({ status: current.status ?? "idle" });
			case "task_status":
				return data({ summary: current.summary ?? "done" });
			case "task_cancel":
				return data({ cancelled: true });
			default:
				throw new Error(`unexpected ${name}`);
		}
	};
	/** The same t3 as agy's MCP client (agy/t3-mcp.ts `T3Mcp`) sees it: bare tool names, MCP results. */
	const callTool = async (name: string, args: Record<string, unknown>) => (await executeTool(`${T3_PREFIX}${name}`, args)).result;
	return { calls, executeTool, callTool, named: (n: string) => calls.filter((c) => c.name === n) };
}
