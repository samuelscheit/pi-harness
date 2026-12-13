// The explorer inside t3: when the calling session runs in t3 (it has t3's delegate_task), each
// explorer is a t3 delegated task, a Pi thread of its own under the calling thread that the user can
// watch, steer and stop, instead of a hidden in-process session (explorer.ts). Same model, prompt
// and tools; it reports through the harness's delegation protocol (workflow/delegation.ts):
// `submit_result` with {answer, ranges, changed}, read back from the delegation's state file, whose
// `wrote` names the files its own tool calls changed.
//
// The pools are the in-process ones' (pool.ts): an idle explorer gets the next question as a new
// message in its thread (workflow/t3.ts T3Child: delegate_task first, t3_thread_send after), so it
// remembers earlier questions. A report with malformed range lines is sent back once, as the
// in-process `report` tool does. An aborted call cancels the task and drops the explorer: its
// thread may hold a half-done run.
//
// No turn limit is enforced as in-process (t3 runs the child's loop); the prompt asks for a short
// search instead, and the user can stop a runaway thread in t3.

import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import { canonical } from "../lib/workspace.ts";
import { type DelegationSpec, type DelegationState, delegationMessage, delegationsDir, readState, removeDelegation, writeSpec } from "../workflow/delegation.ts";
import { isPiInstance, type T3, T3Child } from "../workflow/t3.ts";
import { EXPLORER_MODEL, EXPLORER_TOOLS, MAX_TURNS, type Report, reportArguments, systemPrompt } from "./explorer.ts";
import { targetKey } from "./model.ts";
import { acquire, type Pool, poolKey, poolOf, release, remove, takePools } from "./pool.ts";
import { parseRangeLines } from "./ranges.ts";

/** How long the child's state file may lag behind the end of its t3 run. */
export const STATE_WAIT_MS = 10_000;

export const T3_SYSTEM = systemPrompt(
	`Keep it short: at most about ${MAX_TURNS} tool turns. Then call \`submit_result\` once, as the only call of its response: it ends your run.`,
);

export const REPORT_SCHEMA = {
	type: "object",
	properties: {
		answer: { type: "string", description: "The facts the caller needs, concise, with path:line references." },
		ranges: { type: "string", description: "One range per line, most important first: `path:start-end why` (e.g. `src/a.ts:10-42 the parser`). Paths relative to the working directory or absolute. Empty when no code is needed." },
	},
	// `ranges` optional, as `report`'s: Haiku folds it into `answer` at times (reportArguments recovers it), and a
	// required one failed submit_result's validation on every attempt (2026-11-23, a live t3 explorer).
	required: ["answer"],
} as const;

/** Instructions inlined into the first message for non-Pi providers (e.g. Antigravity, Codex, Claude), which do not run Pi's `child.ts` extension. */
export const NATIVE_INSTRUCTIONS = [
	T3_SYSTEM,
	"Do not call `explore` — you are the explorer. Inspect files directly using your read, search, and command tools.",
	"If `submit_result` is not among your tools, reply directly with your concise answer and exact `path:line` references.",
	`\`submit_result\` JSON Schema:\n${JSON.stringify(REPORT_SCHEMA, null, 2)}`,
].join("\n\n");

const FAILED_STATUSES = new Set(["failed", "cancelled", "interrupted"]);

interface T3Explorer {
	busy: boolean;
	linked: boolean;
	spec: DelegationSpec;
	/** Created on the first run, titled after its question. */
	child?: T3Child;
	runs: number;
}

export interface T3ExplorerEnv {
	t3: T3;
	cwd: string;
	agentDir: string;
	model?: string;
	providerInstanceId?: string;
	t3Options?: Record<string, unknown>;
	stateWaitMs?: number;
}

const state = globalThis as { __harnessT3Explorers?: Map<string, Pool<T3Explorer>> };
const pools: Map<string, Pool<T3Explorer>> = (state.__harnessT3Explorers ??= new Map());

const headline = (text: string) => (text.split("\n").find((line) => line.trim()) ?? "").trim();

function newExplorer(sessionId: string, env: T3ExplorerEnv): T3Explorer {
	const spec: DelegationSpec = {
		id: randomUUID(),
		system: T3_SYSTEM,
		tools: [...EXPLORER_TOOLS],
		schema: REPORT_SCHEMA as unknown as Record<string, unknown>,
		callerSessionId: sessionId,
	};
	writeSpec(delegationsDir(env.agentDir), spec);
	return { busy: true, linked: false, spec, runs: 0 };
}

/** The child's state once run `n` is done; undefined when it does not report it in time. */
async function finalState(dir: string, id: string, n: number, waitMs: number, signal: AbortSignal): Promise<DelegationState | undefined> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const current = readState(dir, id);
		if (current && (current.run > n || (current.run === n && current.done))) return current;
		if (Date.now() >= deadline || signal.aborted) return undefined;
		await new Promise((r) => setTimeout(r, 100));
	}
}

/** Ask a t3 explorer of the calling session one question; resolves like explorer.ts `ask`, `turns` counting the thread's runs. */
export async function askT3(sessionId: string, env: T3ExplorerEnv, question: string, signal: AbortSignal = new AbortController().signal): Promise<{ report: Report; sessionId: string; explorer: string; link: boolean; turns: number }> {
	const dir = delegationsDir(env.agentDir);
	const providerInstanceId = env.providerInstanceId ?? "pi";
	const model = env.model ?? EXPLORER_MODEL;
	const t3Options = env.t3Options ?? { thinking: "low" };
	const pool = poolOf(pools, poolKey(sessionId, env.cwd, targetKey({ providerInstanceId, model })));
	const explorer = await acquire(pool, () => newExplorer(sessionId, env), signal);
	let usable = true;
	const cancel = () => explorer.child?.cancel("the explore call was aborted");
	signal.addEventListener("abort", cancel, { once: true });
	try {
		let turns = 0;
		const run = async (message: string) => {
			const n = ++explorer.runs;
			turns++;
			const nativeProvider = !isPiInstance(providerInstanceId);
			// Keep the spec fresh on disk with the current run number (and threadId once known), so both
			// Pi children (which read it per run) and non-Pi children (`submit_result` via `specOfThread`) find it.
			explorer.spec = { ...explorer.spec, run: n };
			writeSpec(dir, explorer.spec);
			const target = { providerInstanceId, model, ...(Object.keys(t3Options).length ? { options: t3Options } : {}) };
			explorer.child ??= new T3Child(env.t3, { title: `explore: ${headline(question).slice(0, 60)}`, role: "research", target });
			const body = nativeProvider && n === 1 ? `${NATIVE_INSTRUCTIONS}\n\nQuestion:\n${message}` : message;
			await explorer.child.run(delegationMessage(explorer.spec, n, body), `${explorer.spec.id}-run-${n}`, signal, (ids) => {
				if (ids.threadId && (explorer.spec.threadId !== ids.threadId || explorer.spec.run !== n)) {
					explorer.spec = { ...explorer.spec, threadId: ids.threadId, run: n };
					writeSpec(dir, explorer.spec);
				}
			});
			signal.throwIfAborted();
			const resolvedProvider = explorer.child.provider ?? providerInstanceId;
			let done: DelegationState | undefined;
			if (!isPiInstance(resolvedProvider)) {
				if (FAILED_STATUSES.has(explorer.child.status)) {
					throw new Error(`The explorer ${explorer.child.status} (t3 thread ${explorer.child.link ?? explorer.child.threadId}${explorer.child.summary ? `: ${explorer.child.summary.slice(0, 300)}` : ""})`);
				}
				const reported = readState(dir, explorer.spec.id);
				if (reported?.run === n && reported.error) throw new Error(`The explorer failed: ${reported.error}`);
				if (reported?.run === n && reported.submitted === true) {
					done = {
						sessionId: explorer.child.threadId ?? reported.sessionId ?? "",
						cost: reported.cost ?? 0,
						run: n,
						done: true,
						submitted: true,
						result: reported.result,
						...(reported.wrote ? { wrote: reported.wrote } : {}),
					};
				} else if (explorer.child.summary?.trim()) {
					// A non-Pi explorer that answered in plain text without calling `submit_result`: return its answer rather than failing.
					done = {
						sessionId: explorer.child.threadId ?? "",
						cost: 0,
						run: n,
						done: true,
						submitted: true,
						result: { answer: explorer.child.summary.trim(), ranges: "" },
					};
				}
			} else {
				done = await finalState(dir, explorer.spec.id, n, env.stateWaitMs ?? STATE_WAIT_MS, signal);
				signal.throwIfAborted();
			}
			if (!done || done.run !== n) throw new Error(`The explorer reported no end of its run (t3 thread ${explorer.child.link ?? explorer.child.threadId}, status ${explorer.child.status || "unknown"}${explorer.child.summary ? `: ${explorer.child.summary.slice(0, 300)}` : ""})`);
			if (done.error) throw new Error(`The explorer failed: ${done.error}`);
			return done;
		};
		let done = await run(question);
		const result = () => (done.result ?? {}) as { answer?: unknown; ranges?: unknown };
		const reported = () => reportArguments(String(result().answer ?? ""), typeof result().ranges === "string" ? (result().ranges as string) : undefined);
		let parsed = parseRangeLines(reported().ranges);
		// A malformed line is sent back once: fixing it costs one run, a lost range costs the caller a read.
		if (parsed.rejected.length) {
			done = await run(`These lines are not ranges (\`path:start-end why\`): ${parsed.rejected.map((r) => JSON.stringify(r)).join(", ")}. Call submit_result again with them fixed or removed.`);
			parsed = parseRangeLines(reported().ranges);
		}
		const base = canonical(env.cwd);
		const own = (done.wrote ?? []).map((path) => relative(base, path) || ".");
		const link = !explorer.linked;
		explorer.linked = true;
		return {
			report: { answer: reported().answer || "(the explorer gave no answer)", ranges: parsed.ranges, changed: [...new Set(own)] },
			sessionId: done.sessionId,
			explorer: explorer.child!.link ?? explorer.child!.threadId!,
			link,
			turns,
		};
	} catch (error) {
		// An aborted or failed run may leave the thread mid-run: it serves no further question.
		usable = false;
		if (!signal.aborted) explorer.child?.cancel("the explore call failed");
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		if (usable) release(pool, explorer);
		else {
			remove(pool, explorer);
			removeDelegation(dir, explorer.spec.id);
		}
	}
}

/** Drop the calling session's t3 explorers (its session ended): their delegation files go; their threads stay in t3. */
export function disposeT3Explorers(sessionId: string, agentDir: string): void {
	for (const pool of takePools(pools, sessionId))
		for (const e of pool.members) {
			if (e.busy) e.child?.cancel("the calling session ended");
			removeDelegation(delegationsDir(agentDir), e.spec.id);
		}
}
