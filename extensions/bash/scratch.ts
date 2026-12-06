// Every shell the bash tool spawns gets `PI_SCRATCH`: a directory of the session's own, the same
// path in every command of the session.
//
// 2026-11-27: a law-formalization agent made a probe dir with `D=$(mktemp -d)`; in its next bash
// call `$D` was gone (shell variables do not outlive a command), so it found "its" dir again with
// `cd $TMPDIR && D=$(ls -td tmp.* | head -1)`. The newest `tmp.*` was another session's, whose
// 8-minute gate run was writing its logs and builds there; the agent later `rm -rf`'d it as its own
// scratch, and the gate run had to be repeated. Nothing in the harness or the OS removed it (macOS
// reaps $TMPDIR only for files unused for days).
//
// A session that needs a directory across commands now has one it never has to look for, named
// after the session id (`<tmp>/pi-scratch/<id>`): no `tmp.*` glob or "newest dir" guess of another
// agent reaches it. It stays in the system temp dir, so the OS reaps it after the session like any
// scratch. Created (0700) when a shell is spawned; a session id the tool does not pass (session
// environment off) leaves it unset, also when the parent shell had one: that was another session's.
// A workflow run keeps the directory of the session that started it, also when another session
// resumes it (shell-env.ts).

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where sessions' scratch directories go. */
export const SCRATCH_ROOT = join(tmpdir(), "pi-scratch");

/** The scratch directory of session `id`. */
export const scratchDir = (id: string, root = SCRATCH_ROOT) => join(root, encodeURIComponent(id));

/** `env` with `PI_SCRATCH` set to the directory of session `id` (default its own) under `root`, created (a new object; `env` is not changed). */
export function withScratch(env: NodeJS.ProcessEnv, { id = env.PI_SESSION_ID, root = SCRATCH_ROOT }: { id?: string; root?: string } = {}): NodeJS.ProcessEnv {
	const { PI_SCRATCH: _inherited, ...rest } = env;
	if (!id) return rest;
	const dir = scratchDir(id, root);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch {
		// A shell without the variable beats no shell: the guideline's `mktemp -d` still works.
		return rest;
	}
	return { ...rest, PI_SCRATCH: dir };
}