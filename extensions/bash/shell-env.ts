// The environment of every command the model writes: the bash tool's, workflow scripts' shell()
// and goal checks. Pi's for the session (`sessionShellEnv`: PI_SESSION_ID, PI_SESSION_FILE,
// PI_PROVIDER, PI_MODEL, PI_REASONING_LEVEL), with git's config (git-env.ts) and the session's
// scratch directory (scratch.ts).
//
// 2026-12-06: a workflow script ran `shell('cat "$PI_SCRATCH/brief.md"')`, which read `/brief.md`:
// shell() spawned with Pi's own process.env, which has none of these variables, although the system
// prompt tells agents to keep their files in `$PI_SCRATCH`. Goal checks had the same gap.

import { type BashSpawnHook, createBashToolDefinition, type ExtensionContext, type ExtensionFactory, sessionShellEnv } from "@earendil-works/pi-coding-agent";
import { withGitConfig } from "./git-env.ts";
import { withScratch } from "./scratch.ts";

/** `env` (Pi's shell environment of a session) as commands get it: with git's config and the scratch directory of session `scratchOf` (default its own). */
export const agentShellEnv = (env: NodeJS.ProcessEnv, scratchOf?: string): NodeJS.ProcessEnv => withScratch(withGitConfig(env), { id: scratchOf ?? env.PI_SESSION_ID });

/** The bash tool's spawn hook: Pi's environment of the call's session, as agentShellEnv makes it. */
export const agentSpawnHook: BashSpawnHook = (spawn) => ({ ...spawn, env: agentShellEnv(spawn.env) });

/**
 * Pi's bash tool with that environment, for in-process child sessions (../workflow/delegate.ts),
 * which do not load the harness's bash extension: a delegate has `$PI_SCRATCH` too, its own.
 */
export const childBash: ExtensionFactory = (pi) => pi.registerTool(createBashToolDefinition(process.cwd(), { spawnHook: agentSpawnHook }));

/** The environment the bash tool gives commands of `ctx`'s session. */
export const sessionCommandEnv = (ctx: Pick<ExtensionContext, "sessionManager" | "model" | "thinkingLevel">): NodeJS.ProcessEnv => agentShellEnv(sessionShellEnv(ctx));
