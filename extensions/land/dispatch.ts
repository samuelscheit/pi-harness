// How the verifier reaches people: T3 through its `t3` CLI, which talks to the running T3 server
// without a session's MCP token (the verifier runs under launchd, outside any thread), and the
// macOS notification center. A request T3 cannot take now (the server restarts) stays pending on
// its reds (land-red.json) and is sent again later.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FixConfig } from "./config.ts";

/** How a message to a thread went: queued, T3 not reachable now (retry later), or the thread refused it (deleted). */
export type Delivery = "sent" | "unreachable" | "refused";

export interface Dispatcher {
	/** Queue a message to a thread (a busy thread gets it as its next turn). */
	send(thread: string, message: string): Promise<Delivery>;
	/** Start a thread in the project at `project` on a new worktree from `base`, on the fix model; its id, or undefined when T3 could not. */
	start(project: string, message: string, title: string, base: string, fix: FixConfig): Promise<string | undefined>;
	/** A short note to the user (best effort). */
	notify(title: string, text: string): Promise<void>;
}

export function t3Cli(env: NodeJS.ProcessEnv = process.env): string {
	if (env.T3CODE_CLI_PATH) return env.T3CODE_CLI_PATH;
	const installed = join(homedir(), ".t3", "bin", "t3");
	return existsSync(installed) ? installed : "t3";
}

function run(file: string, args: string[], input: string, timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string; killed: boolean }> {
	return new Promise((resolve) => {
		const child = execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 << 20 }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as any).code === "number" ? (error as any).code : 1) : 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")), killed: Boolean(error?.killed) });
		});
		child.stdin?.on("error", () => {}); // the program may exit before reading it
		child.stdin?.end(input);
	});
}

/** What the `t3` CLI says when no server answers (t3code apps/server/src/cli/thread.ts): the thread itself may be fine. */
const T3_DOWN = /No running T3 Code server|Could not reach the T3 Code server|T3 Code has moved or been removed/;

/** The thread id in `t3 thread start --json`'s answer. */
export function startedThread(stdout: string): string | undefined {
	try {
		const data = JSON.parse(stdout) as Record<string, any>;
		const id = data.threadId ?? data.id ?? data.thread?.id ?? data.thread?.threadId;
		if (typeof id === "string") return id;
	} catch {}
	return stdout.match(/\bthread[:\w%.-]*/)?.[0] ?? (stdout.trim().split(/\s+/)[0] || undefined);
}

export function t3Dispatcher(cli = t3Cli(), log: (line: string) => void = () => {}): Dispatcher {
	return {
		async send(thread, message) {
			const result = await run(cli, ["thread", "send", thread, "-"], message);
			if (result.code === 0) return "sent";
			const said = (result.stderr || result.stdout).trim();
			log(`t3 thread send ${thread} failed (${result.code}): ${said.slice(0, 300)}`);
			return result.killed || T3_DOWN.test(said) ? "unreachable" : "refused";
		},
		async start(project, message, title, base, fix) {
			// The provider and model are explicit: a project's default can be a provider disabled for it
			// (law-formalization, 06.12.2026: "Provider instance antigravity is disabled").
			const result = await run(cli, ["thread", "start", project, "-", "--title", title, "--worktree", base, "--provider", fix.provider, "--model", fix.model, "--json"], message);
			if (result.code !== 0) {
				log(`t3 thread start in ${project} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
				return undefined;
			}
			return startedThread(result.stdout);
		},
		async notify(title, text) {
			if (process.platform !== "darwin") return;
			const quote = (s: string) => JSON.stringify(s.slice(0, 240));
			await run("osascript", ["-e", `display notification ${quote(text)} with title ${quote(title)}`], "", 10_000);
		},
	};
}
