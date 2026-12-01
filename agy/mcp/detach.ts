// Long calls to the pi-harness MCP server move to the background.
//
// Antigravity's MCP client aborts every `tools/call` after a fixed 180 s ("timed out after 3m0s:
// context deadline exceeded"), and no setting raises it. A call still running after
// `DETACH_AFTER_MS` (the 2 minutes after which Pi moves a tool call to the background) therefore
// answers at once and keeps running in this process. Its result is written to a file and, inside
// a T3 thread, queued to the thread as a new message, which wakes the agent as Pi's background
// work does.
//
// `WAITING_TOOLS` (e.g. `explore`) stay in the foreground, matching Pi's `extensions/background`:
// their result is what the caller needs next and should never be detached to the background.

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DETACH_AFTER_MS, WAITING_TOOLS } from "../../extensions/background/index.ts";
import type { McpCallResult } from "./protocol.ts";

export type CallTool = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<McpCallResult>;

export interface DetachOptions {
	/** Where the results of background calls are written. */
	dir: string;
	/** How long a call stays in the foreground; default `DETACH_AFTER_MS`. */
	afterMs?: number;
	/** Optional per-call foreground wait override (ms); undefined falls back to `afterMs`. */
	afterMsFor?: (name: string, args: Record<string, unknown>) => number | undefined;
	/** Tools that stay in the foreground however long they run; default `WAITING_TOOLS`. */
	keepForeground?: readonly string[];
	/** Hands a background call's result to the agent as a new message (T3's thread queue); none outside T3. */
	deliver?: (message: string) => Promise<void>;
}

const textOf = (result: McpCallResult) => result.content.map((part) => part.text).join("\n");

const failure = (error: unknown): McpCallResult => ({ content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });

/** `call`, answering with a background notice for calls that outlast `afterMs`. */
export function detachLongCalls(call: CallTool, options: DetachOptions): CallTool {
	const afterMs = options.afterMs ?? DETACH_AFTER_MS;
	const keepForeground = new Set(options.keepForeground ?? WAITING_TOOLS);
	return async (name, args, signal) => {
		if (keepForeground.has(name)) return call(name, args, signal);
		const callAfterMs = options.afterMsFor?.(name, args) ?? afterMs;
		const work = call(name, args).catch(failure);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const moved = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), callAfterMs);
		});
		const first = await Promise.race([work, moved]);
		clearTimeout(timer);
		if (first) return first;

		const id = `${name}-${randomUUID().slice(0, 8)}`;
		const file = join(options.dir, `${id}.md`);
		void work.then(async (result) => {
			const outcome = result.isError ? "failed" : "finished";
			const text = textOf(result);
			try {
				mkdirSync(options.dir, { recursive: true });
				writeFileSync(file, `# ${name} (${id}) ${outcome}\n\n${text}\n`);
				await options.deliver?.(`Background call ${id} (\`${name}\`) ${outcome}:\n\n${text}`);
			} catch (error) {
				process.stderr.write(`pi-harness MCP: could not deliver the result of ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
			}
		});
		const waitLabel =
			callAfterMs >= 60_000
				? `${Math.round(callAfterMs / 60_000)} min`
				: callAfterMs >= 1_000
					? `${Math.round(callAfterMs / 1000)} s`
					: `${callAfterMs} ms`;
		const runs = `\`${name}\` still runs after ${waitLabel}, so it moved to the background (call ${id}) and keeps running.`;
		const arrives = options.deliver
			? `Its result arrives as a new message in this thread when it ends (also written to ${file}). Continue with work that does not depend on it, or end your turn: its end wakes you. Do not call it again or poll for it.`
			: `Its result is written to ${file} when it ends; the file does not exist before. Continue with work that does not depend on it, then read that file.`;
		return { content: [{ type: "text", text: `${runs} ${arrives}` }] };
	};
}
