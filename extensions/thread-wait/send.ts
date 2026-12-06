// A `t3_thread_send` with `mode: "steer"` is sent with `mode: "auto"` instead.
//
// t3 refuses a steer when the thread has no running turn (`thread_not_sendable`: "has no running
// turn that can be steered. Send with mode: "auto" or "queue""). 2026-12-06: 31 such failures in
// 48 hours, every one a coordinator steering a delegated child that had just finished its turn;
// each cost a turn to send again. `auto` steers a running turn the same way and starts a new turn
// on an idle thread (t3's ThreadManagementService.sendToThread), so it is what a steer means
// whatever the child did meanwhile. `restart` is left alone: on a running turn `auto` would steer
// instead of restarting it. Only for a thread that is this session's own delegated child whose task
// still runs (its result not delivered, ../goal/goal.ts `delegatedTasks`): to another thread (the
// user's, another agent's) or a child whose result came, a new turn could restart finished work, so
// the steer goes as written and fails if nothing runs there.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { delegatedTasks } from "../goal/goal.ts";
import { T3_TOOL } from "../lib/t3-result.ts";

/** Whether `threadId` is a delegated child of the session (its branch) whose task still runs. */
export const runningChild = (branch: readonly SessionEntry[], threadId: unknown): boolean =>
	typeof threadId === "string" && delegatedTasks(branch).running.some((job) => job.ids.includes(threadId));

/** t3's send tool as the bridge registers it (also under the canonical name). */
export const isThreadSend = (toolName: string) => T3_TOOL.test(toolName) && toolName.endsWith("__t3_thread_send");

/** The note a rewritten send's result gets. */
export const STEER_NOTE = 'Sent with `mode: "auto"` instead of `"steer"`: it steers the thread\'s running turn, and starts a new turn when the thread has none (a steer alone fails there).';

/** Turns a steer into `auto` in `input` (a send's arguments); whether it did. */
export function steerToAuto(input: Record<string, unknown>): boolean {
	if (input.mode !== "steer") return false;
	input.mode = "auto";
	return true;
}