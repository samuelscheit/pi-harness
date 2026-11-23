// A/B experiments (prompt/experiments) in Antigravity (`agy`) sessions.
//
// A session's arm is hashArm(conversation, experiment), as in Pi. Arm B gets the experiment's
// body and its tools, arm A neither:
// - the body: the SessionStart hook injects it (agy/hooks/dispatch.ts). The agy CLI runs that hook;
//   `agy acp` does not, so T3 runs it before a thread's session starts and appends what it injects
//   to the session's system prompt (t3code AntigravityPlugins.ts). MCP `instructions` and tool
//   descriptions do not reach the model there: Antigravity only writes them to files.
// - the tools: the pi-harness MCP server lists them in arm B only. It can only when it knows the
//   session: inside T3 every agent process inherits the thread id, which hooks key on too. The agy
//   CLI tells the server nothing, so there experiments with tools do not run (their tools are on).
// Experiments with settings or for some kinds of sessions only cannot be applied here and do not run.

import { join } from "node:path";
import { type Arm, type Experiment, hashArm, runningExperiments } from "../extensions/lib/experiments.ts";
import { hasSettings } from "../extensions/lib/variants.ts";

/** The conversation id hooks and the MCP server both know, if any (agyConversationId prefers it). */
export const sharedConversationId = (): string | undefined => process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.T3CODE_THREAD_ID || undefined;

export interface AgyArm {
	experiment: Experiment;
	arm: Arm;
}

/** The running experiments session `key` takes part in, with its arms; with tools only when the MCP server can gate them. */
export function agyArms(key: string, harnessRoot: string, toolsGated: boolean): AgyArm[] {
	return runningExperiments(join(harnessRoot, "prompt", "experiments"))
		.filter((e) => e.sessions === "all" && !hasSettings(e.settings) && (e.body || e.tools.length) && (toolsGated || e.tools.length === 0))
		.map((experiment) => ({ experiment, arm: hashArm(key, experiment.name) }));
}

/** Arm B's experiment bodies, one section each. */
export const armBodies = (arms: readonly AgyArm[]): string[] =>
	arms.filter((a) => a.arm === "B" && a.experiment.body).map((a) => `[pi-harness experiment: ${a.experiment.name}]\n\n${a.experiment.body}`);

/** The tools arm A of its experiments does not get. */
export const withheldTools = (arms: readonly AgyArm[]): Set<string> => new Set(arms.filter((a) => a.arm === "A").flatMap((a) => a.experiment.tools));
