// The landing system's tools: `land` (land.ts) and `test_changed` (test-changed.ts), for repositories
// that declare `.pi/land.json` (config.ts). The verifier that tests the target after each landing is
// a launchd agent (verifier.ts, cli.ts), not part of a session.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolve } from "node:path";
import { describeLanding, land } from "./land.ts";
import { describeTestChanged, testChanged } from "./test-changed.ts";

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "land",
		label: "land",
		description:
			"Land the committed branch of a worktree on its repository's target branch (repositories with `.pi/land.json`): rebase onto the target, move it atomically (retrying lost races), record the landing. Seconds, no tests. Returns the conflicting files when the rebase conflicts. Untracked files are fine; uncommitted changes to tracked files are refused.",
		promptSnippet: "Land a committed worktree branch on the target in seconds",
		promptGuidelines: [
			"In a repository with `.pi/land.json`, land committed work with `land` (never by hand with `git merge`, `git push` or `update-ref`). It takes seconds and runs no tests. After it returns you are done: never wait for verification and never run the whole suite. If your landing turns the target red, the verifier's one fix thread fixes it forward (never revert); a fix request that reaches you means you are that thread.",
			"Before `land`, run `test_changed`: only the tests your own changes affect, never the whole suite. Fix your failures; a failure it marks as a known red of the target is someone else's.",
		],
		parameters: Type.Object({
			worktree: Type.Optional(Type.String({ description: "The worktree to land; default the session's directory." })),
		}),
		async execute(_callId, params, _signal, _onUpdate, ctx) {
			const result = await land({
				cwd: resolve(ctx.cwd, params.worktree ?? "."),
				identity: { thread: process.env.T3CODE_THREAD_ID, session: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() },
			});
			return text(describeLanding(result));
		},
	});

	pi.registerTool({
		name: "test_changed",
		label: "test_changed",
		description:
			"Run the repository's affected commands (`.pi/land.json` rules) for what a worktree changed since its merge base with the target, committed or not. Advisory, not a gate: failures that are already open reds on the target are marked as known. `dry_run` lists the commands only.",
		promptSnippet: "Test only what this worktree changed",
		parameters: Type.Object({
			worktree: Type.Optional(Type.String({ description: "The worktree to test; default the session's directory." })),
			dry_run: Type.Optional(Type.Boolean({ description: "List the affected commands without running them." })),
		}),
		async execute(_callId, params, signal, onUpdate, ctx) {
			const result = await testChanged({
				cwd: resolve(ctx.cwd, params.worktree ?? "."),
				dryRun: params.dry_run,
				signal,
				onCommand: (command, i, n) => onUpdate?.(text(`[${i + 1}/${n}] ${command}`)),
			});
			return text(describeTestChanged(result, params.dry_run));
		},
	});
}
